import { METRICS, escapeHtml } from "./embed";
import { DEFAULT_SERVER_INGEST_RATE_LIMIT } from "./ingest-rate";
import { HISTOGRAM_BOUNDARIES } from "./histogram";
import { INTERVALS, RAW_SCAN_QUERY_ROWS, RAW_SCAN_REQUEST_ROWS } from "./store";
import { LIMITS } from "./validate";
import { MAX_ALERTS } from "./alerts";
import { ALERT_DELIVERY_CONCURRENCY, ALERT_DELIVERY_MAX_ATTEMPTS, ALERT_TESTS_PER_WINDOW, MAX_ALERT_DELIVERIES, MAX_ALERT_DESTINATIONS } from "./alert-deliveries";
import { MAX_MARKS } from "./marks";
import { MAX_SHARE_LINKS } from "./projects";
import { MAX_CHARTS, MAX_CHART_BATCH, MAX_CHART_GROUPS, MAX_CHART_SERIES, MAX_DRAWN_SERIES } from "./charts";
import { MAX_STATS, MAX_STAT_WHERE } from "./stats";
import { MAX_PROPERTY_ROLLUP_KEYS, MAX_PROPERTY_ROLLUP_VALUES } from "./property-rollups";
import { ANALYTICS, FONTS, SITE_CSS, shareMeta, siteFooter, siteHeader } from "./site";
import { TRACKER_BYTES, TRACKER_GZIP_BYTES, TRACKER_INTERACTIONS_BYTES, TRACKER_INTERACTIONS_GZIP_BYTES, TRACKER_INTERACTIONS_VERSION, TRACKER_VERSION } from "./vendor/tracker";

/** The API reference served at `/docs`. Examples use the origin the page was requested from. */
export function renderDocs(origin: string): string {
  const o = escapeHtml(origin);
  const intervals = Object.keys(INTERVALS).map((i) => `<code>${i}</code>`).join(", ");
  const metrics = METRICS.map((m) => `<code>${m}</code>`).join(", ");
  const kb = LIMITS.maxBodyBytes / 1024;
  const serverRateLimit = DEFAULT_SERVER_INGEST_RATE_LIMIT.toLocaleString("en-US");
  const scanRows = RAW_SCAN_QUERY_ROWS.toLocaleString("en-US");
  const scanBudgetRows = RAW_SCAN_REQUEST_ROWS.toLocaleString("en-US");
  const timingBounds = HISTOGRAM_BOUNDARIES.join(", ");

  const sections: [id: string, title: string][] = [
    ["overview", "Overview"],
    ["auth", "Authentication"],
    ["buckets", "Buckets"],
    ["ingest", "Send events"],
    ["query", "Query"],
    ["property-rollups", "Property rollups"],
    ["series", "Series"],
    ["web-reports", "Web reports"],
    ["conversion-goals", "Conversion goals"],
    ["experiments", "Experiments"],
    ["engagement-reports", "Engagement reports"],
    ["uniques", "Unique visitors"],
    ["active", "Active visitors"],
    ["tracker", "Browser tracker"],
    ["keys", "API keys"],
    ["embed", "Embedded charts"],
    ["projects", "Projects"],
    ["marks", "Marks"],
    ["stats", "Stats"],
    ["alerts", "Alerts"],
    ["charts", "Charts"],
    ["mcp", "MCP"],
    ["retention", "Data retention"],
    ["usage", "Usage"],
    ["archive", "Archive"],
    ["live", "Live updates"],
    ["errors", "Errors"],
  ];

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenCounter API</title>
<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" type="image/svg+xml" href="/favicon.svg">
${shareMeta(origin, "/docs", "OpenCounter API", "The OpenCounter HTTP API: send events, query counts, success rates and unique visitors, embed charts, and connect your coding agent over MCP.")}
${FONTS}
<style>${SITE_CSS}${DOCS_CSS}</style>
${ANALYTICS}
</head>
<body>
${siteHeader("/docs")}
<main class="wrap docs">
<nav class="side" aria-label="On this page">
<span class="label">API reference</span>
${sections.map(([id, title]) => `<a href="#${id}">${title}</a>`).join("\n")}
<a class="out" href="/dashboard">Open the dashboard →</a>
</nav>
<article>

<div class="intro">
<span class="label">Docs · v1</span>
<h1 id="overview">OpenCounter API</h1>
<p class="lead">Count product events — sign-ups, operations that succeed or fail, how long they take — and read them back as series, breakdowns and embeddable charts.</p>
</div>
<ul>
<li><strong>Buckets</strong> keep data apart: one per app or environment, each with its own keys and storage.</li>
<li><strong>Counts</strong> (total, ok, fail, value sum, failure reasons) are kept per 5 minutes, per hour and per day: by default for 90 days, 400 days and forever. See <a href="#retention">Data retention</a>.</li>
<li><strong>Raw events</strong> are kept for listing and unconfigured property breakdowns, 90 days by default; chosen properties can instead aggregate at write time.</li>
<li><strong>Limits</strong>: a bucket holds at most ${LIMITS.maxEventNamesPerBucket} distinct event names and at most ${LIMITS.maxReasonsPerEventName} distinct failure reasons per event name; see <a href="#ingest">Send events</a>.</li>
</ul>
<p>Base URL: <code>${o}</code>. Bodies and responses are JSON. Times are ISO 8601 strings or milliseconds since the epoch.</p>

<h2 id="auth">Authentication</h2>
<p>Send a key as <code>Authorization: Bearer &lt;key&gt;</code>. There are five kinds:</p>
<table>
<tr><th>Key</th><th>Format</th><th>Can</th></tr>
<tr><td>Admin token</td><td><code>ADMIN_TOKEN</code> secret</td><td>Everything: manage buckets and keys, read all data</td></tr>
<tr><td>Ingest key</td><td><code>oc_&lt;bucket&gt;_&lt;64 hex&gt;</code></td><td>Send events to its bucket and add <a href="#marks">marks</a> to it. Up to 20 per bucket, each named and revocable: see <a href="#ingest-keys">ingest keys</a></td></tr>
<tr><td>API key</td><td><code>ocr_&lt;bucket&gt;_&lt;64 hex&gt;</code></td><td>Read <code>names</code>, <code>monitoring</code>, <code>series</code>, <code>overview</code>, <code>breakdown</code>, <code>web/report</code>, conversion goals and reports, <code>props</code>, <code>property-rollups</code>, <code>marks</code>, <code>stats</code>, <code>alerts</code> and <code>compare</code> of its bucket, render embedded charts, and use <a href="#mcp">MCP</a></td></tr>
<tr><td>Project key</td><td><code>ocp_&lt;project&gt;_&lt;64 hex&gt;</code></td><td>The same reads, added up over the buckets of its <a href="#projects">project</a>, and the same reads on each of those buckets</td></tr>
<tr><td>All-scope key</td><td><code>ocg_&lt;64 hex&gt;</code></td><td>The same reads on every bucket and project, including ones created later; lists buckets and projects. See <a href="#all-keys">all-scope keys</a></td></tr>
</table>
<p>Keys are shown once when created and stored only as a hash.</p>
<h3 id="access">Read and manage</h3>
<p>API, project and all-scope keys are created with an <code>access</code> of <code>read</code> (the default) or <code>manage</code>. A read key does what the table says. A manage key can also change what its scope covers:</p>
<ul>
<li>a bucket key: the bucket's stats, marks, alert rules and destinations, freshness monitors, conversion goals, property rollups, retention, keys and ingest key, deleting one event's data, and deleting the bucket;</li>
<li>a project key: the project's marks, retention, keys, share links and public switch, the stats, marks, alerts, freshness monitors, conversion goals, property rollups, retention, keys and single-event deletion of its buckets, and deleting the project once it has no buckets; but not creating, deleting or regrouping buckets;</li>
<li>an all-scope key: everything the admin token can do on buckets and projects, including creating them, and the global retention setting; but not all-scope keys themselves.</li>
</ul>
<p>Read keys answer cross-origin requests and can be embedded; manage keys cannot, and do not take <code>origins</code>. Alert destinations are the exception to read access: even their redacted status is manager-only because it reveals operational delivery details.</p>

<h2 id="buckets">Buckets</h2>
<p>Bucket names are 1–63 lowercase letters, digits or <code>-</code>. Each endpoint below names the key it needs; where it says <em>admin</em>, a manage key that reaches the bucket works too (see <a href="#access">Read and manage</a>), except that project keys and limited all-scope keys cannot create or delete buckets.</p>

<div class="ep"><span class="m PUT">PUT</span>/v1/buckets/:bucket<span class="who">admin</span></div>
<p>Creates a bucket. Returns <code>201</code> with the ingest key and the <a href="#projects">project</a> it is in, or <code>409</code> if it exists. Every bucket belongs to one project: pass <code>?project=shop</code> (or <code>{"project": "shop"}</code> in the body) to add it to that project, created if it does not exist yet. Without it the bucket gets a project of its own name. A full project answers <code>409 project_full</code>.</p>
<pre><code>curl -X PUT "${o}/v1/buckets/shop-web?project=shop" -H "authorization: Bearer $ADMIN_TOKEN"
{"bucket":"shop-web","project":"shop","ingestKey":"oc_shop-web_…"}</code></pre>

<div class="ep"><span class="m GET">GET</span>/v1/buckets<span class="who">admin · all-scope key</span></div>
<p>Lists buckets. A limited all-scope key sees only the buckets it reaches.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket<span class="who">admin</span></div>
<p>Bucket info: creation time, last event, retention.</p>
<h3 id="ingest-keys">Ingest keys</h3>
<p>A bucket can have up to 20 ingest keys, so each app, server or script sends with its own and one can be revoked without stopping the others. These endpoints also take a manage key of the bucket.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/ingest-keys<span class="who">admin</span></div>
<p>Makes another ingest key (<code>201</code>), shown once. Body (optional): <code>label</code>, up to 100 characters; <code>origins</code>, up to 10 site origins allowed to send with this key, like <code>https://example.com</code> or <code>https://*.example.com</code>; and <code>interactions</code>, a boolean valid only with <code>origins</code>. A bucket with 20 keys answers <code>409 too_many_keys</code>.</p>
<pre><code>curl -X POST ${o}/v1/buckets/shop-web/ingest-keys -H "authorization: Bearer $ADMIN_TOKEN" -d '{"label": "web", "origins": ["https://shop.example"]}'
{"bucket":"shop-web","id":"ing_…","label":"web","origins":["https://shop.example"],"interactions":false,"prefix":"oc_shop-web_1a2b3c","createdAt":…,"lastUsedAt":null,"ingestKey":"oc_shop-web_…"}</code></pre>
<p>Keys with <code>origins</code> require a matching Origin and only accept <code>$pv</code> events (and the <code>$exp</code> experiment exposure) unless created with <code>interactions: true</code>; that opt-in also accepts untyped ordinary counted custom events, while gauges, timing samples, explicit typed counters and monitored streams stay forbidden. They cannot create marks or set monitoring intervals. Keep a separate unrestricted key private for server use. A browser key is public: anyone who can read a page that embeds it can send events to this bucket, so give each site its own key, keep <code>origins</code> narrow, and revoke or rotate it if it leaks. Rate controls: each origin-restricted key accepts at most 120 event-ingest requests a minute from one visitor IP and 6,000 a minute per key; excess requests answer <code>429 rate_limited</code> with <code>Retry-After: 60</code>. An unrestricted server key has no per-IP limit; it gets ${serverRateLimit} combined units a minute per key, counting one for each request and one for each event it carries (engagement updates count the same way), and excess requests also answer <code>429 rate_limited</code> with <code>Retry-After: 60</code>. Set the self-hosted <code>SERVER_INGEST_RATE_LIMIT</code> variable to change that per-minute budget, or <code>0</code> to turn it off. A request that costs more than the whole budget is always refused, so keep it at 501 or more for full 500-event batches. Browser-key limits stay fixed. The counters live in memory in each bucket and start again when the bucket restarts. Never put the admin token or a read key in a browser page. Origin and rate settings are additive: older keys have <code>origins: null</code> and keep working from any origin.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/ingest-keys<span class="who">admin</span></div>
<p>Lists the keys without their secrets: <code>id</code>, <code>label</code>, <code>prefix</code> (the start of the key), <code>origins</code>, <code>interactions</code>, <code>createdAt</code> and <code>lastUsedAt</code> (updated at most once a minute).</p>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket/ingest-keys/:id<span class="who">admin</span></div>
<p>Revokes one key; it gets <code>401</code> at once. A bucket with no keys left keeps its data but accepts no events until a key is made.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/rotate-key<span class="who">admin</span></div>
<p>Revokes <strong>every</strong> ingest key of the bucket and returns one new one (optional <code>label</code>, <code>origins</code> and <code>interactions</code>), for when a key may have leaked and you do not know which.</p>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket<span class="who">admin</span></div>
<p>Deletes the bucket with all its events, counts and keys. Cannot be undone.</p>

<h2 id="ingest">Send events</h2>
<div class="ep"><span class="m POST">POST</span>/v1/events<span class="who">ingest key</span></div>
<p>The key can also go in <code>?key=</code> for <code>navigator.sendBeacon</code>, which cannot set headers. CORS is open, so browsers can send directly.</p>
<p>The body is one event, an array of events, or <code>{"events": [...]}</code>:</p>
<pre><code>curl -X POST ${o}/v1/events -H "authorization: Bearer $INGEST_KEY" -d '[
  {"name": "user_signed_up", "distinctId": "u_123", "props": {"plan": "free"}},
  {"name": "export_run", "ok": false, "reason": "timeout", "value": 1240}
]'
{"accepted":2,"duplicates":0}</code></pre>
<table>
<tr><th>Field</th><th>Type</th><th></th></tr>
<tr><td><code>name</code></td><td>string, required</td><td>1–100 characters: letters, digits and <code>_ . : / -</code>, starting with a letter or digit; or <code>$pv</code>, the built-in <a href="#pageviews">page view</a></td></tr>
<tr><td><code>type</code></td><td><code>"gauge"</code>, <code>"timing"</code> or <code>"counter"</code></td><td><code>counter</code>: <code>value</code> is the increment to count; see <a href="#counters">counters and measurements</a>. <code>gauge</code>: a reading such as total users, which needs a <code>value</code>; see <a href="#gauges">gauges</a>. <code>$pv</code> cannot be a gauge. Leave <code>type</code> out for an event counted once whose <code>value</code> is a measurement</td></tr>
<tr><td><code>expectedInterval</code></td><td>duration</td><td>Optional producer-declared <a href="#freshness">freshness monitor</a>: milliseconds, or a compact duration such as <code>"30s"</code>, <code>"5m"</code>, <code>"1h"</code> or <code>"7d"</code> (at most 3650 days). <code>expectedIntervalMs</code> is the numeric form</td></tr>
<tr><td><code>grace</code></td><td>duration</td><td>Extra time before the event is stale; defaults to 0 and needs <code>expectedInterval</code>. <code>graceMs</code> is the numeric form</td></tr>
<tr><td><code>ok</code></td><td>boolean</td><td>Optional outcome; counted as <code>ok</code> / <code>fail</code> and gives <code>successRate</code>. Leave out (or send <code>null</code>) for events that are only counted; see <a href="#outcomes">With or without an outcome</a></td></tr>
<tr><td><code>reason</code></td><td>string</td><td>Why it failed, 1 to ${LIMITS.maxReasonLength} characters; counted per reason (at most ${LIMITS.maxReasonsPerEventName} distinct reasons per event name, see the limits below)</td></tr>
<tr><td><code>value</code></td><td>number</td><td>A measurement such as a duration in ms, summed and averaged; on an explicit counter, also the increment added to <code>total</code>. Its magnitude is at most ${LIMITS.maxValue} on ingest and import. On live ingest an explicit counter's value must be nonnegative (zero and fractions are allowed); use a gauge for a reading that goes up and down. A timing value must also be nonnegative. Negative measurements on untyped events and gauge readings stay valid, and imports keep historical negative counter increments</td></tr>
<tr><td><code>unit</code></td><td><code>"ms"</code></td><td>Timings only; optional and defaults to <code>"ms"</code>. Any other unit is rejected; see <a href="#timings">timings</a></td></tr>
<tr><td><code>histogram</code></td><td><code>"v1"</code></td><td>Timings only; optional and defaults to <code>"v1"</code>. Any other version is rejected; see <a href="#timings">timings</a></td></tr>
<tr><td><code>distinctId</code></td><td>string</td><td>User or entity id, up to ${LIMITS.maxDistinctIdLength} characters; kept on raw events and counted once per UTC day as a <a href="#uniques">unique visitor</a></td></tr>
<tr><td><code>ip</code></td><td>string</td><td>The visitor's IPv4 or IPv6 address, for counting <a href="#uniques">unique visitors</a> from a server. Hashed with the day's salt and then dropped, never stored. Required on <code>$pv</code> sent from a server; ignored on browser requests</td></tr>
<tr><td><code>exp</code></td><td>object</td><td>Experiment assignments, experiment key to variant key, at most 5; required (exactly one) on the built-in <code>$exp</code> exposure event and refused on gauges, timings and monitored events. Used only for <a href="#experiments">experiment</a> counts, not stored on the raw event</td></tr>
<tr><td><code>web</code></td><td>object</td><td>Optional on <code>$pv</code> and ordinary counted custom events: page, attribution and audience context, normalized and stored separately from <code>props</code>; see <a href="#pageviews">Page views</a></td></tr>
<tr><td><code>props</code></td><td>object</td><td>Up to ${LIMITS.maxProps} flat keys (<code>[A-Za-z0-9_-]</code>); values are strings (up to ${LIMITS.maxPropStringLength} characters), numbers, booleans or null</td></tr>
<tr><td><code>ts</code></td><td>time</td><td>When it happened; up to 7 days back and 5 minutes ahead. Defaults to receive time. Older events go to <a href="#import">import</a></td></tr>
<tr><td><code>idempotencyKey</code></td><td>string</td><td>Optional opaque key of 1 to ${LIMITS.maxIdempotencyKeyLength} characters. Collapses identical retries for 24 hours from first acceptance, scoped to the bucket and its current generation, and reports them in <code>duplicates</code>. Reusing a key with different normalized content is a <code>400 invalid_events</code> error with an indexed <code>details</code> entry, and nothing in the batch is stored. A server-assigned <code>ts</code> is ignored when comparing, and so are a browser <code>$pv</code>'s request-derived audience and edge geography dimensions; explicit server-sent <code>web.userAgent</code>, <code>web.country</code> and <code>web.region</code> remain content. Events without a key are unchanged.</td></tr>
</table>
<p>Up to ${LIMITS.maxBatch} events and ${kb} KB per request. Unknown fields are rejected. If any event is invalid, <strong>nothing in the batch is stored</strong> and the response lists each bad event's <code>index</code> (the first 20). An ingest key over its rate limit answers <code>429 rate_limited</code> with <code>Retry-After: 60</code> and stores nothing. A bucket being deleted answers <code>409 bucket_deleting</code>. Returns <code>202 {"accepted": n, "duplicates": m}</code>: <code>accepted</code> counts newly stored events and <code>duplicates</code> counts identical keyed retries collapsed into earlier acceptances. Duplicates add no rollups, raw events, archive entries, live notifications or usage receipts. The deduplication window is 24 hours from first acceptance; after it a key may be used again, and deleting and recreating a bucket starts a new generation and window. Imports use the same key rules; unkeyed imports still count each time. Existing buckets create the deduplication table automatically when opened, with no manual migration or configuration; events without a key behave exactly as before.</p>
<p><strong>Event name and failure reason limits.</strong> A bucket holds at most ${LIMITS.maxEventNamesPerBucket} distinct event names and at most ${LIMITS.maxReasonsPerEventName} distinct failure reasons per event name. A new event name past the limit is rejected with <code>400 invalid_events</code> and an indexed <code>details</code> entry; nothing in that batch is stored. The message asks to move the variable part into <code>props</code>. Names already stored keep working, including in a bucket already over the limit after an upgrade, and deleting an event name's data with <code>DELETE /v1/buckets/:bucket/events?name=…</code> frees its place. Renaming an event means sending a new name, which counts as a new name; old names keep their place until deleted. Imports and restores of archived events follow the same name and reason rules as live ingest. Existing failure reasons keep their own rows. A new reason past the limit is counted in the rollups under the reserved <code>other</code> row, returned by <code>breakdown?by=reason</code> with key <code>"other"</code> and <code>"other": true</code>, while the raw event keeps its own reason; <code>total</code>, <code>ok</code>, <code>fail</code> and <code>successRate</code> stay exact, and a real reason literally named <code>other</code> stays a separate row. The dashboard warns at 80% of either limit.</p>
<p>The <a href="https://www.npmjs.com/package/opencounter"><code>opencounter</code></a> package (Node 18+, Workers, Deno, Bun, browsers; no dependencies) batches, retries on network errors, 429 and 5xx with backoff for up to an hour, honors <code>Retry-After</code> on 429, adds an idempotency key so retries never count twice, can keep undelivered events across restarts, reports events it cannot deliver to <code>onError</code>, and flushes on shutdown. <code>key</code> is required; <code>endpoint</code> defaults to <code>https://opencounter.app</code>, so set it when you run your own Worker:</p>
<pre><code>npm install opencounter</code></pre>
<pre><code>import { createClient } from "opencounter";
const counter = createClient({ key: INGEST_KEY${o === "https://opencounter.app" ? "" : `, endpoint: "${o}"`} });
counter.track("user_signed_up", { distinctId: user.id, props: { plan: "free" }, idempotencyKey: "signup-123" }); // ordinary event
counter.increment("whois_inserted", 618); // explicit counter increment (omitted = 1, 0 is kept)
counter.heartbeat("whois_worker", { expectedInterval: "5m" }); // liveness with freshness monitor
counter.result("import_csv", ok, { reason: ok ? undefined : "invalid_csv" }); // outcome with optional reason
counter.gauge("users_total", 12873, { expectedInterval: "5m", grace: "1m" });
counter.timing("request_duration", 350); // ms histogram sample
await counter.shutdown();</code></pre>
<p>The SDK helpers mirror the wire fields: <code>increment(name, amount, options)</code> sends an explicit <code>"type": "counter"</code> event, defaults the amount to 1, keeps zero, and forwards <code>ts</code>, <code>props</code> and <code>idempotencyKey</code>; <code>heartbeat(name, options)</code> sends a counted event with <code>expectedIntervalMs</code>/<code>graceMs</code> and forwards <code>ts</code>, <code>props</code> and <code>idempotencyKey</code>; <code>result(name, ok, options)</code> reuses the ordinary outcome path.</p>
<ul>
<li><strong>Counts</strong> are <code>total</code>: one per ordinary event, or the explicit increment amount on a counter event. A duration on an ordinary <code>track</code> event is a measurement and does not inflate <code>total</code>.</li>
<li><strong>Sample values</strong> are measurements: a gauge's latest reading, a numeric <code>value</code> on an ordinary or outcome event (summed and averaged), or a timing histogram sample.</li>
<li><strong>Success rates</strong> are <code>ok / (ok + fail)</code> over only events that carried <code>ok</code>. <code>result(name, false, { reason: "timeout" })</code> counts as one failure and one reason entry; events without <code>ok</code> do not affect the rate.</li>
</ul>
<table>
<tr><th>Option</th><th>Default</th><th></th></tr>
<tr><td><code>key</code></td><td>required</td><td>The bucket's ingest key</td></tr>
<tr><td><code>endpoint</code></td><td><code>https://opencounter.app</code></td><td>Base URL of your own Worker</td></tr>
<tr><td><code>flushAt</code></td><td>50</td><td>Send once this many events are queued (at most ${LIMITS.maxBatch})</td></tr>
<tr><td><code>flushIntervalMs</code></td><td>5000</td><td>Send queued events after this long; <code>0</code> turns the timer off</td></tr>
<tr><td><code>maxQueueSize</code></td><td>10000</td><td>Events beyond this are dropped while the server is unreachable or refusing events</td></tr>
<tr><td><code>maxRetryAge</code></td><td><code>"1h"</code></td><td>How long an event is retried after it was queued, as milliseconds or a duration such as <code>"30m"</code>; at most <code>"24h"</code></td></tr>
<tr><td><code>maxAttempts</code></td><td>no cap</td><td>Optional cap on tries per event, on top of <code>maxRetryAge</code></td></tr>
<tr><td><code>autoIdempotencyKey</code></td><td><code>true</code></td><td>Give each event without an <code>idempotencyKey</code> a generated one, so retries are never counted twice</td></tr>
<tr><td><code>storage</code></td><td>memory only</td><td><code>{ load(), save(data) }</code> that keeps undelivered events across restarts</td></tr>
<tr><td><code>disabled</code></td><td><code>false</code></td><td>Makes every call a no-op, for tests and local development; <code>key</code> may then be empty</td></tr>
<tr><td><code>onError</code></td><td><code>console.warn</code></td><td>Called with the error and how many events were dropped</td></tr>
<tr><td><code>fetch</code></td><td>global <code>fetch</code></td><td>A custom fetch</td></tr>
</table>
<p>Automatic retries back off: the first waits <code>flushIntervalMs</code>, each later one twice as long, up to one minute, with ±20% jitter; after a <code>429</code> they wait at least <code>Retry-After</code>. New events keep queueing meanwhile, up to <code>maxQueueSize</code>. <code>await counter.flush()</code> sends what is queued now, without that wait. An event is retried for <code>maxRetryAge</code> from when it was queued and keeps its original <code>ts</code>; after that it is reported to <code>onError</code>. In a Worker, set <code>flushIntervalMs: 0</code> and call <code>ctx.waitUntil(counter.flush())</code> at the end of each request.</p>
<p>Every event the SDK sends carries an <code>idempotencyKey</code>: yours when you pass one, otherwise a generated one, so a retry of a request whose response was lost is collapsed by the server instead of counted twice. Each keyed event keeps a small record on the server for 24 hours; a very high-volume sender that prefers an occasional double count can set <code>autoIdempotencyKey: false</code>.</p>
<p>With <code>storage</code>, the client saves the queue after a failed send and at <code>shutdown()</code>, clears it once everything is delivered, and sends saved events first when the next client starts; saved events past <code>maxRetryAge</code> are reported and dropped. <code>data</code> is an opaque string, and both methods may return a promise. Use one file per process in Node, or <code>localStorage</code> in a browser (lower <code>maxQueueSize</code> there, it holds about 5 MB):</p>
<pre><code>storage: {
  load: () =&gt; { try { return readFileSync(file, "utf8"); } catch { return null; } },
  save: (data) =&gt; { writeFileSync(file + ".tmp", data); renameSync(file + ".tmp", file); },
}</code></pre>

