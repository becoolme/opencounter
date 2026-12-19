import { MAX_QUERY_TIME, parseRange } from "./embed";
import { DAY, floorTo, INTERVALS, type Interval } from "./store";
import { LIMITS, PROP_KEY_RE, type PropValue } from "./validate";
import type { WebContext } from "./web";

/** The group every report dimension uses when a page view has no value for it. */
export const UNKNOWN_DIMENSION = "Unknown";

/** Bounded report reads: enough for interactive analysis, never an unbounded raw scan or grouping. */
export const REPORT_LIMITS = {
  /** Raw or archived `$pv` rows read in total for one report. */
  maxScanEvents: 50_000,
  /** Rows read in any one bucket, also bounding a single-bucket report. */
  maxScanEventsPerBucket: 25_000,
  /** Estimated size of the fields read in one bucket, kept under the 32 MiB one RPC result may have. */
  maxScanBytesPerBucket: 24 * 1024 * 1024,
  /** Archived events of any name one report may unpack, going by the counts stored with the objects. */
  maxArchiveEvents: 200_000,
  /** Compressed bytes of archive objects one report may fetch. */
  maxArchiveBytes: 32 * 1024 * 1024,
  /** Distinct dimension combinations after merging all buckets. */
  maxGroups: 5_000,
  /** Rows one page returns; cursoring can walk the rest. */
  maxRows: 100,
  /** Exact dimension filters in one report. */
  maxFilters: 5,
  /** Longest exact filter value; custom property strings can be this long. */
  maxFilterValueLength: LIMITS.maxPropStringLength,
  /** Aligned series points, matching the existing series endpoint. */
  maxPoints: 2000,
} as const;

export const REPORT_METRICS = ["pageviews", "visitors"] as const;
export type ReportMetric = (typeof REPORT_METRICS)[number];
export type ReportSource = "auto" | "raw" | "archive";
/** Built-in dimensions are strings; custom-property dimensions keep the stored scalar type. */
export type ReportDimensionValue = string | number | boolean;

export interface ReportDimensionDefinition {
  /** Canonical report dimension name. */
  name: string;
  /** Other accepted names for the same stored field. */
  aliases: string[];
  /** The normalized `$pv` field it reads. */
  field: keyof WebContext;
  description: string;
}

/** Built-in report dimensions. `prop:<key>` is the dynamic user-property dimension documented beside them. */
export const REPORT_DIMENSIONS: readonly ReportDimensionDefinition[] = [
  { name: "hostname", aliases: ["host"], field: "host", description: "Lowercase page hostname without userinfo or port" },
  { name: "pathname", aliases: ["path"], field: "path", description: "Case-sensitive page pathname without query or fragment" },
  { name: "route", aliases: [], field: "route", description: "Configured canonical route, falling back to the pathname" },
  { name: "source", aliases: [], field: "source", description: "Campaign source, external referrer host, direct or Unknown" },
  { name: "channel", aliases: [], field: "channel", description: "Campaign medium, referral, direct or Unknown" },
  { name: "referrer", aliases: ["referrer_host", "referrerHost"], field: "referrerHost", description: "External referrer host" },
  { name: "utm_source", aliases: ["utmSource"], field: "utmSource", description: "utm_source query parameter" },
  { name: "utm_medium", aliases: ["utmMedium"], field: "utmMedium", description: "utm_medium query parameter" },
  { name: "utm_campaign", aliases: ["utmCampaign", "campaign"], field: "utmCampaign", description: "utm_campaign query parameter" },
  { name: "utm_content", aliases: ["utmContent"], field: "utmContent", description: "utm_content query parameter" },
  { name: "utm_term", aliases: ["utmTerm"], field: "utmTerm", description: "utm_term query parameter" },
  { name: "country", aliases: [], field: "country", description: "ISO 3166-1 alpha-2 country code" },
  { name: "region", aliases: [], field: "region", description: "Region name or code" },
  { name: "browser", aliases: [], field: "browser", description: "Browser family" },
  { name: "os", aliases: [], field: "os", description: "Operating system family" },
  { name: "device", aliases: [], field: "device", description: "desktop, mobile, tablet or bot" },
  { name: "language", aliases: [], field: "language", description: "First normalized language tag" },
  { name: "viewport", aliases: ["viewport_band"], field: "viewport", description: "Viewport width band: sm, md, lg or xl" },
];

