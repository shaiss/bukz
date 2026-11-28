import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, dirname, join } from 'node:path';

import {
  normalizePayee,
  similarity,
  p2pReview,
  isTrainable,
  buildHistoryIndex,
  propose,
  matchBacklog,
  evaluateHoldout,
  DEFAULT_CONFIDENCE_THRESHOLD,
} from '../src/analysis/payee-match.mjs';
import { run as runCommand } from '../src/commands/payee-match.mjs';

// All data here is synthetic (fixtures/generate-payee-match.mjs); no real books.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fx = JSON.parse(readFileSync(resolve(ROOT, 'fixtures/payee-match.json'), 'utf8'));
const rules = JSON.parse(readFileSync(resolve(ROOT, 'fixtures/payee-match-rules.json'), 'utf8'));
const categoryNames = new Set(fx.categories.map((c) => c.name));
const CLI = ['bin/bukz.mjs', 'payee-match', '--in', 'fixtures/payee-match.json', '--rules', 'fixtures/payee-match-rules.json'];

const backlog = () => matchBacklog(fx.transactions, fx.transactions, { categoryNames, rules });
const find = (res, payee) => res.payees.find((p) => p.payee === payee);

// ── normalizePayee ───────────────────────────────────────────────────────
test('normalizePayee: processor prefix keeps the merchant, drops store number and state', () => {
  assert.equal(normalizePayee('SQ *EXAMPLE COFFEE #482 PA'), 'example coffee');
  assert.equal(normalizePayee('TST* Example Burger'), 'example burger');
  assert.equal(normalizePayee('Example Hardware #12'), 'example hardware');
});

test('normalizePayee: non-processor "X*REF" keeps X and drops the reference code', () => {
  assert.equal(normalizePayee('EXAMPLE MKTP US*2K3AB9XY0 800-555-0100 WA'), 'example mktp us');
});

test('normalizePayee: case, punctuation and apostrophes collapse; empty-safe', () => {
  assert.equal(normalizePayee("Example's  Sporting-Goods, Inc."), 'examples sporting goods inc');
  assert.equal(normalizePayee('A & B Supply'), 'a and b supply');
  assert.equal(normalizePayee(null), '');
  assert.equal(normalizePayee(''), '');
  assert.equal(normalizePayee('#### 123'), '');
});

test('normalizePayee: a state-like word is kept when it is the whole name', () => {
  assert.equal(normalizePayee('Example IN'), 'example in');
  assert.equal(normalizePayee('Example Shop IN'), 'example shop');
});

// ── similarity ───────────────────────────────────────────────────────────
test('similarity: identical = 1, disjoint = 0, near variants high, symmetric', () => {
  assert.equal(similarity('example coffee', 'example coffee'), 1);
  assert.equal(similarity('', 'x'), 0);
  assert.equal(similarity('aaaa', 'zzzz'), 0);
  assert.ok(similarity('example hardware store', 'example hardware stores') > 0.9);
  assert.equal(similarity('example coffee', 'coffee example'), similarity('coffee example', 'example coffee'));
  assert.ok(similarity('example coffee', 'unrelated merchant') < 0.4);
});

// ── person-to-person detection ───────────────────────────────────────────
test('p2pReview: zelle/venmo/cash app/paypal/apple cash/p2p in payee are review', () => {
  for (const payee of [
    'Zelle payment to Example Person', 'VENMO *EXAMPLE', 'Cash App*Example', 'CASHAPP EXAMPLE',
    'PAYPAL *EXAMPLE SHOP', 'Apple Cash Example', 'Square Cash Example', 'Example P2P payment',
  ]) {
    assert.deepEqual(p2pReview({ payee }), { reason: 'p2p', field: 'payee' }, payee);
  }
});

