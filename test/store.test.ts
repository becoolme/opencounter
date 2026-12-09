import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { DAY, HOUR, Store } from "../src/store";
import type { NormalizedEvent } from "../src/validate";
import { memorySql, memoryStore } from "./memory-store";

const T0 = Date.UTC(2026, 11, 9, 0, 0, 0); // midnight UTC

function ev(name: string, ts: number, extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return { name, ts, ok: null, reason: null, value: null, distinctId: null, props: null, ...extra };
}

function readyStore() {
  const store = memoryStore();
  expect(store.isReady()).toBe(false);
  expect(store.initialize("hash", T0)).toBe(true);
  expect(store.initialize("other", T0)).toBe(false);
  expect(store.getMeta("key_hash")).toBe("hash");
  return store;
}

describe("Store", () => {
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

    const fifteen = store.series({ name: "a", from: T0, to: T0 + 15 * MIN, interval: "15m", offsetMinutes: 0 });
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
      { key: "pdf", total: 3, ok: 1, fail: 2, successRate: 1 / 3 },
      { key: "png", total: 1, ok: 0, fail: 1, successRate: 0 },
    ]);
  });

  it("pages raw events and purges old ones", () => {
    const store = readyStore();
    store.insert([1, 2, 3, 4, 5].map((i) => ev("a", T0 + i, { props: { i } })), T0, true);

    const first = store.recent({ name: "a", before: null, limit: 2 });
    expect(first.map((e) => e.props?.i)).toEqual([5, 4]);
    const next = store.recent({ name: "a", before: T0 + 4, limit: 2 });
    expect(next.map((e) => e.props?.i)).toEqual([3, 2]);

    expect(store.purgeRaw(T0 + 3, 1)).toBe(1);
    expect(store.purgeRaw(T0 + 3, 100)).toBe(1);
    expect(store.purgeRaw(T0 + 3, 100)).toBe(0);
    expect(store.recent({ name: null, before: null, limit: 10 })).toHaveLength(3);
    // Hourly counts are unaffected by purging.
    expect(store.names({ from: T0, to: T0 + HOUR, limit: 10 })[0]!.total).toBe(5);
  });

  it("stores no raw events when keepRaw is off", () => {
    const store = readyStore();
    store.insert([ev("a", T0)], T0, false);
    expect(store.hasRawEvents()).toBe(false);
    expect(store.lastSeen()).toBe("2026-12-09T00:00:00.000Z");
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

  it("stores API keys by hash and records use at most once a minute", () => {
    const store = readyStore();
    store.createApiKey({ id: "key_1", hash: "h1", prefix: "ocr_app_abc123", label: "Dashboard", origins: ["https://example.com"], now: T0 });
    store.createApiKey({ id: "key_2", hash: "h2", prefix: "ocr_app_def456", label: null, origins: null, now: T0 + 1 });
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
});
