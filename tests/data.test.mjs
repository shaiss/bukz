import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { saveCache, mergeTransactions, loadData, meta } from '../src/data.mjs';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

function leftoverTmp(dir) {
  return readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

function saveCacheInChild(cachePath, payload) {
  const src = `
    import { saveCache } from ${JSON.stringify(resolve(ROOT, 'src/data.mjs'))};
    saveCache(${JSON.stringify(payload)}, process.argv[1]);
  `;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', src, cachePath], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(stderr || `exit ${code}`));
    });
  });
}

// ── mergeTransactions ────────────────────────────────────────────────
// This is the heart of incremental pull: applying a delta to the cache. A bug
// here means silently wrong books, so it gets the most coverage.

const tx = (id, date, amount, extra = {}) => ({
  id, date, amount, payee: 'X', category: 'C', account: 'A',
  provider: 'test', ...extra,
});

test('merge: inserts new transactions, keeps existing', () => {
  const cache = [tx('1', '2026-01-01', -10)];
  const merged = mergeTransactions(cache, [tx('2', '2026-01-02', -20)]);
  assert.deepEqual(merged.map((t) => t.id), ['1', '2']);
});

test('merge: updates a changed row in place (same id)', () => {
  const cache = [tx('1', '2026-01-01', -10)];
  const merged = mergeTransactions(cache, [tx('1', '2026-01-01', -99)]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].amount, -99);
});

test('merge: evicts a deleted parent id', () => {
  const cache = [tx('1', '2026-01-01', -10), tx('2', '2026-01-02', -20)];
  const merged = mergeTransactions(cache, [], new Set(['1']));
  assert.deepEqual(merged.map((t) => t.id), ['2']);
});

test('merge: evicts ALL split lines when the parent is deleted/restructured', () => {
  // A YNAB split transaction normalizes to ids "<parentId>:<n>". When the
  // parent changes, stale lines must all go — not linger as orphans.
  const cache = [
    tx('p1:0', '2026-01-01', -10),
    tx('p1:1', '2026-01-01', -20),
    tx('p1:2', '2026-01-01', -30),
    tx('other', '2026-01-02', -5),
  ];
  const merged = mergeTransactions(cache, [], new Set(['p1']));
  assert.deepEqual(merged.map((t) => t.id), ['other']);
});

test('merge: re-adds replacement split lines after parent eviction', () => {
  // The real sequence: parent p1 had 3 lines; delta says p1 changed + provides
  // 2 new lines. Old 3 must be gone, new 2 present.
  const cache = [tx('p1:0', '2026-01-01', -10), tx('p1:1', '2026-01-01', -20)];
  const changes = [tx('p1:0', '2026-01-01', -15), tx('p1:1', '2026-01-01', -25)];
  const merged = mergeTransactions(cache, changes, new Set(['p1']));
  assert.deepEqual(merged.map((t) => t.id), ['p1:0', 'p1:1']);
  assert.deepEqual(merged.map((t) => t.amount), [-15, -25]);
});

test('merge: output is sorted by date then id (deterministic)', () => {
  const cache = [tx('b', '2026-01-02', -1), tx('a', '2026-01-02', -1), tx('c', '2026-01-01', -1)];
  const merged = mergeTransactions(cache, []);
  // same date → id order; earlier date first
  assert.deepEqual(merged.map((t) => t.id), ['c', 'a', 'b']);
});

test('merge: empty changes + empty deletes returns sorted copy of cache', () => {
  const cache = [tx('2', '2026-01-02', -1), tx('1', '2026-01-01', -1)];
  const merged = mergeTransactions(cache, []);
  assert.deepEqual(merged.map((t) => t.id), ['1', '2']);
  assert.notEqual(merged, cache); // it's a new array, not the input ref
});

// ── atomic saveCache ─────────────────────────────────────────────────
// The motivating bug: writeFileSync truncates the target before writing, so a
// crash mid-write corrupts the whole cache. The fix stages to a unique
// `<cache>.<pid>.<random>.tmp` then renames. We verify the happy path here
// (round-trip + no .tmp left behind); the crash-mid-write guarantee is a
// property of rename(2), exercised by the OS.

