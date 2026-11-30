import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildFeed,
  buildFeedDetailed,
  feedDiagnostics,
  leakHits,
  sealFeed,
  sensitiveStrings,
} from '../src/feed/feed.mjs';
import { startFeedServer } from '../src/feed/server.mjs';

// Synthetic data only: every label below is invented.
const NOW = new Date('2026-11-28T21:40:00.000Z');
const FRESH_AT = '2026-11-28T21:35:00.000Z';

// One category that is over its plan, so exactly one variance item appears.
// `group` is the YNAB category-group label; `name` is the category inside it.
function overPlanCache({ group, name, extra = {} }) {
  return {
    pulledAt: FRESH_AT,
    transactions: [
      {
        id: 'syn-txn-1',
        date: '2026-11-10',
        amount: -90,
        payee: 'Example Shop',
        category: name,
        categoryId: 'syn-cat-1',
        account: 'Example Checking',
        transfer: false,
      },
    ],
    categories: [
      { id: 'syn-cat-1', name, group },
      { id: 'syn-cat-2', name: 'Example Other', group: 'Example Group' },
    ],
    accounts: [{ id: 'syn-acct-1', name: 'Example Checking', closed: false, balance: 100, type: 'checking' }],
    budgetMonths: [
      { month: '2026-10', categories: [{ id: 'syn-cat-1', name, budgeted: 100 }] },
      { month: '2026-11', categories: [{ id: 'syn-cat-1', name, budgeted: 10 }] },
      { month: '2026-12', categories: [{ id: 'syn-cat-1', name, budgeted: 10 }] },
    ],
    ...extra,
  };
}

// Category names that are a substring of their own group's label. Real YNAB
// books look like this ("Food" inside "Food & Dining").
const SUBSTRING_PAIRS = [
  { group: 'Example Food & Dining', name: 'Example Food' },
  { group: 'Example Auto & Transport', name: 'Auto' },
  { group: 'Example Bills & Utilities', name: 'Utilities' },
];

test('regression: a category name that is a substring of its group label does not seal the feed', () => {
  for (const { group, name } of SUBSTRING_PAIRS) {
    const cache = overPlanCache({ group, name });
    const { items, diagnostics } = buildFeedDetailed({ cache, bills: [], now: NOW, limit: 50 });
    assert.equal(diagnostics.sealed, false, name);
    assert.deepEqual(diagnostics.trips, [], name);
    assert.ok(items.every((item) => item.status === 'ok'), name);
    assert.equal(items.some((item) => /not available yet/.test(item.title)), false, name);
    const flag = items.find((item) => item.meta.kind === 'variance_flag');
    assert.ok(flag, name);
    assert.equal(flag.meta.group, group);
    assert.equal(flag.title, `${group} is over`);
    // buildFeed (the wire shape) agrees and carries no diagnostics.
    const wire = buildFeed({ cache, bills: [], now: NOW, limit: 50 });
    assert.deepEqual(Object.keys(wire).filter((k) => k !== 'pulledAt').sort(), ['fetchedAt', 'items']);
    if (wire.pulledAt) assert.equal(typeof wire.pulledAt, 'string');
    assert.deepEqual(wire.items, items);
  }
});

