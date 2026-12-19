/**
 * Page-view analytics example: a small Cloudflare Worker that serves a page with the copyable
 * deferred browser tracker snippet, and a server-rendered page that sends a `$pv` with the
 * original visitor's IP and web context instead.
 *
 * `OPENCOUNTER_KEY` is a bucket's public, write-only ingest key (`oc_<bucket>_…`). Configure the
 * key's `origins` to this site's origin and `interactions` true for the conversion example.
 * Never use the admin token or a read key in a page.
 */

export interface PageviewsEnv {
  /** OpenCounter origin, for example https://opencounter.app or your self-hosted Worker. */
  OPENCOUNTER_ENDPOINT?: string;
  /** Bucket ingest key. When set, the browser page renders the deferred tracker snippet. */
  OPENCOUNTER_KEY?: string;
  OPENCOUNTER_SERVER_KEY?: string;
  /** Public origin of this example site, used for the tracker's origins and canonical URLs. */
  OPENCOUNTER_SITE_ORIGIN?: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function endpoint(env: PageviewsEnv): string {
  return (env.OPENCOUNTER_ENDPOINT?.trim() || "https://opencounter.app").replace(/\/+$/, "");
}

function page(title: string, body: string, script = ""): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>${script}</head><body>${body}</body></html>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "strict-origin-when-cross-origin",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

/** Only a bucket's write-only ingest key may be embedded in a page or used for ingest. */
function ingestKey(env: PageviewsEnv): string {
  const key = env.OPENCOUNTER_KEY?.trim() ?? "";
  return /^oc_[a-z0-9][a-z0-9-]{0,62}_[A-Za-z0-9_-]+$/.test(key) ? key : "";
}

/** Sends one server-side $pv with the original visitor's context, never the Worker's own. */
async function sendServerPageview(req: Request, env: PageviewsEnv, url: URL): Promise<void> {
  const key = ingestKey({ OPENCOUNTER_KEY: env.OPENCOUNTER_SERVER_KEY });
  if (!key) return;
  try {
    const site = (env.OPENCOUNTER_SITE_ORIGIN?.trim() || url.origin).replace(/\/+$/, "");
    // Send only the canonical URL: strip arbitrary queries, tracked query secrets and fragments.
    const safe = new URL("/orders/:id", site);
    for (const param of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
      const value = url.searchParams.get(param);
      if (value) safe.searchParams.set(param, value.trim().slice(0, 100));
    }
    let referrer: string | undefined;
    try {
      const source = new URL(req.headers.get("referer") ?? "");
      if (source.protocol === "https:" || source.protocol === "http:") referrer = source.origin;
    } catch { /* absent or invalid */ }
    const body = {
      name: "$pv",
      ip: req.headers.get("cf-connecting-ip") ?? undefined,
      web: {
        url: safe.toString(),
        referrer,
        language: req.headers.get("accept-language"),
        route: "/orders/:id",
        userAgent: req.headers.get("user-agent"),
        country: req.headers.get("cf-ipcountry"),
        region: req.headers.get("cf-region-code"),
      },
      props: { surface: "server-rendered" },
    };
    await fetch(`${endpoint(env)}/v1/events`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
  } catch {
    // Analytics failures must never break the page.
  }
}

export default {
  async fetch(req: Request, env: PageviewsEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const site = (env.OPENCOUNTER_SITE_ORIGIN?.trim() || url.origin).replace(/\/+$/, "");
    const key = ingestKey(env);
    const snippet =
      req.method === "GET" && key
        ? `<script defer src="${escapeHtml(endpoint(env))}/tracker-interactions.js" data-key="${escapeHtml(key)}" data-origins="${escapeHtml(site)}" data-engagement data-engagement-sample-rate="0.1" data-engagement-interval="30000" data-autocapture></script>`
        : "";

    if (req.method === "GET" && url.pathname === "/") {
      return page(
        "Shop home",
        `<h1>Shop home</h1><p><a href="/orders/123?utm_source=email&amp;token=secret#private">Order 123</a></p>` +
        `<p><button type="button" data-oc-event="signup_completed" data-oc-label="start-free">Start free</button></p>` +
        `<form action="/checkout/complete" method="post"><label>Email <input name="email" type="email" required autocomplete="email"></label> <button type="submit">Complete checkout</button></form>` +
        `<p><a href="https://external.example/docs?token=secret#private">External docs</a> · <a href="/files/pricing.pdf?token=secret" download>Pricing PDF</a></p>`,
        snippet,
      );
    }

    if (req.method === "POST" && url.pathname === "/checkout/complete") {
      return page("Checkout complete", "<h1>Checkout complete</h1><p>The demo form was submitted.</p>");
    }

    const order = /^\/orders\/([a-z0-9-]+)$/i.exec(url.pathname);
    if (req.method === "GET" && order) {
      // Server-rendered page: count the view here instead of adding the browser snippet.
      ctx.waitUntil(sendServerPageview(req, env, url));
      return page("Order " + escapeHtml(order[1]!), `<h1>Order ${escapeHtml(order[1]!)}</h1><p>Server page view sent.</p>`);
    }

    return page("Not found", "<h1>Not found</h1>");
  },
} satisfies ExportedHandler<PageviewsEnv>;
