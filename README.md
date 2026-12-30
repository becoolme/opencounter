# OpenCounter

Count product events — sign-ups, a feature that succeeded or failed, how long it took — on your own Cloudflare
account. One Worker, one Durable Object (with SQLite) per bucket.

- **Buckets** separate data: one per app or environment (`myapp`, `myapp-staging`). Each bucket has its own storage and
  up to 20 ingest keys, each named and revocable on its own.
- **Raw events** can be listed and broken down by property; they are kept 90 days by default.
- **Counts** (total, ok, fail, value sum/count, failure reasons) are kept per 5 minutes, per hour and per day, so
  series keep working after raw events expire. By default the 5-minute counts last 90 days, the hourly ones 400 days
  and the daily ones forever; see [Data retention](#data-retention).
- **Timings** (`counter.timing("request_duration", 350)`) record millisecond samples into a bounded, versioned
  histogram; series, summaries and the dashboard expose count, mean and approximate P50/P95/P99, merged exactly from
  bins across ranges and buckets. See [Timings and percentiles](#timings-and-percentiles).
- **Page views** have a built-in event, [`$pv`](#page-views-pv): the dashboard shows page views and unique visitors
  side by side.
- **Active visitors** are counted over a rolling five-minute window with [`GET /v1/buckets/:b/active`](#active-visitors),
  and the dashboard's Active now card refreshes while visible; see [Active visitors](#active-visitors).

This README is an overview. The full API reference, with every field, limit and error code, is at
[opencounter.app/docs](https://opencounter.app/docs); every deployment also serves it at `/docs`.

## Deploy

```bash
pnpm install
pnpm wrangler secret put ADMIN_TOKEN   # any long random string
pnpm deploy
```

Locally: copy `.dev.vars.example` to `.dev.vars`, then `pnpm dev`.

Optional email alert destinations use Cloudflare Email Service: onboard a sending domain (for example `pnpm wrangler email sending enable yourdomain.com`; the domain must use Cloudflare DNS), uncomment the `EMAIL` `send_email` binding in `wrangler.jsonc`, and set the `ALERTS_EMAIL_FROM` var to a sender on that domain. The binding can optionally restrict sender or recipient addresses. No additional API token is needed. Without this optional setup the deployment and all other alert destinations work normally: the dashboard disables the Email kind, creating an email destination answers `503 email_not_configured`, and email destinations already stored remain visible and editable but cannot deliver until email is configured. See [Alert destinations and delivery](#alert-destinations-and-delivery).

The Worker serves a landing page at `/`, the API reference at `/docs` (with examples that use its own URL) and the
dashboard at `/dashboard`. `GET /health` returns JSON.

## Create a bucket

```bash
curl -X PUT "https://<worker>/v1/buckets/myapp?project=myproduct" -H "authorization: Bearer $ADMIN_TOKEN"
# {"bucket":"myapp","project":"myproduct","ingestKey":"oc_myapp_…"}
```

Every bucket is in one [project](#projects); without `project` it gets a project of its own name. The dashboard can
create both too.

This first ingest key is shown once. Bucket names: lowercase letters, digits and `-`, up to 63 characters.

### Ingest keys

A bucket can have up to 20 ingest keys, so each app, server or script can send with its own and one can be revoked
without stopping the others. The dashboard's Keys page manages them; over the API, with the admin token or a manage key:

```bash
curl -X POST https://<worker>/v1/buckets/myapp/ingest-keys -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label": "web", "origins": ["https://shop.example"]}'
# {"bucket":"myapp","id":"ing_…","label":"web","origins":["https://shop.example"],"interactions":false,"prefix":"oc_myapp_1a2b3c","createdAt":…,"lastUsedAt":null,"ingestKey":"oc_myapp_…"}
curl https://<worker>/v1/buckets/myapp/ingest-keys -H "authorization: Bearer $ADMIN_TOKEN"        # list
curl -X DELETE https://<worker>/v1/buckets/myapp/ingest-keys/ing_… -H "authorization: Bearer $ADMIN_TOKEN"
```

`label` is optional (up to 100 characters). `origins` (optional, up to 10 site origins such as `https://shop.example`
or `https://*.shop.example`) creates a public key for `$pv` (and the `$exp` experiment exposure) only by default. It requires a matching
`Origin` and cannot create marks or configure monitoring. Add `"interactions": true` when the key belongs to the
interaction tracker: it may then also send untyped ordinary custom events (never gauges, timings, typed counters or
monitored streams). Use a separate private key without origins for servers.
Existing keys with `origins: null` retain their behavior. Each restricted key accepts up to 120 requests a minute per IP and
6,000 a minute per key; excess requests get `429 rate_limited` with `Retry-After: 60`. An unrestricted server key has
no per-IP limit: it accepts 60,000 combined units a minute per key, counting one for each request and one for each
event it carries (engagement updates count the same way), then answers `429 rate_limited` with `Retry-After: 60`. Set
the `SERVER_INGEST_RATE_LIMIT` variable to change that per-minute budget, or `0` to turn it off. A request that costs
more than the whole budget is always refused, so keep it at 501 or more for full 500-event batches. Browser-key limits
stay fixed. The counters are in memory in each bucket and start again when the bucket restarts. The list shows each
key's label, origins, interaction opt-in, the start of the key, when it was made and when it last sent events (updated
at most once a minute). Browser keys (with `origins`) are public in the page source, so the list and the dashboard also
show the key itself as `ingestKey`; other keys, and browser keys made before this was kept, are stored only as a hash.
A revoked key gets `401` at once.
A bucket with no keys left
keeps its data but accepts no events until a key is made. `POST /v1/buckets/myapp/rotate-key` (optional `label`,
`origins` and `interactions`) revokes **every** ingest key of the bucket and returns one new one, for when a key may have leaked and you
do not know which.

## Send events

With the [`opencounter`](sdk/README.md) package (Node 18+, Workers, Deno, Bun, browsers; no dependencies):

```bash
npm install opencounter
```

```ts
import { createClient } from "opencounter";

// Sends to https://opencounter.app. Self-hosted: add endpoint: "https://<worker>".
const counter = createClient({ key: process.env.OPENCOUNTER_KEY! });

counter.track("user_signed_up", { distinctId: user.id, props: { plan: "free" } }); // ordinary event: counts once; value is a sample
counter.increment("whois_inserted", 618);                // explicit counter: adds 618 (omitted = 1, 0 is kept)
counter.heartbeat("whois_worker", { expectedInterval: "5m" }); // liveness: dashboard shows last activity and overdue state
counter.success("export_run", { value: 1240 });          // outcome with a sample value in ms
counter.failure("export_run", "timeout");                // one failure with a reason
counter.result("import_csv", ok, { reason: ok ? undefined : err.code }); // outcome helper, boolean in hand
counter.gauge("users_total", 12873, { expectedInterval: "5m", grace: "1m" }); // sample value: latest reading, never summed
counter.timing("request_duration", 350);                  // ms sample: count, mean, P50, P95, P99
counter.track("$pv", { ip: req.ip, props: { page: "/pricing" } }); // a page view; see Page views
// From a server, pass the original visitor's context; the server's own UA and location are never used.
counter.track("$pv", {
  ip: req.ip,
  web: {
    url: "https://shop.example/pricing?utm_source=newsletter&utm_medium=email",
    referrer: req.get("referer"),
    language: req.get("accept-language"),
    viewportWidth: 1366,
    route: "/pricing/:plan",
    userAgent: req.get("user-agent"),
    country: req.get("cf-ipcountry"),
    region: req.get("cf-region-code"),
  },
});

await counter.shutdown(); // flush before a short-lived process exits
```

Events are batched (`flushAt` 50, `flushIntervalMs` 5000) and retried on network errors, 429 and 5xx with exponential
backoff (up to one minute between tries, at least `Retry-After` after a 429) for `maxRetryAge` (one hour by default,
at most 24 hours). New events keep queueing meanwhile (`flush()` and `shutdown()` send at once), and events that
cannot be delivered are reported to `onError` (including on shutdown) rather than dropped silently. Pass a `storage`
(`load()` and `save(data)`, such as a file or `localStorage`) to keep undelivered events across restarts. `key` is
required; `endpoint` defaults to `https://opencounter.app`. The package is built from `sdk/` with `pnpm build:sdk`.
Every event gets a generated `idempotencyKey` unless you pass your own in the event options (`track`, `increment`,
`heartbeat`, `success`, `failure`, `result` or `gauge`), so retries after a lost response, timeout or deploy are
collapsed instead of counted twice (`autoIdempotencyKey: false` turns generation off); see
[Idempotency keys](#idempotency-keys).

The SDK helpers keep the common paths explicit: `track` records an ordinary event once; `increment` records an
explicit counter amount (`increment("whois_inserted", 618)`, default 1, zero preserved); `gauge` records a sample
reading whose latest value wins; `heartbeat` records liveness with a freshness monitor (use one stable event name per
service or worker role, never one per process ID); and `result(name, ok, options)` records an outcome and its optional
failure reason. An increment amount must be a finite nonnegative number: zero and fractions are allowed, while a
negative amount throws a `TypeError`; use `gauge` for a number that goes up and down. **Counts**, **sample values** and
**success rates** are separate: `total` counts events or explicit increment amounts; an ordinary event's `value` is a
sample that is summed and averaged without changing `total`; a gauge's value is its latest reading; and `successRate`
is `ok / (ok + fail)` over only the events that carried `ok`.
A runnable example is in [`examples/metrics`](examples/metrics).

Or over HTTP: `POST /v1/events` with `Authorization: Bearer <ingestKey>` (or `?key=` for `navigator.sendBeacon`),
and a body of one event, an array, or `{ "events": [...] }`:

```json
{ "name": "export_run", "ok": false, "reason": "timeout", "value": 1240,
  "distinctId": "u_123", "props": { "format": "pdf" }, "ts": "2026-12-09T08:00:00Z",
  "idempotencyKey": "export-7f3a" }
```

`ip` (the visitor's address, from a server) is used only to count [unique visitors](#unique-visitors): it is hashed
and never stored.

Only `name` is required. Returns `202 {"accepted": n, "duplicates": m}`; an invalid event rejects the whole batch with
`400` and the index of each bad event.

### Idempotency keys

An event may carry an optional `idempotencyKey`: an opaque string of 1 to 200 characters. The key is scoped to the
bucket and its current generation, and its acceptance is remembered for 24 hours from the first time it is stored
(the default deduplication window). Within that window:

- Retrying the same event with the same key and the same normalized content is collapsed. `accepted` counts the
  events newly stored and `duplicates` counts the retries; a batch of retries answers `202 {"accepted": 0,
  "duplicates": n}`. The duplicate adds no rollup, raw event, archive entry, live notification or usage receipt.
- Reusing a key with different content is rejected with `400 invalid_events` and an indexed `details` entry for the
  conflicting event; nothing in that batch is stored.
- Content is compared after normalization: property key order, omitted versus null fields, and explicit `ts` formats
  do not matter, while a server-assigned `ts` (an event sent without `ts`) is ignored so retries at different times
  still match. Browser `$pv` audience dimensions derived from the request User-Agent (`browser`, `os`, `device` and
  `bot`) and edge geography (`country` and `region`) are server-assigned in the same way and stay out of the
  comparison; a server event's explicit `web.userAgent`, `web.country`, `web.region` and `web.city` remain sender
  content.
- After the 24-hour window the key may be used again as a new event. Deleting a bucket removes its accepted keys and
  recreating the name starts a new generation and window.

Events without `idempotencyKey` are unchanged and count every time they are sent. Browser and server SDK calls
accept `idempotencyKey` in their options. Imports (`POST /v1/buckets/:b/import`) follow the same key rules; an import
without keys still counts every event each time it is sent. Existing buckets gain the deduplication table
automatically the next time they are opened; no manual migration or configuration is needed. Keys accepted before
request-derived `$pv` dimensions were left out hold a one-way fingerprint of the old comparison, so they cannot be
rewritten blindly. A retry that still matches that old fingerprint adds the new fingerprint to the acceptance
without extending its window, after which network or User-Agent changes collapse normally. If the first retry after
that upgrade already arrives with different request-derived context, the old fingerprint cannot prove the content is
the same and the key can still conflict until that acceptance expires, never longer than 24 hours from first acceptance.

### Event name and failure reason limits

A bucket holds at most 1,000 distinct event names and at most 100 distinct failure reasons per event name.
Measured locally on an on-disk `node:sqlite` store, each extra distinct name added about 0.5 KB across the raw
row, monitoring and rollup rows, and each extra distinct reason about 0.4 KB; 1,000 names added about 0.5 MB and
100 reasons per event name about 40 KB, while 20,000 distinct names or reasons took roughly 8–10 MB in total.
These limits keep a bucket's metadata bounded and its event list usable; the figures are a local trend, not a
production measurement.

- **Event names.** A new name past the limit is rejected with `400 invalid_events` and an indexed `details` entry
  saying to move the variable part into `props`; nothing in that batch is stored. Names already stored keep
  working, including in a bucket already over the limit after an upgrade. Deleting an event name's data with
  `DELETE /v1/buckets/:bucket/events?name=…` frees its place. Renaming an event means sending a new name, which
  counts as a new name; the old name keeps its place until deleted. Imports and restores of archived events follow
  the same rules as live ingest.
- **Failure reasons.** Each event name keeps its first 100 distinct reasons as their own rows; existing reasons
  keep working even in a bucket already over the limit after an upgrade. A new reason past the limit is counted in
  the rollups under a reserved `other` row instead of its own, while the raw event keeps its own reason. Totals,
  `ok`, `fail` and `successRate` stay exact. `breakdown?by=reason` returns that grouped row with key `"other"` and
  `"other": true`; a real reason literally named `other` stays a separate row without the flag, and the dashboard
  shows the grouped row as `other (grouped)`.
- **Dashboard.** The dashboard warns at 80% of either limit, and each event row shows a `reasons` warning when its
  distinct failure reasons approach the limit.

### Counters and measurements

Without `type`, every event counts once in `total`. Its `value` is then a measurement, such as a duration in ms, and is
summed and averaged without changing the count. Send `"type": "counter"` when `value` itself is the amount to count:
`total` increases by `value`, or by 1 when `value` is omitted. A zero value adds zero. The SDK spellings are
`counter.track(name)` for an ordinary counted event and `counter.increment(name, amount)` for an explicit counter;
a duration on an ordinary event is a sample value and does not inflate `total`. This choice is per event, so one
batch can hold counted events, explicit counters and gauges.

On live ingest, an explicit counter's `value` must be a finite nonnegative number: zero and fractions are allowed,
while a negative value is rejected with `400 invalid_events` and the SDK's `increment()` throws a `TypeError`. For a
number that can go up and down, such as queue depth or account balance, send a `gauge` instead. Negative values remain
valid on untyped measurements and on gauge readings. Imports keep historical negative counter increments so existing
data restores with its original totals.

`ok`, `fail` and `successRate` still count the events that carried an outcome, averages still use the events that
carried a value, and usage accounting still counts received events; none of them uses the weighted `total` as a sample
count.

Every `value` — an ordinary measurement, gauge reading, timing sample or explicit counter increment — has a magnitude
of at most 1,000,000,000,000 (`1e12`), both live and on import. A stored value sum that is not finite (from older data
written before this limit) saturates to ±`Number.MAX_VALUE` (`1.7976931348623157e308`) when updated and read, so
responses remain valid JSON and new events can still be stored in that slot.

When one name receives both an explicit counter (`type: "counter"`) and an untyped event with a `value`, `total`
mixes increment amounts and counts; the bucket stays accepted and reports `mixed: true` on that event's `names` and
`series` metadata (with the recorded `kinds`), and the dashboard marks its events-table row with a warning. Untyped events without a `value` next
to explicit counters do not warn, and gauge/timing type conflicts are still rejected. Names stored before kinds were
recorded stay unknown and are not warned about until new events show a mix. To fix the producer, use the name one way
consistently: send `"type": "counter"` (or `counter.increment`) for amounts added to `total`, or omit `type` (or use
`counter.track`) for measurements; `valueSum` remains the numeric sum of supplied values. Deleting an event name's
data clears its recorded kinds, so it starts fresh.

`total` is therefore a sum of increments, not a universal event count: one for an ordinary event, but the producer's own
unit for an explicit counter. Across a whole bucket or project those units can mix, so the bucket-wide `total` is a
weighted sum rather than the number of events. The series API can return the unweighted accepted-entry count as
`submissionCount`; the dashboard's all-events **Events** number and the default all-events embedded chart use it. `ok`
and `fail` remain event counts.

Aggregate data written before this change is not rewritten: explicit counter events were then indistinguishable from
untyped ones in the stored counts, so their old totals remain event counts. A long-lived series can therefore show event
counts before the upgrade and increment sums after it. A client that explicitly sends `"type": "counter"` but uses
`value` as a measurement should omit `type`; one that wants the amount accumulated can keep sending it. When reading
series across that upgrade or from legacy sample-style producers, select the numeric sum explicitly: `total` is the
explicit increment total (or one per ordinary event), while `valueSum` is the numeric sum of supplied `value` samples;
the MCP `estimate_queue_completion` tool exposes this as `completionMetric`/`arrivalMetric` (`"total"` or `"valueSum"`).
A timing event uses the same wire format with `"type": "timing"`, a nonnegative finite `"value"` in milliseconds, and
optional `"unit": "ms"` and `"histogram": "v1"` (both default to that when left out):

```json
{ "name": "request_duration", "type": "timing", "value": 350, "unit": "ms", "histogram": "v1" }
```

Only `name` is required (a timing also needs a nonnegative `value`). Returns `202 {"accepted": n}`; an invalid event
rejects the whole batch with `400` and the index of each bad event. A name cannot change type: mixing counter, gauge and timing events under one name is rejected
with `400 invalid_events` and nothing from the batch is stored.

### With or without an outcome

`ok` is optional. Send it for things that can succeed or fail (a payment, an export, a job); leave it out for things that
simply happen (a page view, a click, a signup). `counter.track()` sends no `ok`; `success()`, `failure()` and `result()`
do.

```json
{ "name": "page_view" }
{ "name": "checkout", "ok": true }
{ "name": "checkout", "ok": false, "reason": "declined" }
```

- An event without `ok` adds to `total` and to neither `ok` nor `fail`, so `total` can be more than `ok + fail`.
- `successRate` is `ok / (ok + fail)`, so events without `ok` do not move it. It is `null` while a name has no `ok` or
  `fail` at all, and the dashboard shows "—".
- One name may mix both: `successRate` then covers only the events that carried `ok`.
- The dashboard shows the success rate and failures with a trend line each; events without an outcome count as no
  status (`total - ok - fail`).
- A `status` filter of `ok` or `fail` leaves out events without `ok`; `all`, the default, keeps them.

### Gauges

Some numbers are a reading rather than a count: total users, queue depth, disk used. Send them with
`"type": "gauge"` and a `value`, as often as you like:

```json
{ "name": "users_total", "type": "gauge", "value": 12873 }
```

Once an event name has been sent as a gauge, it is a gauge for good. Readings are not added up: each series point holds
the latest reading up to the end of its interval (carried forward until the next one), and `lastValue` in the summary
and in `names` is the latest reading. A project adds up its buckets' latest readings. Every tier of counts keeps the
latest reading per slot, so gauge history lasts as long as the counts.

### Freshness monitors

A reading of `0` is different from a reading that stopped arriving. Any event can have an optional per-bucket
`expectedIntervalMs` and `graceMs`; the SDK shorthand declares them as compact durations:

```ts
counter.gauge("pool_size", 0, { expectedInterval: "5m", grace: "1m" });
counter.heartbeat("whois_worker", { expectedInterval: "5m" });
```

A sample at 12:00 with those settings becomes `stale` at 12:06 and becomes `fresh` again on the next live sample.
`heartbeat()` sends an ordinary counted liveness event with the monitor fields; keep one stable name per service or
worker role rather than one per process ID, and repeated identical configuration stays cheap because the monitor is
updated only when its settings change.
`GET /v1/buckets/:b/names` (and therefore the dashboard's overview) returns `lastSeenAt`, `staleAt` and `state`
(`never_seen`, `fresh`, `stale` or `unmonitored`) for each event. `lastSeenAt` uses event time, only moves forward,
and is kept independently of raw-event retention, so importing older data neither moves it backwards nor makes old
data look fresh. Monitored events are listed even when they have no sample in the queried range.

Managers can edit or clear monitors directly; a manual setting wins over later producer declarations, and clearing
turns monitoring off until a manager sets it again:

```bash
curl -X PUT "https://<worker>/v1/buckets/myapp/monitoring" \
  -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"pool_size","type":"gauge","expectedInterval":"5m","grace":"1m"}'
curl -X DELETE "https://<worker>/v1/buckets/myapp/monitoring?name=pool_size" \
  -H "authorization: Bearer $ADMIN_TOKEN"
```

Durations accept milliseconds or compact strings such as `"30s"`, `"5m"`, `"1h"` and `"7d"`, up to 3650 days; invalid settings are
rejected. Read keys can list monitors with `GET /v1/buckets/:b/monitoring`; manage keys can change them. The dashboard
shows a dash before the first sample, a real zero for a fresh zero, a muted last value with its age when stale, and
for every monitored event exposes the last activity in its **Last seen** column with an overdue state once stale.
It recomputes freshness on a timer even when no live traffic arrives. In a project, a stale or missing bucket makes the merged event stale, or `never_seen` when none of its
monitored buckets has reported yet; the tightest interval and grace are shown.

| Limit | Value |
| --- | --- |
| Events per request | 500 |
| Request body | 256 KB |
| `name` | `[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}`, or the built-in `$pv` and `$exp` |
| `reason`, `distinctId` | 200 characters |
| `props` | 25 keys, flat (string, number, boolean, null), strings up to 500 characters |
| `value` | finite number with magnitude at most 1,000,000,000,000 (`±1e12`); on live ingest an explicit counter's value is nonnegative (zero and fractions allowed), negative measurements and gauge readings are allowed, and imports keep historical negative counter increments; timing values are also nonnegative |
| `exp` | up to 5 experiment assignments (experiment key to variant key); exactly one on `$exp`; see [Experiments](#experiments) |
| `web` | normalized page, attribution and audience dimensions on `$pv` or ordinary counted custom events; see [Page views](#page-views-pv) |
| `ts` | up to 7 days in the past, 5 minutes in the future; defaults to receive time |
| `idempotencyKey` | 1 to 200 characters; optional |

### Timings and percentiles

Numeric `track(name, { value: 350 })` events remain counter events: their `value` is summed and averaged as before.
Use `counter.timing(name, milliseconds)` (or the wire format above) when you need the distribution of a name such as
latency. Timing samples must be finite and nonnegative; negative, NaN and infinite samples are rejected. The SDK throws
a `RangeError` before queueing them. A name is a timing for good: counter, gauge and timing events cannot share a name
or switch type, and a stored name with another type rejects the whole batch with `400 invalid_events` and details by
`index`.

**Wire format and versioning.** `type: "timing"`, `value` in milliseconds, `unit: "ms"` and `histogram: "v1"`. Only
`v1` in `ms` is accepted today; any other `unit` or `histogram` is rejected at ingest. The bucket remembers the
version and unit per timing name, and an event asking for another version or unit is rejected rather than mixed into
existing bins. Stored timing names with an unknown version or unit stay readable: their count, sum and mean still come
from the rollups, while percentiles are withheld (`p50`, `p95`, `p99` null and `incompatible: true`). A project read
combining buckets whose histogram versions or units differ does the same, never averaging or silently mixing bins.

**Histogram v1 boundaries (milliseconds).** Bins are fixed and versioned. These are their inclusive lower edges; each
bin runs up to the next edge, and the final edge is the overflow bin:

```
0, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12.5, 15, 20, 25, 30, 40, 50, 60, 80, 100, 125, 150, 200, 250, 300,
400, 500, 600, 800, 1000, 1250, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12500, 15000, 20000, 25000,
30000, 40000, 50000, 60000, 80000, 100000, 125000, 150000, 200000, 250000, 300000, 400000, 500000, 600000, 800000,
1000000, 1250000, 1500000, 2000000, 2500000, 3000000, 3600000
```

- A sample equal to a boundary falls in the bin starting at that edge, so zero is exact in the first bin and exact
  boundaries never spill into a lower bin.
- P50/P95/P99 use nearest-rank percentiles over the merged bin counts (the 95th percentile of 100 samples is the 95th
  value, 1-based) and report the **lower edge** of the bin holding that rank. The value is an estimate: exact on a
  boundary and for zero, within 25% below the sample for samples of at least 1 ms, and within 1 ms for samples under
  1 ms. Every non-empty timing summary sets `approximate: true`.
- Samples at or above 3,600,000 ms (1 hour) are counted in the overflow bin instead of being discarded. Count, sum
  and mean remain exact; a percentile that lands in overflow reports its lower edge 3,600,000 ms (a lower bound).
- An interval with no timing samples has `timing.count: 0`, `sum: 0`, and `mean`, `p50`, `p95`, `p99` all `null`
  (`approximate: false`). Counter and gauge points have `timing: null`.

**Storage and cost.** No samples are kept for quantiles. Each event increments one sparse row in the timing bin table
of each count tier that covers its time. The `v1` histogram has 68 bins (67 finite plus the overflow bin); a timing
name costs at most 68 non-empty bin rows per name and 5-minute slot, plus the same per hourly and daily slot, while
empty bins take no rows. Stored bins last as long as the tier's counts
and are purged with them, so percentiles over older ranges read the hourly or daily bins. Each response's `timing`
object carries the sparse bin counts in `bins` (bin index as a string -> count), so clients can merge or redraw them;
at most one entry per non-empty bin per point and summary. Raw timing samples are kept as raw events only within raw
retention (`raw` days) for event listing and property breakdowns; after raw retention expires, unconfigured property
filtering has no samples, while series percentiles continue from the rollups.

**Reading.** See [Series](#query) below. Timing events add `timing` to every series point, summary and `names` row:
`count`, `sum`, `mean`, `p50`, `p95`, `p99`, `unit`, `histogram`, `approximate`, `incompatible` and sparse `bins`.
Projects merge bins across their buckets before recomputing percentiles; they never average percentiles.

### Import past events

To bring in history from another tool, or events a client held longer than 7 days, send them to
`POST /v1/buckets/:b/import` with the admin token or a manage key (not an ingest key). The body and limits are those of
`/v1/events`, except that every event needs a `ts`, which may go back as far as the bucket keeps daily counts (forever by
default, at most 3650 days):

```bash
curl -X POST https://<worker>/v1/buckets/myapp/import -H "authorization: Bearer $ADMIN_TOKEN" -d '[
  {"name": "user_signed_up", "ts": "2026-03-02T09:30:00Z"},
  {"name": "export_run", "ok": false, "reason": "timeout", "ts": "2026-03-02T10:05:00Z"}
]'
# {"bucket":"myapp","accepted":2,"raw":0,"duplicates":0}
```

- Each event goes into every tier of counts that still covers its time; charts of older ranges read the coarser tier.
- It is kept as a raw event (for property breakdowns) only within raw retention; `raw` in the response says how many were.
- A `distinctId` counts as a unique visitor only within the last 7 days.
- An event older than the bucket's daily counts is refused with its index, and then nothing in the batch is stored.
- Imports accept historical explicit counters with negative values, so existing data restores with its original
  totals instead of failing or being clamped; live ingest and the SDK still reject negative increments.
- Imports add to the counts: without `idempotencyKey`, sending the same events twice counts them twice, so import
  each range once. Keyed events are deduplicated across live ingest and imports within the same 24-hour window, and
  `duplicates` reports the collapsed retries.

## Query

Read endpoints take `Authorization: Bearer $ADMIN_TOKEN`, or an [API key](#api-keys-and-embedded-charts) for
`names`, `series`, `breakdown` and web reports. `from` / `to` take ISO times or epoch ms; `range=24h` (or `30m`, `7d`, up to `400d`)
counts back from `to`.

| Endpoint | What it returns |
| --- | --- |
| `GET /v1/buckets` | All buckets |
| `GET /v1/buckets/:b` | Bucket info |
| `GET /v1/buckets/:b/names?from&to` | Event names with counts, unique visitors, freshness state, `mixed` (true when both explicit counters and untyped values were received) and `kinds` (recorded uses), most frequent first (default last 7 days) |
| `GET /v1/buckets/:b/monitoring` | Freshness monitors; read keys may list them |
| `PUT /v1/buckets/:b/monitoring` | Create or replace a freshness monitor (manage key) |
| `DELETE /v1/buckets/:b/monitoring?name` | Clear a freshness monitor (manage key) |
| `GET /v1/buckets/:b/alerts` | Alert rules and their sanitized state (read keys may inspect) |
| `POST /v1/buckets/:b/alerts` | Create an alert rule (manage key) |
| `PATCH /v1/buckets/:b/alerts/:id` | Edit an alert rule (manage key) |
| `POST /v1/buckets/:b/alerts/:id/pause` · `/resume` | Pause or resume an alert rule (manage key) |
| `POST /v1/buckets/:b/alerts/preview` | Evaluate a draft rule without storing it (manage key) |
| `GET /v1/buckets/:b/alerts/transitions` · `/incidents` | Alert transition and incident history (read keys may inspect) |
| `DELETE /v1/buckets/:b/alerts/:id` | Delete an alert rule and its history (manage key) |
| `GET /v1/buckets/:b/series?name&interval&from&to&tz` | Counts per interval with empty points filled in |
| `GET /v1/buckets/:b/overview?range&interval&tz&name&include` | Everything a dashboard view needs in one request: series, previous span, names, the 12 busiest events' series, failure reasons, marks, daily unique visitors, the `$pv` page views per day (and, for a range of a day or less, the range's own from raw events), the compact `active` rolling-visitor field independent of the range, stats and (admin only) the newest raw events |
| `GET /v1/buckets/:b/active?window=5m&name&identified` | Rolling active visitors: `asOf`, `windowSeconds`, `activeVisitors`, `pageviews`, `coverage` and latest pages by normalized `web.route` (falling back to `props.page`) (default `$pv`, last five minutes; `name` selects another event, `identified=1` counts only `distinctId` visitors) |
| `GET /v1/buckets/:b/charts` | Saved [charts](#charts) with the caller's access |
| `POST /v1/buckets/:b/charts/data` | The points of up to 8 charts in one request, saved (`ids`) or ad hoc (`charts`) |
| `GET /v1/buckets/:b/web/report?range&interval&metrics&by&filters` | [Web report](#web-reports): `$pv` page views, visitors, finalized visits and engagement rates as a summary, aligned series and breakdown rows |
| `GET`/`POST /v1/buckets/:b/web/goals` · `GET`/`PATCH`/`DELETE /v1/buckets/:b/web/goals/:id` | [Conversion goals](#conversion-goals): list/create and read/edit/delete bucket-scoped goal definitions (writes need a manage key) |
| `GET /v1/buckets/:b/web/goals/report?id&range&interval&metrics&by&filters` | [Conversion report](#conversion-goals): conversion events, converted visitors and visits, finalized-visit conversion rate and acquisition breakdowns |
| `GET`/`POST /v1/buckets/:b/web/experiments` · `GET`/`PATCH`/`DELETE /v1/buckets/:b/web/experiments/:id` · `GET …/:id/results?mde` | [Experiments](#experiments): A/B test definitions and per-variant results with confidence intervals (writes need a manage key) |
| `GET /v1/buckets/:b/web/engagement?range&interval&limit` | [Engagement report](#engagement-reports): opt-in visible time, coverage and scroll-depth reach by canonical path |
| `GET /v1/buckets/:b/web/dimensions` | Web-report dimension catalog and visitor semantics |
| `GET /v1/buckets/:b/breakdown?name&by=reason` | Failure reasons (from the counts, any range) |
| `GET /v1/buckets/:b/breakdown?name&by=prop:<key>&where` | Counts per property value, exactly from [chosen property rollups](#chosen-property-rollups) where configured and otherwise from raw events; visitors only for raw-backed rows; `where` is a JSON object of up to 3 exact property values to drill into; `source=archive` reads the [R2 archive](#archive-to-r2) instead |
| `GET`/`PUT /v1/buckets/:b/property-rollups` | List or replace the [chosen property rollups](#chosen-property-rollups) of one event (write needs a manage key) |
| `GET /v1/buckets/:b/props?name&where` | Property keys sent with an event, most used first (raw events) |
| `GET /v1/buckets/:b/events?name&before&limit` | Raw events, newest first; pass the last `ts` as `before` to page |
| `GET /v1/buckets/:b/inspect?name&limit` | Manager-only ingestion inspection: accepted rows in receipt order with contributions and sanitized payloads, plus short-lived rejection diagnostics |
| `DELETE /v1/buckets/:b/events?name` | Deletes one exact event name's raw data, rollups, chosen property rows, cached gauge reading and type in this bucket; needs manage access. Archive objects are not rewritten, but archive reads hide the deleted rows; usage accounting is unchanged |
| `GET /v1/buckets/:b/archive?from&to` | [Archive](#archive-to-r2) objects per UTC day (default last 30 days) |
| `GET /v1/buckets/:b/archive/events?name&where&from&to` | Archived events as NDJSON, oldest first (default last day) |
| `DELETE /v1/buckets/:b` | Deletes the bucket and all its data |

**Raw scan limits.** Reads that inspect raw events are bounded so one read cannot monopolize a bucket: a property
breakdown or property-key list, a stat, chart series, comparison or alert window with property filters, and a range-wide
unique count may scan at most 250,000 candidate raw rows in one scan. A configured property rollup answers whole slots
without scanning them; only their raw edge or pre-activation portions count against these limits. Candidates are counted through the `(name, ts)` or
`(ts)` index before the scan; property filters do not reduce the count because properties are not indexed. The raw scans
of one stats, charts-data, compare or overview request share a 500,000-row budget per bucket; a read that inspects the
same candidate set in several aggregation passes charges each pass against that budget. Overview range visitors have a
separate budget of the same size, so they never use up that of the stats. Over either bound the answer
is explicit and suggests a shorter range rather than returning partial numbers as complete: breakdowns, property lists
and ad-hoc comparisons return `400` with `raw_scan_limit_exceeded` or `raw_scan_budget_exceeded`; stats mark only the
affected cards unavailable with `scanError`; chart data carries a per-chart `error`; overview range visitors return
`uvRange: null` with `uvRangeError`; filtered alert evaluations become `unavailable` and neither fire nor recover.
Unfiltered names, series and stats still read stored rollups and are unaffected.

### Chosen property rollups

By default, property breakdowns, property-filtered stats and charts, and filtered alert windows inspect raw events,
so they reach only as far as raw retention. For a high-volume event whose properties are known in advance, the owner
can choose up to 5 properties per event name to aggregate at write time:

```bash
curl -X PUT https://<worker>/v1/buckets/myapp/property-rollups   -H "authorization: Bearer $MANAGE_KEY" -H 'content-type: application/json'   -d '{"name":"checkout","properties":["plan","country"]}'
curl "https://<worker>/v1/buckets/myapp/property-rollups?name=checkout" -H "authorization: Bearer $KEY"
```

`PUT` needs the admin token or a manage key and replaces that event name's list. Adding a new key starts it at the
write of the setting; keeping an existing key in the replacement preserves its original start. Removing a key deletes
its aggregated rows and cardinality state. Nothing is backfilled: each returned property carries `since`, and a range
before that time uses raw events where they remain. `GET` is available to read keys too, lists every configured event
name, and can be narrowed with `name`. Values must be scalar property keys in the same format as event `props`;
duplicates, unknown fields and more than 5 keys answer `400`.

For every live, imported or late event at or after `since`, each chosen property updates the 5-minute, hourly and
daily aggregate rows for its exact typed value. Strings, numbers, booleans and null stay distinct (`1`, `"1"` and
`true` do not collapse). The first 100 distinct typed values of a property keep their own rows while their data is
retained; later distinct values are grouped in the reserved row with key `"other"` and `"other": true`. The grouped
row is a sum of all overflow values, so totals, weighted counter amounts, `ok`, `fail`, value sums and success rates
still add up exactly; it is not one literal value named `other`. Late events update the tiers that still cover their
timestamp. Retention purges the aggregate rows with their tier, and purges cardinality state once daily rows are gone.
Deleting an event name deletes these rows and cardinality state too; if the same name is sent again it starts fresh,
and historical events imported after that deletion are new data. Renaming an event still means sending a new event
name, which has its own independent property-rollup setting.

Reads use these rows only when they can represent the request exactly:

- `breakdown?by=prop:<key>` can use the key being broken down, including a drill-down filter on that same key.
- A stat, comparison input, alert rule or chart series can use one exact property filter. Several different property
  filters, gauges with `lastValue`, unconfigured keys, and property-key discovery remain raw reads.
- Whole aggregate slots come from the property rows; partial slots at the ends of an exact range (and the short
  activation edge) come from raw events while they are kept. Chart bins that would split the available aggregate
  slots, for example an hourly grid shifted by a non-hour timezone, remain raw rather than cutting a row in half.

A property breakdown response therefore has `source` `rollup`, `mixed` or `raw`, plus `rollupFrom` when that property
is configured. `mixed` means stored property rows answered the whole slots and raw events filled only incomplete edge
slots. In a project the per-bucket rows are merged with types and grouped overflow rows kept apart; its `source` is
`rollup` only when every bucket used rollup rows. Property rows do not record visitor identities, so rollup-backed
breakdown rows return `uniques: null`; visitors are still exact for raw-backed rows. When exact coverage is impossible,
the read falls back to the bounded raw scan and exposes the usual `rawFrom`, `since`, `limitedFrom`, `scanError` or
alert `incomplete_data` signal instead of presenting partial history as complete.

The cost is deliberately opt-in. A local `node:sqlite` benchmark of 10,000 events spread over 29 days, each with five
short low-cardinality properties, is a trend rather than a production measurement: one configured key took about 1.8×
the baseline write time (681 ms versus 371 ms), added 13,625 aggregate rows and about 1.15 MB (roughly 115 bytes per
event), and answered an aligned 29-day breakdown in about 0.5 ms instead of a 9.5 ms raw scan. Configuring all five
keys took about 4.5× the write time (1.67 s), added 61,600 aggregate rows and about 5.5 MB (roughly 548 bytes per
event), while the same breakdown stayed below 1 ms. Write work grows with chosen keys and distinct values per slot,
not with the age of the range being read; high-cardinality values beyond the cap collapse into `other` rows rather
than growing without bound.

`series`:

- `interval`: `5m`, `15m`, `30m`, `1h` (default, alias `hour`) or `1d` (alias `day`). At most 2000 points per request.
- Default range: last 24 hours, or last 30 days for `1d`.
- `tz`: UTC offset for hour and day boundaries, e.g. `+08:00`, `-05:00`, `+05:30` (multiple of 5 minutes).
- Leave out `name` to count every event in the bucket.
- Each point and the `summary` carry `total`, `ok`, `fail`, `successRate` (ok / (ok + fail), or null) and
  `valueSum`, `valueCount`, `valueAvg`. The response's `type` is `gauge`, `counter` or `timing`; `mixed` is true when the
  named event received both explicit counters and untyped values, and `kinds` lists the recorded uses. For a gauge, `lastValue` is its
  reading. For a timing, each point and the summary also carry `timing` with `count`, `sum`, `mean`, approximate
  `p50`/`p95`/`p99` in ms, `unit`, `histogram`, `approximate`, `incompatible` and sparse `bins`; empty intervals
  return null percentiles and mean, and non-timing series return `timing: null`.
  A series for one event also carries its freshness fields.
- `include=submissionCount,valueMin,valueMax,valueAvg` adds the selected optional metrics to every point and the
  `summary` (one token or several; an unknown token is a `400 invalid_query`). `submissionCount` counts accepted event
  entries after validation, filtering and deduplication, including zero and missing values (two entries in one batch
  count twice), apart from the weighted `total` and from billing usage. Use it when a bucket- or project-wide number of
  events is needed; `total` adds explicit counter increments in their own units. `valueMin`, `valueMax` and `valueAvg` cover
  explicitly supplied numeric values only, including zero; `valueAvg` is always `valueSum / valueCount`, never divided
  by `total` or averaged across slots. An empty range has `submissionCount: 0` and null statistics; submissions with
  no numeric values keep their count and return null statistics. Gauges keep `lastValue`. Extrema and submission
  counts are recorded in every rollup tier on ingestion (including imports and late events) and merge across buckets.
  Historical rollups written before these columns existed are marked with `coverage: "unavailable"`, and a range
  mixing them with newer rows with `coverage: "partial"`; `coverage` is omitted when complete and extrema are never
  inferred from sums. Without `include` the default response is unchanged.
- Points and the `summary` also carry `uniques`, the [unique visitors](#unique-visitors).
- `resolution` says which counts answered: `5m`, `1h` or `1d`. A range that starts before the finer counts were
  removed is read from a coarser tier, and `interval` is raised to match (a `15m` request over last year's data comes
  back hourly or daily). `countsFrom` says from when aggregate counts are complete after retention removals (null when
  none were removed); a zero before then is unknown history, not proof that nothing happened.
- An hourly or daily interval reads the hourly or daily counts (daily ones only for UTC days; with another `tz`, the
  hourly ones), so 30 days of one event read 30 or 720 rows instead of 8640. The partial
  hours or days at either end of the range come from the finer counts, so totals match.

```bash
curl "https://<worker>/v1/buckets/myapp/series?name=export_run&interval=15m&tz=%2B08:00" \
  -H "authorization: Bearer $ADMIN_TOKEN"
curl "https://<worker>/v1/buckets/myapp/series?name=whois_inserted&interval=1h&include=submissionCount,valueMin,valueMax,valueAvg" \
  -H "authorization: Bearer $ADMIN_TOKEN"
# {"interval":"1h","from":"…","to":"…","points":[{"start":"…","total":1354,"ok":0,"fail":0,"successRate":null,
#   "valueSum":1354,"valueCount":2,"valueAvg":677,"submissionCount":2,"valueMin":616,"valueMax":738}, …],
#  "summary":{"total":1354,"ok":0,"fail":0,"successRate":null,"valueSum":1354,"valueCount":2,"valueAvg":677,
#   "submissionCount":2,"valueMin":616,"valueMax":738}}
```

### Web reports

`GET /v1/buckets/:b/web/report` is the reusable page-view read behind dashboards, server clients and the MCP
`web_report` tool. It reads only `$pv` events and returns aggregates — never raw page URLs or full referrer
URLs, user agents, visitor hashes or event rows:

```bash
curl "https://<worker>/v1/buckets/myapp/web/report?range=24h&interval=1h&metrics=pageviews,visitors&by=source&limit=20" \
  -H "authorization: Bearer $KEY"
```

- `metrics` is a comma-separated list of `pageviews`, `visitors`, `visits`, `views_per_visit`, `visit_duration`
  and `bounce_rate` (default `pageviews,visitors`). Page views count every `$pv`; visitors come from the same filtered
  `$pv` scope, and summary visitors are recomputed independently of the grouped rows. Session metrics count only
  finalized visits, attributed to each visit's start time. `visit_duration` is mean seconds from the visit's first
  page view to its last qualifying activity. A bounce is a finalized visit with one page view and no qualifying
  interaction. Rates are calculated from grouped totals, never by averaging row rates; response objects carry explicit
  `*_numerator` and `*_denominator` fields beside them, and a rate is `null` when its denominator is zero visits.
- `by` is empty or up to two comma-separated dimensions for a bounded secondary breakdown, such as `source,pathname`.
  Dimensions are `hostname` (alias `host`), `pathname` (alias `path`), `route`, `entry_path`, `exit_path`, `source`,
  `channel`, `referrer`, `utm_source`, `utm_medium`, `utm_campaign` (alias `campaign`), `utm_content`, `utm_term`,
  `country`, `region`, `city`, `browser`, `browser_version`, `os`, `os_version`, `device`, `language`, `viewport` and
  validated custom properties as `prop:<key>`. `GET /v1/buckets/:b/web/dimensions` returns the same catalog. Built-in dimension values are strings;
  custom properties keep their stored scalar type, so `true`, `"true"`, `1` and `"1"` are distinct report values.
  `pathname` remains per page view; `entry_path` and `exit_path` are properties of the finalized visit. In a finalized
  visit, `source`, `channel`, `referrer` and the UTM dimensions are acquisition dimensions preserved from its first
  page view, so an internal navigation does not rewrite the visit's acquisition.
- `filters` is a URL-encoded JSON object of up to five exact dimension values, for example
  `filters=%7B%22source%22%3A%22google%22%2C%22utm_campaign%22%3A%22launch%22%7D`. `null` matches a missing value;
  missing dimensions are grouped and filtered as `Unknown`.
- `interval` is `5m`, `15m`, `30m`, `1h` (default) or `1d`; `tz`/`timezone` is a fixed UTC offset such as `+08:00`
  or an IANA zone such as `America/New_York`. Named-zone daily points follow local midnight across DST transitions;
  `offsetMinutes` is the zone's effective offset at `from`.
- `limit` is 1–100 rows per page (default 20). Rows sort by the requested metrics descending, then dimension values
  ascending (strings, then numbers, then booleans when a custom property mixes scalar types), so ties are stable.
  Pass the response's `paging.nextCursor` as `cursor` for the next page of the same
  report query; the cursor pins the first page's absolute time window and visit-finalization read time so a relative range does not drift.
- `source` is `auto` (raw events plus the R2 archive when configured for data older than raw retention), `raw` or `archive`. The raw scan is bounded and
  indexed by `(name, ts)`; archive reads are bounded too. A report that would scan more than 2,000,000 candidate `$pv`
  rows overall, or 1,000,000 rows or derived visits in one bucket, or group more than 5,000 dimension
  combinations, fails with a 400 cost or cardinality error instead of returning partial aggregates. So does one whose
  archive objects hold more than 200,000 events of any name or 32 MiB compressed; this is checked from each bucket's
  object listing before its objects are fetched. Over more than 24 hours a bucket is read in pieces of whole UTC days,
  and the 1,000,000 apply to each day instead of the whole range. Rows and visits are read in pages, and what a report
  keeps of them, the visitors and visits it has counted, may take 64 MiB: a million rows with a few page views per visit
  fit, and about 650,000 when every row is a new visitor. A day of a million rows takes around half a minute to read. Where a
  report needs archived events, one bucket (or one UTC day of it) may have at most 25,000 rows and 24 MiB of the fields
  the report reads.

The response carries `summary`, `series` (aligned points with empty intervals as zeros), `rows`, `paging`,
`resolution` (`raw` because reports aggregate event rows rather than materialized cross-products), `timezone`,
`offsetMinutes`, `coverage` and `truncated`. `coverage.start`, `coverage.complete`, `coverage.rawFrom` and
`coverage.rawGap` make raw-retention gaps explicit even when the archive fills older data. A current-retention cutoff inside
the requested range and no more than 10 seconds after its `from` counts as reaching `from`, because the request and bucket
clocks are read moments apart; a recorded purge gap ending after `from` is not absorbed by that edge.
Coverage follows what was actually removed, so raising raw retention later does not make a purged range complete; a bucket
from before this was recorded may report less coverage than it has. Archived coverage counts from the start of the first
archived UTC day.
`truncated.rows` says whether more breakdown rows remain behind `nextCursor`.

#### Visit derivation

A visit is grouped within one bucket by the normalized page hostname and the bucket-scoped visitor key. It begins on a
page view and ends after 30 minutes without a page view or qualifying interaction; a gap of exactly 30 minutes starts a
new visit (29:59 does not). The key is the same daily-salted visitor hash used for unique counts, not a persistent ID:
UTC midnight or a change between anonymous and `distinctId` identity starts a different key and therefore a different
visit, even without a 30-minute gap. Keys are bucket-scoped and never become cross-site identifiers.

Only finalized visits enter `visits`, `views_per_visit`, `visit_duration` and `bounce_rate`.
A visit is current until its idle timeout has passed at the report read time; current visits are excluded from those
metrics rather than shown as partial rates, while their page views and visitors still count as event metrics. Their
acquisition and entry path already apply to breakdowns; a current exit path is provisional until finalization. A finalized visit and its
rates are attributed to its start time when a report range or series boundary crosses the visit; individual page views
remain attributed to their own event time. The visit's end time is derived when it is written, so an idle visit
finalizes even when no later write arrives.

Qualifying interactions are ordinary counted custom events, such as an explicit `signup` or `purchase` conversion.
Gauges, timing samples, monitored heartbeat streams, and ambient event names with `heartbeat`, `keepalive`,
`ping`, `visibility` or `timer` as a separated segment never qualify; interactions never start a visit without a page view. In overlapping
visits on several hostnames, an interaction is attributed to the visit with the most recent activity, but that choice
is not persisted as a cross-site identity. Qualifying activity extends duration and the idle deadline; internal page
navigations update only `exit_path`, while the first external acquisition and `entry_path` stay fixed.

Accepted events are ordered by event time for derivation, so a late page view or conversion reconciles deterministically
even when it arrives after later rows. Deduplicated retries are never stored and cannot open or extend a visit. Each
touched visitor-day is rebuilt within a bounded scan of at most 10,000 events; if that bound is hit, the bucket's visit
coverage is marked incomplete rather than silently sampling. Events more than seven days late cannot be reconciled.
The small derivation state lives as long as the raw events it is rebuilt from: the bucket's raw retention window,
never shorter than that seven-day reconciliation window, and forever when raw events are kept forever. Deleting a `$pv`
event removes affected visits; deleting a conversion or interaction rebuilds affected visits without it; deleting the
bucket removes the state with it. `coverage.visits` in the report says whether this evidence is used and complete, and
`visitModel` restates the public semantics.

Anonymous web-report visitors use the existing daily-salted semantics: an anonymous visitor is hashed with a
bucket-scoped salt that changes every UTC day, so that person counts once per UTC day represented in the report scope,
not once over an arbitrary multi-day range. Within one bucket, a `distinctId` counts once over a report of
up to 24 hours; over a longer one it also counts once per UTC day, and `visitors` is the sum of the days. In a project report, bucket visitor counts are added: anonymous salts are bucket-scoped, and the
same additive rule applies to identified visitors, so one person seen in two buckets counts once in each bucket.
`visitorModel` states this in the response.

The project form is `GET /v1/projects/:p/web/report` with the same parameters. It adds `buckets` and per-bucket
coverage, and `buckets=a,b` narrows the read as on the other project reads. Web reports need the admin token or a read
key; public projects and share links do not expose them. Web reports from read-only keys use retained raw events
only: the default `source=auto` acts like `raw`, and explicit `source=archive` returns 403. The admin token and scoped
manage keys can use the archive. This also applies to the MCP web report tool.

Compatibility: the report is additive and read-only. Session derivation adds bounded per-bucket tables for finalized
visit evidence and their event links; existing event, rollup and archive formats do not change. There is no historical
backfill when an existing bucket first opens the new version, and `coverage.visits` says where that evidence starts.
`$pv` rows written before the normalized `web` field existed (or without it) group its dimensions as `Unknown`.

Yesterday's entry pages by campaign use absolute UTC boundaries and the bounded secondary breakdown:

```bash
curl "https://<worker>/v1/buckets/myapp/web/report?from=2026-01-14T00:00:00Z&to=2026-01-15T00:00:00Z&interval=1d&metrics=visits,views_per_visit,bounce_rate&by=utm_campaign,entry_path&limit=100" \
  -H "authorization: Bearer $KEY"
```

Exit pages and engagement use the same finalized-visit scope:

```bash
curl "https://<worker>/v1/buckets/myapp/web/report?range=7d&interval=1d&metrics=visits,visit_duration,bounce_rate&by=exit_path&limit=100" \
  -H "authorization: Bearer $KEY"
```

### Conversion goals

A conversion goal is bucket-scoped configuration, not visitor data. It has a printable unique name and exactly one
matcher:

- `event`: one ordinary custom-event name such as `signup_completed` (not `$pv`); or
- `route`: one canonical route such as `/checkout/complete`, matched against normalized page-view routes.

Optional `props` are up to five exact scalar filters on the conversion event's properties; `null` matches a missing
or null property. A bucket keeps at most 100 goals. Manage keys create, edit and delete them; read keys may list and
read them:

```bash
curl -X POST "https://<worker>/v1/buckets/myapp/web/goals" \
  -H "authorization: Bearer $MANAGE_KEY" -H "content-type: application/json" \
  -d '{"name":"Free signup","event":"signup_completed","props":{"plan":"free"}}'
# {"goal":{"id":"gl_…","name":"Free signup","type":"event","event":"signup_completed","route":null,"props":{"plan":"free"},…}}

curl "https://<worker>/v1/buckets/myapp/web/goals" -H "authorization: Bearer $KEY"
curl "https://<worker>/v1/buckets/myapp/web/goals/gl_…" -H "authorization: Bearer $KEY"
curl -X PATCH "https://<worker>/v1/buckets/myapp/web/goals/gl_…" \
  -H "authorization: Bearer $MANAGE_KEY" -H "content-type: application/json" -d '{"props":{}}'
curl -X DELETE "https://<worker>/v1/buckets/myapp/web/goals/gl_…" -H "authorization: Bearer $MANAGE_KEY"
```

A goal that a running or stopped [experiment](#experiments) measures cannot be deleted or have its matcher or `props`
changed (`409 goal_in_use`), since that would rewrite the experiment's results; renaming it is allowed. Delete the
experiment first, or measure the new definition with a new goal.

`GET /v1/buckets/:b/web/goals/report?id=gl_…` reads the goal's conversion report. It uses the same time-window, interval, timezone,
row-limit, cursor, coverage and cost semantics as a web report, with these metrics:

- `conversions`: matching conversion events at their own event time;
- `converted_visitors`: distinct visitors with at least one conversion; over more than 24 hours a `distinctId` counts
  once per UTC day and the days are added, as in a web report;
- `converted_visits`: finalized visits with at least one conversion;
- `visit_conversion_rate`: converted finalized visits divided by all finalized visits in scope, with explicit
  `visit_conversion_rate_numerator` and `visit_conversion_rate_denominator`;
- `orphaned_conversions`: conversions with no visit evidence;
- `cross_boundary_conversions`: conversions in the window whose visit started before it;
- `unfinalized_visit_conversions`: conversions in visits still inside the 30-minute idle timeout at read time.

Several matching events in one visit count as several conversion events but only one converted visit. Conversion
events count at their own time; denominator visits and converted visits count at visit start time, so a series rate remains a visit-start cohort rate even when the conversion happens in a later point. Orphan, cross-boundary and unfinalized
conversions still count as conversion events and converted visitors, but are not numerator conversions. Gauges,
timing samples, monitored streams and ambient heartbeat/ping/visibility/timer-style events do not extend or create
visits. Acquisition dimensions (`source`, `channel`, referrer and UTM fields) plus `entry_path` and `exit_path` come
from the visit; device, geography and audience fields use first-page context. A field the first page lacks is
`Unknown` for the visit and its conversions alike; only a conversion without a visit in the report window uses its own
event context. `by` accepts up to two conversion-report dimensions: acquisition (`source`, `channel`, referrer and UTM
fields), `entry_path`, `exit_path`, `hostname`, geography, `device`, `browser`, `browser_version`, `os`,
`os_version`, `language` and `viewport`.
Page-path and custom-property dimensions are deliberately absent because a denominator visit has no single conversion
page or conversion-event property. `filters` exact-matches those dimensions, so filters such as `device=mobile` apply
to the denominator too.

```bash
curl "https://<worker>/v1/buckets/myapp/web/goals/report?id=gl_…&range=7d&interval=1d&by=source,utm_campaign&limit=20" \
  -H "authorization: Bearer $KEY"
```

A conversion report has the same row, visit and memory limits as a [web report](#web-reports), counting the conversion
events and, where a dimension or filter needs the visits' first pages, the `$pv` rows.

The report is intentionally raw-event only: archived objects do not carry the derived visit links needed for this
attribution, so `coverage` makes raw-retention and visit-evidence gaps explicit instead of silently mixing partial
definitions. Conversion reports are bucket-scoped because goals are bucket-scoped; scoped project keys can read the
buckets they cover. Public projects and share links never expose them. The MCP tools are
`list_conversion_goals`, `conversion_report`, `create_conversion_goal`, `update_conversion_goal` and
`delete_conversion_goal` (the writes only for manage keys).

### Experiments

An experiment compares variants of one change, such as a pricing page layout, against
[conversion goals](#conversion-goals). Define it once per bucket, assign each user or visitor a variant in your code,
and the bucket counts units and conversions per variant as events arrive. The counts are kept apart from raw events, so
results outlast raw retention.

The dashboard's **Experiments** tab lists a bucket's experiments, creates and edits them, starts and stops them, shows
the assignment code for a draft, and reads results per goal: units per variant, conversion rate, lift with its 95%
interval, p-value, progress toward the planned sample and a sample-ratio warning.

An experiment has a `key` used in events (1-50 letters, digits, `_` or `-`), a `name`, 2-5 `variants` (a key, or
`{"key","weight"}` with a whole-number weight from 1 to 1000; the first is the control), and 1-5 `goals` (goal ids; the
first is the primary goal). It starts as `draft`, where nothing is counted. `PATCH {"status":"running"}` starts it and
`{"status":"stopped"}` ends it; a stopped experiment cannot restart. Key and variants are locked once it has started;
name and goals can still change, and a goal added later counts only from then on. A bucket keeps at most 50
experiments. Manage keys create, edit and delete them; read keys may list them and read results:

```bash
curl -X POST "https://<worker>/v1/buckets/myapp/web/experiments" \
  -H "authorization: Bearer $MANAGE_KEY" -H "content-type: application/json" \
  -d '{"key":"pricing","name":"Pricing page layout","variants":["control",{"key":"green","weight":1}],"goals":["gl_…"]}'
# {"experiment":{"id":"ex_…","key":"pricing","status":"draft","variants":[{"key":"control","weight":1},{"key":"green","weight":1}],…}}

curl -X PATCH "https://<worker>/v1/buckets/myapp/web/experiments/ex_…" \
  -H "authorization: Bearer $MANAGE_KEY" -H "content-type: application/json" -d '{"status":"running"}'
curl "https://<worker>/v1/buckets/myapp/web/experiments" -H "authorization: Bearer $KEY"
curl "https://<worker>/v1/buckets/myapp/web/experiments/ex_…" -H "authorization: Bearer $KEY"
curl -X DELETE "https://<worker>/v1/buckets/myapp/web/experiments/ex_…" -H "authorization: Bearer $MANAGE_KEY"
```

**Assignment happens in your code.** The SDK's `counter.experiment(key, variants, { distinctId })` and the browser
tracker's `tracker.experiment(key, variants)` pick a variant and send the built-in exposure event `$exp`, which carries
exactly one assignment: `{"name":"$exp","exp":{"pricing":"green"}}`. Any later event may carry up to five assignments in
`exp`; a conversion counts toward an experiment only when the event that reaches its goal carries the assignment.
Assignments to an unknown experiment or variant, to a draft, before the start or after the stop are ignored, and `exp`
is not allowed on gauges, timings or monitored events. Browser keys accept `$exp` alongside `$pv`. Imports refuse
`exp` (`400 invalid_events`): experiments count only live events. Browser events whose user agent looks like a bot or
crawler count no unit.

**Units.** An event with a `distinctId` counts as that user, through a salted hash that stays stable across days.
Anonymous browser events count as the daily visitor in the variant they carry, so the same anonymous person is a new
unit each UTC day, and two visitors behind one address and browser in different variants stay two units. A unit keeps
the first variant it was counted in; later events with a different variant do not count. Each goal counts at most one
conversion per unit. An experiment counts at most 500,000 units and a bucket at most 2,000,000 across its experiments;
past that, new units are not counted while conversions of units already counted still are. Results report
`anonymousUnits` (how many units are anonymous visitor-days) and `unitLimit`.

`GET /v1/buckets/:b/web/experiments/:id/results?mde=0.1` reads the results:

```json
{"experiment":{"id":"ex_…","key":"pricing","status":"running",…},
 "units":[{"key":"control","weight":1,"units":4210},{"key":"green","weight":1,"units":4188}],
 "sampleRatio":{"pValue":0.81,"mismatch":false},"mde":0.1,
 "goals":[{"goal":"gl_…","name":"Free signup","primary":true,"requiredUnitsPerVariant":14751,"hasValue":false,
   "variants":[{"key":"control","control":true,"units":4210,"conversions":421,"rate":0.1},
     {"key":"green","control":false,"units":4188,"conversions":473,"rate":0.1129,"difference":0.0129,
      "differenceInterval":[-0.0003,0.0261],"lift":0.129,"liftInterval":[-0.003,0.261],"pValue":0.055,
      "chanceToBeat":0.973,"expectedLoss":0.00007}]}]}
```

Each variant is compared with the control by a two-sided two-proportion z-test: `difference` is the rate difference
with its 95% interval (Newcombe's hybrid score interval, built from Wilson intervals, so it stays sensible near 0% and
100%), `lift` the relative difference with that interval divided by the control's rate, and `pValue` the chance of a difference at least this large if
the variants were the same. `sampleRatio.mismatch` is true when the split of units departs from the weights with
p < 0.001 (a chi-square test); results are then unreliable, usually because of a bug in assignment or tracking.
`requiredUnitsPerVariant` estimates the units each variant needs to detect a relative lift of `mde` (default 0.1, at
most 10) with 80% power, from the control's current rate. Decide the sample size before you start and read the result
once it is reached: stopping as soon as `pValue` dips under 0.05 overstates wins. Each variant and goal is tested on
its own, with no correction for multiple comparisons: with several variants or goals, one crossing 0.05 by chance
becomes likely, so let the primary goal decide.

Every variant other than the control also carries a Bayesian reading of the same rates, from uniform Beta(1, 1) priors:
`chanceToBeat` is the probability that its rate is higher than the control's, and `expectedLoss` is the rate given up on
average by choosing it if it is in fact worse (0.00007 is 0.007 percentage points). Both are computed exactly from the
Beta posteriors, falling back to a normal approximation only for very large counts. They answer "how sure are we, and
what does a wrong call cost" and are easier to act on than a p-value, but they do not make peeking safe either.

**Values.** A goal's events may carry a `value`, such as an order amount. The bucket adds up each unit's values per goal,
and `hasValue` is true once any nonzero value is recorded. Each variant then gets `value` (`total` and `perUnit`, where units
that never converted count as 0), and every other variant gets `valueComparison`, a Welch's t-test of value per unit
against the control:

```json
{"key":"green","value":{"total":5640,"perUnit":1.35},
 "valueComparison":{"difference":0.21,"differenceInterval":[-0.05,0.47],"lift":0.184,"liftInterval":[-0.044,0.412],"pValue":0.11}}
```

`valueComparison` is `null` until each side has at least two units, and its `pValue` is `null` when value per unit varies on neither side.
A value is added only for the variant the unit was first counted in.

The MCP tools `list_experiments` and `experiment_results` (with an optional `mde`) read the same list and results with a
read key.

### Engagement reports

`GET /v1/buckets/:b/web/engagement` reports opt-in visible time and scroll depth by canonical path. It is
available at project scope as `GET /v1/projects/:p/web/engagement` and as the MCP `web_engagement` tool, with the
same time, interval, paging, coverage, archive and scoped-key rules as a web report.

The browser tracker only measures a view when explicitly enabled. Sampling is per page view and independent:
`sampleRate` is `1` when measurement is enabled, so high-traffic sites should choose a deliberate lower rate.

```html
<script defer src="https://<worker>/tracker.js"
        data-key="oc_myapp_…"
        data-engagement
        data-engagement-sample-rate="0.1"
        data-engagement-interval="30000"></script>
```

```ts
createPageviewTracker({
  key: "oc_myapp_…",
  engagement: { sampleRate: 0.1, intervalMs: 30_000 },
});
```

A sampled `$pv` carries `web.engagementToken`, a random ephemeral token for that one route measurement (never a
visitor, session or persistent identifier). Measurement with that token ends after at most ten minutes; retained
rows then age out with their page-view evidence. The tracker uses monotonic elapsed time,
pauses while the document is hidden or prerendering, resumes when visible, and ends the measurement on an SPA
route change, `pagehide` or the token lifetime cap. Scroll depth is the maximum percentage of the document reached,
clamped to 0–100; short documents are 100%, upward scrolling never lowers the maximum, and resize/dynamic content
are recalculated when an update is prepared. No scroll listener sends a request.

Transport is bounded and cumulative: at most one update every `intervalMs` while visible (5,000–120,000 ms, default
30,000), at most 20 periodic updates per measured view, plus one best-effort final update. At the default interval
that is at most two periodic requests per minute until the cap, and never more than 21 measurement requests for one
view; a sample rate of `0.1` reduces the expected volume to one tenth. Updates are not retried offline: a lost final leaves earlier
updates explicitly partial, and a view with no updates is missing measurement data rather than a measured zero.
Finals use `sendBeacon` when available. Measurement requests share the tracker's rolling `maxEventsPerMinute`
budget with page views. Updates contain only the token, canonical path, sequence number,
cumulative `visibleMs`, maximum depth and final flag — never element text, form contents, a raw
URL query or fragment, an IP address or a visitor id.

`POST /v1/engagement` is the ingest endpoint the tracker uses. It accepts one update, an array, or
`{"updates": [...]}` with the same write-only ingest key as `/v1/events` (Bearer, or `?key=` for a beacon), including
origin-restricted browser keys. Unknown fields, malformed canonical paths, sequence numbers outside 1–10,000,
negative or over-lifetime visible time and depths outside 0–100 reject the whole batch.

```bash
curl "https://<worker>/v1/buckets/myapp/web/engagement?range=24h&interval=1h&limit=20" \
  -H "authorization: Bearer $KEY"
```

Each summary, series point and row carries:

- `pageviews` and `instrumentedViews`: all `$pv` views in scope, and those sampled for measurement.
- `measuredViews` and `measuredCoverage`: views with usable updates, and measured views as a percentage of all page
  views. Simultaneous visible tabs are independent measured page views; neither pauses the other.
- `missingViews`: instrumented views whose updates did not arrive (for example offline loss), not measured zeros.
- `partialViews`: measured views without a final update; their best cumulative values still count.
- `averageVisibleMs` and `averageMaxDepth`: averages over measured views only, null when there are none.
- `reach.25`, `reach.50`, `reach.75` and `reach.100`: percentages of measured views whose maximum depth reached
  each threshold. Duplicate final sends collapse by sequence, out-of-order cumulative updates keep the highest
  sequence's values, and project reports sum these covered sample counts before deriving averages and rates.

Measurement rows are stored only as bounded raw measurement evidence for their page views. They never create `$pv`
events, count in event names/series/breakdowns or conversions, enter unique-visitor state, or extend the rolling
five-minute active-visitor window. Accepted updates do count as ingest usage because they are measurement traffic.
They follow raw retention and R2 archiving, are hidden from public archive exports and raw event reads, and deleting
`$pv` also deletes the measurement evidence that existed at that point. Compatibility is additive: existing `$pv`
events need no migration and simply have no token, while old archives are unchanged.

## Inspect ingestion

`GET /v1/buckets/:b/inspect` is the manager-only feed behind the dashboard's **Live Inspector**. It returns recent
accepted rows in ingestion order and short-lived rejection diagnostics. Each accepted row separates the submitted value
from its `contribution` — what that one event added when stored — so a value is never mistaken for the current aggregate:

```json
{
  "name": "export_run",
  "type": "counter",
  "value": 738,
  "contribution": { "total": 1, "valueSum": 738, "valueCount": 1, "slot": "2026-12-09T12:00:00.000Z" }
}
```

An event without a `value` is a counter increment: it contributes `total: 1` and `valueCount: 0`. An ordinary numeric
sample, such as a duration, contributes the same one event plus its own value. Two such events with values 738 and 616
therefore produce a series aggregate of `total: 2` and `valueSum: 1354`, while each row still shows `total: 1` and its
own sample. An explicit counter (`type: "counter"`) instead counts its value as the increment, so its `total` is that
value. A gauge row reports `gaugeReading` (including zero); the latest reading wins. A timing row names the histogram
`bin` and its lower `edge` in milliseconds. Rows carry UTC `eventAt` and `receivedAt`, type, status and a sanitized
payload. Values of credential-looking property keys are `[redacted]`; IPs, visitor hashes and keys are never included.

Rejected entries of authenticated ingest or import requests appear only as a batch id, entry index and safe error code —
including deduplicated retries, which are valid input but contribute nothing. They live in memory only (at most 100
entries for at most 15 minutes) and vanish when the bucket restarts; failed authentication is never attributed
to a bucket. The response's `history` object says exactly how far raw events and diagnostics can reach.

## Unique visitors

Each person counts once per UTC day, for each event name and for the bucket as a whole. A person is the event's
`distinctId`, or else, for browser requests (they send an `Origin` header), the IP address and user agent hashed with a
random salt that changes every UTC day. The IP address is never stored, and each salt is deleted after 8 days.
Server-side events without a `distinctId` or an `ip` are not counted, since their address is the server's; nor are
gauges.

- `series` points: `uniques` is the visitors on that day for `interval=1d` with `tz` `+00:00`; null otherwise.
- `series` summary and `names`: daily visitors added up over the UTC days the range touches.
- Projects add up their buckets, so a person seen by two buckets counts twice.
- `breakdown` rows with `by=prop:<key>`: `uniques` is the visitors who sent events with that value, from raw events. A
  `distinctId` counts once over the range; a visitor without one counts once per UTC day, since their hash changes
  daily. `uniquesFrom` says from when visitors are known (null, with `uniques` null, for older events).
- `overview` range visitors (`uvRange`, for a range of a day or less) scan raw events over all names. Over the row
  limit `uvRange` is null and `uvRangeError` carries the stable code and message; the rest of the overview still loads.
- Days before the first counted visitor, or whose daily counts retention removed, are null. Events up to 7 days late
  still count once.

### Page views: `$pv`

`$pv` is a built-in event for page views: send it once per page view. From a server it needs `ip`, the visitor's
address, or the request is rejected with `400`; from a browser the request's own address is used, and an `ip` field on
a browser event is ignored. It is always a counter, never a gauge, and one `$pv` always adds one page view even when it
carries a `value`. Legacy props such as `{"page": "pricing"}` work as on any event.

```bash
curl -X POST https://<worker>/v1/events -H "authorization: Bearer $INGEST_KEY" \
  -d '{"name": "$pv", "ip": "203.0.113.7", "props": {"page": "home"}}'
```

Add an optional `web` object to record normalized page, attribution and audience dimensions on a `$pv`:

```bash
curl -X POST https://<worker>/v1/events -H "authorization: Bearer $INGEST_KEY" \
  -d '{"name": "$pv", "ip": "203.0.113.7",
       "web": {"url": "https://shop.example/pricing?utm_source=newsletter&utm_medium=email",
               "referrer": "https://news.example/", "language": "en-CA",
               "viewportWidth": 1366, "route": "/pricing/:plan"},
       "props": {"variant": "B"}}'
```

**Sources and precedence.** `host` is the lowercase hostname without userinfo or port, and `path` is the
case-sensitive pathname. Only `utm_source`, `utm_medium`, `utm_campaign`, `utm_content` and `utm_term` are read from
the page URL's query; every other parameter, click ID, fragment and credential is discarded. `route` is the
configured canonical route (`web.route`, for dynamic paths such as `/pricing/:plan`), falling back to `path`.
Attribution applies in this order: **campaign** (any UTM present; `source` is `utm_source` or `Unknown`, `channel` is
`utm_medium` or `Unknown`), **external referral** (no UTM and a referrer on another host; `source` is the referrer
host, `channel` is `referral`, and `referrerHost` keeps the host), **internal navigation** (referrer on the same host,
kept out of `referrerHost` and treated as direct), then **direct** (`direct` / `direct`). Unavailable URL data gives
`Unknown` / `Unknown`. A malformed URL is discarded rather than stored, and no URL, referrer, query, fragment or
credential survives.

**Audience.** For browser requests (with an `Origin` and the request's own address), `browser`, `os`, their versions,
`device` and `bot` are derived from the request's User-Agent, while `country`, `region` and `city` come from Cloudflare's edge context when
present. A server request never attributes the server's own User-Agent or geography: pass the original visitor's
`web.userAgent`, `web.country`, `web.region` and `web.city` from the server SDK, and the user agent is reduced to the same bounded
dimensions before storage. `viewportWidth` is bucketed into `sm` (<640), `md` (640–1023), `lg` (1024–1439) and `xl`
(≥1440). `web` is accepted on `$pv` and ordinary counted custom events, and is stored separately from user `props`, so a
property named `host` or `web` never collides with a built-in dimension.

**Field dictionary.** Every `$pv` and context-carrying ordinary interaction event has a `web` object on
`GET /v1/buckets/:b/events` and in the R2 archive (other events, and raw events stored before this field existed, have
`web: null`; older archive lines may omit it). All fields
are bounded; attribution `source` and `channel` are non-null strings and all other fields are nullable.

| Field | Source | Nullable | Meaning |
| --- | --- | --- | --- |
| `host` | `web.url` | yes | Lowercase hostname without userinfo or port |
| `path` | `web.url` | yes | Case-sensitive pathname without query or fragment |
| `route` | `web.route`, else `path` | yes | Configured canonical route for dynamic paths |
| `referrerHost` | `web.referrer` | yes | External referrer host, kept with campaigns too; null when there is no external referrer |
| `source` | UTMs, referrer, URL | no | Campaign source, referrer host, `direct` or `Unknown` |
| `channel` | UTMs, referrer, URL | no | Campaign medium, `referral`, `direct` or `Unknown` |
| `utmSource` … `utmTerm` | page URL query | yes | Only the five allowed UTM values, each up to 100 characters, shortened without splitting an emoji |
| `language` | `web.language` | yes | First normalized language tag (e.g. `en-CA`) |
| `viewport` | `web.viewportWidth` | yes | `sm`, `md`, `lg` or `xl` bucket |
| `browser` | request UA or `web.userAgent` | yes | Bounded browser family (Chrome, Safari, Firefox, Edge, Opera, IE) |
| `browserVersion` | request UA or `web.userAgent` | yes | Browser family and major version, such as `Chrome 126` |
| `os` | request UA or `web.userAgent` | yes | Windows, macOS, iOS, Android, Linux, ChromeOS |
| `osVersion` | request UA or `web.userAgent` | yes | Operating system and version, such as `iOS 17.5`. Browsers report Windows 10 and 11 alike (`Windows 10/11`) and usually hide the macOS and Android version, which leaves just the family |
| `device` | request UA or `web.userAgent` | yes | `desktop`, `mobile`, `tablet` or `bot` |
| `bot` | request UA or `web.userAgent` | yes | `true` for crawler/automation agents, `false` otherwise, null without a UA |
| `country` | edge context or `web.country` | yes | ISO 3166-1 alpha-2 code |
| `region` | edge context or `web.region` | yes | Bounded region name or code |
| `city` | edge context or `web.city` | yes | City name, up to 100 characters. Break down by `country,city` to tell cities of the same name apart |

The dimensions are stored with the raw event: they last as long as raw events (90 days by default), and are written
to the [R2 archive](#archive-to-r2) before removal when it is configured. Count tiers do not keep per-page dimensions.
Migration is additive: opening a bucket adds the `web` column and leaves existing events with `web: null`. Events
stored before `city`, `browserVersion` and `osVersion` were recorded lack them and group as `Unknown` in those
breakdowns. Raw IP
addresses and user agents are still only hashed or reduced and never stored, and no persistent visitor ID is added.

When a bucket has `$pv` events, the dashboard shows one card with page views (the event count) and visitors (its
`uniques`) side by side, on public pages too. For signed-in dashboard reads whose web-report coverage is complete, it
also shows finalized visits, pages per visit, mean visit duration and bounce rate with their denominators. The
`overview` endpoint returns the daily page-view card data as `pv`, per UTC day. Use [web reports](#web-reports) to
query these normalized dimensions and visit metrics directly.

### Browser tracker

For automatic web analytics, add one tag. A project's Web page in the dashboard makes it under **Install script**, with
the key filled in:

```html
<script defer src="https://<worker>/web.js" data-key="oc_myapp_…" data-origins="https://shop.example"></script>
```

`/web.js` (about 10 KB gzip, kept by browsers for 12 hours) sends page views, single-page route changes, outbound links,
downloads, form submissions and clicks on elements with `data-oc-event`. Its key needs `origins` and
`"interactions": true`; with a key that takes page views only, add `data-autocapture="false"`. Turn off one kind with,
for example, `data-autocapture-form-submissions="false"`. The options below work with it too.

To choose what is collected yourself, use the smaller scripts instead.

The Worker serves a small standalone tracker at `/tracker.js` (under 20 KB minified, about 7 KB gzip). Add the deferred
snippet to your pages; it sends the built-in `$pv` with the normalized `web` context. Interaction collection is a
separate opt-in asset, `/tracker-interactions.js`, so sites that only count pages do not pay for its bytes:

```html
<script defer src="https://<worker>/tracker.js"
        data-key="oc_myapp_…"
        data-origins="https://shop.example,https://*.shop.example"></script>
```

The key is a bucket's revocable, write-only ingest key. A browser key is public in the page source: give each site
its own key, configure `origins` on both key and snippet, and revoke or rotate it if it leaks. Never embed the admin
token or a read key (`ocr_…`, `ocp_…`, `ocg_…`) in a page.

The tracker sends the first visible load and SPA navigations (`pushState`, `replaceState`, `popstate`; `hashchange`
only when hash routing is opted into with `data-hash`). It deduplicates unchanged canonical routes (query-only changes
do not count), counts back/forward to a different route, waits for hidden/prerendered pages and deduplicated bfcache
restores (`pageshow.persisted`), and never counts tab switches. Manual page views with a custom `path` or `url`
(for example virtual steps) do not change the address-bar route used for automatic deduplication: tab switches,
query-only `replaceState` calls and unchanged bfcache restores after one still send nothing, and a later real
navigation counts normally. `data-exclude` takes route globs; `data-manual` turns automatic page views off;
`data-disabled` or `data-require-consent` starts with collection off until `window.opencounter.enable()`;
`data-props` supplies explicit JSON props; `data-debug` logs locally; failed sends and server refusals (such as
`429 rate_limited` with `Retry-After`) are reported with `console.warn`;
`data-max-events-per-minute` caps traffic. `data-engagement` opts into visible-time and scroll-depth measurement,
with `data-engagement-sample-rate` (0–1) and `data-engagement-interval` (milliseconds) controlling its bounded
update traffic; see [engagement reports](#engagement-reports). A duplicated script tag is ignored after its first initialization.
`disable()` and `destroy()` restore the original `history` methods when they are still the outermost wrapper; if
another script wrapped them afterwards, they stay as pass-through functions, so navigation keeps working and
re-enabling never counts a route twice.

The interaction asset adds an explicit custom-event helper and category-based autocapture. It still sends ordinary
events through the same bounded, fire-and-forget transport and never delays or blocks navigation:

```html
<script defer src="https://<worker>/tracker-interactions.js"
        data-key="oc_myapp_…"
        data-origins="https://shop.example"
        data-autocapture-outbound-links
        data-autocapture-downloads
        data-autocapture-tagged-elements
        data-autocapture-form-submissions></script>
<script>
window.opencounter = window.opencounter || function () { (window.opencounter.q = window.opencounter.q || []).push(arguments); };
window.opencounter("track", "signup_completed", { props: { plan: "free" } });
</script>
```

`tracker.track(name, { props, context })` sends one ordinary custom event with explicit scalar props. By default it
adds the same sanitized current-page context as the page view (route template included); `context: false` sends none.
The npm `opencounter/tracker` build includes the helper; the baseline standalone `/tracker.js` deliberately does not.
`data-autocapture` enables all four categories, or opt into them individually as above: outbound links
(`outbound_link_click`), recognized download files (`file_download`), elements explicitly tagged with
`data-oc-event` and optional `data-oc-label`, and uncanceled native-validation-passing form submissions (`form_submission`).
Destinations are normalized to host/path without query, fragment or credentials; tagged values use data attributes
only. Autocapture never reads link or element inner text, form field values, cookies, localStorage or arbitrary DOM
data, a tagged click represents that click instead of also emitting generic outbound/download capture, and a tagged submit control does not duplicate the form's own submission event. Public browser ingest keys
need `"interactions": true` before these ordinary events are accepted.

A template replaces the path in both the URL and route. If the encoded template path would exceed the URL
path limit, the URL is omitted and the view is sent under its route alone, never under the original path.
A thrown hook or invalid template drops the view.

Configure `beforeSend` and consent by queueing calls before the deferred script loads:

```html
<script>
window.opencounter = window.opencounter || function () { (window.opencounter.q = window.opencounter.q || []).push(arguments); };
window.opencounter("init", {
  key: "oc_myapp_…",
  disabled: true,
  beforeSend: function (page) { return page.path.indexOf("/products/") === 0 ? "/products/:id" : undefined; }
});
</script>
<script defer src="https://<worker>/tracker.js"></script>
<script>/* after consent */ window.opencounter.enable(); /* later: disable(), pageview({ props, path, route, force }) */</script>
```

It reads only the current location, the external referrer's origin, the browser language, a coarse viewport width
bucket and the props you supply. It never reads form fields, uses no cookies, localStorage identifiers or
fingerprinting, and strips non-UTM queries, credentials, secrets and fragments before sending. The one use of storage
is opt-in: pages that call `window.opencounter.experiment()` keep the chosen variant per experiment, never an
identifier, in localStorage (see [Experiments](#experiments)). Requests use
`fetch` with `keepalive`, `credentials: "omit"` and `referrerPolicy: "no-referrer"`, and failures are isolated from
navigation. For a self-hosted Worker set `data-endpoint`; allow the script and connection in CSP
(`script-src <worker>; connect-src <worker>`, plus `'self'` where needed).

The npm package offers the same tracker as `opencounter/tracker` and a server page-view helper:

```ts
import { createPageviewTracker } from "opencounter/tracker";
createPageviewTracker({ key: process.env.OPENCOUNTER_KEY!, endpoint: "https://<worker>" });

import { createClient } from "opencounter";
const counter = createClient({ key: process.env.OPENCOUNTER_KEY!, endpoint: "https://<worker>" });
counter.pageview({
  ip: req.ip,
  web: {
    url: "https://shop.example/pricing?utm_source=newsletter&utm_medium=email",
    referrer: req.get("referer"),
    language: req.get("accept-language"),
    viewportWidth: 1366,
    route: "/pricing/:plan",
    userAgent: req.get("user-agent"),
    country: req.get("cf-ipcountry"),
    region: req.get("cf-region-code"),
  },
  props: { variant: "B" },
});
```

From a server pass the original visitor's `ip` and `web` context; the server's own user agent and geography are never
attributed. See [examples/pageviews](examples/pageviews/README.md) for a runnable server example.

**Migration from `props.page`.** Existing `$pv` events with `props: {"page": "pricing"}` keep working and remain
unchanged; no archive or stored event is rewritten. Use `web.url` or `web.route` (or the browser tracker) for the
normalized page dimensions instead. The tracker writes the existing `$pv`/`web` shape; engagement only adds the
optional `web.engagementToken` field to sampled new views. Ingest key `origins` is an additive nullable field (`null`
for older keys, which keep working from any origin); `interactions` defaults false, so existing public browser keys stay pageview-only.

**A/B tests.** Send the variant as a property on the exposure and the conversion event, break both down by it, and
divide conversion visitors by exposure visitors per variant:

```bash
curl "https://<worker>/v1/buckets/myapp/breakdown?name=paywall_viewed&by=prop:variant&range=14d" -H "authorization: Bearer $KEY"
curl "https://<worker>/v1/buckets/myapp/breakdown?name=subscribed&by=prop:variant&range=14d" -H "authorization: Bearer $KEY"
```

The dashboard shows them as the Visitors tile, with its daily trend, and a column in the events table. For 1h and 24h
both count the range itself, from raw events, so they match the event totals beside them; a week or more adds up the
daily counts.

## Active visitors

The dashboard's **Active now** card shows how many people are on the site right now: distinct visitors with at least
one accepted `$pv` in the rolling five-minute window `(asOf - 300 seconds, asOf]`. It counts recent visits, not open
sockets or tabs, and is independent of the historical range picked for the charts. The card refreshes every 20 seconds
while its tab is visible, and is left out where there were no `$pv` events in the range or the last seven days. Click it to show each active visitor's latest page aggregated by normalized `web.route` (falling back to `props.page`) path, with a
bounded Other/Unknown row.

```bash
curl "https://<worker>/v1/buckets/myapp/active?window=5m" -H "authorization: Bearer $KEY"
# {"asOf":"…","windowSeconds":300,"activeVisitors":2,"pageviews":3,
#  "coverage":{"from":"…","to":"…","complete":true},
#  "pages":{"rows":[{"path":"/b","visitors":2}],"otherVisitors":0,"unknownVisitors":0}}
```

- `window` is `30s`, `5m`, `1h` and so on, from 1 second to 1 hour (default `5m`). `name` selects another event to count
  recent product activity (default `$pv`); `identified=1` counts only visitors whose events carried a `distinctId`.
- `activeVisitors` is distinct visitors in the window; `pageviews` is matching events. A visitor with several tabs or
  views counts once as a visitor and every event counts as a view. `pages` lists at most 8 latest paths per visitor;
  visitors on other paths are added to `otherVisitors`, and those without either path to `unknownVisitors`.
  No visitor hashes, IP addresses, `distinctId`s or individual visitors are returned.
- Only live ingest events are counted. Imports are historical and never enter active state; gauges are excluded; other
  event names never enter the default `$pv` count. Do not send background jobs, heartbeats or engagement pings as
  `$pv`; select a product event with `name` instead.
- Out-of-order events cannot move a visitor's latest page or last-seen time backwards; events with a future `ts` stay
  out until `asOf` reaches them; idle visitors expire on reads without needing a new event.
- Anonymous visitors reuse the bucket's daily salted visitor hash. Around UTC midnight, the neighbouring day's hash is
  linked only for this short rolling window (and then removed), so a visitor active across midnight counts once. The
  estimate treats a shared IP or device as one visitor; server events with neither `distinctId` nor `ip` cannot be
  attributed to a visitor (they still count in `pageviews`).
- `coverage` says which part of the window active state covers (`from`, `to`, `complete`). Tracking starts when a
  bucket is first opened on a version with active state; earlier events are not backfilled, so the first window after
  creating or upgrading a bucket can be partial.
- Read keys can call it for their bucket; project, limited and all-scope keys follow the same reach as other reads.
  `overview` includes the same fields except `pages` as a compact `active` object; a project adds up its buckets'
  active counts, so one person seen in two buckets counts twice.
- Compatibility: buckets gain two short-lived local tables (`active_events` and `active_aliases`) when first opened
  after upgrading. Existing stored counts, raw events, keys, archives and API responses keep their formats; the new
  `overview.active` field is additive.

## API keys and embedded charts

API keys belong to one bucket and are read-only by default. A read key can call `names`, `series`, `breakdown` and
`web/report` (from a browser too: CORS is open), and renders charts for an `<iframe>`. It cannot list raw events, read bucket info or manage
keys. Create a key with `"access": "manage"` and it can also change the bucket: stats, marks, retention, keys and
deleting one event's data (see [Key access](#key-access)). The dashboard's Keys tab makes and revokes keys as well.

```bash
curl -X POST https://<worker>/v1/buckets/myapp/keys -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label": "Status page", "origins": ["https://example.com", "https://*.example.com"]}'
# {"id":"key_…","key":"ocr_myapp_…","label":"Status page","origins":[…],…}
```

The key is shown once. `GET /v1/buckets/myapp/keys` lists keys without their secret, `DELETE /v1/buckets/myapp/keys/:id`
revokes one. Up to 100 keys per bucket. `origins` (optional, up to 10) are the sites allowed to frame the chart; leave
it out to allow any site.

```html
<iframe src="https://<worker>/embed/myapp?key=ocr_myapp_…&name=export_run&range=7d&title=Exports"
        width="600" height="240" style="border:0" loading="lazy"></iframe>
```

A key in an embed is visible to anyone who can see the page; it only exposes counts for its bucket. Use a separate
key per site so you can revoke one without the others.

| Parameter | Default | |
| --- | --- | --- |
| `name` | all events | Event name |
| `metric` | `submissionCount` for all events, `lastValue` for a gauge, `total` otherwise | `total`, `submissionCount`, `ok`, `fail`, `successRate`, `valueAvg`, `valueSum`, `lastValue` |
| `range` | `24h` | Or `from` / `to` |
| `interval` | from the range | `5m` … `1d`; by default the smallest that gives at most 200 points |
| `tz` | `+00:00` | UTC offset for labels and boundaries |
| `type` | `line` | `line` or `bar` |
| `theme` | `auto` | `auto` (follows the viewer), `light`, `dark`; `transparent=1` drops the background |
| `title` | event name | Up to 100 characters |
| `color` | blue | 6 hex digits without `#`, e.g. `22c55e` |
| `refresh` | `0` | Reload every N seconds (30 or more) |
| `summary` | `1` | `0` hides the headline number |

The chart is server-rendered SVG with no JavaScript, and it stretches to the iframe's size.

## Projects

A project groups up to 20 buckets, such as one product's web, iOS and API buckets, so they can be read and charted
together. Events stay in their buckets: each query asks every bucket at once and adds the answers up. Success rate and
average value are worked out again from the sums.

```bash
curl -X PUT https://<worker>/v1/projects/shop -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"buckets": ["shop-web", "shop-ios"]}'
curl "https://<worker>/v1/projects/shop/series?name=checkout&range=7d&interval=1d&by=bucket" \
  -H "authorization: Bearer $ADMIN_TOKEN"
```

`/v1/projects/:project/names`, `/series`, `/overview`, `/breakdown`, `/web/report` and `/props` take the same parameters as the bucket endpoints;
`series?by=bucket` adds each bucket's own points, and `buckets=shop-web,shop-ios` reads only some of the project's
buckets. Optional series metrics merge across buckets: submission counts add up, `valueMin`/`valueMax` take the
smallest minimum and largest maximum, and `valueAvg` is recomputed from the summed `valueSum` and `valueCount`. A merged gauge
series also carries `lastValueContributors`: each bucket whose latest reading is part of `summary.lastValue`, with `bucket`,
`lastValue`, freshness `state` and `lastSeenAt`; a bucket that never recorded the gauge is absent. Every bucket is in exactly one project: `PUT /v1/buckets/shop-api?project=shop` creates a bucket in a project
(made if missing; without `project` the bucket gets a project of its own name). Every bucket must exist when the project
is saved, a bucket listed in a project moves out of its old one, and a project that still has buckets cannot be
deleted. The dashboard picks a project, shows all its buckets or the ones you pick, and creates projects and buckets. `POST /v1/projects/shop/keys` issues a read-only project key (`ocp_shop_…`) that
works like an API key, and `/embed/p/shop?key=ocp_shop_…` charts the project with the same parameters as bucket embeds.

A project can be made public: `PUT /v1/projects/shop/public` with `{"public": true}` (or the switch on its dashboard)
opens a read-only dashboard at `/p/shop` to anyone, and lets its `names`, `series`, `breakdown?by=reason` and `marks` endpoints
answer without a token. Raw events, property breakdowns, keys and settings stay behind a token. `{"public": false}` closes it again.

## Marks

A mark pins a note to a point in time, such as a release, a config change or a campaign, so a change in the counts can
be traced to what was done. The dashboard lists marks next to the counts, and the MCP tool `list_marks` gives them to an
agent. A bucket's unrestricted ingest key can add marks to it, so a deploy script needs only that key:

```bash
curl -X POST https://<worker>/v1/buckets/myapp/marks -H "authorization: Bearer oc_myapp_…" \
  -d '{"title": "Shipped v2 onboarding", "name": "signup", "url": "https://github.com/acme/app/pull/42"}'
```

`title` is required; `at` (ms or ISO 8601, default now), `note`, `name` (the event it is about; leave out for
everything), `url` and `idempotencyKey` are optional. `idempotencyKey` is 1 to 200 visible ASCII characters without
spaces and makes retries safe: posting the same key again in the same bucket or project with the same fields returns
the existing mark with `200` and adds nothing, while reusing it with different fields answers `409 mark_conflict`.
The key is scoped to its bucket or project, and deleting a mark frees its key; marks without one work as before.
`GET /v1/buckets/:b/marks` lists them oldest first (`range` or `from`/`to`, default 90 days; `name`; `limit`) with the
admin token or an API key, together with the marks of every project that holds the bucket, each with the `project` it
is pinned to; and `DELETE /v1/buckets/:b/marks/:id` removes one with the admin token. Projects have the same endpoints
under `/v1/projects/:project/marks`; adding one needs the admin token or a project manage key, and listing returns the
project's own marks plus those of its buckets, each with the `bucket` it is kept in. Up to 5000 marks per bucket or
project; retention never removes them. Older marks read with `idempotencyKey: null`; the nullable column and its
partial unique index are added automatically when storage opens.

For a complete deployment path, [examples/vibeploy](examples/vibeploy/README.md) is a runnable adapter that turns a
successful Vibeploy deployment into a mark using a narrow bucket ingest key or project manage key, with explicit
application-to-target mapping, completion-time placement and retry deduplication.

## Stats

A stat is a number pinned above a bucket's chart. A metric stat aggregates an event of one name in the range on screen,
optionally only those whose properties match and only those that succeeded or failed, under a label you pick. `metric` is
`total` (the sum of increments, one for an ordinary event; the default), `valueSum`, `valueAvg`, `lastValue` (gauges only), `successRate`, `ok` or `fail`.
Values use the Series API's units and semantics: `successRate` is `ok / (ok + fail)` from 0 to 1, and a missing value
(empty denominator, no values, or no gauge reading) is `null`, not zero. Metrics other than `total` need `status: "all"`,
and `lastValue` is only for gauges; incompatible combinations answer `400 invalid_stat`.

A formula stat instead derives its number from other pinned stats of the same bucket. Its `formula` references them by
their stable ids (shown as `st_…` in API responses; labels may be renamed without breaking the formula) and may use
numeric constants, parentheses, `+`, `-`, `*`, `/` and `seconds`, the duration of the selected range or trend point in
seconds. Expressions are parsed into a bounded tree (at most 500 characters, 80 nodes, 16 levels and 12 distinct inputs)
and never executed as code. Missing inputs, references outside the bucket and direct or indirect cycles are rejected with
`400 invalid_stat`. A formula stat takes no `name`, `where`, `status` or `metric` of its own; its response `metric` is
`"formula"`, with `formula`, the distinct `inputs` in first-use order, and an optional display `unit` of up to 20
characters. The unit is only written next to the number — no conversion is implied, so write `100 * …` yourself for a
percent. The dashboard formula editor inserts inputs by label, previews the expression over the range on screen and
shows validation and unavailable-result feedback. On the dashboard,
**Add stat** opens the form, and right-clicking an event, a value in its breakdown or a step of the breakdown's path
offers **Add to stats**, which fills the form in. A
project's view shows the stats of the buckets on screen, each marked with its bucket, and edits them there. The panel's order menu
sorts its cards by name or displayed value, ascending or descending, or returns them to their custom order; the browser remembers the
choice for each project. In custom order, open a stat and use its keyboard-accessible Move left and Move right buttons. Cards without a
reading sort after numbered cards in either direction. Each stat draws a small trend line of its metric across the range under the number.
The panel's compare menu measures each stat against a baseline: the previous equal period, the same elapsed window yesterday or last
week, or the average of the seven matching daily windows, in the browser's own time zone so partial days line up at the same wall-clock
time. The card then shows the signed difference, with the relative change behind it for counts and sums; rates move in percentage
points and never show a relative percentage, because one ratio divided by another reads as something it is not. The arrow and color say
whether the movement is the one the stat calls better (its `direction`); the current value and each baseline are counted over exactly
the same length and boundaries, with raw events covering partial rollup slots, so steady traffic shows no false change. A stat whose
history cannot represent either window exactly shows partial history rather than a comparison partial data would fake, and one with
nothing counted in the baseline shows no baseline.

The dashboard updates its stat cards live: unfiltered counts, outcomes, value sums and formulas built from them add a pushed
count at once, while filtered stats, ratios, averages, latest gauge readings and formulas that need them fetch the stats again
at most every 30 seconds. Whenever the selected range window moves forward by a point, the panel fetches the stats again with its
hidden-tab hold, so values, trends, comparisons and formulas drop events that have left the range even when no new events arrive.
A hidden tab does not poll and catches up when shown again, and a refresh keeps open stat, chart and formula forms open.

```bash
curl -X POST https://<worker>/v1/buckets/myapp/stats -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label": "Webshare failures", "name": "fetch", "where": {"provider": "webshare"}, "status": "fail"}'
curl -X POST https://<worker>/v1/buckets/myapp/stats -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label": "Average export size", "name": "export", "metric": "valueAvg"}'
# With stat ids st_inserted, st_updated, st_ok, st_attempts, st_completed and st_backlog:
curl -X POST https://<worker>/v1/buckets/myapp/stats -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label": "Success percent", "formula": "100 * st_ok / st_attempts", "unit": "%", "direction": "higher"}'
```

Useful formulas include `st_inserted + st_updated`, `100 * st_successes / st_attempts`,
`st_completed / seconds` (completions per second over the range), and `st_backlog * seconds / st_completed`
(estimated drain seconds if no new work arrives; keep that assumption with the card, for example in its label). A formula
headline evaluates the input aggregates for the whole selected range, so a ratio is the ratio of totals rather than the mean
of the trend-point ratios. Each trend point evaluates the aligned input points with that point's own `seconds`. Division by
zero, a missing input or an input without a value makes that headline or point explicitly unavailable: the value is `null`,
`unavailable` says `division_by_zero`, `missing_input`, `input_unavailable`, `invalid_formula`, `cycle`, `non_finite`,
`raw_scan_limit_exceeded` or `raw_scan_budget_exceeded`, `unavailableInput` names the input when there is one, and
`pointUnavailable` is parallel to `trend`. A filtered input whose raw
events do not reach back over the whole range (or trend point, or comparison window) is `input_unavailable` too, with `since`
saying when they start. A filter covered exactly by its [chosen property rollup](#chosen-property-rollups) is not raw-limited.
Otherwise the filtered stat still shows its partial count, but a formula would set it against inputs and `seconds`
of the full span. A latest gauge reading is used whenever there is one. A real zero input or result remains zero. The dashboard
writes formula results between -1 and 1 with three significant digits, so a small rate does not read as zero. `PATCH` can change
a formula and clear `unit` with `null`; deleting a referenced stat turns dependents into `missing_input` rather than breaking their stored definitions.

For a metric stat, `label` (1 to 60 characters) and `name` are required; for a formula stat, `label` and `formula` are.
`where` matches up to 3 properties exactly, by JSON value, so
`8080` and `"8080"` differ. `status` is `all` (the default), `ok` or `fail`; only `total` accepts `ok` or `fail`.
`metric` defaults to `total`; requests from before it existed keep their increment-total semantics, and stats stored without it load as
`total`. `direction` is `higher`, `lower` or `neutral` — which movement a comparison calls better — and is inferred from the
metric and outcome when omitted (failures better falling, successes better rising, everything else neutral); stats stored before
it existed are backfilled the same way when the `direction` column is added, a one-time upgrade of the bucket's database. Formula
source and units are nullable columns added in the same idempotent fashion; existing metric stats are unchanged and older clients
simply do not create formulas. `GET /v1/buckets/:b/stats` (`range` or
`from`/`to`, default 24 hours) returns each stat with its `metric`, `value` and `trend` (the same metric in about 24 equal
steps of `trendStep` ms from `from` on), with the admin token or an API key. The `value` counts the exact `[from, to)` range: partial
rollup slots at the ends are read from raw events where they exist, with whole stored slots in between, and it falls back to aligned
rollup slots when those raw events are not kept. The trend uses the aligned steps from `from`.
`compare` (`previous`, `yesterday`, `lastWeek` or `weekAverage`, default `off`) adds a `comparison` to each stat: the same metric,
filters and status counted over the baseline window or windows, or the same formula evaluated from them, batched across all stats. `yesterday` and `lastWeek` are the same
elapsed window one or seven calendar days before in `timeZone` (an IANA zone such as `Europe/Berlin`, default `UTC`), so a partial
today compares with the same part of the earlier day and daylight-saving shifts move with the wall clock; `previous` is the equal
period just before `from`; `weekAverage` averages the seven matching daily windows. The current value and every baseline window are
counted over the same length with raw events for partial rollup slots where they exist and whole slots in between, so a steady stream
compares as unchanged and `previous` never counts an event in both windows. The comparison carries the `baseline`, the signed
`difference`, the `relative` change as a ratio for counts and sums (`unit` `percent`) or the percentage-point difference for
successRate (`unit` `percentage-points`, relative always `null` there), `favorable` (`null` for neutral or unmoved stats),
`incomplete` when retention or rollup resolution cannot cover the current or every baseline window exactly — including when only a
coarser tier whose slots do not line up with the window's ends covers a baseline, or when a formula's input cannot be counted — and
the `windows` it read. An incomplete window has value `null` and `complete` false; when a baseline raw scan is refused,
`comparison.scanError` carries the scan code and a message suggesting a shorter range, with no baseline derived. Partial history that truncates a window, or a
window with nothing counted for a ratio, makes the baseline `null` rather than misleading; a zero baseline is a real zero
and only suppresses the relative percentage. `GET /v1/projects/:p/stats` takes the same parameters. A share link's stats never carry a
comparison, because the baseline would read before the shared range. Ratios combine numerators and denominators,
so `successRate` is computed from the summed `ok` and `fail` counts and `valueAvg` from the summed values and sample
counts; missing values are `null`, distinct from zero, and a raw-backed `where` stat's steps before raw events start are also
`null`. The project endpoint lists the stats of each of the project's buckets, marked with their bucket, and the MCP tool
`list_stats` reads them. A stat without
`where` counts from the stored totals, so any range. One with one exact property filter uses its configured property
rollup over whole slots, with raw events only for incomplete edge slots; other `where` stats count raw events. When a
stat still depends on raw events it starts no earlier than they are kept, and its `since` says from when when that is
later than `from`. If that filtered scan crosses the row
limit or the request budget, the stat's value and trend are null, `unavailable` is the scan code and `scanError` carries
`code` and a message suggesting a shorter range; other stats in the same response still load. With the admin token,
`PATCH /v1/buckets/:b/stats/:id` changes some fields, `PUT /v1/buckets/:b/stats/order` with `{"ids": [...]}` sets
the order, and `DELETE /v1/buckets/:b/stats/:id` removes one. Up to 24 stats per bucket.

## Alerts

Alerts watch one event of a bucket and evaluate on that bucket's alarm, including when no new requests reach it. A
rule stores a `label`, event `name`, `condition`, optional `metric`, `threshold`, `window`, `minSamples`,
`consecutiveViolations`, `cooldown`, property filter `where`, outcome filter `status` and up to 10 selected alert
destinations in `destinationIds`. A bucket keeps up to 50 rules and 20 destinations; readers inspect sanitized rule
state and transition/incident history, while CRUD, pause/resume and preview need a manage key. Destination setup,
tests and even redacted destination status are manager-only.

| `condition` | Violates when | `metric` / threshold |
| --- | --- | --- |
| `noData` | No sample for the event in the trailing `window`; silence starts at the later of the last sample and the rule's baseline | fixed `total` / `null`; observed is age in ms |
| `staleGauge` | The event's freshness monitor is `stale` (`never_seen` and `unmonitored` cannot decide) | fixed `lastValue` / `null`; observed is staleness age in ms, threshold expected interval plus grace |
| `above`, `below` | The metric is strictly above or strictly below `threshold` | any metric; a true zero reading is zero, not missing |
| `drop` | The percentage drop versus the previous equal window is at least `threshold` (greater than 0, at most 100) | any metric; a zero/non-positive baseline cannot decide |
| `lowSuccessRate` | `successRate` is strictly below `threshold` (0–1) | fixed `successRate` |

Metrics and their value semantics match [Stats](#stats): `total`, `valueSum`, `valueAvg`, `lastValue` (gauges),
`successRate`, `ok`, `fail`. Only `total` accepts a `status` of `ok` or `fail`; others need `status: "all"`.
A `noData` rule stores a `silenceFrom` baseline: it starts at creation, and is reset when the event name or condition
changes or when the watched event's data is deleted. Editing only the label, destinations, window or other fields keeps
it. When the event name or condition changes or the watched event's data is deleted, an open incident recovers on the
next evaluation while the new window has not elapsed, and a fresh incident can open after a full window. Pausing and
resuming does not reset the baseline: the silence clock keeps running while paused, so a rule already silent past its
window may fire on the first check after resume.
A preview of a `noData` draft measures from the last sample, so it shows how long the event has been silent now; the saved
rule still waits a full window from its baseline.
A rule with one exact property filter `where` can use its configured property rollup over whole slots and raw events
at incomplete edges; any other filtered rule counts raw events. If its trailing `window` (or a `drop` rule's previous equal
window) cannot be counted exactly under the current retention or an earlier purge, the evaluation is
`unavailable` with reason `incomplete_data` and leaves state, streak and any incident unchanged. If the bounded raw
scan refuses the window, the reason is `raw_scan_limit_exceeded` or `raw_scan_budget_exceeded` instead; that refusal likewise neither fires nor recovers
a rule. A raw-backed window exactly as long as raw retention counts as covered; raw retention `0` never covers a raw-backed
filtered window, but does not by itself disable one fully represented by a property rollup.
`minSamples` defaults to 0 and counts outcomes for `successRate`, values for value metrics and submissions for the
others. Rollup rows written before accepted-entry counting, or only partly covered since (see the `coverage` notes for
`series` under [Query](#query)), use `total` as the sample-count estimate; `total` is the sum of increments and can
differ from the number of submissions for typed counters with explicit amounts. Fully recorded rows use their submission
count. Too few samples, a missing reading or an evaluation error never resolves an open incident.
`consecutiveViolations` defaults to 1: higher values emit `pending` before `firing`, and a pending streak that clears
emits `healthy` without opening an incident. `cooldown` defaults to 0 and suppresses new incidents after a recovery.
`window` and `cooldown` accept compact durations such as `15m`, `1h` or `7d`.

Numeric conditions count the exact trailing window ending at evaluation time. Without `where`, partial slots at each
end are counted from raw events and whole slots between them from stored rollups. For rules without `where`, when raw
events do not reach the window's ends (raw retention `0`, or older than raw retention), evaluation uses adjacent,
non-overlapping aligned windows of equal whole-slot length ending at the last completed slot boundary, rounded down to
whole slots, and reports those bounds in `from`/`to` and in transition windows. A window shorter than one rollup slot
cannot be evaluated from rollups alone and answers `unavailable` with reason `window_too_short`. For `drop`, the
previous equal window ends where the current one starts, so the two never share events.

```bash
# No samples for 15m (silence starts at creation, a name/condition change or event-data deletion)
curl -X POST https://<worker>/v1/buckets/myapp/alerts -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label":"Silent workers","name":"worker_heartbeat","condition":"noData","window":"15m"}'
# Ready IPs gauge below 10
curl -X POST https://<worker>/v1/buckets/myapp/alerts -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label":"Low ready IPs","name":"ready_ips","condition":"below","metric":"lastValue","threshold":10,"window":"5m"}'
# Success below 20% over 30m with at least 50 outcomes, firing after two consecutive violations and a 10m cooldown
curl -X POST https://<worker>/v1/buckets/myapp/alerts -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label":"Low checkout success","name":"checkout","condition":"lowSuccessRate","threshold":0.2,"window":"30m","minSamples":50,"consecutiveViolations":2,"cooldown":"10m"}'
```

Rules persist `healthy`, `pending`, `firing` and `recovered` states with a stable incident ID. Each transition has a
stable event ID, timestamp, sanitized rule snapshot, observed value, threshold, sample count and a relative dashboard
link (for example `/dashboard#b/myapp/alerts?rule=al_…`), plus the UTC evaluation window. One incident emits one firing transition and at most one
recovery transition; repeated evaluations, duplicate alarms and restarts never emit duplicates. History keeps the newest 5000 transitions and 2000 recovered
incidents per bucket.

```bash
# Preview evaluates a draft with the same evaluator without storing it
curl -X POST https://<worker>/v1/buckets/myapp/alerts/preview -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label":"Low ready IPs","name":"ready_ips","condition":"below","metric":"lastValue","threshold":10,"window":"5m"}'
# Read rules and history with any key that reaches the bucket
curl https://<worker>/v1/buckets/myapp/alerts -H "authorization: Bearer $API_KEY"
curl "https://<worker>/v1/buckets/myapp/alerts/transitions?ruleId=al_…&limit=50" -H "authorization: Bearer $API_KEY"
curl "https://<worker>/v1/buckets/myapp/alerts/incidents?status=recovered" -H "authorization: Bearer $API_KEY"
# Pause, resume, edit and delete need a manage key
curl -X POST https://<worker>/v1/buckets/myapp/alerts/al_…/pause -H "authorization: Bearer $MANAGE_KEY"
curl -X PATCH https://<worker>/v1/buckets/myapp/alerts/al_… -H "authorization: Bearer $MANAGE_KEY" \
  -d '{"window":"10m","consecutiveViolations":2}'
curl -X DELETE https://<worker>/v1/buckets/myapp/alerts/al_… -H "authorization: Bearer $MANAGE_KEY"
```

### Alert destinations and delivery

A destination is a public HTTPS webhook, Telegram chat, Slack incoming webhook or email recipient. Webhook endpoints must use HTTPS without credentials in
the URL; loopback, private, link-local, local and single-label internal hostnames are rejected, and redirects are
never followed. Slack accepts only the exact incoming-webhook path on `hooks.slack.com` or `hooks.slack-gov.com`; the webhook URL is its credential and is write-only. Email recipients are validated as a single address. Creating one also requires the deployment's `EMAIL` binding and a syntactically valid `ALERTS_EMAIL_FROM` sender; without either, the dashboard offers the kind only as `Email (not configured)` and the API answers `503 email_not_configured`. Existing email destinations remain visible, editable and deletable while email is unavailable. Create, test and inspect redacted status with a manage key:

```bash
# Generic signed webhook; the secret is write-only and never appears in responses
curl -X POST https://<worker>/v1/buckets/myapp/alerts/destinations -H "authorization: Bearer $MANAGE_KEY" \
  -d '{"kind":"webhook","label":"Operations","url":"https://hooks.example.com/opencounter","secret":"use-a-long-random-secret"}'
# Telegram; chatId can be a numeric chat id or @channel username
curl -X POST https://<worker>/v1/buckets/myapp/alerts/destinations -H "authorization: Bearer $MANAGE_KEY" \
  -d '{"kind":"telegram","label":"Operations Telegram","botToken":"123456:…","chatId":"-1001234567890"}'
# Slack incoming webhook; the URL is write-only and never appears in responses
curl -X POST https://<worker>/v1/buckets/myapp/alerts/destinations -H "authorization: Bearer $MANAGE_KEY" \
  -d '{"kind":"slack","label":"Operations Slack","url":"https://hooks.slack.com/services/T…/B…/…"}'
# Email recipient; requires the optional EMAIL binding and ALERTS_EMAIL_FROM sender described in Deploy
curl -X POST https://<worker>/v1/buckets/myapp/alerts/destinations -H "authorization: Bearer $MANAGE_KEY" \
  -d '{"kind":"email","label":"Operations email","email":"ops@example.com"}'

DESTINATION_ID=ad_0123456789abcdef
curl -X POST "https://<worker>/v1/buckets/myapp/alerts/destinations/$DESTINATION_ID/test" -H "authorization: Bearer $MANAGE_KEY"
curl https://<worker>/v1/buckets/myapp/alerts/destinations -H "authorization: Bearer $MANAGE_KEY"

# Select the destination on a rule (create or patch)
curl -X PATCH https://<worker>/v1/buckets/myapp/alerts/al_… -H "authorization: Bearer $MANAGE_KEY" \
  -d "{\"destinationIds\":[\"$DESTINATION_ID\"]}"
```

The destination list includes the boolean `emailAvailable` (never the sender address). Destination responses show only a redacted target (the webhook or Slack origin, the end of the Telegram chat id, or a masked email address), status,
last success, a sanitized failure code and last delivery ID. Secrets are sealed with `ALERTS_SECRET_KEY` when set,
otherwise `ADMIN_TOKEN`; Slack's complete webhook URL is stored only in that sealed form. Read-only keys cannot list destinations or send tests. A bucket sends at most 10 tests per
minute, then answers `429 rate_limited` with `retry-after`.

After introducing `ALERTS_SECRET_KEY`, secrets sealed with the admin token stay readable for as long as `ADMIN_TOKEN`
is unchanged. A bucket reseals all of its destinations with the new key when it delivers with an old secret or sends a
test. **Before rotating `ADMIN_TOKEN`, send one test in every bucket that has destinations**; it reseals even if the
test notification itself fails. Without `ALERTS_SECRET_KEY`, rotating `ADMIN_TOKEN` makes the secrets unreadable until
they are entered again, and so does changing `ALERTS_SECRET_KEY` itself.

Keep Workers Traces disabled for alert delivery, as this repository's default configuration does: automatic fetch
spans can record outbound URLs, including webhook query strings, Slack webhook secret paths and Telegram's required bot-token path.

Webhook payloads contain `project`, `bucket`, the sanitized `rule` snapshot, `observedValue`, `threshold`,
`sampleCount`, UTC `window`, `incidentId`, `incidentStartedAt`, `transition`, `eventId`, a stable `deliveryId` and `dashboardLink`.
Webhook requests carry `x-opencounter-timestamp` and `x-opencounter-signature` as
`t=<unix seconds>,v1=<hex HMAC-SHA256>`; the signed string is `<timestamp>.<raw request body>`. Receivers should use
the timestamp for replay tolerance and deduplicate retried attempts by `deliveryId`. Telegram messages carry the same
details in escaped HTML. Slack and email messages are compact firing/recovery notifications with the state, observed value, expected range, incident duration, UTC window and authenticated dashboard link. Slack user-controlled text is mrkdwn-escaped so `<!channel>` and `<@user>` cannot become mentions; email is sent as both HTML and text, with HTML escaped and control characters removed from the subject so recipients and subjects cannot inject headers.

Firing and recovery notifications are queued atomically with their incident transitions, keyed by transition and
destination, so restarts and duplicate alarms do not create another logical notification. A bucket sends to up to 5
destinations at once, and to each destination one notification at a time, oldest due first; one waiting for a retry
does not hold back later ones. Attempts time out after 10 seconds, retry 408/429/5xx/network failures with exponential
backoff, or after `Retry-After` when that is longer (at most 24 hours), keep the same delivery ID, and stop after 8
attempts; the queue is bounded to 500 rows per bucket. Redirects and invalid credentials are terminal.
When recovery is queued, pending firing retries for that incident are cancelled so obsolete firing notifications do
not arrive after it. Recovery goes to the destinations selected on the rule when it recovers: one removed during an
incident gets no recovery, and one added gets a recovery without the firing. Rule cooldown still controls whether
another incident can open. Set `PUBLIC_BASE_URL` to the deployment's public origin for reproducible absolute dashboard
links; without it the origin seen on alert management requests is used, with a relative link as fallback.

The bucket alarm runs archive/retention work on every wake and also wakes for the earliest alert or delivery deadline,
so idle buckets detect silence and stale gauges. Alert evaluations and delivery batches are bounded per alarm; excess
work continues on later wakes. The dashboard **Alerts** tab has destination setup and tests, per-rule destination
selection, the rule editor, preview, pause/resume, history and delete. Storage is additive: opening an existing bucket
creates or upgrades `alerts`, `alert_transitions`, `alert_incidents`, `alert_destinations` and `alert_deliveries`
automatically; existing rules start with no destinations and with their creation time as their silence baseline,
transitions written before incident-start tracking have `incidentStartedAt: null`, and existing clients, counts, marks, stats, monitors and
scoped access are unchanged. A runnable curl walkthrough lives in [examples/alerts](examples/alerts/README.md).

## Charts

A saved chart draws several series on one aligned timeline in the dashboard: counters or gauges next to each other on
a left and right axis of their own units, filtered by properties and outcome, optionally broken down by a property,
as lines or stacked bars. **Add chart** opens the editor on a bucket's view; each series is an event, a metric
(`total`, `ok`, `fail`, `successRate`, `valueAvg`, `valueSum` or `lastValue` for gauges), optional property filters
and outcome, a label, color and axis, and an optional `groupBy` property that breaks the series into its top values,
leaving smaller ones out and marked as truncated. Bars stack per axis, so the series on one axis must share a unit. All
series share the range, timezone and resolution on screen, gaps in a reading stay gaps, and the charts refresh as live
counts arrive. Readers can inspect a chart, toggle its series and change the range; saving, editing and deleting need
a manage key. Up to 8 charts of up to 8 series per bucket.

```bash
curl -X POST https://<worker>/v1/buckets/myapp/charts -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"title": "Webshare operations", "kind": "bar", "series": [
    {"name": "ready_ips", "metric": "lastValue", "label": "Ready IPs", "axis": "left"},
    {"name": "fetch", "metric": "fail", "where": {"provider": "webshare"}, "label": "Failed fetches", "axis": "right"}]}'
```

`PUT /v1/buckets/:b/charts/:id` replaces a chart whole and `DELETE` removes it. `GET /v1/buckets/:b/charts` lists them
with the caller's `access`. `POST /v1/buckets/:b/charts/data` draws up to 8 charts in one request, saved ones by
`ids` or unsaved ones in the create shape under `charts`, so clients batch a dashboard's refresh into one call. A
series with one exact property filter or a breakdown can read its configured property rollup over whole slots, with raw
events filling incomplete edge slots; such a series reports `source` `rollup` or `mixed`. Other filtered series read raw
events, so they start no earlier than raw events are kept and say so in `limitedFrom`; one without filters reads the stored
counts, whose `countsFrom` says from when they are complete. If a raw-backed
scan crosses the row limit or the batch budget, that chart's data has an `error` object with the stable code and a message
suggesting a shorter range, and no partial series; the other charts in the response still draw.

## Key access

API keys (`ocr_…`), project keys (`ocp_…`) and all-scope keys (`ocg_…`) each have an `access` of `read` (the default) or
`manage`:

- a **bucket** manage key changes its bucket: stats, marks, alerts, property rollups, retention, keys, the ingest key, deleting one event's
  data, and deleting the bucket;
- a **project** manage key changes the project's marks, retention, keys and public switch, and the stats, marks,
  alerts, property rollups, retention, keys and single-event deletion of its buckets, but does not create, delete or regroup them;
- an **all-scope** key reaches every bucket and project, including ones created later. With `manage` it can do on them
  what the admin token can, including creating buckets and projects and setting the global retention;
- an all-scope key made with `projects` and/or `buckets` reaches only those. A listed project's buckets are resolved on
  every request, so a bucket added to that project later is covered. With `manage` it changes what it reaches like a
  project manage key does; it cannot create, delete or regroup buckets and projects or read the global retention.

Only the admin token creates all-scope keys:

```bash
curl -X POST https://<worker>/v1/keys -H "authorization: Bearer $ADMIN_TOKEN" -d '{"label": "Agent", "access": "manage"}'
# {"id":"key_…","key":"ocg_…","access":"manage","scope":null,…}
curl -X POST https://<worker>/v1/keys -H "authorization: Bearer $ADMIN_TOKEN" -d '{"label": "Shop", "projects": ["shop"], "buckets": ["blog"]}'
# {"id":"key_…","key":"ocg_…","scope":{"projects":["shop"],"buckets":["blog"]},…}
```

Each list holds up to 100 existing names; at least one name is needed when either is given.

`GET /v1/keys` lists them and `DELETE /v1/keys/:id` revokes one, up to 100. These are the keys the dashboard's Keys page
makes. Read keys take `origins` like API keys and embed charts of the buckets they reach, and of a project when they reach
every bucket in it; manage keys do not take `origins` and cannot embed charts.

## MCP

`POST /mcp` is a Model Context Protocol server, so an agent can read your product's numbers and decide what to work on
next, and, with a manage key, keep stats, marks and settings up to date.

**OAuth.** Add the URL alone and the client signs in. It finds the authorization server from the `401` on `/mcp`,
registers itself and opens a page here. Paste a key to grant what it reaches, or the admin token to pick, as on the
Keys page: all projects, or any mix of projects and buckets. A picked project covers buckets added to it while that
project lives. A grant to a picked bucket or project ends when that resource is deleted; making another with the same
name does not restore it. When none of the picked resources remain, the client must connect again, and covering a
replacement takes new consent. Tokens issued before grants carried these identities cannot be verified and stop working,
so those clients must connect again too. Picking all projects instead covers everything in the account, including
resources made later. A browser signed in to the dashboard can continue as admin with one click.
The `manage` scope is granted only when the client asks for it and the key is a manage key, or the admin picks it.
The client gets a one-hour access token and a 30-day refresh token, never the key itself.

```json
{
  "mcpServers": {
    "opencounter": { "type": "http", "url": "https://<worker>/mcp" }
  }
}
```

Access granted with a key ends when the key is deleted; changing `ADMIN_TOKEN` ends every OAuth grant.

**A key.** Clients without OAuth send a key instead: an API key (`ocr_…`) for one bucket, a project key (`ocp_…`) for a
project, or an all-scope key (`ocg_…`) for everything.

```json
{
  "mcpServers": {
    "opencounter": {
      "type": "http",
      "url": "https://<worker>/mcp",
      "headers": { "Authorization": "Bearer ocp_shop_…" }
    }
  }
}
```

Tools: `list_events`, `query_series`, `success_rate`, `breakdown` (with `where` to drill into property values, visitors per value, and `source: "archive"`),
`web_report`, `list_properties`, `list_stats`, `list_marks`, `compare_ranges` and `estimate_queue_completion`, plus `find_stale_metrics` (monitored events that
stopped reporting or never reported, paged), `compare_periods` (one event's metric against a baseline window, with
both windows, deltas, units, coverage and caveats), `detect_anomalies`, `get_metric_correlations` and
`compare_before_after_deploy` (structured evidence with explicit uncertainty), plus `list_buckets` and `list_projects` for an
all-scope key. A manage key also gets `create_stat`, `update_stat`, `delete_stat`, `reorder_stats`, `add_mark`,
`delete_mark`, `get_retention`, `set_retention` and `set_public`, and with an all-scope key `create_bucket`,
`create_project` and `update_project`. Deleting buckets or projects, rotating ingest keys and managing keys are not MCP
tools. Each tool goes through the key's own endpoints, so it can do no more than the key.

**Queue forecasts.** `estimate_queue_completion` answers questions such as "When will the WHOIS backlog clear?" from a
`backlog` gauge, a `completion` counter and an optional `arrival` counter, with an optional `lookback` (default `1h`, at
most `30d`, alias `range`). It reads only those event series over one aligned window (at most three event series reads,
plus up to two daily activity lookups when a rate window starts quiet; no raw events and no writes) and returns
`backlog`, `completionRate`, `arrivalRate`, `netDrainRate` (units per second), `estimatedRemainingSeconds`, a UTC
`completionAt`, `assumptions`, `units` and `coverage`. It uses the latest fresh backlog reading: a fresh zero is
complete rather than missing, while a stale backlog or insufficient history answers `status: "unavailable"`. Rates
average the time their indivisible aggregate slots actually sum: the first slot overlapping the lookback is counted
whole, so the rate window starts at that slot's start, or later at the series's `countsFrom` retention boundary or the
first known activity of each counter, and completion and arrival use their common window. Quiet time after the first
activity stays in the average; time before it is missing unless an earlier daily activity check (up to 400 days back)
proves the event was already active. A forecast needs at least one
returned series interval of covered history (or the whole lookback when shorter), so a new metric with less history is
unavailable. In a project, every bucket whose reading is part of the backlog sum is judged with the same freshness
rules as a single bucket; any stale contributor makes the forecast unavailable, while a bucket that never recorded the
gauge contributes nothing. Buckets with different coverage are measured only over their common covered window and
marked partial. Without an arrival counter the forecast assumes no new work arrives (`arrivalRate: null`); when
arrivals meet or exceed completions it answers `status: "non_draining"` with no completion time. `coverage` reports
the actual rate window as `from`, `to` and `seconds` versus `requestedSeconds`; because the first overlapping slot is
measured whole, `seconds` can be up to one series interval longer than the lookback while coverage is still complete.
Coverage is `complete: false` and `partial: true` when retention, missing early history or a truncated series leaves
part of the requested lookback uncovered. It also reports each series's own window, `seconds`, `countsFrom`, resolution
and freshness.

For `completion` and `arrival`, `completionMetric` and `arrivalMetric` choose the numeric sum read from the series:
`total` (default) sums explicit counter increments (`"type": "counter"`, such as the SDK's `counter.increment`; an
ordinary event counts once), while `valueSum` sums numeric `value` samples from legacy sample-style events. A producer
that used `counter.track(name, { value: amount })` for command volume should pass `"valueSum"`, or switch to
`counter.increment(name, amount)` so its amounts are recorded in `total`.

```json
{
  "name": "estimate_queue_completion",
  "arguments": { "backlog": "whois_pending", "completion": "whois_completed", "arrival": "whois_arrived", "lookback": "1h" }
}
```

**Evidence and uncertainty.** Three read-only tools use only the series, chart, comparison and mark reads the key may already call;
filtered chart series can read raw events and configured property rollups inside that authorization, and no tool bypasses the key's scope. Their answers are structured JSON: actual UTC windows, metric units, resolutions,
sample counts, coverage and explicit limits are part of the evidence, and output lists have documented deterministic order.

`detect_anomalies` inspects only completed slots of one event metric. A slot is compared with slots at the same UTC time of day in
the preceding `history` window (default `7d`, at most `30d`); the current `range` defaults to `24h` and is at most `7d`. The baseline is
the matched samples' median and their median absolute deviation (MAD), with robust z-score `0.6745 * (value - median) / MAD`.
When the MAD is zero but the samples still vary, the score is `(value - median) / (1.253314 * mean absolute deviation)` instead; each
baseline names its `scale`. `minHistory` (default 3, 2 to 30) is the minimum number of usable matched samples. `zThreshold` defaults to 3.5 and
`minAbsoluteChange` defaults to 0 in the metric's unit, so tiny movements can be suppressed explicitly. Empty counter slots are real
zero samples while aggregate coverage reaches them, but missing points, null rates or averages, slots in which a gauge reported nothing (its earlier reading is not carried over) and slots
before `countsFrom` are excluded and explained. Slots before the event's first known activity are missing too, not zero. When the window
starts quiet, one more daily read looks for activity up to 400 days earlier; only if it finds some are the quiet slots real zeros.
`activity` reports this check. An event quiet for longer than that, or active earlier only on the day the window starts, is treated as new.
An event with no activity at all answers `unavailable` with `no_recorded_activity`. Only when all matched samples are equal is
`zeroVariance` true: no finite z-score exists, and a nonzero change meeting the absolute threshold is flagged with that explanation.
Differences that are only floating-point noise count as equal.
The open current slot and a partial first slot are never treated as complete. By default `points` holds only
anomalous and unavailable slots, with normal ones counted in `summary`; `includeNormal: true` returns them too. At most 100 points are
returned, anomalies before unavailable before normal slots and the newest of each; `truncated` and `omitted` say what was left out. Rows are
ascending by start.

`get_metric_correlations` aligns 2 to 5 explicitly selected series at one interval and resolution. Each selection is `name`, `metric`,
optional `where` property filters and optional outcome `status` (`all`, `ok`, `fail` or `none`), following the saved-chart series
contract. Selections without filters use the ordinary series API, also over projects. Any property- or outcome-filtered selection uses the aligned chart-data
read of one bucket, so pass `bucket` under a project or all-scope key. The chart contract reads stored counts where they already represent
the selection and raw events otherwise, including configured property rollups with raw edge fills; raw-backed series are bounded by raw retention and `limitedFrom` says where they start. Pearson's coefficient is unitless and calculated only from non-partial slots where both sides have finite values; a slot without a gauge
reading of its own has none. Every pair
reports its input positions, paired sample count, slot count, coverage ratio, constant-input flags and coalesced `excludedGaps` (at most
100 ranges, with a count when truncated). A pair is `unavailable` for a constant input or fewer than `minPairs` pairs (default 3); it never
invents a coefficient. Series keep input order, pairs are in nested input-position order, and gaps are chronological. Correlation is not
causation.

For example, a Webshare operator can compare ready inventory, HTTP 403 failures and successes. Numeric and string property values are
distinct, so `403` below is intentionally the number sent with the event:

```json
{
  "name": "get_metric_correlations",
  "arguments": {
    "bucket": "myapp",
    "range": "24h",
    "interval": "1h",
    "series": [
      { "name": "ready_ips", "metric": "lastValue" },
      { "name": "fetch", "metric": "fail", "where": { "provider": "webshare", "status": 403 } },
      { "name": "fetch", "metric": "ok", "where": { "provider": "webshare" } }
    ]
  }
}
```

`compare_before_after_deploy` resolves a mark by `id` through the marks visible to the key (`searchRange` default `90d`, at most `400d`
and the newest 1000 marks), then compares equal aligned slots before and after it. `window` (default `24h`, at most `30d`) is the requested
length on each side and `warmup` (default `0m`, at most `7d`) excludes time immediately after deployment. Window lengths round to the nearest
whole slot (at least one), while warm-up rounds up because partial slots cannot be excluded. Rollup slots cannot be split at
the exact mark timestamp, so a slot containing a non-boundary mark is excluded; requested, aligned and actually compared windows are all
returned. If the after side has not finished, the completed slots after the mark are compared with an equal-length portion immediately before it and `coverage.wallClock` is `partial`.
Missing slots and slots before `countsFrom` suppress the comparison baseline rather than becoming zero. A gauge with no reading inside a
window has no value there, and `samples` of a count is null when only part of the stored rows recorded submissions. Other marks overlapping the before, boundary-exclusion, warm-up or after windows
are listed in time order as possible confounders. The result always carries `causation: "not-established"`: timing near a deployment is
evidence to investigate, never proof that the deployment caused the movement. A fuller walkthrough is in
[examples/mcp-evidence](examples/mcp-evidence/README.md).

**Charts.** Clients that support MCP Apps draw tool results as charts: the chart tools point at
`ui://opencounter/chart.html`, a self-contained view with no network access. Other clients get the same data as JSON.

## Data retention

Each bucket keeps four tiers of data, each for a number of days or forever:

| Tier | Default | Used for |
| --- | --- | --- |
| `raw` | `RAW_RETENTION_DAYS` (90) | Listing events, property discovery, unconfigured property breakdowns/filters, exact edge fills and filtered alert windows/baselines; `0` keeps none; [archived to R2](#archive-to-r2) first when configured |
| `5m` | 90 days, or as long as `raw` if longer | Series at `5m` to `1d` |
| `1h` | 400 days | Series at `1h` and `1d` |
| `1d` | forever | Series at `1d` |

Every batch of events is counted into all three count tiers as it arrives. Rows of chosen property rollups and timing
histogram bins are kept and purged with the same tiers as their counts. A coarser tier is never kept shorter than a finer one; a shorter value is raised
to match. Old data is removed every few hours.

Web visit derivation keeps a separate small state: for each daily visitor key, finalized sessions and the event links
needed to reconcile or delete them. It is not a report tier or a persistent visitor ID. Because reports join sessions
to the raw events they were derived from, the state lives for the bucket's raw retention window — never shorter than
the seven-day late-event reconciliation window, and forever when raw events are kept forever. Web reports mark visit
coverage incomplete for older or partially covered ranges rather than mixing partial visit evidence into rates.

Settings apply in layers, each overriding only the tiers it sets: the defaults above, then the global setting, then
the project's, then the bucket's. A bucket in several projects keeps the longest of their values for each tier.

| Endpoint | |
| --- | --- |
| `GET`/`PUT /v1/settings/retention` | Global setting |
| `GET`/`PUT /v1/projects/:project/retention` | A project's setting |
| `GET`/`PUT /v1/buckets/:b/retention` | A bucket's setting |

`PUT` takes the tiers to set, in days or `null` for forever, and replaces that level's setting; tiers left out are
inherited, and `{}` inherits everything. Each `GET` and `PUT` returns `retention` (what this level sets), `inherited`
(what it would get without it) and `effective`. All of them need the admin token.

```bash
curl -X PUT https://<worker>/v1/projects/shop/retention -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"raw": 90, "1h": null}'
```

The dashboard edits the same settings under **Settings → Data retention** and in each project and bucket.

### Usage

`GET /v1/usage` returns how many events were received in a UTC month, this one by default or `?month=2026-12`.
Events are counted one by one, so a batch of 50 counts 50; imported events count too, and each timing event counts
once regardless of its histogram bins. Usage is **receipt-based**: an
event counts on the UTC day and month the bucket receives it, not on its `ts`, so a late import of old events counts
today. `buckets` lists each existing bucket's events, and `deleted` is the part of the queried month's events that
belonged to buckets that have since been deleted, whenever the deletion happened. Deleted events stay included in
`events`. It needs the admin token.

Usage accounting is separate from raw events and the count tiers: a monthly total is written when events are received,
so it survives even when raw retention is `0` or detailed data has since been removed. Deleting one event's data does
not decrement it either: it is a count of receipts, not of currently stored events. Deleting a bucket moves every
monthly total it still has into owner-level accounting before the bucket's storage is removed. Those totals are only
accounting: they do not keep event names, times, properties or per-visitor data. Detailed history already discarded,
and the contents of a deleted bucket, cannot be reconstructed from them later; use the R2 archive when raw history must
survive retention.

Usage reads the registry once, then each live bucket in the caller's scope once, at most 20 at a time. Aggregation is
O(B + R) for B bucket rows and R retired-owner rows in scope, rather than owners times buckets. Owner totals, including
retired-only owners, are accumulated in one pass. If a bucket read fails, the request fails instead of counting that
bucket as zero.

```bash
curl https://<worker>/v1/usage -H "authorization: Bearer $ADMIN_TOKEN"
{"month":"2026-12","events":120431,"deleted":0,"buckets":[{"bucket":"web","events":120431}],"owners":[{"owner":"","events":120431}]}
```

The response above is the default and unchanged. The query parameters below add detail; requests without `daily`
or `by` read and write nothing extra:

| Parameter | |
| --- | --- |
| `daily=1` | Split the month into its UTC calendar days. |
| `by=project` | Group existing buckets by the project they are in now. |
| `owner=<owner>` | For the unscoped admin token, report one owner instead of the ownerless admin-token resources (`owner` `""`); a caller confined to an owner may only name itself (`403` otherwise). |

**Range limits.** One UTC month per request (`month=YYYY-MM`); `daily` returns that month's 28 to 31 entries for the
selected owner, never an unbounded range. Per-bucket rows cover existing buckets; deleted buckets are kept in
`daily.deleted`. `by=project` is limited to the selected owner's existing projects and buckets.

**Daily breakdown.** `daily` carries `events`, `availableFrom`, `days` (`{"day":"2026-12-09","events":n}`; `events` is `null`
for a day before daily tracking began; `partial: true` when some receipts that day are not in daily rows),
`unallocated`, `buckets` (one entry per existing bucket, same fields plus
`bucket`) and `deleted`. `null` means the detail is unavailable, not that the count was zero; once `availableFrom`
has passed and the day is not `partial`, a day with no receipts is `0`. Every part reconciles as
`events = sum(days where events !== null) + unallocated`. `unallocated` holds receipts not covered by a daily row:
monthly totals recorded before daily tracking started, the part of the first tracked day before `availableFrom`,
and legacy deleted-bucket totals without daily rows. `daily.deleted` is separate from `daily.buckets` and is
included in the owner-level `daily.days`.

**Projects.** `by=project` adds `projects`, each with `project`, `events`, and its `buckets`, plus `unallocated` at
the top level. Projects use the project a bucket belongs to at query time: moving a bucket to another project
reattributes its whole month (and earlier history) to the new project. Deleted buckets no longer belong to a
project, so their receipts, like any bucket missing a project, are outside `projects` and reconcile as
`events = sum(projects[].events) + unallocated`. With `daily=1` each project row also has `events`, `unallocated`,
`availableFrom` and `days` covering its existing buckets; the top-level `unallocated` still covers deleted buckets.

```bash
curl "https://<worker>/v1/usage?month=2026-12&daily=1&by=project" -H "authorization: Bearer $ADMIN_TOKEN"
{"month":"2026-12","events":120431,"deleted":10,"buckets":[{"bucket":"web","events":120421}],
 "daily":{"events":120431,"availableFrom":"2026-12-16T09:10:00.000Z","unallocated":120,
  "days":[{"day":"2026-12-01","events":null},…,{"day":"2026-12-16","events":120311}],
  "buckets":[{"bucket":"web","events":120421,"unallocated":120,"availableFrom":"2026-12-16T09:10:00.000Z",
   "days":[{"day":"2026-12-01","events":null},…,{"day":"2026-12-16","events":120301}]}],
  "deleted":{"events":10,"unallocated":0,"availableFrom":"2026-12-16T10:00:00.000Z",
   "days":[{"day":"2026-12-01","events":null},…,{"day":"2026-12-16","events":10}]}},
 "projects":[{"project":"shop","events":120421,"buckets":[{"bucket":"web","events":120421}],"unallocated":120,
  "availableFrom":"2026-12-16T09:10:00.000Z","days":[{"day":"2026-12-01","events":null},…,{"day":"2026-12-16","events":120301}]}],
 "unallocated":10,"owners":[{"owner":"","events":120431}]}
```

**Upgrading and write cost.** Daily receipt counts use one row per bucket and UTC day in a new `usage_daily` table.
An existing bucket creates it and starts daily tracking (`availableFrom`) the first time it is opened after
upgrading; earlier monthly totals in `usage` are kept but cannot be split by day retrospectively, so their days are
`null` and their receipts are `unallocated`. A new bucket tracks from its creation. Each ingest or import batch with
events performs one extra upsert into `usage_daily` alongside the monthly `usage` upsert: a constant per-batch write,
not per event, and the daily table is never purged (at most one tiny row per bucket per day). Deleting a bucket
moves all of its daily rows to the registry's retired tables together with its monthly totals. Reading `daily=1` adds one request to each
of the selected owner's buckets and `by=project` reads the registry; requests without those parameters do neither.

**Upgrading** from a version that kept 5-minute counts forever: the bucket fills its hourly and daily counts from the
5-minute ones the first time it is opened, then removes 5-minute counts older than 90 days, unless a setting keeps
them longer. Set the `5m` tier to `null` first to keep them all.

## Archive to R2

Raw events past retention can go to R2 instead of being lost. Create a bucket and bind it as `ARCHIVE`:

```jsonc
// wrangler.jsonc
"r2_buckets": [{ "binding": "ARCHIVE", "bucket_name": "opencounter-archive" }]
```

Every few hours each bucket writes the events about to be removed as gzipped NDJSON, one object per UTC day and batch,
at `<bucket>/<generation>/<YYYY-MM-DD>/<first id>-<last id>-<batch hash>.ndjson.gz`. The hash covers the exact raw-event
ids in the batch, so retrying the same rows converges on the same object while a changed batch can never overwrite an
earlier one; objects written before batch hashes omit it. A row is marked archived only after its own object's write
succeeds, and only marked rows are removed. A failed or uncertain write leaves the events for the next run. Buckets that
keep raw events forever write nothing. `generation` is an immutable `gen_` identity with 32 lowercase hex characters,
stored when the bucket is created. Deleting a bucket and making another with the same name starts a new generation, so
the new bucket can neither read nor overwrite the old one's archive, even when a write is retried.

To read them back: `GET /v1/buckets/:b/archive/events` streams them as NDJSON (one event per line, with `distinctId`,
`visitor`, `props` and `web`), and `breakdown?by=prop:<key>&source=archive` counts them like raw events, visitors included.
Both read at most 1000 objects per request. When a retried write or an upgrade leaves the same row in overlapping
objects, reads keep only the first copy of each generation-scoped raw-event id. Without the binding they answer
`501 archive_not_configured`.

Archive objects are immutable. [Deleting one event](#query) does not rewrite or erase objects that mix it with
other events; instead the bucket remembers how far the deletion reached and every archive read hides that event's rows
up to there. The object list still describes the immutable objects as written, including their original event counts.
Rows ingested under the same name after the deletion have later raw-event ids, so they start a fresh history and remain
visible.

**Archive migration.** Versions before generations wrote at `<bucket>/<YYYY-MM-DD>/…`. On the first archive read or
write after upgrading, a bucket copies legacy objects into its generation namespace when they can be attributed to that
bucket: the key and metadata are well-formed, the object was uploaded after the bucket was created, and its id range is
one the bucket recorded as archived. The legacy originals are left in place for rollback. Objects that fail those
checks are moved to `_quarantine/<bucket>/<generation>/<YYYY-MM-DD>/…`, where the API never reads them. Every
destination key is deterministic, so an interrupted migration can be retried safely.

Rollback before cleanup is therefore just a matter of deploying the previous version again: it sees the untouched
legacy originals. Objects written after the upgrade exist only in generation namespaces and become visible again when
rolling forward; quarantined objects stay unread because their ownership was ambiguous. Migration is one-way, so an
old version rolled back to must not keep writing archives that need to survive a later upgrade; copy anything written
while rolled back aside and reconcile it manually. Once the upgraded version is keeping the data you need and no
rollback is planned, delete the copied legacy originals under `<bucket>/<YYYY-MM-DD>/`
(for example with `wrangler r2 object delete <archive-bucket>/<key>`). Inspect anything under `_quarantine/` manually,
restore it only if its owner is known outside OpenCounter, and delete the rest.

## Dashboard

`/dashboard` charts every project and bucket in the browser. It asks for the admin token once and keeps it in that
browser's localStorage until you sign out; it calls the same API as any other client. Pick a project to see its
buckets added up, or pick some of its buckets; the summary tiles at the top each carry a trend line over the range.
Click an event in the table to break it down by property right under its row, and from there show only that event.
Focusing a timing event shows its sample count, mean and approximate P50/P95/P99 (ms) as tiles; the events table marks
it as `timing` and its total tooltip carries the percentiles. Live pushes update timing bins and percentiles too.
A focused event offers **delete data**, and right-clicking an event offers **Delete event data…**. The confirmation
shows the project, bucket and exact event name (with a bucket choice when several are on screen) before removing that
event's data. The **Alerts** tab edits rules per bucket (metric, property/outcome filter, window, condition, threshold,
minimum sample count, consecutive violations and cooldown), previews drafts, pauses/resumes and shows transition and
incident history; alert dashboard links open the selected rule's history. The same tab manages webhook and Telegram destinations, tests them and selects them per rule. Use the dashboard only on a device you trust: anyone with the browser profile can read the token.

The dashboard is live: new events show up in the tiles and the table about a second after they are stored. It opens
one WebSocket per bucket on screen and reconnects on its own, reloading the counts it may have missed. Its manager-only
**Live Inspector** can pause and resume the ingestion stream and filter it by event name or status. It
lists the newest 100 rows in a fixed-height, scrolling panel, one line each: receipt time, name and submitted value, with a
tag when the event failed, arrived late or was rejected. Opening a row shows its UTC event and receipt times, type, the
contribution it made (distinct from the current aggregate) and a sanitized payload. Rejection diagnostics are bounded.

The signed-in **Web** tab is the web analytics view for the selected project or buckets. It combines rolling active
visitors, visitors and page views for the chosen range, a comparison with the same stretch one range earlier and a time
chart, with compact ranked tables grouped into Pages, Sources, Campaigns, Locations and Devices. Each group can drill
into its related dimensions (hostnames, paths, referrers, UTM fields, browsers, operating systems, languages and
viewport bands); changing one reloads only its own table. Clicking a row filters every applicable report; filters appear as removable chips, are limited to five,
and are preserved in the URL hash with the range and drilldown choices so a view can be shared and browser back/forward
works. The active card is explicitly a separate rolling five-minute scope that does not apply the view's dimension filters, and it refreshes while the tab is visible. Public projects and share links
do not show the tab, and read-only report access follows the raw-retention rules of the web report API.

The time chart has a fixed number of points: 12 of five minutes for `1h`, 24 hours for `24h`, and 7, 30 or 90 days for
`7d`, `30d` and `90d`. Points start on the viewer's clock and the last one is still filling, so the whole tab counts from
the start of the first point: `7d` is today and the six days before it.

**Export CSV** downloads the same filtered aggregate data after the reports finish: metadata, timezone and offset,
coverage (including raw-retention gaps and archive use), current/previous totals, the time series and the ranked
breakdown rows returned by the API. Formula-looking cell values are neutralized for spreadsheets. The export contains
aggregates only; it never contains visitor identifiers, raw event rows, full page/referrer URLs or user agents. This is
a dashboard and API read addition only: no stored event, rollup or archive format changes and no migration is needed.

### Alerts examples

See [examples/alerts](examples/alerts/README.md) for a short curl walkthrough covering silence, a low gauge, low
success rate, destinations, delivery verification, preview, history, pause/resume and cleanup.

### Live updates

Any client can do the same. Trade the admin token or a key for a ticket, which opens the buckets it covers for 60
seconds, then open a WebSocket with it:

```bash
curl -X POST https://<worker>/v1/live/tickets -H "authorization: Bearer $ADMIN_TOKEN" -d '{"buckets": ["myapp"]}'
# {"ticket":"olt_…","expiresAt":"…"}
```

```js
const ws = new WebSocket("wss://<worker>/v1/buckets/myapp/live?ticket=olt_…");
ws.onmessage = (e) => console.log(e.data);
// {"type":"ready","at":…}
// {"type":"events","at":…,"items":[{"name":"signup","slot":…,"total":2,"submissionCount":2,"ok":1,"fail":1,"valueSum":10,"valueCount":1,"last":…,"lastValue":10,"lastValueTs":…}]}
setInterval(() => ws.send("ping"), 30_000); // answered with "pong"
```

A bucket gathers what it stores for a second and pushes it added up per event name and 5-minute `slot` (ms since the
epoch; `last` is the newest event time in it). `total` sums explicit counter increments, while `submissionCount` is the
unweighted number of accepted entries. Gauge items carry `type: "gauge"`; timing items carry
`type: "timing"` and `timing` (the same fields as a series point, including sparse `bins`). Admin-ticket sockets also carry a bounded sample of detailed accepted
rows and rejection diagnostics for the inspector; share-link sockets receive only the aggregate `items`. The ticket only matters when connecting; an open socket stays open until
either side closes it or the bucket is deleted. Changing `ADMIN_TOKEN` voids tickets not yet used. A bucket accepts 50
live sockets. Sockets use the Durable Object WebSocket hibernation API, so an idle bucket can be evicted while they stay
open.

## Configuration

| Name | Kind | Default | |
| --- | --- | --- | --- |
| `ADMIN_TOKEN` | secret | — | Required for every admin endpoint and for queries without an API key |
| `ALERTS_SECRET_KEY` | secret | — | Optional separate key sealing alert destination secrets; `ADMIN_TOKEN` is the fallback. [Reseal](#alert-destinations-and-delivery) before rotating `ADMIN_TOKEN` |
| `PUBLIC_BASE_URL` | var | — | Optional public origin used for absolute dashboard links in alert notifications |
| `EMAIL` | `send_email` binding | — | Optional Cloudflare Email Service binding for email alert destinations |
| `ALERTS_EMAIL_FROM` | var | — | Sender address required only when email alert destinations are used; must belong to the onboarded sending domain |
| `RAW_RETENTION_DAYS` | var | `90` | Default days to keep raw events; `0` keeps none. A saved [retention setting](#data-retention) overrides it |
| `SERVER_INGEST_RATE_LIMIT` | var | `60000` | Combined per-minute requests plus events allowed for each unrestricted server ingest key; `0` turns the limit off. Browser-key limits are fixed. Counters are in memory per bucket and reset when it restarts |
| `ARCHIVE` | R2 binding | — | Optional. [Archives](#archive-to-r2) raw events before retention removes them |

## Development

```bash
pnpm test        # unit tests on node:sqlite, plus an end-to-end test that runs the Worker in workerd
pnpm typecheck
```

### Embedding the Core

A Worker can run OpenCounter's engine in its own process instead of calling a separate OpenCounter HTTP service. The
importable entry point is `opencounter/core`. It is separate from the browser/server ingest SDK: it does not parse HTTP
requests, and it never calls OpenCounter over HTTP.

Core is not published to npm. The npm package `opencounter` is the ingest SDK only and has no `opencounter/core`. Install
Core from this repository instead, pinned to a commit. Under the name `opencounter`, the imports below work as written:

```jsonc
"dependencies": { "opencounter": "github:becoolme/opencounter#<commit>" }
```

A host that also uses the npm SDK needs a different name for one of them, for example
`"opencounter-core": "github:becoolme/opencounter#<commit>"`, and then imports `opencounter-core/core` and
`opencounter-core/core/objects`. Core ships as TypeScript source, so the host's bundler compiles it (Wrangler does) and
type-checking it needs `@cloudflare/workers-types`.

```ts
import { createCore, systemAdmin, type CoreBindings } from "opencounter/core";
export { Bucket, Registry } from "opencounter/core/objects";

export default {
  async fetch(request: Request, env: CoreBindings): Promise<Response> {
    const core = createCore(env);
    // The host authenticates first, then chooses the caller explicitly.
    const caller = systemAdmin();             // the whole deployment
    // const caller = ownerAdmin("tenant-1"); // one tenant's namespace

    const created = await core.manage.createBucket(caller, { name: "shop", project: "storefront" });
    if (!created.ok) return Response.json(created, { status: 409 });

    const ingested = await core.ingest.recordBatch(created.value.ingestKey, [
      { name: "checkout", ok: true, distinctId: "u_123", idempotencyKey: "checkout-u_123" },
    ]);
    if (ingested.kind !== "accepted") return Response.json(ingested, { status: 400 });

    const now = Date.now();
    const series = await core.query.series(caller, {
      bucket: "shop",
      name: "checkout",
      from: now - 3_600_000,
      to: now,
      interval: "5m",
    });
    return Response.json(series);
  },
};
```

`CoreBindings` is exported from `opencounter/core` as a type. The host chooses how its own authentication maps to a
caller; nothing in `manage` or `query` reads a bearer token, cookie or `Request`.

#### Binding setup

The Workers adapter uses the same SQLite Durable Object bindings as the standalone service. A host that owns the objects
exports the binding entrypoint shown above and declares the same binding names, class names and SQLite migrations:

```jsonc
{
  "durable_objects": {
    "bindings": [
      { "name": "BUCKET", "class_name": "Bucket" },
      { "name": "REGISTRY", "class_name": "Registry" }
    ]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Bucket", "Registry"] }]
}
```

The snippet is for a host that owns the objects. `opencounter/core/objects` exists only so the runtime can construct the
two classes. Their methods are not the Core API; call them through `createCore`. Storage tables, transactions, live sockets
and retention alarms stay inside those classes. `RAW_RETENTION_DAYS` remains the optional raw-retention variable, and an
`ARCHIVE` R2 binding with that exact name keeps archive-before-delete enabled; both are deployment configuration rather
than Core method inputs. Because the class names, object ids and schemas are unchanged, upgrading the standalone Worker to
this implementation does not reprovision, copy or move existing data.

A differently named consumer can bind to existing objects with `script_name` pointing at the Worker that exports those
classes:

```jsonc
{
  "durable_objects": {
    "bindings": [
      { "name": "BUCKET", "class_name": "Bucket", "script_name": "opencounter" },
      { "name": "REGISTRY", "class_name": "Registry", "script_name": "opencounter" }
    ]
  }
}
```

That is a Durable Object storage binding, not an HTTP service call. In this topology the consumer does not export or
migrate the classes; the Worker named by `script_name` remains their owner. To make the consumer the permanent owner, use
Cloudflare's Durable Object transfer migration flow. Do not create fresh namespaces when existing data must be read.

#### Caller authorization model

Management and query methods take a `Principal` as their first argument. Construct the narrowest one the host means to
allow:

```ts
systemAdmin();                                             // unrestricted, like the admin token
ownerAdmin("tenant-1");                                    // admin of one owner's namespace
allKey("read", systemTenancy());                           // read every owner's namespace
allKey("manage", ownerTenancy("tenant-1"));                // manage one owner's namespace
multiKey(["storefront"], ["shop"], "read", systemTenancy());
```

Owner-scoped callers cannot see other owners' buckets, projects, retention or usage; another owner's resource is reported
as missing, while a conflicting create reports its name as taken. Bucket, project and limited multi-resource callers keep
their existing membership rules. Read-only callers cannot mutate, and they read only what a read-only API key can: raw
events (`query.recent`), `getBucket`, `getProject` and bucket or project retention need `manage`. The host is responsible
for authenticating before it constructs one of these callers: possession of the `core` object is not itself
authentication.

The public ingest surface is deliberately separate. `core.ingest` has only `record`, `recordBatch` and `recordEngagement`, authenticates the
ingest key inside the destination bucket and has no management or query methods. An ingest key never authorizes
`core.manage` or `core.query`.

#### Typed API

Methods return `CoreResult<T>` (`{ ok: true, value }` or `{ ok: false, error }`) rather than throwing for validation,
authorization or not-found failures. Times in inputs are milliseconds since the epoch; stored timestamps in results use
the same ISO strings as the standalone API. Ingest uses its own result union because retries are a successful outcome:

| Group | Methods |
| --- | --- |
| `core.manage` | `createBucket`, `listBuckets`, `getBucket`, `deleteBucket`; `createIngestKey`, `listIngestKeys`, `deleteIngestKey`, `rotateIngestKeys`; `get`/`setBucketRetention`; `list`/`get`/`set`/`clearMonitoring`; `putProject`, `listProjects`, `getProject`, `deleteProject`, `setProjectPublic`; `get`/`setProjectRetention`; `get`/`setGlobalRetention` |
| `core.ingest` | `record(key, event, context?)`, `recordBatch(key, eventOrBatch, context?)`, `recordEngagement(key, updateOrBatch, context?)` |
| `core.query` | `summaries`, `series`, `recent`, `breakdown`, `properties` |

The ingest-key methods need an admin or manage caller. `createIngestKey(caller, bucket, { label, origins, interactions })`
adds a key beside the bucket's others (at most 20, then `too_many_keys`), and `rotateIngestKeys`, with the same optional
settings, revokes every key and returns one new one. Both return the key's record plus `ingestKey`, the secret itself,
which is shown only then: `listIngestKeys` never returns it. `deleteIngestKey(caller, bucket, id)` revokes one key at
once, or answers `key_not_found`. The settings mean the same as in [Ingest keys](#ingest-keys).

`recordBatch` accepts one event, an array or `{ events: [...] }` and applies the same validation, type checks, batch limits,
public-key origin rules, rate controls and 24-hour idempotency window as `POST /v1/events`. Ingest methods take parsed
input, so they do not apply the ingest endpoints' 256 KB request-body limit: a host that accepts input from outside must
cap the body size before parsing it. The `recordBatch` result is:

- `{ kind: "accepted", accepted, duplicates }` — new events and collapsed retries;
- `{ kind: "invalid", errors }` — schema validation failed and nothing was stored;
- `{ kind: "type_conflict" | "idempotency_conflict", errors }` — nothing in that batch was stored;
- `{ kind: "unauthorized" | "forbidden" | "rate_limited" | "deleting" }`.

`context` is plain data (`origin`, `clientIp`, `userAgent`, `country`, `region`, `city`) for a host that already has an inbound
request; it is optional and is not an HTTP type. Browser-origin behavior is preserved when `origin` and `clientIp` are
present. Event `ip` values are used only for visitor hashes and are never stored.

`recordEngagement` accepts one update, an array or `{ updates: [...] }` and applies the same validation, atomic batch
behavior, key authentication, origin rules and rate controls as `POST /v1/engagement`. Updates are measurement evidence
for page views, not user events; its result is `{ kind: "accepted", accepted }`, `{ kind: "invalid", errors }` or one of
`unauthorized`, `forbidden`, `rate_limited` and `deleting`.

`query.summaries` reads event counts and freshness, `query.series` reads rollup time series, `query.recent` reads raw
events newest-first, `query.breakdown` reads failure reasons or property breakdowns, and `query.properties` lists raw
property keys. A breakdown of a configured property may use its stored rollup rows and reports `source` plus `rollupFrom`;
otherwise raw property breakdowns and property-key results reach only as far as raw retention. Their `rawFrom`
fields expose that boundary, with a current-retention cutoff inside the range and no more than 10 seconds after its
start reported as the start because the request and bucket clocks are read moments apart. Series continue through the
5-minute, hourly and daily rollups according to their configured retention.
Retention settings are hierarchical (global, project, bucket), never let a coarser tier expire before a finer one, and are
pushed to existing buckets when changed.

The standalone service uses this same Core implementation for ingest, ingest keys, bucket and project lifecycle, retention,
monitoring, project visibility, recent events, summaries, series and raw breakdowns. HTTP routing, credential parsing, the Dashboard, MCP,
live sockets, charts, alerts, archive reads, property-rollup settings and other transport-specific features remain outside the Core contract.

### Embedding the HTTP handler

`handleRequest(request, env)` authenticates the bearer token itself. A downstream worker that has
already authenticated the caller passes the caller as the third argument. Make the intended reach
explicit with the constructors exported from `src/index.ts`:

```ts
handleRequest(request, env, systemAdmin());                          // unrestricted, like the admin token
handleRequest(request, env, ownerAdmin(owner));                      // admin of one owner's namespace
handleRequest(request, env, allKey("manage", systemTenancy()));      // every owner's namespace
handleRequest(request, env, allKey("manage", ownerTenancy(owner)));  // one owner's namespace
handleRequest(request, env, multiKey(["shop"], ["blog"], "read", systemTenancy()));
```

`ownerAdmin` and `ownerTenancy` confine lists, creates, reads, updates, deletes,
usage and retention to that owner; `systemAdmin` and `systemTenancy` do not. The
table-driven permission policy is `PERMISSION_MATRIX` in `src/authz.ts`, and resource membership is
checked beside it.

Existing callers may still pass the previous shape, such as `{ kind: "admin", owner }` or
`{ kind: "all", access, owner }`: `handleRequest` normalizes it at the boundary, treating an absent
or empty owner as system-wide exactly as before. That compatibility adapter is only for migration;
new code should use the explicit tenancy forms above. If a helper stores or forwards a caller during
the migration, type it as `PrincipalInput`; use `Principal` once it only holds the explicit form.
Because both forms are accepted at the boundary, downstream integrations can migrate one caller at a
time rather than in a flag day.
