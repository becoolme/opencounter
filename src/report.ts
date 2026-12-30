import { MAX_QUERY_TIME, parseRange } from "./embed";
import { DAY, floorTo, INTERVALS, type Interval } from "./store";
import { LIMITS, PROP_KEY_RE, type PropValue } from "./validate";
import type { WebContext } from "./web";
import { Column, GroupMembers, NEW_IN_GROUP, NEW_IN_POINT, NEW_IN_REPORT, NumberMap, StringTable, VisitorCounter } from "./report-table";
import type { StoredVisitSession } from "./sessions";

/** The group every report dimension uses when a page view has no value for it. */
export const UNKNOWN_DIMENSION = "Unknown";

/** Bounded report reads: enough for interactive analysis, never an unbounded raw scan or grouping. */
export const REPORT_LIMITS = {
  /** Rows read in total for one web or conversion report, a bounded piece at a time. */
  maxWebReportEvents: 2_000_000,
  /** Rows read in total for one engagement report. */
  maxScanEvents: 50_000,
  /**
   * Raw rows a web or conversion report reads from one bucket for one piece it aggregates: one UTC
   * day over more than 24 hours, the whole range otherwise. They are read a page at a time.
   */
  maxDayScanEvents: 1_000_000,
  /** Rows held at once from one bucket: one page of a web or conversion report, all of an engagement report. */
  maxScanEventsPerBucket: 25_000,
  /** Estimated size of the fields held at once from one bucket, kept under the 32 MiB one RPC result may have. */
  maxScanBytesPerBucket: 24 * 1024 * 1024,
  /** Estimated size of one page of derived visits, read before the rows. */
  maxVisitBytes: 16 * 1024 * 1024,
  /** What a report may hold of the visitors and visits it already counted, beside a page of rows. */
  maxHeldBytes: 64 * 1024 * 1024,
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

export const REPORT_METRICS = ["pageviews", "visitors", "visits", "views_per_visit", "visit_duration", "bounce_rate"] as const;
export type ReportMetric = (typeof REPORT_METRICS)[number];
export type ReportSource = "auto" | "raw" | "archive";
/** Built-in dimensions are strings; custom-property dimensions keep the stored scalar type. */
export type ReportDimensionValue = string | number | boolean;

export interface ReportDimensionDefinition {
  /** Canonical report dimension name. */
  name: string;
  /** Other accepted names for the same stored field. */
  aliases: string[];
  /** The normalized `$pv` field it reads; null for a field carried by the visit itself. */
  field: keyof WebContext | null;
  /** Visit-only dimension carried by session derivation. */
  visitField?: "entryPath" | "exitPath";
  /** Whether a finalized visit preserves this acquisition field from its first page view. */
  acquisition?: boolean;
  description: string;
}

/** Built-in report dimensions. `prop:<key>` is the dynamic user-property dimension documented beside them. */
export const REPORT_DIMENSIONS: readonly ReportDimensionDefinition[] = [
  { name: "hostname", aliases: ["host"], field: "host", description: "Lowercase page hostname without userinfo or port" },
  { name: "pathname", aliases: ["path"], field: "path", description: "Case-sensitive page pathname without query or fragment" },
  { name: "route", aliases: [], field: "route", description: "Configured canonical route, falling back to the pathname" },
  { name: "source", aliases: [], field: "source", acquisition: true, description: "Campaign source, external referrer host, direct or Unknown" },
  { name: "channel", aliases: [], field: "channel", acquisition: true, description: "Campaign medium, referral, direct or Unknown" },
  { name: "referrer", aliases: ["referrer_host", "referrerHost"], field: "referrerHost", acquisition: true, description: "External referrer host" },
  { name: "utm_source", aliases: ["utmSource"], field: "utmSource", acquisition: true, description: "utm_source query parameter" },
  { name: "utm_medium", aliases: ["utmMedium"], field: "utmMedium", acquisition: true, description: "utm_medium query parameter" },
  { name: "utm_campaign", aliases: ["utmCampaign", "campaign"], field: "utmCampaign", acquisition: true, description: "utm_campaign query parameter" },
  { name: "utm_content", aliases: ["utmContent"], field: "utmContent", acquisition: true, description: "utm_content query parameter" },
  { name: "utm_term", aliases: ["utmTerm"], field: "utmTerm", acquisition: true, description: "utm_term query parameter" },
  { name: "country", aliases: [], field: "country", description: "ISO 3166-1 alpha-2 country code" },
  { name: "region", aliases: [], field: "region", description: "Region name or code" },
  { name: "city", aliases: [], field: "city", description: "City name; add country to tell cities of the same name apart" },
  { name: "browser", aliases: [], field: "browser", description: "Browser family" },
  { name: "browser_version", aliases: ["browserVersion"], field: "browserVersion", description: "Browser family and major version, such as Chrome 126" },
  { name: "os", aliases: [], field: "os", description: "Operating system family" },
  { name: "os_version", aliases: ["osVersion"], field: "osVersion", description: "Operating system and version, such as iOS 17.5; only the family when the browser hides the version" },
  { name: "device", aliases: [], field: "device", description: "desktop, mobile, tablet or bot" },
  { name: "language", aliases: [], field: "language", description: "First normalized language tag" },
  { name: "viewport", aliases: ["viewport_band"], field: "viewport", description: "Viewport width band: sm, md, lg or xl" },
  { name: "entry_path", aliases: ["entryPath", "entry_page", "landing_path", "entry"], field: null, visitField: "entryPath", description: "Path where the finalized visit started" },
  { name: "exit_path", aliases: ["exitPath", "exit_page", "exit"], field: null, visitField: "exitPath", description: "Path of the finalized visit's last page view" },
];

/** A dimension in one query. `name` is the spelling the caller used and the rows return. */
export interface ReportDimensionRef {
  name: string;
  /** Canonical deduplication key; `prop:<key>` for user properties. */
  canonical: string;
  field: keyof WebContext | null;
  propKey: string | null;
  visitField: "entryPath" | "exitPath" | null;
  acquisition: boolean;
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
  /** The read time that decides whether a visit has finalized; sessions still open then are excluded. */
  asOf: number;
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
  /** The scanned event name, materialized when event metadata is requested. */
  name?: string;
  distinctId: string | null;
  visitor: string | null;
  props: Record<string, PropValue> | null;
  web: Partial<WebContext> | null;
  /** Populated only for scans that ask for event metadata, such as conversion matching. */
  type?: "counter" | "gauge" | "timing" | null;
  /** Populated only for scans that ask for event metadata, such as conversion matching. */
  expectedIntervalMs?: number | null;
}

/** The stored `$pv` fields one report reads, so a scan carries nothing else. */
export interface WebReportFields {
  web: (keyof WebContext)[];
  props: string[];
  visitors: boolean;
  /** Join type and monitoring metadata for ordinary-interaction matching. */
  eventMeta?: boolean;
}

export function webReportFields(query: Pick<WebReportQuery, "metrics" | "dimensions" | "filters">): WebReportFields {
  const refs = [...query.dimensions, ...query.filters.map((filter) => filter.ref)];
  return {
    web: [...new Set(refs.flatMap((ref) => (ref.field === null ? [] : [ref.field])))],
    props: [...new Set(refs.flatMap((ref) => (ref.propKey === null ? [] : [ref.propKey])))],
    visitors: query.metrics.includes("visitors"),
  };
}

/** Whether a query needs derived visits for session metrics or visit-attributed dimensions. */
export function webReportUsesVisits(query: Pick<WebReportQuery, "metrics" | "dimensions" | "filters">): boolean {
  if (query.metrics.some((metric) => metric !== "pageviews" && metric !== "visitors")) return true;
  const refs = [...query.dimensions, ...query.filters.map((filter) => filter.ref)];
  return refs.some((ref) => ref.visitField !== null || ref.acquisition);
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
    return { name, canonical: `prop:${key}`, field: null, propKey: key, visitField: null, acquisition: false };
  }
  const found = REPORT_DIMENSIONS.find((d) => d.name === name || d.aliases.includes(name));
  if (!found) return `Unknown dimension "${name}"; use ${dimensionList()}`;
  return { name, canonical: found.name, field: found.field, propKey: null, visitField: found.visitField ?? null, acquisition: found.acquisition === true };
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
    asOf: now,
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

/** Aggregate counts behind a point, row or summary, including the numerators rates are derived from. */
export interface WebReportCounts {
  pageviews: number;
  visitors: number;
  visits: number;
  /** Total page views of the visits in `visits`, including activity outside a filtered slice. */
  visitPageviews: number;
  /** Total milliseconds from first activity to last qualifying activity of the visits in `visits`. */
  visitDurationMs: number;
  /** Visits with one page view and no qualifying interaction. */
  bouncedVisits: number;
  views_per_visit: number | null;
  /** Mean duration in seconds; null when there are no finalized visits. */
  visit_duration: number | null;
  bounce_rate: number | null;
}

export interface WebReportRowCounts extends WebReportCounts {
  key: string;
  values: ReportDimensionValue[];
  dimensions: Record<string, ReportDimensionValue>;
}

/** Per-bucket aggregate counts. Series slots are aligned the same way for every bucket in a report. */
export interface WebReportPart {
  summary: WebReportCounts;
  points: WebReportCounts[];
  rows: WebReportRowCounts[];
}

function emptyCounts(): WebReportCounts {
  return {
    pageviews: 0,
    visitors: 0,
    visits: 0,
    visitPageviews: 0,
    visitDurationMs: 0,
    bouncedVisits: 0,
    views_per_visit: null,
    visit_duration: null,
    bounce_rate: null,
  };
}

function deriveRates(counts: WebReportCounts): WebReportCounts {
  counts.views_per_visit = counts.visits ? counts.visitPageviews / counts.visits : null;
  counts.visit_duration = counts.visits ? counts.visitDurationMs / counts.visits / 1000 : null;
  counts.bounce_rate = counts.visits ? counts.bouncedVisits / counts.visits : null;
  return counts;
}

function addCountTotals(to: WebReportCounts, from: WebReportCounts): WebReportCounts {
  to.pageviews += from.pageviews;
  to.visitors += from.visitors;
  to.visits += from.visits;
  to.visitPageviews += from.visitPageviews;
  to.visitDurationMs += from.visitDurationMs;
  to.bouncedVisits += from.bouncedVisits;
  return deriveRates(to);
}

/**
 * Whether visitors count once per UTC day and add up over days, rather than once over the range.
 * Anonymous hashes change daily anyway; over more than a day identified visitors follow them, so
 * every UTC day can be aggregated alone and the days added.
 */
export function reportCountsVisitorsDaily(query: Pick<WebReportQuery, "from" | "to">): boolean {
  return query.to - query.from > DAY;
}

export function visitorOf(event: WebReportEventRow, daily: boolean): string | null {
  if (event.distinctId === null) return event.visitor;
  return daily ? `d:${Math.floor(event.ts / DAY)}:${event.distinctId}` : `d:${event.distinctId}`;
}

type AttributionField = "source" | "channel" | "referrerHost" | "utmSource" | "utmMedium" | "utmCampaign" | "utmContent" | "utmTerm" | "entryPath" | "exitPath";
/** What a visit lends its rows as dimension values. */
export type VisitAttribution = Record<AttributionField, string | null>;

const ATTRIBUTION_FIELDS: readonly string[] = ["source", "channel", "referrerHost", "utmSource", "utmMedium", "utmCampaign", "utmContent", "utmTerm", "entryPath", "exitPath"] satisfies AttributionField[];

/** The acquisition value a finalized visit preserves; null for a field that is not acquisition. */
export function sessionAcquisitionValue(session: VisitAttribution, field: keyof WebContext): string | null {
  switch (field) {
    case "source": return session.source;
    case "channel": return session.channel;
    case "referrerHost": return session.referrerHost;
    case "utmSource": return session.utmSource;
    case "utmMedium": return session.utmMedium;
    case "utmCampaign": return session.utmCampaign;
    case "utmContent": return session.utmContent;
    case "utmTerm": return session.utmTerm;
    default: return null;
  }
}

/** The value an event has for a report dimension, with visit attribution when one is finalized. */
export function reportDimensionValue(event: WebReportEventRow, dimension: ReportDimensionRef, session?: VisitAttribution): ReportDimensionValue {
  if (dimension.propKey !== null) {
    const value = event.props && Object.hasOwn(event.props, dimension.propKey) ? event.props[dimension.propKey] : null;
    if (value === null || value === undefined) return UNKNOWN_DIMENSION;
    return value;
  }
  if (dimension.visitField !== null) {
    const value = session?.[dimension.visitField];
    return value === null || value === undefined || value === "" ? UNKNOWN_DIMENSION : value;
  }
  if (dimension.acquisition && session && dimension.field !== null) {
    const value = sessionAcquisitionValue(session, dimension.field);
    if (value !== null && value !== "") return value;
  }
  const value = dimension.field ? event.web?.[dimension.field] : null;
  if (value === null || value === undefined || value === "") return UNKNOWN_DIMENSION;
  return value;
}

function matches(event: WebReportEventRow, filters: ReportFilter[], session?: VisitAttribution): boolean {
  return filters.every((filter) => reportDimensionValue(event, filter.ref, session) === filter.value);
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
 * The visits of a report by number: what they count for, and only the attribution its dimensions
 * and filters ask for. Rows find their visit by event id.
 */
export class VisitTable {
  private events: NumberMap | null = new NumberMap("map");
  private readonly strings = new StringTable();
  private readonly fields: { name: AttributionField; column: Column }[];
  private readonly view: VisitAttribution = {
    source: null, channel: null, referrerHost: null, utmSource: null, utmMedium: null, utmCampaign: null, utmContent: null, utmTerm: null, entryPath: null, exitPath: null,
  };
  size = 0;

  constructor(refs: readonly { field: keyof WebContext | null; visitField: "entryPath" | "exitPath" | null; acquisition: boolean }[]) {
    const names = new Set(refs.flatMap((ref) => (ref.visitField !== null ? [ref.visitField] : ref.acquisition && ref.field !== null ? [ref.field] : [])));
    this.fields = [...names].filter((name): name is AttributionField => ATTRIBUTION_FIELDS.includes(name)).map((name) => ({ name, column: new Column() }));
    // Number 0 stands for no value.
    this.strings.intern("");
  }

  /** Adds a visit and returns its number. */
  add(session: StoredVisitSession): number {
    const visit = this.size++;
    for (const { name, column } of this.fields) column.set(visit, this.strings.intern(session[name] ?? ""));
    if (this.events) for (const id of session.eventIds) this.events.add(id, visit);
    return visit;
  }

  /** The visit a page view belongs to, or -1. */
  ofEvent(id: number): number {
    return this.events ? this.events.get(id) : -1;
  }

  /** Lets go of which visit each event belongs to, for a report that will not ask again. */
  dropEvents(): void {
    this.events = null;
  }

  /** The attribution of a visit; the same object every time, valid until the next call. */
  attribution(visit: number): VisitAttribution {
    for (const { name, column } of this.fields) {
      const value = column.get(visit);
      this.view[name] = value === 0 ? null : this.strings.get(value);
    }
    return this.view;
  }

  get bytes(): number {
    return (this.events?.bytes ?? 0) + this.strings.bytes + this.fields.reduce((n, { column }) => n + column.bytes, 0);
  }
}

/**
 * Aggregates one bucket's filtered `$pv` rows and the visits they belong to. Visit attribution is
 * available while a visit is still open, but the visit enters session metrics only after
 * `endTs <= query.asOf`; its page views and visitors always remain ordinary event metrics.
 */
export function aggregateWebReportEvents(events: WebReportEventRow[], query: WebReportQuery, sessions: StoredVisitSession[] = []): WebReportPart {
  const aggregator = webReportAggregator(query);
  aggregator.addVisits(sessions);
  // Archived rows come after the raw ones they precede.
  const ordered = events.every((event, i) => i === 0 || events[i - 1]!.ts <= event.ts) ? events : [...events].sort((a, b) => a.ts - b.ts);
  aggregator.add(ordered);
  return aggregator.finish();
}

export interface WebReportAggregator {
  /** Visits of the rows, all of them before any row. */
  addVisits(sessions: StoredVisitSession[]): void;
  /** Rows in event-time order, within a call and across calls. */
  add(events: WebReportEventRow[]): void;
  finish(): WebReportPart;
  /** Bytes held for what was added so far. */
  readonly bytes: number;
}

const VISIT_FINAL = 1;
const VISIT_BOUNCED = 2;
const VISIT_COUNTED = 4;

/** `aggregateWebReportEvents` for visits and rows that arrive in pages. */
export function webReportAggregator(query: WebReportQuery): WebReportAggregator {
  const size = INTERVALS[query.interval];
  const offset = query.offsetMinutes * 60_000;
  const starts = reportPointStarts(query);
  const first = starts[0] ?? floorTo(query.from + offset, size) - offset;
  const points = starts.map(emptyCounts);
  const summary = emptyCounts();
  const groups = new Map<string, { index: number; counts: WebReportCounts; values: ReportDimensionValue[]; dimensions: Record<string, ReportDimensionValue> }>();
  const countVisitors = query.metrics.includes("visitors");
  const daily = reportCountsVisitorsDaily(query);
  const visitors = new VisitorCounter();

  const visits = new VisitTable([...query.dimensions, ...query.filters.map((filter) => filter.ref)]);
  const visitPoint = new Column();
  const visitPageviews = new Column();
  const visitDuration = new Column();
  const visitFlags = new Column();
  const visitGroups = new GroupMembers();

  const pointIndexFor = (ts: number) =>
    query.timeZoneName && query.interval === "1d"
      ? reportPointIndex(starts, ts)
      : Math.floor((floorTo(ts + offset, size) - offset - first) / size);

  const addVisits = (sessions: StoredVisitSession[]) => {
    for (const session of sessions) {
      if (session.startTs < query.from || session.startTs >= query.to) continue;
      const visit = visits.add(session);
      visitPoint.set(visit, pointIndexFor(session.startTs));
      visitPageviews.set(visit, session.pageviews);
      visitDuration.set(visit, Math.max(0, session.lastTs - session.startTs));
      visitFlags.set(visit, (session.endTs <= query.asOf ? VISIT_FINAL : 0) | (session.pageviews === 1 && session.interactions === 0 ? VISIT_BOUNCED : 0));
    }
  };
  const countVisit = (visit: number, counts: WebReportCounts) => {
    counts.visits += 1;
    counts.visitPageviews += visitPageviews.get(visit);
    counts.visitDurationMs += visitDuration.get(visit);
    if (visitFlags.get(visit) & VISIT_BOUNCED) counts.bouncedVisits += 1;
  };

  const groupOf = (values: ReportDimensionValue[]) => {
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
        index: groups.size,
        counts: emptyCounts(),
        values,
        dimensions: Object.fromEntries(query.dimensions.map((dimension, i) => [dimension.name, values[i]!])),
      };
      groups.set(key, group);
    }
    return group;
  };

  const add = (events: WebReportEventRow[]) => {
    for (const event of events) {
      if (event.ts < query.from || event.ts >= query.to) continue;
      const visit = visits.ofEvent(event.id);
      const attribution = visit >= 0 ? visits.attribution(visit) : undefined;
      if (!matches(event, query.filters, attribution)) continue;
      const pointIndex = pointIndexFor(event.ts);
      const point = points[pointIndex];
      const group = query.dimensions.length ? groupOf(query.dimensions.map((dimension) => reportDimensionValue(event, dimension, attribution))) : null;
      summary.pageviews += 1;
      if (point) point.pageviews += 1;
      if (group) group.counts.pageviews += 1;
      const visitor = countVisitors ? visitorOf(event, daily) : null;
      if (visitor) {
        const found = visitors.add(visitor, pointIndex, group ? group.index : null);
        if (found & NEW_IN_REPORT) summary.visitors += 1;
        if (point && found & NEW_IN_POINT) point.visitors += 1;
        if (group && found & NEW_IN_GROUP) group.counts.visitors += 1;
      }

      if (visit < 0) continue;
      const flags = visitFlags.get(visit);
      if (!(flags & VISIT_FINAL)) continue;
      if (!(flags & VISIT_COUNTED)) {
        visitFlags.set(visit, flags | VISIT_COUNTED);
        countVisit(visit, summary);
        const start = points[visitPoint.get(visit)];
        if (start) countVisit(visit, start);
      }
      if (group && visitGroups.add(visit, group.index)) countVisit(visit, group.counts);
    }
  };

  const finish = (): WebReportPart => ({
    summary: deriveRates(summary),
    points: points.map(deriveRates),
    rows: [...groups.entries()].map(([key, group]) => ({ key, values: group.values, dimensions: group.dimensions, ...deriveRates(group.counts) })),
  });
  return {
    addVisits,
    add,
    finish,
    get bytes() {
      return visitors.bytes + visits.bytes + visitPoint.bytes + visitPageviews.bytes + visitDuration.bytes + visitFlags.bytes + visitGroups.bytes;
    },
  };
}