/** A dimension in one query. `name` is the spelling the caller used and the rows return. */
export interface ReportDimensionRef {
  name: string;
  /** Canonical deduplication key; `prop:<key>` for user properties. */
  canonical: string;
  field: keyof WebContext | null;
  propKey: string | null;
}

export interface ReportFilter {
  ref: ReportDimensionRef;
  /** Dimension scalar to match; `Unknown` also matches a missing value. */
  value: ReportDimensionValue;
  /** The exact scalar the caller supplied, echoed in the response. */
  input: string | number | boolean | null;
}

export interface WebReportQuery {
  from: number;
  to: number;
  interval: Interval;
  /** UTC offset at `from`; for a named zone this is its effective offset there. */
  offsetMinutes: number;
  /** Response label: UTC, a fixed UTC offset, or the canonical IANA zone name. */
  timezone: string;
  /** Canonical IANA zone when the caller asked for one; null for UTC/fixed offsets. */
  timeZoneName: string | null;
  metrics: ReportMetric[];
  dimensions: ReportDimensionRef[];
  filters: ReportFilter[];
  /** Filter object exactly as normalized input, for echoing in the response. */
  filterInput: Record<string, string | number | boolean | null>;
  limit: number;
  cursor: string | null;
  source: ReportSource;
  /** Time parameters as the caller supplied them, so a cursor survives an unchanged relative range. */
  timeInput: { range: string | null; from: string | null; to: string | null };
}

/**
 * The event slice reports aggregate: only the `web` fields, properties and visitor the query needs.
 * It is aggregate input only and never leaves the bucket/API boundary.
 */
export interface WebReportEventRow {
  id: number;
  ts: number;
  distinctId: string | null;
  visitor: string | null;
  props: Record<string, PropValue> | null;
  web: Partial<WebContext> | null;
}

/** The stored `$pv` fields one report reads, so a scan carries nothing else. */
export interface WebReportFields {
  web: (keyof WebContext)[];
  props: string[];
  visitors: boolean;
}

export function webReportFields(query: Pick<WebReportQuery, "metrics" | "dimensions" | "filters">): WebReportFields {
  const refs = [...query.dimensions, ...query.filters.map((filter) => filter.ref)];
  return {
    web: [...new Set(refs.flatMap((ref) => (ref.field === null ? [] : [ref.field])))],
    props: [...new Set(refs.flatMap((ref) => (ref.propKey === null ? [] : [ref.propKey])))],
    visitors: query.metrics.includes("visitors"),
  };
}

export class ReportError extends Error {
  constructor(
    readonly code: "report_cost_exceeded" | "report_cardinality_exceeded",
    message: string,
  ) {
    super(message);
    this.name = "ReportError";
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function dimensionList(): string {
  return [...REPORT_DIMENSIONS.map((d) => d.name), "prop:<key>"].join(", ");
}

/** Resolves a report dimension or property dimension, or returns the validation error. */
export function reportDimension(rawName: string): ReportDimensionRef | string {
  const name = rawName.trim();
  if (!name) return "dimension names must not be empty";
  if (name.startsWith("prop:")) {
    const key = name.slice(5);
    if (!PROP_KEY_RE.test(key)) return `dimension "${name}" must name a property key of 1-50 letters, digits, _ or -`;
    return { name, canonical: `prop:${key}`, field: null, propKey: key };
  }
  const found = REPORT_DIMENSIONS.find((d) => d.name === name || d.aliases.includes(name));
  if (!found) return `Unknown dimension "${name}"; use ${dimensionList()}`;
  return { name, canonical: found.name, field: found.field, propKey: null };
}

function timezoneLabel(offsetMinutes: number): string {
  if (offsetMinutes === 0) return "UTC";
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

function timeParam(raw: string, key: string): number | string {
  const t = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
  return Math.abs(t) <= MAX_QUERY_TIME ? t : `${key} must be milliseconds since the epoch or an ISO 8601 time`;
}

interface TimeZoneChoice {
  offsetMinutes: number;
  timezone: string;
  timeZoneName: string | null;
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = zoneFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    zoneFormatters.set(timeZone, formatter);
  }
  return formatter;
}

function zonedParts(timeZone: string, at: number): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts: Record<string, number> = {};
  for (const part of zoneFormatter(timeZone).formatToParts(at)) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour!,
    minute: parts.minute!,
    second: parts.second!,
  };
}

