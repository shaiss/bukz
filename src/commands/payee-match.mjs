import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse, out, num } from '../cli.mjs';
import { loadData, meta } from '../data.mjs';
import { configPath } from '../config.mjs';
import { resolveAccount, accountRows } from '../account-select.mjs';
import {
  matchBacklog,
  evaluateHoldout,
  buildHistoryIndex,
  DEFAULT_MIN_SIMILARITY,
  DEFAULT_CONFIDENCE_THRESHOLD,
} from '../analysis/payee-match.mjs';

const LIST_CAP = 100; // payee groups listed by default; counts in summary are complete

// READ-ONLY. Proposes categories for the uncategorized backlog from the books'
// own approved history (+ curated rules when present), ranked by the accounts
// and payees that produce the most uncategorized rows. Every proposal carries a
// confidence and the rule that fired. Person-to-person money is `review`, never
// matched. There is NO write path: apply a proposal per row with `recategorize`
// (dry-run first, `--yes` only after the user's explicit OK).
//   --account <id|name|fragment>   repeatable; default: all accounts
//   --rules FILE                   curated rules (default config/rules.json if present)
//   --min-confidence 0..1          hide proposals below this (counted, not listed;
//                                  default 0). Distinct from the 0.70 labeling
//                                  cutoff: below 0.70 stays listed as a
//                                  low-confidence lead unless this flag hides it.
//   --min-similarity 0..1          fuzzy cutoff (default 0.8)
//   --holdout F                    fraction of newest approved history held out
//                                  for the precision report (default 0.2;
//                                  exclusive: must be > 0 and < 1)
//   --top N                        payee groups to list (default 100)
//   --no-evaluate                  skip the precision/coverage report
export async function run(argv) {
  const opts = parse(argv, {
    account: { type: 'string', multiple: true },
    rules: { type: 'string' },
    'min-confidence': { type: 'string' },
    'min-similarity': { type: 'string' },
    holdout: { type: 'string' },
    top: { type: 'string' },
    'no-evaluate': { type: 'boolean' },
  });
  const minConfidence = num(opts['min-confidence'], 0);
  const minSimilarity = num(opts['min-similarity'], DEFAULT_MIN_SIMILARITY);
  const holdout = num(opts.holdout, 0.2);
  const top = num(opts.top, LIST_CAP);
  for (const [flag, v] of [['--min-confidence', minConfidence], ['--min-similarity', minSimilarity]]) {
    if (v < 0 || v > 1) throw new Error(`${flag} must be between 0 and 1`);
  }
  if (!Number.isInteger(top) || top < 1) throw new Error('--top must be a positive integer');

  const data = loadData(opts);
  const categoryNames = Array.isArray(data.categories)
    ? new Set(data.categories.map((c) => c.name))
    : null;

  let scope = data.transactions;
  let accountNames = null;
  if (opts.account?.length) {
    const resolved = opts.account.map((a) => resolveAccount(data, a));
    const ids = new Set();
    for (const r of resolved) for (const t of accountRows(data.transactions, r)) ids.add(t.id);
    scope = data.transactions.filter((t) => ids.has(t.id));
    accountNames = resolved.map((r) => r.name);
  }

  const rulesPath = opts.rules ? resolve(process.cwd(), opts.rules) : configPath('rules.json');
  let rules = [];
  let rulesFile = null;
  if (opts.rules || existsSync(rulesPath)) {
    rules = JSON.parse(readFileSync(rulesPath, 'utf8'));
    if (!Array.isArray(rules)) throw new Error('rules file must be a JSON array of { payee, category, active?, notes? }');
    rulesFile = opts.rules ?? 'config/rules.json';
  }

  const index = buildHistoryIndex(data.transactions, { categoryNames });
  const result = matchBacklog(data.transactions, scope, {
    categoryNames, index, rules, minConfidence, minSimilarity,
  });
  const listable = result.payees.filter((g) => g.status !== 'belowMinConfidence');
  const listed = listable.slice(0, top);
  const evaluation = opts['no-evaluate']
    ? null
    : evaluateHoldout(data.transactions, {
        categoryNames,
        rules,
        holdout,
        minSimilarity,
        scopeIds: accountNames ? scope.map((t) => t.id) : null,
      });

  out({
    meta: meta(data, opts),
    query: {
      accounts: accountNames ?? 'all',
      rulesFile,
      rulesLoaded: rules.length,
      minConfidence,
      confidenceThreshold: DEFAULT_CONFIDENCE_THRESHOLD,
      minSimilarity,
      holdout,
      top,
    },
    note:
      'Proposals only — leads, not verdicts. Confidence below 0.70 is marked ' +
      'lowConfidence and still listed. Nothing was written. Apply per row with ' +
      '`recategorize --txn <id> --category "<name>"` (dry-run first; --yes only on explicit OK). ' +
      'There is no batch apply.',
    ...result,
    payees: listed,
    payeesListed: { listed: listed.length, total: listable.length },
    evaluation,
  });
}