test('saveCache: round-trips data and leaves no .tmp file behind', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-cache-'));
  try {
    const target = join(dir, 'transactions.json');
    const data = {
      pulledAt: '2026-07-09T00:00:00.000Z',
      provider: 'test',
      transactions: [tx('1', '2026-01-01', -10)],
    };
    saveCache(data, target);
    // Target written and parses back identically.
    const roundTrip = JSON.parse(readFileSync(target, 'utf8'));
    assert.deepEqual(roundTrip, data);
    // No staging file left behind on success (fixed or unique name).
    assert.throws(() => readFileSync(target + '.tmp', 'utf8'));
    assert.deepEqual(leftoverTmp(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saveCache: overwriting an existing cache does not corrupt it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-cache-'));
  try {
    const target = join(dir, 'transactions.json');
    saveCache({ provider: 'test', transactions: [tx('1', '2026-01-01', -10)] }, target);
    saveCache({ provider: 'test', transactions: [tx('2', '2026-01-02', -20)] }, target);
    const after = JSON.parse(readFileSync(target, 'utf8'));
    assert.equal(after.transactions[0].id, '2'); // second write wins
    assert.throws(() => readFileSync(target + '.tmp', 'utf8')); // no leftover staging file
    assert.deepEqual(leftoverTmp(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saveCache: a failed beforeCommit leaves the existing cache and no tmp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-cache-'));
  try {
    const target = join(dir, 'transactions.json');
    const first = { provider: 'test', transactions: [tx('1', '2026-01-01', -10)] };
    saveCache(first, target);
    const before = readFileSync(target, 'utf8');
    assert.throws(
      () => saveCache(
        { provider: 'test', transactions: [tx('2', '2026-01-02', -20)] },
        target,
        { beforeCommit() { throw new Error('commit refused'); } },
      ),
      /commit refused/,
    );
    assert.equal(readFileSync(target, 'utf8'), before);
    assert.deepEqual(leftoverTmp(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saveCache: concurrent writers both succeed or the last one wins without ENOENT', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-cache-'));
  try {
    const target = join(dir, 'transactions.json');
    const writers = [];
    for (let i = 0; i < 8; i += 1) {
      writers.push(saveCacheInChild(target, {
        provider: 'test',
        stamp: i,
        transactions: [tx(String(i), '2026-01-01', -1)],
      }));
    }
    const results = await Promise.allSettled(writers);
    for (const result of results) {
      assert.equal(result.status, 'fulfilled', result.reason);
      if (result.status === 'rejected') {
        assert.equal(String(result.reason).includes('ENOENT'), false);
      }
    }
    const saved = JSON.parse(readFileSync(target, 'utf8'));
    assert.equal(saved.provider, 'test');
    assert.ok(Number.isInteger(saved.stamp) && saved.stamp >= 0 && saved.stamp < 8);
    assert.deepEqual(leftoverTmp(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── loadData filtering ───────────────────────────────────────────────
// --since (lower bound) and --until (upper bound) narrow the cached rows.
// Both are inclusive (>= / <=), so a same-day --since/--until pair yields a
// single-day window. Dates are YYYY-MM-DD strings compared lexically, which
// sorts correctly for that format.

const rangeData = {
  pulledAt: '2026-07-09T00:00:00.000Z',
  provider: 'test',
  transactions: [
    tx('1', '2026-03-31', -1),
    tx('2', '2026-04-15', -2),
    tx('3', '2026-05-15', -3),
    tx('4', '2026-05-31', -4),
    tx('5', '2026-06-01', -5),
  ],
};

test('loadData: --until filters out transactions after the bound (inclusive)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-cache-'));
  try {
    const target = join(dir, 'transactions.json');
    saveCache(rangeData, target);
    const { transactions } = loadData({ in: target, until: '2026-05-31' });
    assert.deepEqual(transactions.map((t) => t.id), ['1', '2', '3', '4']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadData: --since + --until bounds an inclusive range', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-cache-'));
  try {
    const target = join(dir, 'transactions.json');
    saveCache(rangeData, target);
    const { transactions } = loadData({
      in: target,
      since: '2026-04-01',
      until: '2026-05-31',
    });
    assert.deepEqual(transactions.map((t) => t.id), ['2', '3', '4']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadData: same-day --since and --until yields a single-day window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-cache-'));
  try {
    const target = join(dir, 'transactions.json');
    saveCache(rangeData, target);
    const { transactions } = loadData({
      in: target,
      since: '2026-05-31',
      until: '2026-05-31',
    });
    assert.deepEqual(transactions.map((t) => t.id), ['4']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('meta: surfaces --until alongside --since', () => {
  const data = { provider: 'test', pulledAt: '2026-07-09', transactions: [] };
  const m = meta(data, { since: '2026-04-01', until: '2026-05-31' });
  assert.equal(m.since, '2026-04-01');
  assert.equal(m.until, '2026-05-31');
});
