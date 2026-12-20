import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unstable_startWorker } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../sdk/index";

/** Runs the real Worker with a small server-key budget so the limit is exercised over HTTP. */
const ADMIN = "test-admin-token";
let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let base: string;
let stateDir: string;

beforeAll(async () => {
  stateDir = mkdtempSync(join(tmpdir(), "opencounter-rate-limit-"));
  worker = await unstable_startWorker({
    config: join(import.meta.dirname, "..", "wrangler.jsonc"),
    bindings: {
      ADMIN_TOKEN: { type: "plain_text", value: ADMIN },
      SERVER_INGEST_RATE_LIMIT: { type: "plain_text", value: "6" },
    },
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

const send = (key: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/v1/events`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const events = (n: number, extra: Record<string, unknown> = {}) => Array.from({ length: n }, () => ({ name: "tick", ...extra }));

describe("server ingest key rate limit", () => {
  it("answers 429 with Retry-After over the combined request and event limit while other keys still work", async () => {
    const created = (await (await admin("/v1/buckets/limited", { method: "PUT" })).json()) as { ingestKey: string };
    const second = (await (await admin("/v1/buckets/limited/ingest-keys", { method: "POST", body: "{}" })).json()) as { ingestKey: string };
    const key1 = created.ingestKey;
    const key2 = second.ingestKey;

    // Two two-event requests cost three units each, reaching the budget of six.
    expect((await send(key1, events(2))).status).toBe(202);
    expect((await send(key1, events(2))).status).toBe(202);
    const limited = await send(key1, events(1));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await limited.json()).toMatchObject({ error: { code: "rate_limited" } });

    // Invalid payloads from the over-limit key are refused too instead of being reported as bad auth.
    const invalid = await send(key1, "{");
    expect([invalid.status, ((await invalid.json()) as { error: { code: string } }).error.code]).toEqual([429, "rate_limited"]);

    // The rejected event was not stored.
    const series = (await (await admin("/v1/buckets/limited/series?name=tick&interval=1h&range=24h")).json()) as { summary: { total: number } };
    expect(series.summary.total).toBe(4);

    // Another key of the same bucket is unaffected. Five events plus the request cost six units.
    expect((await send(key2, events(5))).status).toBe(202);
    expect((await send(key2, events(1))).status).toBe(429);

    // A browser key ignores the server-key budget: it accepts more requests than six units.
    const browser = (await (await admin("/v1/buckets/limited/ingest-keys", {
      method: "POST",
      body: JSON.stringify({ origins: ["https://shop.example"] }),
    })).json()) as { ingestKey: string };
    for (let i = 0; i < 8; i++) {
      expect((await send(browser.ingestKey, { name: "$pv" }, { origin: "https://shop.example" })).status).toBe(202);
    }
  });

  it("keeps a retried idempotency key counted once, including after an SDK retry", async () => {
    const created = (await (await admin("/v1/buckets/limited-idem", { method: "PUT" })).json()) as { ingestKey: string };
    const body = { events: [{ name: "job", idempotencyKey: "job-1", value: 618 }] };
    const first = await send(created.ingestKey, body);
    expect([first.status, await first.json()]).toEqual([202, { accepted: 1, duplicates: 0 }]);
    const retry = await send(created.ingestKey, body);
    expect([retry.status, await retry.json()]).toEqual([202, { accepted: 0, duplicates: 1 }]);

    // The server accepts the SDK's first request, but the client loses the response and retries
    // the same event with its idempotency key: it is stored and counted once.
    const sdkBucket = (await (await admin("/v1/buckets/limited-idem-sdk", { method: "PUT" })).json()) as { ingestKey: string };
    let calls = 0;
    const flakyFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      calls += 1;
      return calls === 1 ? new Response("lost", { status: 503 }) : response;
    };
    const client = createClient({ endpoint: base, key: sdkBucket.ingestKey, flushIntervalMs: 0, fetch: flakyFetch });
    client.track("job", { idempotencyKey: "job-2", value: 7 });
    await client.flush();
    await client.flush();
    expect(calls).toBe(2);

    const series = (await (await admin("/v1/buckets/limited-idem-sdk/series?name=job&interval=1h&range=24h")).json()) as { summary: { total: number; valueSum: number } };
    expect(series.summary).toMatchObject({ total: 1, valueSum: 7 });
  });

  it("documents the server-key limit default and configuration", async () => {
    const html = await (await fetch(`${base}/docs`)).text();
    expect(html).toContain("SERVER_INGEST_RATE_LIMIT");
    expect(html).toContain("60,000");
    expect(html).toContain("start again when the bucket restarts");
  });
});
