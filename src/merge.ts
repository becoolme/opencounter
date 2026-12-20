import { mergeTiming, type TimingStats } from "./histogram";
import { ROLLUP_TIERS } from "./retention";
import type { Freshness } from "./monitor";
import { combineSeriesCoverage, counts, mixedKinds, normalizeKinds, type BreakdownRow, type Counts, type NameSummary, type PropKey, type RawScanErrorInfo, type SeriesCoverage, type SeriesInclude, type SeriesOptionalStats, type SeriesResult, type SeriesPoint } from "./store";
import { statMetricValue, type StatComparisonMode, type StatDirection, type StatMetric, type StatMetricParts } from "./stats";

/**
 * Adds up the answers of several buckets queried with the same parameters. Rates and averages
 * are worked out again from the sums, never averaged. A gauge's latest value is the sum of each
 * bucket's latest value, so a project shows, say, the users of all its apps together.
 */

/** Marks a merged timing summary unusable for percentiles when another type shares the name. */
function degradeTiming(t: TimingStats): TimingStats {
  return { ...t, p50: null, p95: null, p99: null, approximate: false, incompatible: true, bins: {} };
}

export function sumCounts(list: Counts[]): Counts {
  const sum = { total: 0, ok: 0, fail: 0, value_sum: 0, value_count: 0 };
  let last: number | null = null;
  for (const c of list) {
    if (c.lastValue !== null) last = (last ?? 0) + c.lastValue;
    sum.total += c.total;
    sum.ok += c.ok;
    sum.fail += c.fail;
    sum.value_sum += c.valueSum;
    sum.value_count += c.valueCount;
  }
  return counts(sum, last);
}

/**
 * Unique visitors of several buckets: their sum, so a person seen by two buckets counts twice.
 * Null when no bucket has a number.
 */
export function sumNullable(list: (number | null | undefined)[]): number | null {
  let sum: number | null = null;
  for (const n of list) if (n !== null && n !== undefined) sum = (sum ?? 0) + n;
  return sum;
}

const UNMONITORED: Freshness = { expectedIntervalMs: null, graceMs: null, lastSeenAt: null, staleAt: null, state: "unmonitored" };

function mergeFreshness(rows: Freshness[]): Freshness {
  const monitored = rows.filter((r) => r.expectedIntervalMs !== null);
  if (!monitored.length) {
    const seen = rows.map((r) => r.lastSeenAt).filter((v): v is string => v !== null).sort();
    return { ...UNMONITORED, lastSeenAt: seen.at(-1) ?? null };
  }
  const seen = monitored.map((r) => r.lastSeenAt).filter((v): v is string => v !== null).sort();
  const stale = monitored.map((r) => r.staleAt).filter((v): v is string => v !== null).sort();
  const state = monitored.every((r) => r.state === "never_seen")
    ? ("never_seen" as const)
    : monitored.some((r) => r.state === "stale" || r.state === "never_seen")
      ? ("stale" as const)
      : ("fresh" as const);
  return {
    lastSeenAt: seen[0] ?? null,
    staleAt: stale[0] ?? null,
    state,
    expectedIntervalMs: Math.min(...monitored.map((r) => r.expectedIntervalMs!)),
    graceMs: Math.min(...monitored.map((r) => r.graceMs ?? 0)),
  };
}

/** Optional fields requested for a series, inferred from returned points when not passed explicitly. */
function includedMetrics(include: SeriesInclude[], items: SeriesOptionalStats[]): Set<SeriesInclude> {
  const out = new Set(include);
  if (out.size) return out;
  for (const item of items) {
    if ("submissionCount" in item) out.add("submissionCount");
    if ("valueMin" in item) out.add("valueMin");
    if ("valueMax" in item) out.add("valueMax");
  }
  return out;
}