test('p2pReview: transfer-like payees are review; checks bank payee and memo too', () => {
  assert.deepEqual(p2pReview({ payee: 'Online transfer to Example Person' }), { reason: 'transfer-like', field: 'payee' });
  assert.deepEqual(p2pReview({ payee: 'Example', importPayeeNameOriginal: 'ZELLE FROM EXAMPLE' }), { reason: 'p2p', field: 'importPayee' });
  assert.deepEqual(p2pReview({ payee: 'Example', memo: 'sent via Venmo' }), { reason: 'p2p', field: 'memo' });
  // a memo mentioning "transfer" alone is not enough (memos are free text)
  assert.equal(p2pReview({ payee: 'Example', memo: 'transfer of ownership paperwork' }), null);
});

test('p2pReview: ordinary merchants are not flagged (word boundaries)', () => {
  for (const payee of ['Example Grocer', 'Zeller Hardware', 'Cashew Cafe', 'Example Transferwear Outlet']) {
    assert.equal(p2pReview({ payee, memo: '' }), null, payee);
  }
});

test('p2pReview: typographic P2P variants always go to review', () => {
  for (const payee of [
    'PP *Example Person',
    'PP *EXAMPLE SHOP',
    'PP*Example Person',
    'CASH  APP*Example Person',
    'CASH  APP Example Person',
    'cash-app Example Person',
    'Cash-App*Example Person',
    'Pay Pal *Example Person',
    'Pay Pal Example',
  ]) {
    assert.deepEqual(p2pReview({ payee }), { reason: 'p2p', field: 'payee' }, payee);
  }
});

test('p2pReview wins over a curated rule or high-confidence history when memo or importPayee hits', () => {
  const hist = Array.from({ length: 8 }, (_, i) => ({
    id: `h${i}`, date: `2026-01-0${i + 1}`, payee: 'Example Grocer',
    category: 'Groceries', categoryId: 'g', approved: true, transfer: false,
  }));
  const idx = buildHistoryIndex(hist);
  const rules = [{ payee: 'Example Grocer', category: 'Groceries', active: true }];
  const memoHit = propose(
    { payee: 'Example Grocer', category: null, memo: 'sent via Venmo' },
    idx,
  );
  const importHit = propose(
    { payee: 'Example Grocer', category: null, importPayeeNameOriginal: 'ZELLE FROM EXAMPLE' },
    idx,
  );
  assert.deepEqual(memoHit, { status: 'review', reason: 'p2p', field: 'memo' });
  assert.deepEqual(importHit, { status: 'review', reason: 'p2p', field: 'importPayee' });

  const curatedMemo = matchBacklog(
    hist,
    [{ id: 'u1', date: '2026-02-01', payee: 'Example Grocer', category: null, memo: 'sent via Venmo' }],
    { rules },
  );
  assert.equal(curatedMemo.payees[0].status, 'review');
  assert.equal(curatedMemo.payees[0].proposal, undefined);
  assert.deepEqual(curatedMemo.payees[0].review, { reason: 'p2p', field: 'memo' });

  const curatedImport = matchBacklog(
    hist,
    [{ id: 'u2', date: '2026-02-01', payee: 'Example Grocer', category: null, importPayeeNameOriginal: 'ZELLE FROM EXAMPLE' }],
    { rules },
  );
  assert.equal(curatedImport.payees[0].status, 'review');
  assert.equal(curatedImport.payees[0].proposal, undefined);
  assert.deepEqual(curatedImport.payees[0].review, { reason: 'p2p', field: 'importPayee' });
});

// ── training eligibility ─────────────────────────────────────────────────
test('isTrainable: only approved, categorized, non-transfer, non-P2P rows in a real category', () => {
  const ok = { payee: 'Example', category: 'Groceries', categoryId: 'c', approved: true, transfer: false };
  assert.equal(isTrainable(ok, categoryNames), true);
  assert.equal(isTrainable({ ...ok, approved: false }, categoryNames), false);
  assert.equal(isTrainable({ ...ok, approved: undefined }, categoryNames), false);
  assert.equal(isTrainable({ ...ok, transfer: true }, categoryNames), false);
  assert.equal(isTrainable({ ...ok, payee: 'Zelle to Example' }, categoryNames), false);
  assert.equal(isTrainable({ ...ok, category: 'Retired Category' }, categoryNames), false);
  assert.equal(isTrainable({ ...ok, category: 'Uncategorized' }, categoryNames), false);
  assert.equal(isTrainable({ ...ok, categoryId: null }, categoryNames), false);
  assert.equal(isTrainable({ ...ok, payee: null }, categoryNames), false);
});

