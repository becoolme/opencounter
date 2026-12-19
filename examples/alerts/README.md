# Alerts example

These curl commands assume a deployment origin in `ORIGIN`, an admin token in `ADMIN_TOKEN`, and an existing bucket
named `myapp`. Use a manage key (`ocr_myapp_…` or another key with `access: "manage"`) wherever `ADMIN_TOKEN` is
shown; read keys may only inspect rules and history.

Create the three common rules. Durations accept compact strings such as `15m`, `30m`, `1h` and `7d`:

```bash
# No samples for 15m. If the event has never been seen, silence is counted from rule creation.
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

Preview a draft with the same evaluator alarms use, without saving it:

```bash
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts/preview" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label":"Low ready IPs","name":"ready_ips","condition":"below","metric":"lastValue","threshold":10,"window":"5m"}'
```

List rules and inspect history with a read key. Transitions carry event ID, timestamp, rule snapshot, observed value,
threshold and dashboard link; incidents keep a stable incident ID across firing and recovery:

```bash
curl "$ORIGIN/v1/buckets/myapp/alerts" -H "authorization: Bearer $READ_KEY"
curl "$ORIGIN/v1/buckets/myapp/alerts/transitions?limit=50" -H "authorization: Bearer $READ_KEY"
curl "$ORIGIN/v1/buckets/myapp/alerts/incidents?status=recovered" -H "authorization: Bearer $READ_KEY"
```

Pause, resume, edit and delete need a manage key. Pausing stops evaluations and transitions while keeping the current
state and incident; resuming schedules a prompt check:

```bash
ALERT_ID=al_0123456789abcdef
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts/$ALERT_ID/pause" -H "authorization: Bearer $ADMIN_TOKEN"
curl -X POST "$ORIGIN/v1/buckets/myapp/alerts/$ALERT_ID/resume" -H "authorization: Bearer $ADMIN_TOKEN"
curl -X PATCH "$ORIGIN/v1/buckets/myapp/alerts/$ALERT_ID" -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"window":"10m","consecutiveViolations":2}'
curl -X DELETE "$ORIGIN/v1/buckets/myapp/alerts/$ALERT_ID" -H "authorization: Bearer $ADMIN_TOKEN"
```

Rules evaluate through the bucket alarm even on idle buckets, while archive and retention work still runs; the alarm
wakes at the earliest alert deadline or retention deadline. The dashboard **Alerts** tab provides the same editor and
history view. Opening an existing bucket creates the alert tables automatically; no existing data or client changes.