/** Merges optional submission counts and extrema from several buckets. */
function mergeOptional(list: (SeriesOptionalStats & Counts)[], include: SeriesInclude[]): SeriesOptionalStats {
  const wanted = includedMetrics(include, list);
  const wantSubmission = wanted.has("submissionCount");
  const wantMin = wanted.has("valueMin");
  const wantMax = wanted.has("valueMax");
  if (!wantSubmission && !wantMin && !wantMax) return {};
  const states: SeriesCoverage[] = [];
  let submissions = 0;
  let min: number | null = null;
  let max: number | null = null;
  for (const item of list) {
    // An empty bucket contributes no evidence about legacy rows in other buckets.
    // A zero-valued counter is a real sample, even when its weighted total is zero.
    if (item.coverage || item.submissionCount || item.total || item.valueCount) {
      states.push(item.coverage ?? "complete");
    }
    if (wantSubmission && typeof item.submissionCount === "number" && Number.isFinite(item.submissionCount)) submissions += item.submissionCount;
    if (wantMin && typeof item.valueMin === "number" && Number.isFinite(item.valueMin)) {
      min = min === null ? item.valueMin : Math.min(min, item.valueMin);
    }
    if (wantMax && typeof item.valueMax === "number" && Number.isFinite(item.valueMax)) {
      max = max === null ? item.valueMax : Math.max(max, item.valueMax);
    }
  }
  const coverage = combineSeriesCoverage(states);
  const out: SeriesOptionalStats = {};
  if (wantSubmission) out.submissionCount = coverage === "unavailable" ? null : submissions;
  if (wantMin) out.valueMin = coverage === "unavailable" ? null : min;
  if (wantMax) out.valueMax = coverage === "unavailable" ? null : max;
  if (coverage !== "complete") out.coverage = coverage;
  return out;
}

/** Series from the same from, to, interval and offset, so their points line up one for one. */
export function mergeSeries(
  list: SeriesResult[],
  fallback: Pick<SeriesResult, "interval" | "from" | "to">,
  include: SeriesInclude[] = [],
): SeriesResult {
  const first = list[0];
  if (!first) {
    return {
      ...fallback,
      ...UNMONITORED,
      type: "counter",
      mixed: false,
      kinds: [],
      resolution: "5m",
      countsFrom: null,
      points: [],
      summary: { ...sumCounts([]), ...mergeOptional([], include), uniques: null, timing: null },
    };
  }
  const type = list.some((s) => s.type === "timing") ? "timing" : list.some((s) => s.type === "gauge") ? "gauge" : "counter";
  const timingOf = (get: (s: SeriesResult) => SeriesPoint | SeriesResult["summary"], total: (s: SeriesResult) => number): TimingStats | null => {
    if (type !== "timing") return null;
    const merged = mergeTiming(list.map((s) => (s.type === "timing" ? get(s).timing : null)));
    if (!merged) return null;
    // Another bucket stored the same name with a different type: do not pass off its data as timing.
    return list.some((s) => s.type !== "timing" && total(s) > 0) ? degradeTiming(merged) : merged;
  };
  const countsFrom = list
    .map((s) => (s.countsFrom ? Date.parse(s.countsFrom) : 0))
    .reduce((acc, at) => Math.max(acc, at), 0);
  const kinds = normalizeKinds(list.flatMap((s) => s.kinds ?? []));
  return {
    type,
    mixed: list.some((s) => s.mixed) || mixedKinds(kinds),
    kinds,
    interval: first.interval,
    // The coarsest any bucket had to use.
    resolution: ROLLUP_TIERS[Math.max(...list.map((s) => ROLLUP_TIERS.indexOf(s.resolution)))]!,
    countsFrom: countsFrom ? new Date(countsFrom).toISOString() : null,
    from: first.from,
    to: first.to,
    ...mergeFreshness(list),
    points: first.points.map((p, i) => {
      const items = list.map((s) => s.points[i] ?? p);
      return {
        start: p.start,
        ...sumCounts(items),
        ...mergeOptional(items, include),
        uniques: sumNullable(list.map((s) => s.points[i]?.uniques)),
        timing: timingOf((s) => s.points[i] ?? p, (s) => s.points[i]?.total ?? 0),
      };
    }),
    summary: {
      ...sumCounts(list.map((s) => s.summary)),
      ...mergeOptional(
        list.map((s) => s.summary),
        include,
      ),
      uniques: sumNullable(list.map((s) => s.summary.uniques)),
      timing: timingOf((s) => s.summary, (s) => s.summary.total),
    },
  };
}

