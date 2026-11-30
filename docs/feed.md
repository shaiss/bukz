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
- Success → `{"items": FeedItem[], "fetchedAt": "<ISO>", "pulledAt": "<ISO>"}`. `fetchedAt` is when the response was built. `pulledAt` is when the cache was last pulled (ISO, normalized). It is an envelope field, not an item field; item `occurredAt` stays the newest transaction date. `pulledAt` is omitted when the cache has no parseable `pulledAt`, and on placeholder responses: no cache, a cache with no dated transactions, a builder error, or a sealed payload. A stale cache that still produces computed items keeps `pulledAt` so the panel can show age. Only a `pull` sets `pulledAt`. Local `assign` and `recategorize` edits preserve the existing value.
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

There is one `cash_outlook` item. Checkpoint and outlook are not split into two feed rows.

`?amounts=1` is the only switch that may ever add rounded aggregates. These v0 kinds have no amount fields, so the flag does not add figures. Any other value (including omitting it) is scrubbed of `$`. `fundedPct` is never a key; it is mapped to `meta.band` inside the process.

## Kinds (`meta.kind`)

Locked set. The feed does not invent others.

Item shapes (all values are labels, enums, or integer counts; never names or amounts). Counts are base-10 integers as strings in `meta`.

1. `cash_outlook` — summary carries the overall light. `meta.liabilityWatch` is `true` only when that light is red. No account names.
2. `uncategorized` — title `N uncategorized`. Summary `Nothing is missing a category this month.` (N = 0), `1 row this month has no category.` or `N rows this month have no category.` Meta: `count` (same N), `month` (`YYYY-MM`). `isUncategorized`: null or blank category, the label `Uncategorized`, or a null/blank `categoryId`. Transfers are excluded. No category names or hints. A no-cache or error placeholder is not a zero count: its title is `Category inbox is not available yet`, its summary is `No fresh cache to read.`, and `count` is omitted (`month` remains).
3. `bill_coverage` — title from the coverage band. Summary `N covered, M at risk, over 14 days.` The title and `meta.coverage` are derived only from those bill counts: `atRiskCount` > 0 → `short` (`Bill coverage is tight`); otherwise `covered` (`Scheduled bills look covered`). They do not follow the cash outlook or any account that has no bill in the window. Meta (all values are strings): `kind`, `coverage` (`covered`|`short`), `windowDays`, `coveredCount`, `atRiskCount` (integers as base-10 strings), and `cacheAge` when the cache has a `pulledAt`. `watch` remains only on placeholder bill items. If the counts cannot be computed, the title is `Bill coverage is not available yet`, the summary is the generic `Scheduled-bill coverage for the window.`, and the count keys and `coverage` are omitted.
   - A bill counts when it is active and due in the window (after the newest transaction date, through `windowDays`). It maps to its paying account by `paidFrom` equal to the account `name` (the same mapping `outlook` uses).
   - **At risk**: each paying account is projected on its own, never pooled with other accounts. Walking that account's bills in due-date order (same-day bills smallest first), a bill is at risk when the projected balance on its due date is below the bill amount. A bill with several due dates in the window is at risk if any one is. Otherwise **covered**.
   - Bills due in the window that cannot be evaluated (no amount, no `paidFrom`, `paidFrom` not an open account, or a null, blank, or non-finite paying-account balance) are in neither count and are not emitted. A missing balance is never treated as zero.
   - Amounts and balances are compared inside the process and never emitted.
   - **Omitted without a real bills config.** The item is not emitted at all (no placeholder, no zero counts) when the bills config is missing or unreadable, the bills path is not given, the list is empty, any entry is null, a non-object, or unschedulable, or any entry carries `"demo": true`. An entry is unschedulable when its cadence is unknown (anything other than `monthly`, `manual`, `weekly`, `biweekly`, `quarterly`, or `annual`; a missing cadence is `monthly`), when a `monthly` or `manual` bill has no usable `dayOfMonth`, when a `weekly` or `biweekly` bill has no `anchor`, or when a `quarterly` or `annual` bill has no usable `dayOfMonth` and `month`. `dayOfMonth` must be an integer 1–31 and `month` an integer 1–12; a falsy, 0, out-of-range, or non-integer value fails closed. The marker is explicit: every entry of `fixtures/bills.json` has `"demo": true`, so serving the demo file never reads as real coverage. Any marked or malformed entry makes the whole config ineligible. Other bill consumers ignore the `demo` field. A real `config/bills.json` has no marker and is emitted as above. The no-cache and error placeholder sets are unchanged. `cash_outlook` still reads whatever bills are loaded.
4. `budget_funding` — title from `meta.band`. Summary `N over, M under, K on.` (group counts for the month in view, including at-plan groups; no group names) or `No group plans to compare yet.` A planned group whose label is not safe to emit still counts in those tallies; its name never appears. Meta: `band` `hold`|`partial`|`funded`, `overGroups`, `underGroups`, `onGroups` (omitted when there are no groups). The percent is mapped internally and is not emitted.
5. `variance_flag` — category **group** label (`meta.group`) and `meta.direction` `over`|`under`. Title `<group> is over|under`. No amounts. One item per group that is off its plan and whose label is safe to emit, over first. Groups at plan (remaining exactly zero, with a budget or spend) get no row; they are counted in `budget_funding.meta.onGroups`. A planned group whose label is not safe to emit gets no row either; it still counts in the funding rollup.

`meta.cacheAge` (whole seconds) is freshness, not a kind field. It is present when the cache has a `pulledAt`.

## Freshness

The feed serves the last successful cache. It does not block on a live pull.

- Cache age ≤ 6 hours → item `status: "ok"` and `meta.cacheAge` (whole seconds).
- Older than 6 hours → the same kinds, computed from that cache, with `status: "stub"`.
- No cache, or a cache with no transactions → five placeholder items, `status: "stub"`. The variance placeholder is not a spending signal (`summary` says so). The uncategorized placeholder omits `count` (it means no data, not zero uncategorized rows).

## Deny list

Never put these in titles, summaries, meta, errors, or logs: payees, merchants, account names or ids, last4, institutions, dollar amounts (including rounded aggregates, unless a future schema is behind `amounts=1`), balances, Ready to Assign, `fundedPct`, projections, bill totals, budget ids, person names, emails, phones, addresses, receipt text, tokens, `.env`, raw transaction ids.

`buildFeed` drops a payload that trips those checks and returns generic `error` placeholders instead. It does not echo what matched.

One narrow exception to the name check: a variance item carries its category-group label in three places the builder writes (title `<group> is over|under`, the id slug, `meta.group`). When all three have exactly that shape and the label is a real group in the cache, the label is masked for the payee/account/category-name substring check only, so a category called "Food" does not seal a group called "Food & Dining". The same text anywhere else (summary, another meta key, a different title) still hits, and `$`, decimal, email, phone, uuid, secret-marker and liability checks always run on the unmasked payload.

## Process log

Each authorized `GET /api/feed/recent` that returns 200 writes one JSON line to stdout: `{"feed":{"items":N,"ok":N,"stub":N,"error":N,"sealed":false,"builderError":false,"trips":[],"forbiddenHits":0}}`. `trips` lists fixed check names (`$`, `decimal-amount`, `fundedPct`, `rta`, `email`, `phone`, `secret-marker`, `uuid`, `forbidden-string`, `liability-copy`); `forbiddenHits` is a count. It never contains a matched value, id, header, path, or query string. Nothing is added to the response body. `sealed: true` with `error` equal to `items` means the payload was replaced by placeholders; `builderError: true` means the item builder threw.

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
