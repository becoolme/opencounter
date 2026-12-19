import type { Interval, NameSummary, SeriesInclude } from "./store";
import type { ActiveAsk } from "./active";
import type { StatComparisonMode } from "./stats";

/**
 * A dashboard page in one request: everything the overview of a bucket or project shows, read
 * in one call to each bucket (two for a project, which first has to rank names across buckets).
 */

export const OVERVIEW_EVENT_CHARTS = 12;
export const OVERVIEW_NAMES = 200;
export const OVERVIEW_REASONS = 6;
export const OVERVIEW_RECENT = 8;
export const OVERVIEW_MARKS = 500;

export type SeriesAsk = { name: string | null; from: number; to: number; interval: Interval; offsetMinutes: number; include?: SeriesInclude[] };
type NamesAsk = { from: number; to: number; limit: number };
type ReasonsAsk = { name: string; from: number; to: number; limit: number };

/** What to read from one bucket; each part left out is not read. */
export interface OverviewAsk {
  series?: SeriesAsk;
  prev?: SeriesAsk;
  names?: NamesAsk;
  /** Compact rolling active-visitor summary, independent of the chart range. */
  active?: ActiveAsk & { asOf: number };
  uv?: SeriesAsk;
  uvNames?: NamesAsk;
  /** The built-in `$pv` event per UTC day, with its unique visitors, for its card. */
  pv?: SeriesAsk;
  /** Visitors over exactly [from, to), from raw events; for ranges too short for daily counts. */
  uvRange?: { from: number; to: number };
  marks?: { from: number; to: number; name: string | null; limit: number };
  recent?: { name: string | null; before: number | null; limit: number };
  stats?: { from: number; to: number; comparison?: { mode: StatComparisonMode; timeZone: string } };
  /** A series per name, each like `base` but for that name. */
  each?: { base: SeriesAsk; names: string[] };
  reasons?: ReasonsAsk;
  /**
   * One bucket alone: also chart its `count` top names and break down the reasons of the one
   * that failed most (or of `series.name`), so a single call answers the whole page.
   */
  top?: { count: number; reasons: number };
}

/** The name whose failure reasons a page shows: the one in focus, or else the one that failed most. */
/** Gauges charted besides the most frequent events, for their cards on the dashboard. */
export const OVERVIEW_GAUGES = 12;

/** The events whose series the overview returns: the most frequent ones, then gauges not among them. */
export function chartNames(names: NameSummary[], count = OVERVIEW_EVENT_CHARTS): string[] {
  const top = names.slice(0, count);
  const gauges = names.slice(count).filter((n) => n.type === "gauge").slice(0, OVERVIEW_GAUGES);
  return top.concat(gauges).map((n) => n.name);
}

export function failingName(names: NameSummary[], focus: string | null): NameSummary | null {
  const n = focus
    ? names.find((x) => x.name === focus)
    : names.filter((x) => x.type !== "gauge" && x.fail > 0).sort((a, b) => b.fail - a.fail)[0];
  return n && n.fail > 0 ? n : null;
}