// ── planted proposals (fixtures/generate-payee-match.mjs) ────────────────
test('M1 history-exact: dominance × support confidence, with evidence', () => {
  const p = find(backlog(), 'Example Grocer');
  assert.equal(p.status, 'proposed');
  assert.equal(p.uncategorizedCount, 2);
  assert.deepEqual(p.proposal, {
    category: 'Groceries', confidence: 0.875, rule: 'history-exact', evidence: { support: 6, categoryCount: 6 },
  });
});

test('M2 history-normalized: processor prefix + store number + state collapse to the history payee', () => {
  const p = find(backlog(), 'SQ *EXAMPLE COFFEE #482 PA');
  assert.equal(p.proposal.rule, 'history-normalized');
  assert.equal(p.proposal.category, 'Dining');
  assert.equal(p.proposal.evidence.similarTo, 'Example Coffee');
});

test('M3 history-fuzzy: near-miss merchant string carries similarity and the payee it resembles', () => {
  const p = find(backlog(), 'Example Hardware Stores');
  assert.equal(p.proposal.rule, 'history-fuzzy');
  assert.equal(p.proposal.category, 'Home');
  assert.equal(p.proposal.evidence.similarTo, 'Example Hardware Store');
  assert.ok(p.proposal.evidence.similarity > 0.9 && p.proposal.evidence.similarity < 1);
  assert.ok(p.proposal.confidence < p.proposal.evidence.similarity); // similarity × shrunk dominance
});

test('M4 split-history payee is listed as a low-confidence lead by default, hidden only by --min-confidence', () => {
  const listed = find(backlog(), 'Example Superstore');
  assert.equal(listed.status, 'proposed');
  assert.equal(listed.proposal.confidence, 0.5);
  assert.equal(listed.proposal.lowConfidence, true);
  assert.ok(listed.proposal.confidence < DEFAULT_CONFIDENCE_THRESHOLD);
  assert.ok(backlog().summary.lowConfidence >= 1);
  const res = matchBacklog(fx.transactions, fx.transactions, { categoryNames, rules, minConfidence: 0.6 });
  assert.equal(find(res, 'Example Superstore').status, 'belowMinConfidence');
  assert.equal(find(res, 'Example Superstore').proposal.category, 'Groceries');
  assert.equal(res.summary.belowMinConfidence, 1);
  assert.equal(res.summary.proposed, backlog().summary.proposed - 1);
  assert.equal(res.summary.lowConfidence, backlog().summary.lowConfidence - listed.uncategorizedCount);
});

test('M5 person-to-person is review and never carries a category', () => {
  const res = backlog();
  const p2p = [
    'Zelle payment to Pat Example', 'Venmo Example Person', 'CASH APP*Example Person',
    'PAYPAL *EXAMPLE SHOP', 'Online wire transfer to Example Person', 'Example Person',
  ];
  for (const payee of p2p) {
    const g = find(res, payee);
    assert.equal(g.status, 'review', payee);
    assert.equal(g.proposal, undefined, payee);
    assert.ok(g.review.reason && g.review.field);
  }
  assert.equal(find(res, 'Example Person').review.field, 'memo');
  assert.equal(res.summary.review, p2p.length);
});

test('M5 approved P2P history does not train: no fuzzy path from a Zelle row to Gifts', () => {
  const idx = buildHistoryIndex(fx.transactions, { categoryNames });
  assert.equal(idx.exact.has('Zelle payment to Sam Example'), false);
  assert.equal([...idx.norm.keys()].some((k) => k.includes('zelle')), false);
  // even an EXACT payee with approved history is review once it looks P2P
  const hist = Array.from({ length: 5 }, (_, i) => ({
    id: `h${i}`, date: `2026-01-0${i + 1}`, payee: 'Zelle Example', category: 'Gifts', categoryId: 'g', approved: true, transfer: false,
  }));
  const idx2 = buildHistoryIndex(hist);
  assert.equal(propose({ payee: 'Zelle Example', category: null }, idx2).status, 'review');
});

