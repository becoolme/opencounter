import { ROLLUP_TIERS } from "./retention";
import type { Freshness } from "./monitor";
import { counts, type BreakdownRow, type Counts, type NameSummary, type PropKey, type SeriesResult } from "./store";

/**
 * Adds up the answers of several buckets queried with the same parameters. Rates and averages
 * are worked out again from the sums, never averaged. A gauge's latest value is the sum of each
 * bucket's latest value, so a project shows, say, the users of all its apps together.
 */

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

/** Series from the same from, to, interval and offset, so their points line up one for one. */
export function mergeSeries(
  list: SeriesResult[],
  fallback: Pick<SeriesResult, "interval" | "from" | "to">,
): SeriesResult {
  const first = list[0];
  if (!first) return { ...fallback, ...UNMONITORED, type: "counter", resolution: "5m", points: [], summary: { ...sumCounts([]), uniques: null } };
  return {
    type: list.some((s) => s.type === "gauge") ? "gauge" : "counter",
    interval: first.interval,
    // The coarsest any bucket had to use.
    resolution: ROLLUP_TIERS[Math.max(...list.map((s) => ROLLUP_TIERS.indexOf(s.resolution)))]!,
    from: first.from,
    to: first.to,
    ...mergeFreshness(list),
    points: first.points.map((p, i) => ({
      start: p.start,
      ...sumCounts(list.map((s) => s.points[i] ?? p)),
      uniques: sumNullable(list.map((s) => s.points[i]?.uniques)),
    })),
    summary: { ...sumCounts(list.map((s) => s.summary)), uniques: sumNullable(list.map((s) => s.summary.uniques)) },
  };
}

export function mergeNames(list: NameSummary[][], limit: number): NameSummary[] {
  const groups = new Map<string, NameSummary[]>();
  for (const rows of list) {
    for (const row of rows) groups.set(row.name, [...(groups.get(row.name) ?? []), row]);
  }
  return [...groups.entries()]
    .map(([name, rows]) => {
      return {
        name,
        type: rows.some((r) => r.type === "gauge") ? ("gauge" as const) : ("counter" as const),
        ...sumCounts(rows),
        lastSeen: rows.map((r) => r.lastSeen).filter((v): v is string => v !== null).sort().at(-1) ?? null,
        ...mergeFreshness(rows),
        uniques: sumNullable(rows.map((r) => r.uniques)),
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
