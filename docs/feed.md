# Famdash feed

`feed-serve` exposes a read-only JSON feed so famdash can show a few bookkeeping signals. It follows the same split as FamPoll: pure mappers in `src/feed/feed.mjs`, and the HTTP process owns auth plus cache reads.

The dashboard (`serve`) is a different process. It stays on `127.0.0.1` with no auth and is not a feed. Do not point famdash at it — `/api/data` is the full cache.

## Endpoint

```
GET /api/feed/recent?limit=1–50
Authorization: Bearer <BUKZ_API_KEY>
```

- `GET /healthz` and `GET /` return `{"ok":true}` with no auth — liveness only, not the finance feed.
- Missing or wrong bearer → `401` `{"error":"unauthorized"}`. The key is not accepted in the query string.
- Success → `{"items": FeedItem[], "fetchedAt": "<ISO>", "pulledAt": "<ISO>"}`. `fetchedAt` is when the response was built. `pulledAt` is when the cache was last pulled (ISO, normalized). It is omitted when the cache has no usable `pulledAt`, and for placeholder responses. It is an envelope field, not an item field; item `occurredAt` stays the newest transaction date.
- `limit` clamps to 1–50 (default 10). Non-numeric values use the default.
- GET only. No YNAB or Xero calls. The handler re-reads the cache file each request.

`FeedItem` matches famdash `src/lib/feeds/types.ts`:

| Field | v0 |
|---|---|
| `id` | opaque, `bukz:<kind>:…` |
| `source` | `"bukz"` |
| `title` | no dollar amounts, no liability wording |
| `summary` | optional, same deny list |
| `occurredAt` | ISO timestamp |
| `href` | omitted |
| `status` | `ok` \| `stub` \| `error` |
| `meta` | string values only |

`status` on the item is freshness (`ok` / `stub` / `error`). The cash traffic light is **not** a meta field. It is one sentence in `summary` (`Overall light is green|yellow|red`). `meta.liabilityWatch` is `true` or `false` for engineering only, and only on that item. The words "liability", "debt", "owe", and similar never appear in `title` or `summary`.

When a real bills config is loaded, there is one `cash_outlook` item. Checkpoint and outlook are not split into two feed rows. Without a real bills config the item is omitted unless an open cash-type account (checking, savings, or cash) is already overdrawn, in which case a red light is emitted (see below).

`?amounts=1` is the only switch that may ever add rounded aggregates. These v0 kinds have no amount fields, so the flag does not add figures. Any other value (including omitting it) is scrubbed of `$`. `fundedPct` is never a key; it is mapped to `meta.band` inside the process.

## Kinds (`meta.kind`)

Locked set. The feed does not invent others.

Item shapes (all values are labels, enums, or integer counts; never names or amounts). Counts are base-10 integers as strings in `meta`.

1. `cash_outlook` — summary carries the overall light. `meta.liabilityWatch` is `true` only when that light is red. No account names.
   - The light is a look-ahead: each open account's balance minus bills due in the window (the same `outlook` rollup). Red if any account projects below zero, yellow if any is under its cushion, otherwise green.
   - **Without a real bills config** (same `billsConfigIsReal` gate as `bill_coverage`: missing, unreadable, empty, or any entry marked `"demo": true`): emit the item only when an open cash-type account is already overdrawn (signed balance below zero), as red, with the same title `Cash outlook` and summary `Overall light is red.` `meta.liabilityWatch` is `true`. The cash-type allowlist is the exact strings `checking`, `savings`, and `cash`. Those are the values the YNAB adapter copies through unchanged (`type: a.type` in `src/providers/ynab.mjs`) and that this repo's fixtures use (`checking` and `savings` in `fixtures/sample.json`, `checking` in `fixtures/ghosts.json`, `cash` in `tests/feed.test.mjs`). The match is fail-closed: an unknown or missing type is not cash. Liabilities never trigger the light, including the fixture spellings `credit_card` and `creditCard`, plus `otherLiability`, loans, lines of credit, and any other non-allowlisted type. Closed accounts are ignored. The real-bills `outlook` path is unchanged and does not use this allowlist. Never green or yellow — those would read as a look-ahead when bills were not checked. Copy does not mention bills coverage. No balances, account names, or amounts. Demo bills are not read for the light. If no open cash-type account is already overdrawn, the item is omitted (no placeholder). The no-cache and error placeholder sets still include the generic yellow stub, which is not computed from bills.
