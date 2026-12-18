import { LIMITS, type PropValue } from "./validate";

/**
 * Rolling active visitors: distinct visitors seen on the built-in `$pv` event (or another
 * explicit event) in the last few minutes. Active state is a short-lived, indexed table next to
 * the bucket's counts, independent of the historical chart range.
 */

export const ACTIVE_WINDOW_MS = 5 * 60_000;
/** The longest rolling window served. Also bounds how long active state is kept. */
export const MAX_ACTIVE_WINDOW_MS = 60 * 60_000;
/** The event counted when no event name is selected. */
export const ACTIVE_EVENT = "$pv";
/** Latest-page rows listed before the rest are added up under Other. */
export const MAX_ACTIVE_PAGES = 8;
/** State lives a little past the longest window for future observations and midnight overlap. */
export const ACTIVE_KEEP_MS = MAX_ACTIVE_WINDOW_MS + LIMITS.maxFutureMs + 60_000;
/** Near a UTC day boundary, an event also maps its visitor under the neighbouring day's salt. */
export const ACTIVE_OVERLAP_MS = MAX_ACTIVE_WINDOW_MS + LIMITS.maxFutureMs;
/** Rows removed per write when pruning expired active state. */
export const ACTIVE_PRUNE_BATCH = 5_000;

export interface ActiveAsk {
  name: string;
  windowMs: number;
  /** Count only visitors whose events carried a `distinctId`. */
  identifiedOnly: boolean;
}

export interface ActiveCoverage {
  /** The start of the part of the rolling window active state covers. */
  from: string;
  to: string;
  /** True when tracking covers the whole requested window. */
  complete: boolean;
}

export interface ActivePageRow {
  path: string;
  visitors: number;
}

export interface ActivePages {
  rows: ActivePageRow[];
  /** Visitors whose latest path did not fit in the rows above. */
  otherVisitors: number;
  /** Visitors whose latest matching event had no string `props.page`. */
  unknownVisitors: number;
}

/** The compact active field carried by an overview. */
export interface ActiveSummary {
  asOf: string;
  windowSeconds: number;
  activeVisitors: number;
  pageviews: number;
  coverage: ActiveCoverage;
}

export interface ActiveResult extends ActiveSummary {
  pages: ActivePages;
}

/** `window`: seconds, minutes or hours (`30s`, `5m`, `1h`), defaulting to 5m and capped at 1h. */
export function parseActiveWindow(raw: string | null): number | null {
  if (raw === null || raw === "") return ACTIVE_WINDOW_MS;
  const m = /^(\d{1,4})(s|m|h)$/.exec(raw);
  if (!m) return null;
  const ms = Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"];
  return ms >= 1_000 && ms <= MAX_ACTIVE_WINDOW_MS ? ms : null;
}

/** The `props.page` value a visitor's latest matching event contributes, or null when unknown. */
export function activePage(props: Record<string, PropValue> | null): string | null {
  const page = props?.page;
  if (typeof page !== "string") return null;
  const path = page.trim();
  return path ? path : null;
}

export function compactActive(a: ActiveResult): ActiveSummary {
  return { asOf: a.asOf, windowSeconds: a.windowSeconds, activeVisitors: a.activeVisitors, pageviews: a.pageviews, coverage: a.coverage };
}

/** A project's active field: sums its buckets' counts and keeps the narrowest coverage. */
export function mergeActiveSummaries(list: ActiveSummary[]): ActiveSummary | null {
  if (!list.length) return null;
  const first = list[0]!;
  return {
    asOf: first.asOf,
    windowSeconds: first.windowSeconds,
    activeVisitors: list.reduce((n, a) => n + a.activeVisitors, 0),
    pageviews: list.reduce((n, a) => n + a.pageviews, 0),
    coverage: {
      from: list.map((a) => a.coverage.from).sort().at(-1)!,
      to: first.coverage.to,
      complete: list.every((a) => a.coverage.complete),
    },
  };
}
