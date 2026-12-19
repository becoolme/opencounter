import { describe, expect, it } from "vitest";
import { compareStatMetric, comparisonWindows, shiftCalendarDays, type ComparisonWindowValue } from "../src/merge";
import { aggregateMetricComparison, comparisonCaveats, type MetricComparisonRead } from "../src/compare";
import type { StatMetricParts } from "../src/stats";

const T0 = Date.UTC(2026, 11, 9, 0, 0, 0); // midnight UTC
const HOUR = 3_600_000;
const DAY = 86_400_000;

const win = (value: number | null, complete = true): ComparisonWindowValue => ({ from: 0, to: 1, value, complete });

describe("compareStatMetric", () => {
  it("compares 100 with 125 as +25 with a relative change of +25%", () => {
    const c = compareStatMetric({ mode: "yesterday", metric: "total", direction: "higher", current: 125, windows: [win(100)] });
    expect(c.baseline).toBe(100);
    expect(c.difference).toBe(25);
    expect(c.relative).toBeCloseTo(0.25);
    expect(c.unit).toBe("percent");
    expect(c.favorable).toBe(true);
    expect(c.incomplete).toBe(false);
  });

  it("compares rates in percentage points and never as a relative percentage", () => {
    const c = compareStatMetric({ mode: "yesterday", metric: "successRate", direction: "higher", current: 0.78, windows: [win(0.75)] });
    expect(c.difference).toBeCloseTo(0.03);
    expect(c.unit).toBe("percentage-points");
    expect(c.relative).toBeNull();
    expect(c.favorable).toBe(true);
  });

  it("calls a falling backlog favorable when lower is better", () => {
    const c = compareStatMetric({ mode: "lastWeek", metric: "total", direction: "lower", current: 80, windows: [win(100)] });
    expect(c.difference).toBe(-20);
    expect(c.favorable).toBe(true);
    const worse = compareStatMetric({ mode: "lastWeek", metric: "total", direction: "lower", current: 120, windows: [win(100)] });
    expect(worse.favorable).toBe(false);
  });

  it("never judges neutral or unmoved stats", () => {
    expect(compareStatMetric({ mode: "previous", metric: "total", direction: "neutral", current: 125, windows: [win(100)] }).favorable).toBeNull();
    expect(compareStatMetric({ mode: "previous", metric: "total", direction: "higher", current: 100, windows: [win(100)] }).favorable).toBeNull();
  });

  it("has no baseline when a window has no value or partial history covers it", () => {
    const missing = compareStatMetric({ mode: "yesterday", metric: "successRate", direction: "higher", current: 0.5, windows: [win(null)] });
    expect(missing.baseline).toBeNull();
    expect(missing.difference).toBeNull();
    const partial = compareStatMetric({ mode: "yesterday", metric: "total", direction: "higher", current: 5, windows: [win(100, false)] });
    expect(partial.baseline).toBeNull();
    expect(partial.incomplete).toBe(true);
    const partialNow = compareStatMetric({ mode: "yesterday", metric: "total", direction: "higher", current: 5, windows: [win(100)], currentComplete: false });
    expect(partialNow.baseline).toBeNull();
    expect(partialNow.incomplete).toBe(true);
  });

  it("suppresses the relative percentage for a zero baseline without hiding the difference", () => {
    const c = compareStatMetric({ mode: "previous", metric: "total", direction: "higher", current: 40, windows: [win(0)] });
    expect(c.baseline).toBe(0);
    expect(c.difference).toBe(40);
    expect(c.relative).toBeNull();
  });

  it("uses the absolute baseline as denominator so negative baselines cannot invert direction", () => {
    const c = compareStatMetric({ mode: "previous", metric: "valueAvg", direction: "higher", current: 5, windows: [win(-10)] });
    expect(c.difference).toBe(15);
    expect(c.relative).toBeCloseTo(1.5);
  });

  it("averages the seven windows of a week average and needs every one of them", () => {
    const windows = [10, 20, 30, 40, 50, 60, 70].map((v) => win(v));
    const c = compareStatMetric({ mode: "weekAverage", metric: "total", direction: "higher", current: 50, windows });
    expect(c.baseline).toBe(40);
    expect(c.difference).toBe(10);
    expect(c.relative).toBeCloseTo(0.25);
    const oneMissing = compareStatMetric({ mode: "weekAverage", metric: "total", direction: "higher", current: 50, windows: [win(10), win(null), ...windows.slice(2)] });
    expect(oneMissing.baseline).toBeNull();
  });

  it("has no difference without a current value", () => {
    const c = compareStatMetric({ mode: "yesterday", metric: "valueAvg", direction: "neutral", current: null, windows: [win(100)] });
    expect(c.baseline).toBe(100);
    expect(c.difference).toBeNull();
    expect(c.favorable).toBeNull();
  });
});

