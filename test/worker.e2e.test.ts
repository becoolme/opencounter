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
});
