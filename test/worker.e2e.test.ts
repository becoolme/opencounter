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
});
