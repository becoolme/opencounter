import { describe, expect, it, vi } from "vitest";
import * as entry from "opencounter/core";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import { createCheckedCore } from "../src/core";
import { handleRequest } from "../src/index";

const { allKey, createCore, multiKey, ownerAdmin, ownerTenancy, systemAdmin } = entry;
type Principal = entry.Principal;

/** Bindings over canned objects: bucket `web` and project `team` belong to `u1`. `calls` lists every RPC made. */
function fake(more: Record<string, () => unknown> = {}) {
  const calls: string[] = [];
  const object = (kind: string, methods: Record<string, () => unknown>) =>
    new Proxy({}, {
      get: (_t, method: string) => async () => {
        calls.push(`${kind}.${method}`);
        return methods[method]?.() ?? null;
      },
    });
  const bucket = {
    info: () => ({}),
    names: () => [],
    listMonitoring: () => [],
    series: () => ({ points: [] }),
    recent: () => [{ id: "1", distinctId: "u_1" }],
    reasons: () => [],
    byProp: () => ({ rows: [], rawFrom: 0, uniquesFrom: null }),
    propKeys: () => ({ keys: [], rawFrom: 0 }),
    ingestEngagement: () => ({ accepted: 1, raw: 1 }),
    recordIngestRejection: () => true,
    ...more,
  };
  const registry = {
    getProject: () => ({ name: "team", buckets: ["web"], generation: 1 }),
    getBucketRetention: () => ({ own: null }),
    getProjectRetention: () => ({ own: null }),
  };
  const env = {
    ADMIN_TOKEN: "t",
    BUCKET: { idFromName: (n: string) => n, get: (n: string) => object("bucket", n === "web" ? bucket : {}) },
    REGISTRY: {
      idFromName: (n: string) => n,
      get: () => new Proxy({}, {
        get: (_t, method: string) => async (name: string) => {
          calls.push(`registry.${method}`);
          if (method === "ownerOf") return { bucket: name === "web" ? "u1" : null, project: name === "team" ? "u1" : null };
          return registry[method as keyof typeof registry]?.() ?? null;
        },
      }),
    },
  } as unknown as Parameters<typeof handleRequest>[1];
  return { env, calls };
}

const rest = async (who: Principal, path: string) => {
  const { env, calls } = fake();
  const res = await handleRequest(new Request(`https://x${path}`), env, who);
  return { status: res.status, code: ((await res.json()) as { error?: { code: string } }).error?.code, calls };
};

describe("read-only callers", () => {
  const readers: [string, Principal][] = [
    ["bucket", { kind: "bucket", name: "web", access: "read" }],
    ["project", { kind: "project", name: "team", buckets: ["web"], access: "read" }],
    ["multi", multiKey(["team"], ["web"], "read", ownerTenancy("u1"))],
    ["all", allKey("read", ownerTenancy("u1"))],
  ];
  const range = { bucket: "web", from: 1, to: 2 };

  it.each(readers)("are refused by Core what REST refuses them: %s key", async (kind, who) => {
    const core = createCore(fake().env);
    const refused: [string, () => Promise<entry.CoreResult<unknown>>][] = [
      ["/v1/buckets/web", () => core.manage.getBucket(who, "web")],
      ["/v1/buckets/web/events", () => core.query.recent(who, { bucket: "web" })],
      ["/v1/buckets/web/retention", () => core.manage.getBucketRetention(who, "web")],
      ...(kind === "bucket" ? [] : ([
        ["/v1/projects/team", () => core.manage.getProject(who, "team")],
        ["/v1/projects/team/retention", () => core.manage.getProjectRetention(who, "team")],
      ] as [string, () => Promise<entry.CoreResult<unknown>>][])),
    ];
    for (const [path, call] of refused) {
      expect([path, (await rest(who, path)).status]).toEqual([path, 403]);
      expect([path, await call()]).toEqual([path, { ok: false, error: { code: "forbidden", message: "This key is read-only" } }]);
    }
    const allowed: [string, () => Promise<entry.CoreResult<unknown>>][] = [
      ["/v1/buckets/web/names", () => core.query.summaries(who, range)],
      ["/v1/buckets/web/series", () => core.query.series(who, { ...range, interval: "1h" })],
      ["/v1/buckets/web/breakdown?name=a", () => core.query.breakdown(who, { ...range, name: "a", by: "reason" })],
      ["/v1/buckets/web/props?name=a", () => core.query.properties(who, { ...range, name: "a" })],
      ["/v1/buckets/web/monitoring", () => core.manage.listMonitoring(who, "web")],
    ];
    for (const [path, call] of allowed) {
      expect([path, (await rest(who, path)).status]).toEqual([path, 200]);
      expect([path, (await call()).ok]).toEqual([path, true]);
    }
  });
});

