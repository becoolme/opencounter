# opencounter

Count product events — sign-ups, a feature that succeeded or failed, how long it took — on your own Cloudflare
account. One Worker, one Durable Object (with SQLite) per bucket.

- **Buckets** separate data: one per app or environment (`myapp`, `myapp-staging`). Each bucket has its own ingest key
  and its own storage.
- **Raw events** are kept for `RAW_RETENTION_DAYS` (default 30) and can be listed and broken down by property.
- **Counts per 5 minutes** (total, ok, fail, value sum/count, failure reasons) are kept forever, so series at
  5m / 15m / 30m / 1h / 1d keep working after raw events expire.

## Deploy

```bash
pnpm install
pnpm wrangler secret put ADMIN_TOKEN   # any long random string
pnpm deploy
```

Locally: copy `.dev.vars.example` to `.dev.vars`, then `pnpm dev`.

## Create a bucket

```bash
curl -X PUT https://<worker>/v1/buckets/myapp -H "authorization: Bearer $ADMIN_TOKEN"
# {"bucket":"myapp","ingestKey":"oc_myapp_…"}
```

The ingest key is shown once. `POST /v1/buckets/myapp/rotate-key` issues a new one and invalidates the old one.
Bucket names: lowercase letters, digits and `-`, up to 63 characters.

## Send events

With the SDK (any runtime with `fetch`):

```ts
import { createClient } from "opencounter/sdk";

const counter = createClient({ endpoint: "https://<worker>", key: process.env.OPENCOUNTER_KEY! });

counter.track("user_signed_up", { distinctId: user.id, props: { plan: "free" } });
counter.success("export_run", { value: 1240 });          // value: e.g. duration in ms
counter.failure("export_run", "timeout");
counter.result("import_csv", ok, { reason: ok ? undefined : err.code });

await counter.shutdown(); // flush before a short-lived process exits
```

Events are batched (`flushAt` 50, `flushIntervalMs` 5000) and retried on network errors, 429 and 5xx.

Or over HTTP: `POST /v1/events` with `Authorization: Bearer <ingestKey>` (or `?key=` for `navigator.sendBeacon`),
and a body of one event, an array, or `{ "events": [...] }`:

```json
{ "name": "export_run", "ok": false, "reason": "timeout", "value": 1240,
  "distinctId": "u_123", "props": { "format": "pdf" }, "ts": "2026-12-09T08:00:00Z" }
```

Only `name` is required. Returns `202 {"accepted": n}`; an invalid event rejects the whole batch with `400` and the
index of each bad event.

| Limit | Value |
| --- | --- |
| Events per request | 500 |
| Request body | 256 KB |
| `name` | `[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}` |
| `reason`, `distinctId` | 200 characters |
| `props` | 25 keys, flat (string, number, boolean, null), strings up to 500 characters |
| `ts` | up to 7 days in the past, 5 minutes in the future; defaults to receive time |

## Query

All read endpoints need `Authorization: Bearer $ADMIN_TOKEN`. `from` / `to` take ISO times or epoch ms.

| Endpoint | What it returns |
| --- | --- |
| `GET /v1/buckets` | All buckets |
| `GET /v1/buckets/:b` | Bucket info |
| `GET /v1/buckets/:b/names?from&to` | Event names with counts, most frequent first (default last 7 days) |
| `GET /v1/buckets/:b/series?name&interval&from&to&tz` | Counts per interval with empty points filled in |
| `GET /v1/buckets/:b/breakdown?name&by=reason` | Failure reasons (from the 5-minute counts, any range) |
| `GET /v1/buckets/:b/breakdown?name&by=prop:<key>` | Counts per property value (raw events, retention period only) |
| `GET /v1/buckets/:b/events?name&before&limit` | Raw events, newest first; pass the last `ts` as `before` to page |
| `DELETE /v1/buckets/:b` | Deletes the bucket and all its data |

`series`:

- `interval`: `5m`, `15m`, `30m`, `1h` (default, alias `hour`) or `1d` (alias `day`). At most 2000 points per request.
- Default range: last 24 hours, or last 30 days for `1d`.
- `tz`: UTC offset for hour and day boundaries, e.g. `+08:00`, `-05:00`, `+05:30` (multiple of 5 minutes).
- Leave out `name` to count every event in the bucket.
- Each point and the `summary` carry `total`, `ok`, `fail`, `successRate` (ok / (ok + fail), or null) and
  `valueSum`, `valueAvg`.

```bash
curl "https://<worker>/v1/buckets/myapp/series?name=export_run&interval=15m&tz=%2B08:00" \
  -H "authorization: Bearer $ADMIN_TOKEN"
```

## Configuration

| Name | Kind | Default | |
| --- | --- | --- | --- |
| `ADMIN_TOKEN` | secret | — | Required for every admin and query endpoint |
| `RAW_RETENTION_DAYS` | var | `30` | Days to keep raw events; `0` keeps none. Counts are kept regardless |

## Development

```bash
pnpm test        # unit tests on node:sqlite, plus an end-to-end test that runs the Worker in workerd
pnpm typecheck
```
