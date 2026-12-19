import { describe, expect, it } from "vitest";
import { forecastQueue, parseQueueLookback, queueInterval, type QueueSeries } from "../src/queue";

const T0 = Date.UTC(2026, 11, 9, 12, 0, 0);
const MIN = 60_000;

function points(from: number, count: number, interval: number, total: number, valueSum = total) {
  return Array.from({ length: count }, (_, i) => ({
    start: new Date(from + i * interval).toISOString(),
    total: total / count,
    valueSum: valueSum / count,
  }));
}

function counter(overrides: Partial<QueueSeries> = {}): QueueSeries {
  const interval = "5m";
  const pts = points(T0 - 10 * MIN, 2, 5 * MIN, 1200);
  return {
    type: "counter",
    from: new Date(T0 - 10 * MIN).toISOString(),
    to: new Date(T0).toISOString(),
    interval,
    resolution: "5m",
    state: "unmonitored",
    lastSeenAt: new Date(T0 - 1_000).toISOString(),
    points: pts,
    summary: { total: 1200, valueSum: 1200, lastValue: null },
    ...overrides,
  };
}

function arrival(overrides: Partial<QueueSeries> = {}): QueueSeries {
  const pts = points(T0 - 10 * MIN, 2, 5 * MIN, 300);
  return {
    type: "counter",
    from: new Date(T0 - 10 * MIN).toISOString(),
    to: new Date(T0).toISOString(),
    interval: "5m",
    resolution: "5m",
    state: "unmonitored",
    lastSeenAt: new Date(T0 - 1_000).toISOString(),
    points: pts,
    summary: { total: 300, valueSum: 300, lastValue: null },
    ...overrides,
  };
}

function backlog(value: number | null, overrides: Partial<QueueSeries> = {}): QueueSeries {
  return {
    type: "gauge",
    from: new Date(T0 - 10 * MIN).toISOString(),
    to: new Date(T0).toISOString(),
    interval: "5m",
    resolution: "5m",
    state: "fresh",
    lastSeenAt: new Date(T0 - 1_000).toISOString(),
    staleAt: new Date(T0 + 5 * MIN).toISOString(),
    expectedIntervalMs: 5 * MIN,
    graceMs: 0,
    points: points(T0 - 10 * MIN, 2, 5 * MIN, 0),
    summary: { lastValue: value },
    ...overrides,
  };
}

function base(overrides: Partial<Parameters<typeof forecastQueue>[0]> = {}) {
  return {
    backlogName: "whois_pending",
    completionName: "whois_completed",
    arrivalName: "whois_arrived",
    completionMetric: "total" as const,
    arrivalMetric: "total" as const,
    lookback: "10m",
    lookbackMs: 10 * MIN,
    from: T0 - 10 * MIN,
    to: T0,
    interval: "5m" as const,
    backlog: backlog(900),
    completion: counter(),
    arrival: arrival(),
    ...overrides,
  };
}

describe("queue lookback and interval", () => {
  it("parses bounded compact lookbacks and picks a bounded point interval", () => {
    expect(parseQueueLookback("10m")).toBe(10 * MIN);
    expect(parseQueueLookback("24h")).toBe(24 * 60 * MIN);
    expect(parseQueueLookback("7d")).toBe(7 * 24 * 60 * MIN);
    expect(parseQueueLookback("30d")).toBe(30 * 24 * 60 * MIN);
    expect(parseQueueLookback("31d")).toBeNull();
    expect(parseQueueLookback("0m")).toBeNull();
    expect(parseQueueLookback("soon")).toBeNull();
    expect(queueInterval(10 * MIN)).toBe("5m");
    expect(queueInterval(30 * 24 * 60 * MIN)).toBe("30m");
    expect(queueInterval(7 * 24 * 60 * MIN)).toBe("15m");
  });
});

