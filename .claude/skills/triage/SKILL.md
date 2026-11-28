---
name: triage
description: Use when the user wants to categorize uncategorized transactions, clear unapproved transactions, or get to inbox-zero on their budget.
---

# Transaction triage

Propose categories for everything uncategorized, and review everything unapproved — the bookkeeper's inbox-zero.

## Steps

1. **Get data:** see `_shared/data-prep.md` (fresh pull, or `--in fixtures/sample.json` for demo).
2. **List the inbox:** `node bin/bukz.mjs uncategorized` (output is capped at 100 rows per bucket; the `count` field has the true total — say if you're only seeing a page).
3. **Load the vocabulary:** see `_shared/data-prep.md` (only ever propose categories that exist in the user's budget).
4. **Propose a category where `payee-match` finds a lead.** Start from `node bin/bukz.mjs payee-match` (read-only; add `--account` to focus). Check `payeesListed.listed` against `payeesListed.total`; if the listing is capped (default `--top` 100), rerun with `--top` high enough to include every group — omitted groups are not `none` and would otherwise be skipped. Its `proposal.confidence` and `proposal.rule` are the evidence. Proposals with `lowConfidence: true` (confidence below 0.70) stay in the list as low-confidence leads: show them marked as such, do not hide them, and do not treat them as ready to apply. `status: review` rows (Zelle, Venmo, Cash App, PayPal, transfers to people) go to the ask-the-human pile, never to a category. Judge its proposals before presenting them; it does not decide. Apply only with the existing per-row `recategorize` command (dry-run first, `--yes` only after explicit OK). There is no batch apply. For rows it leaves as `none` (no usable history; do not widen fuzzy matching to force a proposal):
   - Best evidence: the same payee's categorized history elsewhere in the cache.
   - Next: merchant-type inference from the payee name and amount.
   - A bare "Check #204" is unknowable from data — put it in the ask-the-human pile, don't guess.
5. **Report** with confidence, ask-pile last. Include each transaction's `account` (show `—` if none) so the user can find the row in their app:

   | Date | Payee | Account | Amount | Proposed category | Confidence | Basis |

6. **Unapproved transactions:** flag any that also look mis-categorized or anomalous; otherwise list them briefly for one-click approval by the user in their app.

## Rules

- Never invent a category name that isn't in the `categories` output.
