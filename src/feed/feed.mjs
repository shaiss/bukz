// Famdash feed mappers. Pure: no I/O, no provider calls, no node:* imports.
// The HTTP layer (src/feed/server.mjs) owns auth and cache reads.
//
// v0 emits five locked kinds. Titles, summaries, and meta never carry payees,
// account names, dollar amounts, or other deny-list material — only enums,
// counts, dates, and category-group labels.

import { outlook } from '../analysis/outlook.mjs';
import { budgetVariance, defaultMonth } from '../analysis/variance.mjs';
import { monthAhead } from '../analysis/budget.mjs';
import { toCents } from '../analysis/money.mjs';
import { newestDate } from '../analysis/period.mjs';
import { isUncategorized } from '../analysis/categorization.mjs';
import { billRisk } from '../analysis/bill-risk.mjs';

export { isUncategorized };

export const FEED_SOURCE = 'bukz';
export const FEED_DEFAULT_LIMIT = 10;
export const FEED_MIN_LIMIT = 1;
export const FEED_MAX_LIMIT = 50;
export const FEED_WINDOW_DAYS = 14;
export const FEED_FRESH_MS = 6 * 60 * 60 * 1000;

const CASH_TITLE = 'Cash outlook';

const BILL_TITLE = {
  covered: 'Scheduled bills look covered',
  watch: 'Bill coverage needs a look',
  short: 'Bill coverage is tight',
};

const BAND_TITLE = {
  hold: 'Month-ahead funding is on hold',
  partial: 'Month-ahead funding is partial',
  funded: 'Month-ahead funding is in place',
};

// Locked titles/summaries/kinds — removed from the forbid haystack only as exact
// template copy so YNAB labels that collide with that copy (account "Cash",
// category "Bills") do not false-seal. Free-text leaks of those labels still hit.
const FEED_SAFE_PHRASES = [
  CASH_TITLE,
  ...Object.values(BILL_TITLE),
  ...Object.values(BAND_TITLE),
  'Overall light is green.',
  'Overall light is yellow.',
  'Overall light is red.',
  'Transactions are missing a category',
  'Rows in the focus month with no category.',
  'Scheduled-bill coverage for the window.',
  'Month-ahead funding band.',
  'Category group compared with its plan.',
  'Nothing is missing a category this month.',
  'No group plans to compare yet.',
  'Category inbox is not available yet',
  'No fresh cache to read.',
  'Bill coverage is not available yet',
  'Month-ahead funding is not available yet',
  'Category-group variance is not available yet',
  'Placeholder, not a spending signal.',
  'cash_outlook',
  'uncategorized',
  'bill_coverage',
  'budget_funding',
  'variance_flag',
  'liabilityWatch',
  'cacheAge',
  'windowDays',
].sort((a, b) => b.length - a.length);

// Locked meta/status enums. Scrubbed only as JSON string values ("watch"), never
// as bare words in title/summary — that would weaken the deny list (account
// "Watch" in "Watch balance low" must still seal).
const FEED_SAFE_ENUMS = [
  'covered',
  'watch',
  'short',
  'hold',
  'partial',
  'funded',
  'over',
  'under',
  'true',
  'false',
  'green',
  'yellow',
  'red',
  'none',
  'bukz',
  'ok',
  'stub',
  'error',
];

const LIABILITY =
  /\b(liabilit(?:y|ies)|liable|debts?|owe[ds]?|overdrafts?|collections|shortfalls?|bankrupt(?:cy)?)\b/i;

/** True only for the explicit `amounts=1` unlock. Anything else stays amount-free. */
export function amountsUnlocked(raw) {
  return raw === 1 || raw === '1';
}

/** Liability wording in title/summary. `meta.liabilityWatch` is not copy. */
export function liabilityInCopy(items) {
  for (const item of items ?? []) {
    if (LIABILITY.test(`${item?.title ?? ''}\n${item?.summary ?? ''}`)) return true;
  }
  return false;
}