export function mergeNames(list: NameSummary[][], limit: number): NameSummary[] {
  const groups = new Map<string, NameSummary[]>();
  for (const rows of list) {
    for (const row of rows) groups.set(row.name, [...(groups.get(row.name) ?? []), row]);
  }
  return [...groups.entries()]
    .map(([name, rows]) => {
      const type = rows.some((r) => r.type === "timing") ? ("timing" as const) : rows.some((r) => r.type === "gauge") ? ("gauge" as const) : ("counter" as const);
      const timing = type === "timing" ? mergeTiming(rows.map((r) => (r.type === "timing" ? r.timing : null))) : null;
      const kinds = normalizeKinds(rows.flatMap((r) => r.kinds ?? []));
      return {
        name,
        type,
        mixed: rows.some((r) => r.mixed) || mixedKinds(kinds),
        kinds,
        ...sumCounts(rows),
      lastSeen: rows.map((r) => r.lastSeen).filter((v): v is string => v !== null).sort().at(-1) ?? null,
      ...mergeFreshness(rows),
        uniques: sumNullable(rows.map((r) => r.uniques)),
        timing: timing && rows.some((r) => r.type !== "timing" && r.total > 0) ? degradeTiming(timing) : timing,
        reasonCount: Math.max(0, ...rows.map((r) => r.reasonCount ?? 0)),
      };
    })
    .sort((a, b) => b.total - a.total || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, limit);
}

export function mergeBreakdown(list: BreakdownRow[][], limit: number): BreakdownRow[] {
  const groups = new Map<string, BreakdownRow & { visitors: (number | null | undefined)[] }>();
  let hasUniques = false;
  for (const rows of list) {
    for (const row of rows) {
      // JSON keeps "1", 1 and null apart; the grouped other row stays apart from a real "other".
      const k = JSON.stringify([row.key, row.other === true]);
      const g = groups.get(k) ?? { key: row.key, total: 0, ok: 0, fail: 0, successRate: null, visitors: [], ...(row.other ? { other: true as const } : {}) };
      g.total += row.total;
      g.ok += row.ok;
      g.fail += row.fail;
      // Buckets hash visitors with their own salts, so one person seen in two buckets counts twice.
      if (row.uniques !== undefined) hasUniques = true;
      g.visitors.push(row.uniques);
      groups.set(k, g);
    }
  }
  const orderKey = (row: BreakdownRow) => JSON.stringify([row.key, row.other === true]);
  return [...groups.values()]
    .map(({ visitors, ...g }) => ({
      ...g,
      successRate: g.ok + g.fail === 0 ? null : g.ok / (g.ok + g.fail),
      ...(hasUniques ? { uniques: sumNullable(visitors) } : {}),
    }))
    .sort((a, b) => {
      if (b.total !== a.total) return b.total - a.total;
      const ka = orderKey(a);
      const kb = orderKey(b);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    })
    .slice(0, limit);
}

export function mergePropKeys(list: PropKey[][], limit: number): PropKey[] {
  const totals = new Map<string, number>();
  for (const keys of list) for (const k of keys) totals.set(k.key, (totals.get(k.key) ?? 0) + k.total);
  return [...totals.entries()]
    .map(([key, total]) => ({ key, total }))
    .sort((a, b) => b.total - a.total || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, limit);
}

/** A baseline window with the metric's value in it and whether the stored data covers all of it. */
export interface ComparisonWindowValue {
  from: number;
  to: number;
  value: number | null;
  complete: boolean;
}

/** How a stat's current value compares with its baseline. */
export interface MetricComparison {
  baseline: number | null;
  difference: number | null;
  /** Relative change as a ratio (`0.25` is +25%); always null for rates, which use percentage points. */
  relative: number | null;
  unit: "percent" | "percentage-points";
  /** True when the movement is in the direction the stat calls better; null for neutral or no movement. */
  favorable: boolean | null;
  /** True when retention does not cover the current or every baseline window. */
  incomplete: boolean;
}

/**
 * Combines a current metric value with the values of its baseline windows. Incomplete or missing
 * windows make the baseline unavailable rather than letting partial history look like zero. Rates
 * use percentage-point differences and no relative percentage; other metrics use the absolute
 * baseline as denominator so a negative baseline cannot invert the direction of the change.
 */