describe("raw scan failures", () => {
  it("surfaces a serialized scan refusal as the same explicit error in REST and Core", async () => {
    const scan = { name: "RawScanError", code: "raw_scan_limit_exceeded", message: "This read would scan too many raw events. Use a shorter range" };
    const { env } = fake({
      byProp: () => {
        throw scan;
      },
    });
    const res = await handleRequest(new Request("https://x/v1/buckets/web/breakdown?name=a&by=prop%3Ap"), env, systemAdmin());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "raw_scan_limit_exceeded", message: expect.stringMatching(/shorter range/) } });

    const result = await createCore(env).query.breakdown(systemAdmin(), { bucket: "web", name: "a", from: 1, to: 2, by: { property: "p" } });
    expect(result).toMatchObject({ ok: false, error: { code: "raw_scan_limit_exceeded", message: expect.stringMatching(/shorter range/) } });
  });
});

describe("ingest key management", () => {
  const saved = { id: "ing_1", label: null, prefix: "oc_web_", origins: null, interactions: false, createdAt: "", lastUsedAt: null };

  it("is refused to read-only callers before the bucket is asked", async () => {
    const { env, calls } = fake();
    const core = createCore(env);
    const reader: Principal = { kind: "bucket", name: "web", access: "read" };
    for (const result of [
      await core.manage.listIngestKeys(reader, "web"),
      await core.manage.createIngestKey(reader, "web"),
      await core.manage.deleteIngestKey(reader, "web", "ing_1"),
      await core.manage.rotateIngestKeys(reader, "web"),
    ]) expect(result).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(calls).toEqual([]);
  });

  it("allows a bucket's manage key on its own bucket only", async () => {
    const core = createCore(fake({ listIngestKeys: () => [saved], rotateKey: () => saved }).env);
    const manager: Principal = { kind: "bucket", name: "web", access: "manage" };
    expect(await core.manage.listIngestKeys(manager, "web")).toEqual({ ok: true, value: [saved] });
    expect(await core.manage.rotateIngestKeys(manager, "web")).toMatchObject({ ok: true, value: { bucket: "web", ingestKey: expect.stringMatching(/^oc_web_/) } });
    expect((await core.manage.rotateIngestKeys(manager, "other")).ok).toBe(false);
  });

  it("refuses bad settings the way REST does, without touching the bucket's keys", async () => {
    const bad: [unknown, string][] = [
      [{ label: "x".repeat(101) }, "label must be a string of at most 100 characters"],
      [{ label: 1 }, "label must be a string of at most 100 characters"],
      [{ origins: "https://a.example" }, "origins must be a list of at most 10 origins"],
      [{ origins: ["javascript:alert(1)"] }, '"javascript:alert(1)" is not an origin like https://example.com or https://*.example.com'],
      [{ origins: ["https://a.example"], interactions: "yes" }, "interactions must be true or false"],
      [{ interactions: true }, "interactions are for browser keys with origins"],
    ];
    for (const [input, message] of bad) {
      const { env, calls } = fake();
      const core = createCore(env);
      const error = { code: "invalid_input", message };
      expect(await core.manage.createIngestKey(systemAdmin(), "web", input as entry.CoreIngestKeyInput)).toEqual({ ok: false, error });
      expect(await core.manage.rotateIngestKeys(systemAdmin(), "web", input as entry.CoreIngestKeyInput)).toEqual({ ok: false, error });
      for (const path of ["ingest-keys", "rotate-key"]) {
        const res = await handleRequest(new Request(`https://x/v1/buckets/web/${path}`, { method: "POST", body: JSON.stringify(input) }), env, systemAdmin());
        expect([res.status, await res.json()]).toEqual([400, { error: { code: "invalid_query", message } }]);
      }
      expect(calls.filter((c) => c.startsWith("bucket."))).toEqual([]);
    }
    const nothing = await createCore(fake().env).manage.createIngestKey(systemAdmin(), "web", null as unknown as entry.CoreIngestKeyInput);
    expect(nothing).toMatchObject({ ok: false, error: { code: "invalid_input" } });
  });

  it("tells a missing bucket from a full one", async () => {
    const core = createCore(fake().env);
    expect(await core.manage.createIngestKey(systemAdmin(), "web")).toMatchObject({ ok: false, error: { code: "too_many_keys" } });
    expect(await core.manage.createIngestKey(systemAdmin(), "gone")).toMatchObject({ ok: false, error: { code: "bucket_not_found" } });
    expect(await core.manage.listIngestKeys(systemAdmin(), "gone")).toMatchObject({ ok: false, error: { code: "bucket_not_found" } });
    expect(await core.manage.rotateIngestKeys(systemAdmin(), "gone")).toMatchObject({ ok: false, error: { code: "bucket_not_found" } });
    expect(await core.manage.deleteIngestKey(systemAdmin(), "web", "ing_0")).toMatchObject({ ok: false, error: { code: "key_not_found" } });
  });
});