test('M6 no history → none', () => {
  assert.equal(find(backlog(), 'Totally Novel Merchant').status, 'none');
});

test('M7 curated rules: exact and normalized, without any history', () => {
  const res = backlog();
  assert.deepEqual(find(res, 'Example Utility Co').proposal, {
    category: 'Utilities', confidence: 0.99, rule: 'curated-exact', evidence: { note: 'Synthetic curated rule' },
  });
  const n = find(res, 'EXAMPLE INSURANCE #9981').proposal;
  assert.equal(n.rule, 'curated-normalized');
  assert.equal(n.confidence, 0.95);
  assert.equal(n.category, 'Insurance');
});

test('M7 inactive curated rules and rules naming a category outside the budget are ignored', () => {
  const idx = buildHistoryIndex([]);
  const txn = { payee: 'Example Inactive', category: null };
  assert.equal(matchBacklog([txn], [txn], { rules }).payees[0].status, 'none');
  const r = matchBacklog([{ id: 'x', date: '2026-01-01', payee: 'Example Utility Co', category: null }], [{ id: 'x', date: '2026-01-01', payee: 'Example Utility Co', category: null }], { rules, categoryNames: new Set(['Other']) });
  assert.equal(r.payees[0].status, 'none');
  assert.equal(idx.trained, 0);
});

test('M8/M9 unapproved history and categories missing from the budget never train', () => {
  const res = backlog();
  assert.equal(find(res, 'Example Pharmacy').status, 'none');
  assert.equal(find(res, 'Example Gym').status, 'none');
});

test('M10/M11 transfers are skipped; accounts rank by uncategorized count', () => {
  const res = backlog();
  assert.equal(res.payees.some((p) => /Transfer/.test(p.payee)), false);
  assert.deepEqual(res.accounts.map((a) => [a.account, a.uncategorized]), [['Demo Checking', 13], ['Demo Card', 3]]);
  assert.equal(res.summary.uncategorizedRows, 16);
  assert.deepEqual(res.summary.byRule, {
    'curated-exact': 1, 'curated-normalized': 1, 'history-exact': 3, 'history-fuzzy': 1, 'history-normalized': 1,
  });
  // payees are ordered by account rank first, then uncategorized count desc
  const firstCard = res.payees.findIndex((p) => p.account === 'Demo Card');
  assert.ok(res.payees.slice(0, firstCard).every((p) => p.account === 'Demo Checking'));
  assert.ok(res.payees.slice(firstCard).every((p) => p.account === 'Demo Card'));
  assert.equal(res.payees[0].payee, 'Example Grocer'); // 2 rows beats the 1-row payees
});

test('status counts add up per account and in total', () => {
  const res = backlog();
  for (const a of res.accounts) assert.equal(a.proposed + a.review + a.none + a.belowMinConfidence, a.uncategorized);
  const s = res.summary;
  assert.equal(s.proposed + s.review + s.none + s.belowMinConfidence, s.uncategorizedRows);
});

test('backlog uses the shared isUncategorized helper (named "Uncategorized" rows count)', () => {
  const rows = [
    ...Array.from({ length: 3 }, (_, i) => ({ id: `h${i}`, date: `2026-01-0${i + 1}`, payee: 'Example Grocer', category: 'Groceries', categoryId: 'g', approved: true, transfer: false })),
    { id: 'u1', date: '2026-02-01', payee: 'Example Grocer', category: 'Uncategorized', categoryId: 'u', approved: false, transfer: false },
    { id: 'u2', date: '2026-02-02', payee: 'Example Grocer', category: 'Groceries', categoryId: null, approved: false, transfer: false },
    { id: 'ok', date: '2026-02-03', payee: 'Example Grocer', category: 'Groceries', categoryId: 'g', approved: false, transfer: false },
  ];
  const res = matchBacklog(rows, rows, {});
  assert.deepEqual(res.payees[0].txnIds, ['u1', 'u2']);
});

