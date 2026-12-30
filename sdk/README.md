# opencounter

The JavaScript client for [OpenCounter](https://opencounter.app): count product events, successes and failures, and
readings such as queue depth. No dependencies; runs in Node 18+, Cloudflare Workers, Deno, Bun and browsers.

```bash
npm install opencounter
```

```ts
import { createClient } from "opencounter";

const counter = createClient({ key: process.env.OPENCOUNTER_KEY! });

counter.track("user_signed_up", { distinctId: user.id, props: { plan: "free" } });
counter.increment("whois_inserted", 618); // explicit counter: adds 618 to the total
counter.heartbeat("whois_worker", { expectedInterval: "5m" }); // liveness; dashboard shows last activity and overdue state
counter.pageview({ ip: req.ip, props: { page: "/pricing" } }); // built-in $pv page view; ip is needed from a server
// A server can pass the original visitor's page, referrer and audience context. Its own
// user agent and address are never used for web dimensions.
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
});
counter.success("export_run", { value: 1240 }); // outcome with a sample value in ms
counter.failure("export_run", "timeout"); // one failed outcome with a reason
counter.result("import_csv", ok, { reason: ok ? undefined : err.code }); // same outcome path, boolean in hand
counter.gauge("users_total", 12873, { expectedInterval: "5m", grace: "1m" }); // a reading, monitored for freshness
counter.timing("request_duration", 350); // a millisecond sample: count, mean, P50, P95, P99
counter.track("export_run", { idempotencyKey: job.id, value: 1240 }); // retries collapse for 24 hours

await counter.shutdown(); // flush before a short-lived process exits
```

`key` is a bucket's ingest key (`oc_<bucket>_…`). Make one on the dashboard's Keys page; give each app or script its
own, so one can be revoked without stopping the others. Every field and limit is in the [API reference](https://opencounter.app/docs).

## Instrumentation helpers

| Call | What it records | How it is read |
| --- | --- | --- |
| `track(name, options)` | An ordinary event once | `total` increases by 1. Its `value` is a **sample value** (for example a duration), summed and averaged without inflating the count |
| `increment(name, amount?, options)` | An explicit counter increment (`type: "counter"`) | `total` increases by `amount`; omitted `amount` is 1, `0` is kept (adding zero), and `amount` must be a finite nonnegative number (negative amounts throw a `TypeError`) |
| `gauge(name, value, options)` | A **sample value** that is a reading | The latest reading wins; readings are shown, never added up |
| `heartbeat(name, options)` | A liveness event with a freshness monitor | One counted event per beat; `lastSeenAt` is the latest activity and `state` turns `stale` after `expectedInterval` plus `grace`. The dashboard shows **Last seen** and an overdue state |
| `result(name, ok, options)` | An outcome (`ok` true or false), with optional `reason` | `ok`/`fail` counts and **success rate** `ok / (ok + fail)`; a failed result with `reason: "timeout"` counts as one failure for that reason |

**Counts, sample values and success rates** are separate: a count is the number of events or the
sum of explicit `increment()` amounts (`total`); a sample value is a measurement carried by an event
(`value` on `track`/`success`/`failure`/`result`, or a gauge reading, or a timing sample); and a
success rate is a ratio over only the events that carried `ok`. A duration on an ordinary event is
summed and averaged as a sample and does not inflate `total`, and events without `ok` do not lower
or raise the success rate. A name cannot mix counter, gauge and timing types.

`increment(name, amount, options)` forwards `ts`, `props` and `idempotencyKey`. `amount` must be a
finite nonnegative number: zero and fractions are allowed, while a negative amount throws a
`TypeError` before queueing; use `gauge` for a reading that goes up and down. Negative values stay
valid on `track` measurements and gauge readings. `heartbeat(name, options)` accepts
`expectedInterval`/`expectedIntervalMs`, `grace`/`graceMs`, `ts`, `props` and `idempotencyKey`;
durations normalize to milliseconds. Keep one
stable heartbeat name per service or worker role, not one per process ID, so all beats stay in one
series instead of creating a new time series per process. Repeating the same configuration is cheap:
the server updates a monitor only when its configuration changes, and a manager's manual setting
still wins. `result(name, ok, options)` reuses the ordinary event path and forwards the rest of
`track` options.

## Page views

`$pv` is the built-in page view event, and `counter.pageview(options)` is its helper. It accepts the same options as
`track` (without `ok` and `value`). `web` accepts `url`, `referrer`, `language`, `viewportWidth`, `route`,
`userAgent`, `country`, `region` and `city`. Ordinary interaction events may carry the same context too, so conversion
reports can attribute them to the page and visit in which they happened. Browser pages send their own location, referrer, language and viewport; a server
sends the original visitor's context in `userAgent`, `country`, `region` and `city` (for example from the visitor's incoming
request), never its own. Only normalized, bounded dimensions are stored: credentials, raw queries, fragments, click
IDs, raw IP addresses and raw user agents are discarded. See [Page views](https://opencounter.app/docs#pageviews) for
the attribution rules and field dictionary.

### Browser tracker

`opencounter/tracker` is a dependency-free browser tracker for the same `$pv` event. It tracks the first visible load and SPA navigations, deduplicates
unchanged routes, supports manual page views, opt-in hash routing, route exclusions and a before-send route template.
It strips non-UTM queries, fragments, credentials and secrets before sending, reads no form fields, and uses no
cookies, localStorage identifiers or fingerprinting. The one use of storage is opt-in: on pages that call
[`experiment()`](#experiments), the chosen variant per experiment (never an identifier) is kept in localStorage.

```ts
import { createPageviewTracker } from "opencounter/tracker";

const tracker = createPageviewTracker({
  key: "oc_myapp_…", // public write-only ingest key; never the admin token or a read key
  endpoint: "https://opencounter.app", // or your self-hosted Worker
  origins: ["https://shop.example"], // only collect on these site origins
  exclude: ["/account/*"],
  beforeSend: (page) => (page.path.startsWith("/products/") ? "/products/:id" : undefined),
  // disabled: true, // start off until tracker.enable() after consent
  // manual: true,   // only explicit tracker.pageview({ props }) calls
  // engagement: { sampleRate: 0.1, intervalMs: 30_000 }, // opt-in visible time/scroll depth
  // autocapture: { outboundLinks: true, formSubmissions: true }, // opt-in interaction capture
  // debug: true,
});
tracker.pageview({ props: { variant: "B" } }); // manual view; automatic views are deduplicated
tracker.track("signup_completed", { props: { plan: "free" } }); // ordinary conversion event with page context
tracker.track("server_side_event", { context: false }); // no browser page context
```

Or load the same tracker with a deferred script tag. `/web.js` collects page views, route changes and interactions with
no further setup, and is kept by browsers for 12 hours; the snippet and options are in the
[Browser tracker docs](https://opencounter.app/docs#tracker). For a self-hosted endpoint set `data-endpoint` (or
`endpoint`), and allow the script and `connect-src` in your CSP.

A failed send or a server refusal (including `429 rate_limited`) is reported with `console.warn`, never silently
dropped.

`tracker.track(name, options)` sends an ordinary counted custom event once. It validates the event name, uses only
explicit scalar props, shares the tracker's consent state, exclusions, `beforeSend` route template and rolling event
budget, and attaches the same sanitized current-page context unless `context: false`. It is meant for conversions
and other person-initiated interactions, not gauges, timings or heartbeat streams; use the main client for those.

In the npm tracker, autocapture is off unless `autocapture` is set. It is category-based rather than a capture-everything recorder:
`outboundLinks`, `downloads`, `taggedElements` and `formSubmissions` can be enabled together or individually. It
records only normalized destination host/path metadata and explicit `data-oc-event`/`data-oc-label` attributes — never
link or element inner text, form field values, queries, fragments, credentials, cookies, localStorage or arbitrary DOM
data. Form capture fires only for uncanceled submissions that pass native validation, listeners are passive and removed when
tracking is disabled, a tagged click represents that click instead of also emitting generic outbound/download capture, and a tagged submit control does not duplicate its form's submission event.

The standalone baseline served at `/tracker.js` intentionally remains pageview-only and small. Use
`/tracker-interactions.js` for script-tag custom events or opt-in autocapture, or `/web.js` to have autocapture on. In any delivery mode, a public
origin-restricted ingest key stays `$pv`-only unless it was created with `"interactions": true`; that opt-in accepts
untyped ordinary interaction events, still never gauges, timings, typed counters or monitored streams.

Engagement measurement is off unless `engagement` is set. For sampled views it correlates cumulative visible time
and maximum scroll depth with a random per-route token whose measurement ends after at most ten minutes; it sends no per-scroll
requests, element text, form contents, persistent identifier or raw URL secrets. Measurement requests share the
tracker's rolling `maxEventsPerMinute` budget with page views. Use `sampleRate` deliberately:
measurement can add one update per interval plus a final update for each sampled view. See
[engagement reports](https://opencounter.app/docs#engagement-reports) for exact semantics.

### Migration from `props.page`

Existing `$pv` events with `props: { page: "/pricing" }` keep working unchanged; nothing stored is rewritten. For the
normalized page/attribution/audience dimensions use `web.url` or `web.route` (or the browser tracker). The ingest key
`origins` option is additive: existing keys have `origins: null` and accept any origin; `interactions` defaults false for existing keys.

## Experiments

Define the experiment and its goals in OpenCounter first (see the
[experiments docs](https://opencounter.app/docs#experiments)), start it, then assign variants in code. The variant
list must match the definition; the first variant is the control and `{ key, weight }` sets a relative weight.

On a server, pass the user. The variant is a hash of the experiment key and `distinctId`, so it is the same on every
call, process and device with nothing stored. The first call per user, experiment and UTC day sends the `$exp` exposure
event (`expose: false` skips it). Put the assignment on the events that may convert:

```ts
const variant = counter.experiment("pricing", ["control", "green"], { distinctId: user.id });
// …render the variant…
counter.track("signup_completed", { distinctId: user.id, exp: { pricing: variant } });
```

In a browser, `tracker.experiment(key, variants)` (or `window.opencounter.experiment(...)` once the script has
loaded) picks a random variant, keeps it in localStorage so the visitor sees the same one on later pages, and sends
`$exp` at most once a day. After that call, every page view and event the page sends carries the browser's
assignments (up to five, most recently used first). Call it on each page whose events should count as conversions,
for example the signup confirmation page; pages that never call it read and send nothing extra. While the tracker is
disabled (before consent) it returns a variant but stores and sends nothing until `enable()`, which then stores it
and sends the exposure. A page that is hidden or prerendering sends the exposure only once it is shown, and bots
count no unit. Anonymous visitors count as a new unit each UTC day; send a
`distinctId` from your server for per-user results.

## Timings

`counter.timing(name, milliseconds, options?)` records one sample of a latency-like distribution. `milliseconds`
must be a finite nonnegative number; other values throw a `RangeError` before queueing. It sends:

```json
{ "name": "request_duration", "type": "timing", "value": 350, "unit": "ms", "histogram": "v1" }
```

The server bins samples into the fixed `v1` millisecond histogram and returns count, mean and approximate P50/P95/P99
in series and summaries. Samples are validated as finite and nonnegative on the server too. A name cannot mix timings
with numeric `track(name, { value })` counters or gauges; keep timing names separate. Numeric `track` events keep
their existing sum and average semantics. Options accept `ok`, `reason`, `distinctId`, `ip`, `props` and `ts`, like
`track` (without `value`).

## Self-hosted

Events go to `https://opencounter.app` by default. If you run OpenCounter on your own Cloudflare account, point the
client at your Worker:

```ts
const counter = createClient({ key: process.env.OPENCOUNTER_KEY!, endpoint: "https://counter.example.com" });
```

## Options

| Option | Default | |
| --- | --- | --- |
| `key` | required | The bucket's ingest key |
| `endpoint` | `https://opencounter.app` | Base URL of the service, for a self-hosted Worker |
| `flushAt` | `50` | Send once this many events are queued (at most 500) |
| `flushIntervalMs` | `5000` | Send queued events after this long; `0` turns the timer off |
| `maxQueueSize` | `10000` | Events beyond this many are dropped while the server is unreachable or refusing events |
| `maxRetryAge` | `"1h"` | How long an event is retried after it was queued, as milliseconds or a duration such as `"30m"`; at most `"24h"` |
| `maxAttempts` | no cap | Optional cap on tries per event, on top of `maxRetryAge` |
| `autoIdempotencyKey` | `true` | Give each event without an `idempotencyKey` a generated one, so retries are never counted twice |
| `storage` | memory only | Keeps undelivered events across restarts; see [Keeping events across restarts](#keeping-events-across-restarts) |
| `disabled` | `false` | Turns the client into a no-op, for tests and local development |
| `onError` | `console.warn` | Called with the error and the number of events dropped, including refused (429) or unsent events at shutdown |
| `fetch` | global `fetch` | A custom fetch |

`gauge()` and `heartbeat()` accept an optional freshness monitor. `expectedInterval` and `grace` may be milliseconds or compact
durations such as `"30s"`, `"5m"`, `"1h"` or `"7d"` up to `"3650d"`; they are normalized to `expectedIntervalMs` and `graceMs` on the
wire. A manager's setting wins over later SDK declarations, and a monitor cleared by a manager stays off until a
manager sets it again. A heartbeat is an ordinary counted event with those monitor fields; repeated identical
configuration does not rewrite the monitor.

Events are batched and retried on network errors, 429 and 5xx. Automatic retries back off: the first waits
`flushIntervalMs`, each later one twice as long, up to one minute, with ±20% jitter. After a 429, they wait at least
the response's `Retry-After`. New events keep queueing meanwhile (up to `maxQueueSize`), and `flush()` and
`shutdown()` send at once. An event is retried for `maxRetryAge` (one hour by default) from when it was queued and
keeps its original `ts`, so it lands in the right time bucket however late it arrives. Events that still cannot be
delivered are reported to `onError`, never dropped silently. A 4xx (a wrong key, an invalid event) is not retried.

Every event carries an `idempotencyKey`. Pass your own (an opaque string of 1 to 200 characters) in the options of
`track`, `increment`, `heartbeat`, `success`, `failure`, `result` or `gauge` to collapse retries across processes,
timeouts and deploys; otherwise the client generates one, so a retry of a request whose response was lost is not
counted twice. The server collapses identical retries for 24 hours from first acceptance and rejects the same key
reused with different content with a 400; see the [Idempotency keys](https://opencounter.app/docs#ingest) section of
the API reference. Each keyed event keeps a small record on the server for those 24 hours; a very high-volume sender
that prefers an occasional double count can set `autoIdempotencyKey: false`.

### Keeping events across restarts

By default the queue lives in memory, so events not yet delivered are lost when the process exits. Pass a `storage`
with `load()` and `save(data)` to keep them: the client saves the queue after a failed send and at `shutdown()`,
clears it once everything is delivered, and sends saved events first when the next client starts. `data` is an opaque
string; `load()` returns what `save` last stored, or `null`. Both may return a promise. Saved events past `maxRetryAge`
are reported to `onError` and dropped. A failing `save` is reported to `onError` with a count of 0, and events stay
in memory.

```ts
import { readFileSync, renameSync, writeFileSync } from "node:fs";

const file = "/var/lib/myapp/opencounter-queue.json"; // one file per process
const counter = createClient({
  key: process.env.OPENCOUNTER_KEY!,
  storage: {
    load: () => { try { return readFileSync(file, "utf8"); } catch { return null; } },
    save: (data) => { writeFileSync(`${file}.tmp`, data); renameSync(`${file}.tmp`, file); },
  },
});
```

In a browser, `localStorage` works the same way: `load: () => localStorage.getItem("oc-queue")` and
`save: (data) => localStorage.setItem("oc-queue", data)`. It holds about 5 MB, so lower `maxQueueSize` there. A Worker
has no local disk: keep calling `ctx.waitUntil(counter.flush())`.

In a Worker, set `flushIntervalMs: 0` and call `ctx.waitUntil(counter.flush())` at the end of each request.

## Licence

MIT
