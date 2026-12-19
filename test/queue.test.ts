import { describe, expect, it, vi } from "vitest";
import { forecastQueue, parseQueueLookback, queueInterval, type QueueSeries } from "../src/queue";
import { DAY } from "../src/store";
import { memoryStore } from "./memory-store";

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

  it.each([0, 1, 2, 3, 4])("measures steady rates over the whole slots their sums cover at slot minute %d", (minuteOffset) => {
    const slot = 5 * MIN;
    const slotStart = Date.UTC(2026, 11, 9, 12, 0, 0);
    const to = slotStart + minuteOffset * MIN + 59_000;
    for (const [lookback, lookbackMs] of [
      ["5m", 5 * MIN],
      ["15m", 15 * MIN],
      ["1h", 60 * MIN],
    ] as const) {
      const from = to - lookbackMs;
      const firstStart = Math.floor(from / slot) * slot;
      const starts: number[] = [];
      for (let at = firstStart; at < to; at += slot) starts.push(at);
      const rateSeries = (perSecond: number): QueueSeries => {
        const pts = starts.map((start) => {
          const total = perSecond * (Math.min(slot, to - start) / 1000);
          return { start: new Date(start).toISOString(), total, valueSum: total, valueCount: total ? 1 : 0 };
        });
        const total = pts.reduce((sum, point) => sum + point.total, 0);
        return counter({
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
          points: pts,
          summary: { total, valueSum: total, valueCount: 1 },
          lastSeenAt: new Date(to - 1_000).toISOString(),
        });
      };
      const result = forecastQueue(
        base({
          lookback,
          lookbackMs,
          from,
          to,
          backlog: backlog(600, {
            from: new Date(from).toISOString(),
            to: new Date(to).toISOString(),
            points: starts.map((start) => ({ start: new Date(start).toISOString(), total: 0, valueSum: 0, lastValue: 600 })),
            lastSeenAt: new Date(to - 1_000).toISOString(),
          }),
          completion: rateSeries(2),
          arrival: rateSeries(1),
        }),
      );
      const seconds = (to - firstStart) / 1000;
      expect(result.status).toBe("ok");
      expect(result.completionRate).toBeCloseTo(2, 5);
      expect(result.arrivalRate).toBeCloseTo(1, 5);
      expect(result.netDrainRate).toBeCloseTo(1, 5);
      expect(result.estimatedRemainingSeconds).toBeCloseTo(600, 3);
      expect(result.coverage).toMatchObject({
        from: new Date(firstStart).toISOString(),
        to: new Date(to).toISOString(),
        seconds,
        requestedSeconds: lookbackMs / 1000,
        complete: true,
        partial: false,
      });
    }
  });

  it("uses the first overlapping slot for a summary-only counter series", () => {
    const to = Date.UTC(2026, 11, 9, 12, 4, 59);
    const from = to - 5 * MIN;
    const firstStart = Math.floor(from / (5 * MIN)) * (5 * MIN);
    const seconds = (to - firstStart) / 1000;
    const result = forecastQueue(
      base({
        lookback: "5m",
        lookbackMs: 5 * MIN,
        from,
        to,
        backlog: backlog(600, { from: new Date(from).toISOString(), to: new Date(to).toISOString(), points: undefined, lastSeenAt: new Date(to - 1_000).toISOString() }),
        completion: counter({
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
          points: undefined,
          summary: { total: seconds * 2, valueSum: seconds * 2, valueCount: 1 },
          lastSeenAt: new Date(to - 1_000).toISOString(),
        }),
        arrival: null,
      }),
    );
    expect(result).toMatchObject({ status: "ok", completionRate: 2, netDrainRate: 2, estimatedRemainingSeconds: 300 });
    expect(result.coverage).toMatchObject({ from: new Date(firstStart).toISOString(), seconds, requestedSeconds: 300, complete: true, partial: false });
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


  it("measures completion and arrival rates from countsFrom and marks retention-shortened coverage partial", () => {
    const lookbackMs = 30 * DAY;
    const from = T0 - lookbackMs;
    const to = T0;
    const countsFrom = to - 7 * DAY;
    const iso = (t: number) => new Date(t).toISOString();
    const dayPoints = (ratePerSecond: number, zeroBefore?: number) =>
      Array.from({ length: 30 }, (_, i) => {
        const start = from + i * DAY;
        const total = zeroBefore !== undefined && start < zeroBefore ? 0 : ratePerSecond * 86_400;
        return { start: iso(start), total, valueSum: total, valueCount: total ? 1 : 0 };
      });
    const longBacklog = (value: number) =>
      backlog(value, {
        from: iso(from),
        to: iso(to),
        interval: "1d",
        resolution: "1d",
        points: Array.from({ length: 30 }, (_, i) => ({ start: iso(from + i * DAY) })),
      });
    const full = counter({
      from: iso(from),
      to: iso(to),
      interval: "1d",
      resolution: "1d",
      points: dayPoints(1),
      summary: { total: 30 * 86_400, valueSum: 30 * 86_400 },
    });
    const truncated = counter({
      ...full,
      countsFrom: iso(countsFrom),
      points: dayPoints(1, countsFrom),
    });

    const completion = forecastQueue(
      base({
        lookback: "30d",
        lookbackMs,
        from,
        to,
        interval: "1d",
        backlog: longBacklog(3600),
        completion: truncated,
        arrival: null,
      }),
    );
    expect(completion).toMatchObject({
      status: "ok",
      completionRate: 1,
      arrivalRate: null,
      estimatedRemainingSeconds: 3600,
      coverage: {
        from: iso(countsFrom),
        to: iso(to),
        seconds: 7 * 86_400,
        requestedSeconds: 30 * 86_400,
        complete: false,
        partial: true,
        series: {
          completion: { from: iso(countsFrom), seconds: 7 * 86_400, complete: false, countsFrom: iso(countsFrom) },
        },
      },
    });

    const arrival = forecastQueue(
      base({
        lookback: "30d",
        lookbackMs,
        from,
        to,
        interval: "1d",
        backlog: longBacklog(3600),
        completion: full,
        arrival: counter({ ...truncated, countsFrom: iso(countsFrom), points: dayPoints(1, countsFrom) }),
      }),
    );
    expect(arrival).toMatchObject({
      status: "non_draining",
      completionRate: 1,
      arrivalRate: 1,
      netDrainRate: 0,
      estimatedRemainingSeconds: null,
      completionAt: null,
      coverage: {
        from: iso(countsFrom),
        seconds: 7 * 86_400,
        complete: false,
        partial: true,
        series: {
          arrival: { from: iso(countsFrom), seconds: 7 * 86_400, complete: false, countsFrom: iso(countsFrom) },
        },
      },
    });
  });

  it("refuses a new metric whose first activity covers less than one series interval", () => {
    const iso = (t: number) => new Date(t).toISOString();
    const lookbackMs = 30 * DAY;
    const from = T0 - lookbackMs;
    const to = T0;
    const slot = 30 * MIN;
    const longBacklog = (value: number) =>
      backlog(value, {
        from: iso(from),
        to: iso(to),
        interval: "30m",
        resolution: "5m",
        points: [{ start: iso(from), total: 0, lastValue: value }, { start: iso(to - slot), total: 0, lastValue: value }],
      });
    const zeros = Array.from({ length: 30 * 48 }, (_, i) => ({
      start: iso(from + i * slot),
      total: 0,
      valueSum: 0,
      valueCount: 0,
    }));
    const firstEvent = { start: iso(to - MIN), total: 1, valueSum: 600, valueCount: 1 };
    const steady = Array.from({ length: 30 * 48 }, (_, i) => ({
      start: iso(from + i * slot),
      total: 1,
      valueSum: 1,
      valueCount: 1,
    }));

    const newCompletion = forecastQueue(
      base({
        lookback: "30d",
        lookbackMs,
        from,
        to,
        interval: "30m",
        backlog: longBacklog(3600),
        completion: counter({ from: iso(from), to: iso(to), interval: "30m", resolution: "5m", points: [...zeros, firstEvent], summary: { total: 1, valueSum: 600, valueCount: 1 } }),
        arrival: null,
        completionMetric: "valueSum",
      }),
    );
    expect(newCompletion).toMatchObject({
      status: "unavailable",
      available: false,
      reasonCode: "insufficient_history",
      backlog: 3600,
      completionRate: null,
      coverage: {
        from: iso(to - MIN),
        to: iso(to),
        seconds: 60,
        requestedSeconds: 30 * 86_400,
        complete: false,
        partial: true,
        series: { completion: { from: iso(to - MIN), seconds: 60, complete: false } },
      },
    });

    const newArrival = forecastQueue(
      base({
        lookback: "30d",
        lookbackMs,
        from,
        to,
        interval: "30m",
        backlog: longBacklog(3600),
        completion: counter({ from: iso(from), to: iso(to), interval: "30m", resolution: "5m", points: steady, summary: { total: 30 * 48, valueSum: 30 * 48 } }),
        arrival: counter({ from: iso(from), to: iso(to), interval: "30m", resolution: "5m", points: [...zeros, firstEvent], summary: { total: 1, valueSum: 600, valueCount: 1 } }),
        arrivalMetric: "valueSum",
      }),
    );
    expect(newArrival).toMatchObject({
      status: "unavailable",
      available: false,
      reasonCode: "insufficient_history",
      backlog: 3600,
      completionRate: null,
      arrivalRate: null,
      coverage: {
        from: iso(to - MIN),
        to: iso(to),
        seconds: 60,
        complete: false,
        partial: true,
        series: { arrival: { from: iso(to - MIN), seconds: 60, complete: false } },
      },
    });
  });

  it("keeps idle time after first activity in the average and uses earlier activity when known", () => {
    const iso = (t: number) => new Date(t).toISOString();
    const quietAfterActivity = counter({
      points: [
        { start: iso(T0 - 10 * MIN), total: 600, valueSum: 600, valueCount: 1 },
        { start: iso(T0 - 5 * MIN), total: 0, valueSum: 0, valueCount: 0 },
      ],
      summary: { total: 600, valueSum: 600, valueCount: 1 },
    });
    const idle = forecastQueue(base({ completion: quietAfterActivity, arrival: null, backlog: backlog(900) }));
    expect(idle).toMatchObject({
      status: "ok",
      completionRate: 1,
      estimatedRemainingSeconds: 900,
      coverage: { seconds: 600, complete: true, partial: false },
    });

    const quietBeforeActivity = counter({
      points: [
        { start: iso(T0 - 10 * MIN), total: 0, valueSum: 0, valueCount: 0 },
        { start: iso(T0 - 5 * MIN), total: 300, valueSum: 300, valueCount: 1 },
      ],
      summary: { total: 300, valueSum: 300, valueCount: 1 },
    });
    const newMetric = forecastQueue(base({ completion: quietBeforeActivity, arrival: null, backlog: backlog(300) }));
    expect(newMetric).toMatchObject({
      status: "ok",
      completionRate: 1,
      coverage: {
        from: iso(T0 - 5 * MIN),
        seconds: 300,
        complete: false,
        partial: true,
        series: { completion: { from: iso(T0 - 5 * MIN), seconds: 300, complete: false } },
      },
    });
    const earlierActivity = forecastQueue(
      base({ completion: { ...quietBeforeActivity, activeBeforeWindow: true }, arrival: null, backlog: backlog(300) }),
    );
    expect(earlierActivity).toMatchObject({
      status: "ok",
      completionRate: 0.5,
      estimatedRemainingSeconds: 600,
      coverage: { from: iso(T0 - 10 * MIN), seconds: 600, complete: true, partial: false },
    });

    const quietAllWindow = counter({
      state: "unmonitored",
      lastSeenAt: null,
      points: points(T0 - 10 * MIN, 2, 5 * MIN, 0),
      summary: { total: 0, valueSum: 0, valueCount: 0 },
      activeBeforeWindow: true,
    });
    const quiet = forecastQueue(base({ completion: quietAllWindow, arrival: null, backlog: backlog(300) }));
    expect(quiet).toMatchObject({
      status: "non_draining",
      draining: false,
      completionRate: 0,
      estimatedRemainingSeconds: null,
      coverage: { seconds: 600, complete: true, partial: false },
    });
    expect(quiet.assumptions.join(" ")).toMatch(/stalled/i);
  });

  it("does not let project buckets with different coverage produce a complete-looking rate", () => {
    const iso = (t: number) => new Date(t).toISOString();
    const countsFrom = T0 - 5 * MIN;
    const merged = counter({
      countsFrom: iso(countsFrom),
      points: [
        { start: iso(T0 - 10 * MIN), total: 3000, valueSum: 3000, valueCount: 1 },
        { start: iso(countsFrom), total: 600, valueSum: 600, valueCount: 1 },
      ],
      summary: { total: 3600, valueSum: 3600, valueCount: 2 },
    });
    const result = forecastQueue(base({ completion: merged, arrival: null, backlog: backlog(600) }));
    expect(result).toMatchObject({
      status: "ok",
      completionRate: 2,
      estimatedRemainingSeconds: 300,
      coverage: {
        from: iso(countsFrom),
        seconds: 300,
        requestedSeconds: 600,
        complete: false,
        partial: true,
        series: { completion: { from: iso(countsFrom), seconds: 300, complete: false, countsFrom: iso(countsFrom) } },
      },
    });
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

describe("queue forecast over a real retention purge", () => {
  it("covers only retained counts and reports the full retention period partial", () => {
    vi.useFakeTimers();
    try {
      const start = Date.UTC(2026, 0, 1, 0, 0, 0);
      const now = start + 30 * DAY;
      vi.setSystemTime(now);
      const store = memoryStore();
      store.initialize("hash", start);
      const listed = (name: string, ts: number, increment: number) => ({
        name,
        type: "counter" as const,
        value: increment,
        ts,
        ok: null,
        reason: null,
        distinctId: null,
        props: null,
      });
      for (let day = 0; day < 30; day++) {
        const ts = start + day * DAY + 3_600_000;
        store.insert([listed("completed", ts, 86_400), listed("arrived", ts, 86_400)], start, false);
      }
      store.insert(
        [{ name: "pending", type: "gauge" as const, value: 3600, ts: now - 60_000, ok: null, reason: null, distinctId: null, props: null }],
        now,
        false,
      );
      const retention = { raw: 7, "5m": 7, "1h": 7, "1d": 7 };
      store.purge(retention, now, 100_000);
      const q = { from: start, to: now, interval: "1d" as const, offsetMinutes: 0 };
      const series = (name: string): QueueSeries => store.series({ ...q, name }) as unknown as QueueSeries;
      const result = forecastQueue({
        backlogName: "pending",
        completionName: "completed",
        arrivalName: "arrived",
        completionMetric: "total",
        arrivalMetric: "total",
        lookback: "30d",
        lookbackMs: 30 * DAY,
        from: start,
        to: now,
        interval: "1d",
        backlog: series("pending"),
        completion: series("completed"),
        arrival: series("arrived"),
      });
      const countsFrom = new Date(now - 7 * DAY).toISOString();
      expect(result).toMatchObject({
        status: "non_draining",
        completionRate: 1,
        arrivalRate: 1,
        netDrainRate: 0,
        estimatedRemainingSeconds: null,
        completionAt: null,
        coverage: {
          from: countsFrom,
          seconds: 7 * 86_400,
          requestedSeconds: 30 * 86_400,
          complete: false,
          partial: true,
          series: {
            completion: { countsFrom, from: countsFrom, seconds: 7 * 86_400, complete: false },
            arrival: { countsFrom, from: countsFrom, seconds: 7 * 86_400, complete: false },
          },
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

it("rejects negative backlogs and unrepresentable completion dates", () => {
  expect(forecastQueue(base({ backlog: backlog(-1) })).reasonCode).toBe("invalid_backlog");
  expect(forecastQueue(base({ backlog: backlog(1e15) }))).toMatchObject({
    status: "unavailable", reasonCode: "forecast_out_of_range", completionAt: null,
  });
});