/**
 * Packs [from, to) into consecutive pieces cut at UTC midnights, each of at most `limit` rows going
 * by `perDay` (rows by UTC day start). A single day over the limit is a piece of its own.
 */
export function reportPieces(from: number, to: number, perDay: ReadonlyMap<number, number>, limit: number): { from: number; to: number }[] {
  const pieces: { from: number; to: number }[] = [];
  let start = from;
  let rows = 0;
  for (let day = Math.floor(from / DAY) * DAY; day < to; day += DAY) {
    const n = perDay.get(day) ?? 0;
    if (rows + n > limit && day > start) {
      pieces.push({ from: start, to: day });
      start = day;
      rows = 0;
    }
    rows += n;
  }
  pieces.push({ from: start, to });
  return pieces;
}

/** The UTC midnight nearest the middle of [from, to), or null when it lies within one UTC day. */
export function reportPieceMiddle(from: number, to: number): number | null {
  const first = Math.floor(from / DAY) + 1;
  const last = Math.ceil(to / DAY) - 1;
  return first > last ? null : Math.floor((first + last) / 2) * DAY;
}

/**
 * Adds already-aggregated buckets, or UTC-day pieces of one bucket, together. Visitor and visit
 * counts deliberately add across buckets because their daily salts are bucket-scoped; one person seen in two buckets counts once in each.
 * Rate numerators and denominators are merged first, so rates are never row-wise averages.
 */
