# Page views example

A runnable Cloudflare Worker showing both ways to send the built-in `$pv` page view:

- `GET /` serves a page with the copyable deferred browser tracker snippet. The tracker
  collects the first visible load and SPA navigations, strips non-UTM queries, credentials,
  secrets and fragments before sending, and uses no cookies, localStorage identifiers or
  fingerprinting. The snippet explicitly opts into engagement measurement at a 10% sample rate and all four
  interaction-autocapture categories on the separate interaction tracker asset.

- `GET /orders/:id` serves a server-rendered page and sends `$pv` from the Worker with the
  original visitor's `ip` and `web` context (`url`, `referrer`, `language`,
  `route`, `userAgent`, `country`, `region`). The Worker's own user agent and location are never
  attributed.

## Setup

1. Create a bucket and a dedicated ingest key with the site's origin:

```bash
curl -X PUT "https://<worker>/v1/buckets/shop-web?project=shop" \
  -H "authorization: Bearer $ADMIN_TOKEN"

curl -X POST "https://<worker>/v1/buckets/shop-web/ingest-keys" \
  -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"label": "shop site pages", "origins": ["https://shop.example"], "interactions": true}'
# Keep the returned oc_shop-web_… key; it is shown once.
```

Keep the bucket creation key private as `OPENCOUNTER_SERVER_KEY`. Use the second key as `OPENCOUNTER_KEY`. For local testing, set the second key’s allowed origin to `http://localhost:8787` when creating it.

2. Copy `.dev.vars.example` to `.dev.vars` and fill it in:

```bash
cp examples/pageviews/.dev.vars.example examples/pageviews/.dev.vars
```

For local development set `OPENCOUNTER_SITE_ORIGIN=http://localhost:8787`. For deployment set
`OPENCOUNTER_SITE_ORIGIN` to your real site origin and keep the key in a Wrangler secret:

```bash
pnpm wrangler secret put OPENCOUNTER_SERVER_KEY -c examples/pageviews/wrangler.jsonc
pnpm wrangler secret put OPENCOUNTER_KEY -c examples/pageviews/wrangler.jsonc
pnpm wrangler secret put OPENCOUNTER_SITE_ORIGIN -c examples/pageviews/wrangler.jsonc
pnpm wrangler deploy -c examples/pageviews/wrangler.jsonc
```

`OPENCOUNTER_ENDPOINT` defaults to `https://opencounter.app`; set it to your self-hosted Worker
URL if you run your own deployment.

## Verify

```bash
pnpm wrangler dev -c examples/pageviews/wrangler.jsonc
curl http://localhost:8787/            # includes the deferred interaction tracker snippet
curl http://localhost:8787/orders/123  # sends a server-side $pv with the visitor context
```

Open the home page in a browser and use **Start free**, the external/docs and download links, or submit the checkout
form with a valid email. Autocapture sends only event names, explicit data attributes and normalized destination
host/path metadata; it never sends the email input, link text, query secrets or fragments.

Then open the worker's signed-in dashboard, choose the `shop` project or the `shop-web` bucket chip, and open the
**Web** tab. It shows active visitors (a separate rolling five-minute scope that does not apply the view's dimension filters), range visitors and page
views, a traffic chart and ranked Pages/Sources/Campaigns/Locations/Devices tables. Click table rows such as a source,
`/orders/:id` and a device class to filter the whole view; the removable filter chips, range and drilldown choices are
in the URL hash for sharing and back/forward navigation. **Export CSV** downloads the filtered aggregate report with
its timezone and coverage metadata.

The same data is available directly:

```bash
curl "https://<worker>/v1/buckets/shop-web/web/report?range=24h&interval=1h&metrics=pageviews,visitors,visits,views_per_visit,bounce_rate&by=source,pathname&limit=20" \
  -H "authorization: Bearer $ADMIN_TOKEN"

# Opt-in visible time and scroll-depth reach for the sampled browser views:
curl "https://<worker>/v1/buckets/shop-web/web/engagement?range=24h&interval=1h&limit=20" \
  -H "authorization: Bearer $ADMIN_TOKEN"
```

Define conversion goals for the tagged signup click and successful checkout-form submission, then read their
acquisition breakdowns:

```bash
curl -X POST "https://<worker>/v1/buckets/shop-web/web/goals" \
  -H "authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"name":"Signup started","event":"signup_completed"}'
curl -X POST "https://<worker>/v1/buckets/shop-web/web/goals" \
  -H "authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"name":"Checkout completed","event":"form_submission","props":{"destination_path":"/checkout/complete"}}'
# Use the gl_… id returned by either create call:
curl "https://<worker>/v1/buckets/shop-web/web/goals/report?id=gl_…&range=24h&interval=1h&by=source,utm_campaign&limit=20" \
  -H "authorization: Bearer $ADMIN_TOKEN"
```

The report aggregates the normalized `$pv` dimensions by page, source, campaign, device and geography, and finalized
visits with entry/exit paths, pages per visit, duration and bounce rate. Use
`GET /v1/buckets/shop-web/web/dimensions` for the catalog. The browser key is public in the page source:
use a key made only for this site, narrow its `origins`, and revoke or rotate it if it leaks.
Never put the admin token or a read key (`ocr_…`, `ocp_…`, `ocg_…`) in a page.
