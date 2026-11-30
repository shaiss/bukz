import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { pullCache } from '../src/commands/pull.mjs';
import { saveCache, loadData } from '../src/data.mjs';
import {
  DEFAULT_PULL_INTERVAL_HOURS,
  MAX_PULL_INTERVAL_HOURS,
  MS_PER_HOUR,
  PROVIDER_REFRESH_DISABLED,
  honorRefreshProvider,
  parsePullIntervalHours,
  planFeedRefresh,
  pullIntervalMs,
  refreshHoursFor,
  refreshLog,
  startPullRefresh,
} from '../src/feed/refresh.mjs';
import { pullForRefresh, serveRefreshPlan } from '../src/commands/feed-serve.mjs';
import { CACHE_PATH } from '../src/data.mjs';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const BIN = resolve(ROOT, 'bin', 'bukz.mjs');
const HOUR = 60 * 60 * 1000;

function createClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    nowMs: () => now,
    setTimeout(fn, ms) {
      const id = { id: ++seq, fn, at: now + ms, cleared: false, unref() { return this; } };
      timers.set(id.id, id);
      return id;
    },
    clearTimeout(id) {
      if (id && typeof id === 'object') id.cleared = true;
    },
    pending() {
      return [...timers.values()].filter((t) => !t.cleared).length;
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        const due = [...timers.values()]
          .filter((t) => !t.cleared && t.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id);
        if (due.length === 0) {
          now = target;
          return;
        }
        const timer = due[0];
        now = timer.at;
        timer.cleared = true;
        timer.fn();
      }
    },
  };
}

test('parsePullIntervalHours: default 3, 0 disables, typo throws without echoing the value', () => {
  assert.equal(DEFAULT_PULL_INTERVAL_HOURS, 3);
  assert.equal(parsePullIntervalHours(undefined), 3);
  assert.equal(parsePullIntervalHours(null), 3);
  assert.equal(parsePullIntervalHours(''), 3);
  assert.equal(parsePullIntervalHours('0'), 0);
  assert.equal(parsePullIntervalHours(0), 0);
  assert.equal(parsePullIntervalHours('3'), 3);
  assert.equal(parsePullIntervalHours(3), 3);
  assert.equal(parsePullIntervalHours('24'), 24);
  const planted = 'planted-token-not-an-interval';
  assert.throws(
    () => parsePullIntervalHours(planted),
    (err) => {
      assert.match(err.message, /BUKZ_PULL_INTERVAL_HOURS/);
      assert.match(err.message, /non-negative integer/);
      assert.equal(err.message.includes(planted), false);
      return true;
    },
  );
  for (const raw of ['-1', '3.5', ' 3', '3 ', '1e2', 'true', 'nope', 1.5, -3]) {
    assert.throws(() => parsePullIntervalHours(raw), /non-negative integer/);
  }
});

test('parsePullIntervalHours: 168 is the maximum; 169 and large values are rejected without echoing the value', () => {
  assert.equal(MAX_PULL_INTERVAL_HOURS, 168);
  assert.equal(parsePullIntervalHours('168'), 168);
  assert.equal(parsePullIntervalHours(168), 168);
  const ms = pullIntervalMs(168);
  assert.equal(ms, 168 * MS_PER_HOUR);
  assert.equal(ms, 604_800_000);
  assert.ok(ms <= 2 ** 31 - 1);
  assert.ok(MAX_PULL_INTERVAL_HOURS * MS_PER_HOUR <= 2 ** 31 - 1);
  const planted = '1000';
  assert.throws(
    () => parsePullIntervalHours(planted),
    (err) => {
      assert.match(err.message, /BUKZ_PULL_INTERVAL_HOURS must be 0–168/);
      assert.equal(err.message.includes(planted), false);
      return true;
    },
  );
  for (const raw of ['169', 169, '597', '1000', 1000, '999999']) {
    assert.throws(
      () => parsePullIntervalHours(raw),
      (err) => {
        assert.match(err.message, /BUKZ_PULL_INTERVAL_HOURS must be 0–168/);
        assert.equal(err.message.includes(String(raw)), false);
        return true;
      },
    );
  }
});