test('output is deterministic regardless of input row order', () => {
  const a = JSON.stringify(backlog());
  const shuffled = [...fx.transactions].reverse();
  const b = JSON.stringify(matchBacklog(shuffled, shuffled, { categoryNames, rules }));
  assert.equal(a, b);
});

test('review.field is chosen by stable transaction id, not input order', () => {
  const rows = [
    { id: 'z-later', date: '2026-02-02', payee: 'Example Person', account: 'Demo Checking', category: null, memo: 'sent via Venmo', transfer: false },
    { id: 'a-first', date: '2026-02-01', payee: 'Example Person', account: 'Demo Checking', category: null, importPayeeNameOriginal: 'ZELLE FROM EXAMPLE', transfer: false },
  ];
  const forward = matchBacklog(rows, rows, {});
  const backward = matchBacklog([...rows].reverse(), [...rows].reverse(), {});
  assert.equal(forward.payees[0].status, 'review');
  assert.deepEqual(forward.payees[0].review, { reason: 'p2p', field: 'importPayee' });
  assert.deepEqual(forward.payees[0].review, backward.payees[0].review);
  assert.deepEqual(forward.payees[0].txnIds, ['a-first', 'z-later']);
  assert.equal(forward.payees[0]._reviewTxnId, undefined);
});

test('near-tied neighbours in different categories lower confidence rather than picking one silently', () => {
  const mk = (id, date, payee, category) => ({ id, date, payee, category, categoryId: category, approved: true, transfer: false });
  const hist = [
    mk('1', '2026-01-01', 'Example Shop North', 'Alpha'), mk('2', '2026-01-02', 'Example Shop North', 'Alpha'),
    mk('3', '2026-01-03', 'Example Shop South', 'Beta'), mk('4', '2026-01-04', 'Example Shop South', 'Beta'),
  ];
  const idx = buildHistoryIndex(hist);
  const p = propose({ payee: 'Example Shop East', category: null }, idx, { minSimilarity: 0.7 });
  assert.equal(p.status, 'proposed');
  assert.equal(p.evidence.neighbours, 2);
  assert.equal(p.evidence.support, 4);
  assert.equal(p.evidence.categoryCount, 2);
  assert.ok(p.confidence < 0.55);
});

test('fuzzy requires a shared significant token (no match on bigram overlap alone)', () => {
  const hist = Array.from({ length: 3 }, (_, i) => ({ id: `h${i}`, date: `2026-01-0${i + 1}`, payee: 'abcdefgh', category: 'A', categoryId: 'a', approved: true, transfer: false }));
  const idx = buildHistoryIndex(hist);
  assert.equal(propose({ payee: 'abcdefgx', category: null }, idx, { minSimilarity: 0.5 }).status, 'none');
});

// ── holdout evaluation ───────────────────────────────────────────────────
const row = (i, payee, category, extra = {}) => ({
  id: `e${String(i).padStart(2, '0')}`, date: `2026-03-${String(i).padStart(2, '0')}`, payee, category,
  categoryId: category, approved: true, transfer: false, ...extra,
});

test('evaluateHoldout: temporal split, exact hand-checked precision and coverage', () => {
  const rows = [
    ...[1, 2, 3, 4].map((i) => row(i, 'Example A', 'X')),
    ...[5, 6, 7, 8].map((i) => row(i, 'Example B', 'Y')),
    row(9, 'Example A', 'X'), // correct
    row(10, 'Example A', 'Z'), // proposed X → wrong
    row(9, 'Zelle Example', 'Gifts', { id: 'p2p' }), // in the test window, never evaluated
    { ...row(11, 'Example C', null), approved: false }, // uncategorized: not history at all
  ];
  const e = evaluateHoldout(rows, { holdout: 0.2 });
  assert.equal(e.method, 'temporal-holdout');
  assert.equal(e.trainRows, 8);
  assert.equal(e.testRows, 2);
  assert.equal(e.testWindowStart, '2026-03-09');
  assert.equal(e.p2pExcludedRows, 1);
  assert.equal(e.unproposed, 0);
  // history-exact confidence = (4+1)/(4+2) = 0.833
  assert.deepEqual(e.overall.byThreshold['0.80'], { proposed: 2, correct: 1, precision: 0.5, coverage: 1 });
  assert.deepEqual(e.overall.byThreshold['0.90'], { proposed: 0, correct: 0, precision: null, coverage: 0 });
  assert.equal(e.novelPayee.eligible, 0);
  assert.equal(e.byRule['history-exact'].byThreshold['0.50'].proposed, 2);
});