<h3 id="counters">Counters and measurements</h3>
<p>Without <code>type</code>, every event counts once in <code>total</code>. Its <code>value</code> is then a measurement, such as a duration in ms, and is summed and averaged without changing the count. Send <code>"type": "counter"</code> when <code>value</code> itself is the amount to count: <code>total</code> increases by <code>value</code>, or by 1 when <code>value</code> is omitted. A zero value adds zero. This choice is per event, so one batch can hold counted events, explicit counters and gauges.</p>
<p>An explicit counter's <code>value</code> must be a finite nonnegative number: zero and fractions are allowed, and a negative value is rejected with <code>400 invalid_events</code>; the SDK's <code>increment()</code> throws a <code>TypeError</code>. Use a <code>gauge</code> for a number that goes up and down, such as queue depth. Negative values remain valid on untyped measurements and gauge readings. Imports accept historical explicit counter increments that are negative so existing data restores with its original totals, and stored or archived events written before this rule stay readable and exportable unchanged.</p>
<p><code>ok</code>, <code>fail</code> and <code>successRate</code> still count the events that carried an outcome, averages still use the events that carried a value, and usage accounting still counts received events; none of them uses the weighted <code>total</code> as a sample count.</p>
<p>Every <code>value</code> — an ordinary measurement, gauge reading, timing sample or explicit counter increment — has magnitude at most ${LIMITS.maxValue}, both live and on import. A stored value sum that is not finite (from older data written before this limit) saturates to ±<code>Number.MAX_VALUE</code> (<code>1.7976931348623157e308</code>) when updated and read, so responses remain valid JSON and new events can still be stored in that slot.</p>
<p>If one event name receives both an explicit counter (<code>type: "counter"</code>) and an untyped event with a <code>value</code>, its <code>total</code> mixes increments and counts. The events are still accepted, and the name is marked with <code>mixed: true</code> (and its recorded <code>kinds</code>) in the <code>names</code> and <code>series</code> responses and in MCP's <code>list_events</code> and <code>query_series</code>; the dashboard's events table shows a <code>mixed</code> warning on that row. Untyped events without a <code>value</code> next to explicit counters stay quiet, and gauge/timing conflicts are still rejected. Names stored before kinds were recorded stay unknown and do not warn until new events show a mix. To fix the producer, send the name one way consistently: <code>"type": "counter"</code> (or <code>counter.increment</code>) for amounts added to <code>total</code>, or omit <code>type</code> (or use <code>counter.track</code>) for measurements; <code>valueSum</code> remains the numeric sum of supplied values. Deleting the event name's data clears its recorded kinds.</p>
<p><code>total</code> is therefore a sum of increments, not a universal event count: one for an ordinary event, but the producer's own unit for an explicit counter. Across a whole bucket or project those units can mix, so the bucket-wide <code>total</code> is a weighted sum rather than the number of events. The series API can return the unweighted accepted-entry count as <code>submissionCount</code>; the dashboard's all-events <b>Events</b> number and the default all-events embedded chart use it. <code>ok</code> and <code>fail</code> remain event counts.</p>
<p>Aggregate data written before this change is not rewritten: explicit counter events were then indistinguishable from untyped ones in the stored counts, so their old totals remain event counts. A long-lived series can therefore show event counts before the upgrade and increment sums after it. A client that explicitly sends <code>"type": "counter"</code> but uses <code>value</code> as a measurement should omit <code>type</code>; one that wants the amount accumulated can keep sending it. When reading series across that upgrade or from legacy sample-style producers, select the numeric sum explicitly: <code>total</code> is the explicit increment total (or one per ordinary event), while <code>valueSum</code> is the numeric sum of supplied <code>value</code> samples; the MCP <code>estimate_queue_completion</code> tool exposes this as <code>completionMetric</code>/<code>arrivalMetric</code> (<code>"total"</code> or <code>"valueSum"</code>).</p>

<h3 id="outcomes">With or without an outcome</h3>
<p><code>ok</code> is optional. Send it for things that can succeed or fail (a payment, an export, a job); leave it out for things that simply happen (a page view, a click, a signup). <code>counter.track()</code> sends no <code>ok</code>; <code>success()</code>, <code>failure()</code> and <code>result()</code> do.</p>
<pre><code>{"name": "page_view"}                                  // counted only
{"name": "checkout", "ok": true}                       // a success
{"name": "checkout", "ok": false, "reason": "declined"} // a failure</code></pre>
<ul>
<li>An event without <code>ok</code> adds to <code>total</code> and to neither <code>ok</code> nor <code>fail</code>, so <code>total</code> can be more than <code>ok + fail</code>.</li>
<li><code>successRate</code> is <code>ok / (ok + fail)</code>, so events without <code>ok</code> do not lower or raise it. It is <code>null</code> while a name has no <code>ok</code> or <code>fail</code> at all, and the dashboard shows "—".</li>
<li>One name may mix both: <code>successRate</code> then covers only the events that carried <code>ok</code>.</li>
<li>The dashboard shows the success rate and failures with a trend line each; events without an outcome count as no status (<code>total − ok − fail</code>).</li>
<li>A <code>status</code> filter of <code>ok</code> or <code>fail</code> leaves out events without <code>ok</code>; <code>all</code>, the default, keeps them.</li>
</ul>

<h3 id="gauges">Gauges</h3>
<p>Some numbers are a reading, not a count: total users, queue depth, disk used. Send them as <code>{"name": "users_total", "type": "gauge", "value": 12873}</code>, as often as you like. Once a name has been sent as a gauge, it stays one. Readings are never added up: each series point holds the latest reading up to the end of its interval, carried forward until the next, and <code>lastValue</code> in the summary and in <code>names</code> is the latest reading. A project adds up its buckets' latest readings. Every tier of counts keeps the latest reading per slot, so gauge history lasts as long as they do.</p>

<h3 id="freshness">Freshness monitors</h3>
<p>An event can have an expected reporting interval and grace per bucket. With <code>expectedIntervalMs</code> 300000 and <code>graceMs</code> 60000, a sample at 12:00 is fresh until 12:06 and stale at 12:06. The newest event time is kept independently of raw events and rollup retention, and only moves forward: importing an older event neither moves it back nor makes that old sample look new. Each <code>names</code> row carries <code>lastSeenAt</code>, <code>staleAt</code>, <code>expectedIntervalMs</code>, <code>graceMs</code> and <code>state</code>: <code>never_seen</code>, <code>fresh</code>, <code>stale</code> or <code>unmonitored</code>. Monitoring itself is optional; failed sends and failed reads simply produce no newer sample and are never confused with a successful zero reading. In a project the state is conservative: a stale or missing bucket makes the merged event stale, or never_seen when none of its monitored buckets has reported yet; the tightest interval and grace are shown.</p>
<p>Producers can declare their interval on each event, as in <code>counter.gauge("pool_size", 0, { expectedInterval: "5m", grace: "1m" })</code> or <code>counter.heartbeat("whois_worker", { expectedInterval: "5m" })</code>. A heartbeat is an ordinary counted liveness event with those monitor fields: use one stable name per service or worker role, not one per process ID, so beats share one series; repeated identical configuration updates the monitor only when it changes. A manager's setting wins over later producer declarations; clearing a monitor turns it off until a manager sets it again. The dashboard shows a dash before the first sample, a real zero for a fresh zero reading, and a muted last reading with its age when stale. Each monitored event also shows its latest activity in the <b>Last seen</b> column and an overdue (stale) state once <code>staleAt</code> passes.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/monitoring<span class="who">admin or API key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/monitoring<span class="who">admin · project key</span></div>
<p>Lists the bucket's monitors. With <code>?name=</code>, returns one, or <code>404 monitoring_not_found</code>. A project lists the monitors of each of its buckets together, every row with its <code>bucket</code>, by event name.</p>
<div class="ep"><span class="m PUT">PUT</span>/v1/buckets/:bucket/monitoring<span class="who">admin · manage key</span></div>
<p>Creates or replaces one monitor. Body: <code>name</code> (or <code>?name=</code>), <code>expectedInterval</code>/<code>expectedIntervalMs</code>, optional <code>grace</code>/<code>graceMs</code> and optional <code>type</code> for an event not seen yet. Durations normalize to milliseconds; invalid settings answer <code>400 invalid_monitoring</code>.</p>
<pre><code>curl -X PUT ${o}/v1/buckets/myapp/monitoring -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"pool_size","type":"gauge","expectedInterval":"5m","grace":"1m"}'
{"bucket":"myapp","name":"pool_size","type":"gauge","expectedIntervalMs":300000,"graceMs":60000,
 "lastSeenAt":null,"staleAt":null,"state":"never_seen"}</code></pre>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket/monitoring<span class="who">admin · manage key</span></div>
<p>Clears one monitor, named in the body or <code>?name=</code>. The last observed time is kept; the event becomes <code>unmonitored</code>.</p>
<h3 id="timings">Timings and percentiles</h3>
<p>Numeric <code>track(name, {"value": 350})</code> events stay counters: their value is summed and averaged. For a distribution such as latency, send a timing with <code>"type": "timing"</code> and a finite nonnegative millisecond <code>value</code> (the SDK's <code>counter.timing("request_duration", 350)</code> sends this wire format):</p>
<pre><code>{"name": "request_duration", "type": "timing", "value": 350, "unit": "ms", "histogram": "v1"}</code></pre>
<ul>
<li><code>unit</code> and <code>histogram</code> are optional on the wire and default to <code>"ms"</code> and <code>"v1"</code>. Only those values are accepted today; anything else is rejected with <code>400 invalid_events</code>. The bucket remembers them per timing name and rejects a later event asking for a different version or unit instead of mixing bins. Stored timing names with an unknown version or unit stay readable: count, sum and mean remain, while percentiles are null, <code>incompatible: true</code>, and <code>approximate: false</code>.</li>
<li>Timing events count as events for totals, outcomes, visitors, usage accounting and <code>names</code>, but a name cannot mix types. A stored gauge name refuses timing events, a stored counter name refuses timings, and a stored timing name refuses counters and gauges; the whole batch is rejected with nothing stored.</li>
<li><strong>Boundaries, version v1 (ms, inclusive lower edges):</strong> <code>${timingBounds}</code>. The last edge starts the overflow bin. A sample equal to an edge goes in the bin starting there; zero and exact edges are exact. P50/P95/P99 are nearest-rank percentiles over merged bins (the 95th percentile of 100 samples is the 95th value) and report the lower edge of the bin holding that rank. They are estimates: within 25% below the sample for samples of 1 ms or more and within 1 ms below for samples under 1 ms; non-empty timing summaries set <code>approximate: true</code>. Samples of 3,600,000 ms (1 hour) and above count in the overflow bin; count, sum and mean stay exact, and a percentile landing in overflow reports 3,600,000 ms as a lower bound.</li>
<li>No samples are kept for quantiles. Each event updates one sparse bin row in every count tier covering its time (<code>5m</code>, <code>1h</code>, <code>1d</code>), kept and purged with that tier. The v1 histogram has 68 bins (67 finite plus overflow), so a timing name costs at most 68 bin rows per name and slot per tier; empty bins take none. Percentiles over older ranges read the hourly or daily bins. Responses carry sparse <code>bins</code> (bin index -> count) on each point and summary so clients can merge them; merging projects sums bins before recomputing percentiles, never averages percentiles, and with incompatible versions or units returns <code>incompatible: true</code> and null percentiles.</li>
<li>An empty timing interval returns <code>timing.count: 0</code>, <code>sum: 0</code>, and <code>mean</code>, <code>p50</code>, <code>p95</code>, <code>p99</code> as <code>null</code>; non-timing series return <code>timing: null</code>. Raw timing samples (their <code>value</code> is the sample) are kept only within raw retention for event listing and property breakdowns: unconfigured property filtering works only while raw events remain, while series percentiles persist in the rollups.</li>
</ul>

<h3 id="import">Import past events</h3>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/import<span class="who">admin · manage key</span></div>
<p>Brings in history from another tool, or events a client held longer than 7 days. The body and limits are those of <a href="#ingest">Send events</a>, except that every event needs a <code>ts</code>, which may reach back as far as the bucket keeps daily counts (forever by default, at most 3650 days). An ingest key or a read-only key cannot import.</p>
<pre><code>curl -X POST ${o}/v1/buckets/myapp/import -H "authorization: Bearer $ADMIN_TOKEN" -d '[
  {"name": "user_signed_up", "ts": "2026-03-02T09:30:00Z"},
  {"name": "export_run", "ok": false, "reason": "timeout", "ts": "2026-03-02T10:05:00Z"}
]'
{"bucket":"myapp","accepted":2,"raw":0,"duplicates":0}</code></pre>
<ul>
<li>Each event is counted into every tier that still covers its time: 5-minute counts within their retention, hourly within theirs, daily as far back as they reach. Charts of older ranges read the coarser tier, and hourly or daily intervals read the hourly or daily counts, with the partial hours at either end of the range taken from the finer counts.</li>
<li>It is kept as a raw event, for property discovery and unconfigured property breakdowns, only within raw retention. <code>raw</code> in the response is how many were. Configured property rollups still aggregate imported events at or after their start.</li>
<li>A <code>distinctId</code> counts as a <a href="#uniques">unique visitor</a> only within the last 7 days; older days get no visitor counts.</li>
<li>An event older than the bucket's daily counts is refused with its <code>index</code>, and then nothing in the batch is stored.</li>
<li>Imports accept historical explicit counters with negative values, keeping their original totals when restoring existing data; live ingest and the SDK reject negative increments.</li>
<li>Imports add to the counts. Without <code>idempotencyKey</code>, sending the same events twice counts them twice, so import each range once. Keyed events share the same 24-hour deduplication as live ingest (across both endpoints) and are reported in <code>duplicates</code>; a conflicting key is rejected with an indexed <code>details</code> error and nothing is stored.</li>
</ul>
<p>Returns <code>200 {"bucket", "accepted", "raw", "duplicates"}</code>, where <code>accepted</code> and <code>raw</code> count newly stored events and <code>duplicates</code> counts collapsed retries. Send more than ${LIMITS.maxBatch} events in several requests.</p>

<h2 id="query">Query</h2>
<p>All read endpoints take the admin token. Those marked <em>API key</em> also take a read-only key for the same bucket. Time ranges are <code>from</code> / <code>to</code>, or <code>range</code> (<code>30m</code>, <code>6h</code>, <code>24h</code>, <code>7d</code>, up to <code>400d</code>) counting back from <code>to</code> or now.</p>
<p><strong>Raw scan limits.</strong> Reads that inspect raw events — a property breakdown or property-key list, a stat, chart series, comparison or alert window with property filters, or a range-wide unique count — may scan at most ${scanRows} candidate raw rows in one scan. A configured <a href="#property-rollups">property rollup</a> answers whole slots without scanning them; only their raw edge or pre-activation portions count here. Time-range candidates are counted first through the <code>(name, ts)</code> or <code>(ts)</code> covering index, reading at most one row past the bound; property filters do not reduce the count because properties are not indexed. The raw scans of one stats, charts-data, compare or overview request share a ${scanBudgetRows}-row budget per bucket; a read that inspects the same candidate set in several aggregation passes charges each pass against that budget. Overview range visitors have a separate budget of the same size, so they never use up that of the stats. Over either bound no partial number is presented as complete: breakdowns, property lists and ad-hoc comparisons answer <code>400</code> with <code>raw_scan_limit_exceeded</code> or <code>raw_scan_budget_exceeded</code>, stats mark only affected cards unavailable with <code>scanError</code>, chart data carries a per-chart <code>error</code>, overview range visitors carry <code>uvRangeError</code>, and filtered alert evaluations become unavailable without firing or recovering. Unfiltered names, series and stats read stored rollups and are unaffected.</p>

<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/names<span class="who">admin or API key</span></div>
<p>Event names with type (<code>counter</code>, <code>gauge</code> or <code>timing</code>), <code>mixed</code> (true when the name received both explicit counters and untyped events with a value), <code>kinds</code> (recorded uses: <code>explicit_counter</code>, <code>untyped_value</code>, <code>untyped</code>, <code>gauge</code> or <code>timing</code>; empty for names stored before kinds were kept), total, ok, fail, last seen time, <code>uniques</code> (<a href="#uniques">unique visitors</a>), <code>timing</code> (timing statistics for timing events, null otherwise; see <a href="#timings">timings</a>) and <code>reasonCount</code> (distinct failure reasons recorded for the name), most frequent first. Default range: last 7 days. <code>limit</code> up to 1000 (default 100).</p>

<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/series<span class="who">admin or API key</span></div>
<p>Counts per interval. See <a href="#series">Series</a>.</p>

