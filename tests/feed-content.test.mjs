import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { billRisk } from '../src/analysis/bill-risk.mjs';
import { buildFeed, billsConfigIsReal, leakHits, sensitiveStrings } from '../src/feed/feed.mjs';
import { startFeedServer } from '../src/feed/server.mjs';

// Synthetic data only: every label and number below is invented.
const NOW = new Date('2026-11-20T15:00:00.000Z');
const PULLED = '2026-11-20T14:30:00.000Z';
const REF = '2026-11-20'; // newest transaction date, so the bill window is 11-21..12-04

const FLUSH = 'Example Flush Account';
const SHORT = 'Example Short Account';
const CLOSED = 'Example Closed Account';

const accounts = [
  { id: 'syn-acct-flush', name: FLUSH, closed: false, balance: 1000, type: 'checking' },
  { id: 'syn-acct-short', name: SHORT, closed: false, balance: 100, type: 'checking' },
  { id: 'syn-acct-closed', name: CLOSED, closed: true, balance: 500, type: 'checking' },
];

const bill = (name, amount, dayOfMonth, paidFrom, extra = {}) => ({
  name,
  amount,
  cadence: 'monthly',
  dayOfMonth,
  paidFrom,
  autopay: 'yes',
  active: true,
  ...extra,
});

// Window is (11-20, 12-04]. Days 21–30 land in November, 1–4 in December.
const bills = [
  bill('Example Bill A', 30, 22, SHORT), // 100 -> 70: covered
  bill('Example Bill B', 90, 25, SHORT), // 70 -> -20: AT RISK (short account, not rescued by the flush one)
  bill('Example Bill C', 200, 23, FLUSH), // covered
  bill('Example Bill D', 300, 26, FLUSH), // covered
  bill('Example Bill E', 10, 24, 'Example Unknown Account'), // unchecked: no such account
  bill('Example Bill F', null, 24, FLUSH), // unchecked: variable amount
  bill('Example Bill G', 5, 24, FLUSH, { active: false }), // inactive: ignored
  bill('Example Bill H', 7, 10, SHORT), // due 12-10: outside the window, ignored
  bill('Example Bill I', 15, 27, CLOSED), // unchecked: closed account
];

const txns = [
  {
    id: 'syn-t1',
    date: REF,
    amount: -5,
    payee: 'Example Shop',
    category: 'Example Spending',
    categoryId: 'syn-cat-1',
    account: FLUSH,
    transfer: false,
  },
];

const cacheBase = {
  pulledAt: PULLED,
  transactions: txns,
  categories: [{ id: 'syn-cat-1', name: 'Example Spending', group: 'Example Group One' }],
  accounts,
  budgetMonths: [
    { month: '2026-10', categories: [{ id: 'syn-cat-1', name: 'Example Spending', budgeted: 50 }] },
    { month: '2026-11', categories: [{ id: 'syn-cat-1', name: 'Example Spending', budgeted: 50 }] },
    { month: '2026-12', categories: [{ id: 'syn-cat-1', name: 'Example Spending', budgeted: 50 }] },
  ],
};

const item = (items, kind, group) =>
  items.find((i) => i.meta.kind === kind && (group == null || i.meta.group === group));

test('billRisk: each paying account is evaluated on its own (short flags, flush does not)', () => {
  const r = billRisk(txns, accounts, bills, { days: 14 });
  // A, C, D covered. B at risk. E, F, I unchecked. G inactive, H out of window.
  assert.deepEqual(r, { covered: 3, atRisk: 1, unchecked: 3 });

  // Flush account alone: nothing at risk.
  const flushOnly = billRisk(txns, accounts, bills.filter((b) => b.paidFrom === FLUSH && b.amount != null && b.active), { days: 14 });
  assert.deepEqual(flushOnly, { covered: 2, atRisk: 0, unchecked: 0 });

  // Short account alone: one covered, one at risk.
  const shortOnly = billRisk(txns, accounts, bills.filter((b) => b.paidFrom === SHORT && b.dayOfMonth !== 10), { days: 14 });
  assert.deepEqual(shortOnly, { covered: 1, atRisk: 1, unchecked: 0 });

  // Not pooled: moving the flush balance onto the short account's bills would
  // cover them, but cash in another account never counts.
  const pooledWouldCover = accounts.map((a) => (a.name === SHORT ? { ...a, balance: 100 } : a));
  assert.equal(billRisk(txns, pooledWouldCover, bills, { days: 14 }).atRisk, 1);
});