/** Clamp `limit` to 1–50; default 10. Non-numeric → default. Matches FamPoll. */
export function clampFeedLimit(raw) {
  if (raw == null || raw === '') return FEED_DEFAULT_LIMIT;
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n)) return FEED_DEFAULT_LIMIT;
  return Math.min(FEED_MAX_LIMIT, Math.max(FEED_MIN_LIMIT, Math.trunc(n)));
}

/**
 * monthAhead fundedPct → locked band. Not a new threshold:
 *   funded  — at least the reference month's assignment
 *   partial — some assignment, short of that reference
 *   hold    — nothing assigned, or no reference month
 */
export function fundingBand(fundedPct) {
  if (fundedPct == null || fundedPct <= 0) return 'hold';
  if (fundedPct >= 100) return 'funded';
  return 'partial';
}

export function cacheFreshness(pulledAt, now = new Date()) {
  const pulled = pulledAt ? Date.parse(pulledAt) : NaN;
  if (!Number.isFinite(pulled)) return { fresh: false, cacheAge: null };
  const ageMs = now.getTime() - pulled;
  if (ageMs < 0) return { fresh: true, cacheAge: '0' };
  return {
    fresh: ageMs <= FEED_FRESH_MS,
    cacheAge: String(Math.floor(ageMs / 1000)),
  };
}

export function buildFeed({
  cache = null,
  bills = [],
  now = new Date(),
  limit = FEED_DEFAULT_LIMIT,
  windowDays = FEED_WINDOW_DAYS,
  amounts = false,
} = {}) {
  const cap = clampFeedLimit(limit);
  const allowAmounts = amounts === true || amountsUnlocked(amounts);
  const fetchedAt = now.toISOString();
  const usable = cache && Array.isArray(cache.transactions);
  const fresh = cacheFreshness(usable ? cache.pulledAt : null, now);
  const status = usable && fresh.fresh ? 'ok' : 'stub';

  let items;
  try {
    items = usable
      ? itemsFromCache({ cache, bills: Array.isArray(bills) ? bills : [], now, status, fresh, windowDays })
      : placeholderItems(now, 'stub');
  } catch {
    items = placeholderItems(now, 'error');
  }

  const sealed = sealFeed(
    { items, fetchedAt },
    sensitiveStrings(usable ? cache : null, bills),
    now,
    { amounts: allowAmounts }
  );
  const body = { items: sealed.items.slice(0, cap), fetchedAt };
  // Contract addition: when the cache was last pulled, as its own envelope
  // field (item occurredAt stays the newest transaction date).
  const pulledAt = usable ? isoOrNull(cache.pulledAt) : null;
  if (pulledAt) body.pulledAt = pulledAt;
  return body;
}

function isoOrNull(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Replace the payload when it would leak deny-list material. Never echoes the hit. */
export function sealFeed(payload, forbidden, now = new Date(), { amounts = false } = {}) {
  const hits = leakHits(payload.items, forbidden, { amounts });
  if (!hits.length && !liabilityInCopy(payload.items)) return payload;
  return { ...payload, items: placeholderItems(now, 'error') };
}

export function leakHits(value, forbidden = [], { amounts = false } = {}) {
  const blob = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  const hits = [];
  // Dollar figures stay off the wire unless `amounts=1`. fundedPct never ships.
  if (!amounts && blob.includes('$')) hits.push('$');
  if (!amounts && /(?<!\d)\d+\.\d{2}(?!\d)/.test(blob)) hits.push('decimal-amount');
  if (hasKey(value, 'fundedPct')) hits.push('fundedPct');
  if (/ready to assign|\bRTA\b/i.test(blob)) hits.push('rta');
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(blob)) hits.push('email');
  if (/\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/.test(blob)) hits.push('phone');
  if (/\.env\b|Bearer\s|YNAB_|XERO_|api[_-]?key|BEGIN [A-Z ]*PRIVATE KEY/i.test(blob)) {
    hits.push('secret-marker');
  }
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(blob)) {
    hits.push('uuid');
  }
  // Forbid substrings run on a haystack with locked template copy removed —
  // not a weaker deny list: $ / PII / free-text payee|account leaks still hit.
  const lower = scrubSafeFeedHaystack(blob).toLowerCase();
  for (const raw of forbidden) {
    const s = String(raw ?? '').trim();
    if (s.length < 4 || /^\d+(\.\d+)?$/.test(s)) continue;
    if (lower.includes(s.toLowerCase())) hits.push(s);
  }
  return hits;
}

