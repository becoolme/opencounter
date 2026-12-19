# Alerts example

These curl commands assume a deployment origin in `ORIGIN`, an admin token in `ADMIN_TOKEN`, and an existing bucket
named `myapp`. Use a manage key (`ocr_myapp_…` or another key with `access: "manage"`) wherever `ADMIN_TOKEN` is
shown; read keys may only inspect rules and history, never destinations or their status.

Create the three common rules. Durations accept compact strings such as `15m`, `30m`, `1h` and `7d`:

```bash
# No samples for 15m. Silence is counted from the last sample or creation, a name/condition change or event-data deletion.
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label":"Silent workers","name":"worker_heartbeat","condition":"noData","window":"15m"}'

# A gauge reading below 10. A real zero reading violates this; a missing reading does not.
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label":"Low ready IPs","name":"ready_ips","condition":"below","metric":"lastValue","threshold":10,"window":"5m"}'

# Success below 20% over 30m, with at least 50 outcomes, two consecutive violations and a 10m cooldown.
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label":"Low checkout success","name":"checkout","condition":"lowSuccessRate","threshold":0.2,"window":"30m","minSamples":50,"consecutiveViolations":2,"cooldown":"10m"}'
```

A percentage drop compares the current trailing window with the equal window just before it; a zero baseline cannot
decide. Property filters read raw events only, so keep alert windows within raw retention when using `where`:

```bash
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label":"Webshare traffic drop","name":"fetch","condition":"drop","metric":"total","threshold":50,"window":"30m","where":{"provider":"webshare"}}'
```

## Destinations

Alert destinations are manager-only. A webhook must be public HTTPS without credentials in the URL; private,
loopback, link-local, local and single-label internal hostnames are rejected, and redirects are not followed. Slack accepts only exact incoming-webhook URLs on `hooks.slack.com` or `hooks.slack-gov.com`, and email recipients are validated as single addresses. Create
one, then send a synthetic test notification:

```bash
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts/destinations" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"kind":"webhook","label":"Operations","url":"https://hooks.example.com/opencounter","secret":"use-a-long-random-secret"}'
# {"bucket":"myapp","id":"ad_…","kind":"webhook","target":"https://hooks.example.com/…","status":"never_used",…}

DESTINATION_ID=ad_0123456789abcdef
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts/destinations/$DESTINATION_ID/test" -H "authorization: Bearer $ADMIN_TOKEN"
curl "$ORIGIN/v1/buckets/myapp/alerts/destinations" -H "authorization: Bearer $ADMIN_TOKEN"
```

For Telegram, create the destination with the bot token and numeric chat id or channel username:

```bash
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts/destinations" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"kind":"telegram","label":"Operations Telegram","botToken":"123456:…","chatId":"-1001234567890"}'
```

For Slack, paste the complete incoming-webhook URL. It is the credential: it is write-only, is sealed with the alert destination key, and responses show only `https://hooks.slack.com/`:

```bash
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts/destinations" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"kind":"slack","label":"Operations Slack","url":"https://hooks.slack.com/services/T…/B…/…"}'
```

For email, first enable the optional Cloudflare Email Service `EMAIL` binding and set `ALERTS_EMAIL_FROM` on the deployment as described in the root README. Then create one destination per recipient:

```bash
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts/destinations" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"kind":"email","label":"Operations email","email":"ops@example.com"}'
```

Without the optional email binding or sender, the rest of the deployment still works and email tests/deliveries report the sanitized `email_not_configured` failure. Responses never return the webhook secret, webhook path/query, Slack webhook URL, bot token or complete email address. Select up to ten existing destinations
on a rule when creating it, or patch the rule later:

```bash
ALERT_ID=al_0123456789abcdef
curl -X PATCH "$ORIGIN/v1/buckets/myapp/alerts/$ALERT_ID" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d "{\"destinationIds\":[\"$DESTINATION_ID\"]}"
```

A webhook receives JSON like this (test deliveries use `"type":"opencounter.alert.test"`):

