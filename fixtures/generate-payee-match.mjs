// Regenerates fixtures/payee-match.json (+ payee-match-rules.json) — a SYNTHETIC
// demo for `payee-match`. Every payee, id, and amount is invented; no real books.
// Each PLAN has a matching assertion in tests/payee-match.test.mjs.
//
//   M1  Example Grocer: 6 approved → Groceries; 2 uncategorized         → history-exact
//   M2  Example Coffee: 3 approved → Dining; uncategorized
//       "SQ *EXAMPLE COFFEE #482 PA" (processor prefix, store #, state)  → history-normalized
//   M3  Example Hardware Store: 4 approved → Home; uncategorized
//       "Example Hardware Stores" (different merchant string)            → history-fuzzy
//   M4  Example Superstore: 3 Groceries + 3 Household (no dominant)      → history-exact,
//       low confidence (0.5) — shows up under --min-confidence 0.6 as hidden
//   M5  P2P: Zelle / Venmo / Cash App / PayPal / wire-to-person payees,
//       a memo-only "sent via venmo", all uncategorized                  → review, never a category
//       Approved P2P history ("Zelle payment to Sam Example" → Gifts ×3)
//       must NOT train, so an uncategorized "Zelle payment to Pat Example"
//       cannot be fuzzy-matched to Gifts                                 → review
//   M6  Totally Novel Merchant (no history)                              → none
//   M7  Curated rules (payee-match-rules.json): "Example Utility Co"
//       (exact) and "Example Insurance" (matches "EXAMPLE INSURANCE #9981"
//       by normalized payee); neither has history                        → curated-exact / curated-normalized
//   M8  Example Pharmacy: 5 categorized but NOT approved → Health;
//       uncategorized Example Pharmacy                                   → none (unapproved never trains)
//   M9  Example Gym: 3 approved in "Retired Category" (not in the budget's
//       category list); uncategorized Example Gym                        → none
//   M10 Transfer rows (transfer: true) never proposed or trained
//   M11 Two accounts: Demo Checking carries more uncategorized rows than
//       Demo Card, so it ranks first
//
// Run: node fixtures/generate-payee-match.mjs [OUT_DIR]

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const CHK = 'Demo Checking';
const CARD = 'Demo Card';
const transactions = [];
let n = 0;
const add = (date, payee, category, extra = {}) => {
  transactions.push({
    id: `pm-${String(++n).padStart(3, '0')}`,
    date,
    amount: extra.amount ?? -10,
    payee,
    category,
    categoryId: category == null ? null : `cat-${category.toLowerCase().replace(/\W+/g, '-')}`,
    account: extra.account ?? CHK,
    memo: extra.memo ?? '',
    status: 'cleared',
    approved: extra.approved ?? category != null,
    transfer: extra.transfer ?? false,
    provider: 'fixture',
  });
};
const months = ['2026-01-05', '2026-02-05', '2026-03-05', '2026-04-05', '2026-05-05', '2026-06-05'];

// M1
for (const d of months) add(d, 'Example Grocer', 'Groceries');
add('2026-07-02', 'Example Grocer', null);
add('2026-07-09', 'Example Grocer', null);
// M2
for (const d of months.slice(0, 3)) add(d, 'Example Coffee', 'Dining');
add('2026-07-03', 'SQ *EXAMPLE COFFEE #482 PA', null);
// M3
for (const d of months.slice(0, 4)) add(d, 'Example Hardware Store', 'Home');
add('2026-07-04', 'Example Hardware Stores', null, { account: CARD });
// M4
for (const d of months.slice(0, 3)) add(d, 'Example Superstore', 'Groceries');
for (const d of months.slice(3)) add(d, 'Example Superstore', 'Household');
add('2026-07-05', 'Example Superstore', null);
// M5
for (const d of months.slice(0, 3)) add(d, 'Zelle payment to Sam Example', 'Gifts');
add('2026-07-06', 'Zelle payment to Pat Example', null);
add('2026-07-06', 'Venmo Example Person', null);
add('2026-07-07', 'CASH APP*Example Person', null);
add('2026-07-07', 'PAYPAL *EXAMPLE SHOP', null, { account: CARD });
add('2026-07-08', 'Online wire transfer to Example Person', null);
add('2026-07-08', 'Example Person', null, { memo: 'sent via venmo' });
// M6
add('2026-07-10', 'Totally Novel Merchant', null, { account: CARD });
// M7
add('2026-07-11', 'Example Utility Co', null);
add('2026-07-11', 'EXAMPLE INSURANCE #9981', null);
// M8
for (const d of months.slice(0, 5)) add(d, 'Example Pharmacy', 'Health', { approved: false });
add('2026-07-12', 'Example Pharmacy', null);
// M9
for (const d of months.slice(0, 3)) add(d, 'Example Gym', 'Retired Category');
add('2026-07-13', 'Example Gym', null);
// M10
add('2026-07-14', 'Transfer : Demo Savings', null, { transfer: true });
add('2026-07-14', 'Transfer : Demo Checking', 'Groceries', { transfer: true, account: 'Demo Savings' });

transactions.sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date.localeCompare(b.date)));

const categories = ['Groceries', 'Dining', 'Home', 'Household', 'Utilities', 'Insurance', 'Gifts', 'Health'].map(
  (name) => ({ id: `cat-${name.toLowerCase()}`, name, group: 'Demo' })
);

const rules = [
  { payee: 'Example Utility Co', category: 'Utilities', active: true, notes: 'Synthetic curated rule' },
  { payee: 'Example Insurance', category: 'Insurance', active: true },
  { payee: 'Example Inactive', category: 'Home', active: false },
];

const outDir = process.argv[2] ?? resolve(dirname(fileURLToPath(import.meta.url)));
writeFileSync(
  resolve(outDir, 'payee-match.json'),
  JSON.stringify(
    { pulledAt: '2026-07-20T00:00:00.000Z', provider: 'fixture', since: '2026-01-01', categories, transactions },
    null,
    2
  ) + '\n'
);
writeFileSync(resolve(outDir, 'payee-match-rules.json'), JSON.stringify(rules, null, 2) + '\n');
console.log(`wrote ${transactions.length} transactions + ${rules.length} rules to ${outDir}`);
