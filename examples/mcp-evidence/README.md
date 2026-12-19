# MCP evidence examples

These JSON-RPC examples ask the MCP endpoint for evidence rather than for a single number. They assume a deployment
origin in `ORIGIN` and a read key in `READ_KEY`. With a project or all-scope key, name the bucket explicitly; with a
bucket key, leave `bucket` out.

```bash
call_mcp() {
  curl -sS -X POST "$ORIGIN/mcp" \
    -H "authorization: Bearer $READ_KEY" \
    -H "content-type: application/json" \
    -d "$1"
}
```

## Correlate Webshare supply, 403s and successes

This compares three explicitly selected series over the same hourly lattice. The 403 series uses numeric property
`status: 403`; use `"403"` instead if the producer sends it as a string. Because some selections filter properties,
the read uses the bucket's aligned chart series and raw-event coverage is reported. The answer includes Pearson
coefficients, paired sample counts, coverage and excluded gaps. A coefficient is unavailable for constant input or
too few paired slots, and correlation does not establish causation.

```bash
call_mcp '{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "get_metric_correlations",
    "arguments": {
      "bucket": "myapp",
      "range": "24h",
      "interval": "1h",
      "series": [
        {"name": "ready_ips", "metric": "lastValue"},
        {"name": "fetch", "metric": "fail", "where": {"provider": "webshare", "status": 403}},
        {"name": "fetch", "metric": "ok", "where": {"provider": "webshare"}}
      ]
    }
  }
}'
```

## Detect an anomalous completed hour

The baseline for each completed current slot is the median of matching UTC time-of-day slots in the previous seven
complete days, scaled by median absolute deviation. `minAbsoluteChange` is in the metric's unit (events here), so the
threshold avoids interpreting a tiny count movement as an outage. Missing slots and constant
baselines are explained in the response instead of hidden. Normal slots are only counted; add `"includeNormal": true` to
list them, up to 100 points in all.

```bash
call_mcp '{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "detect_anomalies",
    "arguments": {
      "bucket": "myapp",
      "name": "fetch",
      "metric": "total",
      "range": "24h",
      "history": "7d",
      "interval": "1h",
      "minHistory": 3,
      "zThreshold": 3.5,
      "minAbsoluteChange": 20
    }
  }
}'
```

## Compare metric windows around a deployment mark

First find authorized marks, then pass one mark id. The comparison below uses four hours before deployment, excludes
thirty minutes of warm-up, and uses four hours after that warm-up. If the after side is still incomplete, the response
compares only equal completed portions and marks the coverage partial. Overlapping marks are listed as possible
confounders, and `causation` remains `not-established` even when the change is large.

```bash
call_mcp '{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "list_marks",
    "arguments": {"bucket": "myapp", "range": "30d"}
  }
}'

MARK_ID=mk_0123456789abcdef
call_mcp '{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "tools/call",
  "params": {
    "name": "compare_before_after_deploy",
    "arguments": {
      "bucket": "myapp",
      "id": "'"$MARK_ID"'",
      "name": "fetch",
      "metric": "successRate",
      "window": "4h",
      "warmup": "30m",
      "interval": "5m"
    }
  }
}'
```

All three tools are read-only. They call the same authorized REST reads the key already has, so a bucket key cannot
use them to reach another bucket or project.
