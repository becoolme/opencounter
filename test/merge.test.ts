import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { binOf } from "../src/histogram";
import { aggregateSeriesPoints, mergeBreakdown, mergeNames, mergeSeries, pearsonCorrelation, sameWithinNoise } from "../src/merge";
import { DAY, HOUR, Store, type SeriesResult } from "../src/store";
import type { NormalizedEvent } from "../src/validate";
import { memorySql, memoryTransaction, memoryStore } from "./memory-store";

const T0 = Date.UTC(2026, 11, 9, 0, 0, 0);
const Q = { name: "lat", from: T0, to: T0 + DAY, interval: "1d" as const, offsetMinutes: 0 };
const FALLBACK = { interval: "1d" as const, from: new Date(T0).toISOString(), to: new Date(T0 + DAY).toISOString() };

function timing(value: number, ts = T0 + 1): NormalizedEvent {
  return { name: "lat", type: "timing", histogram: "v1", unit: "ms", ts, ok: null, reason: null, value, distinctId: null, props: null };
}

function readyStore(): Store {
  const store = memoryStore();
  store.initialize("hash", T0);
  return store;
}

describe("series window aggregation", () => {
  it("keeps submission evidence null once any slot cannot supply it", () => {
    const point = (start: number, submissionCount: number | null) => ({
      start: new Date(start).toISOString(),
      total: 10,
      ok: 8,
      fail: 2,
      successRate: 0.8,
      valueSum: 20,
      valueCount: 2,
      valueAvg: 10,
      lastValue: null,
      submissionCount,
      uniques: null,
      timing: null,
    });
    const aggregate = aggregateSeriesPoints([point(T0, 1), point(T0 + HOUR, null)], "total", T0, T0 + 2 * HOUR, HOUR);
    expect(aggregate).toMatchObject({ value: 20, samples: null, submissionCount: null, complete: true });
    const known = aggregateSeriesPoints([point(T0, 1), point(T0 + HOUR, 2)], "total", T0, T0 + 2 * HOUR, HOUR);
    expect(known).toMatchObject({ value: 20, samples: 3, submissionCount: 3 });
    const missing = aggregateSeriesPoints([point(T0, 1)], "total", T0, T0 + 2 * HOUR, HOUR);
    expect(missing).toMatchObject({ value: null, complete: false, slots: { expected: 2, present: 1, missing: 1 } });
  });

  it("reports unknown samples when a slot's submission coverage is partial", () => {
    const point = (start: number, coverage?: "partial") => ({
      start: new Date(start).toISOString(),
      total: 10,
      ok: 10,
      fail: 0,
      successRate: 1,
      valueSum: 0,
      valueCount: 0,
      valueAvg: null,
      lastValue: null,
      submissionCount: coverage ? 2 : 10,
      ...(coverage ? { coverage } : {}),
      uniques: null,
      timing: null,
    });
    const aggregate = aggregateSeriesPoints([point(T0, "partial"), point(T0 + HOUR)], "total", T0, T0 + 2 * HOUR, HOUR);
    expect(aggregate).toMatchObject({ value: 20, samples: null, submissionCount: null, complete: true });
  });

  it("tells floating-point noise from small real variation", () => {
    let sum = 0;
    for (let i = 0; i < 1_000_000; i++) sum += 0.1;
    expect(sum).not.toBe(100_000);
    expect(sameWithinNoise(sum, 100_000)).toBe(true);
    expect(sameWithinNoise(1e15, 1e15 + 1)).toBe(false);
    expect(sameWithinNoise(0.1, 0.1 + 1e-9)).toBe(false);
    const pairs = [1, 2, 3, 4].map((n) => ({ start: "", left: 1 + n * 1e-9, right: n }));
    expect(pearsonCorrelation(pairs)).toMatchObject({ leftConstant: false, rightConstant: false });
    expect(pearsonCorrelation(pairs).coefficient).toBeCloseTo(1);
    const noisy = pairs.map((p) => ({ ...p, left: p.right % 2 ? 0.3 : 0.1 + 0.2 }));
    expect(pearsonCorrelation(noisy)).toMatchObject({ coefficient: null, leftConstant: true, rightConstant: false });
  });

  it("derives rates and averages from combined parts rather than averaging slot values", () => {
    const point = (start: number, ok: number, fail: number, valueSum: number, valueCount: number) => ({
      start: new Date(start).toISOString(),
      total: ok + fail,
      ok,
      fail,
      successRate: ok + fail ? ok / (ok + fail) : null,
      valueSum,
      valueCount,
      valueAvg: valueCount ? valueSum / valueCount : null,
      lastValue: null,
      submissionCount: ok + fail,
      uniques: null,
      timing: null,
    });
    const points = [point(T0, 1, 1, 10, 1), point(T0 + HOUR, 3, 0, 9, 3)];
    expect(aggregateSeriesPoints(points, "successRate", T0, T0 + 2 * HOUR, HOUR).value).toBeCloseTo(0.8);
    expect(aggregateSeriesPoints(points, "valueAvg", T0, T0 + 2 * HOUR, HOUR).value).toBeCloseTo(4.75);
  });
});