export function compareStatMetric(q: {
  mode: StatComparisonMode;
  metric: StatMetric;
  direction: StatDirection;
  current: number | null;
  windows: ComparisonWindowValue[];
  /** Whether stored data covers the current window; true unless the caller says otherwise. */
  currentComplete?: boolean;
}): MetricComparison {
  const complete = (q.currentComplete ?? true) && q.windows.length > 0 && q.windows.every((w) => w.complete && w.to > w.from);
  let baseline: number | null = null;
  if (complete && q.windows.every((w) => w.value !== null)) {
    const values = q.windows.map((w) => w.value!);
    baseline = q.mode === "weekAverage" ? values.reduce((a, b) => a + b, 0) / values.length : values[0]!;
  }
  const difference = q.current !== null && baseline !== null ? q.current - baseline : null;
  const unit = q.metric === "successRate" ? ("percentage-points" as const) : ("percent" as const);
  const relative = unit === "percent" && difference !== null && baseline !== 0 ? difference! / Math.abs(baseline!) : null;
  const favorable =
    difference === null || difference === 0 || q.direction === "neutral"
      ? null
      : q.direction === "higher"
        ? difference > 0
        : difference < 0;
  return { baseline, difference, relative, unit, favorable, incomplete: !complete };
}

/**
 * The value of one series point or summary under a metric, or null when it has none. A series carries a gauge's reading
 * forward into slots that received none; such a slot has no reading of its own, as on charts.
 */
