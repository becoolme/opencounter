import { DAY, INTERVALS, type Interval } from "./store";

/** The longest lookback estimate_queue_completion accepts, to keep its bounded series reads small. */
export const QUEUE_LOOKBACK_MAX_MS = 30 * DAY;
export const QUEUE_LOOKBACK_DEFAULT = "1h";
/** How rate sums are read from a counter series: explicit increments or legacy numeric samples. */
export const QUEUE_COUNTER_METRICS = ["total", "valueSum"] as const;
export type QueueCounterMetric = (typeof QUEUE_COUNTER_METRICS)[number];

const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: DAY };
const MAX_POINTS_PER_SERIES = 2000;
const RESOLUTIONS = ["5m", "1h", "1d"] as const;

/** A compact lookback such as 30m, 1h or 7d, at most 30d; null when malformed or too long. */
export function parseQueueLookback(raw: string): number | null {
  const m = /^(\d{1,4})([mhd])$/.exec(raw);
  if (!m) return null;
  const span = Number(m[1]) * UNITS[m[2]!]!;
  return span > 0 && span <= QUEUE_LOOKBACK_MAX_MS ? span : null;
}

/** The smallest series interval that keeps the read at or under the API's point limit. */
export function queueInterval(span: number): Interval {
  for (const [key, size] of Object.entries(INTERVALS) as [Interval, number][]) {
    if (span / size <= MAX_POINTS_PER_SERIES) return key;
  }
  return "1d";
}

/** The subset of a series response this forecast reads. */
export interface QueueSeriesPoint {
  start?: unknown;
  total?: unknown;
  ok?: unknown;
  fail?: unknown;
  valueSum?: unknown;
  submissionCount?: unknown;
  valueCount?: unknown;
  lastValue?: unknown;
}

export interface QueueSeries {
  type?: unknown;
  from?: unknown;
  to?: unknown;
  interval?: unknown;
  resolution?: unknown;
  state?: unknown;
  lastSeenAt?: unknown;
  staleAt?: unknown;
  expectedIntervalMs?: unknown;
  graceMs?: unknown;
  lastValueContributors?: unknown;
  /** From when aggregate counts are complete after retention removals, or null when none were removed. */
  countsFrom?: unknown;
  /**
   * Whether the event had activity before the requested window (from the caller's earlier daily
   * read, as in detect_anomalies). Null or absent means no earlier activity is known, so time
   * before the first active point is treated as missing rather than as zero throughput.
   */
  activeBeforeWindow?: unknown;
  points?: QueueSeriesPoint[];
  summary?: Record<string, unknown>;
}

export interface QueueForecastInput {
  backlogName: string;
  completionName: string;
  arrivalName?: string;
  completionMetric: QueueCounterMetric;
  arrivalMetric: QueueCounterMetric;
  lookback: string;
  lookbackMs: number;
  from: number;
  to: number;
  interval: Interval;
  backlog: QueueSeries;
  completion: QueueSeries;
  arrival?: QueueSeries | null;
}

export interface QueueForecast {
  status: "ok" | "non_draining" | "unavailable";
  available: boolean;
  draining: boolean | null;
  reason: string | null;
  reasonCode: string | null;
  inputs: {
    backlog: string;
    completion: string;
    arrival: string | null;
    completionMetric: QueueCounterMetric;
    arrivalMetric: QueueCounterMetric | null;
    lookback: string;
  };
  from: string;
  to: string;
  backlog: number | null;
  completionRate: number | null;
  arrivalRate: number | null;
  netDrainRate: number | null;
  estimatedRemainingSeconds: number | null;
  completionAt: string | null;
  assumptions: string[];
  units: {
    backlog: string;
    rate: string;
    completionRate: string;
    arrivalRate: string;
    netDrainRate: string;
    time: string;
    timestamp: string;
  };
  coverage: {
    from: string;
    to: string;
    seconds: number;
    requestedSeconds: number;
    complete: boolean;
    partial: boolean;
    interval: Interval;
    resolution: string | null;
    series: {
      backlog: ReturnType<typeof seriesCoverage>;
      completion: ReturnType<typeof seriesCoverage> & { metric: QueueCounterMetric };
      arrival: (ReturnType<typeof seriesCoverage> & { metric: QueueCounterMetric }) | null;
    };
  };
}

function iso(t: number): string {
  return new Date(t).toISOString();
}