test('evaluateHoldout: a test payee absent from training is novel, and unmatched rows are counted', () => {
  const rows = [
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => row(i, 'Example A', 'X')),
    row(9, 'Totally Different Name', 'X'),
    row(10, 'Example A', 'X'),
  ];
  const e = evaluateHoldout(rows, { holdout: 0.2 });
  assert.equal(e.novelPayee.eligible, 1);
  assert.equal(e.unproposed, 1);
  assert.equal(e.overall.byThreshold['0.50'].proposed, 1);
  assert.equal(e.overall.byThreshold['0.50'].coverage, 0.5);
});

test('evaluateHoldout: never leaks test rows into training (a test-only payee cannot be proposed)', () => {
  const rows = [
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => row(i, 'Example A', 'X')),
    row(9, 'Example Only Later', 'X'),
    row(10, 'Example Only Later', 'X'),
  ];
  const e = evaluateHoldout(rows, { holdout: 0.2 });
  assert.equal(e.testRows, 2);
  assert.equal(e.overall.byThreshold['0.50'].proposed, 0);
  assert.equal(e.unproposed, 2);
});

test('evaluateHoldout: scopeIds restricts the test rows only; training stays global', () => {
  const rows = [
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => row(i, 'Example A', 'X')),
    row(9, 'Example A', 'X'), row(10, 'Example A', 'X'),
  ];
  const e = evaluateHoldout(rows, { holdout: 0.2, scopeIds: ['e09'] });
  assert.equal(e.trainRows, 8);
  assert.equal(e.testRows, 1);
});

test('evaluateHoldout: deterministic under input reordering; rejects a bad --holdout', () => {
  const rows = [...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => row(i, `Example ${i % 3}`, i % 2 ? 'X' : 'Y')), row(9, 'Example 1', 'X'), row(10, 'Example 2', 'Y')];
  assert.deepEqual(evaluateHoldout(rows, {}), evaluateHoldout([...rows].reverse(), {}));
  for (const h of [0, 1, -0.1, 1.5]) assert.throws(() => evaluateHoldout(rows, { holdout: h }), /--holdout/);
});

test('evaluateHoldout on the fixture: pinned aggregates', () => {
  const e = evaluateHoldout(fx.transactions, { categoryNames, rules });
  assert.equal(e.trainRows + e.testRows, 19);
  assert.equal(e.trainRows, 15);
  assert.equal(e.testRows, 4);
  for (const [t, v] of Object.entries(e.overall.byThreshold)) {
    assert.ok(v.correct <= v.proposed, t);
    assert.ok(v.proposed <= e.overall.eligible, t);
  }
  assert.deepEqual(e.overall.byThreshold['0.50'], { proposed: 4, correct: 2, precision: 0.5, coverage: 1 });
});

test('evaluateHoldout applies curated rules when loaded; history stays train-only', () => {
  const rows = [
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => row(i, 'Example A', 'X')),
    row(9, 'Example Utility Co', 'Utilities'),
    row(10, 'Example A', 'X'),
  ];
  const without = evaluateHoldout(rows, { holdout: 0.2 });
  assert.equal(without.overall.byThreshold['0.50'].proposed, 1);
  assert.equal(without.unproposed, 1);
  const withRules = evaluateHoldout(rows, {
    holdout: 0.2,
    rules: [{ payee: 'Example Utility Co', category: 'Utilities' }],
  });
  assert.equal(withRules.trainRows, 8);
  assert.equal(withRules.overall.byThreshold['0.50'].proposed, 2);
  assert.equal(withRules.unproposed, 0);
  assert.ok(withRules.byRule['curated-exact']);
});

