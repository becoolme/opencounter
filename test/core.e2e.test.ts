import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unstable_startWorker } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sharedCoreConflictEvent, sharedCoreEvents, sharedCoreInvalidEvents } from "./core-fixtures";

/** Runs the standalone worker and a minimal embedded host against the same persisted Durable Object state. */
const ADMIN = "test-admin-token";
let stateDir: string;
const workers = new Set<Awaited<ReturnType<typeof unstable_startWorker>>>();

async function start(entrypoint?: string): Promise<{ worker: Awaited<ReturnType<typeof unstable_startWorker>>; base: string }> {
  const worker = await unstable_startWorker({
    config: join(import.meta.dirname, "..", "wrangler.jsonc"),
    ...(entrypoint ? { entrypoint } : {}),
    bindings: { ADMIN_TOKEN: { type: "plain_text", value: ADMIN } },
    triggers: [],
    dev: { server: { port: 0 }, inspector: false, persist: stateDir, logLevel: "error" },
  } as Parameters<typeof unstable_startWorker>[0]);
  workers.add(worker);
  await worker.ready;
  return { worker, base: String(await worker.url).replace(/\/$/, "") };
}

async function stop(worker: Awaited<ReturnType<typeof unstable_startWorker>>): Promise<void> {
  workers.delete(worker);
  await worker.dispose();
}

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), "opencounter-core-e2e-"));
});

afterAll(async () => {
  await Promise.all([...workers].map((worker) => worker.dispose().catch(() => undefined)));
  rmSync(stateDir, { recursive: true, force: true });
});

