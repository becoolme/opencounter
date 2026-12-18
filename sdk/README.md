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
counter.track("$pv", { ip: req.ip, props: { page: "/pricing" } }); // built-in page view; ip is needed from a server
// A server can pass the original visitor's page, referrer and audience context. Its own
// user agent and address are never used for web dimensions.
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
counter.success("export_run", { value: 1240 }); // value: e.g. duration in ms
counter.failure("export_run", "timeout");
counter.result("import_csv", ok, { reason: ok ? undefined : err.code });
counter.gauge("users_total", 12873); // a reading: the latest one is shown

await counter.shutdown(); // flush before a short-lived process exits
```

`key` is a bucket's ingest key (`oc_<bucket>_…`). Make one on the dashboard's Keys page; give each app or script its
own, so one can be revoked without stopping the others. Every field and limit is in the [API reference](https://opencounter.app/docs).

## Page views

`$pv` is the built-in page view event. `web` accepts `url`, `referrer`, `language`, `viewportWidth`, `route`,
`userAgent`, `country` and `region`. Browser pages send their own location, referrer, language and viewport; a server
sends the original visitor's context in `userAgent`, `country` and `region` (for example from the visitor's incoming
request), never its own. Only normalized, bounded dimensions are stored: credentials, raw queries, fragments, click
IDs, raw IP addresses and raw user agents are discarded. See [Page views](https://opencounter.app/docs#pageviews) for
the attribution rules and field dictionary.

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
| `maxQueueSize` | `10000` | Events beyond this many are dropped while the server is unreachable |
| `maxAttempts` | `3` | Tries per event before it is dropped |
| `disabled` | `false` | Turns the client into a no-op, for tests and local development |
| `onError` | `console.warn` | Called with the error and the number of events dropped |
| `fetch` | global `fetch` | A custom fetch |

Events are batched and retried on network errors, 429 and 5xx. A 4xx (a wrong key, an invalid event) is not retried.

In a Worker, set `flushIntervalMs: 0` and call `ctx.waitUntil(counter.flush())` at the end of each request.

## Licence

MIT