<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/overview<span class="who">admin or API key</span></div>
<p>Everything the dashboard shows for a range, in one request: <code>series</code> (for <code>name</code>, or every event), <code>prev</code> (the summary of the same span just before), <code>names</code>, <code>active</code> (the compact rolling active-visitor field: <code>asOf</code>, <code>windowSeconds</code>, <code>activeVisitors</code>, <code>pageviews</code> and <code>coverage</code>, independent of the historical range), <code>perEvent</code> (the series of the 12 most frequent events), <code>reasons</code> (failure reasons of the event in <code>name</code>, or else of the event that failed most, with its distinct-reason <code>used</code> count), <code>limits</code> (the bucket's event-name and failure-reason limits, with the current name count for dashboard warnings), <code>marks</code>, <code>uv</code> and <code>uvNames</code> (daily <a href="#uniques">unique visitors</a>), <code>pv</code> (the built-in <code>$pv</code> event per UTC day with its visitors, over at least the last 7 days; null on a public or share page of a day or less), <code>uvRange</code> (for a range of a day or less, its visitors counted from raw events: <code>total</code> and per-name <code>names</code>; null where raw events do not cover it or the scan is refused, with <code>uvRangeError</code> carrying the scan <code>code</code> and <code>message</code> (plus affected <code>buckets</code> in a project overview)), <code>stats</code> and <code>recent</code> (the 8 newest raw events). Takes <code>range</code> or <code>from</code>/<code>to</code>, <code>interval</code>, <code>tz</code>, <code>name</code> and <code>include</code> as <a href="#series">Series</a> does, and <code>compare</code> with <code>timeZone</code> as <a href="#stats">Stats</a> does. An API key gets <code>recent: null</code>. The response also carries <code>from</code>, <code>to</code>, <code>rawFrom</code> (how far back raw events reach) and <code>uvFrom</code> (from when visitors are known).</p>

<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/breakdown<span class="who">admin or API key</span></div>
<p><code>name</code> plus <code>by</code>:</p>
<ul>
<li><code>by=reason</code> (default): failure reasons, from the counts, any range. Reasons past the per-event limit are grouped in a reserved row with key <code>"other"</code> and <code>"other": true</code>; a real reason named <code>other</code> stays a separate row without that flag.</li>
<li><code>by=prop:&lt;key&gt;</code>: counts per property value, exactly from a configured <a href="#property-rollups">property rollup</a> where possible and otherwise from raw events. A <code>null</code> key counts events without that property.</li>
</ul>
<p><code>limit</code> caps the rows, up to 500 (default 50). With <code>by=prop:&lt;key&gt;</code>, <code>where</code> keeps only events whose properties match a JSON object of up to 3 exact values (keys of 1 to 50 characters), so you can drill in one level at a time. <code>rawFrom</code> says how far back raw events reach; counts before it are not included. A current-retention cutoff inside the range and no more than 10 seconds after its start is reported as the start, because the request and bucket clocks are read moments apart. The response <code>source</code> is <code>rollup</code>, <code>mixed</code> or <code>raw</code>: mixed means property rows covered whole slots and raw events filled incomplete edge slots. <code>rollupFrom</code> is the configured aggregation start when there is one. A property scan over the row limit answers <code>400 raw_scan_limit_exceeded</code> and no partial rows; use a shorter range.</p>
<pre><code>curl "${o}/v1/buckets/myapp/breakdown?name=user_signed_up&amp;by=prop:plan&amp;range=7d" \\
  -H "authorization: Bearer $KEY"
{"rows":[{"key":"free","total":120,"ok":0,"fail":0,"successRate":null}, …]}</code></pre>

<pre><code>curl "${o}/v1/buckets/myapp/breakdown?name=checkout&amp;by=prop:country&amp;where=%7B%22plan%22%3A%22pro%22%7D" \\
  -H "authorization: Bearer $KEY"
{"by":"prop:country","where":{"plan":"pro"},"source":"raw","rawFrom":"…","rows":[{"key":"DE","total":42,…}, …]}</code></pre>
<p>Raw-backed property rows also carry <code>uniques</code>, the visitors who sent those events (see <a href="#uniques">Unique visitors</a>). <code>uniquesFrom</code> says from when visitors are known; it is null, and <code>uniques</code> is null, for events stored before visitors were recorded. Rollup-backed rows do not record visitor identities and return <code>uniques: null</code>. For an A/B test over raw history, send the variant as a property on both the exposure and the conversion event, then divide conversion visitors by exposure visitors per variant:</p>
<pre><code>curl "${o}/v1/buckets/myapp/breakdown?name=paywall_viewed&amp;by=prop:variant&amp;range=14d" -H "authorization: Bearer $KEY"
curl "${o}/v1/buckets/myapp/breakdown?name=subscribed&amp;by=prop:variant&amp;range=14d" -H "authorization: Bearer $KEY"
{"rows":[{"key":"A","total":61,…,"uniques":48},{"key":"B","total":70,…,"uniques":59}]}</code></pre>
<p>With <code>source=archive</code>, a property breakdown reads events archived to R2 instead (see <a href="#archive">Archive</a>), for ranges older than raw retention. It reads at most 1000 archive objects per request.</p>

<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/props<span class="who">admin or API key</span></div>
<p>The property keys sent with event <code>name</code>, most used first, from raw events. Takes the same range and <code>where</code> as the breakdown; <code>limit</code> up to 100 (default 25). It has the same raw scan row limit as a property breakdown and answers the same explicit error rather than partial keys.</p>
<pre><code>{"source":"raw","rawFrom":"…","keys":[{"key":"plan","total":310},{"key":"country","total":290}]}</code></pre>

<h3 id="property-rollups">Chosen property rollups</h3>
<p>Property breakdowns, filtered stats and charts, comparisons and alert windows inspect raw events by default, so they reach only as far as raw retention. For a high-volume event whose important properties are known in advance, choose up to ${MAX_PROPERTY_ROLLUP_KEYS} properties per event name to aggregate at write time. The choice is per bucket and event name; nothing is aggregated for other properties or before the choice starts.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/property-rollups<span class="who">admin or API key</span></div>
<p>Lists every configured event as <code>{"name","properties":[{"key","since"}]}</code>, plus the per-event key and per-property value limits. <code>name</code> narrows the list to one event.</p>
<div class="ep"><span class="m PUT">PUT</span>/v1/buckets/:bucket/property-rollups<span class="who">admin · manage key</span></div>
<p>Body <code>{"name":"checkout","properties":["plan","country"]}</code> replaces that event name's list and returns the full settings. Keeping a key preserves its original <code>since</code>; adding one starts it at the write; removing one deletes its rows and cardinality state. Nothing is backfilled. Duplicates, malformed keys and more than the limit answer <code>400</code>.</p>
<pre><code>curl -X PUT "${o}/v1/buckets/myapp/property-rollups" \
  -H "authorization: Bearer $MANAGE_KEY" -H "content-type: application/json" \
  -d '{"name":"checkout","properties":["plan","country"]}'</code></pre>
<p>Every live, imported or late event at or after <code>since</code> updates the 5-minute, hourly and daily rows for each chosen property's exact typed value. Strings, numbers, booleans and null stay distinct: <code>1</code>, <code>"1"</code> and <code>true</code> do not collapse. The first ${MAX_PROPERTY_ROLLUP_VALUES} distinct typed values keep their own rows while their data is retained; later distinct values are grouped in a row with key <code>"other"</code> and <code>"other": true</code>. That row is the exact sum of all overflow values, not one literal value, so weighted totals and outcome counts still add up. Rows purge with their retention tier. Deleting an event name deletes these rows and cardinality state, and a later event of the same name starts fresh. Sending a new name as a rename gives that name its own independent setting.</p>
<p>Reads use the rows only when exact. A breakdown can use the property being broken down (including a drill-down filter on that same key); a stat, comparison input, alert rule or chart series can use one exact property filter. Several different property filters, gauges read with <code>lastValue</code>, unconfigured keys and property-key discovery remain raw reads. Whole slots come from property rows; incomplete edge slots come from raw events while they exist, and grids that would split available slots stay raw. Chart and breakdown responses expose <code>source</code> as <code>rollup</code>, <code>mixed</code> or <code>raw</code>; breakdowns also carry <code>rollupFrom</code>. Project breakdowns merge typed values and grouped overflow rows without collapsing them. Property rows do not record visitor identities, so rollup-backed rows return <code>uniques: null</code>. If exact coverage is impossible the ordinary raw-retention and scan signals (<code>rawFrom</code>, <code>since</code>, <code>limitedFrom</code>, <code>scanError</code> or alert <code>incomplete_data</code>) remain explicit rather than partial data being presented as complete.</p>
<p>The write and storage cost is why this is opt-in. In a local <code>node:sqlite</code> benchmark of 10,000 events over 29 days with short low-cardinality values, one key took about 1.8× baseline write time, added 13,625 rows and about 1.15 MB, and cut an aligned 29-day breakdown from a 9.5 ms raw scan to about 0.5 ms; five keys took about 4.5× write time and added 61,600 rows and about 5.5 MB. Treat those as local trends, not production measurements.</p>

<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/events<span class="who">admin</span></div>
<p>Raw events, newest first. Filter with <code>name</code>; <code>limit</code> up to 500 (default 50). Pass the last event's <code>ts</code> as <code>before</code> for the next page.</p>

<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/inspect<span class="who">admin · manage key</span></div>
<p>The manager-only inspection feed behind the dashboard's <b>Live Inspector</b>: accepted raw events in ingestion order (row id order, so late events stay visible) plus short-lived rejection diagnostics. Filter with <code>name</code>; <code>limit</code> up to 100 (default 50) applies to each list. Read-only keys, ingest keys, public pages and share links cannot use it.</p>
<p>Each accepted row carries <code>eventAt</code>, <code>receivedAt</code>, <code>name</code>, <code>type</code>, <code>status</code>, submitted <code>value</code>, a sanitized <code>payload</code>, and its <code>contribution</code>. The contribution is what that one event added when stored — not the current aggregate. An event without <code>value</code> is a counter increment (<code>total: 1</code>, <code>valueCount: 0</code>); an untyped numeric sample still contributes one event plus its own <code>valueSum</code>, so two <code>export_run</code> duration samples with values 738 and 616 aggregate to 2 events and a value sum of 1354 while each row shows its own sample. An explicit counter counts its value as the increment, so <code>total</code> is that value. A zero gauge has <code>gaugeReading: 0</code> and the latest reading wins; a timing row names its histogram <code>bin</code> and lower <code>edge</code>. The aggregate <code>slot</code> is the finest stored slot the event contributes to.</p>
<p>Payloads contain only validated event fields. Values of property keys that look like credentials (for example tokens, passwords, keys, secrets, sessions or cookies) are replaced with <code>[redacted]</code>. IPs, visitor hashes and keys are never included. Rejection diagnostics carry only a short-lived in-memory <code>batch</code> id, the entry <code>index</code> (<code>-1</code> when the whole body was rejected) and a safe snake-case <code>code</code>; deduplicated retries appear with the code <code>deduplicated</code>, since they are valid input that contributes nothing. Diagnostics are kept to at most 100 entries for at most 15 minutes, never written to storage, and disappear when the bucket's Durable Object restarts. Failed authentication is never attributed to a bucket. <code>history</code> says how far raw events reach and since when diagnostics can be available, so clients can show these limits instead of implying history that does not exist.</p>

<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket/events?name=&lt;name&gt;<span class="who">admin · manage key</span></div>
<p>Deletes the data of exactly one event name in this bucket: raw events, every rollup tier, chosen property rows and cardinality state, failure-reason counts, the event's daily visitor rows, any cached gauge reading and its type metadata. The name goes in the query string because event names may contain slashes. Usage accounting is receipt-based and does not change. The same name can be ingested again afterwards; it starts with a fresh type and history. The call is idempotent: an existing bucket answers <code>200</code> even when the name currently has no local rows, because archived rows may still need hiding.</p>
<p>Archive objects are immutable and are <strong>not</strong> rewritten: copies already inside them physically remain in R2, mixed with other events. Archive reads hide this name's rows up to the deletion watermark, so they cannot resurface through the API, while rows ingested under the same name after the deletion remain visible. The response's <code>archive.filteredThroughId</code> is that watermark and <code>removed</code> says how many local rows went. Bucket-wide visitor counts are recalculated for the days whose visitor identities are still kept; older daily bucket-wide counts cannot be split retroactively.</p>
<pre><code>curl -X DELETE "${o}/v1/buckets/myapp/events?name=test%2Fcheckout" -H "authorization: Bearer $KEY"
{"bucket":"myapp","name":"test/checkout","deletedAt":"…","removed":{"rawEvents":12,…},"archive":{"rewritten":false,"filteredThroughId":4102}}</code></pre>

<h2 id="series">Series</h2>
<table>
<tr><th>Parameter</th><th>Default</th><th></th></tr>
<tr><td><code>name</code></td><td>all events</td><td>Event name</td></tr>
<tr><td><code>interval</code></td><td><code>1h</code></td><td>${intervals} (<code>hour</code> and <code>day</code> also work)</td></tr>
<tr><td><code>range</code> / <code>from</code> / <code>to</code></td><td>last 24 h</td><td>Last 30 days when <code>interval=1d</code></td></tr>
<tr><td><code>tz</code></td><td><code>+00:00</code></td><td>UTC offset for interval boundaries, e.g. <code>+08:00</code>, <code>-05:00</code>, <code>+05:30</code> (a multiple of 5 minutes, at most 14 hours); <code>Z</code> and <code>UTC</code> mean <code>+00:00</code></td></tr>
<tr><td><code>include</code></td><td></td><td>Comma-separated optional metrics to add to every point and the <code>summary</code>: <code>submissionCount</code>, <code>valueMin</code>, <code>valueMax</code>, <code>valueAvg</code>. One or several may be selected; an unknown token answers <code>400 invalid_query</code></td></tr>
</table>
<p>At most 2000 points per request. Empty intervals are returned as zeros. <code>countsFrom</code> is the time from which aggregate counts are complete after retention removals, or null when none were removed; a client must not read a zero before it as proof that nothing happened. Each point and the <code>summary</code> carry <code>total</code>, <code>ok</code>, <code>fail</code>, <code>successRate</code> (ok / (ok + fail), or null), <code>valueSum</code> and <code>valueAvg</code>. The response's <code>type</code> is <code>gauge</code>, <code>counter</code> or <code>timing</code>, <code>mixed</code> is true when the named event received both explicit counters and untyped values, and <code>kinds</code> lists the recorded uses; for a gauge, <code>lastValue</code> is its reading (null for counters and timings). For a timing, each point and the summary also carry <code>timing</code> with <code>count</code>, <code>sum</code>, <code>mean</code>, <code>p50</code>, <code>p95</code>, <code>p99</code>, <code>unit</code>, <code>histogram</code>, <code>approximate</code>, <code>incompatible</code> and sparse <code>bins</code>; empty timing points have null percentiles and mean, and other types have <code>timing: null</code>. Points and the summary also carry <code>uniques</code>; see <a href="#uniques">Unique visitors</a>.</p>
<p><strong>Optional metrics.</strong> Add <code>include=submissionCount,valueMin,valueMax,valueAvg</code> to request any subset (or just one) on every point and in the <code>summary</code>. <code>submissionCount</code> counts accepted event entries after validation, filtering and deduplication, including zero and missing values; two accepted entries in one batch count twice. It is the unweighted event count, separate from the weighted <code>total</code>, HTTP calls and billing usage. Use it when a bucket- or project-wide number of events is needed; <code>total</code> adds explicit counter increments in their own units. <code>valueMin</code>, <code>valueMax</code> and <code>valueAvg</code> cover explicitly supplied numeric values only, including zero, and the average is <code>valueSum / valueCount</code>, never divided by <code>total</code> or averaged across slots. An empty range returns <code>submissionCount: 0</code> and null numeric statistics; submissions without numeric values keep their count and return null statistics. Gauges keep their latest-value semantics in <code>lastValue</code>. Submission counts and mergeable extrema are recorded in every rollup tier at ingestion, including imports and late events, and projects merge them across buckets. Without <code>include</code> the default response is unchanged and still carries <code>valueAvg</code> and <code>valueCount</code>. Historical rollups written before these columns existed are never filled in from sums: a point or summary from them carries <code>coverage: "unavailable"</code>, and one mixing old and new rows carries <code>coverage: "partial"</code>; <code>coverage</code> is omitted when complete, and the affected fields are null or cover only the recorded rows.</p>
<pre><code>curl "${o}/v1/buckets/myapp/series?name=whois_inserted&amp;interval=1h&amp;include=submissionCount,valueMin,valueMax,valueAvg" \\
  -H "authorization: Bearer $KEY"
{"interval":"1h","from":"…","to":"…","points":[{"start":"…","total":1354,"ok":0,"fail":0,"successRate":null,"valueSum":1354,"valueCount":2,"valueAvg":677,"submissionCount":2,"valueMin":616,"valueMax":738}, …],
 "summary":{"total":1354,"ok":0,"fail":0,"successRate":null,"valueSum":1354,"valueCount":2,"valueAvg":677,"submissionCount":2,"valueMin":616,"valueMax":738}}</code></pre>
<pre><code>curl "${o}/v1/buckets/myapp/series?name=export_run&amp;interval=15m&amp;range=6h&amp;tz=%2B08:00" \\
  -H "authorization: Bearer $KEY"
{"interval":"15m","from":"…","to":"…","points":[{"start":"…","total":12,"ok":11,"fail":1,"successRate":0.9167,…}, …],
 "summary":{"total":340,"ok":322,"fail":18,…}}</code></pre>

<h2 id="web-reports">Web reports</h2>
<p><code>GET /v1/buckets/:bucket/web/report</code> is the reusable page-view read for dashboards, server clients and MCP. It aggregates only the normalized <code>$pv</code> scope: no raw page URLs or full referrer URLs, user agents, IP-derived visitor hashes or event rows leave the API.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/web/report<span class="who">admin or API key</span></div>
<pre><code>curl "${o}/v1/buckets/myapp/web/report?range=24h&amp;interval=1h&amp;metrics=pageviews,visitors&amp;by=source&amp;limit=20" \\
  -H "authorization: Bearer $KEY"</code></pre>
<table>
<tr><th>Parameter</th><th>Default</th><th></th></tr>
<tr><td><code>range</code> / <code>from</code> / <code>to</code></td><td>last 24 h</td><td>Last 30 days when <code>interval=1d</code>; ISO times or epoch ms</td></tr>
<tr><td><code>interval</code></td><td><code>1h</code></td><td>${intervals} (<code>hour</code> and <code>day</code> also work), at most 2000 aligned points</td></tr>
<tr><td><code>tz</code> / <code>timezone</code></td><td><code>UTC</code></td><td>Fixed UTC offset such as <code>+08:00</code>, <code>-05:00</code> or <code>+05:30</code>, or an IANA zone such as <code>America/New_York</code>. Named-zone <code>1d</code> points follow local midnight across DST transitions; <code>offsetMinutes</code> is the zone's effective offset at <code>from</code></td></tr>
<tr><td><code>metrics</code></td><td><code>pageviews,visitors</code></td><td>Comma-separated <code>pageviews</code>, <code>visitors</code>, <code>visits</code>, <code>views_per_visit</code>, <code>visit_duration</code> (mean seconds) and <code>bounce_rate</code></td></tr>
<tr><td><code>by</code></td><td>no rows</td><td>Up to two comma-separated dimensions, for a bounded secondary breakdown such as <code>source,pathname</code></td></tr>
<tr><td><code>filters</code></td><td></td><td>URL-encoded JSON object of up to 5 exact dimension values; <code>null</code> matches a missing value</td></tr>
<tr><td><code>limit</code></td><td><code>20</code></td><td>Rows per page, 1 to 100</td></tr>
<tr><td><code>cursor</code></td><td></td><td><code>paging.nextCursor</code> from the previous page of the identical report query; it pins the first page's absolute time window and visit-finalization read time</td></tr>
<tr><td><code>source</code></td><td><code>auto</code></td><td><code>auto</code> reads raw events plus the archive when configured for data older than raw retention; <code>raw</code> or <code>archive</code> selects one. With a read-only key, <code>auto</code> uses raw events only and <code>archive</code> returns 403. Archive reports require admin or scoped manage access.</td></tr>
</table>
<p>The dimensions are <code>hostname</code> (alias <code>host</code>), <code>pathname</code> (alias <code>path</code>), <code>route</code>, <code>entry_path</code>, <code>exit_path</code>, <code>source</code>, <code>channel</code>, <code>referrer</code>, <code>utm_source</code>, <code>utm_medium</code>, <code>utm_campaign</code> (alias <code>campaign</code>), <code>utm_content</code>, <code>utm_term</code>, <code>country</code>, <code>region</code>, <code>browser</code>, <code>os</code>, <code>device</code>, <code>language</code>, <code>viewport</code> and a validated user property as <code>prop:&lt;key&gt;</code>. Built-in dimension values are strings; custom properties keep their stored scalar type, so <code>true</code>, <code>"true"</code>, <code>1</code> and <code>"1"</code> are distinct report values. Missing values group as <code>Unknown</code>; filtering a dimension to <code>null</code> selects that group. The catalog is also available:</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/web/dimensions<span class="who">admin or API key</span></div>
<pre><code>curl "${o}/v1/buckets/myapp/web/report?range=7d&amp;interval=1d&amp;by=utm_campaign,pathname&amp;filters=%7B%22source%22%3A%22google%22%7D" \\
  -H "authorization: Bearer $KEY"
{"from":"…","to":"…","timezone":"UTC","offsetMinutes":0,"interval":"1d","resolution":"raw",
 "metrics":["pageviews","visitors"],"dimensions":["utm_campaign","pathname"],"filters":{"source":"google"},
 "summary":{"pageviews":820,"visitors":410},
 "series":[{"start":"…","pageviews":120,"visitors":70}, …],
 "rows":[{"dimensions":{"utm_campaign":"launch","pathname":"/pricing"},"pageviews":210,"visitors":104}, …],
 "paging":{"limit":20,"returned":20,"totalRows":34,"nextCursor":"wr_k_…"},
 "coverage":{"start":"…","complete":true,"rawFrom":"…","rawGap":null,"sources":["raw"],"archive":{"used":false,"objects":0,"start":null}},
 "truncated":{"rows":true},
 "visitorModel":{"anonymous":"daily-salted","detail":"…","crossBucket":"additive: …"}}</code></pre>
<p>Rows sort by the requested metrics descending, then by every dimension value ascending (strings, then numbers, then booleans when a custom property mixes scalar types), so equal rows have one deterministic order. <code>summary</code> and every series point recompute distinct visitors over their own scope independently of grouped rows; a person can appear in several breakdown rows. Page views count every <code>$pv</code> once, even one carrying a value.</p>
<p>Session metrics count finalized visits only; acquisition and entry-path attribution is available while a visit is open, with its exit path provisional. A visit starts on a page view, is grouped by bucket, hostname and the bucket-scoped daily visitor key, and ends after 30 minutes without a page view or qualifying interaction; exactly 30 minutes starts a new visit. Current visits are excluded from rates until that timeout has passed at read time. Finalized visits are attributed to their start time, while page views stay at their event times. Midnight or an identity change starts a new visitor key and visit. Ordinary counted custom events such as conversions qualify as interactions; gauges, timing samples, monitored streams and ambient heartbeat/ping/visibility/timer events never do. A bounce is one page view with no qualifying interaction. Rates use grouped totals, carry explicit <code>*_numerator</code> and <code>*_denominator</code> fields, and are null when the denominator is zero.</p>
<p><code>entry_path</code> and acquisition dimensions (<code>source</code>, <code>channel</code>, <code>referrer</code> and UTMs) are preserved from a visit's first page view; internal navigations update only <code>exit_path</code>. Late events are ordered by event time and reconciled by rebuilding the touched visitor-day within a bounded scan; deduplicated retries contribute nothing. The bounded derivation state lives as long as the raw events it is rebuilt from (never less than the seven-day late-event window), event deletions rebuild or remove affected visits, and <code>coverage.visits</code> plus <code>visitModel</code> state availability and semantics.</p>
<p>Anonymous visitors keep the current daily-salted semantics stated in <code>visitorModel</code>: an anonymous visitor is a bucket-scoped hash whose salt changes every UTC day, so one anonymous person counts once per UTC day represented in the report scope rather than once over an arbitrary multi-day range. Within one bucket, a <code>distinctId</code> counts once over the whole scope. In a project, per-bucket visitor counts add: anonymous salts are bucket-scoped, and the same additive rule applies to identified visitors.</p>
<p>Reports scan event rows rather than materializing a cross-product. Raw scans use the bucket's <code>(name, ts)</code> index; archive scans use the existing immutable NDJSON objects. The cost budget is 50,000 candidate <code>$pv</code> rows per report, at most 25,000 rows and 24 MiB of the fields the report reads in one bucket, and at most 5,000 dimension combinations after merging. Crossing one answers <code>400</code> with <code>report_cost_exceeded</code> or <code>report_cardinality_exceeded</code>; narrow the range or read fewer buckets instead of treating partial input as complete. Archive objects are bounded to the existing 1000-object read limit, and to 200,000 events of any name and 32 MiB compressed per report; both are checked from each bucket's object listing before its objects are fetched.</p>
<p><code>coverage.start</code> is where evidence of report coverage begins, <code>complete</code> says whether it reaches the requested <code>from</code>, <code>rawFrom</code> is from when raw events are complete (kept by the current retention and not purged under an earlier one) and <code>rawGap</code> names the raw-retention gap even when archived data fills it. A current-retention cutoff inside the requested range and no more than 10 seconds after its <code>from</code> counts as reaching <code>from</code>, because the request and bucket clocks are read moments apart; a recorded purge gap ending after <code>from</code> is not absorbed by that edge. A bucket that purged events before this was recorded may report less coverage than it has. Archived coverage counts from the start of the first archived UTC day. <code>resolution</code> is <code>raw</code> because both raw and archived inputs are event rows. <code>truncated.rows</code> means more rows are available through <code>nextCursor</code>; scan and cardinality excesses are errors, not silently truncated aggregates.</p>
<p>Yesterday's entry pages by campaign use absolute boundaries and the two-level breakdown:</p>
<pre><code>curl "${o}/v1/buckets/myapp/web/report?from=2026-01-14T00:00:00Z&amp;to=2026-01-15T00:00:00Z&amp;interval=1d&amp;metrics=visits,views_per_visit,bounce_rate&amp;by=utm_campaign,entry_path&amp;limit=100" \\
  -H "authorization: Bearer $KEY"</code></pre>
<p>Exit pages and engagement use the same finalized-visit scope:</p>
<pre><code>curl "${o}/v1/buckets/myapp/web/report?range=7d&amp;interval=1d&amp;metrics=visits,visit_duration,bounce_rate&amp;by=exit_path&amp;limit=100" \
  -H "authorization: Bearer $KEY"</code></pre>
<p>The project form is <code>GET /v1/projects/:project/web/report</code>, with the same contract plus <code>buckets</code> and per-bucket coverage; <code>buckets=a,b</code> narrows the read. Public projects and share links do not expose web reports.</p>
<p>Compatibility: the report is additive and read-only. Session derivation adds bounded per-bucket tables, while existing event, rollup and archive formats do not change; there is no historical backfill, and <code>coverage.visits</code> says where evidence starts. <code>$pv</code> rows written before the normalized <code>web</code> field existed, or without it, group its dimensions as <code>Unknown</code>.</p>

<h2 id="conversion-goals">Conversion goals</h2>
<p>A conversion goal is bucket-scoped configuration, never visitor evidence. It has a printable unique name and exactly one matcher: <code>event</code>, one ordinary custom-event name other than <code>$pv</code>; or <code>route</code>, one canonical route such as <code>/checkout/complete</code>. Optional <code>props</code> are up to five exact scalar filters on the matching event's properties, with keys using the ordinary property-key syntax; <code>null</code> matches a missing or null property. A bucket keeps at most 100 goals, names are unique case-insensitively, and duplicate names answer <code>409 goal_exists</code>.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/web/goals<span class="who">admin · manage key</span></div>
<pre><code>curl -X POST "${o}/v1/buckets/myapp/web/goals" -H "authorization: Bearer $MANAGE_KEY" \
  -d '{"name":"Free signup","event":"signup_completed","props":{"plan":"free"}}'
{"bucket":"myapp","goal":{"id":"gl_…","name":"Free signup","type":"event","event":"signup_completed","route":null,
 "props":{"plan":"free"},"createdAt":"…","updatedAt":"…"}}</code></pre>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/web/goals<span class="who">admin or API key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/web/goals/:id<span class="who">admin or API key</span></div>
<div class="ep"><span class="m PATCH">PATCH</span>/v1/buckets/:bucket/web/goals/:id<span class="who">admin · manage key</span></div>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket/web/goals/:id<span class="who">admin · manage key</span></div>
<p>List and read need only read access. <code>PATCH</code> replaces the fields it names; changing <code>event</code> clears <code>route</code> and vice versa, while <code>props: {}</code> clears property filters. Unknown fields, both matchers, neither matcher, a malformed event or route and overlong values answer <code>400 invalid_goal</code>. Delete does not delete any event or visit evidence.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/web/goals/report?id=gl_…&amp;range=7d&amp;interval=1d<span class="who">admin or API key</span></div>
<pre><code>curl "${o}/v1/buckets/myapp/web/goals/report?id=gl_…&amp;range=7d&amp;interval=1d&amp;by=source,utm_campaign&amp;limit=20" \
  -H "authorization: Bearer $KEY"
{"goal":{"id":"gl_…","name":"Free signup","type":"event"},
 "summary":{"conversions":24,"converted_visitors":19,"converted_visits":16,"visits":420,
  "visit_conversion_rate":0.0381,"visit_conversion_rate_numerator":16,"visit_conversion_rate_denominator":420,
  "orphaned_conversions":1,"cross_boundary_conversions":2,"unfinalized_visit_conversions":0},
 "rows":[{"dimensions":{"source":"newsletter","utm_campaign":"launch"},"conversions":12, …}, …],
 "paging":{"limit":20,"returned":20,"totalRows":31,"nextCursor":"gr_…"}}</code></pre>
<p>The query parameters are those of a web report except for <code>source</code>: <code>range</code>/<code>from</code>/<code>to</code>, <code>interval</code>, <code>tz</code>/<code>timezone</code>, <code>metrics</code>, up to two comma-separated <code>by</code> dimensions, exact <code>filters</code>, <code>limit</code> and <code>cursor</code>. Metrics are <code>conversions</code>, <code>converted_visitors</code>, <code>converted_visits</code>, <code>visit_conversion_rate</code>, <code>orphaned_conversions</code>, <code>cross_boundary_conversions</code> and <code>unfinalized_visit_conversions</code>. Rows use conversion-report dimensions: acquisition, entry/exit path, <code>hostname</code>, geography, device, browser, OS, language and viewport. Page-path and custom-property dimensions are deliberately absent because a denominator visit has no single conversion page or conversion-event property. Filters apply consistently to the denominator too, so <code>{"device":"mobile"}</code> does not compare mobile conversions with all visits.</p>
<p><strong>Attribution.</strong> A conversion event counts at its own event time; several matching events in one visit count as several conversion events but only one converted visit. The denominator is finalized visits attributed to their start time, and a series point counts a converted visit in its visit-start point even when the matching event happened later. Acquisition (<code>source</code>, <code>channel</code>, referrer and UTMs) plus <code>entry_path</code> and <code>exit_path</code> come from the visit; other dimensions use first-page context. A field the first page lacks is <code>Unknown</code> for the visit and its conversions alike; only a conversion without a visit in the report window uses its own event context. A conversion with no visit evidence is counted in <code>orphaned_conversions</code>; one in the window whose visit began before it is counted in <code>cross_boundary_conversions</code>; one in a visit still inside its 30-minute idle timeout at read time is counted in <code>unfinalized_visit_conversions</code>. Those conversions still count as events and converted visitors, but not as numerator converted visits. <code>rateDenominator</code> and explicit numerator/denominator fields make the rate population auditable.</p>
<p>The report intentionally reads raw events only. Archive objects lack derived visit links, so older raw-retention gaps are explicit in <code>coverage</code> rather than silently mixed with a different attribution definition. The same per-report and per-bucket scan, byte, series-point and cardinality budgets as web reports apply; excess cost is an error, not a partial aggregate. Reports are bucket-scoped because goals belong to buckets, and public projects/share links never expose them. MCP exposes <code>list_conversion_goals</code> and <code>conversion_report</code> to read keys and <code>create_conversion_goal</code>, <code>update_conversion_goal</code> and <code>delete_conversion_goal</code> to manage keys.</p>

<h2 id="experiments">Experiments</h2>
<p>An experiment compares variants of one change against <a href="#conversion-goals">conversion goals</a>. Define it per bucket, assign each user or visitor a variant in your code, and the bucket counts units and conversions per variant as events arrive. Counts are kept apart from raw events, so results outlast raw retention.</p>
<p>The dashboard's <strong>Experiments</strong> tab lists a bucket's experiments, creates and edits them, starts and stops them, shows the assignment code for a draft, and reads results per goal: units per variant, conversion rate, lift with its 95% interval, p-value, progress toward the planned sample and a sample-ratio warning.</p>
<p>An experiment has a <code>key</code> used in events (1–50 letters, digits, <code>_</code> or <code>-</code>), a <code>name</code>, 2–5 <code>variants</code> (a key, or <code>{"key","weight"}</code> with a whole-number weight 1–1000; the first is the control) and 1–5 <code>goals</code> (goal ids; the first is the primary goal). It starts as <code>draft</code>, where nothing is counted; <code>PATCH {"status":"running"}</code> starts it and <code>{"status":"stopped"}</code> ends it, and a stopped experiment cannot restart (<code>409 invalid_transition</code>). Key and variants are locked once started (<code>409 experiment_locked</code>); name and goals can still change, and a goal added later counts from then on. A bucket keeps at most 50 experiments (<code>409 too_many_experiments</code>); keys are unique (<code>409 experiment_exists</code>); malformed bodies or unknown goals answer <code>400 invalid_experiment</code>.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/web/experiments<span class="who">admin · manage key</span></div>
<pre><code>curl -X POST "${o}/v1/buckets/myapp/web/experiments" -H "authorization: Bearer $MANAGE_KEY" \
  -d '{"key":"pricing","name":"Pricing page layout","variants":["control","green"],"goals":["gl_…"]}'
{"bucket":"myapp","experiment":{"id":"ex_…","key":"pricing","name":"Pricing page layout","status":"draft",
 "variants":[{"key":"control","weight":1},{"key":"green","weight":1}],"goals":["gl_…"],
 "startedAt":null,"endedAt":null,"createdAt":"…","updatedAt":"…"}}</code></pre>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/web/experiments<span class="who">admin or API key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/web/experiments/:id<span class="who">admin or API key</span></div>
<div class="ep"><span class="m PATCH">PATCH</span>/v1/buckets/:bucket/web/experiments/:id<span class="who">admin · manage key</span></div>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket/web/experiments/:id<span class="who">admin · manage key</span></div>
<p><strong>Assignment.</strong> The SDK's <code>counter.experiment(key, variants, { distinctId })</code> and the browser tracker's <code>experiment(key, variants)</code> pick a variant and send the built-in exposure event <code>$exp</code>, which carries exactly one assignment: <code>{"name":"$exp","exp":{"pricing":"green"}}</code>. Any later event may carry up to five assignments in <code>exp</code>; a conversion counts toward an experiment only when the event that reaches its goal carries the assignment. Assignments to an unknown experiment or variant, to a draft, before the start or after the stop are ignored; <code>exp</code> is refused on gauges, timings and monitored events (<code>400 invalid_events</code>). Browser keys accept <code>$exp</code> alongside <code>$pv</code>.</p>
<p><strong>Units.</strong> An event with a <code>distinctId</code> counts as that user through a salted hash that stays stable across days; anonymous browser events count as the daily visitor, so the same anonymous person is a new unit each UTC day. A unit keeps the first variant it was counted in, and each goal counts at most one conversion per unit.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/web/experiments/:id/results?mde=0.1<span class="who">admin or API key</span></div>
<pre><code>{"experiment":{"id":"ex_…","key":"pricing","status":"running", …},
 "units":[{"key":"control","weight":1,"units":4210},{"key":"green","weight":1,"units":4188}],
 "sampleRatio":{"pValue":0.81,"mismatch":false},"mde":0.1,
 "goals":[{"goal":"gl_…","name":"Free signup","primary":true,"requiredUnitsPerVariant":14751,"hasValue":false,
   "variants":[{"key":"control","control":true,"units":4210,"conversions":421,"rate":0.1},
     {"key":"green","control":false,"units":4188,"conversions":473,"rate":0.1129,"difference":0.0129,
      "differenceInterval":[-0.0003,0.0261],"lift":0.129,"liftInterval":[-0.003,0.261],"pValue":0.055,
      "chanceToBeat":0.973,"expectedLoss":0.00007}]}]}</code></pre>
<p>Each variant is compared with the control by a two-sided two-proportion z-test: <code>difference</code> is the rate difference with its 95% interval, <code>lift</code> the relative difference, and <code>pValue</code> the chance of a difference at least this large if the variants were the same. <code>sampleRatio.mismatch</code> is true when the split of units departs from the weights with p &lt; 0.001 (chi-square); results are then unreliable, usually because of an assignment or tracking bug. <code>requiredUnitsPerVariant</code> estimates the units each variant needs to detect a relative lift of <code>mde</code> (default 0.1, at most 10) with 80% power from the control's current rate. Decide the sample size before you start and read the result once it is reached: stopping as soon as <code>pValue</code> dips under 0.05 overstates wins.</p>
<p>Every variant other than the control also carries a Bayesian reading of the same rates, from uniform Beta(1, 1) priors: <code>chanceToBeat</code> is the probability that its rate is higher than the control's, and <code>expectedLoss</code> is the rate given up on average by choosing it if it is in fact worse (0.00007 is 0.007 percentage points). They are easier to act on than a p-value, but they do not make peeking safe either.</p>
<p><strong>Values.</strong> A goal's events may carry a <code>value</code>, such as an order amount. The bucket adds up each unit's values per goal, and <code>hasValue</code> is true once any nonzero value is recorded. Each variant then gets <code>value</code> (<code>total</code> and <code>perUnit</code>, where units that never converted count as 0), and every other variant gets <code>valueComparison</code>, a Welch's t-test of value per unit against the control:</p>
<pre><code>{"key":"green","value":{"total":5640,"perUnit":1.35},
 "valueComparison":{"difference":0.21,"differenceInterval":[-0.05,0.47],"lift":0.184,"liftInterval":[-0.044,0.412],"pValue":0.11}}</code></pre>
<p><code>valueComparison</code> is <code>null</code> until each side has at least two units, and its <code>pValue</code> is <code>null</code> when value per unit varies on neither side. A value is added only for the variant the unit was first counted in. The MCP tools <code>list_experiments</code> and <code>experiment_results</code> (with an optional <code>mde</code>) read the same list and results with a read key.</p>

<h2 id="engagement-reports">Engagement reports</h2>
<p><code>GET /v1/buckets/:bucket/web/engagement</code> reports opt-in visible time and scroll depth by canonical path. The project form <code>GET /v1/projects/:project/web/engagement</code> and MCP <code>web_engagement</code> use the same time window, interval, paging, coverage, archive and scoped-key rules as a web report; public projects and share links do not expose it. Rows group by canonical path only: <code>metrics</code>, <code>by</code> and <code>filters</code> are deliberately not part of this contract.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/web/engagement?range=24h&amp;interval=1h<span class="who">admin or API key</span></div>
<pre><code>curl "${o}/v1/buckets/myapp/web/engagement?range=24h&amp;interval=1h&amp;limit=20" \
  -H "authorization: Bearer $KEY"</code></pre>
<p>Every summary, series point and path row carries <code>pageviews</code>, <code>instrumentedViews</code>, <code>measuredViews</code>, <code>measuredCoverage</code> (measured views as a percentage of all page views), <code>missingViews</code>, <code>partialViews</code>, <code>averageVisibleMs</code>, <code>averageMaxDepth</code> and <code>reach</code> at 25/50/75/100%. Averages and reach rates cover measured views only and are null when there are none. An instrumented view whose updates never arrived is missing measurement data, not a measured zero; a measured zero is a real sample. A partial view lacks its final update and contributes its best cumulative values. Project reads sum covered sample counts before deriving weighted averages and rates. Simultaneous visible tabs are independent measured page views; neither pauses the other.</p>
<p>Measurement is collected only when the browser tracker opts in. Sampling is independent per page view; the enabled default is 100%, so choose a lower rate deliberately on high-traffic sites:</p>
<pre><code>&lt;script defer src="${o}/tracker.js?v=${TRACKER_VERSION}"
        data-key="oc_myapp_…"
        data-engagement
        data-engagement-sample-rate="0.1"
        data-engagement-interval="30000"&gt;&lt;/script&gt;</code></pre>
<pre><code>createPageviewTracker({
  key: INGEST_KEY,
  engagement: { sampleRate: 0.1, intervalMs: 30000 },
});</code></pre>
<p>A sampled <code>$pv</code> carries <code>web.engagementToken</code>, a random ephemeral token for that one route measurement (never a visitor, session or persistent identifier) whose measurement ends after at most ten minutes; retained rows then age out with their page-view evidence. The tracker uses monotonic elapsed time, pauses while hidden or prerendering, resumes when visible, and ends measurement on SPA navigation, <code>pagehide</code> or the token lifetime cap. Scroll depth is the maximum document percentage reached, clamped to 0–100; short documents are 100%, upward scrolling never lowers it, and resize/dynamic content are recalculated when an update is prepared. Scroll listeners never send requests.</p>
<p>Transport is bounded and cumulative: at most one update every <code>intervalMs</code> while visible (5,000–120,000 ms, default 30,000), at most 20 periodic updates per measured view, plus one best-effort final. At the default interval this is at most two periodic requests per minute until the cap, and never more than 21 measurement requests for one view; <code>sampleRate: 0.1</code> reduces expected volume to one tenth. Updates are not retried offline: a lost final leaves earlier updates partial, and a fully lost view is missing. Final updates use <code>navigator.sendBeacon</code> when available. Measurement requests share the tracker's rolling <code>maxEventsPerMinute</code> budget with page views.</p>
<div class="ep"><span class="m POST">POST</span>/v1/engagement<span class="who">ingest key</span></div>
<p>The tracker normally sends this endpoint itself. The body is one update, an array, or <code>{"updates": []}</code>; fields are <code>token</code>, canonical <code>path</code>, integer <code>seq</code> from 1 to 10,000, optional <code>ts</code> (receive time when omitted), cumulative <code>visibleMs</code> (at most ten minutes), <code>maxDepth</code> (0–100) and optional <code>final</code>. Unknown fields are rejected, so element text, form contents and page secrets cannot be added. Duplicate final sends and out-of-order deliveries are reconciled by sequence. Use the same write-only ingest key as events, either Bearer or <code>?key=</code> for a beacon; origin-restricted keys follow the same origin rules as <code>/v1/events</code>.</p>
<p>Measurement rows are bounded raw evidence for page views, not user events. They never create page views, appear in event names/series/breakdowns or conversions, enter unique-visitor state, or extend the rolling active-visitor window. Accepted updates count as ingest usage because they are measurement traffic. They follow raw retention and archiving, are hidden from public archive exports and raw event reads, and deleting <code>$pv</code> deletes the measurement evidence existing at that point. Compatibility is additive: existing page views need no migration and simply have no token; old archives are unchanged.</p>

<h2 id="uniques">Unique visitors</h2>
<p>Besides counting events, OpenCounter counts the people who sent them: each person counts once per UTC day, for each event name and for the bucket as a whole. A person is</p>
<ul>
<li>the event's <code>distinctId</code>, when it has one;</li>
<li>otherwise, the event's <code>ip</code> when it has one, hashed with the user agent left out;</li>
<li>otherwise, for requests from a browser (they carry an <code>Origin</code> header), the IP address and user agent, hashed with a random salt that changes every UTC day. The IP address is never stored, and each day's salt is deleted after 8 days, so a hash cannot be tied back to anyone or followed from one day to the next.</li>
</ul>
<p>Server-side events without a <code>distinctId</code> or <code>ip</code> are not counted, since their IP address is the server's. Gauges are not counted.</p>
<h3 id="pageviews">Page views: <code>$pv</code></h3>
<p><code>$pv</code> is a built-in event for page views. Send it once per page view; from a server it needs <code>ip</code>, the visitor's address, and from a browser the request's address is used (an <code>ip</code> field on a browser event is ignored). It is always a counter, never a gauge, and one <code>$pv</code> always adds one view even when it carries a <code>value</code>. When a bucket has <code>$pv</code> events, the dashboard shows one card with page views (PV, the event count) and visitors (UV, its <code>uniques</code>) side by side, on public pages too, plus finalized visits, pages per visit, duration and bounce rate for signed-in views with complete visit coverage. Props such as <code>{"page": "pricing"}</code> work as on any event; for automatically normalized dimensions use the <a href="#tracker">browser tracker</a> or <code>web</code> below, and see <a href="#tracker-migration">migration from <code>props.page</code></a>.</p>
<pre><code>curl -X POST ${o}/v1/events -H "authorization: Bearer $INGEST_KEY" \\
  -d '{"name": "$pv", "ip": "203.0.113.7", "props": {"page": "home"}}'</code></pre>
<p>Add an optional <code>web</code> object to record normalized page, attribution and audience dimensions, separate from user props:</p>
<pre><code>{"name": "$pv", "ip": "203.0.113.7",
 "web": {"url": "https://shop.example/pricing?utm_source=newsletter&amp;utm_medium=email",
         "referrer": "https://news.example/", "language": "en-CA",
         "viewportWidth": 1366, "route": "/pricing/:plan"},
 "props": {"variant": "B"}}</code></pre>
<p>Input fields are <code>url</code> and <code>referrer</code> (http/https URLs), <code>language</code> (a language tag or Accept-Language value), <code>viewportWidth</code> (integer), <code>route</code> (configured canonical route for dynamic paths, a path starting with <code>/</code>), and for server-request visitor context <code>userAgent</code>, <code>country</code> and <code>region</code>. <code>web</code> is also accepted on ordinary counted custom events when it describes the visitor's current page; it is rejected on gauges, timings, monitored streams and events other than those ordinary events or <code>$pv</code>. Unknown fields, wrong types, overlong values and out-of-range viewport widths reject the batch as usual. Malformed URLs are treated as unavailable rather than stored.</p>
<p><strong>Normalization and attribution.</strong> <code>host</code> is the lowercase hostname without userinfo or port; <code>path</code> is the case-sensitive pathname. Only <code>utm_source</code>, <code>utm_medium</code>, <code>utm_campaign</code>, <code>utm_content</code> and <code>utm_term</code> are extracted from the page URL query. Credentials, all other query parameters, click IDs and fragments are discarded; no raw URL or referrer is stored. Precedence is <strong>campaign</strong> (any UTM on the page URL; <code>source</code> = <code>utm_source</code> or <code>Unknown</code>, <code>channel</code> = <code>utm_medium</code> or <code>Unknown</code>), then <strong>external referral</strong> (no UTM and referrer on another host; <code>source</code> = referrer host, <code>channel</code> = <code>referral</code>, <code>referrerHost</code> kept), then <strong>internal navigation</strong> (same host; not an external referral, treated as direct), then <strong>direct</strong> (<code>direct</code> / <code>direct</code>). Missing or malformed URL/referrer data gives <code>Unknown</code> / <code>Unknown</code>. <code>route</code> uses <code>web.route</code> when configured, otherwise <code>path</code>.</p>
<p><strong>Audience.</strong> Browser requests (<code>Origin</code> plus the request's own address) derive <code>browser</code>, <code>os</code>, <code>device</code> and <code>bot</code> from the request User-Agent and <code>country</code>/<code>region</code> from Cloudflare edge context when present. Server requests never attribute the server's own User-Agent or geography: pass the original visitor's <code>web.userAgent</code>, <code>web.country</code> and <code>web.region</code>. Viewport width is bucketed: <code>sm</code> (&lt;640), <code>md</code> (640–1023), <code>lg</code> (1024–1439), <code>xl</code> (≥1440). Raw user agents and IP addresses are never stored; no persistent visitor ID is added.</p>
<table>
<tr><th>Field</th><th>Source</th><th>Nullable</th><th>Meaning</th></tr>
<tr><td><code>host</code></td><td><code>web.url</code></td><td>yes</td><td>Lowercase hostname without userinfo or port</td></tr>
<tr><td><code>path</code></td><td><code>web.url</code></td><td>yes</td><td>Case-sensitive pathname without query or fragment</td></tr>
<tr><td><code>route</code></td><td><code>web.route</code>, else <code>path</code></td><td>yes</td><td>Configured canonical route for dynamic paths</td></tr>
<tr><td><code>referrerHost</code></td><td><code>web.referrer</code></td><td>yes</td><td>External referrer host, kept with campaigns too; null when there is no external referrer</td></tr>
<tr><td><code>source</code></td><td>UTMs, referrer, URL</td><td>no</td><td>Campaign source, external referrer host, <code>direct</code> or <code>Unknown</code></td></tr>
<tr><td><code>channel</code></td><td>UTMs, referrer, URL</td><td>no</td><td>Campaign medium, <code>referral</code>, <code>direct</code> or <code>Unknown</code></td></tr>
<tr><td><code>utmSource</code>, <code>utmMedium</code>, <code>utmCampaign</code>, <code>utmContent</code>, <code>utmTerm</code></td><td>page URL query</td><td>yes</td><td>Only the five allowed UTMs, each up to 100 characters, shortened without splitting an emoji</td></tr>
<tr><td><code>language</code></td><td><code>web.language</code></td><td>yes</td><td>First normalized language tag</td></tr>
<tr><td><code>viewport</code></td><td><code>web.viewportWidth</code></td><td>yes</td><td><code>sm</code>, <code>md</code>, <code>lg</code> or <code>xl</code></td></tr>
<tr><td><code>browser</code></td><td>request UA or <code>web.userAgent</code></td><td>yes</td><td>Bounded browser family</td></tr>
<tr><td><code>os</code></td><td>request UA or <code>web.userAgent</code></td><td>yes</td><td>Bounded operating system family</td></tr>
<tr><td><code>device</code></td><td>request UA or <code>web.userAgent</code></td><td>yes</td><td><code>desktop</code>, <code>mobile</code>, <code>tablet</code> or <code>bot</code></td></tr>
<tr><td><code>bot</code></td><td>request UA or <code>web.userAgent</code></td><td>yes</td><td>Crawler/automation classification; null without a UA</td></tr>
<tr><td><code>country</code></td><td>edge context or <code>web.country</code></td><td>yes</td><td>ISO 3166-1 alpha-2 code</td></tr>
<tr><td><code>region</code></td><td>edge context or <code>web.region</code></td><td>yes</td><td>Bounded region name or code</td></tr>
<tr><td><code>engagementToken</code></td><td>browser tracker when engagement is sampled</td><td>yes</td><td>Random ephemeral per-route measurement token, never a visitor or session id</td></tr>
</table>
<p>The <code>web</code> object is returned on <code>GET /v1/buckets/:bucket/events</code> and in archived NDJSON lines (<code>null</code> for events without it and events stored before the field existed; older archive lines may omit it). It lasts as long as the raw event (90 days by default), and is written to the <a href="#archive">archive</a> before removal when configured; count tiers do not keep per-page dimensions. Migration is additive: opening a bucket adds the <code>web</code> column and keeps existing events with <code>web: null</code>.</p>
<h3 id="tracker">Browser tracker</h3>
<p>The Worker serves a small standalone tracker at <code>${o}/tracker.js?v=${TRACKER_VERSION}</code> (${TRACKER_BYTES} bytes minified, ${TRACKER_GZIP_BYTES} bytes gzip). Interaction capture is a separate opt-in asset at <code>${o}/tracker-interactions.js?v=${TRACKER_INTERACTIONS_VERSION}</code> (${TRACKER_INTERACTIONS_BYTES} bytes minified, ${TRACKER_INTERACTIONS_GZIP_BYTES} bytes gzip), so a pageview-only site does not pay for those bytes. The baseline sends the built-in <code>$pv</code> event with the normalized <code>web</code> context, using only the current location, the document referrer's origin, the first browser language, a coarse viewport width bucket and explicit props. It never reads form fields, creates no analytics cookie or <code>localStorage</code> identifier, and does no fingerprinting. The one use of storage is opt-in: pages that call <code>experiment()</code> keep the chosen variant per experiment, never an identifier, in <code>localStorage</code> (see <a href="#experiments">Experiments</a>). Queries other than the five allowed UTMs, credentials, secrets and fragments are stripped before transmission; an <code>ip</code> field is never sent by a browser.</p>
<p>Copy this deferred snippet into every page, or use the npm helper below:</p>
<pre><code>&lt;script defer src="${o}/tracker.js?v=${TRACKER_VERSION}"
        data-key="oc_myapp_…"
        data-origins="https://shop.example,https://*.shop.example"&gt;&lt;/script&gt;</code></pre>
<p>The key is a bucket's revocable, write-only ingest key (<code>oc_&lt;bucket&gt;_…</code>). A browser key is public: anyone who can see the page source can read it and send events to that bucket. Give the site its own ingest key, configure <code>origins</code> on the key and in the snippet, and revoke or rotate it if it leaks. Never put the admin token or a read key (<code>ocr_…</code>, <code>ocp_…</code>, <code>ocg_…</code>) in a page.</p>
<table>
<tr><th>Attribute / option</th><th>Meaning</th></tr>
<tr><td><code>data-key</code> / <code>key</code></td><td>Required bucket ingest key (<code>oc_…</code>). Other key kinds are refused and send nothing.</td></tr>
<tr><td><code>data-endpoint</code> / <code>endpoint</code></td><td>Base URL of a self-hosted deployment. Defaults to <code>https://opencounter.app</code>; the script tag defaults to the origin it was loaded from.</td></tr>
<tr><td><code>data-origins</code> / <code>origins</code></td><td>Site origins allowed to collect (comma-separated; exact origins or <code>https://*.example.com</code>). Collection is off on any other origin.</td></tr>
<tr><td><code>data-exclude</code> / <code>exclude</code></td><td>Route globs not counted, such as <code>/account/*,/health</code>.</td></tr>
<tr><td><code>data-hash</code> / <code>hash</code></td><td>Opt in to hash routing: <code>#/path</code> and <code>#!/path</code> become the canonical page path. Off by default; other fragments never leave the page.</td></tr>
<tr><td><code>data-manual</code> / <code>manual</code></td><td>Turn off automatic initial and SPA page views; call <code>window.opencounter.pageview()</code> yourself.</td></tr>
<tr><td><code>data-disabled</code>, <code>data-require-consent</code> / <code>disabled</code></td><td>Start without collecting anything until <code>window.opencounter.enable()</code> is called after consent.</td></tr>
<tr><td><code>data-props</code> / <code>props</code></td><td>Explicit props (a JSON object in the attribute) added to every page view; explicit per-call props override them. Invalid keys, nested values and oversized values are dropped or bounded.</td></tr>
<tr><td><code>data-debug</code> / <code>debug</code></td><td>Log page views and skips to the console.</td></tr>
<tr><td><code>data-max-events-per-minute</code> / <code>maxEventsPerMinute</code></td><td>Client rate cap per page (default 60 in a rolling minute); unchanged routes are always deduplicated.</td></tr>
<tr><td><code>data-engagement</code> / <code>engagement</code></td><td>Opt in to visible-time and scroll-depth measurement. Off by default; see <a href="#engagement-reports">engagement reports</a>.</td></tr>
<tr><td><code>data-engagement-sample-rate</code> / <code>engagement.sampleRate</code></td><td>Fraction of page views to measure, 0–1 (1 when engagement is enabled).</td></tr>
<tr><td><code>data-engagement-interval</code> / <code>engagement.intervalMs</code></td><td>Milliseconds between cumulative updates while visible, 5,000–120,000 (default 30,000).</td></tr>
<tr><td><code>data-autocapture</code> / <code>autocapture</code></td><td>Interaction asset only: opt in to all autocapture categories. Off by default.</td></tr>
<tr><td><code>data-autocapture-outbound-links</code>, <code>data-autocapture-downloads</code>, <code>data-autocapture-tagged-elements</code>, <code>data-autocapture-form-submissions</code></td><td>Interaction asset only: opt into categories individually; the object form uses <code>outboundLinks</code>, <code>downloads</code>, <code>taggedElements</code> and <code>formSubmissions</code>.</td></tr>
</table>
<p>Sends are best-effort. A failed request or a server refusal (including <code>429 rate_limited</code> with <code>Retry-After</code>) is reported with <code>console.warn</code> and is never dropped silently.</p>
<p><strong>What counts.</strong> The tracker sends the first visible page load (waiting when the tab is hidden or the page is prerendered) and SPA navigations through <code>history.pushState</code>, <code>replaceState</code> and <code>popstate</code> (and <code>hashchange</code> when hash routing is on). Canonical routes are the pathname, or the hash path when opted in; query-only changes and repeated unchanged routes are not counted, while back/forward to a different route is. Tab switches are never page loads; a route changed while hidden is sent once when the tab becomes visible. Prerendered pages wait for <code>prerenderingchange</code>; a back-forward cache restore (<code>pageshow</code> with <code>persisted</code>) is deduplicated when the route is unchanged. Manual page views with a custom <code>path</code> or <code>url</code> (for example virtual steps) do not change the address-bar route used for automatic deduplication, so later tab switches, query-only <code>replaceState</code> calls and unchanged bfcache restores still send nothing and a real navigation counts normally. A duplicated script tag is ignored after its first initialization. <code>disable()</code> and <code>destroy()</code> restore the original <code>history</code> methods when they are still the outermost wrapper; if another script wrapped them afterwards, they stay as pass-through functions, so navigation keeps working and re-enabling never counts a route twice.</p>
<p><strong>Manual page views, consent and the before-send template.</strong> Queue configuration before the deferred script loads. The code below disables collection until consent and groups dynamic paths through a <code>beforeSend</code> path template returning a route or <code>{ route, props }</code> (return <code>false</code> to drop a view):</p>
<pre><code>&lt;script&gt;
window.opencounter = window.opencounter || function () { (window.opencounter.q = window.opencounter.q || []).push(arguments); };
window.opencounter("init", {
  key: "oc_myapp_…",
  disabled: true,
  beforeSend: function (page) { return page.path.indexOf("/products/") === 0 ? "/products/:id" : undefined; }
});
&lt;/script&gt;
&lt;script defer src="${o}/tracker.js?v=${TRACKER_VERSION}"&gt;&lt;/script&gt;
&lt;script&gt;/* after consent */ window.opencounter.enable(); /* later: disable(), pageview({ props, path, route, force }) */&lt;/script&gt;</code></pre>
<p>A route template replaces the path in both <code>web.url</code> and <code>web.route</code>. If the encoded template path would exceed the URL path limit, <code>web.url</code> is omitted and the view is sent under its route alone, never under the original path. A thrown hook or invalid template drops the view.</p>
<p><strong>Custom events and interaction autocapture.</strong> The interaction asset and npm tracker expose <code>window.opencounter.track(name, { props, context })</code> / <code>tracker.track(name, options)</code> for one ordinary counted custom event. Explicit scalar props are bounded like event props elsewhere; the sanitized current-page context (including the before-send route template) is attached unless <code>context: false</code>. The helper shares consent state, exclusions and the rolling event budget. Autocapture is never a capture-everything recorder: it covers only outbound links (<code>outbound_link_click</code>), recognized download destinations (<code>file_download</code>), elements explicitly tagged with <code>data-oc-event</code> and optional <code>data-oc-label</code>, and uncanceled form submissions that pass native validation (<code>form_submission</code>). Destinations are normalized host/path metadata without query, fragment or credentials. It never reads link or element inner text, form field values, cookies, localStorage or arbitrary DOM data; listeners are passive, never delay navigation and are removed when tracking is disabled. A tagged click represents that click instead of also emitting generic outbound/download capture, and a tagged submit control does not duplicate its form submission. Public origin-restricted ingest keys need <code>interactions: true</code> before ordinary interaction events are accepted.</p>
<pre><code>&lt;script defer src="${o}/tracker-interactions.js?v=${TRACKER_INTERACTIONS_VERSION}"
        data-key="oc_myapp_…" data-autocapture-outbound-links data-autocapture-form-submissions&gt;&lt;/script&gt;
&lt;script&gt;
window.opencounter = window.opencounter || function () { (window.opencounter.q = window.opencounter.q || []).push(arguments); };
window.opencounter("track", "signup_completed", { props: { plan: "free" } });
&lt;/script&gt;</code></pre>
<p><strong>Npm helper and server use.</strong> <code>npm install opencounter</code> provides the same tracker without the script tag, and a page-view method on the client for server-rendered views:</p>
<pre><code>import { createPageviewTracker } from "opencounter/tracker";
createPageviewTracker({ key: INGEST_KEY, endpoint: "${o}", beforeSend: (page) =&gt; page.path });

import { createClient } from "opencounter";
const counter = createClient({ key: INGEST_KEY${o === "https://opencounter.app" ? "" : `, endpoint: "${o}"`} });
counter.pageview({
  ip: req.ip,
  web: {
    url: "https://shop.example/pricing?utm_source=newsletter&amp;utm_medium=email",
    referrer: req.get("referer"),
    language: req.get("accept-language"),
    viewportWidth: 1366,
    route: "/pricing/:plan",
    userAgent: req.get("user-agent"),
    country: req.get("cf-ipcountry"),
    region: req.get("cf-region-code"),
  },
  props: { variant: "B" },
});</code></pre>
<p>From a server, pass the original visitor's <code>ip</code> and visitor context in <code>web</code> (<code>url</code>, <code>referrer</code>, <code>language</code>, <code>viewportWidth</code>, <code>route</code>, <code>userAgent</code>, <code>country</code>, <code>region</code>); the server's own user agent and geography are never attributed. <code>counter.track("$pv", …)</code> keeps working unchanged.</p>
<p><strong>Self-hosted, CSP and transport.</strong> For a self-hosted Worker use <code>data-endpoint="${o}"</code> or load <code>${o}/tracker.js</code>. Allow the script and its collection request in your CSP, for example <code>script-src 'self' https://counter.example; connect-src 'self' https://counter.example</code>; the data-attribute snippet needs no nonce, while a queued inline script needs a nonce or hash. Requests use <code>fetch</code> with <code>keepalive: true</code>, <code>credentials: "omit"</code> and <code>referrerPolicy: "no-referrer"</code>; engagement finals prefer <code>navigator.sendBeacon</code> with <code>?key=</code> when available. All tracking errors, blocked endpoints and failed sends are caught and never block navigation; set <code>data-debug</code> for local diagnostics.</p>
<h4 id="tracker-migration">Migration from <code>props.page</code></h4>
<p>Older page views sent <code>props: {"page": "pricing"}</code>. That still works exactly as before, and existing events and archives need no migration: <code>props.page</code> remains an ordinary user property. For normalized page, attribution and audience dimensions move to <code>web.url</code> or <code>web.route</code>, for example <code>counter.pageview({ ip, web: { url: "https://shop.example/pricing", route: "/pricing" } })</code>, or let the browser tracker collect them. The tracker writes the existing <code>$pv</code>/<code>web</code> shape; engagement only adds the optional <code>web.engagementToken</code> field to sampled new views. The optional ingest key <code>origins</code> is additive (older keys have <code>origins: null</code>), and <code>interactions</code> defaults false so existing browser keys stay pageview-only. No stored format is rewritten.</p>
<p>Where they appear, all as <code>uniques</code>:</p>
<table>
<tr><th>Field</th><th>Value</th></tr>
<tr><td><code>series</code> points</td><td>Visitors on that day, only for <code>interval=1d</code> with <code>tz=+00:00</code> (the default). Null for other intervals and offsets, whose points are not UTC days</td></tr>
<tr><td><code>series</code> summary, <code>names</code></td><td>Daily visitors added up over the UTC days the range touches: someone who came on three days counts three times</td></tr>
<tr><td><code>breakdown</code> rows (<code>by=prop:</code>)</td><td>Visitors who sent events with that value, from raw events. A <code>distinctId</code> counts once over the whole range; a visitor without one counts once per UTC day, since their hash changes daily</td></tr>
</table>
<p>A project adds up its buckets, so a person seen by two buckets counts in both. Days before the first counted visitor, and days whose daily counts were removed by retention, are null rather than 0. Events arriving up to 7 days late are still counted once.</p>
<pre><code>curl "${o}/v1/buckets/myapp/series?interval=1d&amp;range=7d" -H "authorization: Bearer $KEY"
{"interval":"1d","points":[{"start":"…","total":1840,…,"uniques":312}, …],"summary":{"total":12040,…,"uniques":2105}}</code></pre>

<h2 id="active">Active visitors</h2>
<p>Besides historical counts, the dashboard shows a live <b>Active now</b> card: distinct visitors with at least one accepted <code>$pv</code> in the rolling window <code>(asOf - window, asOf]</code>, five minutes by default. It counts recent visits, not open sockets or tabs: a visitor opening several tabs or viewing pages twice counts once as a visitor and every event counts as a page view. The card refreshes every 20 seconds while its tab is visible and is independent of the historical range on screen. It is left out where there were no <code>$pv</code> events in the range or the last seven days.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/active?window=5m<span class="who">admin or API key</span></div>
<table>
<tr><th>Parameter</th><th>Default</th><th></th></tr>
<tr><td><code>window</code></td><td><code>5m</code></td><td>Rolling window: <code>30s</code>, <code>5m</code>, <code>1h</code> and so on, from 1 second to 1 hour</td></tr>
<tr><td><code>name</code></td><td><code>$pv</code></td><td>An explicit event to count recent product activity instead; must be a valid event name</td></tr>
<tr><td><code>identified</code></td><td><code>0</code></td><td><code>1</code> counts only visitors whose events carried a <code>distinctId</code> (identified-only mode)</td></tr>
</table>
<p>Returns <code>asOf</code>, <code>windowSeconds</code>, <code>activeVisitors</code> (distinct visitors), <code>pageviews</code> (matching events in the window), <code>coverage</code> and <code>pages</code>:</p>
<pre><code>curl "${o}/v1/buckets/myapp/active?window=5m" -H "authorization: Bearer $KEY"
{"asOf":"2026-12-18T12:05:30.000Z","windowSeconds":300,"activeVisitors":2,"pageviews":3,
 "coverage":{"from":"2026-12-18T12:00:30.000Z","to":"2026-12-18T12:05:30.000Z","complete":true},
 "pages":{"rows":[{"path":"/b","visitors":2}],"otherVisitors":0,"unknownVisitors":0}}</code></pre>
<ul>
<li><code>pages</code> groups each active visitor's latest matching event by its normalized route or, when absent, <code>props.page</code>. At most 8 paths are listed; visitors on other paths are summed in <code>otherVisitors</code> and those without either path in <code>unknownVisitors</code>, so the dashboard shows one bounded Other/Unknown row. No visitor hashes, IP addresses, <code>distinctId</code>s or individual visitors are returned.</li>
<li><code>coverage</code> says which part of the window active state covers: <code>from</code>, <code>to</code> and whether it is <code>complete</code>. Active state starts when a bucket is first opened on a version that tracks it; earlier events are not backfilled, so the first window after creating or upgrading a bucket can be partial.</li>
<li>Only accepted live ingest events are tracked. Imports are historical and never enter active state; gauges/readings are excluded; other event names never enter the default <code>$pv</code> count (use <code>name</code> to pick one explicitly rather than sending background jobs, heartbeats or engagement as <code>$pv</code>). Late events cannot move a visitor's latest page or last-seen time backwards, and observations with a future <code>ts</code> stay out until <code>asOf</code> reaches them. Idle visitors expire on reads, without needing a new event.</li>
<li>Anonymous visitors use the same bucket-scoped daily salted hash as <a href="#uniques">unique visitors</a>; raw IP addresses and identifiers are never stored in active state. Around UTC midnight the previous day's hash is bridged only for this short rolling window (bounded, then removed) so a visitor active across midnight counts once. Anonymous counts are estimates: a shared IP or device counts as one visitor, and a server event with neither <code>distinctId</code> nor <code>ip</code> cannot be attributed to a visitor (it still counts in <code>pageviews</code>). <code>identified=1</code> counts only <code>distinctId</code> visitors.</li>
<li>Read keys may call it for their bucket; project, limited and all-scope keys follow the same reach as other reads. Deleting a bucket removes its active state, and a recreated bucket starts with none. A project's <code>overview</code> adds up its buckets' active counts, so one person seen in two buckets counts twice as with historical visitors.</li>
</ul>

<h2 id="keys">API keys</h2>
<p>Keys for one bucket, for dashboards, scripts in the browser, embedded charts and agents. A read key cannot read raw events or bucket info, or change anything; a <a href="#access">manage key</a> can. Up to 100 per bucket. The dashboard's <b>Keys</b> tab makes and revokes them too.</p>

<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/keys<span class="who">admin</span></div>
<p>Body (all optional): <code>label</code> (up to 100 characters), <code>access</code> (<code>read</code> or <code>manage</code>, default <code>read</code>) and, for read keys, <code>origins</code>, up to 10 sites allowed to embed this key's charts, like <code>https://example.com</code> or <code>https://*.example.com</code>. Without <code>origins</code> any site may embed them.</p>
<pre><code>curl -X POST ${o}/v1/buckets/myapp/keys -H "authorization: Bearer $ADMIN_TOKEN" \\
  -d '{"label": "Status page", "origins": ["https://example.com"]}'
{"id":"key_…","key":"ocr_myapp_…","label":"Status page","prefix":"ocr_myapp_1a2b3c","origins":["https://example.com"],…}</code></pre>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/keys<span class="who">admin</span></div>
<p>Lists keys with label, prefix, access, origins, creation and last use. The secret is not returned.</p>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket/keys/:id<span class="who">admin</span></div>
<p>Revokes a key. Charts using it stop rendering.</p>

<h3 id="all-keys">All-scope keys</h3>
<p>One key for every bucket and project, today's and later ones, or for only the projects and buckets you name. This is the kind the dashboard's Keys page makes. Up to 100.</p>
<div class="ep"><span class="m POST">POST</span>/v1/keys<span class="who">admin</span></div>
<p>Body (all optional): <code>label</code>, <code>access</code>, and <code>projects</code> and <code>buckets</code> to limit the key. Without them the key reaches everything, and a manage key can create buckets and projects. With them it reaches only those names (up to 100 each, all existing); a listed project's buckets are resolved on every request, so buckets added to it later are covered. A limited manage key changes what it reaches, and can delete a project it reaches once the project has no buckets, but cannot create or delete buckets, or create or regroup projects. Read keys also take <code>origins</code>, as for <a href="#keys">API keys</a>, and embed charts of the buckets they reach, and of a project when they reach every bucket in it.</p>
<pre><code>curl -X POST ${o}/v1/keys -H "authorization: Bearer $ADMIN_TOKEN" -d '{"label": "Agent", "access": "manage"}'
{"id":"key_…","key":"ocg_…","label":"Agent","access":"manage","prefix":"ocg_1a2b3c","scope":null,…}
curl -X POST ${o}/v1/keys -H "authorization: Bearer $ADMIN_TOKEN" -d '{"label": "Shop", "projects": ["shop"], "buckets": ["blog"]}'
{"id":"key_…","key":"ocg_…","scope":{"projects":["shop"],"buckets":["blog"]},…}</code></pre>
<div class="ep"><span class="m GET">GET</span>/v1/keys<span class="who">admin</span></div>
<p>Lists all-scope keys. <code>DELETE /v1/keys/:id</code> revokes one. Only the admin token reaches these, so no key can make another all-scope key.</p>

<h2 id="embed">Embedded charts</h2>
<div class="ep"><span class="m GET">GET</span>/embed/:bucket?key=…<span class="who">read key</span></div>
<p>The key is a read-only all-scope key (<code>ocg_…</code>) that reaches the bucket, or the bucket's API key (<code>ocr_…</code>). An HTML page with a chart, made for an <code>&lt;iframe&gt;</code>. It is rendered on the server as SVG, has no JavaScript, and fills the frame.</p>
<pre><code>&lt;iframe src="${o}/embed/myapp?key=ocr_myapp_…&amp;name=export_run&amp;range=7d&amp;title=Exports"
        width="600" height="240" style="border:0" loading="lazy"&gt;&lt;/iframe&gt;</code></pre>
<table>
<tr><th>Parameter</th><th>Default</th><th></th></tr>
<tr><td><code>name</code></td><td>all events</td><td>Event name</td></tr>
<tr><td><code>metric</code></td><td><code>submissionCount</code> for all events, <code>lastValue</code> for a gauge, <code>total</code> otherwise</td><td>${metrics}</td></tr>
<tr><td><code>range</code></td><td><code>24h</code></td><td>Or <code>from</code> / <code>to</code></td></tr>
<tr><td><code>interval</code></td><td>from the range</td><td>The smallest giving at most 200 points</td></tr>
<tr><td><code>tz</code></td><td><code>+00:00</code></td><td>UTC offset for labels and boundaries</td></tr>
<tr><td><code>type</code></td><td><code>line</code></td><td><code>line</code> or <code>bar</code></td></tr>
<tr><td><code>theme</code></td><td><code>auto</code></td><td><code>auto</code> follows the viewer; <code>light</code>, <code>dark</code>. <code>transparent=1</code> drops the background</td></tr>
<tr><td><code>title</code></td><td>event name</td><td>Up to 100 characters</td></tr>
<tr><td><code>color</code></td><td>blue</td><td>6 hex digits without <code>#</code></td></tr>
<tr><td><code>refresh</code></td><td><code>0</code></td><td>Reload every N seconds, 30 to 86400</td></tr>
<tr><td><code>summary</code></td><td><code>1</code></td><td><code>0</code> hides the headline number</td></tr>
</table>
<p>A manage key is refused with <code>403</code>. Anyone who can see the page can see the key, and with it the counts of its bucket. Give each site its own key so it can be revoked alone.</p>

<h2 id="projects">Projects</h2>
<p>A project groups up to 20 buckets, for example one product's <code>shop-web</code>, <code>shop-ios</code> and <code>shop-api</code>, so they can be read and charted as one. Events stay in their buckets; each query asks every bucket and adds the answers up. Totals, <code>ok</code>, <code>fail</code> and <code>valueSum</code> are summed; <code>successRate</code> and <code>valueAvg</code> are worked out again from the sums. Project names follow the bucket name rules and are separate from bucket names. Every bucket is in exactly one project; the <a href="/dashboard">dashboard</a> picks a project and shows all its buckets, or the ones you pick.</p>

<div class="ep"><span class="m PUT">PUT</span>/v1/projects/:project<span class="who">admin</span></div>
<p>Creates the project (<code>201</code>) or replaces its bucket list (<code>200</code>). Every bucket must exist, otherwise <code>400 unknown_buckets</code> lists the missing ones. A bucket listed here moves from its old project, and a project left with no buckets is removed unless it has keys, marks, retention settings or a public dashboard. A bucket dropped from the list must have somewhere to go, so <code>409 buckets_need_project</code> lists those to move first. Deleting a bucket takes it out of its project.</p>
<pre><code>curl -X PUT ${o}/v1/projects/shop -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"buckets": ["shop-web", "shop-ios"]}'
{"name":"shop","buckets":["shop-web","shop-ios"],"createdAt":"…","updatedAt":"…"}</code></pre>
<div class="ep"><span class="m GET">GET</span>/v1/projects<span class="who">admin</span></div>
<p>Lists projects.</p>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project<span class="who">admin</span></div>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/projects/:project<span class="who">admin · manage key</span></div>
<p>Deletes the project and its keys. A project that still has buckets answers <code>409 project_has_buckets</code>: move or delete them first.</p>

<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/names<span class="who">admin · project key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/series<span class="who">admin · project key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/overview<span class="who">admin · project key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/breakdown<span class="who">admin · project key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/web/report<span class="who">admin · project key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/props<span class="who">admin · project key</span></div>
<p>The same parameters and response as the bucket endpoints, plus <code>buckets</code>, the buckets that were read. Timing percentiles are recomputed from merged bin counts across buckets, never averaged; buckets with incompatible histogram versions or units return null percentiles with <code>incompatible: true</code>. Optional series metrics merge across buckets too: submission counts are summed, <code>valueMin</code> is the smallest minimum and <code>valueMax</code> the largest maximum, while <code>valueAvg</code> is recomputed from the merged <code>valueSum</code> and <code>valueCount</code>, and coverage is partial when any bucket lacks it. A merged gauge series also carries <code>lastValueContributors</code>: each bucket whose latest reading is part of <code>summary.lastValue</code>, with <code>bucket</code>, <code>lastValue</code>, freshness <code>state</code> and <code>lastSeenAt</code>; a bucket that never recorded the gauge is absent. <code>buckets=shop-web,shop-ios</code> reads only those of the project's buckets; a list naming none of them is <code>400</code>. <code>series?by=bucket</code> also returns <code>byBucket</code>: each bucket's own points and summary, to compare them.</p>
<pre><code>curl "${o}/v1/projects/shop/series?name=checkout&amp;range=7d&amp;interval=1d&amp;by=bucket" -H "authorization: Bearer ocp_shop_…"
{"interval":"1d","points":[…],"summary":{…},"buckets":["shop-web","shop-ios"],
 "byBucket":[{"bucket":"shop-web","points":[…],"summary":{…}}, …]}</code></pre>

<div class="ep"><span class="m POST">POST</span>/v1/projects/:project/keys<span class="who">admin</span></div>
<p>Issues a project key, <code>ocp_&lt;project&gt;_…</code>. Same body and limits as <a href="#keys">API keys</a>. <code>GET</code> lists them, <code>DELETE /v1/projects/:project/keys/:id</code> revokes one.</p>
<div class="ep"><span class="m GET">GET</span>/embed/p/:project?key=…<span class="who">read key</span></div>
<p>Takes the project's key (<code>ocp_…</code>) or a read-only all-scope key that reaches every bucket of the project. A chart of the project's buckets added up, with the same parameters as <a href="#embed">embedded charts</a>.</p>

<div class="ep"><span class="m PUT">PUT</span>/v1/projects/:project/public<span class="who">admin</span></div>
<p>Body <code>{"public": true}</code> opens the project's dashboard to anyone at <code>/p/:project</code>, and lets <code>names</code>, <code>series</code>, <code>breakdown?by=reason</code> and <code>marks</code> answer without a token. Raw events, property breakdowns, keys and settings stay behind a token. <code>{"public": false}</code> closes it again. Projects are private until made public. The dashboard shares through <a href="#share-links">share links</a> instead and has no switch to open a project; on a project already public it shows the public link and a switch to close it.</p>
<p>Add <code>ranges</code>, a non-empty list of <code>1h</code>, <code>24h</code>, <code>7d</code>, <code>30d</code> and <code>90d</code>, to share only those time ranges. The public page then offers only them and opens on <code>24h</code> when it is shared, else on the shortest one. Anonymous reads must ask for a shared <code>range</code> (left out, the same default applies); other ranges and <code>from</code>/<code>to</code> get <code>403 range_not_shared</code>. Left out, the shared ranges stay as they were: every range at first. The response's <code>publicRanges</code> lists them. A public overview carries no <code>prev</code>, and its daily visitor counts cover only the range's own days.</p>
<pre><code>curl -X PUT ${o}/v1/projects/shop/public -H "authorization: Bearer $ADMIN_TOKEN" -d '{"public": true, "ranges": ["1h", "24h"]}'
# then open ${o}/p/shop</code></pre>

<h3 id="share-links">Share links</h3>
<p>A share link opens a read-only view of some of a project's buckets and time ranges to whoever has it, without making the project public. A project keeps up to ${MAX_SHARE_LINKS} links; each has its own label, buckets and ranges and is revoked on its own. The dashboard's <em>Share links</em> button does the same as these endpoints. They take the admin token or a manage key.</p>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/shares<span class="who">admin · manage key</span></div>
<div class="ep"><span class="m POST">POST</span>/v1/projects/:project/shares<span class="who">admin · manage key</span></div>
<div class="ep"><span class="m PUT">PUT</span>/v1/projects/:project/shares/:id<span class="who">admin · manage key</span></div>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/projects/:project/shares/:id<span class="who">admin · manage key</span></div>
<p>The body has <code>label</code> (up to 100 characters, or <code>null</code>), <code>buckets</code> (a list of the project's buckets, or <code>null</code> for all of them, including buckets added later), <code>ranges</code> (as for the public page) and <code>live</code> (<code>true</code> to show live counts and the latest events; default <code>false</code>). Left out on create, a link shares every bucket and range and has live view off; left out on <code>PUT</code>, a field stays as it was. Creating returns <code>201</code> with the link's <code>id</code>, <code>token</code> and <code>url</code>, <code>${o}/s/&lt;token&gt;</code>. A bucket outside the project gets <code>400 unknown_buckets</code>, a project at the limit <code>409 too_many_shares</code>. A link's buckets that later leave the project drop out of it; a link left with none stops working.</p>
<p>The token also reads the API: <code>Authorization: Bearer ocs_&lt;token&gt;</code> answers <code>overview</code>, <code>names</code>, <code>series</code>, <code>breakdown?by=reason</code>, <code>marks</code> and <code>stats</code> for that project, over the link's buckets and ranges only. That is what a public page reads, plus the <a href="#stats">stats</a> of those buckets, which <code>overview</code> includes too. Other requests get <code>403</code>, ranges not shared <code>403 range_not_shared</code>, and a revoked token or another project <code>401</code>.</p>
<p>With <code>live</code> on, the link's page shows the live panel and the latest events, with their properties, the way the owner sees them. Turn it on only for people who may see those properties. The token then also asks <code>POST /v1/live/tickets</code> for <a href="#live">live tickets</a> for the link's buckets, and reads <code>GET /v1/buckets/:bucket/events</code> of those buckets (<code>limit</code> default 8, at most 20, newest only). A bucket keeps at most 30 of its 50 live sockets for share links, so viewers of a link cannot crowd the owner out, and closes a share link's socket after 10 minutes with code <code>4001</code>; the page reconnects with a new ticket, which stops working once live view is turned off. Without live view a ticket request gets <code>403</code> and an events read <code>401</code>.</p>
<pre><code>curl -X POST ${o}/v1/projects/shop/shares -H "authorization: Bearer $ADMIN_TOKEN" -d '{"label": "investors", "buckets": ["web"], "ranges": ["7d", "30d"]}'</code></pre>

<h2 id="marks">Marks</h2>
<p>A mark pins a note to a point in time, such as a release, a config change or a campaign, so a change in the counts can be traced to what was done. The <a href="/dashboard">dashboard</a> lists them next to the counts, and the <a href="#mcp">MCP</a> tool <code>list_marks</code> gives them to an agent. A bucket or a project keeps up to ${MAX_MARKS} marks, and retention never removes them.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/marks<span class="who">admin · ingest key</span></div>
<div class="ep"><span class="m POST">POST</span>/v1/projects/:project/marks<span class="who">admin · project manage key</span></div>
<p>Adds a mark (<code>201</code>). A bucket's unrestricted ingest key can add marks to it, so a deploy script needs only that key. With <code>idempotencyKey</code>, replaying the same fields in the same bucket or project returns the existing mark with <code>200</code> instead of adding another; reusing the key with different fields is <code>409 mark_conflict</code>. A key is scoped to its bucket or project and is freed when its mark is deleted. A complete Vibeploy deployment adapter example lives in <code>examples/vibeploy</code> in the repository.</p>
<table>
<tr><th>Field</th><th>Type</th><th></th></tr>
<tr><td><code>title</code></td><td>string</td><td>Required, 1 to 200 characters</td></tr>
<tr><td><code>at</code></td><td>ms or ISO 8601</td><td>When it happened. Defaults to now; after 2000 and at most a year ahead</td></tr>
<tr><td><code>note</code></td><td>string</td><td>Up to 2000 characters</td></tr>
<tr><td><code>name</code></td><td>string</td><td>The event it is about. Leave out for the whole bucket or project</td></tr>
<tr><td><code>url</code></td><td>string</td><td>An http(s) link of up to 500 characters, such as the pull request or release</td></tr>
<tr><td><code>idempotencyKey</code></td><td>string</td><td>Optional 1 to 200 visible ASCII characters without spaces; retries with the same key and fields return the existing mark</td></tr>
</table>
<pre><code>curl -X POST ${o}/v1/buckets/myapp/marks -H "authorization: Bearer oc_myapp_…" \\
  -d '{"title": "Shipped v2 onboarding", "name": "signup", "url": "https://github.com/acme/app/pull/42"}'
{"bucket":"myapp","id":"mk_…","at":"…","title":"Shipped v2 onboarding","note":null,"name":"signup","url":"https://…","createdAt":"…"}</code></pre>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/marks<span class="who">admin · API key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/marks<span class="who">admin · project key</span></div>
<p>Marks in the range, oldest first. Takes <code>range</code> or <code>from</code>/<code>to</code> (default the last 90 days), <code>name</code> (only marks about that event, plus those about everything) and <code>limit</code> (default 200, at most 1000; the newest that many are kept). A project returns its own marks and those of its buckets; <code>bucket</code> says where each one is kept, <code>null</code> for the project's own. A bucket returns its own marks and those of every project that holds it, each of those with <code>project</code> set.</p>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket/marks/:id<span class="who">admin</span></div>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/projects/:project/marks/:id<span class="who">admin</span></div>
<p>Deletes one mark, or <code>404 mark_not_found</code>.</p>

<h2 id="stats">Stats</h2>
<p>A stat is a number pinned above a bucket's chart. A metric stat aggregates an event of one name, optionally only those whose properties match and only those that succeeded or failed, and a <code>metric</code> turns the matching events into the number, under a label you pick. <code>metric</code> is <code>total</code> (the sum of increments, one for an ordinary event; the default), <code>valueSum</code>, <code>valueAvg</code>, <code>lastValue</code> (for gauge events), <code>successRate</code>, <code>ok</code> or <code>fail</code>; values use the <a href="#series">Series</a> units and semantics, so <code>successRate</code> is from 0 to 1 and a missing value is <code>null</code>, not zero. Metrics other than <code>total</code> need <code>status: "all"</code>, and <code>lastValue</code> is only for gauges; incompatible combinations answer <code>400 invalid_stat</code>.</p>
<p>A formula stat instead derives its number from other pinned stats of the same bucket. Its <code>formula</code> references them by their stable ids (the <code>st_…</code> values in API responses; labels may be renamed without breaking the formula) and may use numeric constants, parentheses, <code>+</code>, <code>-</code>, <code>*</code>, <code>/</code> and <code>seconds</code>, the duration of the selected range or trend point in seconds. Expressions are parsed into a bounded tree (at most 500 characters, 80 nodes, 16 levels and 12 distinct inputs) and never executed as code. Missing inputs, references outside the bucket and direct or indirect cycles are rejected with <code>400 invalid_stat</code>. A formula stat takes no <code>name</code>, <code>where</code>, <code>status</code> or <code>metric</code> of its own; its response <code>metric</code> is <code>"formula"</code>, with <code>formula</code>, the distinct <code>inputs</code> in first-use order, and an optional display <code>unit</code>. The unit is only written next to the number — no conversion is implied, so write <code>100 * …</code> yourself for a percent. The dashboard formula editor inserts inputs by label, previews the expression over the range on screen and shows validation and unavailable-result feedback. On the <a href="/dashboard">dashboard</a>, <b>Add stat</b> opens the form, and right-clicking an event, a value in its breakdown or a step of the breakdown's path offers <b>Add to stats</b>, which fills the form in. A project's view shows the stats of the buckets on screen, each marked with its bucket, and edits them there; a new stat is added to the bucket picked in the form. Each stat shows a small trend line of its metric across the range. The <a href="#mcp">MCP</a> tool <code>list_stats</code> gives them to an agent. A bucket keeps up to ${MAX_STATS} stats. Stats saved before <code>metric</code> existed load as <code>total</code>, and requests that leave it out still create increment totals. Use the order menu to sort by name or value, or choose Custom order to move cards. The compare menu measures each stat against the previous equal period, the same elapsed window yesterday or last week, or the average of the previous seven days, in the browser's own time zone; the current value and each baseline are counted over exactly the same length and boundaries, with raw events covering partial rollup slots, so steady traffic shows no false change. The card then shows the signed difference, colored by whether the movement is the one the stat's direction calls better, or says partial history when kept data cannot represent either window exactly.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/stats<span class="who">admin</span></div>
<p>Adds a stat at the end (<code>201</code>), or <code>409 too_many_stats</code>; an invalid metric or incompatible combination answers <code>400 invalid_stat</code>.</p>
<table>
<tr><th>Field</th><th>Type</th><th></th></tr>
<tr><td><code>label</code></td><td>string</td><td>Required, 1 to 60 characters</td></tr>
<tr><td><code>name</code></td><td>string</td><td>Required for a metric stat. The event to aggregate</td></tr>
<tr><td><code>formula</code></td><td>string</td><td>Required for a formula stat, instead of <code>name</code>/<code>where</code>/<code>status</code>/<code>metric</code>: same-bucket stat ids, constants, parentheses, <code>+</code>, <code>-</code>, <code>*</code>, <code>/</code> and <code>seconds</code></td></tr>
<tr><td><code>unit</code></td><td>string or null</td><td>Formula display unit of up to 20 printable characters, such as <code>%</code>, <code>events/s</code> or <code>s</code>; null clears it. No conversion is implied</td></tr>
<tr><td><code>where</code></td><td>object</td><td>Up to ${MAX_STAT_WHERE} property values to match exactly, by JSON value: <code>8080</code> and <code>"8080"</code> differ, and <code>null</code> matches events without that property</td></tr>
<tr><td><code>status</code></td><td>string</td><td><code>all</code> (the default), <code>ok</code> or <code>fail</code>; only <code>total</code> accepts <code>ok</code> or <code>fail</code></td></tr>
<tr><td><code>metric</code></td><td>string</td><td><code>total</code> (the default), <code>valueSum</code>, <code>valueAvg</code>, <code>lastValue</code> (gauges only), <code>successRate</code>, <code>ok</code> or <code>fail</code></td></tr>
<tr><td><code>direction</code></td><td>string</td><td><code>higher</code>, <code>lower</code> or <code>neutral</code>: which movement a comparison calls better. Inferred from the metric and outcome when omitted (failures better falling, successes better rising)</td></tr>
</table>
<pre><code>curl -X POST ${o}/v1/buckets/myapp/stats -H "authorization: Bearer $ADMIN_TOKEN" \\
  -d '{"label": "Webshare failures", "name": "fetch", "where": {"provider": "webshare"}, "status": "fail"}'
{"bucket":"myapp","id":"st_…","label":"Webshare failures","name":"fetch","where":{"provider":"webshare"},"status":"fail","metric":"total","formula":null,"inputs":[],"unit":null,"direction":"lower","createdAt":"…"}
curl -X POST ${o}/v1/buckets/myapp/stats -H "authorization: Bearer $ADMIN_TOKEN" \\
  -d '{"label": "Average export size", "name": "export", "metric": "valueAvg"}'
curl -X POST ${o}/v1/buckets/myapp/stats -H "authorization: Bearer $ADMIN_TOKEN" \\
  -d '{"label": "Success percent", "formula": "100 * st_ok / st_attempts", "unit": "%", "direction": "higher"}'
{"bucket":"myapp","id":"st_…","label":"Success percent","name":null,"where":{},"status":"all","metric":"formula","formula":"100 * st_ok / st_attempts","inputs":["st_ok","st_attempts"],"unit":"%","direction":"higher","createdAt":"…"}</code></pre>
<p>Useful formulas include <code>st_inserted + st_updated</code>, <code>100 * st_successes / st_attempts</code>, <code>st_completed / seconds</code> (completions per second over the range), and <code>st_backlog * seconds / st_completed</code> (estimated drain seconds if no new work arrives; keep that assumption with the card, for example in its label). A formula headline evaluates the input aggregates for the whole selected range, so a ratio is the ratio of totals rather than the mean of the trend-point ratios. Each trend point evaluates the aligned input points with that point's own <code>seconds</code>. Division by zero, a missing input or an input without a value makes that headline or point explicitly unavailable: the value is <code>null</code>, <code>unavailable</code> says <code>division_by_zero</code>, <code>missing_input</code>, <code>input_unavailable</code>, <code>invalid_formula</code>, <code>cycle</code>, <code>non_finite</code>, <code>raw_scan_limit_exceeded</code> or <code>raw_scan_budget_exceeded</code>, <code>unavailableInput</code> names the input when there is one, and <code>pointUnavailable</code> is parallel to <code>trend</code>. A filtered input whose raw events do not reach back over the whole range (or trend point, or comparison window) is <code>input_unavailable</code> too, with <code>since</code> saying when they start. A filter represented exactly by its <a href="#property-rollups">property rollup</a> is not raw-limited; otherwise the filtered stat still shows its partial count, but a formula would set it against inputs and <code>seconds</code> of the full span. A latest gauge reading is used whenever there is one. A real zero input or result remains zero. The dashboard writes formula results between -1 and 1 with three significant digits, so a small rate does not read as zero. Deleting a referenced stat turns dependents into <code>missing_input</code> rather than breaking their stored definitions.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/stats<span class="who">admin · API key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/stats<span class="who">admin · project key</span></div>
<p>The stats in their order, each with its <code>metric</code>, its <code>value</code> over the range and <code>trend</code>, the same metric in about 24 equal steps of <code>trendStep</code> milliseconds from <code>from</code> on; the dashboard draws it under the number. The <code>value</code> counts the exact <code>[from, to)</code> range when raw events cover its partial rollup slots, with whole stored slots in between, and falls back to aligned rollup slots otherwise; the trend uses the aligned steps from <code>from</code>. Ratios use combined numerators and denominators: <code>successRate</code> is <code>ok / (ok + fail)</code> over the events, and <code>valueAvg</code> is the sum of values divided by the number of events carrying one. A value with no data (an empty success-rate denominator, no values, or no gauge reading yet) is <code>null</code>, distinct from zero; for a raw-backed stat with <code>where</code>, a step that ends before raw events start is also <code>null</code>. Takes <code>range</code> or <code>from</code>/<code>to</code> (default the last 24 hours). A stat without <code>where</code> reads from the stored totals. One exact property filter uses its configured <a href="#property-rollups">property rollup</a> over whole slots, with raw events only for incomplete edge slots; other stats with <code>where</code> count raw events. When a stat still depends on raw events it starts no earlier than they are kept, and its <code>since</code> says from when if that is later than <code>from</code>. If the filtered scan crosses the row limit or the request budget, that stat has value and trend null, <code>unavailable</code> set to the scan code and <code>scanError</code> with <code>code</code> and a message suggesting a shorter range; a formula using it is unavailable for the same reason, while other stats still load. A project lists the stats of each of its buckets, with <code>bucket</code> on each.</p>
<p>The dashboard keeps stat cards live: unfiltered counts, outcomes, value sums and formulas of them add each pushed count at once, while filtered stats, ratios, averages, latest gauge readings and formulas over them fetch the stats again at most every 30 seconds. When the selected range window moves forward by a point the cards are fetched again, so values, trends, comparisons and formulas drop events that have left the range even when no new events arrive. A hidden tab does not poll and catches up when shown again, and a refresh keeps open stat, chart and formula forms open.</p>
<p>With <code>compare</code> — <code>previous</code>, <code>yesterday</code>, <code>lastWeek</code> or <code>weekAverage</code> (default <code>off</code>) — each stat also carries a <code>comparison</code>: the same metric, filters and status counted over the baseline windows, or the same formula evaluated from them, batched across all of the bucket's stats. <code>previous</code> is the equal period just before <code>from</code>; <code>yesterday</code> and <code>lastWeek</code> are the same elapsed window one or seven calendar days before in <code>timeZone</code> (an IANA zone such as <code>Europe/Berlin</code>, default <code>UTC</code>), so a partial today compares with the same part of the earlier day and daylight-saving transitions move with the wall clock; <code>weekAverage</code> averages the seven matching daily windows. The current value and every baseline window are counted over the same length with raw events for partial rollup slots where they exist and whole slots in between, so a steady stream compares as unchanged and <code>previous</code> never counts an event in both windows. The comparison carries the <code>baseline</code>, the signed <code>difference</code>, the <code>relative</code> change as a ratio for counts and sums (<code>unit</code> <code>percent</code>) or the percentage-point move for successRate (<code>unit</code> <code>percentage-points</code>, with <code>relative</code> always null), <code>favorable</code> — whether the movement is the one the stat's <code>direction</code> calls better, null for neutral or unmoved stats — <code>incomplete</code> when retention or rollup resolution cannot cover the current or every baseline window exactly, and the <code>windows</code> read. A baseline covered only by a coarser tier whose slots do not line up with the window's ends, or a formula with an input that cannot be counted, is incomplete too; an incomplete window has value <code>null</code> and <code>complete</code> false. When a baseline raw scan is refused, <code>comparison.scanError</code> carries the scan code and a message suggesting a shorter range, with no baseline derived. A window partial history truncates, or one without the data a ratio needs, makes the baseline <code>null</code> rather than misleading; a zero baseline is a real zero and only suppresses the relative percentage. A share link's stats never carry a comparison, because the baseline would read before the shared range.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/compare<span class="who">admin · API key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/compare<span class="who">admin · project key</span></div>
<p>One ad-hoc comparison, counted the same way a pinned stat's is: <code>name</code> (required), <code>metric</code>, <code>status</code>, <code>where</code> and <code>direction</code> as a stat takes them, <code>range</code> or <code>from</code>/<code>to</code>, and <code>compare</code> (required, one of <code>previous</code>, <code>yesterday</code>, <code>lastWeek</code>, <code>weekAverage</code>) with <code>timeZone</code>. Returns the <code>current</code> window's value and coverage, every baseline window in <code>windows</code>, the <code>comparison</code> in the same shape a stat carries, and <code>caveats</code>: what to keep in mind before trusting the numbers, such as property filters without exact stored coverage or incomplete windows not counting as zero. Windows are read at the same exact boundaries, with raw events for partial rollup slots where they exist; a window that kept tiers cannot represent has value <code>null</code> and <code>complete</code> false. A filtered comparison whose raw scan crosses the row limit or the shared budget of its windows answers the explicit <code>400</code> scan error rather than a partial comparison. A project adds its buckets' counts, outcomes, value sums and gauge readings up before the metric is derived, so a rate or average is of all their events, not an average of rates.</p>
<pre><code>curl "${o}/v1/buckets/myapp/compare?name=signup&amp;range=24h&amp;compare=yesterday&amp;timeZone=Europe/Berlin" \
  -H "authorization: Bearer $ADMIN_TOKEN"
{"name":"signup","metric":"total","status":"all","where":{},"direction":"neutral","from":"…","to":"…",
 "mode":"yesterday","timeZone":"Europe/Berlin","bucket":"myapp",
 "current":{"value":41,"complete":true},
 "windows":[{"from":"…","to":"…","value":36,"complete":true}],
 "comparison":{"baseline":36,"difference":5,"relative":0.1389,"unit":"percent","favorable":null,"incomplete":false},
 "caveats":[]}</code></pre>
<div class="ep"><span class="m PATCH">PATCH</span>/v1/buckets/:bucket/stats/:id<span class="who">admin</span></div>
<p>Changes the fields given, <code>direction</code> included, and keeps the rest. A formula stat's <code>formula</code> and <code>unit</code> can change; a metric stat cannot become a formula stat, nor the reverse. Formula source and units are nullable columns added idempotently when storage opens, so existing metric stats are unchanged and older clients simply do not create formulas.</p>
<div class="ep"><span class="m PUT">PUT</span>/v1/buckets/:bucket/stats/order<span class="who">admin</span></div>
<p>Body <code>{"ids": [...]}</code> (up to 24) puts those stats first, in that order; the others follow in theirs. An unknown id answers <code>404 stat_not_found</code>. Returns <code>{"stats": [...]}</code> in the new order, without values.</p>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket/stats/:id<span class="who">admin</span></div>
<p>Deletes one stat, or <code>404 stat_not_found</code>.</p>

<h2 id="alerts">Alerts</h2>
<p>An alert rule watches one event in a bucket, records incident state and transition history, and notifies selected destinations when an incident fires and recovers. The bucket's Durable Object alarm evaluates due rules even when no new events arrive, while still running archive and retention work and waking at the earliest deadline. Delivery runs outside rule evaluation, so a slow webhook does not delay detection. A bucket keeps up to ${MAX_ALERTS} rules and ${MAX_ALERT_DESTINATIONS} destinations. The dashboard has an <b>Alerts</b> tab per project (with its bucket chips) and a bucket link, with destination setup and tests, per-rule destination selection, an editor for label, event, metric, filter, window, condition, threshold, minimum sample count, consecutive violations and cooldown, plus preview, pause/resume and history.</p>
<h3 id="alert-conditions">Conditions and metrics</h3>
<table>
<tr><th>condition</th><th>What violates it</th><th>metric and threshold</th></tr>
<tr><td><code>noData</code></td><td>No sample for the event in the trailing <code>window</code>. Silence starts at the later of the last sample and the rule's baseline: creation, a change to the event name or condition, or deletion of the event's data.</td><td><code>metric</code> is <code>total</code>, <code>threshold</code> is <code>null</code>; observed value is the age in milliseconds.</td></tr>
<tr><td><code>staleGauge</code></td><td>The event's <a href="#freshness">freshness monitor</a> is stale. <code>never_seen</code> and <code>unmonitored</code> cannot decide.</td><td><code>metric</code> is <code>lastValue</code>, <code>threshold</code> is <code>null</code>; observed value is the staleness age in milliseconds and the evaluation threshold is expected interval plus grace.</td></tr>
<tr><td><code>above</code>, <code>below</code></td><td>The metric is strictly above or strictly below <code>threshold</code>.</td><td>Any metric: <code>total</code>, <code>valueSum</code>, <code>valueAvg</code>, <code>lastValue</code>, <code>successRate</code>, <code>ok</code> or <code>fail</code>. A real zero reading is zero, distinct from no value.</td></tr>
<tr><td><code>drop</code></td><td>The percentage drop from the previous equal window is at least <code>threshold</code> (greater than 0, at most 100 percent). A zero or non-positive previous value cannot decide.</td><td>Any metric; observed value is the drop percentage.</td></tr>
<tr><td><code>lowSuccessRate</code></td><td><code>successRate</code> is strictly below <code>threshold</code> (0–1).</td><td><code>metric</code> must be <code>successRate</code>.</td></tr>
</table>
<p><code>window</code> (or <code>windowMs</code>) is required and accepts a duration such as <code>15m</code>, <code>1h</code> or <code>7d</code> (or milliseconds, longer than zero). Numeric conditions use <code>metric</code> as in <a href="#stats">Stats</a>, with optional property filter <code>where</code> (up to 3 exact JSON values; one exact value can use its <a href="#property-rollups">property rollup</a>) and outcome filter <code>status</code> (<code>all</code>, <code>ok</code> or <code>fail</code>; only <code>total</code> accepts <code>ok</code>/<code>fail</code>). A rule with one exact property filter can use its configured property rollup over whole slots and raw events at incomplete edges; any other rule with <code>where</code> reads raw events. When its trailing window, or a <code>drop</code> rule's previous equal window, cannot be counted exactly under the current retention or an earlier purge, its evaluation is <code>unavailable</code> with reason <code>incomplete_data</code> and leaves state, streak and any incident unchanged. If the bounded raw scan refuses the window, the reason is <code>raw_scan_limit_exceeded</code> or <code>raw_scan_budget_exceeded</code>; that refusal likewise neither fires nor recovers a rule. A raw-backed window exactly as long as raw retention is covered; raw retention <code>0</code> never covers a raw-backed filtered window, but does not by itself disable one fully represented by a property rollup. <code>minSamples</code> defaults to 0; it counts outcomes for <code>successRate</code>, values for <code>valueSum</code>/<code>valueAvg</code>, and submissions for other metrics. Rollup rows whose submission count is unknown or partial (written before accepted-entry counting, or only partly covered since) use <code>total</code> as the sample-count estimate; <code>total</code> is the sum of increments and can differ from the number of submissions for typed counters with explicit amounts. Fully recorded rows use their stored submission count. Too few samples, no value or an evaluation error leave the current state and any open incident unchanged. <code>consecutiveViolations</code> defaults to 1 (1–100): a higher value emits <code>pending</code> before confirming <code>firing</code>. <code>cooldown</code> (or <code>cooldownMs</code>) defaults to 0 and suppresses a new incident after a recovery until it ends; while suppressing, no new incident opens.</p>
<p>Numeric conditions count the exact trailing window ending at evaluation time. Partial slots at each end are counted from raw events and whole slots between them from stored rollups; a configured one-property filter uses its property rows for those whole slots. When raw events do not reach the window's ends (raw retention <code>0</code>, or older than raw retention), evaluation uses adjacent, non-overlapping aligned windows of equal whole-slot length ending at the last completed slot boundary, rounded down to whole slots, and reports those bounds in <code>from</code>/<code>to</code> and in transition windows. A window shorter than one rollup slot cannot be evaluated from rollups alone and answers <code>unavailable</code> with reason <code>window_too_short</code>. For <code>drop</code>, the previous equal window ends where the current one starts, so the two never share events.</p>
<h3 id="alert-states">States, incidents and transitions</h3>
<p>A <code>noData</code> rule stores a <code>silenceFrom</code> baseline. Changing only its label, destinations, window or other fields keeps it; changing the event name or condition, or deleting the watched event's data, resets it to that time. An open incident recovers on the next evaluation after such a reset unless the fresh window has already elapsed, and a new incident can fire once a full window passes without a sample. Pausing stops evaluation only: resuming does not reset the baseline, so a rule already silent past its window may fire at the first check after resume. Rules persist <code>healthy</code>, <code>pending</code>, <code>firing</code> and <code>recovered</code> state, the consecutive violation count, cooldown boundary, last observed value and sanitized <code>lastError</code> code. Each transition has a stable <code>eventId</code>, <code>timestamp</code>, <code>kind</code>, optional <code>incidentId</code>, the sanitized rule snapshot, <code>observedValue</code>, <code>threshold</code>, <code>sampleCount</code>, incident start <code>incidentStartedAt</code>, the UTC evaluation window (<code>windowFrom</code>/<code>windowTo</code>) and a relative <code>dashboardLink</code>. One incident gets one <code>firing</code> transition and at most one <code>recovered</code> transition, sharing a stable incident ID; repeated evaluations while firing, duplicate alarms and restarts never emit another firing or recovery for the same incident. A pending streak that clears emits a <code>healthy</code> transition with no incident. Rules are paused without evaluating or transitioning, and resume from their persisted state. History keeps the newest 5000 transitions and 2000 recovered incidents per bucket.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/alerts<span class="who">admin or API key</span></div>
<p>Lists the bucket's rules with their sanitized current state, in creation order. Read keys may inspect them; only rule configuration and state are returned, with no credentials or raw evaluation errors.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/alerts<span class="who">admin · manage key</span></div>
<p>Creates a rule (<code>201</code>), or <code>409 too_many_alerts</code>. Body fields: <code>label</code> (1–80), <code>name</code> (event), <code>condition</code>, <code>metric</code>, <code>threshold</code> (number, null for <code>noData</code>/<code>staleGauge</code>), <code>window</code>/<code>windowMs</code>, optional <code>minSamples</code>, <code>consecutiveViolations</code>, <code>cooldown</code>/<code>cooldownMs</code>, <code>where</code>, <code>status</code>, <code>destinationIds</code> (up to 10 existing destinations) and <code>paused</code>. Invalid bodies answer <code>400 invalid_alert</code>.</p>
<pre><code>curl -X POST ${o}/v1/buckets/myapp/alerts -H "authorization: Bearer $ADMIN_TOKEN" \\
  -d '{"label":"Silent workers","name":"worker_heartbeat","condition":"noData","window":"15m"}'
curl -X POST ${o}/v1/buckets/myapp/alerts -H "authorization: Bearer $ADMIN_TOKEN" \\
  -d '{"label":"Low ready IPs","name":"ready_ips","condition":"below","metric":"lastValue","threshold":10,"window":"5m"}'
curl -X POST ${o}/v1/buckets/myapp/alerts -H "authorization: Bearer $ADMIN_TOKEN" \\
  -d '{"label":"Low checkout success","name":"checkout","condition":"lowSuccessRate","threshold":0.2,"window":"30m","minSamples":50,"consecutiveViolations":2,"cooldown":"10m"}'</code></pre>
<div class="ep"><span class="m PATCH">PATCH</span>/v1/buckets/:bucket/alerts/:id<span class="who">admin · manage key</span></div>
<p>Changes fields left in the body; omitted fields keep their values (condition defaults normalize metric, threshold, filter and status). Returns the updated rule or <code>404 alert_not_found</code>.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/alerts/:id/pause<span class="who">admin · manage key</span></div>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/alerts/:id/resume<span class="who">admin · manage key</span></div>
<p>Pause stops evaluation and transitions until resumed; resume keeps the current state, silence baseline and any open incident and schedules a prompt check. Both return the rule.</p>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket/alerts/:id<span class="who">admin · manage key</span></div>
<p>Deletes a rule together with its transitions and incidents, or <code>404 alert_not_found</code>.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/alerts/preview<span class="who">admin · manage key</span></div>
<p>Evaluates a complete draft rule body with the same evaluator as alarms without storing anything. A <code>noData</code> draft is measured from the last sample, so it shows the current silence; the saved rule still waits a full window from its baseline. Returns <code>rule</code> and <code>evaluation</code> (<code>outcome</code>: <code>ok</code>, <code>violation</code> or <code>unavailable</code>; <code>violated</code>, <code>observedValue</code>, <code>threshold</code>, <code>sampleCount</code>, <code>reason</code>, <code>from</code>, <code>to</code>). When unavailable, <code>reason</code> is a stable code such as <code>incomplete_data</code> for a filtered window or drop baseline before complete raw events, <code>insufficient_samples</code>, <code>no_value</code>, <code>zero_baseline</code>, <code>never_seen</code>, <code>unmonitored</code>, <code>not_gauge</code>, <code>raw_scan_limit_exceeded</code>, <code>raw_scan_budget_exceeded</code> or <code>evaluation_failed</code>; a scan refusal also carries <code>scanError</code> with a message suggesting a shorter window, and the dashboard preview and rule list show it.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/alerts/transitions<span class="who">admin or API key</span></div>
<p>Transition history, newest first. Filters: <code>ruleId</code>, <code>incidentId</code>, <code>kind</code> (<code>healthy</code>, <code>pending</code>, <code>firing</code>, <code>recovered</code>), <code>from</code>/<code>to</code>, <code>limit</code> (default 100, at most 1000). Each transition carries the delivery contract fields: <code>eventId</code>, <code>timestamp</code>, <code>rule</code>, <code>observedValue</code>, <code>threshold</code>, <code>incidentStartedAt</code>, <code>windowFrom</code>, <code>windowTo</code> and <code>dashboardLink</code>, beside <code>kind</code>, <code>incidentId</code> and <code>sampleCount</code>.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/alerts/incidents<span class="who">admin or API key</span></div>
<p>Incident history, newest started first. Filters: <code>ruleId</code>, <code>status</code> (<code>firing</code> or <code>recovered</code>), <code>limit</code> (default 100, at most 1000). Each incident has a stable <code>id</code>, <code>rule</code>, <code>status</code>, <code>startedAt</code>, <code>recoveredAt</code>, <code>firingEventId</code>, <code>recoveryEventId</code>, <code>observedValue</code>, <code>threshold</code> and <code>dashboardLink</code>.</p>
<h3 id="alert-delivery">Destinations and delivery</h3>
<p>A destination is a generic HTTPS webhook, Telegram chat, Slack incoming webhook or email recipient. Destination endpoints, including redacted status reads and tests, need a manage key. Responses contain the webhook or Slack origin (never its path or query), only the end of a Telegram chat id, or a masked email address, plus <code>status</code> (<code>never_used</code>, <code>ok</code> or <code>failing</code>), <code>lastSuccessAt</code>, <code>lastFailureAt</code>, a sanitized stable <code>lastFailure</code> code and <code>lastDeliveryId</code>. The list also carries the boolean <code>emailAvailable</code>, never the configured sender address. Webhook signing secrets, Slack webhook URLs and Telegram bot tokens are never returned. They are sealed with <code>ALERTS_SECRET_KEY</code> when that Worker secret is set, otherwise with <code>ADMIN_TOKEN</code>. The default configuration keeps Workers Traces disabled because automatic fetch spans can record full outbound URLs, including webhook query strings, Slack webhook secret paths and Telegram's required bot-token path.</p>
<p>After introducing <code>ALERTS_SECRET_KEY</code>, secrets sealed with the admin token stay readable for as long as <code>ADMIN_TOKEN</code> is unchanged. A bucket reseals all of its destinations with the new key when it delivers with an old secret or sends a test. <b>Before rotating <code>ADMIN_TOKEN</code>, send one test in every bucket that has destinations</b>; it reseals even if the test notification itself fails. Without <code>ALERTS_SECRET_KEY</code>, rotating <code>ADMIN_TOKEN</code> makes the secrets unreadable until they are entered again, and so does changing <code>ALERTS_SECRET_KEY</code> itself.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/alerts/destinations<span class="who">admin · manage key</span></div>
<p>Creates a destination (<code>201</code>), or <code>409 too_many_destinations</code>. Webhook body: <code>{"kind":"webhook","label":"Operations","url":"https://hooks.example.com/opencounter","secret":"…"}</code>. The URL must be public HTTPS of at most 2048 characters, without credentials; literal loopback, private, link-local, multicast, documentation, local and single-label internal hostnames are rejected, and redirects are never followed. The secret is 8–256 characters and signs every webhook. Telegram body: <code>{"kind":"telegram","label":"Operations","botToken":"123456:…","chatId":"-100…"}</code>; <code>chatId</code> may also be a channel username such as <code>@operations</code>. Slack body: <code>{"kind":"slack","label":"Operations","url":"https://hooks.slack.com/services/T…/B…/…"}</code>; only the exact three-part incoming-webhook path on <code>hooks.slack.com</code> or <code>hooks.slack-gov.com</code> is accepted, with no query, fragment or credentials, and no separate secret field. Email body: <code>{"kind":"email","label":"Operations","email":"ops@example.com"}</code>; the recipient must be one syntactically valid address and cannot contain header-injection characters. Invalid input answers <code>400 invalid_destination</code>. Creating an email destination without both the <code>EMAIL</code> binding and a syntactically valid <code>ALERTS_EMAIL_FROM</code> sender answers <code>503 email_not_configured</code>; existing email destinations can still be read, changed, tested and deleted while email is unavailable.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/alerts/destinations<span class="who">admin · manage key</span></div>
<p>Lists redacted destination status and <code>emailAvailable</code>. When that boolean is false, the dashboard disables the Email kind as <code>Email (not configured)</code> rather than presenting it as working. Read-only keys receive <code>403</code>.</p>
<div class="ep"><span class="m PATCH">PATCH</span>/v1/buckets/:bucket/alerts/destinations/:id<span class="who">admin · manage key</span></div>
<p>Changes <code>label</code>, target or secret fields given; omitted fields keep their values and the kind cannot change. Secrets are write-only.</p>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket/alerts/destinations/:id<span class="who">admin · manage key</span></div>
<p>Deletes a destination, removes it from every rule and discards its queued deliveries.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/alerts/destinations/:id/test<span class="who">admin · manage key</span></div>
<p>Sends one synthetic <code>opencounter.alert.test</code> notification immediately and returns <code>{"ok":true|false,"deliveryId":"adt_…","responseStatus":…,"error":…}</code>. Failure codes are stable and sanitized, such as <code>timeout</code>, <code>redirect_blocked</code>, <code>invalid_credentials</code> or <code>email_not_configured</code>; response bodies and transport messages are not exposed. A bucket sends at most ${ALERT_TESTS_PER_WINDOW} tests per minute, then answers <code>429 rate_limited</code> with <code>retry-after</code>.</p>
<p>Select up to 10 destinations on a rule with <code>destinationIds</code> when creating or patching it. A firing or recovery transition is queued atomically with the transition itself, keyed by <code>(eventId, destinationId)</code>. Repeating evaluation, an alarm retry or a restart therefore cannot create a second logical notification. The queue is bounded to ${MAX_ALERT_DELIVERIES} rows per bucket. A bucket sends to up to ${ALERT_DELIVERY_CONCURRENCY} destinations at once, and to each destination one notification at a time, oldest due first; one waiting for a retry does not hold back later ones. A delivery keeps the same <code>deliveryId</code> for all attempts, times out after 10 seconds, retries 429, 5xx, 408, network failures and transient email-provider failures with exponential backoff starting at 30 seconds (capped at two hours), honors a longer <code>Retry-After</code> of up to 24 hours, and stops after ${ALERT_DELIVERY_MAX_ATTEMPTS} attempts. Redirects, invalid credentials and permanent email rejections are terminal. When recovery is queued, pending firing retries for that incident are cancelled so an obsolete firing does not arrive after the recovery. Recovery goes to the destinations selected on the rule when it recovers: one removed during an incident gets no recovery, and one added gets a recovery without the firing. Rule cooldown still decides whether another incident can open.</p>
<p>Webhook payloads are JSON and include project, bucket, the complete sanitized rule snapshot, observed value, threshold, sample count, UTC window, incident ID, transition and dashboard link:</p>
<pre><code>{
  "type": "opencounter.alert.transition",
  "id": "adl_…",
  "deliveryId": "adl_…",
  "eventId": "ale_…",
  "timestamp": "2026-12-10T12:00:00.000Z",
  "transition": "firing",
  "incidentId": "inc_…",
  "incidentStartedAt": "2026-12-10T11:58:00.000Z",
  "project": "shop",
  "bucket": "myapp",
  "rule": { "id": "al_…", "label": "Low checkout success", "name": "checkout", "…": "…" },
  "observedValue": 0.12,
  "threshold": 0.2,
  "sampleCount": 84,
  "window": { "from": "2026-12-10T11:30:00.000Z", "to": "2026-12-10T12:00:00.000Z", "ms": 1800000 },
  "dashboardLink": "https://opencounter.example.com/dashboard#b/myapp/alerts?rule=al_…"
}</code></pre>
<p>Every webhook also carries <code>x-opencounter-event</code>, <code>x-opencounter-event-id</code>, <code>x-opencounter-delivery-id</code>, <code>x-opencounter-timestamp</code> and <code>x-opencounter-signature</code>. The signature is <code>t=&lt;unix seconds&gt;,v1=&lt;64 lowercase hex&gt;</code>, where <code>v1</code> is the HMAC-SHA256 of <code>&lt;timestamp&gt;.&lt;raw request body&gt;</code> using the destination secret. Receivers should recompute it over the exact raw body, compare in constant time, use the timestamp for replay tolerance, and deduplicate retries by <code>deliveryId</code>:</p>
<pre><code>const expected = createHmac("sha256", secret)
  .update(timestamp + "." + rawBody)
  .digest("hex");
// compare expected with the v1 value from x-opencounter-signature</code></pre>
<p>Telegram messages carry the same fields in escaped HTML (<code>parse_mode: HTML</code>) with a dashboard link. Slack and email messages are compact firing/recovery notifications with state, observed value, expected range, incident duration, UTC window and dashboard link. Slack user-controlled text is mrkdwn-escaped, so text such as <code>&lt;!channel&gt;</code> or <code>&lt;@user&gt;</code> cannot become a mention or link. Email is sent with both HTML and text bodies; user-controlled HTML is escaped and control characters are removed from the subject. Recipients are validated without CR, LF or other header-injection characters.</p>
<p>Email uses the optional Cloudflare Email Service <code>send_email</code> binding named <code>EMAIL</code>. Onboard the sending domain in Cloudflare Email Service (for example <code>wrangler email sending enable yourdomain.com</code>; the domain must use Cloudflare DNS), add the binding shown in <code>wrangler.jsonc</code>, and set the <code>ALERTS_EMAIL_FROM</code> var to a sender on that domain. No extra API token is required. The binding may use <code>allowed_sender_addresses</code> or <code>allowed_destination_addresses</code> restrictions. Without the binding or a syntactically valid sender the rest of the deployment is unaffected: new email destinations are refused with <code>503 email_not_configured</code>, existing ones are marked not configured in the dashboard, and their deliveries answer the sanitized <code>email_not_configured</code> failure.</p>
<p>Absolute dashboard links use <code>PUBLIC_BASE_URL</code> when set; otherwise the origin most recently seen on an alert management request, and finally a relative link. Set <code>PUBLIC_BASE_URL</code> to the public dashboard origin for reproducible notifications.</p>
<p><strong>Migration.</strong> Alert storage is additive: opening a bucket creates or upgrades the <code>alerts</code>, <code>alert_transitions</code>, <code>alert_incidents</code>, <code>alert_destinations</code> and <code>alert_deliveries</code> tables automatically. Existing rules gain an empty <code>destinationIds</code> list and older transitions gain null incident-start and window fields; existing events, rollups, marks, stats, monitors, keys and clients are unchanged.</p>
<h2 id="charts">Charts</h2>
<p>A saved chart draws several series on one aligned timeline in the <a href="/dashboard">dashboard</a>: counters or gauges, filtered by properties and outcome, optionally broken down by a property, on a left or right axis of its own unit, as lines or stacked bars. Gaps in a reading stay gaps. All of a chart's series share one range, timezone and resolution, and the dashboard refreshes them together as live counts arrive. A bucket keeps up to ${MAX_CHARTS} charts of up to ${MAX_CHART_SERIES} series each. Readers see a chart and can toggle its series and change the range; saving, editing and deleting need a manage key. Charts are kept per bucket and are not on public or shared pages.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/charts<span class="who">admin · manage key</span></div>
<p>Saves a chart (<code>201</code>), or <code>409 too_many_charts</code>. An invalid body answers <code>400 invalid_chart</code> with a message naming the field.</p>
<table>
<tr><th>Field</th><th>Type</th><th></th></tr>
<tr><td><code>title</code></td><td>string</td><td>Required, 1 to 80 characters</td></tr>
<tr><td><code>kind</code></td><td>string</td><td><code>line</code> (the default) or <code>bar</code>. Bars stack per axis, so the series on one axis must share a unit: <code>events</code> for <code>total</code>, <code>ok</code> and <code>fail</code>, <code>rate</code> for <code>successRate</code>, or the metric's own unit</td></tr>
<tr><td><code>series</code></td><td>list</td><td>Required, 1 to ${MAX_CHART_SERIES} series (below)</td></tr>
</table>
<table>
<tr><th>Series field</th><th>Type</th><th></th></tr>
<tr><td><code>name</code></td><td>string</td><td>Required. The event to draw</td></tr>
<tr><td><code>metric</code></td><td>string</td><td><code>total</code> (the default), <code>ok</code>, <code>fail</code>, <code>successRate</code>, <code>valueAvg</code>, <code>valueSum</code> or <code>lastValue</code>; <code>lastValue</code> reads gauges</td></tr>
<tr><td><code>where</code></td><td>object</td><td>Property values to match exactly, as for a <a href="#stats">stat</a>. A series with one exact <code>where</code> value or a configured <code>groupBy</code> uses that <a href="#property-rollups">property rollup</a> over whole slots and raw events at incomplete edges when exact; otherwise it reads raw events when it has <code>where</code> or <code>groupBy</code>, when its <code>status</code> is <code>none</code>, or when a value metric is filtered to one outcome. Anything else reads the stored counts, whose coverage is bounded by rollup retention</td></tr>
<tr><td><code>status</code></td><td>string</td><td><code>all</code> (the default), <code>ok</code>, <code>fail</code> or <code>none</code> (events without an outcome)</td></tr>
<tr><td><code>label</code></td><td>string</td><td>1 to 80 characters; the default is the event and metric</td></tr>
<tr><td><code>color</code></td><td>string</td><td>6 hex digits; the dashboard picks one otherwise</td></tr>
<tr><td><code>axis</code></td><td>string</td><td><code>left</code> (the default) or <code>right</code></td></tr>
<tr><td><code>groupBy</code></td><td>string</td><td>A property key to break the series down by. The <code>topN</code> largest groups draw one series each; when smaller ones are left out the series answer <code>truncated</code> and the dashboard marks them</td></tr>
<tr><td><code>topN</code></td><td>number</td><td>1 to ${MAX_CHART_GROUPS}, default 3</td></tr>
</table>
<pre><code>curl -X POST ${o}/v1/buckets/myapp/charts -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"title": "Webshare operations", "kind": "bar", "series": [
    {"name": "ready_ips", "metric": "lastValue", "label": "Ready IPs", "axis": "left"},
    {"name": "fetch", "metric": "ok", "where": {"provider": "webshare"}, "label": "Successful fetches", "axis": "right"},
    {"name": "fetch", "metric": "fail", "where": {"provider": "webshare"}, "status": "fail", "label": "Failed fetches", "axis": "right"},
    {"name": "fetch", "metric": "fail", "where": {"status": 403}, "label": "HTTP 403", "axis": "right"}]}'
{"bucket":"myapp","id":"ch_…","title":"Webshare operations","kind":"bar","series":[…],"createdAt":"…","updatedAt":"…"}</code></pre>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/charts<span class="who">admin · API key</span></div>
<p>The saved charts in their order, with <code>access</code>: <code>read</code> for a read-only key, <code>manage</code> otherwise.</p>
<div class="ep"><span class="m PUT">PUT</span>/v1/buckets/:bucket/charts/:id<span class="who">admin · manage key</span></div>
<p>Replaces a chart whole; the body is the same as on create. An unknown id answers <code>404 chart_not_found</code>.</p>
<div class="ep"><span class="m DELETE">DELETE</span>/v1/buckets/:bucket/charts/:id<span class="who">admin · manage key</span></div>
<p>Deletes one chart, or <code>404 chart_not_found</code>.</p>
<div class="ep"><span class="m POST">POST</span>/v1/buckets/:bucket/charts/data<span class="who">admin · API key</span></div>
<p>Draws up to ${MAX_CHART_BATCH} charts in one request. Body: <code>ids</code>, saved charts to draw, and <code>charts</code>, unsaved chart bodies in the create shape, so a client can preview a chart it has not saved. Either alone is enough. Unknown ids come back in <code>missing</code>. Takes the same <code>range</code> or <code>from</code>/<code>to</code>, <code>interval</code> and <code>tz</code> as <a href="#series">series</a>; without an interval the range picks one, and a range reaching into coarser retention tiers draws every series at the coarsest step of any of them, so the points still line up. Each series is its config with <code>points</code> (one per step, <code>null</code> where nothing is stored), its <code>unit</code>, its event <code>type</code>, a <code>summary</code> over the range and <code>source</code>: <code>rollup</code> means stored rows covered the series, <code>mixed</code> means property rows covered whole slots with raw edge fills, and <code>raw</code> series start no earlier than raw events are kept, with a step before then <code>null</code> and <code>limitedFrom</code> saying from when they are stored. <code>countsFrom</code> says from when aggregate counts are complete after retention removals. A chart worth more than ${MAX_DRAWN_SERIES} series drawn keeps its first series (groups rank largest first) and answers <code>capped</code>. A series without filters reads the stored counts; <code>countsFrom</code> says from when they are complete. If a raw-backed scan crosses the row limit or the batch budget, that chart's data carries <code>error</code> with the scan <code>code</code> and a message suggesting a shorter range, and an empty <code>series</code> list rather than partial points; the other charts in the response still draw.</p>

<h2 id="mcp">MCP</h2>
<p><code>POST /mcp</code> is a Model Context Protocol server (streamable HTTP, answered as plain JSON), so an agent can read the counts and decide what to work on next, and, with a manage key, keep stats, marks and settings up to date.</p>
<h3>Sign in with OAuth</h3>
<p>Add the URL alone and the client signs in: it finds the authorization server from the <code>401</code> on <code>/mcp</code>, registers itself and opens a page here. Paste a key there to grant what it reaches, or the admin token to pick, as on the Keys page: all projects, or any mix of projects and buckets. A picked project covers buckets added to it while that project lives. A grant to a picked bucket or project ends when that resource is deleted; making another with the same name does not restore it. When none of the picked resources remain, the client must connect again, and covering a replacement takes new consent. Tokens issued before grants carried these identities cannot be verified and stop working, so those clients must connect again too. Picking all projects instead covers everything in the account, including resources made later. A browser signed in to the dashboard offers to continue as admin. The client asks for the <code>read</code> scope, or <code>read manage</code>; manage is granted only when the client asked for it and the pasted key is a manage key, or the admin chooses it. The client gets a one-hour access token and a 30-day refresh token; it never sees the key you pasted.</p>
<pre><code>{
  "mcpServers": {
    "opencounter": { "type": "http", "url": "${o}/mcp" }
  }
}</code></pre>
<p>Access granted with a key ends when that key is deleted. Changing <code>ADMIN_TOKEN</code> ends every OAuth grant. Discovery lives at <code>/.well-known/oauth-protected-resource/mcp</code> and <code>/.well-known/oauth-authorization-server</code>; PKCE (S256) is required, and redirect URIs must use https, http on localhost, or an app's own scheme.</p>
<h3>Or send a key</h3>
<p>Clients without OAuth send a key as a Bearer token: an API key (<code>ocr_…</code>) for its bucket, a project key (<code>ocp_…</code>) for its project, an all-scope key (<code>ocg_…</code>) for everything. Each tool goes through that key's own endpoints, so it can do no more than the key. With a project key, tools take a <code>bucket</code> to work on one of its buckets; with an all-scope key, they take a <code>bucket</code> or a <code>project</code>.</p>
<pre><code>{
  "mcpServers": {
    "opencounter": {
      "type": "http",
      "url": "${o}/mcp",
      "headers": { "Authorization": "Bearer ocp_shop_…" }
    }
  }
}</code></pre>
<h3>Charts</h3>
<p>Every tool returns its data as JSON text and <code>structuredContent</code>. Clients that support MCP Apps also draw it: the chart tools point at <code>ui://opencounter/chart.html</code> (<code>_meta.ui.resourceUri</code>), a self-contained view that draws series, success rates, breakdowns, web reports and comparisons and makes no network requests.</p>
<table>
<tr><th>Tool</th><th>What it returns</th><th>Chart</th></tr>
<tr><td><code>list_events</code></td><td>Every event name in the range with totals, ok, fail, success rate and when it was last seen</td><td>bars</td></tr>
<tr><td><code>query_series</code></td><td>Counts over time for one event or all of them, with a summary; timing events include count, mean and approximate P50/P95/P99</td><td>stacked bars, or a line for a gauge</td></tr>
<tr><td><code>success_rate</code></td><td>Events reported with ok or fail, most failures first</td><td>success and failure split</td></tr>
<tr><td><code>breakdown</code></td><td>One event split by failure reason or by a property, with visitors per raw-backed value; <code>where</code> narrows to property values, to split several levels deep; <code>source: "archive"</code> reads the R2 archive</td><td>bars</td></tr>
<tr><td><code>web_report</code></td><td>The <a href="#web-reports">web report</a>: page views, visitors, visits, engagement rates, entry and exit pages in a summary, aligned series and breakdown rows by page, source, campaign, device, geography or custom properties</td><td>bars</td></tr>
<tr><td><code>list_conversion_goals</code>, <code>conversion_report</code></td><td>A bucket's conversion goals and one goal's conversion, visitor, finalized-visit rate, boundary and acquisition breakdown report</td><td>bars</td></tr>
<tr><td><code>list_experiments</code>, <code>experiment_results</code></td><td>A bucket's <a href="#experiments">experiments</a> and one experiment's results per goal: units, rates, lift with its interval, p-value, chance to beat the control, expected loss, value per unit and the sample-ratio check</td><td>—</td></tr>
<tr><td><code>web_engagement</code></td><td>The <a href="#engagement-reports">engagement report</a>: measured coverage, visible time, maximum depth and reach by canonical path</td><td>bars</td></tr>
<tr><td><code>list_properties</code></td><td>The property keys sent with one event, most used first</td><td>—</td></tr>
<tr><td><code>list_stats</code></td><td>The <a href="#stats">stats</a> pinned on the dashboard, each with its label, metric and value over the range</td><td>—</td></tr>
<tr><td><code>list_marks</code></td><td>The <a href="#marks">marks</a> in the range: what was changed, and when</td><td>—</td></tr>
<tr><td><code>compare_ranges</code></td><td>The last range against the one before it, to check whether a change helped</td><td>before and after</td></tr>
<tr><td><code>estimate_queue_completion</code></td><td>When a gauge backlog will clear from a completion counter and optional arrival counter: rates per second over the covered rate window, net drain, remaining seconds, UTC completion time, assumptions, units and coverage; unavailable for a stale backlog or insufficient history</td><td>—</td></tr>
<tr><td><code>find_stale_metrics</code></td><td>Monitored events that stopped reporting or never reported, paged, each with its bucket, expected interval, last seen time, age and state</td><td>—</td></tr>
<tr><td><code>compare_periods</code></td><td>One event's metric over a range against a baseline window, counted like a pinned stat's comparison, with both windows, deltas, units, coverage and caveats</td><td>—</td></tr>
<tr><td><code>detect_anomalies</code></td><td>Completed slots compared with matched UTC time-of-day history using a median/MAD robust baseline: the anomalous and unavailable slots, with missing samples, constant baselines, units, windows and sample counts explained</td><td>—</td></tr>
<tr><td><code>get_metric_correlations</code></td><td>Pearson coefficients for 2 to 5 explicitly selected aligned series, with paired sample counts, coverage, constant-input and gap evidence; optional property and outcome filters use one bucket's aligned chart series</td><td>—</td></tr>
<tr><td><code>compare_before_after_deploy</code></td><td>Equal aligned metric windows around an authorized mark, optional warm-up exclusion, overlapping marks, partial coverage and an explicit not-causal interpretation</td><td>—</td></tr>
<tr><td><code>list_buckets</code>, <code>list_projects</code></td><td>Every bucket or project the key reaches (all-scope keys)</td><td>—</td></tr>
</table>
<p><code>estimate_queue_completion</code> takes a <code>backlog</code> gauge, a <code>completion</code> counter and an optional <code>arrival</code> counter with an optional <code>lookback</code> (default <code>1h</code>, at most <code>30d</code>, alias <code>range</code>). It reads only those series over one aligned window (at most three event series reads, plus up to two daily activity lookups when a rate window starts quiet; no raw events and no writes), uses the latest fresh backlog reading (a fresh zero is complete and distinct from missing data), and answers <code>unavailable</code> for a stale backlog or insufficient history. Rates average the time their indivisible aggregate slots actually sum: the first slot overlapping the lookback is counted whole, so the rate window starts at that slot's start, or later at the series's <code>countsFrom</code> retention boundary or the first known activity of each counter, and completion and arrival use their common window. Quiet time after the first activity stays in the average; time before it is missing unless an earlier daily activity check (up to 400 days back) proves the event was already active. At least one returned series interval of covered history is required (or the whole lookback when shorter), so a new metric with less history is <code>unavailable</code>. In a project, every bucket whose reading is part of the backlog sum is judged with the same freshness rules as a single bucket; any stale contributor makes the forecast unavailable, while a bucket that never recorded the gauge contributes nothing. Buckets with different coverage are measured only over their common covered window and marked partial. Without an arrival counter it assumes no new work arrives; when arrivals meet or exceed completions it reports <code>non_draining</code> with no completion time. The result includes <code>backlog</code>, <code>completionRate</code>, <code>arrivalRate</code>, <code>netDrainRate</code> in units per second, <code>estimatedRemainingSeconds</code>, UTC <code>completionAt</code>, <code>assumptions</code>, <code>units</code> and <code>coverage</code> (the actual rate window as <code>from</code>, <code>to</code> and <code>seconds</code> versus <code>requestedSeconds</code>; because the first overlapping slot is measured whole, <code>seconds</code> can be up to one series interval longer than the lookback while coverage is still complete, and <code>complete: false</code> with <code>partial: true</code> means retention, missing early history or a truncated series left part of the requested lookback uncovered; each series's own window, <code>seconds</code>, <code>countsFrom</code>, resolution and freshness is also reported). <code>completionMetric</code> and <code>arrivalMetric</code> select the numeric sum: <code>total</code> (default) for explicit increments sent as <code>"type": "counter"</code> (an ordinary event counts once), or <code>valueSum</code> for numeric <code>value</code> samples from legacy sample-style events.</p>
<p><code>detect_anomalies</code> compares each completed current slot with slots at the same UTC time of day in the preceding history window. Its defaults are a 24 hour current range, 7 days of history, hourly slots, at least 3 matched samples and a robust z threshold of 3.5; explicit maxima are 7 days, 30 days and the series endpoint's 2000 points. When the median absolute deviation is zero but the samples vary, the score uses their mean absolute deviation, and each baseline names its <code>scale</code>; only a baseline whose samples are all equal (<code>zeroVariance</code>) has no score. Missing current or historical samples, including slots before <code>countsFrom</code>, slots without a gauge reading of their own and slots before the event's first known activity (looked up to 400 days back), are excluded rather than read as zero; an event with no activity at all is <code>unavailable</code>. Only anomalous and unavailable slots are returned unless <code>includeNormal</code> is true, at most 100 of them with anomalies first; <code>truncated</code> and <code>omitted</code> say what was left out. Rows are chronological.</p>
<p><code>get_metric_correlations</code> takes <code>series</code> as 2 to 5 objects in input order: <code>name</code>, <code>metric</code>, optional <code>where</code> and optional outcome <code>status</code>. It reports Pearson's unitless coefficient only when at least <code>minPairs</code> aligned positions (default 3) have finite values on both sides and neither side is constant; otherwise that pair is <code>unavailable</code>. Coverage is the paired positions over the shared lattice, and missing points, null values, partial edge slots or slots before <code>countsFrom</code> are coalesced into chronological <code>excludedGaps</code>. Filtered series use the aligned chart-data contract of one bucket: stored counts or configured property rollups are used when they already represent the selection, raw events otherwise, and raw-backed series carry <code>limitedFrom</code> when raw retention truncates them. For example, ready Webshare IPs can be compared with 403 failures and successes:</p>
<pre><code>{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_metric_correlations","arguments":
  {"bucket":"myapp","range":"24h","interval":"1h","series":[
    {"name":"ready_ips","metric":"lastValue"},
    {"name":"fetch","metric":"fail","where":{"provider":"webshare","status":403}},
    {"name":"fetch","metric":"ok","where":{"provider":"webshare"}}]}}}</code></pre>
<p><code>compare_before_after_deploy</code> resolves a mark visible to the key by <code>id</code>, compares equal aligned slots of one metric before and after it, and can exclude a <code>warmup</code>. Window lengths round to the nearest whole slot (at least one), while warm-up rounds up. Because rollup slots cannot be split, the slot containing a non-boundary mark is excluded; requested, aligned and compared windows are returned. A still-incomplete after side compares the completed slots after the mark with an equal-length portion immediately before it and reports partial wall-clock coverage. Other marks in the evidence or excluded boundary windows are listed in time order as possible confounders; slots before <code>countsFrom</code> make the affected window incomplete rather than a measured zero. A gauge with no reading inside a window has no value there, and <code>samples</code> is null when stored counts know only part of it. The result always says <code>causation: "not-established"</code>: timing or correlation is evidence to investigate, not proof of cause. All three tools are read-only and keep the key's existing scope.</p>
<p><code>find_stale_metrics</code>, <code>compare_periods</code> and the three evidence tools answer a short text summary beside the structured content, and all of them only read: they change nothing. Two sample calls:</p>
<pre><code>{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"find_stale_metrics","arguments":{"limit":50}}}
→ {"metrics":[{"name":"whois_worker","bucket":"myapp","type":"counter","expectedIntervalMs":300000,
   "graceMs":0,"lastSeenAt":"…","ageMs":7320000,"state":"stale","staleAt":"…"}],
  "totals":{"stale":1,"neverSeen":0},"nextCursor":null}

{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"compare_periods","arguments":
  {"name":"signup","range":"24h","compare":"yesterday","timeZone":"Europe/Berlin"}}}