/**
 * Strip locked template copy from a blob before forbid substring checks.
 * Does not strip deny-list material from free title/summary text.
 */
export function scrubSafeFeedHaystack(blob) {
  let s = String(blob ?? '');
  for (const phrase of FEED_SAFE_PHRASES) {
    s = s.replaceAll(new RegExp(escapeRegExp(phrase), 'gi'), ' ');
  }
  // Variance titles are `${group} is over|under` — scrub only that locked suffix.
  s = s.replace(/ is over\b/gi, ' ');
  s = s.replace(/ is under\b/gi, ' ');
  // Count templates: exact shape only, digits required.
  s = s.replace(/\b\d+ rows? this month (?:has|have) no category\./gi, ' ');
  s = s.replace(/\b\d+ covered, \d+ at risk, over \d+ days\./gi, ' ');
  s = s.replace(/\b\d+ over, \d+ under, \d+ on\./gi, ' ');
  // Enum values only when JSON-encoded, never bare words in copy.
  for (const token of FEED_SAFE_ENUMS) {
    s = s.replaceAll(new RegExp(`"${escapeRegExp(token)}"`, 'gi'), '""');
  }
  // Meta / item keys only (quoted key form).
  s = s.replace(
    /"(kind|count|month|coverage|band|direction|group|source|title|summary|status|id|meta|items|fetchedAt|occurredAt|coveredCount|atRiskCount|overGroups|underGroups|onGroups)"\s*:/gi,
    ' '
  );
  // Ids / occurredAt / meta.month are expected structural dates, not payee leaks.
  s = s.replace(/\d{4}-\d{2}-\d{2}T[\d.:]+Z/gi, ' ');
  s = s.replace(/\d{4}-\d{2}-\d{2}/g, ' ');
  s = s.replace(/\d{4}-\d{2}/g, ' ');
  return s;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sensitiveStrings(cache, bills) {
  const groups = new Set(
    (cache?.categories ?? [])
      .map((c) => (typeof c?.group === 'string' ? c.group.trim() : ''))
      .filter(Boolean)
  );
  const out = new Set();
  const add = (value) => {
    if (value == null) return;
    const s = String(value).trim();
    if (s.length < 4 || /^\d+(\.\d+)?$/.test(s)) return;
    if (groups.has(s)) return;
    out.add(s);
  };
  for (const t of cache?.transactions ?? []) {
    add(t.payee);
    add(t.account);
    add(t.memo);
    add(t.id);
    // The kind id uses the word "uncategorized"; that label is not a payee.
    if (typeof t.category === 'string' && t.category.trim().toLowerCase() !== 'uncategorized') {
      add(t.category);
    }
  }
  for (const a of cache?.accounts ?? []) {
    add(a.name);
    add(a.id);
  }
  for (const c of cache?.categories ?? []) {
    add(c.name);
    if (c.id !== c.name) add(c.id);
  }
  for (const b of Array.isArray(bills) ? bills : []) {
    add(b?.name);
    add(b?.paidFrom);
    add(b?.notes);
  }
  add('Ready to Assign');
  return [...out];
}

function hasKey(value, key) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((entry) => hasKey(entry, key));
  if (Object.prototype.hasOwnProperty.call(value, key)) return true;
  return Object.values(value).some((entry) => hasKey(entry, key));
}