test('billRisk: same-day bills are walked smallest first, and a bill needs the balance on its own date', () => {
  const acct = [{ id: 'a', name: 'Example Acct', closed: false, balance: 100, type: 'checking' }];
  // Listed larger first: smallest-first pays 40 then 110 (1 covered, 1 at risk).
  // Config order / largest first would pay 110 then 40 (0 covered, 2 at risk).
  const sameDay = [bill('Example X', 110, 22, 'Example Acct'), bill('Example Y', 40, 22, 'Example Acct')];
  assert.deepEqual(billRisk(txns, acct, sameDay), { covered: 1, atRisk: 1, unchecked: 0 });
  // Exactly enough is covered.
  const exact = [bill('Example X', 60, 22, 'Example Acct'), bill('Example Y', 40, 22, 'Example Acct')];
  assert.deepEqual(billRisk(txns, acct, exact), { covered: 2, atRisk: 0, unchecked: 0 });
  // A weekly bill with two occurrences counts once, and is at risk if either occurrence is.
  const weekly = [bill('Example W', 60, null, 'Example Acct', { cadence: 'weekly', anchor: '2026-11-02' })];
  assert.deepEqual(billRisk(txns, acct, weekly), { covered: 0, atRisk: 1, unchecked: 0 });
  // Nothing due: nothing counted.
  assert.deepEqual(billRisk(txns, acct, []), { covered: 0, atRisk: 0, unchecked: 0 });
});

test('billRisk: a blank or non-numeric amount is unchecked, not covered', () => {
  const acct = [{ id: 'a', name: 'Example Acct', closed: false, balance: 100, type: 'checking' }];
  const due = (amount, extra = {}) => bill('Example V', amount, 22, 'Example Acct', extra);
  for (const amount of ['', '  ', null, undefined, Number.NaN, 'not-a-number']) {
    assert.deepEqual(billRisk(txns, acct, [due(amount)]), { covered: 0, atRisk: 0, unchecked: 1 }, String(amount));
  }
  // A numeric string still counts; zero is a usable amount and is covered.
  assert.deepEqual(billRisk(txns, acct, [due('25')]), { covered: 1, atRisk: 0, unchecked: 0 });
  assert.deepEqual(billRisk(txns, acct, [due(0)]), { covered: 1, atRisk: 0, unchecked: 0 });
  // Mixed with a real bill: the blank one stays unchecked and does not change the other.
  assert.deepEqual(billRisk(txns, acct, [due(''), due(25)]), { covered: 1, atRisk: 0, unchecked: 1 });
});

test('billRisk: a null, blank or non-finite paying-account balance is unchecked, not scored', () => {
  const due = [bill('Example V', 25, 22, 'Example Acct')];
  const acct = (balance) => [{ id: 'a', name: 'Example Acct', closed: false, balance, type: 'checking' }];
  for (const balance of [null, undefined, '', '  ', Number.NaN, 'not-a-number']) {
    // Number(null) is 0, which would have marked this bill at risk. It must stay unchecked.
    assert.deepEqual(billRisk(txns, acct(balance), due), { covered: 0, atRisk: 0, unchecked: 1 }, String(balance));
  }
  // A numeric zero is a usable balance: a $25 bill is at risk, a $0 bill is covered.
  assert.deepEqual(billRisk(txns, acct(0), due), { covered: 0, atRisk: 1, unchecked: 0 });
  assert.deepEqual(billRisk(txns, acct('100'), [bill('Example V', 25, 22, 'Example Acct')]), { covered: 1, atRisk: 0, unchecked: 0 });
});

