import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { binOf } from "../src/histogram";
import { mergeNames, mergeSeries } from "../src/merge";
import { DAY, Store, type SeriesResult } from "../src/store";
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