function itemsFromCache({ cache, bills, now, status, fresh, windowDays }) {
  const txns = cache.transactions ?? [];
  const ref = referenceDay(txns);
  if (!ref) return placeholderItems(now, 'stub');
  const occurredAt = `${ref}T00:00:00.000Z`;
  const month = ref.slice(0, 7);
  const age = fresh.cacheAge;
  const flags = groupVariance(cache, month);

  const realBills = billsConfigIsReal(bills);
  const items = [
    // Without a real bills config, emit cash_outlook only as red when an open
    // cash-type account is already overdrawn. Never green or yellow: those would
    // read as a look-ahead when bills were not checked. Liabilities never trigger it.
    cashItem({ cache, bills, windowDays, ref, occurredAt, status, age, realBills }),
    uncategorizedItem({ txns, month, occurredAt, status, age }),
    realBills
      ? billItem({ cache, bills, windowDays, ref, occurredAt, status, age })
      : null,
    fundingItem({ cache, flags, occurredAt, status, age }),
    // Variance rows stay over|under only; at-plan groups appear in the rollup count.
    ...varianceItems({ flags: flags.filter((f) => f.direction !== 'on'), month, occurredAt, status, age }),
  ];
  return items.filter(Boolean);
}

function cashItem({ cache, bills, windowDays, ref, occurredAt, status, age, realBills = true }) {
  const light = realBills ? cashLight(cache, bills, windowDays) : currentShortLight(cache);
  if (!light) return null;
  return feedItem({
    id: `bukz:cash_outlook:${ref}`,
    title: CASH_TITLE,
    summary: `Overall light is ${light}.`,
    occurredAt,
    status,
    meta: {
      kind: 'cash_outlook',
      // Engineering flag only. Copy must not say "liability".
      liabilityWatch: light === 'red' ? 'true' : 'false',
      cacheAge: age,
    },
  });
}

function uncategorizedItem({ txns, month, occurredAt, status, age }) {
  const count = txns.filter(
    (t) => !t.transfer && typeof t.date === 'string' && t.date.startsWith(month) && isUncategorized(t)
  ).length;
  return feedItem({
    id: `bukz:uncategorized:${month}`,
    title: `${count} uncategorized`,
    summary:
      count === 0
        ? 'Nothing is missing a category this month.'
        : `${count} ${count === 1 ? 'row this month has' : 'rows this month have'} no category.`,
    occurredAt,
    status,
    meta: {
      kind: 'uncategorized',
      count: String(count),
      month,
      cacheAge: age,
    },
  });
}

/**
 * A bills config is "real" when it is a non-empty list and no entry carries
 * the explicit `demo: true` marker (set on every entry of fixtures/bills.json).
 * Any marked entry makes the whole config demo, so a mixed file is never shown
 * as real. A missing, unreadable, or empty config is not real either. The feed
 * omits the bill_coverage item for those, so demo data never reads as a
 * "0 covered, 0 at risk" result. cash_outlook in that case is red only when
 * an open cash-type account is already overdrawn; otherwise it is omitted too,
 * so demo bills and liabilities never move a look-ahead light.
 */
export function billsConfigIsReal(bills) {
  if (!Array.isArray(bills) || bills.length === 0) return false;
  return !bills.some((bill) => bill && bill.demo === true);
}

function billItem({ cache, bills, windowDays, ref, occurredAt, status, age }) {
  const coverage = coverageBand(cache, bills, windowDays);
  const risk = billCounts(cache, bills, windowDays);
  return feedItem({
    id: `bukz:bill_coverage:${ref}`,
    title: BILL_TITLE[coverage],
    summary: risk
      ? `${risk.covered} covered, ${risk.atRisk} at risk, over ${windowDays} days.`
      : 'Scheduled-bill coverage for the window.',
    occurredAt,
    status,
    meta: {
      kind: 'bill_coverage',
      coverage,
      windowDays: String(windowDays),
      coveredCount: risk?.covered,
      atRiskCount: risk?.atRisk,
      cacheAge: age,
    },
  });
}