test('mask is narrow: the same text anywhere else, or in a non-builder shape, still hits', () => {
  const group = 'Example Food & Dining';
  const name = 'Example Food';
  const cache = overPlanCache({ group, name });
  const forbidden = sensitiveStrings(cache, []);
  const groups = new Set([group, 'Example Group']);
  const { items } = buildFeedDetailed({ cache, bills: [], now: NOW, limit: 50 });
  const flag = items.find((item) => item.meta.kind === 'variance_flag');
  assert.deepEqual(leakHits(items, forbidden, { groups }), []);
  // Without the group set there is no mask (the old behavior).
  assert.ok(leakHits(items, forbidden).includes(name));

  const swap = (patch) => items.map((item) => (item === flag ? { ...item, ...patch } : item));
  // In the summary.
  assert.deepEqual(leakHits(swap({ summary: `${name} is high` }), forbidden, { groups }), [name]);
  // In another meta key.
  assert.deepEqual(
    leakHits(swap({ meta: { ...flag.meta, note: name } }), forbidden, { groups }),
    [name],
  );
  // Title that is not exactly `<group> is <direction>`.
  assert.deepEqual(
    leakHits(swap({ title: `${group} is over by ${name}` }), forbidden, { groups }),
    [name],
  );
  // A label that is not a group in the cache is never masked.
  const notAGroup = 'Example Food Court';
  assert.deepEqual(
    leakHits(
      swap({ title: `${notAGroup} is over`, id: flag.id.replace(/:[^:]+$/, ':example-food-court'), meta: { ...flag.meta, group: notAGroup } }),
      forbidden,
      { groups },
    ),
    [name],
  );
  // Id slug that does not match the label.
  assert.deepEqual(
    leakHits(swap({ id: `${flag.id}-example-food` }), forbidden, { groups }),
    [name],
  );
  // Non-variance items are never masked.
  const cash = items.find((item) => item.meta.kind === 'cash_outlook');
  const leakedCash = items.map((item) => (item === cash ? { ...item, summary: `Overall light is green. ${name}` } : item));
  assert.deepEqual(leakHits(leakedCash, forbidden, { groups }), [name]);
});

test('mask does not touch the other checks: $, decimals, email, uuid, and real payee leaks still seal', () => {
  const group = 'Example Food & Dining';
  const cache = overPlanCache({ group, name: 'Example Food' });
  const forbidden = sensitiveStrings(cache, []);
  const groups = new Set([group]);
  const { items } = buildFeedDetailed({ cache, bills: [], now: NOW, limit: 50 });
  const flag = items.find((item) => item.meta.kind === 'variance_flag');
  const withSummary = (summary) => items.map((item) => (item === flag ? { ...item, summary } : item));

  assert.ok(leakHits(withSummary('Over by $12'), forbidden, { groups }).includes('$'));
  assert.ok(leakHits(withSummary('Over by 12.50'), forbidden, { groups }).includes('decimal-amount'));
  assert.ok(leakHits(withSummary('write to a@example.com'), forbidden, { groups }).includes('email'));
  assert.ok(
    leakHits(withSummary('id 11111111-2222-3333-4444-555555555555'), forbidden, { groups }).includes('uuid'),
  );
  assert.ok(leakHits(withSummary('see Example Shop'), forbidden, { groups }).includes('Example Shop'));
  assert.ok(leakHits(withSummary('from Example Checking'), forbidden, { groups }).includes('Example Checking'));

  // And the whole-feed seal still fires for a leaked payload with groups set.
  const sealed = sealFeed(
    { items: withSummary('see Example Shop'), fetchedAt: NOW.toISOString() },
    forbidden,
    NOW,
    { groups },
  );
  assert.ok(sealed.items.every((item) => item.status === 'error'));
});

test('feedDiagnostics: counts by status and fixed check names only', () => {
  const items = [{ status: 'ok' }, { status: 'ok' }, { status: 'stub' }, { status: 'error' }];
  const d = feedDiagnostics({
    items,
    hits: ['$', 'Example Shop', 'Another Label', 'uuid'],
    liability: true,
    sealed: true,
    builderError: false,
  });
  assert.deepEqual(d, {
    items: 4,
    ok: 2,
    stub: 1,
    error: 1,
    sealed: true,
    builderError: false,
    trips: ['$', 'forbidden-string', 'liability-copy', 'uuid'],
    forbiddenHits: 2,
  });
  const text = JSON.stringify(d);
  assert.equal(text.includes('Example Shop'), false);
  assert.equal(text.includes('Another Label'), false);
});