test('bill_coverage item: counts in copy and meta, no names or amounts', () => {
  const cache = { ...cacheBase };
  const { items } = buildFeed({ cache, bills, now: NOW, limit: 50 });
  const b = item(items, 'bill_coverage');
  assert.equal(b.status, 'ok');
  assert.equal(b.summary, '3 covered, 1 at risk, over 14 days.');
  assert.equal(b.title, 'Bill coverage is tight');
  assert.equal(b.meta.coverage, 'short');
  assert.equal(b.meta.coveredCount, '3');
  assert.equal(b.meta.atRiskCount, '1');
  assert.equal(b.meta.uncheckedCount, undefined);
  assert.deepEqual(Object.keys(b.meta).sort(), ['atRiskCount', 'cacheAge', 'coverage', 'coveredCount', 'kind', 'windowDays']);
  assert.equal(b.meta.windowDays, '14');
  assert.equal(b.id, `bukz:bill_coverage:${REF}`);
  assert.equal(b.occurredAt, `${REF}T00:00:00.000Z`);
});

test('bill_coverage title and band follow bill counts, not an unrelated overdrawn account', () => {
  const coveredBill = [bill('Example Bill C', 200, 23, FLUSH)];
  const cache = {
    ...cacheBase,
    accounts: [
      { id: 'syn-acct-flush', name: FLUSH, closed: false, balance: 1000, type: 'checking' },
      { id: 'syn-acct-card', name: 'Example Card', closed: false, balance: -400, type: 'credit_card' },
      { id: 'syn-acct-over', name: 'Example Overdrawn', closed: false, balance: -50, type: 'checking' },
    ],
  };
  const { items } = buildFeed({ cache, bills: coveredBill, now: NOW, limit: 50 });
  const b = item(items, 'bill_coverage');
  assert.equal(b.summary, '1 covered, 0 at risk, over 14 days.');
  assert.equal(b.meta.coverage, 'covered');
  assert.equal(b.meta.atRiskCount, '0');
  assert.equal(b.meta.coveredCount, '1');
  assert.equal(b.title, 'Scheduled bills look covered');
  const cash = item(items, 'cash_outlook');
  assert.match(cash.summary, /Overall light is red/);
  assert.equal(JSON.stringify(items).includes('Example Card'), false);
  assert.equal(JSON.stringify(items).includes('Example Overdrawn'), false);
});

test('budget_funding rolls up group over/under/on; variance rows stay over|under', () => {
  const groups = [
    ['syn-over', 'Example Over Category', 'Example Group Over', 40, 60], // budget 40, spent 60
    ['syn-under', 'Example Under Category', 'Example Group Under', 100, 20],
    ['syn-on', 'Example On Category', 'Example Group On', 75, 75],
    ['syn-empty', 'Example Empty Category', 'Example Group Empty', 0, 0],
  ];
  const cache = {
    pulledAt: PULLED,
    transactions: groups
      .filter((g) => g[4] > 0)
      .map(([id, name, , , spent], n) => ({
        id: `syn-t-${n}`,
        date: '2026-11-10',
        amount: -spent,
        payee: 'Example Shop',
        category: name,
        categoryId: id,
        account: FLUSH,
        transfer: false,
      }))
      .concat([{ ...txns[0], category: 'Example Under Category', categoryId: 'syn-under', amount: 0 }]),
    categories: groups.map(([id, name, group]) => ({ id, name, group })),
    accounts,
    budgetMonths: ['2026-10', '2026-11', '2026-12'].map((month) => ({
      month,
      categories: groups.map(([id, name, , budgeted]) => ({ id, name, budgeted })),
    })),
  };
  // Make the newest transaction day land in November.
  cache.transactions[cache.transactions.length - 1].date = REF;
  const { items } = buildFeed({ cache, bills: [], now: NOW, limit: 50 });

  const funding = item(items, 'budget_funding');
  assert.equal(funding.summary, '1 over, 1 under, 1 on.');
  assert.equal(funding.meta.overGroups, '1');
  assert.equal(funding.meta.underGroups, '1');
  assert.equal(funding.meta.onGroups, '1');
  assert.equal(funding.meta.fundedPct, undefined);

  const flags = items.filter((i) => i.meta.kind === 'variance_flag');
  assert.deepEqual(
    flags.map((i) => [i.meta.group, i.meta.direction, i.title]),
    [
      ['Example Group Over', 'over', 'Example Group Over is over'],
      ['Example Group Under', 'under', 'Example Group Under is under'],
    ],
  );
  // At-plan and empty groups get no variance row; the on group is only in the rollup count.
  assert.equal(flags.some((i) => i.meta.group === 'Example Group Empty' || i.meta.group === 'Example Group On'), false);
  assert.ok(flags.every((i) => i.meta.direction === 'over' || i.meta.direction === 'under'));
  assert.ok(items.every((i) => i.status === 'ok'));
  assert.equal(items.some((i) => /not available yet/.test(i.title)), false);
});