2. `uncategorized` — title `N uncategorized`. Summary `Nothing is missing a category this month.` (N = 0), `1 row this month has no category.` or `N rows this month have no category.` Meta: `count` (same N), `month` (`YYYY-MM`). `isUncategorized`: null or blank category, the label `Uncategorized`, or a null/blank `categoryId`. Transfers are excluded. No category names or hints.
3. `bill_coverage` — title from the coverage band. Summary `N covered, M at risk, over 14 days.` Meta: `coverage` `covered`|`watch`|`short`, `windowDays`, `coveredCount`, `atRiskCount` (exactly these keys; integers as base-10 strings). The summary is the generic `Scheduled-bill coverage for the window.` and the count keys are omitted if the counts cannot be computed.
   - A bill counts when it is active and due in the window (after the newest transaction date, through `windowDays`). It maps to its paying account by `paidFrom` equal to the account `name` (the same mapping `outlook` uses).
   - **At risk**: each paying account is projected on its own, never pooled with other accounts. Walking that account's bills in due-date order (same-day bills smallest first), a bill is at risk when the projected balance on its due date is below the bill amount. A bill with several due dates in the window is at risk if any one is. Otherwise **covered**.
   - Bills due in the window that cannot be evaluated (no amount, no `paidFrom`, `paidFrom` not an open account, or no balance) are in neither count and are not emitted.
   - Amounts and balances are compared inside the process and never emitted.
   - **Omitted without a real bills config.** The item is not emitted at all (no placeholder, no zero counts) when the bills config is missing or unreadable, the bills path is not given, the list is empty, or any entry carries `"demo": true`. The marker is explicit: every entry of `fixtures/bills.json` has `"demo": true`, so serving the demo file never reads as real coverage. Any marked entry makes the whole config demo. Other bill consumers ignore the field. A real `config/bills.json` has no marker and is emitted as above. The no-cache and error placeholder sets are unchanged. `cash_outlook` uses the same real-config gate for the look-ahead light, with the overdrawn cash-type red exception above.
4. `budget_funding` — title from `meta.band`. Summary `N over, M under, K on.` (group counts for the month in view, including at-plan groups; no group names) or `No group plans to compare yet.` Meta: `band` `hold`|`partial`|`funded`, `overGroups`, `underGroups`, `onGroups` (omitted when there are no groups). The percent is mapped internally and is not emitted.
5. `variance_flag` — category **group** label (`meta.group`) and `meta.direction` `over`|`under`. Title `<group> is over|under`. No amounts. One item per group that is off its plan, over first. Groups at plan (remaining exactly zero, with a budget or spend) get no row; they are counted in `budget_funding.meta.onGroups`.

`meta.cacheAge` (whole seconds) is freshness, not a kind field. It is present when the cache has a `pulledAt`.

## Freshness

The feed serves the last successful cache. It does not block on a live pull.

- Cache age ≤ 6 hours → item `status: "ok"` and `meta.cacheAge` (whole seconds).
- Older than 6 hours → the same kinds, computed from that cache, with `status: "stub"`.
- No cache, or a cache with no transactions → five placeholder items, `status: "stub"`. The variance placeholder is not a spending signal (`summary` says so).

## Deny list

Never put these in titles, summaries, meta, errors, or logs: payees, merchants, account names or ids, last4, institutions, dollar amounts (including rounded aggregates, unless a future schema is behind `amounts=1`), balances, Ready to Assign, `fundedPct`, projections, bill totals, budget ids, person names, emails, phones, addresses, receipt text, tokens, `.env`, raw transaction ids.

`buildFeed` drops a payload that trips those checks and returns generic `error` placeholders instead. It does not echo what matched.

## Run

```sh
# key in .env or the environment — never in the command line of a shared log
node bin/bukz.mjs feed-serve --in fixtures/sample.json --bills fixtures/bills.json
curl -H "Authorization: Bearer $BUKZ_API_KEY" \
  "http://127.0.0.1:7801/api/feed/recent?limit=10"
```

`node bin/bukz.mjs check` reports `BUKZ_API_KEY` as a boolean only.

Default bind is `127.0.0.1:7801` (`--host` / `BUKZ_FEED_HOST`, `--port` / `BUKZ_FEED_PORT`).

Loopback (`127.0.0.1`, `localhost`, `::1`) starts with no extra flag. Any other host is refused before the process listens. Pass `--allow-non-loopback` or set `BUKZ_FEED_ALLOW_NON_LOOPBACK=1` to opt in. Either one is enough; the env value must be exactly `1`. This repository is **public**. Cipher must CLEAR before that flag. Do not publish a URL until then. The refusal names the flag and the host you asked for. It does not include secrets, tokens, or `.env` contents.
