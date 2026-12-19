import { mergeTiming, type TimingStats } from "./histogram";
import { ROLLUP_TIERS } from "./retention";
import type { Freshness } from "./monitor";
import { combineSeriesCoverage, counts, type BreakdownRow, type Counts, type NameSummary, type PropKey, type SeriesCoverage, type SeriesInclude, type SeriesOptionalStats, type SeriesResult, type SeriesPoint } from "./store";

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
      resolution: "5m",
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
  return {
    type,
    interval: first.interval,
    // The coarsest any bucket had to use.
    resolution: ROLLUP_TIERS[Math.max(...list.map((s) => ROLLUP_TIERS.indexOf(s.resolution)))]!,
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
      return {
        name,
        type,
        ...sumCounts(rows),
      lastSeen: rows.map((r) => r.lastSeen).filter((v): v is string => v !== null).sort().at(-1) ?? null,
      ...mergeFreshness(rows),
        uniques: sumNullable(rows.map((r) => r.uniques)),
        timing: timing && rows.some((r) => r.type !== "timing" && r.total > 0) ? degradeTiming(timing) : timing,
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
      // JSON keeps "1", 1 and null apart.
      const k = JSON.stringify(row.key);
      const g = groups.get(k) ?? { key: row.key, total: 0, ok: 0, fail: 0, successRate: null, visitors: [] };
      g.total += row.total;
      g.ok += row.ok;
      g.fail += row.fail;
      // Buckets hash visitors with their own salts, so one person seen in two buckets counts twice.
      if (row.uniques !== undefined) hasUniques = true;
      g.visitors.push(row.uniques);
      groups.set(k, g);
    }
  }
  return [...groups.values()]
    .map(({ visitors, ...g }) => ({
      ...g,
      successRate: g.ok + g.fail === 0 ? null : g.ok / (g.ok + g.fail),
      ...(hasUniques ? { uniques: sumNullable(visitors) } : {}),
    }))
    .sort((a, b) => b.total - a.total || (JSON.stringify(a.key) < JSON.stringify(b.key) ? -1 : 1))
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