function fundingItem({ cache, flags, occurredAt, status, age }) {
  let band = 'hold';
  let month = null;
  try {
    const ahead = monthAhead(cache.transactions ?? [], cache.budgetMonths ?? []);
    band = fundingBand(ahead.next?.fundedPct);
    month = ahead.next?.month ?? null;
  } catch {
    band = 'hold';
  }
  const tally = { over: 0, under: 0, on: 0 };
  for (const flag of flags) tally[flag.direction] += 1;
  const any = flags.length > 0;
  return feedItem({
    id: month ? `bukz:budget_funding:${month}` : 'bukz:budget_funding:none',
    title: BAND_TITLE[band],
    summary: any
      ? `${tally.over} over, ${tally.under} under, ${tally.on} on.`
      : 'No group plans to compare yet.',
    occurredAt,
    status,
    meta: {
      kind: 'budget_funding',
      band,
      overGroups: any ? tally.over : undefined,
      underGroups: any ? tally.under : undefined,
      onGroups: any ? tally.on : undefined,
      cacheAge: age,
    },
  });
}

function varianceItems({ flags, month, occurredAt, status, age }) {
  return flags.map((flag) =>
    feedItem({
      id: `bukz:variance_flag:${month}:${slug(flag.group)}`,
      title: `${flag.group} is ${flag.direction}`,
      summary: 'Category group compared with its plan.',
      occurredAt,
      status,
      meta: {
        kind: 'variance_flag',
        direction: flag.direction,
        group: flag.group,
        cacheAge: age,
      },
    })
  );
}

// Cash-type allowlist for the no-real-bills red light only. The YNAB adapter
// (src/providers/ynab.mjs fetchAccounts) copies `type: a.type` through unchanged.
// Fixtures in this repo use these exact strings: `checking` and `savings` in
// fixtures/sample.json (checking also in fixtures/ghosts.json), and `cash` in
// tests/feed.test.mjs. Match is exact and fail-closed: an unknown or missing
// type is not cash. Liability spellings seen in fixtures (credit_card in
// sample.json, creditCard in ghosts.json) are therefore excluded, as is any
// other type (otherLiability, loans, line of credit, etc.). The real-bills
// outlook path does not use this list.
const CASH_ACCOUNT_TYPES = new Set(['checking', 'savings', 'cash']);

// Red only when an open cash-type account is already overdrawn (balance < 0).
// Closed accounts, liabilities, and missing/non-numeric balances are ignored.
function currentShortLight(cache) {
  const short = openAccounts(cache).some(
    (a) =>
      CASH_ACCOUNT_TYPES.has(a.type) &&
      typeof a.balance === 'number' &&
      Number.isFinite(a.balance) &&
      toCents(a.balance) < 0
  );
  return short ? 'red' : null;
}

function cashLight(cache, bills, windowDays) {
  const accounts = openAccounts(cache);
  if (!accounts.length) return 'yellow';
  try {
    const report = outlook(cache.transactions ?? [], cache.accounts ?? [], bills, { days: windowDays });
    if (report.status === 'red' || report.status === 'yellow' || report.status === 'green') {
      return report.status;
    }
  } catch {
    return 'yellow';
  }
  return 'yellow';
}

function coverageBand(cache, bills, windowDays) {
  const accounts = openAccounts(cache);
  if (!accounts.length) return 'watch';
  try {
    const report = outlook(cache.transactions ?? [], cache.accounts ?? [], bills, { days: windowDays });
    if (report.status === 'red') return 'short';
    if (report.status === 'yellow') return 'watch';
    if ((report.unmatchedBills ?? []).length || (report.manualWatch ?? []).length) return 'watch';
    return 'covered';
  } catch {
    return 'watch';
  }
}

function billCounts(cache, bills, windowDays) {
  try {
    return billRisk(cache.transactions ?? [], cache.accounts ?? [], bills, { days: windowDays });
  } catch {
    return null;
  }
}

