# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What bukz is

bukz turns Claude Code into a professional bookkeeper's AI team — it accelerates a human bookkeeper, it does not replace one. The architecture enforces a strict split:

- **Deterministic plumbing is code**: fetching transactions, statistics, sampling, matching live in a zero-dependency Node CLI (`bin/bukz.mjs` + `src/`). Every number in a report must be reproducible.
- **Judgment is Claude**: deciding whether a flagged transaction is actually wrong happens in the skills (`.claude/skills/`), which consume the CLI's JSON output.

When adding features, keep this split: never have a skill ask Claude to compute statistics, and never have the CLI make judgment calls.

## Golden rules

1. **NEVER read `.env`** (it is also permission-denied in `.claude/settings.json`). It holds API tokens. Config debugging goes through `node bin/bukz.mjs check`, which prints booleans only. Never ask the user to paste a token into chat; if they do, tell them to revoke and rotate it.
2. **Flag, then offer to apply with confirmation.** Analysis output is leads for triage. Write commands (`recategorize`, YNAB only) are dry-run by default; a skill may apply a fix only after showing the user the planned edit and getting their explicit OK (`--yes`). No money movement; splits are refused; categories must exist. The human remains the source of truth.
3. **Flag, don't verdict**: analysis output is leads for triage, and reports should present them that way.

## Commands

```sh
node bin/bukz.mjs help            # full CLI reference
node bin/bukz.mjs check           # config doctor (safe: booleans only)
node bin/bukz.mjs pull            # fetch books → data/transactions.json (incremental by default)
node bin/bukz.mjs pull --full     # re-fetch everything (ignore the cache cursor)
node bin/bukz.mjs sync-config     # hub Sheet → config/bills.json + rules.json (demo: --from fixtures/sheets-hub.json)
node bin/bukz.mjs anomalies       # (also: spot-check, mismatches, rules, rule-check, uncategorized, match, categories, budgets)
node bin/bukz.mjs pl              # reporting: pl, cashflow, balances, variance, outlook
node bin/bukz.mjs payee-match     # read-only category PROPOSALS for the uncategorized backlog (confidence + rule; below 0.70 = low-confidence lead, still listed; P2P = review); docs/payee-match.md
node bin/bukz.mjs ghosts          # read-only imported-duplicate leads (+ drift vs an issuer balance you supply); docs/ghosts.md
node bin/bukz.mjs serve           # localhost dashboard SPA over the cache (read-only)
node bin/bukz.mjs feed-serve      # famdash GET /api/feed/recent (Bearer BUKZ_API_KEY; non-loopback hard-fails; see docs/feed.md)
node bin/bukz.mjs assign          # MUTATING (YNAB budget): assign dollars; dry-run unless --yes

node --test                        # run all tests
node --test tests/analysis.test.mjs  # run one test file
node fixtures/generate.mjs         # regenerate demo fixtures
```

There is no build/lint step — plain ESM (`.mjs`), Node ≥ 18, zero runtime dependencies (no `npm install` needed; keep it that way).

Every analysis command accepts `--in FILE` — `--in fixtures/sample.json` is demo mode and works without API keys. `--since YYYY-MM-DD` and `--until YYYY-MM-DD` filter (inclusive bounds); `--provider ynab|xero` selects the source. Curated rules: `rule-check --rules fixtures/rules.json`. Sheets sync demo: `sync-config --from fixtures/sheets-hub.json`.

## Architecture

```
bin/bukz.mjs           dispatcher → src/commands/<name>.mjs (thin wrappers)
src/providers/         ynab.mjs, xero.mjs — normalize to the shared transaction
                       shape documented in providers/index.mjs
src/analysis/          pure functions: stats.mjs (median/MAD/robustZ),
                       anomalies.mjs, mismatches.mjs, rules.mjs,
                       curated-rules.mjs, payee-match.mjs (fuzzy proposals), sample.mjs; reporting: money.mjs,
                       period.mjs, pl.mjs, cashflow.mjs, variance.mjs, outlook.mjs
src/data.mjs           cache I/O; data/transactions.json is the analysis input
src/config.mjs         loader + atomic writer for config/ — gitignored curated
                       registries (bills.json, rules.json, entities.json)
src/sheets/            Google Sheets read-path (service-account JWT + parsers)
src/server.mjs         read-only localhost server behind `serve` (static SPA
                       from web/ + /api/data + /api/bills); web/ holds the
                       zero-dependency SPA, which imports the same analysis
                       modules the CLI runs — one source of truth for numbers
src/feed/              pure mappers (feed.mjs) + GET /api/feed/recent
                       (server.mjs) for famdash. Bearer BUKZ_API_KEY, last
                       cache only, default bind 127.0.0.1. Non-loopback
                       hosts hard-fail unless --allow-non-loopback or
                       BUKZ_FEED_ALLOW_NON_LOOPBACK=1. Not the dashboard.
.claude/skills/        the AI team: bukz-setup, spot-check, anomalies,
                       mismatches, rules, triage, receipts, close-review,
                       weekly-checkpoint, budget
fixtures/generate.mjs  writes sample.json with PLANTED issues — each plant has
                       a matching test assertion; keep them in sync
```

Key conventions that span files:

- **Normalized transaction shape** (contract between providers, analysis, and skills) is documented in `src/providers/index.mjs`. Amounts are currency units, **negative = outflow**. Splits become one row per line. `transfer: true` rows are excluded from all analysis — except `cashflow`, deliberately: transfers ARE cash movement.
- **Determinism everywhere**: anomaly "now" is the newest transaction date (not wall clock), spot-check sampling is seeded (mulberry32). Same data + same flags = same output, so fixtures never go stale and reviews are reproducible. Reporting periods follow the same rule: `pl` defaults to the newest transaction's month, `outlook`'s reference date is the newest transaction date.
- **Robust statistics**: outlier detection uses median/MAD (`robustZ`), never mean/stdev — amounts are heavy-tailed. `robustZ` has a documented fallback for zero-spread (flat subscription) histories.
- **Money math is integer cents** (`src/analysis/money.mjs`), rounded to 2dp only at the output edge — reporting sums never drift.
- **All CLI output is JSON on stdout**, led by a `meta` block (`provider`, `pulledAt`, …) so skills can judge staleness.

## Adding a provider

Implement `listSources`, `checkAuth`, `fetchCategories`, `fetchTransactions({ since })` in `src/providers/<name>.mjs`, normalize to the shared shape (mind the sign convention), and register it in `src/providers/index.mjs`. Error messages should name the missing env var and where to get the credential — see the existing providers.

## Xero specifics worth knowing

Auth is a Custom Connection (OAuth2 client_credentials — no browser flow, token bound to one org). MVP fetches `BankTransactions` only (invoices/bills are roadmap). Xero JSON dates arrive as `/Date(ms)/` — `toIsoDate` in `xero.mjs` handles both that and ISO. The chart of accounts plays the role of categories.