→ {"name":"signup","metric":"total",…,"current":{"value":41,"complete":true},
  "windows":[{"from":"…","to":"…","value":36,"complete":true}],
  "comparison":{"baseline":36,"difference":5,"relative":0.1389,"unit":"percent","favorable":null,"incomplete":false},
  "caveats":[]}</code></pre>
<p>When a page of stale metrics is cut short, the result's <code>nextCursor</code> goes back in as <code>cursor</code> for the next one.</p>
<h3>Management tools</h3>
<p>A manage key, or an OAuth grant with the <code>manage</code> scope, also gets these. They are marked as not read-only, and those that remove or replace something as destructive, so a client can ask before calling them. Deleting buckets or projects, rotating ingest keys and managing keys stay in the REST API and the dashboard.</p>
<table>
<tr><th>Tool</th><th>What it does</th><th>Scope</th></tr>
<tr><td><code>create_conversion_goal</code>, <code>update_conversion_goal</code>, <code>delete_conversion_goal</code></td><td>Edit a bucket's <a href="#conversion-goals">conversion goals</a></td><td>a bucket</td></tr>
<tr><td><code>create_stat</code>, <code>update_stat</code>, <code>delete_stat</code>, <code>reorder_stats</code></td><td>Edit a bucket's <a href="#stats">stats</a>, including each stat's <code>metric</code></td><td>a bucket</td></tr>
<tr><td><code>add_mark</code>, <code>delete_mark</code></td><td>Add or remove a <a href="#marks">mark</a></td><td>a bucket or project</td></tr>
<tr><td><code>get_retention</code>, <code>set_retention</code></td><td>Read or replace a level's <a href="#retention">retention</a>; <code>global: true</code> for the global setting</td><td>any; global with an all-scope key</td></tr>
<tr><td><code>set_public</code></td><td>Open or close a project's public dashboard</td><td>a project</td></tr>
<tr><td><code>create_bucket</code></td><td>Create a bucket and return its ingest key</td><td>all-scope keys without a limit</td></tr>
<tr><td><code>create_project</code>, <code>update_project</code></td><td>Create a project, or change its buckets</td><td>all-scope keys without a limit</td></tr>
</table>

