# Metrics instrumentation example

A small Cloudflare Worker using the [`opencounter`](../../sdk/README.md) client. Each request records
one working example of the five common paths, then flushes them together:

| Path | Call | Read as |
| --- | --- | --- |
| Ordinary event | `counter.track("user_signed_up", { props: { plan: "free" }, value: 1240 })` | One event in `total`; `value` is a sample for `valueSum`/`valueAvg` and does not inflate `total` |
| Explicit counter | `counter.increment("whois_inserted", 618)` | `total` increases by 618; omitted amount is 1, and 0 is kept |
| Gauge reading | `counter.gauge("queue_depth", 12, { expectedInterval: "5m", grace: "1m" })` | Latest reading wins; readings are never summed |
| Heartbeat | `counter.heartbeat("whois_worker", { expectedInterval: "5m" })` | Liveness; `lastSeenAt` is latest activity and `state` becomes `stale` after the interval plus grace. The dashboard shows **Last seen** and an overdue state |
| Outcome | `counter.result("whois_lookup", ok, ok ? {} : { reason: "timeout" })` | `ok`/`fail` counts and `successRate = ok / (ok + fail)`; a failed result with a reason counts as one failure for that reason |

Counts, sample values and success rates are distinct: `total` counts events or explicit increment
amounts; sample values are measurements (a gauge reading, a numeric `value`, or a separate timing
histogram); and success rates cover only events that carried `ok`. Keep one stable heartbeat name
per service or worker role, not one per process ID, so all beats stay in one series. Repeating the
same heartbeat configuration is cheap because the monitor changes only when its settings change.

## Estimating queue completion

`queue_depth` is a gauge reading. Pair it with explicit completion and arrival counters so an MCP
client can forecast when the queue will clear:

```ts
counter.increment("queue_completed", processed); // explicit increment -> read from total
counter.increment("queue_arrived", enqueued);
```

Ask the MCP server `estimate_queue_completion` with
`{"backlog": "queue_depth", "completion": "queue_completed", "arrival": "queue_arrived", "lookback": "1h"}`.
It uses the latest fresh backlog reading and returns rates per second, net drain, remaining seconds,
a UTC completion timestamp, assumptions, units and coverage. Omit `arrival` to assume no new work
arrives; a stale backlog or missing history answers `unavailable`. If a legacy producer records
amounts as numeric `value` samples on ordinary events instead of explicit increments, pass
`"completionMetric": "valueSum"` (and `"arrivalMetric": "valueSum"`) so the numeric sample sum is
used instead of `total`.

## Run locally

```bash
cp examples/metrics/.dev.vars.example examples/metrics/.dev.vars
# edit examples/metrics/.dev.vars with OPENCOUNTER_KEY and, for self-hosted, OPENCOUNTER_ENDPOINT
pnpm install
pnpm wrangler dev -c examples/metrics/wrangler.jsonc
curl http://localhost:8787/
```

For production, put the key in a Wrangler secret and deploy:

```bash
pnpm wrangler secret put OPENCOUNTER_KEY -c examples/metrics/wrangler.jsonc
pnpm wrangler deploy -c examples/metrics/wrangler.jsonc
```

`OPENCOUNTER_ENDPOINT` is optional and defaults to `https://opencounter.app`. Do not commit keys
or `.dev.vars`.