test('budget_funding counts a planned group whose label is not safe to emit, and never emits the name', () => {
  const rejected = 'Example Group $ Label';
  const cache = {
    pulledAt: PULLED,
    transactions: [
      {
        id: 'syn-t-rej',
        date: '2026-11-10',
        amount: -60,
        payee: 'Example Shop',
        category: 'Example Spending',
        categoryId: 'syn-cat-1',
        account: FLUSH,
        transfer: false,
      },
      { ...txns[0], date: REF, amount: -5, category: 'Example Spending', categoryId: 'syn-cat-1' },
    ],
    categories: [{ id: 'syn-cat-1', name: 'Example Spending', group: rejected }],
    accounts,
    budgetMonths: ['2026-10', '2026-11', '2026-12'].map((month) => ({
      month,
      categories: [{ id: 'syn-cat-1', name: 'Example Spending', budgeted: 40 }],
    })),
  };
  const { items } = buildFeed({ cache, bills: [], now: NOW, limit: 50 });
  assert.ok(items.every((i) => i.status === 'ok'));
  const funding = item(items, 'budget_funding');
  assert.equal(funding.summary, '1 over, 0 under, 0 on.');
  assert.equal(funding.meta.overGroups, '1');
  assert.equal(funding.meta.underGroups, '0');
  assert.equal(funding.meta.onGroups, '0');
  const flags = items.filter((i) => i.meta.kind === 'variance_flag');
  assert.equal(flags.length, 0);
  const blob = JSON.stringify({ items });
  assert.equal(blob.includes(rejected), false);
  assert.equal(blob.includes('$'), false);
});

test('budget_funding without any group plans says so and emits no tally', () => {
  const cache = { ...cacheBase, budgetMonths: [] };
  const { items } = buildFeed({ cache, bills: [], now: NOW, limit: 50 });
  const funding = item(items, 'budget_funding');
  assert.equal(funding.summary, 'No group plans to compare yet.');
  for (const key of ['overGroups', 'underGroups', 'onGroups']) assert.equal(funding.meta[key], undefined);
  assert.ok(items.every((i) => i.status === 'ok'));
});

test('uncategorized placeholder omits count: no data is not zero', () => {
  const none = buildFeed({ cache: null, now: NOW, limit: 50 });
  const inbox = item(none.items, 'uncategorized');
  assert.equal(inbox.title, 'Category inbox is not available yet');
  assert.equal(inbox.summary, 'No fresh cache to read.');
  assert.equal(inbox.status, 'stub');
  assert.equal(inbox.meta.count, undefined);
  assert.ok(inbox.meta.month);
  const empty = buildFeed({ cache: { ...cacheBase, transactions: [] }, bills: [], now: NOW, limit: 50 });
  assert.equal(item(empty.items, 'uncategorized').meta.count, undefined);
  // A computed zero is still a real count with the zero-count copy.
  const zero = item(buildFeed({ cache: cacheBase, bills: [], now: NOW, limit: 50 }).items, 'uncategorized');
  assert.equal(zero.title, '0 uncategorized');
  assert.equal(zero.meta.count, '0');
});

test('uncategorized: count in title and summary', () => {
  const mk = (n) => ({
    ...cacheBase,
    transactions: [
      ...txns,
      ...Array.from({ length: n }, (_, i) => ({
        id: `syn-u-${i}`,
        date: REF,
        amount: -1,
        payee: 'Example Shop',
        category: null,
        categoryId: null,
        account: FLUSH,
        transfer: false,
      })),
    ],
  });
  const read = (n) => item(buildFeed({ cache: mk(n), bills: [], now: NOW, limit: 50 }).items, 'uncategorized');
  const zero = read(0);
  assert.equal(zero.title, '0 uncategorized');
  assert.equal(zero.summary, 'Nothing is missing a category this month.');
  assert.equal(zero.meta.count, '0');
  const one = read(1);
  assert.equal(one.title, '1 uncategorized');
  assert.equal(one.summary, '1 row this month has no category.');
  const three = read(3);
  assert.equal(three.title, '3 uncategorized');
  assert.equal(three.summary, '3 rows this month have no category.');
  assert.equal(three.meta.count, '3');
  assert.equal(three.meta.month, '2026-11');
});

