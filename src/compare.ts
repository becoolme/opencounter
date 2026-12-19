import { compareStatMetric, type MetricComparison } from "./merge";
import {
  statMetricValue,
  sumStatMetricParts,
  type StatMetric,
  type StatMetricParts,
  type StatDirection,
  type StatQuery,
} from "./stats";

export type MetricQuery = StatQuery & { metric: StatMetric };

export interface MetricWindowRead {
  value: number | null;
  parts: StatMetricParts;
  complete: boolean;
}

export interface MetricComparisonWindowRead extends MetricWindowRead {
  from: number;
  to: number;
}

export interface MetricComparisonRead {
  current: MetricWindowRead;
  windows: MetricComparisonWindowRead[];
}

export interface AggregatedMetricComparison {
  current: { value: number | null; complete: boolean };
  windows: { from: number; to: number; value: number | null; complete: boolean }[];
  comparison: MetricComparison;
}

function combinedWindow(query: MetricQuery, windows: MetricWindowRead[]): { value: number | null; complete: boolean } {
  const complete = windows.length > 0 && windows.every((w) => w.complete);
  if (!complete) return { value: null, complete: false };
  const parts = sumStatMetricParts(windows.map((w) => w.parts));
  return { value: statMetricValue(query.metric, query.status, parts), complete: true };
}

export function aggregateMetricComparison(
  query: MetricQuery,
  mode: "previous" | "yesterday" | "lastWeek" | "weekAverage",
  direction: StatDirection,
  reads: MetricComparisonRead[],
): AggregatedMetricComparison {
  if (!reads.length) throw new Error("A metric comparison needs at least one bucket");
  const current = combinedWindow(query, reads.map((r) => r.current));
  const windows = reads[0]!.windows.map((w, i) => {
    // A daylight-saving transition can collapse or reverse a shifted wall-clock interval;
    // do not turn an invalid baseline into a measured zero.
    if (w.to <= w.from) return { from: w.from, to: w.to, value: null, complete: false };
    const merged = combinedWindow(query, reads.map((r) => r.windows[i]!).filter(Boolean));
    return { from: w.from, to: w.to, value: merged.value, complete: merged.complete };
  });
  const comparison = compareStatMetric({
    mode,
    metric: query.metric,
    direction,
    current: current.value,
    windows,
    currentComplete: current.complete,
  });
  return { current, windows, comparison };
}

export function comparisonCaveats(q: {
  usesRaw: boolean;
  current: { value: number | null; complete: boolean };
  windows: { from: number; to: number; value: number | null; complete: boolean }[];
  comparison: MetricComparison;
}): string[] {
  const out: string[] = [];
  if (q.usesRaw) out.push("Property filters count raw events, so older coverage is limited by raw event retention.");
  if (q.windows.some((w) => w.to <= w.from)) {
    out.push("A daylight-saving transition makes a baseline window invalid; it is not compared.");
  }
  if (q.comparison.incomplete) {
    out.push("Kept history does not cover every window, so incomplete windows are not treated as zero.");
  } else if (q.comparison.baseline === null) {
    out.push("The baseline has no value for this metric, so no comparison delta is shown.");
  }
  if (q.comparison.baseline === 0 && q.comparison.unit === "percent") {
    out.push("The baseline is zero, so no relative change is shown.");
  }
  if (q.current.value === null) out.push("The current window has no value for this metric.");
  return out;
}