/** Milliseconds to add to a UTC instant for its wall time in `timeZone` at that instant. */
function timeZoneOffsetMs(timeZone: string, at: number): number {
  const zoned = zonedParts(timeZone, at);
  const secondAt = Math.floor(at / 1000) * 1000;
  return Date.UTC(zoned.year, zoned.month - 1, zoned.day, zoned.hour, zoned.minute, zoned.second) - secondAt;
}

export function namedTimeZoneOffsetMinutes(timeZone: string, at: number): number {
  return timeZoneOffsetMs(timeZone, at) / 60_000;
}

function fixedOffsetMinutes(raw: string): number | null {
  // An unencoded "+" arrives as a space, as in the existing series endpoint.
  const m = /^([+\- ])(\d{2}):?(\d{2})$/.exec(raw);
  const minutes = m ? Number(m[2]) * 60 + Number(m[3]) : NaN;
  if (!m || Number(m[3]) >= 60 || minutes > 14 * 60 || minutes % 5 !== 0) return null;
  return (m[1] === "-" ? -1 : 1) * minutes;
}

/** `tz`/`timezone`: a fixed UTC offset, or an IANA zone whose DST rules are followed for day boundaries. */
function timezoneParam(raw: string | null, at: number): TimeZoneChoice | string {
  if (!raw || raw === "Z" || raw === "UTC") return { offsetMinutes: 0, timezone: "UTC", timeZoneName: null };
  const fixed = fixedOffsetMinutes(raw);
  if (fixed !== null) return { offsetMinutes: fixed, timezone: timezoneLabel(fixed), timeZoneName: null };
  if (raw.length > 64 || /[\u0000-\u001f\u007f\uffff]/.test(raw)) return "tz must be a UTC offset such as +08:00, -05:00 or +05:30, or an IANA timezone";
  try {
    const canonical = zoneFormatter(raw).resolvedOptions().timeZone;
    if (!canonical) throw new Error("no timezone");
    zoneFormatter(canonical);
    return { offsetMinutes: timeZoneOffsetMs(canonical, at) / 60_000, timezone: canonical, timeZoneName: canonical };
  } catch {
    return "tz must be a UTC offset such as +08:00, -05:00 or +05:30, or an IANA timezone";
  }
}

function scalarDimensionValue(value: string | number | boolean | null, prop: boolean): ReportDimensionValue | { error: string } {
  if (!prop && typeof value !== "string" && value !== null) return { error: "built-in dimension filters must be strings or null" };
  if (value === null) return UNKNOWN_DIMENSION;
  if (typeof value !== "string") return value;
  if (value.length > REPORT_LIMITS.maxFilterValueLength) return { error: `filter values must be at most ${REPORT_LIMITS.maxFilterValueLength} characters` };
  return value;
}

/**
 * Whether a window is far over the point limit, worked out before any point is allocated. Named-zone
 * day boundaries can add one point around a transition; reportPointStarts is exact.
 */
function tooManyPoints(from: number, to: number, interval: Interval): boolean {
  return (to - from) / INTERVALS[interval] > REPORT_LIMITS.maxPoints + 2;
}

/** Time-window fields every bounded web report shares. */
export interface ReportTimeQuery {
  from: number;
  to: number;
  interval: Interval;
  /** UTC offset at `from`; for a named zone this is its effective offset there. */
  offsetMinutes: number;
  /** Response label: UTC, a fixed UTC offset, or the canonical IANA zone name. */
  timezone: string;
  /** Canonical IANA zone when the caller asked for one; null for UTC/fixed offsets. */
  timeZoneName: string | null;
  /** Time parameters as the caller supplied them, so a cursor survives an unchanged relative range. */
  timeInput: { range: string | null; from: string | null; to: string | null };
}

/**
 * Parses the shared report window, interval and zone. A string is the validation error. This is
 * deliberately independent of the router so REST and MCP use the same contract.
 */