export function metricValue(row: Counts, metric: StatMetric): number | null {
  const value =
    metric === "successRate"
      ? row.successRate
      : metric === "valueSum"
        ? row.valueSum
        : metric === "valueAvg"
          ? row.valueAvg
          : metric === "lastValue"
            ? row.valueCount
              ? row.lastValue
              : null
            : metric === "ok"
              ? row.ok
              : metric === "fail"
                ? row.fail
                : row.total;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Relative distance within which two sums or averages of fractions count as equal: rounding in a
 * sum of a million readings stays below it. Whole numbers are exact, so they are never blurred.
 */
const FLOAT_NOISE = 1e-10;

/** Whether two values differ by no more than floating-point noise. */
export function sameWithinNoise(a: number, b: number): boolean {
  if (Number.isSafeInteger(a) && Number.isSafeInteger(b)) return a === b;
  return Math.abs(a - b) <= FLOAT_NOISE * Math.max(Math.abs(a), Math.abs(b));
}

/** `value - center`, or exactly 0 when only floating-point noise separates them. */
export function deviation(value: number, center: number): number {
  return sameWithinNoise(value, center) ? 0 : value - center;
}

/** Median of a non-empty list, without mutating it. */
export function median(values: number[]): number {
  if (!values.length) throw new Error("median needs at least one value");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Median absolute deviation from `center` (itself the median when omitted). */
export function medianAbsoluteDeviation(values: number[], center = median(values)): number {
  return median(values.map((v) => Math.abs(deviation(v, center))));
}

/** Mean absolute deviation from `center` (the median when omitted); 0 only when every value equals it. */
export function meanAbsoluteDeviation(values: number[], center = median(values)): number {
  return values.reduce((sum, v) => sum + Math.abs(deviation(v, center)), 0) / values.length;
}

export interface SeriesWindowAggregate {
  value: number | null;
  /**
   * Evidence count for the metric: accepted submissions for counts, outcomes for rates,
   * numeric values for value metrics and gauge readings. Null when historical rollups do not know it
   * for every row.
   */
  samples: number | null;
  /** Accepted event entries in the window, or null when the stored rollups know none or only some of them. */
  submissionCount: number | null;
  slots: { expected: number; present: number; missing: number };
  /** Present slots over expected slots in the aligned window. */
  coverage: number;
  /** False when a slot in the aligned lattice is absent. */
  complete: boolean;
  parts: StatMetricParts;
}

/**
 * Re-derives a metric over whole aligned series slots. Rates and averages are derived after their
 * numerators and denominators are added, never by averaging point values. `from` and `to` must be
 * slot boundaries of the lattice the points came from.
 */
export function aggregateSeriesPoints(points: SeriesPoint[], metric: StatMetric, from: number, to: number, intervalMs: number, countsFrom: number | null = null): SeriesWindowAggregate {
  const expected = Math.max(0, Math.round((to - from) / intervalMs));
  const byStart = new Map<number, SeriesPoint>();
  for (const point of points) {
    const at = Date.parse(point.start);
    if (Number.isFinite(at)) byStart.set(at, point);
  }
  const parts: StatMetricParts = { total: 0, ok: 0, fail: 0, valueSum: 0, valueCount: 0, lastValue: null };
  let present = 0;
  let submissionCount: number | null = 0;
  for (let i = 0; i < expected; i++) {
    const at = from + i * intervalMs;
    if (countsFrom !== null && at < countsFrom) continue;
    const point = byStart.get(at);
    if (!point) continue;
    present++;
    parts.total += point.total;
    parts.ok += point.ok;
    parts.fail += point.fail;
    parts.valueSum += point.valueSum;
    parts.valueCount += point.valueCount;
    // Without a reading in the slot, lastValue is only carried over from an earlier one.
    if (point.valueCount && point.lastValue !== null) parts.lastValue = point.lastValue;
    if (submissionCount !== null) {
      // Partial coverage counts only the rows that recorded submissions, which understates the slot.
      if (point.coverage !== "partial" && typeof point.submissionCount === "number" && Number.isFinite(point.submissionCount)) submissionCount += point.submissionCount;
      else submissionCount = null;
    }
  }
  const missing = Math.max(0, expected - present);
  const samples =
    metric === "successRate"
      ? parts.ok + parts.fail
      : metric === "valueSum" || metric === "valueAvg"
        ? parts.valueCount
        : metric === "lastValue"
          ? parts.valueCount
          : submissionCount;
  return {
    // A partial sum is not the window's value: missing or pre-coverage slots are unknown, not zero.
    value: missing === 0 ? statMetricValue(metric, "all", parts) : null,
    samples,
    submissionCount,
    slots: { expected, present, missing },
    coverage: expected ? present / expected : 0,
    complete: expected > 0 && missing === 0,
    parts,
  };
}

export interface PairedMetricPoint {
  start: string;
  left: number;
  right: number;
}

export interface MetricSeriesGap {
  /** First excluded slot, inclusive. */
  from: string;
  /** End of the last excluded slot, exclusive. */
  to: string;
  slots: number;
  reasons: string[];
}

export interface MetricPairAlignment {
  pairs: PairedMetricPoint[];
  gaps: MetricSeriesGap[];
  slotCount: number;
  /** Slots at a partial edge of the requested wall-clock window. */
  partialSlots: number;
  /** Slots where retention coverage is incomplete on either side. */
  incompleteCoverageSlots: number;
}

export interface ValuePoint {
  start: string;
  value: number | null;
  /** False when count retention does not cover this slot, so a stored zero is not evidence. */
  complete?: boolean;
  /** True when the slot is cut off by the start or end of the requested wall-clock window. */
  partial?: boolean;
}

/**
 * Aligns two metric value series on the lattice requested from the API and pairs only slots where
 * both have finite values. Excluded slots are coalesced into deterministic gap ranges so a missing
 * point or a null metric is visible instead of silently becoming zero.
 */
export function alignValuePairs(
  leftPoints: ValuePoint[],
  rightPoints: ValuePoint[],
  from: number,
  to: number,
  intervalMs: number,
): MetricPairAlignment {
  const points = (list: ValuePoint[]) => {
    const map = new Map<number, ValuePoint>();
    for (const point of list) {
      const at = Date.parse(point.start);
      if (Number.isFinite(at)) map.set(at, point);
    }
    return map;
  };
  const left = points(leftPoints);
  const right = points(rightPoints);
  const pairs: PairedMetricPoint[] = [];
  const gaps: MetricSeriesGap[] = [];
  let open: { from: number; to: number; slots: number; reasons: string[] } | null = null;
  const close = () => {
    if (!open) return;
    gaps.push({ from: new Date(open.from).toISOString(), to: new Date(open.to + intervalMs).toISOString(), slots: open.slots, reasons: open.reasons });
    open = null;
  };
  const exclude = (at: number, reasons: string[]) => {
    if (open && open.to + intervalMs === at) {
      open.to = at;
      open.slots++;
      for (const reason of reasons) if (!open.reasons.includes(reason)) open.reasons.push(reason);
    } else {
      close();
      open = { from: at, to: at, slots: 1, reasons: [...new Set(reasons)] };
    }
  };
  const first = Math.floor(from / intervalMs) * intervalMs;
  let slotCount = 0;
  let partialSlots = 0;
  let incompleteCoverageSlots = 0;
  for (let at = first; at < to; at += intervalMs) {
    slotCount++;
    const hasLeft = left.has(at);
    const hasRight = right.has(at);
    const lp = hasLeft ? left.get(at)! : null;
    const rp = hasRight ? right.get(at)! : null;
    const leftComplete = lp !== null && lp.complete !== false;
    const rightComplete = rp !== null && rp.complete !== false;
    const leftPartial = lp?.partial === true;
    const rightPartial = rp?.partial === true;
    if (leftPartial || rightPartial) partialSlots++;
    if (lp?.complete === false || rp?.complete === false) incompleteCoverageSlots++;
    const lv = leftComplete && !leftPartial ? lp!.value : null;
    const rv = rightComplete && !rightPartial ? rp!.value : null;
    if (lv !== null && rv !== null && Number.isFinite(lv) && Number.isFinite(rv)) {
      close();
      pairs.push({ start: new Date(at).toISOString(), left: lv, right: rv });
      continue;
    }
    const reasons: string[] = [];
    if (!lp) reasons.push("missing-left-point");
    else {
      if (!leftComplete) reasons.push("incomplete-left-coverage");
      if (leftPartial) reasons.push("partial-left-slot");
      if (leftComplete && !leftPartial && (lv === null || !Number.isFinite(lv))) reasons.push("missing-left-value");
    }
    if (!rp) reasons.push("missing-right-point");
    else {
      if (!rightComplete) reasons.push("incomplete-right-coverage");
      if (rightPartial) reasons.push("partial-right-slot");
      if (rightComplete && !rightPartial && (rv === null || !Number.isFinite(rv))) reasons.push("missing-right-value");
    }
    exclude(at, reasons);
  }
  close();
  return { pairs, gaps, slotCount, partialSlots, incompleteCoverageSlots };
}

export interface PearsonResult {
  coefficient: number | null;
  leftConstant: boolean;
  rightConstant: boolean;
}

/** Pearson's product-moment coefficient. An input constant within floating-point noise has none. */
export function pearsonCorrelation(pairs: PairedMetricPoint[]): PearsonResult {
  const n = pairs.length;
  if (!n) return { coefficient: null, leftConstant: false, rightConstant: false };
  const lx = pairs.reduce((sum, p) => sum + p.left, 0) / n;
  const rx = pairs.reduce((sum, p) => sum + p.right, 0) / n;
  let leftSS = 0;
  let rightSS = 0;
  let cross = 0;
  for (const p of pairs) {
    const l = p.left - lx;
    const r = p.right - rx;
    leftSS += l * l;
    rightSS += r * r;
    cross += l * r;
  }
  const constant = (values: number[], ss: number) =>
    ss === 0 || sameWithinNoise(values.reduce((a, b) => Math.min(a, b)), values.reduce((a, b) => Math.max(a, b)));
  const leftConstant = constant(pairs.map((p) => p.left), leftSS);
  const rightConstant = constant(pairs.map((p) => p.right), rightSS);
  if (leftConstant || rightConstant) return { coefficient: null, leftConstant, rightConstant };
  const coefficient = Math.max(-1, Math.min(1, cross / Math.sqrt(leftSS * rightSS)));
  return { coefficient, leftConstant, rightConstant };
}

/** A baseline window as the stats API returns it, with ISO times. */
export interface StatComparisonWindow {
  from: string;
  to: string;
  value: number | null;
  complete: boolean;
}

/** A stat's comparison as the stats API returns it. */
export interface StatComparison extends MetricComparison {
  mode: StatComparisonMode;
  windows: StatComparisonWindow[];
  scanError?: RawScanErrorInfo;
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

function wallTime(w: WallClock): number {
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second, w.millisecond);
}

function sameWallTime(a: WallClock, b: WallClock): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.second === b.second &&
    a.millisecond === b.millisecond
  );
}