```json
{
  "type": "opencounter.alert.transition",
  "deliveryId": "adl_…",
  "eventId": "ale_…",
  "timestamp": "2026-12-10T12:00:00.000Z",
  "transition": "firing",
  "incidentId": "inc_…",
  "incidentStartedAt": "2026-12-10T11:58:00.000Z",
  "project": "shop",
  "bucket": "myapp",
  "rule": {"id":"al_…","label":"Low checkout success","name":"checkout"},
  "observedValue": 0.12,
  "threshold": 0.2,
  "sampleCount": 84,
  "window": {"from":"2026-12-10T11:30:00.000Z","to":"2026-12-10T12:00:00.000Z","ms":1800000},
  "dashboardLink": "https://<worker>/dashboard#b/myapp/alerts?rule=al_…"
}
```

Verify the signature over the exact raw body. `x-opencounter-signature` looks like `t=173…,v1=<64 hex>`; the signed
string is `<timestamp>.<raw body>`. Keep a replay window around the timestamp and deduplicate retried attempts by the
stable `deliveryId`:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function validSignature(secret, rawBody, header) {
  const parts = new Map(String(header || "").split(",").map((part) => part.split("=", 2)));
  const timestamp = parts.get("t");
  const given = parts.get("v1");
  if (!timestamp || !/^[0-9a-f]{64}$/.test(given || "")) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}
```

Retries happen for 429, 5xx, 408, network failures and transient email-provider failures, honor `Retry-After` on retryable HTTP responses and keep the same `deliveryId`; redirects,
invalid credentials and permanent email rejections stop immediately. A recovery cancels pending firing retries for that incident, so stale
firing notifications do not arrive after it. Slack and email messages are compact and include the firing/recovery state, observed value, expected range, incident duration, UTC window and dashboard link. Slack text is mention-safe; email includes escaped HTML and plain-text bodies.

Preview a draft with the same evaluator alarms use, without saving it:

```bash
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts/preview" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label":"Low ready IPs","name":"ready_ips","condition":"below","metric":"lastValue","threshold":10,"window":"5m"}'
```

List rules and inspect history with a read key. Transitions carry event ID, timestamp, rule snapshot, observed value,
threshold, incident start, evaluation window and dashboard link; incidents keep a stable incident ID across firing and recovery:

```bash
curl "$ORIGIN/v1/buckets/myapp/alerts" -H "authorization: Bearer $READ_KEY"
curl "$ORIGIN/v1/buckets/myapp/alerts/transitions?limit=50" -H "authorization: Bearer $READ_KEY"
curl "$ORIGIN/v1/buckets/myapp/alerts/incidents?status=recovered" -H "authorization: Bearer $READ_KEY"
```

Pause, resume, edit and delete need a manage key. Pausing stops evaluations and transitions while keeping the current
state and incident; resuming schedules a prompt check:

```bash
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts/$ALERT_ID/pause" -H "authorization: Bearer $ADMIN_TOKEN"
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts/$ALERT_ID/resume" -H "authorization: Bearer $ADMIN_TOKEN"
curl -X PATCH "$ORIGIN/v1/buckets/myapp/alerts/$ALERT_ID" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"window":"10m","consecutiveViolations":2}'
curl -X DELETE "$ORIGIN/v1/buckets/myapp/alerts/$ALERT_ID" -H "authorization: Bearer $ADMIN_TOKEN"
```

Rules evaluate through the bucket alarm even on idle buckets, while archive and retention work still runs; the alarm
wakes at the earliest alert, delivery or retention deadline. The dashboard **Alerts** tab provides destination setup,
per-rule selection, the same editor and the history view. Opening an existing bucket creates or upgrades the alert
tables automatically; existing rules start with no destinations, transitions written before incident-start tracking have `incidentStartedAt: null`, and there are no client changes. For reproducible
absolute dashboard links in notifications, set the Worker's `PUBLIC_BASE_URL` var to its public origin.
