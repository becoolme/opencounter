import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { mergeBreakdown, mergeNames, mergeSeries, sumCounts } from "../src/merge";
import { RegistryStore } from "../src/projects";
import { DAY, HOUR } from "../src/store";
import type { NormalizedEvent } from "../src/validate";
import { memoryRegistryStore, memorySql, memoryStore, memoryTransaction } from "./memory-store";

const T0 = Date.UTC(2026, 11, 9, 0, 0, 0);
const GEN_A = `gen_${"a".repeat(32)}`;
const GEN_B = `gen_${"b".repeat(32)}`;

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

  it("records a bucket generation and adopts one for a legacy row once", () => {
    const reg = new RegistryStore(memorySql());
    expect(reg.addBucket("web", T0, undefined, "", GEN_A)).toBe("web");
    expect(reg.bucketArchiveGeneration("web")).toBe(GEN_A);
    expect(reg.addBucket("web", T0 + 1, undefined, "", GEN_A)).toBe("web");
    expect(reg.addBucket("web", T0 + 2, undefined, "", GEN_B)).toBe("web");
    expect(reg.bucketArchiveGeneration("web")).toBe(GEN_A);

    const sql = memorySql();
    const legacy = new RegistryStore(sql);
    sql.exec(`INSERT INTO buckets (name, created_at) VALUES ('old', ?)`, T0);
    expect(legacy.bucketArchiveGeneration("old")).toBeNull();
    expect(legacy.ensureArchiveGeneration("old", GEN_A)).toBe(true);
    expect(legacy.ensureArchiveGeneration("old", GEN_A)).toBe(true);
    expect(legacy.ensureArchiveGeneration("old", GEN_B)).toBe(false);
    expect(legacy.ensureArchiveGeneration("missing", GEN_A)).toBe(false);
  });

  it("gives every incarnation of a bucket or project name a new generation", () => {
    const reg = new RegistryStore(memorySql());
    reg.addBucket("web", T0);
    const bucket = reg.getBucket("web")!.generation;
    const project = reg.getProject("web")!.generation;
    expect(bucket).toBeGreaterThan(0);
    expect(project).toBeGreaterThan(0);

    reg.removeBucket("web", T0 + 1);
    expect(reg.getBucket("web")).toBeNull();
    expect(reg.getProject("web")).toBeNull();
    reg.addBucket("web", T0 + 2);
    expect(reg.getBucket("web")!.generation).toBeGreaterThan(bucket);
    expect(reg.getProject("web")!.generation).toBeGreaterThan(project);

    // Rows from before generations existed are given one when the store opens.
    const sql = memorySql();
    sql.exec(`CREATE TABLE buckets (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`);
    sql.exec(`INSERT INTO buckets (name, created_at) VALUES ('old', ?)`, T0);
    const migrated = new RegistryStore(sql);
    const old = migrated.getBucket("old")!.generation;
    expect(old).toBeGreaterThan(0);
    migrated.removeBucket("old", T0 + 1);
    migrated.addBucket("old", T0 + 2);
    expect(migrated.getBucket("old")!.generation).toBeGreaterThan(old);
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

  it("marks a name mixed across buckets when one sends explicit counters and another untyped values", () => {
    const a = bucket([ev("rows", T0 + 1, { type: "counter", value: 10 })]);
    const b = bucket([ev("rows", T0 + 2, { value: 5 })]);
    const mergedNames = mergeNames([a, b].map((s) => s.names({ from: T0, to: T0 + DAY, limit: 10 })), 10);
    expect(mergedNames).toMatchObject([
      { name: "rows", total: 11, valueSum: 15, mixed: true, kinds: ["explicit_counter", "untyped_value"] },
    ]);
    const q = { name: "rows", from: T0, to: T0 + HOUR, interval: "1h" as const, offsetMinutes: 0 };
    const mergedSeries = mergeSeries([a.series(q), b.series(q)], { interval: "1h", from: "", to: "" });
    expect(mergedSeries).toMatchObject({ mixed: true, kinds: ["explicit_counter", "untyped_value"] });
  });

  it("merges freshness conservatively across buckets", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0 + 2 * HOUR);
      const a = bucket([ev("pool_size", T0 + HOUR, { type: "gauge", value: 4 })]);
      const b = bucket([ev("pool_size", T0, { type: "gauge", value: 2 })]);
      a.setMonitoring("pool_size", { expectedIntervalMs: 3 * HOUR, graceMs: 0 });
      b.setMonitoring("pool_size", { expectedIntervalMs: HOUR, graceMs: 0 });
      const merged = mergeNames([a, b].map((s) => s.names({ from: T0, to: T0 + 2 * HOUR, limit: 10 })), 10)[0]!;
      expect(merged).toMatchObject({
        state: "stale",
        lastValue: 6,
        lastSeenAt: new Date(T0).toISOString(),
        staleAt: new Date(T0 + HOUR).toISOString(),
        expectedIntervalMs: HOUR,
      });
    } finally {
      vi.useRealTimers();
    }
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

describe("RegistryStore owners", () => {
  it("keeps names unique across owners and lists only an owner's own", () => {
    const reg = new RegistryStore(memorySql());
    expect(reg.addBucket("web", T0, undefined, "u1")).toBe("web");
    // Another owner cannot take the bucket or put a bucket in its project.
    expect(reg.addBucket("web", T0, undefined, "u2")).toEqual({ taken: "bucket" });
    expect(reg.addBucket("api", T0, "web", "u2")).toEqual({ taken: "project" });
    expect(reg.addBucket("api", T0, "web", "u1")).toBe("web");
    expect(reg.addBucket("self", T0)).toBe("self");

    expect(reg.listBuckets("u1").map((b) => b.name)).toEqual(["api", "web"]);
    expect(reg.listBuckets("u2")).toEqual([]);
    expect(reg.listBuckets("").map((b) => b.name)).toEqual(["self"]);
    // Without an owner the list is everything: the admin token's view.
    expect(reg.listBuckets().map((b) => b.name)).toEqual(["api", "self", "web"]);
    expect(reg.bucketOwners("")).toEqual(new Map([["self", ""]]));
    expect(reg.listProjects("u1").map((p) => p.name)).toEqual(["web"]);
    expect(reg.bucketOwner("web")).toBe("u1");
    expect(reg.bucketOwner("self")).toBe("");
    expect(reg.bucketOwner("nope")).toBeNull();
    expect(reg.projectOwner("web")).toBe("u1");

    // A project cannot take in another owner's bucket.
    expect(reg.putProject("mine", ["self", "web"], T0, "u2")).toEqual({ unknownBuckets: ["self", "web"] });
    expect(reg.putProject("both", ["web", "api"], T0, "u1")).toMatchObject({ created: true });
    expect(reg.projectOwner("both")).toBe("u1");
  });

  it("keeps all-scope keys and the retention default per owner", () => {
    const reg = new RegistryStore(memorySql());
    const key = (id: string, owner: string, max = 100) =>
      reg.createAllKey({ id, hash: `h${id}`, prefix: "ocg_x", label: null, access: "read", scope: null, origins: null, owner, max, now: T0 });
    expect(key("a", "")).not.toBeNull();
    expect(key("b", "u1")).not.toBeNull();
    // The limit counts one owner's keys only.
    expect(key("c", "u2", 1)).not.toBeNull();
    expect(key("d", "u2", 1)).toBeNull();
    expect(reg.listAllKeys("u1").map((k) => k.id)).toEqual(["b"]);
    expect(reg.listAllKeys().map((k) => k.id)).toEqual(["a"]);
    expect(reg.deleteAllKey("b", "u2")).toBe(false);
    expect(reg.useAllKey("hb", T0)?.owner).toBe("u1");
    expect(reg.useAllKey("ha", T0)?.owner).toBe("");

    reg.setGlobalRetention({ raw: 7 }, "u1");
    expect(reg.getGlobalRetention("u1").raw).toBe(7);
    expect(reg.getGlobalRetention().raw).not.toBe(7);
  });

  it("transfers every retained monthly total exactly once through a deletion handoff", () => {
    const reg = memoryRegistryStore();
    reg.addBucket("gone", T0, undefined, "u1");
    reg.addBucket("kept", T0, undefined, "u1");

    const started = reg.beginDeletion("gone", "del_1", T0);
    expect(started).toMatchObject({ name: "gone", deletionId: "del_1", owner: "u1", usage: null });
    // A retry before any later step resumes the same deletion instead of starting another.
    expect(reg.beginDeletion("gone", "del_other", T0 + 1)).toEqual(started);
    expect(reg.finishDeletion("gone", "del_1", T0 + 1)).toBe(false);
    expect(reg.transferDeletionUsage("gone", "del_other", { "2026-12": 1 }, T0 + 1)).toBe(false);
    // Before the handoff commits the pending bucket is still the one usage reads.
    expect(reg.countedBucketOwners()).toEqual(new Map([["gone", "u1"], ["kept", "u1"]]));

    // Three retained UTC months, the last of them after a UTC year rollover, as the bucket snapshots them.
    const bucketStore = memoryStore();
    bucketStore.initialize("hash", T0);
    bucketStore.addUsage("2026-11", 7);
    bucketStore.addUsage("2026-12", 11);
    bucketStore.addUsage("2027-01", 13);
    const prepared = bucketStore.prepareDeletion("del_1");
    expect(prepared).toMatchObject({ usage: { "2026-11": 7, "2026-12": 11, "2027-01": 13 } });
    if (prepared === "conflict") throw new Error("unexpected deletion conflict");
    const usage = prepared.usage;

    const version = reg.usageVersion();
    expect(reg.transferDeletionUsage("gone", "del_1", usage, Date.UTC(2027, 0, 15))).toBe(true);
    expect(reg.pendingDeletions()).toEqual([{ name: "gone", deletionId: "del_1", owner: "u1", usage }]);
    expect(reg.usageVersion()).toBeGreaterThan(version);
    expect(reg.retiredUsage("2026-11")).toEqual(new Map([["u1", 7]]));
    expect(reg.retiredUsage("2026-12")).toEqual(new Map([["u1", 11]]));
    expect(reg.retiredUsage("2027-01")).toEqual(new Map([["u1", 13]]));
    // Once the owner-level totals exist the still-registered bucket is no longer read live.
    expect(reg.countedBucketOwners()).toEqual(new Map([["kept", "u1"]]));

    // Repeating the transfer after its response was lost does not count the deletion again.
    const transferred = reg.usageVersion();
    expect(reg.transferDeletionUsage("gone", "del_1", usage, T0 + 3)).toBe(true);
    expect(reg.usageVersion()).toBe(transferred);
    expect(reg.retiredUsage("2027-01")).toEqual(new Map([["u1", 13]]));

    expect(reg.finishDeletion("gone", "del_1", T0 + 4)).toBe(true);
    expect(reg.finishDeletion("gone", "del_1", T0 + 5)).toBe(true);
    expect(reg.pendingDeletions()).toEqual([]);
    expect(reg.bucketOwners()).toEqual(new Map([["kept", "u1"]]));

    // The name is free again once deletion finishes, without giving the reused bucket the old totals.
    expect(reg.addBucket("gone", T0 + 6, undefined, "u2")).toBe("gone");
    expect(reg.bucketOwner("gone")).toBe("u2");
    expect(reg.retiredUsage("2027-01")).toEqual(new Map([["u1", 13]]));

    // Deleting the reused name adds only its own later usage, to its own owner.
    reg.beginDeletion("gone", "del_2", T0 + 7);
    expect(reg.transferDeletionUsage("gone", "del_2", { "2027-01": 5 }, T0 + 8)).toBe(true);
    expect(reg.finishDeletion("gone", "del_2", T0 + 9)).toBe(true);
    expect(reg.retiredUsage("2027-01")).toEqual(new Map([["u1", 13], ["u2", 5]]));
  });

  it("rolls a failed transfer back so its retry still counts exactly once", () => {
    const db = new DatabaseSync(":memory:");
    const reg = new RegistryStore(memorySql(db), memoryTransaction(db));
    reg.addBucket("flaky", T0, undefined, "u1");
    reg.beginDeletion("flaky", "del_1", T0);
    db.exec(`CREATE TRIGGER fail_retired BEFORE INSERT ON retired_usage WHEN NEW.month = '2026-12' BEGIN SELECT RAISE(ABORT, 'fail'); END`);

    const usage = { "2026-11": 5, "2026-12": 7 };
    expect(() => reg.transferDeletionUsage("flaky", "del_1", usage, T0 + 1)).toThrow();
    // The first month's insert rolled back with the failing second one, and the handoff is still pending.
    expect(reg.retiredUsage("2026-11")).toEqual(new Map());
    expect(reg.pendingDeletions()[0]).toMatchObject({ usage: null });

    db.exec("DROP TRIGGER fail_retired");
    expect(reg.transferDeletionUsage("flaky", "del_1", usage, T0 + 2)).toBe(true);
    expect(reg.transferDeletionUsage("flaky", "del_1", usage, T0 + 3)).toBe(true);
    expect(reg.retiredUsage("2026-11")).toEqual(new Map([["u1", 5]]));
    expect(reg.retiredUsage("2026-12")).toEqual(new Map([["u1", 7]]));
  });

  it("keeps deleted usage with the default owner", () => {
    const reg = memoryRegistryStore();
    reg.addBucket("self", T0);
    reg.beginDeletion("self", "del_1", T0);
    expect(reg.transferDeletionUsage("self", "del_1", { "2026-12": 3 }, T0)).toBe(true);
    expect(reg.finishDeletion("self", "del_1", T0)).toBe(true);
    expect(reg.retiredUsage("2026-12")).toEqual(new Map([["", 3]]));
  });

  it("reads usage ownership for one owner", () => {
    const reg = memoryRegistryStore();
    reg.addBucket("kept", T0, undefined, "u1");
    reg.addBucket("other", T0, undefined, "u2");
    reg.addBucket("gone", T0, undefined, "u1");
    reg.addBucket("plain", T0);
    for (const [name, events] of [["gone", 40], ["plain", 3]] as const) {
      reg.beginDeletion(name, `del_${name}`, T0);
      expect(reg.transferDeletionUsage(name, `del_${name}`, { "2026-12": events }, T0)).toBe(true);
      expect(reg.finishDeletion(name, `del_${name}`, T0)).toBe(true);
    }
    expect(reg.retiredUsage("2026-12", "u1")).toEqual(new Map([["u1", 40]]));
    expect(reg.retiredUsage("2026-12", "")).toEqual(new Map([["", 3]]));
    expect(reg.retiredUsage("2026-12", "u2")).toEqual(new Map());
    expect(reg.bucketOwners("u1")).toEqual(new Map([["kept", "u1"]]));
    expect(reg.bucketOwners("u3")).toEqual(new Map());

    // A transferred but unfinished deletion is left out of the owner's live buckets too.
    reg.beginDeletion("kept", "del_kept", T0);
    expect(reg.countedBucketOwners("u1")).toEqual(new Map([["kept", "u1"]]));
    expect(reg.transferDeletionUsage("kept", "del_kept", { "2026-12": 1 }, T0)).toBe(true);
    expect(reg.countedBucketOwners("u1")).toEqual(new Map());
    expect(reg.countedBucketOwners()).toEqual(new Map([["other", "u2"]]));
  });
});

describe("RegistryStore retired usage details", () => {
  function retire(reg: RegistryStore, name: string, usage: Record<string, number>, daily?: { since: number | null; days: { day: string; events: number }[] }) {
    reg.beginDeletion(name, `del_${name}`, T0);
    expect(reg.transferDeletionUsage(name, `del_${name}`, usage, T0, daily)).toBe(true);
    expect(reg.finishDeletion(name, `del_${name}`, T0)).toBe(true);
  }

  it("keeps retired monthly and daily usage together", () => {
    const reg = new RegistryStore(memorySql());
    reg.addBucket("gone", T0, undefined, "u1");
    reg.addBucket("gone2", T0, undefined, "u1");
    retire(reg, "gone", { "2026-12": 5 }, { since: T0, days: [{ day: "2026-12-09", events: 3 }, { day: "2026-12-10", events: 2 }] });
    retire(reg, "gone2", { "2026-12": 4 }, { since: T0 + DAY, days: [{ day: "2026-12-10", events: 4 }] });
    expect(reg.retiredUsage("2026-12")).toEqual(new Map([["u1", 9]]));
    expect(reg.retiredUsageDaily("u1", "2026-12")).toEqual({
      since: T0,
      days: [
        { day: "2026-12-09", events: 3 },
        { day: "2026-12-10", events: 6 },
      ],
    });
    expect(reg.retiredUsageDaily("u1", "2026-11")).toEqual({ since: null, days: [] });
    // A legacy retired month has a monthly total but no daily start time.
    reg.addBucket("gone3", T0, undefined, "u2");
    retire(reg, "gone3", { "2026-12": 8 });
    expect(reg.retiredUsageDaily("u2", "2026-12")).toEqual({ since: null, days: [] });
  });

  it("moves the daily rows of every retained month, without detail before tracking began", () => {
    const reg = new RegistryStore(memorySql());
    reg.addBucket("old", T0, undefined, "u1");
    const since = Date.UTC(2026, 10, 20, 12);
    const daily = { since, days: [{ day: "2026-11-21", events: 4 }, { day: "2027-01-02", events: 1 }] };
    retire(reg, "old", { "2026-10": 9, "2026-11": 6, "2027-01": 1 }, daily);
    expect(reg.retiredUsage("2026-10")).toEqual(new Map([["u1", 9]]));
    expect(reg.retiredUsageDaily("u1", "2026-10")).toEqual({ since: null, days: [] });
    expect(reg.retiredUsageDaily("u1", "2026-11")).toEqual({ since, days: [{ day: "2026-11-21", events: 4 }] });
    expect(reg.retiredUsageDaily("u1", "2027-01")).toEqual({ since, days: [{ day: "2027-01-02", events: 1 }] });
    // A repeated transfer after a lost response does not add the daily rows again.
    expect(reg.transferDeletionUsage("old", "del_old", { "2026-11": 6 }, T0, daily)).toBe(false);
    expect(reg.retiredUsageDaily("u1", "2026-11").days).toEqual([{ day: "2026-11-21", events: 4 }]);
  });
});