function groupVariance(cache, fallbackMonth) {
  const months = cache.budgetMonths ?? [];
  const txns = cache.transactions ?? [];
  if (!months.length || !txns.length) return [];
  let month = fallbackMonth;
  try {
    month = defaultMonth(txns, months);
  } catch {
    return [];
  }
  let report;
  try {
    report = budgetVariance(txns, months, month);
  } catch {
    return [];
  }
  const groupByName = new Map(
    (cache.categories ?? []).map((c) => [c.name, typeof c.group === 'string' ? c.group.trim() : ''])
  );
  const cents = new Map();
  const planned = new Set(); // groups with any budget or spend this month
  for (const row of report.categories) {
    const group = safeGroup(groupByName.get(row.category));
    if (!group) continue;
    cents.set(group, (cents.get(group) ?? 0) + toCents(row.remaining));
    if (toCents(row.budgeted) !== 0 || toCents(row.actual) !== 0) planned.add(group);
  }
  const flags = [];
  for (const [group, c] of cents) {
    // At plan (exactly zero remaining) counts only for a group that has a
    // budget or spend; an empty group is not "on plan", it is just empty.
    if (c === 0 && !planned.has(group)) continue;
    flags.push({ group, direction: c < 0 ? 'over' : c > 0 ? 'under' : 'on' });
  }
  const order = { over: 0, under: 1, on: 2 };
  flags.sort((a, b) => order[a.direction] - order[b.direction] || a.group.localeCompare(b.group));
  return flags;
}

function safeGroup(group) {
  if (!group) return null;
  if (LIABILITY.test(group) || /\$|\d+\.\d{2}|@/.test(group)) return null;
  if (/ready to assign|\brta\b/i.test(group)) return null;
  return group;
}

function openAccounts(cache) {
  return (cache.accounts ?? []).filter((a) => a && !a.closed && a.name);
}

function referenceDay(transactions) {
  try {
    return newestDate(transactions.filter((t) => t && t.date));
  } catch {
    return null;
  }
}

function placeholderItems(now, status) {
  const day = now.toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const occurredAt = now.toISOString();
  return [
    feedItem({
      id: 'bukz:cash_outlook:stub',
      title: CASH_TITLE,
      summary: 'Overall light is yellow.',
      occurredAt,
      status,
      meta: { kind: 'cash_outlook', liabilityWatch: 'false' },
    }),
    feedItem({
      id: `bukz:uncategorized:${month}`,
      title: 'Category inbox is not available yet',
      summary: 'No fresh cache to read.',
      occurredAt,
      status,
      meta: { kind: 'uncategorized', count: '0', month },
    }),
    feedItem({
      id: 'bukz:bill_coverage:stub',
      title: 'Bill coverage is not available yet',
      summary: 'No fresh cache to read.',
      occurredAt,
      status,
      meta: { kind: 'bill_coverage', coverage: 'watch', windowDays: String(FEED_WINDOW_DAYS) },
    }),
    feedItem({
      id: 'bukz:budget_funding:stub',
      title: 'Month-ahead funding is not available yet',
      summary: 'No fresh cache to read.',
      occurredAt,
      status,
      meta: { kind: 'budget_funding', band: 'hold' },
    }),
    feedItem({
      id: 'bukz:variance_flag:stub',
      title: 'Category-group variance is not available yet',
      summary: 'Placeholder, not a spending signal.',
      occurredAt,
      status,
      meta: { kind: 'variance_flag', direction: 'under', group: 'None' },
    }),
  ];
}

function feedItem({ id, title, summary, occurredAt, status, meta }) {
  const item = {
    id,
    source: FEED_SOURCE,
    title,
    occurredAt,
    status,
    meta: stringifyMeta(meta),
  };
  if (summary) item.summary = summary;
  return item;
}

function stringifyMeta(meta) {
  const out = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value == null || value === '') continue;
    out[key] = String(value);
  }
  return out;
}

function slug(value) {
  return (
    String(value)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'group'
  );
}