function zonedParts(format: Intl.DateTimeFormat, ts: number): WallClock {
  const parts = new Map(format.formatToParts(ts).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.get("year")),
    month: Number(parts.get("month")),
    day: Number(parts.get("day")),
    hour: Number(parts.get("hour")) % 24,
    minute: Number(parts.get("minute")),
    second: Number(parts.get("second")),
    // Wall-clock milliseconds are the same in every zone; the formatter does not carry them.
    millisecond: ((ts % 1000) + 1000) % 1000,
  };
}

/** How far the time zone's wall clock is ahead of UTC at `ts`, in milliseconds. */
function zoneOffsetMs(format: Intl.DateTimeFormat, ts: number): number {
  return wallTime(zonedParts(format, ts)) - ts;
}

function zonedCandidate(format: Intl.DateTimeFormat, target: WallClock): { utc: number; matches: boolean } {
  const wall = wallTime(target);
  let utc = wall - zoneOffsetMs(format, wall);
  for (let i = 0; i < 4; i++) {
    const next = wall - zoneOffsetMs(format, utc);
    if (next === utc) break;
    utc = next;
  }
  return { utc, matches: sameWallTime(zonedParts(format, utc), target) };
}

/**
 * The UTC time of a wall-clock time in `format`'s zone. Ambiguous times use their first occurrence;
 * times skipped by a daylight-saving transition use the first valid time after them.
 */
