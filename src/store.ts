import { ROLLUP_TIERS, type Retention, type RollupTier, type Tier } from "./retention";
import {
  ACTIVE_KEEP_MS,
  ACTIVE_PRUNE_BATCH,
  MAX_ACTIVE_PAGES,
  MAX_ACTIVE_WINDOW_MS,
  activePage,
  type ActiveAsk,
  type ActivePageRow,
  type ActiveResult,
  type ActiveSummary,
} from "./active";
import { monitorState, type Freshness, type MonitorState, type MonitorStatus } from "./monitor";
import { ensureMarkIdempotency, MARKS_SCHEMA } from "./marks";
import { ensureAlertSchema } from "./alerts";
import { ensureStatDirection, ensureStatFormula, STATS_MIGRATIONS, STATS_SCHEMA, statMetricValue, type StatMetricParts, type StatQuery } from "./stats";
import { ENGAGEMENT_EVENT, LIMITS, OTHER_REASON, PAGE_VIEW, totalIncrement, eventFingerprintSet, type EventFingerprintSet, type EventType, type NormalizedEvent, type PropValue, type ValidationError } from "./validate";
import type { EngagementUpdate } from "./engagement";
import {
  HISTOGRAM_UNIT,
  HISTOGRAM_VERSION,
  binOf,
  timingStats,
  type BinCounts,
  type TimingStats,
} from "./histogram";
import type { WebContext } from "./web";
import { CHARTS_SCHEMA, chartFilters, metricUnit, type ChartData, type ChartPoint, type ChartSeriesConfig, type ChartSeriesData, MAX_DRAWN_SERIES } from "./charts";
import type { WebReportEventRow, WebReportFields } from "./report";
import { GOAL_LIMITS, type ConversionGoal, type ConversionGoalInput } from "./goal-types";
import { EXPERIMENT_LIMITS, type Experiment, type ExperimentCounts, type ExperimentInput, type ExperimentPatch, type ExperimentStatus, type ExperimentVariant } from "./experiments";
import { VISIT_REBUILD_MAX_EVENTS, qualifyingInteraction, reconstructVisits, type StoredVisitSession, type VisitCursor, type VisitEventRow } from "./sessions";
import {
  MAX_PROPERTY_ROLLUP_VALUES,
  OTHER_PROPERTY_VALUE,
  decodePropertyValue,
  encodePropertyValue,
  type PropertyRollupSetting,
} from "./property-rollups";

export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** How long an accepted idempotency key collapses retries (the default deduplication window). */
export const IDEMPOTENCY_WINDOW_MS = 24 * HOUR;
/** Counts are stored per 5-minute slot, the smallest interval a series can use. */
export const SLOT = 300_000;

/** Series intervals and their length in ms. `hour` and `day` are accepted as aliases. */
export const INTERVALS = { "5m": SLOT, "15m": 3 * SLOT, "30m": 6 * SLOT, "1h": HOUR, "1d": DAY } as const;
export type Interval = keyof typeof INTERVALS;

export function parseInterval(raw: string): Interval | null {
  const v = raw === "hour" ? "1h" : raw === "day" ? "1d" : raw;
  return v in INTERVALS ? (v as Interval) : null;
}

/** The most bound parameters Durable Object SQLite accepts in one query. */
export const MAX_BOUND_PARAMS = 100;

type SqlCursor<T> = Iterable<T> & { toArray(): T[]; close?(): void };

/** The slice of Durable Object `ctx.storage.sql` the store uses, so tests can run it on node:sqlite. */
export interface SqlLike {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T>;
}

function withCursor<T, R>(cursor: SqlCursor<T>, read: (rows: Iterable<T>) => R): R {
  try {
    return read(cursor);
  } finally {
    cursor.close?.();
  }
}
export type Transaction = <T>(fn: () => T) => T;

export interface Counts {
  /** Explicit counter increments added up; otherwise one per event or gauge report. */
  total: number;
  ok: number;
  fail: number;
  /** ok / (ok + fail); null when no event in the range carried `ok`. */
  successRate: number | null;
  valueSum: number;
  /** Events that carried a `value`. */
  valueCount: number;
  /** Average of `value` over the events that carried one. */
  valueAvg: number | null;
  /**
   * Gauges only: the latest reading at or before the end of the range or point, so a chart
   * carries a reading forward until the next one. Null for counters and before the first reading.
   */
  lastValue: number | null;
}

/**
 * Unique visitors are counted per UTC day: a person counts once a day for each event name, and
 * once a day for the bucket as a whole. Who was seen is kept this many days (today and the seven
 * before it), long enough for events that arrive up to seven days late; then only the daily
 * numbers remain.
 */
export const UNIQUE_DAYS = 8;

/** Events received on one UTC day ("2026-12-09"). */
export interface UsageDay {
  day: string;
  events: number;
}

/** Daily receipt counts for one month and since when they are available. */
export interface UsageDays {
  since: number | null;
  days: UsageDay[];
}

/** The UTC month a time falls in, as "2026-12": the period usage is counted over. */
export function usageMonth(t: number): string {
  return new Date(t).toISOString().slice(0, 7);
}

/** Events received in each UTC month, by month. */
export type UsageTotals = Record<string, number>;

export function parseUsageTotals(raw: string | null): UsageTotals | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: UsageTotals = {};
    for (const [month, events] of Object.entries(parsed)) {
      if (typeof events === "number" && Number.isInteger(events) && events >= 0) out[month] = events;
    }
    return out;
  } catch {
    return null;
  }
}

/** Daily receipt rows from a frozen deletion snapshot, or null when the snapshot has none. */
export function parseUsageDays(raw: string | null): UsageDays | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { since?: unknown; days?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.days)) return null;
    const since = typeof parsed.since === "number" && Number.isFinite(parsed.since) ? parsed.since : null;
    const days: UsageDay[] = [];
    for (const d of parsed.days as { day?: unknown; events?: unknown }[]) {
      if (typeof d?.day === "string" && typeof d.events === "number" && Number.isInteger(d.events) && d.events >= 0) days.push({ day: d.day, events: d.events });
    }
    return { since, days };
  } catch {
    return null;
  }
}

/** What a deletion moves to its owner: every monthly total, and the daily receipt rows behind them. */
export interface DeletionSnapshot {
  usage: UsageTotals;
  daily: UsageDays;
}

/** The UTC day a time falls in, as "2026-12-09". */
export function usageDay(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}
/** The first UTC day of `month`, as "2026-12-01". */
export function monthStart(month: string): string {
  return `${month}-01`;
}
/** The UTC month after `month`, as "2027-01". */
export function nextMonth(month: string): string {
  const year = Number(month.slice(0, 4));
  const monthNumber = Number(month.slice(5, 7));
  if (monthNumber !== 12) return `${month.slice(0, 4)}-${String(monthNumber + 1).padStart(2, "0")}`;
  // 9999-12 is the last month a YYYY-MM date names; keep the upper bound above its days.
  return year === 9999 ? "9999-13" : `${String(year + 1).padStart(4, "0")}-01`;
}
/** The event name under which a bucket's visitors over all events are counted. Not a valid event name. */
const ALL = "";
/** Who a raw event counts as: its distinctId over any range, or else its visitor hash, which changes daily. */
const VISITOR_KEY = "CASE WHEN distinct_id IS NOT NULL THEN 'd:' || distinct_id ELSE visitor END";

/** Raw events older than this are past `raw` days of retention. */
export function rawCutoff(raw: number, now: number): number {
  return raw > 0 ? now - raw * DAY : Number.MAX_SAFE_INTEGER;
}

/** How far past the start of a range the raw cutoff may land and still count as covering it. */
export const RAW_EDGE_MS = 10_000;

/**
 * Raw-event rows one property-filtered or unique-count read may scan, and the rows all such reads
 * in one request may scan together. These are higher than the web-report bounds because the reads
 * aggregate inside SQLite instead of passing rows on: 250,000 rows take a fraction of a second,
 * where millions would block the bucket for several.
 */
export const RAW_SCAN_QUERY_ROWS = 250_000;
export const RAW_SCAN_REQUEST_ROWS = 500_000;

export type RawScanCode = "raw_scan_limit_exceeded" | "raw_scan_budget_exceeded";

/** A refusal to scan raw events beyond a documented cost bound. */
export class RawScanError extends Error {
  constructor(
    readonly code: RawScanCode,
    message: string,
    readonly limit: number,
  ) {
    super(message);
    this.name = "RawScanError";
  }
}

function rawScanMessage(code: RawScanCode, limit: number): string {
  return code === "raw_scan_limit_exceeded"
    ? `This read would scan more than ${limit.toLocaleString("en-US")} raw events. Use a shorter range`
    : `This request's raw-event scan budget of ${limit.toLocaleString("en-US")} rows is exhausted. Use a shorter range or split the request`;
}

/** A scan error as structured response data, safe to pass across Durable Object RPC. */
export interface RawScanErrorInfo {
  code: RawScanCode;
  message: string;
}

/** Whether an error is a raw-scan refusal, including one serialized across Durable Object RPC. */
export function isRawScanError(err: unknown): err is RawScanError {
  if (err instanceof RawScanError) return true;
  const e = err as { name?: unknown; code?: unknown } | null;
  return e?.name === "RawScanError" && (e.code === "raw_scan_limit_exceeded" || e.code === "raw_scan_budget_exceeded");
}

export function rawScanErrorInfo(err: unknown): RawScanErrorInfo | null {
  if (!isRawScanError(err)) return null;
  const e = err as { code?: unknown; message?: unknown; limit?: unknown };
  const code = e.code as RawScanCode;
  const fallbackLimit = code === "raw_scan_limit_exceeded" ? RAW_SCAN_QUERY_ROWS : RAW_SCAN_REQUEST_ROWS;
  const limit = typeof e.limit === "number" && Number.isFinite(e.limit) && e.limit > 0 ? e.limit : fallbackLimit;
  return {
    code,
    message: typeof e.message === "string" && e.message ? e.message : rawScanMessage(code, limit),
  };
}

/** The remaining raw-row scan budget shared by the reads of one request. */
export interface RawScanBudget {
  remaining: number;
}

export function rawScanBudget(rows = RAW_SCAN_REQUEST_ROWS): RawScanBudget {
  return { remaining: rows };
}

export interface RawScanOptions {
  scanBudget?: RawScanBudget;
  /** Return per-query scan errors instead of throwing, for fan-out reads that can refuse one stat. */
  collectScanErrors?: boolean;
  /** From when raw events are complete, for hybrid exact windows that fill only their edges from raw. */
  rawCompleteFrom?: number;
}

/** Optional series metrics selected with `include=`. `valueAvg` and `valueCount` are always returned. */
export const SERIES_INCLUDES = ["submissionCount", "valueMin", "valueMax", "valueAvg"] as const;
export type SeriesInclude = (typeof SERIES_INCLUDES)[number];

/** Whether the optional series statistics cover the whole period or only part of it. */
export type SeriesCoverage = "complete" | "partial" | "unavailable";

/** Optional series fields present only when requested with `include=`. */
export interface SeriesOptionalStats {
  /** Accepted event entries after filtering and deduplication; null when historical rows lack it. */
  submissionCount?: number | null;
  /** Smallest explicitly supplied numeric value; null when there is no sample or coverage is unavailable. */
  valueMin?: number | null;
  /** Largest explicitly supplied numeric value; null when there is no sample or coverage is unavailable. */
  valueMax?: number | null;
  /** Set only when historical rollups make the optional statistics partial or unavailable. */
  coverage?: SeriesCoverage;
}

export interface SeriesCounts extends Counts, SeriesOptionalStats {}

/** Combines coverage of several points or buckets: any gap makes the combined result partial or unavailable. */
export function combineSeriesCoverage(states: SeriesCoverage[]): SeriesCoverage {
  if (!states.length) return "complete";
  if (states.includes("partial")) return "partial";
  const unavailable = states.includes("unavailable");
  const complete = states.includes("complete");
  if (unavailable && complete) return "partial";
  if (unavailable) return "unavailable";
  return "complete";
}

export interface NameSummary extends Counts {
  name: string;
  type: EventType;
  /**
   * True when accepted events under this name include both an explicit counter
   * (`type: "counter"`) and an untyped event with a `value`. Names stored before these
   * kinds were recorded stay false until new events show the mix.
   */
  mixed: boolean;
  /** The kinds of counter-like uses recorded for this name; empty for names from before kinds were kept. */
  kinds: EventKind[];
  lastSeen: string | null;
  lastSeenAt: string | null;
  staleAt: string | null;
  state: MonitorState;
  expectedIntervalMs: number | null;
  graceMs: number | null;
  /**
   * Unique visitors summed over the UTC days the range touches: a person counts once per day.
   * Null for gauges and when no visitor was counted on those days yet.
   */
  uniques: number | null;
  /** Timing summaries for timing events; null for counters and gauges. */
  timing: TimingStats | null;
  /** Distinct failure reasons recorded for this event name; normally at most the bucket's reason limit. */
  reasonCount: number;
}

export interface SeriesPoint extends SeriesCounts {
  start: string;
  /** Unique visitors on this UTC day. Only for 1d points in UTC (`tz` 0); null otherwise. */
  uniques: number | null;
  /** Timing summaries for timing events; null for counters and gauges. */
  timing: TimingStats | null;
}

export interface SeriesLastValueContributor {
  bucket: string;
  lastValue: number;
  state: MonitorState;
  lastSeenAt: string | null;
}

export interface SeriesResult extends Freshness {
  /** The event's type; `counter` when the series covers every event name. */
  type: EventType;
  /** True when this event name has received both explicit counters and untyped values. */
  mixed: boolean;
  /** The kinds of counter-like uses recorded for this name; empty for names from before kinds were kept. */
  kinds: EventKind[];
  interval: Interval;
  /**
   * The stored counts the series was read from: `5m`, or `1h`/`1d` when finer counts for the
   * range were already removed. `interval` is never finer than this.
   */
  resolution: RollupTier;
  /** From when aggregate counts are complete, or null when no counts were removed. */
  countsFrom: string | null;
  from: string;
  to: string;
  points: SeriesPoint[];
  /** `uniques` is summed over the UTC days the range touches, so a person counts once per day. */
  summary: SeriesCounts & { uniques: number | null; timing: TimingStats | null };
  lastValueContributors?: SeriesLastValueContributor[];
}

/** Keeps only raw events whose property `key` equals `value`; `null` matches a missing property too. */
export interface PropFilter {
  key: string;
  value: string | number | boolean | null;
}

export interface PropKey {
  key: string;
  total: number;
}

/** The `AND …` conditions for a list of property filters. Keys are checked by the caller. */
function propWhere(where: PropFilter[]): { sql: string; bindings: unknown[] } {
  let sql = "";
  const bindings: unknown[] = [];
  for (const w of where) {
    if (w.value === null) {
      sql += ` AND json_extract(events.props, ?) IS NULL`;
      bindings.push(`$."${w.key}"`);
    } else if (typeof w.value === "string") {
      sql += ` AND json_type(events.props, ?) = 'text' AND json_extract(events.props, ?) = ?`;
      bindings.push(`$."${w.key}"`, `$."${w.key}"`, w.value);
    } else if (typeof w.value === "number") {
      // json_extract gives booleans back as 1 and 0; the JSON type keeps them apart from numbers.
      sql += ` AND json_type(events.props, ?) IN ('integer', 'real') AND json_extract(events.props, ?) = ?`;
      bindings.push(`$."${w.key}"`, `$."${w.key}"`, w.value);
    } else {
      sql += ` AND json_type(events.props, ?) = ?`;
      bindings.push(`$."${w.key}"`, w.value ? "true" : "false");
    }
  }
  return { sql, bindings };
}

/** The scalar a raw property group represents, with SQLite's JSON boolean extraction corrected. */
function propertyJsonValue(v: string | number | null, vt: string | null): string | number | boolean | null {
  if (vt === "true") return Number(v) !== 0;
  if (vt === "false") return false;
  if (vt === "integer" || vt === "real") return Number(v);
  if (vt === "text") return String(v);
  return null;
}

function propsMatch(propsJson: string | null, where: PropFilter[]): boolean {
  if (!where.length) return true;
  let props: Record<string, PropFilter["value"]> | null = null;
  try {
    const parsed = propsJson ? JSON.parse(propsJson) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) props = parsed as Record<string, PropFilter["value"]>;
  } catch {
    props = null;
  }
  return where.every((w) => {
    const actual = props && Object.prototype.hasOwnProperty.call(props, w.key) ? props[w.key] : undefined;
    if (w.value === null) return actual === null || actual === undefined;
    // Match the SQL filters exactly: JSON types stay apart, so true, 1 and "1" differ.
    return actual === w.value;
  });
}

export interface BreakdownRow {
  key: string | number | boolean | null;
  total: number;
  ok: number;
  fail: number;
  successRate: number | null;
  /** Distinct visitors with this value; only in property breakdowns, null when none were recorded. */
  uniques?: number | null;
  /** True for the reserved failure-reason row that groups reasons past the per-event limit. */
  other?: true;
}

/** What deleting one event removed, and how far into the raw-event ids the deletion reaches. */
export interface DeleteEventResult {
  deletedAt: number;
  throughId: number;
  raw: number;
  rollups: number;
  reasons: number;
  propertyRollups: number;
  uniqueDays: number;
  typeMetadata: boolean;
}

/** A raw event as it is written to the archive. */
export interface ArchivedEvent {
  increment?: number;
  id: number;
  ts: string;
  receivedAt: string;
  name: string;
  ok: boolean | null;
  reason: string | null;
  value: number | null;
  distinctId: string | null;
  visitor: string | null;
  props: Record<string, PropValue> | null;
  /** Normalized `$pv` dimensions; null for other events and for events stored before this field. */
  web: WebContext | null;
}

export interface StoredEvent {
  id: number;
  ts: string;
  receivedAt: string;
  name: string;
  /** Populated by inspection reads from the type metadata of the event's name. */
  type?: EventType;
  /** The amount this row added to `total`; populated by inspection reads. */
  increment?: number;
  ok: boolean | null;
  reason: string | null;
  value: number | null;
  distinctId: string | null;
  props: Record<string, PropValue> | null;
  web: WebContext | null;
}

/** What a key may do: read counts, or also change settings within its scope. */
export type Access = "read" | "manage";

export interface IngestKey {
  id: string;
  label: string | null;
  /** The start of the key, to tell keys apart. */
  prefix: string;
  /** Site origins allowed to send with this key; null allows any origin. */
  origins: string[] | null;
  /** Whether an origin-restricted browser key may send ordinary interaction events as well as `$pv`. */
  interactions: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  /** The key itself, in lists only: for browser keys (with `origins`), which are public in the page source. */
  ingestKey?: string;
}

interface IngestKeyRow {
  id: string;
  prefix: string;
  label: string | null;
  origins?: string | null;
  interactions?: number | null;
  created_at: number;
  last_used_at: number | null;
  browser_key?: string | null;
}

function parseStoredOrigins(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const list = parsed.filter((x): x is string => typeof x === "string");
    return list.length ? list : null;
  } catch {
    return null;
  }
}

function ingestKey(row: IngestKeyRow): IngestKey {
  return {
    id: row.id,
    label: row.label,
    prefix: row.prefix,
    origins: parseStoredOrigins(row.origins),
    interactions: Number(row.interactions ?? 0) === 1,
    createdAt: iso(Number(row.created_at)),
    lastUsedAt: row.last_used_at === null ? null : iso(Number(row.last_used_at)),
    ...(row.origins && row.browser_key ? { ingestKey: row.browser_key } : {}),
  };
}

interface ConversionGoalRow {
  id: string;
  name: string;
  kind: string;
  event_name: string | null;
  route: string | null;
  props: string;
  created_at: number;
  updated_at: number;
}

function conversionGoal(row: ConversionGoalRow): ConversionGoal {
  let props: Record<string, PropValue> = {};
  try {
    const parsed: unknown = JSON.parse(row.props);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) props = parsed as Record<string, PropValue>;
  } catch {
    // Validation writes only JSON objects; a malformed legacy row behaves as unfiltered.
  }
  return {
    id: row.id,
    name: row.name,
    kind: row.kind === "route" ? "route" : "event",
    eventName: row.event_name,
    route: row.route,
    props,
    createdAt: iso(Number(row.created_at)),
    updatedAt: iso(Number(row.updated_at)),
  };
}

interface ExperimentRow {
  id: string;
  key: string;
  name: string;
  variants: string;
  goal_ids: string;
  status: string;
  started_at: number | null;
  ended_at: number | null;
  created_at: number;
  updated_at: number;
}

function parseJsonList<T>(raw: string): T[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function experimentRow(row: ExperimentRow): Experiment {
  const status: ExperimentStatus = row.status === "running" || row.status === "stopped" ? row.status : "draft";
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    variants: parseJsonList<ExperimentVariant>(row.variants),
    goalIds: parseJsonList<string>(row.goal_ids),
    status,
    startedAt: row.started_at === null ? null : iso(Number(row.started_at)),
    endedAt: row.ended_at === null ? null : iso(Number(row.ended_at)),
    createdAt: iso(Number(row.created_at)),
    updatedAt: iso(Number(row.updated_at)),
  };
}

/** One unit's assignment, and the goals it reached, from one event of a running experiment. */
export interface ExperimentObservation {
  experimentId: string;
  variant: string;
  unit: string;
  day: number;
  goalIds: string[];
  /** The event's `value`, added to each reached goal's per-unit sum; null counts as 0. */
  value?: number | null;
}

export interface ApiKey {
  id: string;
  access: Access;
  label: string | null;
  /** The start of the key, to tell keys apart. */
  prefix: string;
  /** Sites allowed to embed charts with this key; null allows any. */
  origins: string[] | null;
  /** For an all-scope key: the projects and buckets it is limited to; null or absent reaches everything. */
  scope?: KeyScope | null;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Projects and buckets a key is limited to. A project covers the buckets it holds when the key is used. */
export interface KeyScope {
  projects: string[];
  buckets: string[];
}

export interface CountRow {
  total: number | null;
  ok: number | null;
  fail: number | null;
  value_sum: number | null;
  value_count: number | null;
}

export interface StatCount {
  value: number | null;
  trend: (number | null)[];
  step: number;
  samples: number;
  parts: StatMetricParts;
  error?: RawScanErrorInfo;
}

/** One stat over an exact [from, to) window; `complete` is false when partial edges lack raw events. */
export interface StatWindowCount {
  value: number | null;
  samples: number;
  parts: StatMetricParts;
  complete: boolean;
  error?: RawScanErrorInfo;
}

/** Each tier of counts: its slot length and tables. The 5-minute tables keep their first names. */
/** About how many steps a stat's trend has over its range. */
export const STAT_TREND_POINTS = 24;

const TIER_TABLES: Record<RollupTier, { size: number; rollups: string; reasons: string; bins: string; props: string }> = {
  "5m": { size: SLOT, rollups: "rollups", reasons: "reason_rollups", bins: "timing_rollups", props: "property_rollups" },
  "1h": { size: HOUR, rollups: "rollups_1h", reasons: "reason_rollups_1h", bins: "timing_rollups_1h", props: "property_rollups_1h" },
  "1d": { size: DAY, rollups: "rollups_1d", reasons: "reason_rollups_1d", bins: "timing_rollups_1d", props: "property_rollups_1d" },
};

function binTable(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    name TEXT NOT NULL,
    slot INTEGER NOT NULL,
    bin INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (name, slot, bin)
  ) WITHOUT ROWID`;
}

function rollupTable(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    name TEXT NOT NULL,
    slot INTEGER NOT NULL,
    total INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    fail INTEGER NOT NULL,
    value_sum REAL NOT NULL,
    value_count INTEGER NOT NULL,
    value_last REAL,
    value_last_ts INTEGER,
    PRIMARY KEY (name, slot)
  ) WITHOUT ROWID`;
}

function reasonTable(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    name TEXT NOT NULL,
    slot INTEGER NOT NULL,
    reason TEXT NOT NULL,
    total INTEGER NOT NULL,
    PRIMARY KEY (name, slot, reason)
  ) WITHOUT ROWID`;
}

/**
 * Counts of one chosen property value per slot. `value_key` is canonical JSON text, except the
 * reserved bare `other` key for values past the cardinality limit. `submissions` is the unweighted
 * event count that outcome-filtered series need beside the weighted total.
 */
function propertyRollupTable(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    name TEXT NOT NULL,
    key TEXT NOT NULL,
    slot INTEGER NOT NULL,
    value_key TEXT NOT NULL,
    total REAL NOT NULL,
    ok INTEGER NOT NULL,
    fail INTEGER NOT NULL,
    value_sum REAL NOT NULL,
    value_count INTEGER NOT NULL,
    value_last REAL,
    value_last_ts INTEGER,
    submissions INTEGER NOT NULL,
    PRIMARY KEY (name, key, slot, value_key)
  ) WITHOUT ROWID`;
}

