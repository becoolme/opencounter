import { describe, expect, it } from "vitest";
import { mergeBreakdown, mergeNames, mergeSeries, sumCounts } from "../src/merge";
import { RegistryStore } from "../src/projects";
import { DAY, HOUR } from "../src/store";
import type { NormalizedEvent } from "../src/validate";
import { memorySql, memoryStore } from "./memory-store";

const T0 = Date.UTC(2026, 11, 9, 0, 0, 0);

function ev(name: string, ts: number, extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return { name, ts, ok: null, reason: null, value: null, distinctId: null, props: null, ...extra };
}

function bucket(events: NormalizedEvent[]) {
  const store = memoryStore();
  store.initialize("hash", T0);
  store.insert(events, T0, true);
  return store;
}

describe("RegistryStore", () => {
  it("keeps every bucket in exactly one project", () => {
    const reg = new RegistryStore(memorySql());
    // A new bucket gets a project of its own name, or the one named.
    expect(reg.addBucket("web", T0)).toBe("web");
    expect(reg.addBucket("ios", T0, "shop")).toBe("shop");
    expect(reg.addBucket("ios", T0, "other")).toBe("shop");
    expect(reg.listProjects().map((p) => [p.name, p.buckets])).toEqual([["shop", ["ios"]], ["web", ["web"]]]);

    expect(reg.putProject("shop", ["web", "nope"], T0)).toEqual({ unknownBuckets: ["nope"] });
    // Listing a bucket moves it; the project it left, now empty and with nothing of its own, goes.
    expect(reg.putProject("shop", ["web", "ios"], T0)).toMatchObject({ created: false, project: { buckets: ["web", "ios"] } });
    expect(reg.listProjects().map((p) => p.name)).toEqual(["shop"]);
    // Dropping a bucket would leave it without a project.
    expect(reg.putProject("shop", ["web"], T0 + 1)).toEqual({ orphanBuckets: ["ios"] });
    expect(reg.putProject("apps", ["ios"], T0 + 1)).toMatchObject({ created: true, project: { buckets: ["ios"] } });
    expect(reg.getProject("shop")?.buckets).toEqual(["web"]);
    expect(reg.projectOf("ios")).toBe("apps");

    expect(reg.deleteProject("shop")).toBe("has_buckets");
    reg.removeBucket("ios", T0 + 3);
    expect(reg.getProject("apps")).toBeNull();
    expect(reg.listBuckets().map((b) => b.name)).toEqual(["web"]);
  });

  it("keeps an emptied project that has keys, and settles old data on start", () => {
    const sql = memorySql();
    const reg = new RegistryStore(sql);
    reg.addBucket("a", T0, "p");
    reg.createKey({ project: "p", id: "key_1", hash: "h1", prefix: "ocp_p_abcdef", label: null, origins: null, access: "read", max: 1, now: T0 });
    reg.removeBucket("a", T0);
    expect(reg.getProject("p")?.buckets).toEqual([]);
    expect(reg.deleteProject("p")).toBe(true);

    // Rows written before the rule: one bucket in no project, one in two.
    sql.exec(`INSERT INTO buckets (name, created_at) VALUES ('loose', ?), ('shared', ?)`, T0, T0);
    sql.exec(`INSERT INTO projects (name, buckets, created_at, updated_at) VALUES ('x', '["shared"]', ?, ?), ('y', '["shared"]', ?, ?)`, T0, T0, T0, T0);
    const again = new RegistryStore(sql);
    expect(again.listProjects().map((p) => [p.name, p.buckets])).toEqual([["loose", ["loose"]], ["x", ["shared"]], ["y", []]]);
  });

  it("keeps projects private until made public", () => {
    const reg = new RegistryStore(memorySql());
    reg.addBucket("web", T0);
    reg.putProject("shop", ["web"], T0);
    expect(reg.getProject("shop")?.public).toBe(false);
    expect(reg.setPublic("shop", true, T0 + 1)).toMatchObject({ public: true, buckets: ["web"] });
    expect(reg.listProjects()[0]?.public).toBe(true);
    // Replacing the bucket list keeps the setting.
    reg.putProject("shop", ["web"], T0 + 2);
    expect(reg.getProject("shop")?.public).toBe(true);
    expect(reg.setPublic("shop", false, T0 + 3)?.public).toBe(false);
    expect(reg.setPublic("nope", true, T0)).toBeNull();
  });

  it("stores project keys by hash and deletes them with the project", () => {
    const reg = new RegistryStore(memorySql());
    reg.addBucket("web", T0);
    const base = { id: "key_1", hash: "h1", prefix: "ocp_shop_abcdef", label: "Site", origins: ["https://a.com"], access: "read" as const, max: 1, now: T0 };
    expect(reg.createKey({ ...base, project: "shop" })).toBeNull();
    reg.putProject("shop", ["web"], T0);
    expect(reg.createKey({ ...base, project: "shop" })).toMatchObject({ id: "key_1", origins: ["https://a.com"] });
    expect(reg.createKey({ ...base, id: "key_2", hash: "h2", project: "shop" })).toBeNull();

    expect(reg.useKey("other", "h1", T0)).toBeNull();
    expect(reg.useKey("shop", "h1", T0 + 120_000)).toMatchObject({ buckets: ["web"], key: { id: "key_1" } });
    expect(reg.listKeys("shop")?.[0]?.lastUsedAt).toBe(new Date(T0 + 120_000).toISOString());

    reg.putProject("other", ["web"], T0);
    expect(reg.deleteProject("shop")).toBe(true);
    reg.putProject("shop", ["web"], T0);
    expect(reg.useKey("shop", "h1", T0)).toBeNull();
    expect(reg.listKeys("shop")).toEqual([]);
  });
});

