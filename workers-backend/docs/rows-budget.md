# Rows-read budget

Why this file exists: on 2026-12-16 the account's Durable Objects free-tier budget was spent twice in one day and the
Worker answered 500 ("Exceeded allowed rows read in Durable Objects free tier") for hours both times. The cause was one
query on a hot path that nobody had measured. These are the numbers, so the next person does not have to rediscover them.

## What one client costs

Measured in workerd with the counter in `src/registry.ts` (`sqlstats` test hook) and `test/rows-budget.mjs`, on a
Durable Object holding 300 wallets with one player online:

| route | statements | rows returned |
| --- | --- | --- |
| GET /v1/health | 0 | 0 |
| POST /v1/session/offline-claim | 5 | 0 |
| POST /v1/heartbeat | 4 | 2 |
| GET /v1/online (cold) | 1 | 0 |
| GET /v1/online (warm, within 1 s) | 0 | 0 |
| GET /v1/online (delta) | 0 | 0 |
| POST /v1/cosmetics/of | 0 | 0 |
| GET /v1/store/wallet | 6 | 4 |
| GET /v1/store/catalog | 607 | 4 |
| GET /v1/notes/list | 2 | 0 |
| wss handshake /v1/ws | 0 | 0 |

Rows returned is a lower bound: Cloudflare bills rows *scanned*, so a scan of a 300-row table costs 300 even when the
query returns nothing. That is exactly what the old `/v1/online` did.

## The bug this file was written for

`/v1/online` ran `SELECT uuid FROM wallets WHERE plusUntil > ?` on every poll. Query plan: `SCAN wallets`. With 300
wallets that is 300 rows read per poll. At the launcher's 2 s poll interval (30 polls a minute) that is 9,000 rows a
minute, 540,000 rows an hour, per client. The free tier's 5M rows a day is 9.2 client-hours: one player for nine hours
spends the whole day's budget.

Fixed by asking only about the players who are online (`WHERE plusUntil > ? AND uuid IN (...)`), which plans as
`SEARCH wallets USING INDEX sqlite_autoindex_wallets_1 (uuid=?)` - rows read scale with players online, not with the
whole player base - plus a one-second cache that is dropped whenever the admin page writes Velo+, so a grant is never
served stale. After the fix a poll costs one indexed lookup and no rows when nobody online has Velo+: about 30 rows a
minute per client at 2 s polling, roughly 300x less.

## What the free tier buys

Free plan: 100,000 requests/day, 5M rows read/day, 100k rows written/day, 13,000 GB-s/day, 5 GB storage. Daily limits
reset at 00:00 UTC (05:30 IST).

Per client, after the fix:

| poll interval | requests per client per day | rows read per client per hour | client-hours the 5M rows buy | client-hours the 100k requests buy |
| --- | --- | --- | --- | --- |
| 2 s | 43,200 | 1,800 | 2,777 | 55 |
| 5 s | 17,280 | 720 | 6,944 | 138 |
| 10 s | 8,640 | 360 | 13,888 | 277 |
| 30 s | 2,880 | 120 | 41,666 | 833 |

Before the fix, at 300 wallets, rows were 540,000 per client per hour, so the 5M bought 9.2 client-hours at any interval.

The conclusion the table forces: after this fix the binding limit is **requests per day**, not rows. The free tier
cannot carry a real player base at any polling interval a player would accept. Workers Paid is $5/month: 1M requests
and 25B rows read per month, which with this fix is effectively free on the rows side.

## Measured per client, 2026-12-16

One real client against a workerd object holding 300 wallets, polling /v1/online four times a minute with a heartbeat:
46 seconds cost 19 rows read and 37 statements. Two clients over 45 seconds cost 21 rows and 37 statements - the second
client added 2 rows, because the online rebuild reads nothing: sessions are in memory and the Velo+ lookup is indexed
and returns no rows when nobody online has Velo+.

At the cadence a socket-driven client actually uses (heartbeat every 300 s, a 60 s online safety net, one wallet read on
store open), that extrapolates to about 600 rows per client per day:

| source | requests/day | rows/day |
| --- | --- | --- |
| heartbeats (300 s) | 288 | 576 |
| online safety-net polls (60 s) | 1,440 | 0 |
| wallet read on store open | 1 | 4 |

So rows read carries roughly 8,000 clients a day on the 5M free allowance, while requests carry about 69. After the
indexed-lookup fix, **requests are the binding meter, not rows** - which is the opposite of what the outage suggested,
because the outage was caused by one unindexed scan that made every poll read the whole wallets table.

The 60 s online rebuild is shared, not per client: the rebuild happens at most once a minute across all clients (the
online cache), so a second client adds nothing to the rebuild count and about 64 rows a day of its own (heartbeats and
wallet). A tenth client adds the same again.

## Guardrails

`test/rows-budget.mjs` runs every client route once in workerd and fails if a route costs more statements or rows than
its ceiling, prints `EXPLAIN QUERY PLAN` for the hot statements, fails on a plan that scans a player-base table (wallets,
wallet_items, sessions, discounts, notes), and audits the source so the poll path cannot go back to an unscoped
`plusUntil` query. Two scans are allowed and printed for the record: the startup session load (once per Durable Object)
and the discounts table (a handful of admin rows).

## Known remaining cost

`GET /v1/store/catalog` still costs about 600 statements: each bundle quote resolves its item prices with one SELECT per
item. That is bounded by the number of bundles (15 today), not by players, and the ceiling in the test is set to today's
measured cost so it cannot grow silently. The fix is to pass the same batched price map into `bundleQuote` for every
bundle rather than rebuilding it per bundle.