export function parseReportTimeQuery(q: URLSearchParams, now: number): ReportTimeQuery | string {
  let interval: Interval = "1h";
  if (q.has("interval")) {
    const raw = q.get("interval")!;
    const aliased = raw === "hour" ? "1h" : raw === "day" ? "1d" : raw;
    if (!Object.hasOwn(INTERVALS, aliased)) return `interval must be one of ${Object.keys(INTERVALS).join(", ")}`;
    interval = aliased as Interval;
  }

  const to = q.has("to") ? timeParam(q.get("to")!, "to") : now + 1;
  if (typeof to === "string") return to;
  let back = interval === "1d" ? 30 * DAY : DAY;
  if (q.has("range")) {
    const parsed = parseRange(q.get("range")!);
    if (parsed === null) return "range must look like 30m, 6h, 24h or 7d (at most 400d)";
    back = parsed;
  }
  const from = q.has("from") ? timeParam(q.get("from")!, "from") : to - back;
  if (typeof from === "string") return from;
  if (from >= to) return "from must be before to";
  if (tooManyPoints(from, to, interval)) {
    return `At most ${REPORT_LIMITS.maxPoints} points; narrow the range or use a larger interval`;
  }

  if (q.has("tz") && q.has("timezone")) return "pass tz or timezone, not both";
  const zone = timezoneParam(q.get("tz") ?? q.get("timezone"), from);
  if (typeof zone === "string") return zone;
  return {
    from,
    to,
    interval,
    offsetMinutes: zone.offsetMinutes,
    timezone: zone.timezone,
    timeZoneName: zone.timeZoneName,
    timeInput: { range: q.get("range"), from: q.get("from"), to: q.get("to") },
  };
}

/**
 * Parses the public web-report query. The return type is deliberately independent of the router so
 * REST and MCP use the same contract; a string is the validation error.
 */
export function parseWebReportQuery(q: URLSearchParams, now: number): WebReportQuery | string {
  const time = parseReportTimeQuery(q, now);
  if (typeof time === "string") return time;
  const { from, to, interval } = time;

  const metrics: ReportMetric[] = [];
  for (const part of (q.get("metrics") ?? "pageviews,visitors").split(",")) {
    const token = part.trim();
    if (!(REPORT_METRICS as readonly string[]).includes(token)) {
      return token ? `Unknown metric "${token}"; use ${REPORT_METRICS.join(", ")}` : `metrics must be a comma-separated list of ${REPORT_METRICS.join(", ")}`;
    }
    if (!metrics.includes(token as ReportMetric)) metrics.push(token as ReportMetric);
  }
  if (!metrics.length) return `metrics must name at least one of ${REPORT_METRICS.join(", ")}`;

  const dimensions: ReportDimensionRef[] = [];
  const dimensionKeys = new Set<string>();
  if (q.has("by") && q.get("by") !== "") {
    for (const part of q.get("by")!.split(",")) {
      const ref = reportDimension(part);
      if (typeof ref === "string") return ref;
      if (dimensionKeys.has(ref.canonical)) return `dimension "${ref.name}" is already in the breakdown`;
      dimensionKeys.add(ref.canonical);
      dimensions.push(ref);
    }
    if (dimensions.length > 2) return "by takes at most two dimensions, such as source,path";
  }

  const filters: ReportFilter[] = [];
  const filterInput: Record<string, string | number | boolean | null> = {};
  const rawFilters = q.get("filters");
  if (rawFilters !== null && rawFilters !== "") {
    let obj: unknown;
    try {
      obj = JSON.parse(rawFilters);
    } catch {
      return "filters must be a JSON object of exact dimension values";
    }
    if (!isObject(obj)) return "filters must be a JSON object of exact dimension values";
    const entries = Object.entries(obj);
    if (entries.length > REPORT_LIMITS.maxFilters) return `filters takes at most ${REPORT_LIMITS.maxFilters} dimensions`;
    const filterKeys = new Set<string>();
    for (const [key, raw] of entries) {
      const ref = reportDimension(key);
      if (typeof ref === "string") return ref;
      if (filterKeys.has(ref.canonical)) return `filters names "${key}" more than once`;
      filterKeys.add(ref.canonical);
      if (
        raw !== null &&
        typeof raw !== "boolean" &&
        typeof raw !== "string" &&
        !(typeof raw === "number" && Number.isFinite(raw))
      ) {
        return `filters.${key} must be a string, number, boolean or null`;
      }
      const value = scalarDimensionValue(raw as string | number | boolean | null, ref.propKey !== null);
      if (typeof value === "object") return `filters.${key} ${value.error}`;
      filters.push({ ref, value, input: raw as string | number | boolean | null });
      filterInput[key] = raw as string | number | boolean | null;
    }
  }

  const limitRaw = q.get("limit");
  const limit = limitRaw === null ? 20 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > REPORT_LIMITS.maxRows) {
    return `limit must be an integer from 1 to ${REPORT_LIMITS.maxRows}`;
  }

  const source = q.get("source") ?? "auto";
  if (source !== "auto" && source !== "raw" && source !== "archive") return 'source must be "auto", "raw" or "archive"';

  const built: WebReportQuery = {
    ...time,
    metrics,
    dimensions,
    filters,
    filterInput,
    limit,
    cursor: q.get("cursor"),
    source,
  };
  if (reportPointStarts(built).length > REPORT_LIMITS.maxPoints) {
    return `At most ${REPORT_LIMITS.maxPoints} points; narrow the range or use a larger interval`;
  }
  return built;
}