<h2 id="retention">Data retention</h2>
<p>Each bucket keeps four tiers, each for a number of days or forever. Every batch is counted into all three count tiers as it arrives; submission counts and value extrema live in the same rollup rows, and chosen property rows plus timing histogram bins are kept and purged with the same tiers as the counts. A coarser tier is never kept shorter than a finer one; a shorter value is raised to match. Old data is removed every few hours. Raw timing samples are kept only within <code>raw</code> retention: unconfigured property filtering cannot use timings older than that, while series percentiles read the rollups.</p>
<table>
<tr><th>Tier</th><th>Default</th><th>Used for</th></tr>
<tr><td><code>raw</code></td><td><code>RAW_RETENTION_DAYS</code> (90)</td><td>Listing events, property discovery, unconfigured property breakdowns or filters, exact edge fills and filtered alert windows or baselines; <code>0</code> keeps none. With an <a href="#archive">archive</a>, written to R2 before removal</td></tr>
<tr><td><code>5m</code></td><td>90 days, or as long as <code>raw</code> if longer</td><td>Series at <code>5m</code> to <code>1d</code></td></tr>
<tr><td><code>1h</code></td><td>400 days</td><td>Series at <code>1h</code> and <code>1d</code></td></tr>
<tr><td><code>1d</code></td><td>forever</td><td>Series at <code>1d</code></td></tr>
</table>
<p>Series read the finest tier that still covers the range and say which in <code>resolution</code>; when that tier is coarser than the requested <code>interval</code>, <code>interval</code> is raised to match.</p>
<p>Settings apply in layers, each overriding only the tiers it sets: the defaults, then the global setting, then the project's, then the bucket's. A bucket in several projects keeps the longest of their values for each tier.</p>
<div class="ep"><span class="m GET">GET</span>/v1/settings/retention<span class="who">admin · all-scope key</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/projects/:project/retention<span class="who">admin</span></div>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/retention<span class="who">admin</span></div>
<p>Returns <code>retention</code> (the tiers this level sets), <code>inherited</code> (what it gets from the levels above) and <code>effective</code>. A bucket also lists its <code>projects</code>.</p>
<div class="ep"><span class="m PUT">PUT</span>/v1/settings/retention<span class="who">admin · all-scope manage key</span></div>
<div class="ep"><span class="m PUT">PUT</span>/v1/projects/:project/retention<span class="who">admin</span></div>
<div class="ep"><span class="m PUT">PUT</span>/v1/buckets/:bucket/retention<span class="who">admin</span></div>
<p>Replaces this level's setting. Give days (<code>raw</code> 0–3650, the others 1–3650) or <code>null</code> for forever; tiers left out are inherited, and <code>{}</code> inherits everything. Tiers given must not get shorter from finer to coarser, otherwise <code>400 invalid_retention</code>. Buckets apply a change within seconds.</p>
<pre><code>curl -X PUT ${o}/v1/projects/shop/retention -H "authorization: Bearer $ADMIN_TOKEN" \\
  -d '{"raw": 90, "1h": null}'
{"project":"shop","retention":{"raw":90,"1h":null},"inherited":{"raw":30,"5m":30,"1h":400,"1d":null},
 "effective":{"raw":90,"5m":90,"1h":null,"1d":null}}</code></pre>