describe("merge timing distributions", () => {
  it("merges bins across buckets before computing percentiles instead of averaging them", () => {
    const a = readyStore();
    const b = readyStore();
    a.insert([timing(0), timing(10), timing(350)], T0, false);
    b.insert([timing(1000), timing(1200)], T0, false);
    const sa = a.series(Q);
    const sb = b.series(Q);
    expect(sa.summary.timing).toMatchObject({ count: 3, p50: 10, p95: 300, p99: 300 });
    expect(sb.summary.timing).toMatchObject({ count: 2, p50: 1000, p95: 1000, p99: 1000 });
    const merged: SeriesResult = mergeSeries([sa, sb], FALLBACK);
    expect(merged.type).toBe("timing");
    expect(merged.summary.timing).toMatchObject({
      count: 5,
      sum: 2560,
      mean: 512,
      p50: 300,
      p95: 1000,
      p99: 1000,
      unit: "ms",
      histogram: "v1",
      approximate: true,
      incompatible: false,
    });
    expect(merged.summary.timing!.bins).toEqual({
      [String(binOf(0))]: 1,
      [String(binOf(10))]: 1,
      [String(binOf(350))]: 1,
      [String(binOf(1000))]: 2,
    });
    expect(merged.points[0]!.timing).toEqual(merged.summary.timing);

    const newer = { ...sa, countsFrom: new Date(T0 + HOUR).toISOString() };
    expect(mergeSeries([newer, sb], FALLBACK).countsFrom).toBe(new Date(T0 + HOUR).toISOString());

    const names = mergeNames(
      [a.names({ from: T0, to: T0 + DAY, limit: 10 }), b.names({ from: T0, to: T0 + DAY, limit: 10 })],
      10,
    );
    expect(names).toHaveLength(1);
    expect(names[0]).toMatchObject({
      name: "lat",
      type: "timing",
      total: 5,
      timing: { count: 5, p50: 300, p95: 1000, p99: 1000, approximate: true, incompatible: false },
    });
  });

  it("withholds percentiles instead of mixing incompatible histogram versions or units", () => {
    const db = new DatabaseSync(":memory:");
    const b = new Store(memorySql(db), memoryTransaction(db));
    b.initialize("hash", T0);
    const a = readyStore();
    a.insert([timing(0), timing(10), timing(350)], T0, false);
    b.insert([timing(1000), timing(1200)], T0, false);
    db.prepare(`UPDATE timing_meta SET histogram = 'v2' WHERE name = 'lat'`).run();
    const merged = mergeSeries([a.series(Q), b.series(Q)], FALLBACK);
    expect(merged.type).toBe("timing");
    expect(merged.summary.timing).toMatchObject({
      count: 5,
      sum: 2560,
      mean: 512,
      p50: null,
      p95: null,
      p99: null,
      histogram: null,
      unit: "ms",
      approximate: false,
      incompatible: true,
      bins: {},
    });
    const names = mergeNames(
      [a.names({ from: T0, to: T0 + DAY, limit: 10 }), b.names({ from: T0, to: T0 + DAY, limit: 10 })],
      10,
    );
    expect(names[0]!.timing).toMatchObject({ count: 5, p50: null, incompatible: true, approximate: false });
  });
});