function timeOf(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function numberOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function round(n: number, digits = 6): number {
  const f = 10 ** digits;
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function intervalOf(v: unknown, fallback: Interval): Interval {
  return typeof v === "string" && v in INTERVALS ? (v as Interval) : fallback;
}

interface EffectiveQueueWindow {
  from: number;
  to: number;
  points: QueueSeriesPoint[] | null;
  interval: Interval;
  countsFrom: number | null;
  /** The earliest time covered by the series itself, before indivisible aggregate slots are considered. */
  coverageFrom: number;
}

/** The part of a requested window that a series's returned points, from/to and countsFrom actually cover. */
function effectiveWindow(
  series: QueueSeries,
  requestedFrom: number,
  requestedTo: number,
  interval: Interval,
): EffectiveQueueWindow {
  const reportedFrom = timeOf(series.from) ?? requestedFrom;
  const reportedTo = timeOf(series.to) ?? requestedTo;
  const countsFrom = timeOf(series.countsFrom);
  let coverageFrom = Math.max(reportedFrom > requestedFrom ? reportedFrom : Number.NEGATIVE_INFINITY, countsFrom ?? Number.NEGATIVE_INFINITY);
  let from = Math.max(requestedFrom, reportedFrom, countsFrom ?? requestedFrom);
  let to = Math.min(requestedTo, reportedTo);
  const seriesInterval = intervalOf(series.interval, interval);
  const points = Array.isArray(series.points) ? series.points : null;
  if (points && points.length === 0) {
    to = from;
  } else if (points) {
    const starts = points.map((p) => timeOf(p?.start)).filter((t): t is number => t !== null);
    if (starts.length) {
      const first = Math.min(...starts);
      const lastEnd = Math.max(...starts) + INTERVALS[seriesInterval];
      if (first > from) from = first;
      if (first > requestedFrom) coverageFrom = Math.max(coverageFrom, first);
      if (lastEnd < to) to = lastEnd;
    }
  }
  from = Math.min(Math.max(from, requestedFrom), requestedTo);
  to = Math.max(Math.min(to, requestedTo), requestedFrom);
  if (to < from) to = from;
  return { from, to, points, interval: seriesInterval, countsFrom, coverageFrom };
}

/** Whether a point records any activity of its event, whatever the selected counter metric. */
function pointActive(point: QueueSeriesPoint | undefined): boolean {
  if (!point || typeof point !== "object") return false;
  for (const key of ["total", "ok", "fail", "valueCount"] as const) {
    const n = point[key];
    if (typeof n === "number" && Number.isFinite(n) && n !== 0) return true;
  }
  return false;
}

function firstActiveStart(points: QueueSeriesPoint[], countsFrom: number | null, before: number): number | null {
  let first: number | null = null;
  for (const point of points) {
    const start = timeOf(point?.start);
    if (start === null || start >= before) continue;
    if (countsFrom !== null && start < countsFrom) continue;
    if (!pointActive(point)) continue;
    if (first === null || start < first) first = start;
  }
  return first;
}

/**
 * Whether the caller should read earlier daily history to tell whether quiet slots before the
 * first active point are real zeros or time before the event existed, as detect_anomalies does.
 */
export function queueSeriesNeedsActivityLookback(series: QueueSeries): boolean {
  const points = Array.isArray(series.points) ? series.points : [];
  if (!points.length) return false;
  const countsFrom = timeOf(series.countsFrom);
  const firstActive = firstActiveStart(points, countsFrom, Infinity);
  if (firstActive === null) {
    return points.some((point) => {
      const start = timeOf(point?.start);
      return start !== null && (countsFrom === null || start >= countsFrom);
    });
  }
  return points.some((point) => {
    const start = timeOf(point?.start);
    return start !== null && start < firstActive && (countsFrom === null || start >= countsFrom);
  });
}

/** Shortens a rate series window to the first active point unless earlier activity is known. */
function applyFirstActivity(series: QueueSeries, window: EffectiveQueueWindow): EffectiveQueueWindow {
  const points = window.points;
  if (!points || !points.length) return window;
  const firstActive = firstActiveStart(points, window.countsFrom, window.to);
  if (firstActive === null || firstActive <= window.from) return window;
  if (series.activeBeforeWindow === true) return window;
  const from = Math.min(firstActive, window.to);
  const coverageFrom = Math.max(window.coverageFrom, from);
  return { ...window, from: Math.max(window.from, from), coverageFrom };
}

/**
 * Moves a counter's measurement start to the start of the first aggregate slot included in its sum.
 * Retention, first activity or a truncated series can still move that start later.
 */
function alignCounterWindow(series: QueueSeries, window: EffectiveQueueWindow): EffectiveQueueWindow {
  const size = INTERVALS[window.interval];
  const points = window.points;
  if (!points) {
    const reportedFrom = timeOf(series.from);
    if (reportedFrom === null) return window;
    const first = Math.floor(reportedFrom / size) * size;
    return { ...window, from: Math.min(Math.max(first, window.coverageFrom), window.to) };
  }
  if (!points.length) return window;
  let first: number | null = null;
  for (const point of points) {
    const start = timeOf(point?.start);
    if (start === null || start + size <= window.from || start >= window.to) continue;
    if (first === null || start < first) first = start;
  }
  if (first === null) return window;
  return { ...window, from: Math.min(Math.max(first, window.coverageFrom), window.to) };
}

function seriesCoverage(
  series: QueueSeries,
  requestedFrom: number,
  requestedTo: number,
  interval: Interval,
  window: EffectiveQueueWindow,
) {
  const state = typeof series.state === "string" ? series.state : null;
  return {
    type: typeof series.type === "string" ? series.type : null,
    from: iso(window.from),
    to: iso(window.to),
    seconds: round(Math.max(0, (window.to - window.from) / 1000), 3),
    requestedFrom: iso(requestedFrom),
    requestedTo: iso(requestedTo),
    complete: window.from <= requestedFrom && window.to >= requestedTo,
    points: window.points?.length ?? null,
    interval: window.interval,
    resolution: typeof series.resolution === "string" ? series.resolution : null,
    countsFrom: typeof series.countsFrom === "string" ? series.countsFrom : null,
    state,
    lastSeenAt: typeof series.lastSeenAt === "string" ? series.lastSeenAt : null,
    staleAt: typeof series.staleAt === "string" ? series.staleAt : null,
    expectedIntervalMs: numberOrNull(series.expectedIntervalMs),
    graceMs: numberOrNull(series.graceMs),
  };
}

/** Adds a counter metric over the points overlapping [from, to), or its summary when the series has no points. */
function sumCounterMetric(
  series: QueueSeries,
  metric: QueueCounterMetric,
  from: number,
  to: number,
  window: EffectiveQueueWindow,
): number | null {
  if (window.points) {
    let matched = 0;
    let sum = 0;
    const size = INTERVALS[window.interval];
    for (const p of window.points) {
      const start = timeOf(p?.start);
      if (start === null) continue;
      if (start + size <= from || start >= to) continue;
      const raw = p?.[metric];
      const n = typeof raw === "number" ? raw : NaN;
      if (!Number.isFinite(n)) return null;
      sum += n;
      matched += 1;
    }
    return matched ? sum : null;
  }
  const summary = series.summary;
  if (!summary) return null;
  const reportedFrom = timeOf(series.from);
  const reportedTo = timeOf(series.to);
  const size = INTERVALS[window.interval];
  if ((reportedFrom !== null && Math.floor(reportedFrom / size) * size !== from) || (reportedTo !== null && reportedTo !== to)) return null;
  const raw = summary[metric];
  const n = typeof raw === "number" ? raw : NaN;
  return Number.isFinite(n) ? n : null;
}

function hasHistory(series: QueueSeries, metricSum: number | null): boolean {
  if (timeOf(series.lastSeenAt) !== null) return true;
  if (series.state === "fresh" || series.state === "stale") return true;
  if (metricSum !== null && metricSum !== 0) return true;
  const nonzero = (row: unknown) => {
    if (!row || typeof row !== "object") return false;
    for (const key of ["total", "valueSum", "valueCount", "submissionCount"]) {
      const n = Number((row as Record<string, unknown>)[key]);
      if (Number.isFinite(n) && n !== 0) return true;
    }
    return false;
  };
  if (nonzero(series.summary)) return true;
  return Boolean(Array.isArray(series.points) && series.points.some(nonzero));
}

function coarsestResolution(series: QueueSeries[]): string | null {
  let best = -1;
  for (const s of series) {
    if (typeof s.resolution !== "string") continue;
    const i = (RESOLUTIONS as readonly string[]).indexOf(s.resolution);
    if (i > best) best = i;
  }
  return best >= 0 ? RESOLUTIONS[best]! : null;
}

interface QueueLastValueContributor {
  bucket: string | null;
  lastValue: number;
  state: string | null;
  lastSeenAt: number | null;
}

function queueLastValueContributors(series: QueueSeries): QueueLastValueContributor[] | null {
  if (!Array.isArray(series.lastValueContributors)) return null;
  return series.lastValueContributors.flatMap((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const row = raw as Record<string, unknown>;
    const lastValue = numberOrNull(row.lastValue);
    if (lastValue === null) return [];
    return [
      {
        bucket: typeof row.bucket === "string" ? row.bucket : null,
        lastValue,
        state: typeof row.state === "string" ? row.state : null,
        lastSeenAt: timeOf(row.lastSeenAt),
      },
    ];
  });
}

function staleKind(state: string | null, lastSeenAt: number | null, from: number): "stale" | "old" | null {
  if (state === "stale") return "stale";
  if (state === "unmonitored" && lastSeenAt !== null && lastSeenAt < from) return "old";
  return null;
}

function unavailable(
  base: Omit<QueueForecast, "status" | "available" | "draining" | "reason" | "reasonCode" | "backlog" | "completionRate" | "arrivalRate" | "netDrainRate" | "estimatedRemainingSeconds" | "completionAt" | "assumptions">,
  reasonCode: string,
  reason: string,
  extra: Partial<Pick<QueueForecast, "backlog" | "assumptions">> = {},
): QueueForecast {
  return {
    ...base,
    status: "unavailable",
    available: false,
    draining: null,
    reasonCode,
    reason,
    backlog: extra.backlog ?? null,
    completionRate: null,
    arrivalRate: null,
    netDrainRate: null,
    estimatedRemainingSeconds: null,
    completionAt: null,
    assumptions: extra.assumptions ?? ["No forecast was produced because a fresh backlog and enough rate history were not available."],
  };
}

/** Estimates when a gauge backlog reaches zero from completion and optional arrival counter series. */
export function forecastQueue(input: QueueForecastInput): QueueForecast {
  const {
    backlogName,
    completionName,
    arrivalName,
    completionMetric,
    arrivalMetric,
    lookback,
    lookbackMs,
    from,
    to,
    interval,
    backlog,
    completion,
    arrival = null,
  } = input;
  const requestedSeconds = lookbackMs / 1000;

  const backWindow = effectiveWindow(backlog, from, to, interval);
  const compWindow = alignCounterWindow(completion, applyFirstActivity(completion, effectiveWindow(completion, from, to, interval)));
  const arrWindow = arrival ? alignCounterWindow(arrival, applyFirstActivity(arrival, effectiveWindow(arrival, from, to, interval))) : null;

  // Align the two rate inputs over their common covered window; backlog is a latest reading, not a sum.
  const rateFrom = Math.max(compWindow.from, arrWindow?.from ?? compWindow.from);
  const rateTo = Math.min(compWindow.to, arrWindow?.to ?? compWindow.to);
  const hasCommonWindow = rateFrom < rateTo;
  const rateWindowFrom = hasCommonWindow ? rateFrom : from;
  const rateWindowTo = hasCommonWindow ? rateTo : from;
  const coveredSeconds = hasCommonWindow ? (rateTo - rateFrom) / 1000 : 0;
  const allPresent = [backlog, completion, ...(arrival ? [arrival] : [])];
  const complete = [backWindow, compWindow, ...(arrWindow ? [arrWindow] : [])].every((w) => w.from <= from && w.to >= to);
  const resolution = coarsestResolution(allPresent);
  const backlogCov = seriesCoverage(backlog, from, to, interval, backWindow);
  const completionCov = { ...seriesCoverage(completion, from, to, interval, compWindow), metric: completionMetric };
  const arrivalCov = arrival && arrWindow ? { ...seriesCoverage(arrival, from, to, interval, arrWindow), metric: arrivalMetric } : null;

  const base = {
    inputs: {
      backlog: backlogName,
      completion: completionName,
      arrival: arrivalName ?? null,
      completionMetric,
      arrivalMetric: arrivalName ? arrivalMetric : null,
      lookback,
    },
    from: iso(rateWindowFrom),
    to: iso(rateWindowTo),
    units: {
      backlog: "gauge reading units",
      rate: "units/second",
      completionRate: "completions/second",
      arrivalRate: "arrivals/second",
      netDrainRate: "units/second",
      time: "seconds",
      timestamp: "UTC ISO 8601",
    },
    coverage: {
      from: iso(rateWindowFrom),
      to: iso(rateWindowTo),
      seconds: round(coveredSeconds, 3),
      requestedSeconds: round(requestedSeconds, 3),
      complete,
      partial: !complete,
      interval,
      resolution,
      series: {
        backlog: backlogCov,
        completion: completionCov,
        arrival: arrivalCov,
      },
    },
  };

  // The latest reading must be a fresh gauge value. A zero is valid and distinct from a missing value.
  const backlogType = typeof backlog.type === "string" ? backlog.type : null;
  const lastValue = numberOrNull(backlog.summary?.lastValue);
  if (backlogType !== null && backlogType !== "gauge") {
    return unavailable(base, "backlog_not_gauge", `Backlog event "${backlogName}" is a ${backlogType}, not a gauge.`);
  }
  if (backlogType === null && lastValue === null) {
    return unavailable(base, "backlog_missing", `No backlog reading is available for "${backlogName}".`);
  }
  const contributors = queueLastValueContributors(backlog);
  if (contributors) {
    if (!contributors.length) {
      return unavailable(base, "backlog_missing", `No backlog reading has been recorded for "${backlogName}".`);
    }
    const stale = contributors
      .map((contributor) => ({ contributor, kind: staleKind(contributor.state, contributor.lastSeenAt, from) }))
      .find((row) => row.kind !== null);
    if (stale) {
      const where = stale.contributor.bucket ? ` in bucket "${stale.contributor.bucket}"` : " in a contributing bucket";
      const ending = stale.kind === "stale" ? "is stale" : "is older than the lookback window";
      return unavailable(base, "stale_backlog", `The backlog reading for "${backlogName}"${where} ${ending}.`);
    }
  } else {
    const backlogState = typeof backlog.state === "string" ? backlog.state : null;
    const backlogSeen = timeOf(backlog.lastSeenAt);
    const kind = staleKind(backlogState, backlogSeen, from);
    if (kind === "stale") {
      return unavailable(base, "stale_backlog", `The backlog reading for "${backlogName}" is stale.`);
    }
    if (backlogState === "never_seen") {
      return unavailable(base, "backlog_missing", `No backlog reading has been recorded for "${backlogName}".`);
    }
    if (kind === "old") {
      return unavailable(base, "stale_backlog", `The backlog reading for "${backlogName}" is older than the lookback window.`);
    }
  }
  if (lastValue === null) {
    return unavailable(base, "backlog_missing", `No backlog reading is available for "${backlogName}".`);
  }

  if (lastValue < 0) return unavailable(base, "invalid_backlog", "The backlog cannot be negative.");
  const completionType = typeof completion.type === "string" ? completion.type : null;
  if (completionType !== null && completionType !== "counter") {
    return unavailable(base, "completion_not_counter", `Completion event "${completionName}" is a ${completionType}, not a counter.`, { backlog: lastValue });
  }
  if (arrival) {
    const arrivalType = typeof arrival.type === "string" ? arrival.type : null;
    if (arrivalType !== null && arrivalType !== "counter") {
      return unavailable(base, "arrival_not_counter", `Arrival event "${arrivalName}" is a ${arrivalType}, not a counter.`, { backlog: lastValue });
    }
  }
  if (coveredSeconds <= 0) {
    return unavailable(base, "insufficient_history", "Insufficient history to estimate completion rates over the lookback window.", { backlog: lastValue });
  }

  const completionSum = sumCounterMetric(completion, completionMetric, rateWindowFrom, rateWindowTo, compWindow);
  const arrivalSum = arrival && arrWindow ? sumCounterMetric(arrival, arrivalMetric, rateWindowFrom, rateWindowTo, arrWindow) : null;
  if ((completionSum !== null && completionSum < 0) || (arrivalSum !== null && arrivalSum < 0)) {
    return unavailable(base, "invalid_rate", "Completion and arrival counts must be nonnegative.", { backlog: lastValue });
  }
  const completionSeen = completion.activeBeforeWindow === true || hasHistory(completion, completionSum);
  const arrivalSeen = arrival ? arrival.activeBeforeWindow === true || hasHistory(arrival, arrivalSum) : false;
  const rateAssumption = complete
    ? "Rates are averages over the covered lookback window and assume completions continue at that rate."
    : `Rates are averages over the ${round(coveredSeconds, 3)} seconds of covered history, not the full requested lookback, and assume completions continue at that rate.`;

  // An already-empty queue needs no throughput; still keep rates numeric and report fresh zero separately.
  if (lastValue === 0) {
    const rawCompletion = completionSeen && completionSum !== null ? completionSum / coveredSeconds : 0;
    const rawArrival = arrival ? (arrivalSeen && arrivalSum !== null ? arrivalSum / coveredSeconds : 0) : null;
    const completionRate = round(rawCompletion);
    const arrivalRate = arrival ? round(rawArrival ?? 0) : null;
    const netDrainRate = round(rawCompletion - (rawArrival ?? 0));
    const assumptions = [
      rateAssumption,
      arrival
        ? "Net drain is completion rate minus arrival rate; both are assumed to continue."
        : "No arrival series was given; the forecast assumes no new work arrives.",
      "The fresh backlog reading is zero, so the queue is already complete.",
    ];
    return {
      ...base,
      status: "ok",
      available: true,
      draining: true,
      reason: null,
      reasonCode: null,
      backlog: 0,
      completionRate,
      arrivalRate,
      netDrainRate,
      estimatedRemainingSeconds: 0,
      completionAt: iso(to),
      assumptions,
    };
  }

  if (!completionSeen || completionSum === null) {
    return unavailable(base, "insufficient_history", "Insufficient completion history over the lookback window to estimate throughput.", { backlog: lastValue });
  }
  if (arrival && (!arrivalSeen || arrivalSum === null)) {
    return unavailable(base, "insufficient_history", "Insufficient arrival history over the lookback window to estimate arrivals.", { backlog: lastValue });
  }
  const rateIntervalMs = Math.max(INTERVALS[compWindow.interval], arrWindow ? INTERVALS[arrWindow.interval] : 0);
  const minimumHistoryMs = Math.min(rateIntervalMs, lookbackMs);
  if (coveredSeconds * 1000 < minimumHistoryMs) {
    return unavailable(
      base,
      "insufficient_history",
      `Insufficient covered history (${round(coveredSeconds, 3)}s); at least ${round(minimumHistoryMs / 1000, 3)}s are required to estimate a rate.`,
      { backlog: lastValue },
    );
  }

  const rawCompletion = completionSum / coveredSeconds;
  const rawArrival = arrival ? (arrivalSum ?? 0) / coveredSeconds : null;
  const completionRate = round(rawCompletion);
  const arrivalRate = arrival ? round(rawArrival ?? 0) : null;
  const rawNetDrain = rawCompletion - (rawArrival ?? 0);
  const netDrainRate = round(rawNetDrain);
  const assumptions = [
    rateAssumption,
    arrival
      ? "Net drain is completion rate minus arrival rate; both are assumed to continue."
      : "No arrival series was given; the forecast assumes no new work arrives.",
  ];

  if (rawNetDrain <= 0) {
    if (rawCompletion === 0) assumptions.push("No completions were recorded in the lookback window; consumers appear stalled.");
    assumptions.push("Arrivals meet or exceed completion throughput, so the backlog is not draining.");
    return {
      ...base,
      status: "non_draining",
      available: true,
      draining: false,
      reason: "Arrivals meet or exceed completion throughput; the backlog is not draining.",
      reasonCode: "non_draining",
      backlog: lastValue,
      completionRate,
      arrivalRate,
      netDrainRate,
      estimatedRemainingSeconds: null,
      completionAt: null,
      assumptions,
    };
  }

  const remaining = lastValue / rawNetDrain;
  if (!Number.isFinite(remaining) || !Number.isFinite(new Date(to + remaining * 1000).getTime())) {
    return unavailable(base, "forecast_out_of_range", "The estimated date exceeds the supported time range.", { backlog: lastValue });
  }
  const estimatedRemainingSeconds = round(remaining);
  return {
    ...base,
    status: "ok",
    available: true,
    draining: true,
    reason: null,
    reasonCode: null,
    backlog: lastValue,
    completionRate,
    arrivalRate,
    netDrainRate,
    estimatedRemainingSeconds,
    completionAt: new Date(to + remaining * 1000).toISOString(),
    assumptions,
  };
}