<h2 id="usage">Usage</h2>
<div class="ep"><span class="m GET">GET</span>/v1/usage<span class="who">admin</span></div>
<p>How many events were received in a UTC month: this one by default, or <code>?month=2026-12</code>. Counts are receipt-based: an event counts on the UTC day and month it is received, not on its <code>ts</code>, so an import of old events counts when imported. Events are counted one by one, so a batch of 50 counts 50; imported events count too. <code>buckets</code> lists each existing bucket's events; <code>deleted</code> is the part of the queried month's events that belonged to buckets deleted since then, whenever the deletion happened, and stays in <code>events</code>.</p>
<p>Monthly usage accounting is separate from raw events and the count tiers. Deleting a bucket moves every monthly total it still has into owner-level accounting before its storage is removed; those totals are accounting only and cannot reconstruct detailed history.</p>
<p>Reading it scans the registry once, then reads each live bucket in the caller's scope once, at most 20 at a time. Aggregation is O(B + R) for B bucket rows and R retired-owner rows in scope, rather than owners times buckets. Owner totals, including retired-only owners, are accumulated in one pass. If a bucket read fails, the request fails instead of counting that bucket as zero.</p>
<pre><code>curl ${o}/v1/usage -H "authorization: Bearer $ADMIN_TOKEN"
{"month":"2026-12","events":120431,"deleted":0,"buckets":[{"bucket":"web","events":120431}],
 "owners":[{"owner":"","events":120431}]}</code></pre>