describe("engagement ingest", () => {
  it("is part of the typed embedded ingest surface without becoming a query event", async () => {
    const core = createCore(fake().env);
    const accepted: entry.CoreEngagementResult = await core.ingest.recordEngagement(`oc_web_${"a".repeat(64)}`, {
      token: `pv_${"a".repeat(32)}`,
      path: "/pricing",
      seq: 1,
      visibleMs: 1_000,
      maxDepth: 50,
      final: true,
    });
    expect(accepted).toEqual({ kind: "accepted", accepted: 1 });

    const invalid = await core.ingest.recordEngagement(`oc_web_${"a".repeat(64)}`, {
      token: `pv_${"a".repeat(32)}`,
      path: "/pricing?secret=1",
      seq: 1,
      visibleMs: 1_000,
      maxDepth: 50,
    });
    expect(invalid).toMatchObject({ kind: "invalid" });
  });
});

describe("owner checks", () => {
  it("asks the registry once per REST request", async () => {
    for (const path of ["/v1/buckets/web", "/v1/buckets/web/names", "/v1/buckets/web/series", "/v1/buckets/web/events", "/v1/buckets/web/monitoring", "/v1/buckets/web/retention", "/v1/projects/team", "/v1/projects/team/retention"]) {
      const { status, calls } = await rest(ownerAdmin("u1"), path);
      expect([path, status, calls.filter((c) => c === "registry.ownerOf").length]).toEqual([path, 200, 1]);
      expect([path, (await rest(ownerAdmin("u2"), path)).status]).toEqual([path, 404]);
    }
  });

  it("are always made by the Core a host gets", async () => {
    expect(Object.keys(entry)).not.toContain("createCheckedCore");
    const { env, calls } = fake();
    const core = createCore(env);
    expect(await core.query.recent(ownerAdmin("u2"), { bucket: "web" })).toMatchObject({ ok: false, error: { code: "bucket_not_found" } });
    expect(await core.manage.getProject(ownerAdmin("u2"), "team")).toMatchObject({ ok: false, error: { code: "project_not_found" } });
    expect(calls).toEqual(["registry.ownerOf", "registry.ownerOf"]);
  });

  it("are skipped only for the caller and resource already checked", async () => {
    const u2 = ownerAdmin("u2");
    const { env } = fake();
    const missing = { ok: false, error: { code: "bucket_not_found" } };
    expect(await createCheckedCore(env, { caller: ownerAdmin("u1"), bucket: "web" }).manage.getBucket(u2, "web")).toMatchObject(missing);
    expect(await createCheckedCore(env, { caller: u2, bucket: "other" }).manage.getBucket(u2, "web")).toMatchObject(missing);
    expect(await createCheckedCore(env, { caller: u2, project: "web" }).manage.getBucket(u2, "web")).toMatchObject(missing);
    expect(await createCheckedCore(env, { caller: u2, bucket: "team" }).manage.getProject(u2, "team")).toMatchObject({ ok: false, error: { code: "project_not_found" } });
  });
});

describe("monitoring lookup", () => {
  it("answers a missing bucket before an invalid monitor name, and access before both", async () => {
    const path = (bucket: string) => `/v1/buckets/${bucket}/monitoring?name=b!d`;
    expect(await rest(systemAdmin(), path("gone"))).toMatchObject({ status: 404, code: "bucket_not_found" });
    expect(await rest(systemAdmin(), path("web"))).toMatchObject({ status: 400, code: "invalid_monitoring" });
    expect(await rest(ownerAdmin("u2"), path("web"))).toMatchObject({ status: 404, code: "bucket_not_found" });
    const outside: Principal = { kind: "project", name: "x", buckets: [], access: "read" };
    expect(await rest(outside, path("web"))).toMatchObject({ status: 403, code: "forbidden" });
    expect(await rest(outside, path("gone"))).toMatchObject({ status: 403, code: "forbidden" });
  });
});

describe("time ranges", () => {
  it.each([[1, 8.64e15 + 1], [-8.64e15 - 1, 1], [1, Infinity], [NaN, 1], [2, 1]])("refuses %d to %d instead of throwing", async (from, to) => {
    const { query } = createCore(fake().env);
    const q = { bucket: "web", name: "a", from, to };
    const bad = { ok: false, error: { code: "invalid_query" } };
    expect(await query.summaries(systemAdmin(), q)).toMatchObject(bad);
    expect(await query.series(systemAdmin(), { ...q, interval: "1d" })).toMatchObject(bad);
    expect(await query.breakdown(systemAdmin(), { ...q, by: "reason" })).toMatchObject(bad);
    expect(await query.breakdown(systemAdmin(), { ...q, by: { property: "p" } })).toMatchObject(bad);
    expect(await query.properties(systemAdmin(), q)).toMatchObject(bad);
  });

  it("takes the farthest times a date can hold", async () => {
    const all = await createCore(fake().env).query.summaries(systemAdmin(), { bucket: "web", from: -8.64e15, to: 8.64e15 });
    expect(all).toMatchObject({ ok: true, value: { from: "-271821-04-20T00:00:00.000Z", to: "+275760-09-13T00:00:00.000Z" } });
  });
});