/** The value a stored event has for a report dimension, with missing values in the Unknown group. */
export function reportDimensionValue(event: WebReportEventRow, dimension: ReportDimensionRef): ReportDimensionValue {
  if (dimension.propKey !== null) {
    const value = event.props && Object.hasOwn(event.props, dimension.propKey) ? event.props[dimension.propKey] : null;
    if (value === null || value === undefined) return UNKNOWN_DIMENSION;
    return value;
  }
  const value = dimension.field ? event.web?.[dimension.field] : null;
  if (value === null || value === undefined) return UNKNOWN_DIMENSION;
  return value;
}

function matches(event: WebReportEventRow, filters: ReportFilter[]): boolean {
  return filters.every((filter) => reportDimensionValue(event, filter.ref) === filter.value);
}

interface CountAccumulator {
  pageviews: number;
  visitors: Set<string>;
}

export interface WebReportRowCounts {
  key: string;
  values: ReportDimensionValue[];
  dimensions: Record<string, ReportDimensionValue>;
  pageviews: number;
  visitors: number;
}

/** Per-bucket aggregate counts. Series slots are aligned the same way for every bucket in a report. */
export interface WebReportPart {
  summary: { pageviews: number; visitors: number };
  points: { pageviews: number; visitors: number }[];
  rows: WebReportRowCounts[];
}

const newCount = (): CountAccumulator => ({ pageviews: 0, visitors: new Set() });

function visitorOf(event: WebReportEventRow): string | null {
  return event.distinctId !== null ? `d:${event.distinctId}` : event.visitor;
}

function zonedDateStart(timeZone: string, dateUTC: number): number | null {
  const wallTime = (at: number) => at + timeZoneOffsetMs(timeZone, at);
  // Probe both sides so both offsets are available when midnight is repeated or skipped.
  const candidates = [...new Set([-DAY, 0, DAY].map((delta) => dateUTC - timeZoneOffsetMs(timeZone, dateUTC + delta)))]
    .sort((a, b) => a - b);
  const midnight = candidates.find((at) => wallTime(at) === dateUTC);
  if (midnight !== undefined) return midnight;

  // In a forward gap, the attempted midnight instants straddle the transition. Find the
  // first instant with a wall time on or after midnight; a skipped date has no such instant
  // before the next civil date.
  let lo = candidates[0]!;
  let hi = candidates[candidates.length - 1]!;
  if (wallTime(lo) >= dateUTC || wallTime(hi) < dateUTC) return null;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (wallTime(mid) < dateUTC) lo = mid;
    else hi = mid;
  }
  return wallTime(hi) < dateUTC + DAY ? hi : null;
}

/**
 * Aligned point starts in the query's fixed UTC offset or named timezone; the first can start
 * before `from`, as in series. Named-zone `1d` points follow local midnights across DST, so they
 * are aligned instants but not always exactly 24 hours apart.
 */
export function reportPointStarts(query: Pick<WebReportQuery, "from" | "to" | "interval" | "offsetMinutes" | "timeZoneName">): number[] {
  if (query.interval === "1d" && query.timeZoneName) {
    const zoned = zonedParts(query.timeZoneName, query.from);
    let date = Date.UTC(zoned.year, zoned.month - 1, zoned.day);
    const starts: number[] = [];
    for (let guard = 0; guard < REPORT_LIMITS.maxPoints + 2; guard++) {
      const start = zonedDateStart(query.timeZoneName, date);
      date += DAY;
      if (start === null) continue;
      if (start >= query.to) break;
      starts.push(start);
    }
    return starts;
  }
  const size = INTERVALS[query.interval];
  const offset = query.offsetMinutes * 60_000;
  const first = floorTo(query.from + offset, size) - offset;
  const starts: number[] = [];
  for (let at = first; at < query.to; at += size) starts.push(at);
  return starts;
}