test('the seal passes on the new copy even when YNAB labels collide with it', () => {
  // Labels that are words in the new templates. They are forbidden strings
  // (4+ chars) but must not seal locked copy.
  const labels = ['Covered', 'Risk', 'Over', 'Under', 'Plan', 'Rows', 'Days', 'Month', 'Category', 'Funding', 'Cash'];
  const cache = {
    ...cacheBase,
    transactions: [
      ...txns,
      ...labels.map((l, i) => ({
        id: `syn-c-${i}`,
        date: REF,
        amount: -1,
        payee: l,
        category: l,
        categoryId: `syn-cat-${l}`,
        account: l,
        transfer: false,
      })),
      { id: 'syn-u', date: REF, amount: -1, payee: 'Example Shop', category: null, categoryId: null, account: FLUSH, transfer: false },
    ],
    categories: [
      ...cacheBase.categories,
      ...labels.map((l) => ({ id: `syn-cat-${l}`, name: l, group: 'Example Group Two' })),
    ],
    accounts: [...accounts, ...labels.map((l, i) => ({ id: `syn-a-${i}`, name: l, closed: false, balance: 10, type: 'checking' }))],
    budgetMonths: ['2026-10', '2026-11', '2026-12'].map((month) => ({
      month,
      categories: [
        { id: 'syn-cat-1', name: 'Example Spending', budgeted: 50 },
        ...labels.map((l) => ({ id: `syn-cat-${l}`, name: l, budgeted: 1 })),
      ],
    })),
  };
  const { items } = buildFeed({ cache, bills, now: NOW, limit: 50 });
  assert.ok(items.every((i) => i.status === 'ok'), JSON.stringify(items.map((i) => i.status)));
  assert.equal(items.some((i) => /not available yet/.test(i.title)), false);
  assert.match(item(items, 'bill_coverage').summary, /^\d+ covered, \d+ at risk, over 14 days\.$/);
  assert.match(item(items, 'budget_funding').summary, /^\d+ over, \d+ under, \d+ on\.$/);
  assert.match(item(items, 'uncategorized').summary, /no category\.$/);
});

test('the deny list is not weakened by the new copy: real leaks still hit', () => {
  const cache = { ...cacheBase };
  const forbidden = sensitiveStrings(cache, bills);
  const { items } = buildFeed({ cache, bills, now: NOW, limit: 50 });
  assert.deepEqual(leakHits(items, forbidden), []);
  const b = item(items, 'bill_coverage');
  const swap = (patch) => items.map((i) => (i === b ? { ...i, ...patch } : i));
  assert.ok(leakHits(swap({ summary: `${b.summary} Example Bill A` }), forbidden).includes('Example Bill A'));
  assert.ok(leakHits(swap({ summary: `${b.summary} ${FLUSH}` }), forbidden).includes(FLUSH));
  assert.ok(leakHits(swap({ summary: `${b.summary} $30` }), forbidden).includes('$'));
  assert.ok(leakHits(swap({ summary: `${b.summary} 12.50` }), forbidden).includes('decimal-amount'));
  assert.ok(leakHits(swap({ summary: '3 covered, 1 at risk, over 14 days. Example Shop' }), forbidden).includes('Example Shop'));
  // A template with a name wedged in is not the locked shape, so it is not scrubbed.
  assert.ok(leakHits(swap({ summary: '3 covered, Example Shop at risk, over 14 days.' }), forbidden).includes('Example Shop'));
  const f = items.find((i) => i.meta.kind === 'budget_funding');
  const swapF = (patch) => items.map((i) => (i === f ? { ...i, ...patch } : i));
  assert.ok(leakHits(swapF({ summary: `${f.summary} Example Shop` }), forbidden).includes('Example Shop'));
  assert.ok(leakHits(swapF({ meta: { ...f.meta, note: SHORT } }), forbidden).includes(SHORT));
});