describe("shiftCalendarDays", () => {
  it("shifts whole days exactly in UTC", () => {
    expect(shiftCalendarDays(T0 + 13 * HOUR, -1, "UTC")).toBe(T0 - DAY + 13 * HOUR);
    expect(shiftCalendarDays(T0 + 13 * HOUR, -7, "UTC")).toBe(T0 - 7 * DAY + 13 * HOUR);
  });

  it("keeps the wall-clock time over a spring forward, making a 23-hour day", () => {
    // March 8 2026, 10:00 in New York is after the 2am jump forward: 14:00 UTC.
    const t = Date.UTC(2026, 2, 8, 14, 0);
    // One calendar day before is March 7 10:00, still at UTC-5: 15:00 UTC, 23 hours earlier.
    expect(shiftCalendarDays(t, -1, "America/New_York")).toBe(Date.UTC(2026, 2, 7, 15, 0));
  });

  it("keeps the wall-clock time over a fall back, making a 25-hour day", () => {
    // November 1 2026, 09:00 in New York is after the 2am fall back, at UTC-5: 14:00 UTC.
    const t = Date.UTC(2026, 10, 1, 14, 0);
    // One calendar day before is October 31 09:00, still at UTC-4: 13:00 UTC, 25 hours earlier.
    expect(shiftCalendarDays(t, -1, "America/New_York")).toBe(Date.UTC(2026, 9, 31, 13, 0));
  });

  it("uses the first occurrence of an ambiguous wall-clock time", () => {
    // November 2 2026, 01:30 in New York: 06:30 UTC.
    const t = Date.UTC(2026, 10, 2, 6, 30);
    // November 1 01:30 happens twice; the first is at UTC-4: 05:30 UTC.
    expect(shiftCalendarDays(t, -1, "America/New_York")).toBe(Date.UTC(2026, 10, 1, 5, 30));
  });

  it("moves a skipped wall-clock time to the first valid time after it", () => {
    // March 9 2026, 02:30 in New York: 06:30 UTC.
    const t = Date.UTC(2026, 2, 9, 6, 30);
    // March 8 02:30 does not exist; the first valid time after the jump is 03:00 at UTC-4: 07:00 UTC.
    expect(shiftCalendarDays(t, -1, "America/New_York")).toBe(Date.UTC(2026, 2, 8, 7, 0));
  });

  it("shifts by the zone's calendar date, not the UTC one", () => {
    // 20:00 UTC is already the next day in Tokyo (UTC+9): January 3, 05:00.
    const t = Date.UTC(2026, 0, 2, 20, 0);
    // One calendar day earlier in Tokyo is January 2, 05:00 there: January 1, 20:00 UTC.
    expect(shiftCalendarDays(t, -1, "Asia/Tokyo")).toBe(Date.UTC(2026, 0, 1, 20, 0));
  });
});

