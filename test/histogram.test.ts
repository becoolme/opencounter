import { describe, expect, it } from "vitest";
import {
  HISTOGRAM_BINS,
  HISTOGRAM_BOUNDARIES,
  HISTOGRAM_UNIT,
  HISTOGRAM_VERSION,
  binOf,
  mergeBins,
  mergeTiming,
  percentileFromBins,
  timingStats,
  type TimingStats,
} from "../src/histogram";

const meta = { unit: HISTOGRAM_UNIT, histogram: HISTOGRAM_VERSION };

describe("histogram v1", () => {
  it("has versioned, sorted millisecond boundaries and 68 bins including overflow", () => {
    expect(HISTOGRAM_VERSION).toBe("v1");
    expect(HISTOGRAM_UNIT).toBe("ms");
    expect(HISTOGRAM_BOUNDARIES.length).toBe(68);
    expect(HISTOGRAM_BINS).toBe(68);
    expect(HISTOGRAM_BOUNDARIES[0]).toBe(0);
    expect(HISTOGRAM_BOUNDARIES.at(-1)).toBe(3_600_000);
    for (let i = 1; i < HISTOGRAM_BOUNDARIES.length; i++) {
      expect(HISTOGRAM_BOUNDARIES[i]!).toBeGreaterThan(HISTOGRAM_BOUNDARIES[i - 1]!);
    }
  });

  it("puts zero and exact boundaries in the bin that starts at the edge", () => {
    expect(binOf(0)).toBe(0);
    expect(binOf(0.999)).toBe(0);
    expect(binOf(1)).toBe(1);
    expect(binOf(1.249)).toBe(1);
    expect(binOf(1.25)).toBe(2);
    expect(binOf(300)).toBe(HISTOGRAM_BOUNDARIES.indexOf(300));
    expect(binOf(3_600_000)).toBe(67);
    expect(binOf(3_600_000.01)).toBe(67);
    expect(binOf(Number.MAX_VALUE)).toBe(67);
  });

  it("bounds the relative error against the documented bin policy", () => {
    // Every sample >= 1 ms maps to a lower edge no more than 25% below it; samples below 1 ms are within 1 ms.
    for (const x of [0, 0.001, 0.5, 0.999, 1, 1.2, 1.4, 1.99, 2.49, 3.9, 12.4, 99, 350, 999.9, 12_345, 3_599_999]) {
      const estimate = HISTOGRAM_BOUNDARIES[binOf(x)]!;
      expect(estimate).toBeLessThanOrEqual(x);
      if (x >= 1) expect((x - estimate) / x).toBeLessThanOrEqual(0.25);
      else expect(x - estimate).toBeLessThanOrEqual(1);
    }
    // Exact boundaries and zero are exact; the overflow bin reports its lower edge.
    for (const edge of [0, 1, 1.25, 10, 350_000]) {
      if (HISTOGRAM_BOUNDARIES.includes(edge)) expect(HISTOGRAM_BOUNDARIES[binOf(edge)]).toBe(edge);
    }
    expect(HISTOGRAM_BOUNDARIES[binOf(3_600_000)]).toBe(3_600_000);
    expect(HISTOGRAM_BOUNDARIES[binOf(99_000_000)]).toBe(3_600_000);
  });

  it("computes nearest-rank percentiles from merged bin counts", () => {
    const bins = { [String(binOf(0))]: 1, [String(binOf(1))]: 1, [String(binOf(1000))]: 3 }; // 0, 1, three samples at 1000
    expect(percentileFromBins(bins, 5, 0.5)).toBe(1000);
    expect(percentileFromBins(bins, 5, 0.2)).toBe(0);
    expect(percentileFromBins(bins, 5, 0.4)).toBe(1);
    expect(percentileFromBins(bins, 5, 0.95)).toBe(1000);
    expect(percentileFromBins(bins, 0, 0.5)).toBeNull();
    // The 95th percentile of 100 samples is the 95th value (1-based), not the 95th index.
    const hundred = { [String(binOf(10))]: 94, [String(binOf(500))]: 6 };
    expect(percentileFromBins(hundred, 100, 0.95)).toBe(500);
    const hundredAtBoundary = { [String(binOf(10))]: 95, [String(binOf(500))]: 5 };
    expect(percentileFromBins(hundredAtBoundary, 100, 0.95)).toBe(10);
  });

  it("keeps count, sum and mean exact and marks estimates approximate with empty intervals null", () => {
    const bins = { [String(binOf(300))]: 1, [String(binOf(400))]: 1, "67": 1 };
    const t = timingStats(3, 3_600_700, bins, meta);
    expect(t).toMatchObject({
      count: 3,
      sum: 3_600_700,
      mean: 1_200_233.3333333333,
      p50: 400,
      p95: 3_600_000,
      p99: 3_600_000,
      unit: "ms",
      histogram: "v1",
      approximate: true,
      incompatible: false,
    });
    expect(t.bins).toEqual({ [String(binOf(300))]: 1, [String(binOf(400))]: 1, "67": 1 });

    const empty = timingStats(0, 0, {}, meta);
    expect(empty).toMatchObject({ count: 0, sum: 0, mean: null, p50: null, p95: null, p99: null, approximate: false, incompatible: false, bins: {} });
  });

  it("merges bins exactly and marks incompatible versions or units instead of mixing them", () => {
    const a = timingStats(2, 100, { [String(binOf(0))]: 1, [String(binOf(300))]: 1 }, meta);
    const b = timingStats(2, 2_400, { [String(binOf(1000))]: 1, [String(binOf(1400))]: 1 }, meta);
    const merged = mergeTiming([a, b])!;
    expect(merged).toMatchObject({ count: 4, sum: 2_500, mean: 625, p50: 300, p95: 1250, approximate: true, incompatible: false });
    expect(merged.bins).toEqual({ [String(binOf(0))]: 1, [String(binOf(300))]: 1, [String(binOf(1000))]: 1, [String(binOf(1400))]: 1 });
    expect(mergeTiming([null, undefined])).toBeNull();

    const oldVersion: TimingStats = { ...timingStats(1, 5, {}, meta), histogram: "v0", incompatible: true, p50: null, p95: null, p99: null, approximate: false, bins: {} };
    const conflict = mergeTiming([a, oldVersion])!;
    expect(conflict).toMatchObject({ count: 3, sum: 105, p50: null, p95: null, p99: null, approximate: false, incompatible: true, bins: {} });
    const otherUnit = { ...timingStats(1, 5, {}, meta), unit: "s", incompatible: true, p50: null, p95: null, p99: null, approximate: false, bins: {} };
    const units = mergeTiming([a, otherUnit])!;
    expect(units).toMatchObject({ count: 3, sum: null, mean: null, unit: null, histogram: null, p50: null, incompatible: true, bins: {} });
    expect(mergeBins([{ "1": 2 }, { "1": 3, "2": 4 }])).toEqual({ "1": 5, "2": 4 });
  });
});