test('no names or amounts anywhere in the output', () => {
  const cache = { ...cacheBase };
  const { items, fetchedAt, pulledAt } = buildFeed({ cache, bills, now: NOW, limit: 50 });
  const blob = JSON.stringify({ items, fetchedAt, pulledAt });
  for (const forbidden of [
    FLUSH, SHORT, CLOSED, 'Example Bill', 'Example Shop', 'Example Spending', 'Example Unknown',
    'syn-', '1000', '$',
  ]) {
    assert.equal(blob.includes(forbidden), false, forbidden);
  }
  assert.doesNotMatch(blob, /(?<!\d)\d+\.\d{2}(?!\d)/);
  for (const i of items) {
    for (const [key, value] of Object.entries(i.meta)) {
      assert.equal(typeof value, 'string', key);
      // Enums, month/date stamps, group labels, or non-negative integers only.
      if (key.endsWith('Count') || key.endsWith('Groups') || key === 'count' || key === 'windowDays' || key === 'cacheAge') {
        assert.match(value, /^\d+$/, key);
      }
    }
    assert.equal('pulledAt' in i, false);
  }
});

test('pulledAt is its own envelope field; occurredAt stays the newest transaction date', () => {
  const body = buildFeed({ cache: cacheBase, bills, now: NOW, limit: 50 });
  assert.deepEqual(Object.keys(body).sort(), ['fetchedAt', 'items', 'pulledAt']);
  assert.equal(body.pulledAt, PULLED);
  assert.equal(body.fetchedAt, NOW.toISOString());
  assert.ok(body.items.every((i) => i.occurredAt === `${REF}T00:00:00.000Z`));

  // A stale cache keeps its pulledAt so the panel can say how old it is.
  const stale = buildFeed({ cache: { ...cacheBase, pulledAt: '2026-11-01T00:00:00.000Z' }, bills, now: NOW, limit: 50 });
  assert.equal(stale.pulledAt, '2026-11-01T00:00:00.000Z');
  assert.ok(stale.items.every((i) => i.status === 'stub'));

  // Normalized to ISO; unparseable or missing is omitted, not guessed.
  const offset = buildFeed({ cache: { ...cacheBase, pulledAt: '2026-11-20T09:30:00-05:00' }, bills, now: NOW });
  assert.equal(offset.pulledAt, '2026-11-20T14:30:00.000Z');
  for (const pulledAt of [undefined, null, 'not a date', 12345]) {
    const none = buildFeed({ cache: { ...cacheBase, pulledAt }, bills, now: NOW });
    assert.equal('pulledAt' in none, false);
  }
  assert.equal('pulledAt' in buildFeed({ cache: null, now: NOW }), false);

  // Placeholder responses omit pulledAt even when the cache has a timestamp.
  const empty = buildFeed({ cache: { ...cacheBase, transactions: [] }, bills, now: NOW, limit: 50 });
  assert.ok(empty.items.some((i) => i.id === 'bukz:cash_outlook:stub'));
  assert.equal('pulledAt' in empty, false);
  const undated = buildFeed({
    cache: { ...cacheBase, transactions: cacheBase.transactions.map((t) => ({ ...t, date: null })) },
    bills,
    now: NOW,
    limit: 50,
  });
  assert.ok(undated.items.some((i) => i.id === 'bukz:cash_outlook:stub'));
  assert.equal('pulledAt' in undated, false);
});

