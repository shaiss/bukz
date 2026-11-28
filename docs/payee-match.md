# `payee-match`: proposed categories for the uncategorized backlog

**Read-only. Proposals only.** The command reads the local cache (or `--in FILE`),
never calls a provider, and never writes anywhere: not to YNAB, not to `config/`,
not to the cache. Output is a lead for a human, not a verdict. A proposal is
applied one row at a time with `recategorize` (dry-run first, `--yes` only after
the user's explicit OK).

```sh
node bin/bukz.mjs payee-match                              # whole backlog, all accounts
node bin/bukz.mjs payee-match --account "Checking" --account "Card"
node bin/bukz.mjs payee-match --min-confidence 0.7 --top 40
node bin/bukz.mjs payee-match --in fixtures/payee-match.json \
  --rules fixtures/payee-match-rules.json                  # synthetic demo
```

| Flag | Meaning |
|---|---|
| `--account X` | Limit the backlog (and the precision report's test rows) to an account (id, name or fragment). Repeatable. History is always global: a payee categorized on one account informs another. |
| `--rules FILE` | Curated payee→category rules (`config/rules.json` if present; same schema as `rule-check`). |
| `--min-confidence N` | Hide proposals below `N` (0–1). They are counted as `belowMinConfidence`, not listed. Default 0 (nothing hidden). This is an optional hide filter, not the 0.70 labeling cutoff. |
| `--min-similarity N` | Fuzzy cutoff (0–1, default 0.8). Not widened for payees with no history. |
| `--holdout F` | Fraction of the newest approved history held out for the precision report (default 0.2; must be greater than 0 and less than 1). |
| `--top N` | Payee groups to list (default 100). Summary counts are always complete. Groups hidden by `--min-confidence` do not occupy listing slots and are not included in `payeesListed.total`. |
| `--no-evaluate` | Skip the precision/coverage report. |

## What it does

The backlog is every non-transfer row that `isUncategorized` (the shared
helper) says is uncategorized. Rows are grouped by (account, payee, outcome) and
ranked: accounts by uncategorized count, then payees by uncategorized count, so
the biggest sources of inbox work come first. Each group lists its transaction
ids, so a human can feed them to `recategorize`.

Each group has one `status`:

- `proposed`: carries `proposal: { category, confidence, rule, evidence }`.
  When `confidence` is below 0.70, the proposal also has `lowConfidence: true`.
  Those rows stay listed as low-confidence leads; they are not hidden.
- `review`: person-to-person money or a transfer to a person. **Never** matched
  to a category. See below.
- `none`: no rule fired (no usable history, or the history was unusable). Rows
  with no history stay `none`; fuzzy matching is not widened to cover them.
- `belowMinConfidence`: a proposal exists but is under the optional
  `--min-confidence` hide filter. Counted, not listed.

### Rules, strongest first (the first that fires wins)

| `rule` | Fires when | Confidence |
|---|---|---|
| `curated-exact` | the exact payee is in the curated rule set | 0.99 |
| `curated-normalized` | the *normalized* payee equals a curated rule's | 0.95 |
| `history-exact` | same payee string, previously categorized and approved | `shrunk` |
| `history-normalized` | same normalized payee (merchant variants) | 0.95 × `shrunk` |
| `history-fuzzy` | bigram similarity ≥ `--min-similarity` to a history payee that shares a significant token | similarity × `shrunk` |

`shrunk = (top + 1) / (n + 2)`: how dominant the top category is in the matched
history (`top` rows of `n`), pulled toward 0.5 when the history is thin. For
fuzzy matches, neighbours within 0.05 of the best similarity are pooled, so a
payee equidistant from two categories shows as split rather than as a confident
pick. Confidence is a deterministic score, not a probability; the holdout
report below is how to judge its calibration.

**Normalization** lowercases; keeps the merchant after a processor prefix
(`SQ *`, `TST*`, …) or before a reference code (`NAME*REF123`); drops `#123`
store numbers, digit-only and reference-code tokens, and a trailing state code;
and removes punctuation and apostrophes.

### What counts as history

Only rows that are **categorized, approved by a human, not a transfer, not
person-to-person, and in a category that exists in the budget's category list**.
Unapproved categorizations (YNAB's own guesses, or your pending edits) never
train it.

### Person-to-person: always `review`

A payee, bank-original payee text, or memo that mentions Zelle, Venmo, Cash App,
Square Cash, PayPal, Apple Cash, Popmoney, QuickPay or P2P is `review`; so is a
payee that mentions a transfer, xfer or wire. Spacing and hyphen variants are
included (`CASH  APP`, `cash-app`, `Pay Pal`), as is the PayPal processor
prefix (`PP *Name`). This is deliberately over-inclusive (a false `review`
costs a glance; a wrong category on money sent to a person costs more). PayPal
is always `review` because merchant versus person cannot be told from the
payee string. The guard runs before curated rules and history, including when
the P2P hit is only in the memo or the bank-original payee. These rows also
never train the matcher, so a categorized Zelle row cannot leak into a fuzzy
match.

## Precision against approved history

`evaluation` holds approved history out and measures the matcher against it:

- **Method** (`temporal-holdout`): trainable rows are ordered by (date, id). The
  oldest `1 − holdout` train; the newest `holdout` are the test set (learn from
  the past, categorize what comes next). The history index is built from the
  training split only (test rows do not leak into history). When curated rules
  are loaded, they are also applied to test rows, same as the live command.
  Each test row is scored against its approved category.
- `precision(t)` = correct / proposed at confidence ≥ `t`. `null` when nothing
  cleared `t`.
- `coverage(t)` = proposed at confidence ≥ `t` / eligible test rows. Eligible
  excludes person-to-person rows (never matched by design; counted in
  `p2pExcludedRows`).
- `overall`, `novelPayee` (test rows whose exact payee never appears in
  training: the case fuzzy matching exists for) and `byRule` are reported at
  thresholds 0.50, 0.60, 0.70, 0.80, 0.90, 0.95.
- Aggregates only: no payee, amount or account appears in `evaluation`.

The default confidence threshold is 0.70: proposals at or above it are ordinary
leads, and proposals below it are still shown, marked `lowConfidence`. These
are leads for a human to review, not answers, and they are not hidden. Apply
one row at a time with `recategorize`. There is no batch apply and no write
path in this command.

## Applying a proposal

```sh
node bin/bukz.mjs recategorize --txn <id> --category "<proposed category>"        # dry-run
node bin/bukz.mjs recategorize --txn <id> --category "<proposed category>" --yes  # only after explicit OK
```

`payee-match` has no `--yes` and no write path. There is no batch apply.