describe("comparisonWindows", () => {
  it("compares previous with the equal period just before", () => {
    const span = 6 * HOUR;
    expect(comparisonWindows("previous", T0, T0 + span, "UTC")).toEqual([{ from: T0 - span, to: T0 }]);
  });

  it("cuts an incomplete day off at the same wall-clock time yesterday", () => {
    // A partial day, 09:00 to 14:30: the baseline ends at 14:30 yesterday, not at midnight.
    const from = T0 + 9 * HOUR;
    const to = T0 + 14.5 * HOUR;
    expect(comparisonWindows("yesterday", from, to, "UTC")).toEqual([{ from: from - DAY, to: to - DAY }]);
    expect(comparisonWindows("lastWeek", from, to, "UTC")).toEqual([{ from: from - 7 * DAY, to: to - 7 * DAY }]);
  });

  it("shifts yesterday and last week windows by calendar days in the zone", () => {
    // March 8 2026, 10:00 in New York is after the 2am jump forward: 14:00 UTC; its partial day runs to 15:30 local.
    const from = Date.UTC(2026, 2, 8, 14, 0);
    const to = Date.UTC(2026, 2, 8, 19, 30);
    // Yesterday is March 7 at the same wall-clock times, still at UTC-5 — 23 rather than 24 hours earlier.
    expect(comparisonWindows("yesterday", from, to, "America/New_York")).toEqual([{ from: Date.UTC(2026, 2, 7, 15, 0), to: Date.UTC(2026, 2, 7, 20, 30) }]);
    // A plain day in one offset shifts by exactly 24 hours.
    expect(comparisonWindows("yesterday", from + 2 * DAY, to + 2 * DAY, "America/New_York")).toEqual([{ from: from + DAY, to: to + DAY }]);
  });

  it("reads each of the seven previous matching daily windows for a week average", () => {
    const from = T0 + 9 * HOUR;
    const to = T0 + 14.5 * HOUR;
    const windows = comparisonWindows("weekAverage", from, to, "UTC");
    expect(windows).toHaveLength(7);
    windows.forEach((w, i) => {
      expect(w).toEqual({ from: from - (i + 1) * DAY, to: to - (i + 1) * DAY });
    });
  });

  it("has no windows when the comparison is off", () => {
    expect(comparisonWindows("off", T0, T0 + HOUR, "UTC")).toEqual([]);
  });
});

it("does not compare with a reversed wall-clock window after a fall-back", () => {
  const [w] = comparisonWindows("yesterday", Date.parse("2026-11-01T05:50Z"), Date.parse("2026-11-01T06:10Z"), "America/New_York");
  expect(w!.to).toBeLessThan(w!.from);
  expect(compareStatMetric({
    mode: "yesterday", metric: "total", direction: "higher", current: 12,
    windows: [{ ...w!, value: 0, complete: true }],
  })).toMatchObject({ incomplete: true, baseline: null, difference: null, favorable: null });
});

const parts = (p: Partial<StatMetricParts>): StatMetricParts => ({ total: 0, ok: 0, fail: 0, valueSum: 0, valueCount: 0, lastValue: null, ...p });
const read = (current: Partial<StatMetricParts>, baseline: Partial<StatMetricParts>, complete = true): MetricComparisonRead => ({
  current: { value: null, parts: parts(current), complete },
  windows: [{ from: T0 - DAY, to: T0, value: null, parts: parts(baseline), complete }],
});