<p>The default response above is unchanged. Opt in with <code>daily=1</code> for a UTC calendar-day split and <code>by=project</code> for project grouping. A scoped caller always reports its own owner and gets <code>403 forbidden</code> for another <code>owner=</code>; the unscoped admin token's root totals are its ownerless resources (<code>owner</code> <code>""</code>) and it may pass <code>owner=</code> to report one owner.</p>
<p><strong>Range and daily detail.</strong> One UTC month per request (<code>month=YYYY-MM</code>); <code>daily</code> returns at most that month's 28 to 31 days for the selected owner. <code>daily</code> has <code>events</code>, <code>availableFrom</code>, <code>days</code> (<code>{"day":"2026-12-09","events":n}</code>; <code>events</code> is <code>null</code> before tracking and <code>partial: true</code> when some receipts that day are not in daily rows), <code>unallocated</code>, <code>buckets</code> (existing buckets only) and <code>deleted</code>. A day before <code>availableFrom</code> is <code>null</code> (unavailable), never zero; after tracking starts, a complete day with no receipts is <code>0</code>. Every part reconciles as <code>events = sum(days where events !== null) + unallocated</code>. <code>unallocated</code> covers totals with no daily row: months before daily tracking, the part of the first tracked day before <code>availableFrom</code>, and legacy deleted-bucket totals. <code>daily.deleted</code> is separate from <code>daily.buckets</code> and included in the owner-level <code>daily.days</code>.</p>
<p><strong>Project grouping.</strong> <code>by=project</code> adds <code>projects</code> (<code>project</code>, <code>events</code>, <code>buckets</code>) and top-level <code>unallocated</code>. Buckets are attributed to the project they are in at query time, so moving a bucket reattributes its whole month to the new project. Deleted buckets, or any bucket without a project, are not in <code>projects</code> and reconcile as <code>events = sum(projects[].events) + unallocated</code>. With <code>daily=1</code>, each project row also has <code>unallocated</code>, <code>availableFrom</code> and <code>days</code> over its existing buckets.</p>
<pre><code>curl "${o}/v1/usage?month=2026-12&amp;daily=1&amp;by=project" -H "authorization: Bearer $ADMIN_TOKEN"
{"month":"2026-12","events":120431,"deleted":10,"buckets":[{"bucket":"web","events":120421}],
 "daily":{"events":120431,"availableFrom":"2026-12-16T09:10:00.000Z","unallocated":120,
  "days":[{"day":"2026-12-01","events":null},…,{"day":"2026-12-16","events":120311}],
  "buckets":[{"bucket":"web","events":120421,"unallocated":120,"availableFrom":"2026-12-16T09:10:00.000Z","days":[…]}],
  "deleted":{"events":10,"unallocated":0,"availableFrom":"2026-12-16T10:00:00.000Z","days":[…]}},
 "projects":[{"project":"shop","events":120421,"buckets":[{"bucket":"web","events":120421}],
  "unallocated":120,"availableFrom":"2026-12-16T09:10:00.000Z","days":[…]}],
 "unallocated":10,"owners":[{"owner":"","events":120431}]}</code></pre>