describe("forecastQueue", () => {
  it("turns 900 pending, 120 completions/min and 30 arrivals/min into 10 minutes", () => {
    const result = forecastQueue(base());
    expect(result).toMatchObject({
      status: "ok",
      available: true,
      draining: true,
      reason: null,
      backlog: 900,
      completionRate: 2,
      arrivalRate: 0.5,
      netDrainRate: 1.5,
      estimatedRemainingSeconds: 600,
      completionAt: new Date(T0 + 10 * MIN).toISOString(),
    });
    expect(result.units).toMatchObject({ rate: "units/second", time: "seconds", timestamp: "UTC ISO 8601" });
    expect(result.coverage).toMatchObject({
      from: new Date(T0 - 10 * MIN).toISOString(),
      to: new Date(T0).toISOString(),
      seconds: 600,
      requestedSeconds: 600,
      complete: true,
      partial: false,
      interval: "5m",
    });
    expect(result.assumptions).toContain("Net drain is completion rate minus arrival rate; both are assumed to continue.");
  });

  it("accepts a fresh zero backlog as complete rather than missing data", () => {
    const result = forecastQueue(base({ backlog: backlog(0), arrival: arrival() }));
    expect(result).toMatchObject({
      status: "ok",
      available: true,
      draining: true,
      backlog: 0,
      estimatedRemainingSeconds: 0,
      completionAt: new Date(T0).toISOString(),
    });
    expect(result.assumptions.join(" ")).toMatch(/backlog reading is zero/i);

    const missing = forecastQueue(base({ backlog: backlog(null, { state: "never_seen", lastSeenAt: null }) }));
    expect(missing).toMatchObject({ status: "unavailable", available: false, backlog: null, reasonCode: "backlog_missing" });
    expect(missing.estimatedRemainingSeconds).toBeNull();
    expect(missing.completionAt).toBeNull();
  });

  it("reports stalled consumers and rising backlogs as non-draining", () => {
    const stalled = forecastQueue(base({ completion: counter({ points: points(T0 - 10 * MIN, 2, 5 * MIN, 0), summary: { total: 0, valueSum: 0 }, lastSeenAt: new Date(T0 - 1_000).toISOString() }), arrival: null }));
    expect(stalled).toMatchObject({
      status: "non_draining",
      available: true,
      draining: false,
      backlog: 900,
      completionRate: 0,
      arrivalRate: null,
      netDrainRate: 0,
      estimatedRemainingSeconds: null,
      completionAt: null,
    });
    expect(stalled.assumptions.join(" ")).toMatch(/stalled/i);
    expect(stalled.assumptions.join(" ")).toMatch(/not draining/i);

    const rising = forecastQueue(base({ completion: counter({ points: points(T0 - 10 * MIN, 2, 5 * MIN, 600), summary: { total: 600, valueSum: 600 } }), arrival: arrival({ points: points(T0 - 10 * MIN, 2, 5 * MIN, 1200), summary: { total: 1200, valueSum: 1200 } }) }));
    expect(rising).toMatchObject({ status: "non_draining", draining: false, completionRate: 1, arrivalRate: 2, netDrainRate: -1, estimatedRemainingSeconds: null, completionAt: null });
  });

  it("assumes no new work when arrival is left out", () => {
    const result = forecastQueue(base({ arrivalName: undefined, arrival: null, backlog: backlog(300) }));
    expect(result).toMatchObject({ status: "ok", arrivalRate: null, completionRate: 2, netDrainRate: 2, estimatedRemainingSeconds: 150 });
    expect(result.assumptions.join(" ")).toMatch(/no new work/i);
    expect(result.coverage.series.arrival).toBeNull();
    expect(result.inputs.arrival).toBeNull();
  });

  it("aligns partial windows and derives rates from the covered seconds", () => {
    const partialArrival = arrival({
      from: new Date(T0 - 5 * MIN).toISOString(),
      points: [{ start: new Date(T0 - 5 * MIN).toISOString(), total: 150, valueSum: 150 }],
      summary: { total: 150, valueSum: 150 },
    });
    const result = forecastQueue(base({ arrival: partialArrival }));
    expect(result.status).toBe("ok");
    expect(result).toMatchObject({ completionRate: 2, arrivalRate: 0.5, netDrainRate: 1.5, estimatedRemainingSeconds: 600 });
    expect(result.coverage).toMatchObject({
      from: new Date(T0 - 5 * MIN).toISOString(),
      to: new Date(T0).toISOString(),
      seconds: 300,
      requestedSeconds: 600,
      complete: false,
      partial: true,
    });
  });

  it("returns unavailable when rate series do not share any covered window", () => {
    const disjoint = arrival({
      from: new Date(T0 + 5 * MIN).toISOString(),
      to: new Date(T0 + 10 * MIN).toISOString(),
      points: [{ start: new Date(T0 + 5 * MIN).toISOString(), total: 300, valueSum: 300 }],
      summary: { total: 300, valueSum: 300 },
    });
    const result = forecastQueue(base({ arrival: disjoint }));
    expect(result).toMatchObject({ status: "unavailable", available: false, reasonCode: "insufficient_history", estimatedRemainingSeconds: null, completionAt: null });
    expect(result.coverage.seconds).toBe(0);
    expect(result.coverage.complete).toBe(false);
  });

  it("returns unavailable for stale or missing backlogs and insufficient history", () => {
    const stale = forecastQueue(base({ backlog: backlog(90, { state: "stale" }) }));
    expect(stale).toMatchObject({ status: "unavailable", available: false, backlog: null, reasonCode: "stale_backlog" });
    expect(stale.reason).toMatch(/stale/i);
    expect(stale.coverage.series.backlog).toMatchObject({ state: "stale" });

    const oldUnmonitored = forecastQueue(base({ backlog: backlog(90, { state: "unmonitored", lastSeenAt: new Date(T0 - 2 * 60 * MIN).toISOString() }) }));
    expect(oldUnmonitored).toMatchObject({ status: "unavailable", reasonCode: "stale_backlog" });

    const wrongType = forecastQueue(base({ backlog: counter() }));
    expect(wrongType).toMatchObject({ status: "unavailable", reasonCode: "backlog_not_gauge" });

    const missingCompletion = forecastQueue(
      base({ completion: counter({ state: "unmonitored", lastSeenAt: null, points: points(T0 - 10 * MIN, 2, 5 * MIN, 0), summary: { total: 0, valueSum: 0 } }) }),
    );
    expect(missingCompletion).toMatchObject({ status: "unavailable", available: false, backlog: 900, reasonCode: "insufficient_history" });
    expect(missingCompletion.reason).toMatch(/insufficient/i);

    const missingArrival = forecastQueue(base({ arrival: arrival({ state: "unmonitored", lastSeenAt: null, points: points(T0 - 10 * MIN, 2, 5 * MIN, 0), summary: { total: 0, valueSum: 0 } }) }));
    expect(missingArrival).toMatchObject({ status: "unavailable", reasonCode: "insufficient_history" });
  });

  it.each([
    { monitored: "none", freshMonitor: false, staleMonitor: false, mergedState: "unmonitored" },
    { monitored: "only the fresh bucket", freshMonitor: true, staleMonitor: false, mergedState: "fresh" },
    { monitored: "only the stale bucket", freshMonitor: false, staleMonitor: true, mergedState: "stale" },
    { monitored: "both buckets", freshMonitor: true, staleMonitor: true, mergedState: "stale" },
  ])("rejects a project backlog with a stale contributor when $monitored are monitored", ({ freshMonitor, staleMonitor, mergedState }) => {
    const freshAt = new Date(T0 - 1_000).toISOString();
    const staleAt = new Date(T0 - 5 * 24 * 60 * MIN).toISOString();
    const freshness = (monitored: boolean, seen: string, stale: boolean) =>
      monitored
        ? {
            state: stale ? "stale" : "fresh",
            lastSeenAt: seen,
            staleAt: new Date(Date.parse(seen) + 5 * MIN).toISOString(),
            expectedIntervalMs: 5 * MIN,
            graceMs: 0,
          }
        : { state: "unmonitored", lastSeenAt: seen, staleAt: null, expectedIntervalMs: null, graceMs: null };
    const result = forecastQueue(
      base({
        backlog: backlog(6060, {
          state: mergedState,
          lastSeenAt: freshAt,
          lastValueContributors: [
            { bucket: "sa", lastValue: 60, ...freshness(freshMonitor, freshAt, false) },
            { bucket: "sb", lastValue: 6000, ...freshness(staleMonitor, staleAt, true) },
          ],
        }),
      }),
    );
    expect(result).toMatchObject({ status: "unavailable", available: false, backlog: null, reasonCode: "stale_backlog" });
    expect(result.reason).toContain('bucket "sb"');
  });

  it("adds fresh project backlog contributors and ignores buckets that never recorded the gauge", () => {
    const freshAt = new Date(T0 - 1_000).toISOString();
    const contributor = (bucket: string, lastValue: number) => ({
      bucket,
      lastValue,
      state: "unmonitored",
      lastSeenAt: freshAt,
      staleAt: null,
      expectedIntervalMs: null,
      graceMs: null,
    });
    const result = forecastQueue(
      base({
        backlog: backlog(6060, {
          state: "unmonitored",
          lastSeenAt: freshAt,
          lastValueContributors: [contributor("sa", 60), contributor("sb", 6000)],
        }),
      }),
    );
    expect(result).toMatchObject({ status: "ok", available: true, backlog: 6060, estimatedRemainingSeconds: 4040 });

    const neverRecordedElsewhere = forecastQueue(
      base({
        backlog: backlog(60, {
          state: "stale",
          lastSeenAt: null,
          lastValueContributors: [contributor("sa", 60)],
        }),
      }),
    );
    expect(neverRecordedElsewhere).toMatchObject({ status: "ok", available: true, backlog: 60 });

    const neverRecorded = forecastQueue(
      base({
        backlog: backlog(null, {
          state: "never_seen",
          lastSeenAt: null,
          lastValueContributors: [],
        }),
      }),
    );
    expect(neverRecorded).toMatchObject({ status: "unavailable", reasonCode: "backlog_missing" });
  });

  it("selects explicit increment totals or legacy sample value sums for each counter", () => {
    // A legacy sample-style producer: one event carrying a numeric value of 1200 is total 1, valueSum 1200.
    const legacy = counter({
      points: [{ start: new Date(T0 - 5 * MIN).toISOString(), total: 1, valueSum: 1200 }],
      summary: { total: 1, valueSum: 1200 },
      from: new Date(T0 - 5 * MIN).toISOString(),
      to: new Date(T0).toISOString(),
    });
    const fromValues = forecastQueue(base({ completion: legacy, completionMetric: "valueSum", arrival: null, backlog: backlog(900) }));
    expect(fromValues).toMatchObject({ status: "ok", completionRate: 4, estimatedRemainingSeconds: 225 });
    const fromTotals = forecastQueue(base({ completion: legacy, completionMetric: "total", arrival: null, backlog: backlog(900) }));
    expect(fromTotals.completionRate).toBeCloseTo(1 / 300);
    expect(fromTotals.estimatedRemainingSeconds).toBe(270000);
  });
});

it("rejects negative backlogs and unrepresentable completion dates", () => {
  expect(forecastQueue(base({ backlog: backlog(-1) })).reasonCode).toBe("invalid_backlog");
  expect(forecastQueue(base({ backlog: backlog(1e15) }))).toMatchObject({
    status: "unavailable", reasonCode: "forecast_out_of_range", completionAt: null,
  });
});