const admin = (base: string, path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN}`, ...init.headers } });

const embedded = (base: string, path: string, init: RequestInit = {}, owner?: string) =>
  fetch(`${base}${path}`, { ...init, headers: { ...(owner ? { "x-test-owner": owner } : {}), ...init.headers } });

describe("embedded Core", () => {
  it("reads existing data, shares ingest semantics with the service and keeps caller scope explicit", async () => {
    const now = Date.now();
    const batch = sharedCoreEvents(now);
    const invalid = sharedCoreInvalidEvents(now);
    const conflict = sharedCoreConflictEvent(now);

    const standalone = await start();
    const created = await admin(standalone.base, "/v1/buckets/core-shared", { method: "PUT" });
    expect(created.status).toBe(201);
    const { ingestKey } = (await created.json()) as { ingestKey: string };

    const sendStandalone = (events: unknown) =>
      fetch(`${standalone.base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${ingestKey}` }, body: JSON.stringify({ events }) });
    const first = await sendStandalone(batch);
    expect([first.status, await first.json()]).toEqual([202, { accepted: 3, duplicates: 0 }]);
    const retry = await sendStandalone(batch);
    expect([retry.status, await retry.json()]).toEqual([202, { accepted: 0, duplicates: 3 }]);

    const invalidStandalone = await sendStandalone(invalid);
    expect(invalidStandalone.status).toBe(400);
    const invalidDetails = ((await invalidStandalone.json()) as { error: { details: unknown } }).error.details;
    const conflictStandalone = await sendStandalone([conflict]);
    expect(conflictStandalone.status).toBe(400);
    const conflictDetails = ((await conflictStandalone.json()) as { error: { details: unknown } }).error.details;

    const from = now - 10 * 60_000;
    const to = now + 60_000;
    const seriesQuery = `name=core_checkout&interval=5m&from=${from}&to=${to}`;
    const seriesResponse = await admin(standalone.base, `/v1/buckets/core-shared/series?${seriesQuery}`);
    expect(seriesResponse.status).toBe(200);
    const standaloneSeries = (await seriesResponse.json()) as Record<string, unknown> & { summary: Record<string, unknown> };
    expect(standaloneSeries.summary).toMatchObject({ total: 2, ok: 1, fail: 1, valueCount: 2 });

    // The standalone adapter keeps credential scope around the same shared events: a bucket read key
    // reads that bucket only, and an ingest key is never a query credential.
    const readKeyResponse = await admin(standalone.base, "/v1/buckets/core-shared/keys", { method: "POST", body: "{}" });
    expect(readKeyResponse.status).toBe(201);
    const { key: readKey } = (await readKeyResponse.json()) as { key: string };
    const scopedSeries = await fetch(`${standalone.base}/v1/buckets/core-shared/series?${seriesQuery}`, { headers: { authorization: `Bearer ${readKey}` } });
    expect([scopedSeries.status, await scopedSeries.json()]).toEqual([200, standaloneSeries]);
    expect((await admin(standalone.base, "/v1/buckets/core-other", { method: "PUT" })).status).toBe(201);
    const outsideScope = await fetch(`${standalone.base}/v1/buckets/core-other/series?${seriesQuery}`, { headers: { authorization: `Bearer ${readKey}` } });
    expect(outsideScope.status).toBe(401);
    const ingestCannotQuery = await fetch(`${standalone.base}/v1/buckets/core-shared/series?${seriesQuery}`, { headers: { authorization: `Bearer ${ingestKey}` } });
    expect(ingestCannotQuery.status).toBe(403);

    const recentResponse = await admin(standalone.base, "/v1/buckets/core-shared/events?name=core_checkout&limit=10");
    expect(recentResponse.status).toBe(200);
    const standaloneRecent = await recentResponse.json();
    const breakdownQuery = `name=core_checkout&from=${from}&to=${to}`;
    const reasonsResponse = await admin(standalone.base, `/v1/buckets/core-shared/breakdown?${breakdownQuery}&by=reason`);
    expect(reasonsResponse.status).toBe(200);
    const standaloneReasons = await reasonsResponse.json();
    const plansResponse = await admin(standalone.base, `/v1/buckets/core-shared/breakdown?${breakdownQuery}&by=prop:plan`);
    expect(plansResponse.status).toBe(200);
    const standalonePlans = await plansResponse.json();
    const namesResponse = await admin(standalone.base, `/v1/buckets/core-shared/names?from=${from}&to=${to}&limit=10`);
    expect(namesResponse.status).toBe(200);
    const standaloneNames = await namesResponse.json();
    const propsResponse = await admin(standalone.base, `/v1/buckets/core-shared/props?${breakdownQuery}`);
    expect(propsResponse.status).toBe(200);
    const standaloneProps = await propsResponse.json();
    await stop(standalone.worker);

    const host = await start(join(import.meta.dirname, "embedded-worker.ts"));
    const embeddedSeriesResult = (await (await embedded(host.base, `/core/series/core-shared?${seriesQuery}`)).json()) as
      | { ok: true; value: unknown }
      | { ok: false; error: unknown };
    expect(embeddedSeriesResult).toEqual({ ok: true, value: standaloneSeries });
    const embeddedRecent = (await (await embedded(host.base, "/core/recent/core-shared?name=core_checkout&limit=10")).json()) as { ok: boolean; value?: unknown };
    expect(embeddedRecent).toEqual({ ok: true, value: standaloneRecent });
    const embeddedReasons = (await (await embedded(host.base, `/core/breakdown/core-shared?${breakdownQuery}`)).json()) as { ok: boolean; value?: unknown };
    expect(embeddedReasons).toEqual({ ok: true, value: standaloneReasons });
    const embeddedPlans = (await (await embedded(host.base, `/core/breakdown/core-shared?${breakdownQuery}&property=plan`)).json()) as { ok: boolean; value?: unknown };
    // Raw and unique-visitor cutoffs roll with the current day; everything else is the same stored result.
    const withoutCutoffs = (value: unknown) => {
      const { rawFrom: _rawFrom, uniquesFrom: _uniquesFrom, ...rest } = value as Record<string, unknown>;
      return rest;
    };
    expect(embeddedPlans.ok ? { ok: true, value: withoutCutoffs(embeddedPlans.value) } : embeddedPlans)
      .toEqual({ ok: true, value: withoutCutoffs(standalonePlans) });
    const embeddedNames = (await (await embedded(host.base, `/core/summaries/core-shared?from=${from}&to=${to}&limit=10`)).json()) as { ok: boolean; value?: unknown };
    expect(embeddedNames).toEqual({ ok: true, value: standaloneNames });
    const embeddedProps = (await (await embedded(host.base, `/core/properties/core-shared?${breakdownQuery}`)).json()) as { ok: boolean; value?: unknown };
    const withoutRawFrom = (value: unknown) => {
      const { rawFrom: _rawFrom, ...rest } = value as Record<string, unknown>;
      return rest;
    };
    expect(embeddedProps.ok ? { ok: true, value: withoutRawFrom(embeddedProps.value) } : embeddedProps)
      .toEqual({ ok: true, value: withoutRawFrom(standaloneProps) });

    // Reopening the same persisted objects does not provision or move data: idempotency keys still collapse retries.
    const embeddedRetry = (await (await embedded(host.base, "/core/ingest", {
      method: "POST",
      body: JSON.stringify({ key: ingestKey, batch }),
    })).json()) as { kind: string; accepted?: number; duplicates?: number };
    expect(embeddedRetry).toEqual({ kind: "accepted", accepted: 0, duplicates: 3 });

    const sendEmbedded = (events: unknown) =>
      embedded(host.base, "/core/ingest", { method: "POST", body: JSON.stringify({ key: ingestKey, batch: events }) }).then((r) => r.json());
    expect(await sendEmbedded(invalid)).toEqual({ kind: "invalid", errors: invalidDetails });
    expect(await sendEmbedded([conflict])).toEqual({ kind: "idempotency_conflict", errors: conflictDetails });

    // Management and queries are scoped by the caller the host chooses, never by the ingest credential.
    expect((await (await embedded(host.base, "/core/buckets/core-owned", { method: "PUT" }, "tenant-a")).json()) as { ok: boolean }).toMatchObject({ ok: true });
    expect((await (await embedded(host.base, "/core/buckets/core-owned-extra", { method: "PUT" }, "tenant-a")).json()) as { ok: boolean }).toMatchObject({ ok: true });
    const project = (await (await embedded(host.base, "/core/projects/core-team", {
      method: "PUT",
      body: JSON.stringify({ buckets: ["core-owned", "core-owned-extra"] }),
    }, "tenant-a")).json()) as { ok: boolean; value?: { created: boolean; project: { buckets: string[] } } };
    expect(project).toMatchObject({ ok: true, value: { created: true, project: { buckets: ["core-owned", "core-owned-extra"] } } });
    const retention = (await (await embedded(host.base, "/core/buckets/core-owned/retention", {
      method: "PUT",
      body: JSON.stringify({ raw: 5, "5m": 10 }),
    }, "tenant-a")).json()) as { ok: boolean; value?: { effective: { raw: number; "5m": number } } };
    expect(retention).toMatchObject({ ok: true, value: { effective: { raw: 5, "5m": 10 } } });

    const mine = (await (await embedded(host.base, "/core/buckets", {}, "tenant-a")).json()) as { ok: true; value: { name: string }[] };
    expect(mine.value.map((b) => b.name)).toEqual(expect.arrayContaining(["core-owned", "core-owned-extra"]));
    const theirs = (await (await embedded(host.base, "/core/buckets", {}, "tenant-b")).json()) as { ok: true; value: { name: string }[] };
    expect(theirs.value.map((b) => b.name)).not.toContain("core-owned");
    const denied = (await (await embedded(host.base, `/core/series/core-owned?${seriesQuery}`, {}, "tenant-b")).json()) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(denied).toMatchObject({ ok: false, error: { code: "bucket_not_found" } });
    const badInterval = (await (await embedded(host.base, `/core/series/core-owned?name=core_signup&from=${from}&to=${to}&interval=toString`, {}, "tenant-a")).json()) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(badInterval).toMatchObject({ ok: false, error: { code: "invalid_query" } });
    const projectsForOther = (await (await embedded(host.base, "/core/projects", {}, "tenant-b")).json()) as { ok: true; value: { name: string }[] };
    expect(projectsForOther.value.map((p) => p.name)).not.toContain("core-team");
    await stop(host.worker);
  }, 120_000);
});