test('feed http: the response carries pulledAt next to fetchedAt', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-content-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = join(dir, 'transactions.json');
  const billsPath = join(dir, 'bills.json');
  writeFileSync(cachePath, JSON.stringify(cacheBase));
  writeFileSync(billsPath, JSON.stringify(bills));
  const server = await startFeedServer({
    port: 0,
    dataPath: cachePath,
    billsPath,
    apiKey: 'test-content-key',
    now: () => NOW,
  });
  t.after(() => new Promise((done) => server.close(done)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/feed/recent?limit=10`, {
    headers: { Authorization: 'Bearer test-content-key' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.pulledAt, PULLED);
  assert.equal(body.fetchedAt, NOW.toISOString());
  assert.ok(body.items.every((i) => i.status === 'ok'));
  assert.equal(item(body.items, 'bill_coverage').summary, '3 covered, 1 at risk, over 14 days.');
  assert.equal(JSON.stringify(body).includes('test-content-key'), false);
});

test('wire contract: exact meta key names, integer values, no group labels in rollup meta', () => {
  const groupsCache = {
    ...cacheBase,
    categories: [{ id: 'syn-cat-1', name: 'Example Spending', group: 'Example Group One' }],
  };
  const { items } = buildFeed({ cache: groupsCache, bills, now: NOW, limit: 50 });
  const isIntString = (v) => typeof v === 'string' && /^\d+$/.test(v) && Number.isInteger(Number(v));

  const b = item(items, 'bill_coverage');
  assert.ok(Object.hasOwn(b.meta, 'coveredCount') && Object.hasOwn(b.meta, 'atRiskCount'));
  assert.ok(isIntString(b.meta.coveredCount) && isIntString(b.meta.atRiskCount));

  const f = item(items, 'budget_funding');
  for (const key of ['overGroups', 'underGroups', 'onGroups']) {
    assert.ok(Object.hasOwn(f.meta, key), key);
    assert.ok(isIntString(f.meta[key]), key);
  }

  const v = items.filter((i) => i.meta.kind === 'variance_flag');
  assert.ok(v.length >= 1);
  for (const row of v) {
    assert.ok(Object.hasOwn(row.meta, 'direction'));
    assert.ok(row.meta.direction === 'over' || row.meta.direction === 'under');
  }

  // No group label (or any label) appears in the bill or rollup meta, or in the rollup copy.
  const labels = ['Example Group One', 'Example Spending', FLUSH, SHORT];
  for (const it of [b, f]) {
    const text = JSON.stringify([it.meta, it.title, it.summary]);
    for (const label of labels) assert.equal(text.includes(label), false, label);
  }
  // No numeric meta type anywhere: meta stays string-valued per the FeedItem contract.
  for (const it of items) for (const value of Object.values(it.meta)) assert.equal(typeof value, 'string');
});

// ---- bill item is omitted unless a real bills config is loaded ----

const hasBillItem = (items) => items.some((i) => i.meta.kind === 'bill_coverage');
const asDemo = (list) => list.map((b) => ({ ...b, demo: true }));

test('bill item: demo-marked config omits it; the shipped fixture is marked', () => {
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/bills.json', import.meta.url), 'utf8'));
  assert.ok(fixture.length > 0 && fixture.every((b) => b.demo === true));
  assert.equal(billsConfigIsReal(fixture), false);

  for (const list of [asDemo(bills), fixture]) {
    const { items } = buildFeed({ cache: cacheBase, bills: list, now: NOW, limit: 50 });
    assert.equal(hasBillItem(items), false);
    assert.equal(items.every((i) => i.status === 'ok'), true);
    // Other kinds are unchanged.
    for (const kind of ['cash_outlook', 'uncategorized', 'budget_funding']) {
      assert.ok(items.some((i) => i.meta.kind === kind), kind);
    }
  }
  // One marked entry in an otherwise real list makes the config demo.
  const mixed = [...bills.slice(0, 2), { ...bills[2], demo: true }];
  assert.equal(billsConfigIsReal(mixed), false);
  assert.equal(hasBillItem(buildFeed({ cache: cacheBase, bills: mixed, now: NOW }).items), false);
});

test('bill item: a real (unmarked) config emits it', () => {
  assert.equal(billsConfigIsReal(bills), true);
  // `demo: false` and other falsy values are not the marker.
  assert.equal(billsConfigIsReal(bills.map((b) => ({ ...b, demo: false }))), true);
  const { items } = buildFeed({ cache: cacheBase, bills, now: NOW, limit: 50 });
  assert.equal(hasBillItem(items), true);
  assert.equal(item(items, 'bill_coverage').summary, '3 covered, 1 at risk, over 14 days.');
});

test('bill item: missing, unreadable, empty or malformed config omits it', () => {
  for (const missing of [undefined, null, [], {}, 'nope', 0]) {
    const { items } = buildFeed({ cache: cacheBase, bills: missing, now: NOW, limit: 50 });
    assert.equal(hasBillItem(items), false, String(missing));
  }
  assert.equal(billsConfigIsReal(undefined), false);
  assert.equal(billsConfigIsReal([]), false);
  // Fail closed: null, non-object, empty, or unschedulable entries omit the item.
  for (const bad of [[null], [undefined], [{}], ['monthly'], [[]], [bills[0], null], [{ name: 'Example Z', amount: 10 }], [{ cadence: 'weekly' }], [{ cadence: 'annual', dayOfMonth: 20 }]]) {
    assert.equal(billsConfigIsReal(bad), false, JSON.stringify(bad));
    assert.equal(hasBillItem(buildFeed({ cache: cacheBase, bills: bad, now: NOW, limit: 50 }).items), false);
  }
  // Unknown cadence, or monthly/manual with no usable day, is unschedulable.
  const baseBill = { name: 'Example Z', amount: 10, paidFrom: FLUSH, active: true };
  const unschedulable = [
    { ...baseBill, cadence: 'daily', dayOfMonth: 15 },
    { ...baseBill, cadence: 'monthly' },
    { ...baseBill, cadence: 'manual' },
    { ...baseBill, cadence: 'monthly', dayOfMonth: 0 },
    { ...baseBill, cadence: 'monthly', dayOfMonth: 32 },
    { ...baseBill, cadence: 'monthly', dayOfMonth: 15.5 },
    { ...baseBill, cadence: 'monthly', dayOfMonth: '15.5' },
    { ...baseBill, cadence: 'monthly', dayOfMonth: '' },
    { ...baseBill, cadence: 'quarterly', dayOfMonth: 15, month: 0 },
    { ...baseBill, cadence: 'annual', dayOfMonth: 15, month: 13 },
    { ...baseBill, cadence: 'annual', dayOfMonth: 15, month: 6.5 },
    { ...baseBill, cadence: 'quarterly', dayOfMonth: 0, month: 6 },
    { ...baseBill, cadence: '', dayOfMonth: 15 },
    [{ ...baseBill, cadence: 'monthly', dayOfMonth: 15 }, { ...baseBill, cadence: 'daily', dayOfMonth: 15 }],
  ];
  for (const bad of unschedulable) {
    const list = Array.isArray(bad) && !bad.cadence ? bad : [bad];
    assert.equal(billsConfigIsReal(list), false, JSON.stringify(bad));
    const { items } = buildFeed({ cache: cacheBase, bills: list, now: NOW, limit: 50 });
    assert.equal(hasBillItem(items), false);
  }
  // A well-formed bill with a missing amount is still a real config (counts as unchecked, not omitted).
  const variable = [{ ...bills[0], amount: null }];
  assert.equal(billsConfigIsReal(variable), true);
  assert.equal(hasBillItem(buildFeed({ cache: cacheBase, bills: variable, now: NOW, limit: 50 }).items), true);
  // Known cadences with valid integers (including numeric strings) still pass.
  assert.equal(billsConfigIsReal([{ ...baseBill, cadence: 'monthly', dayOfMonth: '15' }]), true);
  assert.equal(billsConfigIsReal([{ ...baseBill, cadence: 'manual', dayOfMonth: 1 }]), true);
  assert.equal(billsConfigIsReal([{ ...baseBill, cadence: 'quarterly', dayOfMonth: 31, month: 12 }]), true);
  assert.equal(billsConfigIsReal([{ ...baseBill, dayOfMonth: 15 }]), true); // omitted cadence is monthly
});

test('feed http: demo, missing and no bills path omit the bill item; a real file emits it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-content-bills-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = join(dir, 'transactions.json');
  writeFileSync(cachePath, JSON.stringify(cacheBase));
  const demoPath = join(dir, 'demo-bills.json');
  writeFileSync(demoPath, JSON.stringify(asDemo(bills)));
  const realPath = join(dir, 'real-bills.json');
  writeFileSync(realPath, JSON.stringify(bills));

  const read = async (billsPath) => {
    const server = await startFeedServer({ port: 0, dataPath: cachePath, billsPath, apiKey: 'test-content-key', now: () => NOW });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/feed/recent?limit=10`, {
        headers: { Authorization: 'Bearer test-content-key' },
      });
      assert.equal(res.status, 200);
      return (await res.json()).items;
    } finally {
      await new Promise((done) => server.close(done));
    }
  };
  assert.equal(hasBillItem(await read(demoPath)), false);
  assert.equal(hasBillItem(await read(join(dir, 'absent.json'))), false);
  assert.equal(hasBillItem(await read(undefined)), false);
  assert.equal(hasBillItem(await read(realPath)), true);
});