test('buildFeedDetailed: a trip the builder can reach is named without its value', () => {
  // A group label that carries a uuid- or phone-shaped token is emitted as-is
  // by the variance mapper, so the generic checks (not the group mask) catch it.
  for (const [group, trip] of [
    ['Example 11111111-2222-3333-4444-555555555555', 'uuid'],
    ['Example 555-123-4567', 'phone'],
  ]) {
    const cache = overPlanCache({ group, name: 'Example Name' });
    const { items, diagnostics } = buildFeedDetailed({ cache, bills: [], now: NOW, limit: 50 });
    assert.equal(diagnostics.sealed, true, trip);
    assert.deepEqual(diagnostics.trips, [trip]);
    assert.equal(diagnostics.forbiddenHits, 0);
    assert.equal(diagnostics.error, items.length);
    assert.ok(items.every((item) => item.status === 'error'));
    const text = JSON.stringify(diagnostics);
    assert.equal(text.includes('Example'), false);
    assert.equal(text.includes('555'), false);
  }
});

test('buildFeedDetailed: a builder failure is reported as builderError', () => {
  const base = overPlanCache({ group: 'Example Group Alpha', name: 'Example Name' });
  let reads = 0;
  const cache = {
    ...base,
    get transactions() {
      reads += 1;
      // 1st read is the usable check; the 2nd is inside the item builder.
      if (reads === 2) throw new Error('planted');
      return base.transactions;
    },
  };
  const { diagnostics, items } = buildFeedDetailed({ cache, bills: [], now: NOW, limit: 50 });
  assert.equal(diagnostics.builderError, true);
  assert.equal(diagnostics.error, items.length);
});

test('feed http: each 200 logs counts and trip names only, and the wire body has no diagnostics', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-seal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = join(dir, 'transactions.json');
  const billsPath = join(dir, 'bills.json');
  writeFileSync(cachePath, JSON.stringify(overPlanCache({ group: 'Example Food & Dining', name: 'Example Food' })));
  writeFileSync(billsPath, '[]');
  const lines = [];
  const server = await startFeedServer({
    port: 0,
    dataPath: cachePath,
    billsPath,
    apiKey: 'test-seal-key',
    now: () => NOW,
    log: (line) => lines.push(line),
  });
  t.after(() => new Promise((done) => server.close(done)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const denied = await fetch(`${base}/api/feed/recent`);
  assert.equal(denied.status, 401);
  assert.equal(lines.length, 0);

  const res = await fetch(`${base}/api/feed/recent?limit=50`, {
    headers: { Authorization: 'Bearer test-seal-key' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(Object.keys(body).filter((k) => k !== 'pulledAt').sort(), ['fetchedAt', 'items']);
  if (body.pulledAt) assert.equal(typeof body.pulledAt, 'string');
  assert.ok(body.items.every((item) => item.status === 'ok'));
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0], {
    feed: {
      items: body.items.length,
      ok: body.items.length,
      stub: 0,
      error: 0,
      sealed: false,
      builderError: false,
      trips: [],
      forbiddenHits: 0,
    },
  });
  const text = JSON.stringify(lines);
  for (const secret of ['Example', 'test-seal-key', 'Bearer', cachePath]) {
    assert.equal(text.includes(secret), false, secret);
  }
});

test('feed http: a throwing log sink does not fail the request', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-seal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = join(dir, 'transactions.json');
  writeFileSync(cachePath, JSON.stringify(overPlanCache({ group: 'Example Food & Dining', name: 'Example Food' })));
  const server = await startFeedServer({
    port: 0,
    dataPath: cachePath,
    billsPath: join(dir, 'none.json'),
    apiKey: 'test-seal-key',
    now: () => NOW,
    log: () => {
      throw new Error('sink down');
    },
  });
  t.after(() => new Promise((done) => server.close(done)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/feed/recent`, {
    headers: { Authorization: 'Bearer test-seal-key' },
  });
  assert.equal(res.status, 200);
});