describe("aggregateMetricComparison", () => {
  const query = { name: "signup", where: [], status: "all" as const, metric: "total" as const };

  it("adds buckets' counts up before deriving the metric", () => {
    const merged = aggregateMetricComparison(query, "previous", "higher", [read({ total: 5 }, { total: 4 }), read({ total: 1 }, { total: 1 })]);
    expect(merged.current.value).toBe(6);
    expect(merged.windows[0]).toMatchObject({ value: 5, complete: true });
    expect(merged.comparison).toMatchObject({ baseline: 5, difference: 1, incomplete: false });
    expect(merged.comparison.relative).toBeCloseTo(0.2);
  });

  it("derives a project success rate from summed outcomes, not an average of rates", () => {
    const q = { ...query, metric: "successRate" as const };
    // 1 of 2 in one bucket and 3 of 3 in the other: 4 of 5 together, not (0.5 + 1) / 2.
    const merged = aggregateMetricComparison(q, "previous", "higher", [read({ ok: 1, fail: 1 }, { ok: 2 }), read({ ok: 3 }, { ok: 1, fail: 3 })]);
    expect(merged.current.value).toBeCloseTo(0.8);
    expect(merged.comparison.baseline).toBeCloseTo(0.5);
    expect(merged.comparison.unit).toBe("percentage-points");
    expect(merged.comparison.relative).toBeNull();
  });

  it("averages values over all matching events, weighted by how many each bucket saw", () => {
    const q = { ...query, metric: "valueAvg" as const };
    const merged = aggregateMetricComparison(q, "previous", "higher", [read({ valueSum: 100, valueCount: 1 }, { valueSum: 0, valueCount: 0 }), read({ valueSum: 20, valueCount: 4 }, { valueSum: 30, valueCount: 3 })]);
    expect(merged.current.value).toBeCloseTo(24);
    expect(merged.comparison.baseline).toBeCloseTo(10);
  });

  it("keeps a window with no outcomes null rather than zero for rates", () => {
    const q = { ...query, metric: "successRate" as const };
    const merged = aggregateMetricComparison(q, "previous", "higher", [read({ ok: 1 }, {})]);
    expect(merged.comparison).toMatchObject({ baseline: null, difference: null, incomplete: false });
  });

  it("does not turn a daylight-saving-invalid window into a measured zero", () => {
    const broken = read({ total: 5 }, { total: 9 });
    broken.windows[0] = { ...broken.windows[0]!, from: T0, to: T0 - 1 };
    const merged = aggregateMetricComparison(query, "yesterday", "higher", [broken]);
    expect(merged.windows[0]).toMatchObject({ value: null, complete: false });
    expect(merged.comparison).toMatchObject({ baseline: null, incomplete: true });
  });

  it("propagates incomplete coverage from any bucket and shows no partial window value", () => {
    const merged = aggregateMetricComparison(query, "previous", "higher", [read({ total: 5 }, { total: 4 }, false), read({ total: 1 }, { total: 1 })]);
    expect(merged.windows[0]).toMatchObject({ value: null, complete: false });
    expect(merged.comparison).toMatchObject({ baseline: null, incomplete: true });
  });

  it("adds gauge readings up across buckets like project series do", () => {
    const q = { ...query, metric: "lastValue" as const };
    const merged = aggregateMetricComparison(q, "previous", "neutral", [read({ lastValue: 12 }, { lastValue: 10 }), read({ lastValue: 3 }, { lastValue: 2 })]);
    expect(merged.current.value).toBe(15);
    expect(merged.comparison).toMatchObject({ baseline: 12, difference: 3 });
  });
});

describe("comparisonCaveats", () => {
  const base = aggregateMetricComparison({ name: "signup", where: [], status: "all", metric: "total" }, "previous", "higher", [read({ total: 2 }, { total: 0 })]);

  it("explains a zero baseline and a missing current value", () => {
    const caveats = comparisonCaveats({ usesRaw: false, ...base });
    expect(caveats.join(" ")).toContain("baseline is zero");
    const noValue = comparisonCaveats({ usesRaw: false, current: { value: null, complete: true }, windows: base.windows, comparison: base.comparison });
    expect(noValue.join(" ")).toContain("no value");
  });

  it("warns that property filters count raw events only", () => {
    expect(comparisonCaveats({ usesRaw: true, ...base }).join(" ")).toContain("raw events");
  });

  it("says when incomplete history hides the baseline", () => {
    const incomplete = aggregateMetricComparison({ name: "signup", where: [], status: "all", metric: "total" }, "previous", "higher", [read({ total: 2 }, { total: 4 }, false)]);
    const caveats = comparisonCaveats({ usesRaw: false, ...incomplete });
    expect(caveats.join(" ")).toContain("not treated as zero");
  });
});