<p><strong>Migration and writes.</strong> Daily counts live in a new <code>usage_daily</code> table, one row per bucket and UTC day. A bucket opened after upgrading creates it and starts daily tracking then: its earlier monthly total stays, its earlier days are <code>null</code> and their receipts are <code>unallocated</code>; it cannot be backfilled. New buckets track from creation. Each ingest or import batch adds one upsert to <code>usage_daily</code> beside the monthly one (one extra write per batch, not per event) and daily rows are never purged. Deleting a bucket moves all of its daily rows to the registry together with its monthly totals. Requests without <code>daily=1</code> or <code>by=project</code> perform no extra reads.</p>

<h2 id="archive">Archive</h2>
<p>Raw events past retention can be kept in R2 instead of being lost. Bind an R2 bucket as <code>ARCHIVE</code>; every few hours each bucket writes the events about to be removed as gzipped NDJSON, one object per UTC day and batch, at <code>&lt;bucket&gt;/&lt;generation&gt;/&lt;YYYY-MM-DD&gt;/&lt;first id&gt;-&lt;last id&gt;-&lt;batch hash&gt;.ndjson.gz</code>. The hash covers the exact raw-event ids in the batch, so retrying the same rows converges on the same object while a changed batch can never overwrite an earlier one; objects written before batch hashes omit it. A row is marked archived only after its own object's write succeeds, and only marked rows are removed. If a write fails or its outcome is uncertain, the events stay until the next run. Buckets whose raw tier is kept forever write nothing. The immutable generation is made when the bucket is; deleting and reusing a name starts another archive namespace, never sharing the old one.</p>
<pre><code>// wrangler.jsonc
"r2_buckets": [{ "binding": "ARCHIVE", "bucket_name": "opencounter-archive" }]</code></pre>
<p>Without the binding these endpoints answer <code>501 archive_not_configured</code>. Each reads at most 1000 objects; a wider range is <code>400</code>. When a retried write or an upgrade leaves the same row in overlapping objects, reads keep only the first copy of each generation-scoped raw-event id.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/archive<span class="who">admin</span></div>
<p>The archive objects for UTC days in the range (default the last 30 days), with their day, size and event count.</p>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/archive/events<span class="who">admin</span></div>
<p>Archived events in the range (default the last day) as NDJSON, oldest first, optionally narrowed by <code>name</code> and <code>where</code>. Each line has <code>id</code>, <code>ts</code>, <code>receivedAt</code>, <code>name</code>, <code>ok</code>, <code>reason</code>, <code>value</code>, <code>distinctId</code>, <code>visitor</code>, <code>props</code> and <code>web</code>.</p>
<pre><code>curl "${o}/v1/buckets/myapp/archive/events?name=checkout&amp;from=2026-09-01&amp;to=2026-10-01" \\
  -H "authorization: Bearer $ADMIN_TOKEN" &gt; checkout-sept.ndjson</code></pre>
<p>A property breakdown with <code>source=archive</code> counts archived events the same way as raw ones, <code>uniques</code> included.</p>
<p>Objects are immutable, so <a href="#query">deleting one event</a> does not rewrite or erase copies inside them. The bucket records how far each deletion reached, and both archive reads hide that name's rows up to there; rows ingested under the same name afterwards have later raw ids and remain visible. The object list still shows each object as written, including its original event count.</p>
<p>Archives written before generations are migrated on first use: attributable legacy objects are copied into the generation and left at their old keys for rollback, while ambiguous ones are quarantined under <code>_quarantine/</code> and never read. Migration is one-way: copy aside anything the rolled-back version writes before upgrading again and reconcile it manually. After rollback is no longer needed, the old legacy copies and unwanted quarantined objects can be deleted from R2 manually.</p>

<h2 id="live">Live updates</h2>
<p>New counts pushed over a WebSocket, about a second after they are stored. The <a href="/dashboard">dashboard</a> uses this.</p>
<div class="ep"><span class="m POST">POST</span>/v1/live/tickets<span class="who">admin · API key · share link with live view</span></div>
<p>Trades the admin token or a key for a ticket that opens the listed buckets (1 to 20) for 60 seconds, answered with <code>201</code>. A key gets tickets for the buckets it covers only, and a <a href="#share-links">share link</a> with live view for its own. Live pushes the same counts a read key may query, so a read key may open them. Browsers cannot send headers on a WebSocket, and the token should not go into a URL.</p>
<pre><code>curl -X POST ${o}/v1/live/tickets -H "authorization: Bearer $ADMIN_TOKEN" -d '{"buckets": ["myapp"]}'
{"ticket":"olt_…","expiresAt":"…"}</code></pre>
<div class="ep"><span class="m GET">GET</span>/v1/buckets/:bucket/live?ticket=olt_…<span class="who">ticket</span></div>
<p>A WebSocket; a plain request answers <code>426 upgrade_required</code>, and a bucket with too many sockets <code>503 too_many_sockets</code>. The first message is <code>{"type":"ready"}</code>; then each push is <code>{"type":"events","items":[…]}</code>, one item per event name and 5-minute <code>slot</code> with <code>total</code> (the sum of increments), <code>submissionCount</code> (the unweighted number of accepted entries), <code>ok</code>, <code>fail</code>, <code>valueSum</code>, <code>valueCount</code>, <code>last</code> (newest event time), <code>lastValue</code> and <code>lastValueTs</code> (the newest <code>value</code> and its time), and <code>type: "gauge"</code> for gauges; timing items carry <code>type: "timing"</code> and <code>timing</code> with the same fields as a point, including sparse <code>bins</code>. Send <code>ping</code> to get <code>pong</code>, or <code>hello</code> to get <code>{"type":"hello","openedAt",…,"sockets"}</code>; keep the socket busy at least every few minutes. A bucket accepts 50 live sockets, at most 30 of them opened through share links.</p>
<p>Sockets opened with an admin ticket also carry up to 100 detailed accepted <code>events</code> and up to 100 <code>rejections</code> per push, in the same sanitized shape as the inspection feed; <code>droppedEvents</code> and <code>droppedRejections</code> say when a burst exceeded those caps. Share-link sockets receive only the aggregate <code>items</code>, never detailed payloads or rejection diagnostics.</p>

<h2 id="errors">Errors</h2>
<p>Errors are JSON with a stable code:</p>
<pre><code>{"error": {"code": "invalid_events", "message": "Some events are invalid; nothing was stored",
           "details": [{"index": 3, "message": "ok must be true or false"}]}}</code></pre>
<table>
<tr><th>Status</th><th>Codes</th></tr>
<tr><td>400</td><td><code>invalid_chart</code>, <code>invalid_json</code>, <code>invalid_events</code>, <code>invalid_engagement</code>, <code>invalid_query</code>, <code>invalid_bucket</code>, <code>invalid_project</code>, <code>unknown_buckets</code>, <code>invalid_mark</code>, <code>invalid_stat</code>, <code>invalid_alert</code>, <code>invalid_retention</code>, <code>invalid_monitoring</code>, <code>invalid_goal</code>, <code>invalid_experiment</code>, <code>report_cost_exceeded</code>, <code>report_cardinality_exceeded</code>, <code>raw_scan_limit_exceeded</code>, <code>raw_scan_budget_exceeded</code></td></tr>
<tr><td>401</td><td><code>unauthorized</code>: missing, wrong, rotated or revoked key</td></tr>
<tr><td>403</td><td><code>forbidden</code>: the key does not reach the bucket or project, is read-only for a write, or cannot do this at all (such as a manage key on an embed); <code>range_not_shared</code>: a share link asked for a range it does not show</td></tr>
<tr><td>404</td><td><code>not_found</code>, <code>bucket_not_found</code>, <code>project_not_found</code>, <code>key_not_found</code>, <code>mark_not_found</code>, <code>chart_not_found</code>, <code>stat_not_found</code>, <code>alert_not_found</code>, <code>share_not_found</code>, <code>monitoring_not_found</code>, <code>goal_not_found</code>, <code>experiment_not_found</code></td></tr>
<tr><td>405</td><td><code>method_not_allowed</code></td></tr>
<tr><td>409</td><td><code>bucket_exists</code>, <code>bucket_taken</code>, <code>bucket_deleting</code>, <code>project_full</code>, <code>project_taken</code>, <code>project_has_buckets</code>, <code>buckets_need_project</code>, <code>too_many_keys</code>, <code>too_many_marks</code>, <code>mark_conflict</code>, <code>too_many_stats</code>, <code>too_many_alerts</code>, <code>too_many_shares</code>, <code>goal_exists</code>, <code>too_many_goals</code>, <code>experiment_exists</code>, <code>too_many_experiments</code>, <code>experiment_locked</code>, <code>invalid_transition</code></td></tr>
<tr><td>413</td><td><code>too_large</code>: body over ${kb} KB</td></tr>
<tr><td>426</td><td><code>upgrade_required</code>: a <a href="#live">live</a> URL opened without a WebSocket</td></tr>
<tr><td>429</td><td><code>rate_limited</code>: an ingest key or alert test is over its rate budget; retry after <code>Retry-After</code> seconds</td></tr>
<tr><td>500</td><td><code>internal_error</code></td></tr>
<tr><td>501</td><td><code>archive_not_configured</code>: no <a href="#archive">archive</a> bound</td></tr>
<tr><td>503</td><td><code>not_configured</code>: the server lacks a setting this needs; <code>too_many_sockets</code></td></tr>
</table>
<p>Health check: <code>GET /health</code> returns <code>{"ok": true}</code>.</p>

</article>
</main>
${siteFooter()}
</body>
</html>`;
}

const DOCS_CSS = `
.docs{display:grid;grid-template-columns:200px minmax(0,1fr);gap:64px;padding-top:56px;padding-bottom:96px}
.side{position:sticky;top:32px;align-self:start;display:flex;flex-direction:column;gap:2px;font-size:14px}
.side .label{margin-bottom:10px}
.side a{color:var(--ink3);text-decoration:none;padding:4px 0 4px 12px;border-left:1px solid var(--line)}
.side a:hover{color:var(--ink);border-left-color:var(--ink3)}
.side .out{margin-top:14px;border-left:0;padding-left:0;color:var(--green2)}
article{min-width:0;max-width:800px;color:var(--ink2)}
article strong{color:var(--ink);font-weight:500}
.intro{display:flex;flex-direction:column;gap:16px;padding-bottom:40px}
h1{margin:0;font-weight:300;font-size:44px;line-height:1.12;letter-spacing:-.025em;color:var(--ink)}
.lead{margin:0;font-size:17px;color:var(--ink2)}
h2{margin:56px 0 16px;padding-top:40px;border-top:1px solid var(--line);font-weight:300;font-size:30px;line-height:1.2;letter-spacing:-.02em;color:var(--ink)}
h3{margin:32px 0 10px;font-weight:500;font-size:16px;color:var(--ink)}
p,ul{margin:0 0 14px}
ul{padding-left:20px}
li{margin-bottom:4px}
li::marker{color:var(--ink5)}
code{font-size:12.5px;color:var(--ink);background:#F0F2F1;padding:1px 5px;border-radius:3px}
pre{margin:0 0 20px;padding:14px 18px;background:var(--ink);color:#DCE3DF;font-size:12.5px;line-height:1.7;border-radius:4px;white-space:pre;overflow-x:auto;-webkit-overflow-scrolling:touch}
pre code{background:none;padding:0;color:inherit;font-size:inherit}
table{display:block;overflow-x:auto;width:100%;margin:0 0 20px;border:1px solid var(--line);border-radius:4px;background:var(--panel);border-collapse:separate;border-spacing:0;font-size:14px;-webkit-overflow-scrolling:touch}
th,td{text-align:left;vertical-align:top;padding:10px 16px;border-top:1px solid var(--line2)}
tr:first-child th,tr:first-child td{border-top:0}
th{border-bottom:1px solid var(--line);font:400 12px var(--mono);color:var(--ink3);white-space:nowrap;background:#F7F8F7}
tr:nth-child(2) td{border-top:0}
td:first-child{white-space:nowrap;color:var(--ink)}
.ep{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin:28px 0 10px;padding:10px 14px;border:1px solid var(--line);border-radius:4px;background:var(--panel);font:500 13.5px var(--mono);color:var(--ink);overflow-wrap:anywhere}
.m{flex:none;min-width:56px;text-align:center;padding:1px 6px;border-radius:3px;font-size:11px;font-weight:500;letter-spacing:.04em}
.GET{color:var(--green2);background:#EAF5EF}.POST{color:#9A5B0B;background:#FBF1E2}.DELETE{color:#B3261E;background:#FCECEA}.PUT,.PATCH{color:#5446B0;background:#EFEDFB}
.who{margin-left:auto;font:400 12px var(--mono);color:var(--ink3)}
@media (max-width:900px){
html{scroll-padding-top:56px}
.docs{grid-template-columns:minmax(0,1fr);gap:0;padding-top:0}
.side{top:0;z-index:5;flex-direction:row;align-items:center;gap:20px;margin:0 -40px 32px;padding:0 40px;height:48px;background:var(--bg);border-bottom:1px solid var(--line);overflow-x:auto;white-space:nowrap;scrollbar-width:none}
.side::-webkit-scrollbar{display:none}
.side .label{display:none}
.side a,.side .out{flex:none;margin:0;padding:0;border:0}
}
@media (max-width:640px){
.side{margin:0 -16px 28px;padding:0 16px}
h1{font-size:34px}
.lead{font-size:16px}
h2{font-size:24px;margin-top:40px;padding-top:32px}
td{min-width:150px}td:first-child,th:first-child{min-width:0}
th,td{padding:9px 12px}
pre{padding:14px;font-size:12px;border-radius:0;margin-left:-16px;margin-right:-16px}
.ep{padding:9px 12px}
.who{margin-left:0;flex-basis:100%}
}
`;
