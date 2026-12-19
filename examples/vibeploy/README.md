# Vibeploy deployment marks adapter

A runnable Cloudflare Worker that turns a successful Vibeploy deployment webhook into an
OpenCounter [mark](../../README.md#marks). It reuses the existing bucket or project Marks API and
its dashboard overlay, so no OpenCounter-specific ingestion endpoint is added and manual marks keep
working unchanged.

## What it does

1. Verifies `X-Vibeploy-Signature-256` (`sha256=<hex HMAC-SHA256 of the raw request body>`) with
   `VIBEPLOY_WEBHOOK_SECRET`.
2. Ignores every event except a successful `deployment.succeeded` (`data.status` is `RUNNING` or
   `SUCCESS`). Started, pending, failed, cancelled and test events are acknowledged and ignored.
3. Looks up `application.id` in `OPENCOUNTER_TARGETS`. Nothing is guessed from names; an unmapped
   application is refused.
4. Maps the deployment to a mark and POSTs it to the existing
   `/v1/projects/:project/marks` or `/v1/buckets/:bucket/marks` endpoint with
   `OPENCOUNTER_KEY`.
5. Sends an idempotency key made from the target and `data.deploymentId`, so retries of the same
   deployment to the same target return the existing mark instead of adding another. A later
   deployment of the same commit SHA has a different deployment id and does add its own mark.

## Field mapping

| Vibeploy field | OpenCounter mark |
| --- | --- |
| `application.id` | Explicit lookup in `OPENCOUNTER_TARGETS` → bucket or project target |
| `application.name` | Title: `Deploy <application.name> to <data.environment> (<short SHA>)` |
| `data.environment` | Title and completion-time context |
| `data.deploymentId` | Note: `Vibeploy deployment <deploymentId>`; part of `idempotencyKey` |
| `data.completedAt` | `at` (the deployment completion time, not the webhook delivery time) |
| `data.commitSha` | Short commit SHA: the first 7 characters in the title |
| `data.deploymentUrl` (preferred) or `data.commitUrl` | `url`; must be an http(s) URL without credentials |

`data.deploymentId` is also the deduplication identity. The stored OpenCounter mark is scoped to its
bucket or project, so the same deployment id sent to two different targets creates one mark per
target, and replaying either one creates no duplicate.

## Upstream contract and current Vibeploy payload

The current Vibeploy outbound `deployment.succeeded` envelope carries:

```json
{
  "event": "deployment.succeeded",
  "deliveryId": "…",
  "timestamp": "…",
  "project": { "id": "…", "name": "…", "slug": "…" },
  "application": { "id": "…", "name": "…" },
  "data": { "deploymentId": "…", "status": "RUNNING" }
}
```

It does **not** include the deployment environment, the actual completion time, the commit SHA, or
a trusted deployment/commit URL. Its `timestamp` is the webhook dispatch time, so using it as the
marker would put the mark at the wrong point on the chart. The complete mapping therefore requires
an upstream follow-up in Vibeploy to add these fields to `data` on successful deployments:

| Field | Contract |
| --- | --- |
| `environment` | Non-empty deployment environment, such as `production` or `staging` |
| `completedAt` | ISO 8601 completion time of the deployment (not the delivery time) |
| `commitSha` | Full commit SHA, 7–64 hex characters |
| `deploymentUrl` | Optional trusted http(s) URL of the deployment page, at most 500 characters |
| `commitUrl` | Optional trusted http(s) URL of the commit/repository, at most 500 characters |

At least one of `deploymentUrl` or `commitUrl` is required. The fixture in
[`fixtures/deployment-succeeded.json`](fixtures/deployment-succeeded.json) is a sanitized example of
that contract. Until the upstream fields are added, this adapter intentionally answers `422
invalid_payload` for an incomplete success event rather than writing a mark at an inaccurate time.
The upstream change has been filed as a separate integration follow-up; Vibeploy credentials and
production rollout stay outside this example.

## Setup

### 1. Create the OpenCounter destination and a narrow key

For a **bucket** target, create a bucket and use one of its ingest keys. That key can send events
and add marks to that bucket only; it cannot read, delete, or change anything else. Create a named
key so it can be revoked on its own:

```bash
curl -X PUT "https://<worker>/v1/buckets/shop-web?project=shop" \
  -H "authorization: Bearer $ADMIN_TOKEN"
# -> {"bucket":"shop-web","project":"shop","ingestKey":"oc_shop-web_…"}

curl -X POST "https://<worker>/v1/buckets/shop-web/ingest-keys" \
  -H "authorization: Bearer $ADMIN_TOKEN" -d '{"label": "vibeploy webhook"}'
# -> {"bucket":"shop-web","id":"ing_…","ingestKey":"oc_shop-web_…",…}
```

For a **project** target (several applications share one marker), create the project's buckets
first, then create a project key with `"access": "manage"`. A project manage key can add marks to
the project and to its buckets, but cannot create/delete buckets or projects, read another
project, or use the admin token's other powers:

```bash
curl -X PUT "https://<worker>/v1/buckets/shop-web?project=shop" \
  -H "authorization: Bearer $ADMIN_TOKEN"
curl -X PUT "https://<worker>/v1/buckets/shop-api?project=shop" \
  -H "authorization: Bearer $ADMIN_TOKEN"
curl -X POST "https://<worker>/v1/projects/shop/keys" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label": "vibeploy webhook", "access": "manage"}'
# -> {"id":"key_…","key":"ocp_shop_…","access":"manage",…}
```

Do not give the adapter the admin token. A bucket ingest key works only with bucket targets in
that bucket; a project manage key works with that project and its buckets. OpenCounter enforces
the scope and answers `403` for anything outside it. A target mapping with multiple applications
can point each `application.id` at the same project:

```json
{
  "app_web_example": { "project": "shop" },
  "app_ios_example": { "project": "shop" },
  "app_api_example": { "bucket": "shop-api" }
}
```

All targets in one adapter instance must be reachable by its one `OPENCOUNTER_KEY`. Use separate
adapter instances (and separate narrow keys) for targets in different projects.

### 2. Run the adapter

Locally:

```bash
cp examples/vibeploy/.dev.vars.example examples/vibeploy/.dev.vars
# edit examples/vibeploy/.dev.vars with your endpoint, key, target map and webhook secret
pnpm install
pnpm wrangler dev -c examples/vibeploy/wrangler.jsonc
```

`OPENCOUNTER_ENDPOINT` is your OpenCounter origin (for the hosted service,
`https://opencounter.app`; for a self-hosted Worker, your own URL). `OPENCOUNTER_TARGETS` is the
JSON mapping above. `VIBEPLOY_WEBHOOK_SECRET` is the same secret you enter when creating the
Vibeploy outbound webhook. Keep these in Wrangler secrets; never commit `.dev.vars`.

For production:

```bash
pnpm wrangler secret put VIBEPLOY_WEBHOOK_SECRET -c examples/vibeploy/wrangler.jsonc
pnpm wrangler secret put OPENCOUNTER_KEY -c examples/vibeploy/wrangler.jsonc
pnpm wrangler secret put OPENCOUNTER_ENDPOINT -c examples/vibeploy/wrangler.jsonc
pnpm wrangler secret put OPENCOUNTER_TARGETS -c examples/vibeploy/wrangler.jsonc
pnpm wrangler deploy -c examples/vibeploy/wrangler.jsonc
```

The Worker exposes `GET /health` for a health check and accepts the webhook as `POST /` (or any
POST path).

### 3. Register the webhook in Vibeploy

Create an outbound webhook in Vibeploy for the successful deployment event
(`deployment.succeeded`), pointing at the deployed Worker URL, with the same signing secret as
`VIBEPLOY_WEBHOOK_SECRET`. Subscribe to `deployment.succeeded` only if possible; other events are
safely acknowledged and ignored by the adapter. Do not put the OpenCounter key or the webhook
secret in the repository or in URL query strings.

### 4. Verify

Replay the sanitized fixture twice against local dev:

```bash
VIBEPLOY_WEBHOOK_SECRET=your-secret node examples/vibeploy/replay-fixture.mjs \
  http://localhost:8787/ examples/vibeploy/fixtures/deployment-succeeded.json --twice
```

The first request creates the mark (`duplicate: false`); the second returns the same mark
(`duplicate: true`). Check the target's marks or `overview` endpoint and confirm there is exactly
one mark at `2026-12-18T10:04:12.000Z` (the fixture's `data.completedAt`), not at the envelope
`timestamp`:

```bash
curl "https://<worker>/v1/projects/shop/marks?from=2026-12-18T00:00:00Z&to=2026-12-19T00:00:00Z" \
  -H "authorization: Bearer $ADMIN_TOKEN"
```

Open the project or bucket dashboard and confirm the mark appears on the chart at that time with
the application, environment and short commit SHA in its title and the deployment id in its note.

The automated tests cover replay deduplication, correct completion time on the overview chart,
failed and pending releases, a second deployment of the same SHA, unknown targets, bad
signatures, and OpenCounter authorization failures. Run them with `pnpm test`.

## Failure behaviour

- Invalid or missing signature: `401 unauthorized`, no mark.
- Missing/malformed success fields: `422 invalid_payload`, no mark.
- Application not in `OPENCOUNTER_TARGETS`: `422 unknown_target`, no mark.
- Invalid adapter configuration: `503 not_configured`, no secret or key echoed.
- OpenCounter rejects the mark (bad key, wrong scope, unknown bucket/project): `502
  opencounter_error` with only the upstream HTTP status, no credential or response body logged.
- Pending, started, failed, cancelled or other events: `202 { "ignored": true }`, no mark.

No credentials are logged or returned by the adapter.

## Rollback

1. Disable or delete the Vibeploy webhook so no further deliveries arrive.
2. Optionally remove the marks the integration created with `DELETE
   /v1/buckets/:bucket/marks/:id` or `DELETE /v1/projects/:project/marks/:id` while the webhook is
   disabled. Deleting a mark frees its idempotency key, so leave marks in place if you may re-enable
   the webhook later and want retries to remain deduplicated.
3. Revoke the OpenCounter destination key: use `DELETE
   /v1/buckets/:bucket/ingest-keys/:id` for a bucket ingest key, or `DELETE
   /v1/projects/:project/keys/:id` for a project manage key. Existing marks stay readable; no
   adapter can add more.
4. Delete the adapter Worker (`pnpm wrangler delete -c examples/vibeploy/wrangler.jsonc`) or stop
   local dev, and remove its secrets from Cloudflare.

The OpenCounter mark idempotency column is an additive nullable migration; rolling back the
Worker or the OpenCounter application neither changes existing marks nor requires a data rewrite.
