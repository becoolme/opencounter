import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unstable_startWorker } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../sdk/index";

/** Runs the real worker and Durable Objects in workerd through wrangler. */
const ADMIN = "test-admin-token";
let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let base: string;
let stateDir: string;

beforeAll(async () => {
  stateDir = mkdtempSync(join(tmpdir(), "opencounter-e2e-"));
  worker = await unstable_startWorker({
    config: join(import.meta.dirname, "..", "wrangler.jsonc"),
    bindings: { ADMIN_TOKEN: { type: "plain_text", value: ADMIN } },
    dev: { server: { port: 0 }, inspector: false, persist: stateDir, logLevel: "error" },
  } as Parameters<typeof unstable_startWorker>[0]);
  await worker.ready;
  base = String(await worker.url).replace(/\/$/, "");
});

afterAll(async () => {
  await worker?.dispose();
  rmSync(stateDir, { recursive: true, force: true });
});

const admin = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN}`, ...init.headers } });

describe("worker", () => {
  it("serves the dashboard with a nonce-only script policy and no caching", async () => {
    const res = await fetch(`${base}/dashboard`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const csp = res.headers.get("content-security-policy") ?? "";
    const nonce = /script-src 'nonce-([0-9a-f]{32})'/.exec(csp)?.[1];
    expect(nonce).toBeDefined();
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    const html = await res.text();
    expect(html).toContain(`<script nonce="${nonce}">`);
    // The page holds no data or token of its own; it reads the API with the token the viewer enters.
    expect(html).not.toContain(ADMIN);
    const again = await fetch(`${base}/dashboard`);
    expect(again.headers.get("content-security-policy")).not.toBe(csp);

    // The animated-number component comes from this worker, under the same nonce.
    const src = new RegExp(`<script nonce="${nonce}" src="(/dashboard/number-flow\\.js\\?v=[^"]+)">`).exec(html)?.[1];
    expect(src).toBeDefined();
    const js = await fetch(`${base}${src}`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect(js.headers.get("cache-control")).toContain("immutable");
    expect(await js.text()).toContain("number-flow");
  });

  it("serves the API docs at the root and health as JSON", async () => {
    const docs = await fetch(`${base}/`);
    expect(docs.status).toBe(200);
    expect(docs.headers.get("content-type")).toContain("text/html");
    const html = await docs.text();
    expect(html).toContain(`${base}/v1/events`);
    expect(html).toContain("/embed/:bucket");
    expect(await (await fetch(`${base}/health`)).json()).toEqual({ ok: true, service: "opencounter" });
  });

  it("creates a bucket, ingests through the SDK and answers queries", async () => {
    expect((await fetch(`${base}/v1/buckets`)).status).toBe(401);

    const created = await admin("/v1/buckets/myapp", { method: "PUT" });
    expect(created.status).toBe(201);
    const { ingestKey } = (await created.json()) as { ingestKey: string };
    expect(ingestKey).toMatch(/^oc_myapp_[0-9a-f]{64}$/);
    expect((await admin("/v1/buckets/myapp", { method: "PUT" })).status).toBe(409);

    const errors: Error[] = [];
    const counter = createClient({ endpoint: base, key: ingestKey, flushIntervalMs: 0, onError: (e) => errors.push(e) });
    counter.track("user_signed_up", { props: { plan: "free" } });
    counter.track("user_signed_up", { props: { plan: "pro" } });
    counter.success("export_run", { value: 120 });
    counter.failure("export_run", "timeout", { value: 900 });
    counter.failure("export_run", "timeout");
    await counter.flush();
    expect(errors).toEqual([]);

    const names = (await (await admin("/v1/buckets/myapp/names")).json()) as { names: { name: string; total: number }[] };
    expect(names.names.map((n) => [n.name, n.total])).toEqual([
      ["export_run", 3],
      ["user_signed_up", 2],
    ]);

    const series = (await (await admin("/v1/buckets/myapp/series?name=export_run&interval=day&tz=%2B08:00")).json()) as {
      summary: { total: number; ok: number; fail: number; valueAvg: number };
      points: unknown[];
    };
    expect(series.summary).toMatchObject({ total: 3, ok: 1, fail: 2, valueAvg: 510 });
    expect(series.points.length).toBeGreaterThanOrEqual(30);

    for (const [interval, points] of [["5m", 288], ["15m", 96], ["30m", 48], ["1h", 24], ["hour", 24]] as const) {
      const res = await admin(`/v1/buckets/myapp/series?name=export_run&interval=${interval}&tz=%2B05:30`);
      const body = (await res.json()) as { points: unknown[]; summary: { total: number } };
      expect(body.points.length, interval).toBeGreaterThanOrEqual(points);
      expect(body.summary.total, interval).toBe(3);
    }
    expect((await admin("/v1/buckets/myapp/series?interval=7m")).status).toBe(400);
    expect((await admin("/v1/buckets/myapp/series?interval=5m&tz=%2B05:31")).status).toBe(400);

    const reasons = (await (await admin("/v1/buckets/myapp/breakdown?name=export_run")).json()) as { rows: unknown[] };
    expect(reasons.rows).toEqual([{ key: "timeout", total: 2, ok: 0, fail: 0, successRate: null }]);

    const plans = (await (await admin("/v1/buckets/myapp/breakdown?name=user_signed_up&by=prop:plan")).json()) as {
      rows: { key: string; total: number }[];
    };
    expect(plans.rows.map((r) => r.key).sort()).toEqual(["free", "pro"]);

    const recent = (await (await admin("/v1/buckets/myapp/events?limit=2")).json()) as { events: unknown[] };
    expect(recent.events).toHaveLength(2);

    const list = (await (await admin("/v1/buckets")).json()) as { buckets: { name: string }[] };
    expect(list.buckets.map((b) => b.name)).toContain("myapp");
  });

  it("refuses bad keys and invalid events", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/second", { method: "PUT" })).json()) as { ingestKey: string };
    const post = (key: string, body: unknown) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) });

    expect((await post("nope", { name: "a" })).status).toBe(401);
    expect((await post(`oc_second_${"0".repeat(64)}`, { name: "a" })).status).toBe(401);
    expect((await post(`oc_missing_${"0".repeat(64)}`, { name: "a" })).status).toBe(401);
    expect((await post(ingestKey, { name: "bad name" })).status).toBe(400);
    expect((await post(ingestKey, { name: "ok" })).status).toBe(202);

    // sendBeacon style: key in the query string, text/plain body.
    const beacon = await fetch(`${base}/v1/events?key=${ingestKey}`, { method: "POST", body: JSON.stringify({ name: "beacon" }) });
    expect(beacon.status).toBe(202);
    expect(beacon.headers.get("access-control-allow-origin")).toBe("*");

    const rotated = (await (await admin("/v1/buckets/second/rotate-key", { method: "POST" })).json()) as { ingestKey: string };
    expect((await post(ingestKey, { name: "ok" })).status).toBe(401);
    expect((await post(rotated.ingestKey, { name: "ok" })).status).toBe(202);

    expect((await admin("/v1/buckets/second", { method: "DELETE" })).status).toBe(200);
    expect((await admin("/v1/buckets/second")).status).toBe(404);
    expect((await post(rotated.ingestKey, { name: "ok" })).status).toBe(401);
  });

  it("issues API keys that read aggregates and render embeds", async () => {
    await admin("/v1/buckets/charts", { method: "PUT" }).then((r) => r.json());
    const ingest = ((await (await admin("/v1/buckets/charts/rotate-key", { method: "POST" })).json()) as { ingestKey: string }).ingestKey;
    await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingest}` },
      body: JSON.stringify([{ name: "export_run", ok: true }, { name: "export_run", ok: false, reason: "timeout" }]),
    });

    const make = (body: unknown) => admin("/v1/buckets/charts/keys", { method: "POST", body: JSON.stringify(body) });
    expect((await make({ origins: ["javascript:alert(1)"] })).status).toBe(400);
    expect((await admin("/v1/buckets/nope/keys", { method: "POST" })).status).toBe(404);
    const res = await make({ label: "Site", origins: ["https://Example.com/", "https://*.example.com"] });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; key: string; origins: string[]; label: string };
    expect(created.key).toMatch(/^ocr_charts_[0-9a-f]{64}$/);
    expect(created.origins).toEqual(["https://example.com", "https://*.example.com"]);

    const listed = (await (await admin("/v1/buckets/charts/keys")).json()) as { keys: Record<string, unknown>[] };
    expect(listed.keys).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(created.key);

    const read = (path: string, key = created.key) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${key}` } });
    const series = await read("/v1/buckets/charts/series?name=export_run&range=6h&interval=15m");
    expect(series.status).toBe(200);
    expect(series.headers.get("access-control-allow-origin")).toBe("*");
    expect(((await series.json()) as { summary: { total: number } }).summary.total).toBe(2);
    expect((await read("/v1/buckets/charts/names")).status).toBe(200);
    expect((await read("/v1/buckets/charts/events")).status).toBe(403);
    expect((await read("/v1/buckets/charts")).status).toBe(403);
    expect((await read("/v1/buckets/charts/keys")).status).toBe(403);
    expect((await read("/v1/buckets/myapp/names")).status).toBe(401);
    expect((await read("/v1/buckets")).status).toBe(403);
    expect((await read("/v1/buckets/charts/names", `ocr_charts_${"0".repeat(64)}`)).status).toBe(401);

    const page = await fetch(`${base}/embed/charts?key=${created.key}&name=export_run&metric=successRate&range=7d&title=%3Cb%3EExports`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors https://example.com https://*.example.com");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await page.text();
    expect(html).toContain("<svg");
    expect(html).toContain("&lt;b&gt;Exports");
    expect(html).not.toContain("<b>Exports");
    expect(html).not.toContain(created.key);

    expect((await fetch(`${base}/embed/charts?key=${created.key}&metric=nope`)).status).toBe(400);
    expect((await fetch(`${base}/embed/charts?key=${created.key}&refresh=5`)).status).toBe(400);
    expect((await fetch(`${base}/embed/charts?key=nope`)).status).toBe(401);
    expect((await fetch(`${base}/embed/myapp?key=${created.key}`)).status).toBe(401);

    expect((await admin(`/v1/buckets/charts/keys/${created.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await read("/v1/buckets/charts/names")).status).toBe(401);
    expect((await fetch(`${base}/embed/charts?key=${created.key}`)).status).toBe(401);
  });
  it("groups buckets into a project that reads and charts them together", async () => {
    const ingestTo = async (bucket: string, events: unknown[]) => {
      const { ingestKey } = (await (await admin(`/v1/buckets/${bucket}`, { method: "PUT" })).json()) as { ingestKey: string };
      const res = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify(events) });
      expect(res.status).toBe(202);
    };
    await ingestTo("shop-web", [{ name: "checkout", ok: true, value: 100 }, { name: "checkout", ok: false, reason: "card_declined" }]);
    await ingestTo("shop-ios", [{ name: "checkout", ok: false, reason: "card_declined", value: 300 }, { name: "launch" }]);

    const put = (body: unknown) => admin("/v1/projects/shop", { method: "PUT", body: JSON.stringify(body) });
    expect((await fetch(`${base}/v1/projects`)).status).toBe(401);
    expect((await put({ buckets: [] })).status).toBe(400);
    const unknown = await put({ buckets: ["shop-web", "nope"] });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: { buckets: string[] } }).error.buckets).toEqual(["nope"]);
    expect((await put({ buckets: ["shop-web"] })).status).toBe(201);
    expect((await put({ buckets: ["shop-web", "shop-ios"] })).status).toBe(200);
    const list = (await (await admin("/v1/projects")).json()) as { projects: { name: string; buckets: string[] }[] };
    expect(list.projects).toEqual([expect.objectContaining({ name: "shop", buckets: ["shop-web", "shop-ios"] })]);

    const series = (await (await admin("/v1/projects/shop/series?name=checkout&range=6h&by=bucket")).json()) as {
      summary: { total: number; ok: number; fail: number; successRate: number; valueAvg: number };
      byBucket: { bucket: string; summary: { total: number } }[];
    };
    expect(series.summary).toMatchObject({ total: 3, ok: 1, fail: 2, valueAvg: 200 });
    expect(series.summary.successRate).toBeCloseTo(1 / 3);
    expect(series.byBucket.map((b) => [b.bucket, b.summary.total])).toEqual([
      ["shop-web", 2],
      ["shop-ios", 1],
    ]);
    const names = (await (await admin("/v1/projects/shop/names")).json()) as { names: { name: string; total: number }[] };
    expect(names.names.map((n) => [n.name, n.total])).toEqual([
      ["checkout", 3],
      ["launch", 1],
    ]);
    const reasons = (await (await admin("/v1/projects/shop/breakdown?name=checkout")).json()) as { rows: { key: string; total: number }[] };
    expect(reasons.rows).toEqual([expect.objectContaining({ key: "card_declined", total: 2 })]);

    const made = await admin("/v1/projects/shop/keys", { method: "POST", body: JSON.stringify({ label: "Dashboard" }) });
    expect(made.status).toBe(201);
    const key = ((await made.json()) as { id: string; key: string });
    expect(key.key).toMatch(/^ocp_shop_[0-9a-f]{64}$/);
    const read = (path: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${key.key}` } });
    const viaKey = await read("/v1/projects/shop/series?name=checkout&range=6h");
    expect(viaKey.status).toBe(200);
    expect(viaKey.headers.get("access-control-allow-origin")).toBe("*");
    expect((await read("/v1/projects/shop")).status).toBe(403);
    expect((await read("/v1/projects")).status).toBe(403);
    expect((await read("/v1/buckets/shop-web/names")).status).toBe(401);

    const page = await fetch(`${base}/embed/p/shop?key=${key.key}&name=checkout&title=Checkout`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<svg");
    expect((await fetch(`${base}/embed/p/other?key=${key.key}`)).status).toBe(401);

    // Deleting a bucket takes it out of the project.
    expect((await admin("/v1/buckets/shop-ios", { method: "DELETE" })).status).toBe(200);
    expect(((await (await admin("/v1/projects/shop")).json()) as { buckets: string[] }).buckets).toEqual(["shop-web"]);

    expect((await admin(`/v1/projects/shop/keys/${key.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await read("/v1/projects/shop/names")).status).toBe(401);
    expect((await admin("/v1/projects/shop", { method: "DELETE" })).status).toBe(200);
    expect((await admin("/v1/projects/shop")).status).toBe(404);
  });
  it("keeps a gauge's latest reading and adds buckets' readings up in a project", async () => {
    const ingestTo = async (bucket: string, events: unknown[], status = 202) => {
      const made = await admin(`/v1/buckets/${bucket}`, { method: "PUT" });
      const key = made.status === 201
        ? ((await made.json()) as { ingestKey: string }).ingestKey
        : ((await (await admin(`/v1/buckets/${bucket}/rotate-key`, { method: "POST" })).json()) as { ingestKey: string }).ingestKey;
      const res = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(events) });
      expect(res.status).toBe(status);
      return res;
    };
    const now = Date.now();
    const MIN = 60_000;
    const bad = await ingestTo("gauge-a", [{ name: "users", type: "gauge" }, { name: "users", type: "level", value: 1 }], 400);
    expect(((await bad.json()) as { error: { details: unknown[] } }).error.details).toHaveLength(2);
    await ingestTo("gauge-a", [{ name: "users", type: "gauge", value: 100, ts: now - 30 * MIN }, { name: "users", type: "gauge", value: 175, ts: now - MIN }]);
    // Sent later but read earlier: it does not replace the latest reading.
    await ingestTo("gauge-a", [{ name: "users", type: "gauge", value: 150, ts: now - 10 * MIN }, { name: "signup" }]);
    await ingestTo("gauge-b", [{ name: "users", type: "gauge", value: 25 }]);

    type Series = { type: string; summary: { total: number; lastValue: number | null }; points: { lastValue: number | null }[] };
    const one = (await (await admin("/v1/buckets/gauge-a/series?name=users&range=6h&interval=1h")).json()) as Series;
    expect(one.type).toBe("gauge");
    expect(one.summary).toMatchObject({ total: 3, lastValue: 175 });
    expect(one.points.at(-1)!.lastValue).toBe(175);
    const counter = (await (await admin("/v1/buckets/gauge-a/series?name=signup&range=6h")).json()) as Series;
    expect(counter).toMatchObject({ type: "counter", summary: { lastValue: null } });
    const names = (await (await admin("/v1/buckets/gauge-a/names")).json()) as { names: { name: string; type: string; lastValue: number | null }[] };
    expect(names.names.find((n) => n.name === "users")).toMatchObject({ type: "gauge", lastValue: 175 });
    expect(names.names.find((n) => n.name === "signup")).toMatchObject({ type: "counter", lastValue: null });

    expect((await admin("/v1/projects/gauges", { method: "PUT", body: JSON.stringify({ buckets: ["gauge-a", "gauge-b"] }) })).status).toBe(201);
    const project = (await (await admin("/v1/projects/gauges/series?name=users&range=6h&by=bucket")).json()) as Series & {
      byBucket: { bucket: string; type: string; summary: { lastValue: number | null } }[];
    };
    expect(project.type).toBe("gauge");
    expect(project.summary.lastValue).toBe(200);
    expect(project.byBucket.map((b) => [b.bucket, b.type, b.summary.lastValue])).toEqual([
      ["gauge-a", "gauge", 175],
      ["gauge-b", "gauge", 25],
    ]);
    const pnames = (await (await admin("/v1/projects/gauges/names")).json()) as { names: { name: string; type: string; lastValue: number | null }[] };
    expect(pnames.names.find((n) => n.name === "users")).toMatchObject({ type: "gauge", lastValue: 200 });

    // Embeds chart a gauge's latest value unless asked for another metric.
    const key = ((await (await admin("/v1/buckets/gauge-a/keys", { method: "POST" })).json()) as { key: string }).key;
    const embed = async (q: string) => {
      const res = await fetch(`${base}/embed/gauge-a?key=${key}&name=${q}`);
      expect(res.status).toBe(200);
      return res.text();
    };
    expect(await embed("users")).toContain("175 latest value");
    expect(await embed("users&metric=total")).toContain("3 events");
    expect(await embed("signup")).toContain("1 events");
  });

  it("pushes new counts to live WebSockets opened with a ticket", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/livebucket", { method: "PUT" })).json()) as { ingestKey: string };
    const wsBase = base.replace(/^http/, "ws");
    const ticketFor = async (buckets: unknown) => admin("/v1/live/tickets", { method: "POST", body: JSON.stringify({ buckets }) });

    expect((await fetch(`${base}/v1/live/tickets`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await ticketFor([])).status).toBe(400);
    const issued = await ticketFor(["livebucket"]);
    expect(issued.status).toBe(201);
    const { ticket } = (await issued.json()) as { ticket: string };

    // Not an upgrade, a bad ticket, or a ticket for another bucket.
    expect((await fetch(`${base}/v1/buckets/livebucket/live?ticket=${ticket}`)).status).toBe(426);
    const refused = async (url: string) => {
      const ws = new WebSocket(url);
      return new Promise<boolean>((resolve) => {
        ws.onopen = () => { ws.close(); resolve(false); };
        ws.onerror = () => resolve(true);
      });
    };
    expect(await refused(`${wsBase}/v1/buckets/livebucket/live?ticket=olt_x.${"0".repeat(64)}`)).toBe(true);
    expect(await refused(`${wsBase}/v1/buckets/second/live?ticket=${ticket}`)).toBe(true);

    const ws = new WebSocket(`${wsBase}/v1/buckets/livebucket/live?ticket=${ticket}`);
    const messages: string[] = [];
    const next = (test: (m: string) => boolean) =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no message; got ${messages.join(" | ")}`)), 10_000);
        const check = () => {
          const hit = messages.find(test);
          if (hit) { clearTimeout(timer); resolve(hit); return true; }
          return false;
        };
        if (!check()) ws.addEventListener("message", () => check());
      });
    ws.addEventListener("message", (e) => messages.push(String(e.data)));
    expect(JSON.parse(await next((m) => m.includes('"ready"'))).type).toBe("ready");

    ws.send("ping");
    expect(await next((m) => m === "pong")).toBe("pong");

    const ts = Date.UTC(2026, 11, 9, 12, 3, 0);
    const res = await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingestKey}` },
      body: JSON.stringify([
        { name: "signup", ok: true, value: 10, ts: new Date(ts).toISOString() },
        { name: "signup", ok: false, ts: new Date(ts + 1000).toISOString() },
      ]),
    });
    expect(res.status).toBe(202);
    const pushed = JSON.parse(await next((m) => m.includes('"events"'))) as { items: unknown[] };
    expect(pushed.items).toEqual([
      { name: "signup", slot: Date.UTC(2026, 11, 9, 12, 0, 0), total: 2, ok: 1, fail: 1, valueSum: 10, valueCount: 1, last: ts + 1000, lastValue: 10, lastValueTs: ts },
    ]);

    // Deleting the bucket closes its live sockets.
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
    expect((await admin("/v1/buckets/livebucket", { method: "DELETE" })).status).toBe(200);
    expect(await closed).toBe(1000);
  });
  it("resolves retention from global, project and bucket settings and pushes it to buckets", async () => {
    const put = (path: string, body: unknown) => admin(path, { method: "PUT", body: JSON.stringify(body) });
    const read = async (path: string) => (await (await admin(path)).json()) as Record<string, unknown>;
    await admin("/v1/buckets/keep-a", { method: "PUT" });
    await admin("/v1/buckets/keep-b", { method: "PUT" });
    await put("/v1/projects/keep", { buckets: ["keep-a", "keep-b"] });

    expect((await fetch(`${base}/v1/settings/retention`)).status).toBe(401);
    const defaults = { raw: 30, "5m": 30, "1h": 400, "1d": null };
    expect(await read("/v1/settings/retention")).toEqual({ retention: {}, inherited: defaults, effective: defaults });
    expect((await read("/v1/buckets/keep-a")).retention).toEqual(defaults);

    const bad = await put("/v1/settings/retention", { "5m": 60, "1h": 7 });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("invalid_retention");

    expect((await put("/v1/settings/retention", { raw: 7 })).status).toBe(200);
    expect((await put("/v1/projects/keep/retention", { "1h": 90 })).status).toBe(200);
    const bucket = await put("/v1/buckets/keep-a/retention", { "5m": 14 });
    expect(await bucket.json()).toEqual({
      bucket: "keep-a",
      retention: { "5m": 14 },
      inherited: { raw: 7, "5m": 30, "1h": 90, "1d": null },
      effective: { raw: 7, "5m": 14, "1h": 90, "1d": null },
      projects: ["keep"],
    });
    // Each bucket's Durable Object holds its own effective settings.
    expect((await read("/v1/buckets/keep-a")).retention).toEqual({ raw: 7, "5m": 14, "1h": 90, "1d": null });
    expect(await read("/v1/buckets/keep-b")).toMatchObject({ rawRetentionDays: 7, retention: { raw: 7, "5m": 30, "1h": 90, "1d": null } });
    expect(await read("/v1/projects/keep/retention")).toMatchObject({ retention: { "1h": 90 }, effective: { raw: 7, "5m": 30, "1h": 90, "1d": null } });

    // Leaving the project brings the global setting back.
    await put("/v1/projects/keep", { buckets: ["keep-a"] });
    expect((await read("/v1/buckets/keep-b")).retention).toEqual({ ...defaults, raw: 7 });
    expect((await admin("/v1/projects/nope/retention")).status).toBe(404);

    expect((await put("/v1/settings/retention", {})).status).toBe(200);
    expect((await read("/v1/buckets/keep-b")).retention).toEqual(defaults);
    const series = await read("/v1/buckets/keep-b/series?name=x&range=24h");
    expect(series).toMatchObject({ interval: "1h", resolution: "5m" });
  });
});