describe("RegistryStore retention", () => {
  const defaults = { raw: 30, "5m": 30, "1h": 400, "1d": null };

  it("resolves bucket over project over global", () => {
    const reg = new RegistryStore(memorySql());
    reg.addBucket("web", T0, "shop");
    reg.addBucket("ios", T0, "mobile");
    reg.addBucket("api", T0);

    expect(reg.bucketRetention(defaults).web!.effective).toEqual(defaults);

    reg.setGlobalRetention({ raw: 7 });
    expect(reg.globalRetention(defaults)).toEqual({ ...defaults, raw: 7 });
    expect(reg.setRetention("projects", "shop", { "1h": 90 })).toBe(true);
    expect(reg.setRetention("projects", "mobile", { raw: 14, "1h": 60 })).toBe(true);
    expect(reg.setRetention("buckets", "nope", { raw: 1 })).toBe(false);

    const all = reg.bucketRetention(defaults);
    expect(all.api!.effective).toEqual({ ...defaults, raw: 7 });
    expect(all.web!.effective).toEqual({ raw: 7, "5m": 30, "1h": 90, "1d": null });
    expect(all.ios!.inherited).toEqual({ raw: 14, "5m": 30, "1h": 60, "1d": null });

    reg.setRetention("buckets", "ios", { "5m": 3 });
    expect(reg.bucketRetention(defaults, ["ios"])).toEqual({
      ios: { inherited: { raw: 14, "5m": 30, "1h": 60, "1d": null }, effective: { raw: 14, "5m": 14, "1h": 60, "1d": null } },
    });
    expect(reg.getRetention("buckets", "ios")).toEqual({ "5m": 3 });

    // An empty override inherits everything again.
    reg.setRetention("buckets", "ios", {});
    expect(reg.getRetention("buckets", "ios")).toEqual({});
    expect(reg.projectRetention("nope", defaults)).toBeNull();
  });
});

describe("merge", () => {
  const web = bucket([
    ev("export", T0 + 1, { ok: true, value: 100 }),
    ev("export", T0 + HOUR + 1, { ok: false, reason: "timeout", props: { format: "csv" } }),
    ev("signup", T0 + 2),
  ]);
  const ios = bucket([
    ev("export", T0 + 3, { ok: false, reason: "timeout", value: 400, props: { format: "csv" } }),
    ev("export", T0 + 4, { ok: false, reason: "oom" }),
    ev("export", T0 + 5, { ok: true, value: 300 }),
  ]);
  const both = [web, ios];

  it("adds series point by point and works rates out again from the sums", () => {
    const q = { name: "export", from: T0, to: T0 + 2 * HOUR, interval: "1h" as const, offsetMinutes: 0 };
    const merged = mergeSeries(both.map((s) => s.series(q)), { interval: "1h", from: "", to: "" });
    expect(merged.points.map((p) => [p.total, p.ok, p.fail])).toEqual([
      [4, 2, 2],
      [1, 0, 1],
    ]);
    // (100 + 400 + 300) / 3, not the average of each bucket's average.
    expect(merged.summary).toMatchObject({ total: 5, ok: 2, fail: 3, successRate: 0.4, valueSum: 800, valueCount: 3 });
    expect(merged.summary.valueAvg).toBeCloseTo(800 / 3);
    expect(sumCounts([]).successRate).toBeNull();
  });

  it("adds up each bucket's latest gauge reading", () => {
    const g = (ts: number, value: number) => ev("users", ts, { type: "gauge", value });
    const a = bucket([g(T0 + 1, 10), g(T0 + HOUR + 1, 12)]);
    const b = bucket([g(T0 + 2, 5)]);
    const q = { name: "users", from: T0, to: T0 + 2 * HOUR, interval: "1h" as const, offsetMinutes: 0 };
    const merged = mergeSeries([a.series(q), b.series(q)], { interval: "1h", from: "", to: "" });
    expect(merged.type).toBe("gauge");
    // The second hour has no reading from b, so its earlier one carries over.
    expect(merged.points.map((p) => p.lastValue)).toEqual([15, 17]);
    expect(merged.summary.lastValue).toBe(17);
    const names = mergeNames([a, b].map((s) => s.names({ from: T0, to: T0 + DAY, limit: 10 })), 10);
    expect(names).toMatchObject([{ name: "users", type: "gauge", lastValue: 17 }]);
  });

  it("merges names and breakdowns by key", () => {
    const names = mergeNames(both.map((s) => s.names({ from: T0, to: T0 + DAY, limit: 10 })), 10);
    expect(names.map((n) => [n.name, n.total])).toEqual([
      ["export", 5],
      ["signup", 1],
    ]);
    expect(mergeNames(both.map((s) => s.names({ from: T0, to: T0 + DAY, limit: 10 })), 1)).toHaveLength(1);

    const reasons = mergeBreakdown(both.map((s) => s.reasons({ name: "export", from: T0, to: T0 + DAY, limit: 10 })), 10);
    expect(reasons.map((r) => [r.key, r.total])).toEqual([
      ["timeout", 2],
      ["oom", 1],
    ]);
    const formats = mergeBreakdown(both.map((s) => s.byProp({ name: "export", key: "format", from: T0, to: T0 + DAY, limit: 10 })), 10);
    expect(formats).toEqual([
      { key: null, total: 3, ok: 2, fail: 1, successRate: 2 / 3, uniques: null },
      { key: "csv", total: 2, ok: 0, fail: 2, successRate: 0, uniques: null },
    ]);
  });
});