/** Chosen-property tables, created idempotently for new buckets and buckets written before them. */
const PROPERTY_ROLLUP_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS property_rollup_configs (
    name TEXT NOT NULL,
    key TEXT NOT NULL,
    since INTEGER NOT NULL,
    complete_since INTEGER NOT NULL,
    PRIMARY KEY (name, key)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS property_rollup_values (
    name TEXT NOT NULL,
    key TEXT NOT NULL,
    value_key TEXT NOT NULL,
    last_slot INTEGER NOT NULL,
    PRIMARY KEY (name, key, value_key)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS property_rollup_values_last_slot ON property_rollup_values (last_slot)`,
  `CREATE TABLE IF NOT EXISTS property_rollup_overflow (
    name TEXT NOT NULL,
    key TEXT NOT NULL,
    last INTEGER NOT NULL,
    PRIMARY KEY (name, key)
  ) WITHOUT ROWID`,
  propertyRollupTable("property_rollups"),
  `CREATE INDEX IF NOT EXISTS property_rollups_slot ON property_rollups (slot)`,
  propertyRollupTable("property_rollups_1h"),
  `CREATE INDEX IF NOT EXISTS property_rollups_1h_slot ON property_rollups_1h (slot)`,
  propertyRollupTable("property_rollups_1d"),
  `CREATE INDEX IF NOT EXISTS property_rollups_1d_slot ON property_rollups_1d (slot)`,
];

/** Hourly and daily tables filled from the 5-minute counts a bucket already has. */
function coarserTier(tier: "1h" | "1d"): string[] {
  const t = TIER_TABLES[tier];
  return [
    rollupTable(t.rollups),
    `CREATE INDEX IF NOT EXISTS ${t.rollups}_slot ON ${t.rollups} (slot)`,
    reasonTable(t.reasons),
    `CREATE INDEX IF NOT EXISTS ${t.reasons}_slot ON ${t.reasons} (slot)`,
    // With MAX(), SQLite takes the bare value_last from the row holding the latest reading.
    `INSERT INTO ${t.rollups} (name, slot, total, ok, fail, value_sum, value_count, value_last, value_last_ts)
     SELECT name, slot - slot % ${t.size} AS s, SUM(total), SUM(ok), SUM(fail), COALESCE(SUM(value_sum), 0), SUM(value_count),
       value_last, MAX(value_last_ts)
     FROM rollups GROUP BY name, s`,
    `INSERT INTO ${t.reasons} (name, slot, reason, total)
     SELECT name, slot - slot % ${t.size} AS s, reason, SUM(total) FROM reason_rollups GROUP BY name, s, reason`,
  ];
}

/** Columns and tables added after the first release, applied to every bucket when it is opened. */
/** The id of the key a bucket was made with, or that it had before buckets held several. */
export const FIRST_INGEST_KEY = "ing_first";

const MIGRATIONS = [
  // The latest `value` per slot and when it was reported, which is what a gauge shows.
  `ALTER TABLE rollups ADD COLUMN value_last REAL`,
  `ALTER TABLE rollups ADD COLUMN value_last_ts INTEGER`,
  // Event names that were reported as gauges.
  `CREATE TABLE IF NOT EXISTS event_types (name TEXT PRIMARY KEY, type TEXT NOT NULL) WITHOUT ROWID`,
  // Hourly and daily counts, so 5-minute counts can be removed without losing history.
  `CREATE INDEX IF NOT EXISTS reason_rollups_slot ON reason_rollups (slot)`,
  ...coarserTier("1h"),
  ...coarserTier("1d"),
  // Notes pinned to a point in time.
  ...MARKS_SCHEMA,
  // Unique visitors: who was seen on which UTC day (kept UNIQUE_DAYS), and the count per day.
  `CREATE TABLE IF NOT EXISTS uniques_seen (
    day INTEGER NOT NULL,
    name TEXT NOT NULL,
    h TEXT NOT NULL,
    PRIMARY KEY (day, name, h)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS uniques_1d (
    name TEXT NOT NULL,
    slot INTEGER NOT NULL,
    n INTEGER NOT NULL,
    PRIMARY KEY (name, slot)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS uniques_1d_slot ON uniques_1d (slot)`,
  // Who sent each raw event (the same salted daily hash), so breakdowns can count visitors.
  `ALTER TABLE events ADD COLUMN visitor TEXT`,
  // Counts pinned above the chart.
  ...STATS_SCHEMA,
  // "manage" for keys that may also change the bucket; null reads only.
  `ALTER TABLE api_keys ADD COLUMN access TEXT`,
  // Events received per UTC month ("2026-12"), for usage limits; an import counts too.
  `CREATE TABLE IF NOT EXISTS usage (month TEXT PRIMARY KEY, events INTEGER NOT NULL) WITHOUT ROWID`,
  // Events received per UTC day ("2026-12-09"), for opt-in daily usage breakdowns; an import counts too.
  `CREATE TABLE IF NOT EXISTS usage_daily (day TEXT PRIMARY KEY, events INTEGER NOT NULL) WITHOUT ROWID`,
  // Several named ingest keys per bucket. The one key a bucket had moves here, then leaves meta.
  `CREATE TABLE IF NOT EXISTS ingest_keys (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    label TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  )`,
  `INSERT OR IGNORE INTO ingest_keys (id, hash, prefix, label, created_at)
    SELECT '${FIRST_INGEST_KEY}', v, 'oc_', NULL, COALESCE((SELECT CAST(v AS INTEGER) FROM meta WHERE k = 'created_at'), 0)
    FROM meta WHERE k = 'key_hash'`,
  `DELETE FROM meta WHERE k = 'key_hash'`,
  ...STATS_MIGRATIONS,
  `ALTER TABLE events ADD COLUMN increment REAL NOT NULL DEFAULT 1`,
  // Accepted idempotency keys, scoped to a bucket generation and kept for IDEMPOTENCY_WINDOW_MS.
  `CREATE TABLE IF NOT EXISTS idempotency_keys (
    generation TEXT NOT NULL,
    key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (generation, key)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idempotency_keys_expires ON idempotency_keys (expires_at)`,
  // Timing histograms: version/unit per timing name and sparse bin counts per tier.
  `CREATE TABLE IF NOT EXISTS timing_meta (
    name TEXT PRIMARY KEY,
    unit TEXT NOT NULL,
    histogram TEXT NOT NULL
  ) WITHOUT ROWID`,
  binTable("timing_rollups"),
  `CREATE INDEX IF NOT EXISTS timing_rollups_slot ON timing_rollups (slot)`,
  binTable("timing_rollups_1h"),
  `CREATE INDEX IF NOT EXISTS timing_rollups_1h_slot ON timing_rollups_1h (slot)`,
  binTable("timing_rollups_1d"),
  `CREATE INDEX IF NOT EXISTS timing_rollups_1d_slot ON timing_rollups_1d (slot)`,
  // Normalized web dimensions of a $pv, kept apart from user props.
  `ALTER TABLE events ADD COLUMN web TEXT`,
  `ALTER TABLE idempotency_keys ADD COLUMN name TEXT`,
  `CREATE INDEX IF NOT EXISTS idempotency_keys_name ON idempotency_keys(name)`,
  // Event names whose archived rows are hidden up to a raw-event id, so a name can start fresh.
  `CREATE TABLE IF NOT EXISTS event_deletions (
    name TEXT PRIMARY KEY,
    deleted_at INTEGER NOT NULL,
    through_id INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS event_monitoring (
    name TEXT PRIMARY KEY,
    type TEXT,
    expected_interval_ms INTEGER,
    grace_ms INTEGER,
    settings_source TEXT,
    last_seen_at INTEGER
  ) WITHOUT ROWID`,
  `INSERT INTO event_monitoring (name, type, last_seen_at)
    SELECT r.name, MIN(et.type) AS type, MAX(COALESCE(r.value_last_ts, r.slot)) AS last_seen_at
    FROM (
      SELECT name, slot, value_last_ts FROM rollups
      UNION ALL SELECT name, slot, value_last_ts FROM rollups_1h
      UNION ALL SELECT name, slot, value_last_ts FROM rollups_1d
      UNION ALL SELECT name, ts AS slot, NULL AS value_last_ts FROM events
    ) AS r LEFT JOIN event_types AS et ON et.name = r.name
    GROUP BY r.name
    ON CONFLICT (name) DO UPDATE SET
      type = COALESCE(event_monitoring.type, excluded.type),
      last_seen_at = MAX(COALESCE(event_monitoring.last_seen_at, excluded.last_seen_at), excluded.last_seen_at)`,
  `CREATE INDEX IF NOT EXISTS event_monitoring_active ON event_monitoring (expected_interval_ms) WHERE expected_interval_ms IS NOT NULL`,
  ...CHARTS_SCHEMA,
  // Receipt-order inspection of one name: raw-event ids increase in storage order.
  `CREATE INDEX IF NOT EXISTS events_name_id ON events (name, id)`,
];

/** Conversion-goal definitions. They are configuration, never visitor evidence. */
const GOAL_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS conversion_goals (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    event_name TEXT,
    route TEXT,
    props TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

/**
 * A/B experiments, and per experiment the units that carried a variant and the units that reached
 * each goal. A unit is a salted daily visitor hash, or a salted hash of a distinctId. A unit keeps the
 * first variant it was seen with; conversions count only under that variant. A conversion row's
 * `value` sums the `value` of every goal event that unit sent under its variant.
 */
const EXPERIMENT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS experiments (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    variants TEXT NOT NULL,
    goal_ids TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at INTEGER,
    ended_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS experiment_units (
    experiment_id TEXT NOT NULL,
    unit TEXT NOT NULL,
    variant TEXT NOT NULL,
    day INTEGER NOT NULL,
    PRIMARY KEY (experiment_id, unit)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS experiment_conversions (
    experiment_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    unit TEXT NOT NULL,
    variant TEXT NOT NULL,
    day INTEGER NOT NULL,
    value REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (experiment_id, goal_id, unit)
  ) WITHOUT ROWID`,
];

// Added after the first release, so it is also created for buckets that already exist.
const API_KEYS_TABLE = `CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    label TEXT,
    origins TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  )`;

/** The next raw-event id. Ids are handed out explicitly so deleting every row cannot make SQLite reuse one:
 * an archive deletion watermark must keep meaning only the events received before it. */
const EVENT_ID_COUNTER = "events_next_id";

const SCHEMA = [
  API_KEYS_TABLE,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  // Raw events, kept for the retention period.
  `CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    name TEXT NOT NULL,
    ok INTEGER,
    reason TEXT,
    value REAL,
    distinct_id TEXT,
    props TEXT,
    archived INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS events_name_ts ON events (name, ts)`,
  `CREATE INDEX IF NOT EXISTS events_ts ON events (ts)`,
  // Counts per event name and 5-minute slot. `slot` is the slot start in ms (UTC).
  `CREATE TABLE IF NOT EXISTS rollups (
    name TEXT NOT NULL,
    slot INTEGER NOT NULL,
    total INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    fail INTEGER NOT NULL,
    value_sum REAL NOT NULL,
    value_count INTEGER NOT NULL,
    PRIMARY KEY (name, slot)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS rollups_slot ON rollups (slot)`,
  // Counts per (event name, slot, reason).
  `CREATE TABLE IF NOT EXISTS reason_rollups (
    name TEXT NOT NULL,
    slot INTEGER NOT NULL,
    reason TEXT NOT NULL,
    total INTEGER NOT NULL,
    PRIMARY KEY (name, slot, reason)
  ) WITHOUT ROWID`,
];

const ROLLUP_COLUMNS = "name, slot, total, ok, fail, value_sum, value_count, value_last, value_last_ts";

/**
 * Short-lived rolling active-visitor tables, added when the bucket is opened for the first time
 * after upgrading (tracked by `meta.active_since`, so existing buckets start fresh).
 */
const ACTIVE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS active_events (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    name TEXT NOT NULL,
    visitor TEXT,
    page TEXT,
    identified INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS active_events_name_ts ON active_events (name, ts)`,
  `CREATE INDEX IF NOT EXISTS active_events_ts ON active_events (ts)`,
  // Near UTC midnight, adjacent-day salted hashes of one visitor map to one canonical active
  // hash for the short overlap. They expire with the rolling window and are never exposed.
  `CREATE TABLE IF NOT EXISTS active_aliases (
    hash TEXT PRIMARY KEY,
    visitor TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS active_aliases_expires ON active_aliases (expires_at)`,
];


/**
 * Derived page-view visit tables. They are idempotently ensured rather than counted in the fixed
 * migration list: the evidence is additive, and older buckets upgrade in place when next opened.
 */
/** The columns of a stored visit after its key, in the order `rebuildVisitKey` lists their values. */
const VISIT_SESSION_COLUMNS = [
  "start_ts",
  "last_ts",
  "end_ts",
  "pageviews",
  "interactions",
  "entry_path",
  "exit_path",
  "source",
  "channel",
  "referrer_host",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
] as const;

const VISIT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS visit_state (
    visitor_key TEXT PRIMARY KEY,
    day INTEGER NOT NULL,
    complete INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS visit_state_day ON visit_state (day)`,
  // Nearly every visitor-day is complete, so whether a range has one that is not takes no reading of the rest.
  `CREATE INDEX IF NOT EXISTS visit_state_incomplete ON visit_state (day) WHERE complete = 0`,
  `CREATE TABLE IF NOT EXISTS visit_sessions (
    visitor_key TEXT NOT NULL,
    id INTEGER NOT NULL,
    start_ts INTEGER NOT NULL,
    last_ts INTEGER NOT NULL,
    end_ts INTEGER NOT NULL,
    pageviews INTEGER NOT NULL,
    interactions INTEGER NOT NULL,
    entry_path TEXT,
    exit_path TEXT,
    source TEXT NOT NULL,
    channel TEXT NOT NULL,
    referrer_host TEXT,
    utm_source TEXT,
    utm_medium TEXT,
    utm_campaign TEXT,
    utm_content TEXT,
    utm_term TEXT,
    PRIMARY KEY (visitor_key, id)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS visit_sessions_start ON visit_sessions (start_ts, visitor_key, id)`,
  `CREATE TABLE IF NOT EXISTS visit_links (
    visitor_key TEXT NOT NULL,
    session_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    event_id INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (visitor_key, session_id, kind, event_id)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS visit_links_event ON visit_links (event_id)`,
];

/** Rollup rows of one tier in [lo, hi). */
type Span = { t: (typeof TIER_TABLES)[RollupTier]; lo: number; hi: number };

const COUNT_COLUMNS =
  "SUM(total) AS total, SUM(ok) AS ok, SUM(fail) AS fail, SUM(value_sum) AS value_sum, SUM(value_count) AS value_count";

export function floorTo(t: number, size: number): number {
  return Math.floor(t / size) * size;
}

/** One piece of an exact millisecond window: partial edge slots from raw events, whole slots from rollups. */
type ExactWindowSegment = { kind: "raw" | "rollup"; lo: number; hi: number };

/** A property-rollup setting with the event time from which its rows are known complete. */
type StoredPropertyRollupSetting = PropertyRollupSetting & { completeSince: number };

/**
 * Splits [from, to) at whole 5-minute slot boundaries. Rollup rows are whole slots, so only the
 * middle can come from them exactly; the at-most-two partial edge slots need raw events.
 */
function exactWindowSegments(from: number, to: number): ExactWindowSegment[] {
  const segments: ExactWindowSegment[] = [];
  if (from >= to) return segments;
  const startSlot = floorTo(from, SLOT);
  const endSlot = floorTo(to - 1, SLOT);
  if (startSlot === endSlot) {
    if (from === startSlot && to === startSlot + SLOT) segments.push({ kind: "rollup", lo: from, hi: to });
    else segments.push({ kind: "raw", lo: from, hi: to });
    return segments;
  }
  let firstWhole = from;
  if (from > startSlot) {
    segments.push({ kind: "raw", lo: from, hi: startSlot + SLOT });
    firstWhole = startSlot + SLOT;
  }
  const trailing = to < endSlot + SLOT;
  const lastWholeEnd = trailing ? endSlot : to;
  if (firstWhole < lastWholeEnd) segments.push({ kind: "rollup", lo: firstWhole, hi: lastWholeEnd });
  if (trailing) segments.push({ kind: "raw", lo: endSlot, hi: to });
  return segments;
}

/** Whether kept raw events cover [start, end), allowing the clock-edge slop of range requests. */
function rawWindowCovered(start: number, end: number, rawCompleteFrom: number): boolean {
  return start >= rawCompleteFrom || (rawCompleteFrom < end && rawCompleteFrom - start <= RAW_EDGE_MS);
}

function iso(t: number): string {
  return new Date(t).toISOString();
}

/** Extra active-state inputs for a batch: the neighbouring-day hashes of events near UTC midnight. */
export interface ActiveInsertOptions {
  aliases?: (string[] | null | undefined)[];
}

export interface ApiKeyRow {
  id: string;
  access: string | null;
  prefix: string;
  label: string | null;
  origins: string | null;
  created_at: number;
  last_used_at: number | null;
}

export function apiKey(row: ApiKeyRow): ApiKey {
  return {
    id: row.id,
    access: row.access === "manage" ? "manage" : "read",
    label: row.label,
    prefix: row.prefix,
    origins: row.origins ? (JSON.parse(row.origins) as string[]) : null,
    createdAt: iso(Number(row.created_at)),
    lastUsedAt: row.last_used_at === null ? null : iso(Number(row.last_used_at)),
  };
}

export function rate(ok: number, fail: number): number | null {
  return ok + fail === 0 ? null : ok / (ok + fail);
}

interface EventMonitorRow {
  name: string;
  type: string | null;
  expected_interval_ms: number | null;
  grace_ms: number | null;
  settings_source: string | null;
  last_seen_at: number | null;
}

function statusOfMonitor(row: EventMonitorRow, now: number): MonitorStatus {
  const expected = row.expected_interval_ms === null ? null : Number(row.expected_interval_ms);
  const grace = row.grace_ms === null ? null : Number(row.grace_ms);
  const last = row.last_seen_at === null ? null : Number(row.last_seen_at);
  const freshness = monitorState(expected, grace, last, now);
  return {
    name: row.name,
    type: row.type === "timing" ? "timing" : row.type === "gauge" ? "gauge" : "counter",
    expectedIntervalMs: expected,
    graceMs: expected === null ? null : (grace ?? 0),
    lastSeenAt: last === null ? null : iso(last),
    staleAt: freshness.staleAt === null ? null : iso(freshness.staleAt),
    state: freshness.state,
  };
}

/** Counter-like uses recorded for an event name, apart from gauge/timing type metadata. */
export type EventKind = "explicit_counter" | "untyped_value" | "untyped" | "gauge" | "timing";

const EVENT_KIND_ORDER: EventKind[] = ["explicit_counter", "untyped_value", "untyped", "gauge", "timing"];

function eventKind(e: Pick<NormalizedEvent, "type" | "value">): EventKind {
  if (e.type === "counter") return "explicit_counter";
  if (e.type === "gauge" || e.type === "timing") return e.type;
  return e.value !== null ? "untyped_value" : "untyped";
}

/** Sorts and deduplicates recorded kinds into a stable API order. */
export function normalizeKinds(kinds: Iterable<EventKind>): EventKind[] {
  const seen = new Set(kinds);
  return EVENT_KIND_ORDER.filter((kind) => seen.has(kind));
}

/** Whether recorded kinds mix explicit counter increments and untyped measurements. */
export function mixedKinds(kinds: readonly EventKind[]): boolean {
  return kinds.includes("explicit_counter") && kinds.includes("untyped_value");
}

/** Thrown by `Store.insert` when events conflict with stored event types, before any write. */
export class TypeConflictError extends Error {
  constructor(readonly errors: ValidationError[]) {
    super(errors[0]?.message ?? "event type conflict");
    this.name = "TypeConflictError";
  }
}

/** The largest finite double; sums saturate here so stored and returned values stay JSON-safe. */
const MAX_FINITE = Number.MAX_VALUE;

/** A sum kept in the finite range: infinities saturate and NaN becomes zero. */
function clampFinite(n: number): number {
  if (Number.isFinite(n)) return n;
  return n === Infinity ? MAX_FINITE : n === -Infinity ? -MAX_FINITE : 0;
}

export function counts(row: CountRow, lastValue: number | null = null): Counts {
  const total = Number(row.total ?? 0);
  const ok = Number(row.ok ?? 0);
  const fail = Number(row.fail ?? 0);
  const valueSum = clampFinite(Number(row.value_sum ?? 0));
  const valueCount = Number(row.value_count ?? 0);
  return { total, ok, fail, successRate: rate(ok, fail), valueSum, valueCount, valueAvg: valueCount ? valueSum / valueCount : null, lastValue };
}

/** The most a row takes when serialized: two bytes per character, with room for keys and numbers. */
export function webReportRowBytes(event: WebReportEventRow): number {
  let chars = (event.name?.length ?? 0) + (event.distinctId?.length ?? 0) + (event.visitor?.length ?? 0);
  for (const part of [event.web, event.props]) {
    for (const [key, value] of Object.entries(part ?? {})) chars += key.length + 8 + (typeof value === "string" ? value.length : 0);
  }
  return 128 + 2 * chars;
}

/**
 * The bounded raw scan behind web reports. It uses the `(name, ts)` index and never returns more
 * than the caller's row budget plus one row, which is how the caller learns there was more.
 */
export function webReportScanSql(fields: WebReportFields): string {
  // One JSON path is bound per field. `->` gives JSON text, which keeps booleans apart from numbers.
  const columns = [...fields.web.map((_, i) => `web -> ? AS w${i}`), ...fields.props.map((_, i) => `props -> ? AS p${i}`)];
  const meta = fields.eventMeta
    ? ["events.name", "COALESCE(event_types.type, event_monitoring.type) AS event_type", "event_monitoring.expected_interval_ms AS expected_interval_ms"]
    : [];
  const joins = fields.eventMeta
    ? " LEFT JOIN event_types ON event_types.name = events.name LEFT JOIN event_monitoring ON event_monitoring.name = events.name"
    : "";
  return `SELECT ${["events.id", "events.ts", ...(fields.visitors ? ["events.distinct_id", "events.visitor"] : []), ...columns, ...meta].join(", ")}
  FROM events INDEXED BY events_name_ts${joins} WHERE events.name = ? AND events.ts >= ? AND events.ts < ? ORDER BY events.ts LIMIT ?`;
}

/** What an insert did with a batch, including duplicate and conflict reporting for idempotency keys. */
export type InsertResult =
  | {
      ok: true;
      /** Whether any visitor was recorded. */
      counted: boolean;
      /** Events newly stored (duplicates excluded). */
      accepted: number;
      /** Retried events collapsed into earlier acceptances. */
      duplicates: number;
      /** Indexes into the input events that were newly stored. */
      stored: number[];
      /** The raw row id of each input event, or null for duplicates and events raw retention did not keep. */
      rawIds: (number | null)[];
    }
  | { ok: false; typeConflict?: boolean; nameLimit?: boolean; errors: ValidationError[] };

export interface InsertOptions extends ActiveInsertOptions {
  active?: boolean;
  /** Bucket generation that scopes idempotency keys; defaults to the bucket's stored generation. */
  generation?: string;
  /** Precomputed event fingerprints (see eventFingerprints), for events crossing a Durable Object RPC. */
  fingerprints?: (EventFingerprintSet | null)[];
}

/** Compare a stored acceptance, using the current column once a row has been upgraded. */
function fingerprintMatch(
  row: { fingerprint: string; fingerprint_v2: string | null; fingerprint_v2_legacy: string | null },
  candidate: EventFingerprintSet,
): "current" | "legacy" | null {
  // Old releases overwrite `fingerprint` without knowing the v2 columns. Only trust v2 while it
  // is still beside the legacy digest it was written for; otherwise compare as a pre-change row.
  if (row.fingerprint_v2 !== null && row.fingerprint_v2_legacy === row.fingerprint) {
    return row.fingerprint_v2 === candidate.current ? "current" : null;
  }
  return row.fingerprint === candidate.current || row.fingerprint === candidate.legacy ? "legacy" : null;
}

/** Thrown by `Store.insert` when a batch would exceed the bucket's distinct event name limit. */
export class EventLimitError extends Error {
  constructor(readonly errors: ValidationError[]) {
    super(errors[0]?.message ?? "event name limit reached");
    this.name = "EventLimitError";
  }
}

/** Thrown by `insert` when a batch reuses an idempotency key with different content. */
export class IdempotencyConflictError extends Error {
  constructor(readonly errors: ValidationError[]) {
    super("idempotencyKey was already used with different content");
    this.name = "IdempotencyConflictError";
  }
}

/**
 * The storage of one bucket. Tables are created only when the bucket is created, so a request
 * for an unknown bucket reads nothing and writes nothing.
 */
export class Store {
  private ready = false;

  constructor(
    private readonly sql: SqlLike,
    private readonly transaction: Transaction,
  ) {}

  private scanError(code: RawScanCode, limit: number): RawScanError {
    return new RawScanError(code, rawScanMessage(code, limit), limit);
  }

  /** Charges rows already scanned, or rows a bounded index count says a scan would read. */
  private chargeScanRows(budget: RawScanBudget, rows: number): void {
    if (rows <= 0) return;
    const remaining = budget.remaining;
    budget.remaining = Math.max(0, remaining - rows);
    if (rows > remaining) throw this.scanError("raw_scan_budget_exceeded", RAW_SCAN_REQUEST_ROWS);
  }

  /**
   * Counts the candidate rows of a name/time scan through its covering index, reading at most one
   * row beyond what could still be allowed. Property filters cannot use an index, so these are the
   * rows SQLite would have to inspect, whether or not they match the filter.
   */
  private prepareRawScan(name: string | null, from: number, to: number, budget: RawScanBudget): number {
    if (from >= to) return 0;
    const allowed = Math.min(RAW_SCAN_QUERY_ROWS, budget.remaining);
    const probe = allowed + 1;
    const rows = name === null
      ? Number(
          this.sql
            .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM (SELECT 1 AS x FROM events INDEXED BY events_ts WHERE ts >= ? AND ts < ? LIMIT ?)`, from, to, probe)
            .toArray()[0]?.n ?? 0,
        )
      : Number(
          this.sql
            .exec<{ n: number }>(
              `SELECT COUNT(*) AS n FROM (SELECT 1 AS x FROM events INDEXED BY events_name_ts WHERE name = ? AND ts >= ? AND ts < ? LIMIT ?)`,
              name,
              from,
              to,
              probe,
            )
            .toArray()[0]?.n ?? 0,
        );
    const remaining = budget.remaining;
    budget.remaining = Math.max(0, remaining - rows);
    if (rows > RAW_SCAN_QUERY_ROWS) throw this.scanError("raw_scan_limit_exceeded", RAW_SCAN_QUERY_ROWS);
    if (rows > remaining) throw this.scanError("raw_scan_budget_exceeded", RAW_SCAN_REQUEST_ROWS);
    return rows;
  }

  /** Reserves rows a further pass over the same bounded scan is about to read. */
  private reserveScanRows(budget: RawScanBudget, rows: number): void {
    if (rows <= 0) return;
    if (rows > budget.remaining) throw this.scanError("raw_scan_budget_exceeded", RAW_SCAN_REQUEST_ROWS);
    budget.remaining -= rows;
  }

  /** Charges one row of a bounded iterative scan as it is read. */
  private chargeIteratedRow(budget: RawScanBudget, scanned: number): void {
    this.chargeScanRows(budget, 1);
    if (scanned > RAW_SCAN_QUERY_ROWS) throw this.scanError("raw_scan_limit_exceeded", RAW_SCAN_QUERY_ROWS);
  }

  isReady(): boolean {
    if (!this.ready) {
      this.ready =
        this.sql.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'meta'`).toArray().length > 0;
      if (this.ready) {
        this.sql.exec(API_KEYS_TABLE);
        this.transaction(() => this.migrate(Date.now()));
      }
    }
    return this.ready;
  }

  /**
   * Counts `n` more events received in `month` and in the UTC day of `at` (the receipt time).
   * Imports use receipt time too, not the event's `ts`.
   */
  addUsage(month: string, n: number, at: number = Date.now()): void {
    if (n <= 0) return;
    this.sql.exec(`INSERT INTO usage (month, events) VALUES (?, ?) ON CONFLICT (month) DO UPDATE SET events = events + excluded.events`, month, n);
    this.sql.exec(`INSERT INTO usage_daily (day, events) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET events = events + excluded.events`, usageDay(at), n);
  }

  /** Events received in `month`. */
  usage(month: string): number {
    return Number(this.sql.exec<{ events: number }>(`SELECT events FROM usage WHERE month = ?`, month).toArray()[0]?.events ?? 0);
  }

  /** Events received in every month the bucket still remembers. */
  usageByMonth(): UsageTotals {
    return Object.fromEntries(
      this.sql
        .exec<{ month: string; events: number }>(`SELECT month, events FROM usage ORDER BY month`)
        .toArray()
        .map((r) => [r.month, Number(r.events)]),
    );
  }

  /**
   * Freezes usage accounting for deletion and remembers every monthly total under `deletionId`.
   * Repeating it with the same id returns the same snapshot; another id means another deletion is in progress.
   */
  prepareDeletion(deletionId: string): DeletionSnapshot | "conflict" {
    return this.transaction(() => {
      const existing = this.getMeta("deletion_id");
      if (existing !== null) {
        if (existing !== deletionId) return "conflict";
        // Usage is frozen once a deletion is prepared, so reading the rows again gives the same snapshot.
        return {
          usage: parseUsageTotals(this.getMeta("deletion_usage")) ?? this.usageByMonth(),
          daily: parseUsageDays(this.getMeta("deletion_usage_daily")) ?? this.allUsageDays(),
        };
      }
      const usage = this.usageByMonth();
      const daily = this.allUsageDays();
      this.setMeta("deletion_id", deletionId);
      this.setMeta("deletion_usage", JSON.stringify(usage));
      this.setMeta("deletion_usage_daily", JSON.stringify(daily));
      return { usage, daily };
    });
  }

  /** Whether usage accounting is frozen for a deletion in progress. */
  isDeleting(): boolean {
    return this.getMeta("deletion_id") !== null;
  }

  /**
   * From when daily receipt counts are kept in this bucket, as ms since the epoch, or null for a
   * bucket that has not recorded them yet. Days before it have no detail, rather than zero.
   */
  usageDailySince(): number | null {
    const since = this.getMeta("usage_daily_since");
    return since === null ? null : Number(since);
  }

  /** Every daily receipt row the bucket still has, and since when they were recorded. */
  allUsageDays(): UsageDays {
    const days = this.sql
      .exec<{ day: string; events: number }>(`SELECT day, events FROM usage_daily ORDER BY day`)
      .toArray()
      .map((row) => ({ day: row.day, events: Number(row.events) }));
    return { since: this.usageDailySince(), days };
  }

  /** Events received per UTC day in `month`, and since when those daily rows were recorded. */
  usageDays(month: string): UsageDays {
    const days = this.sql
      .exec<{ day: string; events: number }>(
        `SELECT day, events FROM usage_daily WHERE day >= ? AND day < ? ORDER BY day`,
        monthStart(month),
        monthStart(nextMonth(month)),
      )
      .toArray()
      .map((row) => ({ day: row.day, events: Number(row.events) }));
    return { since: this.usageDailySince(), days };
  }

  /** Call after the storage was wiped. */
  forget(): void {
    this.ready = false;
    this.experimentUnitCounts = null;
  }

  /** Creates the tables and stores the first ingest key. False when the bucket already exists. */
  initialize(keyHash: string, now: number, generation?: string, prefix = "oc_"): boolean {
    return this.transaction(() => {
      for (const statement of SCHEMA) this.sql.exec(statement);
      this.migrate(now);
      this.ready = true;
      if (this.getMeta("created_at") !== null || this.countIngestKeys() > 0) return false;
      this.sql.exec(`INSERT INTO ingest_keys (id, hash, prefix, label, created_at) VALUES (?, ?, ?, NULL, ?)`, FIRST_INGEST_KEY, keyHash, prefix, now);
      this.setMeta("created_at", String(now));
      if (generation !== undefined) this.setMeta("generation", generation);
      return true;
    });
  }

  /**
   * Brings a bucket's tables up to date; `meta.schema` counts the migrations applied. Call it
   * inside a transaction.
   */
  private migrate(now: number): void {
    const done = Number(this.getMeta("schema") ?? 0);
    if (done < MIGRATIONS.length) {
      for (const statement of MIGRATIONS.slice(done)) this.sql.exec(statement);
      // Daily receipt detail starts now; a bucket's earlier monthly total has no day breakdown.
      if (this.getMeta("usage_daily_since") === null) this.setMeta("usage_daily_since", String(now));
      this.setMeta("schema", String(MIGRATIONS.length));
    }
    // Active visitors are recorded only from now on; earlier events are never backfilled.
    if (this.getMeta("active_since") === null) {
      for (const statement of ACTIVE_SCHEMA) this.sql.exec(statement);
      this.setMeta("active_since", String(now));
    }
    // Optional idempotency key for marks, added after marks first shipped.
    ensureMarkIdempotency(this.sql);
    // Which movement a stat calls better, added after stats first shipped.
    ensureStatDirection(this.sql);
    // Formula stats and their display units, added after metric stats.
    ensureStatFormula(this.sql);
    this.ensureSeriesColumns();
    this.ensureIngestKeyOrigins();
    this.ensureIngestKeyInteractions();
    this.ensureBrowserKeyText();
    this.ensureIdempotencyFingerprintV2();
    this.ensureEventKinds();
    this.ensureEventReasons();
    this.ensurePropertyRollupSchema();
    // Alerts, their transition history and incidents. Additive: older buckets create the tables
    // when they next open, and existing counts, marks and stats are untouched.
    if (this.getMeta("alerts_schema") === null) this.setMeta("alerts_schema", "1");
    ensureAlertSchema(this.sql);
    const archiveStateAdded = this.ensureEventArchiveState();
    this.ensureEventIdCounter();
    this.ensureRawGap(now);
    if (archiveStateAdded) this.markLegacyArchiveUncertainty();
    for (const statement of VISIT_SCHEMA) this.sql.exec(statement);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS events_visitor_ts ON events (visitor, ts) WHERE visitor IS NOT NULL`);
    for (const statement of GOAL_SCHEMA) this.sql.exec(statement);
    for (const statement of EXPERIMENT_SCHEMA) this.sql.exec(statement);
    this.ensureExperimentConversionValue();
    // Visits are derived only for writes after this version first opened the bucket. Earlier raw
    // events are not backfilled. A bucket with no events or counts yet has no such gap at all.
    if (this.getMeta("visits_since") === null) {
      const hasEarlierEvidence =
        this.sql.exec(`SELECT 1 AS x FROM events LIMIT 1`).toArray().length > 0 ||
        this.sql.exec(`SELECT 1 AS x FROM rollups LIMIT 1`).toArray().length > 0 ||
        this.sql.exec(`SELECT 1 AS x FROM rollups_1h LIMIT 1`).toArray().length > 0 ||
        this.sql.exec(`SELECT 1 AS x FROM rollups_1d LIMIT 1`).toArray().length > 0;
      this.setMeta("visits_since", hasEarlierEvidence ? String(now) : "0");
    }
  }

  /**
   * Per-row archive state, added after raw archiving first shipped. Existing rows start unarchived:
   * rows below the old id watermark may have been skipped, so every one still present is written
   * again and archive reads deduplicate it. True only when this open added the column.
   */
  private ensureEventArchiveState(): boolean {
    const columns = this.sql.exec<{ name: string }>(`PRAGMA table_info(events)`).toArray();
    if (!columns.length) return false;
    const added = !columns.some((c) => c.name === "archived");
    if (added) this.sql.exec(`ALTER TABLE events ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS events_archived_ts_id ON events (archived, ts, id)`);
    return added;
  }

  /**
   * Raw rows purged before per-row archiving may or may not have reached R2: the old watermark
   * cannot say. Once they are gone there is no way to prove either, so their range stays uncertain.
   */
  private markLegacyArchiveUncertainty(): void {
    if (this.getMeta("archived_id") === null) return;
    const purged = Number(this.getMeta("purged_raw") ?? 0);
    if (purged > Number(this.getMeta("lost_raw") ?? 0)) this.setMeta("lost_raw", String(purged));
  }

  /**
   * Where raw events may be missing was not recorded at first. An older bucket starts at 0 only
   * when nothing can be missing: every id handed out is still there, and no count is older than
   * the first raw event. Otherwise it starts at the first raw event stored within an hour of its
   * time (raw retention is at least a day, so no purge reached past it), leaving out imports,
   * which may be older than events already removed.
   */
  private ensureRawGap(now: number): void {
    if (this.getMeta("purged_raw") !== null) return;
    const one = (query: string) => {
      const n = this.sql.exec<{ n: number | null }>(query).toArray()[0]?.n;
      return n === null || n === undefined ? null : Number(n);
    };
    const taken = Number(this.getMeta(EVENT_ID_COUNTER)) - 1;
    // A purged bucket has usually lost its first event, so only an intact one counts its rows.
    const intact = taken === 0 || (one(`SELECT id AS n FROM events WHERE id = 1`) !== null && one(`SELECT COUNT(*) AS n FROM events`) === taken);
    const firstCount = one(`SELECT MIN(slot) AS n FROM rollups_1d`);
    const firstRaw = one(`SELECT MIN(ts) AS n FROM events`);
    const missing = !intact || (firstCount !== null && (firstRaw === null || firstCount < floorTo(firstRaw, DAY)));
    const before = missing ? (one(`SELECT ts AS n FROM events WHERE ts >= received_at - ${HOUR} ORDER BY ts LIMIT 1`) ?? now) : 0;
    this.setMeta("purged_raw", String(before));
    this.setMeta("lost_raw", String(this.getMeta("archived_id") === null ? before : 0));
  }

  /** Records that raw events before `before` may be missing, and whether the archive lacks them too. */
  private recordRawGap(before: number, lost: boolean): void {
    for (const key of lost ? ["purged_raw", "lost_raw"] : ["purged_raw"]) {
      if (before > Number(this.getMeta(key) ?? 0)) this.setMeta(key, String(before));
    }
  }

  /**
   * Before `purged` raw events may have been removed or never stored, whatever retention is now;
   * before `lost` they may be missing from the archive as well. 0 when nothing is missing.
   */
  rawGap(): { purged: number; lost: number } {
    return { purged: Number(this.getMeta("purged_raw") ?? 0), lost: Number(this.getMeta("lost_raw") ?? 0) };
  }

  /** The saved raw retention in days, or null when it is not set (or not a valid number). */
  private savedRawRetention(): number | null {
    const saved = this.getMeta("retention");
    if (!saved) return null;
    try {
      const r = JSON.parse(saved) as { raw?: unknown };
      if (r.raw === null) return null;
      if (typeof r.raw === "number" && Number.isFinite(r.raw) && r.raw >= 0) return r.raw;
    } catch {
      // fall back to forever
    }
    return null;
  }

  /**
   * From when raw events are complete: within the current raw retention (`rawDays`, by default the
   * saved setting) and not before a gap recorded when events were purged under an earlier setting.
   * 0 when nothing is missing; a very large time when no raw events are kept.
   */
  rawCompleteFrom(now: number, rawDays?: number | null): number {
    const raw = rawDays === undefined ? this.savedRawRetention() : rawDays;
    const kept = raw === null ? 0 : rawCutoff(raw, now);
    return Math.max(kept, this.rawGap().purged);
  }

  /** Browser-key origins were added after named ingest keys; older keys keep null (any origin). */
  private ensureIngestKeyOrigins(): void {
    const columns = this.sql.exec<{ name: string }>(`PRAGMA table_info(ingest_keys)`).toArray();
    if (!columns.length) return;
    if (!columns.some((c) => c.name === "origins")) {
      this.sql.exec(`ALTER TABLE ingest_keys ADD COLUMN origins TEXT`);
    }
  }

  /** Per-unit goal values were added after the first experiments release; earlier rows sum to 0. */
  private ensureExperimentConversionValue(): void {
    const columns = this.sql.exec<{ name: string }>(`PRAGMA table_info(experiment_conversions)`).toArray();
    if (columns.length && !columns.some((c) => c.name === "value")) {
      this.sql.exec(`ALTER TABLE experiment_conversions ADD COLUMN value REAL NOT NULL DEFAULT 0`);
    }
  }

  /** Interaction permission is opt-in so existing public browser keys stay pageview-only. */
  private ensureIngestKeyInteractions(): void {
    const columns = this.sql.exec<{ name: string }>(`PRAGMA table_info(ingest_keys)`).toArray();
    if (!columns.length) return;
    if (!columns.some((c) => c.name === "interactions")) {
      this.sql.exec(`ALTER TABLE ingest_keys ADD COLUMN interactions INTEGER NOT NULL DEFAULT 0`);
    }
  }

  /** Browser keys are public, so they are also kept readable; earlier ones and server keys have only a hash. */
  private ensureBrowserKeyText(): void {
    const columns = this.sql.exec<{ name: string }>(`PRAGMA table_info(ingest_keys)`).toArray();
    if (!columns.length) return;
    if (!columns.some((c) => c.name === "browser_key")) {
      this.sql.exec(`ALTER TABLE ingest_keys ADD COLUMN browser_key TEXT`);
    }
  }

  /** The current idempotency fingerprint and the legacy digest it belongs to, beside the original one for rollback. */
  private ensureIdempotencyFingerprintV2(): void {
    const columns = this.sql.exec<{ name: string }>(`PRAGMA table_info(idempotency_keys)`).toArray();
    if (!columns.length) return;
    if (!columns.some((c) => c.name === "fingerprint_v2")) {
      this.sql.exec(`ALTER TABLE idempotency_keys ADD COLUMN fingerprint_v2 TEXT`);
    }
    if (!columns.some((c) => c.name === "fingerprint_v2_legacy")) {
      this.sql.exec(`ALTER TABLE idempotency_keys ADD COLUMN fingerprint_v2_legacy TEXT`);
    }
  }

  /**
   * Which counter-like kinds each event name has received since event kinds were recorded.
   * Older names have no rows and stay unknown, so they do not warn until new events show a mix.
   * Kept apart from event_types, which drives gauge/timing conflict rejection.
   */
  private ensureEventKinds(): void {
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS event_kinds (
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        PRIMARY KEY (name, kind)
      ) WITHOUT ROWID`,
    );
  }

  /** Creates chosen-property tables and adds the exact-coverage start to older settings rows. */
  private ensurePropertyRollupSchema(): void {
    for (const statement of PROPERTY_ROLLUP_SCHEMA) this.sql.exec(statement);
    const columns = new Set(this.sql.exec<{ name: string }>(`PRAGMA table_info(property_rollup_configs)`).toArray().map((r) => r.name));
    if (!columns.has("complete_since")) {
      this.sql.exec(`ALTER TABLE property_rollup_configs ADD COLUMN complete_since INTEGER`);
      this.sql.exec(
        `UPDATE property_rollup_configs SET complete_since = CASE WHEN since = 0 THEN 0 ELSE since + ${LIMITS.maxFutureMs + 1} END WHERE complete_since IS NULL`,
      );
    }
  }

  /**
   * The distinct failure reasons each event name has stored in its rollups, so the reason limit
   * can be enforced without scanning the reason tables. Existing buckets backfill once on open.
   */
  private ensureEventReasons(): void {
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS event_reasons (
        name TEXT NOT NULL,
        reason TEXT NOT NULL,
        PRIMARY KEY (name, reason)
      ) WITHOUT ROWID`,
    );
    if (this.getMeta("event_reasons_schema") !== null) return;
    for (const tier of ROLLUP_TIERS) {
      this.sql.exec(
        `INSERT OR IGNORE INTO event_reasons (name, reason)
         SELECT DISTINCT name, reason FROM ${TIER_TABLES[tier].reasons}`,
      );
    }
    this.setMeta("event_reasons_schema", "1");
  }

  /**
   * Unweighted submission counts and mergeable value extrema, added after earlier releases.
   * Existing rows keep nulls and stats_complete 0, so reads can mark their coverage unavailable.
   * Checked on every open like the marks column, so older buckets upgrade in place.
   */
  private ensureSeriesColumns(): void {
    for (const table of ["rollups", "rollups_1h", "rollups_1d"]) {
      const columns = new Set(this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((r) => r.name));
      if (!columns.size) continue;
      if (!columns.has("submissions")) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN submissions INTEGER`);
      if (!columns.has("value_min")) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN value_min REAL`);
      if (!columns.has("value_max")) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN value_max REAL`);
      if (!columns.has("stats_complete")) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN stats_complete INTEGER NOT NULL DEFAULT 0`);
    }
  }

  /** Starts the explicit raw-event id counter above every row present or archived so far. */
  private ensureEventIdCounter(): void {
    if (this.getMeta(EVENT_ID_COUNTER) !== null) return;
    const newest = Number(this.sql.exec<{ id: number | null }>(`SELECT MAX(id) AS id FROM events`).toArray()[0]?.id ?? 0);
    const archived = Number(this.getMeta("archived_id") ?? 0);
    this.setMeta(EVENT_ID_COUNTER, String(Math.max(newest, archived) + 1));
  }

  /** Takes `n` raw-event ids that no deletion or reuse can ever give to an older event. */
  private takeEventIds(n: number): number {
    this.ensureEventIdCounter();
    const first = Number(this.getMeta(EVENT_ID_COUNTER));
    this.setMeta(EVENT_ID_COUNTER, String(first + n));
    return first;
  }

  /** Event names reported as gauges. */
  gauges(): Set<string> {
    return new Set(
      this.sql.exec<{ name: string }>(`SELECT name FROM event_types WHERE type = 'gauge'`).toArray().map((r) => r.name),
    );
  }

  /** Runs `query` with chunks of `names` bound under `MAX_BOUND_PARAMS`, returning their rows. */
  private inNameChunks<T>(names: readonly string[], query: (placeholders: string) => string): T[] {
    const rows: T[] = [];
    for (let i = 0; i < names.length; i += MAX_BOUND_PARAMS) {
      const chunk = names.slice(i, i + MAX_BOUND_PARAMS);
      rows.push(...this.sql.exec<T>(query(chunk.map(() => "?").join(", ")), ...chunk).toArray());
    }
    return rows;
  }

  /** Typed event names (gauges and timings), with timing histogram metadata; all when `names` is omitted. */
  private eventTypes(names?: readonly string[]): Map<string, { type: "gauge" | "timing"; unit: string | null; histogram: string | null }> {
    const out = new Map<string, { type: "gauge" | "timing"; unit: string | null; histogram: string | null }>();
    if (names !== undefined && names.length === 0) return out;
    const query = (filter: string) =>
      `SELECT e.name, e.type, m.unit, m.histogram FROM event_types e
       LEFT JOIN timing_meta m ON m.name = e.name
       WHERE e.type IN ('gauge', 'timing')${filter}`;
    const rows =
      names === undefined
        ? this.sql.exec<{ name: string; type: string; unit: string | null; histogram: string | null }>(query("")).toArray()
        : this.inNameChunks<{ name: string; type: string; unit: string | null; histogram: string | null }>(
            names,
            (placeholders) => query(` AND e.name IN (${placeholders})`),
          );
    for (const row of rows) {
      out.set(row.name, { type: row.type as "gauge" | "timing", unit: row.unit ?? null, histogram: row.histogram ?? null });
    }
    return out;
  }

  typeOf(name: string): EventType {
    const row = this.sql.exec<{ type: string }>(`SELECT type FROM event_types WHERE name = ?`, name).toArray()[0];
    if (row?.type === "gauge") return "gauge";
    if (row?.type === "timing") return "timing";
    return "counter";
  }

  /** The stored type and timing metadata of a name, or null when this bucket has never seen it. */
  private storedType(name: string): { type: EventType; unit: string | null; histogram: string | null } | null {
    const row = this.sql
      .exec<{ type: string; unit: string | null; histogram: string | null }>(
        `SELECT e.type, m.unit, m.histogram FROM event_types e
         LEFT JOIN timing_meta m ON m.name = e.name
         WHERE e.name = ?`,
        name,
      )
      .toArray()[0];
    if (row && (row.type === "gauge" || row.type === "timing" || row.type === "counter")) {
      return { type: row.type as EventType, unit: row.unit ?? null, histogram: row.histogram ?? null };
    }
    for (const tier of ROLLUP_TIERS) {
      if (this.sql.exec(`SELECT 1 AS x FROM ${TIER_TABLES[tier].rollups} WHERE name = ? LIMIT 1`, name).toArray().length) {
        return { type: "counter", unit: null, histogram: null };
      }
    }
    if (this.sql.exec(`SELECT 1 AS x FROM events WHERE name = ? LIMIT 1`, name).toArray().length) {
      return { type: "counter", unit: null, histogram: null };
    }
    return null;
  }

  /** Recorded kinds per event name, in stable kind order; all names when `names` is omitted. */
  private kindsByName(names?: readonly string[]): Map<string, EventKind[]> {
    if (names !== undefined && names.length === 0) return new Map();
    const rows =
      names === undefined
        ? this.sql.exec<{ name: string; kind: string }>(`SELECT name, kind FROM event_kinds`).toArray()
        : this.inNameChunks<{ name: string; kind: string }>(names, (placeholders) => `SELECT name, kind FROM event_kinds WHERE name IN (${placeholders})`);
    const out = new Map<string, Set<EventKind>>();
    for (const row of rows) {
      const kinds = out.get(row.name) ?? new Set<EventKind>();
      kinds.add(row.kind as EventKind);
      out.set(row.name, kinds);
    }
    return new Map([...out].map(([name, kinds]) => [name, normalizeKinds(kinds)]));
  }

  private kindsOf(name: string): EventKind[] {
    return normalizeKinds(
      this.sql
        .exec<{ kind: string }>(`SELECT kind FROM event_kinds WHERE name = ?`, name)
        .toArray()
        .map((r) => r.kind as EventKind),
    );
  }

  private recordEventKinds(events: NormalizedEvent[]): void {
    const seen = new Set<string>();
    for (const e of events) {
      const kind = eventKind(e);
      const key = `${e.name}\u0000${kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      this.sql.exec(`INSERT INTO event_kinds (name, kind) VALUES (?, ?) ON CONFLICT DO NOTHING`, e.name, kind);
    }
  }

  /**
   * Events whose type conflicts with what the bucket already stores, or that use an unsupported
   * histogram version/unit. Empty when every event can be stored.
   */
  typeConflicts(events: NormalizedEvent[]): ValidationError[] {
    const errors: ValidationError[] = [];
    const kinds = new Map<string, { type: EventType; unit: string | null; histogram: string | null }>();
    for (let index = 0; index < events.length; index++) {
      const e = events[index]!;
      const type: EventType = e.type === "gauge" ? "gauge" : e.type === "timing" ? "timing" : "counter";
      const unit = type === "timing" ? (e.unit ?? HISTOGRAM_UNIT) : null;
      const histogram = type === "timing" ? (e.histogram ?? HISTOGRAM_VERSION) : null;
      if (type === "timing" && (unit !== HISTOGRAM_UNIT || histogram !== HISTOGRAM_VERSION)) {
        errors.push({
          index,
          message: `timing histograms support only ${HISTOGRAM_VERSION} in ${HISTOGRAM_UNIT}; got ${histogram ?? "unknown"} in ${unit ?? "unknown"}`,
        });
        continue;
      }
      let prev = kinds.get(e.name);
      if (prev === undefined) {
        const stored = this.storedType(e.name);
        if (stored) {
          prev = stored;
          kinds.set(e.name, stored);
        } else {
          kinds.set(e.name, { type, unit, histogram });
          continue;
        }
      }
      if (prev.type !== type) {
        errors.push({
          index,
          message: `event "${e.name}" is already a ${prev.type}; cannot store a ${type} event with the same name`,
        });
        continue;
      }
      if (type === "timing" && (prev.unit !== unit || prev.histogram !== histogram)) {
        errors.push({
          index,
          message: `event "${e.name}" uses histogram ${histogram ?? "unknown"} in ${unit ?? "unknown"}, but this bucket stores ${prev.histogram ?? "unknown"} in ${prev.unit ?? "unknown"}`,
        });
        continue;
      }
    }
    return errors;
  }

  /** Distinct event names the bucket currently holds, counted from accepted events that still exist. */
  eventNameCount(): number {
    return Number(
      this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM event_monitoring WHERE last_seen_at IS NOT NULL`).toArray()[0]?.n ?? 0,
    );
  }

  /** The bucket's current event-name and failure-reason limits, with the name count for warnings. */
  limits(): { eventNames: { used: number; limit: number }; reasons: { limit: number } } {
    return {
      eventNames: { used: this.eventNameCount(), limit: LIMITS.maxEventNamesPerBucket },
      reasons: { limit: LIMITS.maxReasonsPerEventName },
    };
  }

  /** Distinct failure reasons recorded for one event name, including rows past the current limit. */
  reasonCount(name: string): number {
    return Number(
      this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM event_reasons WHERE name = ?`, name).toArray()[0]?.n ?? 0,
    );
  }

  /** Distinct failure-reason counts for the given names, in chunks. */
  private reasonCounts(names: readonly string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (!names.length) return out;
    for (const row of this.inNameChunks<{ name: string; n: number }>(
      names,
      (placeholders) => `SELECT name, COUNT(*) AS n FROM event_reasons WHERE name IN (${placeholders}) GROUP BY name`,
    )) {
      out.set(row.name, Number(row.n));
    }
    return out;
  }

  /** Properties chosen for write-time aggregation, optionally of one event name. */
  propertyRollups(name?: string): PropertyRollupSetting[] {
    const rows = name === undefined
      ? this.sql.exec<{ name: string; key: string; since: number }>(`SELECT name, key, since FROM property_rollup_configs ORDER BY name, key`).toArray()
      : this.sql.exec<{ name: string; key: string; since: number }>(`SELECT name, key, since FROM property_rollup_configs WHERE name = ? ORDER BY key`, name).toArray();
    return rows.map((row) => ({ name: row.name, key: row.key, since: Number(row.since) }));
  }

  /** Removes one property's rows and its retention-aware value inventory. */
  private clearPropertyRollup(name: string, key: string): void {
    for (const tier of ROLLUP_TIERS) this.sql.exec(`DELETE FROM ${TIER_TABLES[tier].props} WHERE name = ? AND key = ?`, name, key);
    this.sql.exec(`DELETE FROM property_rollup_values WHERE name = ? AND key = ?`, name, key);
    this.sql.exec(`DELETE FROM property_rollup_overflow WHERE name = ? AND key = ?`, name, key);
  }

  /**
   * Replaces the properties aggregated for one event. Existing keys keep their original start;
   * added keys start now, and removed keys' bounded rows are deleted rather than read again.
   */
  setPropertyRollups(name: string, keys: string[], now: number): PropertyRollupSetting[] {
    return this.transaction(() => {
      const current = this.propertyRollups(name);
      const wanted = new Set(keys);
      for (const row of current) {
        if (wanted.has(row.key)) continue;
        this.clearPropertyRollup(row.name, row.key);
        this.sql.exec(`DELETE FROM property_rollup_configs WHERE name = ? AND key = ?`, row.name, row.key);
      }
      const existing = new Set(current.map((row) => row.key));
      const latestBefore = this.latestStoredEventTime(name);
      const completeSince = Math.max(now, latestBefore === null ? now : latestBefore + 1);
      for (const key of keys) {
        if (!existing.has(key)) {
          this.sql.exec(`INSERT INTO property_rollup_configs (name, key, since, complete_since) VALUES (?, ?, ?, ?)`, name, key, now, completeSince);
        }
      }
      return this.propertyRollups(name);
    });
  }

  /** The newest event time already stored for this name. Writes update this before activation can serialize after them. */
  private latestStoredEventTime(name: string): number | null {
    const ts = this.sql.exec<{ ts: number | null }>(`SELECT last_seen_at AS ts FROM event_monitoring WHERE name = ?`, name).toArray()[0]?.ts;
    return ts === null || ts === undefined ? null : Number(ts);
  }

  /** One property's aggregation setting, or null when it is not chosen. */
  private propertyRollupConfig(name: string, key: string): StoredPropertyRollupSetting | null {
    const row = this.sql
      .exec<{ since: number; complete_since: number | null }>(`SELECT since, complete_since FROM property_rollup_configs WHERE name = ? AND key = ?`, name, key)
      .toArray()[0];
    return row ? { name, key, since: Number(row.since), completeSince: Number(row.complete_since ?? row.since) } : null;
  }

  /**
   * Events whose event name is not yet in the bucket and would exceed the distinct-name limit.
   * Names already stored keep working, even in a bucket already over the limit after an upgrade;
   * deleting an event name removes it from the stored names and frees its place.
   */
  nameLimitConflicts(events: NormalizedEvent[]): ValidationError[] {
    const names = [...new Set(events.map((e) => e.name))];
    if (!names.length) return [];
    const existing = new Set(
      this.inNameChunks<{ name: string }>(
        names,
        (placeholders) => `SELECT name FROM event_monitoring WHERE last_seen_at IS NOT NULL AND name IN (${placeholders})`,
      ).map((r) => r.name),
    );
    let used = this.eventNameCount();
    const accepted = new Set<string>();
    const errors: ValidationError[] = [];
    for (let index = 0; index < events.length; index++) {
      const name = events[index]!.name;
      if (existing.has(name) || accepted.has(name)) continue;
      if (used < LIMITS.maxEventNamesPerBucket) {
        accepted.add(name);
        used += 1;
      } else {
        errors.push({
          index,
          message: `event name "${name}" would exceed the bucket limit of ${LIMITS.maxEventNamesPerBucket} distinct event names; move the variable part into props or delete an unused event name`,
        });
      }
    }
    return errors;
  }

  /**
   * The rollup reason key for each event: a known reason keeps its own text, a new one is
   * recorded while the event name has room, and anything past the limit is grouped as the
   * reserved other key. Raw events always keep their own reason.
   */
  private rollupReasons(events: NormalizedEvent[]): (string | null)[] {
    const counts = new Map<string, number>();
    const decisions = new Map<string, string>();
    return events.map((e) => {
      if (e.reason === null) return null;
      const key = `${e.name}\u0000${e.reason}`;
      const decided = decisions.get(key);
      if (decided !== undefined) return decided;
      let reason: string;
      const known =
        this.sql.exec(`SELECT 1 AS x FROM event_reasons WHERE name = ? AND reason = ? LIMIT 1`, e.name, e.reason).toArray().length > 0;
      if (known) {
        reason = e.reason;
      } else {
        let used = counts.get(e.name);
        if (used === undefined) {
          // Stop at the limit: a bucket already over it need not count every stored reason.
          used = Number(
            this.sql
              .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM event_reasons WHERE name = ? LIMIT ?)`, e.name, LIMITS.maxReasonsPerEventName)
              .toArray()[0]?.n ?? 0,
          );
          counts.set(e.name, used);
        }
        if (used < LIMITS.maxReasonsPerEventName) {
          this.sql.exec(`INSERT INTO event_reasons (name, reason) VALUES (?, ?)`, e.name, e.reason);
          counts.set(e.name, used + 1);
          reason = e.reason;
        } else {
          reason = OTHER_REASON;
        }
      }
      decisions.set(key, reason);
      return reason;
    });
  }

  /**
   * Whether new distinct values must still group as other. Once a property has overflowed, an old
   * overflow row may contain any value that was not in the exact inventory then. A purged exact
   * inventory therefore cannot make room again until the newest overflow write is beyond even the
   * daily rows; otherwise a reappearing value would be exact in new rows while its older total was
   * hidden in other, making a merged exact range unequal to the raw breakdown.
   */
  private propertyRollupOverflowClosed(name: string, key: string): boolean {
    const row = this.sql.exec<{ last: number }>(`SELECT last FROM property_rollup_overflow WHERE name = ? AND key = ?`, name, key).toArray()[0];
    if (!row) return false;
    if (Number(row.last) < this.purgedBefore("1d")) {
      this.sql.exec(`DELETE FROM property_rollup_overflow WHERE name = ? AND key = ?`, name, key);
      return false;
    }
    return true;
  }

  /**
   * The canonical value key each stored event uses for each configured property. The first
   * MAX_PROPERTY_ROLLUP_VALUES typed values keep their own rows; later distinct values use the
   * reserved other key. The inventory is batch-aware, so a burst of new values cannot race itself,
   * and it is touched once per distinct value rather than once per event.
   */
  private propertyRollupValues(events: NormalizedEvent[], inRollupWindow: boolean[]): {
    configs: Map<string, PropertyRollupSetting[]>;
    values: Map<string, string>;
  } {
    const names = [...new Set(events.map((e) => e.name))];
    const configs = new Map<string, PropertyRollupSetting[]>();
    for (const name of names) {
      const settings = this.propertyRollups(name);
      if (settings.length) configs.set(name, settings);
    }
    const values = new Map<string, string>();
    if (!configs.size) return { configs, values };

    const counts = new Map<string, number>();
    const overflowClosed = new Map<string, boolean>();
    const decisions = new Map<string, string>();
    const touched = new Map<string, { name: string; key: string; valueKey: string; lastSlot: number }>();
    const touch = (name: string, key: string, valueKey: string, ts: number) => {
      const id = `${name}\u0000${key}\u0000${valueKey}`;
      const current = touched.get(id);
      if (current) current.lastSlot = Math.max(current.lastSlot, ts);
      else touched.set(id, { name, key, valueKey, lastSlot: ts });
    };

    for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
      const e = events[eventIndex]!;
      if (!inRollupWindow[eventIndex]) continue;
      const settings = configs.get(e.name) ?? [];
      for (const setting of settings) {
        if (e.ts < setting.since) continue;
        const has = e.props !== null && Object.prototype.hasOwnProperty.call(e.props, setting.key);
        const canonical = encodePropertyValue(has ? e.props![setting.key] : undefined);
        const decisionId = `${e.name}\u0000${setting.key}\u0000${canonical}`;
        let valueKey = decisions.get(decisionId);
        if (valueKey === undefined) {
          const known =
            this.sql
              .exec(`SELECT 1 AS x FROM property_rollup_values WHERE name = ? AND key = ? AND value_key = ? LIMIT 1`, e.name, setting.key, canonical)
              .toArray().length > 0;
          if (known) {
            valueKey = canonical;
          } else {
            const countId = `${e.name}\u0000${setting.key}`;
            let used = counts.get(countId);
            if (used === undefined) {
              used = Number(
                this.sql
                  .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM property_rollup_values WHERE name = ? AND key = ?`, e.name, setting.key)
                  .toArray()[0]?.n ?? 0,
              );
              counts.set(countId, used);
            }
            let closed = overflowClosed.get(countId);
            if (closed === undefined) {
              closed = this.propertyRollupOverflowClosed(e.name, setting.key);
              overflowClosed.set(countId, closed);
            }
            if (used < MAX_PROPERTY_ROLLUP_VALUES && !closed) {
              this.sql.exec(
                `INSERT INTO property_rollup_values (name, key, value_key, last_slot) VALUES (?, ?, ?, ?) ON CONFLICT (name, key, value_key) DO NOTHING`,
                e.name,
                setting.key,
                canonical,
                e.ts,
              );
              counts.set(countId, used + 1);
              valueKey = canonical;
            } else {
              overflowClosed.set(countId, true);
              this.sql.exec(
                `INSERT INTO property_rollup_overflow (name, key, last) VALUES (?, ?, ?)
                 ON CONFLICT (name, key) DO UPDATE SET last = MAX(last, excluded.last)`,
                e.name,
                setting.key,
                e.ts,
              );
              valueKey = OTHER_PROPERTY_VALUE;
            }
          }
          decisions.set(decisionId, valueKey);
        }
        values.set(`${eventIndex}\u0000${setting.key}`, valueKey);
        if (valueKey !== OTHER_PROPERTY_VALUE) touch(e.name, setting.key, valueKey, e.ts);
      }
    }

    for (const row of touched.values()) {
      this.sql.exec(
        `INSERT INTO property_rollup_values (name, key, value_key, last_slot) VALUES (?, ?, ?, ?)
         ON CONFLICT (name, key, value_key) DO UPDATE SET last_slot = MAX(last_slot, excluded.last_slot)`,
        row.name,
        row.key,
        row.valueKey,
        row.lastSlot,
      );
    }
    return { configs, values };
  }

  /** Archived rows hidden by event deletions: each name through the raw-event id it was deleted at. */
  eventDeletions(): Record<string, number> {
    return Object.fromEntries(
      this.sql
        .exec<{ name: string; through_id: number }>(`SELECT name, through_id FROM event_deletions`)
        .toArray()
        .map((r) => [r.name, Number(r.through_id)]),
    );
  }

  /**
   * Removes every stored row of exactly `name`, without touching usage accounting. Archive objects
   * are immutable, so the deletion also records the raw-event id it reached; archive reads hide this
   * name up to there, while ids handed out afterwards let the same name start fresh.
   */
  deleteEvent(name: string, now: number): DeleteEventResult {
    return this.transaction(() => {
      this.ensureEventIdCounter();
      const throughId = Number(this.getMeta(EVENT_ID_COUNTER)) - 1;
      const countIn = (table: string) => Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE name = ?`, name).toArray()[0]?.n ?? 0);
      const raw = countIn("events");
      const uniqueDays = countIn("uniques_1d");
      let rollups = 0;
      let reasons = 0;
      let propertyRollups = 0;
      for (const tier of ROLLUP_TIERS) {
        rollups += countIn(TIER_TABLES[tier].rollups);
        reasons += countIn(TIER_TABLES[tier].reasons);
        propertyRollups += countIn(TIER_TABLES[tier].props);
      }
      const typeMetadata = countIn("event_types") > 0;
      const seenDays = this.sql
        .exec<{ day: number }>(`SELECT DISTINCT day FROM uniques_seen WHERE name = ?`, name)
        .toArray()
        .map((r) => Number(r.day));
      // Interactions already attributed to a visit can change its bounce and duration when their
      // event is deleted. Rebuild exactly those visitor keys after the raw rows are gone.
      const visitKeys = name === PAGE_VIEW
        ? []
        : this.sql
            .exec<{ visitor_key: string; day: number }>(
              `SELECT DISTINCT l.visitor_key, st.day FROM visit_links l
               JOIN visit_state st ON st.visitor_key = l.visitor_key
               WHERE l.event_id IN (SELECT id FROM events WHERE name = ?)`,
              name,
            )
            .toArray()
            .map((row) => ({ key: row.visitor_key, day: Number(row.day) }));

      this.sql.exec(
        `INSERT INTO event_deletions (name, deleted_at, through_id) VALUES (?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET deleted_at = excluded.deleted_at, through_id = excluded.through_id`,
        name,
        now,
        throughId,
      );
      this.sql.exec(`DELETE FROM events WHERE name = ?`, name);
      if (name === PAGE_VIEW) {
        // Engagement rows are measurement evidence for page views, so deleting page views also
        // retires every measurement that existed at this point. Later rows belong to new page views.
        this.sql.exec(
          `INSERT INTO event_deletions (name, deleted_at, through_id) VALUES (?, ?, ?)
           ON CONFLICT (name) DO UPDATE SET deleted_at = excluded.deleted_at, through_id = excluded.through_id`,
          ENGAGEMENT_EVENT,
          now,
          throughId,
        );
        this.sql.exec(`DELETE FROM events WHERE name = ?`, ENGAGEMENT_EVENT);
      }
      for (const tier of ROLLUP_TIERS) {
        this.sql.exec(`DELETE FROM ${TIER_TABLES[tier].rollups} WHERE name = ?`, name);
        this.sql.exec(`DELETE FROM ${TIER_TABLES[tier].reasons} WHERE name = ?`, name);
        this.sql.exec(`DELETE FROM ${TIER_TABLES[tier].props} WHERE name = ?`, name);
      }
      this.sql.exec(`DELETE FROM property_rollup_values WHERE name = ?`, name);
      this.sql.exec(`DELETE FROM property_rollup_overflow WHERE name = ?`, name);
      // Keeping the owner's choice means the same name may be sent again. Every old row is gone,
      // so even a historical import after this point is new data and can aggregate safely.
      this.sql.exec(`UPDATE property_rollup_configs SET since = 0, complete_since = 0 WHERE name = ?`, name);
      this.sql.exec(`DELETE FROM uniques_1d WHERE name = ?`, name);
      this.sql.exec(`DELETE FROM uniques_seen WHERE name = ?`, name);
      this.sql.exec(`DELETE FROM active_events WHERE name = ?`, name);
      this.sql.exec(`DELETE FROM event_monitoring WHERE name = ?`, name);
      this.sql.exec(`DELETE FROM timing_meta WHERE name = ?`, name);
      this.sql.exec(`DELETE FROM idempotency_keys WHERE name = ?`, name);
      for (const tier of ROLLUP_TIERS) this.sql.exec(`DELETE FROM ${TIER_TABLES[tier].bins} WHERE name = ?`, name);
      this.sql.exec(`DELETE FROM event_types WHERE name = ?`, name);
      if (name === PAGE_VIEW) {
        this.sql.exec(`DELETE FROM visit_sessions`);
        this.sql.exec(`DELETE FROM visit_links`);
        this.sql.exec(`DELETE FROM visit_state`);
        if (now > Number(this.getMeta("visits_purged") ?? 0)) this.setMeta("visits_purged", String(now));
      } else {
        for (const key of visitKeys) this.rebuildVisitKey(key.key, key.day, now);
      }
      this.sql.exec(`DELETE FROM event_kinds WHERE name = ?`, name);
      this.sql.exec(`DELETE FROM event_reasons WHERE name = ?`, name);

      // The bucket-wide visitor count overlaps other events, so rebuild it while who was seen is
      // still known. Older days keep their count: only the daily numbers remain by design, and
      // subtracting this event's count could count a shared visitor one time too few.
      for (const day of seenDays) {
        this.sql.exec(`DELETE FROM uniques_seen WHERE day = ? AND name = ?`, day, ALL);
        this.sql.exec(
          `INSERT OR IGNORE INTO uniques_seen (day, name, h)
           SELECT ?, ?, h FROM uniques_seen WHERE day = ? AND name != ? GROUP BY h`,
          day,
          ALL,
          day,
          ALL,
        );
        const n = Number(
          this.sql.exec<{ n: number }>(`SELECT COUNT(DISTINCT h) AS n FROM uniques_seen WHERE day = ? AND name != ?`, day, ALL).toArray()[0]?.n ?? 0,
        );
        if (n) {
          this.sql.exec(`INSERT INTO uniques_1d (name, slot, n) VALUES (?, ?, ?) ON CONFLICT (name, slot) DO UPDATE SET n = excluded.n`, ALL, day, n);
        } else {
          this.sql.exec(`DELETE FROM uniques_1d WHERE name = ? AND slot = ?`, ALL, day);
        }
      }

      // These starts describe what is stored now; leaving a deleted event's first reading in them
      // would make empty results look merely unknown instead of absent.
      const firstUnique = this.sql.exec<{ slot: number | null }>(`SELECT MIN(slot) AS slot FROM uniques_1d`).toArray()[0]?.slot;
      if (firstUnique === null || firstUnique === undefined) this.sql.exec(`DELETE FROM meta WHERE k = 'uniques_since'`);
      else this.setMeta("uniques_since", String(firstUnique));
      const firstVisitor = this.sql.exec<{ ts: number | null }>(`SELECT MIN(ts) AS ts FROM events WHERE visitor IS NOT NULL`).toArray()[0]?.ts;
      if (firstVisitor === null || firstVisitor === undefined) this.sql.exec(`DELETE FROM meta WHERE k = 'raw_visitors_since'`);
      else this.setMeta("raw_visitors_since", String(firstVisitor));

      return { deletedAt: now, throughId, raw, rollups, reasons, propertyRollups, uniqueDays, typeMetadata };
    });
  }

  private monitorStatus(row: EventMonitorRow, now: number): MonitorStatus {
    const status = statusOfMonitor(row, now);
    if (row.last_seen_at !== null) status.type = this.typeOf(row.name);
    return status;
  }

  monitoring(name: string, now: number = Date.now()): MonitorStatus | null {
    const row = this.sql
      .exec<EventMonitorRow>(`SELECT name, type, expected_interval_ms, grace_ms, settings_source, last_seen_at FROM event_monitoring WHERE name = ?`, name)
      .toArray()[0];
    return row ? this.monitorStatus(row, now) : null;
  }

  listMonitoring(now: number = Date.now()): MonitorStatus[] {
    return this.sql
      .exec<EventMonitorRow>(
        `SELECT name, type, expected_interval_ms, grace_ms, settings_source, last_seen_at FROM event_monitoring
         WHERE expected_interval_ms IS NOT NULL ORDER BY name`,
      )
      .toArray()
      .map((row) => this.monitorStatus(row, now));
  }

  setMonitoring(name: string, settings: { expectedIntervalMs: number; graceMs: number; type?: "counter" | "gauge" }, now: number = Date.now()): MonitorStatus {
    this.sql.exec(
      `INSERT INTO event_monitoring (name, type, expected_interval_ms, grace_ms, settings_source) VALUES (?, ?, ?, ?, 'manual')
       ON CONFLICT (name) DO UPDATE SET
         type = CASE WHEN EXISTS (SELECT 1 FROM event_types WHERE name = excluded.name AND type = 'gauge') THEN 'gauge' ELSE COALESCE(excluded.type, event_monitoring.type) END,
         expected_interval_ms = excluded.expected_interval_ms,
         grace_ms = excluded.grace_ms,
         settings_source = excluded.settings_source`,
      name,
      settings.type ?? null,
      settings.expectedIntervalMs,
      settings.graceMs,
    );
    return this.monitoring(name, now)!;
  }

  clearMonitoring(name: string): boolean {
    const found = this.sql.exec(`SELECT 1 AS x FROM event_monitoring WHERE name = ? AND expected_interval_ms IS NOT NULL`, name).toArray().length > 0;
    if (found) {
      this.sql.exec(`UPDATE event_monitoring SET expected_interval_ms = NULL, grace_ms = NULL, settings_source = 'cleared' WHERE name = ?`, name);
    }
    return found;
  }

  /**
   * The latest reading of an event before `before`. A 5-minute slot counts when it starts before
   * `before`; an hourly or daily one when its latest reading does, since it may run past `before`.
   */
  private latestBefore(name: string, before: number): number | null {
    let best: { v: number; ts: number } | null = null;
    for (const tier of ROLLUP_TIERS) {
      const table = TIER_TABLES[tier].rollups;
      const row = this.sql
        .exec<{ value_last: number | null; value_last_ts: number }>(
          `SELECT value_last, value_last_ts FROM ${table}
           WHERE name = ? AND slot < ? AND value_last_ts IS NOT NULL${tier === "5m" ? "" : " AND value_last_ts < ?"}
           ORDER BY slot DESC LIMIT 1`,
          ...(tier === "5m" ? [name, before] : [name, before, before]),
        )
        .toArray()[0];
      if (row && row.value_last !== null && (!best || Number(row.value_last_ts) > best.ts)) {
        best = { v: Number(row.value_last), ts: Number(row.value_last_ts) };
      }
    }
    return best ? best.v : null;
  }

  /** Below this time a tier's counts may already be removed; 0 when nothing was removed. */
  private purgedBefore(tier: RollupTier): number {
    return Number(this.getMeta(`purged_${tier}`) ?? 0);
  }

  /** From when aggregate counts are complete; 0 when no daily counts were removed. */
  rollupCoverageFrom(): number {
    return this.purgedBefore("1d");
  }

  /**
   * Which rollup rows hold [from, to) at the least cost when only whole pieces of `grain` ms are
   * needed, starting at multiples of `grain` shifted by `offset` ms: the middle from the coarsest
   * tier whose slots fit those pieces, and the ends, which only part of a coarse slot covers, from
   * the finest tier that still covers `from`. Without a coarser tier that fits, all of it from
   * that finest tier, as before.
   */
  private spans(from: number, to: number, grain: number, offset: number): Span[] {
    const fineTier = this.tierFor(from);
    const fine = TIER_TABLES[fineTier];
    const all: Span[] = [{ t: fine, lo: floorTo(from, fine.size), hi: to }];
    const coarseTier = [...ROLLUP_TIERS]
      .reverse()
      .find((tier) => {
        const size = TIER_TABLES[tier].size;
        return size <= grain && grain % size === 0 && offset % size === 0;
      });
    if (!coarseTier) return all;
    const coarse = TIER_TABLES[coarseTier];
    if (coarse.size <= fine.size) return all;
    const lo = Math.ceil(from / coarse.size) * coarse.size;
    const hi = floorTo(to, coarse.size);
    if (lo >= hi || lo < this.purgedBefore(coarseTier)) return all;
    return [
      { t: fine, lo: all[0]!.lo, hi: lo },
      { t: coarse, lo, hi },
      { t: fine, lo: hi, hi: to },
    ].filter((p) => p.lo < p.hi);
  }

  /** A subquery over the rollup rows of `spans`, optionally of one name, and its bindings. */
  private rollupRows(spans: Span[], name: string | null, extraColumns = ""): { sql: string; bindings: unknown[] } {
    const columns = extraColumns ? `${ROLLUP_COLUMNS}, ${extraColumns}` : ROLLUP_COLUMNS;
    const bindings: unknown[] = [];
    const parts = spans.map((p) => {
      bindings.push(p.lo, p.hi);
      if (name !== null) bindings.push(name);
      return `SELECT ${columns} FROM ${p.t.rollups} WHERE slot >= ? AND slot < ?${name !== null ? " AND name = ?" : ""}`;
    });
    return { sql: `(${parts.join(" UNION ALL ")})`, bindings };
  }

  /** A subquery over the timing bin rows of `spans`, optionally of one name, and its bindings. */
  private binRollupRows(spans: Span[], name: string | null): { sql: string; bindings: unknown[] } {
    const bindings: unknown[] = [];
    const parts = spans.map((p) => {
      bindings.push(p.lo, p.hi);
      if (name !== null) bindings.push(name);
      return `SELECT name, slot, bin, count FROM ${p.t.bins} WHERE slot >= ? AND slot < ?${name !== null ? " AND name = ?" : ""}`;
    });
    return { sql: `(${parts.join(" UNION ALL ")})`, bindings };
  }

  /**
   * Rollup spans for one chosen property when every slot they can read started after aggregation
   * did. Slots that straddle the activation are never complete, because events before the setting
   * was saved are not backfilled; such a query keeps the bounded raw path instead.
   */
  private propertyRollupPlan(
    name: string,
    key: string,
    from: number,
    to: number,
    grain: number,
    offset: number,
  ): { setting: PropertyRollupSetting; spans: Span[] } | null {
    const setting = this.propertyRollupConfig(name, key);
    if (!setting || from >= to) return null;
    const spans = this.spans(from, to, grain, offset);
    for (const span of spans) {
      const complete = Math.ceil(setting.completeSince / span.t.size) * span.t.size;
      if (span.lo < complete) return null;
      const tier = ROLLUP_TIERS.find((candidate) => TIER_TABLES[candidate].size === span.t.size);
      if (tier && span.lo < this.purgedBefore(tier)) return null;
    }
    return { setting, spans };
  }

  /** A subquery over chosen-property rows of `spans`, optionally of one exact value key. */
  private propertyRollupRows(
    spans: Span[],
    name: string,
    key: string,
    valueKey: string | null = null,
  ): { sql: string; bindings: unknown[] } {
    const columns = "name, key, slot, value_key, total, ok, fail, value_sum, value_count, value_last, value_last_ts, submissions";
    const bindings: unknown[] = [];
    const parts = spans.map((p) => {
      bindings.push(p.lo, p.hi, name, key);
      if (valueKey !== null) bindings.push(valueKey);
      return `SELECT ${columns} FROM ${p.t.props} WHERE slot >= ? AND slot < ? AND name = ? AND key = ?${valueKey !== null ? " AND value_key = ?" : ""}`;
    });
    return { sql: `(${parts.join(" UNION ALL ")})`, bindings };
  }

  /**
   * An exact millisecond window using this property's rollups where they are complete and raw
   * events everywhere before that. The rollup part starts at the first whole slot of the finest
   * tier still available at the range start that both the range and aggregation start fully cover;
   * everything earlier, including a partial edge slot and the not-yet-aggregated period, must be
   * raw. Null means no rollup portion exists, the raw part is no longer kept, or the tier rows are
   * themselves too coarse to end at the exact boundary. Callers then keep the bounded raw path.
   */
  private exactPropertyRollupPlan(
    name: string,
    key: string,
    from: number,
    to: number,
    rawCompleteFrom: number,
    grain = DAY,
    offset = 0,
  ): {
    setting: StoredPropertyRollupSetting;
    segments: ExactWindowSegment[];
    rollupPieces: { lo: number; hi: number; spans: Span[] }[];
  } | null {
    const setting = this.propertyRollupConfig(name, key);
    if (!setting || from >= to) return null;
    // No registered value means no write was ever aggregated: either nothing arrived yet, or the
    // name's writes do not build rollups at all (engagement evidence bypasses them). Rows cannot
    // tell the two apart, so the bounded raw path answers instead of a silently empty middle.
    if (!this.sql.exec(`SELECT 1 AS x FROM property_rollup_values WHERE name = ? AND key = ? LIMIT 1`, name, key).toArray().length) return null;
    const firstWhole = Math.ceil(from / SLOT) * SLOT;
    const lastWholeEnd = Math.floor(to / SLOT) * SLOT;
    if (firstWhole >= lastWholeEnd) return null;
    const size = this.statSlotSize(firstWhole);
    const rollupStart = Math.max(Math.ceil(firstWhole / size) * size, Math.ceil(setting.completeSince / size) * size);
    // The finest tier still available may be coarser than five minutes. Only whole rows of that
    // tier may end the rollup part; the rest of the exact range is a raw trailing edge.
    const rollupEnd = Math.floor(lastWholeEnd / size) * size;
    if (rollupStart >= rollupEnd) return null;
    const segments: ExactWindowSegment[] = [];
    if (from < rollupStart) segments.push({ kind: "raw", lo: from, hi: rollupStart });
    segments.push({ kind: "rollup", lo: rollupStart, hi: rollupEnd });
    if (rollupEnd < to) segments.push({ kind: "raw", lo: rollupEnd, hi: to });

    const rollupPieces: { lo: number; hi: number; spans: Span[] }[] = [];
    for (const segment of segments) {
      if (segment.kind === "raw") {
        if (!rawWindowCovered(segment.lo, segment.hi, rawCompleteFrom)) return null;
        continue;
      }
      const plan = this.propertyRollupPlan(name, key, segment.lo, segment.hi, grain, offset);
      if (!plan) return null;
      rollupPieces.push({ lo: segment.lo, hi: segment.hi, spans: plan.spans });
    }
    return { setting, segments, rollupPieces };
  }

  /** Whether this exact typed value has its own rows. Values grouped as other are not reconstructible. */
  private propertyRollupValueKnown(name: string, key: string, valueKey: string): boolean {
    if (valueKey === OTHER_PROPERTY_VALUE) return false;
    return this.sql
      .exec(`SELECT 1 AS x FROM property_rollup_values WHERE name = ? AND key = ? AND value_key = ? LIMIT 1`, name, key, valueKey)
      .toArray().length > 0;
  }

  /** Whether an exact filtered stat window can be answered from chosen-property rows plus raw edge fill. */
  propertyRollupCoversStat(q: StatQuery, from: number, to: number, rawCompleteFrom = this.rawCompleteFrom(Date.now())): boolean {
    if (q.where.length !== 1) return false;
    const metric = q.metric ?? "total";
    if (metric === "lastValue" && this.typeOf(q.name) === "gauge") return false;
    const filter = q.where[0]!;
    if (!this.propertyRollupValueKnown(q.name, filter.key, encodePropertyValue(filter.value))) return false;
    return this.exactPropertyRollupPlan(q.name, filter.key, from, to, rawCompleteFrom) !== null;
  }

  /** The event time from which this property has complete aggregation, or null when not chosen. */
  propertyRollupSince(name: string, key: string): number | null {
    return this.propertyRollupConfig(name, key)?.since ?? null;
  }

  /** The finest tier that still holds every count from `from` on, or the daily one when none does. */
  tierFor(from: number): RollupTier {
    for (const tier of ROLLUP_TIERS) {
      if (floorTo(from, TIER_TABLES[tier].size) >= this.purgedBefore(tier)) return tier;
    }
    return "1d";
  }

  getMeta(key: string): string | null {
    const row = this.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, key).toArray()[0];
    return row ? row.v : null;
  }

  setMeta(key: string, value: string): void {
    this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, key, value);
  }

  listGoals(): ConversionGoal[] {
    return this.sql
      .exec<ConversionGoalRow>(`SELECT * FROM conversion_goals ORDER BY name COLLATE NOCASE, id`)
      .toArray()
      .map(conversionGoal);
  }

  getGoal(id: string): ConversionGoal | null {
    const row = this.sql.exec<ConversionGoalRow>(`SELECT * FROM conversion_goals WHERE id = ?`, id).toArray()[0];
    return row ? conversionGoal(row) : null;
  }

  private goalNameTaken(name: string, exceptId: string | null = null): boolean {
    return this.listGoals().some((goal) => goal.id !== exceptId && goal.name.toLowerCase() === name.toLowerCase());
  }

  createGoal(id: string, input: ConversionGoalInput, now: number): ConversionGoal | "exists" | "full" {
    if (this.sql.exec(`SELECT 1 AS x FROM conversion_goals WHERE id = ?`, id).toArray().length) return "exists";
    if (Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM conversion_goals`).toArray()[0]?.n ?? 0) >= GOAL_LIMITS.maxGoals) return "full";
    if (this.goalNameTaken(input.name)) return "exists";
    this.sql.exec(
      `INSERT INTO conversion_goals (id, name, kind, event_name, route, props, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.kind,
      input.eventName,
      input.route,
      JSON.stringify(input.props),
      now,
      now,
    );
    return this.getGoal(id)!;
  }

  /** The names of running or stopped experiments that measure a goal; a draft can still drop it. */
  experimentsUsingGoal(id: string): string[] {
    return this.listExperiments()
      .filter((x) => x.status !== "draft" && x.goalIds.includes(id))
      .map((x) => x.name);
  }

  /**
   * "in_use" when the patch changes what the goal matches while a running or stopped experiment
   * measures it: its counts so far would mix two definitions. Renaming is always allowed.
   */
  updateGoal(id: string, patch: Partial<ConversionGoalInput>, now: number): ConversionGoal | "exists" | "in_use" | null {
    const current = this.getGoal(id);
    if (!current) return null;
    const next: ConversionGoalInput = {
      name: patch.name ?? current.name,
      kind: patch.kind ?? current.kind,
      eventName: patch.eventName !== undefined ? patch.eventName : current.eventName,
      route: patch.route !== undefined ? patch.route : current.route,
      props: patch.props ?? current.props,
    };
    const redefined =
      next.kind !== current.kind || next.eventName !== current.eventName || next.route !== current.route || JSON.stringify(next.props) !== JSON.stringify(current.props);
    if (redefined && this.experimentsUsingGoal(id).length) return "in_use";
    if (this.goalNameTaken(next.name, id)) return "exists";
    this.sql.exec(
      `UPDATE conversion_goals SET name = ?, kind = ?, event_name = ?, route = ?, props = ?, updated_at = ? WHERE id = ?`,
      next.name,
      next.kind,
      next.eventName,
      next.route,
      JSON.stringify(next.props),
      now,
      id,
    );
    return this.getGoal(id);
  }

  /** "in_use" while a running or stopped experiment measures the goal. */
  deleteGoal(id: string): boolean | "in_use" {
    const found = this.sql.exec(`SELECT 1 AS x FROM conversion_goals WHERE id = ?`, id).toArray().length > 0;
    if (!found) return false;
    if (this.experimentsUsingGoal(id).length) return "in_use";
    this.sql.exec(`DELETE FROM conversion_goals WHERE id = ?`, id);
    return true;
  }

  listExperiments(): Experiment[] {
    return this.sql
      .exec<ExperimentRow>(`SELECT * FROM experiments ORDER BY created_at DESC, id`)
      .toArray()
      .map(experimentRow);
  }

  getExperiment(id: string): Experiment | null {
    const row = this.sql.exec<ExperimentRow>(`SELECT * FROM experiments WHERE id = ?`, id).toArray()[0];
    return row ? experimentRow(row) : null;
  }

  private experimentKeyTaken(key: string, exceptId: string | null = null): boolean {
    return this.sql.exec(`SELECT 1 AS x FROM experiments WHERE key = ? AND id IS NOT ?`, key, exceptId).toArray().length > 0;
  }

  createExperiment(id: string, input: ExperimentInput, now: number): Experiment | "exists" | "full" {
    if (this.sql.exec(`SELECT 1 AS x FROM experiments WHERE id = ?`, id).toArray().length) return "exists";
    if (Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM experiments`).toArray()[0]?.n ?? 0) >= EXPERIMENT_LIMITS.maxExperiments) return "full";
    if (this.experimentKeyTaken(input.key)) return "exists";
    this.sql.exec(
      `INSERT INTO experiments (id, key, name, variants, goal_ids, status, started_at, ended_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'draft', NULL, NULL, ?, ?)`,
      id,
      input.key,
      input.name,
      JSON.stringify(input.variants),
      JSON.stringify(input.goalIds),
      now,
      now,
    );
    return this.getExperiment(id)!;
  }

  /**
   * Applies an update. The key and variants change only in draft; status moves draft to running
   * to stopped. Null when the experiment does not exist.
   */
  updateExperiment(id: string, patch: ExperimentPatch, now: number): Experiment | "exists" | "locked" | "transition" | null {
    const current = this.getExperiment(id);
    if (!current) return null;
    if (current.status !== "draft" && (patch.key !== undefined || patch.variants !== undefined)) return "locked";
    let status = current.status;
    let startedAt = current.startedAt === null ? null : Date.parse(current.startedAt);
    let endedAt = current.endedAt === null ? null : Date.parse(current.endedAt);
    if (patch.status !== undefined && patch.status !== current.status) {
      if (patch.status === "running" && current.status === "draft") {
        status = "running";
        startedAt = now;
      } else if (patch.status === "stopped" && current.status === "running") {
        status = "stopped";
        endedAt = now;
      } else {
        return "transition";
      }
    }
    const key = patch.key ?? current.key;
    if (this.experimentKeyTaken(key, id)) return "exists";
    this.sql.exec(
      `UPDATE experiments SET key = ?, name = ?, variants = ?, goal_ids = ?, status = ?, started_at = ?, ended_at = ?, updated_at = ? WHERE id = ?`,
      key,
      patch.name ?? current.name,
      JSON.stringify(patch.variants ?? current.variants),
      JSON.stringify(patch.goalIds ?? current.goalIds),
      status,
      startedAt,
      endedAt,
      now,
      id,
    );
    return this.getExperiment(id);
  }

  deleteExperiment(id: string): boolean {
    const found = this.sql.exec(`SELECT 1 AS x FROM experiments WHERE id = ?`, id).toArray().length > 0;
    if (!found) return false;
    this.sql.exec(`DELETE FROM experiment_conversions WHERE experiment_id = ?`, id);
    this.sql.exec(`DELETE FROM experiment_units WHERE experiment_id = ?`, id);
    this.sql.exec(`DELETE FROM experiments WHERE id = ?`, id);
    this.experimentUnitCounts = null;
    return true;
  }

  /**
   * Records units and conversions. A unit keeps the variant it was first seen with; a conversion
   * counts once per unit and goal, and only when it carries that variant. Every goal event under
   * that variant adds its value to the unit's sum for the goal.
   */
  recordExperimentObservations(observations: ExperimentObservation[]): void {
    if (!observations.length) return;
    this.transaction(() => {
      for (const o of observations) {
        const perExperiment = this.experimentUnitCount(o.experimentId);
        if (perExperiment < EXPERIMENT_LIMITS.maxUnitsPerExperiment && this.experimentUnitTotal() < EXPERIMENT_LIMITS.maxUnitsPerBucket) {
          const inserted = this.sql
            .exec(
              `INSERT INTO experiment_units (experiment_id, unit, variant, day) VALUES (?, ?, ?, ?) ON CONFLICT (experiment_id, unit) DO NOTHING RETURNING 1 AS x`,
              o.experimentId,
              o.unit,
              o.variant,
              o.day,
            )
            .toArray().length;
          if (inserted > 0) this.noteExperimentUnits(o.experimentId, 1);
        }
        if (!o.goalIds.length) continue;
        const assigned = this.sql
          .exec<{ variant: string }>(`SELECT variant FROM experiment_units WHERE experiment_id = ? AND unit = ?`, o.experimentId, o.unit)
          .toArray()[0]?.variant;
        if (assigned !== o.variant) continue;
        for (const goalId of o.goalIds) {
          this.sql.exec(
            `INSERT INTO experiment_conversions (experiment_id, goal_id, unit, variant, day, value) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (experiment_id, goal_id, unit) DO UPDATE SET value = value + excluded.value`,
            o.experimentId,
            goalId,
            o.unit,
            o.variant,
            o.day,
            Number.isFinite(o.value) ? o.value! : 0,
          );
        }
      }
    });
  }

  /** Units per experiment and in all, counted once per object lifetime and kept current as units are added. */
  private experimentUnitCounts: Map<string, number> | null = null;
  private experimentUnitSum = 0;

  private loadExperimentUnitCounts(): Map<string, number> {
    if (this.experimentUnitCounts) return this.experimentUnitCounts;
    const counts = new Map<string, number>();
    let sum = 0;
    for (const row of this.sql.exec<{ experiment_id: string; n: number }>(`SELECT experiment_id, COUNT(*) AS n FROM experiment_units GROUP BY experiment_id`)) {
      counts.set(row.experiment_id, Number(row.n));
      sum += Number(row.n);
    }
    this.experimentUnitCounts = counts;
    this.experimentUnitSum = sum;
    return counts;
  }

  private experimentUnitCount(id: string): number {
    return this.loadExperimentUnitCounts().get(id) ?? 0;
  }

  private experimentUnitTotal(): number {
    this.loadExperimentUnitCounts();
    return this.experimentUnitSum;
  }

  private noteExperimentUnits(id: string, delta: number): void {
    const counts = this.loadExperimentUnitCounts();
    counts.set(id, (counts.get(id) ?? 0) + delta);
    this.experimentUnitSum += delta;
  }

  experimentCounts(id: string): ExperimentCounts {
    const units: Record<string, number> = {};
    let anonymousUnits = 0;
    for (const row of this.sql.exec<{ variant: string; n: number; anon: number }>(
      `SELECT variant, COUNT(*) AS n, TOTAL(unit LIKE 'v:%') AS anon FROM experiment_units WHERE experiment_id = ? GROUP BY variant`,
      id,
    )) {
      units[row.variant] = Number(row.n);
      anonymousUnits += Number(row.anon);
    }
    const conversions: Record<string, Record<string, number>> = {};
    const values: Record<string, Record<string, { sum: number; sumSquares: number }>> = {};
    for (const row of this.sql.exec<{ goal_id: string; variant: string; n: number; total: number; squares: number }>(
      `SELECT goal_id, variant, COUNT(*) AS n, TOTAL(value) AS total, TOTAL(value * value) AS squares
       FROM experiment_conversions WHERE experiment_id = ? GROUP BY goal_id, variant`,
      id,
    )) {
      (conversions[row.goal_id] ??= {})[row.variant] = Number(row.n);
      (values[row.goal_id] ??= {})[row.variant] = { sum: Number(row.total), sumSquares: Number(row.squares) };
    }
    return { units, conversions, values, anonymousUnits };
  }

  createIngestKey(k: { id: string; hash: string; prefix: string; label: string | null; origins?: string[] | null; interactions?: boolean; browserKey?: string | null; now: number }): IngestKey {
    const origins = k.origins && k.origins.length ? k.origins : null;
    this.sql.exec(
      `INSERT INTO ingest_keys (id, hash, prefix, label, origins, interactions, browser_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      k.id,
      k.hash,
      k.prefix,
      k.label,
      origins ? JSON.stringify(origins) : null,
      k.interactions === true ? 1 : 0,
      origins ? (k.browserKey ?? null) : null,
      k.now,
    );
    return { id: k.id, label: k.label, prefix: k.prefix, origins, interactions: k.interactions === true, createdAt: iso(k.now), lastUsedAt: null };
  }

  /** Revokes every ingest key and leaves only this one. */
  replaceIngestKeys(k: { id: string; hash: string; prefix: string; label: string | null; origins?: string[] | null; interactions?: boolean; browserKey?: string | null; now: number }): IngestKey {
    return this.transaction(() => {
      this.sql.exec(`DELETE FROM ingest_keys`);
      return this.createIngestKey(k);
    });
  }

  countIngestKeys(): number {
    return Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ingest_keys`).toArray()[0]?.n ?? 0);
  }

  listIngestKeys(): IngestKey[] {
    return this.sql
      .exec<IngestKeyRow>(`SELECT id, prefix, label, origins, interactions, browser_key, created_at, last_used_at FROM ingest_keys ORDER BY created_at, id`)
      .toArray()
      .map(ingestKey);
  }

  deleteIngestKey(id: string): boolean {
    const found = this.sql.exec(`SELECT 1 AS x FROM ingest_keys WHERE id = ?`, id).toArray().length > 0;
    if (found) this.sql.exec(`DELETE FROM ingest_keys WHERE id = ?`, id);
    return found;
  }

  /**
   * The ingest key matching `hash`, with its configured origins, recording the use at most once
   * a minute per key. Null when the bucket has no such key.
   */
  useIngestKeyInfo(hash: string, now: number): IngestKey | null {
    const row = this.sql
      .exec<IngestKeyRow>(`SELECT id, prefix, label, origins, interactions, created_at, last_used_at FROM ingest_keys WHERE hash = ?`, hash)
      .toArray()[0];
    if (!row) return null;
    let lastUsedAt = row.last_used_at;
    if (lastUsedAt === null || now - Number(lastUsedAt) > 60_000) {
      this.sql.exec(`UPDATE ingest_keys SET last_used_at = ? WHERE id = ?`, now, row.id);
      lastUsedAt = now;
    }
    return { ...ingestKey({ ...row, last_used_at: lastUsedAt }) };
  }

  /** Whether `hash` is one of the bucket's ingest keys; records the use at most once a minute per key. */
  useIngestKey(hash: string, now: number): boolean {
    return this.useIngestKeyInfo(hash, now) !== null;
  }

  createApiKey(k: { id: string; hash: string; prefix: string; label: string | null; origins: string[] | null; access: Access; now: number }): ApiKey {
    this.sql.exec(
      `INSERT INTO api_keys (id, hash, prefix, label, origins, access, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      k.id,
      k.hash,
      k.prefix,
      k.label,
      k.origins ? JSON.stringify(k.origins) : null,
      k.access === "manage" ? "manage" : null,
      k.now,
    );
    return { id: k.id, access: k.access, label: k.label, prefix: k.prefix, origins: k.origins, createdAt: iso(k.now), lastUsedAt: null };
  }

  countApiKeys(): number {
    return Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM api_keys`).toArray()[0]?.n ?? 0);
  }

  listApiKeys(): ApiKey[] {
    return this.sql
      .exec<ApiKeyRow>(`SELECT id, access, prefix, label, origins, created_at, last_used_at FROM api_keys ORDER BY created_at, id`)
      .toArray()
      .map(apiKey);
  }

  deleteApiKey(id: string): boolean {
    const found = this.sql.exec(`SELECT 1 AS x FROM api_keys WHERE id = ?`, id).toArray().length > 0;
    if (found) this.sql.exec(`DELETE FROM api_keys WHERE id = ?`, id);
    return found;
  }

  /** Looks a key up by its hash and records the use, at most once a minute per key. */
  useApiKey(hash: string, now: number): ApiKey | null {
    const row = this.sql
      .exec<ApiKeyRow>(`SELECT id, access, prefix, label, origins, created_at, last_used_at FROM api_keys WHERE hash = ?`, hash)
      .toArray()[0];
    if (!row) return null;
    if (row.last_used_at === null || now - Number(row.last_used_at) > 60_000) {
      this.sql.exec(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`, now, row.id);
    }
    return apiKey(row);
  }

  /**
   * The random salt that visitor hashes of one UTC day are made with. It is deleted with that
   * day's visitors, after which a hash can no longer be tied to who sent it.
   */
  uniqueSalt(day: number): string {
    const k = `uv_salt:${day}`;
    let salt = this.getMeta(k);
    if (salt === null) {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      salt = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
      this.setMeta(k, salt);
    }
    return salt;
  }

  /** Removes one visitor key's derived visit rows; the key itself never leaves the bucket. */
  private deleteVisitKey(visitorKey: string): void {
    this.sql.exec(`DELETE FROM visit_sessions WHERE visitor_key = ?`, visitorKey);
    this.sql.exec(`DELETE FROM visit_links WHERE visitor_key = ?`, visitorKey);
    this.sql.exec(`DELETE FROM visit_state WHERE visitor_key = ?`, visitorKey);
  }

  /**
   * Rebuilds every visit of one salted daily visitor key from the raw rows still stored for it.
   * Only rows that differ from the stored derivation are written: every batch of a visitor rebuilds
   * their day, and rewriting all of it would cost more with each page. The writes run inside the
   * caller's transaction, so report reads see either the old derivation or the new one, never a
   * partially rewritten key. Too much evidence is not sampled: the key is marked incomplete
   * instead, and report coverage says visit data is partial.
   */
  private rebuildVisitKey(visitorKey: string, day: number, now: number): void {
    interface VisitRow {
      id: number;
      ts: number;
      name: string;
      props: string | null;
      web: string | null;
      event_type: string | null;
      expected_interval_ms: number | null;
    }
    const rows = this.sql
      .exec<VisitRow>(
        `SELECT events.id, events.ts, events.name, events.props, events.web,
           COALESCE(event_types.type, event_monitoring.type) AS event_type,
           event_monitoring.expected_interval_ms
         FROM events
         LEFT JOIN event_types ON event_types.name = events.name
         LEFT JOIN event_monitoring ON event_monitoring.name = events.name
         WHERE events.visitor = ? AND events.ts >= ? AND events.ts < ?
           AND (events.name = ?
             OR (COALESCE(event_types.type, event_monitoring.type) IS NOT 'gauge'
               AND COALESCE(event_types.type, event_monitoring.type) IS NOT 'timing'
               AND event_monitoring.expected_interval_ms IS NULL))
         ORDER BY events.ts, events.id LIMIT ?`,
        visitorKey,
        day,
        day + DAY,
        PAGE_VIEW,
        VISIT_REBUILD_MAX_EVENTS + 1,
      )
      .toArray();

    if (!rows.length || rows.length > VISIT_REBUILD_MAX_EVENTS) {
      const stored = this.sql.exec<{ complete: number }>(`SELECT complete FROM visit_state WHERE visitor_key = ?`, visitorKey).toArray()[0];
      // Already marked incomplete: nothing of the key is left to remove or to write again.
      if (rows.length && stored && Number(stored.complete) === 0) return;
      if (stored) this.deleteVisitKey(visitorKey);
      if (rows.length) {
        this.sql.exec(`INSERT INTO visit_state (visitor_key, day, complete, updated_at) VALUES (?, ?, 0, ?)`, visitorKey, day, now);
      }
      return;
    }

    const events: VisitEventRow[] = rows.map((row) => ({
      id: Number(row.id),
      ts: Number(row.ts),
      name: row.name,
      type: row.event_type === "gauge" || row.event_type === "timing" ? row.event_type : "counter",
      expectedIntervalMs: row.expected_interval_ms === null ? null : Number(row.expected_interval_ms),
      props: row.props ? (JSON.parse(row.props) as Record<string, PropValue>) : null,
      web: row.web ? (JSON.parse(row.web) as Partial<WebContext>) : null,
    }));
    const visits = reconstructVisits(events);
    this.sql.exec(
      `INSERT INTO visit_state (visitor_key, day, complete, updated_at) VALUES (?, ?, 1, ?)
       ON CONFLICT (visitor_key) DO UPDATE SET day = excluded.day, complete = 1, updated_at = excluded.updated_at
       WHERE visit_state.complete <> 1 OR visit_state.day <> excluded.day`,
      visitorKey,
      day,
      now,
    );

    const storedSessions = new Map(
      this.sql
        .exec<Record<string, string | number | null>>(`SELECT * FROM visit_sessions WHERE visitor_key = ?`, visitorKey)
        .toArray()
        .map((row) => [Number(row.id), JSON.stringify(VISIT_SESSION_COLUMNS.map((column) => row[column]))] as const),
    );
    const linkKey = (session: number, kind: string, eventId: number) => `${session} ${kind} ${eventId}`;
    const storedLinks = new Map(
      this.sql
        .exec<{ session_id: number; kind: string; event_id: number }>(`SELECT session_id, kind, event_id FROM visit_links WHERE visitor_key = ?`, visitorKey)
        .toArray()
        .map((row) => [linkKey(Number(row.session_id), row.kind, Number(row.event_id)), row] as const),
    );
    const rowsById = new Map(events.map((event) => [event.id, event]));
    visits.forEach((visit, index) => {
      const id = index + 1;
      const values = [
        visit.startTs,
        visit.lastTs,
        visit.endTs,
        visit.pageviews,
        visit.interactions,
        visit.entryPath,
        visit.exitPath,
        visit.source,
        visit.channel,
        visit.referrerHost,
        visit.utmSource,
        visit.utmMedium,
        visit.utmCampaign,
        visit.utmContent,
        visit.utmTerm,
      ];
      if (storedSessions.get(id) !== JSON.stringify(values)) {
        this.sql.exec(
          `INSERT INTO visit_sessions (visitor_key, id, ${VISIT_SESSION_COLUMNS.join(", ")})
           VALUES (?, ?, ${VISIT_SESSION_COLUMNS.map(() => "?").join(", ")})
           ON CONFLICT (visitor_key, id) DO UPDATE SET ${VISIT_SESSION_COLUMNS.map((column) => `${column} = excluded.${column}`).join(", ")}`,
          visitorKey,
          id,
          ...values,
        );
      }
      storedSessions.delete(id);
      for (const eventId of visit.eventIds) {
        const event = rowsById.get(eventId)!;
        const kind = event.name === PAGE_VIEW ? "pv" : "interaction";
        // What is left in `storedLinks` afterwards no longer belongs to any visit.
        if (storedLinks.delete(linkKey(id, kind, eventId))) continue;
        this.sql.exec(
          `INSERT INTO visit_links (visitor_key, session_id, kind, event_id, ts) VALUES (?, ?, ?, ?, ?)`,
          visitorKey,
          id,
          kind,
          eventId,
          event.ts,
        );
      }
    });
    for (const id of storedSessions.keys()) {
      this.sql.exec(`DELETE FROM visit_sessions WHERE visitor_key = ? AND id = ?`, visitorKey, id);
    }
    for (const link of storedLinks.values()) {
      this.sql.exec(
        `DELETE FROM visit_links WHERE visitor_key = ? AND session_id = ? AND kind = ? AND event_id = ?`,
        visitorKey,
        link.session_id,
        link.kind,
        link.event_id,
      );
    }
  }

  /**
   * Stores internal engagement updates as raw rows only. They deliberately bypass rollups,
   * unique-visitor state, monitoring, live notifications and active-visitor state: an update is
   * measurement evidence for an existing `$pv`, never a page view, conversion or activity signal.
   * Usage accounting still counts accepted updates because they are received measurement traffic.
   * Returns how many rows raw retention kept.
   */
  insertEngagementUpdates(updates: EngagementUpdate[], receivedAt: number, keepRaw: boolean, rawFrom: number = -Infinity): number {
    return this.transaction(() => {
      const kept = keepRaw ? updates.filter((update) => update.ts >= rawFrom) : [];
      if (kept.length) {
        let nextId = this.takeEventIds(kept.length);
        for (const update of kept) {
          const props = {
            token: update.token,
            path: update.path,
            seq: update.seq,
            visibleMs: update.visibleMs,
            maxDepth: update.maxDepth,
            final: update.final,
          };
          this.sql.exec(
            `INSERT INTO events (id, ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web) VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, 1, NULL)`,
            nextId++,
            update.ts,
            receivedAt,
            ENGAGEMENT_EVENT,
            JSON.stringify(props),
          );
        }
      }
      this.addUsage(usageMonth(receivedAt), updates.length, receivedAt);
      return kept.length;
    });
  }

  /**
   * Adds events to the 5-minute, hourly and daily counts, to the raw table when `keepRaw` is
   * set, and to the month's usage accounting. `visitors[i]` is the salted hash of who sent event
   * `i`, or null to leave it out of the unique counts. An event goes into a tier only from
   * `from[tier]` on, so an import leaves out what a tier no longer keeps. Returns whether any
   * visitor was recorded; throws when an idempotency key was reused with different content.
   */
  insert(
    events: NormalizedEvent[],
    receivedAt: number,
    keepRaw: boolean,
    visitors: (string | null)[] = [],
    from: Partial<Record<Tier, number>> = {},
    options: InsertOptions = {},
  ): boolean {
    const result = this.insertIdempotent(events, receivedAt, keepRaw, visitors, from, options);
    if (!result.ok && result.typeConflict) throw new TypeConflictError(result.errors);
    if (!result.ok && result.nameLimit) throw new EventLimitError(result.errors);
    if (!result.ok) throw new IdempotencyConflictError(result.errors);
    return result.counted;
  }

  /**
   * Inserts a batch atomically, together with the acceptance records of any idempotency keys in
   * it. Events whose key was already accepted for this bucket generation within
   * IDEMPOTENCY_WINDOW_MS are collapsed when their normalized content matches, or reported as
   * indexed conflicts (and nothing is written) when it differs. Unkeyed events behave as before.
   */
  insertIdempotent(
    events: NormalizedEvent[],
    receivedAt: number,
    keepRaw: boolean,
    visitors: (string | null)[] = [],
    from: Partial<Record<Tier, number>> = {},
    options: InsertOptions = {},
  ): InsertResult {
    return this.transaction((): InsertResult => {
      const typeErrors = this.typeConflicts(events);
      const nameErrors = this.nameLimitConflicts(events);
      if (typeErrors.length || nameErrors.length) {
        const errors = [...typeErrors, ...nameErrors].sort((a, b) => a.index - b.index).slice(0, 20);
        return {
          ok: false,
          ...(typeErrors.length ? { typeConflict: true } : {}),
          ...(nameErrors.length ? { nameLimit: true } : {}),
          errors,
        };
      }
      const generation = options.generation ?? this.getMeta("generation") ?? "";
      const conflict = "idempotencyKey was already used with different content";
      const batchKeys = new Map<string, EventFingerprintSet>();
      const newKeys = new Map<string, { fingerprint: string; fingerprintV2: string; name: string }>();
      const migrateKeys = new Map<string, { current: string; legacy: string }>();
      const stored: number[] = [];
      const errors: ValidationError[] = [];
      let duplicates = 0;
      for (let i = 0; i < events.length; i++) {
        const e = events[i]!;
        if (e.idempotencyKey === undefined) {
          stored.push(i);
          continue;
        }
        if (!options.fingerprints?.[i] && e.idempotencyIp) throw new Error("Expected a precomputed digest");
        const fingerprint = options.fingerprints?.[i] ?? eventFingerprintSet(e);
        const key = e.idempotencyKey;
        const earlier = batchKeys.get(key);
        if (earlier !== undefined) {
          if (earlier.current !== fingerprint.current) errors.push({ index: i, message: conflict });
          else duplicates++;
          continue;
        }
        const row = this.sql
          .exec<{ fingerprint: string; fingerprint_v2: string | null; fingerprint_v2_legacy: string | null; expires_at: number }>(
            `SELECT fingerprint, fingerprint_v2, fingerprint_v2_legacy, expires_at FROM idempotency_keys WHERE generation = ? AND key = ?`,
            generation,
            key,
          )
          .toArray()[0];
        if (row && Number(row.expires_at) > receivedAt) {
          const match = fingerprintMatch(row, fingerprint);
          if (match === null) errors.push({ index: i, message: conflict });
          else {
            duplicates++;
            if (match === "legacy") migrateKeys.set(key, { current: fingerprint.current, legacy: row.fingerprint });
          }
          batchKeys.set(key, fingerprint);
          continue;
        }
        batchKeys.set(key, fingerprint);
        newKeys.set(key, { fingerprint: fingerprint.legacy ?? fingerprint.current, fingerprintV2: fingerprint.current, name: e.name });
        stored.push(i);
      }
      if (errors.length) return { ok: false, errors: errors.slice(0, 20) };
      for (const [key, fingerprint] of migrateKeys) {
        this.sql.exec(
          `UPDATE idempotency_keys SET fingerprint_v2 = ?, fingerprint_v2_legacy = ? WHERE generation = ? AND key = ?`,
          fingerprint.current,
          fingerprint.legacy,
          generation,
          key,
        );
      }
      if (stored.length === 0) return { ok: true, counted: false, accepted: 0, duplicates, stored, rawIds: events.map(() => null) };

      const storedEvents = stored.map((i) => events[i]!);
      const storedVisitors = stored.map((i) => visitors[i] ?? null);
      const rollupReasons = this.rollupReasons(storedEvents);
      type Rollup = {
        bins: BinCounts;
        name: string;
        slot: number;
        last: number | null;
        lastTs: number | null;
        submissions: number;
        min: number | null;
        max: number | null;
      } & Record<keyof CountRow, number>;
      type PropertyRollup = {
        name: string;
        key: string;
        slot: number;
        valueKey: string;
        total: number;
        ok: number;
        fail: number;
        value_sum: number;
        value_count: number;
        last: number | null;
        lastTs: number | null;
        submissions: number;
      };
      // Aggregate the batch first so each row is written once per tier.
      const tiers = ROLLUP_TIERS.map((tier) => ({
        ...TIER_TABLES[tier],
        from: from[tier] ?? -Infinity,
        rows: new Map<string, Rollup>(),
        reasonRows: new Map<string, { name: string; slot: number; reason: string; total: number }>(),
        propertyRows: new Map<string, PropertyRollup>(),
      }));
      const inRollupWindow = storedEvents.map((e) => tiers.some((t) => e.ts >= t.from));
      const propertyInfo = this.propertyRollupValues(storedEvents, inRollupWindow);
      const gauges = new Set<string>();
      const timings = new Map<string, {unit:string; histogram:string}>();
      const latest = new Map<string, {ts: number; type: EventType}>();
      const declared = new Map<string, {expected:number; grace:number}>();
      for (let eventIndex = 0; eventIndex < storedEvents.length; eventIndex++) {
        const e = storedEvents[eventIndex]!;
        const rollupReason = rollupReasons[eventIndex]!;
        if (e.ts > (latest.get(e.name)?.ts ?? -Infinity)) latest.set(e.name, {ts:e.ts, type:e.type ?? "counter"});
        if (e.expectedIntervalMs !== undefined) declared.set(e.name, {expected:e.expectedIntervalMs, grace:e.graceMs ?? 0});
        if (e.type === "timing") timings.set(e.name, {unit: e.unit ?? HISTOGRAM_UNIT, histogram: e.histogram ?? HISTOGRAM_VERSION});
        if (e.type === "gauge") gauges.add(e.name);
        for (const t of tiers) {
          if (e.ts < t.from) continue;
          const slot = floorTo(e.ts, t.size);
          const key = `${slot}\u0000${e.name}`;
          let r = t.rows.get(key);
          if (!r) {
            r = {
              bins: {},
              name: e.name,
              slot,
              total: 0,
              ok: 0,
              fail: 0,
              value_sum: 0,
              value_count: 0,
              last: null,
              lastTs: null,
              submissions: 0,
              min: null,
              max: null,
            };
            t.rows.set(key, r);
          }
          r.total += totalIncrement(e);
          r.submissions += 1;
          if (e.ok === true) r.ok += 1;
          if (e.ok === false) r.fail += 1;
          if (e.value !== null) {
            r.value_sum = clampFinite(r.value_sum + e.value);
            r.value_count += 1;
            r.min = r.min === null ? e.value : Math.min(r.min, e.value);
            r.max = r.max === null ? e.value : Math.max(r.max, e.value);
            // Later in the batch wins a tie, as it would across batches.
            if (r.lastTs === null || e.ts >= r.lastTs) {
              r.last = e.value;
              r.lastTs = e.ts;
            }
          }
          if (rollupReason !== null) {
            const rk = `${key}\u0000${rollupReason}`;
            const rr = t.reasonRows.get(rk);
            if (rr) rr.total += 1;
            else t.reasonRows.set(rk, { name: e.name, slot, reason: rollupReason, total: 1 });
          }
          for (const setting of propertyInfo.configs.get(e.name) ?? []) {
            const valueKey = propertyInfo.values.get(`${eventIndex}\u0000${setting.key}`);
            if (valueKey === undefined) continue;
            const pk = `${key}\u0000${setting.key}\u0000${valueKey}`;
            let pr = t.propertyRows.get(pk);
            if (!pr) {
              pr = {
                name: e.name,
                key: setting.key,
                slot,
                valueKey,
                total: 0,
                ok: 0,
                fail: 0,
                value_sum: 0,
                value_count: 0,
                last: null,
                lastTs: null,
                submissions: 0,
              };
              t.propertyRows.set(pk, pr);
            }
            pr.total += totalIncrement(e);
            pr.submissions += 1;
            if (e.ok === true) pr.ok += 1;
            if (e.ok === false) pr.fail += 1;
            if (e.value !== null) {
              pr.value_sum = clampFinite(pr.value_sum + e.value);
              pr.value_count += 1;
              if (pr.lastTs === null || e.ts >= pr.lastTs) {
                pr.last = e.value;
                pr.lastTs = e.ts;
              }
            }
          }
          if (e.type === "timing") {
            const bin = String(binOf(e.value!));
            r.bins[bin] = (r.bins[bin] ?? 0) + 1;
          }
        }
      }

      // Each (day, name, visitor) once per batch, for the event's name and for the bucket as a whole.
      const rawIds: (number | null)[] = events.map(() => null);
      const seen = new Map<string, { day: number; name: string; h: string }>();
      let firstDay: number | null = null;
      storedEvents.forEach((e, i) => {
        const h = storedVisitors[i];
        if (!h || e.type === "gauge") return;
        const day = floorTo(e.ts, DAY);
        for (const name of [e.name, ALL]) seen.set(`${day}\u0000${name}\u0000${h}`, { day, name, h });
        if (firstDay === null || day < firstDay) firstDay = day;
      });

      if (seen.size) {
        const added = new Map<string, { name: string; day: number; n: number }>();
        for (const v of seen.values()) {
          const fresh = this.sql
            .exec(`INSERT INTO uniques_seen (day, name, h) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING 1 AS x`, v.day, v.name, v.h)
            .toArray().length;
          if (!fresh) continue;
          const k = `${v.day}\u0000${v.name}`;
          const a = added.get(k);
          if (a) a.n += 1;
          else added.set(k, { name: v.name, day: v.day, n: 1 });
        }
        for (const a of added.values()) {
          this.sql.exec(
            `INSERT INTO uniques_1d (name, slot, n) VALUES (?, ?, ?) ON CONFLICT (name, slot) DO UPDATE SET n = n + excluded.n`,
            a.name,
            a.day,
            a.n,
          );
        }
        // The first day with counted visitors: days before it have no unique counts, not zero.
        const since = this.getMeta("uniques_since");
        if (since === null || firstDay! < Number(since)) this.setMeta("uniques_since", String(firstDay));
      }
      const rawFrom = keepRaw ? (from.raw ?? -Infinity) : Infinity;
      const dropped = storedEvents.reduce((t, e) => (e.ts < rawFrom ? Math.max(t, e.ts) : t), -Infinity);
      // Counted but never stored raw, so never archived either.
      if (dropped !== -Infinity) this.recordRawGap(dropped + 1, true);
      const visitKeys = new Map<string, number>();
      if (keepRaw) {
        let firstTs: number | null = null;
        const kept = storedEvents.reduce((n, e) => n + (e.ts >= rawFrom ? 1 : 0), 0);
        let nextId = kept ? this.takeEventIds(kept) : 0;
        storedEvents.forEach((e, i) => {
          if (e.ts < rawFrom) return;
          const h = storedVisitors[i] ?? null;
          if (h !== null && (firstTs === null || e.ts < firstTs)) firstTs = e.ts;
          const id = nextId++;
          rawIds[stored[i]!] = id;
          if (h !== null && (e.name === PAGE_VIEW || qualifyingInteraction(e))) visitKeys.set(h, floorTo(e.ts, DAY));
          this.sql.exec(
            `INSERT INTO events (id, ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id,
            e.ts,
            receivedAt,
            e.name,
            e.ok === null ? null : e.ok ? 1 : 0,
            e.reason,
            e.value,
            e.distinctId,
            h,
            e.props ? JSON.stringify(e.props) : null,
            totalIncrement(e),
            e.web ? JSON.stringify(e.web) : null,
          );
        });
        // Raw events before this have no visitor, so breakdowns count visitors from here on.
        const since = this.getMeta("raw_visitors_since");
        if (firstTs !== null && (since === null || firstTs < Number(since))) this.setMeta("raw_visitors_since", String(firstTs));
      }
      for (const name of gauges) {
        this.sql.exec(`INSERT INTO event_types (name, type) VALUES (?, 'gauge') ON CONFLICT (name) DO NOTHING`, name);
      }
      for (const [name, meta] of timings) {
        this.sql.exec(`INSERT INTO event_types (name, type) VALUES (?, 'timing') ON CONFLICT (name) DO NOTHING`, name);
        this.sql.exec(
          `INSERT INTO timing_meta (name, unit, histogram) VALUES (?, ?, ?) ON CONFLICT (name) DO NOTHING`,
          name,
          meta.unit,
          meta.histogram,
        );
      }
      for (const [name, seen] of latest) {
        this.sql.exec(
          `INSERT INTO event_monitoring (name, type, last_seen_at) VALUES (?, ?, ?)
           ON CONFLICT (name) DO UPDATE SET
             type = CASE WHEN EXISTS (SELECT 1 FROM event_types WHERE name = excluded.name AND type = 'gauge') THEN 'gauge' ELSE excluded.type END,
             last_seen_at = MAX(COALESCE(event_monitoring.last_seen_at, excluded.last_seen_at), excluded.last_seen_at)`,
          name,
          seen.type,
          seen.ts,
        );
      }
      for (const [name, d] of declared) {
        this.sql.exec(
          `INSERT INTO event_monitoring (name, expected_interval_ms, grace_ms, settings_source) VALUES (?, ?, ?, 'sdk')
           ON CONFLICT (name) DO UPDATE SET
             expected_interval_ms = excluded.expected_interval_ms,
             grace_ms = excluded.grace_ms,
             settings_source = excluded.settings_source
           WHERE (event_monitoring.settings_source IS NULL OR event_monitoring.settings_source = 'sdk')
             AND (event_monitoring.settings_source IS NULL OR event_monitoring.expected_interval_ms IS NOT excluded.expected_interval_ms OR event_monitoring.grace_ms IS NOT excluded.grace_ms)`,
          name,
          d.expected,
          d.grace,
        );
      }
      for (const t of tiers) {
        for (const r of t.rows.values()) {
          this.sql.exec(
            `INSERT INTO ${t.rollups}
               (name, slot, total, ok, fail, value_sum, value_count, value_last, value_last_ts, submissions, value_min, value_max, stats_complete)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
             ON CONFLICT (name, slot) DO UPDATE SET
               total = total + excluded.total,
               ok = ok + excluded.ok,
               fail = fail + excluded.fail,
               value_sum = MAX(?, MIN(?, value_sum + excluded.value_sum)),
               value_count = value_count + excluded.value_count,
               value_last = CASE WHEN excluded.value_last_ts >= COALESCE(value_last_ts, excluded.value_last_ts)
                 THEN excluded.value_last ELSE value_last END,
               value_last_ts = MAX(COALESCE(value_last_ts, excluded.value_last_ts), COALESCE(excluded.value_last_ts, value_last_ts)),
               submissions = COALESCE(submissions, 0) + excluded.submissions,
               value_min = CASE WHEN value_min IS NULL THEN excluded.value_min
                 WHEN excluded.value_min IS NULL THEN value_min ELSE MIN(value_min, excluded.value_min) END,
               value_max = CASE WHEN value_max IS NULL THEN excluded.value_max
                 WHEN excluded.value_max IS NULL THEN value_max ELSE MAX(value_max, excluded.value_max) END,
               stats_complete = CASE WHEN stats_complete = 1 THEN 1 ELSE 2 END`,
            r.name,
            r.slot,
            r.total,
            r.ok,
            r.fail,
            r.value_sum,
            r.value_count,
            r.last,
            r.lastTs,
            r.submissions,
            r.min,
            r.max,
            -MAX_FINITE,
            MAX_FINITE,
          );
          for (const [bin, count] of Object.entries(r.bins)) {
            this.sql.exec(
              `INSERT INTO ${t.bins} (name, slot, bin, count) VALUES (?, ?, ?, ?)
               ON CONFLICT (name, slot, bin) DO UPDATE SET count = count + excluded.count`,
              r.name,
              r.slot,
              Number(bin),
              count,
            );
          }
        }
        for (const r of t.reasonRows.values()) {
          this.sql.exec(
            `INSERT INTO ${t.reasons} (name, slot, reason, total) VALUES (?, ?, ?, ?)
             ON CONFLICT (name, slot, reason) DO UPDATE SET total = total + excluded.total`,
            r.name,
            r.slot,
            r.reason,
            r.total,
          );
        }
        for (const r of t.propertyRows.values()) {
          this.sql.exec(
            `INSERT INTO ${t.props}
               (name, key, slot, value_key, total, ok, fail, value_sum, value_count, value_last, value_last_ts, submissions)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (name, key, slot, value_key) DO UPDATE SET
               total = total + excluded.total,
               ok = ok + excluded.ok,
               fail = fail + excluded.fail,
               value_sum = MAX(?, MIN(?, value_sum + excluded.value_sum)),
               value_count = value_count + excluded.value_count,
               value_last = CASE WHEN excluded.value_last_ts >= COALESCE(value_last_ts, excluded.value_last_ts)
                 THEN excluded.value_last ELSE value_last END,
               value_last_ts = MAX(COALESCE(value_last_ts, excluded.value_last_ts), COALESCE(excluded.value_last_ts, value_last_ts)),
               submissions = submissions + excluded.submissions`,
            r.name,
            r.key,
            r.slot,
            r.valueKey,
            r.total,
            r.ok,
            r.fail,
            r.value_sum,
            r.value_count,
            r.last,
            r.lastTs,
            r.submissions,
            -MAX_FINITE,
            MAX_FINITE,
          );
        }
      }
      if (options.active !== false) {
        this.insertActive(storedEvents, receivedAt, storedVisitors, {
          aliases: options.aliases && stored.map((i) => options.aliases![i]),
        });
      }
      const expiresAt = receivedAt + IDEMPOTENCY_WINDOW_MS;
      for (const [key, { fingerprint, fingerprintV2, name }] of newKeys) {
        this.sql.exec(
          `INSERT INTO idempotency_keys (generation, key, fingerprint, fingerprint_v2, fingerprint_v2_legacy, expires_at, name) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (generation, key) DO UPDATE SET fingerprint = excluded.fingerprint, fingerprint_v2 = excluded.fingerprint_v2, fingerprint_v2_legacy = excluded.fingerprint_v2_legacy, expires_at = excluded.expires_at, name = excluded.name`,
          generation,
          key,
          fingerprint,
          fingerprintV2,
          fingerprint,
          expiresAt,
          name,
        );
      }
      this.recordEventKinds(storedEvents);
      this.addUsage(usageMonth(receivedAt), storedEvents.length, receivedAt);
      // Rebuild each touched visitor-day after the whole batch is stored. Because reconstruction
      // sorts by event time rather than receipt order, late rows reconcile deterministically.
      for (const [visitorKey, day] of visitKeys) this.rebuildVisitKey(visitorKey, day, receivedAt);
      return { ok: true, counted: seen.size > 0, accepted: stored.length, duplicates, stored, rawIds };
    });
  }

  /**
   * Records recent live events for rolling active-visitor reads. Gauges and events outside the
   * longest window are left out. Adjacent-day hashes near UTC midnight resolve to one canonical
   * visitor through short-lived aliases, so a rolling window across midnight counts a visitor once.
   */
  private insertActive(events: NormalizedEvent[], now: number, visitors: (string | null)[], opts: ActiveInsertOptions): void {
    const horizon = now - MAX_ACTIVE_WINDOW_MS;
    const keepUntil = now + ACTIVE_KEEP_MS;
    // Old rows and aliases never become readable again; prune a bounded batch on each write.
    this.sql.exec(`DELETE FROM active_events WHERE id IN (SELECT id FROM active_events WHERE ts <= ? LIMIT ?)`, horizon, ACTIVE_PRUNE_BATCH);
    this.sql.exec(`DELETE FROM active_aliases WHERE hash IN (SELECT hash FROM active_aliases WHERE expires_at < ? LIMIT ?)`, now, ACTIVE_PRUNE_BATCH);
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      if (e.type === "gauge" || e.ts <= horizon || e.ts > now + ACTIVE_KEEP_MS) continue;
      const dayHash = visitors[i] ?? null;
      let visitor: string | null = null;
      if (dayHash !== null) {
        const hashes = [dayHash, ...(opts.aliases?.[i] ?? []).filter((h) => h !== dayHash)];
        const placeholders = hashes.map(() => "?").join(",");
        const found = this.sql
          .exec<{ visitor: string }>(`SELECT DISTINCT visitor FROM active_aliases WHERE hash IN (${placeholders}) AND expires_at >= ?`, ...hashes, now)
          .toArray()
          .map((r) => r.visitor);
        const canonical = found[0] ?? dayHash;
        // Two existing aliases only differ when a rotating day aliases the same person twice;
        // fold the other canonical rows into the chosen one.
        for (const other of found.slice(1)) {
          if (other === canonical) continue;
          this.sql.exec(`UPDATE active_events SET visitor = ? WHERE visitor = ?`, canonical, other);
          this.sql.exec(`UPDATE active_aliases SET visitor = ? WHERE visitor = ?`, canonical, other);
        }
        visitor = canonical;
        for (const hash of hashes) {
          this.sql.exec(
            `INSERT INTO active_aliases (hash, visitor, expires_at) VALUES (?, ?, ?)
             ON CONFLICT (hash) DO UPDATE SET visitor = excluded.visitor, expires_at = MAX(expires_at, excluded.expires_at)`,
            hash,
            canonical,
            keepUntil,
          );
        }
      }
      this.sql.exec(
        `INSERT INTO active_events (ts, name, visitor, page, identified) VALUES (?, ?, ?, ?, ?)`,
        e.ts,
        e.name,
        visitor,
        e.web?.route ?? activePage(e.props),
        e.distinctId !== null ? 1 : 0,
      );
    }
  }

  /** Counts and coverage for a rolling window, without the latest-page breakdown. */
  activeSummary(q: ActiveAsk & { asOf: number }): ActiveSummary {
    const { name, windowMs, identifiedOnly, asOf } = q;
    const lower = asOf - windowMs;
    const filter = `name = ? AND ts > ? AND ts <= ?${identifiedOnly ? " AND identified = 1" : ""}`;
    const bindings = [name, lower, asOf];
    const activeVisitors = Number(
      this.sql
        .exec<{ n: number }>(`SELECT COUNT(DISTINCT visitor) AS n FROM active_events WHERE ${filter} AND visitor IS NOT NULL`, ...bindings)
        .toArray()[0]?.n ?? 0,
    );
    const pageviews = Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM active_events WHERE ${filter}`, ...bindings).toArray()[0]?.n ?? 0);
    const since = Number(this.getMeta("active_since") ?? 0);
    const windowStart = lower;
    const complete = since <= windowStart;
    const from = Math.min(asOf, Math.max(windowStart, since));
    return {
      asOf: iso(asOf),
      windowSeconds: windowMs / 1000,
      activeVisitors,
      pageviews,
      coverage: { from: iso(from), to: iso(asOf), complete },
    };
  }

  /** A rolling-window read: counts, coverage, and each active visitor's latest page by path. */
  active(q: ActiveAsk & { asOf: number }): ActiveResult {
    const summary = this.activeSummary(q);
    const lower = q.asOf - q.windowMs;
    const filter = `name = ? AND ts > ? AND ts <= ?${q.identifiedOnly ? " AND identified = 1" : ""}`;
    const groups = this.sql
      .exec<{ page: string | null; visitors: number }>(
        `SELECT page, COUNT(*) AS visitors FROM (
           SELECT visitor, page, ROW_NUMBER() OVER (PARTITION BY visitor ORDER BY ts DESC, id DESC) AS rn
           FROM active_events WHERE ${filter} AND visitor IS NOT NULL
         ) WHERE rn = 1 GROUP BY page`,
        q.name,
        lower,
        q.asOf,
      )
      .toArray();
    const paths: ActivePageRow[] = [];
    let unknownVisitors = 0;
    for (const row of groups) {
      const visitors = Number(row.visitors);
      if (row.page === null) unknownVisitors += visitors;
      else paths.push({ path: row.page, visitors });
    }
    paths.sort((a, b) => b.visitors - a.visitors || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const rows = paths.slice(0, MAX_ACTIVE_PAGES);
    const otherVisitors = paths.slice(MAX_ACTIVE_PAGES).reduce((n, r) => n + r.visitors, 0);
    return { ...summary, pages: { rows, otherVisitors, unknownVisitors } };
  }

  /**
   * From when each tier still keeps events under `retention`. A rollup tier's start is recorded
   * as purged up to there, as the purge would, so reads of earlier ranges use a coarser tier
   * rather than one an import left empty. Raw is Infinity when no raw events are kept.
   */
  keptFrom(retention: Retention, now: number): Record<Tier, number> {
    const out = { raw: retention.raw === null ? 0 : retention.raw === 0 ? Infinity : rawCutoff(retention.raw, now) } as Record<Tier, number>;
    for (const tier of ROLLUP_TIERS) {
      const days = retention[tier];
      const purged = this.purgedBefore(tier);
      const cutoff = days === null ? purged : Math.max(purged, floorTo(now - days * DAY, TIER_TABLES[tier].size));
      if (cutoff > purged) this.setMeta(`purged_${tier}`, String(cutoff));
      out[tier] = cutoff;
    }
    return out;
  }

  /** From which UTC day unique counts exist: the first day with a visitor, unless those were removed. Null before any. */
  private uniquesFrom(): number | null {
    const since = this.getMeta("uniques_since");
    if (since === null) return null;
    return Math.max(Number(since), this.purgedBefore("1d"));
  }

  /**
   * Unique visitors of one event name (or all, with null) per UTC day touching [from, to), and
   * their sum. Days before counting started are left out; `total` is null when none is left.
   */
  private uniqueDays(name: string | null, from: number, to: number): { days: Map<number, number>; total: number | null; known: number | null } {
    const known = this.uniquesFrom();
    const days = new Map<number, number>();
    if (known === null) return { days, total: null, known };
    const start = Math.max(floorTo(from, DAY), known);
    if (start >= to) return { days, total: null, known };
    let total = 0;
    for (const row of this.sql
      .exec<{ slot: number; n: number }>(`SELECT slot, n FROM uniques_1d WHERE name = ? AND slot >= ? AND slot < ?`, name ?? ALL, start, to)
      .toArray()) {
      days.set(Number(row.slot), Number(row.n));
      total += Number(row.n);
    }
    return { days, total, known };
  }

  /** The start of the newest slot with an event, from the finest tier that has one. */
  lastSeen(): string | null {
    for (const tier of ROLLUP_TIERS) {
      const row = this.sql
        .exec<{ slot: number | null }>(`SELECT MAX(slot) AS slot FROM ${TIER_TABLES[tier].rollups}`)
        .toArray()[0];
      if (row && row.slot !== null) return iso(Number(row.slot));
    }
    return null;
  }

  /** Event names seen in [from, to), most frequent first. */
  names(q: { from: number; to: number; limit: number }): NameSummary[] {
    // Hourly rows at most, so "last seen" stays within the hour.
    const spans = this.spans(q.from, q.to, HOUR, 0);
    const src = this.rollupRows(spans, null);
    const rows = this.sql
      .exec<CountRow & { name: string; last_seen: number; monitor_name: string | null; monitor_type: string | null; expected_interval_ms: number | null; grace_ms: number | null; settings_source: string | null; last_seen_at: number | null }>(
        `SELECT r.name, ${COUNT_COLUMNS}, MAX(r.slot) AS last_seen,
           m.name AS monitor_name, m.type AS monitor_type, m.expected_interval_ms, m.grace_ms, m.settings_source, m.last_seen_at
         FROM ${src.sql} AS r LEFT JOIN event_monitoring AS m ON m.name = r.name
         GROUP BY r.name ORDER BY total DESC, r.name LIMIT ?`,
        ...src.bindings,
        q.limit,
      )
      .toArray();
    const monitors = new Map<string, EventMonitorRow>(
      this.sql
        .exec<EventMonitorRow>(
          `SELECT name, type, expected_interval_ms, grace_ms, settings_source, last_seen_at FROM event_monitoring
           WHERE expected_interval_ms IS NOT NULL`,
        )
        .toArray()
        .map((row) => [row.name, row]),
    );
    // Load type, kind and reason metadata only for the names this read returns.
    const metaNames = [...new Set([...rows.map((r) => r.name), ...monitors.keys()])];
    const types = this.eventTypes(metaNames);
    const timingNames = new Set(rows.filter((r) => types.get(r.name)?.type === "timing").map((r) => r.name));
    const binsByName = new Map<string, BinCounts>();
    if (timingNames.size) {
      const binSrc = this.binRollupRows(spans, null);
      for (const r of this.sql
        .exec<{ name: string; bin: number; count: number }>(
          `SELECT name, bin, SUM(count) AS count FROM ${binSrc.sql} GROUP BY name, bin`,
          ...binSrc.bindings,
        )
        .toArray()) {
        if (!timingNames.has(r.name)) continue;
        const bins = binsByName.get(r.name) ?? {};
        bins[String(r.bin)] = Number(r.count);
        binsByName.set(r.name, bins);
      }
    }
    // Unique visitors per name over the UTC days the range touches, in one query.
    const known = this.uniquesFrom();
    const uStart = known === null ? q.to : Math.max(floorTo(q.from, DAY), known);
    const uniques = new Map<string, number>();
    if (uStart < q.to && rows.length) {
      for (const r of this.sql
        .exec<{ name: string; n: number }>(
          `SELECT name, SUM(n) AS n FROM uniques_1d WHERE slot >= ? AND slot < ? AND name != ? GROUP BY name`,
          uStart,
          q.to,
          ALL,
        )
        .toArray()) {
        uniques.set(r.name, Number(r.n));
      }
    }
    const now = Date.now();
    const kindsByName = this.kindsByName(metaNames);
    const reasonCounts = this.reasonCounts(metaNames);
    const out: NameSummary[] = rows.map((row) => {
      const meta = types.get(row.name);
      const type: EventType = meta?.type ?? "counter";
      const gauge = type === "gauge";
      const timing =
        type === "timing"
          ? timingStats(
              Number(row.value_count ?? 0),
              row.value_sum === null || row.value_sum === undefined ? null : clampFinite(Number(row.value_sum)),
              binsByName.get(row.name) ?? {},
              { unit: meta?.unit ?? null, histogram: meta?.histogram ?? null },
            )
          : null;
      const joined = row.monitor_name === null ? null : {
        name: row.monitor_name,
        type: row.monitor_type,
        expected_interval_ms: row.expected_interval_ms,
        grace_ms: row.grace_ms,
        settings_source: row.settings_source,
        last_seen_at: row.last_seen_at,
      };
      const monitor = joined ?? monitors.get(row.name);
      const full = monitor
        ? statusOfMonitor(monitor, now)
        : { expectedIntervalMs: null, graceMs: null, lastSeenAt: null, staleAt: null, state: "unmonitored" as const };
      const kinds = kindsByName.get(row.name) ?? [];
      return {
        name: row.name,
        type,
        mixed: mixedKinds(kinds),
        kinds,
        ...counts(row, gauge ? this.latestBefore(row.name, q.to) : null),
        lastSeen: iso(Number(row.last_seen)),
        lastSeenAt: full.lastSeenAt,
        staleAt: full.staleAt,
        state: full.state,
        expectedIntervalMs: full.expectedIntervalMs,
        graceMs: full.graceMs,
        uniques: gauge || uStart >= q.to ? null : (uniques.get(row.name) ?? 0),
        timing,
        reasonCount: reasonCounts.get(row.name) ?? 0,
      };
    });
    const present = new Set(out.map((row) => row.name));
    for (const row of monitors.values()) {
      if (row.expected_interval_ms === null || present.has(row.name)) continue;
      const status = this.monitorStatus(row, now);
      const zero = { total: 0, ok: 0, fail: 0, value_sum: 0, value_count: 0 };
      const kinds = kindsByName.get(row.name) ?? [];
      out.push({
        name: row.name,
        type: status.type,
        mixed: mixedKinds(kinds),
        kinds, timing: null,
        ...counts(zero, status.type === "gauge" ? this.latestBefore(row.name, q.to) : null),
        lastSeen: status.lastSeenAt,
        lastSeenAt: status.lastSeenAt,
        staleAt: status.staleAt,
        state: status.state,
        expectedIntervalMs: status.expectedIntervalMs,
        graceMs: status.graceMs,
        uniques: null,
        reasonCount: reasonCounts.get(row.name) ?? 0,
      });
    }
    return out.sort((a, b) => b.total - a.total || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).slice(0, q.limit);
  }

  /**
   * Counts per interval over [from, to), with empty buckets filled in. Hours and days start at
   * the boundary in the given UTC offset, a multiple of 5 minutes. Read from the finest tier that
   * still covers `from`; when that is coarser than `interval`, the interval grows to match.
   * `include` adds optional submission counts and mergeable value extrema to points and summary.
   */
  series(q: {
    name: string | null;
    from: number;
    to: number;
    interval: Interval;
    offsetMinutes: number;
    include?: SeriesInclude[];
  }): SeriesResult {
    const resolution = this.tierFor(q.from);
    const t = TIER_TABLES[resolution];
    const interval: Interval = INTERVALS[q.interval] < t.size ? resolution : q.interval;
    const size = INTERVALS[interval];
    const offset = q.offsetMinutes * 60_000;
    const monitor = q.name === null ? null : this.monitoring(q.name);
    const meta = q.name !== null ? this.eventTypes([q.name]).get(q.name) : undefined;
    const type: EventType = meta?.type ?? monitor?.type ?? "counter";
    const gauge = type === "gauge";
    const timingName = type === "timing" ? q.name : null;
    const include = new Set(q.include ?? []);
    const wantSubmission = include.has("submissionCount");
    const wantMin = include.has("valueMin");
    const wantMax = include.has("valueMax");
    const wantCoverage = wantSubmission || wantMin || wantMax;
    const spans = this.spans(q.from, q.to, size, offset);
    const extraSourceColumns = [
      wantSubmission ? "submissions" : "",
      wantMin ? "value_min" : "",
      wantMax ? "value_max" : "",
      wantCoverage ? "stats_complete" : "",
    ]
      .filter(Boolean)
      .join(", ");
    const src = this.rollupRows(spans, q.name, extraSourceColumns);
    const optionalColumns = wantCoverage
      ? [
          wantSubmission ? "SUM(submissions) AS submissions" : "",
          wantMin ? "MIN(value_min) AS value_min" : "",
          wantMax ? "MAX(value_max) AS value_max" : "",
          "MIN(stats_complete) AS min_coverage",
          "MAX(stats_complete) AS max_coverage",
          "COUNT(*) AS row_count",
        ].filter(Boolean)
      : [];
    const columns = [
      "slot",
      COUNT_COLUMNS,
      gauge ? "MAX(value_last) AS value_last, MAX(value_last_ts) AS value_last_ts" : "NULL AS value_last, NULL AS value_last_ts",
      ...optionalColumns,
    ].join(", ");
    const rows = this.sql
      .exec<
        CountRow & {
          slot: number;
          value_last: number | null;
          value_last_ts: number | null;
          submissions?: number | null;
          value_min?: number | null;
          value_max?: number | null;
          min_coverage?: number | null;
          max_coverage?: number | null;
          row_count?: number | null;
        }
      >(`SELECT ${columns} FROM ${src.sql} GROUP BY slot ORDER BY slot`, ...src.bindings)
      .toArray();

    const bucketOf = (at: number) => floorTo(at + offset, size) - offset;

    type Acc = Record<keyof CountRow, number> & {
      last: number | null;
      submissions: number;
      min: number | null;
      max: number | null;
      coverage: SeriesCoverage[];
    };
    const emptyAcc = (): Acc => ({
      total: 0,
      ok: 0,
      fail: 0,
      value_sum: 0,
      value_count: 0,
      last: null,
      submissions: 0,
      min: null,
      max: null,
      coverage: [],
    });
    const countKeys = ["total", "ok", "fail", "value_sum", "value_count"] as const;
    const raw = new Map<number, Acc>();
    for (let at = bucketOf(q.from); at < q.to; at += size) raw.set(at, emptyAcc());
    const sum = emptyAcc();
    const addRow = (acc: Acc, row: (typeof rows)[number]) => {
      if (!wantCoverage) return;
      if (wantSubmission) acc.submissions += Number(row.submissions ?? 0);
      if (wantMin && row.value_min !== null && row.value_min !== undefined) {
        const v = Number(row.value_min);
        acc.min = acc.min === null ? v : Math.min(acc.min, v);
      }
      if (wantMax && row.value_max !== null && row.value_max !== undefined) {
        const v = Number(row.value_max);
        acc.max = acc.max === null ? v : Math.max(acc.max, v);
      }
      const rowCount = Number(row.row_count ?? 0);
      const minState = Number(row.min_coverage ?? 0);
      const maxState = Number(row.max_coverage ?? 0);
      const coverage: SeriesCoverage =
        rowCount === 0 || (minState === 1 && maxState === 1)
          ? "complete"
          : minState === 0 && maxState === 0
            ? "unavailable"
            : "partial";
      acc.coverage.push(coverage);
    };
    for (const row of rows) {
      const at = bucketOf(Number(row.slot));
      const point = raw.get(at);
      if (!point) continue;
      for (const k of countKeys) {
        const v = k === "value_sum" ? clampFinite(Number(row[k] ?? 0)) : Number(row[k] ?? 0);
        if (k === "value_sum") {
          point[k] = clampFinite(point[k] + v);
          sum[k] = clampFinite(sum[k] + v);
        } else {
          point[k] += v;
          sum[k] += v;
        }
      }
      addRow(point, row);
      addRow(sum, row);
      // Rows come in slot order, so the last slot with a reading wins.
      if (row.value_last_ts !== null && row.value_last !== null) point.last = Number(row.value_last);
    }

    const optional = (acc: Acc): SeriesOptionalStats => {
      if (!wantCoverage) return {};
      const coverage = combineSeriesCoverage(acc.coverage);
      const out: SeriesOptionalStats = {};
      if (wantSubmission) out.submissionCount = coverage === "unavailable" ? null : acc.submissions;
      if (wantMin) out.valueMin = coverage === "unavailable" ? null : acc.min;
      if (wantMax) out.valueMax = coverage === "unavailable" ? null : acc.max;
      if (coverage !== "complete") out.coverage = coverage;
      return out;
    };

    const pointBins = new Map<number, BinCounts>();
    const summaryBins: BinCounts = {};
    if (timingName !== null) {
      const binSrc = this.binRollupRows(spans, timingName);
      for (const row of this.sql
        .exec<{ slot: number; bin: number; count: number }>(
          `SELECT slot, bin, SUM(count) AS count FROM ${binSrc.sql} GROUP BY slot, bin`,
          ...binSrc.bindings,
        )
        .toArray()) {
        const at = bucketOf(Number(row.slot));
        if (!raw.has(at)) continue;
        const bin = String(row.bin);
        const count = Number(row.count);
        summaryBins[bin] = (summaryBins[bin] ?? 0) + count;
        const bins = pointBins.get(at) ?? {};
        bins[bin] = (bins[bin] ?? 0) + count;
        pointBins.set(at, bins);
      }
    }

    // A gauge keeps its reading until the next one, starting from the one before the range.
    let carried = gauge ? this.latestBefore(q.name!, floorTo(q.from, t.size)) : null;
    for (const point of raw.values()) {
      if (point.last !== null) carried = point.last;
      point.last = carried;
    }

    // Unique visitors exist per UTC day, so points carry them only when each point is one.
    const u = gauge ? null : this.uniqueDays(q.name, q.from, q.to);
    const utcDays = interval === "1d" && q.offsetMinutes % 1440 === 0;
    const uniqueOn = (at: number) => (!u || !utcDays || u.known === null || at < u.known ? null : (u.days.get(at) ?? 0));

    const freshness: Freshness = monitor
      ? {
          expectedIntervalMs: monitor.expectedIntervalMs,
          graceMs: monitor.graceMs,
          lastSeenAt: monitor.lastSeenAt,
          staleAt: monitor.staleAt,
          state: monitor.state,
        }
      : { expectedIntervalMs: null, graceMs: null, lastSeenAt: null, staleAt: null, state: "unmonitored" };
    const timingMeta = { unit: meta?.unit ?? null, histogram: meta?.histogram ?? null };
    const timing = timingName !== null;
    const kinds = q.name === null ? [] : this.kindsOf(q.name);
    return {
      type,
      mixed: mixedKinds(kinds),
      kinds,
      interval,
      resolution,
      countsFrom: this.rollupCoverageFrom() ? iso(this.rollupCoverageFrom()) : null,
      from: iso(q.from),
      to: iso(q.to),
      ...freshness,
      points: [...raw.entries()].map(([at, c]) => ({
        start: iso(at),
        ...counts(c, c.last),
        ...optional(c),
        uniques: uniqueOn(at),
        timing: timing ? timingStats(c.value_count, c.value_sum, pointBins.get(at) ?? {}, timingMeta) : null,
      })),
      summary: {
        ...counts(sum, carried),
        ...optional(sum),
        uniques: u ? u.total : null,
        timing: timing ? timingStats(sum.value_count, sum.value_sum, summaryBins, timingMeta) : null,
      },
    };
  }

  chartData(
    specs: ChartSeriesConfig[],
    q: { from: number; to: number; interval: Interval; offsetMinutes: number },
    rawFrom: number,
    scanBudget = rawScanBudget(),
    rawCompleteFrom = this.rawCompleteFrom(Date.now()),
  ): ChartData {
    try {
      return this.chartDataScan(specs, q, rawFrom, scanBudget, rawCompleteFrom);
    } catch (err) {
      const error = rawScanErrorInfo(err);
      if (!error) throw err;
      const resolution = this.tierFor(q.from);
      const t = TIER_TABLES[resolution];
      return {
        interval: INTERVALS[q.interval] < t.size ? resolution : q.interval,
        resolution,
        countsFrom: this.rollupCoverageFrom() ? iso(this.rollupCoverageFrom()) : null,
        from: iso(q.from),
        to: iso(q.to),
        rawFrom: iso(rawFrom),
        series: [],
        capped: false,
        error,
      };
    }
  }

  private chartDataScan(
    specs: ChartSeriesConfig[],
    q: { from: number; to: number; interval: Interval; offsetMinutes: number },
    rawFrom: number,
    scanBudget: RawScanBudget,
    rawCompleteFrom: number,
  ): ChartData {
    const resolution = this.tierFor(q.from);
    const t = TIER_TABLES[resolution];
    const interval: Interval = INTERVALS[q.interval] < t.size ? resolution : q.interval;
    const size = INTERVALS[interval];
    const offset = q.offsetMinutes * 60_000;
    const bucketOf = (at: number) => floorTo(at + offset, size) - offset;
    const starts: number[] = [];
    for (let at = bucketOf(q.from); at < q.to; at += size) starts.push(at);

    const metricOf = (
      c: { total: number; ok: number; fail: number; value_sum: number; value_count: number },
      lastValue: number | null,
      metric: ChartSeriesConfig["metric"],
      type: EventType,
    ): number | null => {
      if (metric === "total") return c.total;
      if (metric === "ok") return c.ok;
      if (metric === "fail") return c.fail;
      if (metric === "successRate") return rate(c.ok, c.fail);
      if (metric === "valueSum") return c.value_sum;
      if (metric === "valueAvg") return c.value_count ? c.value_sum / c.value_count : null;
      return type === "gauge" ? lastValue : null;
    };
    const labelOf = (spec: ChartSeriesConfig, group: string | number | boolean | null | undefined) => {
      const base = spec.label ?? `${spec.name} · ${spec.metric}`;
      return group === undefined ? base : `${base} · ${group === null ? "(not set)" : String(group)}`;
    };
    const pointOf = (at: number, value: number | null, total: number | null): ChartPoint => ({ start: iso(at), value, total });

    // Counting only one outcome: the outcome's own events, unweighted, the way stats count them.
    // Events without an outcome are read from raw rows, where `rows` counts them; rollups keep
    // weighted totals only, so a series of them never comes this way.
    const outcome = <C extends { total: number; ok: number; fail: number; rows?: number }>(spec: ChartSeriesConfig, c: C): C => {
      if (spec.status === "ok") return { ...c, total: c.ok, fail: 0 };
      if (spec.status === "fail") return { ...c, total: c.fail, ok: 0 };
      if (spec.status === "none") return { ...c, total: Math.max(0, (c.rows ?? c.total) - c.ok - c.fail), ok: 0, fail: 0 };
      return c;
    };

    const propertyShape = (spec: ChartSeriesConfig): { key: string; valueKey: string | null } | null => {
      const filters = chartFilters(spec);
      if (spec.groupBy !== null) {
        if (filters.length > 1) return null;
        if (filters.length === 1 && filters[0]!.key !== spec.groupBy) return null;
        return { key: spec.groupBy, valueKey: filters.length === 1 ? encodePropertyValue(filters[0]!.value) : null };
      }
      if (filters.length !== 1) return null;
      return { key: filters[0]!.key, valueKey: encodePropertyValue(filters[0]!.value) };
    };

    /**
     * A filtered or grouped series from one property's write-time rows where they exactly cover
     * whole slots, with raw events filling the period before activation and partial edge slots.
     * The chart grid must itself align to the finest slots still available; otherwise a bin would
     * split a rollup slot and the shape keeps the exact bounded raw path instead of approximating.
     */
    const groupedPropertySeries = (spec: ChartSeriesConfig, specIndex: number): ChartSeriesData[] | null => {
      const shape = propertyShape(spec);
      if (!shape) return null;
      // Value columns are not split by outcome in any rollup tier, so an outcome-filtered value
      // metric still belongs to the raw path even when its property shape is covered.
      const valueMetric = spec.metric === "valueAvg" || spec.metric === "valueSum" || spec.metric === "lastValue";
      // A gauge can carry a reading forward from before the range; stored slot rows alone cannot
      // reconstruct that reading, so lastValue keeps the raw path even when the filter itself is covered.
      if (spec.metric === "lastValue" || (spec.status !== "all" && valueMetric)) return null;
      const exact = this.exactPropertyRollupPlan(spec.name, shape.key, q.from, q.to, rawCompleteFrom, size, offset);
      if (!exact) return null;
      if (shape.valueKey !== null && !this.propertyRollupValueKnown(spec.name, shape.key, shape.valueKey)) return null;
      const firstPiece = exact.rollupPieces[0];
      if (!firstPiece) return null;
      const finest = this.statSlotSize(firstPiece.lo);
      const gridStart = starts[0] ?? bucketOf(q.from);
      if (size % finest !== 0 || offset % finest !== 0 || gridStart % finest !== 0) return null;

      const type = this.typeOf(spec.name);
      const decode = (valueKey: string): { value: string | number | boolean | null; other: boolean } =>
        valueKey === OTHER_PROPERTY_VALUE ? { value: "other", other: true } : { value: decodePropertyValue(valueKey), other: false };
      const groupId = (group: { value: string | number | boolean | null; other: boolean }) => JSON.stringify([group.value, group.other]);
      type SlotAcc = { total: number; rows: number; ok: number; fail: number; value_sum: number; value_count: number; last: number | null; lastTs: number | null };
      type GroupAcc = { value: string | number | boolean | null; other: boolean; total: number; slots: Map<number, SlotAcc> };
      const emptySlot = (): SlotAcc => ({ total: 0, rows: 0, ok: 0, fail: 0, value_sum: 0, value_count: 0, last: null, lastTs: null });
      const collected = new Map<string, GroupAcc>();
      const ensureGroup = (valueKey: string): GroupAcc => {
        const decoded = decode(valueKey);
        const id = groupId(decoded);
        const current = collected.get(id);
        if (current) return current;
        const made: GroupAcc = { ...decoded, total: 0, slots: new Map() };
        collected.set(id, made);
        return made;
      };
      const addSlot = (group: GroupAcc, at: number, add: Partial<SlotAcc> & { total: number }) => {
        const current = group.slots.get(at) ?? emptySlot();
        current.total += add.total;
        current.rows += Number(add.rows ?? 0);
        current.ok += Number(add.ok ?? 0);
        current.fail += Number(add.fail ?? 0);
        current.value_sum = clampFinite(current.value_sum + clampFinite(Number(add.value_sum ?? 0)));
        current.value_count += Number(add.value_count ?? 0);
        if (add.last !== null && add.last !== undefined && add.lastTs !== null && add.lastTs !== undefined && (current.lastTs === null || add.lastTs >= current.lastTs)) {
          current.last = Number(add.last);
          current.lastTs = Number(add.lastTs);
        }
        group.slots.set(at, current);
        group.total += add.total;
      };

      for (const piece of exact.rollupPieces) {
        const src = this.propertyRollupRows(piece.spans, spec.name, shape.key, shape.valueKey);
        const rows = this.sql
          .exec<{
            slot: number;
            value_key: string;
            total: number;
            rows: number;
            ok: number;
            fail: number;
            value_sum: number;
            value_count: number;
            value_last: number | null;
            value_last_ts: number | null;
          }>(
            `SELECT slot, value_key, SUM(total) AS total, SUM(submissions) AS rows, SUM(ok) AS ok, SUM(fail) AS fail,
               SUM(value_sum) AS value_sum, SUM(value_count) AS value_count, value_last, MAX(value_last_ts) AS value_last_ts
             FROM ${src.sql} GROUP BY slot, value_key`,
            ...src.bindings,
          )
          .toArray();
        for (const row of rows) {
          const valueKey = spec.groupBy ? row.value_key : shape.valueKey!;
          addSlot(ensureGroup(valueKey), bucketOf(Number(row.slot)), {
            total: Number(row.total),
            rows: Number(row.rows),
            ok: Number(row.ok),
            fail: Number(row.fail),
            value_sum: Number(row.value_sum),
            value_count: Number(row.value_count),
            last: row.value_last,
            lastTs: row.value_last_ts,
          });
        }
      }

      // Raw pieces are grouped inside SQLite, but typed exactly like the raw chart path. Values
      // written before activation stay exact; later values use the write-time cardinality decision.
      const filters = chartFilters(spec);
      const f = propWhere(filters);
      const groupPath = `$."${shape.key}"`;
      const groupValueSql = `json_extract(events.props, '${groupPath}')`;
      const groupTypeSql = `CASE json_type(events.props, '${groupPath}') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' WHEN 'real' THEN 'integer' ELSE typeof(${groupValueSql}) END`;
      const rawValueKey = (v: string | number | null, vt: string | null, beforeActivation: number): string => {
        if (!spec.groupBy) return shape.valueKey!;
        const canonical = encodePropertyValue(propertyJsonValue(v, vt) as PropFilter["value"]);
        return beforeActivation === 1 || this.propertyRollupValueKnown(spec.name, shape.key, canonical) ? canonical : OTHER_PROPERTY_VALUE;
      };
      for (const segment of exact.segments) {
        if (segment.kind !== "raw") continue;
        this.prepareRawScan(spec.name, segment.lo, segment.hi, scanBudget);
        const rows = this.sql
          .exec<{
            b: number;
            v: string | number | null;
            vt: string | null;
            before_activation: number;
            total: number;
            rows: number;
            ok: number | null;
            fail: number | null;
            value_sum: number | null;
            value_count: number | null;
          }>(
            `SELECT CAST((events.ts + ?) / ? AS INTEGER) AS b, ${groupValueSql} AS v, ${groupTypeSql} AS vt,
               events.ts < ? AS before_activation,
               SUM(increment) AS total, COUNT(*) AS rows, SUM(ok = 1) AS ok, SUM(ok = 0) AS fail,
               SUM(CASE WHEN value IS NULL THEN 0 ELSE value END) AS value_sum, SUM(value IS NOT NULL) AS value_count
             FROM events WHERE events.name = ? AND events.ts >= ? AND events.ts < ?${f.sql}
             GROUP BY b, v, vt, before_activation`,
            offset,
            size,
            exact.setting.completeSince,
            spec.name,
            segment.lo,
            segment.hi,
            ...f.bindings,
          )
          .toArray();
        for (const row of rows) {
          const at = Number(row.b) * size - offset;
          addSlot(ensureGroup(rawValueKey(row.v, row.vt, Number(row.before_activation))), at, {
            total: Number(row.total),
            rows: Number(row.rows),
            ok: Number(row.ok ?? 0),
            fail: Number(row.fail ?? 0),
            value_sum: Number(row.value_sum ?? 0),
            value_count: Number(row.value_count ?? 0),
          });
        }
      }


      const typeRank = (key: string | number | boolean | null) => (key === null ? 3 : typeof key === "number" ? 0 : typeof key === "boolean" ? 1 : 2);
      const ranked = [...collected.values()].sort((a, b) =>
        b.total - a.total || typeRank(a.value) - typeRank(b.value) || String(a.value).localeCompare(String(b.value)) || Number(a.other) - Number(b.other),
      );
      let groups: GroupAcc[];
      let truncated = false;
      if (spec.groupBy) {
        truncated = ranked.length > spec.topN;
        groups = ranked.slice(0, spec.topN);
      } else {
        const valueKey = shape.valueKey!;
        const id = groupId(decode(valueKey));
        groups = [collected.get(id) ?? { value: null, other: false, total: 0, slots: new Map() }];
      }

      return groups.map((group, groupIndex) => {
        const sum = { total: 0, ok: 0, fail: 0, value_sum: 0, value_count: 0 };
        let carried: number | null = null;
        const points = starts.map((at) => {
          const raw = group.slots.get(at) ?? emptySlot();
          const c = { ...outcome(spec, raw), last: raw.last };
          for (const k of Object.keys(sum) as (keyof typeof sum)[]) {
            sum[k] = k === "value_sum" ? clampFinite(sum[k] + c[k]) : sum[k] + c[k];
          }
          if (c.last !== null) carried = c.last;
          return pointOf(at, metricOf(c, c.last, spec.metric, type), c.total);
        });
        const summaryValue = spec.metric === "lastValue" ? metricOf(sum, carried, spec.metric, type) : metricOf(sum, null, spec.metric, type);
        const baseLabel = labelOf(spec, spec.groupBy ? group.value : undefined);
        return {
          key: `s${specIndex}${spec.groupBy ? `g${groupIndex}` : ""}`,
          event: spec.name,
          label: group.other && spec.groupBy ? `${baseLabel} (grouped)` : baseLabel,
          color: spec.color,
          axis: spec.axis,
          metric: spec.metric,
          unit: metricUnit(spec.metric),
          type,
          source: exact.rollupPieces.some((piece) => piece.spans.length)
            ? exact.segments.some((segment) => segment.kind === "raw")
              ? ("mixed" as const)
              : ("rollup" as const)
            : ("raw" as const),
          ...(spec.groupBy ? { group: group.value } : {}),
          ...(group.other && spec.groupBy ? { other: true as const } : {}),
          truncated,
          limitedFrom: null,
          points,
          summary: { value: summaryValue, total: sum.total },
        };
      });
    };

    const rawSeries = (spec: ChartSeriesConfig, specIndex: number): ChartSeriesData[] => {
      const type = this.typeOf(spec.name);
      const filters = chartFilters(spec);
      const f = propWhere(filters);
      const status = spec.status === "ok" ? " AND ok = 1" : spec.status === "fail" ? " AND ok = 0" : spec.status === "none" ? " AND ok IS NULL" : "";
      const from = Math.max(q.from, rawFrom);
      const limitedFrom = rawFrom > q.from ? iso(Math.min(rawFrom, q.to)) : null;
      const whereSql = ` FROM events WHERE name = ? AND ts >= ? AND ts < ?${f.sql}${status}`;
      const whereBindings = [spec.name, from, q.to, ...f.bindings];
      const noRows = from >= q.to;
      const candidates = noRows ? 0 : this.prepareRawScan(spec.name, from, q.to, scanBudget);
      const groupPath = spec.groupBy ? `$."${spec.groupBy}"` : null;
      const groupValueSql = groupPath ? `json_extract(props, '${groupPath}')` : "NULL";
      // SQLite extracts true/false as 1/0. Keep those separate from numeric groups.
      const groupTypeSql = groupPath
        ? `CASE json_type(props, '${groupPath}') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' WHEN 'real' THEN 'integer' ELSE typeof(${groupValueSql}) END`
        : "NULL";
      const convert = (v: string | number | null, vt: string | null): string | number | boolean | null => {
        if (vt === "true") return Number(v) !== 0;
        if (vt === "false") return false;
        if (vt === "integer" || vt === "real") return Number(v);
        if (vt === "text") return String(v);
        return null;
      };

      let groups: { value: string | number | boolean | null; total: number }[] = [{ value: null as string | number | boolean | null, total: 0 }];
      let truncated = false;
      if (spec.groupBy && !noRows) {
        const ranked = this.sql
          .exec<{ v: string | number | null; vt: string | null; total: number }>(
            `SELECT ${groupValueSql} AS v, ${groupTypeSql} AS vt, SUM(increment) AS total${whereSql} GROUP BY v, vt ORDER BY total DESC, vt, v LIMIT ?`,
            ...whereBindings,
            spec.topN + 1,
          )
          .toArray();
        truncated = ranked.length > spec.topN;
        groups = ranked.slice(0, spec.topN).map((r) => ({ value: convert(r.v, r.vt), total: Number(r.total) }));
      }

      const byGroup = new Map<string, { value: string | number | boolean | null; slots: Map<number, { total: number; rows: number; ok: number; fail: number; value_sum: number; value_count: number; last: number | null }> }>();
      for (const g of groups) byGroup.set(JSON.stringify(g.value), { value: g.value, slots: new Map() });
      // The last reading of a slot and group: an arbitrary row's would not do, so gauge readings
      // are picked exactly, newest first within each.
      let groupCondition = "";
      const groupBindings: unknown[] = [];
      if (spec.groupBy && groups.length) {
        const parts = groups.map((g) => {
          if (g.value === null) return `${groupValueSql} IS NULL`;
          groupBindings.push(typeof g.value === "boolean" ? (g.value ? 1 : 0) : g.value);
          const kind = typeof g.value === "boolean" ? String(g.value) : typeof g.value === "number" ? "integer" : "text";
          return `(${groupValueSql} = ? AND ${groupTypeSql} = '${kind}')`;
        });
        groupCondition = ` AND (${parts.join(" OR ")})`;
      }
      const wantLast = type === "gauge" && spec.metric === "lastValue" && !noRows && groups.length > 0;
      const extraPasses = groups.length ? (spec.groupBy ? 1 : 0) + (wantLast ? 1 : 0) : 0;
      this.reserveScanRows(scanBudget, candidates * extraPasses);
      const lastRows = !wantLast
        ? []
        : this.sql
            .exec<{ b: number; v: string | number | null; vt: string | null; value: number }>(
              `SELECT b, v, vt, value FROM (
                 SELECT CAST((ts + ?) / ? AS INTEGER) AS b, ${groupValueSql} AS v, ${groupTypeSql} AS vt, value,
                   ROW_NUMBER() OVER (PARTITION BY CAST((ts + ?) / ? AS INTEGER), ${groupValueSql}, ${groupTypeSql} ORDER BY ts DESC, id DESC) AS rn
                 ${whereSql}${groupCondition} AND value IS NOT NULL
               ) WHERE rn = 1`,
              offset,
              size,
              offset,
              size,
              ...whereBindings,
              ...groupBindings,
            )
            .toArray();
      if (!noRows && groups.length) {
        const rows = noRows
          ? []
          : this.sql
              .exec<{
                b: number;
                v: string | number | null;
                vt: string | null;
                total: number;
                rows: number;
                ok: number | null;
                fail: number | null;
                value_sum: number | null;
                value_count: number | null;
              }>(
                `SELECT CAST((ts + ?) / ? AS INTEGER) AS b, ${groupValueSql} AS v, ${groupTypeSql} AS vt,
                   SUM(increment) AS total, COUNT(*) AS rows, SUM(ok = 1) AS ok, SUM(ok = 0) AS fail,
                   SUM(CASE WHEN value IS NULL THEN 0 ELSE value END) AS value_sum, SUM(value IS NOT NULL) AS value_count
                 ${whereSql}${groupCondition} GROUP BY b, v, vt`,
                offset,
                size,
                ...whereBindings,
                ...groupBindings,
              )
              .toArray();
        for (const r of rows) {
          const value = spec.groupBy ? convert(r.v, r.vt) : null;
          const group = byGroup.get(JSON.stringify(value));
          if (!group) continue;
          const at = Number(r.b) * size - offset;
          group.slots.set(at, {
            total: Number(r.total),
            rows: Number(r.rows ?? 0),
            ok: Number(r.ok ?? 0),
            fail: Number(r.fail ?? 0),
            value_sum: clampFinite(Number(r.value_sum ?? 0)),
            value_count: Number(r.value_count ?? 0),
            last: null,
          });
        }
      }
      for (const r of lastRows) {
        const value = spec.groupBy ? convert(r.v, r.vt) : null;
        const group = byGroup.get(JSON.stringify(value));
        if (!group) continue;
        const at = Number(r.b) * size - offset;
        const slot = group.slots.get(at);
        if (slot) slot.last = Number(r.value);
      }

      return groups.map((group, groupIndex) => {
        const slots = byGroup.get(JSON.stringify(group.value))?.slots ?? new Map();
        const sum = { total: 0, ok: 0, fail: 0, value_sum: 0, value_count: 0 };
        let carried: number | null = null;
        const points = starts.map((at) => {
          const beforeRaw = noRows || at + size <= rawFrom;
          const raw = slots.get(at) ?? { total: 0, rows: 0, ok: 0, fail: 0, value_sum: 0, value_count: 0, last: null };
          const c = { ...outcome(spec, raw), last: raw.last };
          for (const k of Object.keys(sum) as (keyof typeof sum)[]) {
            sum[k] = k === "value_sum" ? clampFinite(sum[k] + c[k]) : sum[k] + c[k];
          }
          if (c.last !== null) carried = c.last;
          const value = beforeRaw ? null : metricOf(c, c.last, spec.metric, type);
          return pointOf(at, value, beforeRaw ? null : c.total);
        });
        const summaryValue = spec.metric === "lastValue" ? metricOf(sum, carried, spec.metric, type) : metricOf(sum, null, spec.metric, type);
        return {
          key: `s${specIndex}${spec.groupBy ? `g${groupIndex}` : ""}`,
          event: spec.name,
          label: labelOf(spec, spec.groupBy ? group.value : undefined),
          color: spec.color,
          axis: spec.axis,
          metric: spec.metric,
          unit: metricUnit(spec.metric),
          type,
          source: "raw" as const,
          ...(spec.groupBy ? { group: group.value } : {}),
          truncated,
          limitedFrom,
          points,
          summary: { value: summaryValue, total: sum.total },
        };
      });
    };

    const expanded: ChartSeriesData[][] = specs.map((spec, specIndex) => {
      const type = this.typeOf(spec.name);
      // Outcome counts are already in the rollups, so only value metrics need raw events
      // when the outcome is filtered; property filters and groups always do.
      const valueMetric = spec.metric === "valueAvg" || spec.metric === "valueSum" || spec.metric === "lastValue";
      const needsRaw = Object.keys(spec.where).length > 0 || spec.groupBy !== null || spec.status === "none" || (spec.status !== "all" && valueMetric);
      if (needsRaw) {
        const rolled = groupedPropertySeries(spec, specIndex);
        if (rolled !== null) return rolled;
        return rawSeries(spec, specIndex);
      }
      const result = this.series({ name: spec.name, from: q.from, to: q.to, interval, offsetMinutes: q.offsetMinutes });
      const points = result.points.map((p) => {
        const c = { ...outcome(spec, { total: p.total, ok: p.ok, fail: p.fail }), value_sum: p.valueSum, value_count: p.valueCount };
        return pointOf(Date.parse(p.start), metricOf(c, p.valueCount ? p.lastValue : null, spec.metric, result.type), c.total);
      });
      const summaryValue = metricOf(
        { ...outcome(spec, { total: result.summary.total, ok: result.summary.ok, fail: result.summary.fail }), value_sum: result.summary.valueSum, value_count: result.summary.valueCount },
        result.summary.valueCount ? result.summary.lastValue : null,
        spec.metric,
        result.type,
      );
      return [
        {
          key: `s${specIndex}`,
          event: spec.name,
          label: labelOf(spec, undefined),
          color: spec.color,
          axis: spec.axis,
          metric: spec.metric,
          unit: metricUnit(spec.metric),
          type,
          source: "rollup" as const,
          truncated: false,
          limitedFrom: null,
          points,
          summary: { value: summaryValue, total: outcome(spec, result.summary).total },
        },
      ];
    });

    const out: ChartSeriesData[] = [];
    let capped = false;
    outer: for (const list of expanded) {
      for (const entry of list) {
        if (out.length >= MAX_DRAWN_SERIES) {
          capped = true;
          break outer;
        }
        out.push(entry);
      }
    }
    return {
      interval,
      resolution,
      countsFrom: this.rollupCoverageFrom() ? iso(this.rollupCoverageFrom()) : null,
      from: iso(q.from),
      to: iso(q.to),
      rawFrom: iso(rawFrom),
      series: out,
      capped,
    };
  }

  /** Failure reasons (any event with a `reason`) for one event name, from the stored counts. */
  reasons(q: { name: string; from: number; to: number; limit: number }): BreakdownRow[] {
    const t = TIER_TABLES[this.tierFor(q.from)];
    return this.sql
      .exec<{ reason: string; total: number }>(
        `SELECT reason, SUM(total) AS total FROM ${t.reasons}
         WHERE name = ? AND slot >= ? AND slot < ? GROUP BY reason ORDER BY total DESC, reason LIMIT ?`,
        q.name,
        floorTo(q.from, t.size),
        q.to,
        q.limit,
      )
      .toArray()
      .map((row) =>
        row.reason === OTHER_REASON
          ? { key: "other", total: Number(row.total), ok: 0, fail: 0, successRate: null, other: true as const }
          : { key: row.reason, total: Number(row.total), ok: 0, fail: 0, successRate: null },
      );
  }

  /**
   * Counts grouped by one property, from raw events, so only within the retention period. `uniques`
   * counts each distinctId once over the whole range and each anonymous visitor once per UTC day.
   */
  byProp(q: { name: string; key: string; where?: PropFilter[]; from: number; to: number; limit: number }, scanBudget = rawScanBudget()): BreakdownRow[] {
    const f = propWhere(q.where ?? []);
    this.prepareRawScan(q.name, q.from, q.to, scanBudget);
    const counted = this.rawUniquesFrom(q.from, q.to) !== null;
    return this.sql
      .exec<{ v: string | number | null; vt: string | null; total: number; ok: number | null; fail: number | null; uniques: number }>(
        `SELECT json_extract(props, ?) AS v,
           CASE json_type(props, ?) WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' WHEN 'real' THEN 'integer' ELSE typeof(json_extract(props, ?)) END AS vt,
           SUM(increment) AS total, SUM(ok = 1) AS ok, SUM(ok = 0) AS fail,
           COUNT(DISTINCT ${VISITOR_KEY}) AS uniques
         FROM events WHERE events.name = ? AND events.ts >= ? AND events.ts < ?${f.sql} GROUP BY v, vt ORDER BY total DESC, v IS NULL, vt, v LIMIT ?`,
        `$."${q.key}"`,
        `$."${q.key}"`,
        `$."${q.key}"`,
        q.name,
        q.from,
        q.to,
        ...f.bindings,
        q.limit,
      )
      .toArray()
      .map((row) => {
        const ok = Number(row.ok ?? 0);
        const fail = Number(row.fail ?? 0);
        return { key: propertyJsonValue(row.v, row.vt), total: Number(row.total), ok, fail, successRate: rate(ok, fail), uniques: counted ? Number(row.uniques) : null };
      });
  }

  /**
   * A property breakdown from write-time rows when they cover this exact query shape and range,
   * otherwise the bounded raw breakdown. Partial edge slots come from raw events and whole slots
   * from the property rows, so an unaligned range is exact too. Values past the per-property
   * cardinality limit come back as the explicit other row; unique visitors cannot be summed across
   * slots and stay unavailable whenever any rollup row is used.
   */
  byPropAuto(
    q: { name: string; key: string; where?: PropFilter[]; from: number; to: number; limit: number },
    scanBudget = rawScanBudget(),
    rawCompleteFrom = this.rawCompleteFrom(Date.now()),
  ): { rows: BreakdownRow[]; source: "raw" | "rollup" | "mixed"; rollupFrom: number | null } {
    const where = q.where ?? [];
    const filter = where.length === 1 ? where[0]! : null;
    const shaped = where.length === 0 || (filter !== null && filter.key === q.key);
    const exact = shaped ? this.exactPropertyRollupPlan(q.name, q.key, q.from, q.to, rawCompleteFrom) : null;
    const valueKey = filter ? encodePropertyValue(filter.value) : null;
    if (!exact || (valueKey !== null && !this.propertyRollupValueKnown(q.name, q.key, valueKey))) {
      return { rows: this.byProp(q, scanBudget), source: "raw", rollupFrom: this.propertyRollupSince(q.name, q.key) };
    }

    type Acc = { key: string | number | boolean | null; other: boolean; total: number; ok: number; fail: number };
    const merged = new Map<string, Acc>();
    const add = (valueKey: string, total: number, ok: number, fail: number) => {
      const current = merged.get(valueKey) ?? {
        key: valueKey === OTHER_PROPERTY_VALUE ? "other" : decodePropertyValue(valueKey),
        other: valueKey === OTHER_PROPERTY_VALUE,
        total: 0,
        ok: 0,
        fail: 0,
      };
      current.total += total;
      current.ok += ok;
      current.fail += fail;
      merged.set(valueKey, current);
    };

    for (const piece of exact.rollupPieces) {
      const src = this.propertyRollupRows(piece.spans, q.name, q.key, valueKey);
      for (const row of this.sql
        .exec<{ value_key: string; total: number; ok: number | null; fail: number | null }>(
          `SELECT value_key, SUM(total) AS total, SUM(ok) AS ok, SUM(fail) AS fail FROM ${src.sql} GROUP BY value_key`,
          ...src.bindings,
        )
        .toArray()) {
        add(row.value_key, Number(row.total), Number(row.ok ?? 0), Number(row.fail ?? 0));
      }
    }

    const f = propWhere(where);
    for (const segment of exact.segments) {
      if (segment.kind !== "raw") continue;
      this.prepareRawScan(q.name, segment.lo, segment.hi, scanBudget);
      const rows = this.sql
        .exec<{ v: string | number | null; vt: string | null; before_activation: number; total: number; ok: number | null; fail: number | null }>(
          `SELECT json_extract(props, ?) AS v,
             CASE json_type(props, ?) WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' WHEN 'real' THEN 'integer' ELSE typeof(json_extract(props, ?)) END AS vt,
             events.ts < ? AS before_activation,
             SUM(increment) AS total, SUM(ok = 1) AS ok, SUM(ok = 0) AS fail
           FROM events WHERE events.name = ? AND events.ts >= ? AND events.ts < ?${f.sql} GROUP BY v, vt, before_activation`,
          `$."${q.key}"`,
          `$."${q.key}"`,
          `$."${q.key}"`,
          exact.setting.completeSince,
          q.name,
          segment.lo,
          segment.hi,
          ...f.bindings,
        )
        .toArray();
      for (const row of rows) {
        const canonical = encodePropertyValue(propertyJsonValue(row.v, row.vt) as PropFilter["value"]);
        // Values in the fully represented stream use the same cardinality decision as the whole
        // slots beside them. Older values were never certainly part of it and stay exact in the fill.
        const storedKey =
          Number(row.before_activation) === 1 || this.propertyRollupValueKnown(q.name, q.key, canonical) ? canonical : OTHER_PROPERTY_VALUE;
        add(storedKey, Number(row.total), Number(row.ok ?? 0), Number(row.fail ?? 0));
      }
    }

    const typeRank = (key: Acc["key"]) => (key === null ? 3 : typeof key === "number" ? 0 : typeof key === "boolean" ? 1 : 2);
    const rows = [...merged.values()]
      .sort((a, b) =>
        b.total - a.total ||
        typeRank(a.key) - typeRank(b.key) ||
        String(a.key).localeCompare(String(b.key)) ||
        Number(a.other) - Number(b.other),
      )
      .slice(0, q.limit)
      .map((row) => ({
        key: row.key,
        total: row.total,
        ok: row.ok,
        fail: row.fail,
        successRate: rate(row.ok, row.fail),
        uniques: null,
        ...(row.other ? { other: true as const } : {}),
      }));
    const hasRollup = exact.rollupPieces.some((piece) => piece.spans.length);
    const source = hasRollup ? (exact.segments.some((segment) => segment.kind === "raw") ? "mixed" : "rollup") : "raw";
    return { rows, source, rollupFrom: exact.setting.since };
  }

  /** The step and point count every stat trend uses over this range, even when no metric query remains. */
  statTrendShape(from: number, to: number): { step: number; points: number } {
    const t = TIER_TABLES[this.tierFor(from)];
    const step = Math.max(t.size, Math.ceil((to - from) / STAT_TREND_POINTS / t.size) * t.size);
    return { step, points: Math.max(1, Math.ceil((to - from) / step)) };
  }

  /**
   * Each stat's value over [from, to), and the same metric in equal steps of `step` ms from
   * `from` on (about STAT_TREND_POINTS of them), for a trend line. A stat with one exact property
   * filter reads whole slots from its configured property rollup and raw events for the rest of the
   * exact window when possible; other filtered stats read raw events, and unfiltered stats read the
   * finest rollups that cover the range. Queries that differ only in status or metric are read once.
   *
   * `samples` counts what a minimum-samples rule checks: outcomes for a success rate, values for
   * value metrics, and submissions for the others. Rollup rows whose submission count is not
   * complete (`stats_complete` not 1, written before submissions were recorded or only partly
   * covered since) have an unknown or understated count, so `total` is used as the documented
   * estimate for them. It is the sum of increments, which can differ from the number of
   * submissions for typed counters with explicit amounts. Fully recorded rows use `submissions`.
   */
  countStats(
    queries: StatQuery[],
    from: number,
    to: number,
    options: RawScanOptions = {},
  ): StatCount[] {
    const t = TIER_TABLES[this.tierFor(from)];
    const { step, points: n } = this.statTrendShape(from, to);
    const scanBudget = options.scanBudget ?? rawScanBudget();
    const rawCompleteFrom = options.rawCompleteFrom ?? this.rawCompleteFrom(Date.now());
    type Query = StatQuery & { metric: NonNullable<StatQuery["metric"]> };
    type Bin = { submissions: number; total: number; ok: number; fail: number; valueSum: number; valueCount: number; lastValue: number | null; lastTs: number | null };
    type Base = { bins: Bin[]; before: number | null; error: RawScanErrorInfo | null };
    const list: Query[] = queries.map((q) => ({ ...q, metric: q.metric ?? "total" }));
    const keyOf = (q: Query) => JSON.stringify([q.name, q.where]);
    const gaugeLast = (q: Query) => q.metric === "lastValue" && this.typeOf(q.name) === "gauge";
    const needLast = new Set(list.filter(gaugeLast).map(keyOf));
    const done = new Map<string, Base>();
    const emptyBin = (): Bin => ({ submissions: 0, total: 0, ok: 0, fail: 0, valueSum: 0, valueCount: 0, lastValue: null, lastTs: null });
    const base = (q: Query): Base => {
      const key = keyOf(q);
      const cached = done.get(key);
      if (cached) return cached;
      const bins = Array.from({ length: n }, emptyBin);
      const wantLast = needLast.has(key);
      let before: number | null = null;
      let error: RawScanErrorInfo | null = null;
      if (q.where.length) {
        const filter = q.where.length === 1 ? q.where[0]! : null;
        const valueKey = filter ? encodePropertyValue(filter.value) : null;
        const grain = step % HOUR === 0 ? HOUR : step;
        const exact = filter && !wantLast ? this.exactPropertyRollupPlan(q.name, filter.key, from, to, rawCompleteFrom, grain, 0) : null;
        if (filter && exact && valueKey !== null && this.propertyRollupValueKnown(q.name, filter.key, valueKey)) {
          try {
            const add = (position: number, r: { submissions: number; total: number; ok: number; fail: number; value_sum: number; value_count: number }) => {
              const i = Math.min(n - 1, Math.max(0, Math.floor(position)));
              const b = bins[i]!;
              b.submissions += r.submissions;
              b.total += r.total;
              b.ok += r.ok;
              b.fail += r.fail;
              b.valueSum = clampFinite(b.valueSum + clampFinite(r.value_sum));
              b.valueCount += r.value_count;
            };
            for (const piece of exact.rollupPieces) {
              const src = this.propertyRollupRows(piece.spans, q.name, filter.key, valueKey);
              const rows = this.sql
                .exec<{
                  slot: number;
                  submissions: number;
                  total: number;
                  ok: number;
                  fail: number;
                  value_sum: number;
                  value_count: number;
                }>(`SELECT slot, submissions, total, ok, fail, value_sum, value_count FROM ${src.sql}`, ...src.bindings)
                .toArray();
              for (const r of rows) {
                add((Number(r.slot) - from) / step, {
                  submissions: Number(r.submissions),
                  total: Number(r.total),
                  ok: Number(r.ok),
                  fail: Number(r.fail),
                  value_sum: Number(r.value_sum),
                  value_count: Number(r.value_count),
                });
              }
            }
            // Exact millisecond edges are small by construction; everything before complete
            // property rows is raw too, still under the same bounded scan contract.
            const f = propWhere(q.where);
            for (const segment of exact.segments) {
              if (segment.kind !== "raw") continue;
              this.prepareRawScan(q.name, segment.lo, segment.hi, scanBudget);
              const rows = this.sql
                .exec<{ i: number; submissions: number; total: number | null; ok: number | null; fail: number | null; value_sum: number | null; value_count: number | null }>(
                  `SELECT (events.ts - ?) / ? AS i, COUNT(*) AS submissions, SUM(increment) AS total, SUM(ok = 1) AS ok, SUM(ok = 0) AS fail,
                     SUM(value) AS value_sum, COUNT(value) AS value_count
                   FROM events WHERE events.name = ? AND events.ts >= ? AND events.ts < ?${f.sql} GROUP BY i`,
                  from,
                  step,
                  q.name,
                  segment.lo,
                  segment.hi,
                  ...f.bindings,
                )
                .toArray();
              for (const r of rows) {
                const i = Math.min(n - 1, Math.max(0, Math.floor(Number(r.i))));
                add(i, {
                  submissions: Number(r.submissions ?? 0),
                  total: Number(r.total ?? 0),
                  ok: Number(r.ok ?? 0),
                  fail: Number(r.fail ?? 0),
                  value_sum: Number(r.value_sum ?? 0),
                  value_count: Number(r.value_count ?? 0),
                });
              }
            }
          } catch (err) {
            if (!options.collectScanErrors || !isRawScanError(err)) throw err;
            error = rawScanErrorInfo(err);
          }
          const value = { bins, before, error };
          done.set(key, value);
          return value;
        }
        const f = propWhere(q.where);
        try {
          const candidates = this.prepareRawScan(q.name, from, to, scanBudget);
          if (wantLast) this.reserveScanRows(scanBudget, candidates);
          const rows = this.sql
            .exec<{ i: number; submissions: number; total: number; ok: number | null; fail: number | null; value_sum: number | null; value_count: number | null }>(
              `SELECT (events.ts - ?) / ? AS i, COUNT(*) AS submissions, SUM(increment) AS total, SUM(ok = 1) AS ok, SUM(ok = 0) AS fail,
                 SUM(value) AS value_sum, COUNT(value) AS value_count
               FROM events WHERE events.name = ? AND events.ts >= ? AND events.ts < ?${f.sql} GROUP BY i`,
              from,
              step,
              q.name,
              from,
              to,
              ...f.bindings,
            )
            .toArray();
          for (const r of rows) {
            const i = Math.min(n - 1, Math.max(0, Math.floor(Number(r.i))));
            const b = bins[i]!;
            b.submissions += Number(r.submissions ?? 0);
            b.total += Number(r.total ?? 0);
            b.ok += Number(r.ok ?? 0);
            b.fail += Number(r.fail ?? 0);
            b.valueSum = clampFinite(b.valueSum + clampFinite(Number(r.value_sum ?? 0)));
            b.valueCount += Number(r.value_count ?? 0);
          }
          if (wantLast) {
            const last = this.sql
              .exec<{ i: number; value: number }>(
                `SELECT i, value FROM (
                   SELECT i, value, ROW_NUMBER() OVER (PARTITION BY i ORDER BY ts DESC, id DESC) AS rn
                   FROM (
                     SELECT (events.ts - ?) / ? AS i, events.value AS value, events.ts AS ts, events.id AS id
                     FROM events
                     WHERE events.name = ? AND events.ts >= ? AND events.ts < ? AND events.value IS NOT NULL${f.sql}
                   )
                 ) WHERE rn = 1`,
                from,
                step,
                q.name,
                from,
                to,
                ...f.bindings,
              )
              .toArray();
            for (const r of last) {
              const i = Math.min(n - 1, Math.max(0, Math.floor(Number(r.i))));
              bins[i]!.lastValue = Number(r.value);
            }
            // A sparse gauge's previous reading can be far back. Read newest rows lazily and stop at
            // the row cap rather than letting one value-less scan walk the whole raw history. The
            // reading before the range only carries into leading empty points, so a first point
            // with its own reading makes this scan unnecessary.
            let scanned = 0;
            if (bins[0]!.lastValue === null) withCursor(
              this.sql.exec<{ value: number | null; props: string | null }>(
                `SELECT value, props FROM events WHERE events.name = ? AND events.ts < ?
                 ORDER BY events.ts DESC, events.id DESC`,
                q.name,
                from,
              ),
              (cursor) => {
                for (const row of cursor) {
                  scanned += 1;
                  this.chargeIteratedRow(scanBudget, scanned);
                  if (row.value !== null && propsMatch(row.props, q.where)) {
                    before = Number(row.value);
                    break;
                  }
                }
              },
            );
          }
        } catch (err) {
          if (!options.collectScanErrors || !isRawScanError(err)) throw err;
          error = rawScanErrorInfo(err);
        }
      } else {
        // Hourly or daily rows in the middle of a long range; a step that is not whole hours
        // reads the finest rows. A coarse slot counts in the step it starts in.
        const src = this.rollupRows(this.spans(from, to, step % HOUR === 0 ? HOUR : step, 0), q.name, "submissions, stats_complete");
        const rows = this.sql
          .exec<{
            slot: number;
            submissions: number | null;
            stats_complete: number | null;
            total: number | null;
            ok: number | null;
            fail: number | null;
            value_sum: number | null;
            value_count: number | null;
            value_last: number | null;
            value_last_ts: number | null;
          }>(`SELECT slot, submissions, stats_complete, total, ok, fail, value_sum, value_count, value_last, value_last_ts FROM ${src.sql}`, ...src.bindings)
          .toArray();
        for (const r of rows) {
          const i = Math.min(n - 1, Math.max(0, Math.floor((Number(r.slot) - from) / step)));
          const b = bins[i]!;
          const total = Number(r.total ?? 0);
          // Legacy rows have unknown (0) or partial (2) submissions; estimate them with total.
          b.submissions += Number(r.stats_complete ?? 0) === 1 ? Number(r.submissions ?? 0) : total;
          b.total += total;
          b.ok += Number(r.ok ?? 0);
          b.fail += Number(r.fail ?? 0);
          b.valueSum = clampFinite(b.valueSum + clampFinite(Number(r.value_sum ?? 0)));
          b.valueCount += Number(r.value_count ?? 0);
          if (r.value_last !== null && r.value_last_ts !== null) {
            const ts = Number(r.value_last_ts);
            if (b.lastTs === null || ts >= b.lastTs) {
              b.lastValue = Number(r.value_last);
              b.lastTs = ts;
            }
          }
        }
        if (wantLast) before = this.latestBefore(q.name, floorTo(from, t.size));
      }
      const value = { bins, before, error };
      done.set(key, value);
      return value;
    };
    const results = list.map((q) => {
      const { bins, before } = base(q);
      let submissions = 0;
      let total = 0;
      let ok = 0;
      let fail = 0;
      let valueSum = 0;
      let valueCount = 0;
      let carried = before;
      const lastTrend = bins.map((b) => {
        submissions += b.submissions;
        total += b.total;
        ok += b.ok;
        fail += b.fail;
        valueSum = clampFinite(valueSum + b.valueSum);
        valueCount += b.valueCount;
        if (b.lastValue !== null) carried = b.lastValue;
        return carried;
      });
      const gauge = q.metric === "lastValue" && needLast.has(keyOf(q));
      const parts: StatMetricParts = { total, ok, fail, valueSum, valueCount, lastValue: gauge ? carried : null };
      // What "minimum samples" counts: outcomes for a success rate, values for value metrics,
      // and the stored event/reading count for everything else.
      const samples = q.metric === "successRate" ? ok + fail : q.metric === "valueAvg" || q.metric === "valueSum" || q.metric === "lastValue" ? valueCount : submissions;
      if (q.metric === "lastValue") {
        return gauge
          ? { value: carried, trend: lastTrend, step, samples, parts }
          : { value: null, trend: bins.map(() => null), step, samples: 0, parts };
      }
      const value = statMetricValue(q.metric, q.status, parts);
      if (q.metric === "successRate") {
        return { value, trend: bins.map((b) => rate(b.ok, b.fail)), step, samples, parts };
      }
      if (q.metric === "valueAvg") {
        return {
          value,
          trend: bins.map((b) => (b.valueCount ? b.valueSum / b.valueCount : null)),
          step,
          samples,
          parts,
        };
      }
      if (q.metric === "valueSum") return { value, trend: bins.map((b) => b.valueSum), step, samples, parts };
      if (q.metric === "ok") return { value, trend: bins.map((b) => b.ok), step, samples, parts };
      if (q.metric === "fail") return { value, trend: bins.map((b) => b.fail), step, samples, parts };
      // total, with the existing status filter choosing which outcome is counted.
      const trend = bins.map((b) => (q.status === "ok" ? b.ok : q.status === "fail" ? b.fail : b.total));
      return { value, trend, step, samples, parts };
    });
    return results.map((result, i) => {
      const error = base(list[i]!).error;
      return error ? { ...result, error } : result;
    });
  }

  /** The slot length of the finest rollup tier that still covers `from`. */
  statSlotSize(from: number): number {
    return TIER_TABLES[this.tierFor(from)].size;
  }

  /**
   * Reads one stat over exactly [from, to) when its partial edge slots can be counted from raw
   * events, with whole slots between them read from rollups. `complete` is false when a partial
   * edge slot needs raw events that are not kept (or were purged), or when the rollup history
   * itself was purged; callers can then fall back to aligned rollup windows. Filtered queries
   * already read raw events, and are complete only when raw events cover the whole window.
   */
  countStatsExact(
    queries: StatQuery[],
    from: number,
    to: number,
    rawCompleteFrom = this.rawCompleteFrom(to),
    options: RawScanOptions & { counted?: StatCount[] | null } = {},
  ): StatWindowCount[] {
    const scanOptions: RawScanOptions = { ...options, scanBudget: options.scanBudget ?? rawScanBudget(), rawCompleteFrom: options.rawCompleteFrom ?? rawCompleteFrom };
    type Query = StatQuery & { metric: NonNullable<StatQuery["metric"]> };
    type Segment = { kind: "raw" | "rollup"; lo: number; hi: number };
    type Totals = { submissions: number; total: number; ok: number; fail: number; valueSum: number; valueCount: number };
    const emptyTotals = (): Totals => ({ submissions: 0, total: 0, ok: 0, fail: 0, valueSum: 0, valueCount: 0 });
    const addRaw = (name: string, lo: number, hi: number): Totals => {
      const row = this.sql
        .exec<{
          submissions: number;
          total: number | null;
          ok: number | null;
          fail: number | null;
          value_sum: number | null;
          value_count: number | null;
        }>(
          `SELECT COUNT(*) AS submissions, SUM(increment) AS total, SUM(ok = 1) AS ok, SUM(ok = 0) AS fail,
             SUM(value) AS value_sum, COUNT(value) AS value_count
           FROM events WHERE name = ? AND ts >= ? AND ts < ?`,
          name,
          lo,
          hi,
        )
        .toArray()[0];
      return {
        submissions: Number(row?.submissions ?? 0),
        total: Number(row?.total ?? 0),
        ok: Number(row?.ok ?? 0),
        fail: Number(row?.fail ?? 0),
        valueSum: clampFinite(Number(row?.value_sum ?? 0)),
        valueCount: Number(row?.value_count ?? 0),
      };
    };
    const addRawFiltered = (name: string, where: PropFilter[], lo: number, hi: number): Totals => {
      const f = propWhere(where);
      this.prepareRawScan(name, lo, hi, scanOptions.scanBudget!);
      const row = this.sql
        .exec<{
          submissions: number;
          total: number | null;
          ok: number | null;
          fail: number | null;
          value_sum: number | null;
          value_count: number | null;
        }>(
          `SELECT COUNT(*) AS submissions, SUM(increment) AS total, SUM(ok = 1) AS ok, SUM(ok = 0) AS fail,
             SUM(value) AS value_sum, COUNT(value) AS value_count
           FROM events WHERE events.name = ? AND events.ts >= ? AND events.ts < ?${f.sql}`,
          name,
          lo,
          hi,
          ...f.bindings,
        )
        .toArray()[0];
      return {
        submissions: Number(row?.submissions ?? 0),
        total: Number(row?.total ?? 0),
        ok: Number(row?.ok ?? 0),
        fail: Number(row?.fail ?? 0),
        valueSum: clampFinite(Number(row?.value_sum ?? 0)),
        valueCount: Number(row?.value_count ?? 0),
      };
    };
    const addPropertyRollup = (name: string, filter: PropFilter, piece: { lo: number; hi: number; spans: Span[] }): Totals => {
      const valueKey = encodePropertyValue(filter.value);
      const src = this.propertyRollupRows(piece.spans, name, filter.key, valueKey);
      const row = this.sql
        .exec<{
          submissions: number | null;
          total: number | null;
          ok: number | null;
          fail: number | null;
          value_sum: number | null;
          value_count: number | null;
        }>(
          `SELECT SUM(submissions) AS submissions, SUM(total) AS total, SUM(ok) AS ok, SUM(fail) AS fail,
             SUM(value_sum) AS value_sum, SUM(value_count) AS value_count
           FROM ${src.sql}`,
          ...src.bindings,
        )
        .toArray()[0];
      return {
        submissions: Number(row?.submissions ?? 0),
        total: Number(row?.total ?? 0),
        ok: Number(row?.ok ?? 0),
        fail: Number(row?.fail ?? 0),
        valueSum: clampFinite(Number(row?.value_sum ?? 0)),
        valueCount: Number(row?.value_count ?? 0),
      };
    };
    const addRollup = (name: string, lo: number, hi: number): Totals => {
      const src = this.rollupRows(this.spans(lo, hi, DAY, 0), name, "submissions, stats_complete");
      const row = this.sql
        .exec<{
          submissions: number | null;
          total: number | null;
          ok: number | null;
          fail: number | null;
          value_sum: number | null;
          value_count: number | null;
        }>(
          // Estimate unknown or partial legacy submission counts with total, as countStats does.
          `SELECT SUM(CASE WHEN stats_complete = 1 THEN COALESCE(submissions, 0) ELSE total END) AS submissions,
             SUM(total) AS total, SUM(ok) AS ok, SUM(fail) AS fail,
             SUM(value_sum) AS value_sum, SUM(value_count) AS value_count
           FROM ${src.sql}`,
          ...src.bindings,
        )
        .toArray()[0];
      return {
        submissions: Number(row?.submissions ?? 0),
        total: Number(row?.total ?? 0),
        ok: Number(row?.ok ?? 0),
        fail: Number(row?.fail ?? 0),
        valueSum: clampFinite(Number(row?.value_sum ?? 0)),
        valueCount: Number(row?.value_count ?? 0),
      };
    };
    const latestReadingBefore = (name: string, before: number): number | null => {
      let best: { value: number; ts: number } | null = null;
      const raw = this.sql
        .exec<{ value: number; ts: number }>(
          `SELECT value, ts FROM events WHERE name = ? AND ts < ? AND value IS NOT NULL ORDER BY ts DESC, id DESC LIMIT 1`,
          name,
          before,
        )
        .toArray()[0];
      if (raw) best = { value: Number(raw.value), ts: Number(raw.ts) };
      for (const tier of ROLLUP_TIERS) {
        const row = this.sql
          .exec<{ value_last: number | null; value_last_ts: number }>(
            `SELECT value_last, value_last_ts FROM ${TIER_TABLES[tier].rollups}
             WHERE name = ? AND slot < ? AND value_last IS NOT NULL AND value_last_ts IS NOT NULL AND value_last_ts < ?
             ORDER BY slot DESC LIMIT 1`,
            name,
            before,
            before,
          )
          .toArray()[0];
        if (row && row.value_last !== null && (best === null || Number(row.value_last_ts) > best.ts)) {
          best = { value: Number(row.value_last), ts: Number(row.value_last_ts) };
        }
      }
      return best ? best.value : null;
    };
    // A range exactly as long as raw retention can start moments before the cutoff because the
    // request took time before this clock was read; that is full coverage, not a gap.
    const rawCovered = (start: number, end: number): boolean => rawWindowCovered(start, end, rawCompleteFrom);
    const incomplete = (): StatWindowCount => ({
      value: null,
      samples: 0,
      parts: { total: 0, ok: 0, fail: 0, valueSum: 0, valueCount: 0, lastValue: null },
      complete: false,
    });

    /**
     * The exact-window version of a one-property filtered stat: raw events cover the period before
     * complete property rows and partial edge slots, whole slots between them come from that value's
     * rows. Null means this query is not exactly covered and the caller keeps its raw fallback.
     * Gauge carry-forward still needs the raw backward scan and is deliberately not claimed here.
     */
    const exactPropertyWindow = (q: Query): StatWindowCount | null => {
      if (q.where.length !== 1) return null;
      if (q.metric === "lastValue" && this.typeOf(q.name) === "gauge") return null;
      const filter = q.where[0]!;
      if (!this.propertyRollupValueKnown(q.name, filter.key, encodePropertyValue(filter.value))) return null;
      if (from < to && from < this.rollupCoverageFrom()) return null;
      const exact = this.exactPropertyRollupPlan(q.name, filter.key, from, to, rawCompleteFrom);
      if (!exact) return null;
      const totals = emptyTotals();
      for (const segment of exact.segments) {
        const piece = segment.kind === "rollup" ? exact.rollupPieces.find((p) => p.lo === segment.lo && p.hi === segment.hi) : null;
        const part = segment.kind === "raw" ? addRawFiltered(q.name, q.where, segment.lo, segment.hi) : piece ? addPropertyRollup(q.name, filter, piece) : null;
        if (part === null) return null;
        totals.submissions += part.submissions;
        totals.total += part.total;
        totals.ok += part.ok;
        totals.fail += part.fail;
        totals.valueSum = clampFinite(totals.valueSum + part.valueSum);
        totals.valueCount += part.valueCount;
      }
      const parts: StatMetricParts = {
        total: totals.total,
        ok: totals.ok,
        fail: totals.fail,
        valueSum: totals.valueSum,
        valueCount: totals.valueCount,
        lastValue: null,
      };
      const samples =
        q.metric === "successRate"
          ? totals.ok + totals.fail
          : q.metric === "valueAvg" || q.metric === "valueSum" || q.metric === "lastValue"
            ? totals.valueCount
            : totals.submissions;
      return { value: statMetricValue(q.metric, q.status, parts), samples, parts, complete: true };
    };

    return queries.map((rawQuery, index) => {
      const q = { ...rawQuery, metric: rawQuery.metric ?? "total" } as Query;
      if (rawQuery.where.length) {
        let exact: StatWindowCount | null = null;
        try {
          exact = exactPropertyWindow(q);
        } catch (err) {
          const scan = rawScanErrorInfo(err);
          if (scan && scanOptions.collectScanErrors) return { ...incomplete(), error: scan };
          throw err;
        }
        if (exact) return exact;
        const counted = options.counted?.[index] ?? this.countStats([rawQuery], from, to, scanOptions)[0]!;
        if (counted.error) return { ...incomplete(), error: counted.error };
        return { value: counted.value, samples: counted.samples, parts: counted.parts, complete: from < to ? rawCovered(from, to) : true };
      }
      if (from < to && from < this.rollupCoverageFrom()) return incomplete();
      const segments: Segment[] = exactWindowSegments(from, to);
      if (segments.some((s) => {
        if (s.kind !== "rollup") return false;
        const size = this.statSlotSize(s.lo);
        return s.lo % size !== 0 || s.hi % size !== 0;
      })) return incomplete();
      if (segments.some((s) => s.kind === "raw" && !rawCovered(s.lo, s.hi))) return incomplete();
      const totals = emptyTotals();
      for (const segment of segments) {
        const part = segment.kind === "raw" ? addRaw(q.name, segment.lo, segment.hi) : addRollup(q.name, segment.lo, segment.hi);
        totals.submissions += part.submissions;
        totals.total += part.total;
        totals.ok += part.ok;
        totals.fail += part.fail;
        totals.valueSum = clampFinite(totals.valueSum + part.valueSum);
        totals.valueCount += part.valueCount;
      }
      const gauge = q.metric === "lastValue" && this.typeOf(q.name) === "gauge";
      const lastValue = gauge ? latestReadingBefore(q.name, to) : null;
      const parts: StatMetricParts = {
        total: totals.total,
        ok: totals.ok,
        fail: totals.fail,
        valueSum: totals.valueSum,
        valueCount: totals.valueCount,
        lastValue,
      };
      const samples =
        q.metric === "successRate"
          ? totals.ok + totals.fail
          : q.metric === "valueAvg" || q.metric === "valueSum" || q.metric === "lastValue"
            ? q.metric === "lastValue" && !gauge ? 0 : totals.valueCount
            : totals.submissions;
      const value = q.metric === "lastValue" ? (gauge ? lastValue : null) : statMetricValue(q.metric, q.status, parts);
      return { value, samples, parts, complete: true };
    });
  }

  /**
   * Distinct visitors in [from, to), per user event name and for the bucket as a whole, read from
   * raw events. A distinctId counts once over the range; a visitor without one once per UTC day, since
   * their hash changes daily. Gauges are not counted. It reads every raw event in the range, so it
   * is meant for short ranges; longer ones add up the daily counts.
   */
  rangeUniques(from: number, to: number, scanBudget = rawScanBudget()): { total: number; names: { name: string; uniques: number }[] } {
    const candidates = this.prepareRawScan(null, from, to, scanBudget);
    // Both counts stay inside SQLite: a visitor key per row would not fit in memory at the row limit.
    this.reserveScanRows(scanBudget, candidates);
    const where = `ts >= ? AND ts < ? AND name != ? AND name NOT IN (SELECT name FROM event_types WHERE type = 'gauge')`;
    const names = this.sql
      .exec<{ name: string; n: number }>(`SELECT name, COUNT(DISTINCT ${VISITOR_KEY}) AS n FROM events WHERE ${where} GROUP BY name`, from, to, ENGAGEMENT_EVENT)
      .toArray()
      .map((r) => ({ name: r.name, uniques: Number(r.n) }));
    const total = Number(this.sql.exec<{ n: number }>(`SELECT COUNT(DISTINCT ${VISITOR_KEY}) AS n FROM events WHERE ${where}`, from, to, ENGAGEMENT_EVENT).toArray()[0]?.n ?? 0);
    return { total, names };
  }

  /** From when raw events in [from, to) carry who sent them, or null when none do. */
  rawUniquesFrom(from: number, to: number): number | null {
    const since = this.getMeta("raw_visitors_since");
    return since === null ? null : Math.min(to, Math.max(from, Number(since)));
  }

  /**
   * Up to `limit` raw rows of one event name in [from, to) and `maxBytes` of their `fields`.
   * `truncated` means there was at least one further row, so the caller must refuse or widen the
   * budget rather than answer partial aggregates as if they were complete.
   */
  webReportEvents(q: { from: number; to: number; limit: number; maxBytes: number; fields: WebReportFields; name?: string }): {
    events: WebReportEventRow[];
    bytes: number;
    truncated: boolean;
  } {
    const { web, props } = q.fields;
    // Keys are report dimensions or match PROP_KEY_RE, so quoting them in a path is safe.
    const paths = [...web, ...props].map((key) => `$."${key}"`);
    const read = (row: Record<string, unknown>, column: string, keys: readonly string[]) =>
      Object.fromEntries(keys.flatMap((key, i) => (typeof row[`${column}${i}`] === "string" ? [[key, JSON.parse(row[`${column}${i}`] as string)]] : [])));
    const events: WebReportEventRow[] = [];
    let bytes = 0;
    // Read row by row: a full result could be more than the object can hold.
    return withCursor(this.sql.exec(webReportScanSql(q.fields), ...paths, q.name ?? PAGE_VIEW, q.from, q.to, q.limit + 1), (rows) => {
      for (const r of rows) {
        const eventType = r.event_type;
        const event: WebReportEventRow = {
          id: Number(r.id),
          ts: Number(r.ts),
          distinctId: (r.distinct_id as string | null | undefined) ?? null,
          visitor: (r.visitor as string | null | undefined) ?? null,
          props: props.length ? (read(r, "p", props) as Record<string, PropValue>) : null,
          web: web.length ? (read(r, "w", web) as Partial<WebContext>) : null,
          ...(q.fields.eventMeta
            ? {
                name: String(r.name),
                type: eventType === "gauge" || eventType === "timing" || eventType === "counter" ? (eventType as "counter" | "gauge" | "timing") : null,
                expectedIntervalMs: r.expected_interval_ms === null || r.expected_interval_ms === undefined ? null : Number(r.expected_interval_ms),
              }
            : {}),
        };
        bytes += webReportRowBytes(event);
        if (events.length >= q.limit || bytes > q.maxBytes) return { events, bytes, truncated: true };
        events.push(event);
      }
      return { events, bytes, truncated: false };
    });
  }

  /** Raw rows of one event name in [from, to) by UTC day start, from the `(name, ts)` index alone. */
  webReportDays(q: { from: number; to: number; name?: string }): { day: number; events: number }[] {
    return this.sql
      .exec<{ day: number; n: number }>(
        `SELECT ts / ${DAY} AS day, COUNT(*) AS n FROM events INDEXED BY events_name_ts WHERE name = ? AND ts >= ? AND ts < ? GROUP BY 1`,
        q.name ?? PAGE_VIEW,
        q.from,
        q.to,
      )
      .toArray()
      .map((r) => ({ day: Number(r.day) * DAY, events: Number(r.n) }));
  }

  /**
   * Whether a tenth or more of the visits held started in [from, to). Visits are stored by visitor
   * key, a hash, so finding them by start time reads one place of the disk per visit: past that share
   * reading all of them in key order is quicker. The first keys are as good a sample as any.
   */
  private visitsAreDense(from: number, to: number): boolean {
    const sample = this.sql
      .exec<{ n: number; inside: number | null }>(
        `SELECT COUNT(*) AS n, SUM(start_ts >= ? AND start_ts < ?) AS inside
         FROM (SELECT start_ts FROM visit_sessions ORDER BY visitor_key, id LIMIT 1000)`,
        from,
        to,
      )
      .toArray()[0];
    return Number(sample?.inside ?? 0) * 10 >= Number(sample?.n ?? 0);
  }

  /**
   * Finalized derived visits starting in [from, to), for report aggregation. `since` is when this
   * bucket began deriving visits; `incomplete` marks a visitor-day whose evidence exceeded the
   * bounded reconciliation scan. No key, raw IP or persistent identifier is part of the result.
   *
   * With `after` the result is a page: the visits that follow it, whole with their links, and in
   * `next` where the page after starts. `null` asks for the first page.
   */
  webReportVisits(q: { from: number; to: number; asOf: number; limit: number; maxBytes: number; after?: VisitCursor | null }): {
    sessions: StoredVisitSession[];
    bytes: number;
    truncated: boolean;
    /** The last visit of a page that others follow. */
    next: VisitCursor | null;
    since: number;
    /** From when finalized visits are expected still to be available at `asOf`. */
    availableFrom: number;
    incomplete: boolean;
  } {
    interface SessionRow {
      visitor_key: string;
      id: number;
      start_ts: number;
      last_ts: number;
      end_ts: number;
      pageviews: number;
      interactions: number;
      entry_path: string | null;
      exit_path: string | null;
      source: string;
      channel: string;
      referrer_host: string | null;
      utm_source: string | null;
      utm_medium: string | null;
      utm_campaign: string | null;
      utm_content: string | null;
      utm_term: string | null;
    }
    const rowBytes = (row: SessionRow) => {
      let chars = row.visitor_key.length;
      for (const value of [row.entry_path, row.exit_path, row.source, row.channel, row.referrer_host, row.utm_source, row.utm_medium, row.utm_campaign, row.utm_content, row.utm_term]) {
        chars += value?.length ?? 0;
      }
      return 160 + 2 * chars;
    };
    const paged = q.after !== undefined;
    const byKey = q.after ? q.after.byKey : paged && this.visitsAreDense(q.from, q.to);
    const from = q.after && !byKey ? Math.max(q.from, q.after.startTs) : q.from;
    const order = byKey ? "s.visitor_key, s.id" : "s.start_ts, s.visitor_key, s.id";
    const following = q.after ? `AND (${order}) > (${byKey ? "?, ?" : "?, ?, ?"})` : "";
    // The plus keeps SQLite from finding the visits by start time and then sorting them.
    const startTs = byKey ? "+s.start_ts" : "s.start_ts";
    const placeOf = (cursor: VisitCursor) => (byKey ? [cursor.visitorKey, cursor.id] : [cursor.startTs, cursor.visitorKey, cursor.id]);
    const position = q.after ? placeOf(q.after) : [];
    const kept: SessionRow[] = [];
    let bytes = 0;
    let truncated = false;
    withCursor(
      this.sql.exec<SessionRow>(
        `SELECT * FROM visit_sessions s
         WHERE ${startTs} >= ? AND ${startTs} < ? ${following}
         ORDER BY ${order} LIMIT ?`,
        from,
        q.to,
        ...position,
        q.limit + 1,
      ),
      (rows) => {
        for (const row of rows) {
          // A page has room for the links of its visits, which are read after them.
          const cost = rowBytes(row) + (paged ? 16 * Number(row.pageviews) : 0);
          if (kept.length >= q.limit || bytes + cost > q.maxBytes) {
            truncated = true;
            break;
          }
          bytes += cost;
          kept.push(row);
        }
      },
    );
    const sessions = new Map<string, StoredVisitSession>();
    const keyOf = (visitorKey: string, id: number) => `${visitorKey}\u0000${id}`;
    for (const row of kept) {
      const visitorKey = row.visitor_key;
      const id = Number(row.id);
      sessions.set(keyOf(visitorKey, id), {
        visitorKey,
        id,
        startTs: Number(row.start_ts),
        lastTs: Number(row.last_ts),
        endTs: Number(row.end_ts),
        pageviews: Number(row.pageviews),
        interactions: Number(row.interactions),
        entryPath: row.entry_path,
        exitPath: row.exit_path,
        source: row.source,
        channel: row.channel,
        referrerHost: row.referrer_host,
        utmSource: row.utm_source,
        utmMedium: row.utm_medium,
        utmCampaign: row.utm_campaign,
        utmContent: row.utm_content,
        utmTerm: row.utm_term,
        eventIds: [],
      });
    }

    // Read the evidence of every session in one pass: the range's sessions first, then their links by
    // primary key. A truncated answer is refused by the caller, so it needs no evidence.
    const last = kept.at(-1);
    const next = paged && truncated && last ? { startTs: Number(last.start_ts), visitorKey: last.visitor_key, id: Number(last.id), byKey } : null;
    if (next) truncated = false;
    if (!truncated && last) {
      type LinkRow = { visitor_key: string; session_id: number; event_id: number };
      withCursor(
        byKey
          ? this.sql.exec<LinkRow>(
              `SELECT l.visitor_key, l.session_id, l.event_id
               FROM visit_links l
               WHERE ${q.after ? "(l.visitor_key, l.session_id) > (?, ?) AND" : ""} (l.visitor_key, l.session_id) <= (?, ?)
                 AND l.kind = 'pv' AND l.ts >= ? AND l.ts < ?`,
              ...position,
              last.visitor_key,
              Number(last.id),
              q.from,
              q.to,
            )
          : this.sql.exec<LinkRow>(
              `SELECT l.visitor_key, l.session_id, l.event_id
               FROM visit_sessions s INDEXED BY visit_sessions_start
               CROSS JOIN visit_links l ON l.visitor_key = s.visitor_key AND l.session_id = s.id AND l.kind = 'pv'
               WHERE s.start_ts >= ? AND s.start_ts <= ? ${following} ${next ? `AND (${order}) <= (?, ?, ?)` : ""}
                 AND l.ts >= ? AND l.ts < ?`,
              from,
              Number(last.start_ts),
              ...position,
              ...(next ? placeOf(next) : []),
              q.from,
              q.to,
            ),
        (links) => {
          for (const link of links) {
            if (!paged) {
              if (bytes + 16 > q.maxBytes) {
                truncated = true;
                break;
              }
              bytes += 16;
            }
            sessions.get(keyOf(link.visitor_key, Number(link.session_id)))?.eventIds.push(Number(link.event_id));
          }
        },
      );
    }
    for (const session of sessions.values()) session.eventIds.sort((a, b) => a - b);

    const incomplete = Number(
      this.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM visit_state INDEXED BY visit_state_incomplete WHERE complete = 0 AND day < ? AND day + ? > ?`, q.to, DAY, q.from)
        .toArray()[0]?.n ?? 0,
    ) > 0;
    const since = Number(this.getMeta("visits_since") ?? 0);
    // Where visit evidence actually survives: derivation start, or after the keys a purge removed.
    // Keys not yet purged are still there to answer, whatever the current retention would say.
    const purged = Number(this.getMeta("visits_purged") ?? 0);
    return { sessions: [...sessions.values()], bytes, truncated, next, since, availableFrom: Math.max(since, purged), incomplete };
  }

  /**
   * The derived visit each conversion-candidate raw event belongs to, looked up through the
   * event-id link index. Unlike the denominator visit scan this also finds visits that started
   * before the report window, which lets boundary-crossing events be reported distinctly.
   */
  conversionLinks(eventIds: number[], maxBytes: number): {
    links: { eventId: number; session: StoredVisitSession }[];
    bytes: number;
    truncated: boolean;
  } {
    interface LinkRow {
      event_id: number;
      visitor_key: string;
      id: number;
      start_ts: number;
      last_ts: number;
      end_ts: number;
      pageviews: number;
      interactions: number;
      entry_path: string | null;
      exit_path: string | null;
      source: string;
      channel: string;
      referrer_host: string | null;
      utm_source: string | null;
      utm_medium: string | null;
      utm_campaign: string | null;
      utm_content: string | null;
      utm_term: string | null;
    }
    const links: { eventId: number; session: StoredVisitSession }[] = [];
    const seen = new Set<number>();
    let bytes = 0;
    let truncated = false;
    for (let at = 0; at < eventIds.length && !truncated; at += MAX_BOUND_PARAMS) {
      const chunk = eventIds.slice(at, at + MAX_BOUND_PARAMS);
      const rows = this.sql
        .exec<LinkRow>(
          `SELECT l.event_id, s.* FROM visit_links l
           JOIN visit_sessions s ON s.visitor_key = l.visitor_key AND s.id = l.session_id
           WHERE l.event_id IN (${chunk.map(() => "?").join(",")})
           ORDER BY l.event_id, l.visitor_key, l.session_id`,
          ...chunk,
        )
        .toArray();
      for (const row of rows) {
        const eventId = Number(row.event_id);
        if (seen.has(eventId)) continue;
        seen.add(eventId);
        let chars = row.visitor_key.length;
        for (const value of [row.entry_path, row.exit_path, row.source, row.channel, row.referrer_host, row.utm_source, row.utm_medium, row.utm_campaign, row.utm_content, row.utm_term]) {
          chars += value?.length ?? 0;
        }
        bytes += 176 + 2 * chars;
        if (bytes > maxBytes) {
          truncated = true;
          break;
        }
        links.push({
          eventId,
          session: {
            visitorKey: row.visitor_key,
            id: Number(row.id),
            startTs: Number(row.start_ts),
            lastTs: Number(row.last_ts),
            endTs: Number(row.end_ts),
            pageviews: Number(row.pageviews),
            interactions: Number(row.interactions),
            entryPath: row.entry_path,
            exitPath: row.exit_path,
            source: row.source,
            channel: row.channel,
            referrerHost: row.referrer_host,
            utmSource: row.utm_source,
            utmMedium: row.utm_medium,
            utmCampaign: row.utm_campaign,
            utmContent: row.utm_content,
            utmTerm: row.utm_term,
            eventIds: [],
          },
        });
      }
    }
    return { links, bytes, truncated };
  }

  /** Raw events older than `before` that were not archived yet, oldest event time first. */
  archivable(before: number, limit: number): ArchivedEvent[] {
    return this.sql
      .exec<{
        id: number;
        ts: number;
        received_at: number;
        name: string;
        ok: number | null;
        reason: string | null;
        value: number | null;
        distinct_id: string | null;
        visitor: string | null;
        increment: number;
        props: string | null;
        web: string | null;
      }>(
        `SELECT id, ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web FROM events
         WHERE ts < ? AND archived = 0 ORDER BY ts, id LIMIT ?`,
        before,
        limit,
      )
      .toArray()
      .map((r) => ({
        id: Number(r.id),
        ts: iso(Number(r.ts)),
        receivedAt: iso(Number(r.received_at)),
        name: r.name,
        ok: r.ok === null ? null : r.ok === 1,
        reason: r.reason,
        value: r.value,
        distinctId: r.distinct_id,
        visitor: r.visitor,
        ...(r.increment !== 1 ? { increment: r.increment } : {}),
        props: r.props ? (JSON.parse(r.props) as Record<string, PropValue>) : null,
        web: r.web ? (JSON.parse(r.web) as WebContext) : null,
      }));
  }

  /**
   * Marks exactly these rows as archived. The legacy `archived_id` watermark is deliberately not
   * advanced: per-row marks are not contiguous, and its remaining migration uses would read it as one.
   */
  markArchived(ids: number[]): void {
    if (!ids.length) return;
    this.transaction(() => {
      for (let at = 0; at < ids.length; at += MAX_BOUND_PARAMS) {
        const chunk = ids.slice(at, at + MAX_BOUND_PARAMS);
        this.sql.exec(`UPDATE events SET archived = 1 WHERE id IN (${chunk.map(() => "?").join(",")})`, ...chunk);
      }
    });
  }

  /** The property keys an event was sent with, most used first, from raw events. */
  propKeys(q: { name: string; where?: PropFilter[]; from: number; to: number; limit: number }, scanBudget = rawScanBudget()): PropKey[] {
    const f = propWhere(q.where ?? []);
    this.prepareRawScan(q.name, q.from, q.to, scanBudget);
    return this.sql
      .exec<{ key: string; total: number }>(
        `SELECT j.key AS key, COUNT(*) AS total FROM events, json_each(events.props) AS j
         WHERE events.name = ? AND events.ts >= ? AND events.ts < ?${f.sql} AND events.props IS NOT NULL
         GROUP BY j.key ORDER BY total DESC, j.key LIMIT ?`,
        q.name,
        q.from,
        q.to,
        ...f.bindings,
        q.limit,
      )
      .toArray()
      .map((row) => ({ key: String(row.key), total: Number(row.total) }));
  }

  /** Newest received raw events first: row ids increase in storage order, so late events stay visible. */
  recentReceived(q: { name: string | null; limit: number }): StoredEvent[] {
    const where: string[] = [];
    const bindings: unknown[] = [];
    if (q.name) {
      where.push("events.name = ?");
      bindings.push(q.name);
    }
    where.push("events.name != ?");
    bindings.push(ENGAGEMENT_EVENT);
    const rows = this.sql
      .exec<{
        id: number;
        ts: number;
        received_at: number;
        name: string;
        event_type: string | null;
        increment: number;
        ok: number | null;
        reason: string | null;
        value: number | null;
        distinct_id: string | null;
        props: string | null;
        web: string | null;
      }>(
        `SELECT events.id, events.ts, events.received_at, events.name, event_types.type AS event_type, events.increment,
           events.ok, events.reason, events.value, events.distinct_id, events.props, events.web
         FROM events LEFT JOIN event_types ON event_types.name = events.name
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY events.id DESC LIMIT ?`,
        ...bindings,
        q.limit,
      )
      .toArray();
    return rows.map((r) => ({
      id: Number(r.id),
      ts: iso(Number(r.ts)),
      receivedAt: iso(Number(r.received_at)),
      name: r.name,
      type: r.event_type === "gauge" ? "gauge" : r.event_type === "timing" ? "timing" : "counter",
      increment: Number(r.increment ?? 1),
      ok: r.ok === null ? null : r.ok === 1,
      reason: r.reason,
      value: r.value,
      distinctId: r.distinct_id,
      props: r.props ? (JSON.parse(r.props) as Record<string, PropValue>) : null,
      web: r.web ? (JSON.parse(r.web) as WebContext) : null,
    }));
  }

  /** Newest raw events first. Pass the last `ts` you saw as `before` to page. */
  recent(q: { name: string | null; before: number | null; limit: number }): StoredEvent[] {
    const where: string[] = [];
    const bindings: unknown[] = [];
    if (q.name) {
      where.push("name = ?");
      bindings.push(q.name);
    }
    if (q.before !== null) {
      where.push("ts < ?");
      bindings.push(q.before);
    }
    where.push("name != ?");
    bindings.push(ENGAGEMENT_EVENT);
    const rows = this.sql
      .exec<{
        id: number;
        ts: number;
        received_at: number;
        name: string;
        ok: number | null;
        reason: string | null;
        value: number | null;
        distinct_id: string | null;
        props: string | null;
        web: string | null;
      }>(
        `SELECT id, ts, received_at, name, ok, reason, value, distinct_id, props, web FROM events
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ts DESC, id DESC LIMIT ?`,
        ...bindings,
        q.limit,
      )
      .toArray();
    return rows.map((r) => ({
      id: Number(r.id),
      ts: iso(Number(r.ts)),
      receivedAt: iso(Number(r.received_at)),
      name: r.name,
      ok: r.ok === null ? null : r.ok === 1,
      reason: r.reason,
      value: r.value,
      distinctId: r.distinct_id,
      props: r.props ? (JSON.parse(r.props) as Record<string, PropValue>) : null,
      web: r.web ? (JSON.parse(r.web) as WebContext) : null,
    }));
  }

  /**
   * Removes up to `limit` rows per table that are past their tier's retention. Returns whether a
   * table had more to remove, and when the oldest row left in a tier with a limit runs out.
   */
  purge(retention: Retention, now: number, limit: number, rawArchivedOnly = false): { more: boolean; nextExpiry: number | null } {
    let more = false;
    let nextExpiry: number | null = null;
    const soonest = (t: number) => {
      nextExpiry = nextExpiry === null ? t : Math.min(nextExpiry, t);
    };
    const deleteSome = (table: string, key: string, column: string, cutoff: number, extra = "") => {
      const and = extra;
      const n = Number(
        this.sql
          .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${table} WHERE ${column} < ?${and} LIMIT ?)`, cutoff, limit)
          .toArray()[0]?.n ?? 0,
      );
      if (n > 0) {
        this.sql.exec(
          `DELETE FROM ${table} WHERE (${key}) IN (SELECT ${key} FROM ${table} WHERE ${column} < ?${and} LIMIT ?)`,
          cutoff,
          limit,
        );
      }
      if (n === limit) more = true;
    };
    const oldest = (table: string, column: string): number | null => {
      const row = this.sql.exec<{ t: number | null }>(`SELECT MIN(${column}) AS t FROM ${table}`).toArray()[0];
      return row && row.t !== null ? Number(row.t) : null;
    };

    this.transaction(() => {
      const raw = retention.raw;
      if (raw !== null) {
        const cutoff = rawCutoff(raw, now);
        const archived = rawArchivedOnly ? ` AND archived = 1` : "";
        const last = this.sql
          .exec<{ ts: number }>(`SELECT ts FROM events WHERE ts < ?${archived} ORDER BY ts DESC LIMIT 1`, cutoff)
          .toArray()[0];
        // As for the counts, record the gap before opening it. Without an archive the events are gone.
        if (last) this.recordRawGap(Number(last.ts) + 1, !rawArchivedOnly);
        // When archiving, only rows whose object write succeeded go; the rest wait for a retry.
        deleteSome("events", "id", "ts", cutoff, archived);
        const first = raw > 0 ? oldest("events", "ts") : null;
        if (first !== null) soonest(first + raw * DAY);
      }
      for (const tier of ROLLUP_TIERS) {
        const days = retention[tier];
        if (days === null) continue;
        const t = TIER_TABLES[tier];
        const cutoff = floorTo(now - days * DAY, t.size);
        // Record the gap before opening it, so reads never trust a tier that lost rows.
        if (cutoff > this.purgedBefore(tier)) this.setMeta(`purged_${tier}`, String(cutoff));
        deleteSome(t.rollups, "name, slot", "slot", cutoff);
        deleteSome(t.reasons, "name, slot, reason", "slot", cutoff);
        deleteSome(t.bins, "name, slot, bin", "slot", cutoff);
        deleteSome(t.props, "name, key, slot, value_key", "slot", cutoff);
        if (tier === "1d") {
          deleteSome("uniques_1d", "name, slot", "slot", cutoff);
          deleteSome("property_rollup_values", "name, key, value_key", "last_slot", cutoff);
        }
        const first = oldest(t.rollups, "slot");
        if (first !== null) soonest(first + t.size + days * DAY);
      }
      // Who was seen, and the salts their hashes were made with, go after UNIQUE_DAYS.
      const dayCutoff = floorTo(now, DAY) - (UNIQUE_DAYS - 1) * DAY;
      deleteSome("uniques_seen", "day, name, h", "day", dayCutoff);
      this.sql.exec(`DELETE FROM meta WHERE k LIKE 'uv_salt:%' AND CAST(substr(k, 9) AS INTEGER) < ?`, dayCutoff);
      const firstSeen = oldest("uniques_seen", "day");
      if (firstSeen !== null) soonest(firstSeen + UNIQUE_DAYS * DAY);
      // Active state only serves rolling windows, never chart ranges.
      deleteSome("active_events", "id", "ts", now - MAX_ACTIVE_WINDOW_MS + 1);
      deleteSome("active_aliases", "hash", "expires_at", now);
      // Derived visits join the events they were rebuilt from, so they live while those events
      // can: the raw retention window, never shorter than the late-event reconciliation window.
      // A bucket keeping raw events forever keeps their derived visits too.
      const visitDays = raw === null ? null : Math.max(raw, UNIQUE_DAYS);
      if (visitDays !== null) {
        const visitCutoff = floorTo(now, DAY) - (visitDays - 1) * DAY;
        const expiredVisits = this.sql
          .exec<{ visitor_key: string }>(`SELECT visitor_key FROM visit_state WHERE day < ? LIMIT ?`, visitCutoff, limit)
          .toArray();
        if (expiredVisits.length) {
          for (const row of expiredVisits) this.deleteVisitKey(row.visitor_key);
          // Keys before the cutoff are gone even when a later setting would have kept them.
          if (visitCutoff > Number(this.getMeta("visits_purged") ?? 0)) this.setMeta("visits_purged", String(visitCutoff));
        }
        if (expiredVisits.length === limit) more = true;
        const firstVisitDay = oldest("visit_state", "day");
        if (firstVisitDay !== null) soonest(firstVisitDay + visitDays * DAY);
      }
      // Expired idempotency keys are forgotten, in bounded batches, once their window ends.
      const expiredKeys = Number(
        this.sql
          .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM idempotency_keys WHERE expires_at <= ? LIMIT ?)`, now, limit)
          .toArray()[0]?.n ?? 0,
      );
      if (expiredKeys > 0) {
        this.sql.exec(
          `DELETE FROM idempotency_keys WHERE (generation, key) IN (
             SELECT generation, key FROM idempotency_keys WHERE expires_at <= ? LIMIT ?
           )`,
          now,
          limit,
        );
      }
      if (expiredKeys === limit) more = true;
      const firstKeyExpiry = oldest("idempotency_keys", "expires_at");
      if (firstKeyExpiry !== null) soonest(firstKeyExpiry);
    });
    return { more, nextExpiry };
  }

  hasActiveState(): boolean {
    return this.sql.exec("SELECT 1 AS x FROM active_events LIMIT 1").toArray().length > 0 ||
      this.sql.exec("SELECT 1 AS x FROM active_aliases LIMIT 1").toArray().length > 0;
  }

  hasRawEvents(): boolean {
    return this.sql.exec(`SELECT 1 AS x FROM events LIMIT 1`).toArray().length > 0;
  }
}