test('refreshHoursFor: --in / a non-default cache disables the timer', () => {
  assert.equal(refreshHoursFor({
    dataPath: '/app/data/transactions.json',
    envValue: undefined,
    cachePath: '/app/data/transactions.json',
  }), 3);
  assert.equal(refreshHoursFor({
    dataPath: '/app/data/transactions.json',
    envValue: '0',
    cachePath: '/app/data/transactions.json',
  }), 0);
  assert.equal(refreshHoursFor({
    dataPath: '/app/fixtures/sample.json',
    envValue: '3',
    cachePath: '/app/data/transactions.json',
  }), 0);
});

test('refreshHoursFor: explicit --in disables refresh even when the path equals the default cache', () => {
  const cachePath = '/app/data/transactions.json';
  assert.equal(refreshHoursFor({
    dataPath: cachePath,
    envValue: '3',
    cachePath,
    explicitIn: true,
  }), 0);
  assert.equal(refreshHoursFor({
    dataPath: cachePath,
    envValue: undefined,
    cachePath,
    explicitIn: true,
  }), 0);
  assert.equal(refreshHoursFor({
    dataPath: cachePath,
    envValue: '3',
    cachePath,
    explicitIn: false,
  }), 3);
});

test('refreshLog: counts and booleans only', () => {
  assert.deepEqual(refreshLog({ fetched: 255, total: 4862, mode: 'incremental' }, true), {
    ok: true,
    fetched: 255,
    total: 4862,
    incremental: true,
  });
  assert.deepEqual(refreshLog({ fetched: 10, total: 10, mode: 'full' }, true), {
    ok: true,
    fetched: 10,
    total: 10,
    incremental: false,
  });
  assert.deepEqual(refreshLog(null, false), { ok: false });
  for (const row of [
    refreshLog({ fetched: 1, total: 2, mode: 'incremental', cache: '/secret/path', provider: 'ynab' }, true),
    refreshLog(null, false),
  ]) {
    for (const key of Object.keys(row)) {
      assert.ok(['ok', 'fetched', 'total', 'incremental'].includes(key), key);
      assert.ok(typeof row[key] === 'boolean' || typeof row[key] === 'number');
    }
  }
});

