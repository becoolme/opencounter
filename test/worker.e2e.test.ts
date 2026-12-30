import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unstable_startWorker } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../sdk/index";
import { createPageviewTracker } from "../sdk/tracker";
import { TRACKER_INTERACTIONS_JS, TRACKER_INTERACTIONS_VERSION, TRACKER_JS, TRACKER_VERSION, TRACKER_WEB_JS, TRACKER_WEB_VERSION } from "../src/vendor/tracker";
import { browserFixture } from "./fixtures/browser";
import { LIMITS } from "../src/validate";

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
    // Without the custom-domain route, so requests keep the local origin.
    triggers: [],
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

  it("serves the landing page at the root, the API docs at /docs and health as JSON", async () => {
    const landing = await fetch(`${base}/`);
    expect(landing.status).toBe(200);
    expect(landing.headers.get("content-security-policy")).toContain("script-src https://click.pageview.click;");
    const page = await landing.text();
    expect(page).toContain('data-domain="opencounter.app"');
    expect(page).toContain(`${base}/mcp`);
    expect(page).toContain('href="/docs"');

    const docs = await fetch(`${base}/docs`);
    expect(docs.status).toBe(200);
    expect(docs.headers.get("content-type")).toContain("text/html");
    const html = await docs.text();
    expect(html).toContain(`${base}/v1/events`);
    expect(html).toContain("/embed/:bucket");
    expect(html).toContain(`/tracker.js?v=${TRACKER_VERSION}`);
    expect(html).toContain("props.page");
    expect(html).toContain("bytes minified");
    expect(await (await fetch(`${base}/health`)).json()).toEqual({ ok: true, service: "opencounter" });
  });

  it("serves the standalone browser tracker with versioned caching", async () => {
    const plain = await fetch(`${base}/tracker.js`);
    expect(plain.status).toBe(200);
    expect(plain.headers.get("content-type")).toContain("text/javascript");
    expect(plain.headers.get("cache-control")).toBe("public, max-age=300");
    expect(plain.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await plain.text()).toBe(TRACKER_JS);

    const versioned = await fetch(`${base}/tracker.js?v=${encodeURIComponent(TRACKER_VERSION)}`);
    expect(versioned.status).toBe(200);
    expect(versioned.headers.get("cache-control")).toContain("immutable");

    const interaction = await fetch(`${base}/tracker-interactions.js`);
    expect(interaction.status).toBe(200);
    expect(interaction.headers.get("content-type")).toContain("text/javascript");
    expect(await interaction.text()).toBe(TRACKER_INTERACTIONS_JS);
    const interactionVersioned = await fetch(`${base}/tracker-interactions.js?v=${encodeURIComponent(TRACKER_INTERACTIONS_VERSION)}`);
    expect(interactionVersioned.headers.get("cache-control")).toContain("immutable");

    const web = await fetch(`${base}/web.js`);
    expect(web.status).toBe(200);
    expect(web.headers.get("content-type")).toContain("text/javascript");
    expect(web.headers.get("cache-control")).toBe("public, max-age=43200");
    expect(await web.text()).toBe(TRACKER_WEB_JS);
    expect((await fetch(`${base}/web.js?v=${encodeURIComponent(TRACKER_WEB_VERSION)}`)).headers.get("cache-control")).toContain("immutable");

    const head = await fetch(`${base}/tracker.js`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("imports past events with a manage key, and refuses read and ingest keys", async () => {
    const created = (await (await admin("/v1/buckets/history", { method: "PUT" })).json()) as { ingestKey: string };
    const now = Date.now();
    const day = 86_400_000;
    const old = Math.floor(now / day) * day - 120 * day + 3_600_000;
    const events = [
      { name: "signup", ts: new Date(old).toISOString(), ok: true },
      { name: "signup", ts: old + 60_000, ok: false, reason: "email_taken" },
      { name: "signup", ts: now - day },
    ];
    const post = (token: string, body: unknown) =>
      fetch(`${base}/v1/buckets/history/import`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

    // The live endpoint still refuses events older than 7 days and points to the import.
    const live = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${created.ingestKey}` }, body: JSON.stringify(events) });
    expect(live.status).toBe(400);
    expect(JSON.stringify(await live.json())).toContain("/import");

    expect((await post(created.ingestKey, events)).status).toBe(403);
    const readKey = ((await (await admin("/v1/buckets/history/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    expect((await post(readKey, events)).status).toBe(403);
    const manageKey = ((await (await admin("/v1/buckets/history/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;

    const missingTs = await post(manageKey, [{ name: "signup" }]);
    expect(missingTs.status).toBe(400);
    expect(((await missingTs.json()) as { error: { details: { message: string }[] } }).error.details[0]!.message).toBe("ts is required when importing");
    const malformed = await fetch(`${base}/v1/buckets/history/import`, { method: "POST", headers: { authorization: `Bearer ${manageKey}` }, body: "not json" });
    expect(malformed.status).toBe(400);
    const importInspection = (await (await admin("/v1/buckets/history/inspect")).json()) as { rejections: { index: number; code: string }[] };
    expect(importInspection.rejections.slice(0, 2)).toEqual([
      expect.objectContaining({ index: -1, code: "invalid_json" }),
      expect.objectContaining({ index: 0, code: "missing_ts" }),
    ]);

    const res = await post(manageKey, { events });
    expect(res.status).toBe(200);
    // The 120-day-old events are past raw retention (90 days), so only the recent one is a raw event.
    expect(await res.json()).toEqual({ bucket: "history", accepted: 3, raw: 1, duplicates: 0 });

    const from = new Date(old - 3_600_000).toISOString();
    const to = new Date(old + 2 * 3_600_000).toISOString();
    const series = (await (await admin(`/v1/buckets/history/series?name=signup&interval=1h&from=${from}&to=${to}`)).json()) as {
      summary: { total: number; ok: number; fail: number };
    };
    expect(series.summary).toMatchObject({ total: 2, ok: 1, fail: 1 });
    const reasons = (await (await admin(`/v1/buckets/history/breakdown?name=signup&from=${from}&to=${to}`)).json()) as { rows: { key: string }[] };
    expect(reasons.rows.map((r) => r.key)).toEqual(["email_taken"]);

    // With daily counts kept a year, an event two years old is refused, and nothing is stored.
    expect((await admin("/v1/buckets/history/retention", { method: "PUT", body: JSON.stringify({ "1d": 365 }) })).status).toBe(200);
    const tooOld = await post(manageKey, [{ name: "late", ts: now - 730 * day }, { name: "late", ts: now - 10 * day }]);
    expect(tooOld.status).toBe(400);
    expect(((await tooOld.json()) as { error: { details: { index: number }[] } }).error.details.map((d) => d.index)).toEqual([0]);
    const names = (await (await admin(`/v1/buckets/history/names?from=${new Date(now - 800 * day).toISOString()}`)).json()) as { names: { name: string }[] };
    expect(names.names.map((n) => n.name)).toEqual(["signup"]);
  });

  it("rejects negative live counters and keeps historical negative increments on import", async () => {
    const created = (await (await admin("/v1/buckets/negative-counter", { method: "PUT" })).json()) as { ingestKey: string };
    const ts = Date.now() - 60_000;
    const send = (events: unknown[]) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${created.ingestKey}` }, body: JSON.stringify(events) });

    const rejected = await send([
      { name: "rows", type: "counter", value: 10, ts },
      { name: "rows", type: "counter", value: -30, ts: ts + 1 },
    ]);
    expect(rejected.status).toBe(400);
    const body = (await rejected.json()) as { error: { details: { index: number; message: string }[] } };
    expect(body.error.details).toHaveLength(1);
    expect(body.error.details[0]!.index).toBe(1);
    expect(body.error.details[0]!.message).toMatch(/value.*nonnegative.*gauge/i);
    const empty = (await (await admin("/v1/buckets/negative-counter/names?range=24h")).json()) as { names: unknown[] };
    expect(empty.names).toEqual([]);

    // Restoring historical rows keeps negative explicit-counter increments instead of clamping them.
    const imported = await admin("/v1/buckets/negative-counter/import", {
      method: "POST",
      body: JSON.stringify([
        { name: "rows", type: "counter", value: 10, ts },
        { name: "rows", type: "counter", value: -30, ts: ts + 1 },
      ]),
    });
    expect(imported.status).toBe(200);
    const series = (await (await admin("/v1/buckets/negative-counter/series?name=rows&interval=1h&range=24h")).json()) as {
      summary: { total: number; valueSum: number; valueAvg: number };
    };
    expect(series.summary).toMatchObject({ total: -20, valueSum: -20, valueAvg: -10 });
  });

  it("manages freshness monitors and reports their state with event names", async () => {
    const created = (await (await admin("/v1/buckets/monitored", { method: "PUT" })).json()) as { ingestKey: string };
    const readKey = ((await (await admin("/v1/buckets/monitored/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const manageKey = ((await (await admin("/v1/buckets/monitored/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;
    const asKey = (key: string, path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });

    expect((await asKey(readKey, "/v1/buckets/monitored/monitoring", { method: "PUT", body: JSON.stringify({ name: "pool_size", expectedInterval: "5m" }) })).status).toBe(403);
    expect((await asKey(manageKey, "/v1/buckets/monitored/monitoring", { method: "PUT", body: JSON.stringify({ name: "pool_size", expectedInterval: "soon" }) })).status).toBe(400);
    const put = await asKey(manageKey, "/v1/buckets/monitored/monitoring", { method: "PUT", body: JSON.stringify({ name: "pool_size", type: "gauge", expectedInterval: "5m", grace: "1m" }) });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ name: "pool_size", type: "gauge", expectedIntervalMs: 300_000, graceMs: 60_000, lastSeenAt: null, staleAt: null, state: "never_seen" });

    const before = (await (await asKey(readKey, "/v1/buckets/monitored/names")).json()) as { names: unknown[] };
    expect(before.names).toMatchObject([{ name: "pool_size", type: "gauge", total: 0, lastValue: null, state: "never_seen" }]);

    const bad = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${created.ingestKey}` }, body: JSON.stringify({ name: "pool_size", type: "gauge", value: 1, expectedInterval: "soon" }) });
    expect(bad.status).toBe(400);
    const sent = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${created.ingestKey}` }, body: JSON.stringify({ name: "pool_size", type: "gauge", value: 0, expectedInterval: "10m" }) });
    expect(sent.status).toBe(202);
    const names = (await (await asKey(readKey, "/v1/buckets/monitored/names")).json()) as { names: Record<string, unknown>[] };
    expect(names.names[0]).toMatchObject({ name: "pool_size", type: "gauge", lastValue: 0, state: "fresh", expectedIntervalMs: 300_000, graceMs: 60_000 });
    expect(Date.parse(String(names.names[0]!.lastSeenAt))).not.toBeNaN();
    expect(Date.parse(String(names.names[0]!.staleAt))).toBe(Date.parse(String(names.names[0]!.lastSeenAt)) + 360_000);
    const series = (await (await asKey(readKey, "/v1/buckets/monitored/series?name=pool_size")).json()) as Record<string, unknown>;
    expect(series).toMatchObject({ state: "fresh", expectedIntervalMs: 300_000, graceMs: 60_000 });

    const beforeImport = String(names.names[0]!.lastSeenAt);
    const imported = await asKey(manageKey, "/v1/buckets/monitored/import", {
      method: "POST",
      body: JSON.stringify({ events: [{ name: "pool_size", type: "gauge", value: 99, ts: Date.now() - 60_000 }] }),
    });
    expect(imported.status).toBe(200);
    const afterImport = (await (await asKey(readKey, "/v1/buckets/monitored/names")).json()) as { names: Record<string, unknown>[] };
    expect(afterImport.names[0]).toMatchObject({ lastSeenAt: beforeImport, lastValue: 0, state: "fresh" });

    const list = (await (await asKey(readKey, "/v1/buckets/monitored/monitoring")).json()) as { monitors: unknown[] };
    expect(list.monitors).toMatchObject([{ name: "pool_size", type: "gauge", state: "fresh" }]);
    expect((await asKey(readKey, "/v1/buckets/monitored/monitoring", { method: "DELETE", body: JSON.stringify({ name: "pool_size" }) })).status).toBe(403);
    expect((await asKey(manageKey, "/v1/buckets/monitored/monitoring?name=pool_size", { method: "DELETE" })).status).toBe(200);
    const cleared = (await (await asKey(readKey, "/v1/buckets/monitored/names")).json()) as { names: Record<string, unknown>[] };
    expect(cleared.names[0]).toMatchObject({ state: "unmonitored", expectedIntervalMs: null, staleAt: null, lastSeenAt: beforeImport });
  });

  it("ingests SDK increments, heartbeats, outcomes and ordinary measurements", async () => {
    const created = (await (await admin("/v1/buckets/instrumented", { method: "PUT" })).json()) as { ingestKey: string };
    const now = Date.now();
    const beats = [now - 3 * 60_000, now - 2 * 60_000, now - 60_000];
    const batches: { events: unknown[] }[] = [];
    const recordingFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      batches.push(JSON.parse(String(init?.body)) as { events: unknown[] });
      return fetch(input, init);
    };
    const counter = createClient({
      endpoint: base,
      key: created.ingestKey,
      flushAt: 4,
      flushIntervalMs: 0,
      fetch: recordingFetch as typeof fetch,
    });

    for (const ts of beats) counter.heartbeat("whois_worker", { expectedInterval: "5m", ts });
    counter.heartbeat("overdue_worker", { expectedInterval: "10s", ts: now - 120_000 });
    await counter.flush();
    counter.increment("whois_inserted", 618);
    counter.increment("single_inserted");
    counter.result("whois_job", false, { reason: "timeout" });
    counter.result("whois_job", true);
    await counter.flush();
    counter.gauge("queue_depth", 12);
    counter.track("scroll_depth", { value: 850, idempotencyKey: "scroll-1" });
    await counter.shutdown();

    // Explicit flushes send each batch, and shutdown sends the remaining queued events.
    expect(batches.map((b) => b.events.length)).toEqual([4, 4, 2]);
    const names = (await (await admin("/v1/buckets/instrumented/names?range=24h")).json()) as {
      names: { name: string; type: string; total: number; ok: number; fail: number; lastSeenAt: string; staleAt: string | null; state: string; expectedIntervalMs: number | null; graceMs: number | null; lastValue: number | null }[];
    };
    const byName = new Map(names.names.map((n) => [n.name, n]));

    const worker = byName.get("whois_worker")!;
    expect(worker).toMatchObject({ type: "counter", total: 3, expectedIntervalMs: 300_000, graceMs: 0, state: "fresh" });
    expect(worker.lastSeenAt).toBe(new Date(beats[2]!).toISOString());
    expect(worker.staleAt).toBe(new Date(beats[2]! + 300_000).toISOString());
    const overdue = byName.get("overdue_worker")!;
    expect(overdue).toMatchObject({ type: "counter", total: 1, expectedIntervalMs: 10_000, graceMs: 0, state: "stale" });
    expect(overdue.lastSeenAt).toBe(new Date(now - 120_000).toISOString());
    expect(overdue.staleAt).toBe(new Date(now - 110_000).toISOString());
    // The latest activity is exposed through overview too, for the dashboard row.
    const overview = (await (await admin("/v1/buckets/instrumented/overview?range=24h&interval=15m")).json()) as {
      names: { name: string; lastSeenAt: string; state: string }[];
    };
    expect(overview.names.find((n) => n.name === "whois_worker")).toMatchObject({
      lastSeenAt: new Date(beats[2]!).toISOString(),
      state: "fresh",
    });

    // Repeating the same heartbeat configuration keeps a manager's manual setting and advances only activity.
    expect((await admin("/v1/buckets/instrumented/monitoring?name=whois_worker", { method: "PUT", body: JSON.stringify({ expectedInterval: "10m" }) })).status).toBe(200);
    const later = beats[2]! + 2_000;
    const again = createClient({ endpoint: base, key: created.ingestKey, flushIntervalMs: 0 });
    again.heartbeat("whois_worker", { expectedInterval: "5m", ts: later });
    again.heartbeat("whois_worker", { expectedInterval: "5m", ts: later + 1_000 });
    await again.shutdown();
    const managed = ((await (await admin("/v1/buckets/instrumented/names?range=24h")).json()) as {
      names: { name: string; total: number; expectedIntervalMs: number | null; graceMs: number | null; lastSeenAt: string; staleAt: string | null; state: string }[];
    }).names.find((n) => n.name === "whois_worker")!;
    expect(managed).toMatchObject({
      total: 5,
      expectedIntervalMs: 600_000,
      graceMs: 0,
      lastSeenAt: new Date(later + 1_000).toISOString(),
      staleAt: new Date(later + 1_000 + 600_000).toISOString(),
      state: "fresh",
    });

    const inserted = (await (await admin("/v1/buckets/instrumented/series?name=whois_inserted&interval=1h&range=24h")).json()) as {
      summary: { total: number; valueSum: number; valueAvg: number | null };
    };
    expect(inserted.summary).toMatchObject({ total: 618, valueSum: 618, valueAvg: 618 });
    const single = (await (await admin("/v1/buckets/instrumented/series?name=single_inserted&interval=1h&range=24h")).json()) as {
      summary: { total: number };
    };
    expect(single.summary.total).toBe(1);

    const job = (await (await admin("/v1/buckets/instrumented/series?name=whois_job&interval=1h&range=24h")).json()) as {
      summary: { total: number; ok: number; fail: number; successRate: number | null };
    };
    expect(job.summary).toMatchObject({ total: 2, ok: 1, fail: 1, successRate: 0.5 });
    const reasons = (await (await admin("/v1/buckets/instrumented/breakdown?name=whois_job")).json()) as { rows: { key: string; total: number }[] };
    expect(reasons.rows).toEqual([{ key: "timeout", total: 1, ok: 0, fail: 0, successRate: null }]);

    const gauge = (await (await admin("/v1/buckets/instrumented/series?name=queue_depth&interval=1h&range=24h")).json()) as {
      type: string;
      summary: { total: number; lastValue: number | null };
    };
    expect(gauge).toMatchObject({ type: "gauge", summary: { total: 1, lastValue: 12 } });
    // A duration on an ordinary track event is a sample value: one event, not 850.
    const scroll = (await (await admin("/v1/buckets/instrumented/series?name=scroll_depth&interval=1h&range=24h")).json()) as {
      summary: { total: number; valueSum: number; valueCount: number; valueAvg: number | null };
    };
    expect(scroll.summary).toMatchObject({ total: 1, valueSum: 850, valueCount: 1, valueAvg: 850 });
  });

  it("manages alert rules with scoped access, previews them and keeps readers read-only", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/alerted", { method: "PUT" })).json()) as { ingestKey: string };
    const readKey = ((await (await admin("/v1/buckets/alerted/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const manageKey = ((await (await admin("/v1/buckets/alerted/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;
    const asKey = (key: string, path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });
    const call = (key: string, path: string, method: string, body?: unknown) =>
      asKey(key, path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

    expect(await call(readKey, "/v1/buckets/alerted/alerts", "GET").then(async (r) => [r.status, (await r.json()).alerts])).toEqual([200, []]);
    expect(await call(readKey, "/v1/buckets/alerted/alerts", "POST", { label: "Nope", name: "heartbeat", condition: "noData", window: "15m" }).then((r) => r.status)).toBe(403);
    expect(await call(readKey, "/v1/buckets/alerted/alerts/preview", "POST", { label: "Nope", name: "heartbeat", condition: "noData", window: "15m" }).then((r) => r.status)).toBe(403);

    const bad = await call(manageKey, "/v1/buckets/alerted/alerts", "POST", { label: "Bad", name: "heartbeat", condition: "noData", window: "0m" });
    expect([bad.status, (await bad.json()).error.code]).toEqual([400, "invalid_alert"]);

    const created = await call(manageKey, "/v1/buckets/alerted/alerts", "POST", { label: "Silent worker", name: "heartbeat", condition: "noData", window: "15m" });
    expect(created.status).toBe(201);
    const rule = (await created.json()) as Record<string, unknown>;
    expect(rule).toMatchObject({ id: expect.stringMatching(/^al_/), label: "Silent worker", metric: "total", threshold: null, windowMs: 900_000, minSamples: 0, consecutiveViolations: 1, cooldownMs: 0, where: {}, status: "all", destinationIds: [], paused: false, state: "healthy" });
    const id = rule.id as string;

    // Destinations are manager-only, even for their redacted status. Secrets never come back.
    expect(await call(readKey, "/v1/buckets/alerted/alerts/destinations", "GET").then((r) => r.status)).toBe(403);
    expect(await call(readKey, "/v1/buckets/alerted/alerts/destinations", "POST", { kind: "webhook", label: "Denied", url: "https://hooks.example.com/denied", secret: "denied-secret" }).then((r) => r.status)).toBe(403);
    const blocked = await call(manageKey, "/v1/buckets/alerted/alerts/destinations", "POST", { kind: "webhook", label: "Local", url: "https://127.0.0.1/hook", secret: "12345678" });
    expect([blocked.status, (await blocked.json()).error.code]).toEqual([400, "invalid_destination"]);
    const destinationRes = await call(manageKey, "/v1/buckets/alerted/alerts/destinations", "POST", { kind: "webhook", label: "Operations", url: "https://hooks.example.com/opencounter?tenant=a", secret: "webhook-secret" });
    expect(destinationRes.status).toBe(201);
    const destination = (await destinationRes.json()) as Record<string, unknown>;
    expect(destination).toMatchObject({ id: expect.stringMatching(/^ad_/), kind: "webhook", target: "https://hooks.example.com/…", status: "never_used" });
    expect(JSON.stringify(destination)).not.toContain("webhook-secret");
    expect(JSON.stringify(destination)).not.toContain("tenant=a");
    const destinationId = destination.id as string;
    expect(await call(readKey, `/v1/buckets/alerted/alerts/destinations/${destinationId}/test`, "POST").then((r) => r.status)).toBe(403);
    expect(await call(readKey, "/v1/buckets/alerted/alerts/destinations", "GET").then((r) => r.status)).toBe(403);
    expect(await call(manageKey, "/v1/buckets/alerted/alerts/destinations/ad_missing/test", "POST").then((r) => r.status)).toBe(404);

    // The reserved .invalid name never resolves, so these tests fail without reaching anyone, but they count.
    const unreachable = (await (await call(manageKey, "/v1/buckets/alerted/alerts/destinations", "POST", { kind: "webhook", label: "Nowhere", url: "https://hooks.opencounter.invalid/", secret: "webhook-secret" })).json()) as { id: string };
    const sendTest = () => call(manageKey, `/v1/buckets/alerted/alerts/destinations/${unreachable.id}/test`, "POST");
    expect((await Promise.all(Array.from({ length: 10 }, sendTest))).map((r) => r.status)).toEqual(Array(10).fill(200));
    const limited = await sendTest();
    expect([limited.status, (await limited.json()).error.code]).toEqual([429, "rate_limited"]);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await call(manageKey, `/v1/buckets/alerted/alerts/destinations/${unreachable.id}`, "DELETE").then((r) => r.status)).toBe(200);

    const withDestination = await call(manageKey, `/v1/buckets/alerted/alerts/${id}`, "PATCH", { destinationIds: [destinationId] });
    expect(withDestination.status).toBe(200);
    expect(await withDestination.json()).toMatchObject({ destinationIds: [destinationId] });
    const badSelection = await call(manageKey, `/v1/buckets/alerted/alerts/${id}`, "PATCH", { destinationIds: ["ad_missing"] });
    expect([badSelection.status, (await badSelection.json()).error.code]).toEqual([400, "invalid_alert"]);

    const preview = await call(manageKey, "/v1/buckets/alerted/alerts/preview", "POST", { label: "Low ready IPs", name: "ready_ips", condition: "below", metric: "lastValue", threshold: 10, window: "5m" });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ bucket: "alerted", rule: { label: "Low ready IPs", metric: "lastValue" }, evaluation: { outcome: "unavailable" } });

    const paused = await call(manageKey, `/v1/buckets/alerted/alerts/${id}/pause`, "POST");
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ id, paused: true });
    expect(await call(manageKey, `/v1/buckets/alerted/alerts/${id}/resume`, "POST").then(async (r) => (await r.json()).paused)).toBe(false);
    const patched = await call(manageKey, `/v1/buckets/alerted/alerts/${id}`, "PATCH", { label: "Silent workers", window: "20m", cooldown: "5m" });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ id, label: "Silent workers", windowMs: 1_200_000, cooldownMs: 300_000 });

    const listed = (await call(readKey, "/v1/buckets/alerted/alerts", "GET").then((r) => r.json())) as { alerts: Record<string, unknown>[] };
    expect(listed.alerts).toHaveLength(1);
    expect(listed.alerts[0]).toMatchObject({ id, state: "healthy", paused: false });
    expect(Object.keys(listed.alerts[0]!).sort()).toEqual(expect.arrayContaining(["id", "label", "name", "condition", "state", "lastEvaluatedAt", "nextEvaluationAt"]));

    expect(await call(readKey, "/v1/buckets/alerted/alerts/transitions", "GET").then(async (r) => [r.status, (await r.json()).transitions])).toEqual([200, []]);
    expect(await call(readKey, "/v1/buckets/alerted/alerts/incidents", "GET").then(async (r) => [r.status, (await r.json()).incidents])).toEqual([200, []]);
    expect(await call(readKey, "/v1/buckets/alerted/alerts/transitions?kind=bogus", "GET").then((r) => r.status)).toBe(400);
    expect(await call(readKey, "/v1/buckets/alerted/alerts/incidents?status=bogus", "GET").then((r) => r.status)).toBe(400);

    // An event can be ingested normally and the rule's state stays readable; no delivery is required.
    expect(await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify({ name: "heartbeat" }) }).then((r) => r.status)).toBe(202);
    expect(await call(readKey, `/v1/buckets/alerted/alerts/${id}`, "PATCH", { paused: true }).then((r) => r.status)).toBe(403);

    const destinations = (await call(manageKey, "/v1/buckets/alerted/alerts/destinations", "GET").then((r) => r.json())) as { destinations: Record<string, unknown>[] };
    expect(destinations.destinations).toHaveLength(1);
    expect(destinations.destinations[0]).toMatchObject({ id: destinationId, target: "https://hooks.example.com/…" });
    expect(JSON.stringify(destinations)).not.toContain("webhook-secret");
    expect(await call(manageKey, `/v1/buckets/alerted/alerts/destinations/${destinationId}`, "DELETE").then((r) => r.status)).toBe(200);
    expect((await call(readKey, "/v1/buckets/alerted/alerts", "GET").then((r) => r.json())).alerts[0].destinationIds).toEqual([]);

    expect(await call(manageKey, `/v1/buckets/alerted/alerts/${id}`, "DELETE").then((r) => r.status)).toBe(200);
    const gone = await call(manageKey, `/v1/buckets/alerted/alerts/${id}`, "PATCH", { label: "Gone" });
    expect([gone.status, (await gone.json()).error.code]).toEqual([404, "alert_not_found"]);
    expect(await call(manageKey, `/v1/buckets/alerted/alerts/${id}`, "DELETE").then((r) => r.status)).toBe(404);
  });

  it("validates Slack and email destinations while keeping configuration manager-only and redacted", async () => {
    expect(await admin("/v1/buckets/alertchannels", { method: "PUT" }).then((r) => r.status)).toBe(201);
    const readKey = ((await (await admin("/v1/buckets/alertchannels/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const manageKey = ((await (await admin("/v1/buckets/alertchannels/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;
    const call = (key: string, path: string, method: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const slackUrl = "https://hooks.slack.com/services/T01234567/B01234567/slackSecretToken";
    expect(await call(readKey, "/v1/buckets/alertchannels/alerts/destinations", "POST", { kind: "slack", label: "Denied", url: slackUrl }).then((r) => r.status)).toBe(403);
    const wrongHost = await call(manageKey, "/v1/buckets/alertchannels/alerts/destinations", "POST", { kind: "slack", label: "Wrong host", url: "https://example.com/services/T01234567/B01234567/slackSecretToken" });
    expect([wrongHost.status, (await wrongHost.json()).error.code]).toEqual([400, "invalid_destination"]);

    const slackRes = await call(manageKey, "/v1/buckets/alertchannels/alerts/destinations", "POST", { kind: "slack", label: "Slack operations", url: slackUrl });
    expect(slackRes.status).toBe(201);
    const slack = (await slackRes.json()) as Record<string, unknown>;
    expect(slack).toMatchObject({ kind: "slack", target: "https://hooks.slack.com/", status: "never_used" });
    expect(JSON.stringify(slack)).not.toContain("slackSecretToken");

    const injected = await call(manageKey, "/v1/buckets/alertchannels/alerts/destinations", "POST", { kind: "email", label: "Injected", email: "ops@example.com\r\nBcc: attacker@example.com" });
    expect([injected.status, (await injected.json()).error.code]).toEqual([400, "invalid_destination"]);

    // The default deployment has no email provider. The list reports only the boolean, and a new
    // email destination is refused with the same sanitized code delivery would report.
    const listed = (await call(manageKey, "/v1/buckets/alertchannels/alerts/destinations", "GET").then((r) => r.json())) as { destinations: Record<string, unknown>[]; emailAvailable: boolean };
    expect(listed.emailAvailable).toBe(false);
    const emailRes = await call(manageKey, "/v1/buckets/alertchannels/alerts/destinations", "POST", { kind: "email", label: "Email operations", email: "ops@example.com" });
    expect(emailRes.status).toBe(503);
    const emailError = await emailRes.json();
    expect(emailError).toMatchObject({
      error: {
        code: "email_not_configured",
        message: "Email alert destinations need the EMAIL binding and a valid ALERTS_EMAIL_FROM sender address",
      },
    });
    expect(JSON.stringify(emailError)).not.toContain("ops@example.com");
    expect(await call(readKey, "/v1/buckets/alertchannels/alerts/destinations", "GET").then((r) => r.status)).toBe(403);

    expect(await call(manageKey, `/v1/buckets/alertchannels/alerts/destinations/${slack.id}`, "DELETE").then((r) => r.status)).toBe(200);
  });

  it("deduplicates retried event submissions by idempotencyKey", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/idem", { method: "PUT" })).json()) as { ingestKey: string };
    const send = (body: unknown, key = ingestKey) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
    type Summary = { total: number; valueSum: number };
    const summary = async (name: string, bucket = "idem") =>
      ((await (await admin(`/v1/buckets/${bucket}/series?name=${name}&interval=1h&range=24h`)).json()) as { summary: Summary }).summary;

    // Concurrent identical requests collapse to one increment of 618.
    const job = { name: "increment", value: 618, idempotencyKey: "job-1" };
    const concurrent = await Promise.all([send(job), send(job), send(job)]);
    expect(concurrent.map((r) => r.status)).toEqual([202, 202, 202]);
    const bodies = (await Promise.all(concurrent.map((r) => r.json()))) as { accepted: number; duplicates: number }[];
    expect(bodies.reduce((n, b) => n + b.accepted, 0)).toBe(1);
    expect(bodies.reduce((n, b) => n + b.duplicates, 0)).toBe(2);
    expect(await summary("increment")).toMatchObject({ total: 1, valueSum: 618 });

    // The two collapsed retries are valid input that contributes nothing: diagnostics say so, by batch index.
    const idemInspect = (await (await admin("/v1/buckets/idem/inspect")).json()) as { rejections: { index: number; code: string }[] };
    const deduped = idemInspect.rejections.filter((r) => r.code === "deduplicated");
    expect(deduped).toHaveLength(2);
    expect(deduped.map((r) => r.index)).toEqual([0, 0]);

    expect((await send({ ...job, type: "counter" })).status).toBe(400);
    // Mixed new, duplicate and unkeyed events are reported separately.
    const mixed = await send({
      events: [
        job,
        { name: "increment", value: 618, idempotencyKey: "job-2" },
        { name: "increment", value: 618, idempotencyKey: "job-2" },
        { name: "unkeyed", value: 1 },
      ],
    });
    expect(mixed.status).toBe(202);
    expect(await mixed.json()).toEqual({ accepted: 2, duplicates: 2 });
    expect(await summary("increment")).toMatchObject({ total: 2, valueSum: 1236 });
    expect(await summary("unkeyed")).toMatchObject({ total: 1 });

    // A conflicting payload rejects the whole batch with an indexed validation error and stores nothing.
    const conflict = await send({
      events: [
        { name: "fresh", idempotencyKey: "fresh-1" },
        { name: "increment", value: 999, idempotencyKey: "job-1" },
      ],
    });
    expect(conflict.status).toBe(400);
    expect(await conflict.json()).toMatchObject({
      error: { code: "invalid_events", details: [{ index: 1, message: expect.stringContaining("idempotencyKey") }] },
    });
    expect((await summary("fresh")).total).toBe(0);
    expect(await summary("increment")).toMatchObject({ total: 2, valueSum: 1236 });

    // Explicit time formats normalize, while server-assigned timestamps do not break retries.
    const at = Date.now() - 60_000;
    expect(await (await send({ name: "normalized", ts: new Date(at).toISOString(), idempotencyKey: "ts-1" })).json()).toMatchObject({
      accepted: 1,
      duplicates: 0,
    });
    expect(await (await send({ name: "normalized", ts: at, idempotencyKey: "ts-1" })).json()).toMatchObject({
      accepted: 0,
      duplicates: 1,
    });
    expect((await (await send({ name: "server-ts", idempotencyKey: "server-1" })).json())).toMatchObject({ accepted: 1 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await (await send({ name: "server-ts", idempotencyKey: "server-1" })).json())).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(await summary("server-ts")).toMatchObject({ total: 1 });

    // No duplicate raw events were kept.
    const raw = (await (await admin("/v1/buckets/idem/events?name=increment&limit=50")).json()) as { events: { value: number }[] };
    expect(raw.events.map((e) => e.value)).toEqual([618, 618]);

    // Another bucket, and a recreated version of this one, start their own key scope.
    const other = (await (await admin("/v1/buckets/idem-other", { method: "PUT" })).json()) as { ingestKey: string };
    expect(await (await send(job, other.ingestKey)).json()).toMatchObject({ accepted: 1, duplicates: 0 });
    expect(await summary("increment", "idem-other")).toMatchObject({ total: 1, valueSum: 618 });
    expect((await admin("/v1/buckets/idem", { method: "DELETE" })).status).toBe(200);
    const recreated = (await (await admin("/v1/buckets/idem", { method: "PUT" })).json()) as { ingestKey: string };
    expect(await (await send(job, recreated.ingestKey)).json()).toMatchObject({ accepted: 1, duplicates: 0 });
    expect(await summary("increment")).toMatchObject({ total: 1, valueSum: 618 });

    // Imports share the same key semantics: retries collapse, conflicts reject the batch.
    await admin("/v1/buckets/idem-import", { method: "PUT" });
    const importEvents = (body: unknown) =>
      admin("/v1/buckets/idem-import/import", { method: "POST", body: JSON.stringify(body) });
    const importedTs = new Date(Date.now() - 3_600_000).toISOString();
    const imported = await importEvents([{ name: "history", ts: importedTs, idempotencyKey: "import-1" }]);
    expect(imported.status).toBe(200);
    expect(await imported.json()).toEqual({ bucket: "idem-import", accepted: 1, raw: 1, duplicates: 0 });
    const importRetry = await importEvents([
      { name: "history", ts: importedTs, idempotencyKey: "import-1" },
      { name: "history", ts: importedTs, idempotencyKey: "import-1" },
    ]);
    expect(await importRetry.json()).toEqual({ bucket: "idem-import", accepted: 0, raw: 0, duplicates: 2 });
    const importConflict = await importEvents([
      { name: "history", ts: importedTs, value: 5, idempotencyKey: "import-1" },
    ]);
    expect(importConflict.status).toBe(400);
    expect(await importConflict.json()).toMatchObject({
      error: { code: "invalid_events", details: [{ index: 0, message: expect.stringContaining("idempotencyKey") }] },
    });
    expect(await summary("history", "idem-import")).toMatchObject({ total: 1 });
  });

  it("deduplicates a browser page view retried from another network without dropping new events", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/idem-pv", { method: "PUT" })).json()) as { ingestKey: string };
    const send = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}`, ...headers }, body: JSON.stringify(body) });
    const summary = async (name: string) =>
      ((await (await admin(`/v1/buckets/idem-pv/series?name=${name}&interval=1h&range=24h`)).json()) as { summary: { total: number } }).summary;
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    const chrome =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    const pageview = {
      name: "$pv",
      idempotencyKey: "pv-network-retry",
      web: { url: "https://shop.example/pricing", language: "en-CA", viewportWidth: 1366 },
    };
    const firstNetwork = {
      origin: "https://shop.example",
      "user-agent": iphone,
      "cf-ipcountry": "DE",
      "cf-region-code": "BE",
    };
    const otherNetwork = {
      origin: "https://shop.example",
      "user-agent": chrome,
      "cf-ipcountry": "FR",
      "cf-region-code": "IDF",
    };

    const first = await send([pageview], firstNetwork);
    expect([first.status, await first.json()]).toEqual([202, { accepted: 1, duplicates: 0 }]);
    const retry = await send({ events: [pageview, { name: "after_retry", idempotencyKey: "after-retry" }] }, otherNetwork);
    expect([retry.status, await retry.json()]).toEqual([202, { accepted: 1, duplicates: 1 }]);
    expect(await summary("$pv")).toMatchObject({ total: 1 });
    expect(await summary("after_retry")).toMatchObject({ total: 1 });

    // Audience and geography explicitly sent by a server remain sender content under the key.
    const serverPage = {
      name: "$pv",
      ip: "203.0.113.7",
      idempotencyKey: "explicit-country",
      web: { url: "https://shop.example/pricing", userAgent: iphone, country: "DE", region: "BE" },
    };
    expect((await send([serverPage])).status).toBe(202);
    const conflict = await send({
      events: [
        { ...serverPage, web: { ...serverPage.web, country: "FR" } },
        { name: "conflict_companion" },
      ],
    });
    expect(conflict.status).toBe(400);
    expect(await conflict.json()).toMatchObject({
      error: { code: "invalid_events", details: [{ index: 0, message: expect.stringContaining("idempotencyKey") }] },
    });
    expect(await summary("conflict_companion")).toMatchObject({ total: 0 });
  });

  it("uses value as the increment for explicitly typed counters", async () => {
    const created = (await (await admin("/v1/buckets/explicit-counter", { method: "PUT" })).json()) as { ingestKey: string };
    const ts = Date.now() - 60_000;
    const send = (events: unknown[]) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${created.ingestKey}` }, body: JSON.stringify(events) });

    expect((await send([{ name: "jobs", type: "counter", value: 738, ts }, { name: "jobs", type: "counter", value: 0, ts: ts + 1 }, { name: "jobs", type: "counter", ts: ts + 2 }, { name: "jobs_exact", type: "counter", value: 738, ts }, { name: "latency", value: 100, ts }])).status).toBe(202);
    expect((await send([{ name: "jobs", type: "counter", value: 616, ts: ts + 1000 }, { name: "jobs_exact", type: "counter", value: 616, ts: ts + 1000 }, { name: "latency", value: 200, ts: ts + 1000 }])).status).toBe(202);

    for (const interval of ["1h", "1d"]) {
      const series = (await (await admin(`/v1/buckets/explicit-counter/series?name=jobs&range=24h&interval=${interval}`)).json()) as {
        summary: { total: number; valueSum: number; valueCount: number };
      };
      expect(series.summary).toMatchObject({ total: 1355, valueSum: 1354, valueCount: 3 });
    }
    // The reported regression, isolated from the zero and omitted-value cases: 738 + 616.
    const exact = (await (await admin("/v1/buckets/explicit-counter/series?name=jobs_exact&range=24h&interval=1h")).json()) as { summary: { total: number } };
    expect(exact.summary.total).toBe(1354);
    const names = (await (await admin("/v1/buckets/explicit-counter/names?range=24h")).json()) as { names: { name: string; total: number }[] };
    expect(names.names.find((n) => n.name === "jobs")).toMatchObject({ total: 1355 });
    expect(names.names.find((n) => n.name === "jobs_exact")).toMatchObject({ total: 1354 });

    // An untyped value is still a measurement: two latency events count as two, however large their values are.
    const latency = (await (await admin("/v1/buckets/explicit-counter/series?name=latency&range=24h&interval=1h")).json()) as {
      summary: { total: number; valueSum: number; valueAvg: number };
    };
    expect(latency.summary).toMatchObject({ total: 2, valueSum: 300, valueAvg: 150 });
  });

  it("marks mixed explicit counters and untyped values in API, overview and MCP metadata", async () => {
    const created = (await (await admin("/v1/buckets/mixed-events", { method: "PUT" })).json()) as { ingestKey: string };
    const now = Date.now();
    const send = (events: unknown[]) =>
      fetch(`${base}/v1/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${created.ingestKey}` },
        body: JSON.stringify(events),
      });
    expect(
      (
        await send([
          { name: "rows", type: "counter", value: 618, ts: now - 60_000 },
          { name: "plain_rows", type: "counter", value: 5, ts: now - 59_000 },
          { name: "plain_rows", ts: now - 58_000 },
        ])
      ).status,
    ).toBe(202);
    expect(
      (
        await send([
          { name: "rows", value: 250, ts: now - 55_000 },
          { name: "measurements", value: 2, ts: now - 54_000 },
        ])
      ).status,
    ).toBe(202);

    type NameRow = { name: string; type: string; total: number; valueSum: number; mixed: boolean; kinds: string[] };
    const names = (await (await admin("/v1/buckets/mixed-events/names?range=24h")).json()) as { names: NameRow[] };
    expect(names.names.find((n) => n.name === "rows")).toMatchObject({
      name: "rows",
      type: "counter",
      total: 619,
      valueSum: 868,
      mixed: true,
      kinds: ["explicit_counter", "untyped_value"],
    });
    expect(names.names.find((n) => n.name === "plain_rows")).toMatchObject({
      total: 6,
      mixed: false,
      kinds: ["explicit_counter", "untyped"],
    });
    expect(names.names.find((n) => n.name === "measurements")).toMatchObject({ total: 1, mixed: false });

    const series = (await (await admin("/v1/buckets/mixed-events/series?name=rows&range=24h&interval=1h")).json()) as {
      type: string;
      mixed: boolean;
      kinds: string[];
      summary: { total: number; valueSum: number };
    };
    expect(series).toMatchObject({
      type: "counter",
      mixed: true,
      kinds: ["explicit_counter", "untyped_value"],
      summary: { total: 619, valueSum: 868 },
    });
    const plainSeries = (await (await admin("/v1/buckets/mixed-events/series?name=plain_rows&range=24h&interval=1h")).json()) as {
      mixed: boolean;
    };
    expect(plainSeries.mixed).toBe(false);

    const overview = (await (await admin("/v1/buckets/mixed-events/overview?range=24h&interval=1h")).json()) as { names: NameRow[] };
    expect(overview.names.find((n) => n.name === "rows")!.mixed).toBe(true);
    expect(overview.names.find((n) => n.name === "plain_rows")!.mixed).toBe(false);

    const readKey = ((await (await admin("/v1/buckets/mixed-events/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const mcp = (await (
      await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${readKey}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_events", arguments: { bucket: "mixed-events", range: "24h" } },
        }),
      })
    ).json()) as { result: { structuredContent: { names: NameRow[] } } };
    expect(mcp.result.structuredContent.names.find((n) => n.name === "rows")!.mixed).toBe(true);
    expect(mcp.result.structuredContent.names.find((n) => n.name === "plain_rows")!.mixed).toBe(false);

    // Deleting the name clears its recorded kinds so a fresh use starts unmixed.
    expect((await admin("/v1/buckets/mixed-events/events?name=rows", { method: "DELETE" })).status).toBe(200);
    expect((await send([{ name: "rows", type: "counter", value: 4, ts: now - 50_000 }])).status).toBe(202);
    const fresh = (await (await admin("/v1/buckets/mixed-events/names?range=24h")).json()) as { names: NameRow[] };
    expect(fresh.names.find((n) => n.name === "rows")).toMatchObject({ total: 4, valueSum: 4, mixed: false });
  });

  it("exposes optional submission counts and extrema on bucket and project series", async () => {
    const a = (await (await admin("/v1/buckets/inc-a", { method: "PUT", body: JSON.stringify({ project: "inc-proj" }) })).json()) as { ingestKey: string };
    const b = (await (await admin("/v1/buckets/inc-b", { method: "PUT", body: JSON.stringify({ project: "inc-proj" }) })).json()) as { ingestKey: string };
    const now = Date.now();
    // Both events of each bucket share one past hourly slot, away from any boundary the test could straddle.
    const slot = Math.floor(now / 3_600_000) * 3_600_000 - 3_600_000;
    const send = (key: string, events: unknown[]) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(events) });
    expect((await send(a.ingestKey, [
      { name: "whois_inc", type: "counter", value: 738, ts: slot + 1000 },
      { name: "whois_inc", type: "counter", value: 616, ts: slot + 2000 },
    ])).status).toBe(202);
    expect((await send(b.ingestKey, [
      { name: "whois_inc", type: "counter", value: 0, ts: slot + 1000 },
      { name: "whois_inc", type: "counter", ts: slot + 2000 },
    ])).status).toBe(202);

    type Summary = {
      total: number;
      valueSum: number;
      valueCount: number;
      valueAvg: number | null;
      submissionCount?: number | null;
      valueMin?: number | null;
      valueMax?: number | null;
      coverage?: string;
    };
    type Series = { summary: Summary; points: Summary[]; byBucket?: { bucket: string; summary: Summary }[] };
    const include = "include=submissionCount,valueMin,valueMax,valueAvg";
    const one = (await (await admin(`/v1/buckets/inc-a/series?name=whois_inc&interval=1h&range=24h&${include}`)).json()) as Series;
    expect(one.summary).toMatchObject({
      total: 1354,
      submissionCount: 2,
      valueCount: 2,
      valueMin: 616,
      valueMax: 738,
      valueAvg: 677,
    });
    expect(one.summary).not.toHaveProperty("coverage");
    expect(one.points.find((p) => p.total === 1354)).toMatchObject({ submissionCount: 2, valueMin: 616, valueMax: 738 });

    // Default responses stay unchanged; selecting one metric adds only that field.
    const plain = (await (await admin("/v1/buckets/inc-a/series?name=whois_inc&interval=1h&range=24h")).json()) as Series;
    expect(plain.summary).toMatchObject({ total: 1354, valueSum: 1354, valueCount: 2, valueAvg: 677 });
    const plainPoint = plain.points.find((p) => p.total === 1354)!;
    for (const key of ["submissionCount", "valueMin", "valueMax", "coverage"] as const) {
      expect(plain.summary).not.toHaveProperty(key);
      expect(plainPoint).not.toHaveProperty(key);
    }
    const minOnly = (await (await admin("/v1/buckets/inc-a/series?name=whois_inc&interval=1h&range=24h&include=valueMin")).json()) as Series;
    expect(minOnly.summary.valueMin).toBe(616);
    expect(minOnly.summary).not.toHaveProperty("submissionCount");
    expect(minOnly.summary).not.toHaveProperty("valueMax");

    for (const bad of ["nope", "submissionCount,nope", "submissionCount&include=nope", ""]) {
      const res = await admin(`/v1/buckets/inc-a/series?name=whois_inc&include=${bad}`);
      expect(res.status, bad).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_query");
    }
    expect((await admin("/v1/projects/inc-proj/series?name=whois_inc&include=nope")).status).toBe(400);

    // Projects merge submission counts and extrema across buckets, and by=bucket keeps each bucket's.
    const project = (await (await admin(`/v1/projects/inc-proj/series?name=whois_inc&interval=1h&range=24h&by=bucket&${include}`)).json()) as Series;
    expect(project.summary).toMatchObject({
      total: 1355,
      submissionCount: 4,
      valueCount: 3,
      valueMin: 0,
      valueMax: 738,
    });
    expect(project.summary.valueAvg).toBeCloseTo(1354 / 3);
    expect(project.points.find((p) => p.total === 1355)).toMatchObject({ submissionCount: 4, valueMin: 0, valueMax: 738 });
    expect(project.byBucket?.find((x) => x.bucket === "inc-a")?.summary).toMatchObject({
      total: 1354,
      submissionCount: 2,
      valueMin: 616,
      valueMax: 738,
    });
    expect(project.byBucket?.find((x) => x.bucket === "inc-b")?.summary).toMatchObject({
      total: 1,
      submissionCount: 2,
      valueCount: 1,
      valueMin: 0,
      valueMax: 0,
      valueAvg: 0,
    });
    const filtered = (await (await admin(`/v1/projects/inc-proj/series?name=whois_inc&interval=1h&range=24h&buckets=inc-a&${include}`)).json()) as Series;
    expect(filtered.summary).toMatchObject({ total: 1354, submissionCount: 2, valueMin: 616, valueMax: 738 });
    expect(filtered.byBucket).toBeUndefined();

    // Existing read permissions cover the optional fields too.
    const readKey = ((await (await admin("/v1/buckets/inc-a/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const readable = await fetch(`${base}/v1/buckets/inc-a/series?name=whois_inc&interval=1h&range=24h&${include}`, {
      headers: { authorization: `Bearer ${readKey}` },
    });
    expect(readable.status).toBe(200);
    expect(((await readable.json()) as Series).summary).toMatchObject({ submissionCount: 2, valueMin: 616, valueMax: 738 });
  });

  it("records optional series metrics for imports and late events", async () => {
    await admin("/v1/buckets/inc-import", { method: "PUT" });
    const now = Date.now();
    const old = now - 30 * 86_400_000;
    const importEvents = (events: unknown[]) =>
      admin("/v1/buckets/inc-import/import", { method: "POST", body: JSON.stringify(events) });
    expect((await importEvents([{ name: "imported", type: "counter", value: 738, ts: old }])).status).toBe(200);
    expect((await importEvents([{ name: "imported", type: "counter", value: 616, ts: old + 1000 }])).status).toBe(200);
    const from = new Date(old - 3_600_000).toISOString();
    const to = new Date(old + 2 * 3_600_000).toISOString();
    const imported = (await (await admin(
      `/v1/buckets/inc-import/series?name=imported&interval=1h&from=${from}&to=${to}&include=submissionCount,valueMin,valueMax,valueAvg`,
    )).json()) as { summary: Record<string, unknown> };
    expect(imported.summary).toMatchObject({
      total: 1354,
      submissionCount: 2,
      valueCount: 2,
      valueMin: 616,
      valueMax: 738,
      valueAvg: 677,
    });

    // A late live event merges into the existing counts.
    const created = (await (await admin("/v1/buckets/inc-import/rotate-key", { method: "POST" })).json()) as { ingestKey: string };
    const send = (events: unknown[]) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${created.ingestKey}` }, body: JSON.stringify(events) });
    expect((await send([{ name: "live_late", value: 738, ts: now - 120_000 }])).status).toBe(202);
    expect((await send([{ name: "live_late", value: 616, ts: now - 60_000 }])).status).toBe(202);
    const live = (await (await admin("/v1/buckets/inc-import/series?name=live_late&interval=1h&range=24h&include=submissionCount,valueMin,valueMax")).json()) as {
      summary: Record<string, unknown>;
    };
    expect(live.summary).toMatchObject({ total: 2, submissionCount: 2, valueCount: 2, valueMin: 616, valueMax: 738 });
  });

  it("serves the favicon as ICO and SVG", async () => {
    const ico = await fetch(`${base}/favicon.ico`);
    expect(ico.status).toBe(200);
    expect(ico.headers.get("content-type")).toBe("image/x-icon");
    const bytes = new Uint8Array(await ico.arrayBuffer());
    expect([...bytes.slice(0, 4)]).toEqual([0, 0, 1, 0]);
    expect(bytes[4]).toBe(3);
    const svg = await fetch(`${base}/favicon.svg`);
    expect(svg.headers.get("content-type")).toContain("image/svg+xml");
    expect(await svg.text()).toContain("<svg");
  });

  it("serves the share image and links it from the public pages", async () => {
    const og = await fetch(`${base}/og.png`);
    expect(og.status).toBe(200);
    expect(og.headers.get("content-type")).toBe("image/png");
    const bytes = new Uint8Array(await og.arrayBuffer());
    expect([...bytes.slice(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
    // The PNG header gives the size: 1200×630.
    const view = new DataView(bytes.buffer);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([1200, 630]);
    for (const page of ["/", "/docs"]) {
      const html = await (await fetch(`${base}${page}`)).text();
      expect(html).toMatch(new RegExp(`<meta property="og:image" content="${base}/og\\.png\\?v=[0-9a-f]{10}">`));
      expect(html).toContain(`<meta name="twitter:card" content="summary_large_image">`);
    }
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

    const props = (await (await admin("/v1/buckets/myapp/props?name=user_signed_up")).json()) as {
      source: string; rawFrom: string; keys: { key: string; total: number }[];
    };
    expect(props.source).toBe("raw");
    expect(props.keys.map((k) => k.key)).toContain("plan");
    expect(Date.parse(props.rawFrom)).not.toBeNaN();
    const pro = (await (await admin(`/v1/buckets/myapp/breakdown?name=user_signed_up&by=prop:plan&where=${encodeURIComponent('{"plan":"pro"}')}`)).json()) as {
      where: unknown; rows: { key: string }[];
    };
    expect(pro.where).toEqual({ plan: "pro" });
    expect(pro.rows.map((r) => r.key)).toEqual(["pro"]);
    for (const where of ["nope", "[1]", '{"bad key":1}', '{"a":{}}', '{"a":1,"b":1,"c":1,"d":1}']) {
      expect((await admin(`/v1/buckets/myapp/breakdown?name=user_signed_up&by=prop:plan&where=${encodeURIComponent(where)}`)).status, where).toBe(400);
    }
    expect((await admin(`/v1/buckets/myapp/breakdown?name=user_signed_up&where=${encodeURIComponent('{"plan":"pro"}')}`)).status).toBe(400);
    expect((await admin("/v1/buckets/myapp/props")).status).toBe(400);

    const recent = (await (await admin("/v1/buckets/myapp/events?limit=2")).json()) as { events: unknown[] };
    expect(recent.events).toHaveLength(2);

    const list = (await (await admin("/v1/buckets")).json()) as { buckets: { name: string }[] };
    expect(list.buckets.map((b) => b.name)).toContain("myapp");
    expect(list.buckets.find((b) => b.name === "myapp")).not.toHaveProperty("generation");
  });

  it("manages chosen-property rollups and serves exact breakdowns, stats and charts from them", async () => {
    const created = await admin("/v1/buckets/proproll", { method: "PUT" });
    expect(created.status).toBe(201);
    const { ingestKey } = (await created.json()) as { ingestKey: string };
    const readKey = ((await (await admin("/v1/buckets/proproll/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const manageKey = ((await (await admin("/v1/buckets/proproll/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;
    const as = (key: string) => (path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });
    const reader = as(readKey);
    const manager = as(manageKey);

    for (const body of [
      { name: "checkout", properties: ["plan"], extra: true },
      { name: "bad name", properties: ["plan"] },
      { name: "checkout", properties: "plan" },
      { name: "checkout", properties: ["plan", "plan"] },
      { name: "checkout", properties: ["bad key"] },
      { name: "checkout", properties: ["a", "b", "c", "d", "e", "f"] },
    ]) {
      expect((await manager("/v1/buckets/proproll/property-rollups", { method: "PUT", body: JSON.stringify(body) })).status, JSON.stringify(body)).toBe(400);
    }
    expect((await reader("/v1/buckets/proproll/property-rollups", { method: "PUT", body: JSON.stringify({ name: "checkout", properties: ["plan"] }) })).status).toBe(403);

    const configured = await manager("/v1/buckets/proproll/property-rollups", { method: "PUT", body: JSON.stringify({ name: "checkout", properties: ["plan"] }) });
    expect(configured.status).toBe(200);
    const settings = (await configured.json()) as {
      limits: { propertiesPerEvent: number; valuesPerProperty: number };
      events: { name: string; properties: { key: string; since: string }[] }[];
    };
    expect(settings.limits).toEqual({ propertiesPerEvent: 5, valuesPerProperty: 100 });
    expect(settings.events).toEqual([{ name: "checkout", properties: [{ key: "plan", since: expect.any(String) }] }]);
    const planSince = settings.events[0]!.properties[0]!.since;

    // Replacing the list keeps an existing key's original start and deletes a removed key's rows.
    expect((await manager("/v1/buckets/proproll/property-rollups", { method: "PUT", body: JSON.stringify({ name: "checkout", properties: ["plan", "country"] }) })).status).toBe(200);
    const replaced = (await (await manager("/v1/buckets/proproll/property-rollups", { method: "PUT", body: JSON.stringify({ name: "checkout", properties: ["plan"] }) })).json()) as typeof settings;
    expect(replaced.events[0]!.properties).toEqual([{ key: "plan", since: planSince }]);
    const filteredSettings = (await (await reader("/v1/buckets/proproll/property-rollups?name=checkout")).json()) as typeof settings;
    expect(filteredSettings.events).toEqual(replaced.events);
    expect(((await (await reader("/v1/buckets/proproll/property-rollups?name=other")).json()) as typeof settings).events).toEqual([]);

    // Configure before the first write. The next whole slot is at most the allowed five minutes
    // of client clock skew away, so the write and the exact aligned reads can use it immediately.
    const slot = 300_000;
    const start = Math.ceil(Date.now() / slot) * slot;
    const end = start + slot;
    const ingest = await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingestKey}` },
      body: JSON.stringify([
        { name: "checkout", ts: start, ok: true, type: "counter", value: 2, props: { plan: "pro" } },
        { name: "checkout", ts: start + 1000, ok: false, type: "counter", value: 3, props: { plan: "pro" } },
        { name: "checkout", ts: start + 2000, ok: true, type: "counter", value: 7, props: { plan: "free" } },
      ]),
    });
    expect(ingest.status).toBe(202);

    const breakdown = (await (await reader(`/v1/buckets/proproll/breakdown?name=checkout&by=prop:plan&from=${start}&to=${end}`)).json()) as {
      source: string;
      rollupFrom: string | null;
      rows: { key: string; total: number; ok: number; fail: number; successRate: number | null; uniques: number | null }[];
    };
    expect(breakdown.source).toBe("rollup");
    expect(breakdown.rollupFrom).toBe(planSince);
    expect(breakdown.rows).toEqual([
      { key: "free", total: 7, ok: 1, fail: 0, successRate: 1, uniques: null },
      { key: "pro", total: 5, ok: 1, fail: 1, successRate: 0.5, uniques: null },
    ]);
    const drilled = (await (await reader(`/v1/buckets/proproll/breakdown?name=checkout&by=prop:plan&where=${encodeURIComponent('{"plan":"pro"}')}&from=${start}&to=${end}`)).json()) as typeof breakdown;
    expect(drilled.rows).toEqual([{ key: "pro", total: 5, ok: 1, fail: 1, successRate: 0.5, uniques: null }]);

    const added = await manager("/v1/buckets/proproll/stats", { method: "POST", body: JSON.stringify({ label: "Pro checkouts", name: "checkout", where: { plan: "pro" } }) });
    expect(added.status).toBe(201);
    const stats = (await (await reader(`/v1/buckets/proproll/stats?from=${start}&to=${end}`)).json()) as {
      stats: { label: string; value: number; since: string | null; trend: (number | null)[] }[];
    };
    expect(stats.stats).toHaveLength(1);
    expect(stats.stats[0]).toMatchObject({ label: "Pro checkouts", value: 5, since: null });
    expect(stats.stats[0]!.trend.reduce<number>((sum, value) => sum + (value ?? 0), 0)).toBe(5);

    // A project merges the same typed values across buckets and reports rollup provenance.
    const secondCreated = await admin("/v1/buckets/proproll-b", { method: "PUT" });
    expect(secondCreated.status).toBe(201);
    const second = (await secondCreated.json()) as { ingestKey: string };
    expect((await admin("/v1/buckets/proproll-b/property-rollups", { method: "PUT", body: JSON.stringify({ name: "checkout", properties: ["plan"] }) })).status).toBe(200);
    expect((await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${second.ingestKey}` },
      body: JSON.stringify([{ name: "checkout", ts: start + 3000, ok: true, type: "counter", value: 11, props: { plan: "pro" } }]),
    })).status).toBe(202);
    expect((await admin("/v1/projects/propp", { method: "PUT", body: JSON.stringify({ buckets: ["proproll", "proproll-b"] }) })).status).toBeLessThan(300);
    const projectBreakdown = (await (await admin(`/v1/projects/propp/breakdown?name=checkout&by=prop:plan&from=${start}&to=${end}`)).json()) as {
      source: string;
      rollupFrom: string | null;
      rows: { key: string; total: number; ok: number; fail: number }[];
    };
    expect(projectBreakdown.source).toBe("rollup");
    expect(projectBreakdown.rollupFrom).toEqual(expect.any(String));
    expect(projectBreakdown.rows).toEqual([
      { key: "pro", total: 16, ok: 2, fail: 1, successRate: 2 / 3, uniques: null },
      { key: "free", total: 7, ok: 1, fail: 0, successRate: 1, uniques: null },
    ]);

    // Once one project bucket can only use raw events, merged visitor counts are unavailable
    // rather than a partial sum of the other buckets.
    const thirdCreated = await admin("/v1/buckets/proproll-c", { method: "PUT" });
    expect(thirdCreated.status).toBe(201);
    const third = (await thirdCreated.json()) as { ingestKey: string };
    expect((await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${third.ingestKey}` },
      body: JSON.stringify([{ name: "checkout", ts: start + 3000, ok: true, type: "counter", value: 2, props: { plan: "pro" } }]),
    })).status).toBe(202);
    expect((await admin("/v1/projects/propp", { method: "PUT", body: JSON.stringify({ buckets: ["proproll", "proproll-b", "proproll-c"] }) })).status).toBeLessThan(300);
    const mixedProject = (await (await admin(`/v1/projects/propp/breakdown?name=checkout&by=prop:plan&from=${start}&to=${end}`)).json()) as {
      source: string;
      rollupFrom: string | null;
      uniquesFrom: string | null;
      rows: { key: string; total: number; uniques: number | null }[];
    };
    expect(mixedProject.source).toBe("mixed");
    expect(mixedProject.rollupFrom).toBeNull();
    expect(mixedProject.uniquesFrom).toBeNull();
    expect(mixedProject.rows.find((row) => row.key === "pro")).toMatchObject({ total: 18, uniques: null });
    const chart = await reader(`/v1/buckets/proproll/charts/data?from=${start}&to=${end}&interval=5m`, {
      method: "POST",
      body: JSON.stringify({
        charts: [
          {
            title: "Plan checkouts",
            series: [
              { name: "checkout", metric: "total", where: { plan: "pro" } },
              { name: "checkout", metric: "total", groupBy: "plan", topN: 2 },
            ],
          },
        ],
      }),
    });
    expect(chart.status).toBe(200);
    const chartData = (await chart.json()) as { charts: { data: { series: { source: string; group?: string; summary: { value: number }; points: { value: number | null }[] }[] } }[] };
    expect(chartData.charts[0]!.data.series.map((s) => [s.source, s.group, s.summary.value, s.points.map((p) => p.value)])).toEqual([
      ["rollup", undefined, 5, [5]],
      ["rollup", "free", 7, [7]],
      ["rollup", "pro", 5, [5]],
    ]);
  });

  it("records timing distributions, merges project bins and rejects type conflicts", async () => {
    const make = async (bucket: string) => {
      const res = await admin(`/v1/buckets/${bucket}`, { method: "PUT" });
      expect(res.status).toBe(201);
      return ((await res.json()) as { ingestKey: string }).ingestKey;
    };
    const post = (key: string, body: unknown) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
    const keyA = await make("timing-a");
    const keyB = await make("timing-b");
    expect((await admin("/v1/projects/timingp", { method: "PUT", body: JSON.stringify({ buckets: ["timing-a", "timing-b"] }) })).status).toBe(201);

    // A uses the documented wire format explicitly; B leaves unit/histogram to their defaults.
    expect((await post(keyA, [
      { name: "request_duration", type: "timing", value: 0, unit: "ms", histogram: "v1" },
      { name: "request_duration", type: "timing", value: 1 },
      { name: "request_duration", type: "timing", value: 350 },
      { name: "request_duration", type: "timing", value: 350 },
      { name: "request_duration", type: "timing", value: 1000 },
    ])).status).toBe(202);
    expect((await post(keyB, [
      { name: "request_duration", type: "timing", value: 1200 },
      { name: "request_duration", type: "timing", value: 1200 },
    ])).status).toBe(202);

    const one = (await (await admin("/v1/buckets/timing-a/series?name=request_duration&range=1h&interval=1h")).json()) as {
      type: string;
      points: { timing: { count: number; p50: number | null; approximate: boolean; bins: Record<string, number> } }[];
      summary: { total: number; timing: { count: number; sum: number; mean: number; p50: number; p95: number; p99: number; unit: string; histogram: string; approximate: boolean; incompatible: boolean; bins: Record<string, number> } };
    };
    expect(one.type).toBe("timing");
    expect(one.summary.total).toBe(5);
    expect(one.summary.timing).toMatchObject({
      count: 5,
      sum: 1701,
      mean: 340.2,
      p50: 300,
      p95: 1000,
      p99: 1000,
      unit: "ms",
      histogram: "v1",
      approximate: true,
      incompatible: false,
    });
    expect(one.points.find((p) => p.timing.count === 5)!.timing).toMatchObject({ count: 5, p50: 300, approximate: true });

    const names = (await (await admin("/v1/buckets/timing-a/names")).json()) as {
      names: { name: string; type: string; total: number; timing: { count: number; p50: number | null } | null }[];
    };
    expect(names.names).toEqual([
      expect.objectContaining({ name: "request_duration", type: "timing", total: 5, timing: expect.objectContaining({ count: 5, p50: 300 }) }),
    ]);

    // Empty intervals return null percentiles and mean with count zero.
    const from = new Date(Date.now() - 3_600_000).toISOString();
    const to = new Date(Date.now() - 3_000_000).toISOString();
    const empty = (await (await admin(`/v1/buckets/timing-a/series?name=request_duration&from=${from}&to=${to}&interval=1h`)).json()) as {
      summary: { timing: { count: number; mean: number | null; p50: number | null; p95: number | null; p99: number | null; approximate: boolean } };
    };
    expect(empty.summary.timing).toMatchObject({ count: 0, mean: null, p50: null, p95: null, p99: null, approximate: false });

    // A project merges bins before computing percentiles; the average of the buckets' P50s would differ.
    const project = (await (await admin("/v1/projects/timingp/series?name=request_duration&range=1h&interval=1h")).json()) as typeof one;
    expect(project.summary.total).toBe(7);
    expect(project.summary.timing).toMatchObject({
      count: 7,
      sum: 4101,
      p50: 300,
      p95: 1000,
      p99: 1000,
      approximate: true,
      incompatible: false,
    });

    // Type conflicts reject the entire batch and store nothing.
    const conflict = await post(keyA, { name: "request_duration" });
    expect(conflict.status).toBe(400);
    const conflictBody = (await conflict.json()) as { error: { code: string; details: { index: number; message: string }[] } };
    expect(conflictBody.error.code).toBe("invalid_events");
    expect(conflictBody.error.details[0]).toMatchObject({ index: 0, message: expect.stringContaining("already a timing") });
    const inBatch = await post(keyA, [{ name: "mixed", type: "timing", value: 1 }, { name: "mixed" }]);
    expect(inBatch.status).toBe(400);
    expect(((await inBatch.json()) as { error: { details: { index: number }[] } }).error.details.map((d) => d.index)).toEqual([1]);
    const still = (await (await admin("/v1/buckets/timing-a/names")).json()) as { names: { name: string; total: number }[] };
    expect(still.names.map((n) => [n.name, n.total])).toEqual([["request_duration", 5]]);

    const keyC = await make("timing-c");
    expect((await post(keyC, { name: "x" })).status).toBe(202);
    expect((await post(keyC, { name: "x", type: "timing", value: 1 })).status).toBe(400);
    expect((await post(keyC, { name: "x", type: "timing", value: -1 })).status).toBe(400);

    // Imports carry timing samples into the tiers that cover them.
    const old = Date.now() - 10 * 86_400_000;
    const imported = await admin("/v1/buckets/timing-c/import", {
      method: "POST",
      body: JSON.stringify({ name: "lat", type: "timing", value: 350, ts: new Date(old).toISOString() }),
    });
    expect(imported.status).toBe(200);
    expect(await imported.json()).toEqual({ bucket: "timing-c", accepted: 1, duplicates: 0, raw: 1 });
    const importedSeries = (await (await admin(
      `/v1/buckets/timing-c/series?name=lat&from=${new Date(old - 3_600_000).toISOString()}&to=${new Date(old + 3_600_000).toISOString()}&interval=1h`,
    )).json()) as { summary: { timing: { count: number; p50: number | null; approximate: boolean } } };
    expect(importedSeries.summary.timing).toMatchObject({ count: 1, p50: 300, approximate: true });
  });

  it("saves multi-metric charts and enforces read and manage access", async () => {
    const created = await admin("/v1/buckets/chartapp", { method: "PUT" });
    expect(created.status).toBe(201);
    const { ingestKey } = (await created.json()) as { ingestKey: string };
    const sent = await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingestKey}` },
      body: JSON.stringify([
        { name: "ready_ips", type: "gauge", value: 12, props: { provider: "webshare" } },
        { name: "fetch", ok: true, props: { provider: "webshare", status: 200 } },
        { name: "fetch", ok: false, props: { provider: "webshare", status: 403 } },
        { name: "fetch", ok: false, props: { provider: "webshare", status: 403 } },
        { name: "fetch", ok: false, props: { provider: "webshare", status: 500 } },
      ]),
    });
    expect(sent.status).toBe(202);

    const chart = {
      title: "Webshare",
      kind: "bar",
      series: [
        { name: "ready_ips", metric: "lastValue", axis: "left", label: "Ready IPs" },
        { name: "fetch", metric: "total", status: "ok", axis: "right", label: "Successful fetches", color: "12a36e" },
        { name: "fetch", metric: "total", status: "fail", axis: "right", label: "Failed fetches", color: "e5533d" },
        { name: "fetch", metric: "total", status: "fail", where: { provider: "webshare" }, groupBy: "status", topN: 1, axis: "right", label: "HTTP" },
      ],
    };
    const incompatible = await admin("/v1/buckets/chartapp/charts", {
      method: "POST",
      body: JSON.stringify({ ...chart, series: chart.series.map((s) => ({ ...s, axis: "left" })) }),
    });
    expect(incompatible.status).toBe(400);
    expect(((await incompatible.json()) as { error: { code: string } }).error.code).toBe("invalid_chart");

    const made = await admin("/v1/buckets/chartapp/charts", { method: "POST", body: JSON.stringify(chart) });
    expect(made.status).toBe(201);
    const saved = (await made.json()) as { id: string; title: string; series: unknown[] };
    expect(saved.title).toBe("Webshare");
    expect(saved.series).toHaveLength(4);

    const readKey = ((await (await admin("/v1/buckets/chartapp/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const manageKey = ((await (await admin("/v1/buckets/chartapp/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;
    const as = (key: string) => (path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });
    const reader = as(readKey);
    const manager = as(manageKey);

    const list = await reader("/v1/buckets/chartapp/charts");
    expect(list.status).toBe(200);
    const listed = (await list.json()) as { access: string; charts: { id: string }[] };
    expect(listed.access).toBe("read");
    expect(listed.charts.map((c) => c.id)).toEqual([saved.id]);
    expect((await reader("/v1/buckets/chartapp/charts", { method: "POST", body: JSON.stringify(chart) })).status).toBe(403);
    expect((await reader(`/v1/buckets/chartapp/charts/${saved.id}`, { method: "PUT", body: JSON.stringify(chart) })).status).toBe(403);

    const dataRes = await reader("/v1/buckets/chartapp/charts/data?range=24h&interval=1h", {
      method: "POST",
      body: JSON.stringify({ ids: [saved.id, "ch_missing"] }),
    });
    expect(dataRes.status).toBe(200);
    const data = (await dataRes.json()) as {
      missing: string[];
      charts: {
        id?: string;
        data: {
          resolution: string;
          series: { key: string; axis: string; type: string; unit: string; group?: number; truncated: boolean; points: { start: string; value: number | null }[] }[];
        };
      }[];
    };
    expect(data.missing).toEqual(["ch_missing"]);
    expect(data.charts).toHaveLength(1);
    const series = data.charts[0]!.data.series;
    expect(series.length).toBeGreaterThanOrEqual(4);
    expect(series[0]).toMatchObject({ axis: "left", type: "gauge", unit: "lastValue" });
    const lengths = new Set(series.map((s) => s.points.length));
    expect(lengths.size).toBe(1);
    expect(series.some((s) => s.group === 403 && s.truncated)).toBe(true);
    expect(series.some((s) => s.type === "counter" && s.axis === "right")).toBe(true);

    // An unsaved chart in the same shape previews in the same request, and a bad one is rejected.
    const adhoc = await reader("/v1/buckets/chartapp/charts/data?range=24h&interval=1h", {
      method: "POST",
      body: JSON.stringify({ charts: [{ title: "Preview", series: [{ name: "fetch", metric: "total" }] }] }),
    });
    expect(adhoc.status).toBe(200);
    const preview = (await adhoc.json()) as { charts: { id?: string; title: string; data: { series: unknown[] } }[] };
    expect(preview.charts[0]).toMatchObject({ title: "Preview" });
    expect(preview.charts[0]!.id).toBeUndefined();
    expect(preview.charts[0]!.data.series).toHaveLength(1);
    const badAdhoc = await reader("/v1/buckets/chartapp/charts/data?range=24h", {
      method: "POST",
      body: JSON.stringify({ charts: [{ title: "Bad", series: [{ name: "fetch", metric: "total", axis: "up" }] }] }),
    });
    expect(badAdhoc.status).toBe(400);
    expect(((await badAdhoc.json()) as { error: { code: string } }).error.code).toBe("invalid_chart");

    const replaced = await manager(`/v1/buckets/chartapp/charts/${saved.id}`, { method: "PUT", body: JSON.stringify({ ...chart, title: "Webshare operations" }) });
    expect(replaced.status).toBe(200);
    expect(((await replaced.json()) as { title: string }).title).toBe("Webshare operations");
    expect((await manager(`/v1/buckets/chartapp/charts/${saved.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await reader(`/v1/buckets/chartapp/charts/${saved.id}`, { method: "DELETE" })).status).toBe(403);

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

    // More keys beside the first, each named and revoked on its own.
    type Made = { id: string; label: string | null; prefix: string; ingestKey: string };
    const web = (await (await admin("/v1/buckets/second/ingest-keys", { method: "POST", body: JSON.stringify({ label: "web" }) })).json()) as Made;
    const server = (await (await admin("/v1/buckets/second/ingest-keys", { method: "POST" })).json()) as Made;
    expect(web.label).toBe("web");
    expect(web.ingestKey.startsWith(web.prefix)).toBe(true);
    expect((await post(web.ingestKey, { name: "ok" })).status).toBe(202);
    expect((await post(server.ingestKey, { name: "ok" })).status).toBe(202);
    expect((await post(rotated.ingestKey, { name: "ok" })).status).toBe(202);
    const listed = (await (await admin("/v1/buckets/second/ingest-keys")).json()) as { keys: { id: string; lastUsedAt: string | null }[] };
    expect(listed.keys.map((k) => k.id)).toEqual([expect.stringMatching(/^ing_/), web.id, server.id]);
    expect(listed.keys.every((k) => k.lastUsedAt !== null)).toBe(true);
    expect(JSON.stringify(listed)).not.toContain(web.ingestKey);
    expect((await admin(`/v1/buckets/second/ingest-keys/${web.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await admin(`/v1/buckets/second/ingest-keys/${web.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await post(web.ingestKey, { name: "ok" })).status).toBe(401);
    expect((await post(server.ingestKey, { name: "ok" })).status).toBe(202);
    // Rotating revokes every key and leaves one.
    const again = (await (await admin("/v1/buckets/second/rotate-key", { method: "POST" })).json()) as Made;
    expect((await post(server.ingestKey, { name: "ok" })).status).toBe(401);
    expect((await post(rotated.ingestKey, { name: "ok" })).status).toBe(401);
    expect((await post(again.ingestKey, { name: "ok" })).status).toBe(202);
    expect(((await (await admin("/v1/buckets/second/ingest-keys")).json()) as { keys: unknown[] }).keys).toHaveLength(1);

    expect((await admin("/v1/buckets/second", { method: "DELETE" })).status).toBe(200);
    expect((await admin("/v1/buckets/second")).status).toBe(404);
    expect((await post(again.ingestKey, { name: "ok" })).status).toBe(401);
  });

  it("restricts browser ingest keys to configured origins and stores sanitized tracker payloads", async () => {
    const { ingestKey: firstKey } = (await (await admin("/v1/buckets/tracked", { method: "PUT" })).json()) as { ingestKey: string };
    const makeKey = (body: unknown) => admin("/v1/buckets/tracked/ingest-keys", { method: "POST", body: JSON.stringify(body) });
    expect((await makeKey({ origins: ["javascript:alert(1)"] })).status).toBe(400);
    const made = await makeKey({ label: "site", origins: ["https://Shop.Example/", "https://*.shop.example"] });
    expect(made.status).toBe(201);
    const key = (await made.json()) as { id: string; origins: string[]; ingestKey: string };
    expect(key.origins).toEqual(["https://shop.example", "https://*.shop.example"]);
    expect((key as Record<string, unknown>).interactions).toBe(false);
    expect((await makeKey({ interactions: true })).status).toBe(400);
    const interactionMade = await makeKey({ label: "site interactions", origins: ["https://shop.example"], interactions: true });
    expect(interactionMade.status).toBe(201);
    const interactionKey = (await interactionMade.json()) as { origins: string[]; interactions: boolean; ingestKey: string };
    expect(interactionKey.interactions).toBe(true);

    const listed = (await (await admin("/v1/buckets/tracked/ingest-keys")).json()) as { keys: { origins: string[] | null; interactions: boolean; ingestKey?: string }[] };
    expect(listed.keys.map((k) => k.origins)).toEqual([null, ["https://shop.example", "https://*.shop.example"], ["https://shop.example"]]);
    expect(listed.keys.map((k) => k.interactions)).toEqual([false, false, true]);
    // Browser keys are public, so the list shows them; the server key stays secret.
    expect(listed.keys.map((k) => k.ingestKey)).toEqual([undefined, key.ingestKey, interactionKey.ingestKey]);
    expect(JSON.stringify(listed)).not.toContain(firstKey);

    const fixture = browserFixture({
      url: "https://shop.example/pricing?utm_source=newsletter&utm_medium=email&token=query-secret#private-link-fragment",
      referrer: "https://news.example/article?token=ref-secret",
      language: "en-CA",
      innerWidth: 1366,
    });
    createPageviewTracker({ key: key.ingestKey, endpoint: base }, fixture.env);
    expect(fixture.outgoing).toHaveLength(1);
    const outgoing = fixture.outgoing[0]!;
    expect(JSON.stringify(outgoing)).not.toContain("private-link-fragment");

    const send = (origin: string | null, body: unknown, token = key.ingestKey) =>
      fetch(`${base}/v1/events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
          ...(origin ? { origin } : {}),
        },
        body: JSON.stringify(body),
      });

    expect((await send("https://evil.example", outgoing.body)).status).toBe(403);
    expect((await send("https://www.shop.example", outgoing.body)).status).toBe(202);
    expect((await send("https://shop.example", outgoing.body)).status).toBe(202);
    expect((await send("https://shop.example", {name:"ping"})).status).toBe(403);
    expect((await send("https://shop.example", {name:"$pv", expectedInterval:"5m"})).status).toBe(403);
    const interactionEvent = { name: "signup", web: { url: "https://shop.example/pricing?token=query-secret", route: "/pricing" }, props: { plan: "free" } };
    expect((await send("https://shop.example", interactionEvent)).status).toBe(403);
    expect((await send("https://shop.example", interactionEvent, interactionKey.ingestKey)).status).toBe(202);
    expect((await send("https://shop.example", { ...interactionEvent, type: "gauge", value: 1 }, interactionKey.ingestKey)).status).toBe(400);
    expect((await send("https://shop.example", { name: "signup", type: "gauge", value: 1 }, interactionKey.ingestKey)).status).toBe(403);
    expect((await send("https://shop.example", { name: "signup", type: "counter", value: 2 }, interactionKey.ingestKey)).status).toBe(403);
    expect((await send("https://shop.example", { name: "signup", type: "timing", value: 10 }, interactionKey.ingestKey)).status).toBe(403);
    expect((await send("https://shop.example", { name: "signup", expectedInterval: "5m" }, interactionKey.ingestKey)).status).toBe(403);
    expect((await send(null, {name:"$pv",ip:"203.0.113.8"})).status).toBe(403);
    expect((await fetch(base + "/v1/buckets/tracked/marks", {
      method: "POST", headers: {authorization: "Bearer " + key.ingestKey, origin: "https://shop.example"},
      body: JSON.stringify({title:"test"}),
    })).status).toBe(403);
    // Server-to-server access is preserved for existing server keys.
    expect((await send(null, { name: "ping" }, key.ingestKey)).status).toBe(403);
    expect((await send(null, { name: "ping" }, firstKey)).status).toBe(202);

    const raw = (await (await admin("/v1/buckets/tracked/events?name=$pv&limit=10")).json()) as {
      events: { name: string; web: Record<string, unknown> }[];
    };
    expect(raw.events).toHaveLength(2);
    expect(raw.events[0]!.web).toMatchObject({
      host: "shop.example",
      path: "/pricing",
      route: "/pricing",
      referrerHost: "news.example",
      source: "newsletter",
      channel: "email",
      utmSource: "newsletter",
      utmMedium: "email",
      language: "en-CA",
      viewport: "lg",
    });
    const serialized = JSON.stringify(raw);
    for (const forbidden of ["private-link-fragment", "query-secret", "ref-secret", "token"]) {
      expect(serialized).not.toContain(forbidden);
    }

    const rotated = await admin("/v1/buckets/tracked/rotate-key", {
      method: "POST",
      body: JSON.stringify({ label: "site2", origins: ["https://shop.example"] }),
    });
    expect(rotated.status).toBe(200);
    const next = (await rotated.json()) as { origins: string[]; ingestKey: string };
    expect(next.origins).toEqual(["https://shop.example"]);
    expect((await send("https://shop.example", { name: "ping" }, key.ingestKey)).status).toBe(401);
    expect((await send("https://evil.example", { name: "ping" }, next.ingestKey)).status).toBe(403);
    expect((await send("https://shop.example", outgoing.body, next.ingestKey)).status).toBe(202);
  });

  it("rate limits ingest requests per key and visitor address", async () => {
    await admin("/v1/buckets/limited", { method: "PUT" });
    const { ingestKey } = await (await admin("/v1/buckets/limited/ingest-keys", {
      method:"POST", body: JSON.stringify({origins:["https://shop.example"]}),
    })).json() as {ingestKey:string};
    const send = () =>
      fetch(`${base}/v1/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${ingestKey}`, origin:"https://shop.example" },
        body: JSON.stringify({ name: "$pv" }),
      });
    for (let i = 0; i < 120; i++) expect((await send()).status).toBe(202);
    const limited = await send();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await limited.json()).toMatchObject({ error: { code: "rate_limited" } });
  });

  it("counts unique visitors from browsers and distinct ids", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/visits", { method: "PUT" })).json()) as { ingestKey: string };
    const send = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}`, ...headers }, body: JSON.stringify(body) });
    const browser = { origin: "https://example.com", "user-agent": "test-browser" };
    expect((await send({ events: [{ name: "view" }, { name: "view" }] }, browser)).status).toBe(202);
    expect((await send({ name: "view" }, browser)).status).toBe(202);
    expect((await send({ name: "view" }, { ...browser, "user-agent": "other-browser" })).status).toBe(202);
    // Server-side without a distinctId: not counted. With one: counted.
    expect((await send({ name: "view" })).status).toBe(202);
    expect((await send({ name: "view", distinctId: "u_1" })).status).toBe(202);
    expect((await send({ name: "view", distinctId: "u_1" })).status).toBe(202);

    const s = (await (await admin("/v1/buckets/visits/series?interval=1d&range=2d")).json()) as { points: { uniques: number | null }[]; summary: { total: number; uniques: number } };
    expect(s.summary.total).toBe(7);
    expect(s.summary.uniques).toBe(3);
    expect(s.points.at(-1)!.uniques).toBe(3);
    const names = (await (await admin("/v1/buckets/visits/names")).json()) as { names: { name: string; uniques: number }[] };
    expect(names.names[0]).toMatchObject({ name: "view", total: 7, uniques: 3 });
    expect((await admin("/v1/buckets/visits", { method: "DELETE" })).status).toBe(200);
  });

  it("stores sanitized $pv web dimensions from browsers and server visitor context", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/pages", { method: "PUT" })).json()) as { ingestKey: string };
    const send = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}`, ...headers }, body: JSON.stringify(body) });
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    const chrome =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

    expect(
      (
        await send(
          {
            name: "$pv",
            ip: "198.51.100.1",
            web: {
              url: "https://Shop.Example/Pricing/Plan?utm_source=newsletter&utm_medium=email&gclid=click123#token=secret",
              referrer: "https://News.Example/article?secret=1",
              language: "en-ca",
              viewportWidth: 1366,
              route: "/pricing/:plan",
              userAgent: "Googlebot/2.1",
              country: "US",
              region: "TX",
              city: "Dallas",
            },
          },
          { origin: "https://shop.example", "user-agent": iphone, "cf-ipcountry": "CA", "cf-region-code": "CA-ON", "cf-ipcity": "Toronto" },
        )
      ).status,
    ).toBe(202);
    // A server's own UA and geography are not visitor dimensions; original visitor context is.
    expect(
      (
        await send(
          {
            name: "$pv",
            ip: "203.0.113.7",
            web: {
              url: "https://shop.example/pricing",
              referrer: "https://shop.example/home",
              userAgent: chrome,
              country: "de",
              region: "BE",
            },
          },
          { "user-agent": "Googlebot/2.1", "cf-ipcountry": "US" },
        )
      ).status,
    ).toBe(202);
    // Legacy server $pv with props.page still works and attributes no server context.
    expect(
      (
        await send(
          { name: "$pv", ip: "203.0.113.8", props: { page: "home" } },
          { "user-agent": "Googlebot/2.1", "cf-ipcountry": "US" },
        )
      ).status,
    ).toBe(202);
    expect((await send({ name: "signup", web: { url: "https://shop.example/signup?utm_source=newsletter&token=secret" } })).status).toBe(202);
    expect((await send({ name: "signup", type: "counter", web: { url: "https://shop.example/" } })).status).toBe(202);
    expect((await send({ name: "signup", type: "gauge", value: 1, web: { url: "https://shop.example/" } })).status).toBe(400);
    expect((await send({ name: "signup", type: "timing", value: 1, web: { url: "https://shop.example/" } })).status).toBe(400);

    const interaction = (await (await admin("/v1/buckets/pages/events?name=signup&limit=10")).json()) as { events: { web: Record<string, unknown> }[] };
    expect(interaction.events.find((event) => event.web.path === "/signup")!.web).toMatchObject({ host: "shop.example", source: "newsletter", channel: "Unknown" });

    const res = await admin("/v1/buckets/pages/events?name=$pv&limit=10");
    const body = (await res.json()) as { events: { name: string; props: unknown; web: Record<string, unknown> }[] };
    expect(body.events).toHaveLength(3);
    expect(body.events[0]).toMatchObject({ props: { page: "home" } });
    expect(body.events[0]!.web).toMatchObject({
      host: null,
      path: null,
      source: "Unknown",
      channel: "Unknown",
      browser: null,
      os: null,
      device: null,
      bot: null,
      country: null,
      region: null,
    });
    expect(body.events[1]!.web).toMatchObject({
      host: "shop.example",
      path: "/pricing",
      referrerHost: null,
      source: "direct",
      channel: "direct",
      browser: "Chrome",
      os: "Windows",
      device: "desktop",
      bot: false,
      country: "DE",
      region: "BE",
    });
    expect(body.events[2]!.web).toMatchObject({
      host: "shop.example",
      path: "/Pricing/Plan",
      route: "/pricing/:plan",
      referrerHost: "news.example",
      source: "newsletter",
      channel: "email",
      utmSource: "newsletter",
      utmMedium: "email",
      language: "en-CA",
      viewport: "lg",
      browser: "Safari",
      os: "iOS",
      device: "mobile",
      bot: false,
      country: "CA",
      region: "CA-ON",
      city: expect.any(String),
      browserVersion: expect.stringMatching(/^Safari \d+$/),
      osVersion: expect.stringMatching(/^iOS \d+\.\d+$/),
    });
    expect(body.events[2]!.web.city).not.toBe("Dallas");
    const text = JSON.stringify(body);
    for (const forbidden of ["secret", "click123", "gclid", "token", iphone, chrome, "Googlebot", "198.51.100.1", "203.0.113.7"]) {
      expect(text).not.toContain(forbidden);
    }
    expect((await admin("/v1/buckets/pages", { method: "DELETE" })).status).toBe(200);
  });

  it("ignores spoofed IP overrides from browser $pv events", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/pvspoof", { method: "PUT" })).json()) as { ingestKey: string };
    const send = (ip: string) =>
      fetch(`${base}/v1/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${ingestKey}`, origin: "https://shop.example", "user-agent": "test-browser" },
        body: JSON.stringify({ name: "$pv", ip }),
      });
    expect((await send("198.51.100.1")).status).toBe(202);
    expect((await send("198.51.100.2")).status).toBe(202);
    const series = (await (await admin("/v1/buckets/pvspoof/series?name=$pv&range=1d")).json()) as {
      points: { total: number; uniques: number | null }[];
      summary: { total: number; uniques: number | null };
    };
    expect(series.summary).toMatchObject({ total: 2, uniques: 1 });
    expect((await admin("/v1/buckets/pvspoof", { method: "DELETE" })).status).toBe(200);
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
  it("embeds all-events counts without explicit counter inflation", async () => {
    await admin("/v1/buckets/embed-count", { method: "PUT" });
    const ingest = ((await (await admin("/v1/buckets/embed-count/rotate-key", { method: "POST" })).json()) as { ingestKey: string }).ingestKey;
    const sent = await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingest}` },
      body: JSON.stringify([
        { name: "bytes_exported", type: "counter", value: 5_000_000 },
        { name: "signup" },
        { name: "signup" },
      ]),
    });
    expect(sent.status).toBe(202);
    const created = (await (await admin("/v1/buckets/embed-count/keys", { method: "POST" })).json()) as { key: string };

    const embed = async (query = "") => {
      const page = await fetch(`${base}/embed/embed-count?key=${created.key}${query}`);
      expect(page.status).toBe(200);
      return page.text();
    };
    const all = await embed();
    expect(all).toContain('<div class="headline">3</div>');
    expect(all).toContain("events · last 24h");
    expect(all).not.toContain('<div class="headline">5M</div>');

    const weighted = await embed("&metric=total");
    expect(weighted).toContain('<div class="headline">5M</div>');
    expect(weighted).toContain("total · last 24h");

    const named = await embed("&name=signup");
    expect(named).toContain('<div class="headline">2</div>');
    expect(named).toContain("total · last 24h");
  });

  it("answers MCP tool calls with a read-only key", async () => {
    await admin("/v1/buckets/agent", { method: "PUT" });
    const ingest = ((await (await admin("/v1/buckets/agent/rotate-key", { method: "POST" })).json()) as { ingestKey: string }).ingestKey;
    await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingest}` },
      body: JSON.stringify([
        { name: "import_csv", ok: false, reason: "invalid_csv", props: { source: "upload", size: "big" } },
        { name: "import_csv", ok: false, reason: "invalid_csv", props: { source: "upload", size: "small" } },
        { name: "import_csv", ok: true, props: { source: "url", size: "small" } },
        { name: "editor_opened" },
      ]),
    });
    const { key } = (await (await admin("/v1/buckets/agent/keys", { method: "POST", body: "{}" })).json()) as { key: string };

    let id = 0;
    const rpc = (method: string, params?: unknown, token = key) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
    const call = async (name: string, args: unknown) => {
      const res = (await (await rpc("tools/call", { name, arguments: args })).json()) as {
        result: { content: { text: string }[]; isError?: boolean; structuredContent?: any };
      };
      return res.result;
    };

    expect((await rpc("tools/list", undefined, "nope")).status).toBe(401);
    expect((await rpc("tools/list", undefined, ADMIN)).status).toBe(401);
    expect((await rpc("tools/list", undefined, ingest)).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(405);

    const init = (await (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json()) as any;
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.capabilities.tools).toBeDefined();
    const note = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(note.status).toBe(202);

    const listedTools = ((await (await rpc("tools/list")).json()) as any).result.tools;
    const tools = listedTools.map((t: { name: string }) => t.name);
    for (const name of ["detect_anomalies", "get_metric_correlations", "compare_before_after_deploy"]) {
      expect(listedTools.find((t: { name: string }) => t.name === name).annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    }
    expect(tools).toEqual([
      "list_events",
      "query_series",
      "success_rate",
      "breakdown",
      "web_report",
      "list_conversion_goals",
      "conversion_report",
      "list_experiments",
      "experiment_results",
      "web_engagement",
      "list_properties",
      "list_marks",
      "list_stats",
      "compare_ranges",
      "estimate_queue_completion",
      "find_stale_metrics",
      "compare_periods",
      "detect_anomalies",
      "get_metric_correlations",
      "compare_before_after_deploy",
    ]);

    const events = await call("list_events", { range: "1h" });
    expect(events.structuredContent.names.map((n: { name: string }) => n.name).sort()).toEqual(["editor_opened", "import_csv"]);
    const rates = await call("success_rate", {});
    expect(rates.structuredContent.events).toEqual([{ name: "import_csv", total: 3, ok: 1, fail: 2, successRate: 1 / 3 }]);
    const reasons = await call("breakdown", { name: "import_csv", by: "reason" });
    expect(reasons.structuredContent.rows[0]).toMatchObject({ key: "invalid_csv", total: 2 });
    const keys = await call("list_properties", { name: "import_csv" });
    expect(keys.structuredContent.keys).toEqual([{ key: "size", total: 3 }, { key: "source", total: 3 }]);
    const upload = await call("breakdown", { name: "import_csv", by: "prop:size", where: { source: "upload" } });
    expect(upload.structuredContent.where).toEqual({ source: "upload" });
    expect(upload.structuredContent.rows.map((r: { key: string; fail: number }) => [r.key, r.fail]).sort()).toEqual([["big", 1], ["small", 1]]);
    expect((await call("breakdown", { name: "import_csv", by: "prop:size", where: ["upload"] })).isError).toBe(true);
    expect((await call("breakdown", { name: "import_csv", where: { source: "upload" } })).isError).toBe(true);
    expect((await call("list_properties", {})).isError).toBe(true);
    const series = await call("query_series", { name: "import_csv", range: "6h", interval: "1h" });
    expect(series.structuredContent.summary.total).toBe(3);
    const compared = await call("compare_ranges", { name: "import_csv", range: "1h" });
    expect(compared.structuredContent.current.total).toBe(3);
    expect(compared.structuredContent.previous.total).toBe(0);
    expect(compared.structuredContent.change.total).toBe(3);
    expect(JSON.parse(compared.content[0]!.text).current.total).toBe(3);

    await admin("/v1/buckets/agent/marks", { method: "POST", body: JSON.stringify({ title: "Accept semicolons in CSV", name: "import_csv" }) });
    const marks = await call("list_marks", { name: "import_csv" });
    expect(marks.structuredContent.marks.map((m: { title: string }) => m.title)).toEqual(["Accept semicolons in CSV"]);

    const bad = await call("breakdown", { name: "import_csv", by: "nope" });
    expect(bad.isError).toBe(true);
    expect((await call("breakdown", {})).isError).toBe(true);
    const unknown = (await (await rpc("tools/call", { name: "drop_tables", arguments: {} })).json()) as any;
    expect(unknown.error.code).toBe(-32602);
  });

  it("lets a manage key change stats, marks and retention over MCP, and an all-scope key reach everything", async () => {
    await admin("/v1/buckets/mcp-m", { method: "PUT" });
    await admin("/v1/buckets/mcp-n", { method: "PUT" });
    await admin("/v1/projects/mcp-p", { method: "PUT", body: JSON.stringify({ buckets: ["mcp-m", "mcp-n"] }) });
    const keyFor = async (path: string, access: string) =>
      ((await (await admin(path, { method: "POST", body: JSON.stringify({ access }) })).json()) as { key: string }).key;
    let id = 0;
    const rpc = async (token: string, method: string, params?: unknown) =>
      ((await (
        await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        })
      ).json()) as any);
    const tools = async (token: string) => ((await rpc(token, "tools/list")).result.tools as any[]);
    const call = async (token: string, name: string, args: unknown = {}) => (await rpc(token, "tools/call", { name, arguments: args })).result;

    // A read key sees no management tools and cannot call them.
    const reader = await keyFor("/v1/buckets/mcp-m/keys", "read");
    expect((await tools(reader)).map((t) => t.name)).not.toContain("create_stat");
    expect((await rpc(reader, "tools/call", { name: "create_stat", arguments: { label: "x", name: "y" } })).error.code).toBe(-32602);

    const bucketKey = await keyFor("/v1/buckets/mcp-m/keys", "manage");
    const bucketTools = await tools(bucketKey);
    const byName = Object.fromEntries(bucketTools.map((t) => [t.name, t]));
    expect(byName.create_stat.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.delete_stat.annotations.destructiveHint).toBe(true);
    expect(byName.create_bucket).toBeUndefined();
    expect(byName.set_public).toBeUndefined();
    expect(byName.create_stat.inputSchema.properties.bucket).toBeUndefined();
    // Formula stats reject metric/status, so those alternatives must not be silently prefilled as defaults.
    expect(byName.create_stat.inputSchema.properties.metric.default).toBeUndefined();
    expect(byName.create_stat.inputSchema.properties.status.default).toBeUndefined();
    const st = await call(bucketKey, "create_stat", { label: "Runs", name: "run", status: "fail" });
    expect(st.isError).toBeFalsy();
    const statId = st.structuredContent.id as string;
    expect((await call(bucketKey, "update_stat", { id: statId, label: "Failed runs" })).structuredContent.label).toBe("Failed runs");
    expect((await call(bucketKey, "list_stats")).structuredContent.stats.map((x: any) => x.label)).toEqual(["Failed runs"]);
    const mark = await call(bucketKey, "add_mark", { title: "Release 2.1", name: "run" });
    expect(mark.structuredContent.title).toBe("Release 2.1");
    expect((await call(bucketKey, "delete_mark", { id: mark.structuredContent.id })).isError).toBeFalsy();
    const kept = await call(bucketKey, "set_retention", { raw: 7, "5m": 30 });
    expect(kept.isError).toBeFalsy();
    expect((await call(bucketKey, "get_retention")).structuredContent).toMatchObject({ bucket: "mcp-m" });
    expect((await call(bucketKey, "set_retention", { raw: 30, "5m": 7 })).isError).toBe(true);
    expect((await call(bucketKey, "create_stat", { bucket: "mcp-n", label: "x", name: "y" })).isError).toBe(true);
    expect((await call(bucketKey, "delete_stat", { id: statId })).isError).toBeFalsy();

    // A project key picks one of its buckets for stats, and acts on the project otherwise.
    const projectKey = await keyFor("/v1/projects/mcp-p/keys", "manage");
    const pTools = Object.fromEntries((await tools(projectKey)).map((t) => [t.name, t]));
    expect(pTools.create_stat.inputSchema.properties.bucket.enum).toEqual(["mcp-m", "mcp-n"]);
    expect(pTools.create_stat.inputSchema.required).toContain("bucket");
    expect(pTools.set_public).toBeDefined();
    expect(pTools.update_project).toBeUndefined();
    expect((await call(projectKey, "create_stat", { label: "x", name: "y" })).isError).toBe(true);
    expect((await call(projectKey, "create_stat", { bucket: "mcp-n", label: "N runs", name: "run" })).isError).toBeFalsy();
    expect((await call(projectKey, "create_stat", { bucket: "stats", label: "x", name: "y" })).isError).toBe(true);
    expect((await call(projectKey, "add_mark", { title: "Project deploy" })).structuredContent.title).toBe("Project deploy");
    expect((await call(projectKey, "set_public", { public: true })).structuredContent.public).toBe(true);
    expect((await call(projectKey, "set_public", { public: false })).structuredContent.public).toBe(false);

    // An all-scope key names a target, makes buckets and projects, and sets the global retention.
    const all = ((await (await admin("/v1/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;
    const init = await rpc(all, "initialize", { protocolVersion: "2025-06-18" });
    expect(init.result.instructions).toContain("every bucket and project");
    expect((await call(all, "list_events")).isError).toBe(true);
    expect((await call(all, "list_events", { bucket: "mcp-m" })).isError).toBeFalsy();
    expect((await call(all, "list_events", { bucket: "../keys" })).isError).toBe(true);
    expect((await call(all, "list_buckets")).structuredContent.buckets.map((b: any) => b.name)).toContain("mcp-n");
    const made = await call(all, "create_bucket", { name: "mcp-new" });
    expect(made.structuredContent.ingestKey).toMatch(/^oc_mcp-new_/);
    expect((await call(all, "create_project", { name: "mcp-q", buckets: ["mcp-new"] })).isError).toBeFalsy();
    expect((await call(all, "create_project", { name: "mcp-q", buckets: ["mcp-new"] })).isError).toBe(true);
    expect((await call(all, "update_project", { project: "mcp-q", buckets: ["mcp-new", "mcp-m"] })).structuredContent.buckets).toEqual(["mcp-new", "mcp-m"]);
    expect((await call(all, "update_project", { project: "mcp-none", buckets: ["mcp-m"] })).isError).toBe(true);
    expect((await call(all, "get_retention", { global: true })).isError).toBeFalsy();
    expect((await call(bucketKey, "get_retention", { global: true })).isError).toBe(true);
    // Nothing over MCP deletes buckets or touches keys.
    expect((await tools(all)).map((t) => t.name).filter((n) => /delete_(bucket|project)|key/.test(n))).toEqual([]);
  });

  it("estimates queue completion over MCP from fresh backlog and counter rates", async () => {
    const now = Date.now();
    // Mid-window, so the sample stays inside the 10 minute lookback however the clock falls on 5 minute slots.
    const ts = now - 5 * 60_000;
    const makeBucket = async (name: string) => {
      const created = (await (await admin(`/v1/buckets/${name}`, { method: "PUT" })).json()) as { ingestKey: string };
      const key = ((await (await admin(`/v1/buckets/${name}/keys`, { method: "POST", body: "{}" })).json()) as { key: string }).key;
      const send = (events: unknown[]) =>
        fetch(`${base}/v1/events`, {
          method: "POST",
          headers: { authorization: `Bearer ${created.ingestKey}` },
          body: JSON.stringify(events),
        });
      const sendAll = async (events: unknown[]) => {
        for (let at = 0; at < events.length; at += 450) {
          expect((await send(events.slice(at, at + 450))).status).toBe(202);
        }
      };
      return { send, sendAll, key };
    };
    let id = 0;
    const rpc = async (token: string, name: string, args: Record<string, unknown>, bucket?: string) => {
      const arguments_ = bucket ? { ...args, bucket } : args;
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: arguments_ } }),
      });
      return ((await res.json()) as any).result;
    };

    // Series counts are whole 5 minute slots. These events put a steady per-second amount in each
    // slot, including the partial current one, so the forecast is independent of where now falls.
    const slot = 300_000;
    const steadyAggregates = (name: string, perSecond: number) => {
      const first = Math.floor((now - 16 * 60_000) / slot) * slot;
      const events: Record<string, unknown>[] = [];
      for (let at = first; at < now; at += slot) {
        if (at + slot <= now) {
          events.push({ name, type: "counter", value: perSecond * 300, ts: at + slot - 1_000 });
        } else {
          for (let ts = at; ts < now; ts += 1_000) events.push({ name, type: "counter", value: perSecond, ts });
        }
      }
      return events;
    };
    const steadySamples = (name: string, value: number) => {
      const first = Math.floor((now - 16 * 60_000) / slot) * slot;
      const events: Record<string, unknown>[] = [];
      for (let ts = first; ts < now; ts += 1_000) events.push({ name, value, ts });
      return events;
    };
    const expectNear = (actual: number, expected: number, tolerance: number) => {
      expect(actual).toBeGreaterThan(expected - tolerance);
      expect(actual).toBeLessThan(expected + tolerance);
    };

    // 900 pending, 120 completions/min and 30 arrivals/min: net drain 1.5 per second leaves 600 seconds.
    const main = await makeBucket("queue-main");
    await main.sendAll([
      { name: "whois_pending", type: "gauge", value: 900, expectedInterval: "5m", ts: now },
      ...steadyAggregates("whois_completed", 2),
      ...steadyAggregates("whois_arrived", 0.5),
      ...steadySamples("legacy_completed", 2),
    ]);
    const forecast = await rpc(main.key, "estimate_queue_completion", {
      backlog: "whois_pending",
      completion: "whois_completed",
      arrival: "whois_arrived",
      lookback: "10m",
    });
    expect(forecast.isError).toBeFalsy();
    expect(forecast.structuredContent).toMatchObject({
      status: "ok",
      available: true,
      draining: true,
      backlog: 900,
    });
    expectNear(forecast.structuredContent.completionRate, 2, 0.05);
    expectNear(forecast.structuredContent.arrivalRate, 0.5, 0.02);
    expectNear(forecast.structuredContent.netDrainRate, 1.5, 0.07);
    expectNear(forecast.structuredContent.estimatedRemainingSeconds, 600, 30);
    expect(Date.parse(forecast.structuredContent.completionAt) - now).toBeGreaterThan(590_000);
    expect(Date.parse(forecast.structuredContent.completionAt) - now).toBeLessThan(640_000);
    expect(forecast.structuredContent.coverage).toMatchObject({ requestedSeconds: 600, complete: true, partial: false });
    expect(forecast.structuredContent.coverage.seconds).toBeGreaterThanOrEqual(600);
    expect(forecast.structuredContent.coverage.seconds).toBeLessThan(900);
    expect(forecast.structuredContent.units.rate).toBe("units/second");

    // No arrival series: assume no new work arrives and drain at the completion rate.
    const noArrival = await rpc(main.key, "estimate_queue_completion", {
      backlog: "whois_pending",
      completion: "whois_completed",
      lookback: "10m",
    });
    expect(noArrival.structuredContent).toMatchObject({ status: "ok", arrivalRate: null });
    expectNear(noArrival.structuredContent.completionRate, 2, 0.05);
    expectNear(noArrival.structuredContent.netDrainRate, 2, 0.05);
    expectNear(noArrival.structuredContent.estimatedRemainingSeconds, 450, 25);
    expect(noArrival.structuredContent.assumptions.join(" ")).toMatch(/no new work/i);

    // Legacy sample-style events carry their amount in valueSum; explicit increments use total.
    const legacy = await rpc(main.key, "estimate_queue_completion", {
      backlog: "whois_pending",
      completion: "legacy_completed",
      completionMetric: "valueSum",
      lookback: "10m",
    });
    expect(legacy.structuredContent).toMatchObject({ status: "ok" });
    expectNear(legacy.structuredContent.completionRate, 2, 0.05);
    expectNear(legacy.structuredContent.estimatedRemainingSeconds, 450, 25);
    const legacyTotal = await rpc(main.key, "estimate_queue_completion", {
      backlog: "whois_pending",
      completion: "legacy_completed",
      completionMetric: "total",
      lookback: "10m",
    });
    expectNear(legacyTotal.structuredContent.completionRate, 1, 0.02);

    // A fresh zero backlog is complete, not missing data.
    const zero = await makeBucket("queue-zero");
    expect((await zero.send([{ name: "whois_pending", type: "gauge", value: 0, expectedInterval: "5m", ts: now }])).status).toBe(202);
    const zeroForecast = await rpc(zero.key, "estimate_queue_completion", { backlog: "whois_pending", completion: "whois_completed", lookback: "10m" });
    expect(zeroForecast.isError).toBeFalsy();
    expect(zeroForecast.structuredContent).toMatchObject({ status: "ok", available: true, backlog: 0, estimatedRemainingSeconds: 0 });
    expect(Date.parse(zeroForecast.structuredContent.completionAt)).toBeGreaterThanOrEqual(now);
    const missing = await rpc(zero.key, "estimate_queue_completion", { backlog: "missing_pending", completion: "whois_completed", lookback: "10m" });
    expect(missing.structuredContent).toMatchObject({ status: "unavailable", available: false, backlog: null });

    // Stalled consumers: a completion counter with zero throughput does not drain the backlog.
    const stalled = await makeBucket("queue-stalled");
    expect(
      (await stalled.send([
        { name: "whois_pending", type: "gauge", value: 100, expectedInterval: "5m", ts: now },
        { name: "whois_completed", type: "counter", value: 0, ts },
      ])).status,
    ).toBe(202);
    const stalledForecast = await rpc(stalled.key, "estimate_queue_completion", { backlog: "whois_pending", completion: "whois_completed", lookback: "10m" });
    expect(stalledForecast.structuredContent).toMatchObject({
      status: "non_draining",
      available: true,
      draining: false,
      completionRate: 0,
      arrivalRate: null,
      netDrainRate: 0,
      estimatedRemainingSeconds: null,
      completionAt: null,
    });

    // Rising backlog: arrivals exceed completions, so the forecast is non-draining and has no completion time.
    const rising = await makeBucket("queue-rising");
    await rising.sendAll([
      { name: "whois_pending", type: "gauge", value: 100, expectedInterval: "5m", ts: now },
      ...steadyAggregates("whois_completed", 1),
      ...steadyAggregates("whois_arrived", 2),
    ]);
    const risingForecast = await rpc(rising.key, "estimate_queue_completion", {
      backlog: "whois_pending",
      completion: "whois_completed",
      arrival: "whois_arrived",
      lookback: "10m",
    });
    expect(risingForecast.structuredContent).toMatchObject({ status: "non_draining", draining: false });
    expectNear(risingForecast.structuredContent.completionRate, 1, 0.03);
    expectNear(risingForecast.structuredContent.arrivalRate, 2, 0.05);
    expectNear(risingForecast.structuredContent.netDrainRate, -1, 0.08);

    // A stale backlog reading is unavailable.
    const stale = await makeBucket("queue-stale");
    expect(
      (await stale.send([{ name: "whois_pending", type: "gauge", value: 50, expectedInterval: "1ms", ts: now - 1_000 }])).status,
    ).toBe(202);
    const staleForecast = await rpc(stale.key, "estimate_queue_completion", { backlog: "whois_pending", completion: "whois_completed", lookback: "10m" });
    expect(staleForecast.isError).toBeFalsy();
    expect(staleForecast.structuredContent).toMatchObject({ status: "unavailable", available: false, backlog: null, reasonCode: "stale_backlog" });

    // Cross-bucket denial uses the key's own scope, and a missing bucket is still an MCP error.
    const denied = await rpc(main.key, "estimate_queue_completion", { backlog: "whois_pending", completion: "whois_completed", lookback: "10m" }, "queue-zero");
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toMatch(/only/i);

    // A project key can forecast over its moved buckets without naming one.
    expect((await admin("/v1/projects/queue-proj", { method: "PUT", body: JSON.stringify({ buckets: ["queue-main"] }) })).status).toBeLessThan(300);
    const projectKey = ((await (await admin("/v1/projects/queue-proj/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const projectForecast = await rpc(projectKey, "estimate_queue_completion", {
      backlog: "whois_pending",
      completion: "whois_completed",
      arrival: "whois_arrived",
      lookback: "10m",
    });
    expect(projectForecast.structuredContent).toMatchObject({ status: "ok", backlog: 900 });
    expectNear(projectForecast.structuredContent.completionRate, 2, 0.05);
    expectNear(projectForecast.structuredContent.arrivalRate, 0.5, 0.02);
    expectNear(projectForecast.structuredContent.estimatedRemainingSeconds, 600, 30);

    const stalePart = await makeBucket("queue-part-stale");
    expect(
      (await stalePart.send([{ name: "whois_pending", type: "gauge", value: 6000, ts: now - 5 * 24 * 60 * 60_000 }])).status,
    ).toBe(202);
    expect((await admin("/v1/projects/queue-proj", { method: "PUT", body: JSON.stringify({ buckets: ["queue-main", "queue-part-stale"] }) })).status).toBeLessThan(300);
    const projectSeries = await fetch(`${base}/v1/projects/queue-proj/series?name=whois_pending&range=1h`, {
      headers: { authorization: `Bearer ${projectKey}` },
    });
    expect(projectSeries.status).toBe(200);
    const mergedBacklog = (await projectSeries.json()) as {
      state: string;
      lastValueContributors?: { bucket: string; lastValue: number; state: string; lastSeenAt: string | null }[];
    };
    expect(mergedBacklog.state).toBe("fresh");
    expect(mergedBacklog.lastValueContributors?.map((c) => [c.bucket, c.lastValue, c.state])).toEqual([
      ["queue-main", 900, "fresh"],
      ["queue-part-stale", 6000, "unmonitored"],
    ]);
    const staleProjectForecast = await rpc(projectKey, "estimate_queue_completion", {
      backlog: "whois_pending",
      completion: "whois_completed",
      arrival: "whois_arrived",
      lookback: "1h",
    });
    expect(staleProjectForecast.structuredContent).toMatchObject({ status: "unavailable", available: false, backlog: null, reasonCode: "stale_backlog" });
    expect(staleProjectForecast.structuredContent.reason).toContain('bucket "queue-part-stale"');

    const solo = await makeBucket("queue-solo-fresh");
    await solo.sendAll([
      { name: "whois_pending", type: "gauge", value: 50, expectedInterval: "5m", ts: now },
      ...steadyAggregates("whois_completed", 1),
    ]);
    await makeBucket("queue-never-reporting");
    expect(
      (await admin("/v1/buckets/queue-never-reporting/monitoring", {
        method: "PUT",
        body: JSON.stringify({ name: "whois_pending", type: "gauge", expectedInterval: "5m" }),
      })).status,
    ).toBe(200);
    expect((await admin("/v1/projects/queue-missing-proj", { method: "PUT", body: JSON.stringify({ buckets: ["queue-solo-fresh", "queue-never-reporting"] }) })).status).toBeLessThan(300);
    const missingProjectKey = ((await (await admin("/v1/projects/queue-missing-proj/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const missingProjectSeries = (await (await fetch(`${base}/v1/projects/queue-missing-proj/series?name=whois_pending&range=1h`, {
      headers: { authorization: `Bearer ${missingProjectKey}` },
    })).json()) as { state: string; lastValueContributors?: { bucket: string }[] };
    expect(missingProjectSeries.state).toBe("stale");
    expect(missingProjectSeries.lastValueContributors?.map((c) => c.bucket)).toEqual(["queue-solo-fresh"]);
    const missingBucketForecast = await rpc(missingProjectKey, "estimate_queue_completion", {
      backlog: "whois_pending",
      completion: "whois_completed",
      lookback: "10m",
    });
    expect(missingBucketForecast.structuredContent).toMatchObject({ status: "ok", available: true, backlog: 50 });
    expectNear(missingBucketForecast.structuredContent.completionRate, 1, 0.03);
    expectNear(missingBucketForecast.structuredContent.estimatedRemainingSeconds, 50, 5);

    // A brand-new metric has only the time since its first event, never the whole lookback as zero throughput.
    const fresh = await makeBucket("queue-new-metric");
    expect(
      (await fresh.send([
        { name: "new_pending", type: "gauge", value: 3600, ts: now },
        { name: "new_completed", value: 600, ts: now - 60_000 },
      ])).status,
    ).toBe(202);
    const freshForecast = await rpc(fresh.key, "estimate_queue_completion", {
      backlog: "new_pending",
      completion: "new_completed",
      completionMetric: "valueSum",
      lookback: "30d",
    });
    expect(freshForecast.isError).toBeFalsy();
    const freshContent = freshForecast.structuredContent;
    expect(freshContent.coverage).toMatchObject({ requestedSeconds: 30 * 86_400, complete: false, partial: true });
    expect(freshContent.coverage.seconds).toBeLessThan(30 * 86_400);
    if (freshContent.status === "ok") {
      expect(freshContent.coverage.seconds).toBeLessThan(86_400);
      expect(freshContent.estimatedRemainingSeconds).toBeLessThan(30 * 86_400);
    } else {
      expect(freshContent).toMatchObject({ status: "unavailable", available: false, reasonCode: "insufficient_history", completionRate: null });
    }
  });

  it("finds stale metrics and compares periods over MCP without writing", async () => {
    const keyOf = async (bucket: string) => ((await (await admin(`/v1/buckets/${bucket}`, { method: "PUT" })).json()) as { ingestKey: string }).ingestKey;
    const ingestA = await keyOf("stale-a");
    const ingestB = await keyOf("stale-b");
    expect((await admin("/v1/projects/stale-p", { method: "PUT", body: JSON.stringify({ buckets: ["stale-a", "stale-b"] }) })).status).toBeLessThan(300);
    const post = (key: string, events: unknown[]) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(events) });

    const now = Date.now();
    const minsAgo = (n: number) => now - n * 60_000;
    // Signups in the current hour and the one before: 5 against 4 in stale-a, 1 against 1 in stale-b.
    const signups = (count: number, startMin: number) => Array.from({ length: count }, (_, i) => ({ name: "signup", ts: minsAgo(startMin + i) }));
    expect((await post(ingestA, [...signups(5, 30), ...signups(4, 90), { name: "only_now", ts: minsAgo(20) }, { name: "only_now", ts: minsAgo(19) }, { name: "fresh_worker", ts: minsAgo(2), expectedInterval: "10m" }, { name: "stale_worker", ts: minsAgo(120), expectedInterval: "10m" }])).status).toBe(202);
    expect((await post(ingestB, [...signups(1, 25), ...signups(1, 85), { name: "stale_worker", ts: minsAgo(180), expectedInterval: "10m" }])).status).toBe(202);
    // Monitored events that never reported: never_seen, separate from stale.
    for (const name of ["quiet_worker", "never_one", "never_two", "never_three"]) {
      expect((await admin(`/v1/buckets/stale-a/monitoring`, { method: "PUT", body: JSON.stringify({ name, expectedInterval: "10m" }) })).status).toBe(200);
    }

    const readKeyA = ((await (await admin("/v1/buckets/stale-a/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const readKeyB = ((await (await admin("/v1/buckets/stale-b/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const projectKey = ((await (await admin("/v1/projects/stale-p/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;

    let id = 0;
    const call = async (token: string, name: string, args: unknown = {}) => {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
      });
      return ((await res.json()) as any).result;
    };
    const list = async (token: string) => ((await (await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/list" }),
    })).json()) as any).result.tools as any[];

    // Both are read-only tools a read key may call.
    const tools = Object.fromEntries((await list(readKeyA)).map((t) => [t.name, t]));
    expect(tools.find_stale_metrics.annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.compare_periods.annotations).toMatchObject({ readOnlyHint: true });

    // Stale and never-seen rows, with fresh and unmonitored events left out.
    const found = await call(readKeyA, "find_stale_metrics");
    expect(found.isError).toBeFalsy();
    expect(found.structuredContent.totals).toEqual({ stale: 1, neverSeen: 4 });
    const rows = found.structuredContent.metrics as any[];
    expect(rows.map((r) => r.name).sort()).toEqual(["never_one", "never_three", "never_two", "quiet_worker", "stale_worker"]);
    const staleRow = rows.find((r) => r.name === "stale_worker")!;
    expect(staleRow).toMatchObject({ bucket: "stale-a", state: "stale", expectedIntervalMs: 600_000, graceMs: 0 });
    expect(Date.parse(staleRow.lastSeenAt)).toBe(minsAgo(120));
    expect(staleRow.ageMs).toBeGreaterThanOrEqual(120 * 60_000);
    expect(Date.parse(staleRow.staleAt)).toBe(minsAgo(110));
    // Stale sorts before never-seen; a never-seen row has no last seen time or age.
    expect(rows[0]!.name).toBe("stale_worker");
    const quiet = rows.find((r) => r.name === "quiet_worker")!;
    expect(quiet).toMatchObject({ state: "never_seen", lastSeenAt: null, ageMs: null, staleAt: null });
    // The text content is a short summary, not the result JSON.
    expect(found.content[0].text).toBe("1 stale, 4 never seen; showing 5.");
    expect(found.content[0].text).not.toContain("{");
    expect(found.structuredContent.nextCursor).toBeNull();

    // Pages do not overlap and together cover every row.
    const page1 = await call(readKeyA, "find_stale_metrics", { limit: 2 });
    expect(page1.structuredContent.metrics).toHaveLength(2);
    expect(page1.structuredContent.nextCursor).not.toBeNull();
    expect(page1.content[0].text).toContain("more with nextCursor");
    const page2 = await call(readKeyA, "find_stale_metrics", { limit: 2, cursor: page1.structuredContent.nextCursor });
    const page3 = await call(readKeyA, "find_stale_metrics", { limit: 2, cursor: page2.structuredContent.nextCursor });
    const paged = [...page1.structuredContent.metrics, ...page2.structuredContent.metrics, ...page3.structuredContent.metrics].map((r: any) => r.name);
    expect(paged.sort()).toEqual(rows.map((r) => r.name).sort());
    expect(new Set(paged).size).toBe(paged.length);
    expect(page3.structuredContent.nextCursor).toBeNull();
    expect((await call(readKeyA, "find_stale_metrics", { cursor: "not-a-cursor" })).isError).toBe(true);

    // The name filter keeps exactly one event.
    const only = await call(readKeyA, "find_stale_metrics", { name: "quiet_worker" });
    expect(only.structuredContent.metrics.map((r: any) => r.name)).toEqual(["quiet_worker"]);
    expect((await call(readKeyA, "find_stale_metrics", { name: "fresh_worker" })).structuredContent.metrics).toEqual([]);

    // A project key sees each bucket's rows with the bucket they belong to.
    const projectRows = (await call(projectKey, "find_stale_metrics")).structuredContent.metrics as any[];
    const projectStale = projectRows.filter((r) => r.name === "stale_worker");
    expect(projectStale.map((r) => r.bucket).sort()).toEqual(["stale-a", "stale-b"]);
    expect(projectStale.find((r) => r.bucket === "stale-b")!.state).toBe("stale");

    // compare_periods matches what the dashboard's pinned-stat comparison computes.
    await admin("/v1/buckets/stale-a/stats", { method: "POST", body: JSON.stringify({ label: "Signups", name: "signup" }) });
    const pinned = (await (await admin("/v1/buckets/stale-a/stats?range=1h&compare=previous")).json()) as { stats: { label: string; value: number; comparison: any }[] };
    const pinnedCmp = pinned.stats.find((st) => st.label === "Signups")!;
    const compared = await call(readKeyA, "compare_periods", { name: "signup", range: "1h" });
    expect(compared.isError).toBeFalsy();
    expect(compared.structuredContent.current.value).toBe(pinnedCmp.value);
    expect(compared.structuredContent.comparison).toMatchObject({
      baseline: pinnedCmp.comparison.baseline,
      difference: pinnedCmp.comparison.difference,
      relative: pinnedCmp.comparison.relative,
      unit: pinnedCmp.comparison.unit,
      incomplete: pinnedCmp.comparison.incomplete,
    });
    expect(compared.structuredContent.comparison).toMatchObject({ baseline: 4, difference: 1, unit: "percent", incomplete: false });
    expect(compared.structuredContent.comparison.relative).toBeCloseTo(0.25);
    expect(compared.structuredContent.current).toMatchObject({ value: 5, complete: true });
    expect(compared.structuredContent.windows).toHaveLength(1);
    expect(compared.structuredContent.windows[0]).toMatchObject({ value: 4, complete: true });
    expect(compared.structuredContent.caveats).toEqual([]);
    expect(compared.content[0].text).toContain("signup total: current 5, +1 against baseline 4 (+25%)");

    // A project adds its buckets' raw counts up before deriving the metric.
    const projectCmp = await call(projectKey, "compare_periods", { name: "signup", range: "1h" });
    expect(projectCmp.structuredContent.current.value).toBe(6);
    expect(projectCmp.structuredContent.comparison).toMatchObject({ baseline: 5, difference: 1 });
    expect(projectCmp.structuredContent.buckets).toEqual(["stale-a", "stale-b"]);

    // A subset of the project's buckets compares and lists monitors over that subset only.
    const asProject = (path: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${projectKey}` } });
    const subsetCmp = (await (await asProject("/v1/projects/stale-p/compare?name=signup&range=1h&compare=previous&buckets=stale-a")).json()) as any;
    expect(subsetCmp.buckets).toEqual(["stale-a"]);
    expect(subsetCmp.current.value).toBe(5);
    expect(subsetCmp.comparison.baseline).toBe(4);
    const subsetMonitors = (await (await asProject("/v1/projects/stale-p/monitoring?buckets=stale-b")).json()) as any;
    expect(subsetMonitors.buckets).toEqual(["stale-b"]);
    expect(new Set(subsetMonitors.monitors.map((m: any) => m.bucket))).toEqual(new Set(["stale-b"]));
    expect((await asProject("/v1/projects/stale-p/compare?name=signup&compare=previous&buckets=other")).status).toBe(400);

    // A zero baseline is a real comparison, but has no relative change.
    const zero = await call(readKeyA, "compare_periods", { name: "only_now", range: "1h" });
    expect(zero.structuredContent.comparison).toMatchObject({ baseline: 0, difference: 2, relative: null, incomplete: false });
    expect(zero.structuredContent.caveats.join(" ")).toContain("baseline is zero");

    // Rates compare in percentage points, never a relative percentage.
    const rate = await call(readKeyA, "compare_periods", { name: "signup", metric: "successRate", range: "1h" });
    expect(rate.structuredContent.current.value).toBeNull();
    expect(rate.structuredContent.comparison).toMatchObject({ baseline: null, difference: null, unit: "percentage-points" });
    expect(rate.structuredContent.caveats.join(" ")).toContain("no value");

    // Kept history that does not reach back makes the baseline unavailable instead of zero.
    expect((await admin("/v1/buckets/stale-a/retention", { method: "PUT", body: JSON.stringify({ raw: 0, "5m": 365, "1h": 365, "1d": 365 }) })).status).toBe(200);
    const filtered = await call(readKeyA, "compare_periods", { name: "signup", where: { plan: "pro" }, range: "1h" });
    expect(filtered.structuredContent.comparison).toMatchObject({ baseline: null, incomplete: true });
    expect(filtered.structuredContent.caveats.join(" ")).toContain("raw events");

    // Bad input, and keys may not leave their scope.
    expect((await call(readKeyA, "compare_periods", { name: "signup", metric: "nope" })).isError).toBe(true);
    expect((await call(readKeyA, "compare_periods", { name: "signup", compare: "off" })).isError).toBe(true);
    expect((await call(readKeyA, "compare_periods", { name: "signup", metric: "fail", status: "ok" })).isError).toBe(true);
    expect((await call(readKeyA, "compare_periods", {})).isError).toBe(true);
    expect((await call(readKeyA, "compare_periods", { bucket: "stale-b", name: "signup" })).isError).toBe(true);
    expect((await call(readKeyA, "find_stale_metrics", { bucket: "stale-b" })).isError).toBe(true);
    expect((await call(readKeyB, "compare_periods", { name: "signup", range: "1h" })).structuredContent.current.value).toBe(1);

    // Recover a worker on page one. Page two must still start with the same monitor.
    expect((await post(ingestA, [{ name: "stale_worker" }])).status).toBe(202);
    const resumed = await call(readKeyA, "find_stale_metrics", { limit: 2, cursor: page1.structuredContent.nextCursor });
    expect(resumed.structuredContent.metrics).toEqual(page2.structuredContent.metrics);
    expect((await call(readKeyA, "find_stale_metrics", { cursor: btoa("0") })).isError).toBe(true);
    expect((await call(readKeyA, "find_stale_metrics", { name: "invalid name" })).isError).toBe(true);
  });

  it("reads filtered correlations and deployment evidence over MCP through the real APIs", async () => {
    const created = (await (await admin("/v1/buckets/evidence", { method: "PUT" })).json()) as { ingestKey: string };
    const slot = 300_000;
    const last = Math.floor(Date.now() / slot) * slot;
    const first = last - 12 * slot;
    const events: Record<string, unknown>[] = [];
    for (let i = 0; i < 12; i++) {
      const ts = first + i * slot + 30_000;
      const phase = i % 2;
      events.push({ name: "ready_ips", type: "gauge", value: phase + 1, ts });
      for (let n = 0; n < phase + 1; n++) events.push({ name: "fetch", ok: false, ts, props: { provider: "webshare", status: 403 } });
      for (let n = 0; n < 2 - phase; n++) events.push({ name: "fetch", ok: true, ts, props: { provider: "webshare", status: 200 } });
    }
    expect((await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${created.ingestKey}` }, body: JSON.stringify(events) })).status).toBe(202);
    const readKey = ((await (await admin("/v1/buckets/evidence/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    let id = 0;
    const call = async (name: string, args: unknown) => {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${readKey}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
      });
      return ((await res.json()) as any).result;
    };

    const correlated = await call("get_metric_correlations", {
      range: "20m",
      interval: "5m",
      series: [
        { name: "ready_ips", metric: "lastValue" },
        { name: "fetch", metric: "fail", where: { provider: "webshare", status: 403 } },
        { name: "fetch", metric: "ok", where: { provider: "webshare" } },
      ],
    });
    expect(correlated.isError).toBeFalsy();
    expect(correlated.structuredContent.status).toBe("ok");
    expect(correlated.structuredContent.series).toMatchObject([
      { name: "ready_ips", source: "rollup" },
      { name: "fetch", metric: "fail", source: "raw" },
      { name: "fetch", metric: "ok", source: "raw" },
    ]);
    const coefficients = correlated.structuredContent.correlations.map((c: any) => c.coefficient);
    expect(coefficients[0]).toBeCloseTo(1);
    expect(coefficients[1]).toBeCloseTo(-1);
    expect(coefficients[2]).toBeCloseTo(-1);
    expect(correlated.structuredContent.correlations.every((c: any) => c.pairedSampleCount >= 3)).toBe(true);

    const deployAt = first + 10 * slot;
    const made = (await (await admin("/v1/buckets/evidence/marks", { method: "POST", body: JSON.stringify({ title: "Deploy evidence", at: deployAt }) })).json()) as { id: string };
    const compared = await call("compare_before_after_deploy", { id: made.id, name: "fetch", metric: "total", window: "10m", interval: "5m" });
    expect(compared.isError).toBeFalsy();
    expect(compared.structuredContent).toMatchObject({ status: "ok", causation: "not-established" });
    expect(compared.structuredContent.windows.before.compared).toEqual({ from: new Date(deployAt - 2 * slot).toISOString(), to: new Date(deployAt).toISOString() });
    expect(compared.structuredContent.windows.after.compared).toEqual({ from: new Date(deployAt).toISOString(), to: new Date(deployAt + 2 * slot).toISOString() });
    expect(compared.structuredContent.coverage).toMatchObject({ requestedSlots: 2, comparedSlots: 2, wallClock: "complete", complete: true });
    expect(compared.structuredContent.comparison.baseline).not.toBeNull();
    expect(compared.structuredContent.before.samples).toBeGreaterThan(0);
    expect(compared.structuredContent.after.samples).toBeGreaterThan(0);

    await admin("/v1/buckets/evidence-other", { method: "PUT" });
    const foreign = (await (await admin("/v1/buckets/evidence-other/marks", { method: "POST", body: JSON.stringify({ title: "Other deploy", at: deployAt }) })).json()) as { id: string };
    const denied = await call("compare_before_after_deploy", { id: foreign.id, name: "fetch", metric: "total", window: "10m", interval: "5m" });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toMatch(/No authorized mark/);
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
    expect(list.projects.filter((p) => p.name === "shop")).toEqual([expect.objectContaining({ name: "shop", buckets: ["shop-web", "shop-ios"] })]);
    expect(list.projects.find((p) => p.name === "shop")).not.toHaveProperty("generation");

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
    // A project key reaches its buckets directly too, read-only, and no other bucket.
    expect((await read("/v1/buckets/shop-web/names")).status).toBe(200);
    expect((await read("/v1/buckets/shop-web/events")).status).toBe(403);

    const page = await fetch(`${base}/embed/p/shop?key=${key.key}&name=checkout&title=Checkout`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<svg");
    expect((await fetch(`${base}/embed/p/other?key=${key.key}`)).status).toBe(401);

    // A bucket made inside a project; dropping one from the list would leave it without a project.
    const inside = await admin("/v1/buckets/shop-api?project=shop", { method: "PUT" });
    expect(inside.status).toBe(201);
    expect(((await inside.json()) as { project: string }).project).toBe("shop");
    const dropped = await put({ buckets: ["shop-web", "shop-ios"] });
    expect(dropped.status).toBe(409);
    expect(((await dropped.json()) as { error: { code: string; buckets: string[] } }).error).toMatchObject({ code: "buckets_need_project", buckets: ["shop-api"] });

    // Deleting a bucket takes it out of the project.
    expect((await admin("/v1/buckets/shop-ios", { method: "DELETE" })).status).toBe(200);
    expect((await admin("/v1/buckets/shop-api", { method: "DELETE" })).status).toBe(200);
    expect(((await (await admin("/v1/projects/shop")).json()) as { buckets: string[] }).buckets).toEqual(["shop-web"]);

    expect((await admin(`/v1/projects/shop/keys/${key.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await read("/v1/projects/shop/names")).status).toBe(401);
    // A project goes with its last bucket, and not before.
    expect((await admin("/v1/projects/shop", { method: "DELETE" })).status).toBe(409);
    expect((await admin("/v1/buckets/shop-web", { method: "DELETE" })).status).toBe(200);
    expect((await admin("/v1/projects/shop")).status).toBe(404);
  });
  it("lets manage keys change their scope and all-scope keys reach everything", async () => {
    await admin("/v1/buckets/acc-a", { method: "PUT" });
    await admin("/v1/buckets/acc-b", { method: "PUT" });
    await admin("/v1/projects/acc", { method: "PUT", body: JSON.stringify({ buckets: ["acc-a"] }) });
    const as = (key: string) => (path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });
    const make = async (path: string, body: unknown) => {
      const res = await admin(path, { method: "POST", body: JSON.stringify(body) });
      expect(res.status).toBe(201);
      return (await res.json()) as { id: string; key: string; access: string };
    };
    const stat = { method: "POST", body: JSON.stringify({ label: "Runs", name: "run" }) };

    // Manage keys go nowhere near embeds and take no origins.
    expect((await admin("/v1/buckets/acc-a/keys", { method: "POST", body: JSON.stringify({ access: "write" }) })).status).toBe(400);
    expect((await admin("/v1/buckets/acc-a/keys", { method: "POST", body: JSON.stringify({ access: "manage", origins: ["https://example.com"] }) })).status).toBe(400);

    const bucketKey = await make("/v1/buckets/acc-a/keys", { access: "manage" });
    expect(bucketKey.access).toBe("manage");
    const bk = as(bucketKey.key);
    expect((await bk("/v1/buckets/acc-a/stats", stat)).status).toBe(201);
    expect((await bk("/v1/buckets/acc-a/events")).status).toBe(200);
    expect((await bk("/v1/buckets/acc-b/stats", stat)).status).toBe(401);
    expect((await bk("/v1/buckets")).status).toBe(403);
    expect((await bk("/v1/projects/acc/names")).status).toBe(403);
    expect((await bk("/v1/settings/retention")).status).toBe(403);
    const embed = await fetch(`${base}/embed/acc-a?key=${bucketKey.key}&name=run`);
    expect(embed.status).toBe(403);

    const projectKey = as((await make("/v1/projects/acc/keys", { access: "manage" })).key);
    const projectStat = await projectKey("/v1/buckets/acc-a/stats", stat);
    expect(projectStat.status).toBe(201);
    const projectStatId = ((await projectStat.json()) as { id: string }).id;
    // Deleting a child object updates the bucket; it is not deleting the bucket itself.
    expect((await projectKey(`/v1/buckets/acc-a/stats/${projectStatId}`, { method: "DELETE" })).status).toBe(200);
    expect((await projectKey("/v1/buckets/acc-b/stats", stat)).status).toBe(403);
    expect((await projectKey("/v1/buckets/acc-a", { method: "DELETE" })).status).toBe(403);
    expect((await projectKey("/v1/projects/acc", { method: "PUT", body: JSON.stringify({ buckets: ["acc-a", "acc-b"] }) })).status).toBe(403);
    expect((await projectKey("/v1/projects/acc/marks", { method: "POST", body: JSON.stringify({ title: "Deploy" }) })).status).toBe(201);
    expect((await projectKey("/v1/projects")).status).toBe(403);

    // Only the admin token makes all-scope keys.
    expect((await bk("/v1/keys")).status).toBe(403);
    const reader = await make("/v1/keys", { label: "Reader" });
    expect(reader.key).toMatch(/^ocg_[0-9a-f]{64}$/);
    const manager = await make("/v1/keys", { label: "Agent", access: "manage" });
    const listed = (await (await admin("/v1/keys")).json()) as { keys: { id: string; label: string; access: string }[] };
    expect(listed.keys.filter((k) => k.label === "Reader" || k.label === "Agent").map((k) => k.access).sort()).toEqual(["manage", "read"]);
    expect(JSON.stringify(listed)).not.toContain(manager.key);
    expect((await as(manager.key)("/v1/keys")).status).toBe(403);

    const r = as(reader.key);
    expect((await r("/v1/buckets")).status).toBe(200);
    expect((await r("/v1/buckets/acc-b/names")).status).toBe(200);
    expect((await r("/v1/buckets/acc-b/stats", stat)).status).toBe(403);
    expect((await r("/v1/settings/retention")).status).toBe(200);
    expect((await r("/v1/settings/retention", { method: "PUT", body: "{}" })).status).toBe(403);

    // A manage key reaches buckets and projects made after it, and makes them.
    const m = as(manager.key);
    expect((await m("/v1/buckets/acc-new", { method: "PUT" })).status).toBe(201);
    expect((await m("/v1/buckets/acc-new/stats", stat)).status).toBe(201);
    // The new bucket came with a project of its own name.
    expect((await m("/v1/projects/acc-new", { method: "PUT", body: JSON.stringify({ buckets: ["acc-new", "acc-b"] }) })).status).toBe(200);
    expect((await m("/v1/projects/acc-new/names")).status).toBe(200);

    expect((await admin(`/v1/keys/${manager.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await m("/v1/buckets")).status).toBe(401);
    expect((await as("ocg_" + "0".repeat(64))("/v1/buckets")).status).toBe(401);
  });

  it("limits a workspace key to the projects and buckets picked for it", async () => {
    for (const b of ["lim-a", "lim-b", "lim-c", "lim-d"]) await admin(`/v1/buckets/${b}`, { method: "PUT" });
    await admin("/v1/projects/lim-p", { method: "PUT", body: JSON.stringify({ buckets: ["lim-a"] }) });
    await admin("/v1/projects/lim-q", { method: "PUT", body: JSON.stringify({ buckets: ["lim-d"] }) });
    const post = (body: unknown) => admin("/v1/keys", { method: "POST", body: JSON.stringify(body) });
    const as = (key: string) => (path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });

    // Names must exist, at least one is needed, and bucket and project keys take no scope.
    expect((await post({ projects: ["lim-nope"] })).status).toBe(404);
    expect((await post({ buckets: ["lim-nope"] })).status).toBe(404);
    expect((await post({ projects: [], buckets: [] })).status).toBe(400);
    expect((await post({ buckets: ["Bad Name"] })).status).toBe(400);
    expect((await admin("/v1/buckets/lim-a/keys", { method: "POST", body: JSON.stringify({ buckets: ["lim-b"] }) })).status).toBe(400);

    const res = await post({ label: "Picked", access: "manage", projects: ["lim-p"], buckets: ["lim-b"] });
    expect(res.status).toBe(201);
    const made = (await res.json()) as { id: string; key: string; scope: { projects: string[]; buckets: string[] } };
    expect(made.key).toMatch(/^ocg_[0-9a-f]{64}$/);
    expect(made.scope).toEqual({ projects: ["lim-p"], buckets: ["lim-b"] });
    const listed = (await (await admin("/v1/keys")).json()) as { keys: { id: string; scope: unknown }[] };
    expect(listed.keys.find((k) => k.id === made.id)?.scope).toEqual({ projects: ["lim-p"], buckets: ["lim-b"] });

    const k = as(made.key);
    const stat = { method: "POST", body: JSON.stringify({ label: "Runs", name: "run" }) };
    // Its bucket, its project, and the project's buckets.
    expect((await k("/v1/buckets/lim-b/names")).status).toBe(200);
    const limitedStat = await k("/v1/buckets/lim-a/stats", stat);
    expect(limitedStat.status).toBe(201);
    const limitedStatId = ((await limitedStat.json()) as { id: string }).id;
    expect((await k(`/v1/buckets/lim-a/stats/${limitedStatId}`, { method: "DELETE" })).status).toBe(200);
    expect((await k("/v1/projects/lim-p/overview?range=24h")).status).toBe(200);
    // Nothing else, and nothing that widens its reach.
    expect((await k("/v1/buckets/lim-c/names")).status).toBe(403);
    expect((await k("/v1/buckets/lim-d/names")).status).toBe(403);
    expect((await k("/v1/projects/lim-q/names")).status).toBe(403);
    expect((await k("/v1/buckets/lim-new", { method: "PUT" })).status).toBe(403);
    expect((await k("/v1/buckets/lim-b", { method: "DELETE" })).status).toBe(403);
    expect((await k("/v1/projects/lim-p", { method: "PUT", body: JSON.stringify({ buckets: ["lim-a", "lim-c"] }) })).status).toBe(403);
    expect((await k("/v1/settings/retention")).status).toBe(403);
    expect((await k("/v1/keys")).status).toBe(403);
    // Lists show only what it reaches.
    const buckets = ((await (await k("/v1/buckets")).json()) as { buckets: { name: string }[] }).buckets.map((b) => b.name).sort();
    expect(buckets).toEqual(["lim-a", "lim-b"]);
    const projects = ((await (await k("/v1/projects")).json()) as { projects: { name: string }[] }).projects.map((p) => p.name);
    expect(projects).toEqual(["lim-p"]);

    // A bucket added to its project later is covered at once.
    await admin("/v1/projects/lim-p", { method: "PUT", body: JSON.stringify({ buckets: ["lim-a", "lim-c"] }) });
    expect((await k("/v1/buckets/lim-c/names")).status).toBe(200);

    // Over MCP it takes a bucket or project from its scope, and cannot make buckets.
    const rpc = async (method: string, params?: unknown) =>
      ((await (await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      })).json()) as any);
    const names = ((await rpc("tools/list")).result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toContain("list_buckets");
    expect(names).not.toContain("create_bucket");
    const ok = (await rpc("tools/call", { name: "list_events", arguments: { bucket: "lim-b" } })).result;
    expect(ok.isError).toBeFalsy();
    const no = (await rpc("tools/call", { name: "list_events", arguments: { bucket: "lim-d" } })).result;
    expect(no.isError).toBe(true);

    expect((await admin(`/v1/keys/${made.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await k("/v1/buckets/lim-b/names")).status).toBe(401);
  });

  it("embeds charts with a read-only workspace key on its origins", async () => {
    for (const b of ["emb-a", "emb-b", "emb-c"]) await admin(`/v1/buckets/${b}`, { method: "PUT" });
    await admin("/v1/projects/emb-p", { method: "PUT", body: JSON.stringify({ buckets: ["emb-a"] }) });
    await admin("/v1/projects/emb-q", { method: "PUT", body: JSON.stringify({ buckets: ["emb-b", "emb-c"] }) });
    const post = (body: unknown) => admin("/v1/keys", { method: "POST", body: JSON.stringify(body) });
    // Embeds carry the key in the page, so a manage key cannot list origins.
    expect((await post({ access: "manage", origins: ["https://example.com"] })).status).toBe(400);
    const res = await post({ projects: ["emb-p"], buckets: ["emb-b"], origins: ["https://example.com"] });
    expect(res.status).toBe(201);
    const made = (await res.json()) as { id: string; key: string; origins: string[] };
    expect(made.origins).toEqual(["https://example.com"]);
    const listed = (await (await admin("/v1/keys")).json()) as { keys: { id: string; origins: string[] | null }[] };
    expect(listed.keys.find((k) => k.id === made.id)?.origins).toEqual(["https://example.com"]);

    const embed = (path: string) => fetch(`${base}/embed/${path}?key=${made.key}`);
    const page = await embed("emb-a");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("https://example.com");
    expect((await embed("emb-b")).status).toBe(200);
    expect((await embed("p/emb-p")).status).toBe(200);
    // Outside its reach, or a project it reaches only part of.
    expect((await embed("emb-c")).status).toBe(403);
    expect((await embed("p/emb-q")).status).toBe(403);

    const manager = ((await (await post({ access: "manage" })).json()) as { key: string }).key;
    expect((await fetch(`${base}/embed/emb-a?key=${manager}`)).status).toBe(403);
    expect((await admin(`/v1/keys/${made.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await embed("emb-a")).status).toBe(401);
  });

  it("loads a whole dashboard view in one overview request", async () => {
    const make = async (bucket: string, events: unknown[]) => {
      const { ingestKey } = (await (await admin(`/v1/buckets/${bucket}`, { method: "PUT" })).json()) as { ingestKey: string };
      expect((await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify(events) })).status).toBe(202);
    };
    await make("ov-a", [{ name: "pay", ok: true }, { name: "pay", ok: false, reason: "declined" }, { name: "visit", distinctId: "u1" }]);
    await make("ov-b", [{ name: "pay", ok: false, reason: "declined" }, { name: "visit", distinctId: "u2" }]);
    await make("ov-pv", [{ name: "$pv", ip: "203.0.113.7" }, { name: "$pv", ip: "203.0.113.7" }, { name: "$pv", ip: "203.0.113.8" }]);
    expect((await admin("/v1/buckets/ov-a/stats", { method: "POST", body: JSON.stringify({ label: "Pays", name: "pay", status: "all" }) })).status).toBe(201);
    expect((await admin("/v1/projects/ov", { method: "PUT", body: JSON.stringify({ buckets: ["ov-a", "ov-b"] }) })).status).toBe(201);

    type Overview = {
      series: { summary: { total: number } }; prev: { summary: { total: number } };
      names: { name: string; total: number }[]; perEvent: { name: string; series: { summary: { total: number } } }[];
      reasons: { name: string; fail: number; rows: { key: string; total: number }[] } | null;
      recent: { name: string }[] | null; stats: { stats: { label: string; value: number }[] } | null; uv: unknown; uvFrom: string;
      uvRange: { total: number; names: { name: string; uniques: number }[] } | null;
      pv: { interval: string; points: { total: number; uniques: number | null }[] } | null;
    };
    const one = (await (await admin("/v1/buckets/ov-a/overview?range=24h")).json()) as Overview;
    expect(one.series.summary.total).toBe(3);
    expect(one.prev.summary.total).toBe(0);
    expect(one.names.map((n) => [n.name, n.total])).toEqual([["pay", 2], ["visit", 1]]);
    expect(one.perEvent.map((e) => [e.name, e.series.summary.total])).toEqual([["pay", 2], ["visit", 1]]);
    expect(one.reasons).toMatchObject({ name: "pay", fail: 1, rows: [expect.objectContaining({ key: "declined", total: 1 })] });
    expect(one.recent).toHaveLength(3);
    expect(one.stats!.stats.map((st) => [st.label, st.value])).toEqual([["Pays", 2]]);
    expect(one.uv).toBeDefined();
    expect(Date.parse(one.uvFrom)).not.toBeNaN();
    // A day or less counts the range's own visitors; a week adds up the daily counts instead.
    expect(one.uvRange).toEqual({ total: 1, names: [{ name: "visit", uniques: 1 }, { name: "pay", uniques: 0 }] });
    expect(((await (await admin("/v1/buckets/ov-a/overview?range=7d")).json()) as Overview).uvRange).toBeNull();
    expect((await admin("/v1/buckets/nope/overview")).status).toBe(404);

    // $pv comes per UTC day with its visitors, over at least a week, for its card's two lines.
    const pv = ((await (await admin("/v1/buckets/ov-pv/overview?range=24h")).json()) as Overview).pv!;
    expect(pv.interval).toBe("1d");
    expect(pv.points.length).toBeGreaterThanOrEqual(7);
    expect(pv.points.at(-1)).toMatchObject({ total: 3, uniques: 2 });
    expect(one.pv!.points.at(-1)).toMatchObject({ total: 0 });

    // Gauges outside the 12 busiest events still come with their series, for their cards.
    await make("ov-g", [...Array.from({ length: 13 }, (_, i) => Array(2).fill({ name: `e${i}` })).flat(), { name: "mem", type: "gauge", value: 7 }]);
    const g = (await (await admin("/v1/buckets/ov-g/overview?range=24h")).json()) as Overview & { perEvent: { name: string; series: { summary: { lastValue: number } } }[] };
    expect(g.perEvent).toHaveLength(13);
    expect(g.perEvent.at(-1)).toMatchObject({ name: "mem", series: { summary: { lastValue: 7 } } });

    const proj = (await (await admin("/v1/projects/ov/overview?range=24h&name=pay")).json()) as Overview;
    expect(proj.series.summary.total).toBe(3);
    expect(proj.perEvent.map((e) => [e.name, e.series.summary.total])).toEqual([["pay", 3], ["visit", 2]]);
    expect(proj.reasons).toMatchObject({ name: "pay", fail: 2 });
    expect(proj.uvRange).toEqual({ total: 2, names: [{ name: "visit", uniques: 2 }, { name: "pay", uniques: 0 }] });
    expect((await admin("/v1/projects/nope/overview")).status).toBe(404);

    // buckets= narrows a project's reads to some of its buckets.
    const narrow = (await (await admin("/v1/projects/ov/overview?range=24h&name=pay&buckets=ov-b")).json()) as Overview;
    expect(narrow.series.summary.total).toBe(1);
    expect(narrow.perEvent.map((e) => [e.name, e.series.summary.total])).toEqual([["pay", 1], ["visit", 1]]);
    const both = (await (await admin("/v1/projects/ov/overview?range=24h&name=pay&buckets=ov-a,ov-b")).json()) as Overview;
    expect(both.series.summary.total).toBe(3);
    const names = (await (await admin("/v1/projects/ov/names?buckets=ov-a")).json()) as { names: { name: string; total: number }[] };
    expect(names.names.map((n) => [n.name, n.total])).toEqual([["pay", 2], ["visit", 1]]);
    expect((await admin("/v1/projects/ov/overview?buckets=ov-g")).status).toBe(400);

    // A read key gets the aggregates and stats, not raw recent events.
    const key = ((await (await admin("/v1/buckets/ov-a/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const viaKey = await fetch(`${base}/v1/buckets/ov-a/overview?range=24h`, { headers: { authorization: `Bearer ${key}` } });
    expect(viaKey.status).toBe(200);
    expect(viaKey.headers.get("access-control-allow-origin")).toBe("*");
    const read = (await viaKey.json()) as Overview;
    expect(read.recent).toBeNull();
    expect(read.stats!.stats).toHaveLength(1);
    expect((await fetch(`${base}/v1/buckets/ov-a/overview`)).status).toBe(401);

    // A public project answers without a token, with neither recent events nor stats.
    expect((await fetch(`${base}/v1/projects/ov/overview`)).status).toBe(401);
    expect((await admin("/v1/projects/ov/public", { method: "PUT", body: JSON.stringify({ public: true }) })).status).toBe(200);
    const pub = await fetch(`${base}/v1/projects/ov/overview?range=24h`);
    expect(pub.status).toBe(200);
    const open = (await pub.json()) as Overview;
    expect(open.series.summary.total).toBe(5);
    expect(open.recent).toBeNull();
    expect(open.stats).toBeNull();
  });

  it("opens a public project's dashboard and reads to anyone", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/pub-web", { method: "PUT" })).json()) as { ingestKey: string };
    await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify([{ name: "signup", ok: true }]) });
    expect((await admin("/v1/projects/pub", { method: "PUT", body: JSON.stringify({ buckets: ["pub-web"] }) })).status).toBe(201);

    // Private by default: no page, no anonymous reads.
    expect((await fetch(`${base}/p/pub`)).status).toBe(404);
    expect((await fetch(`${base}/v1/projects/pub/names`)).status).toBe(401);

    const setPublic = (on: unknown) => admin("/v1/projects/pub/public", { method: "PUT", body: JSON.stringify({ public: on }) });
    expect((await fetch(`${base}/v1/projects/pub/public`, { method: "PUT", body: JSON.stringify({ public: true }) })).status).toBe(401);
    expect((await setPublic("yes")).status).toBe(400);
    const made = await setPublic(true);
    expect(made.status).toBe(200);
    expect(await made.json()).toMatchObject({ name: "pub", public: true });

    const page = await fetch(`${base}/p/pub`);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const html = await page.text();
    expect(html).toContain("<title>pub · OpenCounter</title>");
    expect(html).toContain('const PUB = {"project":"pub","buckets":["pub-web"],"ranges":["1h","24h","7d","30d","90d"]};');

    const names = await fetch(`${base}/v1/projects/pub/names`);
    expect(names.status).toBe(200);
    expect(names.headers.get("access-control-allow-origin")).toBe("*");
    expect(((await names.json()) as { names: { name: string }[] }).names.map((n) => n.name)).toEqual(["signup"]);
    expect((await fetch(`${base}/v1/projects/pub/series?range=24h`)).status).toBe(200);
    expect((await fetch(`${base}/v1/projects/pub/marks`)).status).toBe(200);
    expect((await fetch(`${base}/v1/projects/pub/breakdown?name=signup`)).status).toBe(200);
    // Property breakdowns read raw events, so they stay behind a token.
    expect((await fetch(`${base}/v1/projects/pub/breakdown?name=signup&by=prop:plan`)).status).toBe(401);
    expect((await fetch(`${base}/v1/projects/pub/props?name=signup`)).status).toBe(401);
    expect((await admin("/v1/projects/pub/props?name=signup")).status).toBe(200);
    // Only the read endpoints: not the project, its keys or settings, nor its buckets' raw events.
    expect((await fetch(`${base}/v1/projects/pub`)).status).toBe(401);
    expect((await fetch(`${base}/v1/projects/pub/keys`)).status).toBe(401);
    expect((await fetch(`${base}/v1/projects/pub/retention`)).status).toBe(401);
    expect((await fetch(`${base}/v1/projects/pub/marks`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await fetch(`${base}/v1/buckets/pub-web/events`)).status).toBe(401);
    expect((await fetch(`${base}/v1/projects`)).status).toBe(401);

    // Sharing only some ranges: the others, and custom spans, are refused; no range means the default.
    const share = (ranges: unknown) => admin("/v1/projects/pub/public", { method: "PUT", body: JSON.stringify({ public: true, ranges }) });
    expect((await share([])).status).toBe(400);
    expect((await share(["2h"])).status).toBe(400);
    const narrowed = await share(["7d", "1h"]);
    expect(await narrowed.json()).toMatchObject({ public: true, publicRanges: ["1h", "7d"] });
    expect(await (await fetch(`${base}/p/pub`)).text()).toContain('"ranges":["1h","7d"]');
    expect((await fetch(`${base}/v1/projects/pub/series?range=1h`)).status).toBe(200);
    expect((await fetch(`${base}/v1/projects/pub/series?range=7d`)).status).toBe(200);
    const refused = await fetch(`${base}/v1/projects/pub/series?range=24h`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "range_not_shared" } });
    expect((await fetch(`${base}/v1/projects/pub/overview?range=30d`)).status).toBe(403);
    expect((await fetch(`${base}/v1/projects/pub/series?from=2026-01-01T00:00:00Z&range=1h`)).status).toBe(403);
    // Left out, the range is the shortest shared one here, since 24h is not shared.
    const dflt = (await (await fetch(`${base}/v1/projects/pub/overview`)).json()) as { from: string; to: string; prev: unknown; uv: unknown; stats: unknown };
    expect(Date.parse(dflt.to) - Date.parse(dflt.from)).toBeLessThanOrEqual(3_600_000 + 1);
    expect(dflt.prev).toBeNull();
    expect(dflt.stats).toBeNull();
    expect(dflt.uv).toBeNull();
    // The owner still reads everything, and turning it off and on keeps the chosen ranges.
    expect((await admin("/v1/projects/pub/series?range=24h")).status).toBe(200);
    expect((await setPublic(false)).status).toBe(200);
    expect(await (await setPublic(true)).json()).toMatchObject({ publicRanges: ["1h", "7d"] });
    expect(await (await share(["1h", "24h", "7d", "30d", "90d"])).json()).toMatchObject({ publicRanges: ["1h", "24h", "7d", "30d", "90d"] });
    expect((await fetch(`${base}/v1/projects/pub/series?from=${new Date(Date.now() - 7_200_000).toISOString()}`)).status).toBe(200);

    expect((await setPublic(false)).status).toBe(200);
    expect((await fetch(`${base}/p/pub`)).status).toBe(404);
    expect((await fetch(`${base}/v1/projects/pub/names`)).status).toBe(401);
    expect((await fetch(`${base}/p/Not_A_Name`)).status).toBe(404);
    expect((await admin("/v1/projects/nope/public", { method: "PUT", body: JSON.stringify({ public: true }) })).status).toBe(404);
  });

  it("shares chosen buckets and ranges through revocable share links", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/sh-web", { method: "PUT" })).json()) as { ingestKey: string };
    await admin("/v1/buckets/sh-api", { method: "PUT" });
    await admin("/v1/buckets/sh-other", { method: "PUT" });
    expect((await admin("/v1/projects/sh", { method: "PUT", body: JSON.stringify({ buckets: ["sh-web", "sh-api"] }) })).status).toBe(201);
    await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify({ events: [{ name: "signup" }] }) });
    let signupStat = "";
    for (const b of ["sh-web", "sh-api"]) {
      const made = await admin(`/v1/buckets/${b}/stats`, { method: "POST", body: JSON.stringify({ label: b === "sh-web" ? "Signups" : "API calls", name: "signup" }) });
      expect(made.status).toBe(201);
      if (b === "sh-web") signupStat = ((await made.json()) as { id: string }).id;
    }
    expect((await admin("/v1/buckets/sh-web/stats", { method: "POST", body: JSON.stringify({ label: "Signups double", formula: `${signupStat} * 2` }) })).status).toBe(201);

    const create = (body: unknown) => admin("/v1/projects/sh/shares", { method: "POST", body: JSON.stringify(body) });
    expect((await create({ buckets: [] })).status).toBe(400);
    expect((await create({ ranges: ["2h"] })).status).toBe(400);
    expect((await create({ label: "x".repeat(101) })).status).toBe(400);
    const outside = await create({ buckets: ["sh-other"] });
    expect(outside.status).toBe(400);
    expect(await outside.json()).toMatchObject({ error: { code: "unknown_buckets" } });

    const made = await create({ label: " investors ", buckets: ["sh-web"], ranges: ["7d", "1h"] });
    expect(made.status).toBe(201);
    const link = (await made.json()) as { id: string; token: string; url: string; label: string; buckets: string[] | null; ranges: string[] };
    expect(link).toMatchObject({ label: "investors", buckets: ["sh-web"], ranges: ["1h", "7d"] });
    expect(link.url).toMatch(/\/s\/[0-9a-f]{32}$/);
    const everything = (await (await create({})).json()) as { id: string; buckets: unknown; ranges: string[] };
    expect(everything).toMatchObject({ label: null, buckets: null, ranges: ["1h", "24h", "7d", "30d", "90d"] });
    const listed = (await (await admin("/v1/projects/sh/shares")).json()) as { shares: { id: string }[] };
    expect(listed.shares.map((x) => x.id).sort()).toEqual([link.id, everything.id].sort());

    // The page and the token show only the chosen buckets and ranges, without making the project public.
    const page = await fetch(`${base}/s/${link.token}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await page.text()).toContain('"ranges":["1h","7d"]');
    expect((await fetch(`${base}/p/sh`)).status).toBe(404);
    const bearer = { authorization: `Bearer ocs_${link.token}` };
    const read = (q: string) => fetch(`${base}/v1/projects/sh/${q}`, { headers: bearer });
    const ov = (await (await read("overview?range=1h")).json()) as { buckets: string[]; prev: unknown; stats: { stats: { bucket: string; label: string; value: number }[] } };
    expect(ov.buckets).toEqual(["sh-web"]);
    expect(ov.prev).toBeNull();
    // The stats the owner pinned show too, for the link's buckets only.
    expect(ov.stats.stats.map((st) => [st.bucket, st.label, st.value])).toEqual([
      ["sh-web", "Signups", 1],
      ["sh-web", "Signups double", 2],
    ]);
    const stats = (await (await read("stats?range=1h")).json()) as { stats: { bucket: string; label: string; metric: string }[] };
    expect(stats.stats.map((st) => [st.bucket, st.label, st.metric])).toEqual([
      ["sh-web", "Signups", "total"],
      ["sh-web", "Signups double", "formula"],
    ]);
    // Comparisons read before the shared range, so a share link's stats never carry one.
    const compared = (await (await read("stats?range=1h&compare=yesterday")).json()) as { stats: { label: string; comparison?: unknown }[] };
    expect(compared.stats.every((st) => st.comparison === undefined)).toBe(true);
    const comparedOv = (await (await read("overview?range=1h&compare=lastWeek")).json()) as { stats: { stats: { comparison?: unknown }[] } };
    expect(comparedOv.stats.stats.every((st) => st.comparison === undefined)).toBe(true);
    expect((await read("stats?range=24h")).status).toBe(403);
    expect((await fetch(`${base}/v1/projects/sh/stats`, { method: "POST", headers: bearer, body: "{}" })).status).toBe(403);
    expect(((await (await read("names?range=7d&buckets=sh-web,sh-api")).json()) as { buckets: string[] }).buckets).toEqual(["sh-web"]);
    expect((await read("overview?buckets=sh-api")).status).toBe(400);
    const notShared = await read("series?range=24h");
    expect(notShared.status).toBe(403);
    expect(await notShared.json()).toMatchObject({ error: { code: "range_not_shared" } });
    expect((await read("breakdown?by=plan&range=1h")).status).toBe(403);
    expect((await read("shares")).status).toBe(403);
    expect((await read("retention")).status).toBe(403);
    expect((await fetch(`${base}/v1/projects/other/overview`, { headers: bearer })).status).toBe(401);
    expect((await fetch(`${base}/v1/buckets/sh-web/series`, { headers: bearer })).status).toBe(401);
    expect((await fetch(`${base}/v1/projects/sh/overview`, { headers: { authorization: `Bearer ocs_${"0".repeat(32)}` } })).status).toBe(401);

    // Editing changes what it shows; it records when it was last used.
    const edited = await admin(`/v1/projects/sh/shares/${link.id}`, { method: "PUT", body: JSON.stringify({ buckets: null, ranges: ["24h"] }) });
    expect(await edited.json()).toMatchObject({ label: "investors", buckets: null, ranges: ["24h"] });
    expect(((await (await read("overview?range=24h")).json()) as { buckets: string[] }).buckets.sort()).toEqual(["sh-api", "sh-web"]);
    const used = (await (await admin("/v1/projects/sh/shares")).json()) as { shares: { id: string; lastUsedAt: string | null }[] };
    expect(used.shares.find((x) => x.id === link.id)?.lastUsedAt).not.toBeNull();
    expect((await admin("/v1/projects/sh/shares/sh_0000000000000000", { method: "PUT", body: "{}" })).status).toBe(404);

    // Read keys cannot manage links; revoking one stops it at once and leaves the others.
    const readKey = ((await (await admin("/v1/projects/sh/keys", { method: "POST", body: JSON.stringify({ access: "read" }) })).json()) as { key: string }).key;
    expect((await fetch(`${base}/v1/projects/sh/shares`, { headers: { authorization: `Bearer ${readKey}` } })).status).toBe(403);
    expect((await admin(`/v1/projects/sh/shares/${link.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await read("overview?range=24h")).status).toBe(401);
    expect((await fetch(`${base}/s/${link.token}`)).status).toBe(404);
    expect((await admin(`/v1/projects/sh/shares/${link.id}`, { method: "DELETE" })).status).toBe(404);
    expect(((await (await admin("/v1/projects/sh/shares")).json()) as { shares: unknown[] }).shares).toHaveLength(1);
  });

  it("shows live counts and the latest events on share links only when chosen", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/lv-web", { method: "PUT" })).json()) as { ingestKey: string };
    await admin("/v1/buckets/lv-api", { method: "PUT" });
    await admin("/v1/projects/lv", { method: "PUT", body: JSON.stringify({ buckets: ["lv-web", "lv-api"] }) });
    await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify({ events: [{ name: "signup", props: { plan: "pro" } }] }) });
    const create = async (body: unknown) => (await (await admin("/v1/projects/lv/shares", { method: "POST", body: JSON.stringify(body) })).json()) as { id: string; token: string; live: boolean };
    expect((await admin("/v1/projects/lv/shares", { method: "POST", body: JSON.stringify({ live: "yes" }) })).status).toBe(400);

    // Off by default: no tickets and no events, and the page polls.
    const plain = await create({ buckets: ["lv-web"] });
    expect(plain.live).toBe(false);
    const as = (sh: { token: string }) => ({ authorization: `Bearer ocs_${sh.token}` });
    const ticket = (sh: { token: string }, buckets: unknown) => fetch(`${base}/v1/live/tickets`, { method: "POST", headers: as(sh), body: JSON.stringify({ buckets }) });
    expect((await ticket(plain, ["lv-web"])).status).toBe(403);
    expect((await fetch(`${base}/v1/buckets/lv-web/events`, { headers: as(plain) })).status).toBe(401);
    expect(await (await fetch(`${base}/s/${plain.token}`)).text()).toContain('"live":false');

    // On: tickets and the latest events for its own buckets only, nothing else under the bucket.
    const live = await create({ buckets: ["lv-web"], live: true });
    expect(live.live).toBe(true);
    expect(await (await fetch(`${base}/s/${live.token}`)).text()).toContain('"live":true');
    expect((await ticket(live, ["lv-api"])).status).toBe(400);
    expect((await ticket(live, [])).status).toBe(400);
    expect((await ticket({ token: "0".repeat(32) }, ["lv-web"])).status).toBe(401);
    expect((await ticket(live, ["lv-web"])).status).toBe(201);
    const recent = await fetch(`${base}/v1/buckets/lv-web/events?limit=20`, { headers: as(live) });
    expect(recent.status).toBe(200);
    const { events } = (await recent.json()) as { events: { name: string; props: unknown }[] };
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: "signup", props: { plan: "pro" } });
    expect((await fetch(`${base}/v1/buckets/lv-web/events?limit=21`, { headers: as(live) })).status).toBe(400);
    expect((await fetch(`${base}/v1/buckets/lv-api/events`, { headers: as(live) })).status).toBe(403);
    expect((await fetch(`${base}/v1/buckets/lv-web/series`, { headers: as(live) })).status).toBe(403);
    expect((await fetch(`${base}/v1/buckets/lv-web/events`, { method: "DELETE", headers: as(live) })).status).toBe(403);

    // Turning it off stops both at once.
    const off = await admin(`/v1/projects/lv/shares/${live.id}`, { method: "PUT", body: JSON.stringify({ live: false }) });
    expect(await off.json()).toMatchObject({ live: false, buckets: ["lv-web"] });
    expect((await ticket(live, ["lv-web"])).status).toBe(403);
    expect((await fetch(`${base}/v1/buckets/lv-web/events`, { headers: as(live) })).status).toBe(401);
  });

  it("caps sockets opened through share links and keeps room for the owner's", async () => {
    await admin("/v1/buckets/lv-cap", { method: "PUT" });
    await admin("/v1/projects/lvc", { method: "PUT", body: JSON.stringify({ buckets: ["lv-cap"] }) });
    const sh = (await (await admin("/v1/projects/lvc/shares", { method: "POST", body: JSON.stringify({ live: true }) })).json()) as { token: string };
    const issue = async () => ((await (await fetch(`${base}/v1/live/tickets`, { method: "POST", headers: { authorization: `Bearer ocs_${sh.token}` }, body: JSON.stringify({ buckets: ["lv-cap"] }) })).json()) as { ticket: string }).ticket;
    const wsBase = base.replace(/^http/, "ws");
    // Node's WebSocket takes headers, so a client can send the header the worker uses inside.
    const open = (t: string, headers?: Record<string, string>) => new Promise<WebSocket | null>((resolve) => {
      const ws = new (WebSocket as unknown as new (u: string, o: unknown) => WebSocket)(`${wsBase}/v1/buckets/lv-cap/live?ticket=${t}`, headers ? { headers } : undefined);
      ws.onopen = () => resolve(ws);
      ws.onerror = () => resolve(null);
    });
    const t = await issue();
    const shared: WebSocket[] = [];
    for (let i = 0; i < 30; i++) { const ws = await open(t); expect(ws).not.toBeNull(); shared.push(ws!); }
    expect(await open(t)).toBeNull();
    // The owner's own sockets still open, even one whose client claims it is shared: the header is the worker's own.
    const owner = ((await (await admin("/v1/live/tickets", { method: "POST", body: JSON.stringify({ buckets: ["lv-cap"] }) })).json()) as { ticket: string }).ticket;
    const mine = await open(owner, { "x-opencounter-shared-live": "1" });
    expect(mine).not.toBeNull();
    mine!.close();
    for (const ws of shared) ws.close();
  });

  it("pins marks to a bucket or a project and lists them together", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/mark-web", { method: "PUT" })).json()) as { ingestKey: string };
    await admin("/v1/buckets/mark-api", { method: "PUT" });
    await admin("/v1/projects/marks", { method: "PUT", body: JSON.stringify({ buckets: ["mark-web", "mark-api"] }) });
    const post = (path: string, body: unknown, token = ADMIN) =>
      fetch(`${base}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

    // The ingest key can add marks to its own bucket, and do nothing else here.
    const viaIngest = await post("/v1/buckets/mark-web/marks", { title: "Deploy v2", at: "2026-01-02T03:04:05Z", url: "https://example.com/r/2" }, ingestKey);
    expect(viaIngest.status).toBe(201);
    const deployed = (await viaIngest.json()) as { id: string; at: string; name: string | null };
    expect(deployed).toMatchObject({ bucket: "mark-web", at: "2026-01-02T03:04:05.000Z", name: null });
    expect((await post("/v1/buckets/mark-api/marks", { title: "x" }, ingestKey)).status).toBe(401);
    expect((await fetch(`${base}/v1/buckets/mark-web/marks`, { headers: { authorization: `Bearer ${ingestKey}` } })).status).toBe(403);

    expect((await post("/v1/buckets/mark-web/marks", { title: "" })).status).toBe(400);
    expect((await post("/v1/buckets/mark-web/marks", { title: "x", url: "javascript:alert(1)" })).status).toBe(400);
    expect((await post("/v1/buckets/mark-web/marks", { title: "x", at: "soon" })).status).toBe(400);
    expect((await post("/v1/buckets/nope/marks", { title: "x" })).status).toBe(404);

    expect((await post("/v1/buckets/mark-api/marks", { title: "New cache", name: "search", at: "2026-01-03T00:00:00Z" })).status).toBe(201);
    const own = await post("/v1/projects/marks/marks", { title: "Pricing change", at: "2026-01-01T00:00:00Z", note: "Pro is now $9" });
    expect(own.status).toBe(201);
    const pricing = (await own.json()) as { id: string };

    const span = "from=2025-12-01T00:00:00Z&to=2026-02-01T00:00:00Z";
    const all = (await (await admin(`/v1/projects/marks/marks?${span}`)).json()) as { marks: { title: string; bucket: string | null }[] };
    expect(all.marks.map((m) => [m.title, m.bucket])).toEqual([
      ["Pricing change", null],
      ["Deploy v2", "mark-web"],
      ["New cache", "mark-api"],
    ]);
    const forCheckout = (await (await admin(`/v1/projects/marks/marks?${span}&name=checkout`)).json()) as { marks: { title: string }[] };
    expect(forCheckout.marks.map((m) => m.title)).toEqual(["Pricing change", "Deploy v2"]);
    const recent = (await (await admin("/v1/buckets/mark-web/marks")).json()) as { marks: unknown[] };
    expect(recent.marks).toEqual([]);

    // A bucket's view shows the marks of the projects that hold it, named by project.
    const webView = (await (await admin(`/v1/buckets/mark-web/marks?${span}`)).json()) as { marks: { title: string; project?: string }[] };
    expect(webView.marks.map((m) => [m.title, m.project ?? null])).toEqual([
      ["Pricing change", "marks"],
      ["Deploy v2", null],
    ]);

    // Read-only keys list marks too.
    const { key } = (await (await admin("/v1/buckets/mark-web/keys", { method: "POST", body: "{}" })).json()) as { key: string };
    const viaKey = await fetch(`${base}/v1/buckets/mark-web/marks?${span}`, { headers: { authorization: `Bearer ${key}` } });
    expect(((await viaKey.json()) as { marks: unknown[] }).marks).toHaveLength(2);
    expect((await post("/v1/buckets/mark-web/marks", { title: "x" }, key)).status).toBe(403);

    expect((await admin(`/v1/buckets/mark-web/marks/${deployed.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await admin(`/v1/buckets/mark-web/marks/${deployed.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await admin(`/v1/projects/marks/marks/${pricing.id}`, { method: "DELETE" })).status).toBe(200);
    const left = (await (await admin(`/v1/projects/marks/marks?${span}`)).json()) as { marks: { title: string }[] };
    expect(left.marks.map((m) => m.title)).toEqual(["New cache"]);
  });

  it("deduplicates keyed marks per bucket or project and keeps unkeyed manual marks", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/keyed-marks?project=keyed-project", { method: "PUT" })).json()) as { ingestKey: string };
    const post = (path: string, body: unknown, token = ADMIN) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    const body = {
      title: "Deploy keyed",
      at: "2026-01-02T03:04:05Z",
      note: "First try",
      url: "https://example.com/deployments/dep-1",
      idempotencyKey: "vibeploy:project:keyed-project:dep-1",
    };

    const first = await post("/v1/projects/keyed-project/marks", body);
    expect(first.status).toBe(201);
    const created = (await first.json()) as { id: string; at: string; idempotencyKey: string; createdAt: string };
    expect(created).toMatchObject({ at: "2026-01-02T03:04:05.000Z", idempotencyKey: body.idempotencyKey });

    const replay = await post("/v1/projects/keyed-project/marks", body);
    expect(replay.status).toBe(200);
    const repeated = (await replay.json()) as { id: string; idempotencyKey: string; createdAt: string };
    expect(repeated).toMatchObject({ id: created.id, idempotencyKey: body.idempotencyKey, createdAt: created.createdAt });

    const conflict = await post("/v1/projects/keyed-project/marks", { ...body, title: "Deploy keyed changed" });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()) as unknown).toMatchObject({ error: { code: "mark_conflict" } });

    // The same key in another scope (here a bucket in the project) is independent.
    const bucketBody = { ...body, title: "Bucket deploy", idempotencyKey: "vibeploy:bucket:keyed-marks:dep-1" };
    const bucketFirst = await post("/v1/buckets/keyed-marks/marks", bucketBody, ingestKey);
    expect(bucketFirst.status).toBe(201);
    const bucketMark = (await bucketFirst.json()) as { id: string };
    expect(bucketMark.id).not.toBe(created.id);
    const bucketReplay = await post("/v1/buckets/keyed-marks/marks", bucketBody, ingestKey);
    expect(bucketReplay.status).toBe(200);
    expect((await bucketReplay.json()) as unknown).toMatchObject({ id: bucketMark.id });

    for (const bad of ["", "has space", "line\nbreak", "x".repeat(201)]) {
      const res = await post("/v1/projects/keyed-project/marks", { title: "Bad key", idempotencyKey: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await res.json()) as unknown).toMatchObject({ error: { code: "invalid_mark" } });
    }
    const badType = await post("/v1/projects/keyed-project/marks", { title: "Bad key", idempotencyKey: 7 });
    expect(badType.status).toBe(400);

    // Manual marks without a key still each add one, even with the same fields.
    const manual = await post("/v1/projects/keyed-project/marks", { title: "Manual" });
    const manualAgain = await post("/v1/projects/keyed-project/marks", { title: "Manual" });
    expect(manual.status).toBe(201);
    expect(manualAgain.status).toBe(201);
    const manualBody = (await manual.json()) as { id: string; idempotencyKey: string | null };
    const manualAgainBody = (await manualAgain.json()) as { id: string; idempotencyKey: string | null };
    expect(manualBody.idempotencyKey).toBeNull();
    expect(manualAgainBody.id).not.toBe(manualBody.id);

    // A retry that omits at (defaulted to now) still replays instead of conflicting on a new time.
    const noAtBody = { title: "Keyed default time", idempotencyKey: "vibeploy:project:keyed-project:dep-no-at" };
    const noAtFirst = await post("/v1/projects/keyed-project/marks", noAtBody);
    expect(noAtFirst.status).toBe(201);
    const noAtMark = (await noAtFirst.json()) as { id: string };
    const noAtReplay = await post("/v1/projects/keyed-project/marks", noAtBody);
    expect(noAtReplay.status).toBe(200);
    expect((await noAtReplay.json()) as unknown).toMatchObject({ id: noAtMark.id });

    // Deleting a mark frees its key.
    expect((await admin(`/v1/projects/keyed-project/marks/${created.id}`, { method: "DELETE" })).status).toBe(200);
    const afterDelete = await post("/v1/projects/keyed-project/marks", body);
    expect(afterDelete.status).toBe(201);
    expect(((await afterDelete.json()) as { id: string }).id).not.toBe(created.id);
  });

  it("pins stats that count one event, filtered by properties and outcome", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/stats", { method: "PUT" })).json()) as { ingestKey: string };
    const counter = createClient({ endpoint: base, key: ingestKey, flushIntervalMs: 0 });
    counter.success("fetch", { props: { provider: "webshare" } });
    counter.success("fetch", { props: { provider: "webshare" } });
    counter.failure("fetch", "timeout", { props: { provider: "webshare" } });
    counter.success("fetch", { props: { provider: "novproxy", port: 8080 } });
    counter.failure("fetch", "403", { props: { provider: "novproxy", port: 8080 } });
    counter.track("other");
    await counter.flush();

    const send = (method: string, path: string, body: unknown) => admin(`/v1/buckets/stats${path}`, { method, body: JSON.stringify(body) });
    const add = async (body: unknown) => {
      const res = await send("POST", "/stats", body);
      expect(res.status).toBe(201);
      return (await res.json()) as { id: string };
    };
    const all = await add({ label: "All fetches", name: "fetch" });
    const fails = await add({ label: "Failed fetches", name: "fetch", status: "fail" });
    const webshare = await add({ label: "Webshare", name: "fetch", where: { provider: "webshare" } });
    const nov = await add({ label: "Novproxy OK", name: "fetch", where: { provider: "novproxy", port: 8080 }, status: "ok" });
    await add({ label: "Wrong type", name: "fetch", where: { port: "8080" } });

    for (const bad of [
      { label: "", name: "fetch" },
      { label: "x".repeat(61), name: "fetch" },
      { label: "x", name: "bad name!" },
      { label: "x", name: "fetch", status: "maybe" },
      { label: "x", name: "fetch", where: { a: 1, b: 2, c: 3, d: 4 } },
      { label: "x", name: "fetch", where: { provider: { nested: true } } },
    ]) {
      expect((await send("POST", "/stats", bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await admin("/v1/buckets/nope/stats", { method: "POST", body: JSON.stringify({ label: "x", name: "fetch" }) })).status).toBe(404);

    type Listed = {
      stats: { id: string; label: string; value: number; trend: (number | null)[]; trendStep: number; where: Record<string, unknown>; status: string; since: string | null }[];
    };
    const read = async (token = ADMIN) => {
      const res = await fetch(`${base}/v1/buckets/stats/stats?range=24h`, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      return (await res.json()) as Listed;
    };
    const listed = await read();
    expect(listed.stats.map((s) => [s.label, s.value])).toEqual([
      ["All fetches", 5],
      ["Failed fetches", 2],
      ["Webshare", 3],
      ["Novproxy OK", 1],
      ["Wrong type", 0],
    ]);
    expect(listed.stats[3]).toMatchObject({ where: { provider: "novproxy", port: 8080 }, status: "ok" });
    // Each stat carries its count in steps over the range, which add up to its value.
    for (const st of listed.stats) {
      expect(st.trendStep).toBe(60 * 60 * 1000);
      expect(st.trend).toHaveLength(24);
      expect(st.trend.reduce<number>((a, v) => a + (v ?? 0), 0)).toBe(st.value);
    }

    // Edit, move and delete; read-only keys can only read.
    const edited = await send("PATCH", `/stats/${webshare.id}`, { label: "Webshare failures", status: "fail" });
    expect(edited.status).toBe(200);
    expect((await send("PATCH", `/stats/${webshare.id}`, { status: "nope" })).status).toBe(400);
    expect((await send("PATCH", "/stats/st_missing", { label: "x" })).status).toBe(404);
    expect((await send("PUT", "/stats/order", { ids: [nov.id, webshare.id] })).status).toBe(200);
    expect((await send("PUT", "/stats/order", { ids: ["st_missing"] })).status).toBe(404);
    expect((await admin(`/v1/buckets/stats/stats/${fails.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await admin(`/v1/buckets/stats/stats/${fails.id}`, { method: "DELETE" })).status).toBe(404);

    const { key } = (await (await admin("/v1/buckets/stats/keys", { method: "POST", body: "{}" })).json()) as { key: string };
    const viaKey = await read(key);
    expect(viaKey.stats.map((s) => [s.label, s.value])).toEqual([
      ["Novproxy OK", 1],
      ["Webshare failures", 1],
      ["All fetches", 5],
      ["Wrong type", 0],
    ]);
    const denied = await fetch(`${base}/v1/buckets/stats/stats`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ label: "x", name: "fetch" }),
    });
    expect(denied.status).toBe(403);
    expect(all.id).toMatch(/^st_[0-9a-f]+$/);

    // MCP reads them with the same key.
    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_stats", arguments: { range: "1h" } } }),
    });
    const tool = ((await mcp.json()) as any).result.structuredContent;
    expect(tool.stats.map((s: { label: string; value: number }) => [s.label, s.value])).toEqual(viaKey.stats.map((s) => [s.label, s.value]));

    // A project lists the stats of each of its buckets.
    expect((await admin("/v1/projects/statsproj", { method: "PUT", body: JSON.stringify({ buckets: ["stats"] }) })).status).toBeLessThan(300);
    const projected = (await (await admin("/v1/projects/statsproj/stats?range=1h")).json()) as { stats: { bucket: string; label: string; value: number }[] };
    expect(projected.stats.map((s) => [s.bucket, s.label, s.value])).toEqual(viaKey.stats.map((s) => ["stats", s.label, s.value]));
    const { key: pkey } = (await (await admin("/v1/projects/statsproj/keys", { method: "POST", body: "{}" })).json()) as { key: string };
    const viaProjectKey = await fetch(`${base}/v1/projects/statsproj/stats`, { headers: { authorization: `Bearer ${pkey}` } });
    expect(viaProjectKey.status).toBe(200);
  });

  it("applies each stat's metric to its value and trend across bucket, project and MCP views", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/statmetrics", { method: "PUT" })).json()) as { ingestKey: string };
    const at = Math.floor(Date.now() / 60_000) * 60_000 - 120_000;
    const events = [
      { name: "job", ts: at, value: 738 },
      { name: "job", ts: at, value: 616 },
      { name: "outcome", ts: at, ok: true, value: 2 },
      { name: "outcome", ts: at, ok: true, value: 4 },
      { name: "outcome", ts: at, ok: true, value: 6 },
      { name: "outcome", ts: at, ok: true },
      { name: "outcome", ts: at, ok: false, value: 10 },
      { name: "queue", ts: at, type: "gauge", value: 12 },
      { name: "queue", ts: at, type: "gauge", value: 0 },
    ];
    const ingest = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify(events) });
    expect(ingest.status).toBe(202);

    const send = (method: string, path: string, body: unknown) => admin(`/v1/buckets/statmetrics${path}`, { method, body: JSON.stringify(body) });
    const add = async (body: Record<string, unknown>) => {
      const res = await send("POST", "/stats", body);
      expect(res.status, JSON.stringify(body)).toBe(201);
      return (await res.json()) as { id: string; metric: string };
    };
    const count = await add({ label: "Job count", name: "job" });
    expect(count.metric).toBe("total");
    await add({ label: "Job sum", name: "job", metric: "valueSum" });
    await add({ label: "Job average", name: "job", metric: "valueAvg" });
    await add({ label: "Outcome rate", name: "outcome", metric: "successRate" });
    await add({ label: "Outcome ok", name: "outcome", metric: "ok" });
    await add({ label: "Outcome fail", name: "outcome", metric: "fail" });
    await add({ label: "Queue latest", name: "queue", metric: "lastValue" });
    const editable = await add({ label: "Editable", name: "job", metric: "valueAvg" });

    for (const bad of [
      { label: "x", name: "job", metric: "median" },
      { label: "x", name: "job", metric: "successRate", status: "fail" },
      { label: "x", name: "job", metric: "ok", status: "ok" },
      { label: "x", name: "job", metric: "lastValue" },
    ]) {
      const res = await send("POST", "/stats", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("invalid_stat");
      expect(body.error.message.length).toBeGreaterThan(0);
    }
    expect(((await (await send("POST", "/stats", { label: "x", name: "job", metric: "lastValue" })).json()) as { error: { message: string } }).error.message).toContain("gauge");

    type Listed = {
      stats: { id: string; label: string; name: string; status: string; metric: string; where: Record<string, unknown>; value: number | null; trend: (number | null)[]; trendStep: number }[];
    };
    const read = async () => {
      const res = await admin("/v1/buckets/statmetrics/stats?range=24h");
      expect(res.status).toBe(200);
      return (await res.json()) as Listed;
    };
    const listed = await read();
    const byLabel = new Map(listed.stats.map((st) => [st.label, st]));
    expect(byLabel.get("Job count")).toMatchObject({ metric: "total", value: 2 });
    expect(byLabel.get("Job sum")).toMatchObject({ metric: "valueSum", value: 1354 });
    expect(byLabel.get("Job average")).toMatchObject({ metric: "valueAvg", value: 677 });
    expect(byLabel.get("Outcome ok")).toMatchObject({ metric: "ok", value: 4 });
    expect(byLabel.get("Outcome fail")).toMatchObject({ metric: "fail", value: 1 });
    expect(byLabel.get("Outcome rate")!.metric).toBe("successRate");
    expect(byLabel.get("Outcome rate")!.value).toBeCloseTo(0.8);
    expect(byLabel.get("Queue latest")).toMatchObject({ metric: "lastValue", value: 0 });
    for (const st of listed.stats) {
      expect(st.trend).toHaveLength(24);
      expect(st.trendStep).toBe(60 * 60 * 1000);
    }
    // Additive metrics sum over the steps; ratios and averages use their combined numerator and denominator.
    expect(byLabel.get("Job count")!.trend.reduce<number>((a, v) => a + (v ?? 0), 0)).toBe(2);
    expect(byLabel.get("Job sum")!.trend.reduce<number>((a, v) => a + (v ?? 0), 0)).toBe(1354);
    expect(byLabel.get("Outcome rate")!.trend.filter((v) => v !== null)).toEqual([0.8]);
    expect(byLabel.get("Job average")!.trend.filter((v) => v !== null)).toEqual([677]);
    expect(byLabel.get("Queue latest")!.trend.filter((v) => v !== null).at(-1)).toBe(0);

    // Editing an existing card changes only the metric named and keeps its identity and other fields.
    const patched = await send("PATCH", `/stats/${editable.id}`, { metric: "valueSum" });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ id: editable.id, bucket: "statmetrics", label: "Editable", name: "job", status: "all", metric: "valueSum" });
    expect(byLabel.get("Editable")!.value).toBe(677);
    expect((await read()).stats.find((st) => st.id === editable.id)).toMatchObject({ metric: "valueSum", value: 1354 });
    expect((await send("PATCH", `/stats/${editable.id}`, { status: "fail" })).status).toBe(400);

    // A project lists each bucket's stats with the same metrics and values.
    expect((await admin("/v1/projects/statmetricsproj", { method: "PUT", body: JSON.stringify({ buckets: ["statmetrics"] }) })).status).toBeLessThan(300);
    const projected = (await (await admin("/v1/projects/statmetricsproj/stats?range=24h")).json()) as Listed & { stats: { bucket: string }[] };
    const projectedQueue = projected.stats.find((st) => st.label === "Queue latest")!;
    expect(projectedQueue).toMatchObject({ bucket: "statmetrics", metric: "lastValue", value: 0 });

    // MCP list_stats carries the same metric and value, and manage calls accept the selector.
    const { key } = (await (await admin("/v1/buckets/statmetrics/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string };
    const mcpCall = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as any).result.structuredContent;
    };
    const tool = await mcpCall("list_stats", { range: "24h" });
    expect(tool.stats.find((st: { label: string }) => st.label === "Queue latest")).toMatchObject({ metric: "lastValue", value: 0 });
    expect(tool.stats.find((st: { label: string }) => st.label === "Job sum")).toMatchObject({ metric: "valueSum", value: 1354 });
    const made = await mcpCall("create_stat", { label: "MCP average", name: "job", metric: "valueAvg" });
    expect(made).toMatchObject({ label: "MCP average", metric: "valueAvg" });
    const changed = await mcpCall("update_stat", { id: made.id, metric: "valueSum" });
    expect(changed).toMatchObject({ id: made.id, metric: "valueSum" });
    const afterMcp = await mcpCall("list_stats", { range: "24h" });
    expect(afterMcp.stats.find((st: { label: string }) => st.label === "MCP average")).toMatchObject({ metric: "valueSum", value: 1354 });
  });

  it("derives pinned formula stats from other stats in the same bucket", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/formulas", { method: "PUT" })).json()) as { ingestKey: string };
    const otherBucket = (await (await admin("/v1/buckets/formula-other", { method: "PUT" })).json()) as { ingestKey: string };
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    const at = minute - 30 * 60_000;
    const events = [
      { name: "whois_inserted", type: "counter", value: 7, ts: at },
      { name: "whois_updated", type: "counter", value: 5, ts: at + 1000 },
      { name: "completed", type: "counter", value: 36, ts: at + 2000 },
      { name: "backlog", type: "gauge", value: 120, ts: at + 3000 },
      // Successful and failed outcomes fall in different five-minute trend steps.
      ...Array.from({ length: 8 }, (_, i) => ({ name: "attempt", ts: at + 4000 + i, ok: true })),
      ...Array.from({ length: 2 }, (_, i) => ({ name: "attempt", ts: at + 10 * 60_000 + i, ok: false })),
    ];
    const ingest = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify(events) });
    expect(ingest.status).toBe(202);

    const send = (method: string, path: string, body: unknown) => admin(`/v1/buckets/formulas${path}`, { method, body: JSON.stringify(body) });
    const add = async (body: Record<string, unknown>, bucket = "formulas") => {
      const res = await admin(`/v1/buckets/${bucket}/stats`, { method: "POST", body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBe(201);
      return (await res.json()) as { id: string; metric: string };
    };
    const inserted = await add({ label: "Inserted", name: "whois_inserted" });
    const updated = await add({ label: "Updated", name: "whois_updated" });
    const completed = await add({ label: "Completed", name: "completed" });
    const backlog = await add({ label: "Backlog", name: "backlog", metric: "lastValue" });
    const attempts = await add({ label: "Attempts", name: "attempt" });
    const ok = await add({ label: "Attempts ok", name: "attempt", metric: "ok" });
    const noOutcomes = await add({ label: "No outcomes", name: "never_outcome", metric: "successRate" });
    const empty = await add({ label: "Empty", name: "never_count" });
    const foreign = await add({ label: "Foreign", name: "whois_inserted" }, "formula-other");
    expect(otherBucket.ingestKey).toBeTruthy();

    for (const bad of [
      { label: "x", formula: "1 +" },
      { label: "x", formula: "st_missing + 1" },
      { label: "x", formula: `${foreign.id} + 1` },
      { label: "x", formula: "1 + 2" },
      { label: "x", formula: `${inserted.id}`, name: "whois_inserted" },
      { label: "x", formula: `${inserted.id}`, status: "ok" },
      { label: "x", formula: `${inserted.id}`, where: { provider: "x" } },
      { label: "x", formula: `${inserted.id}`, metric: "total" },
      { label: "x", formula: `${inserted.id}`, unit: "x".repeat(21) },
      { label: "x", name: "whois_inserted", unit: "%" },
    ]) {
      const res = await send("POST", "/stats", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(((await res.json()) as { error: { code: string; message: string } }).error.code).toBe("invalid_stat");
    }

    const move = await add({ label: "Moves", formula: `${inserted.id} + ${updated.id}`, unit: "events" });
    const nested = await add({ label: "Nested moves", formula: `${move.id} * 2` });
    const precedence = await add({ label: "Precedence", formula: `2 * (${inserted.id} + 3) - 4 / 2` });
    const successPct = await add({ label: "Success percent", formula: `100 * ${ok.id} / ${attempts.id}`, unit: "%", direction: "higher" });
    const rate = await add({ label: "Completion rate", formula: `${completed.id} / seconds`, unit: "events/s" });
    const drain = await add({ label: "Drain time", formula: `${backlog.id} * seconds / ${completed.id}`, unit: "s", direction: "lower" });
    const zeroRate = await add({ label: "Zero rate", formula: `${empty.id} / seconds` });
    const divZero = await add({ label: "Division by zero", formula: `${inserted.id} / ${empty.id}` });
    const missingValue = await add({ label: "Missing value", formula: `${noOutcomes.id} + 1` });

    type FormulaRow = {
      id: string;
      label: string;
      metric: string;
      formula: string | null;
      inputs: string[];
      unit: string | null;
      direction: string;
      value: number | null;
      unavailable: string | null;
      unavailableInput?: string;
      trend: (number | null)[];
      pointUnavailable: (string | null)[];
      since: string | null;
    };
    const read = async (token = ADMIN) => {
      const res = await fetch(`${base}/v1/buckets/formulas/stats?range=1h`, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { stats: FormulaRow[] };
      return new Map(body.stats.map((st) => [st.label, st]));
    };
    let rows = await read();
    expect(rows.get("Moves")).toMatchObject({ metric: "formula", value: 12, inputs: [inserted.id, updated.id], unit: "events", direction: "neutral", unavailable: null });
    expect(rows.get("Nested moves")).toMatchObject({ value: 24, inputs: [move.id], unavailable: null });
    expect(rows.get("Precedence")!.value).toBe(18);
    expect(rows.get("Success percent")!.value).toBeCloseTo(80);
    expect(rows.get("Completion rate")!.value).toBeCloseTo(0.01);
    expect(rows.get("Drain time")).toMatchObject({ value: 12_000, direction: "lower", unit: "s" });
    // A zero numerator is a real value, while a zero denominator is explicitly unavailable.
    expect(rows.get("Zero rate")).toMatchObject({ value: 0, unavailable: null });
    expect(rows.get("Division by zero")).toMatchObject({ value: null, unavailable: "division_by_zero" });
    expect(rows.get("Missing value")).toMatchObject({ value: null, unavailable: "input_unavailable", unavailableInput: noOutcomes.id });
    expect(rows.get("Moves")!.since).toBeNull();

    // Trend formulas use each step's own inputs and duration. Empty steps remain real zeroes.
    const rateTrend = rows.get("Completion rate")!.trend;
    expect(rateTrend).toHaveLength(12);
    expect(Math.max(...rateTrend.map((v) => v ?? -1))).toBeCloseTo(36 / 300);
    expect(rateTrend).toContain(0);
    expect(rows.get("Completion rate")!.pointUnavailable.every((v) => v === null)).toBe(true);
    // The headline is the ratio of the whole-range totals, not the mean of the per-step ratios.
    const pctTrend = rows.get("Success percent")!.trend.filter((v): v is number => v !== null);
    expect(pctTrend).toEqual(expect.arrayContaining([100, 0]));
    const meanPct = pctTrend.reduce((a, v) => a + v, 0) / pctTrend.length;
    expect(rows.get("Success percent")!.value).not.toBeCloseTo(meanPct);
    expect(rows.get("Success percent")!.value).toBeCloseTo(80);

    // Reordering and reloading keep formula definitions and stable input identities intact.
    const order = [move.id, successPct.id, inserted.id, updated.id, completed.id, backlog.id, attempts.id, ok.id, noOutcomes.id, empty.id, precedence.id, rate.id, drain.id, zeroRate.id, divZero.id, missingValue.id];
    const reorder = await send("PUT", "/stats/order", { ids: order });
    expect(reorder.status).toBe(200);
    const ordered = ((await reorder.json()) as { stats: Record<string, unknown>[] }).stats;
    expect(ordered[0]).toMatchObject({ id: move.id, metric: "formula", formula: `${inserted.id} + ${updated.id}` });
    // Reorder answers definitions in their new order, not a zero-width evaluation.
    for (const key of ["value", "trend", "trendStep", "unavailable", "unavailableInput", "pointUnavailable", "since"]) expect(ordered[0]).not.toHaveProperty(key);
    expect((await send("PATCH", `/stats/${inserted.id}`, { label: "Inserted renamed" })).status).toBe(200);
    rows = await read();
    expect(rows.get("Inserted renamed")).toMatchObject({ id: inserted.id, value: 7 });
    expect(rows.get("Moves")).toMatchObject({ value: 12, inputs: [inserted.id, updated.id] });

    // New events are picked up on the next read; real zero remains distinct from unavailable.
    const more = await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingestKey}` },
      body: JSON.stringify([{ name: "whois_inserted", type: "counter", value: 3, ts: Date.now() - 1000 }]),
    });
    expect(more.status).toBe(202);
    rows = await read();
    expect(rows.get("Moves")!.value).toBe(15);
    expect(rows.get("Zero rate")).toMatchObject({ value: 0, unavailable: null });

    // Direct and indirect cycles, type conversion and metric selection are rejected on edit.
    const first = await add({ label: "First formula", formula: `${inserted.id} + 1` });
    const second = await add({ label: "Second formula", formula: `${first.id} + 1` });
    for (const [id, body] of [
      [first.id, { formula: `${second.id} + 1` }],
      [first.id, { formula: `${first.id} + 1` }],
      [inserted.id, { formula: `${updated.id} + 1` }],
      [move.id, { name: "whois_inserted" }],
      [move.id, { metric: "total" }],
    ] as const) {
      const res = await send("PATCH", `/stats/${id}`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_stat");
    }
    expect((await send("PATCH", `/stats/${move.id}`, { formula: `${inserted.id} * 2`, unit: null })).status).toBe(200);
    rows = await read();
    expect(rows.get("Moves")).toMatchObject({ value: 20, inputs: [inserted.id], unit: null });
    expect(rows.get("Nested moves")).toMatchObject({ value: 40, inputs: [move.id] });

    // Deleting a referenced card turns dependents explicitly unavailable without hiding zeroes elsewhere.
    expect((await admin(`/v1/buckets/formulas/stats/${empty.id}`, { method: "DELETE" })).status).toBe(200);
    rows = await read();
    expect(rows.get("Division by zero")).toMatchObject({ value: null, unavailable: "missing_input", unavailableInput: empty.id });
    expect(rows.get("Zero rate")).toMatchObject({ value: null, unavailable: "missing_input", unavailableInput: empty.id });
    // Even with no metric input left to infer a shape from, every aligned trend point is explicit.
    expect(rows.get("Zero rate")!.trend).toHaveLength(rows.get("Completion rate")!.trend.length);
    expect(rows.get("Zero rate")!.trend.every((v) => v === null)).toBe(true);
    expect(rows.get("Zero rate")!.pointUnavailable.every((v) => v === "missing_input")).toBe(true);
    expect(rows.get("Moves")!.value).toBe(20);

    // Read-only keys see computed formulas but cannot change them; project reads use the same per-bucket rows.
    const { key } = (await (await admin("/v1/buckets/formulas/keys", { method: "POST", body: "{}" })).json()) as { key: string };
    const viaKey = await read(key);
    expect(viaKey.get("Moves")).toMatchObject({ value: 20, metric: "formula" });
    const denied = await fetch(`${base}/v1/buckets/formulas/stats`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ label: "x", formula: `${inserted.id}` }),
    });
    expect(denied.status).toBe(403);
    // MCP manage calls create and edit the same formula cards through the scoped REST API.
    const { key: manageKey } = (await (await admin("/v1/buckets/formulas/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string };
    const mcpCall = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${manageKey}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as any).result.structuredContent;
    };
    const made = await mcpCall("create_stat", { label: "MCP double", formula: `${inserted.id} * 2`, unit: "events", direction: "higher" });
    expect(made).toMatchObject({ label: "MCP double", metric: "formula", formula: `${inserted.id} * 2`, inputs: [inserted.id], unit: "events", direction: "higher" });
    expect(await mcpCall("update_stat", { id: made.id, unit: null })).toMatchObject({ id: made.id, unit: null });
    const listedByMcp = await mcpCall("list_stats", { range: "1h" });
    expect(listedByMcp.stats.find((st: { id: string }) => st.id === made.id)).toMatchObject({ value: 20, metric: "formula", unit: null });

    expect((await admin("/v1/projects/formulaproj", { method: "PUT", body: JSON.stringify({ buckets: ["formulas"] }) })).status).toBeLessThan(300);
    const projected = (await (await admin("/v1/projects/formulaproj/stats?range=1h")).json()) as { stats: (FormulaRow & { bucket: string })[] };
    expect(projected.stats.find((st) => st.label === "Moves")).toMatchObject({ bucket: "formulas", value: 20, metric: "formula" });
  });

  it("marks formula trend points unavailable when a filtered input is outside raw retention", async () => {
    expect((await admin("/v1/buckets/formularet", { method: "PUT" })).status).toBe(201);
    expect((await admin("/v1/buckets/formularet/retention", { method: "PUT", body: JSON.stringify({ raw: 0 }) })).status).toBe(200);
    const at = Date.now() - 2 * 86_400_000;
    const ts = new Date(at).toISOString();
    const imported = await admin("/v1/buckets/formularet/import", {
      method: "POST",
      body: JSON.stringify([
        { name: "job", ts, props: { plan: "pro" } },
        { name: "job", ts: new Date(at + 1000).toISOString(), props: { plan: "pro" } },
        { name: "job", ts: new Date(at + 2000).toISOString() },
      ]),
    });
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({ accepted: 3, raw: 0 });

    const add = async (body: Record<string, unknown>) => {
      const res = await admin("/v1/buckets/formularet/stats", { method: "POST", body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBe(201);
      return (await res.json()) as { id: string };
    };
    const filtered = await add({ label: "Pro jobs", name: "job", where: { plan: "pro" } });
    const all = await add({ label: "All jobs", name: "job" });
    const sum = await add({ label: "Filtered plus all", formula: `${filtered.id} * 1` });

    const res = await admin("/v1/buckets/formularet/stats?range=7d");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      from: string;
      stats: { id: string; value: number | null; trend: (number | null)[]; trendStep: number; since?: string | null; unavailable?: string | null; pointUnavailable?: (string | null)[] }[];
    };
    const rows = new Map(body.stats.map((st) => [st.id, st]));
    const filteredRow = rows.get(filtered.id)!;
    const formula = rows.get(sum.id)!;
    expect(filteredRow.value).toBe(0);
    expect(rows.get(all.id)!.value).toBe(3);
    expect(filteredRow.since).toBeTruthy();
    expect(formula.since).toBe(filteredRow.since);
    // The filtered stat keeps its partial count; a formula does not turn it into a measured zero.
    expect(formula).toMatchObject({ value: null, unavailable: "input_unavailable", unavailableInput: filtered.id });
    expect(formula.trend).toHaveLength(24);
    expect(formula.pointUnavailable).toHaveLength(24);

    const from = Date.parse(body.from);
    const rawFrom = Date.parse(filteredRow.since!);
    let early = 0;
    formula.trend.forEach((value, i) => {
      const end = from + (i + 1) * formula.trendStep;
      if (end <= rawFrom) {
        early++;
        expect(value).toBeNull();
        expect(formula.pointUnavailable![i]).toBe("input_unavailable");
        expect(filteredRow.trend[i]).toBeNull();
      }
    });
    // Raw retention is disabled, so every aligned point of the filtered input is unavailable.
    expect(early).toBe(formula.trend.length);
  });

  it("does not mix a partly kept filtered count with whole-range inputs in a formula headline", async () => {
    const path = "/v1/buckets/formulapart";
    expect((await admin(path, { method: "PUT" })).status).toBe(201);
    const DAY = 86_400_000;
    const now = Date.now();
    const rows = [1, 20].flatMap((days) => Array.from({ length: 5 }, (_, i) => ({ name: "job", ts: new Date(now - days * DAY + i * 1000).toISOString(), props: { plan: "pro" } })));
    const gauge = { name: "depth", type: "gauge", value: 8, ts: new Date(now - DAY).toISOString(), props: { plan: "pro" } };
    expect((await admin(`${path}/import`, { method: "POST", body: JSON.stringify([...rows, gauge]) })).status).toBe(200);
    const add = async (body: Record<string, unknown>) => {
      const res = await admin(`${path}/stats`, { method: "POST", body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    const pro = await add({ label: "Pro", name: "job", where: { plan: "pro" } });
    const all = await add({ label: "All", name: "job" });
    const depth = await add({ label: "Depth", name: "depth", where: { plan: "pro" }, metric: "lastValue" });
    const pct = await add({ label: "Percent", formula: `100 * ${pro} / ${all}` });
    const nested = await add({ label: "Nested", formula: `${pct} + 1` });
    const perJob = await add({ label: "Per job", formula: `${depth} / ${all}` });
    const read = async (query: string) => {
      const res = await admin(`${path}/stats?${query}`);
      expect(res.status).toBe(200);
      return new Map(((await res.json()) as { stats: any[] }).stats.map((st) => [st.id as string, st]));
    };
    expect((await read("range=30d")).get(pct)).toMatchObject({ value: 100, unavailable: null, since: null });

    expect((await admin(`${path}/retention`, { method: "PUT", body: JSON.stringify({ raw: 7 }) })).status).toBe(200);
    const part = await read("range=30d");
    expect(part.get(pro)!.since).toBeTruthy();
    expect(part.get(pro)!.value).not.toBeNull();
    expect(part.get(all)!.value).toBe(10);
    expect(part.get(pct)).toMatchObject({ value: null, unavailable: "input_unavailable", unavailableInput: pro });
    expect(part.get(nested)).toMatchObject({ value: null, unavailable: "input_unavailable", unavailableInput: pct });
    // A latest reading does not depend on how much of the range raw events cover.
    expect(part.get(perJob)).toMatchObject({ value: 0.8, unavailable: null });
    // Every point that raw events cover only in part is unavailable, the one the cutoff falls in included.
    const rawFrom = Date.parse(part.get(pro)!.since);
    const row = part.get(pct)!;
    row.pointUnavailable.forEach((why: string | null, i: number) => {
      if (now - 30 * DAY + i * row.trendStep < rawFrom - 60_000) expect(why, String(i)).toBe("input_unavailable");
    });
    // A window wholly past raw retention is unavailable, not zero.
    const old = await read(`from=${now - 25 * DAY}&to=${now - 15 * DAY}`);
    expect(old.get(pct)).toMatchObject({ value: null, unavailable: "input_unavailable" });

    // A range exactly as long as raw retention is covered, whatever the request itself took.
    const exact = await read("range=7d&compare=previous");
    expect(exact.get(pct)).toMatchObject({ value: 100, unavailable: null, since: null });
    // Its baseline is wholly past raw retention, so there is none rather than a wrong one.
    expect(exact.get(pct)!.comparison).toMatchObject({ baseline: null, incomplete: true });
    expect(exact.get(pct)!.comparison.windows[0]).toMatchObject({ value: null, complete: false });
  });

  it("compares stats with earlier windows and shows whether the change is favorable", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/statscmp", { method: "PUT" })).json()) as { ingestKey: string };
    // A one-hour current window ending now, and the matching hours yesterday and the day before.
    const now = Math.floor(Date.now() / 60_000) * 60_000;
    const H = 3_600_000;
    const minsAgo = (n: number) => now - n * 60_000;
    const events = [
      // The current hour: 5 signups, 1 failure of 4 outcomes, a 75% success rate.
      ...Array.from({ length: 5 }, (_, i) => ({ name: "signup", ts: minsAgo(5 + i) })),
      { name: "outcome", ts: minsAgo(5), ok: true },
      { name: "outcome", ts: minsAgo(6), ok: true },
      { name: "outcome", ts: minsAgo(7), ok: true },
      { name: "outcome", ts: minsAgo(8), ok: false },
      // Yesterday's matching hour: 4 signups, 4 failures of 8 outcomes, a 50% success rate.
      ...Array.from({ length: 4 }, (_, i) => ({ name: "signup", ts: minsAgo(24 * 60 + 5 + i) })),
      ...Array.from({ length: 4 }, (_, i) => ({ name: "outcome", ts: minsAgo(24 * 60 + 5 + i), ok: true })),
      ...Array.from({ length: 4 }, (_, i) => ({ name: "outcome", ts: minsAgo(24 * 60 + 9 + i), ok: false })),
    ];
    const ingest = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify(events) });
    expect(ingest.status).toBe(202);

    const send = (method: string, path: string, body: unknown) => admin(`/v1/buckets/statscmp${path}`, { method, body: JSON.stringify(body) });
    const add = async (body: Record<string, unknown>) => {
      const res = await send("POST", "/stats", body);
      expect(res.status, JSON.stringify(body)).toBe(201);
      return (await res.json()) as { id: string; direction: string };
    };
    const signups = await add({ label: "Signups", name: "signup", direction: "higher" });
    expect(signups.direction).toBe("higher");
    const fails = await add({ label: "Failures", name: "outcome", metric: "fail" });
    // Failure counts infer lower-is-better; a success rate infers higher.
    expect(fails.direction).toBe("lower");
    expect((await add({ label: "Rate", name: "outcome", metric: "successRate" })).direction).toBe("higher");
    await add({ label: "Silent rate", name: "signup", metric: "successRate" });
    await add({ label: "Signups per hour", formula: `${signups.id} / seconds * 3600`, unit: "events/h", direction: "higher" });
    expect((await send("POST", "/stats", { label: "x", name: "signup", direction: "sideways" })).status).toBe(400);

    type Cmp = {
      mode: string; baseline: number | null; difference: number | null; relative: number | null;
      unit: string; favorable: boolean | null; incomplete: boolean; windows: { from: string; to: string; value: number | null; complete: boolean }[];
    };
    type Listed = { stats: { label: string; value: number | null; direction: string; comparison?: Cmp }[] };
    const read = async (qs: string) => {
      const res = await admin(`/v1/buckets/statscmp/stats?${qs}`);
      expect(res.status, qs).toBe(200);
      return (await res.json()) as Listed;
    };
    const from = new Date(now - H).toISOString();
    const to = new Date(now).toISOString();
    const span = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    const byLabel = (l: Listed) => new Map(l.stats.map((st) => [st.label, st]));

    // Without compare the answer is exactly what it was before comparisons existed.
    const plain = await read(span);
    expect(plain.stats.every((st) => st.comparison === undefined)).toBe(true);

    const compared = byLabel(await read(`${span}&compare=yesterday&timeZone=UTC`));
    const signupsCmp = compared.get("Signups")!;
    expect(signupsCmp.value).toBe(5);
    expect(signupsCmp.comparison).toMatchObject({ mode: "yesterday", baseline: 4, difference: 1, unit: "percent", favorable: true, incomplete: false });
    expect(signupsCmp.comparison!.relative).toBeCloseTo(0.25);
    // The baseline window is the same elapsed hour one day before.
    expect(Date.parse(signupsCmp.comparison!.windows[0]!.to) - Date.parse(signupsCmp.comparison!.windows[0]!.from)).toBe(H);
    expect(Date.parse(signupsCmp.comparison!.windows[0]!.to)).toBeLessThanOrEqual(now - 23 * H);

    // Failures fell from 4 to 1: favorable when lower is better.
    const failsCmp = compared.get("Failures")!;
    expect(failsCmp.comparison).toMatchObject({ baseline: 4, difference: -3, favorable: true });
    // The rate rose from 50% to 75%: 25 percentage points, never a relative percentage.
    const rateCmp = compared.get("Rate")!;
    expect(rateCmp.value).toBeCloseTo(0.75);
    expect(rateCmp.comparison!.baseline).toBeCloseTo(0.5);
    expect(rateCmp.comparison!.difference).toBeCloseTo(0.25);
    expect(rateCmp.comparison).toMatchObject({ unit: "percentage-points", relative: null, favorable: true });
    // Signups carried no ok or fail in either window, so the rate has no baseline.
    expect(compared.get("Silent rate")!.comparison).toMatchObject({ baseline: null, difference: null, relative: null, favorable: null });
    // Formula baselines evaluate the same expression in the baseline window, with that window's seconds.
    expect(compared.get("Signups per hour")).toMatchObject({ value: 5, comparison: { baseline: 4, difference: 1, unit: "percent", favorable: true } });

    // The previous equal period of this hour is the hour before it, which has nothing counted.
    const prev = byLabel(await read(`${span}&compare=previous`));
    expect(prev.get("Signups")!.comparison).toMatchObject({ baseline: 0, difference: 5, relative: null, favorable: true });
    expect(Date.parse(prev.get("Signups")!.comparison!.windows[0]!.to)).toBe(now - H);

    // A week average reads seven matching windows; six empty ones and yesterday's pull it down.
    const week = byLabel(await read(`${span}&compare=weekAverage`));
    const weekCmp = week.get("Signups")!.comparison!;
    expect(weekCmp.windows).toHaveLength(7);
    expect(weekCmp.baseline).toBeCloseTo(4 / 7);

    // Bad parameters answer 400; the same parameters reach through the project read.
    expect((await admin(`/v1/buckets/statscmp/stats?${span}&compare=sideways`)).status).toBe(400);
    expect((await admin(`/v1/buckets/statscmp/stats?${span}&compare=yesterday&timeZone=Nowhere/Such`)).status).toBe(400);
    expect((await admin("/v1/projects/statscmpproj", { method: "PUT", body: JSON.stringify({ buckets: ["statscmp"] }) })).status).toBeLessThan(300);
    const projected = (await (await admin(`/v1/projects/statscmpproj/stats?${span}&compare=yesterday&timeZone=UTC`)).json()) as { stats: { bucket: string; label: string; comparison?: Cmp }[] };
    expect(projected.stats.find((st) => st.label === "Signups")).toMatchObject({ bucket: "statscmp" });
    expect(projected.stats.find((st) => st.label === "Signups")!.comparison).toMatchObject({ baseline: 4, difference: 1 });

    // The overview carries the same comparison through the bucket's RPC answer.
    const ov = (await (await admin(`/v1/projects/statscmpproj/overview?range=1h&compare=yesterday&timeZone=UTC`)).json()) as {
      stats: { stats: { label: string; comparison?: Cmp }[] };
    };
    expect(ov.stats.stats.find((st) => st.label === "Signups")!.comparison).toMatchObject({ mode: "yesterday", baseline: 4, difference: 1 });

    // MCP list_stats passes compare and timeZone through.
    const { key } = (await (await admin("/v1/buckets/statscmp/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string };
    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_stats", arguments: { range: "1h", compare: "yesterday", timeZone: "UTC" } } }),
    });
    const tool = ((await mcp.json()) as any).result.structuredContent;
    expect(tool.stats.find((st: { label: string }) => st.label === "Signups").comparison).toMatchObject({ mode: "yesterday" });
  });

  it("counts stat comparisons over exact equal windows at any offset in a slot", async () => {
    expect((await admin("/v1/buckets/cmpexact", { method: "PUT" })).status).toBe(201);
    const add = async (body: Record<string, unknown>) => {
      const res = await admin("/v1/buckets/cmpexact/stats", { method: "POST", body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBe(201);
      return (await res.json()) as { id: string };
    };
    const plain = await add({ label: "Minutes", name: "hit", direction: "higher" });
    await add({ label: "Minutes x1", formula: `${plain.id} * 1`, direction: "higher" });
    const MIN = 60_000;
    const H = 3_600_000;
    const D = 86_400_000;
    const slotStart = Math.floor((Date.now() - 8 * D) / (5 * MIN)) * (5 * MIN);
    const events: { name: string; ts: string }[] = [];
    const fill = (lo: number, hi: number) => {
      for (let t = lo; t <= hi; t += MIN) events.push({ name: "hit", ts: new Date(t).toISOString() });
    };
    // Steady traffic around the current/previous hours and each matching daily baseline hour.
    fill(slotStart - 2 * H - 5 * MIN + 15_000, slotStart + 5 * MIN);
    for (let n = 1; n <= 7; n++) fill(slotStart - n * D - H - 5 * MIN + 15_000, slotStart - n * D + 5 * MIN);
    const importAll = async (bucket: string, list: { name: string; ts: string }[]) => {
      for (let i = 0; i < list.length; i += 500) {
        const res = await admin(`/v1/buckets/${bucket}/import`, { method: "POST", body: JSON.stringify(list.slice(i, i + 500)) });
        expect(res.status).toBe(200);
        expect((await res.json()) as { accepted: number }).toMatchObject({ accepted: list.slice(i, i + 500).length });
      }
    };
    await importAll("cmpexact", events);

    type Listed = { stats: { label: string; value: number | null; comparison?: { baseline: number | null; difference: number | null; relative: number | null; favorable: boolean | null; incomplete: boolean; windows: { value: number | null; complete: boolean }[] } }[] };
    for (const offset of [0, 75_000, 150_000, 225_000, 290_000]) {
      const to = slotStart + offset;
      const from = to - H;
      for (const mode of ["previous", "yesterday", "lastWeek", "weekAverage"]) {
        const res = await admin(
          `/v1/buckets/cmpexact/stats?from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}&compare=${mode}&timeZone=UTC`,
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as Listed;
        expect(body.stats.map((st) => st.label)).toEqual(["Minutes", "Minutes x1"]);
        for (const st of body.stats) {
          expect(st.value, `${mode} offset ${offset} ${st.label}`).toBe(60);
          expect(st.comparison, `${mode} offset ${offset} ${st.label}`).toMatchObject({
            baseline: 60,
            difference: 0,
            relative: 0,
            favorable: null,
            incomplete: false,
          });
          expect(st.comparison!.windows).toHaveLength(mode === "weekAverage" ? 7 : 1);
          for (const w of st.comparison!.windows) expect(w).toMatchObject({ value: 60, complete: true });
        }
      }
    }
    const adhocTo = slotStart + 75_000;
    const adhocRes = await admin(
      `/v1/buckets/cmpexact/compare?name=hit&from=${encodeURIComponent(new Date(adhocTo - H).toISOString())}&to=${encodeURIComponent(new Date(adhocTo).toISOString())}&compare=lastWeek&timeZone=UTC`,
    );
    expect(adhocRes.status).toBe(200);
    expect(await adhocRes.json()).toMatchObject({
      current: { value: 60, complete: true },
      windows: [{ value: 60, complete: true }],
      comparison: { baseline: 60, difference: 0, relative: 0, incomplete: false },
    });

    // A baseline past the finer tiers cannot be split at its offset; plain and formula stats mark
    // it incomplete instead of comparing whole coarser slots.
    expect((await admin("/v1/buckets/cmpcoarse", { method: "PUT" })).status).toBe(201);
    const addCoarse = async (body: Record<string, unknown>) => {
      const res = await admin("/v1/buckets/cmpcoarse/stats", { method: "POST", body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBe(201);
      return (await res.json()) as { id: string };
    };
    const coarsePlain = await addCoarse({ label: "Old hits", name: "hit", direction: "higher" });
    await addCoarse({ label: "Old hits x1", formula: `${coarsePlain.id} * 1`, direction: "higher" });
    expect((await admin("/v1/buckets/cmpcoarse/retention", { method: "PUT", body: JSON.stringify({ raw: 2, "5m": 2 }) })).status).toBe(200);
    const anchor = Math.floor((Date.now() - 3 * H) / (5 * MIN)) * (5 * MIN) + 2 * MIN + 30_000;
    const coarseEvents: { name: string; ts: string }[] = [];
    for (let t = anchor - 2 * H + 15_000; t < anchor; t += MIN) coarseEvents.push({ name: "hit", ts: new Date(t).toISOString() });
    for (let t = anchor - 7 * D - H + 15_000; t < anchor - 7 * D; t += MIN) coarseEvents.push({ name: "hit", ts: new Date(t).toISOString() });
    await importAll("cmpcoarse", coarseEvents);
    const coarseRead = await admin(
      `/v1/buckets/cmpcoarse/stats?from=${encodeURIComponent(new Date(anchor - H).toISOString())}&to=${encodeURIComponent(new Date(anchor).toISOString())}&compare=lastWeek&timeZone=UTC`,
    );
    expect(coarseRead.status).toBe(200);
    const coarse = (await coarseRead.json()) as Listed;
    for (const st of coarse.stats) {
      expect(st.value).toBe(60);
      expect(st.comparison).toMatchObject({ baseline: null, difference: null, relative: null, favorable: null, incomplete: true });
      expect(st.comparison!.windows[0]).toMatchObject({ value: null, complete: false });
    }
    const coarseAdhoc = await admin(
      `/v1/buckets/cmpcoarse/compare?name=hit&from=${encodeURIComponent(new Date(anchor - H).toISOString())}&to=${encodeURIComponent(new Date(anchor).toISOString())}&compare=lastWeek&timeZone=UTC`,
    );
    expect(coarseAdhoc.status).toBe(200);
    expect(await coarseAdhoc.json()).toMatchObject({
      current: { value: 60, complete: true },
      windows: [{ value: null, complete: false }],
      comparison: { baseline: null, difference: null, relative: null, incomplete: true },
    });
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

    type Series = {
      type: string;
      summary: { total: number; lastValue: number | null };
      points: { lastValue: number | null }[];
      lastValueContributors?: { bucket: string; lastValue: number; state: string; lastSeenAt: string | null }[];
    };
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
    expect(project.lastValueContributors?.map((c) => [c.bucket, c.lastValue, c.state])).toEqual([
      ["gauge-a", 175, "unmonitored"],
      ["gauge-b", 25, "unmonitored"],
    ]);
    expect(project.lastValueContributors?.every((c) => typeof c.lastSeenAt === "string")).toBe(true);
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
    expect(await embed("users&metric=total")).toContain("3 total");
    expect(await embed("signup")).toContain("1 total");
  });

  it("deletes one event by exact name with a manage key and lets it start fresh", async () => {
    const target = "test/event";
    const created = (await (await admin("/v1/buckets/del-web", { method: "PUT", body: JSON.stringify({ project: "del-shop" }) })).json()) as { ingestKey: string };
    const other = (await (await admin("/v1/buckets/del-other", { method: "PUT" })).json()) as { ingestKey: string };
    const send = (key: string, events: unknown[]) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(events) });
    expect((await send(created.ingestKey, [
      { name: target, type: "gauge", value: 42, ok: false, reason: "sample", props: { kind: "old" }, distinctId: "u1" },
      { name: target, type: "gauge", value: 50, props: { kind: "new" } },
      { name: "test/eventual", ok: true },
      { name: "other", ok: true },
    ])).status).toBe(202);
    expect((await send(other.ingestKey, [{ name: target, type: "gauge", value: 99 }])).status).toBe(202);

    const usageOf = async (bucket: string) => {
      const usage = (await (await admin("/v1/usage")).json()) as { buckets: { bucket: string; events: number }[] };
      return usage.buckets.find((b) => b.bucket === bucket)?.events ?? 0;
    };
    const beforeUsage = await usageOf("del-web");
    expect(beforeUsage).toBe(4);
    const series = async (bucket: string, name = target) =>
      (await (await admin(`/v1/buckets/${bucket}/series?name=${encodeURIComponent(name)}&range=24h`)).json()) as {
        type: string;
        summary: { total: number; lastValue: number | null };
      };
    expect(await series("del-web")).toMatchObject({ type: "gauge", summary: { total: 2, lastValue: 50 } });

    const path = `/v1/buckets/del-web/events?name=${encodeURIComponent(target)}`;
    const readKey = ((await (await admin("/v1/buckets/del-web/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const asKey = (key: string, p: string, init: RequestInit = {}) => fetch(`${base}${p}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });
    expect((await asKey(readKey, path, { method: "DELETE" })).status).toBe(403);
    expect((await admin("/v1/buckets/del-web/events", { method: "DELETE" })).status).toBe(400);

    const projectKey = ((await (await admin("/v1/projects/del-shop/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;
    expect((await asKey(projectKey, `/v1/buckets/del-other/events?name=${encodeURIComponent(target)}`, { method: "DELETE" })).status).toBe(403);
    const res = await asKey(projectKey, path, { method: "DELETE" });
    expect(res.status).toBe(200);
    const deleted = (await res.json()) as {
      bucket: string;
      name: string;
      removed: { rawEvents: number; rollupRows: number; reasonRows: number; typeMetadata: boolean };
      archive: { rewritten: boolean; filteredThroughId: number };
    };
    expect(deleted).toMatchObject({
      bucket: "del-web",
      name: target,
      removed: { rawEvents: 2, typeMetadata: true },
      archive: { rewritten: false },
    });
    expect(deleted.removed.rollupRows).toBeGreaterThan(0);
    expect(deleted.removed.reasonRows).toBeGreaterThan(0);

    // Raw events, rollups, failure reasons, properties, the cached gauge reading and type go.
    expect(await series("del-web")).toMatchObject({ type: "counter", summary: { total: 0, lastValue: null } });
    expect(((await (await admin(`/v1/buckets/del-web/events?name=${encodeURIComponent(target)}`)).json()) as { events: unknown[] }).events).toEqual([]);
    expect(((await (await admin(`/v1/buckets/del-web/breakdown?name=${encodeURIComponent(target)}&by=prop:kind`)).json()) as { rows: unknown[] }).rows).toEqual([]);
    expect(((await (await admin(`/v1/buckets/del-web/breakdown?name=${encodeURIComponent(target)}`)).json()) as { rows: unknown[] }).rows).toEqual([]);

    // Exact matching, unrelated events, the other bucket and receipt-based usage stay intact.
    expect(await series("del-web", "test/eventual")).toMatchObject({ summary: { total: 1 } });
    expect(await series("del-web", "other")).toMatchObject({ summary: { total: 1 } });
    expect(await series("del-other")).toMatchObject({ type: "gauge", summary: { total: 1, lastValue: 99 } });
    expect(await usageOf("del-web")).toBe(beforeUsage);

    expect((await send(created.ingestKey, [{ name: target, ok: true }])).status).toBe(202);
    expect(await series("del-web")).toMatchObject({ type: "counter", summary: { total: 1, lastValue: null } });
    expect(((await (await admin(`/v1/buckets/del-web/events?name=${encodeURIComponent(target)}`)).json()) as { events: unknown[] }).events).toHaveLength(1);
    expect(await usageOf("del-web")).toBe(beforeUsage + 1);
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

    // A read key opens live view for its own bucket, but not for another one.
    const readKey = ((await (await admin("/v1/buckets/livebucket/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const keyTicket = (buckets: unknown) =>
      fetch(`${base}/v1/live/tickets`, { method: "POST", headers: { authorization: `Bearer ${readKey}`, "content-type": "application/json" }, body: JSON.stringify({ buckets }) });
    const issuedRead = await keyTicket(["livebucket"]);
    expect(issuedRead.status).toBe(201);
    const readerTicket = (await issuedRead.json() as {ticket:string}).ticket;
    const viewer = new WebSocket(`${wsBase}/v1/buckets/livebucket/live?ticket=${readerTicket}`);
    const aggregates = new Promise<string>((resolve) => viewer.addEventListener("message", (e) => {
      if (JSON.parse(String(e.data)).type === "events") resolve(String(e.data));
    }));
    await new Promise<void>((resolve, reject) => {
      viewer.onopen = () => resolve();
      viewer.onerror = () => reject(new Error("read-only socket failed"));
    });
    expect((await keyTicket(["elsewhere"])).status).toBe(403);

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

    // Three minutes into the previous hour: in the past, so live ingest accepts it, whatever the date.
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
    const ts = hour + 3 * 60_000;
    const res = await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingestKey}` },
      body: JSON.stringify([
        { name: "signup", ok: true, value: 10, ts: new Date(ts).toISOString(), idempotencyKey: "live-1" },
        { name: "signup", ok: false, ts: new Date(ts + 1000).toISOString(), idempotencyKey: "live-2" },
      ]),
    });
    expect(res.status).toBe(202);
    const pushed = JSON.parse(await next((m) => m.includes('"events"'))) as { items: unknown[] };
    expect(Object.keys(JSON.parse(await aggregates)).sort()).toEqual(["at", "items", "type"]);
    viewer.close();
    expect(pushed.items).toEqual([
      { name: "signup", slot: hour, total: 2, submissionCount: 2, ok: 1, fail: 1, valueSum: 10, valueCount: 1, last: ts + 1000, lastValue: 10, lastValueTs: ts },
    ]);

    // A duplicate keyed event is not pushed again; a new one beside it is.
    messages.length = 0;
    const retried = await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingestKey}` },
      body: JSON.stringify([
        { name: "signup", ok: true, value: 10, ts: new Date(ts).toISOString(), idempotencyKey: "live-1" },
        { name: "signup", ok: true, value: 5, ts: new Date(ts + 2000).toISOString(), idempotencyKey: "live-3" },
      ]),
    });
    expect(await retried.json()).toEqual({ accepted: 1, duplicates: 1 });
    const pushed2 = JSON.parse(await next((m) => m.includes('"events"'))) as { items: unknown[] };
    expect(pushed2.items).toEqual([
      { name: "signup", slot: hour, total: 1, submissionCount: 1, ok: 1, fail: 0, valueSum: 5, valueCount: 1, last: ts + 2000, lastValue: 5, lastValueTs: ts + 2000 },
    ]);

    // An explicit counter reaches a live push as a weighted increment, not as one event.
    const counterRes = await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingestKey}` },
      body: JSON.stringify([{ name: "jobs", type: "counter", value: 738, ts: new Date(ts + 2000).toISOString() }]),
    });
    expect(counterRes.status).toBe(202);
    const counterPush = JSON.parse(await next((m) => m.includes('"jobs"'))) as { items: unknown[] };
    expect(counterPush.items).toEqual([
      { name: "jobs", slot: hour, total: 738, submissionCount: 1, ok: 0, fail: 0, valueSum: 738, valueCount: 1, last: ts + 2000, lastValue: 738, lastValueTs: ts + 2000 },
    ]);

    // Deleting the bucket closes its live sockets.
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
    expect((await admin("/v1/buckets/livebucket", { method: "DELETE" })).status).toBe(200);
    expect(await closed).toBe(1000);
  });
  it("diagnoses imported events older than retention without storing their input", async () => {
    expect((await admin("/v1/buckets/oldimport", { method: "PUT" })).status).toBe(201);
    expect((await admin("/v1/buckets/oldimport/retention", { method: "PUT", body: JSON.stringify({ raw: 30, "5m": 30, "1h": 30, "1d": 30 }) })).status).toBe(200);
    const tooOld = new Date(Date.now() - 31 * 86_400_000).toISOString();
    const secretish = "do-not-keep-this-input";
    const res = await admin("/v1/buckets/oldimport/import", { method: "POST", body: JSON.stringify([{ name: "signup", ts: tooOld, distinctId: secretish }]) });
    expect(res.status).toBe(400);
    const inspectionText = await (await admin("/v1/buckets/oldimport/inspect")).text();
    expect(JSON.parse(inspectionText).rejections).toEqual([expect.objectContaining({ index: 0, code: "event_before_retention" })]);
    expect(inspectionText).not.toContain(secretish);
  });

  it("inspects recent ingestion with contributions, redaction, diagnostics and scope checks", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/inspectme", { method: "PUT" })).json()) as { ingestKey: string };
    const now = Date.now();
    const firstTs = now - 10 * 60_000;
    const fixture = [
      { name: "export_duration", ts: firstTs, ok: true, value: 738, props: { plan: "pro", token: "supersecret" } },
      { name: "export_duration", ts: firstTs + 1000, ok: true, value: 616 },
      { name: "users", ts: firstTs + 2000, type: "gauge", value: 0 },
      { name: "late_counter", ts: firstTs - 5 * 60_000 },
      { name: "jobs_done", ts: firstTs + 3000, type: "counter", value: 12 },
    ];
    const accepted = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify(fixture) });
    expect(accepted.status).toBe(202);

    // Failed authentication is not attributed to the bucket, even when the key names it.
    const beforeBadAuth = (await (await admin("/v1/buckets/inspectme/inspect")).json()) as { rejections: unknown[] };
    const wrong = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer oc_inspectme_${"0".repeat(64)}` }, body: JSON.stringify({ name: "bad name" }) });
    expect(wrong.status).toBe(401);
    const afterBadAuth = (await (await admin("/v1/buckets/inspectme/inspect")).json()) as { rejections: unknown[] };
    expect(afterBadAuth.rejections).toHaveLength(beforeBadAuth.rejections.length);

    // Validated bucket requests leave safe diagnostics: batch positions and codes, never bodies.
    const invalid = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify([{ name: "ok" }, { name: "bad name" }]) });
    expect(invalid.status).toBe(400);
    const invalidJson = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: "not json" });
    expect(invalidJson.status).toBe(400);

    const res = await admin("/v1/buckets/inspectme/inspect?limit=20");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as {
      events: {
        id: number;
        eventAt: string;
        receivedAt: string;
        name: string;
        type: string | null;
        status: string;
        value: number | null;
        contribution: { total: number; valueSum: number; valueCount: number; gaugeReading: number | null; slot: string };
        payload: { props: Record<string, unknown> | null };
      }[];
      rejections: { index: number; code: string; batch: string; receivedAt: string }[];
      history: { rawAvailable: boolean; diagnosticsPersistent: boolean; diagnosticsTtlMs: number };
    };
    expect(body.history).toMatchObject({ rawAvailable: true, diagnosticsPersistent: false, diagnosticsTtlMs: 900000 });
    expect(body.events.map((e) => e.name)).toEqual(["jobs_done", "late_counter", "users", "export_duration", "export_duration"]);

    const samples = body.events.filter((e) => e.name === "export_duration");
    expect(samples.map((e) => e.contribution)).toEqual([
      expect.objectContaining({ total: 1, valueSum: 616, valueCount: 1, gaugeReading: null }),
      expect.objectContaining({ total: 1, valueSum: 738, valueCount: 1, gaugeReading: null }),
    ]);
    expect(samples[0]!.eventAt.endsWith("Z")).toBe(true);
    expect(samples[0]!.receivedAt.endsWith("Z")).toBe(true);
    expect(samples[1]!.payload.props).toEqual({ plan: "pro", token: "[redacted]" });
    const counter = body.events.find((e) => e.name === "late_counter")!;
    expect(counter).toMatchObject({ type: "counter", value: null, contribution: { total: 1, valueSum: 0, valueCount: 0, gaugeReading: null } });
    const gauge = body.events.find((e) => e.name === "users")!;
    expect(gauge).toMatchObject({ type: "gauge", value: 0, contribution: { total: 1, gaugeReading: 0, valueSum: 0 } });
    // An explicit counter's value is its increment: it is what the event adds to `total`.
    const jobs = body.events.find((e) => e.name === "jobs_done")!;
    expect(jobs).toMatchObject({ type: "counter", value: 12, contribution: { total: 12, valueSum: 12, valueCount: 1 } });

    // The series proves why the current aggregate differs from either submitted sample.
    const series = (await (await admin(`/v1/buckets/inspectme/series?name=export_duration&range=1h&interval=5m`)).json()) as { summary: { total: number; valueSum: number } };
    expect(series.summary).toMatchObject({ total: 2, valueSum: 1354 });
    const jobsSeries = (await (await admin(`/v1/buckets/inspectme/series?name=jobs_done&range=1h`)).json()) as { summary: { total: number } };
    expect(jobsSeries.summary.total).toBe(12);

    expect(body.rejections).toHaveLength(2);
    expect(body.rejections[0]).toMatchObject({ index: -1, code: "invalid_json" });
    expect(body.rejections[1]).toMatchObject({ index: 1, code: "invalid_name" });
    expect(body.rejections[0]!.batch).not.toBe(body.rejections[1]!.batch);
    expect(JSON.stringify(body)).not.toContain("supersecret");
    expect(JSON.stringify(body)).not.toContain(ingestKey);

    // Detailed inspection is for managers, not read-only keys or share links.
    const makeKey = async (access: string) => ((await (await admin("/v1/buckets/inspectme/keys", { method: "POST", body: JSON.stringify({ access }) })).json()) as { key: string }).key;
    const readKey = await makeKey("read");
    const manageKey = await makeKey("manage");
    expect((await fetch(`${base}/v1/buckets/inspectme/inspect`, { headers: { authorization: `Bearer ${readKey}` } })).status).toBe(403);
    expect((await fetch(`${base}/v1/buckets/inspectme/inspect`, { headers: { authorization: `Bearer ${manageKey}` } })).status).toBe(200);
    await admin("/v1/projects/insp", { method: "PUT", body: JSON.stringify({ buckets: ["inspectme"] }) });
    const share = (await (await admin("/v1/projects/insp/shares", { method: "POST", body: JSON.stringify({ live: true }) })).json()) as { token: string };
    expect((await fetch(`${base}/v1/buckets/inspectme/inspect`, { headers: { authorization: `Bearer ocs_${share.token}` } })).status).toBe(403);
  });

  it("says when raw-event history is unavailable while keeping rejection diagnostics", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/noraw", { method: "PUT" })).json()) as { ingestKey: string };
    expect((await admin("/v1/buckets/noraw/retention", { method: "PUT", body: JSON.stringify({ raw: 0 }) })).status).toBe(200);
    expect((await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify({ name: "live_only", value: 3 }) })).status).toBe(202);
    expect((await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify({ name: "bad name" }) })).status).toBe(400);

    const body = (await (await admin("/v1/buckets/noraw/inspect")).json()) as {
      events: unknown[];
      rejections: { code: string }[];
      history: { rawRetentionDays: number; rawAvailable: boolean; rawUnbounded: boolean; rawFrom: string | null; diagnosticsMaxEntries: number };
    };
    expect(body.events).toEqual([]);
    expect(body.rejections).toEqual([expect.objectContaining({ code: "invalid_name" })]);
    expect(body.history).toMatchObject({ rawRetentionDays: 0, rawAvailable: false, rawUnbounded: false, rawFrom: null, diagnosticsMaxEntries: 100 });
    const series = (await (await admin("/v1/buckets/noraw/series?name=live_only&range=1h")).json()) as { summary: { total: number; valueSum: number } };
    expect(series.summary).toMatchObject({ total: 1, valueSum: 3 });
  });

  it("sends detailed rows only to manager live sockets, not share-link sockets", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/livedetail", { method: "PUT" })).json()) as { ingestKey: string };
    await admin("/v1/projects/livedetailp", { method: "PUT", body: JSON.stringify({ buckets: ["livedetail"] }) });
    const share = (await (await admin("/v1/projects/livedetailp/shares", { method: "POST", body: JSON.stringify({ live: true }) })).json()) as { token: string };
    const wsBase = base.replace(/^http/, "ws");
    const open = async (ticket: string) => {
      const ws = new WebSocket(`${wsBase}/v1/buckets/livedetail/live?ticket=${ticket}`);
      const messages: string[] = [];
      ws.addEventListener("message", (e) => messages.push(String(e.data)));
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve());
        ws.addEventListener("error", () => reject(new Error("socket refused")));
      });
      const next = (test: (m: string) => boolean) =>
        new Promise<string>((resolve, reject) => {
          // Consumed messages are dropped, so a later wait cannot match an earlier push again;
          // the listener is removed when the wait ends, or it would keep consuming them.
          const cleanup = () => { clearTimeout(timer); ws.removeEventListener("message", check); };
          const timer = setTimeout(() => { cleanup(); reject(new Error(`no message; got ${messages.join(" | ")}`)); }, 10_000);
          const check = () => {
            const at = messages.findIndex(test);
            if (at < 0) return;
            cleanup();
            const hit = messages[at]!;
            messages.splice(0, at + 1);
            resolve(hit);
          };
          ws.addEventListener("message", check);
          check();
        });
      return { ws, next };
    };
    const ownerTicket = ((await (await admin("/v1/live/tickets", { method: "POST", body: JSON.stringify({ buckets: ["livedetail"] }) })).json()) as { ticket: string }).ticket;
    const shareTicket = ((await (await fetch(`${base}/v1/live/tickets`, { method: "POST", headers: { authorization: `Bearer ocs_${share.token}` }, body: JSON.stringify({ buckets: ["livedetail"] }) })).json()) as { ticket: string }).ticket;
    const owner = await open(ownerTicket);
    const shared = await open(shareTicket);
    await owner.next((m) => m.includes('"ready"'));
    await shared.next((m) => m.includes('"ready"'));

    // A rejection-only flush reaches the manager, and must not reach the share link at all:
    // before detailed rows existed its sockets never saw a push without items.
    const invalid = await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify({ name: "bad name" }) });
    expect(invalid.status).toBe(400);
    const rejectionPush = JSON.parse(await owner.next((m) => m.includes('"rejections"'))) as { items: unknown[]; rejections: { index: number; code: string }[] };
    expect(rejectionPush.items).toHaveLength(0);
    expect(rejectionPush.rejections).toEqual([expect.objectContaining({ index: 0, code: "invalid_name" })]);

    const valid = await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingestKey}` },
      body: JSON.stringify({ name: "export_run", ok: true, value: 738, props: { plan: "pro", token: "supersecret" } }),
    });
    expect(valid.status).toBe(202);

    const managerText = await owner.next((m) => m.includes('"events"'));
    const sharedText = await shared.next((m) => m.includes('"events"'));
    const manager = JSON.parse(managerText) as {
      items: unknown[];
      events: { id: number; name: string; value: number; contribution: { total: number; valueSum: number }; payload: { props: Record<string, unknown> } }[];
      rejections: { index: number; code: string }[];
    };
    expect(manager.items).toHaveLength(1);
    expect(manager.events).toHaveLength(1);
    expect(manager.events[0]).toMatchObject({ name: "export_run", value: 738, contribution: { total: 1, valueSum: 738 } });
    expect(manager.events[0]!.id).toEqual(expect.any(Number));
    expect(manager.events[0]!.payload.props).toEqual({ plan: "pro", token: "[redacted]" });
    expect(managerText).not.toContain("supersecret");
    expect(managerText).not.toContain(ingestKey);

    const sharedPush = JSON.parse(sharedText) as { items: unknown[] } & Record<string, unknown>;
    expect(sharedPush.items).toHaveLength(1);
    expect(sharedPush).not.toHaveProperty("events");
    expect(sharedPush).not.toHaveProperty("rejections");
    owner.ws.close();
    shared.ws.close();
  });

  it("serves reusable web reports at bucket and project scope with keys, paging and MCP parity", async () => {
    expect((await admin("/v1/buckets/webreport", { method: "PUT" })).status).toBe(201);
    const manageKey = ((await (await admin("/v1/buckets/webreport/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;
    const readKey = ((await (await admin("/v1/buckets/webreport/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const now = Date.now();
    const chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    const view = (ts: number, user: string, url: string, referrer?: string) => ({
      name: "$pv",
      ts,
      ip: user === "user-a" ? "203.0.113.10" : "203.0.113.11",
      distinctId: user,
      web: {
        url,
        ...(referrer ? { referrer } : {}),
        language: "en-US",
        viewportWidth: 1200,
        userAgent: chrome,
        country: "US",
        region: "CA",
      },
      props: { variant: "control" },
    });
    const imported = await fetch(`${base}/v1/buckets/webreport/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${manageKey}` },
      body: JSON.stringify({
        events: [
          { ...view(now - 50 * 60_000, "user-a", "https://shop.example/pricing?utm_source=google&utm_medium=cpc&utm_campaign=launch", "https://google.com/search"), type: "counter", value: 10 },
          view(now - 49 * 60_000, "user-a", "https://shop.example/docs/getting-started?utm_source=google&utm_medium=cpc&utm_campaign=launch", "https://google.com/search"),
          view(now - 48 * 60_000, "user-b", "https://shop.example/pricing"),
        ],
      }),
    });
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({ accepted: 3, raw: 3 });

    const reportBase = (extra = "") => `/v1/buckets/webreport/web/report?range=1h&interval=1h${extra}`;
    const reportUrl = (extra = "") => reportBase(`&metrics=pageviews,visitors${extra}`);
    const first = (await (await admin(reportUrl("&by=source&limit=20"))).json()) as any;
    expect(first.summary).toEqual({ pageviews: 3, visitors: 2 });
    expect(first.rows.map((r: any) => [r.dimensions.source, r.pageviews, r.visitors])).toEqual([
      ["google", 2, 1],
      ["direct", 1, 1],
    ]);
    expect(first.series.reduce((n: number, p: any) => n + p.pageviews, 0)).toBe(3);
    expect(first).toMatchObject({ resolution: "raw", timezone: "UTC", interval: "1h" });
    expect(first.coverage).toMatchObject({ complete: true, rawGap: null });
    expect(first.visitorModel.anonymous).toBe("daily-salted");
    expect(first.visitorModel.crossBucket).toContain("additive");

    const zoned = (await (await admin("/v1/buckets/webreport/web/report?from=2026-03-07T12:00:00Z&to=2026-03-10T12:00:00Z&interval=1d&timezone=America/New_York")).json()) as any;
    expect(zoned.timezone).toBe("America/New_York");
    expect(zoned.series.map((point: any) => point.start)).toEqual([
      "2026-03-07T05:00:00.000Z",
      "2026-03-08T05:00:00.000Z",
      "2026-03-09T04:00:00.000Z",
      "2026-03-10T04:00:00.000Z",
    ]);

    const google = (await (await admin(reportUrl(`&by=utm_campaign&filters=${encodeURIComponent(JSON.stringify({ source: "google", utm_campaign: "launch" }))}`))).json()) as any;
    expect(google.summary).toEqual({ pageviews: 2, visitors: 1 });
    expect(google.rows).toEqual([{ dimensions: { utm_campaign: "launch" }, pageviews: 2, visitors: 1 }]);
    const missing = (await (await admin(reportUrl(`&by=utm_campaign&filters=${encodeURIComponent(JSON.stringify({ utm_campaign: null }))}`))).json()) as any;
    expect(missing.summary).toEqual({ pageviews: 1, visitors: 1 });
    expect(missing.rows[0].dimensions.utm_campaign).toBe("Unknown");

    const secondary = (await (await admin(reportUrl("&by=source,pathname"))).json()) as any;
    expect(secondary.rows.map((r: any) => [r.dimensions.source, r.dimensions.pathname, r.pageviews])).toEqual([
      ["direct", "/pricing", 1],
      ["google", "/docs/getting-started", 1],
      ["google", "/pricing", 1],
    ]);

    const page1 = (await (await admin(reportUrl("&by=source&limit=1"))).json()) as any;
    expect(page1.rows).toHaveLength(1);
    expect(page1.paging).toMatchObject({ returned: 1, totalRows: 2 });
    expect(page1.paging.nextCursor).toMatch(/^wr_/);
    const page2 = (await (await admin(reportUrl(`&by=source&limit=1&cursor=${encodeURIComponent(page1.paging.nextCursor)}`))).json()) as any;
    expect(page2.rows).toHaveLength(1);
    expect(page2.rows[0].dimensions.source).toBe("direct");
    expect(page2.from).toBe(page1.from);
    expect(page2.to).toBe(page1.to);
    expect(page2.paging.nextCursor).toBeNull();
    expect((await admin(reportUrl(`&by=source&limit=2&cursor=${encodeURIComponent(page1.paging.nextCursor)}`))).status).toBe(400);

    const onlyVisitors = (await (await admin(reportBase("&metrics=visitors&by=source"))).json()) as any;
    expect(onlyVisitors.summary).toEqual({ visitors: 2 });
    expect(onlyVisitors.summary.pageviews).toBeUndefined();

    const dimensions = (await (await admin("/v1/buckets/webreport/web/dimensions")).json()) as any;
    expect(dimensions.dimensions.map((d: any) => d.name)).toEqual(expect.arrayContaining(["hostname", "pathname", "entry_path", "exit_path", "source", "channel", "referrer", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "country", "region", "city", "browser", "browser_version", "os", "os_version", "device", "language", "viewport"]));
    expect(dimensions.props.name).toBe("prop:<key>");
    expect((await admin(reportUrl("&by=not-a-dimension"))).status).toBe(400);
    expect((await admin("/v1/buckets/nope/web/report?range=1h")).status).toBe(404);

    const asKey = (key: string, path: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${key}` } });
    expect((await asKey(readKey, reportUrl("&by=source"))).status).toBe(200);
    expect((await fetch(`${base}${reportUrl("&by=source")}`)).status).toBe(401);
    expect((await admin("/v1/buckets/webreport-other", { method: "PUT" })).status).toBe(201);
    const otherKey = ((await (await admin("/v1/buckets/webreport-other/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    expect((await asKey(otherKey, reportUrl("&by=source"))).status).toBe(401);

    const rpc = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${readKey}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "web_report", arguments: { range: "1h", interval: "1h", by: ["source"], metrics: ["pageviews", "visitors", "visits", "views_per_visit", "visit_duration", "bounce_rate"] } } }),
    });
    expect(rpc.status).toBe(200);
    const tool = ((await rpc.json()) as any).result;
    expect(tool.isError).not.toBe(true);
    expect(tool.structuredContent.summary).toEqual({
      pageviews: 3,
      visitors: 2,
      visits: 2,
      views_per_visit: 1.5,
      views_per_visit_numerator: 3,
      views_per_visit_denominator: 2,
      visit_duration: 30,
      visit_duration_numerator: 60,
      visit_duration_denominator: 2,
      bounce_rate: 0.5,
      bounce_rate_numerator: 1,
      bounce_rate_denominator: 2,
    });
    expect(tool.structuredContent.rows.map((r: any) => [r.dimensions.source, r.pageviews])).toEqual([
      ["google", 2],
      ["direct", 1],
    ]);

    const absoluteRpc = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${readKey}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "web_report",
          arguments: { from: new Date(now - 50 * 60_000 - 1000).toISOString(), to: new Date(now - 50 * 60_000 + 1000).toISOString(), interval: "1h", by: ["source"] },
        },
      }),
    });
    const absoluteTool = ((await absoluteRpc.json()) as any).result;
    expect(absoluteTool.isError).not.toBe(true);
    expect(absoluteTool.structuredContent.summary).toEqual({ pageviews: 1, visitors: 1 });

    expect((await admin("/v1/buckets/webreport-b", { method: "PUT" })).status).toBe(201);
    const manageB = ((await (await admin("/v1/buckets/webreport-b/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;
    const importedB = await fetch(`${base}/v1/buckets/webreport-b/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${manageB}` },
      body: JSON.stringify({ events: [view(now - 47 * 60_000, "user-a", "https://shop.example/pricing?utm_source=newsletter&utm_medium=email&utm_campaign=launch")] }),
    });
    expect(importedB.status).toBe(200);
    expect((await admin("/v1/projects/webreport-p", { method: "PUT", body: JSON.stringify({ buckets: ["webreport", "webreport-b"] }) })).status).toBe(201);
    const projectKey = ((await (await admin("/v1/projects/webreport-p/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    expect((await asKey(projectKey, "/v1/projects/webreport-p/web/report?range=1h")).status).toBe(200);
    expect((await asKey(projectKey, "/v1/buckets/webreport/web/report?range=1h")).status).toBe(200);
    expect((await asKey(projectKey, "/v1/buckets/webreport-other/web/report?range=1h")).status).toBe(403);
    expect((await asKey(projectKey, "/v1/projects/webreport-p/web/report?range=1h&buckets=outside")).status).toBe(400);
    const project = (await (await admin("/v1/projects/webreport-p/web/report?range=1h&interval=1h&by=source&metrics=pageviews,visitors,visits,views_per_visit,visit_duration,bounce_rate")).json()) as any;
    expect(project.summary).toEqual({
      pageviews: 4,
      visitors: 3,
      visits: 3,
      views_per_visit: 4 / 3,
      views_per_visit_numerator: 4,
      views_per_visit_denominator: 3,
      visit_duration: 20,
      visit_duration_numerator: 60,
      visit_duration_denominator: 3,
      bounce_rate: 2 / 3,
      bounce_rate_numerator: 2,
      bounce_rate_denominator: 3,
    });
    expect(project.buckets).toEqual(["webreport", "webreport-b"]);
    expect(project.coverage.perBucket.map((b: any) => b.bucket)).toEqual(["webreport", "webreport-b"]);
    expect(project.visitorModel.crossBucket).toContain("additive");
    const narrowed = (await (await admin("/v1/projects/webreport-p/web/report?range=1h&buckets=webreport-b")).json()) as any;
    expect(narrowed.summary).toEqual({ pageviews: 1, visitors: 1 });
    expect(narrowed.buckets).toEqual(["webreport-b"]);

    const narrowedRpc = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${projectKey}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "web_report", arguments: { range: "1h", buckets: ["webreport-b"] } } }),
    });
    const narrowedTool = ((await narrowedRpc.json()) as any).result;
    expect(narrowedTool.isError).not.toBe(true);
    expect(narrowedTool.structuredContent.summary).toEqual({ pageviews: 1, visitors: 1 });
    expect(narrowedTool.structuredContent.buckets).toEqual(["webreport-b"]);

    const wrongScopeRpc = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${readKey}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "web_report", arguments: { range: "1h", buckets: ["webreport"] } } }),
    });
    expect(((await wrongScopeRpc.json()) as any).result.isError).toBe(true);

    const projectPage = (await (await admin("/v1/projects/webreport-p/web/report?range=1h&by=source&limit=1")).json()) as any;
    expect(projectPage.paging.nextCursor).toMatch(/^wr_/);
    expect((await admin(`/v1/projects/webreport-p/web/report?range=1h&by=source&limit=1&buckets=webreport-b&cursor=${encodeURIComponent(projectPage.paging.nextCursor)}`)).status).toBe(400);
  });

  it("derives finalized web visits, entry and exit paths, rates and acquisition in the report API", async () => {
    expect((await admin("/v1/buckets/webvisits", { method: "PUT" })).status).toBe(201);
    const now = Date.now();
    const start = now - 50 * 60_000;
    const view = (ts: number, user: "user-a" | "user-b", path: string, campaign = false) => ({
      name: "$pv",
      ts,
      distinctId: user,
      ip: user === "user-a" ? "203.0.113.40" : "203.0.113.41",
      web: { url: `https://shop.example${path}${campaign ? "?utm_source=newsletter&utm_medium=email&utm_campaign=launch" : ""}` },
    });
    const imported = await admin("/v1/buckets/webvisits/import", {
      method: "POST",
      body: JSON.stringify([
        view(start, "user-a", "/offer", true),
        view(start + 60_000, "user-a", "/buy"),
        view(start + 30_000, "user-b", "/offer"),
      ]),
    });
    expect(imported.status).toBe(200);

    const report = async (extra = "") =>
      (await (await admin(`/v1/buckets/webvisits/web/report?from=${start - 60_000}&to=${start + 10 * 60_000}&interval=1h&metrics=pageviews,visitors,visits,views_per_visit,visit_duration,bounce_rate${extra}`)).json()) as any;
    const first = await report();
    expect(first.summary).toEqual({
      pageviews: 3,
      visitors: 2,
      visits: 2,
      views_per_visit: 1.5,
      views_per_visit_numerator: 3,
      views_per_visit_denominator: 2,
      visit_duration: 30,
      visit_duration_numerator: 60,
      visit_duration_denominator: 2,
      bounce_rate: 0.5,
      bounce_rate_numerator: 1,
      bounce_rate_denominator: 2,
    });
    expect(first.coverage.visits).toMatchObject({ used: true, complete: true, current: "attributed_not_counted", timeAttribution: "visit_start" });
    expect(first.visitModel.timeoutSeconds).toBe(1800);

    const entries = await report("&by=entry_path");
    expect(entries.rows).toHaveLength(1);
    expect(entries.rows[0]).toMatchObject({ dimensions: { entry_path: "/offer" }, pageviews: 3, visits: 2, bounce_rate: 0.5 });
    const exits = await report("&by=exit_path");
    expect(exits.rows).toHaveLength(2);
    expect(exits.rows.map((row: any) => [row.dimensions.exit_path, row.visits])).toEqual(
      expect.arrayContaining([
        ["/offer", 1],
        ["/buy", 1],
      ]),
    );
    const sources = await report("&by=source,utm_campaign");
    expect(sources.rows.map((row: any) => [row.dimensions.source, row.dimensions.utm_campaign, row.pageviews, row.visits])).toEqual(
      expect.arrayContaining([
        ["direct", "Unknown", 1, 1],
        ["newsletter", "launch", 2, 1],
      ]),
    );

    const conversion = await admin("/v1/buckets/webvisits/import", {
      method: "POST",
      body: JSON.stringify([{ name: "signup", ts: start + 5 * 60_000, distinctId: "user-b", ip: "203.0.113.41" }]),
    });
    expect(conversion.status).toBe(200);
    const after = await report();
    expect(after.summary).toMatchObject({ visits: 2, bounce_rate: 0, bounce_rate_numerator: 0, bounce_rate_denominator: 2 });
  });

  it("runs an experiment: assignments, goal conversions per variant and results", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/abtest", { method: "PUT" })).json()) as { ingestKey: string };
    const readKey = ((await (await admin("/v1/buckets/abtest/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const asKey = (key: string, path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });
    const send = (body: unknown, token = ingestKey, origin?: string) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${token}`, ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });
    const goal = ((await (await admin("/v1/buckets/abtest/web/goals", { method: "POST", body: JSON.stringify({ name: "Signup", event: "signup" }) })).json()) as any).goal;

    const bad = await admin("/v1/buckets/abtest/web/experiments", { method: "POST", body: JSON.stringify({ key: "cta", variants: ["control", "green"], goals: ["gl_missing"] }) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error.code).toBe("invalid_experiment");
    const body = JSON.stringify({ key: "cta", name: "Checkout button", variants: ["control", "green"], goals: [goal.id] });
    expect((await asKey(readKey, "/v1/buckets/abtest/web/experiments", { method: "POST", body })).status).toBe(403);
    const createdRes = await admin("/v1/buckets/abtest/web/experiments", { method: "POST", body });
    expect(createdRes.status).toBe(201);
    const experiment = ((await createdRes.json()) as any).experiment;
    expect(experiment).toMatchObject({ key: "cta", status: "draft", goals: [goal.id], variants: [{ key: "control", weight: 1 }, { key: "green", weight: 1 }] });
    expect((await admin("/v1/buckets/abtest/web/experiments", { method: "POST", body })).status).toBe(409);
    const path = `/v1/buckets/abtest/web/experiments/${experiment.id}`;

    // A draft experiment counts nothing.
    expect((await send({ name: "$exp", distinctId: "early", exp: { cta: "green" } })).status).toBe(202);
    const started = await admin(path, { method: "PATCH", body: JSON.stringify({ status: "running" }) });
    expect(((await started.json()) as any).experiment.status).toBe("running");
    expect((await admin(path, { method: "PATCH", body: JSON.stringify({ variants: ["a", "b"] }) })).status).toBe(409);

    expect(
      (
        await send([
          { name: "$exp", distinctId: "u1", exp: { cta: "control" } },
          { name: "$exp", distinctId: "u2", exp: { cta: "green" } },
          { name: "$exp", distinctId: "u3", exp: { cta: "green" } },
          { name: "signup", distinctId: "u3", exp: { cta: "green" }, value: 30 },
          { name: "signup", distinctId: "u3", exp: { cta: "green" }, value: 20 },
          // Without exp a conversion is not attributed, and an unknown variant or experiment is ignored.
          { name: "signup", distinctId: "u1" },
          { name: "$exp", distinctId: "u4", exp: { cta: "purple" } },
          { name: "$exp", distinctId: "u5", exp: { other: "a" } },
        ])
      ).status,
    ).toBe(202);
    expect((await send({ name: "$exp", exp: { cta: "green", hero: "b" } })).status).toBe(400);

    const results = (await (await asKey(readKey, `${path}/results`)).json()) as any;
    expect(results.units).toEqual([
      { key: "control", weight: 1, units: 1 },
      { key: "green", weight: 1, units: 2 },
    ]);
    expect(results.goals[0]).toMatchObject({ goal: goal.id, name: "Signup", primary: true });
    expect(results.goals[0].variants.map((v: any) => [v.key, v.units, v.conversions])).toEqual([
      ["control", 1, 0],
      ["green", 2, 1],
    ]);
    // Goal values add up per unit: the second signup counts no new conversion but adds its value.
    expect(results.goals[0].hasValue).toBe(true);
    expect(results.goals[0].variants.map((v: any) => v.value)).toEqual([
      { total: 0, perUnit: 0 },
      { total: 50, perUnit: 25 },
    ]);
    expect(results.goals[0].variants[1]).toHaveProperty("chanceToBeat");
    expect(results.goals[0].variants[1]).toHaveProperty("valueComparison");
    expect((await asKey(readKey, `${path}/results?mde=0`)).status).toBe(400);
    expect((await asKey(readKey, "/v1/buckets/abtest/web/experiments/ex_missing/results")).status).toBe(404);
    expect(((await (await asKey(readKey, "/v1/buckets/abtest/web/experiments")).json()) as any).experiments).toHaveLength(1);

    // MCP reads the same list and results with a read key.
    const mcp = async (name: string, args: Record<string, unknown>) =>
      ((await (
        await asKey(readKey, "/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        })
      ).json()) as any).result;
    expect((await mcp("list_experiments", {})).structuredContent.experiments.map((x: any) => x.id)).toEqual([experiment.id]);
    const mcpResults = (await mcp("experiment_results", { id: experiment.id, mde: 0.2 })).structuredContent;
    expect(mcpResults).toMatchObject({ mde: 0.2, units: results.units });
    expect(mcpResults.goals[0].variants[1].value).toEqual({ total: 50, perUnit: 25 });
    expect((await mcp("experiment_results", { id: experiment.id, mde: 0 })).isError).toBe(true);

    // A browser key restricted to $pv still accepts the exposure event.
    const site = (await (await admin("/v1/buckets/abtest/ingest-keys", { method: "POST", body: JSON.stringify({ origins: ["https://shop.example"] }) })).json()) as { ingestKey: string };
    expect((await send({ name: "$exp", distinctId: "u6", exp: { cta: "control" } }, site.ingestKey, "https://shop.example")).status).toBe(202);
    expect((await send({ name: "signup", distinctId: "u6", exp: { cta: "control" } }, site.ingestKey, "https://shop.example")).status).toBe(403);
    const fromBrowser = (body: unknown, userAgent: string) =>
      fetch(`${base}/v1/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${site.ingestKey}`, origin: "https://shop.example", "user-agent": userAgent },
        body: JSON.stringify(body),
      });
    // A crawler that runs the page's script is stored as an event but counts as no unit.
    expect((await fromBrowser({ name: "$exp", distinctId: "crawler", exp: { cta: "green" } }, "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")).status).toBe(202);
    // Two anonymous visitors behind one address and browser in different variants are two units.
    const shared = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
    expect((await fromBrowser({ name: "$exp", exp: { cta: "control" } }, shared)).status).toBe(202);
    expect((await fromBrowser({ name: "$exp", exp: { cta: "green" } }, shared)).status).toBe(202);
    const mid = (await (await admin(`${path}/results`)).json()) as any;
    expect(mid.units.map((u: any) => u.units)).toEqual([3, 3]);
    expect(mid.anonymousUnits).toBe(2);

    // The goal cannot be deleted or redefined while the experiment measures it.
    const goalPath = `/v1/buckets/abtest/web/goals/${goal.id}`;
    const inUse = await admin(goalPath, { method: "DELETE" });
    expect(inUse.status).toBe(409);
    expect(((await inUse.json()) as any).error.code).toBe("goal_in_use");
    expect((await admin(goalPath, { method: "PATCH", body: JSON.stringify({ event: "signup_done" }) })).status).toBe(409);
    expect((await admin(goalPath, { method: "PATCH", body: JSON.stringify({ name: "Sign-up" }) })).status).toBe(200);

    const stopped = ((await (await admin(path, { method: "PATCH", body: JSON.stringify({ status: "stopped" }) })).json()) as any).experiment;
    expect(stopped.status).toBe("stopped");
    expect(stopped.endedAt).not.toBeNull();
    expect((await send({ name: "$exp", distinctId: "late", exp: { cta: "green" } })).status).toBe(202);
    const final = (await (await admin(`${path}/results`)).json()) as any;
    expect(final.units.map((u: any) => u.units)).toEqual([3, 3]);
    expect((await admin(path, { method: "DELETE" })).status).toBe(200);
    expect((await admin(path)).status).toBe(404);
    expect((await admin(goalPath, { method: "DELETE" })).status).toBe(200);
  });

  it("manages conversion goals and reports visit conversion with scoped access", async () => {
    expect((await admin("/v1/buckets/conversions", { method: "PUT" })).status).toBe(201);
    const asKey = (key: string, path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });
    const readKey = ((await (await admin("/v1/buckets/conversions/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const manageKey = ((await (await admin("/v1/buckets/conversions/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;
    const projectReadKey = ((await (await admin("/v1/projects/conversions/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const projectManageKey = ((await (await admin("/v1/projects/conversions/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;

    expect((await asKey(readKey, "/v1/buckets/conversions/web/goals", { method: "POST", body: JSON.stringify({ name: "Signup", event: "signup" }) })).status).toBe(403);
    expect((await asKey(projectReadKey, "/v1/buckets/conversions/web/goals")).status).toBe(200);
    expect((await asKey(projectReadKey, "/v1/buckets/conversions/web/goals", { method: "POST", body: JSON.stringify({ name: "Scoped", event: "signup" }) })).status).toBe(403);
    const projectCreated = await asKey(projectManageKey, "/v1/buckets/conversions/web/goals", { method: "POST", body: JSON.stringify({ name: "Scoped", event: "signup" }) });
    expect(projectCreated.status).toBe(201);
    expect((await asKey(projectManageKey, `/v1/buckets/conversions/web/goals/${((await projectCreated.json()) as any).goal.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await asKey(manageKey, "/v1/buckets/conversions/web/goals", { method: "POST", body: JSON.stringify({ name: "Bad", event: "$pv" }) })).status).toBe(400);
    const createdRes = await asKey(manageKey, "/v1/buckets/conversions/web/goals", {
      method: "POST",
      body: JSON.stringify({ name: "Signup", event: "signup", props: { plan: "free" } }),
    });
    expect(createdRes.status).toBe(201);
    const created = ((await createdRes.json()) as any).goal;
    expect(created).toMatchObject({ name: "Signup", type: "event", event: "signup", props: { plan: "free" } });
    expect((await asKey(manageKey, "/v1/buckets/conversions/web/goals", { method: "POST", body: JSON.stringify({ name: "Signup", event: "other" }) })).status).toBe(409);
    const list = (await (await asKey(readKey, "/v1/buckets/conversions/web/goals")).json()) as any;
    expect(list.goals).toHaveLength(1);
    expect(list.goals[0].id).toBe(created.id);
    expect((await (await asKey(readKey, `/v1/buckets/conversions/web/goals/${created.id}`)).json()) as any).toMatchObject({ goal: { id: created.id, name: "Signup" } });
    expect((await asKey(readKey, "/v1/buckets/conversions/web/goals/gl_missing")).status).toBe(404);

    const now = Date.now();
    const start = now - 50 * 60_000;
    const chrome = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36";
    const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";
    const view = (ts: number, user: "user-a" | "user-b", path: string, mobile = false) => ({
      name: "$pv",
      ts,
      distinctId: user,
      ip: user === "user-a" ? "203.0.113.50" : "203.0.113.51",
      web: {
        url: `https://shop.example${path}?utm_source=newsletter&utm_medium=email&utm_campaign=launch&token=query-secret#fragment-secret`,
        userAgent: mobile ? safari : chrome,
      },
    });
    const signup = (ts: number, plan: string, user: "user-a" | "user-c" = "user-a") => ({
      name: "signup",
      ts,
      distinctId: user,
      ip: user === "user-a" ? "203.0.113.50" : "203.0.113.52",
      props: { plan },
      web: { url: "https://shop.example/signup?token=query-secret#fragment-secret", userAgent: chrome },
    });
    const imported = await asKey(manageKey, "/v1/buckets/conversions/import", {
      method: "POST",
      body: JSON.stringify([
        view(start, "user-a", "/offer"),
        signup(start + 5 * 60_000, "free"),
        signup(start + 10 * 60_000, "free"),
        signup(start + 12 * 60_000, "pro"),
        view(start + 20 * 60_000, "user-b", "/offer", true),
      ]),
    });
    expect(imported.status).toBe(200);

    const query = `from=${encodeURIComponent(new Date(start - 60_000).toISOString())}&to=${encodeURIComponent(new Date(start + 60 * 60_000).toISOString())}&interval=1h`;
    const reportUrl = (extra = "") => `/v1/buckets/conversions/web/goals/report?id=${encodeURIComponent(created.id)}&${query}${extra}`;
    expect((await fetch(`${base}${reportUrl()}`)).status).toBe(401);
    expect((await asKey(readKey, reportUrl())).status).toBe(200);
    const report = (await (await asKey(readKey, reportUrl("&by=source,device"))).json()) as any;
    expect(report.goal).toMatchObject({ id: created.id, name: "Signup", type: "event" });
    expect(report.summary).toMatchObject({
      conversions: 2,
      converted_visitors: 1,
      converted_visits: 1,
      visits: 2,
      visit_conversion_rate: 0.5,
      visit_conversion_rate_numerator: 1,
      visit_conversion_rate_denominator: 2,
      orphaned_conversions: 0,
      cross_boundary_conversions: 0,
      unfinalized_visit_conversions: 0,
    });
    expect(report.rateDenominator).toMatchObject({ metric: "visit_conversion_rate", kind: "finalized_visits" });
    expect(report.series.reduce((n: number, point: any) => n + point.conversions, 0)).toBe(2);
    expect(report.rows.find((row: any) => row.dimensions.device === "desktop")).toMatchObject({
      dimensions: { source: "newsletter", device: "desktop" },
      conversions: 2,
      converted_visits: 1,
      visits: 1,
      visit_conversion_rate: 1,
    });
    expect(report.rows.find((row: any) => row.dimensions.device === "mobile")).toMatchObject({ conversions: 0, converted_visits: 0, visits: 1, visit_conversion_rate: 0 });
    expect(report.coverage.archive.used).toBe(false);
    expect(report.coverage.visits.complete).toBe(true);
    expect(report.conversionModel.denominator).toContain("finalized visits");
    expect(JSON.stringify(report)).not.toContain("query-secret");
    expect(JSON.stringify(report)).not.toContain("fragment-secret");
    expect(JSON.stringify(report)).not.toContain("visitorKey");

    let rpcId = 0;
    const rpc = async (token: string, name: string, args: Record<string, unknown>) =>
      ((await (
        await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
        })
      ).json()) as any).result;
    expect((await rpc(readKey, "list_conversion_goals", {})).structuredContent.goals[0].id).toBe(created.id);
    const mcpReport = await rpc(readKey, "conversion_report", { id: created.id, range: "1h", interval: "1h", metrics: ["conversions", "converted_visits", "visit_conversion_rate"] });
    expect(mcpReport.structuredContent.summary).toMatchObject({ conversions: 2, converted_visits: 1, visit_conversion_rate: 0.5 });
    const mcpGoal = await rpc(manageKey, "create_conversion_goal", { name: "MCP signup", event: "signup" });
    expect(mcpGoal.isError).toBeFalsy();
    const mcpGoalId = mcpGoal.structuredContent.goal.id as string;
    expect((await rpc(manageKey, "update_conversion_goal", { id: mcpGoalId, props: { plan: "pro" } })).structuredContent.goal.props).toEqual({ plan: "pro" });
    expect((await rpc(manageKey, "delete_conversion_goal", { id: mcpGoalId })).isError).toBeFalsy();

    const filtered = (await (await asKey(readKey, reportUrl(`&filters=${encodeURIComponent(JSON.stringify({ source: "newsletter", entry_path: "/offer" }))}`))).json()) as any;
    expect(filtered.summary.visit_conversion_rate).toBe(0.5);
    const noMatch = (await (await asKey(readKey, reportUrl(`&filters=${encodeURIComponent(JSON.stringify({ device: "tablet" }))}`))).json()) as any;
    expect(noMatch.summary).toMatchObject({ conversions: 0, visits: 0, visit_conversion_rate: null, visit_conversion_rate_denominator: 0 });

    const directImport = await asKey(manageKey, "/v1/buckets/conversions/import", {
      method: "POST",
      body: JSON.stringify([
        {
          name: "$pv",
          ts: start + 10 * 60_000,
          distinctId: "user-d",
          ip: "203.0.113.53",
          web: { url: "https://shop.example/direct", userAgent: chrome },
        },
      ]),
    });
    expect(directImport.status).toBe(200);
    const withDirect = (await (await asKey(readKey, reportUrl("&by=source,device"))).json()) as any;
    expect(withDirect.rows.find((row: any) => row.dimensions.source === "direct")).toMatchObject({ conversions: 0, visits: 1, visit_conversion_rate: 0 });

    const firstPage = (await (await asKey(readKey, reportUrl("&by=source,device&limit=1"))).json()) as any;
    expect(firstPage.rows).toHaveLength(1);
    expect(firstPage.paging.totalRows).toBe(3);
    expect(firstPage.paging.nextCursor).toBeTruthy();
    const secondPage = (await (await asKey(readKey, reportUrl(`&by=source,device&limit=1&cursor=${encodeURIComponent(firstPage.paging.nextCursor)}`))).json()) as any;
    expect(secondPage.rows).toHaveLength(1);
    expect(secondPage.paging.totalRows).toBe(3);
    expect(secondPage.rows[0].dimensions).not.toEqual(firstPage.rows[0].dimensions);

    const orphanImport = await asKey(manageKey, "/v1/buckets/conversions/import", {
      method: "POST",
      body: JSON.stringify([signup(start + 40 * 60_000, "free", "user-c")]),
    });
    expect(orphanImport.status).toBe(200);
    const orphaned = (await (await asKey(readKey, reportUrl())).json()) as any;
    expect(orphaned.summary).toMatchObject({ conversions: 3, converted_visitors: 2, converted_visits: 1, orphaned_conversions: 1 });

    const routeCreated = await asKey(manageKey, "/v1/buckets/conversions/web/goals", {
      method: "POST",
      body: JSON.stringify({ name: "Offer view", route: "/offer" }),
    });
    expect(routeCreated.status).toBe(201);
    const routeGoal = ((await routeCreated.json()) as any).goal;
    const routeReport = (await (await asKey(readKey, `/v1/buckets/conversions/web/goals/report?id=${routeGoal.id}&${query}`)).json()) as any;
    expect(routeReport.summary).toMatchObject({ conversions: 2, converted_visitors: 2, converted_visits: 2, visits: 3, visit_conversion_rate: 2 / 3, orphaned_conversions: 0 });

    const patched = await asKey(manageKey, `/v1/buckets/conversions/web/goals/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Free signup", props: { plan: "free", source: "site" } }),
    });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as any).goal).toMatchObject({ name: "Free signup", props: { plan: "free", source: "site" } });
    expect((await asKey(readKey, `/v1/buckets/conversions/web/goals/${created.id}`, { method: "DELETE" })).status).toBe(403);
    expect((await asKey(manageKey, `/v1/buckets/conversions/web/goals/${routeGoal.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await asKey(readKey, `/v1/buckets/conversions/web/goals/report?id=${routeGoal.id}&${query}`)).status).toBe(404);
  });

  it("charges page views, not their visit evidence, against the web report scan budget", async () => {
    expect((await admin("/v1/buckets/visitbudget", { method: "PUT" })).status).toBe(201);
    const start = Date.now() - 50 * 60_000;
    const total = 13_000; // Within the per-bucket limit alone, above it once each view's evidence row is added.
    const events = Array.from({ length: total }, (_, i) => ({
      name: "$pv",
      ts: start + i,
      distinctId: `user-${i % 130}`,
      ip: `203.0.113.${(i % 130) + 1}`,
      web: { url: "https://shop.example/a" },
    }));
    for (let at = 0; at < total; at += 500) {
      const res = await admin("/v1/buckets/visitbudget/import", { method: "POST", body: JSON.stringify(events.slice(at, at + 500)) });
      expect(res.status).toBe(200);
    }
    const res = await admin("/v1/buckets/visitbudget/web/report?range=1h&interval=1h&metrics=pageviews,visits&by=pathname");
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).summary).toMatchObject({ pageviews: total, visits: 130 });
  }, 60_000);

  it("reads a range of several days a day at a time, past the scan limit of one bucket", async () => {
    expect((await admin("/v1/buckets/longrange", { method: "PUT" })).status).toBe(201);
    const today = Math.floor(Date.now() / 86_400_000) * 86_400_000;
    const send = async (day: number, first: number, count: number) => {
      const events = Array.from({ length: count }, (_, i) => ({
        name: "$pv",
        ts: day + (first + i) * 1_000,
        distinctId: `user-${i % 100}`,
        ip: "203.0.113.60",
        web: { url: `https://shop.example/${i % 2 ? "a" : "b"}` },
      }));
      for (let at = 0; at < count; at += 500) {
        const res = await admin("/v1/buckets/longrange/import", { method: "POST", body: JSON.stringify(events.slice(at, at + 500)) });
        expect(res.status).toBe(200);
      }
    };
    const [one, two] = [today - 3 * 86_400_000, today - 2 * 86_400_000];
    await send(one, 0, 13_000);
    await send(two, 0, 13_000);
    const url = `/v1/buckets/longrange/web/report?from=${one}&to=${today}&interval=1d&metrics=pageviews,visitors,visits&by=pathname`;

    // No single scan may read this many rows; each day counts its 100 visitors, and the days add up.
    const body = (await (await admin(url)).json()) as any;
    expect(body.summary).toMatchObject({ pageviews: 26_000, visitors: 200, visits: 200 });
    expect(body.series.map((point: any) => [point.pageviews, point.visitors])).toEqual([[13_000, 100], [13_000, 100], [0, 0]]);
    expect(body.rows.map((row: any) => [row.dimensions.pathname, row.pageviews, row.visitors])).toEqual([["/a", 13_000, 100], ["/b", 13_000, 100]]);
    expect(body.coverage).toMatchObject({ complete: true, start: new Date(one).toISOString(), rawGap: null });
    expect(body.visitorModel.detail).toContain("also counts once per UTC day");

    // A day of more rows than one read may hold is read in pages, in a longer range and on its own.
    await send(one, 13_000, 13_000);
    const day = `from=${one}&to=${two}`;
    const longer = (await (await admin(url)).json()) as any;
    expect(longer.summary).toMatchObject({ pageviews: 39_000, visitors: 200, visits: 200 });
    expect(longer.rows.map((row: any) => [row.dimensions.pathname, row.pageviews, row.visitors])).toEqual([["/a", 19_500, 100], ["/b", 19_500, 100]]);
    const alone = (await (await admin(`/v1/buckets/longrange/web/report?${day}&interval=1h&metrics=pageviews,visitors,visits`)).json()) as any;
    expect(alone.summary).toMatchObject({ pageviews: 26_000, visitors: 100, visits: 100 });
    expect(alone.series.reduce((n: number, point: any) => n + point.pageviews, 0)).toBe(26_000);

    // Conversion reports read the same way, for the conversions and for the visits' first pages.
    const signups = [one, two].flatMap((at) => Array.from({ length: 10 }, (_, i) => ({ name: "signup", ts: at + (i + 200) * 1_000 + 1, distinctId: `user-${i}`, ip: "203.0.113.60" })));
    expect((await admin("/v1/buckets/longrange/import", { method: "POST", body: JSON.stringify(signups) })).status).toBe(200);
    const goalReport = async (goal: Record<string, unknown>, range: string) => {
      const created = await admin("/v1/buckets/longrange/web/goals", { method: "POST", body: JSON.stringify(goal) });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as any).goal.id;
      const read = async (q: string) => {
        const res = await admin(`/v1/buckets/longrange/web/goals/report?id=${id}&by=hostname&${q}`);
        expect(res.status).toBe(200);
        return (await res.json()) as any;
      };
      return [await read(`${range}&interval=1d`), await read(`${day}&interval=1h`)];
    };
    const [route, routeDay] = await goalReport({ name: "Page A", route: "/a" }, `from=${one}&to=${today}`);
    expect(route.summary).toMatchObject({ conversions: 19_500, converted_visitors: 100, converted_visits: 100, visits: 200, visit_conversion_rate: 0.5 });
    expect(route.series.map((point: any) => [point.conversions, point.converted_visits, point.visits])).toEqual([[13_000, 50, 100], [6_500, 50, 100], [0, 0, 0]]);
    expect(route.rows).toHaveLength(1);
    expect(route.rows[0]).toMatchObject({ dimensions: { hostname: "shop.example" }, conversions: 19_500, converted_visits: 100, visits: 200 });
    expect(route.visitorModel.detail).toContain("also counts once per UTC day");
    expect(routeDay.summary).toMatchObject({ conversions: 13_000, converted_visitors: 50, converted_visits: 50, visits: 100 });
    const [event, eventDay] = await goalReport({ name: "Signup", event: "signup" }, `from=${one}&to=${today}`);
    expect(event.summary).toMatchObject({ conversions: 20, converted_visitors: 20, converted_visits: 20, visits: 200, orphaned_conversions: 0 });
    expect(event.rows[0]).toMatchObject({ dimensions: { hostname: "shop.example" }, conversions: 20, visits: 200 });
    expect(eventDay.summary).toMatchObject({ conversions: 10, converted_visitors: 10, converted_visits: 10, visits: 100 });
  }, 60_000);

  it("reads the visits of a day in pages when they are more than one read may hold", async () => {
    expect((await admin("/v1/buckets/manyvisits", { method: "PUT" })).status).toBe(201);
    const day = Math.floor(Date.now() / 86_400_000) * 86_400_000 - 2 * 86_400_000;
    const visitors = 25_500;
    const events = Array.from({ length: visitors }, (_, i) => ({
      name: "$pv",
      ts: day + i * 1_000,
      ip: `10.0.${i >> 8}.${i & 255}`,
      web: { url: `https://shop.example/${i % 2 ? "a" : "b"}` },
    }));
    for (let at = 0; at < visitors; at += 2_000) {
      const parts = [0, 500, 1_000, 1_500].map((n) => events.slice(at + n, at + n + 500)).filter((part) => part.length);
      const sent = await Promise.all(parts.map((part) => admin("/v1/buckets/manyvisits/import", { method: "POST", body: JSON.stringify(part) })));
      expect(sent.map((res) => res.status)).toEqual(parts.map(() => 200));
    }
    const range = `from=${day}&to=${day + 86_400_000}&interval=1h`;
    const report = (await (await admin(`/v1/buckets/manyvisits/web/report?${range}&metrics=pageviews,visitors,visits,bounce_rate&by=pathname`)).json()) as any;
    expect(report.summary).toMatchObject({ pageviews: visitors, visitors, visits: visitors, bounce_rate: 1 });
    expect(report.rows.map((row: any) => [row.dimensions.pathname, row.visits])).toEqual([["/a", visitors / 2], ["/b", visitors / 2]]);
    const created = await admin("/v1/buckets/manyvisits/web/goals", { method: "POST", body: JSON.stringify({ name: "Page A", route: "/a" }) });
    const id = ((await created.json()) as any).goal.id;
    const goal = (await (await admin(`/v1/buckets/manyvisits/web/goals/report?id=${id}&${range}&by=source`)).json()) as any;
    expect(goal.summary).toMatchObject({ conversions: visitors / 2, converted_visits: visitors / 2, visits: visitors, orphaned_conversions: 0 });
  }, 60_000);

  it("ingests engagement updates without inflating pageviews, active visitors or event counts", async () => {
    const a = (await (await admin("/v1/buckets/engage-a", { method: "PUT" })).json()) as { ingestKey: string };
    const b = (await (await admin("/v1/buckets/engage-b", { method: "PUT" })).json()) as { ingestKey: string };
    const readKey = ((await (await admin("/v1/buckets/engage-a/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const now = Date.now();
    const token = (letter: string) => `pv_${letter.repeat(32)}`;
    const view = (ts: number, path: string, tokenValue?: string) => ({
      name: "$pv",
      ts,
      ip: "203.0.113.40",
      web: {
        url: `https://shop.example${path}`,
        language: "en-US",
        viewportWidth: 1200,
        userAgent: "Mozilla/5.0 Chrome/120 Safari/537.36",
        country: "US",
        ...(tokenValue ? { engagementToken: tokenValue } : {}),
      },
    });
    const postEvents = (key: string, events: unknown[]) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(events) });
    expect((await postEvents(a.ingestKey, [
      view(now - 50_000, "/a", token("a")),
      view(now - 40_000, "/a", token("b")),
      view(now - 30_000, "/a"),
      view(now - 20_000, "/b", token("d")),
    ])).status).toBe(202);
    expect((await postEvents(b.ingestKey, [view(now - 10_000, "/b", token("e"))])).status).toBe(202);

    const postEngagement = (key: string, updates: unknown[]) =>
      fetch(`${base}/v1/engagement`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ updates }) });
    const upd = (ts: number, tokenValue: string, path: string, seq: number, visibleMs: number, maxDepth: number, final = false) => ({
      token: tokenValue,
      path,
      seq,
      ts,
      visibleMs,
      maxDepth,
      final,
    });
    // A final replay is idempotent in the report; B arrives out of order and never sends a final.
    expect((await postEngagement(a.ingestKey, [
      upd(now - 35_000, token("a"), "/a", 2, 15_000, 80, true),
      upd(now - 38_000, token("b"), "/a", 2, 10_000, 20),
    ])).status).toBe(202);
    expect((await postEngagement(a.ingestKey, [
      upd(now - 35_000, token("a"), "/a", 2, 15_000, 80, true),
      upd(now - 39_000, token("b"), "/a", 1, 5_000, 10),
    ])).status).toBe(202);
    expect((await postEngagement(b.ingestKey, [upd(now - 5_000, token("e"), "/b", 1, 30_000, 100, true)])).status).toBe(202);

    const report = (await (await admin("/v1/buckets/engage-a/web/engagement?range=1h&interval=1h")).json()) as any;
    expect(report.summary).toEqual({
      pageviews: 4,
      instrumentedViews: 3,
      measuredViews: 2,
      measuredCoverage: 50,
      missingViews: 1,
      partialViews: 1,
      averageVisibleMs: 12_500,
      averageMaxDepth: 50,
      reach: { "25": 50, "50": 50, "75": 50, "100": 0 },
    });
    expect(report.rows.map((row: any) => [row.path, row.pageviews, row.measuredViews, row.missingViews])).toEqual([
      ["/a", 3, 2, 0],
      ["/b", 1, 0, 1],
    ]);
    expect(report.measurement.simultaneousTabs).toContain("independent");

    // The internal rows are not user events: names, recent raw reads and series cannot surface them.
    const names = (await (await admin("/v1/buckets/engage-a/names?range=1h")).json()) as any;
    expect(names.names.map((row: any) => row.name)).toEqual(["$pv"]);
    expect(names.names[0].total).toBe(4);
    const recent = (await (await admin("/v1/buckets/engage-a/events?limit=20")).json()) as any;
    expect(recent.events).toHaveLength(4);
    expect(recent.events.every((event: any) => event.name === "$pv")).toBe(true);
    expect((await admin("/v1/buckets/engage-a/series?name=%24engagement&range=1h")).status).toBe(400);

    // Engagement updates neither add pageviews nor extend the rolling active-visitor window.
    const webReport = (await (await admin("/v1/buckets/engage-a/web/report?range=1h")).json()) as any;
    expect(webReport.summary.pageviews).toBe(4);
    const active = (await (await admin("/v1/buckets/engage-a/active?window=5m")).json()) as any;
    expect(active).toMatchObject({ activeVisitors: 1, pageviews: 4 });

    // Origin-restricted browser ingest keys use the same rules as /v1/events.
    const restrictedRes = await admin("/v1/buckets/engage-a/ingest-keys", { method: "POST", body: JSON.stringify({ origins: ["https://shop.example"] }) });
    const restricted = ((await restrictedRes.json()) as { ingestKey: string }).ingestKey;
    const scopedUpdate = JSON.stringify(upd(now, token("9"), "/a", 1, 0, 0, true));
    const scopedPost = (origin: string | null) => fetch(`${base}/v1/engagement`, {
      method: "POST",
      headers: { authorization: `Bearer ${restricted}`, ...(origin ? { origin } : {}) },
      body: scopedUpdate,
    });
    expect((await scopedPost("https://evil.example")).status).toBe(403);
    expect((await scopedPost(null)).status).toBe(403);
    expect((await scopedPost("https://shop.example")).status).toBe(202);

    // Invalid measurement input is rejected atomically at the endpoint, including attempted extra fields.
    const invalid = await fetch(`${base}/v1/engagement`, {
      method: "POST",
      headers: { authorization: `Bearer ${a.ingestKey}` },
      body: JSON.stringify({ token: token("8"), path: "/a", seq: 1, visibleMs: 0, maxDepth: 0, text: "element text" }),
    });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.code).toBe("invalid_engagement");
    expect(((await (await admin("/v1/buckets/engage-a/web/engagement?range=1h")).json()) as any).summary.measuredViews).toBe(2);

    // Read-only keys can read the report; missing buckets and malformed input keep normal semantics.
    expect((await fetch(`${base}/v1/buckets/engage-a/web/engagement?range=1h`, { headers: { authorization: `Bearer ${readKey}` } })).status).toBe(200);
    expect((await admin("/v1/buckets/nope/web/engagement?range=1h")).status).toBe(404);
    expect((await admin("/v1/buckets/engage-a/web/engagement?range=1h&by=path")).status).toBe(400);

    // Projects merge numerator and denominator samples before deriving weighted averages.
    expect((await admin("/v1/projects/engage-p", { method: "PUT", body: JSON.stringify({ buckets: ["engage-a", "engage-b"] }) })).status).toBe(201);
    const project = (await (await admin("/v1/projects/engage-p/web/engagement?range=1h&interval=1h")).json()) as any;
    expect(project.summary).toMatchObject({
      pageviews: 5,
      instrumentedViews: 4,
      measuredViews: 3,
      measuredCoverage: 60,
      missingViews: 1,
      partialViews: 1,
      averageVisibleMs: 18_333.333333,
      averageMaxDepth: 66.666667,
    });
    expect(project.buckets).toEqual(["engage-a", "engage-b"]);

    // Cursor paging keeps the first window and walks deterministic path rows without repeats.
    const pageOne = (await (await admin("/v1/buckets/engage-a/web/engagement?range=1h&interval=1h&limit=1")).json()) as any;
    expect(pageOne.rows.map((row: any) => row.path)).toEqual(["/a"]);
    expect(pageOne.paging).toMatchObject({ limit: 1, returned: 1, totalRows: 2 });
    expect(pageOne.paging.nextCursor).toBeTruthy();
    const pageTwo = (await (await admin(`/v1/buckets/engage-a/web/engagement?range=1h&interval=1h&limit=1&cursor=${encodeURIComponent(pageOne.paging.nextCursor)}`)).json()) as any;
    expect(pageTwo.rows.map((row: any) => row.path)).toEqual(["/b"]);
    expect(pageTwo.paging.nextCursor).toBeNull();
    expect((await admin(`/v1/buckets/engage-a/web/engagement?range=2h&interval=1h&limit=1&cursor=${encodeURIComponent(pageOne.paging.nextCursor)}`)).status).toBe(400);

    const rpc = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${readKey}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "web_engagement", arguments: { range: "1h" } } }),
    });
    const tool = ((await rpc.json()) as any).result;
    expect(tool.isError).not.toBe(true);
    expect(tool.structuredContent.summary).toMatchObject({ pageviews: 4, measuredViews: 2, averageVisibleMs: 12_500 });

    // sendBeacon cannot set Authorization, so the same ingest key is accepted in `?key=`.
    const beacon = await fetch(`${base}/v1/engagement?key=${encodeURIComponent(a.ingestKey)}`, {
      method: "POST",
      body: JSON.stringify(upd(now, token("0"), "/beacon", 1, 0, 0, true)),
    });
    expect(beacon.status).toBe(202);

    // A final can cross the exact ten-minute lookahead through transport delay or tolerated clock skew.
    const edgeStart = now - 20 * 60_000;
    const edgeEnd = edgeStart + 60_000;
    expect((await postEvents(a.ingestKey, [view(edgeEnd - 1_000, "/edge", token("f"))])).status).toBe(202);
    expect((await postEngagement(a.ingestKey, [
      {
        token: token("f"),
        path: "/edge",
        seq: 1,
        ts: edgeEnd + 600_001,
        visibleMs: 599_000,
        maxDepth: 60,
        final: true,
      },
    ])).status).toBe(202);
    const edge = (await (await admin(`/v1/buckets/engage-a/web/engagement?from=${edgeStart}&to=${edgeEnd}`)).json()) as any;
    expect(edge.summary).toMatchObject({ pageviews: 1, instrumentedViews: 1, measuredViews: 1, averageVisibleMs: 599_000 });
    expect(edge.rows).toEqual([expect.objectContaining({ path: "/edge", measuredViews: 1 })]);
  });

  it("fills web reports from the archive and makes raw-only retention gaps explicit", async () => {
    const created = (await (await admin("/v1/buckets/webarch", { method: "PUT" })).json()) as { ingestKey: string };
    // Old enough for the visit to be final at the report's read time.
    const viewed = Date.now() - 50 * 60_000;
    const sent = await admin("/v1/buckets/webarch/import", {
      method: "POST",
      body: JSON.stringify([
        { name: "$pv", ts: viewed, ip: "203.0.113.20", distinctId: "archive-user", web: { url: "https://shop.example/landing?utm_source=google&utm_campaign=archive", engagementToken: `pv_${"f".repeat(32)}` } },
        {
          name: "signup",
          ts: viewed + 40 * 60_000,
          ip: "203.0.113.20",
          distinctId: "archive-user",
          props: { plan: "free" },
          web: { url: "https://shop.example/signup?token=query-secret#fragment-secret", userAgent: "Mozilla/5.0 secret-agent-token Chrome/120" },
        },
      ]),
    });
    expect(sent.status).toBe(200);
    const engagementSent = await fetch(`${base}/v1/engagement`, {
      method: "POST",
      headers: { authorization: `Bearer ${created.ingestKey}` },
      body: JSON.stringify({ token: `pv_${"f".repeat(32)}`, path: "/landing", seq: 1, ts: viewed + 5_000, visibleMs: 5_000, maxDepth: 75, final: true }),
    });
    expect(engagementSent.status).toBe(202);
    expect((await admin("/v1/buckets/webarch/retention", { method: "PUT", body: JSON.stringify({ raw: 0 }) })).status).toBe(200);

    const objects = async () => ((await (await admin("/v1/buckets/webarch/archive?range=2d")).json()) as { objects: unknown[] }).objects;
    for (let i = 0; i < 30; i++) {
      if ((await objects()).length) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect((await objects()).length).toBeGreaterThan(0);
    const archivedEvents = await (await admin("/v1/buckets/webarch/archive/events?range=2d")).text();
    expect(archivedEvents).toContain("signup");
    for (const forbidden of ["query-secret", "fragment-secret", "secret-agent-token"]) expect(archivedEvents).not.toContain(forbidden);

    const auto = (await (await admin("/v1/buckets/webarch/web/report?range=1h&by=utm_campaign&metrics=pageviews,visitors,visits,views_per_visit,bounce_rate")).json()) as any;
    expect(auto.summary).toEqual({
      pageviews: 1,
      visitors: 1,
      visits: 1,
      views_per_visit: 1,
      views_per_visit_numerator: 1,
      views_per_visit_denominator: 1,
      bounce_rate: 1,
      bounce_rate_numerator: 1,
      bounce_rate_denominator: 1,
    });
    expect(auto.rows).toEqual([
      {
        dimensions: { utm_campaign: "archive" },
        pageviews: 1,
        visitors: 1,
        visits: 1,
        views_per_visit: 1,
        views_per_visit_numerator: 1,
        views_per_visit_denominator: 1,
        bounce_rate: 1,
        bounce_rate_numerator: 1,
        bounce_rate_denominator: 1,
      },
    ]);
    expect(auto.coverage.sources).toContain("archive");
    expect(auto.coverage.archive.used).toBe(true);
    expect(auto.coverage.rawGap).toMatchObject({ reason: "raw_retention" });

    const archived = (await (await admin("/v1/buckets/webarch/web/report?range=1h&source=archive&metrics=pageviews,visitors,visits,bounce_rate")).json()) as any;
    expect(archived.summary).toMatchObject({ pageviews: 1, visitors: 1, visits: 1, bounce_rate: 1 });
    // A longer range reads the same archive in pieces of whole days, with coverage of the whole range.
    const long = (await (await admin("/v1/buckets/webarch/web/report?range=7d&interval=1d&metrics=pageviews,visitors,visits")).json()) as any;
    expect(long.summary).toMatchObject({ pageviews: 1, visitors: 1, visits: 1 });
    expect(long.coverage).toMatchObject({ complete: false, start: `${new Date(viewed).toISOString().slice(0, 10)}T00:00:00.000Z`, archive: { used: true } });
    expect(long.coverage.archive.objects).toBeGreaterThan(0);
    const raw = (await (await admin("/v1/buckets/webarch/web/report?range=1h&source=raw")).json()) as any;
    expect(raw.summary).toEqual({ pageviews: 0, visitors: 0 });
    expect(raw.coverage.complete).toBe(false);
    expect(raw.coverage.rawGap).toMatchObject({ reason: "raw_retention" });

    const archivedEngagement = (await (await admin("/v1/buckets/webarch/web/engagement?range=1h&source=archive")).json()) as any;
    expect(archivedEngagement.summary).toMatchObject({
      pageviews: 1,
      instrumentedViews: 1,
      measuredViews: 1,
      averageVisibleMs: 5_000,
      averageMaxDepth: 75,
    });
    const rawEngagement = (await (await admin("/v1/buckets/webarch/web/engagement?range=1h&source=raw")).json()) as any;
    expect(rawEngagement.summary).toMatchObject({ pageviews: 0, measuredViews: 0 });

    const keyFor = async (path: string, access: "read" | "manage") => {
      const res = await admin(`${path}/keys`, { method: "POST", body: JSON.stringify({ access }) });
      expect(res.status).toBe(201);
      return ((await res.json()) as { key: string }).key;
    };
    const bucketPath = "/v1/buckets/webarch";
    const projectPath = "/v1/projects/webarch";
    const readBucket = await keyFor(bucketPath, "read");
    const readProject = await keyFor(projectPath, "read");
    const manageProject = await keyFor(projectPath, "manage");
    const readAll = await keyFor("/v1", "read");
    const asKey = (key: string, path: string, source = "") => fetch(`${base}${path}/web/report?range=1h${source}`, {
      headers: { authorization: `Bearer ${key}` },
    });
    for (const [key, path] of [[readBucket, bucketPath], [readProject, projectPath], [readAll, projectPath]] as const) {
      expect((await asKey(key, path, "&source=archive")).status).toBe(403);
      for (const source of ["", "&source=auto"]) {
        const res = await asKey(key, path, source);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          source: "raw",
          summary: { pageviews: 0, visitors: 0 },
          coverage: { sources: ["raw"], archive: { used: false } },
        });
      }
    }
    const permitted = await asKey(manageProject, projectPath, "&source=archive");
    expect(permitted.status).toBe(200);
    expect(await permitted.json()).toMatchObject({ summary: { pageviews: 1 } });

    const asEngagementKey = (key: string, path: string, source = "") => fetch(`${base}${path}/web/engagement?range=1h${source}`, {
      headers: { authorization: `Bearer ${key}` },
    });
    for (const [key, path] of [[readBucket, bucketPath], [readProject, projectPath], [readAll, projectPath]] as const) {
      expect((await asEngagementKey(key, path, "&source=archive")).status).toBe(403);
      const res = await asEngagementKey(key, path, "&source=auto");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ source: "raw", summary: { pageviews: 0, measuredViews: 0 }, coverage: { archive: { used: false } } });
    }
    expect((await asEngagementKey(manageProject, projectPath, "&source=archive")).status).toBe(200);

    const rpc = (source: "archive" | "auto") => fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${readProject}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "web_report", arguments: { range: "1h", source } } }),
    });
    expect(await (await rpc("archive")).json()).toMatchObject({ result: { isError: true } });
    expect(await (await rpc("auto")).json()).toMatchObject({ result: { structuredContent: { source: "raw", summary: { pageviews: 0 } } } });
  });

  it("keeps reading purged days from the archive after raw retention is raised", async () => {
    const path = "/v1/buckets/webraise";
    expect((await admin(path, { method: "PUT" })).status).toBe(201);
    const day = 86_400_000;
    const first = Math.floor(Date.now() / day) * day - 5 * day;
    const page = (ts: number, plan: boolean) => ({ name: "$pv", ts, ip: "203.0.113.30", web: { url: "https://shop.example/a" }, props: { plan } });
    const imported = await admin(`${path}/import`, {
      method: "POST",
      body: JSON.stringify([page(first + 5_000, true), page(first + day, false), page(Date.now() - 60_000, true)]),
    });
    expect(imported.ok).toBe(true);
    expect((await admin(`${path}/retention`, { method: "PUT", body: JSON.stringify({ raw: 1 }) })).status).toBe(200);
    const report = async (query: string) => (await (await admin(`${path}/web/report?${query}`)).json()) as any;
    for (let i = 0; i < 40; i++) {
      if ((await report(`from=${first}&source=raw`)).summary.pageviews === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect((await admin(`${path}/retention`, { method: "PUT", body: JSON.stringify({ raw: 30 }) })).status).toBe(200);

    // Midnight of the first archived day is covered, though its first event came five seconds later.
    const auto = await report(`from=${first}&by=prop:plan&metrics=pageviews`);
    expect(auto.summary).toEqual({ pageviews: 3 });
    expect(auto.rows).toEqual([
      { dimensions: { "prop:plan": true }, pageviews: 2 },
      { dimensions: { "prop:plan": false }, pageviews: 1 },
    ]);
    expect(auto.coverage).toMatchObject({ complete: true, start: new Date(first).toISOString(), archive: { used: true }, rawGap: { reason: "raw_retention" } });
    expect((await report(`from=${first - day}`)).coverage).toMatchObject({ complete: false, start: new Date(first).toISOString() });
    expect((await report(`from=${first}&source=raw`)).coverage).toMatchObject({ complete: false });
  });

  it("answers 400 for times no date can hold", async () => {
    expect((await admin("/v1/buckets/hugetime", { method: "PUT" })).status).toBe(201);
    for (const read of ["web/report", "series"]) {
      const res = await admin(`/v1/buckets/hugetime/${read}?to=9000000000000000&range=1h`);
      expect([read, res.status]).toEqual([read, 400]);
    }
  });

  it("archives each generation of a reused bucket name in its own namespace", async () => {
    const make = async (label: string) => {
      const created = (await (await admin("/v1/buckets/reused", { method: "PUT" })).json()) as { ingestKey: string };
      const sent = await fetch(`${base}/v1/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${created.ingestKey}` },
        body: JSON.stringify([{ name: "release", props: { label } }]),
      });
      expect(sent.status).toBe(202);
      expect((await admin("/v1/buckets/reused/retention", { method: "PUT", body: JSON.stringify({ raw: 0 }) })).status).toBe(200);
    };
    const archive = async () => (await (await admin("/v1/buckets/reused/archive?range=400d")).json()) as { objects: { key: string }[] };
    const waitForArchive = async () => {
      for (let i = 0; i < 30; i++) {
        const listed = await archive();
        if (listed.objects.length) return listed.objects.map((o) => o.key);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error("archive write did not finish");
    };

    await make("first");
    const firstKeys = await waitForArchive();
    expect(firstKeys).toHaveLength(1);
    expect(firstKeys[0]).toMatch(/^reused\/gen_[0-9a-f]{32}\/\d{4}-\d{2}-\d{2}\/\d{12}-\d{12}-[0-9a-f]{32}\.ndjson\.gz$/);
    const firstGeneration = /^(reused\/gen_[0-9a-f]{32})\//.exec(firstKeys[0]!)![1];

    expect((await admin("/v1/buckets/reused", { method: "DELETE" })).status).toBe(200);
    await make("second");
    const secondKeys = await waitForArchive();
    expect(secondKeys).toHaveLength(1);
    expect(secondKeys[0]).not.toBe(firstKeys[0]);
    const secondGeneration = /^(reused\/gen_[0-9a-f]{32})\//.exec(secondKeys[0]!)![1];
    expect(secondGeneration).not.toBe(firstGeneration);
    expect(secondKeys[0]).toContain(`${secondGeneration}/`);

    const events = await (await admin("/v1/buckets/reused/archive/events?range=400d")).text();
    expect(events).toContain("second");
    expect(events).not.toContain("first");
    const breakdown = (await (await admin("/v1/buckets/reused/breakdown?name=release&by=prop:label&source=archive&range=400d")).json()) as { rows: { key: string; total: number }[] };
    expect(breakdown.rows.map((r) => [r.key, r.total])).toEqual([["second", 1]]);
  });

  it("filters a deleted event out of archive reads without hiding data ingested later", async () => {
    const target = "arch/event";
    const created = (await (await admin("/v1/buckets/delarch", { method: "PUT" })).json()) as { ingestKey: string };
    const send = (events: unknown[]) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${created.ingestKey}` }, body: JSON.stringify(events) });
    expect((await send([
      { name: target, props: { phase: "old" } },
      { name: "arch/keep", props: { phase: "keep" } },
    ])).status).toBe(202);
    expect((await admin("/v1/buckets/delarch/retention", { method: "PUT", body: JSON.stringify({ raw: 0 }) })).status).toBe(200);

    const objects = async () => ((await (await admin("/v1/buckets/delarch/archive?range=400d")).json()) as { objects: unknown[] }).objects;
    const waitForObjects = async (count: number) => {
      for (let i = 0; i < 30; i++) {
        const listed = await objects();
        if (listed.length >= count) return listed;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error("archive write did not finish");
    };
    const archivedText = async () => (await admin("/v1/buckets/delarch/archive/events?range=400d")).text();

    await waitForObjects(1);
    const before = await archivedText();
    expect(before).toContain('"name":"arch/event"');
    expect(before).toContain('"phase":"old"');
    expect(before).toContain('"phase":"keep"');

    const path = `/v1/buckets/delarch/events?name=${encodeURIComponent(target)}`;
    expect((await admin(path, { method: "DELETE" })).status).toBe(200);
    const filtered = await archivedText();
    expect(filtered).not.toContain('"name":"arch/event"');
    expect(filtered).toContain('"name":"arch/keep"');

    // The immutable object is not rewritten, but the deletion watermark only covers what was
    // received before it. Raw ids keep increasing even when the raw table was emptied, so the
    // same name can be archived again afterwards.
    expect((await admin("/v1/buckets/delarch/retention", { method: "PUT", body: JSON.stringify({ raw: 90 }) })).status).toBe(200);
    expect((await send([{ name: target, props: { phase: "new" } }])).status).toBe(202);
    expect((await admin("/v1/buckets/delarch/retention", { method: "PUT", body: JSON.stringify({ raw: 0 }) })).status).toBe(200);
    await waitForObjects(2);

    const after = await archivedText();
    expect(after).toContain('"phase":"new"');
    expect(after).not.toContain('"phase":"old"');
    expect(after).toContain('"phase":"keep"');
    const breakdown = (await (await admin(`/v1/buckets/delarch/breakdown?name=${encodeURIComponent(target)}&by=prop:phase&source=archive&range=400d`)).json()) as {
      rows: { key: string; total: number }[];
    };
    expect(breakdown.rows.map((r) => [r.key, r.total])).toEqual([["new", 1]]);
  });

  it("resolves retention from global, project and bucket settings and pushes it to buckets", async () => {
    const put = (path: string, body: unknown) => admin(path, { method: "PUT", body: JSON.stringify(body) });
    const read = async (path: string) => (await (await admin(path)).json()) as Record<string, unknown>;
    await admin("/v1/buckets/keep-a", { method: "PUT" });
    await admin("/v1/buckets/keep-b", { method: "PUT" });
    await put("/v1/projects/keep", { buckets: ["keep-a", "keep-b"] });

    expect((await fetch(`${base}/v1/settings/retention`)).status).toBe(401);
    const defaults = { raw: 90, "5m": 90, "1h": 400, "1d": null };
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
      inherited: { raw: 7, "5m": 90, "1h": 90, "1d": null },
      effective: { raw: 7, "5m": 14, "1h": 90, "1d": null },
      project: "keep",
      projects: ["keep"],
    });
    // Each bucket's Durable Object holds its own effective settings.
    expect((await read("/v1/buckets/keep-a")).retention).toEqual({ raw: 7, "5m": 14, "1h": 90, "1d": null });
    expect(await read("/v1/buckets/keep-b")).toMatchObject({ rawRetentionDays: 7, retention: { raw: 7, "5m": 90, "1h": 90, "1d": null } });
    expect(await read("/v1/projects/keep/retention")).toMatchObject({ retention: { "1h": 90 }, effective: { raw: 7, "5m": 90, "1h": 90, "1d": null } });

    // Moving to a project with no setting of its own brings the global setting back.
    expect((await put("/v1/projects/keep-other", { buckets: ["keep-b"] })).status).toBe(201);
    expect((await read("/v1/buckets/keep-b")).retention).toEqual({ ...defaults, raw: 7 });
    expect((await admin("/v1/projects/nope/retention")).status).toBe(404);

    expect((await put("/v1/settings/retention", {})).status).toBe(200);
    expect((await read("/v1/buckets/keep-b")).retention).toEqual(defaults);
    const series = await read("/v1/buckets/keep-b/series?name=x&range=24h");
    expect(series).toMatchObject({ interval: "1h", resolution: "5m" });
  });

  it("lets an MCP client sign in with OAuth and shows charts through MCP Apps", async () => {
    await admin("/v1/buckets/oauthb", { method: "PUT" });
    const ingest = ((await (await admin("/v1/buckets/oauthb/rotate-key", { method: "POST" })).json()) as { ingestKey: string }).ingestKey;
    await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingest}` }, body: JSON.stringify([{ name: "sync", ok: true }, { name: "sync", ok: false, reason: "timeout" }]) });
    const made = (await (await admin("/v1/buckets/oauthb/keys", { method: "POST", body: "{}" })).json()) as { id: string; key: string };

    // Discovery starts from the 401 on /mcp.
    const challenge = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(challenge.status).toBe(401);
    const metaUrl = /resource_metadata="([^"]+)"/.exec(challenge.headers.get("www-authenticate") ?? "")?.[1];
    expect(metaUrl).toBe(`${base}/.well-known/oauth-protected-resource/mcp`);
    const prm = (await (await fetch(metaUrl!)).json()) as { resource: string; authorization_servers: string[] };
    expect(prm).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [base] });
    const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, any>;
    expect(as).toMatchObject({ issuer: base, code_challenge_methods_supported: ["S256"], registration_endpoint: `${base}/oauth/register` });

    // Registration: https, loopback http and app schemes only.
    const register = (body: unknown) => fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await register({ redirect_uris: ["http://evil.example/cb"] })).status).toBe(400);
    expect((await register({ redirect_uris: ["javascript:alert(1)"] })).status).toBe(400);
    const reg = await register({ client_name: "Test <Agent>", redirect_uris: ["http://127.0.0.1:3000/callback"] });
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };

    const verifier = "v".repeat(20) + "-verifier-for-the-test-0123456789";
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const challengeB64 = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    // A loopback redirect may come back on another port.
    const redirect = "http://127.0.0.1:51234/callback";
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirect, code_challenge: challengeB64, code_challenge_method: "S256", state: "s1", scope: "read", resource: `${base}/mcp` });

    expect((await fetch(`${as.authorization_endpoint}?${new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: "https://evil.example/cb" })}`)).status).toBe(400);
    const noPkce = await fetch(`${as.authorization_endpoint}?${new URLSearchParams({ ...Object.fromEntries(q), code_challenge_method: "plain" })}`, { redirect: "manual" });
    expect(new URL(noPkce.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");

    const page = await fetch(`${as.authorization_endpoint}?${q}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await page.text();
    expect(html).toContain("Connect Test &#60;Agent&#62;");
    expect(html).toContain("127.0.0.1:51234");
    // The script that offers the dashboard's saved admin token runs under the page's nonce only.
    const nonce = /script-src 'nonce-([0-9a-f]+)'/.exec(page.headers.get("content-security-policy")!)?.[1];
    expect(nonce).toBeTruthy();
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain("Continue as admin");

    const submit = (extra: Record<string, string | string[]>) => {
      const body = new URLSearchParams(Object.fromEntries(q));
      for (const [k, v] of Object.entries(extra)) {
        body.delete(k);
        for (const x of [v].flat()) body.append(k, x);
      }
      return fetch(as.authorization_endpoint, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
    };
    expect((await submit({ decision: "allow", credential: ingest })).status).toBe(401);
    expect((await submit({ decision: "allow", credential: "ocr_oauthb_" + "0".repeat(64) })).status).toBe(401);
    const denied = new URL((await submit({ decision: "deny" })).headers.get("location")!);
    expect(denied.searchParams.get("error")).toBe("access_denied");

    const allowed = await submit({ decision: "allow", credential: made.key });
    expect(allowed.status).toBe(302);
    const back = new URL(allowed.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(redirect);
    expect(back.searchParams.get("state")).toBe("s1");
    const code = back.searchParams.get("code")!;

    const token = (form: Record<string, string>) =>
      fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id, ...form }) });
    expect((await token({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: "x".repeat(43) })).status).toBe(400);
    const issued = await token({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier });
    expect(issued.status).toBe(200);
    const t1 = (await issued.json()) as { access_token: string; refresh_token: string; token_type: string; expires_in: number };
    expect(t1).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect(JSON.stringify(t1)).not.toContain(made.key);
    // Codes work once.
    expect((await token({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier })).status).toBe(400);

    let id = 0;
    const rpc = async (method: string, params: unknown, bearer: string) =>
      fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const init = (await (await rpc("initialize", { protocolVersion: "2025-06-18" }, t1.access_token)).json()) as any;
    expect(init.result.instructions).toContain('bucket "oauthb"');
    expect(init.result.capabilities.resources).toBeDefined();
    const rates = (await (await rpc("tools/call", { name: "success_rate", arguments: {} }, t1.access_token)).json()) as any;
    expect(rates.result.structuredContent.events).toEqual([{ name: "sync", total: 2, ok: 1, fail: 1, successRate: 0.5 }]);

    // MCP Apps: chart tools point at one ui:// resource, which reads back as an app.
    const tools = ((await (await rpc("tools/list", {}, t1.access_token)).json()) as any).result.tools as any[];
    const uri = tools.find((t) => t.name === "query_series")._meta.ui.resourceUri;
    expect(uri).toBe("ui://opencounter/chart.html");
    expect(tools.find((t) => t.name === "list_marks")._meta).toBeUndefined();
    const listed = ((await (await rpc("resources/list", {}, t1.access_token)).json()) as any).result.resources;
    expect(listed).toEqual([expect.objectContaining({ uri, mimeType: "text/html;profile=mcp-app" })]);
    const content = ((await (await rpc("resources/read", { uri }, t1.access_token)).json()) as any).result.contents[0];
    expect(content.mimeType).toBe("text/html;profile=mcp-app");
    expect(content.text).toContain("ui/notifications/tool-result");
    expect(content.text).toContain("Engagement by path");
    expect(content.text).toContain('s.measurement && s.dimension === "path"');
    expect(((await (await rpc("resources/read", { uri: "ui://nope" }, t1.access_token)).json()) as any).error.code).toBe(-32002);

    // Refresh tokens rotate and work once.
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: t1.refresh_token });
    expect(refreshed.status).toBe(200);
    const t2 = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect((await token({ grant_type: "refresh_token", refresh_token: t1.refresh_token })).status).toBe(400);
    expect((await rpc("ping", {}, t2.access_token)).status).toBe(200);

    // A tampered token gets nothing. The last digit always changes, whatever the signature ends in.
    const tampered = t2.access_token.slice(0, -1) + (t2.access_token.endsWith("0") ? "1" : "0");
    expect((await rpc("ping", {}, tampered)).status).toBe(401);

    // Deleting the key ends access granted with it.
    expect((await admin(`/v1/buckets/oauthb/keys/${made.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await rpc("ping", {}, t2.access_token)).status).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: t2.refresh_token })).status).toBe(400);

    // With the admin token, the person picks what to grant, as on the Keys page.
    const picker = await submit({ decision: "allow", credential: ADMIN });
    expect(picker.status).toBe(200);
    const pickHtml = await picker.text();
    expect(pickHtml).toContain('name="bucket" value="oauthb"');
    expect(pickHtml).toContain("All projects");
    const pick = { decision: "allow", credential: ADMIN, step: "pick" };
    const codeOf = async (res: Response) => {
      expect(res.status).toBe(302);
      const c = new URL(res.headers.get("location")!).searchParams.get("code")!;
      const issued = await token({ grant_type: "authorization_code", code: c, redirect_uri: redirect, code_verifier: verifier });
      expect(issued.status).toBe(200);
      return (await issued.json()) as { access_token: string; refresh_token: string; scope: string };
    };
    const t3 = await codeOf(await submit({ ...pick, bucket: "oauthb" }));
    const events = (await (await rpc("tools/call", { name: "list_events", arguments: {} }, t3.access_token)).json()) as any;
    expect(events.result.structuredContent.names.map((n: { name: string }) => n.name)).toEqual(["sync"]);
    // Nothing picked, or only names that do not exist, shows the picker again.
    expect((await submit(pick)).status).toBe(200);
    expect((await submit({ ...pick, bucket: "missing" })).status).toBe(200);

    // Several picks: a project covers buckets added to it later, a bucket stays itself.
    for (const b of ["oauth-p1", "oauth-x"]) await admin(`/v1/buckets/${b}`, { method: "PUT" });
    expect((await admin("/v1/projects/oauthp", { method: "PUT", body: JSON.stringify({ buckets: ["oauth-p1"] }) })).status).toBeLessThan(300);
    const tm = await codeOf(await submit({ ...pick, project: "oauthp", bucket: ["oauthb", "oauth-p1"] }));
    const init2 = (await (await rpc("initialize", { protocolVersion: "2025-06-18" }, tm.access_token)).json()) as any;
    expect(init2.result.instructions).toContain("projects oauthp");
    const listOf = async (bucket: string) => (await (await rpc("tools/call", { name: "list_events", arguments: { bucket } }, tm.access_token)).json()) as any;
    expect((await listOf("oauthb")).result.isError).toBeFalsy();
    expect((await listOf("oauth-x")).result.isError).toBe(true);
    await admin("/v1/buckets/oauth-p2", { method: "PUT" });
    expect((await admin("/v1/projects/oauthp", { method: "PUT", body: JSON.stringify({ buckets: ["oauth-p1", "oauth-p2"] }) })).status).toBeLessThan(300);
    expect((await listOf("oauth-p2")).result.isError).toBeFalsy();

    // Specific grants name one incarnation. Deleting it ends them, and a same-name replacement needs new consent.
    const ping = async (token: string) => (await rpc("ping", {}, token)).status;
    const account = await codeOf(await submit({ ...pick, all: "1" }));
    const projectScope = async (token: string, bucket: string) =>
      (await (await rpc("tools/call", { name: "list_events", arguments: { bucket } }, token)).json()) as any;

    // A key that reaches only picked names becomes the same kind of generation-bound multi-grant.
    const keyResponse = await admin("/v1/keys", { method: "POST", body: JSON.stringify({ buckets: ["oauthb"] }) });
    expect(keyResponse.status).toBe(201);
    const scopedKey = (await keyResponse.json()) as { id: string; key: string };
    const keyed = await codeOf(await submit({ decision: "allow", credential: scopedKey.key }));
    expect(await ping(keyed.access_token)).toBe(200);

    // Revoking an all-scope key still ends OAuth access granted through it.
    const revokedKey = (await (await admin("/v1/keys", { method: "POST", body: JSON.stringify({ buckets: ["oauthb"] }) })).json()) as { id: string; key: string };
    const revoked = await codeOf(await submit({ decision: "allow", credential: revokedKey.key }));
    expect(await ping(revoked.access_token)).toBe(200);
    expect((await admin(`/v1/keys/${revokedKey.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await ping(revoked.access_token)).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: revoked.refresh_token })).status).toBe(400);

    // So does revoking the project key a grant was made with.
    expect((await admin("/v1/buckets/oauth-keyed-b?project=oauth-keyed", { method: "PUT" })).status).toBeLessThan(300);
    const projectKey = (await (await admin("/v1/projects/oauth-keyed/keys", { method: "POST", body: "{}" })).json()) as { id: string; key: string };
    const projectKeyed = await codeOf(await submit({ decision: "allow", credential: projectKey.key }));
    expect(await ping(projectKeyed.access_token)).toBe(200);
    expect((await admin(`/v1/projects/oauth-keyed/keys/${projectKey.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await ping(projectKeyed.access_token)).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: projectKeyed.refresh_token })).status).toBe(400);

    await admin("/v1/buckets/oauth-alone-b?project=oauth-alone", { method: "PUT" });
    const projectOnly = await codeOf(await submit({ ...pick, project: "oauth-alone" }));
    expect(await ping(projectOnly.access_token)).toBe(200);
    expect(await ping(t3.access_token)).toBe(200);
    expect(await ping(account.access_token)).toBe(200);

    expect((await admin("/v1/buckets/oauthb", { method: "DELETE" })).status).toBe(200);
    expect(await ping(t3.access_token)).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: t3.refresh_token })).status).toBe(400);
    expect(await ping(keyed.access_token)).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: keyed.refresh_token })).status).toBe(400);
    expect(await ping(tm.access_token)).toBe(200);
    const renewedMulti = await token({ grant_type: "refresh_token", refresh_token: tm.refresh_token });
    expect(renewedMulti.status).toBe(200);
    tm.refresh_token = ((await renewedMulti.json()) as { refresh_token: string }).refresh_token;
    expect((await listOf("oauthb")).result.isError).toBe(true);
    expect(await ping(account.access_token)).toBe(200);

    expect((await admin("/v1/buckets/oauthb", { method: "PUT" })).status).toBeLessThan(300);
    expect(await ping(t3.access_token)).toBe(401);
    expect(await ping(keyed.access_token)).toBe(401);
    expect((await listOf("oauthb")).result.isError).toBe(true);
    expect((await projectScope(account.access_token, "oauthb")).result.isError).toBeFalsy();
    const replacementConsent = await codeOf(await submit({ ...pick, bucket: "oauthb" }));
    expect(await ping(replacementConsent.access_token)).toBe(200);

    expect((await admin("/v1/buckets/oauth-alone-b", { method: "DELETE" })).status).toBe(200);
    expect(await ping(projectOnly.access_token)).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: projectOnly.refresh_token })).status).toBe(400);
    expect((await admin("/v1/buckets/oauth-alone-b?project=oauth-alone", { method: "PUT" })).status).toBeLessThan(300);
    expect(await ping(projectOnly.access_token)).toBe(401);

    for (const b of ["oauth-p1", "oauth-p2"]) expect((await admin(`/v1/buckets/${b}`, { method: "DELETE" })).status).toBe(200);
    expect(await ping(tm.access_token)).toBe(401);
    expect((await admin("/v1/buckets/oauth-p1?project=oauthp", { method: "PUT" })).status).toBeLessThan(300);
    expect(await ping(tm.access_token)).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: tm.refresh_token })).status).toBe(400);
    expect(await ping(account.access_token)).toBe(200);
    expect((await token({ grant_type: "refresh_token", refresh_token: account.refresh_token })).status).toBe(200);

    // A client that asked for read alone gets read, whatever the admin picks.
    expect(pickHtml).toContain('name="all" value="1"');
    expect(pickHtml).not.toContain('value="manage"');
    const grantFor = async (extra: Record<string, string>) => codeOf(await submit({ ...pick, ...extra }));
    const capped = await grantFor({ all: "1", access: "manage" });
    expect(capped.scope).toBe("read");
    const names = async (t: string) => (((await (await rpc("tools/list", {}, t)).json()) as any).result.tools as { name: string }[]).map((x) => x.name);
    expect(await names(capped.access_token)).toContain("list_buckets");
    expect(await names(capped.access_token)).not.toContain("create_bucket");

    // Asking for manage lets the admin grant it, over everything.
    const managePage = await submit({ decision: "allow", credential: ADMIN, scope: "read manage" });
    expect(await managePage.text()).toContain('value="manage"');
    const full = await grantFor({ scope: "read manage", all: "1", access: "manage" });
    expect(full.scope).toBe("read manage");
    expect(await names(full.access_token)).toContain("create_bucket");
    const made2 = (await (await rpc("tools/call", { name: "create_bucket", arguments: { name: "oauth-new" } }, full.access_token)).json()) as any;
    expect(made2.result.structuredContent.ingestKey).toMatch(/^oc_oauth-new_/);
  });

  it("counts rolling active visitors, latest pages and scoped access", async () => {
    const a = (await (await admin("/v1/buckets/active-a", { method: "PUT" })).json()) as { ingestKey: string };
    const b = (await (await admin("/v1/buckets/active-b", { method: "PUT" })).json()) as { ingestKey: string };
    const other = (await (await admin("/v1/buckets/active-other", { method: "PUT" })).json()) as { ingestKey: string };
    const now = Date.now();
    const ts = (agoSec: number) => new Date(now - agoSec * 1000).toISOString();
    const send = (key: string, events: unknown[]) =>
      fetch(`${base}/v1/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify(events),
      });
    // A: /a then /b; B: /c; C: /b, plus signups (one identified twice, one anonymous) and a gauge.
    expect(
      (
        await send(a.ingestKey, [
          { name: "$pv", ts: ts(180), ip: "203.0.113.1", props: { page: "/a" } },
          { name: "$pv", ts: ts(30), ip: "203.0.113.1", props: { page: "/b" } },
          { name: "$pv", ts: ts(200), ip: "203.0.113.2", props: { page: "/c" } },
          { name: "$pv", ts: ts(90), ip: "203.0.113.3", props: { page: "/b" } },
          { name: "signup", ts: ts(20), distinctId: "u1", props: { page: "/b" } },
          { name: "signup", ts: ts(10), distinctId: "u1", props: { page: "/b" } },
          { name: "signup", ts: ts(15), ip: "203.0.113.4", props: { page: "/signup" } },
          { name: "mem", type: "gauge", value: 5, ts: ts(5) },
        ])
      ).status,
    ).toBe(202);
    expect((await send(b.ingestKey, [{ name: "$pv", ts: ts(5), ip: "203.0.113.5", props: { page: "/z" } }])).status).toBe(202);
    expect((await send(other.ingestKey, [{ name: "$pv", ts: ts(5), ip: "203.0.113.6" }])).status).toBe(202);

    const raw = await admin("/v1/buckets/active-a/active?window=5m");
    expect(raw.status).toBe(200);
    const text = await raw.text();
    const active = JSON.parse(text) as {
      asOf: string;
      windowSeconds: number;
      activeVisitors: number;
      pageviews: number;
      coverage: { from: string; to: string; complete: boolean };
      pages: { rows: { path: string; visitors: number }[]; otherVisitors: number; unknownVisitors: number };
    };
    expect(active).toMatchObject({
      windowSeconds: 300,
      activeVisitors: 3,
      pageviews: 4,
      pages: { rows: [{ path: "/b", visitors: 2 }, { path: "/c", visitors: 1 }], otherVisitors: 0, unknownVisitors: 0 },
    });
    expect(Date.parse(active.asOf)).toBeGreaterThanOrEqual(now);
    expect(active.coverage).toMatchObject({ complete: false });
    expect(Date.parse(active.coverage.from)).toBeLessThanOrEqual(Date.parse(active.coverage.to));
    expect(Date.parse(active.coverage.to)).toBe(Date.parse(active.asOf));
    // No raw IPs, visitor hashes or individual visitor fields appear in the response.
    expect(text).not.toContain("203.0.113");
    expect(text).not.toMatch(/"visitor":/);
    expect(Object.keys(active).sort()).toEqual(["activeVisitors", "asOf", "coverage", "pages", "pageviews", "windowSeconds"]);

    // Explicit event selection, identified-only mode and gauges.
    expect(
      await (await admin("/v1/buckets/active-a/active?window=5m&name=signup")).json(),
    ).toMatchObject({
      activeVisitors: 2,
      pageviews: 3,
      pages: { rows: [{ path: "/b", visitors: 1 }, { path: "/signup", visitors: 1 }] },
    });
    expect(
      await (await admin("/v1/buckets/active-a/active?window=5m&name=signup&identified=1")).json(),
    ).toMatchObject({ activeVisitors: 1, pageviews: 2, pages: { rows: [{ path: "/b", visitors: 1 }] } });
    expect(await (await admin("/v1/buckets/active-a/active?window=1m&name=mem")).json()).toMatchObject({
      windowSeconds: 60,
      activeVisitors: 0,
      pageviews: 0,
      pages: { rows: [] },
    });
    expect((await admin("/v1/buckets/active-a/active?window=2h")).status).toBe(400);
    expect((await admin("/v1/buckets/active-a/active?window=nope")).status).toBe(400);
    expect((await admin("/v1/buckets/active-a/active?identified=maybe")).status).toBe(400);
    expect((await admin("/v1/buckets/nope/active")).status).toBe(404);

    // Imports never enter active state, even with a current timestamp.
    const manage = ((await (await admin("/v1/buckets/active-a/keys", { method: "POST", body: JSON.stringify({ access: "manage" }) })).json()) as { key: string }).key;
    const imported = await fetch(`${base}/v1/buckets/active-a/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${manage}` },
      body: JSON.stringify([{ name: "$pv", ts: new Date(now).toISOString(), ip: "203.0.113.9", props: { page: "/import" } }]),
    });
    expect(imported.status).toBe(200);
    expect(await (await admin("/v1/buckets/active-a/active?window=5m")).json()).toMatchObject({ activeVisitors: 3, pageviews: 4 });

    // Read permissions: a read key for the bucket works; other buckets and anonymous calls do not.
    const read = ((await (await admin("/v1/buckets/active-a/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    const withRead = await fetch(`${base}/v1/buckets/active-a/active?window=5m`, { headers: { authorization: `Bearer ${read}` } });
    expect(withRead.status).toBe(200);
    expect(withRead.headers.get("access-control-allow-origin")).toBe("*");
    const otherKey = ((await (await admin("/v1/buckets/active-other/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    expect((await fetch(`${base}/v1/buckets/active-a/active`, { headers: { authorization: `Bearer ${otherKey}` } })).status).toBe(401);
    expect((await fetch(`${base}/v1/buckets/active-a/active`)).status).toBe(401);

    // A project key reads active for its buckets only; the compact overview field stays range-independent.
    expect((await admin("/v1/projects/active-proj", { method: "PUT", body: JSON.stringify({ buckets: ["active-a", "active-b"] }) })).status).toBe(201);
    const projectKey = ((await (await admin("/v1/projects/active-proj/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    expect((await fetch(`${base}/v1/buckets/active-a/active`, { headers: { authorization: `Bearer ${projectKey}` } })).status).toBe(200);
    expect((await fetch(`${base}/v1/buckets/active-other/active`, { headers: { authorization: `Bearer ${projectKey}` } })).status).toBe(403);
    const one = (await (await admin("/v1/buckets/active-a/overview?range=7d")).json()) as { active: Record<string, unknown> };
    const short = (await (await admin("/v1/buckets/active-a/overview?range=1h")).json()) as { active: Record<string, unknown> };
    expect(one.active).toMatchObject({ windowSeconds: 300, activeVisitors: 3, pageviews: 4 });
    expect(one.active).not.toHaveProperty("pages");
    expect(short.active).toMatchObject({ activeVisitors: 3, pageviews: 4 });
    const project = (await (await admin("/v1/projects/active-proj/overview?range=24h")).json()) as { active: Record<string, unknown> };
    expect(project.active).toMatchObject({ windowSeconds: 300, activeVisitors: 4, pageviews: 5 });
    expect(project.active).not.toHaveProperty("pages");

    // Deleting a bucket removes its active state; recreating the name starts another generation clean.
    const gen = (await (await admin("/v1/buckets/active-gen", { method: "PUT" })).json()) as { ingestKey: string };
    expect((await send(gen.ingestKey, [{ name: "$pv", ip: "203.0.113.8", props: { page: "/old" } }])).status).toBe(202);
    expect(await (await admin("/v1/buckets/active-gen/active")).json()).toMatchObject({ activeVisitors: 1, pageviews: 1 });
    expect((await admin("/v1/buckets/active-gen", { method: "DELETE" })).status).toBe(200);
    expect((await admin("/v1/buckets/active-gen/active")).status).toBe(404);
    expect((await admin("/v1/buckets/active-gen", { method: "PUT" })).status).toBe(201);
    expect(await (await admin("/v1/buckets/active-gen/active")).json()).toMatchObject({
      activeVisitors: 0,
      pageviews: 0,
      pages: { rows: [], otherVisitors: 0, unknownVisitors: 0 },
    });

    const docs = await (await fetch(`${base}/docs`)).text();
    expect(docs).toContain("/active?window=5m");
  });
});

describe("usage", () => {
  it("counts events, not requests, and keeps deleted buckets' events", async () => {
    const usage = async (q = "") => (await (await admin(`/v1/usage${q}`)).json()) as any;
    const { ingestKey } = (await (await admin("/v1/buckets/metered", { method: "PUT" })).json()) as { ingestKey: string };
    // Usage accounting does not depend on keeping any raw events.
    expect((await admin("/v1/buckets/metered/retention", { method: "PUT", body: JSON.stringify({ raw: 0 }) })).status).toBe(200);
    const send = (n: number) =>
      fetch(`${base}/v1/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${ingestKey}` },
        body: JSON.stringify(Array.from({ length: n }, () => ({ name: "tick" }))),
      });
    expect((await send(50)).status).toBeLessThan(300);
    expect((await send(1)).status).toBeLessThan(300);

    const before = await usage();
    expect(before.month).toBe(new Date().toISOString().slice(0, 7));
    expect(before.buckets.find((b: { bucket: string }) => b.bucket === "metered")).toEqual({ bucket: "metered", events: 51 });
    expect(before.owners).toEqual([{ owner: "", events: before.events }]);

    expect((await admin("/v1/buckets/metered", { method: "DELETE" })).status).toBe(200);
    const after = await usage();
    expect(after.buckets.some((b: { bucket: string }) => b.bucket === "metered")).toBe(false);
    expect(after.deleted - before.deleted).toBe(51);
    expect(after.events).toBe(before.events);

    // Repeating the deletion does not count it again, and reusing the name starts a clean bucket.
    expect((await admin("/v1/buckets/metered", { method: "DELETE" })).status).toBe(404);
    expect((await usage()).events).toBe(before.events);
    const reused = (await (await admin("/v1/buckets/metered", { method: "PUT" })).json()) as { ingestKey: string };
    expect((await fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${reused.ingestKey}` }, body: JSON.stringify([{ name: "tick" }, { name: "tick" }]) })).status).toBeLessThan(300);
    const reuse = await usage();
    expect(reuse.events).toBe(before.events + 2);
    expect(reuse.deleted).toBe(after.deleted);
    expect(reuse.buckets.find((b: { bucket: string }) => b.bucket === "metered")).toEqual({ bucket: "metered", events: 2 });

    expect((await usage("?month=2001-01")).events).toBe(0);
    expect((await admin("/v1/usage?month=2026-13")).status).toBe(400);
    expect((await fetch(`${base}/v1/usage`)).status).toBe(401);
  });
});

describe("event name and failure reason limits", () => {
  it("enforces the event name limit, frees deleted names and groups excess reasons over HTTP", async () => {
    const { ingestKey } = (await (await admin("/v1/buckets/limits", { method: "PUT" })).json()) as { ingestKey: string };
    const send = (events: unknown[]) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify(events) });
    const limit = LIMITS.maxEventNamesPerBucket;
    for (let i = 0; i < limit; i += 500) {
      const batch = Array.from({ length: Math.min(500, limit - i) }, (_, j) => ({ name: `e_${i + j}`, ok: true }));
      expect((await send(batch)).status).toBe(202);
    }
    const over = await send([{ name: "e_0", ok: true }, { name: "new_name" }]);
    expect(over.status).toBe(400);
    const body = (await over.json()) as { error: { code: string; message: string; details: { index: number; message: string }[] } };
    expect(body.error.code).toBe("invalid_events");
    expect(body.error.details).toEqual([{ index: 1, message: expect.stringContaining("props") }]);
    // Existing names still work, and nothing from the rejected batch was stored.
    expect((await send([{ name: "e_0", ok: true }])).status).toBe(202);
    const first = (await (await admin("/v1/buckets/limits/overview?range=24h")).json()) as {
      limits: { eventNames: { used: number; limit: number; bucket: string }; reasons: { limit: number } };
      names: { name: string; total: number }[];
    };
    expect(first.limits.eventNames).toEqual({ used: limit, limit, bucket: "limits" });
    expect(first.limits.reasons).toEqual({ limit: LIMITS.maxReasonsPerEventName });
    expect(first.names.find((n) => n.name === "e_0")!.total).toBe(2);

    // Deleting one name frees its place for a new one.
    expect((await admin("/v1/buckets/limits/events?name=e_1", { method: "DELETE" })).status).toBe(200);
    expect((await send([{ name: "new_name", ok: true }])).status).toBe(202);
    const second = (await (await admin("/v1/buckets/limits/overview?range=24h")).json()) as typeof first;
    expect(second.limits.eventNames.used).toBe(limit);

    // Imports follow the same name rule: an existing name is accepted, a new one over the limit is rejected.
    const importBody = (events: unknown[]) =>
      admin("/v1/buckets/limits/import", { method: "POST", body: JSON.stringify(events) });
    const oldTs = new Date(Date.now() - 60_000).toISOString();
    const importOver = await importBody([{ name: "e_2", ts: oldTs, ok: true }, { name: "import_new", ts: oldTs, ok: true }]);
    expect(importOver.status).toBe(400);
    expect(((await importOver.json()) as { error: { code: string; details: { index: number; message: string }[] } }).error).toMatchObject({
      code: "invalid_events",
      details: [{ index: 1, message: expect.stringContaining("props") }],
    });
    expect((await importBody([{ name: "e_2", ts: oldTs, ok: true }])).status).toBe(200);

    // Failure reasons on one existing name: the first limit stay separate, a new one joins the grouped other row.
    const reasonLimit = LIMITS.maxReasonsPerEventName;
    const reasons = ["other", ...Array.from({ length: reasonLimit - 1 }, (_, i) => `r_${i}`)];
    expect((await send(reasons.map((reason, i) => ({ name: "e_0", ok: i % 2 === 0, reason })))).status).toBe(202);
    expect((await send([{ name: "e_0", ok: false, reason: "overflow_reason" }])).status).toBe(202);
    const breakdown = (await (await admin("/v1/buckets/limits/breakdown?name=e_0&by=reason&limit=200")).json()) as {
      rows: { key: string; total: number; other?: true }[];
    };
    expect(breakdown.rows.filter((r) => r.other === true)).toEqual([{ key: "other", total: 1, ok: 0, fail: 0, successRate: null, other: true }]);
    expect(breakdown.rows.filter((r) => r.key === "other" && !r.other)).toEqual([{ key: "other", total: 1, ok: 0, fail: 0, successRate: null }]);
    const recent = (await (await admin("/v1/buckets/limits/events?name=e_0&limit=1")).json()) as { events: { reason: string }[] };
    expect(recent.events[0]!.reason).toBe("overflow_reason");
    const summary = (await (await admin("/v1/buckets/limits/series?name=e_0&range=24h")).json()) as {
      summary: { total: number; ok: number; fail: number; successRate: number };
    };
    expect(summary.summary).toMatchObject({ total: reasonLimit + 3, ok: 52, fail: 51 });
    expect(summary.summary.successRate).toBeCloseTo(52 / 103);
    const focused = (await (await admin("/v1/buckets/limits/overview?range=24h&name=e_0")).json()) as {
      reasons: { name: string; used: number };
    };
    expect(focused.reasons).toMatchObject({ name: "e_0", used: reasonLimit });
  });
});