/** The aligned point an instant belongs to. Starts are ascending; the first may precede `from`. */
export function reportPointIndex(starts: number[], ts: number): number {
  let lo = 0;
  let hi = starts.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (starts[mid]! <= ts) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * Aggregates one bucket's filtered `$pv` rows. Summary visitors are counted independently of any
 * grouped rows; grouped visitors are independent per row, so one person can appear in several rows.
 */
export function aggregateWebReportEvents(events: WebReportEventRow[], query: WebReportQuery): WebReportPart {
  const size = INTERVALS[query.interval];
  const offset = query.offsetMinutes * 60_000;
  const starts = reportPointStarts(query);
  const first = starts[0] ?? floorTo(query.from + offset, size) - offset;
  const points = starts.map(newCount);
  const summary = newCount();
  const groups = new Map<string, CountAccumulator & { values: ReportDimensionValue[]; dimensions: Record<string, ReportDimensionValue> }>();
  const countVisitors = query.metrics.includes("visitors");

  for (const event of events) {
    if (event.ts < query.from || event.ts >= query.to || !matches(event, query.filters)) continue;
    const visitor = visitorOf(event);
    summary.pageviews += 1;
    if (countVisitors && visitor) summary.visitors.add(visitor);
    const index =
      query.timeZoneName && query.interval === "1d"
        ? reportPointIndex(starts, event.ts)
        : Math.floor((floorTo(event.ts + offset, size) - offset - first) / size);
    const point = points[index];
    if (point) {
      point.pageviews += 1;
      if (countVisitors && visitor) point.visitors.add(visitor);
    }

    if (!query.dimensions.length) continue;
    const values = query.dimensions.map((dimension) => reportDimensionValue(event, dimension));
    const key = JSON.stringify(values);
    let group = groups.get(key);
    if (!group) {
      if (groups.size >= REPORT_LIMITS.maxGroups) {
        throw new ReportError(
          "report_cardinality_exceeded",
          `The breakdown has more than ${REPORT_LIMITS.maxGroups} dimension combinations; narrow the range or filters`,
        );
      }
      group = {
        ...newCount(),
        values,
        dimensions: Object.fromEntries(query.dimensions.map((dimension, i) => [dimension.name, values[i]!])),
      };
      groups.set(key, group);
    }
    group.pageviews += 1;
    if (countVisitors && visitor) group.visitors.add(visitor);
  }

  const finish = (acc: CountAccumulator) => ({ pageviews: acc.pageviews, visitors: acc.visitors.size });
  return {
    summary: finish(summary),
    points: points.map(finish),
    rows: [...groups.entries()].map(([key, group]) => ({
      key,
      values: group.values,
      dimensions: group.dimensions,
      pageviews: group.pageviews,
      visitors: group.visitors.size,
    })),
  };
}

/**
 * Adds already-aggregated buckets together. Visitor counts deliberately add across buckets because
 * their daily salts are bucket-scoped; one person seen in two buckets counts once in each.
 */
export function mergeWebReportParts(parts: WebReportPart[]): WebReportPart {
  const first = parts[0];
  const empty: WebReportPart = { summary: { pageviews: 0, visitors: 0 }, points: [], rows: [] };
  if (!first) return empty;
  const out: WebReportPart = {
    summary: { pageviews: 0, visitors: 0 },
    points: first.points.map(() => ({ pageviews: 0, visitors: 0 })),
    rows: [],
  };
  const rows = new Map<string, WebReportRowCounts>();
  for (const part of parts) {
    out.summary.pageviews += part.summary.pageviews;
    out.summary.visitors += part.summary.visitors;
    part.points.forEach((point, i) => {
      const merged = out.points[i];
      if (!merged) return;
      merged.pageviews += point.pageviews;
      merged.visitors += point.visitors;
    });
    for (const row of part.rows) {
      let merged = rows.get(row.key);
      if (!merged) {
        if (rows.size >= REPORT_LIMITS.maxGroups) {
          throw new ReportError(
            "report_cardinality_exceeded",
            `The breakdown has more than ${REPORT_LIMITS.maxGroups} dimension combinations across these buckets; narrow the range or filters`,
          );
        }
        merged = { ...row };
        rows.set(row.key, merged);
      } else {
        merged.pageviews += row.pageviews;
        merged.visitors += row.visitors;
      }
    }
  }
  out.rows = [...rows.values()];
  return out;
}

/** Deterministic order across the scalar types a custom-property dimension can carry. */
function compareDimensionValues(a: ReportDimensionValue, b: ReportDimensionValue): number {
  if (a === b) return 0;
  const rank = (value: ReportDimensionValue) => (typeof value === "string" ? 0 : typeof value === "number" ? 1 : 2);
  const diff = rank(a) - rank(b);
  if (diff) return diff;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return a < b ? -1 : 1;
}

/** Deterministic row order: the requested metrics descending, then every dimension value ascending. */
export function sortWebReportRows(rows: WebReportRowCounts[], query: WebReportQuery): WebReportRowCounts[] {
  return [...rows].sort((a, b) => {
    for (const metric of query.metrics) {
      const diff = b[metric] - a[metric];
      if (diff) return diff;
    }
    for (let i = 0; i < query.dimensions.length; i++) {
      const diff = compareDimensionValues(a.values[i] ?? UNKNOWN_DIMENSION, b.values[i] ?? UNKNOWN_DIMENSION);
      if (diff) return diff;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

function canonicalQuery(query: WebReportQuery, scope: string): string {
  return JSON.stringify({
    scope,
    time: {
      range: query.timeInput.range,
      from: query.timeInput.from === null ? null : String(query.from),
      to: query.timeInput.to === null ? null : String(query.to),
    },
    interval: query.interval,
    offsetMinutes: query.timeZoneName ? null : query.offsetMinutes,
    timeZoneName: query.timeZoneName,
    metrics: query.metrics,
    dimensions: query.dimensions.map((d) => [d.canonical, d.name]),
    filters: query.filters.map((f) => JSON.stringify([f.ref.canonical, f.ref.name, f.value])).sort(),
    limit: query.limit,
    source: query.source,
  });
}

/** A small synchronous fingerprint for detecting a cursor reused with another query. */
function fingerprint(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export interface ReportCursor {
  offset: number;
  /** The absolute window of the first page, so a relative range does not drift while paging. */
  from: number;
  to: number;
}

export function encodeReportCursor(offset: number, query: WebReportQuery, scope = ""): string {
  return `wr_${offset.toString(36)}_${fingerprint(canonicalQuery(query, scope))}_${query.from.toString(36)}_${query.to.toString(36)}`;
}

/** Reads a cursor for the identical query, or returns a validation error. */
export function decodeReportCursor(raw: string | null, query: WebReportQuery, scope = ""): ReportCursor | string {
  if (raw === null || raw === "") return { offset: 0, from: query.from, to: query.to };
  const match = /^wr_([1-9a-z][0-9a-z]*)_([0-9a-f]{8})_(-?[0-9a-z]+)_(-?[0-9a-z]+)$/.exec(raw);
  if (!match) return "cursor is not a web-report cursor";
  if (match[2] !== fingerprint(canonicalQuery(query, scope))) return "cursor belongs to a different report query";
  const offset = Number.parseInt(match[1]!, 36);
  const from = Number.parseInt(match[3]!, 36);
  const to = Number.parseInt(match[4]!, 36);
  if (!Number.isSafeInteger(offset) || offset <= 0 || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) {
    return "cursor does not carry a valid page and report window";
  }
  // The window is the caller's input too: it must be one this query could have had.
  const fromPinned = query.timeInput.from !== null;
  const toPinned = query.timeInput.to !== null;
  if (
    Math.abs(from) > MAX_QUERY_TIME ||
    Math.abs(to) > MAX_QUERY_TIME ||
    (fromPinned && from !== query.from) ||
    (toPinned && to !== query.to) ||
    (!fromPinned && to - from !== query.to - query.from)
  ) {
    return "cursor does not match the report window of this query";
  }
  if (tooManyPoints(from, to, query.interval)) return `At most ${REPORT_LIMITS.maxPoints} points; narrow the range or use a larger interval`;
  return { offset, from, to };
}

/** Only the metrics the caller asked for, in a point, row or summary. */
export function reportMetrics(query: WebReportQuery, counts: { pageviews: number; visitors: number }): Partial<Record<ReportMetric, number>> {
  return Object.fromEntries(query.metrics.map((metric) => [metric, counts[metric]]));
}