export function mergeWebReportParts(parts: WebReportPart[]): WebReportPart {
  const first = parts[0];
  const empty: WebReportPart = { summary: emptyCounts(), points: [], rows: [] };
  if (!first) return empty;
  const out: WebReportPart = {
    summary: emptyCounts(),
    points: first.points.map(() => emptyCounts()),
    rows: [],
  };
  const rows = new Map<string, WebReportRowCounts>();
  for (const part of parts) {
    addCountTotals(out.summary, part.summary);
    part.points.forEach((point, i) => {
      const merged = out.points[i];
      if (merged) addCountTotals(merged, point);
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
        addCountTotals(merged, row);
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

/** Deterministic row order: the requested metrics descending (null rates last), then dimension values. */
export function sortWebReportRows(rows: WebReportRowCounts[], query: WebReportQuery): WebReportRowCounts[] {
  return [...rows].sort((a, b) => {
    for (const metric of query.metrics) {
      const av = a[metric];
      const bv = b[metric];
      if (av === null && bv === null) continue;
      if (av === null) return 1;
      if (bv === null) return -1;
      const diff = bv - av;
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
  /** The absolute window and read time of the first page, so paging does not drift. */
  from: number;
  to: number;
  asOf: number;
}

export function encodeReportCursor(offset: number, query: WebReportQuery, scope = ""): string {
  return `wr_${offset.toString(36)}_${fingerprint(canonicalQuery(query, scope))}_${query.asOf.toString(36)}_${query.from.toString(36)}_${query.to.toString(36)}`;
}

/** Reads a cursor for the identical query, or returns a validation error. */
export function decodeReportCursor(raw: string | null, query: WebReportQuery, scope = ""): ReportCursor | string {
  if (raw === null || raw === "") return { offset: 0, from: query.from, to: query.to, asOf: query.asOf };
  const modern = /^wr_([1-9a-z][0-9a-z]*)_([0-9a-f]{8})_(-?[0-9a-z]+)_(-?[0-9a-z]+)_(-?[0-9a-z]+)$/.exec(raw);
  // Cursors written before the read time was pinned remain readable for their short paging lifetime.
  const legacy = modern ? null : /^wr_([1-9a-z][0-9a-z]*)_([0-9a-f]{8})_(-?[0-9a-z]+)_(-?[0-9a-z]+)$/.exec(raw);
  if (!modern && !legacy) return "cursor is not a web-report cursor";
  const parts = modern
    ? { offset: modern[1]!, fingerprint: modern[2]!, asOf: modern[3]!, from: modern[4]!, to: modern[5]! }
    : { offset: legacy![1]!, fingerprint: legacy![2]!, asOf: null, from: legacy![3]!, to: legacy![4]! };
  if (parts.fingerprint !== fingerprint(canonicalQuery(query, scope))) return "cursor belongs to a different report query";
  const offset = Number.parseInt(parts.offset, 36);
  const asOf = parts.asOf === null ? query.asOf : Number.parseInt(parts.asOf, 36);
  const from = Number.parseInt(parts.from, 36);
  const to = Number.parseInt(parts.to, 36);
  if (!Number.isSafeInteger(offset) || offset <= 0 || !Number.isSafeInteger(asOf) || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) {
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
  return { offset, from, to, asOf };
}

/** The response shape of one aggregate: requested metrics plus explicit rate numerators/denominators. */
export type WebReportMetricValues = Partial<Record<ReportMetric, number | null>> & {
  views_per_visit_numerator?: number;
  views_per_visit_denominator?: number;
  /** Total duration seconds of the denominator visits. The metric itself is the mean seconds. */
  visit_duration_numerator?: number;
  visit_duration_denominator?: number;
  bounce_rate_numerator?: number;
  bounce_rate_denominator?: number;
};

/** Only the metrics the caller asked for, in a point, row or summary, with rate denominators explicit. */
export function reportMetrics(query: WebReportQuery, counts: WebReportCounts): WebReportMetricValues {
  const out: WebReportMetricValues = Object.fromEntries(query.metrics.map((metric) => [metric, counts[metric]]));
  if (query.metrics.includes("views_per_visit")) {
    out.views_per_visit_numerator = counts.visitPageviews;
    out.views_per_visit_denominator = counts.visits;
  }
  if (query.metrics.includes("visit_duration")) {
    out.visit_duration_numerator = counts.visitDurationMs / 1000;
    out.visit_duration_denominator = counts.visits;
  }
  if (query.metrics.includes("bounce_rate")) {
    out.bounce_rate_numerator = counts.bouncedVisits;
    out.bounce_rate_denominator = counts.visits;
  }
  return out;
}