// ── command ──────────────────────────────────────────────────────────────
const cli = (extra = [], args = CLI) =>
  spawnSync(process.execPath, [...args, ...extra], { cwd: ROOT, encoding: 'utf8' });

test('CLI: JSON on stdout led by meta; proposals only, with the no-write note', () => {
  const r = cli();
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.meta.provider, 'fixture');
  assert.match(o.note, /Nothing was written/);
  assert.match(o.note, /no batch apply/i);
  assert.equal(o.query.minConfidence, 0);
  assert.equal(o.query.confidenceThreshold, 0.7);
  assert.equal(o.summary.uncategorizedRows, 16);
  assert.equal(o.payeesListed.total, o.payees.length);
  assert.ok(o.evaluation);
  for (const g of o.payees) {
    assert.ok(['proposed', 'review', 'none', 'belowMinConfidence'].includes(g.status));
    if (g.status === 'review') assert.equal(g.proposal, undefined);
    if (g.proposal) {
      assert.ok(g.proposal.confidence >= 0 && g.proposal.confidence <= 1 && g.proposal.rule);
      if (g.proposal.confidence < 0.7) assert.equal(g.proposal.lowConfidence, true);
      else assert.equal(g.proposal.lowConfidence, undefined);
    }
  }
  const low = o.payees.filter((g) => g.status === 'proposed' && g.proposal.lowConfidence);
  assert.ok(low.length >= 1);
  assert.equal(o.summary.lowConfidence, low.reduce((n, g) => n + g.uncategorizedCount, 0));
});

test('CLI: --account filters the backlog (repeatable); history stays global', () => {
  const o = JSON.parse(cli(['--account', 'Demo Card']).stdout);
  assert.equal(o.summary.uncategorizedRows, 3);
  assert.deepEqual(o.query.accounts, ['Demo Card']);
  // the fuzzy match on Demo Card still learns from Demo Checking history
  assert.equal(o.payees.find((p) => p.payee === 'Example Hardware Stores').proposal.rule, 'history-fuzzy');
  const both = JSON.parse(cli(['--account', 'Demo Card', '--account', 'Demo Checking']).stdout);
  assert.equal(both.summary.uncategorizedRows, 16);
});

test('CLI: --top caps the listing but not the summary; --no-evaluate skips the report', () => {
  const o = JSON.parse(cli(['--top', '2', '--no-evaluate']).stdout);
  assert.equal(o.payees.length, 2);
  assert.deepEqual(o.payeesListed, { listed: 2, total: 15 });
  assert.equal(o.summary.uncategorizedRows, 16);
  assert.equal(o.evaluation, null);
});

test('CLI: --min-confidence groups are excluded from the listing before --top is applied', () => {
  const o = JSON.parse(cli(['--min-confidence', '0.6', '--top', '100', '--no-evaluate']).stdout);
  assert.ok(o.payees.every((g) => g.status !== 'belowMinConfidence'));
  assert.equal(o.summary.belowMinConfidence, 1);
  assert.equal(o.payeesListed.total, 14); // 15 groups minus the hidden Superstore group
  const capped = JSON.parse(cli(['--min-confidence', '0.6', '--top', '3', '--no-evaluate']).stdout);
  assert.equal(capped.payees.length, 3);
  assert.ok(capped.payees.every((g) => g.status !== 'belowMinConfidence'));
  assert.deepEqual(capped.payeesListed, { listed: 3, total: 14 });
  // a qualifying group is not pushed out by a below-threshold group
  assert.ok(capped.payees.every((g) => g.proposal ? g.proposal.confidence >= 0.6 : true));
});