test('startPullRefresh: success after one interval, not at startup', async () => {
  const clock = createClock();
  const logs = [];
  let calls = 0;
  const handle = startPullRefresh({
    intervalHours: 3,
    pull: async () => {
      calls += 1;
      return { fetched: 2, total: 10, mode: 'incremental' };
    },
    log: (row) => logs.push(row),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  assert.equal(handle.enabled, true);
  assert.equal(calls, 0);
  clock.advance(3 * HOUR - 1);
  assert.equal(calls, 0);
  clock.advance(1);
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.deepEqual(logs, [{ ok: true, fetched: 2, total: 10, incremental: true }]);
  handle.stop();
  const after = calls;
  clock.advance(9 * HOUR);
  await Promise.resolve();
  assert.equal(calls, after);
  assert.equal(clock.pending(), 0);
});

test('startPullRefresh: failure is logged as ok:false and the next interval still runs', async () => {
  const clock = createClock();
  const logs = [];
  const pulls = [
    async () => { throw new Error('provider failed: planted-token-429'); },
    async () => ({ fetched: 4, total: 12, mode: 'incremental' }),
  ];
  const handle = startPullRefresh({
    intervalHours: 3,
    pull: () => pulls.shift()(),
    log: (row) => logs.push(row),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  clock.advance(3 * HOUR);
  await Promise.resolve();
  assert.deepEqual(logs, [{ ok: false }]);
  assert.equal(JSON.stringify(logs).includes('planted-token-429'), false);
  clock.advance(3 * HOUR);
  await Promise.resolve();
  assert.deepEqual(logs, [
    { ok: false },
    { ok: true, fetched: 4, total: 12, incremental: true },
  ]);
  handle.stop();
});

test('startPullRefresh: a tick in flight is not overlapped', async () => {
  const clock = createClock();
  const logs = [];
  let calls = 0;
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const handle = startPullRefresh({
    intervalHours: 1,
    pull: () => {
      calls += 1;
      return pending;
    },
    log: (row) => logs.push(row),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  clock.advance(2 * HOUR);
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(logs.length, 0);
  finish({ fetched: 1, total: 5, mode: 'full' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.deepEqual(logs, [{ ok: true, fetched: 1, total: 5, incremental: false }]);
  handle.stop();
});

test('startPullRefresh: stop() waits for an in-flight pull', async () => {
  const clock = createClock();
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  let pullDone = false;
  const handle = startPullRefresh({
    intervalHours: 1,
    pull: () => pending.then((row) => {
      pullDone = true;
      return row;
    }),
    log: () => {},
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  clock.advance(1 * HOUR);
  await Promise.resolve();
  let stopDone = false;
  const stopping = handle.stop().then(() => { stopDone = true; });
  await Promise.resolve();
  assert.equal(pullDone, false);
  assert.equal(stopDone, false);
  finish({ fetched: 1, total: 1, mode: 'full' });
  await stopping;
  assert.equal(pullDone, true);
  assert.equal(stopDone, true);
});

test('startPullRefresh: interval 0 is disabled', async () => {
  const clock = createClock();
  let calls = 0;
  const handle = startPullRefresh({
    intervalHours: 0,
    pull: async () => {
      calls += 1;
      return { fetched: 1, total: 1, mode: 'full' };
    },
    log: () => {},
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  assert.equal(handle.enabled, false);
  clock.advance(24 * HOUR);
  await Promise.resolve();
  assert.equal(calls, 0);
  handle.stop();
});

function fakeProvider(overrides = {}) {
  return {
    name: 'ynab',
    async fetchCategories() {
      return [{ id: 'c1', name: 'Example Category' }];
    },
    async fetchAccounts() {
      return [{ id: 'a1', name: 'Example Account', closed: false, balance: 1, type: 'checking' }];
    },
    async fetchBudgetMonths() {
      return [];
    },
    async fetchTransactions() {
      return {
        transactions: [{
          id: 't-example-1',
          date: '2026-11-01',
          amount: -1,
          payee: 'Example Store',
          category: 'Example Category',
          categoryId: 'c1',
          account: 'Example Account',
          transfer: false,
          provider: 'ynab',
        }],
        knowledge: 7,
        deleted: new Set(),
      };
    },
    ...overrides,
  };
}

test('pullCache: injected clock and provider write a fresh cache on success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-pull-'));
  const cachePath = join(dir, 'transactions.json');
  const now = () => new Date('2026-11-28T21:22:36.000Z');
  try {
    const result = await pullCache({
      provider: fakeProvider(),
      now,
      cachePath,
    });
    assert.equal(result.mode, 'full');
    assert.equal(result.fetched, 1);
    assert.equal(result.total, 1);
    const saved = loadData({ in: cachePath });
    assert.equal(saved.pulledAt, '2026-11-28T21:22:36.000Z');
    assert.equal(saved.provider, 'ynab');
    assert.equal(saved.cursor, 7);
    assert.equal(saved.transactions.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pullCache: a failed provider call keeps the last cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-pull-'));
  const cachePath = join(dir, 'transactions.json');
  const existing = {
    pulledAt: '2026-11-16T15:58:00.000Z',
    provider: 'ynab',
    since: '2025-11-16',
    cursor: 3,
    categories: [{ id: 'c1', name: 'Example Category' }],
    transactions: [{
      id: 't-example-old',
      date: '2026-10-01',
      amount: -2,
      payee: 'Example Store',
      category: 'Example Category',
      categoryId: 'c1',
      account: 'Example Account',
      transfer: false,
      provider: 'ynab',
    }],
  };
  saveCache(existing, cachePath);
  const before = readFileSync(cachePath, 'utf8');
  try {
    await assert.rejects(
      () => pullCache({
        provider: fakeProvider({
          async fetchTransactions() {
            throw new Error('401 unauthorized planted-token');
          },
        }),
        now: () => new Date('2026-11-28T21:22:36.000Z'),
        cachePath,
      }),
      /401 unauthorized/,
    );
    assert.equal(readFileSync(cachePath, 'utf8'), before);
    const saved = loadData({ in: cachePath });
    assert.equal(saved.pulledAt, '2026-11-16T15:58:00.000Z');
    assert.equal(saved.transactions[0].id, 't-example-old');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI feed-serve rejects a bad pull interval before listening and does not echo the value', () => {
  const planted = 'planted-interval-token';
  const env = { ...process.env, BUKZ_PULL_INTERVAL_HOURS: planted };
  delete env.BUKZ_FEED_HOST;
  const res = spawnSync(process.execPath, [BIN, 'feed-serve', '--host', '127.0.0.1', '--port', '7801'], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
    timeout: 5000,
  });
  assert.equal(res.status, 1, res.stderr);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /BUKZ_PULL_INTERVAL_HOURS/);
  assert.match(res.stderr, /non-negative integer/);
  assert.equal(res.stderr.includes(planted), false);
});

function stubProvider(name) {
  return {
    name,
    async fetchTransactions() {
      return { transactions: [], knowledge: null, deleted: new Set() };
    },
  };
}

test('planFeedRefresh: the serve --provider is the one used for pull', () => {
  const seen = [];
  const xero = stubProvider('xero');
  const plan = planFeedRefresh({
    explicitIn: false,
    dataPath: '/app/data/transactions.json',
    cachePath: '/app/data/transactions.json',
    envValue: '3',
    requestedProvider: 'xero',
    cacheExists: false,
    getProviderFn: (name) => {
      seen.push(name);
      return name === 'xero' ? xero : stubProvider('ynab');
    },
  });
  assert.equal(plan.enabled, true);
  assert.equal(plan.intervalHours, 3);
  assert.equal(plan.provider, xero);
  assert.equal(plan.reason, null);
  assert.deepEqual(seen, ['xero']);
});

test('planFeedRefresh: omitting --provider still uses the env/default selection', () => {
  const seen = [];
  const plan = planFeedRefresh({
    explicitIn: false,
    dataPath: '/app/data/transactions.json',
    cachePath: '/app/data/transactions.json',
    envValue: '3',
    requestedProvider: undefined,
    cacheExists: false,
    getProviderFn: (name) => {
      seen.push(name);
      return stubProvider(name || 'ynab');
    },
  });
  assert.equal(plan.enabled, true);
  assert.equal(plan.provider.name, 'ynab');
  assert.deepEqual(seen, [undefined]);
});

test('planFeedRefresh: an unknown provider disables refresh and never yields a pull provider', () => {
  const planted = 'planted-provider-token';
  const plan = planFeedRefresh({
    explicitIn: false,
    dataPath: '/app/data/transactions.json',
    cachePath: '/app/data/transactions.json',
    envValue: '3',
    requestedProvider: planted,
    cacheExists: false,
    getProviderFn: (name) => {
      throw new Error(`Unknown provider "${name}"`);
    },
  });
  assert.equal(plan.enabled, false);
  assert.equal(plan.intervalHours, 0);
  assert.equal(plan.provider, null);
  assert.equal(plan.reason, 'provider');
  assert.deepEqual(PROVIDER_REFRESH_DISABLED, { ok: false, refresh: false, reason: 'provider' });
  const line = JSON.stringify(PROVIDER_REFRESH_DISABLED);
  assert.equal(line.includes(planted), false);
  assert.equal(line.includes('Unknown provider'), false);
});

test('planFeedRefresh: a cache from a different provider disables refresh (no cross-write)', () => {
  const plan = planFeedRefresh({
    explicitIn: false,
    dataPath: '/app/data/transactions.json',
    cachePath: '/app/data/transactions.json',
    envValue: '3',
    requestedProvider: 'xero',
    cacheExists: true,
    cacheProvider: 'ynab',
    getProviderFn: (name) => stubProvider(name),
  });
  assert.equal(plan.enabled, false);
  assert.equal(plan.intervalHours, 0);
  assert.equal(plan.provider, null);
  assert.equal(plan.reason, 'provider');
});

test('planFeedRefresh: an existing cache with no provider field is fail-closed', () => {
  const plan = planFeedRefresh({
    explicitIn: false,
    dataPath: '/app/data/transactions.json',
    cachePath: '/app/data/transactions.json',
    envValue: '3',
    requestedProvider: 'ynab',
    cacheExists: true,
    cacheProvider: null,
    getProviderFn: () => stubProvider('ynab'),
  });
  assert.equal(plan.enabled, false);
  assert.equal(plan.provider, null);
  assert.equal(plan.reason, 'provider');
});

test('honorRefreshProvider: matching cache provider is honored', () => {
  const provider = stubProvider('ynab');
  const honored = honorRefreshProvider({
    requested: 'ynab',
    cacheExists: true,
    cacheProvider: 'ynab',
    getProviderFn: () => provider,
  });
  assert.equal(honored.ok, true);
  assert.equal(honored.provider, provider);
});

test('serveRefreshPlan: explicit --in equal to the default cache path disables refresh', () => {
  const peekFn = () => {
    throw new Error('peek must not run when --in is set');
  };
  const viaRelative = serveRefreshPlan(
    { in: 'data/transactions.json' },
    {
      env: { BUKZ_PULL_INTERVAL_HOURS: '3' },
      cachePath: CACHE_PATH,
      cwd: ROOT,
      getProviderFn: () => stubProvider('ynab'),
      peekFn,
    },
  );
  assert.equal(viaRelative.dataPath, CACHE_PATH);
  assert.equal(viaRelative.enabled, false);
  assert.equal(viaRelative.intervalHours, 0);
  assert.equal(viaRelative.provider, null);

  const viaAbsolute = serveRefreshPlan(
    { in: CACHE_PATH },
    {
      env: { BUKZ_PULL_INTERVAL_HOURS: '3' },
      cachePath: CACHE_PATH,
      cwd: ROOT,
      getProviderFn: () => stubProvider('ynab'),
      peekFn,
    },
  );
  assert.equal(viaAbsolute.dataPath, CACHE_PATH);
  assert.equal(viaAbsolute.enabled, false);
  assert.equal(viaAbsolute.intervalHours, 0);

  const defaultCache = serveRefreshPlan(
    {},
    {
      env: { BUKZ_PULL_INTERVAL_HOURS: '3' },
      cachePath: CACHE_PATH,
      cwd: ROOT,
      getProviderFn: () => stubProvider('ynab'),
      peekFn: () => ({ cacheExists: false, cacheProvider: null }),
    },
  );
  assert.equal(defaultCache.dataPath, CACHE_PATH);
  assert.equal(defaultCache.enabled, true);
  assert.equal(defaultCache.intervalHours, 3);
});

test('serveRefreshPlan: --provider is passed through and a mismatch disables refresh', () => {
  const seen = [];
  const honored = serveRefreshPlan(
    { provider: 'xero' },
    {
      env: { BUKZ_PULL_INTERVAL_HOURS: '3' },
      cachePath: CACHE_PATH,
      cwd: ROOT,
      getProviderFn: (name) => {
        seen.push(name);
        return stubProvider(name);
      },
      peekFn: () => ({ cacheExists: false, cacheProvider: null }),
    },
  );
  assert.equal(honored.enabled, true);
  assert.equal(honored.provider.name, 'xero');
  assert.deepEqual(seen, ['xero']);

  const mismatched = serveRefreshPlan(
    { provider: 'xero' },
    {
      env: { BUKZ_PULL_INTERVAL_HOURS: '3' },
      cachePath: CACHE_PATH,
      cwd: ROOT,
      getProviderFn: (name) => stubProvider(name),
      peekFn: () => ({ cacheExists: true, cacheProvider: 'ynab' }),
    },
  );
  assert.equal(mismatched.enabled, false);
  assert.equal(mismatched.provider, null);
  assert.equal(mismatched.reason, 'provider');
});

test('startPullRefresh: a provider abort is logged with the locked reason and no echo', async () => {
  const clock = createClock();
  const logs = [];
  const planted = 'planted-provider-token';
  const handle = startPullRefresh({
    intervalHours: 1,
    pull: async () => {
      const err = new Error(`refresh refused ${planted}`);
      err.reason = 'provider';
      throw err;
    },
    log: (row) => logs.push(row),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  clock.advance(1 * HOUR);
  await Promise.resolve();
  assert.deepEqual(logs, [PROVIDER_REFRESH_DISABLED]);
  assert.equal(JSON.stringify(logs).includes(planted), false);
  await handle.stop();
});

test('pullForRefresh: a provider switch mid-refresh is not overwritten', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-refresh-'));
  const cachePath = join(dir, 'transactions.json');
  const started = {
    pulledAt: '2026-11-16T15:58:00.000Z',
    provider: 'ynab',
    since: '2025-11-16',
    cursor: 3,
    categories: [{ id: 'c1', name: 'Example Category' }],
    transactions: [{
      id: 't-example-old',
      date: '2026-10-01',
      amount: -2,
      payee: 'Example Store',
      category: 'Example Category',
      categoryId: 'c1',
      account: 'Example Account',
      transfer: false,
      provider: 'ynab',
    }],
  };
  saveCache(started, cachePath);
  let release;
  let startedFetch;
  const fetchGate = new Promise((resolve) => { startedFetch = resolve; });
  const hold = new Promise((resolve) => { release = resolve; });
  const provider = fakeProvider({
    async fetchTransactions() {
      startedFetch();
      await hold;
      return {
        transactions: [{
          id: 't-example-new',
          date: '2026-11-01',
          amount: -1,
          payee: 'Example Store',
          category: 'Example Category',
          categoryId: 'c1',
          account: 'Example Account',
          transfer: false,
          provider: 'ynab',
        }],
        knowledge: 9,
        deleted: new Set(),
      };
    },
  });
  const switched = {
    pulledAt: '2026-11-30T14:00:00.000Z',
    provider: 'xero',
    since: '2025-11-16',
    cursor: null,
    categories: [{ id: 'c-x', name: 'Example Category' }],
    transactions: [{
      id: 't-example-xero',
      date: '2026-10-15',
      amount: -3,
      payee: 'Example Store',
      category: 'Example Category',
      categoryId: 'c-x',
      account: 'Example Account',
      transfer: false,
      provider: 'xero',
    }],
  };
  try {
    const pending = pullForRefresh(provider, cachePath);
    await fetchGate;
    saveCache(switched, cachePath);
    const afterSwitch = readFileSync(cachePath, 'utf8');
    release();
    await assert.rejects(pending, (err) => {
      assert.equal(err.reason, 'provider');
      assert.equal(String(err.message).includes('xero'), false);
      assert.equal(String(err.message).includes('ynab'), false);
      return true;
    });
    assert.equal(readFileSync(cachePath, 'utf8'), afterSwitch);
    const saved = loadData({ in: cachePath });
    assert.equal(saved.provider, 'xero');
    assert.equal(saved.transactions[0].id, 't-example-xero');
    assert.equal(saved.transactions.some((row) => row.id === 't-example-new'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