function utcFromZoned(format: Intl.DateTimeFormat, target: WallClock): number {
  const first = zonedCandidate(format, target);
  if (first.matches) return first.utc;
  const wall = wallTime(target);
  for (let add = 60_000; add <= 3 * 3_600_000; add += 60_000) {
    const shifted = new Date(wall + add);
    const later: WallClock = {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
      millisecond: shifted.getUTCMilliseconds(),
    };
    const candidate = zonedCandidate(format, later);
    if (candidate.matches) return candidate.utc;
  }
  return first.utc;
}

/** One formatter per zone per isolate: building one for every shifted window costs measurable CPU. */
const zoneFormats = new Map<string, Intl.DateTimeFormat>();

function zoneFormat(timeZone: string): Intl.DateTimeFormat {
  let format = zoneFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    zoneFormats.set(timeZone, format);
  }
  return format;
}

/**
 * `ts` moved by whole calendar days in `timeZone`, keeping its wall-clock time. Unlike adding
 * 24 hours, this follows daylight-saving transitions; a partial day still ends at the same time
 * of day rather than being completed.
 */
export function shiftCalendarDays(ts: number, days: number, timeZone: string): number {
  const format = zoneFormat(timeZone);
  const p = zonedParts(format, ts);
  const shifted = new Date(wallTime({ ...p, day: p.day + days }));
  return utcFromZoned(format, {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    millisecond: shifted.getUTCMilliseconds(),
  });
}

/**
 * Baseline windows for a comparison mode. `previous` is exactly the same length immediately
 * before; the daily modes keep both endpoints at the same wall-clock times one or seven calendar
 * days earlier in the dashboard's time zone (or on each of the previous seven days). Thus an
 * incomplete day is cut off at the same time of day in the baseline instead of compared with a
 * whole historical day.
 */
export function comparisonWindows(mode: StatComparisonMode, from: number, to: number, timeZone: string): { from: number; to: number }[] {
  if (mode === "off") return [];
  if (mode === "previous") return [{ from: from - (to - from), to: from }];
  const days = mode === "yesterday" ? [1] : mode === "lastWeek" ? [7] : [1, 2, 3, 4, 5, 6, 7];
  return days.map((n) => ({ from: shiftCalendarDays(from, -n, timeZone), to: shiftCalendarDays(to, -n, timeZone) }));
}

type RangeVisitors = { total: number; names: { name: string; uniques: number }[] };

/**
 * Visitors over a range across buckets, added up, so a person seen by two buckets counts twice
 * as the daily counts do. Null when no bucket counted them or one could not.
 */
export function rangeVisitors(list: (RangeVisitors | null | undefined)[]): RangeVisitors | null {
  if (!list.length || list.some((v) => !v)) return null;
  const names = new Map<string, number>();
  let total = 0;
  for (const v of list as RangeVisitors[]) {
    total += v.total;
    for (const n of v.names) names.set(n.name, (names.get(n.name) ?? 0) + n.uniques);
  }
  return { total, names: [...names].map(([name, uniques]) => ({ name, uniques })).sort((a, b) => b.uniques - a.uniques) };
}