test('CLI: an empty categories array trains nothing; a missing key still trains', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-pm-cats-'));
  const hist = {
    id: 'h1', date: '2026-01-01', amount: -10, payee: 'Example Unique Shop',
    category: 'Groceries', categoryId: 'g', account: 'Demo Checking', memo: '',
    status: 'cleared', approved: true, transfer: false, provider: 'fixture',
  };
  const open = {
    id: 'u1', date: '2026-02-01', amount: -10, payee: 'Example Unique Shop',
    category: null, categoryId: null, account: 'Demo Checking', memo: '',
    status: 'cleared', approved: false, transfer: false, provider: 'fixture',
  };
  const base = { pulledAt: '2026-01-01T00:00:00.000Z', provider: 'fixture', since: '2026-01-01' };
  const emptyPath = join(dir, 'empty.json');
  const missingPath = join(dir, 'missing.json');
  writeFileSync(emptyPath, JSON.stringify({ ...base, categories: [], transactions: [hist, open] }));
  writeFileSync(missingPath, JSON.stringify({ ...base, transactions: [hist, open] }));
  const empty = JSON.parse(cli(['--no-evaluate'], ['bin/bukz.mjs', 'payee-match', '--in', emptyPath]).stdout);
  assert.equal(empty.summary.historyRowsUsed, 0);
  assert.equal(empty.payees[0].status, 'none');
  const missing = JSON.parse(cli(['--no-evaluate'], ['bin/bukz.mjs', 'payee-match', '--in', missingPath]).stdout);
  assert.equal(missing.summary.historyRowsUsed, 1);
  assert.equal(missing.payees[0].status, 'proposed');
  assert.equal(missing.payees[0].proposal.category, 'Groceries');
});

test('CLI: bad arguments fail with a clear message and non-zero exit', () => {
  for (const [extra, re] of [
    [['--min-confidence', '1.5'], /--min-confidence/],
    [['--min-similarity', ''], /Expected a number/],
    [['--holdout', '0'], /--holdout/],
    [['--top', '0'], /--top/],
    [['--top', '2.5'], /--top/],
    [['--account', 'No Such Account'], /No account matches/],
  ]) {
    const r = cli(extra);
    assert.notEqual(r.status, 0, extra.join(' '));
    assert.match(r.stderr, re);
  }
});

test('CLI: runs end to end without a network (no provider calls)', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('payee-match must not touch the network'); };
  const logs = [];
  const realLog = console.log;
  console.log = (s) => logs.push(s);
  try {
    await runCommand(['--in', 'fixtures/payee-match.json']);
  } finally {
    console.log = realLog;
    globalThis.fetch = realFetch;
  }
  const o = JSON.parse(logs.join('\n'));
  assert.equal(o.summary.uncategorizedRows, 16); // ran end to end with no provider/network
});

test('no write path: sources import no provider/writer and never reference --yes', () => {
  for (const f of ['src/analysis/payee-match.mjs', 'src/commands/payee-match.mjs']) {
    const src = readFileSync(resolve(ROOT, f), 'utf8');
    assert.doesNotMatch(src, /providers\//, f);
    assert.doesNotMatch(src, /writeFileSync|renameSync|saveCache|saveConfig|fetch\(|recategorize\(/, f);
    assert.doesNotMatch(src, /opts\.yes|opts\.apply|'yes'|'apply'/, f);
  }
});

test('help lists payee-match and says it never writes', () => {
  const help = execFileSync(process.execPath, ['bin/bukz.mjs', 'help'], { cwd: ROOT, encoding: 'utf8' });
  assert.match(help, /payee-match/);
  assert.match(help, /proposals only/);
});

// ── fixtures stay in lockstep with their generator ───────────────────────
test('fixtures/payee-match*.json match what the generator writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bukz-pm-'));
  execFileSync(process.execPath, ['fixtures/generate-payee-match.mjs', dir], { cwd: ROOT });
  for (const f of ['payee-match.json', 'payee-match-rules.json']) {
    assert.equal(readFileSync(join(dir, f), 'utf8'), readFileSync(resolve(ROOT, 'fixtures', f), 'utf8'), f);
  }
});

test('fixtures contain only synthetic names (example-style payees)', () => {
  for (const t of fx.transactions) {
    assert.match(t.payee, /example|novel merchant|^transfer :/i, t.payee);
  }
});
