import { isUncategorized } from './categorization.mjs';

// Fuzzy payee → category PROPOSALS for the uncategorized backlog.
//
// PROPOSE ONLY. Nothing in this module (or its command) writes anywhere: it
// reads the cache and returns leads. A human applies a proposal per row with
// `recategorize` (dry-run first, `--yes` only after explicit OK).
//
// Evidence ladder, strongest first (the first rule that fires wins):
//   curated-exact        exact payee in the curated rule set (config/rules.json)
//   curated-normalized   normalized payee equals a curated rule's normalized payee
//   history-exact        same raw payee, previously categorized AND approved
//   history-normalized   same normalized payee (merchant variants: store #,
//                        processor prefix, reference codes, city/state tails)
//   history-fuzzy        character-bigram similarity to a previously
//                        categorized payee (>= minSimilarity, shares a token)
// Person-to-person money (Zelle, Venmo, Cash App, PayPal, Apple Cash, transfers
// to people) is NEVER matched to a category: it is reported as `review`.
//
// Confidence is a deterministic score in [0,1], not a probability:
//   shrunk(top, n) = (top+1) / (n+2)    dominance of the top category (Laplace), shrunk
//                                       toward 0.5 for thin history (n = rows)
//   curated-exact 0.99, curated-normalized 0.95
//   history-exact = shrunk, history-normalized = 0.95 * shrunk
//   history-fuzzy = similarity * shrunk (pooled over near-tied neighbours)
// Its calibration is measured, not assumed: `evaluateHoldout` reports precision
// and coverage per threshold against approved history.

export const DEFAULT_MIN_SIMILARITY = 0.8;
// Labeling cutoff only: proposals below this stay listed, marked lowConfidence.
// It does not hide rows. `--min-confidence` is the optional hide filter (default 0).
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.7;
export const THRESHOLDS = [0.5, 0.6, 0.7, 0.8, 0.9, 0.95];

// ── person-to-person detection ───────────────────────────────────────────
// Spacing and hyphen variants, plus the PayPal processor prefix "PP *".
// cash[\s-]*app covers cashapp, "cash app", "CASH  APP" and "cash-app";
// pay[\s-]*pal covers paypal, "Pay Pal" and "pay-pal".
const P2P_RE =
  /\b(?:zelle|venmo|cash[\s-]*app|square[\s-]*cash|pay[\s-]*pal|apple[\s-]*cash|popmoney|quickpay|p2p|peer[\s-]?to[\s-]?peer)\b|\bpp\s*\*/i;
const TRANSFERISH_RE = /\b(transfer|xfer|wire)\b/i;

// Returns null, or { reason, field } for the first field that looks like P2P /
// a transfer to a person. Checks the payee, the bank's original payee text and
// the memo. Deliberately over-inclusive: a false `review` costs a human glance;
// a false category on money sent to a person costs more. PayPal is always
// `review` because merchant-vs-person is not decidable from the payee string.
export function p2pReview(txn) {
  const fields = [
    ['payee', txn.payee],
    ['importPayee', txn.importPayeeNameOriginal],
    ['memo', txn.memo],
  ];
  for (const [field, value] of fields) {
    if (typeof value !== 'string' || !value) continue;
    if (P2P_RE.test(value)) return { reason: 'p2p', field };
    if (field !== 'memo' && TRANSFERISH_RE.test(value)) return { reason: 'transfer-like', field };
  }
  return null;
}

// ── normalization ────────────────────────────────────────────────────────
// Processor/aggregator prefixes whose *suffix* is the merchant ("SQ *SHOP").
const PROCESSOR_PREFIXES = new Set(['sq', 'tst', 'pp', 'gglpay', 'pos', 'sp', 'ic']);
const US_STATES = new Set(
  'al ak az ar ca co ct de fl ga hi id il in ia ks ky la me md ma mi mn ms mo mt ne nv nh nj nm ny nc nd oh ok or pa ri sc sd tn tx ut vt va wa wv wi wy dc'.split(' ')
);