describe("merging failure reasons", () => {
  it("keeps boolean, numeric, string and missing property keys apart when projects merge", () => {
    const row = (key: string | number | boolean | null, total: number) => ({ key, total, ok: 0, fail: 0, successRate: null });
    const merged = mergeBreakdown([[row(true, 1), row(1, 2), row("1", 3), row(null, 4), row(false, 5), row(0, 6)]], 10);
    expect(merged.map((r) => [r.key, r.total])).toEqual([
      [0, 6],
      [false, 5],
      [null, 4],
      ["1", 3],
      [1, 2],
      [true, 1],
    ]);
  });

  it("keeps a grouped other row apart from a real reason named other", () => {
    const real = { key: "other", total: 1, ok: 0, fail: 0, successRate: null };
    const grouped = { key: "other", total: 5, ok: 0, fail: 0, successRate: null, other: true as const };
    const merged = mergeBreakdown([[real, grouped], [{ ...grouped, total: 2 }]], 10);
    expect(merged).toEqual([
      { key: "other", total: 7, ok: 0, fail: 0, successRate: null, other: true },
      { key: "other", total: 1, ok: 0, fail: 0, successRate: null },
    ]);
  });
});

describe("merge optional series metrics", () => {
  it("merges submission counts and extrema across buckets and averages from sums", () => {
    const a = readyStore();
    const b = readyStore();
    const ev = (name: string, ts: number, value: number | null): NormalizedEvent => ({
      name,
      ts,
      ok: null,
      reason: null,
      value,
      distinctId: null,
      props: null,
    });
    // a: two values; b: one value and one omitted. Sample counts differ, so the average is not an
    // average of bucket averages.
    a.insert([ev("whois", T0 + 1, 738), ev("whois", T0 + 2, 0)], T0, false);
    b.insert([ev("whois", T0 + 3, 616), ev("whois", T0 + 4, null)], T0, false);
    const q = { name: "whois", from: T0, to: T0 + HOUR, interval: "1h" as const, offsetMinutes: 0, include: ["submissionCount", "valueMin", "valueMax", "valueAvg"] as const };
    const include = [...q.include];
    const merged = mergeSeries([a.series({ ...q, include }), b.series({ ...q, include })], FALLBACK, include);
    expect(merged.summary).toMatchObject({
      total: 4,
      submissionCount: 4,
      valueCount: 3,
      valueSum: 1354,
      valueMin: 0,
      valueMax: 738,
    });
    expect(merged.summary.valueAvg).toBeCloseTo(1354 / 3);
    expect(merged.summary).not.toHaveProperty("coverage");
    expect(merged.points[0]).toMatchObject({ total: 4, submissionCount: 4, valueMin: 0, valueMax: 738 });
  });

  it("merges an actual historical bucket with a fresh bucket as partial coverage", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const tx = memoryTransaction(db);
    const before = new Store(sql, tx);
    expect(before.initialize("hash", T0)).toBe(true);
    for (const table of ["rollups", "rollups_1h", "rollups_1d"]) {
      db.exec(`ALTER TABLE ${table} DROP COLUMN submissions`);
      db.exec(`ALTER TABLE ${table} DROP COLUMN value_min`);
      db.exec(`ALTER TABLE ${table} DROP COLUMN value_max`);
      db.exec(`ALTER TABLE ${table} DROP COLUMN stats_complete`);
      db.prepare(`INSERT INTO ${table} (name, slot, total, ok, fail, value_sum, value_count) VALUES ('m', ?, 2, 0, 0, 30, 2)`).run(T0);
    }
    const historical = new Store(sql, tx);
    expect(historical.isReady()).toBe(true);
    const fresh = readyStore();
    fresh.insert(
      [{ name: "m", ts: T0 + 1, ok: null, reason: null, value: 10, distinctId: null, props: null }],
      T0,
      false,
    );
    const q = { name: "m", from: T0, to: T0 + HOUR, interval: "1h" as const, offsetMinutes: 0 };
    const include = ["submissionCount", "valueMin", "valueMax"] as const;
    const merged = mergeSeries(
      [historical.series({ ...q, include: [...include] }), fresh.series({ ...q, include: [...include] })],
      FALLBACK,
      [...include],
    );
    expect(merged.summary).toMatchObject({
      total: 3,
      valueSum: 40,
      valueCount: 3,
      submissionCount: 1,
      valueMin: 10,
      valueMax: 10,
      coverage: "partial",
    });
    expect(merged.summary.valueAvg).toBeCloseTo(40 / 3);
    expect(merged.points[0]).toMatchObject({ submissionCount: 1, valueMin: 10, valueMax: 10, coverage: "partial" });
  });

  it("combines partial and unavailable coverage across buckets", () => {
    const a = readyStore();
    const b = readyStore();
    const mk = (name: string, ts: number, value: number | null): NormalizedEvent => ({
      name,
      ts,
      ok: null,
      reason: null,
      value,
      distinctId: null,
      props: null,
    });
    a.insert([mk("m", T0 + 1, 10)], T0, false);
    b.insert([mk("m", T0 + 2, 20)], T0, false);
    // Emulate historical coverage on b through its returned snapshots.
    const q = { name: "m", from: T0, to: T0 + HOUR, interval: "1h" as const, offsetMinutes: 0 };
    const include = ["submissionCount", "valueMin", "valueMax"] as const;
    const sa = a.series({ ...q, include: [...include] });
    const sb = b.series({ ...q, include: [...include] });
    const unavailable: SeriesResult = {
      ...sb,
      points: sb.points.map((p) => ({ ...p, submissionCount: null, valueMin: null, valueMax: null, coverage: "unavailable" as const })),
      summary: { ...sb.summary, submissionCount: null, valueMin: null, valueMax: null, coverage: "unavailable" as const },
    };
    const merged = mergeSeries([sa, unavailable], FALLBACK, [...include]);
    expect(merged.summary).toMatchObject({
      submissionCount: 1,
      valueMin: 10,
      valueMax: 10,
      coverage: "partial",
    });
    expect(merged.points[0]).toMatchObject({ submissionCount: 1, valueMin: 10, valueMax: 10, coverage: "partial" });

    const empty = readyStore().series({ ...q, include: [...include] });
    const onlyOld = mergeSeries([empty, unavailable], FALLBACK, [...include]);
    for (const row of [onlyOld.summary, onlyOld.points[0]]) {
      expect(row).toMatchObject({ submissionCount: null, valueMin: null, valueMax: null, coverage: "unavailable" });
    }
    const zero = readyStore();
    zero.insert([{ ...mk("m", T0 + 3, 0), type: "counter" }], T0, false);
    const mixed = mergeSeries([zero.series({ ...q, include: ["valueMin"] }), unavailable], FALLBACK, ["valueMin"]);
    expect(mixed.summary).toMatchObject({ valueMin: 0, coverage: "partial" });

    const bothUnavailable = mergeSeries([unavailable, unavailable], FALLBACK, [...include]);
    expect(bothUnavailable.summary).toMatchObject({ submissionCount: null, valueMin: null, valueMax: null, coverage: "unavailable" });

    // An empty merged result still carries the selected fields, with zero submissions and null statistics.
    const none = mergeSeries([], FALLBACK, [...include]);
    expect(none.summary).toMatchObject({ submissionCount: 0, valueMin: null, valueMax: null });
    expect(none.summary).not.toHaveProperty("coverage");
  });
});
