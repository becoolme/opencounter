import { describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { binOf } from "../src/histogram";
import { DAY, HOUR, IDEMPOTENCY_WINDOW_MS, SLOT, EventLimitError, IdempotencyConflictError, RAW_SCAN_QUERY_ROWS, RAW_SCAN_REQUEST_ROWS, Store, TypeConflictError, rawScanBudget, rawScanErrorInfo, usageMonth } from "../src/store";
import { compareStatMetric, comparisonWindows } from "../src/merge";
import { LIMITS, eventFingerprints, parseBatch, type NormalizedEvent } from "../src/validate";
import { memorySql, memoryStore, memoryTransaction } from "./memory-store";

const T0 = Date.UTC(2026, 11, 9, 0, 0, 0); // midnight UTC
const GEN_A = `gen_${"a".repeat(32)}`;
const GEN_B = `gen_${"b".repeat(32)}`;

function ev(name: string, ts: number, extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return { name, ts, ok: null, reason: null, value: null, distinctId: null, props: null, ...extra };
}

function timingEv(name: string, ts: number, value: number, extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return ev(name, ts, { type: "timing", histogram: "v1", unit: "ms", value, ...extra });
}

function readyStore() {
  const store = memoryStore();
  expect(store.isReady()).toBe(false);
  expect(store.initialize("hash", T0)).toBe(true);
  expect(store.initialize("other", T0)).toBe(false);
  expect(store.useIngestKey("hash", T0)).toBe(true);
  return store;
}

/** A store with many raw rows of one event, written directly so the test does not pay ingest's cost. */
function rawVolumeStore(rows: number, name = "scan") {
  const db = new DatabaseSync(":memory:");
  const store = new Store(memorySql(db), memoryTransaction(db));
  expect(store.initialize("hash", T0)).toBe(true);
  db.prepare(
    `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
     INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
     SELECT ? + (x % 1000), ?, ?, NULL, NULL, NULL, NULL, 'v' || x, '{"plan":"pro"}', 1, NULL FROM seq`,
  ).run(rows, T0, T0, name);
  return { db, store };
}

describe("Store", () => {
  it("keeps several ingest keys and revokes them one at a time", () => {
    const store = memoryStore();
    store.initialize("first", T0, GEN_A, "oc_shop_aaaaaa");
    store.createIngestKey({ id: "ing_web", hash: "web", prefix: "oc_shop_bbbbbb", label: "web", origins: ["https://shop.example"], now: T0 + 1 });
    expect(store.listIngestKeys().map((k) => [k.id, k.label, k.prefix, k.origins])).toEqual([
      ["ing_first", null, "oc_shop_aaaaaa", null],
      ["ing_web", "web", "oc_shop_bbbbbb", ["https://shop.example"]],
    ]);
    expect(store.useIngestKeyInfo("web", T0 + 2)).toMatchObject({ id: "ing_web", origins: ["https://shop.example"] });
    expect(store.useIngestKey("first", T0 + 2)).toBe(true);
    expect(store.useIngestKey("web", T0 + 2)).toBe(true);
    expect(store.useIngestKey("nope", T0 + 2)).toBe(false);
    expect(store.listIngestKeys()[0]!.lastUsedAt).toBe(new Date(T0 + 2).toISOString());
    // Uses within a minute are not written again.
    store.useIngestKey("first", T0 + 30_000);
    expect(store.listIngestKeys()[0]!.lastUsedAt).toBe(new Date(T0 + 2).toISOString());

    expect(store.deleteIngestKey("ing_first")).toBe(true);
    expect(store.deleteIngestKey("ing_first")).toBe(false);
    expect(store.useIngestKey("first", T0 + 3)).toBe(false);
    expect(store.useIngestKey("web", T0 + 3)).toBe(true);
    // A bucket whose keys were all revoked still exists.
    store.deleteIngestKey("ing_web");
    expect(store.initialize("again", T0 + 4)).toBe(false);

    store.replaceIngestKeys({ id: "ing_new", hash: "new", prefix: "oc_shop_cccccc", label: null, origins: ["https://*.shop.example"], now: T0 + 5 });
    expect(store.listIngestKeys().map((k) => [k.id, k.origins])).toEqual([["ing_new", ["https://*.shop.example"]]]);
  });

  it("lists a browser key itself but never a server key, and adds the column to an older bucket", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const transaction = <T>(fn: () => T): T => fn();
    new Store(sql, transaction).initialize("first", T0, GEN_A);
    db.exec(`ALTER TABLE ingest_keys DROP COLUMN browser_key`);
    const store = new Store(sql, transaction);
    expect(store.isReady()).toBe(true);
    const key = { hash: "", prefix: "oc_", label: null, max: 20, now: T0 };
    store.createIngestKey({ ...key, id: "ing_web", hash: "web", origins: ["https://a.example"], browserKey: "oc_web" });
    store.createIngestKey({ ...key, id: "ing_server", hash: "server", origins: null, browserKey: "oc_secret" });
    expect(store.listIngestKeys().map((k) => k.ingestKey).filter(Boolean)).toEqual(["oc_web"]);
    expect(JSON.stringify(db.prepare(`SELECT * FROM ingest_keys`).all())).not.toContain("oc_secret");
  });

  it("moves the single ingest key of an older bucket into the key list", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const transaction = <T>(fn: () => T): T => fn();
    new Store(sql, transaction).initialize("legacy", T0, GEN_A);
    // Put the bucket back the way older releases stored its key.
    db.exec(`DELETE FROM ingest_keys`);
    db.prepare(`INSERT INTO meta (k, v) VALUES ('key_hash', 'legacy')`).run();
    const schema = Number((db.prepare(`SELECT v FROM meta WHERE k = 'schema'`).get() as { v: string }).v);
    db.exec(`DROP INDEX idempotency_keys_name; ALTER TABLE idempotency_keys DROP COLUMN name`);
    db.prepare(`UPDATE meta SET v = ? WHERE k = 'schema'`).run(String(schema - 23));
    db.exec(`DROP TABLE ingest_keys`);
    db.exec(`ALTER TABLE stats DROP COLUMN metric`);
    db.exec(`ALTER TABLE events DROP COLUMN increment`);
    db.exec(`ALTER TABLE events DROP COLUMN web`);

    const reopened = new Store(sql, transaction);
    expect(reopened.isReady()).toBe(true);
    expect(reopened.getMeta("key_hash")).toBe(null);
    expect(reopened.useIngestKey("legacy", T0 + 1)).toBe(true);
    expect(reopened.listIngestKeys()).toEqual([
      { id: "ing_first", label: null, prefix: "oc_", origins: null, interactions: false, createdAt: new Date(T0).toISOString(), lastUsedAt: new Date(T0 + 1).toISOString() },
    ]);
  });

  it("starts explicit raw-event ids above archived rows when an older bucket upgrades", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const transaction = <T>(fn: () => T): T => fn();
    const first = new Store(sql, transaction);
    expect(first.initialize("hash", T0, GEN_A)).toBe(true);
    first.setMeta("archived_id", "7");

    // Put the bucket one migration back, with a raw row id below what was already archived.
    const schema = Number(first.getMeta("schema"));
    db.exec(`DROP TABLE event_deletions`);
    db.exec(`DELETE FROM meta WHERE k = 'events_next_id'`);
    db.prepare(`UPDATE meta SET v = ? WHERE k = 'schema'`).run(String(schema - 6));
    db.prepare(`INSERT INTO events (id, ts, received_at, name) VALUES (3, ?, ?, 'old')`).run(T0, T0);

    const upgraded = new Store(sql, transaction);
    expect(upgraded.isReady()).toBe(true);
    upgraded.insert([ev("fresh", T0 + 1)], T0 + 1, true);
    const fresh = upgraded.recent({ name: "fresh", before: null, limit: 1 });
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.id).toBe(8);
  });

  it("marks raw events purged under a legacy archive watermark as uncertain on upgrade", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const transaction = <T>(fn: () => T): T => fn();
    const first = new Store(sql, transaction);
    expect(first.initialize("hash", T0, GEN_A)).toBe(true);
    first.insert([ev("old", T0 - 20 * DAY), ev("newer", T0 - 2 * DAY)], T0 - 2 * DAY, true);
    const purged = T0 - DAY;
    first.setMeta("archived_id", "2");
    first.setMeta("purged_raw", String(purged));
    first.setMeta("lost_raw", "0");
    db.exec(`DROP INDEX events_archived_ts_id`);
    db.exec(`ALTER TABLE events DROP COLUMN archived`);

    const upgraded = new Store(sql, transaction);
    expect(upgraded.isReady()).toBe(true);
    expect(upgraded.rawGap()).toEqual({ purged, lost: purged });
    expect(upgraded.archivable(T0 + DAY, 10).map((event) => event.id)).toEqual([1, 2]);
  });

  it("keeps the generation immutable when storage is reopened", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const transaction = <T>(fn: () => T): T => fn();
    const first = new Store(sql, transaction);
    expect(first.initialize("hash", T0, GEN_A)).toBe(true);

    const reopened = new Store(sql, transaction);
    expect(reopened.isReady()).toBe(true);
    expect(reopened.initialize("other", T0 + 1, GEN_B)).toBe(false);
    expect(reopened.getMeta("generation")).toBe(GEN_A);
  });

  it("counts per hour with success rate and value average", () => {
    const store = readyStore();
    store.insert(
      [
        ev("export", T0 + 5 * 60_000, { ok: true, value: 100 }),
        ev("export", T0 + 50 * 60_000, { ok: false, reason: "timeout", value: 300 }),
        ev("export", T0 + HOUR + 1, { ok: true }),
        ev("signup", T0 + 1),
      ],
      T0,
      true,
    );
    // A second batch adds to the same hour.
    store.insert([ev("export", T0 + 10 * 60_000, { ok: false, reason: "timeout" })], T0, true);

    const s = store.series({ name: "export", from: T0, to: T0 + 3 * HOUR, interval: "1h", offsetMinutes: 0 });
    expect(s.points.map((p) => [p.start, p.total, p.ok, p.fail])).toEqual([
      ["2026-12-09T00:00:00.000Z", 3, 1, 2],
      ["2026-12-09T01:00:00.000Z", 1, 1, 0],
      ["2026-12-09T02:00:00.000Z", 0, 0, 0],
    ]);
    expect(s.points[0]!.valueAvg).toBe(200);
    expect(s.points[2]!.successRate).toBeNull();
    expect(s.summary).toMatchObject({ total: 4, ok: 2, fail: 2, successRate: 0.5, valueSum: 400 });

    const all = store.series({ name: null, from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 });
    expect(all.summary.total).toBe(4);
  });

  it("uses an explicit counter's value as its increment across batches and time boundaries", () => {
    const store = readyStore();
    store.insert(
      [
        ev("jobs", T0 + 1, { type: "counter", value: 738, ok: true }),
        ev("jobs", T0 + 2, { type: "counter", value: 0, ok: false }),
        ev("jobs", T0 + 3, { type: "counter" }),
        ev("latency", T0 + 4, { value: 100 }),
        ev("latency", T0 + HOUR + 2, { value: 200 }),
      ],
      T0,
      false,
    );
    // A second batch adds its increment to the same hourly and daily totals, in another hour.
    store.insert([ev("jobs", T0 + HOUR + 1, { type: "counter", value: 616, ok: true })], T0 + HOUR, false);

    const q = { name: "jobs", from: T0, to: T0 + 2 * HOUR, offsetMinutes: 0 };
    const five = store.series({ ...q, interval: "5m" });
    expect(five.points[0]!.total).toBe(739);
    expect(five.points[12]!.total).toBe(616);
    const hourly = store.series({ ...q, interval: "1h" });
    expect(hourly.points.map((p) => p.total)).toEqual([739, 616]);
    expect(hourly.summary).toMatchObject({ total: 1355, ok: 2, fail: 1, successRate: 2 / 3, valueSum: 1354, valueCount: 3 });
    expect(store.series({ name: "jobs", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary.total).toBe(1355);
    expect(store.names({ from: T0, to: T0 + DAY, limit: 10 }).find((n) => n.name === "jobs")!.total).toBe(1355);

    // Without an explicit type, value remains a measurement and each event still counts once.
    const duration = store.series({ name: "latency", from: T0, to: T0 + 2 * HOUR, interval: "1h", offsetMinutes: 0 });
    expect(duration.summary).toMatchObject({ total: 2, valueSum: 300, valueCount: 2, valueAvg: 150 });
    expect(store.usage(usageMonth(T0))).toBe(6);
  });

  it("marks a name mixed when explicit counters and untyped values are both accepted", () => {
    const q = { from: T0, to: T0 + DAY, limit: 10 };

    // The reported example: explicit increment first, then an untyped measurement in another batch.
    const store = readyStore();
    store.insert([ev("rows", T0 + 1, { type: "counter", value: 618 })], T0, false);
    expect(store.names(q).find((n) => n.name === "rows")).toMatchObject({ total: 618, valueSum: 618, mixed: false });
    expect(store.series({ name: "rows", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 })).toMatchObject({ mixed: false });
    expect(store.typeConflicts([ev("rows", T0 + 2, { value: 250 })])).toEqual([]);
    expect(() => store.insert([ev("rows", T0 + 2, { value: 250 })], T0, false)).not.toThrow();
    expect(store.names(q).find((n) => n.name === "rows")).toMatchObject({
      total: 619,
      valueSum: 868,
      mixed: true,
      kinds: ["explicit_counter", "untyped_value"],
    });
    expect(store.series({ name: "rows", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 })).toMatchObject({
      mixed: true,
      kinds: ["explicit_counter", "untyped_value"],
    });

    // The order does not matter, either across batches or inside one accepted batch.
    const reverse = readyStore();
    reverse.insert([ev("rows", T0 + 1, { value: 250 })], T0, false);
    expect(reverse.names(q).find((n) => n.name === "rows")!.mixed).toBe(false);
    reverse.insert([ev("rows", T0 + 2, { type: "counter", value: 618 })], T0, false);
    expect(reverse.names(q).find((n) => n.name === "rows")).toMatchObject({ total: 619, valueSum: 868, mixed: true });

    const sameBatch = readyStore();
    expect(() =>
      sameBatch.insert(
        [ev("rows", T0 + 1, { value: 250 }), ev("rows", T0 + 2, { type: "counter", value: 618 })],
        T0,
        false,
      ),
    ).not.toThrow();
    expect(sameBatch.names(q).find((n) => n.name === "rows")).toMatchObject({ total: 619, valueSum: 868, mixed: true });

    // Untyped events without a value next to explicit counters are harmless and stay unmixed.
    const plain = readyStore();
    plain.insert([ev("rows", T0 + 1, { type: "counter", value: 5 }), ev("rows", T0 + 2)], T0, false);
    expect(plain.names(q).find((n) => n.name === "rows")).toMatchObject({ total: 6, mixed: false });
    expect(plain.series({ name: "rows", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 }).mixed).toBe(false);

    // Gauge and timing conflict checks are unchanged and never look mixed.
    const typed = readyStore();
    typed.insert([ev("users", T0 + 1, { type: "gauge", value: 1 })], T0, false);
    expect(typed.typeConflicts([ev("users", T0 + 2)])).toMatchObject([{ index: 0, message: expect.stringContaining("already a gauge") }]);
    expect(() => typed.insert([ev("users", T0 + 3, { value: 2 })], T0, false)).toThrow(TypeConflictError);
    expect(typed.names(q).find((n) => n.name === "users")!.mixed).toBe(false);

    // Deleting the event clears its recorded kinds; a fresh start with one kind is not mixed.
    store.deleteEvent("rows", T0 + 10);
    expect(store.names(q).find((n) => n.name === "rows")).toBeUndefined();
    store.insert([ev("rows", T0 + 20, { type: "counter", value: 2 })], T0, false);
    expect(store.names(q).find((n) => n.name === "rows")).toMatchObject({ total: 2, mixed: false, kinds: ["explicit_counter"] });
  });

  it("keeps pre-upgrade event names unknown until new events show both kinds", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const transaction = memoryTransaction(db);
    const first = new Store(sql, transaction);
    expect(first.initialize("hash", T0, GEN_A)).toBe(true);
    first.insert([ev("rows", T0 + 1, { type: "counter", value: 10 }), ev("rows", T0 + 2, { value: 5 })], T0, true);
    // Simulate a bucket written before kinds were recorded: the table did not exist yet.
    db.exec(`DROP TABLE IF EXISTS event_kinds`);

    const upgraded = new Store(sql, transaction);
    expect(upgraded.isReady()).toBe(true);
    const q = { from: T0, to: T0 + DAY, limit: 10 };
    expect(upgraded.names(q).find((n) => n.name === "rows")).toMatchObject({ mixed: false, kinds: [] });
    // Only one new kind: the old unknown history does not warn.
    upgraded.insert([ev("rows", T0 + 3, { type: "counter", value: 2 })], T0, false);
    expect(upgraded.names(q).find((n) => n.name === "rows")!.mixed).toBe(false);
    upgraded.insert([ev("rows", T0 + 4, { value: 3 })], T0, false);
    expect(upgraded.names(q).find((n) => n.name === "rows")).toMatchObject({
      mixed: true,
      kinds: ["explicit_counter", "untyped_value"],
    });
  });

  it("exposes optional submission counts and mergeable extrema across batches, slots and tiers", () => {
    const store = readyStore();
    // Two explicit counters in separate batches: total 1354, two submissions and two samples.
    store.insert([ev("whois", T0 + 1, { type: "counter", value: 738 })], T0, false);
    store.insert([ev("whois", T0 + HOUR + 1, { type: "counter", value: 616 })], T0, false);
    const include = ["submissionCount", "valueMin", "valueMax", "valueAvg"] as const;
    const exact = store.series({ name: "whois", from: T0, to: T0 + 2 * HOUR, interval: "1h", offsetMinutes: 0, include: [...include] });
    expect(exact.summary).toMatchObject({
      total: 1354,
      submissionCount: 2,
      valueCount: 2,
      valueMin: 616,
      valueMax: 738,
      valueAvg: 677,
    });
    expect(exact.summary).not.toHaveProperty("coverage");
    expect(exact.points.map((p) => [p.submissionCount, p.valueMin, p.valueMax, p.valueAvg])).toEqual([
      [1, 738, 738, 738],
      [1, 616, 616, 616],
    ]);

    // Two accepted entries in one batch count twice, as do zero and omitted values.
    store.insert(
      [
        ev("mixed", T0 + 1, { type: "counter", value: 738 }),
        ev("mixed", T0 + 2, { type: "counter", value: 616 }),
        ev("mixed", T0 + 3, { type: "counter", value: 0 }),
        ev("mixed", T0 + 4, { type: "counter" }),
      ],
      T0,
      false,
    );
    const mixed = store.series({ name: "mixed", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0, include: [...include] });
    expect(mixed.summary).toMatchObject({
      total: 1355,
      submissionCount: 4,
      valueCount: 3,
      valueMin: 0,
      valueMax: 738,
    });
    expect(mixed.summary.valueAvg).toBeCloseTo(1354 / 3);

    // Different 5-minute slots and every interval agree on the summary.
    store.insert(
      [
        ev("spread", T0 + 1, { value: 738 }),
        ev("spread", T0 + 7 * 60_000, { value: 616 }),
      ],
      T0,
      false,
    );
    const q = { name: "spread", from: T0, to: T0 + DAY, offsetMinutes: 0, include: [...include] };
    for (const interval of ["5m", "15m", "30m", "1h", "1d"] as const) {
      expect(store.series({ ...q, interval }).summary, interval).toMatchObject({
        total: 2,
        submissionCount: 2,
        valueCount: 2,
        valueMin: 616,
        valueMax: 738,
        valueAvg: 677,
      });
    }
    const five = store.series({ ...q, interval: "5m" });
    expect(five.points[0]).toMatchObject({ submissionCount: 1, valueMin: 738, valueMax: 738 });
    expect(five.points[1]).toMatchObject({ submissionCount: 1, valueMin: 616, valueMax: 616 });
    expect(five.points[2]).toMatchObject({ submissionCount: 0, valueMin: null, valueMax: null, valueAvg: null });

    // Dropping the finer tiers keeps the same extrema and submission count in hourly and daily rows.
    store.purge({ raw: 0, "5m": 2, "1h": 30, "1d": null }, T0 + 10 * DAY, 100);
    const hourly = store.series({ ...q, from: T0, to: T0 + 2 * HOUR, interval: "1h" });
    expect(hourly.resolution).toBe("1h");
    expect(hourly.summary).toMatchObject({ total: 2, submissionCount: 2, valueMin: 616, valueMax: 738, valueAvg: 677 });
    expect(hourly.points[0]).toMatchObject({ total: 2, submissionCount: 2, valueMin: 616, valueMax: 738, valueAvg: 677 });
    store.purge({ raw: 0, "5m": 2, "1h": 2, "1d": null }, T0 + 10 * DAY, 100);
    const daily = store.series({ ...q, from: T0, to: T0 + DAY, interval: "1d" });
    expect(daily.resolution).toBe("1d");
    expect(daily.summary).toMatchObject({ total: 2, submissionCount: 2, valueMin: 616, valueMax: 738, valueAvg: 677 });
    expect(daily.points[0]).toMatchObject({ total: 2, submissionCount: 2, valueMin: 616, valueMax: 738, valueAvg: 677 });
  });

  it("keeps bucket-wide event counts unweighted beside mixed explicit counters", () => {
    const store = readyStore();
    const parsed = parseBatch(
      [
        { name: "bytes_exported", type: "counter", value: 5_000_000, ts: T0 + 1 },
        { name: "signup", ts: T0 + 2 },
        { name: "signup", ts: T0 + 3 },
      ],
      T0 + 10,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    store.insert(parsed.events, T0 + 10, false);

    const s = store.series({ name: null, from: T0, to: T0 + 5 * 60_000, interval: "5m", offsetMinutes: 0, include: ["submissionCount"] });
    expect(s.summary).toMatchObject({ total: 5_000_002, submissionCount: 3 });
    expect(s.summary).not.toHaveProperty("coverage");
    expect(s.points[0]).toMatchObject({ total: 5_000_002, submissionCount: 3 });

    const plain = store.series({ name: null, from: T0, to: T0 + 5 * 60_000, interval: "5m", offsetMinutes: 0 });
    expect(plain.summary.total).toBe(5_000_002);
    expect(plain.summary).not.toHaveProperty("submissionCount");
  });

  it("averages unequal sample counts per slot from the summed values and counts", () => {
    const store = readyStore();
    store.insert(
      [
        ev("unequal", T0 + 1, { value: 738 }),
        ev("unequal", T0 + 2, { value: 616 }),
        ev("unequal", T0 + HOUR + 1, { value: 0 }),
        ev("unequal", T0 + HOUR + 2),
      ],
      T0,
      false,
    );
    const s = store.series({
      name: "unequal",
      from: T0,
      to: T0 + 2 * HOUR,
      interval: "1h",
      offsetMinutes: 0,
      include: ["submissionCount", "valueMin", "valueMax", "valueAvg"],
    });
    expect(s.points[0]).toMatchObject({
      total: 2,
      submissionCount: 2,
      valueCount: 2,
      valueMin: 616,
      valueMax: 738,
      valueAvg: 677,
    });
    expect(s.points[1]).toMatchObject({
      total: 2,
      submissionCount: 2,
      valueCount: 1,
      valueMin: 0,
      valueMax: 0,
      valueAvg: 0,
    });
    expect(s.summary).toMatchObject({
      total: 4,
      submissionCount: 4,
      valueCount: 3,
      valueMin: 0,
      valueMax: 738,
    });
    expect(s.summary.valueAvg).toBeCloseTo(1354 / 3);
  });

  it("handles empty ranges and submissions without numeric values", () => {
    const store = readyStore();
    const include = ["submissionCount", "valueMin", "valueMax", "valueAvg"] as const;
    const empty = store.series({ name: "none", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0, include: [...include] });
    expect(empty.summary).toMatchObject({
      total: 0,
      submissionCount: 0,
      valueCount: 0,
      valueSum: 0,
      valueMin: null,
      valueMax: null,
      valueAvg: null,
    });
    expect(empty.summary).not.toHaveProperty("coverage");
    expect(empty.points[0]).toMatchObject({ total: 0, submissionCount: 0, valueMin: null, valueMax: null, valueAvg: null });

    store.insert([ev("missing", T0 + 1), ev("missing", T0 + 2, { type: "counter" })], T0, false);
    const missing = store.series({ name: "missing", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0, include: [...include] });
    expect(missing.summary).toMatchObject({
      total: 2,
      submissionCount: 2,
      valueCount: 0,
      valueSum: 0,
      valueMin: null,
      valueMax: null,
      valueAvg: null,
    });
    expect(missing.summary).not.toHaveProperty("coverage");
  });

  it("keeps the default series response and supports selecting one optional metric", () => {
    const store = readyStore();
    store.insert(
      [
        ev("plain", T0 + 1, { value: 738 }),
        ev("plain", T0 + 2, { value: 616 }),
        ev("plain", T0 + 3),
      ],
      T0,
      false,
    );
    const base = { name: "plain", from: T0, to: T0 + HOUR, interval: "1h" as const, offsetMinutes: 0 };
    const plain = store.series(base);
    expect(plain.summary).toMatchObject({ total: 3, valueSum: 1354, valueCount: 2, valueAvg: 677 });
    for (const key of ["submissionCount", "valueMin", "valueMax", "coverage"] as const) {
      expect(plain.summary).not.toHaveProperty(key);
      expect(plain.points[0]).not.toHaveProperty(key);
    }
    const minOnly = store.series({ ...base, include: ["valueMin"] });
    expect(minOnly.summary.valueMin).toBe(616);
    expect(minOnly.summary).not.toHaveProperty("submissionCount");
    expect(minOnly.summary).not.toHaveProperty("valueMax");
    expect(minOnly.summary).not.toHaveProperty("coverage");
    const avgOnly = store.series({ ...base, include: ["valueAvg"] });
    expect(avgOnly.summary.valueAvg).toBe(677);
    expect(avgOnly.summary).not.toHaveProperty("submissionCount");
    expect(avgOnly.summary).not.toHaveProperty("coverage");
    const countOnly = store.series({ ...base, include: ["submissionCount"] });
    expect(countOnly.summary.submissionCount).toBe(3);
    expect(countOnly.summary).not.toHaveProperty("valueMin");
    expect(countOnly.summary).not.toHaveProperty("coverage");
  });

  it("does not scan raw events or read optional columns unless include asks for them", () => {
    const db = new DatabaseSync(":memory:");
    const inner = memorySql(db);
    const queries: string[] = [];
    const store = new Store({ exec: (q, ...b) => (queries.push(q), inner.exec(q, ...b)) }, (fn) => fn());
    store.initialize("hash", T0);
    store.insert([ev("a", T0 + 1, { value: 4 }), ev("a", T0 + 2)], T0, false);
    const q = { name: "a", from: T0, to: T0 + HOUR, interval: "1h" as const, offsetMinutes: 0 };
    queries.length = 0;
    store.series(q);
    expect(queries.some((sql) => /\bFROM events\b/i.test(sql))).toBe(false);
    expect(queries.every((sql) => !/submissions|value_min|value_max|stats_complete/.test(sql))).toBe(true);

    queries.length = 0;
    store.series({ ...q, include: ["valueMin"] });
    expect(queries.some((sql) => /\bFROM events\b/i.test(sql))).toBe(false);
    expect(queries.some((sql) => sql.includes("value_min"))).toBe(true);
    expect(queries.some((sql) => sql.includes("submissions"))).toBe(false);
  });

  it("keeps latest-value gauge semantics while exposing optional metrics", () => {
    const store = readyStore();
    store.insert(
      [
        ev("users", T0 + 1, { type: "gauge", value: 10 }),
        ev("users", T0 + 2, { type: "gauge", value: 30 }),
        ev("users", T0 + HOUR + 1, { type: "gauge", value: 20 }),
      ],
      T0,
      false,
    );
    const s = store.series({
      name: "users",
      from: T0,
      to: T0 + 2 * HOUR,
      interval: "1h",
      offsetMinutes: 0,
      include: ["submissionCount", "valueMin", "valueMax", "valueAvg"],
    });
    expect(s.type).toBe("gauge");
    expect(s.points.map((p) => p.lastValue)).toEqual([30, 20]);
    expect(s.summary.lastValue).toBe(20);
    expect(s.summary).toMatchObject({
      total: 3,
      submissionCount: 3,
      valueCount: 3,
      valueMin: 10,
      valueMax: 30,
      valueAvg: 20,
    });
  });

  it("marks historical rollup coverage unavailable or partial without inventing extrema", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const tx = memoryTransaction(db);
    const before = new Store(sql, tx);
    expect(before.initialize("hash", T0)).toBe(true);
    // Simulate an older bucket: drop the new rollup columns, then reopen it through migration.
    for (const table of ["rollups", "rollups_1h", "rollups_1d"]) {
      db.exec(`ALTER TABLE ${table} DROP COLUMN submissions`);
      db.exec(`ALTER TABLE ${table} DROP COLUMN value_min`);
      db.exec(`ALTER TABLE ${table} DROP COLUMN value_max`);
      db.exec(`ALTER TABLE ${table} DROP COLUMN stats_complete`);
    }
    for (const table of ["rollups", "rollups_1h", "rollups_1d"]) {
      db.prepare(`INSERT INTO ${table} (name, slot, total, ok, fail, value_sum, value_count) VALUES ('legacy', ?, 2, 0, 0, 30, 2)`).run(T0);
    }
    const store = new Store(sql, tx);
    expect(store.isReady()).toBe(true);
    const include = ["submissionCount", "valueMin", "valueMax", "valueAvg"] as const;
    const old = store.series({ name: "legacy", from: T0, to: T0 + HOUR, interval: "5m", offsetMinutes: 0, include: [...include] });
    expect(old.summary).toMatchObject({
      total: 2,
      valueSum: 30,
      valueCount: 2,
      valueAvg: 15,
      submissionCount: null,
      valueMin: null,
      valueMax: null,
      coverage: "unavailable",
    });
    expect(old.points[0]).toMatchObject({ total: 2, submissionCount: null, valueMin: null, valueMax: null, coverage: "unavailable" });

    // A late event added to the old slot keeps the known part and marks the slot partial.
    store.insert([ev("legacy", T0 + 1, { value: 10 })], T0, false);
    const partialRow = store.series({ name: "legacy", from: T0, to: T0 + HOUR, interval: "5m", offsetMinutes: 0, include: [...include] });
    expect(partialRow.summary).toMatchObject({
      total: 3,
      valueSum: 40,
      valueCount: 3,
      submissionCount: 1,
      valueMin: 10,
      valueMax: 10,
      coverage: "partial",
    });
    expect(partialRow.summary.valueAvg).toBeCloseTo(40 / 3);

    // Mixing an old slot and a fresh slot makes the range summary partial, with each point explicit.
    store.insert([ev("legacy", T0 + HOUR + 1, { value: 50 })], T0, false);
    const mixed = store.series({ name: "legacy", from: T0, to: T0 + 2 * HOUR, interval: "1h", offsetMinutes: 0, include: [...include] });
    expect(mixed.points[0]).toMatchObject({ total: 3, submissionCount: 1, valueMin: 10, valueMax: 10, coverage: "partial" });
    expect(mixed.points[1]).toMatchObject({ total: 1, submissionCount: 1, valueMin: 50, valueMax: 50 });
    expect(mixed.points[1]).not.toHaveProperty("coverage");
    expect(mixed.summary).toMatchObject({
      total: 4,
      valueSum: 90,
      valueCount: 4,
      submissionCount: 2,
      valueMin: 10,
      valueMax: 50,
      coverage: "partial",
    });
    expect(mixed.summary.valueAvg).toBe(90 / 4);
  });

  it("uses total as the sample estimate for legacy and partially covered rollup rows", () => {
    const FIVE_MIN = 5 * 60_000;
    const MIN = 60_000;
    const now = T0 + 20 * MIN;
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const tx = memoryTransaction(db);
    const old = new Store(sql, tx);
    expect(old.initialize("hash", T0, GEN_A)).toBe(true);
    // Simulate the schema before submission counts existed.
    for (const table of ["rollups", "rollups_1h", "rollups_1d"]) {
      db.exec(`ALTER TABLE ${table} DROP COLUMN submissions`);
      db.exec(`ALTER TABLE ${table} DROP COLUMN value_min`);
      db.exec(`ALTER TABLE ${table} DROP COLUMN value_max`);
      db.exec(`ALTER TABLE ${table} DROP COLUMN stats_complete`);
    }
    for (const [table, slot, total] of [
      ["rollups", T0, 60],
      ["rollups", T0 + FIVE_MIN, 30],
      ["rollups_1h", T0, 90],
      ["rollups_1d", T0, 90],
    ] as const) {
      db.prepare(`INSERT INTO ${table} (name, slot, total, ok, fail, value_sum, value_count) VALUES ('jobs', ?, ?, 0, 0, 0, 0)`).run(slot, total);
    }

    const store = new Store(sql, tx);
    expect(store.isReady()).toBe(true);
    store.insert(
      [
        // A late event turns the second legacy row into a partial row (stats_complete 2).
        ev("jobs", T0 + FIVE_MIN + 1000),
        ...Array.from({ length: 30 }, (_, i) => ev("jobs", T0 + 10 * MIN + i)),
        ...Array.from({ length: 50 }, (_, i) => ev("jobs", T0 + 15 * 60_000 + i)),
        ev("typed", T0 + 16 * MIN, { type: "counter", value: 100 }),
      ],
      now,
      true,
    );

    const query = (name: string) => [{ name, where: [], status: "all" as const, metric: "total" as const }];
    const stat = (name: string, from: number, to: number) => store.countStats(query(name), from, to)[0]!;
    const exact = (name: string, from: number, to: number) => store.countStatsExact(query(name), from, to)[0]!;
    // Legacy (60) + partial (30 old + 1 new) + fresh (80): total and estimated samples agree.
    for (const read of [stat, exact]) {
      expect(read("jobs", T0, now)).toMatchObject({ value: 171, samples: 171 });
      expect(read("jobs", T0, T0 + 10 * MIN)).toMatchObject({ value: 91, samples: 91 });
      // Data written entirely after the upgrade keeps its recorded submission count.
      expect(read("jobs", T0 + 10 * MIN, now)).toMatchObject({ value: 80, samples: 80 });
      expect(read("typed", T0, now)).toMatchObject({ value: 100, samples: 1 });
    }
    // The hourly and daily rows carry the same legacy estimate after finer tiers are purged.
    store.setMeta("purged_5m", String(T0 + 1));
    expect(stat("jobs", T0, now)).toMatchObject({ value: 171, samples: 171 });
    expect(exact("jobs", T0, T0 + HOUR)).toMatchObject({ value: 171, samples: 171 });
    store.setMeta("purged_1h", String(T0 + 1));
    expect(stat("jobs", T0, now)).toMatchObject({ value: 171, samples: 171 });
  });

  it("keeps optional metrics in the rollup tiers that cover imported events", () => {
    const store = readyStore();
    const now = T0 + 10 * DAY;
    const retention = { raw: null, "5m": 7, "1h": 400, "1d": null } as const;
    const from = store.keptFrom(retention, now);
    // Imported events older than the 5-minute tier still land in the hourly and daily tiers.
    store.insert(
      [
        ev("imported", T0 + 1, { type: "counter", value: 738 }),
        ev("imported", T0 + 2, { type: "counter", value: 616 }),
      ],
      now,
      false,
      [],
      from,
    );
    const s = store.series({
      name: "imported",
      from: T0,
      to: T0 + HOUR,
      interval: "1h",
      offsetMinutes: 0,
      include: ["submissionCount", "valueMin", "valueMax", "valueAvg"],
    });
    expect(s.resolution).toBe("1h");
    expect(s.summary).toMatchObject({
      total: 1354,
      submissionCount: 2,
      valueCount: 2,
      valueMin: 616,
      valueMax: 738,
      valueAvg: 677,
    });
    store.purge({ raw: 0, "5m": 7, "1h": 2, "1d": null }, now, 100);
    const daily = store.series({
      name: "imported",
      from: T0,
      to: T0 + HOUR,
      interval: "1d",
      offsetMinutes: 0,
      include: ["submissionCount", "valueMin", "valueMax", "valueAvg"],
    });
    expect(daily.resolution).toBe("1d");
    expect(daily.summary).toMatchObject({ submissionCount: 2, valueMin: 616, valueMax: 738, valueAvg: 677 });
  });

  it("counts accepted entries after deduplication and keeps extrema across a restart", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const tx = memoryTransaction(db);
    const first = new Store(sql, tx);
    expect(first.initialize("hash", T0, GEN_A)).toBe(true);
    expect(
      first.insertIdempotent(
        [
          ev("keyed", T0 + 1, { type: "counter", value: 738, idempotencyKey: "a" }),
          ev("keyed", T0 + 2, { type: "counter", value: 616 }),
        ],
        T0,
        false,
        [],
        {},
        { generation: GEN_A },
      ),
    ).toMatchObject({ ok: true, accepted: 2 });
    expect(
      first.insertIdempotent(
        [ev("keyed", T0 + 1, { type: "counter", value: 738, idempotencyKey: "a" })],
        T0 + 5,
        false,
        [],
        {},
        { generation: GEN_A },
      ),
    ).toMatchObject({ ok: true, accepted: 0, duplicates: 1 });
    const restarted = new Store(sql, tx);
    expect(restarted.isReady()).toBe(true);
    const s = restarted.series({
      name: "keyed",
      from: T0,
      to: T0 + HOUR,
      interval: "1h",
      offsetMinutes: 0,
      include: ["submissionCount", "valueMin", "valueMax", "valueAvg"],
    });
    expect(s.summary).toMatchObject({
      total: 1354,
      submissionCount: 2,
      valueCount: 2,
      valueMin: 616,
      valueMax: 738,
      valueAvg: 677,
    });
  });

  it("stores and sums the largest allowed value with both signs as a finite number", () => {
    const store = readyStore();
    const max = LIMITS.maxValue;
    const positive = parseBatch(Array.from({ length: LIMITS.maxBatch }, () => ({ name: "amount", value: max })), T0);
    const negative = parseBatch(Array.from({ length: LIMITS.maxBatch }, () => ({ name: "amount", value: -max })), T0 + 1);
    expect(positive.ok && negative.ok).toBe(true);
    if (!positive.ok || !negative.ok) return;
    store.insert(positive.events, T0, false);
    store.insert(negative.events, T0, false);

    const q = { name: "amount", from: T0, to: T0 + HOUR, interval: "1h" as const, offsetMinutes: 0 };
    const series = store.series(q);
    expect(series.summary).toMatchObject({ valueSum: 0, valueCount: 2 * LIMITS.maxBatch, valueAvg: 0 });
    expect(JSON.parse(JSON.stringify(series.summary))).toMatchObject({ valueSum: 0 });
    const named = store.names({ from: T0, to: T0 + HOUR, limit: 10 }).find((n) => n.name === "amount")!;
    expect(named.valueSum).toBe(0);
    expect(store.countStats([{ name: "amount", where: [], status: "all", metric: "valueSum" }], T0, T0 + HOUR)[0]!.value).toBe(0);

    const positiveCounters = parseBatch(Array.from({ length: LIMITS.maxBatch }, () => ({ name: "weighted", type: "counter", value: max })), T0);
    // Live ingest rejects negative counters; imports keep them so historical data can be restored.
    const rejectedCounter = parseBatch({ name: "weighted", type: "counter", value: -max }, T0);
    expect(rejectedCounter).toMatchObject({ ok: false, errors: [{ index: 0, message: expect.stringContaining("gauge") }] });
    const negativeCounters = parseBatch(
      Array.from({ length: LIMITS.maxBatch }, () => ({ name: "weighted", type: "counter", value: -max, ts: T0 + 1 })),
      T0 + 1,
      "import",
    );
    expect(positiveCounters.ok && negativeCounters.ok).toBe(true);
    if (!positiveCounters.ok || !negativeCounters.ok) return;
    store.insert(positiveCounters.events, T0, false);
    store.insert(negativeCounters.events, T0 + 1, false);
    const weighted = store.series({ ...q, name: "weighted" });
    expect(weighted.summary).toMatchObject({ total: 0, valueSum: 0 });
    expect(JSON.parse(JSON.stringify(weighted.summary))).toMatchObject({ total: 0, valueSum: 0 });
  });

  it("keeps stored sums finite when a slot overflows and accepts new events in it", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const store = new Store(sql, memoryTransaction(db));
    expect(store.initialize("hash", T0)).toBe(true);
    expect(store.useIngestKey("hash", T0)).toBe(true);

    // Slots left with non-finite sums by an older release.
    for (const [name, spill, expected] of [
      ["spilled_pos", Infinity, Number.MAX_VALUE],
      ["spilled_neg", -Infinity, -Number.MAX_VALUE],
    ] as const) {
      store.insert([ev(name, T0 + 1, { value: 5 })], T0, false);
      for (const table of ["rollups", "rollups_1h", "rollups_1d"]) {
        db.prepare(`UPDATE ${table} SET value_sum = ? WHERE name = ?`).run(spill, name);
      }
      expect(() => store.insert([ev(name, T0 + 2, { value: -3 }), ev(name, T0 + 3, { value: 1 })], T0, false)).not.toThrow();
      const series = store.series({ name, from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 });
      expect(series.summary.valueSum).toBe(expected);
      expect(JSON.stringify(series.summary)).toContain(String(expected));
      expect(series.points[0]!.valueSum).toBe(expected);
      expect(store.names({ from: T0, to: T0 + HOUR, limit: 10 }).find((n) => n.name === name)!.valueSum).toBe(expected);
      const stat = store.countStats([{ name, where: [], status: "all", metric: "valueSum" }], T0, T0 + HOUR)[0]!.value;
      expect(stat).toBe(expected);
    }
  });

  it("keeps direct insert sums finite when events exceed the JSON range", () => {
    const store = readyStore();
    store.insert([ev("huge", T0 + 1, { value: 1e308 }), ev("huge", T0 + 2, { value: 1e308 })], T0, false);
    expect(() => store.insert([ev("huge", T0 + 3, { value: -1e308 }), ev("huge", T0 + 4, { value: -1e308 })], T0, false)).not.toThrow();
    const summary = store.series({ name: "huge", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 }).summary;
    expect(Number.isFinite(summary.valueSum)).toBe(true);
    expect(Number.isFinite(summary.valueAvg!)).toBe(true);
    const chart = store.chartData(
      [{ name: "huge", metric: "valueSum", where: {}, status: "none", label: null, color: null, axis: "left", groupBy: null, topN: 3 }],
      { from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 },
      T0,
    );
    expect(Number.isFinite(chart.series[0]!.summary.value!)).toBe(true);
  });

  it("keeps fractional counter increments", () => {
    const store = readyStore();
    store.insert([ev("usage_units", T0, { type: "counter", value: 1.5 })], T0, false);
    store.insert([ev("usage_units", T0 + 1, { type: "counter", value: 0.25 })], T0, false);
    expect(store.series({ name: "usage_units", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 }).summary.total).toBe(1.75);
  });

  it("keeps existing negative increments readable and archivable without changing totals", () => {
    const store = readyStore();
    // Rows stored before this rule bypass parseBatch, as older data does.
    store.insert([ev("rows", T0 + 1, { type: "counter", value: 10 }), ev("rows", T0 + 2, { type: "counter", value: -30 })], T0, true);
    const q = { name: "rows", from: T0, to: T0 + HOUR, interval: "1h" as const, offsetMinutes: 0 };
    expect(store.series(q).summary).toMatchObject({ total: -20, valueSum: -20, valueCount: 2 });
    expect(store.recentReceived({ name: "rows", limit: 10 }).map((e) => e.increment)).toEqual([-30, 10]);
    expect(store.recent({ name: "rows", before: null, limit: 10 }).map((e) => e.value)).toEqual([-30, 10]);
    const archived = store.archivable(T0 + DAY, 10);
    expect(archived.map((e) => [e.increment, e.value])).toEqual([[10, 10], [-30, -30]]);
  });

  it("answers 5, 15 and 30 minute intervals from the same counts", () => {
    const store = readyStore();
    const MIN = 60_000;
    store.insert([1, 4, 6, 14, 16, 29, 31].map((m) => ev("a", T0 + m * MIN, { ok: m % 2 === 0 })), T0, false);

    const at = (interval: "5m" | "15m" | "30m" | "1h") =>
      store.series({ name: "a", from: T0, to: T0 + HOUR, interval, offsetMinutes: 0 }).points.map((p) => p.total);
    expect(at("5m")).toEqual([2, 1, 1, 1, 0, 1, 1, 0, 0, 0, 0, 0]);
    expect(at("15m")).toEqual([4, 2, 1, 0]);
    expect(at("30m")).toEqual([6, 1]);
    expect(at("1h")).toEqual([7]);

    const fifteen = store.series({ name: "a", from: T0, to: T0 + 15 * 60_000, interval: "15m", offsetMinutes: 0 });
    expect(fifteen.points[0]).toMatchObject({ start: "2026-12-09T00:00:00.000Z", total: 4, ok: 3, fail: 1 });
  });

  it("groups days by the requested UTC offset", () => {
    const store = readyStore();
    // 17:00 UTC on Dec 9 is already Dec 10 in UTC+8.
    store.insert([ev("a", T0 + 10 * HOUR), ev("a", T0 + 17 * HOUR), ev("a", T0 + DAY + 2 * HOUR)], T0, false);

    const utc = store.series({ name: "a", from: T0, to: T0 + 2 * DAY, interval: "1d", offsetMinutes: 0 });
    expect(utc.points.map((p) => p.total)).toEqual([2, 1]);

    const shanghai = store.series({ name: "a", from: T0 - 8 * HOUR, to: T0 + 2 * DAY - 8 * HOUR, interval: "1d", offsetMinutes: 480 });
    expect(shanghai.points.map((p) => [p.start, p.total])).toEqual([
      ["2026-12-08T16:00:00.000Z", 1],
      ["2026-12-09T16:00:00.000Z", 2],
    ]);
  });

  it("lists names, reasons and property breakdowns", () => {
    const store = readyStore();
    store.insert(
      [
        ev("export", T0 + 1, { ok: false, reason: "timeout", props: { format: "pdf" } }),
        ev("export", T0 + 2, { ok: false, reason: "timeout", props: { format: "png" } }),
        ev("export", T0 + 3, { ok: false, reason: "quota", props: { format: "pdf" } }),
        ev("export", T0 + 4, { ok: true, props: { format: "pdf" } }),
        ev("signup", T0 + 5),
      ],
      T0,
      true,
    );

    expect(store.names({ from: T0, to: T0 + DAY, limit: 10 }).map((n) => [n.name, n.total])).toEqual([
      ["export", 4],
      ["signup", 1],
    ]);
    expect(store.reasons({ name: "export", from: T0, to: T0 + DAY, limit: 10 }).map((r) => [r.key, r.total])).toEqual([
      ["timeout", 2],
      ["quota", 1],
    ]);
    expect(store.byProp({ name: "export", key: "format", from: T0, to: T0 + DAY, limit: 10 })).toEqual([
      { key: "pdf", total: 3, ok: 1, fail: 2, successRate: 1 / 3, uniques: null },
      { key: "png", total: 1, ok: 0, fail: 1, successRate: 0, uniques: null },
    ]);
  });

  it("aggregates chosen property values at write time without mixing JSON types", () => {
    const store = readyStore();
    store.setPropertyRollups("export", ["format"], T0);
    store.insert(
      [
        ev("export", T0 + 1, { ok: true, props: { format: true } }),
        ev("export", T0 + 2, { ok: false, props: { format: 1 }, type: "counter", value: 2 }),
        ev("export", T0 + 3, { props: { format: "1" }, type: "counter", value: 3 }),
        ev("export", T0 + 4, { props: { format: null }, type: "counter", value: 4 }),
        ev("export", T0 + 5, { props: {}, type: "counter", value: 5 }),
        ev("export", T0 + 6, { props: { format: "other" } }),
      ],
      T0,
      true,
    );

    const q = { name: "export", key: "format", from: T0, to: T0 + DAY, limit: 20 };
    const rolled = store.byPropAuto(q);
    expect(rolled.source).toBe("rollup");
    const shape = (rows: typeof rolled.rows) =>
      rows
        .map((row) => [JSON.stringify([row.key, row.other === true]), row.total, row.ok, row.fail, row.uniques] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    expect(shape(rolled.rows)).toEqual(shape(store.byProp(q)));
    expect(Object.fromEntries(rolled.rows.map((row) => [JSON.stringify([row.key, row.other === true]), row]))).toMatchObject({
      "[1,false]": { total: 2, ok: 0, fail: 1, uniques: null },
      "[null,false]": { total: 9, ok: 0, fail: 0, uniques: null },
      "[\"1\",false]": { total: 3, ok: 0, fail: 0, uniques: null },
      "[\"other\",false]": { total: 1, ok: 0, fail: 0, uniques: null },
      "[true,false]": { total: 1, ok: 1, fail: 0, uniques: null },
    });
    expect(rolled.rows.reduce((sum, row) => sum + row.total, 0)).toBe(16);
  });

  it("fills partial edge slots from raw events so unaligned breakdowns equal the raw query", () => {
    const store = readyStore();
    store.setPropertyRollups("export", ["format"], T0);
    store.insert(
      [
        ev("export", T0 + 10_000, { props: { format: "pdf" }, type: "counter", value: 100 }),
        ev("export", T0 + 100_000, { ok: true, props: { format: "pdf" }, type: "counter", value: 2 }),
        ev("export", T0 + SLOT + 1, { ok: false, props: { format: "pdf" }, type: "counter", value: 3 }),
        ev("export", T0 + SLOT + 2, { props: { format: "png" }, type: "counter", value: 7 }),
        ev("export", T0 + 2 * HOUR + 30, { props: { format: "pdf" }, type: "counter", value: 5 }),
        ev("export", T0 + 2 * HOUR + 41_000, { props: { format: "pdf" }, type: "counter", value: 1000 }),
      ],
      T0,
      true,
    );
    const q = { name: "export", key: "format", from: T0 + 37_000, to: T0 + 2 * HOUR + 41_000, limit: 20 };
    const rolled = store.byPropAuto(q);
    expect(rolled.source).toBe("mixed");
    expect(rolled.rows).toEqual([
      { key: "pdf", total: 10, ok: 1, fail: 1, successRate: 0.5, uniques: null },
      { key: "png", total: 7, ok: 0, fail: 0, successRate: null, uniques: null },
    ]);
    expect(rolled.rows.map((row) => [row.key, row.total, row.ok, row.fail])).toEqual(
      store.byProp(q).map((row) => [row.key, row.total, row.ok, row.fail]),
    );

    // Once those partial edges are gone the same unaligned range is not exact; an aligned one is.
    const later = T0 + 10 * DAY;
    store.purge({ raw: 0, "5m": null, "1h": null, "1d": null }, later, 1000);
    const completeFrom = store.rawCompleteFrom(later, 0);
    expect(store.byPropAuto(q, rawScanBudget(), completeFrom).source).toBe("raw");
    const aligned = store.byPropAuto({ ...q, from: T0 + SLOT, to: T0 + 2 * HOUR }, rawScanBudget(), completeFrom);
    expect(aligned).toMatchObject({ source: "rollup" });
    expect(aligned.rows).toEqual([
      { key: "png", total: 7, ok: 0, fail: 0, successRate: null, uniques: null },
      { key: "pdf", total: 3, ok: 0, fail: 1, successRate: 0, uniques: null },
    ]);
  });

  it("does not let a coarse property row spill past the exact range end", () => {
    const store = readyStore();
    const base = Math.floor(T0 / HOUR) * HOUR;
    store.setPropertyRollups("checkout", ["plan"], base);
    store.insert(
      [
        ev("checkout", base + 5 * 60_000, { props: { plan: "pro" }, type: "counter", value: 1 }),
        ev("checkout", base + 65 * 60_000, { props: { plan: "pro" }, type: "counter", value: 2 }),
        ev("checkout", base + 125 * 60_000, { props: { plan: "pro" }, type: "counter", value: 4 }),
        ev("checkout", base + 160 * 60_000, { props: { plan: "pro" }, type: "counter", value: 8 }),
      ],
      base,
      true,
    );
    const later = base + 3 * HOUR;
    store.purge({ raw: null, "5m": 0, "1h": null, "1d": null }, later, 1000);
    const q = { name: "checkout", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const };
    const to = base + 2 * HOUR + 30 * 60_000 + 10_000;
    expect(store.countStatsExact([q], base, to)[0]).toMatchObject({ value: 7, complete: true });
    expect(store.countStats([q], base, to)[0]).toMatchObject({ value: 7 });
    expect(store.countStats([q], base, to)[0]!.trend.reduce((sum, n) => (sum ?? 0) + (n ?? 0), 0)).toBe(7);
    expect(store.byPropAuto({ name: "checkout", key: "plan", from: base, to, limit: 10 }).rows).toEqual([
      { key: "pro", total: 7, ok: 0, fail: 0, successRate: null, uniques: null },
    ]);

    // Once the raw tail inside the last hourly row is gone, that unaligned end is honestly
    // incomplete; an end exactly on the hourly boundary still uses the rows alone.
    store.purge({ raw: 0, "5m": null, "1h": null, "1d": null }, later, 1000);
    const completeFrom = store.rawCompleteFrom(later, 0);
    expect(store.countStatsExact([q], base, to, completeFrom)[0]).toMatchObject({ complete: false });
    expect(store.countStatsExact([q], base, base + 2 * HOUR, completeFrom)[0]).toMatchObject({ value: 3, complete: true });
  });

  it("starts property aggregation when enabled and groups excess values as other", () => {
    const store = readyStore();
    store.insert([ev("export", T0 + 1, { props: { format: "before" } })], T0, true);
    store.setPropertyRollups("export", ["format"], T0 + 100);
    store.insert([ev("export", T0 + SLOT + 1, { props: { format: "after" } })], T0 + SLOT, true);

    const whole = { name: "export", key: "format", from: T0, to: T0 + DAY, limit: 20 };
    const filled = store.byPropAuto(whole);
    expect(filled.source).toBe("mixed");
    expect(filled.rows).toEqual([
      { key: "after", total: 1, ok: 0, fail: 0, successRate: null, uniques: null },
      { key: "before", total: 1, ok: 0, fail: 0, successRate: null, uniques: null },
    ]);
    const covered = store.byPropAuto({ ...whole, from: T0 + SLOT });
    expect(covered.source).toBe("rollup");
    expect(covered.rows).toEqual([{ key: "after", total: 1, ok: 0, fail: 0, successRate: null, uniques: null }]);

    const many = [ev("export", T0 + SLOT + 2, { props: { format: "other" } })];
    for (let i = 0; i <= 100; i++) many.push(ev("export", T0 + SLOT + 3 + i, { props: { format: `v${i}` } }));
    store.insert(many, T0 + SLOT + 2, true);
    const rows = store.byPropAuto({ ...whole, from: T0 + SLOT, limit: 200 }).rows;
    const exactOther = rows.find((row) => row.key === "other" && row.other !== true);
    const grouped = rows.find((row) => row.other === true);
    expect(exactOther).toMatchObject({ total: 1 });
    // "after", "other" and v0 through v97 are the first 100 distinct typed values; v98 through v100 group together.
    expect(grouped).toMatchObject({ key: "other", total: 3, other: true });
    expect(rows.filter((row) => row.other !== true)).toHaveLength(100);
    expect(rows.reduce((sum, row) => sum + row.total, 0)).toBe(store.names({ from: T0 + SLOT, to: T0 + DAY, limit: 10 }).find((n) => n.name === "export")!.total);
  });

  it("uses chosen-property rollups for filtered stats after raw events expire", () => {
    const store = readyStore();
    store.setPropertyRollups("checkout", ["plan"], T0);
    store.insert(
      [
        ev("checkout", T0 + 1, { ok: true, props: { plan: "pro", country: "DE" }, type: "counter", value: 2 }),
        ev("checkout", T0 + 2, { ok: false, props: { plan: "pro", country: "US" }, type: "counter", value: 3 }),
        ev("checkout", T0 + 3, { ok: true, props: { plan: "free", country: "DE" }, type: "counter", value: 7 }),
      ],
      T0,
      true,
    );
    const q = { name: "checkout", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const };
    const before = store.countStats([q], T0, T0 + DAY)[0]!;
    expect(before).toMatchObject({ value: 5, samples: 2, parts: { total: 5, ok: 1, fail: 1 } });

    store.purge({ raw: 0, "5m": null, "1h": null, "1d": null }, T0 + 2 * DAY, 1000);
    const after = store.countStats([q], T0, T0 + DAY)[0]!;
    expect(after).toMatchObject({ value: 5, samples: 2, parts: { total: 5, ok: 1, fail: 1 } });
    expect(after.trend.reduce((sum, n) => (sum ?? 0) + (n ?? 0), 0)).toBe(5);
    expect(store.countStatsExact([q], T0, T0 + DAY)[0]).toMatchObject({ value: 5, complete: true });
    expect(store.countStatsExact([q], T0 + 20_000, T0 + DAY, store.rawCompleteFrom(T0 + 2 * DAY, 0))[0]).toMatchObject({ complete: false });

    // Two independent one-property rollups cannot reconstruct their intersection, so this query
    // keeps the raw path and correctly has nothing left once raw events expired.
    const intersection = store.countStats(
      [{ ...q, where: [
        { key: "plan", value: "pro" },
        { key: "country", value: "DE" },
      ] }],
      T0,
      T0 + DAY,
    )[0]!;
    expect(intersection.value).toBe(0);
  });

  it("answers unaligned one-property stats exactly from raw edges and whole rollup slots", () => {
    const store = readyStore();
    store.setPropertyRollups("checkout", ["plan"], T0);
    store.insert(
      [
        ev("checkout", T0 + 10_000, { props: { plan: "pro" }, type: "counter", value: 100 }),
        ev("checkout", T0 + 100_000, { ok: true, props: { plan: "pro" }, type: "counter", value: 2 }),
        ev("checkout", T0 + SLOT + 1, { ok: false, props: { plan: "pro" }, type: "counter", value: 3 }),
        ev("checkout", T0 + SLOT + 2, { props: { plan: "free" }, type: "counter", value: 50 }),
        ev("checkout", T0 + 2 * HOUR + 30_000, { props: { plan: "pro" }, type: "counter", value: 5 }),
        ev("checkout", T0 + 2 * HOUR + 41_000, { props: { plan: "pro" }, type: "counter", value: 1000 }),
      ],
      T0,
      true,
    );
    const q = { name: "checkout", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const };
    const exact = store.countStatsExact([q], T0 + 37_000, T0 + 2 * HOUR + 41_000)[0]!;
    expect(exact).toMatchObject({ value: 10, samples: 3, complete: true, parts: { total: 10, ok: 1, fail: 1 } });
    const hybrid = store.countStats([q], T0 + 37_000, T0 + 2 * HOUR + 41_000)[0]!;
    expect(hybrid).toMatchObject({ value: 10, samples: 3, parts: { total: 10, ok: 1, fail: 1 } });
    expect(hybrid.trend.reduce((sum, n) => (sum ?? 0) + (n ?? 0), 0)).toBe(10);
    expect(store.countStatsExact([{ ...q, metric: "successRate" as const }], T0 + 37_000, T0 + 2 * HOUR + 41_000)[0]).toMatchObject({
      value: 0.5,
      samples: 2,
      complete: true,
    });

    // The same fill covers the gap before aggregation starts, while older writes stay included.
    store.setPropertyRollups("fill_start", ["plan"], T0 + HOUR);
    store.insert(
      [
        ev("fill_start", T0 + 20_000, { props: { plan: "pro" }, type: "counter", value: 4 }),
        ev("fill_start", T0 + HOUR + SLOT + 1, { props: { plan: "pro" }, type: "counter", value: 6 }),
      ],
      T0,
      true,
    );
    const fillQuery = { name: "fill_start", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const };
    expect(store.countStatsExact([fillQuery], T0, T0 + 2 * HOUR)[0]).toMatchObject({ value: 10, samples: 2, complete: true });
  });

  it("does not treat future-dated writes from before activation as aggregated", () => {
    const store = readyStore();
    // Client clock skew allows this event time, but the write still happened before activation.
    store.insert([ev("checkout", T0 + 4 * 60_000, { props: { plan: "pro" }, type: "counter", value: 1 })], T0 - 1, true);
    store.setPropertyRollups("checkout", ["plan"], T0);
    store.insert(
      [
        ev("checkout", T0 + 6 * 60_000, { props: { plan: "pro" }, type: "counter", value: 2 }),
        ev("checkout", T0 + 12 * 60_000, { props: { plan: "pro" }, type: "counter", value: 4 }),
      ],
      T0 + 6 * 60_000,
      true,
    );

    const breakdownQuery = { name: "checkout", key: "plan", from: T0, to: T0 + 20 * 60_000, limit: 10 };
    const breakdown = store.byPropAuto(breakdownQuery);
    expect(breakdown.source).toBe("mixed");
    expect(breakdown.rows).toEqual([{ key: "pro", total: 7, ok: 0, fail: 0, successRate: null, uniques: null }]);
    expect(store.byProp(breakdownQuery).map((row) => [row.key, row.total])).toEqual([["pro", 7]]);

    const stat = { name: "checkout", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const };
    expect(store.countStatsExact([stat], T0, T0 + 20 * 60_000, 0)[0]).toMatchObject({ value: 7, complete: true });
    // The first whole slot after the pre-activation write is already safe to use on its own.
    expect(store.countStatsExact([stat], T0 + 5 * 60_000, T0 + 20 * 60_000, 0)[0]).toMatchObject({ value: 6, complete: true });
  });

  it("widens the exact-coverage start of an older bucket's settings conservatively on upgrade", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const transaction = memoryTransaction(db);
    const first = new Store(sql, transaction);
    expect(first.initialize("hash", T0, GEN_A)).toBe(true);
    // Every write is after activation, so the rows really are complete; the upgrade cannot know that.
    first.setPropertyRollups("checkout", ["plan"], T0);
    first.insert(
      [
        ev("checkout", T0 + 2 * 60_000, { props: { plan: "pro" } }),
        ev("checkout", T0 + 12 * 60_000, { props: { plan: "pro" } }),
      ],
      T0 + 2 * 60_000,
      true,
    );
    db.exec(`ALTER TABLE property_rollup_configs DROP COLUMN complete_since`);

    const upgraded = new Store(sql, transaction);
    expect(upgraded.isReady()).toBe(true);
    const stat = { name: "checkout", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const };
    const rawFrom = T0 + 5 * 60_000;
    // Slots before activation + the future-write allowance cannot be trusted without write history,
    // so the window stays incomplete where raw events no longer reach. Whole slots past it answer exactly.
    expect(upgraded.countStatsExact([stat], T0, T0 + 20 * 60_000, rawFrom)[0]).toMatchObject({ complete: false });
    const exactFrom = T0 + Math.ceil((LIMITS.maxFutureMs + 1) / SLOT) * SLOT;
    expect(upgraded.countStatsExact([stat], exactFrom, T0 + 20 * 60_000, rawFrom)[0]).toMatchObject({ value: 1, complete: true });
  });

  it("does not read empty write-time rows for a property whose writes bypass rollups", () => {
    const store = readyStore();
    store.setPropertyRollups("$engagement", ["path"], T0);
    store.insertEngagementUpdates(
      [{ token: `pv_${"c".repeat(32)}`, path: "/quiet", seq: 1, ts: T0 + 10 * 60_000, visibleMs: 1_000, maxDepth: 25, final: true }],
      T0 + 10 * 60_000,
      true,
    );
    const q = { name: "$engagement", key: "path", from: T0, to: T0 + 20 * 60_000, limit: 10 };
    const auto = store.byPropAuto(q, rawScanBudget(), 0);
    expect(auto.source).toBe("raw");
    expect(auto.rows.map((row) => [row.key, row.total])).toEqual([["/quiet", 1]]);
  });

  it("keeps hybrid exact scan refusals throwable unless collected", () => {
    const store = readyStore();
    store.setPropertyRollups("checkout", ["plan"], T0 - SLOT);
    store.insert(
      [
        ev("checkout", T0 + 1, { props: { plan: "pro" } }),
        ev("checkout", T0 + 2, { props: { plan: "pro" } }),
        ev("checkout", T0 + SLOT + 1, { props: { plan: "pro" } }),
      ],
      T0,
      true,
    );
    const query = { name: "checkout", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const };
    const from = T0 + 1;
    const to = T0 + 2 * SLOT;
    expect(store.countStatsExact([query], from, to, 0, { scanBudget: rawScanBudget(10) })[0]).toMatchObject({ value: 3, complete: true });
    expect(() => store.countStatsExact([query], from, to, 0, { scanBudget: rawScanBudget(1) })).toThrow(/scan budget/);
    expect(store.countStatsExact([query], from, to, 0, { scanBudget: rawScanBudget(1), collectScanErrors: true })[0]).toMatchObject({
      complete: false,
      error: { code: "raw_scan_budget_exceeded" },
    });
  });

  it("fills a removed key's configuration gap only while raw events remain", () => {
    const store = readyStore();
    store.setPropertyRollups("export", ["format"], T0);
    store.insert([ev("export", T0 + 1, { props: { format: "pdf" }, type: "counter", value: 1 })], T0, true);
    store.setPropertyRollups("export", [], T0 + SLOT);
    store.insert([ev("export", T0 + SLOT + 1, { props: { format: "pdf" }, type: "counter", value: 2 })], T0 + SLOT, true);
    const again = store.setPropertyRollups("export", ["format"], T0 + 2 * SLOT);
    expect(again).toEqual([{ name: "export", key: "format", since: T0 + 2 * SLOT }]);
    store.insert([ev("export", T0 + 2 * SLOT + 1, { props: { format: "pdf" }, type: "counter", value: 4 })], T0 + 2 * SLOT, true);

    const q = { name: "export", key: "format", from: T0, to: T0 + 3 * SLOT, limit: 10 };
    const filled = store.byPropAuto(q);
    expect(filled).toMatchObject({ source: "mixed", rollupFrom: T0 + 2 * SLOT });
    expect(filled.rows).toEqual([{ key: "pdf", total: 7, ok: 0, fail: 0, successRate: null, uniques: null }]);

    // After raw events expire, the gap must not silently turn into zero. The post-reactivation
    // aligned part remains exactly readable from its new rows.
    const later = T0 + DAY;
    store.purge({ raw: 0, "5m": null, "1h": null, "1d": null }, later, 1000);
    const completeFrom = store.rawCompleteFrom(later, 0);
    expect(store.byPropAuto(q, rawScanBudget(), completeFrom).rows).toEqual([]);
    const stat = { name: "export", where: [{ key: "format", value: "pdf" }], status: "all" as const, metric: "total" as const };
    expect(store.countStatsExact([stat], q.from, q.to, completeFrom)[0]).toMatchObject({ complete: false });
    expect(store.byPropAuto({ ...q, from: T0 + 2 * SLOT }, rawScanBudget(), completeFrom).rows).toEqual([
      { key: "pdf", total: 4, ok: 0, fail: 0, successRate: null, uniques: null },
    ]);
  });

  it("keeps chosen-property rollups correct through late writes, retention and deletion", () => {
    const store = readyStore();
    store.setPropertyRollups("export", ["format"], T0);
    store.insert([ev("export", T0 + 1, { props: { format: "pdf" }, type: "counter", value: 2 })], T0, true);
    // A late write for the same event time updates every tier still responsible for that slot.
    store.insert([ev("export", T0 + 2, { props: { format: "pdf" }, type: "counter", value: 3 })], T0 + 2 * SLOT, true);
    const q = { name: "export", key: "format", from: T0, to: T0 + DAY, limit: 20 };
    expect(store.byPropAuto(q)).toMatchObject({ source: "rollup" });
    expect(store.byPropAuto(q).rows).toEqual([{ key: "pdf", total: 5, ok: 0, fail: 0, successRate: null, uniques: null }]);

    // Fine rows may expire while daily rows still answer the same total exactly.
    const later = T0 + 100 * DAY;
    store.purge({ raw: 0, "5m": 2, "1h": 2, "1d": null }, later, 1_000_000);
    const kept = store.byPropAuto(q);
    expect(kept).toMatchObject({ source: "rollup" });
    expect(kept.rows).toEqual([{ key: "pdf", total: 5, ok: 0, fail: 0, successRate: null, uniques: null }]);

    // Deleting the event removes its property rows too. The owner's setting remains, and because
    // no old rows survive, even a historical import written afterwards starts a correct new series.
    const deleted = store.deleteEvent("export", later);
    expect(deleted.propertyRollups).toBeGreaterThan(0);
    expect(store.byPropAuto(q).rows).toEqual([]);
    expect(store.propertyRollups("export")).toEqual([{ name: "export", key: "format", since: 0 }]);
    store.insert([ev("export", T0 + 3, { props: { format: "pdf" }, type: "counter", value: 7 })], later, true);
    expect(store.byPropAuto(q)).toMatchObject({ source: "rollup" });
    expect(store.byPropAuto(q).rows).toEqual([{ key: "pdf", total: 7, ok: 0, fail: 0, successRate: null, uniques: null }]);
  });

  it("deletes exactly one event's stored data and lets the name start fresh", () => {
    const store = readyStore();
    store.insert(
      [
        ev("export", T0 + 1, { ok: false, reason: "timeout", props: { format: "pdf" } }),
        ev("export", T0 + 2, { ok: true, props: { format: "png" } }),
        ev("export_run", T0 + 3, { ok: true }),
        ev("signup", T0 + 4),
      ],
      T0,
      true,
      ["a", "b", "a", "a"],
    );
    const beforeUsage = store.usage(usageMonth(T0));
    const beforeUsageDays = store.allUsageDays();
    expect(beforeUsage).toBe(4);

    const deleted = store.deleteEvent("export", T0 + 1000);
    expect(deleted).toMatchObject({ raw: 2, rollups: 3, reasons: 3, uniqueDays: 1, typeMetadata: false });
    expect(deleted.throughId).toBeGreaterThan(0);

    const span = { from: T0, to: T0 + DAY, interval: "1d" as const, offsetMinutes: 0 };
    expect(store.series({ ...span, name: "export" }).summary).toMatchObject({ total: 0, lastValue: null });
    expect(store.recent({ name: "export", before: null, limit: 10 })).toEqual([]);
    expect(store.reasons({ name: "export", from: T0, to: T0 + DAY, limit: 10 })).toEqual([]);
    expect(store.byProp({ name: "export", key: "format", from: T0, to: T0 + DAY, limit: 10 })).toEqual([]);
    expect(store.series({ ...span, name: "export" }).summary.uniques).toBe(0);

    // Exact matching: a prefixed name, an unrelated event and usage accounting are untouched.
    expect(store.series({ ...span, name: "export_run" }).summary.total).toBe(1);
    expect(store.series({ ...span, name: "signup" }).summary.total).toBe(1);
    expect(store.usage(usageMonth(T0))).toBe(beforeUsage);
    expect(store.allUsageDays()).toEqual(beforeUsageDays);
    expect(store.rangeUniques(T0, T0 + DAY).total).toBe(1);
    // The shared visitor still counts once for the bucket after the deleted event's rows go.
    expect(store.series({ ...span, name: null }).summary.uniques).toBe(1);
    expect(store.series({ ...span, name: "signup" }).summary.uniques).toBe(1);

    // Repeating the delete before anything new arrives is a no-op apart from its timestamp,
    // and still records the watermark an archived copy may need.
    const repeated = store.deleteEvent("export", T0 + 2000);
    expect(repeated).toMatchObject({ raw: 0, rollups: 0, reasons: 0, uniqueDays: 0, typeMetadata: false });
    expect(repeated.throughId).toBe(deleted.throughId);

    // A new event of the same name is a new counter with only its own history; its raw id is past
    // the deletion watermark even when the delete emptied the raw table for that name.
    store.insert([ev("export", T0 + 10, { ok: true })], T0 + 1, true, ["c"]);
    const fresh = store.series({ ...span, name: "export" });
    expect(fresh.type).toBe("counter");
    expect(fresh.summary).toMatchObject({ total: 1, ok: 1, fail: 0 });
    const freshRaw = store.recent({ name: "export", before: null, limit: 10 });
    expect(freshRaw).toHaveLength(1);
    expect(freshRaw[0]!.id).toBeGreaterThan(store.eventDeletions().export!);
    expect(store.usage(usageMonth(T0))).toBe(beforeUsage + 1);
  });

  it("never reuses a raw-event id after deleting every raw row", () => {
    const store = readyStore();
    store.insert([ev("only", T0)], T0, true);
    const first = store.deleteEvent("only", T0 + 1000);
    expect(store.recent({ name: null, before: null, limit: 10 })).toEqual([]);

    // With the raw table empty, SQLite would hand the next rowid out from 1 again. The explicit
    // counter keeps the id above the deletion watermark, which is what archive filtering relies on.
    store.insert([ev("only", T0 + 10)], T0 + 1, true);
    const fresh = store.recent({ name: "only", before: null, limit: 10 });
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.id).toBeGreaterThan(first.throughId);

    const second = store.deleteEvent("only", T0 + 2000);
    expect(second.throughId).toBeGreaterThan(first.throughId);
    expect(store.eventDeletions().only).toBe(second.throughId);
  });

  it("clears a gauge's cached reading and type metadata when it is deleted", () => {
    const store = readyStore();
    const g = (ts: number, value: number) => ev("users", ts, { type: "gauge", value });
    store.insert([g(T0 + 1, 100), g(T0 + 10, 130), ev("users_online", T0 + 11)], T0, true);
    expect(store.series({ name: "users", from: T0, to: T0 + DAY, interval: "1h", offsetMinutes: 0 }).summary.lastValue).toBe(130);
    expect(store.typeOf("users")).toBe("gauge");

    const deleted = store.deleteEvent("users", T0 + 1000);
    expect(deleted.typeMetadata).toBe(true);
    const gone = store.series({ name: "users", from: T0, to: T0 + DAY, interval: "1h", offsetMinutes: 0 });
    expect(gone.type).toBe("counter");
    expect(gone.summary).toMatchObject({ total: 0, lastValue: null });
    expect(store.typeOf("users")).toBe("counter");
    expect(store.names({ from: T0, to: T0 + DAY, limit: 10 }).map((n) => n.name)).toEqual(["users_online"]);

    // The same name can be ingested again with a fresh type instead of remaining a gauge.
    store.insert([ev("users", T0 + 20)], T0 + 1, true);
    const fresh = store.series({ name: "users", from: T0, to: T0 + DAY, interval: "1h", offsetMinutes: 0 });
    expect(fresh.type).toBe("counter");
    expect(fresh.summary).toMatchObject({ total: 1, lastValue: null });
  });

  it("counts visitors over an exact range from raw events", () => {
    const store = readyStore();
    // a twice, b once and u1 (by distinctId) twice in the first hour; c in the second; a gauge and an event with no visitor.
    store.insert(
      [
        ev("view", T0 + 1),
        ev("view", T0 + 2),
        ev("click", T0 + 3),
        ev("view", T0 + 4, { distinctId: "u1" }),
        ev("click", T0 + 5, { distinctId: "u1" }),
        ev("view", T0 + HOUR + 1),
        ev("users", T0 + 6, { value: 3 }),
        ev("view", T0 + 7),
      ].map((e) => (e.name === "users" ? { ...e, type: "gauge" as const } : e)),
      T0,
      true,
      ["a", "a", "a", "h1", "h2", "c", "g", null],
    );
    const first = store.rangeUniques(T0, T0 + HOUR);
    expect(first.total).toBe(2);
    expect(Object.fromEntries(first.names.map((n) => [n.name, n.uniques]))).toEqual({ view: 2, click: 2 });
    expect(store.rangeUniques(T0, T0 + 2 * HOUR).total).toBe(3);
    expect(store.rangeUniques(T0 + 2 * HOUR, T0 + 3 * HOUR)).toEqual({ total: 0, names: [] });
  });

  it("counts visitors per property value", () => {
    const store = readyStore();
    const variant = (v: string, ok: boolean | null = null) => ({ ok, props: { variant: v } });
    // Visitor a sees A twice and converts; b sees A; c sees B and converts; d (by distinctId) sees B on two days.
    store.insert(
      [
        ev("checkout", T0 + 1, variant("A", true)),
        ev("checkout", T0 + 2, variant("A", true)),
        ev("checkout", T0 + 3, variant("A")),
        ev("checkout", T0 + 4, variant("B", true)),
        ev("checkout", T0 + 5, { ...variant("B"), distinctId: "u1" }),
        ev("checkout", T0 + DAY + 5, { ...variant("B"), distinctId: "u1" }),
        ev("checkout", T0 + 6, variant("C")),
      ],
      T0,
      true,
      ["a", "a", "b", "c", "d1", "d2", null],
    );
    const rows = store.byProp({ name: "checkout", key: "variant", from: T0, to: T0 + 2 * DAY, limit: 10 });
    expect(rows.map((r) => [r.key, r.total, r.uniques]).sort()).toEqual([
      ["A", 3, 2],
      ["B", 3, 2],
      ["C", 1, 0],
    ]);
    expect(store.rawUniquesFrom(T0 - DAY, T0 + DAY)).toBe(T0 + 1);
  });

  it("only purges raw events that were archived, when archiving", () => {
    const store = readyStore();
    store.insert([ev("a", T0 + 1), ev("a", T0 + 2), ev("a", T0 + 3)], T0, true);
    const old = store.archivable(T0 + 10, 2);
    expect(old.map((e) => [e.id, e.name, e.visitor])).toEqual([
      [1, "a", null],
      [2, "a", null],
    ]);
    const retention = { raw: 1, "5m": null, "1h": null, "1d": null };
    store.markArchived(old.map((e) => e.id));
    expect(store.getMeta("archived_id")).toBeNull();
    store.purge(retention, T0 + 2 * DAY, 100, true);
    expect(store.recent({ name: null, before: null, limit: 10 }).map((e) => e.id)).toEqual([3]);
    expect(store.archivable(T0 + 10, 10).map((e) => e.id)).toEqual([3]);
  });

  it("reports when aggregate count coverage starts in series and chart data", () => {
    const store = readyStore();
    store.insert([ev("a", T0 + 1)], T0, true);
    const q = { name: "a", from: T0, to: T0 + 2 * DAY, interval: "1d" as const, offsetMinutes: 0 };
    expect(store.series(q).countsFrom).toBeNull();
    store.purge({ raw: 1, "5m": 1, "1h": 1, "1d": 1 }, T0 + 2 * DAY, 100);
    const countsFrom = new Date(T0 + DAY).toISOString();
    expect(store.rollupCoverageFrom()).toBe(T0 + DAY);
    expect(store.series(q).countsFrom).toBe(countsFrom);
    const chart = store.chartData(
      [{ name: "a", metric: "total", where: {}, status: "all", label: null, color: null, axis: "left", groupBy: null, topN: 3 }],
      q,
      T0,
    );
    expect(chart.countsFrom).toBe(countsFrom);
  });

  it("drills into raw events by property values", () => {
    const store = readyStore();
    store.insert(
      [
        ev("checkout", T0 + 1, { props: { plan: "pro", country: "DE", beta: true } }),
        ev("checkout", T0 + 2, { ok: false, props: { plan: "pro", country: "US" } }),
        ev("checkout", T0 + 3, { props: { plan: "pro", country: "DE", seats: 3 } }),
        ev("checkout", T0 + 4, { props: { plan: "free" } }),
        ev("checkout", T0 + 5),
        ev("other", T0 + 6, { props: { plan: "pro" } }),
      ],
      T0,
      true,
    );
    const r = { name: "checkout", from: T0, to: T0 + DAY, limit: 10 };

    expect(store.propKeys(r)).toEqual([
      { key: "plan", total: 4 },
      { key: "country", total: 3 },
      { key: "beta", total: 1 },
      { key: "seats", total: 1 },
    ]);
    expect(store.propKeys({ ...r, where: [{ key: "plan", value: "free" }] })).toEqual([{ key: "plan", total: 1 }]);

    const pro = [{ key: "plan", value: "pro" }];
    expect(store.byProp({ ...r, key: "country", where: pro }).map((x) => [x.key, x.total, x.fail])).toEqual([
      ["DE", 2, 0],
      ["US", 1, 1],
    ]);
    expect(store.byProp({ ...r, key: "seats", where: [...pro, { key: "country", value: "DE" }] }).map((x) => [x.key, x.total])).toEqual([
      [3, 1],
      [null, 1],
    ]);
    // Booleans and missing values match too.
    expect(store.byProp({ ...r, key: "country", where: [{ key: "beta", value: true }] }).map((x) => x.key)).toEqual(["DE"]);
    expect(store.byProp({ ...r, key: "plan", where: [{ key: "country", value: null }] }).map((x) => [x.key, x.total])).toEqual([
      ["free", 1],
      [null, 1],
    ]);
  });

  it("refuses property and unique raw scans over the row limit before returning partial numbers", () => {
    const { store } = rawVolumeStore(RAW_SCAN_QUERY_ROWS + 1);
    const from = T0;
    const to = T0 + HOUR;
    const failure = (read: () => unknown) => {
      try {
        read();
      } catch (err) {
        return err as { code?: string; message?: string };
      }
      throw new Error("read unexpectedly succeeded");
    };
    const filtered = { name: "scan", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const };
    const failures = [
      failure(() => store.byProp({ name: "scan", key: "plan", from, to, limit: 10 })),
      failure(() => store.propKeys({ name: "scan", from, to, limit: 10 })),
      failure(() => store.countStats([filtered], from, to)),
      failure(() => store.countStatsExact([filtered], from, to, from)),
      failure(() => store.rangeUniques(from, to)),
    ];
    for (const err of failures) expect(err).toMatchObject({ code: "raw_scan_limit_exceeded" });
    expect(failures[0]!.message).toMatch(/shorter range/);

    const chart = store.chartData(
      [{ name: "scan", metric: "total", where: { plan: "pro" }, status: "all", label: null, color: null, axis: "left", groupBy: null, topN: 3 }],
      { from, to, interval: "1h", offsetMinutes: 0 },
      from,
    );
    expect(chart.series).toEqual([]);
    expect(chart.error).toMatchObject({ code: "raw_scan_limit_exceeded" });
    expect(chart.error!.message).toMatch(/shorter range/);

    // Unfiltered reads still come from rollups and are not refused because raw events are large.
    expect(() => store.countStats([{ ...filtered, where: [] }], from, to)).not.toThrow();
    expect(store.countStats([{ ...filtered, where: [] }], from, to)[0]).not.toHaveProperty("error");
  });

  it("allows a raw scan exactly at the row limit", () => {
    const { store } = rawVolumeStore(RAW_SCAN_QUERY_ROWS);
    const rows = store.byProp({ name: "scan", key: "plan", from: T0, to: T0 + HOUR, limit: 10 });
    expect(rows).toMatchObject([{ key: "pro", total: RAW_SCAN_QUERY_ROWS }]);
  });

  it("counts rows rather than weighted counter increments toward the scan limit", () => {
    const store = readyStore();
    // 100 rows totaling 100,000 jobs: far over the row limit if increments were counted instead.
    store.insert(
      Array.from({ length: 100 }, (_, i) => ev("jobs", T0 + i + 1, { type: "counter", value: 1000, props: { plan: "pro" } })),
      T0,
      true,
    );
    const filtered = { name: "jobs", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const };
    expect(store.countStats([filtered], T0, T0 + HOUR)[0]).toMatchObject({ value: 100_000 });
    expect(store.byProp({ name: "jobs", key: "plan", from: T0, to: T0 + HOUR, limit: 10 })).toMatchObject([{ key: "pro", total: 100_000 }]);
  });

  it("counts non-matching rows toward a sparse gauge's backward scan limit", () => {
    const gaugeStore = (nonMatching: number) => {
      const db = new DatabaseSync(":memory:");
      const store = new Store(memorySql(db), memoryTransaction(db));
      expect(store.initialize("hash", T0)).toBe(true);
      db.prepare(`INSERT INTO event_types (name, type) VALUES ('queue_depth', 'gauge')`).run();
      db.prepare(
        `INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
         VALUES (?, ?, 'queue_depth', NULL, NULL, 42, NULL, NULL, '{"plan":"pro"}', 1, NULL)`,
      ).run(T0, T0);
      db.prepare(
        `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
         INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
         SELECT ? + x, ?, 'queue_depth', NULL, NULL, NULL, NULL, NULL, '{"plan":"free"}', 1, NULL FROM seq`,
      ).run(nonMatching, T0, T0);
      return store;
    };
    const query = { name: "queue_depth", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "lastValue" as const };
    const from = T0 + RAW_SCAN_QUERY_ROWS + HOUR;
    expect(gaugeStore(RAW_SCAN_QUERY_ROWS - 1).countStats([query], from, from + HOUR)[0]).toMatchObject({ value: 42 });
    let caught: unknown;
    try {
      gaugeStore(RAW_SCAN_QUERY_ROWS).countStats([query], from, from + HOUR);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ code: "raw_scan_limit_exceeded" });
  });

  it("does not scan backward when a filtered gauge's first point has its own reading", () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), memoryTransaction(db));
    expect(store.initialize("hash", T0)).toBe(true);
    db.prepare(`INSERT INTO event_types (name, type) VALUES ('queue_depth', 'gauge')`).run();
    const from = T0 + RAW_SCAN_QUERY_ROWS + HOUR;
    // More non-matching rows before the range than the backward scan may walk: without the
    // first-point shortcut this read would be refused even though nothing needs the older rows.
    db.prepare(
      `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
       INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
       SELECT ? + x, ?, 'queue_depth', NULL, NULL, NULL, NULL, NULL, '{"plan":"free"}', 1, NULL FROM seq`,
    ).run(RAW_SCAN_QUERY_ROWS + 1, T0, T0);
    db.prepare(
      `INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
       VALUES (?, ?, 'queue_depth', NULL, NULL, 7, NULL, NULL, '{"plan":"pro"}', 1, NULL)`,
    ).run(from + 60_000, T0);
    const query = { name: "queue_depth", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "lastValue" as const };
    expect(store.countStats([query], from, from + HOUR)[0]).toMatchObject({ value: 7 });
  });

  it("charges a refused scan's bounded probe against the request budget", () => {
    const { store } = rawVolumeStore(RAW_SCAN_QUERY_ROWS + 1);
    const budget = rawScanBudget();
    const filtered = { name: "scan", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const };
    let caught: unknown;
    try {
      store.countStats([filtered], T0, T0 + HOUR, { scanBudget: budget });
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ code: "raw_scan_limit_exceeded" });
    expect(budget.remaining).toBe(RAW_SCAN_REQUEST_ROWS - RAW_SCAN_QUERY_ROWS - 1);
  });

  it("keeps serialized scan errors actionable when the message does not cross RPC", () => {
    expect(rawScanErrorInfo({ name: "RawScanError", code: "raw_scan_limit_exceeded" })).toMatchObject({
      code: "raw_scan_limit_exceeded",
      message: expect.stringMatching(/shorter range/),
    });
    expect(rawScanErrorInfo({ name: "RawScanError", code: "raw_scan_budget_exceeded" })).toMatchObject({
      code: "raw_scan_budget_exceeded",
      message: expect.stringMatching(/shorter range|split the request/),
    });
  });

  it("keeps other filtered stats available when one is over the row limit", () => {
    const { db, store } = rawVolumeStore(RAW_SCAN_QUERY_ROWS + 1);
    db.prepare(
      `INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
       VALUES (?, ?, 'small', NULL, NULL, NULL, NULL, 'small-v', '{"plan":"pro"}', 1, NULL)`,
    ).run(T0 + 1, T0);
    const filtered = (name: string) => ({ name, where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const });
    const reads = store.countStats([filtered("scan"), filtered("small")], T0, T0 + HOUR, { collectScanErrors: true });
    expect(reads[0]).toMatchObject({ error: { code: "raw_scan_limit_exceeded" } });
    expect(reads[0]!.error!.message).toMatch(/shorter range/);
    expect(reads[1]).toMatchObject({ value: 1 });
    expect(reads[1]).not.toHaveProperty("error");
  });

  it("shares the raw-scan budget across filtered stats in one read", () => {
    const store = readyStore();
    store.insert(
      [
        ev("scan-a", T0 + 1, { props: { plan: "pro" } }),
        ev("scan-a", T0 + 2, { props: { plan: "pro" } }),
        ev("scan-b", T0 + 3, { props: { plan: "pro" } }),
        ev("scan-b", T0 + 4, { props: { plan: "pro" } }),
        ev("plain", T0 + 5),
      ],
      T0,
      true,
    );
    const filtered = (name: string) => ({ name, where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const });
    const reads = store.countStats([filtered("scan-a"), filtered("scan-b"), filtered("missing"), { name: "plain", where: [], status: "all", metric: "total" }], T0, T0 + HOUR, {
      scanBudget: rawScanBudget(3),
      collectScanErrors: true,
    });
    expect(reads[0]).toMatchObject({ value: 2 });
    expect(reads[0]).not.toHaveProperty("error");
    expect(reads[1]).toMatchObject({ error: { code: "raw_scan_budget_exceeded" } });
    expect(reads[1]!.error!.message).toMatch(/shorter range|split the request/);
    expect(reads[2]).toMatchObject({ value: 0 });
    expect(reads[2]).not.toHaveProperty("error");
    expect(reads[3]).toMatchObject({ value: 1 });
    expect(reads[3]).not.toHaveProperty("error");
  });

  it("counts the repeated in-range scan of a filtered gauge stat against the budget", () => {
    const store = readyStore();
    store.insert(
      [
        ev("queue", T0 + 1, { type: "gauge", value: 4, props: { plan: "pro" } }),
        ev("queue", T0 + 2, { type: "gauge", value: 5, props: { plan: "pro" } }),
      ],
      T0,
      true,
    );
    const query = { name: "queue", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "lastValue" as const };
    const refused = store.countStats([query], T0, T0 + HOUR, { scanBudget: rawScanBudget(3), collectScanErrors: true })[0]!;
    expect(refused).toMatchObject({ value: null, error: { code: "raw_scan_budget_exceeded" } });
    const enough = store.countStats([query], T0, T0 + HOUR, { scanBudget: rawScanBudget(4), collectScanErrors: true })[0]!;
    expect(enough).toMatchObject({ value: 5 });
    expect(enough).not.toHaveProperty("error");
  });

  it("pages raw events and purges old ones", () => {
    const store = readyStore();
    store.insert([1, 2, 3, 4, 5].map((i) => ev("a", T0 + i, { props: { i } })), T0, true);

    const first = store.recent({ name: "a", before: null, limit: 2 });
    expect(first.map((e) => e.props?.i)).toEqual([5, 4]);
    const next = store.recent({ name: "a", before: T0 + 4, limit: 2 });
    expect(next.map((e) => e.props?.i)).toEqual([3, 2]);

    // Keep raw events one day, so at T0 + 1 day + 3 ms the first two are past it.
    const keep = { raw: 1, "5m": null, "1h": null, "1d": null };
    expect(store.purge(keep, T0 + DAY + 3, 1)).toEqual({ more: true, nextExpiry: T0 + 2 + DAY });
    expect(store.purge(keep, T0 + DAY + 3, 100)).toEqual({ more: false, nextExpiry: T0 + 3 + DAY });
    expect(store.recent({ name: null, before: null, limit: 10 })).toHaveLength(3);
    // Counts are unaffected by purging raw events.
    expect(store.names({ from: T0, to: T0 + HOUR, limit: 10 })[0]!.total).toBe(5);
    // A raw setting of 0 clears what is left.
    store.purge({ ...keep, raw: 0 }, T0 + DAY + 3, 100);
    expect(store.hasRawEvents()).toBe(false);
  });

  it("stores no raw events when keepRaw is off", () => {
    const store = readyStore();
    store.insert([ev("a", T0)], T0, false);
    expect(store.hasRawEvents()).toBe(false);
    expect(store.lastSeen()).toBe("2026-12-09T00:00:00.000Z");
  });

  it("keeps raw ids and increments, and reads ingestion order for late events", () => {
    const store = readyStore();
    const first = store.insertIdempotent([
      ev("now", T0 + 1000, { ok: true }),
      ev("users", T0 + 1000, { type: "gauge", value: 0 }),
      ev("jobs", T0 + 1000, { type: "counter", value: 738 }),
    ], T0 + 1000, true);
    if (!first.ok) throw new Error("insert failed");
    expect(first.rawIds).toHaveLength(3);
    expect(first.rawIds.every((id) => typeof id === "number")).toBe(true);

    // This older event is received in a later batch. Ingestion order is row-id order, not event-time order.
    const second = store.insertIdempotent([ev("late", T0, { value: 616 })], T0 + 2000, true);
    if (!second.ok) throw new Error("insert failed");
    const rows = store.recentReceived({ name: null, limit: 10 });
    expect(rows.map((r) => r.name)).toEqual(["late", "jobs", "users", "now"]);
    expect(rows[0]).toMatchObject({ id: second.rawIds[0], type: "counter", increment: 1, value: 616 });
    expect(rows[1]).toMatchObject({ type: "counter", increment: 738, value: 738 });
    expect(rows[2]).toMatchObject({ type: "gauge", increment: 1, value: 0 });
    expect(store.recentReceived({ name: "now", limit: 10 }).map((r) => r.name)).toEqual(["now"]);
    // The existing recent-events endpoint keeps its event-time ordering.
    expect(store.recent({ name: null, before: null, limit: 10 }).map((r) => r.name)).toEqual(["jobs", "users", "now", "late"]);

    const withoutRaw = store.insertIdempotent([ev("off", T0 + 3000)], T0 + 3000, false);
    if (!withoutRaw.ok) throw new Error("insert failed");
    expect(withoutRaw.rawIds).toEqual([null]);

    const mixed = store.insertIdempotent([ev("before_cutoff", T0), ev("after_cutoff", T0 + 10)], T0 + 4000, true, [], { raw: T0 + 5 });
    if (!mixed.ok) throw new Error("insert failed");
    expect(mixed.rawIds[0]).toBeNull();
    expect(mixed.rawIds[1]).toEqual(expect.any(Number));
  });

  it("shows a gauge's latest reading per point, carried forward until the next one", () => {
    const store = readyStore();
    const MIN = 60_000;
    const g = (ts: number, value: number) => ev("users", ts, { type: "gauge", value });
    // One reading the day before, then two in the first hour (the later one wins, sent out of order).
    store.insert([g(T0 - DAY, 90), g(T0 + 40 * MIN, 120), g(T0 + 10 * MIN, 100)], T0, false);
    store.insert([g(T0 + 2 * HOUR + 1, 130)], T0, false);
    store.insert([ev("signup", T0, { value: 5 })], T0, false);

    const s = store.series({ name: "users", from: T0, to: T0 + 4 * HOUR, interval: "1h", offsetMinutes: 0 });
    expect(s.type).toBe("gauge");
    expect(s.points.map((p) => p.lastValue)).toEqual([120, 120, 130, 130]);
    expect(s.summary).toMatchObject({ total: 3, lastValue: 130 });

    // Before any reading in range, the one before the range carries in.
    const before = store.series({ name: "users", from: T0 - HOUR, to: T0, interval: "1h", offsetMinutes: 0 });
    expect(before.points.map((p) => p.lastValue)).toEqual([90]);

    // The same 5-minute slot: a later batch with an older reading does not win.
    store.insert([g(T0 + 2 * HOUR, 125)], T0, false);
    expect(store.series({ name: "users", from: T0 + 2 * HOUR, to: T0 + 3 * HOUR, interval: "1h", offsetMinutes: 0 }).summary.lastValue).toBe(130);

    // An older reading in an earlier slot fills that point in but leaves the latest one alone.
    store.insert([g(T0 + HOUR + 1, 110)], T0, false);
    const late = store.series({ name: "users", from: T0, to: T0 + 4 * HOUR, interval: "1h", offsetMinutes: 0 });
    expect(late.points.map((p) => p.lastValue)).toEqual([120, 110, 130, 130]);
    expect(late.summary.lastValue).toBe(130);
    expect(store.names({ from: T0, to: T0 + DAY, limit: 10 }).find((n) => n.name === "users")!.lastValue).toBe(130);

    const counter = store.series({ name: "signup", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 });
    expect(counter.type).toBe("counter");
    expect(counter.summary.lastValue).toBeNull();

    const names = store.names({ from: T0, to: T0 + DAY, limit: 10 });
    expect(names.find((n) => n.name === "users")).toMatchObject({ type: "gauge", lastValue: 130 });
    expect(names.find((n) => n.name === "signup")).toMatchObject({ type: "counter", lastValue: null });
  });

  it("adds the gauge columns to a bucket made before them", () => {
    const db = new DatabaseSync(":memory:");
    const old = new Store(memorySql(db), (fn) => fn());
    // A bucket as the first release created it: no migrations applied yet.
    for (const sql of [
      `CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
      `CREATE TABLE rollups (name TEXT NOT NULL, slot INTEGER NOT NULL, total INTEGER NOT NULL, ok INTEGER NOT NULL,
        fail INTEGER NOT NULL, value_sum REAL NOT NULL, value_count INTEGER NOT NULL, PRIMARY KEY (name, slot)) WITHOUT ROWID`,
      `CREATE TABLE events (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, received_at INTEGER NOT NULL, name TEXT NOT NULL,
        ok INTEGER, reason TEXT, value REAL, distinct_id TEXT, props TEXT)`,
      `CREATE TABLE reason_rollups (name TEXT NOT NULL, slot INTEGER NOT NULL, reason TEXT NOT NULL, total INTEGER NOT NULL,
        PRIMARY KEY (name, slot, reason)) WITHOUT ROWID`,
      `INSERT INTO rollups VALUES ('a', ${T0}, 3, 0, 0, 0, 0)`,
    ]) db.exec(sql);
    expect(old.isReady()).toBe(true);
    old.insert([ev("users", T0, { type: "gauge", value: 7 })], T0, false);
    expect(old.series({ name: "users", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 }).summary.lastValue).toBe(7);
    expect(old.names({ from: T0, to: T0 + HOUR, limit: 10 }).find((n) => n.name === "a")!.total).toBe(3);
    // Opening it again applies nothing twice.
    expect(new Store(memorySql(db), (fn) => fn()).isReady()).toBe(true);
  });

  it("writes 5-minute, hourly and daily counts at once, late events included", () => {
    const store = readyStore();
    const MIN = 60_000;
    store.insert([ev("a", T0 + 10 * MIN, { ok: true, reason: "x" }), ev("a", T0 + 70 * MIN, { ok: false, reason: "x" })], T0, false);
    // An event from the day before arrives late.
    store.insert([ev("a", T0 - 2 * HOUR, { value: 4 })], T0 + 2 * HOUR, false);

    // Drop every 5-minute and hourly count: the daily counts still hold all three events.
    const daily = { raw: 0, "5m": 1, "1h": 1, "1d": null };
    store.purge(daily, T0 + 30 * DAY, 100);
    const s = store.series({ name: "a", from: T0 - DAY, to: T0 + DAY, interval: "1h", offsetMinutes: 0 });
    expect(s.resolution).toBe("1d");
    expect(s.interval).toBe("1d");
    expect(s.points.map((p) => [p.start, p.total, p.ok, p.fail, p.valueSum])).toEqual([
      ["2026-12-08T00:00:00.000Z", 1, 0, 0, 4],
      ["2026-12-09T00:00:00.000Z", 2, 1, 1, 0],
    ]);
    expect(store.reasons({ name: "a", from: T0 - DAY, to: T0 + DAY, limit: 10 })).toMatchObject([{ key: "x", total: 2 }]);
    expect(store.names({ from: T0 - DAY, to: T0 + DAY, limit: 10 })).toMatchObject([{ name: "a", total: 3 }]);
    expect(store.lastSeen()).toBe("2026-12-09T00:00:00.000Z");
  });

  it("reads the finest tier that still covers the range", () => {
    const store = readyStore();
    const MIN = 60_000;
    const now = T0 + 10 * DAY;
    store.insert([ev("a", T0 + 10 * MIN), ev("a", T0 + 20 * MIN), ev("a", now - HOUR + 5 * 60_000)], T0, false);
    store.purge({ raw: 0, "5m": 2, "1h": 30, "1d": null }, now, 100);

    // The last day is still in 5-minute counts.
    const recent = store.series({ name: "a", from: now - DAY, to: now, interval: "15m", offsetMinutes: 0 });
    expect(recent).toMatchObject({ resolution: "5m", interval: "15m" });
    expect(recent.summary.total).toBe(1);

    // Ten days back only hourly counts remain, so 15-minute points become hourly ones.
    const older = store.series({ name: "a", from: T0, to: now, interval: "15m", offsetMinutes: 0 });
    expect(older).toMatchObject({ resolution: "1h", interval: "1h" });
    expect(older.points[0]).toMatchObject({ start: "2026-12-09T00:00:00.000Z", total: 2 });
    expect(older.summary.total).toBe(3);
  });

  it("reads hourly and daily counts for long intervals, with exact edges", () => {
    const db = new DatabaseSync(":memory:");
    const inner = memorySql(db);
    const queries: string[] = [];
    const store = new Store({ exec: (q, ...b) => (queries.push(q), inner.exec(q, ...b)) }, (fn) => fn());
    store.initialize("hash", T0);
    const MIN = 60_000;
    const times: number[] = [];
    for (let at = T0 - DAY + 3 * MIN; at < T0 + 3 * DAY; at += 7 * MIN) times.push(at);
    store.insert(times.map((at) => ev("a", at, { ok: at % 2 === 0 })), T0, false);
    // On 5-minute boundaries, the finest counts kept, but not on hours or days.
    const from = T0 + 15 * 60_000;
    const to = T0 + 2 * DAY + 40 * MIN;
    const expected = (lo: number, hi: number) => times.filter((t) => t >= lo && t < hi).length;

    for (const [interval, offsetMinutes, table] of [
      ["1h", 0, "rollups_1h"],
      ["1d", 0, "rollups_1d"],
      ["1d", 480, "rollups_1h"],
    ] as const) {
      queries.length = 0;
      const s = store.series({ name: "a", from, to, interval, offsetMinutes });
      expect(queries.some((q) => q.includes(`FROM ${table} WHERE`))).toBe(true);
      expect(s.summary.total).toBe(expected(from, to));
      s.points.forEach((p, i) => {
        const next = s.points[i + 1];
        const hi = next ? Date.parse(next.start) : to;
        expect(p.total).toBe(expected(Math.max(Date.parse(p.start), from), hi));
      });
    }
    expect(store.names({ from, to, limit: 10 })).toMatchObject([{ name: "a", total: expected(from, to) }]);
    const [stat] = store.countStats([{ name: "a", where: [], status: "all", metric: "total" }], from, to);
    expect(stat!.value).toBe(expected(from, to));
  });

  it("counts comparison windows exactly across slot offsets and without overlap", () => {
    const store = readyStore();
    const MIN = 60_000;
    const slotStart = T0 + 12 * HOUR;
    const events: NormalizedEvent[] = [];
    for (let t = slotStart - 8 * DAY + 15_000; t <= slotStart + 5 * 60_000; t += MIN) events.push(ev("hit", t));
    store.insert(events, slotStart, true);
    const query = { name: "hit", where: [], status: "all" as const, metric: "total" as const };
    for (const offset of [0, 75_000, 150_000, 225_000, 290_000]) {
      const to = slotStart + offset;
      const from = to - HOUR;
      const current = store.countStatsExact([query], from, to, 0)[0]!;
      expect(current).toMatchObject({ complete: true, value: 60, samples: 60 });
      for (const mode of ["previous", "yesterday", "lastWeek", "weekAverage"] as const) {
        const windows = comparisonWindows(mode, from, to, "UTC").map((w) => {
          const counted = store.countStatsExact([query], w.from, w.to, 0)[0]!;
          return { ...w, value: counted.value, complete: counted.complete };
        });
        for (const w of windows) expect(w).toMatchObject({ complete: true, value: 60 });
        expect(
          compareStatMetric({ mode, metric: "total", direction: "higher", current: current.value, windows }),
        ).toMatchObject({ baseline: 60, difference: 0, relative: 0, incomplete: false, favorable: null });
      }
    }
    // Adjacent previous windows meeting at the boundary share no events.
    const boundary = slotStart + 2 * MIN + 17_123;
    const before = store.countStatsExact([query], boundary - 2 * HOUR, boundary - HOUR, 0)[0]!;
    const after = store.countStatsExact([query], boundary - HOUR, boundary, 0)[0]!;
    const together = store.countStatsExact([query], boundary - 2 * HOUR, boundary, 0)[0]!;
    expect(before.value).toBe(60);
    expect(after.value).toBe(60);
    expect(before.value! + after.value!).toBe(together.value);
  });

  it("marks exact windows incomplete when only a coarser tier covers their edges", () => {
    const store = readyStore();
    const MIN = 60_000;
    const oldHour = T0 + 3 * DAY;
    const events: NormalizedEvent[] = [];
    for (let t = oldHour - 2 * HOUR + 15_000; t <= oldHour + 20 * MIN; t += MIN) events.push(ev("hit", t));
    store.insert(events, T0, false);
    const query = { name: "hit", where: [], status: "all" as const, metric: "total" as const };
    const now = T0 + 10 * DAY;

    // Five-minute counts are gone: an hour-long window aligned to the hour reads the hourly tier,
    // while one offset inside the hour cannot be represented by whole hourly slots.
    store.purge({ raw: 2, "5m": 2, "1h": 400, "1d": null }, now, 1_000_000);
    const anchor = oldHour + 2 * MIN + 30_000;
    expect(store.countStatsExact([query], anchor - HOUR, anchor)[0]).toMatchObject({ complete: false });
    expect(store.countStatsExact([query], oldHour - HOUR, oldHour)[0]).toMatchObject({ complete: true, value: 60 });

    // Hourly counts are gone too: only a day-aligned day-long window can be represented exactly.
    store.purge({ raw: 2, "5m": 2, "1h": 2, "1d": null }, now, 1_000_000);
    expect(store.countStatsExact([query], anchor - DAY, anchor)[0]).toMatchObject({ complete: false });
    expect(store.countStatsExact([query], oldHour - DAY, oldHour)[0]).toMatchObject({ complete: true, value: 120 });
  });

  it("marks exact windows incomplete when raw or rollup coverage is missing", () => {
    const store = readyStore();
    const MIN = 60_000;
    const ts = T0 + 3 * DAY;
    store.insert([ev("hit", ts + 15_000, { props: { plan: "pro" } }), ev("hit", ts + MIN + 15_000, { props: { plan: "pro" } })], T0, true);
    const whereQuery = { name: "hit", where: [{ key: "plan", value: "pro" }], status: "all" as const, metric: "total" as const };
    expect(store.countStatsExact([whereQuery], ts, ts + HOUR, ts)[0]).toMatchObject({ complete: true, value: 2 });
    expect(store.countStatsExact([whereQuery], ts, ts + HOUR, ts + HOUR)[0]).toMatchObject({ complete: false });

    const query = { name: "hit", where: [], status: "all" as const, metric: "total" as const };
    expect(store.countStatsExact([query], ts, ts + HOUR, ts)[0]).toMatchObject({ complete: true, value: 2 });
    const late = T0 + 500 * DAY;
    store.purge({ raw: 0, "5m": 400, "1h": 400, "1d": 400 }, late, 1_000_000);
    expect(store.countStatsExact([query], ts, ts + HOUR, ts)[0]).toMatchObject({ complete: false });
  });

  it("aggregates each stat metric with combined ratios and null for missing data", () => {
    const store = readyStore();
    const MIN = 60_000;
    store.insert(
      [
        ev("job", T0 + MIN, { value: 738 }),
        ev("job", T0 + 2 * MIN, { value: 616 }),
        ev("mix", T0 + 1 * MIN, { ok: true, value: 2 }),
        ev("mix", T0 + 2 * MIN, { ok: true, value: 4 }),
        ev("mix", T0 + 3 * MIN, { ok: true, value: 6 }),
        ev("mix", T0 + 4 * MIN, { ok: true }),
        ev("mix", T0 + 6 * MIN, { ok: false, value: 10 }),
      ],
      T0,
      true,
    );
    const stat = (name: string, metric: "total" | "valueSum" | "valueAvg" | "lastValue" | "successRate" | "ok" | "fail", status: "all" | "ok" | "fail" = "all") => {
      const [r] = store.countStats([{ name, where: [], status, metric }], T0, T0 + HOUR);
      return r!;
    };

    // Ordinary values 738 and 616: count 2, sum 1354, average 677.
    expect(stat("job", "total")).toMatchObject({ value: 2 });
    expect(stat("job", "valueSum")).toMatchObject({ value: 1354 });
    expect(stat("job", "valueAvg")).toMatchObject({ value: 677 });

    // Ratios combine numerators and denominators across unequal sample counts.
    expect(stat("mix", "total")).toMatchObject({ value: 5 });
    expect(stat("mix", "ok")).toMatchObject({ value: 4 });
    expect(stat("mix", "fail")).toMatchObject({ value: 1 });
    expect(stat("mix", "successRate")).toMatchObject({ value: 4 / 5, trend: [1, 0, null, ...Array(9).fill(null)] });
    expect(stat("mix", "valueAvg")).toMatchObject({ value: 22 / 4, trend: [4, 10, ...Array(10).fill(null)] });
    expect(stat("mix", "valueSum")).toMatchObject({ value: 22, trend: [12, 10, ...Array(10).fill(0)] });
    expect(stat("mix", "total", "ok")).toMatchObject({ value: 4 });
    expect(stat("mix", "total", "fail")).toMatchObject({ value: 1 });

    // Empty denominators are null, distinct from zero counts and sums.
    store.insert([ev("empty", T0 + 1)], T0, true);
    expect(stat("empty", "total")).toMatchObject({ value: 1 });
    expect(stat("empty", "valueSum")).toMatchObject({ value: 0, trend: Array(12).fill(0) });
    expect(stat("empty", "valueAvg")).toMatchObject({ value: null, trend: Array(12).fill(null) });
    expect(stat("empty", "successRate")).toMatchObject({ value: null, trend: Array(12).fill(null) });
    expect(stat("empty", "ok")).toMatchObject({ value: 0 });
    expect(stat("empty", "fail")).toMatchObject({ value: 0 });
  });

  it("reads a gauge's latest stat value, including zero and filtered raw readings", () => {
    const store = readyStore();
    const MIN = 60_000;
    const g = (ts: number, value: number, props: Record<string, string> | null = null) => ev("queue", ts, { type: "gauge", value, props });
    store.insert([g(T0 + MIN, 12, { region: "us" }), g(T0 + 10 * MIN, 0, { region: "us" }), g(T0 + 9 * MIN, 5, { region: "eu" })], T0, true);
    const [last] = store.countStats([{ name: "queue", where: [], status: "all", metric: "lastValue" }], T0, T0 + HOUR);
    expect(last!.value).toBe(0);
    expect(last!.trend).toHaveLength(12);
    expect(last!.trend[0]).toBe(12);
    expect(last!.trend.slice(2).every((v) => v === 0)).toBe(true);
    // A later range carries the last reading forward.
    const [carried] = store.countStats([{ name: "queue", where: [], status: "all", metric: "lastValue" }], T0 + HOUR, T0 + 2 * HOUR);
    expect(carried!.value).toBe(0);
    expect(carried!.trend.every((v) => v === 0)).toBe(true);
    // A raw, property-filtered gauge stat uses only matching readings; an empty one is null.
    const [filtered] = store.countStats([{ name: "queue", where: [{ key: "region", value: "us" }], status: "all", metric: "lastValue" }], T0, T0 + HOUR);
    expect(filtered!.value).toBe(0);
    expect(filtered!.trend[0]).toBe(12);
    expect(filtered!.trend[2]).toBe(0);
    const [none] = store.countStats([{ name: "queue", where: [{ key: "region", value: "eu" }], status: "all", metric: "valueAvg" }], T0, T0 + HOUR);
    expect(none!.value).toBe(5);
    const [missing] = store.countStats([{ name: "queue", where: [{ key: "region", value: "nowhere" }], status: "all", metric: "lastValue" }], T0, T0 + HOUR);
    expect(missing!.value).toBeNull();
  });

  it("matches boolean and missing properties when carrying a filtered gauge reading", () => {
    const store = readyStore();
    store.insert(
      [
        ev("flagged", T0 + 1, { type: "gauge", value: 1, props: { beta: true } }),
        ev("flagged", T0 + 2, { type: "gauge", value: 2, props: { beta: false } }),
        ev("flagged", T0 + 3, { type: "gauge", value: 3, props: { beta: null } }),
        ev("flagged", T0 + 4, { type: "gauge", value: 4 }),
      ],
      T0,
      true,
    );
    const read = (value: string | number | boolean | null) =>
      store.countStats([{ name: "flagged", where: [{ key: "beta", value }], status: "all", metric: "lastValue" }], T0 + HOUR, T0 + 2 * HOUR)[0]!;
    expect(read(true).value).toBe(1);
    expect(read(false).value).toBe(2);
    expect(read(null).value).toBe(4);
  });

  it("keeps booleans, numbers and strings apart in a carried gauge reading", () => {
    const store = readyStore();
    store.insert(
      [
        ev("flagged", T0 + 1, { type: "gauge", value: 1, props: { beta: true } }),
        ev("flagged", T0 + 2, { type: "gauge", value: 2, props: { beta: 0 } }),
        ev("flagged", T0 + 3, { type: "gauge", value: 3, props: { beta: 1 } }),
        ev("flagged", T0 + 4, { type: "gauge", value: 4, props: { beta: "1" } }),
      ],
      T0,
      true,
    );
    const read = (value: string | number | boolean | null) =>
      store.countStats([{ name: "flagged", where: [{ key: "beta", value }], status: "all", metric: "lastValue" }], T0 + HOUR, T0 + 2 * HOUR)[0]!;
    // Property filters keep JSON types apart: true, 1 and "1" are three values, as are false and 0.
    expect(read(true).value).toBe(1);
    expect(read(1).value).toBe(3);
    expect(read(false).value).toBeNull();
    expect(read(0).value).toBe(2);
    expect(read("1").value).toBe(4);
  });

  it("computes filtered raw stat metrics with the same semantics", () => {
    const store = readyStore();
    const MIN = 60_000;
    store.insert(
      [
        ev("api", T0 + MIN, { ok: true, value: 738, props: { region: "us" } }),
        ev("api", T0 + 2 * MIN, { ok: false, value: 616, props: { region: "eu" } }),
        ev("api", T0 + 3 * MIN, { ok: true, props: { region: "us" } }),
      ],
      T0,
      true,
    );
    const where = [{ key: "region", value: "us" }];
    const at = (metric: "total" | "valueSum" | "valueAvg" | "lastValue" | "successRate" | "ok" | "fail") =>
      store.countStats([{ name: "api", where, status: "all", metric }], T0, T0 + HOUR)[0]!;
    expect(at("total").value).toBe(2);
    expect(at("ok").value).toBe(2);
    expect(at("fail").value).toBe(0);
    expect(at("successRate").value).toBe(1);
    expect(at("valueSum").value).toBe(738);
    expect(at("valueAvg").value).toBe(738);
    expect(at("lastValue").value).toBeNull();
  });

  it("carries a gauge reading forward from a coarser tier", () => {
    const store = readyStore();
    const g = (ts: number, value: number) => ev("users", ts, { type: "gauge", value });
    store.insert([g(T0 + 5 * 60_000, 10), g(T0 + 50 * 60_000, 12)], T0, false);
    const now = T0 + 10 * DAY;
    store.purge({ raw: 0, "5m": 1, "1h": 400, "1d": null }, now, 100);
    // The range starts after the 5-minute counts were dropped; the hourly tier answers.
    const s = store.series({ name: "users", from: T0 + 2 * DAY, to: T0 + 2 * DAY + 2 * HOUR, interval: "1h", offsetMinutes: 0 });
    expect(s.resolution).toBe("1h");
    expect(s.summary.lastValue).toBe(12);
    expect(store.names({ from: now - HOUR, to: now, limit: 10 })).toEqual([]);
  });

  it("wakes when the oldest row of a limited tier runs out", () => {
    const store = readyStore();
    store.insert([ev("a", T0 + 1)], T0, false);
    const r = store.purge({ raw: 0, "5m": 30, "1h": 400, "1d": null }, T0 + 1, 100);
    expect(r).toEqual({ more: false, nextExpiry: T0 + 5 * 60_000 + 30 * DAY });
    expect(store.purge({ raw: null, "5m": null, "1h": null, "1d": null }, T0 + 1, 100)).toEqual({ more: false, nextExpiry: null });
  });

  it("fills the hourly and daily counts from the 5-minute ones on upgrade", () => {
    const db = new DatabaseSync(":memory:");
    const MIN = 60_000;
    // A bucket from before the hourly and daily tiers: three migrations applied.
    for (const sql of [
      `CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
      `INSERT INTO meta VALUES ('schema', '3')`,
      `CREATE TABLE rollups (name TEXT NOT NULL, slot INTEGER NOT NULL, total INTEGER NOT NULL, ok INTEGER NOT NULL,
        fail INTEGER NOT NULL, value_sum REAL NOT NULL, value_count INTEGER NOT NULL, value_last REAL, value_last_ts INTEGER,
        PRIMARY KEY (name, slot)) WITHOUT ROWID`,
      `CREATE TABLE events (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, received_at INTEGER NOT NULL, name TEXT NOT NULL,
        ok INTEGER, reason TEXT, value REAL, distinct_id TEXT, props TEXT)`,
      `CREATE TABLE reason_rollups (name TEXT NOT NULL, slot INTEGER NOT NULL, reason TEXT NOT NULL, total INTEGER NOT NULL,
        PRIMARY KEY (name, slot, reason)) WITHOUT ROWID`,
      `CREATE TABLE event_types (name TEXT PRIMARY KEY, type TEXT NOT NULL) WITHOUT ROWID`,
      `INSERT INTO event_types VALUES ('users', 'gauge')`,
      // A later reading in an earlier slot can't happen; the second slot's reading is the latest.
      `INSERT INTO rollups VALUES ('users', ${T0}, 1, 0, 0, 5, 1, 5, ${T0 + MIN}), ('users', ${T0 + 30 * 60_000}, 1, 0, 0, 8, 1, 8, ${T0 + 31 * MIN})`,
      `INSERT INTO rollups VALUES ('a', ${T0}, 2, 1, 1, 0, 0, NULL, NULL), ('a', ${T0 + 2 * HOUR}, 3, 0, 0, 0, 0, NULL, NULL)`,
      `INSERT INTO reason_rollups VALUES ('a', ${T0}, 'x', 1), ('a', ${T0 + 2 * HOUR}, 'x', 2)`,
    ]) db.exec(sql);
    const store = new Store(memorySql(db), (fn) => fn());
    expect(store.isReady()).toBe(true);

    // Drop the 5-minute counts so reads must use the new tiers.
    store.purge({ raw: 0, "5m": 1, "1h": 400, "1d": null }, T0 + 5 * DAY, 100);
    const hourly = store.series({ name: "a", from: T0, to: T0 + 3 * HOUR, interval: "1h", offsetMinutes: 0 });
    expect(hourly.resolution).toBe("1h");
    expect(hourly.points.map((p) => [p.total, p.ok, p.fail])).toEqual([[2, 1, 1], [0, 0, 0], [3, 0, 0]]);
    expect(store.reasons({ name: "a", from: T0, to: T0 + DAY, limit: 10 })).toMatchObject([{ key: "x", total: 3 }]);
    const users = store.series({ name: "users", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 });
    expect(users.summary).toMatchObject({ total: 2, valueSum: 13, lastValue: 8 });

    store.purge({ raw: 0, "5m": 1, "1h": 1, "1d": null }, T0 + 5 * DAY, 100);
    expect(store.series({ name: "a", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).points).toMatchObject([
      { total: 5, ok: 1, fail: 1 },
    ]);
  });

  it("counts unique visitors once per UTC day, per name and overall", () => {
    const store = readyStore();
    const day = (ts: number) => ({ name: null, from: T0, to: ts, interval: "1d" as const, offsetMinutes: 0 });
    // Nothing counted yet: null, not 0.
    expect(store.series(day(T0 + DAY)).summary.uniques).toBeNull();
    expect(store.names({ from: T0, to: T0 + DAY, limit: 10 })).toEqual([]);

    expect(store.insert([ev("view", T0 + 1), ev("view", T0 + 2), ev("click", T0 + 3), ev("view", T0 + 4)], T0, false, ["a", "a", "a", "b"])).toBe(true);
    // A second batch: "a" again the same day, "c" new, a gauge and an event with no visitor left out.
    store.insert([ev("view", T0 + HOUR), ev("view", T0 + HOUR, { distinctId: "x" }), ev("users", T0 + 5, { type: "gauge", value: 3 }), ev("view", T0 + 6)], T0, false, ["a", "c", "d", null]);
    // The next day counts everyone again.
    store.insert([ev("view", T0 + DAY + 1)], T0 + DAY, false, ["a"]);

    const all = store.series({ ...day(T0 + 3 * DAY), interval: "1d" });
    expect(all.points.map((p) => p.uniques)).toEqual([3, 1, 0]);
    expect(all.summary.uniques).toBe(4);
    const view = store.series({ ...day(T0 + 2 * DAY), name: "view" });
    expect(view.points.map((p) => p.uniques)).toEqual([3, 1]);
    // Points that are not UTC days have no visitors; the summary still sums the days touched.
    const hourly = store.series({ name: null, from: T0, to: T0 + 2 * HOUR, interval: "1h", offsetMinutes: 0 });
    expect(hourly.points.map((p) => p.uniques)).toEqual([null, null]);
    expect(hourly.summary.uniques).toBe(3);
    expect(store.series({ ...day(T0 + 2 * DAY), offsetMinutes: 480 }).points.every((p) => p.uniques === null)).toBe(true);
    expect(store.series({ ...day(T0 + DAY), name: "users" }).summary.uniques).toBeNull();

    const names = store.names({ from: T0, to: T0 + DAY, limit: 10 });
    expect(Object.fromEntries(names.map((n) => [n.name, n.uniques]))).toEqual({ view: 3, click: 1, users: null });
    // Days before the first visitor are unknown.
    expect(store.series({ name: null, from: T0 - DAY, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).points.map((p) => p.uniques)).toEqual([null, 3]);
  });

  it("forgets who was seen after a week but keeps the daily counts", () => {
    const store = readyStore();
    store.insert([ev("view", T0 + 1)], T0, false, ["a"]);
    const salt = store.uniqueSalt(T0);
    expect(store.uniqueSalt(T0)).toBe(salt);
    const none = { raw: null, "5m": null, "1h": null, "1d": null };
    expect(store.purge(none, T0 + 1, 100).nextExpiry).toBe(T0 + 8 * DAY);
    expect(store.purge(none, T0 + 8 * DAY, 100)).toEqual({ more: false, nextExpiry: null });
    expect(store.getMeta(`uv_salt:${T0}`)).toBeNull();
    // A late event for that day counts "a" again, since who was seen is gone; the daily count stays.
    store.insert([ev("view", T0 + 2)], T0 + 8 * DAY, false, ["b"]);
    expect(store.series({ name: null, from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary.uniques).toBe(2);
    // Removing the daily counts makes those days unknown.
    store.purge({ ...none, "1d": 3 }, T0 + 9 * DAY, 100);
    expect(store.series({ name: null, from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary.uniques).toBeNull();
  });

  it("stores API keys by hash and records use at most once a minute", () => {
    const store = readyStore();
    store.createApiKey({ id: "key_1", hash: "h1", prefix: "ocr_app_abc123", label: "Dashboard", origins: ["https://example.com"], access: "read", now: T0 });
    store.createApiKey({ id: "key_2", hash: "h2", prefix: "ocr_app_def456", label: null, origins: null, access: "read", now: T0 + 1 });
    expect(store.countApiKeys()).toBe(2);

    const used = store.useApiKey("h1", T0 + 10_000);
    expect(used).toMatchObject({ id: "key_1", label: "Dashboard", origins: ["https://example.com"] });
    expect(store.useApiKey("nope", T0)).toBeNull();
    expect(store.listApiKeys().find((k) => k.id === "key_1")!.lastUsedAt).toBe("2026-12-09T00:00:10.000Z");
    store.useApiKey("h1", T0 + 30_000);
    expect(store.listApiKeys().find((k) => k.id === "key_1")!.lastUsedAt).toBe("2026-12-09T00:00:10.000Z");

    expect(store.deleteApiKey("key_1")).toBe(true);
    expect(store.deleteApiKey("key_1")).toBe(false);
    expect(store.useApiKey("h1", T0)).toBeNull();
    expect(store.countApiKeys()).toBe(1);
  });
  it("imports past events into only the tiers that still keep their time", () => {
    const store = readyStore();
    const retention = { raw: 30, "5m": 30, "1h": 400, "1d": null };
    const from = store.keptFrom(retention, T0);
    expect(from.raw).toBe(T0 - 30 * DAY);
    expect(from["1d"]).toBe(0);
    const old = T0 - 100 * DAY + HOUR;
    const older = T0 - 500 * DAY;
    store.insert([ev("signup", old, { ok: true }), ev("signup", old + 1), ev("signup", older), ev("signup", T0 - DAY)], T0, true, [], from);

    // Daily counts hold all of them; hourly ones only what is within 400 days.
    const day = store.series({ name: "signup", from: old - HOUR, to: old + 23 * HOUR, interval: "1d", offsetMinutes: 0 });
    expect(day.summary).toMatchObject({ total: 2, ok: 1 });
    const hours = store.series({ name: "signup", from: old - HOUR, to: old + 2 * HOUR, interval: "1h", offsetMinutes: 0 });
    expect(hours.points.map((p) => p.total)).toEqual([0, 2, 0]);
    expect(store.series({ name: "signup", from: older, to: older + DAY, interval: "1d", offsetMinutes: 0 }).summary.total).toBe(1);
    // A 5-minute view of an old range reads a coarser tier instead of the empty 5-minute one.
    expect(store.series({ name: "signup", from: old - HOUR, to: old + HOUR, interval: "5m", offsetMinutes: 0 }).summary.total).toBe(2);
    // Raw events are kept only within raw retention.
    expect(store.recent({ name: "signup", before: null, limit: 10 }).map((e) => e.ts)).toEqual([new Date(T0 - DAY).toISOString()]);
  });

  it("reports no raw window when raw events are off", () => {
    const store = readyStore();
    expect(store.keptFrom({ raw: 0, "5m": 30, "1h": 400, "1d": 730 }, T0)).toMatchObject({ raw: Infinity, "1d": T0 - 730 * DAY });
  });

  it("stores timing distributions across tiers and exposes count, mean and percentiles", () => {
    const store = readyStore();
    const MIN = 60_000;
    // Sorted samples: 0, 1, 350, 350, 1000 -> nearest ranks: P50=350 (bin 300), P95/P99=1000.
    store.insert(
      [
        timingEv("request_duration", T0 + 1_000, 0, { ok: true, distinctId: "u1" }),
        timingEv("request_duration", T0 + 2_000, 1),
        timingEv("request_duration", T0 + 3_000, 350),
        timingEv("request_duration", T0 + 4_000, 350, { ok: false }),
        timingEv("request_duration", T0 + 5_000, 1000),
      ],
      T0,
      true,
    );
    const series = store.series({ name: "request_duration", from: T0, to: T0 + 10 * MIN, interval: "5m", offsetMinutes: 0 });
    expect(series.type).toBe("timing");
    expect(series.points).toHaveLength(2);
    expect(series.points[0]).toMatchObject({
      total: 5,
      ok: 1,
      fail: 1,
      valueCount: 5,
      valueSum: 1701,
      valueAvg: 340.2,
      timing: {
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
        bins: {
          [String(binOf(0))]: 1,
          [String(binOf(1))]: 1,
          [String(binOf(350))]: 2,
          [String(binOf(1000))]: 1,
        },
      },
    });
    expect(series.points[1]).toMatchObject({
      total: 0,
      timing: { count: 0, sum: 0, mean: null, p50: null, p95: null, p99: null, approximate: false, incompatible: false, bins: {} },
    });
    expect(series.summary).toMatchObject({
      total: 5,
      timing: { count: 5, sum: 1701, mean: 340.2, p50: 300, p95: 1000, p99: 1000, approximate: true },
    });

    const names = store.names({ from: T0, to: T0 + HOUR, limit: 10 });
    expect(names.find((n) => n.name === "request_duration")).toMatchObject({
      type: "timing",
      total: 5,
      timing: { count: 5, sum: 1701, mean: 340.2, p50: 300, p95: 1000, p99: 1000, approximate: true },
    });
    // Other series retain counter semantics and timing is null.
    store.insert([ev("export_run", T0 + 6 * MIN, { value: 100 })], T0, true);
    const counter = store.series({ name: "export_run", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 });
    expect(counter).toMatchObject({ type: "counter", summary: { total: 1, valueSum: 100, valueAvg: 100, timing: null } });
    expect(counter.points[0]!.timing).toBeNull();
    expect(store.names({ from: T0, to: T0 + HOUR, limit: 10 }).find((n) => n.name === "export_run")!.timing).toBeNull();
  });

  it("handles zero, exact boundaries, overflow, late inserts and coarser tiers for timings", () => {
    const store = readyStore();
    store.insert(
      [
        timingEv("lat", T0 + 1, 0),
        timingEv("lat", T0 + 2, 1),
        timingEv("lat", T0 + 3, 1.25),
        timingEv("lat", T0 + 4, 1.5),
        timingEv("lat", T0 + 5, 3_600_000),
        timingEv("lat", T0 + 6, 9_000_000),
      ],
      T0,
      false,
    );
    const s = store.series({ name: "lat", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 });
    const timing = s.summary.timing!;
    expect(timing.count).toBe(6);
    expect(timing.sum).toBe(3.75 + 3_600_000 + 9_000_000);
    expect(timing.mean).toBeCloseTo((3.75 + 3_600_000 + 9_000_000) / 6, 9);
    // Sorted ranks: 3rd is exact edge 1.25; 95th and 99th fall in overflow and report its lower edge.
    expect(timing.p50).toBe(1.25);
    expect(timing.p95).toBe(3_600_000);
    expect(timing.p99).toBe(3_600_000);
    expect(timing.bins[String(binOf(0))]).toBe(1);
    expect(timing.bins["67"]).toBe(2);

    // Late insert joins the existing bins and summary exactly.
    store.insert([timingEv("late", T0 + 20 * 60_000, 1000)], T0, false);
    store.insert([timingEv("late", T0 + 10 * 60_000, 350)], T0, false);
    store.insert([timingEv("late", T0 + 15 * 60_000, 300)], T0, false);
    const late = store.series({ name: "late", from: T0, to: T0 + HOUR, interval: "5m", offsetMinutes: 0 });
    expect(late.summary.timing).toMatchObject({
      count: 3,
      sum: 1650,
      mean: 550,
      p50: 300,
      p95: 1000,
      p99: 1000,
      approximate: true,
    });
    expect(late.points[0]!.timing).toMatchObject({ count: 0, p50: null });
    const combined = late.points.reduce((n, p) => n + (p.timing?.count ?? 0), 0);
    expect(combined).toBe(3);

    // All rollup tiers store the same combined bins; reading after finer tiers purge matches.
    const five = store.series({ name: "lat", from: T0, to: T0 + DAY, interval: "5m", offsetMinutes: 0 }).summary.timing!;
    const hourly = store.series({ name: "lat", from: T0, to: T0 + DAY, interval: "1h", offsetMinutes: 0 }).summary.timing!;
    const daily = store.series({ name: "lat", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 });
    const dailyTiming = daily.summary.timing!;
    expect(hourly).toEqual(five);
    expect(dailyTiming).toEqual(five);
    expect(daily.type).toBe("timing");
    store.insert([timingEv("late", T0 + 2 * DAY, 7)], T0, false);
    const now = T0 + 2 * DAY;
    store.purge({ raw: 1, "5m": 1, "1h": 1, "1d": null }, now, 100);
    const old = store.series({ name: "late", from: T0, to: T0 + HOUR, interval: "5m", offsetMinutes: 0 });
    expect(old.resolution).toBe("1d");
    expect(old.interval).toBe("1d");
    expect(old.summary.timing).toMatchObject({ count: 3, sum: 1650, mean: 550, p50: 300, p95: 1000, p99: 1000 });
  });

  it("rejects accidental event type conflicts and leaves usage accounting unchanged for timings", () => {
    const store = readyStore();
    store.insert([timingEv("lat", T0 + 1, 10), timingEv("lat", T0 + 2, 20)], T0, false);
    expect(store.typeOf("lat")).toBe("timing");
    expect(store.usage("2026-12")).toBe(2);
    expect(store.usageDays("2026-12").days).toEqual([{ day: "2026-12-09", events: 2 }]);

    expect(store.typeConflicts([ev("lat", T0 + 3)])).toMatchObject([
      { index: 0, message: expect.stringContaining("already a timing") },
    ]);
    expect(store.typeConflicts([ev("lat", T0 + 3, { type: "gauge", value: 1 })])).toMatchObject([{ index: 0 }]);
    expect(
      store.typeConflicts([
        timingEv("lat", T0 + 3, 30, { histogram: "v2" as unknown as "v1" }),
      ]),
    ).toMatchObject([{ index: 0, message: expect.stringContaining("only v1 in ms") }]);
    expect(() => store.insert([ev("lat", T0 + 3)], T0, false)).toThrow(TypeConflictError);
    expect(store.usage("2026-12")).toBe(2);
    expect(store.series({ name: "lat", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 }).summary.timing!.count).toBe(2);

    const counter = readyStore();
    counter.insert([ev("plain", T0 + 1, { value: 5 })], T0, false);
    expect(counter.typeConflicts([timingEv("plain", T0 + 2, 3)])).toMatchObject([{ index: 0, message: expect.stringContaining("already a counter") }]);
    expect(() => counter.insert([timingEv("plain", T0 + 2, 3)], T0, false)).toThrow(TypeConflictError);
    expect(counter.series({ name: "plain", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 })).toMatchObject({
      type: "counter",
      summary: { total: 1, valueSum: 5, valueAvg: 5, timing: null },
    });

    const gauge = readyStore();
    gauge.insert([ev("users", T0 + 1, { type: "gauge", value: 7 })], T0, false);
    expect(gauge.typeConflicts([timingEv("users", T0 + 2, 3)])).toMatchObject([{ index: 0, message: expect.stringContaining("already a gauge") }]);
    expect(() => gauge.insert([timingEv("users", T0 + 2, 3)], T0, false)).toThrow(TypeConflictError);
    expect(gauge.typeConflicts([ev("users", T0 + 2, { type: "gauge", value: 8 })])).toEqual([]);

    const batch = readyStore();
    expect(() => batch.insert([timingEv("mix", T0 + 1, 1), ev("mix", T0 + 2)], T0, false)).toThrow(TypeConflictError);
    expect(batch.usage("2026-12")).toBe(0);
    expect(batch.names({ from: T0, to: T0 + DAY, limit: 10 })).toEqual([]);
  });

  it("keeps existing stored series readable when timing tables migrate, and withholds incompatible bins", () => {
    const db = new DatabaseSync(":memory:");
    const transaction = <T>(fn: () => T): T => fn();
    const old = new Store(memorySql(db), transaction);
    expect(old.initialize("hash", T0, GEN_A)).toBe(true);
    const schema = Number(old.getMeta("schema"));
    // Make it look like a bucket from before timing support: no timing tables, older schema count.
    db.exec(`DROP TABLE timing_meta`);
    db.exec(`DROP TABLE timing_rollups`);
    db.exec(`DROP TABLE timing_rollups_1h`);
    db.exec(`DROP TABLE timing_rollups_1d`);
    db.exec(`ALTER TABLE events DROP COLUMN web`);
    db.exec(`DROP INDEX idempotency_keys_name; ALTER TABLE idempotency_keys DROP COLUMN name`);
    db.exec(`UPDATE meta SET v = '${schema - 16}' WHERE k = 'schema'`);
    db.exec(`INSERT INTO rollups (name, slot, total, ok, fail, value_sum, value_count) VALUES ('old', ${T0}, 2, 1, 1, 30, 2)`);
    db.exec(`INSERT INTO event_types (name, type) VALUES ('users', 'gauge')`);
    const upgraded = new Store(memorySql(db), transaction);
    expect(upgraded.isReady()).toBe(true);
    expect(upgraded.series({ name: "old", from: T0, to: T0 + HOUR, interval: "5m", offsetMinutes: 0 }).summary).toMatchObject({
      total: 2,
      valueSum: 30,
      valueAvg: 15,
      timing: null,
    });
    expect(upgraded.typeOf("users")).toBe("gauge");
    upgraded.insert([timingEv("lat", T0 + 10, 350)], T0, false);
    expect(upgraded.series({ name: "lat", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 }).summary.timing).toMatchObject({
      count: 1,
      sum: 350,
      mean: 350,
      p50: 300,
      approximate: true,
      incompatible: false,
    });

    // A stored timing with an unknown version/unit stays readable but withholds percentiles.
    const badDb = new DatabaseSync(":memory:");
    const badStore = new Store(memorySql(badDb), memoryTransaction(badDb));
    expect(badStore.initialize("hash", T0)).toBe(true);
    badStore.insert([timingEv("lat", T0 + 1, 350)], T0, false);
    badDb.prepare(`UPDATE timing_meta SET histogram = 'v2' WHERE name = 'lat'`).run();
    const bad = badStore.series({ name: "lat", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 });
    expect(bad.type).toBe("timing");
    expect(bad.summary.timing).toMatchObject({
      count: 1,
      sum: 350,
      mean: 350,
      p50: null,
      p95: null,
      p99: null,
      approximate: false,
      incompatible: true,
      bins: {},
    });
    expect(badStore.typeConflicts([timingEv("lat", T0 + 2, 10)])).toMatchObject([
      { index: 0, message: expect.stringContaining("histogram v1 in ms") },
    ]);
  });

  it("keeps timing percentiles when raw retention removes samples for property filtering", () => {
    const store = readyStore();
    store.insert([timingEv("fetch", T0 + 1, 350, { props: { route: "/home" } })], T0, true);
    expect(store.byProp({ name: "fetch", key: "route", from: T0, to: T0 + HOUR, limit: 10 })).toMatchObject([
      { key: "/home", total: 1 },
    ]);
    // Raw expires after one day; rollups stay forever.
    store.purge({ raw: 1, "5m": null, "1h": null, "1d": null }, T0 + 2 * DAY, 100);
    expect(store.byProp({ name: "fetch", key: "route", from: T0, to: T0 + HOUR, limit: 10 })).toEqual([]);
    expect(store.series({ name: "fetch", from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 }).summary.timing).toMatchObject({
      count: 1,
      sum: 350,
      p50: 300,
      approximate: true,
    });
  });

  it("counts inserted events in usage atomically, even with no raw events", () => {
    const store = readyStore();
    const failUsage = vi.spyOn(store, "addUsage").mockImplementation(() => {
      throw new Error("usage write failed");
    });
    expect(() => store.insert([ev("signup", T0, { ok: true })], T0, false)).toThrow("usage write failed");
    // The failed usage write rolls the event's rollup back with it.
    expect(store.series({ name: "signup", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary.total).toBe(0);
    failUsage.mockRestore();

    store.insert([ev("signup", T0, { ok: true }), ev("signup", T0 + 1)], T0, false);
    expect(store.usage(usageMonth(T0))).toBe(2);
  });

  it("freezes every monthly usage total for deletion, without needing raw events", () => {
    const store = readyStore();
    expect(usageMonth(Date.UTC(2026, 11, 31, 23, 59, 59, 999))).toBe("2026-12");
    expect(usageMonth(Date.UTC(2027, 0, 1))).toBe("2027-01");
    // Three UTC months of accounting, with no raw events at all.
    store.addUsage("2026-11", 5, Date.UTC(2026, 10, 3));
    store.addUsage("2026-12", 11, Date.UTC(2026, 11, 31, 23, 59));
    store.addUsage("2027-01", 7, Date.UTC(2027, 0, 1));

    // The daily rows behind those totals travel with them, so the owner keeps the day breakdown.
    const daily = {
      since: store.usageDailySince(),
      days: [
        { day: "2026-11-03", events: 5 },
        { day: "2026-12-31", events: 11 },
        { day: "2027-01-01", events: 7 },
      ],
    };
    const prepared = { usage: { "2026-11": 5, "2026-12": 11, "2027-01": 7 }, daily };
    expect(store.prepareDeletion("del_1")).toEqual(prepared);
    expect(store.isDeleting()).toBe(true);
    // A retry with the same deletion id returns the frozen snapshot, even if the table changes underneath it.
    store.addUsage("2027-01", 100);
    expect(store.prepareDeletion("del_1")).toEqual(prepared);
    expect(store.prepareDeletion("del_2")).toBe("conflict");
  });
});

describe("Store usage", () => {
  it("counts received events by UTC month and day separately from event time", () => {
    const store = readyStore();
    const MIN = 60_000;
    // 23:59 UTC on Dec 9 and 00:00 UTC on Dec 10 are different UTC days despite being a minute apart.
    store.addUsage("2026-12", 3, T0 + 23 * 60 * MIN + 59 * MIN);
    store.addUsage("2026-12", 2, T0 + DAY);
    store.addUsage("2026-12", 0, T0 + DAY + 1);
    store.addUsage("2026-12", 1, Date.UTC(2026, 11, 31, 23, 59, 59));
    store.addUsage("2027-01", 4, Date.UTC(2027, 0, 1, 0, 0, 0));
    expect(store.usage("2026-12")).toBe(6);
    expect(store.usageDays("2026-12")).toEqual({
      since: T0,
      days: [
        { day: "2026-12-09", events: 3 },
        { day: "2026-12-10", events: 2 },
        { day: "2026-12-31", events: 1 },
      ],
    });
    expect(store.usageDays("2027-01").days).toEqual([{ day: "2027-01-01", events: 4 }]);
    expect(store.usageDays("2026-11")).toEqual({ since: T0, days: [] });
  });

  it("starts daily detail on upgrade while keeping earlier monthly totals", () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), (fn) => fn());
    expect(store.initialize("hash", T0)).toBe(true);
    // Make it look like a bucket from before daily usage: no table, no start time, and behind by
    // that migration and the ones after it.
    const schema = Number(store.getMeta("schema"));
    db.exec(`DROP TABLE usage_daily`);
    db.exec(`DELETE FROM meta WHERE k = 'usage_daily_since'`);
    db.exec(`ALTER TABLE events DROP COLUMN web`);
    db.exec(`INSERT INTO usage (month, events) VALUES ('2001-01', 7)`);
    db.exec(`DROP INDEX idempotency_keys_name; ALTER TABLE idempotency_keys DROP COLUMN name`);
    db.exec(`UPDATE meta SET v = '${schema - 24}' WHERE k = 'schema'`);
    db.exec(`ALTER TABLE stats DROP COLUMN metric`);
    db.exec(`ALTER TABLE events DROP COLUMN increment`);

    const before = Date.now();
    const upgraded = new Store(memorySql(db), (fn) => fn());
    expect(upgraded.isReady()).toBe(true);
    expect(upgraded.usage("2001-01")).toBe(7);
    const since = upgraded.usageDailySince();
    expect(since).not.toBeNull();
    expect(since!).toBeGreaterThanOrEqual(before);
    expect(since!).toBeLessThanOrEqual(Date.now());
    // The legacy month has a total but no daily rows: null days, not zeroes.
    expect(upgraded.usageDays("2001-01").days).toEqual([]);
  });

  it("keeps monthly and daily usage when retention purges data", () => {
    const store = readyStore();
    // Inserting counts usage on the receipt day.
    store.insert([ev("a", T0 + 1), ev("b", T0 + 2)], T0, true);
    store.purge({ raw: 0, "5m": 1, "1h": 1, "1d": 1 }, T0 + 30 * DAY, 100);
    expect(store.usage("2026-12")).toBe(2);
    expect(store.usageDays("2026-12").days).toEqual([{ day: "2026-12-09", events: 2 }]);
  });
});

describe("Store freshness monitoring", () => {
  it("turns stale at expectedInterval plus grace and recovers on the next sample", () => {
    vi.useFakeTimers();
    try {
      const store = readyStore();
      const noon = Date.UTC(2026, 11, 9, 12, 0, 0);
      vi.setSystemTime(noon);
      store.insert([ev("pool_size", noon, { type: "gauge", value: 7, expectedIntervalMs: 300_000, graceMs: 60_000 })], noon, true);
      const range = { from: noon - HOUR, to: noon + 2 * HOUR, limit: 10 };

      let row = store.names(range).find((n) => n.name === "pool_size")!;
      expect(row).toMatchObject({
        type: "gauge",
        lastValue: 7,
        lastSeenAt: new Date(noon).toISOString(),
        staleAt: new Date(noon + 360_000).toISOString(),
        state: "fresh",
        expectedIntervalMs: 300_000,
        graceMs: 60_000,
      });
      store.series({ name: "pool_size", from: range.from, to: range.to, interval: "1h", offsetMinutes: 0 });
      expect(store.monitoring("pool_size")!.lastSeenAt).toBe(new Date(noon).toISOString());

      vi.setSystemTime(noon + 359_000);
      expect(store.names(range).find((n) => n.name === "pool_size")!.state).toBe("fresh");
      vi.setSystemTime(noon + 360_000);
      row = store.names(range).find((n) => n.name === "pool_size")!;
      expect(row.state).toBe("stale");
      expect(row.lastValue).toBe(7);
      expect(store.series({ name: "pool_size", from: range.from, to: range.to, interval: "1h", offsetMinutes: 0 })).toMatchObject({
        state: "stale",
        lastSeenAt: new Date(noon).toISOString(),
        staleAt: new Date(noon + 360_000).toISOString(),
      });

      store.insert([ev("pool_size", noon - 10 * 60_000, { type: "gauge", value: 99 })], noon + 360_000, true);
      row = store.names(range).find((n) => n.name === "pool_size")!;
      expect(row.lastSeenAt).toBe(new Date(noon).toISOString());
      expect(row.state).toBe("stale");

      store.insert([ev("pool_size", noon + 360_000, { type: "gauge", value: 0 })], noon + 360_000, true);
      row = store.names(range).find((n) => n.name === "pool_size")!;
      expect(row).toMatchObject({ lastValue: 0, state: "fresh", lastSeenAt: new Date(noon + 360_000).toISOString() });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not change the observed time when a read fails", () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), (fn) => fn());
    store.initialize("hash", T0);
    const noon = Date.UTC(2026, 11, 9, 12, 0, 0);
    store.insert([ev("pool_size", noon, { type: "gauge", value: 0, expectedIntervalMs: 300_000, graceMs: 0 })], noon, true);
    db.exec(`DROP TABLE rollups`);
    expect(() => store.names({ from: noon - HOUR, to: noon + HOUR, limit: 10 })).toThrow();
    expect((db.prepare(`SELECT last_seen_at AS ts FROM event_monitoring WHERE name = 'pool_size'`).get() as { ts: number }).ts).toBe(noon);
  });

  it("keeps last observed time after raw events and rollups expire", () => {
    vi.useFakeTimers();
    try {
      const store = readyStore();
      const noon = Date.UTC(2026, 11, 9, 12, 0, 0);
      vi.setSystemTime(noon);
      store.insert([ev("pool_size", noon, { type: "gauge", value: 7, expectedIntervalMs: 300_000, graceMs: 0 })], noon, true);
      vi.setSystemTime(noon + 3 * 86_400_000);
      store.purge({ raw: 0, "5m": 1, "1h": 1, "1d": 1 }, noon + 3 * 86_400_000, 100);
      const row = store.names({ from: noon + 3 * 86_400_000 - HOUR, to: noon + 3 * 86_400_000 + HOUR, limit: 10 }).find((n) => n.name === "pool_size")!;
      expect(row).toMatchObject({ total: 0, lastValue: null, lastSeenAt: new Date(noon).toISOString(), state: "stale" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps exact observed times across reloads independently in each bucket", () => {
    vi.useFakeTimers();
    try {
      const db = new DatabaseSync(":memory:");
      const tx = <T,>(fn: () => T): T => fn();
      const store = new Store(memorySql(db), tx);
      store.initialize("hash", T0);
      store.useIngestKey("hash", T0);
      const noon = Date.UTC(2026, 11, 9, 12, 0, 0);
      vi.setSystemTime(noon);
      store.insert([ev("pool_size", noon + 37_123, { type: "gauge", value: 3 })], noon + 37_123, true);
      store.setMonitoring("pool_size", { expectedIntervalMs: 300_000, graceMs: 0 });
      vi.setSystemTime(noon + 400_000);

      const reopened = new Store(memorySql(db), tx);
      expect(reopened.isReady()).toBe(true);
      const row = reopened.names({ from: noon - HOUR, to: noon + HOUR, limit: 10 })[0]!;
      expect(row).toMatchObject({ lastSeenAt: new Date(noon + 37_123).toISOString(), state: "stale" });

      const other = readyStore();
      other.insert([ev("pool_size", noon + 37_123, { type: "gauge", value: 3 })], noon + 37_123, true);
      expect(other.names({ from: noon - HOUR, to: noon + HOUR, limit: 10 })[0]!.state).toBe("unmonitored");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports never_seen and stays disabled after a monitor is cleared", () => {
    vi.useFakeTimers();
    try {
      const store = readyStore();
      const noon = Date.UTC(2026, 11, 9, 12, 0, 0);
      vi.setSystemTime(noon);
      store.setMonitoring("missing_pool", { expectedIntervalMs: 300_000, graceMs: 60_000, type: "gauge" });
      const range = { from: noon - HOUR, to: noon + HOUR, limit: 10 };
      const missing = store.names(range).find((n) => n.name === "missing_pool")!;
      expect(missing).toMatchObject({ type: "gauge", total: 0, lastValue: null, lastSeenAt: null, staleAt: null, state: "never_seen" });
      store.setMonitoring("missing_pool", { expectedIntervalMs: 300_000, graceMs: 60_000, type: "counter" });
      expect(store.monitoring("missing_pool")!.type).toBe("counter");
      store.setMonitoring("missing_pool", { expectedIntervalMs: 300_000, graceMs: 60_000, type: "gauge" });
      expect(store.series({ name: "missing_pool", from: noon - HOUR, to: noon + HOUR, interval: "1h", offsetMinutes: 0 }).type).toBe("gauge");

      expect(store.clearMonitoring("missing_pool")).toBe(true);
      expect(store.names(range).some((n) => n.name === "missing_pool")).toBe(false);
      store.insert([ev("missing_pool", noon, { type: "gauge", value: 1, expectedIntervalMs: 300_000, graceMs: 0 })], noon, true);
      expect(store.names(range).find((n) => n.name === "missing_pool")!.state).toBe("unmonitored");
    } finally {
      vi.useRealTimers();
    }
  });

  it("seeds last observed times for buckets created before monitoring", () => {
    const db = new DatabaseSync(":memory:");
    const tx = <T,>(fn: () => T): T => fn();
    const store = new Store(memorySql(db), tx);
    store.initialize("hash", T0);
    store.useIngestKey("hash", T0);
    store.insert(
      [ev("jobs", T0 + 61_000), ev("old_jobs", T0 + 6 * 60_000), ev("pool_size", T0 + 62_000, { type: "gauge", value: 2 })],
      T0 + 62_000,
      true,
    );

    const schema = Number(store.getMeta("schema"));
    db.exec(`DELETE FROM events WHERE name = 'old_jobs'`);
    db.exec(`DROP TABLE event_monitoring`);
    db.exec(`UPDATE meta SET v = '${schema - 5}' WHERE k = 'schema'`);
    const upgraded = new Store(memorySql(db), tx);
    expect(upgraded.isReady()).toBe(true);
    expect(upgraded.monitoring("jobs")!.lastSeenAt).toBe(new Date(T0 + 61_000).toISOString());
    expect(upgraded.monitoring("old_jobs")!.lastSeenAt).toBe(new Date(T0 + 5 * 60_000).toISOString());
    expect(upgraded.monitoring("pool_size")!.lastSeenAt).toBe(new Date(T0 + 62_000).toISOString());
  });
});
describe("Store web dimensions", () => {
  it("stores normalized web context separately from user props, in raw events and archives", () => {
    const store = readyStore();
    const parsed = parseBatch(
      {
        name: "$pv",
        ip: "203.0.113.7",
        props: { host: "user-value", source: "user-value" },
        web: {
          url: "https://Shop.Example/Pricing/Plan?utm_source=newsletter&utm_medium=email&secret=drop#frag",
          referrer: "https://News.Example/?click=drop",
          language: "en-CA",
          viewportWidth: 800,
        },
      },
      T0,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    store.insert(parsed.events, T0, true, ["v1"]);

    const recent = store.recent({ name: "$pv", before: null, limit: 10 });
    expect(recent).toHaveLength(1);
    expect(recent[0]!.web).toEqual({
      host: "shop.example",
      path: "/Pricing/Plan",
      route: "/Pricing/Plan",
      referrerHost: "news.example",
      source: "newsletter",
      channel: "email",
      utmSource: "newsletter",
      utmMedium: "email",
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
      language: "en-CA",
      viewport: "md",
      browser: null,
      os: null,
      device: null,
      bot: null,
      country: null,
      region: null,
      city: null,
      browserVersion: null,
      osVersion: null,
    });
    expect(recent[0]!.props).toEqual({ host: "user-value", source: "user-value" });
    expect(JSON.stringify(recent)).not.toMatch(/secret|frag|click=drop|Shop\.Example|News\.Example/);

    const archived = store.archivable(T0 + DAY, 10);
    expect(archived[0]!.web).toEqual(recent[0]!.web);
    // Events without web context, and rows from before the column existed, read as null.
    store.insert([ev("signup", T0 + 1)], T0, true);
    expect(store.recent({ name: "signup", before: null, limit: 1 })[0]!.web).toBeNull();
  });

  it("counts one page view per $pv even when it carries a value", () => {
    const store = readyStore();
    const parsed = parseBatch({ name: "$pv", ip: "203.0.113.7", type: "counter", value: 9, web: { url: "https://shop.example/" } }, T0);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    store.insert(parsed.events, T0, true, ["v1"]);
    const series = store.series({ name: "$pv", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 });
    expect(series.summary).toMatchObject({ total: 1, valueSum: 9 });
  });

  it("adds the web column on upgrade with existing raw events reading web null", () => {
    const db = new DatabaseSync(":memory:");
    const transaction = <T>(fn: () => T): T => fn();
    const store = new Store(memorySql(db), transaction);
    expect(store.initialize("hash", T0)).toBe(true);
    store.insert([ev("old", T0 + 1, { props: { plan: "pro" } })], T0, true);
    const schema = Number(store.getMeta("schema"));
    db.exec(`ALTER TABLE events DROP COLUMN web`);
    db.exec(`DROP INDEX idempotency_keys_name; ALTER TABLE idempotency_keys DROP COLUMN name`);
    db.exec(`UPDATE meta SET v = '${schema - 9}' WHERE k = 'schema'`);

    const upgraded = new Store(memorySql(db), transaction);
    expect(upgraded.isReady()).toBe(true);
    const recent = upgraded.recent({ name: "old", before: null, limit: 1 });
    expect(recent[0]).toMatchObject({ name: "old", props: { plan: "pro" }, web: null });
  });
});
describe("Store idempotency", () => {
  const charge = (extra: Partial<NormalizedEvent> = {}) =>
    ev("charge", T0, { value: 618, idempotencyKey: "charge-1", ...extra });

  it("collapses identical retries within and across batches and avoids duplicate side effects", () => {
    const store = readyStore();
    const first = store.insertIdempotent([charge(), charge({ ts: T0 })], T0, true, [], {}, { generation: GEN_A });
    expect(first).toEqual({ ok: true, counted: false, accepted: 1, duplicates: 1, stored: [0], rawIds: [1, null] });

    const replay = store.insertIdempotent([charge()], T0 + 60_000, true, [], {}, { generation: GEN_A });
    expect(replay).toEqual({ ok: true, counted: false, accepted: 0, duplicates: 1, stored: [], rawIds: [null] });

    const s = store.series({ name: "charge", from: T0, to: T0 + 2 * DAY, interval: "1d", offsetMinutes: 0 });
    expect(s.summary).toMatchObject({ total: 1, valueSum: 618, valueCount: 1 });
    expect(store.recent({ name: "charge", before: null, limit: 10 })).toHaveLength(1);
    expect(store.usage(usageMonth(T0))).toBe(1);
    expect(store.usageDays(usageMonth(T0)).days).toEqual([{ day: "2026-12-09", events: 1 }]);
  });

  it("normalizes before comparing and ignores server-assigned timestamps", async () => {
    const store = readyStore();
    let r = store.insertIdempotent(
      [ev("export", T0, { ok: false, reason: "timeout", props: { plan: "pro", seats: 2 }, idempotencyKey: "k1" })],
      T0,
      true,
      [],
      {},
      { generation: GEN_A },
    );
    expect(r).toMatchObject({ ok: true, accepted: 1, duplicates: 0 });
    // The same content with property keys in another order is a duplicate.
    r = store.insertIdempotent(
      [ev("export", T0, { ok: false, reason: "timeout", props: { seats: 2, plan: "pro" }, idempotencyKey: "k1" })],
      T0 + 1,
      true,
      [],
      {},
      { generation: GEN_A },
    );
    expect(r).toMatchObject({ ok: true, accepted: 0, duplicates: 1 });

    // Events without an explicit ts differ only in the server timestamp, which is ignored.
    r = store.insertIdempotent(
      [ev("view", T0, { idempotencyKey: "server-time", serverTs: true })],
      T0,
      false,
      [],
      {},
      { generation: GEN_A },
    );
    expect(r).toMatchObject({ ok: true, accepted: 1, duplicates: 0 });
    r = store.insertIdempotent(
      [ev("view", T0 + HOUR, { idempotencyKey: "server-time", serverTs: true })],
      T0 + 1,
      false,
      [],
      {},
      { generation: GEN_A },
    );
    expect(r).toMatchObject({ ok: true, accepted: 0, duplicates: 1 });

    // Use the same digest as the Worker before crossing the storage boundary.
    const {eventFingerprints}=await import("../src/validate");
    const submitView=async (ip:string)=>{
      const events=[ev("$pv",T0,{idempotencyKey:"pv-ip",idempotencyIp:ip})];
      return store.insertIdempotent(events,T0,false,[],{},{
        generation:GEN_A, fingerprints:await eventFingerprints(events)
      });
    };
    expect(await submitView("203.0.113.7")).toMatchObject({ok:true,accepted:1});
    expect(await submitView("203.0.113.8")).toMatchObject({ok:false});
  });

  it("stores current and rollback fingerprints for a browser acceptance", async () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), memoryTransaction(db));
    expect(store.initialize("hash", T0, GEN_A)).toBe(true);
    const parsed = parseBatch(
      { name: "$pv", idempotencyKey: "browser-accept", web: { url: "https://shop.example/pricing" } },
      T0,
      "live",
      {
        browser: true,
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        country: "DE",
        region: "BE",
      },
    );
    if (!parsed.ok) throw new Error("page view rejected");
    const fingerprints = await eventFingerprints(parsed.events);
    expect(fingerprints[0]).toEqual({
      current: "47ab13f05e953fe4b326d96ccd2590d76cc07a6cc5d986d1b73ae1b686746676",
      legacy: "7ddf7120577e256f44875fc75de2a8a0acc4171a80ebe369d46afc49273bf73b",
    });
    expect(
      await store.insertIdempotent(parsed.events, T0, true, [], {}, { generation: GEN_A, fingerprints }),
    ).toMatchObject({ ok: true, accepted: 1, duplicates: 0 });
    expect(db.prepare(`SELECT fingerprint, fingerprint_v2, fingerprint_v2_legacy FROM idempotency_keys WHERE generation = ? AND key = ?`).get(GEN_A, "browser-accept")).toEqual({
      fingerprint: fingerprints[0]!.legacy,
      fingerprint_v2: fingerprints[0]!.current,
      fingerprint_v2_legacy: fingerprints[0]!.legacy,
    });
  });

  it("upgrades a pre-change browser fingerprint when a retry proves the old content", async () => {
    const db = new DatabaseSync(":memory:");
    const initial = new Store(memorySql(db), memoryTransaction(db));
    expect(initial.initialize("hash", T0, GEN_A)).toBe(true);
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    const chrome =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    const parse = (country: string, region: string, userAgent: string, now: number, key = "upgrade") => {
      const parsed = parseBatch(
        { name: "$pv", idempotencyKey: key, web: { url: "https://shop.example/pricing" } },
        now,
        "live",
        { browser: true, userAgent, country, region },
      );
      if (!parsed.ok) throw new Error("page view rejected");
      return parsed.events;
    };
    const insert = async (events: NormalizedEvent[], receivedAt: number) =>
      store.insertIdempotent(events, receivedAt, true, [], {}, { generation: GEN_A, fingerprints: await eventFingerprints(events) });

    // A row written before the upgrade holds only the old digest, including the first network's context.
    const first = parse("DE", "BE", iphone, T0);
    const firstPrints = await eventFingerprints(first);
    const preChangeFingerprint = "7ddf7120577e256f44875fc75de2a8a0acc4171a80ebe369d46afc49273bf73b";
    expect(firstPrints[0]?.legacy).toBe(preChangeFingerprint);
    db.exec(`ALTER TABLE idempotency_keys DROP COLUMN fingerprint_v2`);
    db.exec(`ALTER TABLE idempotency_keys DROP COLUMN fingerprint_v2_legacy`);
    const insertPreChangeRow = db.prepare(`INSERT INTO idempotency_keys (generation, key, fingerprint, expires_at, name) VALUES (?, ?, ?, ?, ?)`);
    insertPreChangeRow.run(GEN_A, "upgrade", preChangeFingerprint, T0 + IDEMPOTENCY_WINDOW_MS, "$pv");
    insertPreChangeRow.run(GEN_A, "upgrade-roaming", preChangeFingerprint, T0 + IDEMPOTENCY_WINDOW_MS, "$pv");
    const store = new Store(memorySql(db), memoryTransaction(db));
    expect(store.isReady()).toBe(true);

    // The first retry in the old network matches that digest and rewrites the row to the new form.
    const sameNetwork = parse("DE", "BE", iphone, T0 + 1);
    const samePrints = await eventFingerprints(sameNetwork);
    expect(await insert(sameNetwork, T0 + 1)).toMatchObject({ ok: true, accepted: 0, duplicates: 1 });
    expect(
      (db.prepare(`SELECT fingerprint, fingerprint_v2, fingerprint_v2_legacy, expires_at FROM idempotency_keys WHERE generation = ? AND key = ?`).get(GEN_A, "upgrade") as {
        fingerprint: string;
        fingerprint_v2: string | null;
        fingerprint_v2_legacy: string | null;
        expires_at: number;
      }),
    ).toEqual({
      fingerprint: preChangeFingerprint,
      fingerprint_v2: samePrints[0]!.current,
      fingerprint_v2_legacy: preChangeFingerprint,
      expires_at: T0 + IDEMPOTENCY_WINDOW_MS,
    });

    // Once upgraded, the same body is a duplicate even when the request-derived context changes.
    const roaming = parse("FR", "IDF", chrome, T0 + 2);
    expect(await insert(roaming, T0 + 2)).toMatchObject({ ok: true, accepted: 0, duplicates: 1 });

    // Before that proof, a retry already arriving with other request-derived context cannot be
    // told from different sender content and still conflicts without upgrading the row.
    const unproven = parse("FR", "IDF", chrome, T0 + 3, "upgrade-roaming");
    expect(await insert(unproven, T0 + 3)).toMatchObject({
      ok: false,
      errors: [{ index: 0, message: expect.stringContaining("idempotencyKey") }],
    });
    expect(
      db.prepare(`SELECT fingerprint_v2, fingerprint_v2_legacy FROM idempotency_keys WHERE generation = ? AND key = ?`).get(GEN_A, "upgrade-roaming"),
    ).toEqual({ fingerprint_v2: null, fingerprint_v2_legacy: null });
  });

  it("ignores the current fingerprint when a rollback rewrote only the legacy one", async () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), memoryTransaction(db));
    expect(store.initialize("hash", T0, GEN_A)).toBe(true);
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    const chrome =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    const parse = (path: string, country: string, region: string, userAgent: string) => {
      const parsed = parseBatch(
        { name: "$pv", idempotencyKey: "rollback-rewrite", web: { url: `https://shop.example${path}` } },
        T0,
        "live",
        { browser: true, userAgent, country, region },
      );
      if (!parsed.ok) throw new Error("page view rejected");
      return parsed.events;
    };
    const insert = async (events: NormalizedEvent[], receivedAt: number) =>
      store.insertIdempotent(events, receivedAt, true, [], {}, { generation: GEN_A, fingerprints: await eventFingerprints(events) });

    const first = parse("/pricing", "DE", "BE", iphone);
    expect(await insert(first, T0)).toMatchObject({ ok: true, accepted: 1 });

    // A rolled-back release knows only `fingerprint`: after the window it accepts other content
    // and rewrites that column, leaving the v2 columns it does not know behind.
    const rewritten = parse("/about", "DE", "BE", iphone);
    const rewrittenPrints = await eventFingerprints(rewritten);
    db.prepare(`UPDATE idempotency_keys SET fingerprint = ?, expires_at = ?, name = ? WHERE generation = ? AND key = ?`).run(
      rewrittenPrints[0]!.legacy!,
      T0 + 2 * IDEMPOTENCY_WINDOW_MS,
      "$pv",
      GEN_A,
      "rollback-rewrite",
    );

    // Rolling forward must not trust the stale v2 digest. The rewritten legacy digest proves the
    // current acceptance instead, and is upgraded again without extending that acceptance.
    const sameNetwork = parse("/about", "DE", "BE", iphone);
    const samePrints = await eventFingerprints(sameNetwork);
    expect(await insert(sameNetwork, T0 + 1)).toMatchObject({ ok: true, accepted: 0, duplicates: 1 });
    expect(db.prepare(`SELECT fingerprint, fingerprint_v2, fingerprint_v2_legacy, expires_at FROM idempotency_keys WHERE generation = ? AND key = ?`).get(GEN_A, "rollback-rewrite")).toEqual({
      fingerprint: rewrittenPrints[0]!.legacy,
      fingerprint_v2: samePrints[0]!.current,
      fingerprint_v2_legacy: rewrittenPrints[0]!.legacy,
      expires_at: T0 + 2 * IDEMPOTENCY_WINDOW_MS,
    });
    const roaming = parse("/about", "FR", "IDF", chrome);
    expect(await insert(roaming, T0 + 2)).toMatchObject({ ok: true, accepted: 0, duplicates: 1 });
  });

  it("rejects a key reused with different content with indexed errors and writes nothing", () => {
    const store = readyStore();
    store.insertIdempotent([charge()], T0, true, [], {}, { generation: GEN_A });

    const across = store.insertIdempotent(
      [ev("fresh", T0, { idempotencyKey: "fresh-1" }), charge({ value: 999 })],
      T0 + 1,
      true,
      [],
      {},
      { generation: GEN_A },
    );
    expect(across).toMatchObject({
      ok: false,
      errors: [{ index: 1, message: expect.stringContaining("idempotencyKey") }],
    });
    expect(store.series({ name: "fresh", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary.total).toBe(0);

    const within = store.insertIdempotent(
      [ev("batch", T0, { value: 1, idempotencyKey: "batch-1" }), ev("batch", T0, { value: 2, idempotencyKey: "batch-1" })],
      T0 + 2,
      true,
      [],
      {},
      { generation: GEN_A },
    );
    expect(within).toMatchObject({ ok: false, errors: [{ index: 1, message: expect.stringContaining("idempotencyKey") }] });
    expect(store.series({ name: "batch", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary.total).toBe(0);
    expect(() => store.insert([charge({ value: 999 })], T0 + 3, true, [], {}, { generation: GEN_A })).toThrow(IdempotencyConflictError);
  });

  it("accepts a key again after the 24-hour window and forgets expired rows in bounded alarms", () => {
    const store = readyStore();
    expect(store.insertIdempotent([ev("a", T0, { value: 1, idempotencyKey: "expiring" })], T0, false)).toMatchObject({ ok: true, accepted: 1 });
    expect(
      store.insertIdempotent([ev("a", T0, { value: 1, idempotencyKey: "expiring" })], T0 + IDEMPOTENCY_WINDOW_MS - 1, false),
    ).toMatchObject({ ok: true, accepted: 0, duplicates: 1 });
    // At the window boundary the old acceptance is gone, so different content is accepted as new.
    expect(
      store.insertIdempotent([ev("a", T0, { value: 2, idempotencyKey: "expiring" })], T0 + IDEMPOTENCY_WINDOW_MS, false),
    ).toMatchObject({ ok: true, accepted: 1, duplicates: 0 });
    expect(store.series({ name: "a", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary).toMatchObject({
      total: 2,
      valueSum: 3,
    });
    // The refreshed acceptance now conflicts with the old content.
    expect(
      store.insertIdempotent([ev("a", T0, { value: 1, idempotencyKey: "expiring" })], T0 + IDEMPOTENCY_WINDOW_MS + 1, false),
    ).toMatchObject({ ok: false });

    const purgeStore = readyStore();
    purgeStore.insertIdempotent(
      [ev("a", T0, { idempotencyKey: "one" }), ev("a", T0, { idempotencyKey: "two" })],
      T0,
      false,
    );
    const none = { raw: null, "5m": null, "1h": null, "1d": null };
    expect(purgeStore.purge(none, T0 + 1, 100)).toEqual({ more: false, nextExpiry: T0 + IDEMPOTENCY_WINDOW_MS });
    expect(purgeStore.purge(none, T0 + IDEMPOTENCY_WINDOW_MS, 1)).toMatchObject({ more: true });
    expect(purgeStore.purge(none, T0 + IDEMPOTENCY_WINDOW_MS, 100)).toEqual({ more: false, nextExpiry: null });
  });

  it("rolls back acceptance records with failed writes and survives a restart", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const transaction = <T>(fn: () => T): T => {
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    };
    const first = new Store(sql, transaction);
    expect(first.initialize("hash", T0, GEN_A)).toBe(true);

    const failUsage = vi.spyOn(first, "addUsage").mockImplementation(() => {
      throw new Error("usage write failed");
    });
    expect(() =>
      first.insertIdempotent([ev("charge", T0, { value: 618, idempotencyKey: "rollback" })], T0, true, [], {}, { generation: GEN_A }),
    ).toThrow("usage write failed");
    failUsage.mockRestore();
    expect(first.series({ name: "charge", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary.total).toBe(0);
    expect(
      first.insertIdempotent([ev("charge", T0, { value: 618, idempotencyKey: "rollback" })], T0, true, [], {}, { generation: GEN_A }),
    ).toMatchObject({ ok: true, accepted: 1, duplicates: 0 });

    const restarted = new Store(sql, transaction);
    expect(restarted.isReady()).toBe(true);
    expect(
      restarted.insertIdempotent([ev("charge", T0, { value: 618, idempotencyKey: "rollback" })], T0 + 5000, true, [], {}, { generation: GEN_A }),
    ).toMatchObject({ ok: true, accepted: 0, duplicates: 1 });
    expect(restarted.series({ name: "charge", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary.total).toBe(1);
  });

  it("scopes acceptance to the bucket generation and key", () => {
    const store = readyStore();
    expect(
      store.insertIdempotent([ev("tick", T0, { idempotencyKey: "same" })], T0, false, [], {}, { generation: GEN_A }),
    ).toMatchObject({ ok: true, accepted: 1 });
    expect(
      store.insertIdempotent([ev("tick", T0, { idempotencyKey: "same" })], T0 + 1, false, [], {}, { generation: GEN_A }),
    ).toMatchObject({ ok: true, accepted: 0, duplicates: 1 });
    expect(
      store.insertIdempotent([ev("tick", T0, { idempotencyKey: "same" })], T0 + 2, false, [], {}, { generation: GEN_B }),
    ).toMatchObject({ ok: true, accepted: 1, duplicates: 0 });
    expect(store.series({ name: "tick", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary.total).toBe(2);
  });
});
it("keeps filtered counter totals aligned with rollups", () => {
  const s = readyStore();
  s.insert([738, 616, 0].map(value => ev("jobs", T0, { type: "counter", value, props: { source: "ct" } })), T0, true);
  for (const where of [[], [{key:"source", value:"ct"}]]) {
    expect(s.countStats([{ name:"jobs", where, status:"all" }], T0, T0+HOUR)[0]?.value).toBe(1354);
  }
});

it("deletion releases keyed timing samples and removes earlier bins", () => {
  const store = readyStore();
  const sample = timingEv("latency", T0, 100, { idempotencyKey: "one" });
  store.insert([sample], T0, true);
  store.deleteEvent("latency", T0 + 1);
  expect(store.insertIdempotent([sample], T0 + 2, true)).toMatchObject({ accepted: 1 });
  const series = store.series({ name: "latency", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 });
  expect(series.summary.timing?.count).toBe(1);
});

it("keeps manual freshness settings and last seen time on a retry", () => {
  const store = readyStore();
  const reading = timingEv("lat", T0, 10, { idempotencyKey: "r", serverTs: true });
  store.insert([reading], T0, true);
  expect(store.setMonitoring("lat", { expectedIntervalMs: 1000, graceMs: 0 }, T0).type).toBe("timing");
  store.insert([{ ...reading, ts: T0 + 5000 }], T0 + 5000, true);
  expect(store.monitoring("lat", T0 + 5000)).toMatchObject({state:"stale", lastSeenAt:new Date(T0).toISOString()});
  store.deleteEvent("lat", T0 + 6000);
  expect(store.monitoring("lat")).toBeNull();
});

it("stores engagement updates without rollup, unique-visitor or active-window state", () => {
  const store = readyStore();
  store.insertEngagementUpdates([{ token: `pv_${"c".repeat(32)}`, path: "/quiet", seq: 1, ts: T0 + 1_000, visibleMs: 1_000, maxDepth: 25, final: true }], T0 + 1_000, true);
  expect(store.hasActiveState()).toBe(false);
  expect(store.names({ from: T0 - 1, to: T0 + DAY, limit: 10 })).toEqual([]);
  expect(store.active({ name: "$pv", windowMs: 300_000, identifiedOnly: false, asOf: T0 + 2_000 })).toMatchObject({ activeVisitors: 0, pageviews: 0 });
  expect(store.webReportEvents({ from: T0 - 1, to: T0 + DAY, limit: 10, maxBytes: 10_000, fields: { web: [], props: ["token"], visitors: false }, name: "$engagement" }).events).toHaveLength(1);
  expect(store.rangeUniques(T0 - 1, T0 + DAY)).toEqual({ total: 0, names: [] });
});

it("counts a keyed web visit once, uses the normalized route and forgets deleted pages", () => {
  const store = readyStore();
  const parsed = parseBatch({name:"$pv", ip:"203.0.113.3", web:{url:"https://site.example/post?private=yes"}, idempotencyKey:"x"}, T0);
  if (!parsed.ok) throw new Error("page rejected");
  const q = {name:"$pv", windowMs:300000, identifiedOnly:false, asOf:T0 + 200};
  for (let i=0;i<2;i++) store.insert(parsed.events, T0+i, false, ["visitor"], {}, {fingerprints:[{current:"same"}]});
  expect(store.active(q)).toMatchObject({activeVisitors:1, pageviews:1, pages:{rows:[{path:"/post", visitors:1}]}});
  const usageBefore = store.usage(usageMonth(T0));
  store.insertEngagementUpdates([{ token: `pv_${"a".repeat(32)}`, path: "/post", seq: 1, ts: T0 + 50, visibleMs: 50, maxDepth: 50, final: true }], T0 + 50, true);
  expect(store.usage(usageMonth(T0))).toBe(usageBefore + 1);
  expect(store.active(q)).toMatchObject({activeVisitors:1, pageviews:1, pages:{rows:[{path:"/post", visitors:1}]}});
  expect(store.webReportEvents({ from: T0 - 1, to: T0 + DAY, limit: 10, maxBytes: 10_000, fields: { web: [], props: ["token"], visitors: false }, name: "$engagement" }).events).toHaveLength(1);
  store.deleteEvent("$pv", T0+100);
  expect(store.active(q).pageviews).toBe(0);
  expect(store.webReportEvents({ from: T0 - 1, to: T0 + DAY, limit: 10, maxBytes: 10_000, fields: { web: [], props: ["token"], visitors: false }, name: "$engagement" }).events).toHaveLength(0);
  expect(store.eventDeletions().$engagement).toBeGreaterThan(0);
  store.purge({raw:null,"5m":null,"1h":null,"1d":null}, T0+DAY, 100);
  expect(store.hasActiveState()).toBe(false);
});

describe("event name and failure reason limits", () => {
  it("limits distinct event names, rejects new ones in a batch and frees a deleted name", () => {
    const store = readyStore();
    const limit = LIMITS.maxEventNamesPerBucket;
    const names = Array.from({ length: limit }, (_, i) => `event_${i}`);
    store.insert(names.map((name, i) => ev(name, T0 + i)), T0, false);
    expect(store.eventNameCount()).toBe(limit);
    expect(store.limits()).toEqual({ eventNames: { used: limit, limit }, reasons: { limit: LIMITS.maxReasonsPerEventName } });

    // Existing names keep working at the limit.
    expect(() => store.insert([ev("event_0", T0 + limit)], T0, false)).not.toThrow();

    // A batch with a new name over the limit reports that event and stores nothing from the batch.
    const attempt = () => store.insert([ev("event_0", T0 + limit + 1), ev("brand_new", T0 + limit + 2)], T0, false);
    let caught: unknown;
    try {
      attempt();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EventLimitError);
    expect((caught as EventLimitError).errors).toEqual([
      { index: 1, message: expect.stringContaining("props") },
    ]);
    expect((caught as EventLimitError).errors[0]!.message).toContain(String(limit));
    expect(store.series({ name: "event_0", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary.total).toBe(2);
    expect(store.names({ from: T0, to: T0 + DAY, limit: 10 }).some((n) => n.name === "brand_new")).toBe(false);

    // Deleting one name frees its place, and a batch may add only as many new names as fit.
    store.deleteEvent("event_1", T0 + limit + 3);
    expect(store.eventNameCount()).toBe(limit - 1);
    expect(() => store.insert([ev("new_a", T0 + limit + 4), ev("new_a", T0 + limit + 5), ev("new_b", T0 + limit + 6)], T0, false)).toThrow(EventLimitError);
    expect(store.eventNameCount()).toBe(limit - 1);
    expect(store.names({ from: T0, to: T0 + DAY, limit: 1000 }).some((n) => n.name === "new_a")).toBe(false);
    store.insert([ev("new_a", T0 + limit + 7), ev("new_a", T0 + limit + 8)], T0, false);
    expect(store.eventNameCount()).toBe(limit);
    expect(store.series({ name: "new_a", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary.total).toBe(2);
  });

  it("keeps accepting existing names in a bucket already over the limit after an upgrade", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const transaction = memoryTransaction(db);
    const store = new Store(sql, transaction);
    store.initialize("hash", T0);
    const limit = LIMITS.maxEventNamesPerBucket;
    for (let i = 0; i < limit + 2; i++) {
      db.prepare(`INSERT INTO event_monitoring (name, type, last_seen_at) VALUES (?, 'counter', ?)`).run(`legacy_${i}`, T0);
    }
    const reopened = new Store(sql, transaction);
    expect(reopened.isReady()).toBe(true);
    expect(reopened.eventNameCount()).toBe(limit + 2);
    expect(() => reopened.insert([ev("legacy_0", T0 + 1)], T0, false)).not.toThrow();
    expect(() => reopened.insert([ev("fresh", T0 + 2)], T0, false)).toThrow(EventLimitError);
    expect(reopened.eventNameCount()).toBe(limit + 2);
  });

  it("groups failure reasons past the per-event limit as other without colliding with a real other reason", () => {
    const store = readyStore();
    const limit = LIMITS.maxReasonsPerEventName;
    const reasons = ["other", ...Array.from({ length: limit - 1 }, (_, i) => `reason_${i}`)];
    store.insert(
      reasons.map((reason, i) => ev("export", T0 + i, { ok: i % 2 === 0, reason })),
      T0,
      true,
    );
    expect(store.reasonCount("export")).toBe(limit);
    expect(store.names({ from: T0, to: T0 + DAY, limit: 10 })[0]).toMatchObject({ name: "export", reasonCount: limit });

    let rows = store.reasons({ name: "export", from: T0, to: T0 + DAY, limit: limit + 10 });
    expect(rows).toHaveLength(limit);
    expect(rows.find((r) => r.key === "other")).toEqual({ key: "other", total: 1, ok: 0, fail: 0, successRate: null });

    // A new reason past the limit is grouped as the reserved other row; the raw event keeps its reason.
    store.insert([ev("export", T0 + 1000, { ok: false, reason: "overflow_one" })], T0, true);
    expect(store.recent({ name: "export", before: null, limit: 1 })[0]!.reason).toBe("overflow_one");
    rows = store.reasons({ name: "export", from: T0, to: T0 + DAY, limit: limit + 10 });
    expect(rows.filter((r) => r.other === true)).toEqual([
      { key: "other", total: 1, ok: 0, fail: 0, successRate: null, other: true },
    ]);
    expect(rows.filter((r) => r.key === "other" && !r.other)).toEqual([
      { key: "other", total: 1, ok: 0, fail: 0, successRate: null },
    ]);

    // Existing reasons still get their own rows; another overflow joins the grouped row.
    store.insert(
      [
        ev("export", T0 + 1001, { ok: true, reason: "reason_0" }),
        ev("export", T0 + 1002, { ok: false, reason: "overflow_two" }),
      ],
      T0,
      true,
    );
    rows = store.reasons({ name: "export", from: T0, to: T0 + DAY, limit: limit + 10 });
    expect(rows.find((r) => r.key === "reason_0")!.total).toBe(2);
    expect(rows.find((r) => r.other)!.total).toBe(2);
    expect(rows.reduce((n, r) => n + r.total, 0)).toBe(limit + 3);
    expect(store.reasonCount("export")).toBe(limit);
    const summary = store.series({ name: "export", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary;
    expect(summary).toMatchObject({ total: limit + 3, ok: 51, fail: 52 });
    expect(summary.successRate).toBeCloseTo(51 / 103);

    // Deleting the event clears its reason table so it can start fresh.
    store.deleteEvent("export", T0 + 2000);
    expect(store.reasonCount("export")).toBe(0);
  });

  it("caps new reasons within one batch at the limit and keeps totals exact", () => {
    const store = readyStore();
    const limit = LIMITS.maxReasonsPerEventName;
    const events = Array.from({ length: limit + 25 }, (_, i) =>
      ev("batchy", T0 + i, { ok: i % 2 === 0, reason: `batch_reason_${i}` }),
    );
    store.insert(events, T0, true);
    const rows = store.reasons({ name: "batchy", from: T0, to: T0 + DAY, limit: limit + 25 });
    expect(rows).toHaveLength(limit + 1);
    expect(rows.filter((r) => r.other)).toEqual([
      { key: "other", total: 25, ok: 0, fail: 0, successRate: null, other: true },
    ]);
    expect(store.reasonCount("batchy")).toBe(limit);
    const summary = store.series({ name: "batchy", from: T0, to: T0 + DAY, interval: "1d", offsetMinutes: 0 }).summary;
    expect(summary).toMatchObject({ total: limit + 25, ok: 63, fail: 62 });
    expect(summary.successRate).toBeCloseTo(63 / 125);
    expect(store.names({ from: T0, to: T0 + DAY, limit: 10 })[0]).toMatchObject({ name: "batchy", reasonCount: limit });
  });

  it("keeps existing reasons working when an older bucket is already over the reason limit", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const transaction = memoryTransaction(db);
    const store = new Store(sql, transaction);
    store.initialize("hash", T0);
    const limit = LIMITS.maxReasonsPerEventName;
    for (let i = 0; i < limit + 5; i++) {
      db.prepare(`INSERT INTO reason_rollups (name, slot, reason, total) VALUES ('legacy', ?, ?, 1)`).run(T0, `old_${i}`);
    }
    db.prepare(`INSERT INTO rollups (name, slot, total, ok, fail, value_sum, value_count) VALUES ('legacy', ?, 1, 0, 0, 0, 0)`).run(T0);
    db.prepare(`INSERT INTO event_monitoring (name, type, last_seen_at) VALUES ('legacy', 'counter', ?)`).run(T0);
    db.exec(`DROP TABLE event_reasons; DELETE FROM meta WHERE k = 'event_reasons_schema'`);

    const reopened = new Store(sql, transaction);
    expect(reopened.isReady()).toBe(true);
    expect(reopened.reasonCount("legacy")).toBe(limit + 5);
    expect(() => reopened.insert([ev("legacy", T0 + 1, { reason: "old_104" })], T0, true)).not.toThrow();
    let rows = reopened.reasons({ name: "legacy", from: T0, to: T0 + DAY, limit: limit + 20 });
    expect(rows.find((r) => r.key === "old_104")).toMatchObject({ total: 2 });
    reopened.insert([ev("legacy", T0 + 2, { reason: "new_after_upgrade" })], T0, true);
    rows = reopened.reasons({ name: "legacy", from: T0, to: T0 + DAY, limit: limit + 20 });
    expect(rows.find((r) => r.other)).toMatchObject({ key: "other", total: 1, other: true });
    expect(rows.some((r) => r.key === "new_after_upgrade")).toBe(false);
  });
});

describe("raw gap of a bucket from before it was recorded", () => {
  const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
  const event = (ts: number) => ({ name: "$pv", ts, ok: null, reason: null, value: null, distinctId: null, props: null });
  /** A bucket with `events`, opened again as if the gap had never been recorded. */
  const reopened = (events: [ts: number, receivedAt: number][], before: (db: DatabaseSync) => void = () => {}) => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), memoryTransaction(db));
    store.initialize("hash", NOW, `gen_${"d".repeat(32)}`);
    for (const [ts, at] of events) store.insert([event(ts)], at, true);
    before(db);
    db.exec(`DELETE FROM meta WHERE k IN ('purged_raw', 'lost_raw')`);
    const again = new Store(memorySql(db), memoryTransaction(db));
    expect(again.isReady()).toBe(true);
    return again;
  };

  it("is nothing while every event is still there", () => {
    expect(reopened([]).rawGap()).toEqual({ purged: 0, lost: 0 });
    expect(reopened([[NOW - 20 * DAY, NOW - 20 * DAY], [NOW, NOW]]).rawGap()).toEqual({ purged: 0, lost: 0 });
  });

  it("reaches to the first live event left once some were purged", () => {
    const events: [number, number][] = [[NOW - 20 * DAY, NOW - 20 * DAY], [NOW - 2 * DAY, NOW - 2 * DAY], [NOW - 30 * DAY, NOW]];
    const purge = (db: DatabaseSync) => db.exec(`DELETE FROM events WHERE id = 1`);
    // The import left behind is older than the purged event, so it proves nothing.
    expect(reopened(events, purge).rawGap()).toEqual({ purged: NOW - 2 * DAY, lost: NOW - 2 * DAY });
    expect(reopened(events, (db) => db.exec(`DELETE FROM events`)).rawGap().purged).toBeGreaterThanOrEqual(NOW);
  });
});
