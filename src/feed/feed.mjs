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

export function buildFeed(opts = {}) {
  const { items, fetchedAt, pulledAt } = buildFeedDetailed(opts);
  const body = { items, fetchedAt };
  if (pulledAt) body.pulledAt = pulledAt;
  return body;
}

/**
 * Same payload as buildFeed plus `diagnostics` for the process log only. The
 * diagnostics are counts, booleans, and fixed category names — never a matched
 * value — and never go on the wire.
 */
export function buildFeedDetailed({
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
  let builderError = false;
  try {
    items = usable
      ? itemsFromCache({ cache, bills: Array.isArray(bills) ? bills : [], now, status, fresh, windowDays })
      : placeholderItems(now, 'stub');
  } catch {
    builderError = true;
    items = placeholderItems(now, 'error');
  }

  const forbidden = sensitiveStrings(usable ? cache : null, bills);
  const groups = groupLabels(usable ? cache : null);
  const hits = leakHits(items, forbidden, { amounts: allowAmounts, groups });
  const liability = liabilityInCopy(items);
  const sealed = Boolean(hits.length || liability);
  const finalItems = (sealed ? placeholderItems(now, 'error') : items).slice(0, cap);
  const body = { items: finalItems, fetchedAt };
  // Contract addition: when the cache was last pulled, as its own envelope
  // field (item occurredAt stays the newest transaction date). Omitted on
  // placeholder responses (no cache, no dated transactions, builder error, or seal).
  const pulledAt =
    usable && !isPlaceholderFeed(finalItems) ? isoOrNull(cache.pulledAt) : null;
  if (pulledAt) body.pulledAt = pulledAt;
  return {
    ...body,
    diagnostics: feedDiagnostics({ items: finalItems, hits, liability, sealed, builderError }),
  };
}

function isPlaceholderFeed(items) {
  return (items ?? []).some((item) => item?.id === 'bukz:cash_outlook:stub');
}

function isoOrNull(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Counts and fixed category names only. Safe for a process log. */
export function feedDiagnostics({ items, hits = [], liability = false, sealed = false, builderError = false }) {
  const byStatus = { ok: 0, stub: 0, error: 0 };
  for (const item of items ?? []) {
    if (item?.status in byStatus) byStatus[item.status] += 1;
  }
  const trips = new Set();
  let forbiddenHits = 0;
  for (const hit of hits) {
    if (LEAK_CATEGORIES.has(hit)) trips.add(hit);
    else {
      trips.add('forbidden-string');
      forbiddenHits += 1;
    }
  }
  if (liability) trips.add('liability-copy');
  return {
    items: (items ?? []).length,
    ok: byStatus.ok,
    stub: byStatus.stub,
    error: byStatus.error,
    sealed,
    builderError,
    trips: [...trips].sort(),
    forbiddenHits,
  };
}

/** Replace the payload when it would leak deny-list material. Never echoes the hit. */
export function sealFeed(payload, forbidden, now = new Date(), { amounts = false, groups } = {}) {
  const hits = leakHits(payload.items, forbidden, { amounts, groups });
  if (!hits.length && !liabilityInCopy(payload.items)) return payload;
  return { ...payload, items: placeholderItems(now, 'error') };
}

// Fixed names for every non-forbidden-string check in leakHits. A hit that is
// not in this set is a forbidden string; its text is never logged.
const LEAK_CATEGORIES = new Set([
  '$',
  'decimal-amount',
  'fundedPct',
  'rta',
  'email',
  'phone',
  'secret-marker',
  'uuid',
]);

export function leakHits(value, forbidden = [], { amounts = false, groups } = {}) {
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
  // Group labels the builder itself emitted in the exact variance shape are
  // masked for this check only (see maskBuilderGroups); every other check above
  // ran on the unmasked blob.
  const forbidBlob = typeof value === 'string' ? blob : JSON.stringify(maskBuilderGroups(value, groups) ?? null);
  const lower = scrubSafeFeedHaystack(forbidBlob).toLowerCase();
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

/** Category-group labels in the cache: the only labels a variance item may carry. */
export function groupLabels(cache) {
  return new Set(
    (cache?.categories ?? [])
      .map((c) => (typeof c?.group === 'string' ? c.group.trim() : ''))
      .filter(Boolean)
  );
}

// A variance item carries its group label in three builder-owned places: the
// title (`<group> is over|under`), the id slug, and meta.group. A category,
// payee, or account name that is only a substring of that label ("Food" in
// "Food & Dining") must not seal the whole feed. Mask the label, but only when
// all three fields have exactly the shape varianceItems writes and the label is
// a real group in the cache. Any other placement of the same text (summary,
// another meta key, a different title) is left in place and still hits.
function maskBuilderGroups(value, groups) {
  const set = groups instanceof Set ? groups : new Set(groups ?? []);
  if (!set.size || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => maskVarianceItem(item, set));
  if (Array.isArray(value.items)) {
    return { ...value, items: value.items.map((item) => maskVarianceItem(item, set)) };
  }
  return value;
}

function maskVarianceItem(item, groups) {
  const meta = item?.meta;
  if (!meta || meta.kind !== 'variance_flag') return item;
  const group = meta.group;
  if (typeof group !== 'string' || !groups.has(group)) return item;
  if (meta.direction !== 'over' && meta.direction !== 'under') return item;
  if (item.title !== `${group} is ${meta.direction}`) return item;
  const m = /^bukz:variance_flag:(\d{4}-\d{2}):(.+)$/.exec(String(item.id ?? ''));
  if (!m || m[2] !== slug(group)) return item;
  // `x` is under the 4-char floor, so the masked fields can never match.
  return {
    ...item,
    id: `bukz:variance_flag:${m[1]}:x`,
    title: `x is ${meta.direction}`,
    meta: { ...meta, group: 'x' },
  };
}

export function sensitiveStrings(cache, bills) {
  const groups = groupLabels(cache);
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

  const items = [
    cashItem({ cache, bills, windowDays, ref, occurredAt, status, age }),
    uncategorizedItem({ txns, month, occurredAt, status, age }),
    // Omitted unless a real bills config is loaded (see billsConfigIsReal).
    billsConfigIsReal(bills)
      ? billItem({ cache, bills, windowDays, ref, occurredAt, status, age })
      : null,
    fundingItem({ cache, flags, occurredAt, status, age }),
    // Variance rows stay over|under only, and only for groups whose label is
    // safe to emit; at-plan and rejected labels still count in the rollup.
    ...varianceItems({
      flags: flags.filter((f) => f.direction !== 'on' && f.group),
      month,
      occurredAt,
      status,
      age,
    }),
  ];
  return items.filter(Boolean);
}

function cashItem({ cache, bills, windowDays, ref, occurredAt, status, age }) {
  const light = cashLight(cache, bills, windowDays);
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
 * "0 covered, 0 at risk" result.
 */
export function billsConfigIsReal(bills) {
  if (!Array.isArray(bills) || bills.length === 0) return false;
  // Fail closed: one null, non-object, or unschedulable entry makes the
  // whole config ineligible, so a bad file never emits "0 covered, 0 at risk".
  if (!bills.every(billEntryIsWellFormed)) return false;
  return !bills.some((bill) => bill.demo === true);
}

const BILL_CADENCES = new Set(['weekly', 'biweekly', 'quarterly', 'annual', 'monthly', 'manual']);

function billEntryIsWellFormed(bill) {
  if (bill == null || typeof bill !== 'object' || Array.isArray(bill)) return false;
  // Omitted cadence is monthly (same as occurrences). Any other unknown value
  // is unschedulable, including "daily" or a blank/non-string cadence.
  const cadence = bill.cadence === undefined ? 'monthly' : bill.cadence;
  if (typeof cadence !== 'string' || !BILL_CADENCES.has(cadence)) return false;
  if (cadence === 'weekly' || cadence === 'biweekly') {
    return typeof bill.anchor === 'string' && Boolean(bill.anchor.trim());
  }
  if (cadence === 'quarterly' || cadence === 'annual') {
    return isDayOfMonth(bill.dayOfMonth) && isMonth(bill.month);
  }
  // monthly or manual: a usable dayOfMonth is required.
  return isDayOfMonth(bill.dayOfMonth);
}

// Integers only: numeric strings like "15" are ok; "15.5", 15.5, 0, and
// out-of-range values are not.
function isDayOfMonth(value) {
  return isIntInRange(value, 1, 31);
}

function isMonth(value) {
  return isIntInRange(value, 1, 12);
}

function isIntInRange(value, min, max) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return false;
    value = Number(trimmed);
  }
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function billItem({ cache, bills, windowDays, ref, occurredAt, status, age }) {
  // Title and band come only from bill counts, never from outlook / cash light.
  // at-risk > 0 → short; otherwise covered. An overdrawn account with no bill
  // in the window does not change this item.
  const risk = billCounts(cache, bills, windowDays);
  if (!risk) {
    return feedItem({
      id: `bukz:bill_coverage:${ref}`,
      title: 'Bill coverage is not available yet',
      summary: 'Scheduled-bill coverage for the window.',
      occurredAt,
      status,
      meta: { kind: 'bill_coverage', windowDays: String(windowDays), cacheAge: age },
    });
  }
  const coverage = risk.atRisk > 0 ? 'short' : 'covered';
  return feedItem({
    id: `bukz:bill_coverage:${ref}`,
    title: BILL_TITLE[coverage],
    summary: `${risk.covered} covered, ${risk.atRisk} at risk, over ${windowDays} days.`,
    occurredAt,
    status,
    meta: {
      kind: 'bill_coverage',
      coverage,
      windowDays: String(windowDays),
      coveredCount: risk.covered,
      atRiskCount: risk.atRisk,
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
  const emitName = new Map(); // raw label -> safe label, or null if rejected
  for (const row of report.categories) {
    const raw = typeof groupByName.get(row.category) === 'string' ? groupByName.get(row.category).trim() : '';
    if (!raw) continue;
    // Always roll the group into the counts. A label that safeGroup rejects
    // still contributes to over/under/on, but its name is never emitted.
    if (!emitName.has(raw)) emitName.set(raw, safeGroup(raw));
    cents.set(raw, (cents.get(raw) ?? 0) + toCents(row.remaining));
    if (toCents(row.budgeted) !== 0 || toCents(row.actual) !== 0) planned.add(raw);
  }
  const flags = [];
  for (const [raw, c] of cents) {
    // At plan (exactly zero remaining) counts only for a group that has a
    // budget or spend; an empty group is not "on plan", it is just empty.
    if (c === 0 && !planned.has(raw)) continue;
    flags.push({
      group: emitName.get(raw), // null when the label is not safe to emit
      direction: c < 0 ? 'over' : c > 0 ? 'under' : 'on',
    });
  }
  const order = { over: 0, under: 1, on: 2 };
  flags.sort(
    (a, b) =>
      order[a.direction] - order[b.direction] ||
      (a.group && b.group ? a.group.localeCompare(b.group) : a.group ? -1 : b.group ? 1 : 0)
  );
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
      meta: { kind: 'uncategorized', month },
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