// Collapse merchant-descriptor noise so variants of one merchant share a key.
// Lowercase; split "X*Y" (processor prefix → keep Y, else keep X); drop store
// numbers (#123), digit-only tokens, digit-bearing reference codes, phone/URL
// tails; strip a trailing US state code. Pure and deterministic.
export function normalizePayee(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.toLowerCase().trim();
  const star = s.indexOf('*');
  if (star !== -1) {
    const left = s.slice(0, star).replace(/[^a-z]/g, '');
    const right = s.slice(star + 1);
    s = PROCESSOR_PREFIXES.has(left) || left === '' ? right : s.slice(0, star);
  }
  s = s.replace(/https?:\/\/\S+/g, ' ').replace(/['`’]/g, ''); // dick's → dicks
  s = s.replace(/[#_/\\|,;:()[\]{}"]/g, ' ');
  s = s.replace(/&/g, ' and ');
  const tokens = s
    .split(/[\s\-.]+/)
    .filter(Boolean)
    .filter((t) => !/^\d+$/.test(t)) // pure numbers (store ids, phone parts)
    .filter((t) => !(/\d/.test(t) && /[a-z]/.test(t) && t.length >= 6)) // ref codes
    .filter((t) => (t.match(/\d/g) ?? []).length < 3); // digit-heavy tokens
  while (tokens.length > 2 && US_STATES.has(tokens[tokens.length - 1])) tokens.pop();
  return tokens.join(' ').trim();
}

// ── similarity ───────────────────────────────────────────────────────────
function bigrams(s) {
  const p = ` ${s} `;
  const m = new Map();
  for (let i = 0; i < p.length - 1; i++) {
    const g = p.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}
function dice(a, b) {
  let inter = 0;
  let sa = 0;
  let sb = 0;
  for (const v of a.values()) sa += v;
  for (const v of b.values()) sb += v;
  for (const [g, n] of a) inter += Math.min(n, b.get(g) ?? 0);
  return sa + sb === 0 ? 0 : (2 * inter) / (sa + sb);
}
const sigTokens = (s) => s.split(' ').filter((t) => t.length >= 3);

// Dice coefficient over character bigrams of two normalized payees.
export function similarity(a, b) {
  if (!a || !b) return 0;
  return a === b ? 1 : dice(bigrams(a), bigrams(b));
}

// ── history index ────────────────────────────────────────────────────────
const shrunk = (top, n) => (top + 1) / (n + 2);
const round = (x) => +x.toFixed(3);

function tally(map, key, category) {
  let e = map.get(key);
  if (!e) map.set(key, (e = { total: 0, cats: new Map(), raw: new Map() }));
  e.total++;
  e.cats.set(category, (e.cats.get(category) ?? 0) + 1);
  return e;
}
function topCategory(cats) {
  // Count desc, then name asc: deterministic regardless of row order.
  return [...cats.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
}

// A row may train the matcher only if it is a categorized, APPROVED, non-
// transfer row with a payee that is not person-to-person, in a category that
// exists in the budget (when a category list is supplied).
export function isTrainable(txn, categoryNames) {
  return (
    !txn.transfer &&
    !!txn.payee &&
    txn.approved === true &&
    !isUncategorized(txn) &&
    !p2pReview(txn) &&
    (!categoryNames || categoryNames.has(txn.category))
  );
}

export function buildHistoryIndex(rows, opts = {}) {
  const categoryNames = opts.categoryNames ?? null;
  const exact = new Map();
  const norm = new Map();
  let trained = 0;
  for (const r of rows) {
    if (!isTrainable(r, categoryNames)) continue;
    trained++;
    tally(exact, r.payee, r.category);
    const key = normalizePayee(r.payee);
    if (!key) continue;
    const e = tally(norm, key, r.category);
    e.raw.set(r.payee, (e.raw.get(r.payee) ?? 0) + 1);
  }
  const keys = [...norm.keys()].sort().map((key) => ({
    key,
    grams: bigrams(key),
    tokens: new Set(sigTokens(key)),
  }));
  return { exact, norm, keys, trained };
}

function curatedIndex(rules, categoryNames) {
  const exact = new Map();
  const normalized = new Map();
  for (const r of rules ?? []) {
    if (!r || r.active === false || !r.payee || !r.category) continue;
    if (categoryNames && !categoryNames.has(r.category)) continue;
    if (!exact.has(r.payee)) exact.set(r.payee, r);
    const k = normalizePayee(r.payee);
    if (k && !normalized.has(k)) normalized.set(k, r);
  }
  return { exact, normalized };
}

// ── proposing ────────────────────────────────────────────────────────────
// Propose a category for one transaction. Returns
//   { status: 'review', reason, field }
//   { status: 'proposed', category, confidence, rule, evidence }
//   { status: 'none' }
export function propose(txn, index, opts = {}) {
  const review = p2pReview(txn);
  if (review) return { status: 'review', ...review };
  if (!txn.payee) return { status: 'none' };
  const minSimilarity = opts.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  const curated = opts.curated ?? curatedIndex(null);
  const key = normalizePayee(txn.payee);

  const cx = curated.exact.get(txn.payee);
  if (cx) {
    return proposed(cx.category, 0.99, 'curated-exact', { note: cx.notes ?? null });
  }
  const cn = key && curated.normalized.get(key);
  if (cn) {
    return proposed(cn.category, 0.95, 'curated-normalized', { note: cn.notes ?? null });
  }

  const ex = index.exact.get(txn.payee);
  if (ex) {
    const [category, count] = topCategory(ex.cats);
    return proposed(category, shrunk(count, ex.total), 'history-exact', {
      support: ex.total,
      categoryCount: count,
    });
  }

  if (!key) return { status: 'none' };
  const nm = index.norm.get(key);
  if (nm) {
    const [category, count] = topCategory(nm.cats);
    return proposed(category, 0.95 * shrunk(count, nm.total), 'history-normalized', {
      support: nm.total,
      categoryCount: count,
      similarTo: topCategory(nm.raw)[0],
    });
  }

  // Fuzzy: nearest normalized history payees that share a significant token.
  const grams = bigrams(key);
  const toks = new Set(sigTokens(key));
  const near = [];
  for (const h of index.keys) {
    let shares = false;
    for (const t of toks) if (h.tokens.has(t)) { shares = true; break; }
    if (!shares) continue;
    const sim = dice(grams, h.grams);
    if (sim >= minSimilarity) near.push({ key: h.key, sim });
  }
  if (!near.length) return { status: 'none' };
  near.sort((a, b) => b.sim - a.sim || a.key.localeCompare(b.key));
  const best = near[0];
  // Pool near-tied neighbours so a payee equidistant from two categories shows
  // as split (low dominance), not as a confident pick of whichever sorted first.
  const pool = near.filter((n) => n.sim >= best.sim - 0.05);
  const cats = new Map();
  let total = 0;
  for (const n of pool) {
    for (const [c, k] of index.norm.get(n.key).cats) {
      cats.set(c, (cats.get(c) ?? 0) + k);
      total += k;
    }
  }
  const [category, count] = topCategory(cats);
  return proposed(category, best.sim * shrunk(count, total), 'history-fuzzy', {
    support: total,
    categoryCount: count,
    similarity: round(best.sim),
    similarTo: topCategory(index.norm.get(best.key).raw)[0],
    neighbours: pool.length,
  });
}


function proposalFields(p) {
  return {
    category: p.category,
    confidence: p.confidence,
    rule: p.rule,
    evidence: p.evidence,
    ...(p.lowConfidence ? { lowConfidence: true } : {}),
  };
}

function proposed(category, confidence, rule, evidence) {
  const conf = round(confidence);
  const out = { status: 'proposed', category, confidence: conf, rule, evidence };
  if (conf < DEFAULT_CONFIDENCE_THRESHOLD) out.lowConfidence = true;
  return out;
}

// ── backlog ──────────────────────────────────────────────────────────────
// Proposals for the uncategorized, non-transfer rows of `scope` (the account-
// filtered rows), learning from ALL of `all` (history is cross-account: a payee
// categorized on one account informs another). Rows are grouped by
// (account, payee, status) and ranked: accounts by uncategorized count, then
// payees by uncategorized count.
export function matchBacklog(all, scope, opts = {}) {
  const categoryNames = opts.categoryNames ?? null;
  const index = opts.index ?? buildHistoryIndex(all, { categoryNames });
  const curated = curatedIndex(opts.rules, categoryNames);
  const minConfidence = opts.minConfidence ?? 0;

  const backlog = scope.filter((t) => !t.transfer && isUncategorized(t));
  const groups = new Map();
  const accounts = new Map();
  const acct = (name) => {
    const k = name ?? '—';
    if (!accounts.has(k)) {
      accounts.set(k, { account: k, uncategorized: 0, payees: new Set(), proposed: 0, review: 0, none: 0, belowMinConfidence: 0 });
    }
    return accounts.get(k);
  };
  const byRule = {};

  for (const t of backlog) {
    const p = propose(t, index, { curated, minSimilarity: opts.minSimilarity });
    const a = acct(t.account);
    a.uncategorized++;
    a.payees.add(t.payee ?? '');
    let status = p.status;
    if (status === 'proposed' && p.confidence < minConfidence) {
      status = 'belowMinConfidence';
      a.belowMinConfidence++;
    } else {
      a[status]++;
    }
    if (p.status === 'proposed' && status === 'proposed') byRule[p.rule] = (byRule[p.rule] ?? 0) + 1;
    const gkey = `${t.account ?? '—'}\u0000${t.payee ?? ''}\u0000${status}\u0000${p.category ?? ''}`;
    let g = groups.get(gkey);
    if (!g) {
      groups.set(
        gkey,
        (g = {
          account: t.account ?? null,
          payee: t.payee ?? null,
          status,
          uncategorizedCount: 0,
          txnIds: [],
          ...(p.status === 'review'
            ? { review: { reason: p.reason, field: p.field }, _reviewTxnId: String(t.id ?? '') }
            : {}),
          ...(p.status === 'proposed' ? { proposal: proposalFields(p) } : {}),
        })
      );
    } else if (p.status === 'review') {
      const id = String(t.id ?? '');
      if (id.localeCompare(g._reviewTxnId) < 0) {
        g.review = { reason: p.reason, field: p.field };
        g._reviewTxnId = id;
      }
    }
    g.uncategorizedCount++;
    g.txnIds.push(t.id);
  }

  const accountRank = [...accounts.values()]
    .map((a) => ({ ...a, payees: a.payees.size }))
    .sort((x, y) => y.uncategorized - x.uncategorized || String(x.account).localeCompare(String(y.account)));
  const rankOf = new Map(accountRank.map((a, i) => [a.account, i]));
  const payees = [...groups.values()]
    .map(({ _reviewTxnId, ...g }) => ({ ...g, txnIds: g.txnIds.sort() }))
    .sort(
      (x, y) =>
        rankOf.get(x.account ?? '—') - rankOf.get(y.account ?? '—') ||
        y.uncategorizedCount - x.uncategorizedCount ||
        String(x.payee).localeCompare(String(y.payee)) ||
        x.status.localeCompare(y.status)
    );

  const sum = (k) => accountRank.reduce((n, a) => n + a[k], 0);
  return {
    summary: {
      uncategorizedRows: backlog.length,
      proposed: sum('proposed'),
      review: sum('review'),
      none: sum('none'),
      belowMinConfidence: sum('belowMinConfidence'),
      lowConfidence: payees.filter((g) => g.status === 'proposed' && g.proposal?.lowConfidence).reduce((n, g) => n + g.uncategorizedCount, 0),
      byRule: Object.fromEntries(Object.entries(byRule).sort(([a], [b]) => a.localeCompare(b))),
      historyRowsUsed: index.trained,
    },
    accounts: accountRank,
    payees,
  };
}

// ── holdout evaluation ───────────────────────────────────────────────────
// Measure precision against approved history. Trainable rows are ordered by
// (date, id); the oldest (1 - holdout) fraction trains, the newest `holdout`
// fraction is the test set — the realistic direction (learn from the past,
// categorize what comes next). The history index is built from the training
// split only (no test-row leakage into history). When curated rules are
// loaded, they are also applied, same as the live command. Aggregates only.
//   precision(t) = correct / proposed at confidence >= t   (null if none)
//   coverage(t)  = proposed at confidence >= t / eligible test rows
// `eligible` excludes person-to-person rows (never matched by design).
// `novelPayee` restricts to test rows whose exact payee never appears in
// training: the case fuzzy matching exists for.
export function evaluateHoldout(all, opts = {}) {
  const categoryNames = opts.categoryNames ?? null;
  const holdout = opts.holdout ?? 0.2;
  if (!(holdout > 0 && holdout < 1)) throw new Error('--holdout must be between 0 and 1 (exclusive)');
  const trainable = all
    .filter((t) => isTrainable(t, categoryNames))
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.id).localeCompare(String(b.id)));
  const cut = Math.floor(trainable.length * (1 - holdout));
  const train = trainable.slice(0, cut);
  const inScope = opts.scopeIds ? new Set(opts.scopeIds) : null;
  const test = trainable.slice(cut).filter((t) => !inScope || inScope.has(t.id));
  const index = buildHistoryIndex(train, { categoryNames });
  const curated = curatedIndex(opts.rules, categoryNames);

  // P2P rows never train, so count them in the scoped holdout window separately.
  const windowStart = trainable[cut]?.date ?? null;
  const p2pRows = all.filter(
    (t) =>
      !t.transfer && t.payee && t.approved === true && !isUncategorized(t) && p2pReview(t) &&
      (windowStart == null || t.date >= windowStart) && (!inScope || inScope.has(t.id))
  ).length;

  const scored = test.map((t) => {
    const p = propose(t, index, { curated, minSimilarity: opts.minSimilarity });
    return {
      p,
      novel: !index.exact.has(t.payee),
      correct: p.status === 'proposed' && p.category === t.category,
    };
  });
  const table = (rows, base = rows.length) => {
    const out = {};
    for (const th of THRESHOLDS) {
      const hit = rows.filter((r) => r.p.status === 'proposed' && r.p.confidence >= th);
      const ok = hit.filter((r) => r.correct).length;
      out[th.toFixed(2)] = {
        proposed: hit.length,
        correct: ok,
        precision: hit.length ? round(ok / hit.length) : null,
        coverage: base ? round(hit.length / base) : null,
      };
    }
    return { eligible: base, byThreshold: out };
  };
  const rules = [...new Set(scored.filter((r) => r.p.status === 'proposed').map((r) => r.p.rule))].sort();
  return {
    method: 'temporal-holdout',
    holdout,
    trainRows: train.length,
    testRows: test.length,
    testWindowStart: windowStart,
    p2pExcludedRows: p2pRows,
    unproposed: scored.filter((r) => r.p.status === 'none').length,
    overall: table(scored),
    novelPayee: table(scored.filter((r) => r.novel)),
    byRule: Object.fromEntries(rules.map((rule) => [rule, table(scored.filter((r) => r.p.status === 'proposed' && r.p.rule === rule), scored.length)])),
  };
}
