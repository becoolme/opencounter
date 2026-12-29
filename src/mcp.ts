/**
 * A Model Context Protocol server at `/mcp`: stateless JSON-RPC over HTTP POST (the streamable
 * HTTP transport, answering with plain JSON). It takes a key, `ocr_…` for a bucket, `ocp_…` for a
 * project or `ocg_…` for everything, or an OAuth token standing for one, and every tool goes
 * through the REST endpoints as that key, so it gets exactly the access, checks and errors they
 * have. A read key gets the read tools; a manage key also adds and edits stats, marks, buckets,
 * projects and retention. No tool deletes a bucket or project, rotates an ingest key or touches keys.
 */

import type { KeyPrincipal } from "./authz";
import {
  aggregateSeriesPoints,
  alignValuePairs,
  compareStatMetric,
  deviation,
  meanAbsoluteDeviation,
  median,
  medianAbsoluteDeviation,
  metricValue,
  pearsonCorrelation,
  type SeriesWindowAggregate,
} from "./merge";
import { overlappingMarks } from "./marks";
import { CHART_HTML, CHART_URI, MCP_APP_MIME } from "./mcp-app";
import { MAX_PROJECT_BUCKETS } from "./projects";
import { INTERVALS, type Interval, type SeriesPoint } from "./store";
import {
  QUEUE_COUNTER_METRICS,
  QUEUE_LOOKBACK_DEFAULT,
  forecastQueue,
  parseQueueLookback,
  queueInterval,
  queueSeriesNeedsActivityLookback,
  type QueueCounterMetric,
  type QueueSeries,
} from "./queue";
import { defaultStatDirection, parseWhere, STAT_COMPARISONS, STAT_DIRECTIONS, STAT_METRICS, type StatDirection, type StatMetric } from "./stats";
import { NAME_RE as EVENT_NAME_RE } from "./validate";

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/** Calls `/v1/<path>` as the session's key and returns the status and JSON body. */
export type McpCall = (method: string, path: string, query?: Record<string, string>, body?: unknown) => Promise<{ status: number; body: any }>;

/** The access level an MCP key carries; kept as the former exported name. */
export type McpAccess = KeyPrincipal["access"];

/** What the session's key reaches: one bucket, one project and its buckets, or every bucket its tenancy reaches. */
export type McpScope = KeyPrincipal;

/**
 * Where a tool acts: `any` a bucket or a project (the key's own when it has one), `bucket` or
 * `project` only that kind, `none` nowhere in particular (it names its own paths).
 */
type Target = "any" | "bucket" | "project" | "none";

interface Ctx {
  scope: McpScope;
  call: McpCall;
  /** The resolved target as a path, such as `buckets/web` or `projects/shop`. */
  at: string;
}

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Whether MCP Apps clients show the result as a chart. */
  chart?: boolean;
  target?: Target;
  /** Only for manage keys. */
  manage?: boolean;
  /** Changes or removes something that cannot simply be added back. */
  destructive?: boolean;
  /** Only for these scopes. */
  scopes?: McpScope["kind"][];
  /** Takes `global: true` for all-scope keys, acting on `/v1/settings` instead of a target. */
  global?: boolean;
  /** A short human-readable summary as the text content instead of the result JSON. */
  text?: (result: any) => string;
  run(args: Record<string, unknown>, ctx: Ctx): Promise<unknown>;
}

const RANGE = {
  type: "string",
  description: "How far back from now: a number and m, h or d, such as 30m, 24h, 7d or 90d (at most 400d).",
  pattern: "^\\d{1,4}[mhd]$",
};
const NAME = { type: "string", description: "Event name, such as export_run." };
const LIMIT = (max: number) => ({ type: "integer", minimum: 1, maximum: max });
const WHERE = {
  type: "object",
  description:
    'Keep only events whose properties have these exact values, such as {"plan": "pro", "country": "DE"}; null matches events without that property. Up to 3 entries. Use it to drill in: split by one property, then pass a value back here and split by another.',
  additionalProperties: { type: ["string", "number", "boolean", "null"] },
  maxProperties: 3,
};

class ToolError extends Error {}

function str(args: Record<string, unknown>, key: string, fallback?: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v !== "string") throw new ToolError(`${key} must be a string`);
  return v;
}

/** The where filter as the endpoints take it: a JSON object, or nothing when empty. */
function where(args: Record<string, unknown>): string | undefined {
  const v = args.where;
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) throw new ToolError("where must be an object of property values");
  return Object.keys(v).length ? JSON.stringify(v) : undefined;
}

function int(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v)) throw new ToolError(`${key} must be an integer`);
  return String(v);
}

/** A list of strings as the endpoints take it: comma-separated, or nothing when empty. */
function list(args: Record<string, unknown>, key: string, max: number): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string") || v.length > max) throw new ToolError(`${key} must be a list of at most ${max} strings`);
  return v.length ? (v as string[]).join(",") : undefined;
}

/** Drops parameters that were left out. */
function params(p: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(p).filter((e): e is [string, string] => e[1] !== undefined));
}

async function send(ctx: Ctx, method: string, path: string, query?: Record<string, string>, body?: unknown) {
  const res = await ctx.call(method, path, query, body);
  if (res.status >= 400) throw new ToolError(res.body?.error?.message ?? `Request failed with status ${res.status}`);
  return res.body;
}

/** Reads one endpoint of the tool's target, such as `names` or `series`. */
const ok = (ctx: Ctx, endpoint: string, p: Record<string, string>) => send(ctx, "GET", `${ctx.at}/${endpoint}`, p);

const NAME_RE = /^[a-z0-9-]{1,63}$/;
const ID_RE = /^[a-z0-9_]{1,64}$/;

/** A bucket or project name, checked before it goes into a path. */
function slug(args: Record<string, unknown>, key: string): string | undefined {
  const v = str(args, key);
  if (v !== undefined && !NAME_RE.test(v)) throw new ToolError(`${key} must be 1-63 lowercase letters, digits or dashes`);
  return v;
}

function id(args: Record<string, unknown>, key = "id"): string {
  const v = str(args, key);
  if (!v || !ID_RE.test(v)) throw new ToolError(`${key} is required, such as st_1a2b3c4d`);
  return v;
}

/** A required or optional event name from tool arguments. */
function eventName(args: Record<string, unknown>, key: string, required: boolean): string | undefined {
  const v = str(args, key);
  if (!v) {
    if (required) throw new ToolError(`${key} is required`);
    return undefined;
  }
  if (!EVENT_NAME_RE.test(v)) throw new ToolError(`${key} must be a valid event name`);
  return v;
}

function counterMetric(args: Record<string, unknown>, key: string): QueueCounterMetric {
  const v = str(args, key, "total")!;
  if (!(QUEUE_COUNTER_METRICS as readonly string[]).includes(v)) throw new ToolError(`${key} must be "total" or "valueSum"`);
  return v as QueueCounterMetric;
}

/** The path a tool acts on, from its `bucket` / `project` arguments and what the key reaches. */
function resolve(args: Record<string, unknown>, scope: McpScope, target: Exclude<Target, "none">): string {
  const bucket = slug(args, "bucket");
  const project = slug(args, "project");
  if (bucket && project) throw new ToolError("Pass bucket or project, not both");
  if (scope.kind === "bucket") {
    if (project || (bucket && bucket !== scope.name)) throw new ToolError(`This key covers bucket "${scope.name}" only`);
    if (target === "project") throw new ToolError("This key covers a bucket, not a project");
    return `buckets/${scope.name}`;
  }
  if (scope.kind === "project") {
    if (project && project !== scope.name) throw new ToolError(`This key covers project "${scope.name}" only`);
    if (bucket) {
      if (target === "project") throw new ToolError("This acts on the project; leave bucket out");
      return `buckets/${bucket}`;
    }
    if (target === "bucket") throw new ToolError(`Pass bucket, one of: ${scope.buckets.join(", ")}`);
    return `projects/${scope.name}`;
  }
  if (bucket) {
    if (target === "project") throw new ToolError("Pass project, not bucket");
    return `buckets/${bucket}`;
  }
  if (project) {
    if (target === "bucket") throw new ToolError("Pass bucket, not project");
    return `projects/${project}`;
  }
  throw new ToolError(
    `Pass ${target === "any" ? "bucket or project" : target}: ${
      scope.kind === "multi" ? `this key covers ${reachOf(scope)}` : "this key covers every bucket and project (list_buckets and list_projects name them)"
    }`,
  );
}

function reachOf(scope: Extract<McpScope, { kind: "multi" }>): string {
  const parts: string[] = [];
  if (scope.projects.length) parts.push(`projects ${scope.projects.join(", ")}`);
  if (scope.buckets.length) parts.push(`buckets ${scope.buckets.join(", ")}`);
  return parts.join("; ");
}

/** The target arguments a tool takes under a scope, merged into its schema. */
function targetSchema(tool: Tool, scope: McpScope): { properties: Record<string, unknown>; required: string[] } {
  const target = tool.target ?? "any";
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  if (target === "none" || scope.kind === "bucket") return { properties, required };
  if (scope.kind === "project") {
    if (target === "any" || target === "bucket") {
      properties.bucket = {
        type: "string",
        enum: scope.buckets,
        description: target === "bucket" ? "The project's bucket to act on." : "One of the project's buckets, instead of the whole project.",
      };
      if (target === "bucket") required.push("bucket");
    }
  } else {
    const multi = scope.kind === "multi";
    if (target !== "project") properties.bucket = { type: "string", description: "The bucket to act on.", ...(multi && scope.buckets.length ? { enum: scope.buckets } : {}) };
    if (target !== "bucket" && !(multi && !scope.projects.length)) {
      properties.project = { type: "string", description: "The project to act on.", ...(multi ? { enum: scope.projects } : {}) };
    }
    if (target !== "any") required.push(target);
    if (tool.global && !multi) properties.global = { type: "boolean", description: "Act on the global setting every bucket and project inherits, instead of one bucket or project." };
  }
  return { properties, required };
}

function offered(tool: Tool, scope: McpScope): boolean {
  if (tool.manage && scope.access !== "manage") return false;
  if (tool.scopes && !tool.scopes.includes(scope.kind)) return false;
  if (tool.target === "project" && scope.kind === "multi" && !scope.projects.length) return false;
  return !(tool.target === "project" && scope.kind === "bucket");
}

function delta(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : Math.round((a - b) * 1e6) / 1e6;
}

function change(a: number, b: number): number | null {
  return b === 0 ? null : Math.round(((a - b) / b) * 1e4) / 1e4;
}

const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const DAY_MS = 86_400_000;
const MAX_SERIES_POINTS = 2000;
const MAX_CORRELATION_SERIES = 5;
const MAX_GAP_RANGES = 100;
const MAX_ANOMALY_POINTS = 100;
/** How far before its window detect_anomalies looks, in days, for earlier activity of a quiet event. */
const ACTIVITY_LOOKBACK_DAYS = 400;
/** Scales the mean absolute deviation to a standard deviation under normality, as 1/0.6745 does the MAD. */
const MEAN_AD_FACTOR = 1.253314;
const INTERVAL_NAMES = Object.keys(INTERVALS) as Interval[];

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function finiteNumber(args: Record<string, unknown>, key: string, fallback?: number): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ToolError(`${key} must be a finite number`);
  return v;
}

function integerNumber(args: Record<string, unknown>, key: string, fallback: number): number {
  const v = finiteNumber(args, key, fallback)!;
  if (!Number.isInteger(v)) throw new ToolError(`${key} must be an integer`);
  return v;
}

function booleanArg(args: Record<string, unknown>, key: string): boolean {
  const v = args[key] ?? false;
  if (typeof v !== "boolean") throw new ToolError(`${key} must be true or false`);
  return v;
}

/** Parses the compact duration syntax the public API uses, with an explicit per-tool upper bound. */
function durationMs(raw: string, maxMs: number, allowZero = false): number | null {
  const m = /^(\d{1,4})([mhd])$/.exec(raw);
  if (!m) return null;
  const ms = Number(m[1]) * UNITS[m[2]!]!;
  if ((!allowZero && ms <= 0) || ms > maxMs) return null;
  return ms;
}

function durationArg(args: Record<string, unknown>, key: string, fallback: string, maxMs: number, allowZero = false): { raw: string; ms: number } {
  const raw = str(args, key, fallback)!;
  const ms = durationMs(raw, maxMs, allowZero);
  if (ms === null) throw new ToolError(`${key} must look like 30m, 1h or 7d${allowZero ? "" : " and be longer than zero"} (at most ${Math.round(maxMs / DAY_MS)}d)`);
  return { raw, ms };
}

function intervalArg(args: Record<string, unknown>, key: string, fallback: Interval): Interval {
  const raw = str(args, key, fallback)!;
  if (!(INTERVAL_NAMES as string[]).includes(raw)) throw new ToolError(`${key} must be one of ${INTERVAL_NAMES.join(", ")}`);
  return raw as Interval;
}

function metricArg(args: Record<string, unknown>, key = "metric"): StatMetric {
  const raw = str(args, key, "total")!;
  if (!(STAT_METRICS as readonly string[]).includes(raw)) throw new ToolError(`${key} must be one of ${STAT_METRICS.join(", ")}`);
  return raw as StatMetric;
}

function directionArg(args: Record<string, unknown>, metric: StatMetric): StatDirection {
  const raw = str(args, "direction");
  if (raw === undefined) return defaultStatDirection(metric, "all");
  if (!(STAT_DIRECTIONS as readonly string[]).includes(raw)) throw new ToolError(`direction must be one of ${STAT_DIRECTIONS.join(", ")}`);
  return raw as StatDirection;
}

function checkPointBudget(spanMs: number, interval: Interval, what: string) {
  if (spanMs / INTERVALS[interval] > MAX_SERIES_POINTS) {
    throw new ToolError(`${what} would need more than ${MAX_SERIES_POINTS} ${interval} points; narrow it or use a larger interval`);
  }
}

/** The finest stored interval that keeps a deployment's two windows plus slot margins in budget. */
function automaticDeploymentInterval(windowMs: number, warmupMs: number): Interval {
  for (const interval of INTERVAL_NAMES) {
    const span = 2 * windowMs + warmupMs + 4 * INTERVALS[interval];
    if (span / INTERVALS[interval] <= MAX_SERIES_POINTS) return interval;
  }
  return "1d";
}

function metricUnit(metric: StatMetric, series?: { summary?: { timing?: { unit?: string | null } | null } }): string {
  if (metric === "ok" || metric === "fail") return "events";
  if (metric === "total") return "total";
  if (metric === "successRate") return "ratio";
  if (metric === "lastValue") return "gauge-reading";
  return series?.summary?.timing?.unit ?? "event-value";
}

function actualInterval(body: any, fallback: Interval): Interval {
  return typeof body?.interval === "string" && (INTERVAL_NAMES as string[]).includes(body.interval) ? (body.interval as Interval) : fallback;
}

/** The time from which aggregate counts are complete; null means no counts were removed. */
function countsFromMs(body: any): number | null {
  const at = typeof body?.countsFrom === "string" ? Date.parse(body.countsFrom) : NaN;
  return Number.isFinite(at) ? at : null;
}

function coverageComplete(start: string, countsFrom: number | null): boolean {
  if (countsFrom === null) return true;
  const at = Date.parse(start);
  return !Number.isFinite(at) || at >= countsFrom;
}

function edgePartial(start: string, from: number, to: number, size: number): boolean {
  const at = Date.parse(start);
  return Number.isFinite(at) && (at < from || at + size > to);
}

/** The whole stored slots a half-open wall-clock range touches. */
function alignedLattice(from: number, to: number, size: number): { from: number; to: number } {
  return { from: Math.floor(from / size) * size, to: (Math.floor((to - 1) / size) + 1) * size };
}

function seriesPoints(body: any): SeriesPoint[] {
  return Array.isArray(body?.points) ? (body.points as SeriesPoint[]) : [];
}

/** Whether the event was recorded in the slot at all, whatever the metric. */
function activePoint(point: SeriesPoint): boolean {
  return Boolean(point.total || point.ok || point.fail || point.valueCount);
}

/** The rows worth returning within the cap: anomalies first, then unavailable slots, then normal ones, newest first. */
function selectAnomalyRows(rows: any[], includeNormal: boolean) {
  const eligible = includeNormal ? rows : rows.filter((row) => row.status !== "normal");
  const newest = [...eligible].reverse();
  const chosen = new Set(
    ["anomaly", "unavailable", "normal"].flatMap((status) => newest.filter((row) => row.status === status)).slice(0, MAX_ANOMALY_POINTS),
  );
  const omitted = (status: string) => rows.filter((row) => row.status === status && !chosen.has(row)).length;
  return {
    points: rows.filter((row) => chosen.has(row)),
    truncated: eligible.length > chosen.size,
    omitted: { anomalies: omitted("anomaly"), unavailable: omitted("unavailable"), normal: omitted("normal") },
  };
}

async function detectAnomalies(args: Record<string, unknown>, ctx: Ctx) {
  const name = eventName(args, "name", true)!;
  const metric = metricArg(args);
  const range = durationArg(args, "range", "24h", 7 * DAY_MS);
  const history = durationArg(args, "history", "7d", 30 * DAY_MS);
  const interval = intervalArg(args, "interval", "1h");
  const minHistory = integerNumber(args, "minHistory", 3);
  if (minHistory < 2 || minHistory > 30) throw new ToolError("minHistory must be an integer from 2 to 30");
  const zThreshold = finiteNumber(args, "zThreshold", 3.5)!;
  if (zThreshold < 1 || zThreshold > 20) throw new ToolError("zThreshold must be from 1 to 20");
  const minAbsoluteChange = finiteNumber(args, "minAbsoluteChange", 0)!;
  if (minAbsoluteChange < 0) throw new ToolError("minAbsoluteChange must be zero or positive");
  const includeNormal = booleanArg(args, "includeNormal");
  checkPointBudget(range.ms + history.ms, interval, "range plus history");

  const now = Date.now();
  const currentTo = now;
  const currentFrom = now - range.ms;
  const historyFrom = currentFrom - history.ms;
  const body = await ok(
    ctx,
    "series",
    params({ name, from: iso(historyFrom), to: iso(currentTo), interval }),
  );
  const resolvedInterval = actualInterval(body, interval);
  const size = INTERVALS[resolvedInterval];
  const points = seriesPoints(body);
  const countsFrom = countsFromMs(body);
  const byStart = new Map<number, SeriesPoint>();
  for (const point of points) {
    const at = Date.parse(point.start);
    if (Number.isFinite(at)) byStart.set(at, point);
  }

  // The series fills slots from before an event existed with zeros. They are evidence only when the
  // event was already active earlier, so a quiet start of the window costs one more daily read.
  const firstActive = points.find(activePoint);
  const firstActiveAt = firstActive ? Date.parse(firstActive.start) : Infinity;
  let activeBeforeWindow: boolean | null = null;
  if (points.some((point) => coverageComplete(point.start, countsFrom) && Date.parse(point.start) < firstActiveAt)) {
    // Whole days only: the day the window starts in can hold activity from inside the window.
    const before = Math.floor(historyFrom / DAY_MS) * DAY_MS;
    const earlier = await ok(
      ctx,
      "series",
      params({ name, from: iso(before - ACTIVITY_LOOKBACK_DAYS * DAY_MS), to: iso(before), interval: "1d" }),
    );
    activeBeforeWindow = seriesPoints(earlier).some(activePoint);
  }
  const evidenceFrom = activeBeforeWindow === false ? firstActiveAt : -Infinity;
  const noActivity = evidenceFrom === Infinity;

  const firstStart = Math.ceil(currentFrom / size) * size;
  const edgePartialSlots = Math.floor(currentFrom / size) * size < firstStart ? 1 : 0;
  let partialCurrentSlots = 0;
  for (let at = firstStart; at < currentTo; at += size) if (at + size > currentTo) partialCurrentSlots++;

  const rows: any[] = [];
  let anomalyCount = 0;
  let evaluated = 0;
  let unavailable = 0;
  let missingCurrentSamples = 0;
  let insufficientHistory = 0;
  let lastCompleteEnd: number | null = null;
  for (let start = firstStart; start + size <= currentTo; start += size) {
    const end = start + size;
    lastCompleteEnd = end;
    const point = byStart.get(start);
    const currentCovered = point !== undefined && coverageComplete(point.start, countsFrom);
    const beforeActivity = currentCovered && start < evidenceFrom;
    const value = point && currentCovered && !beforeActivity ? metricValue(point, metric) : null;
    const historical: number[] = [];
    let expectedSamples = 0;
    let missingSamples = 0;
    for (let at = start - DAY_MS; at >= historyFrom; at -= DAY_MS) {
      expectedSamples++;
      const hp = byStart.get(at);
      const hv = hp && at >= evidenceFrom && coverageComplete(hp.start, countsFrom) ? metricValue(hp, metric) : null;
      if (hv === null) missingSamples++;
      else historical.push(hv);
    }
    const center = historical.length ? median(historical) : null;
    const mad = center !== null ? medianAbsoluteDeviation(historical, center) : null;
    const meanDeviation = center !== null ? meanAbsoluteDeviation(historical, center) : null;
    // Most samples agreeing makes the MAD zero while the others still vary; only then is the mean deviation the scale.
    const scale = meanDeviation === null ? null : mad ? "median-absolute-deviation" : meanDeviation ? "mean-absolute-deviation" : "none";
    const baseline = {
      median: center === null ? null : round6(center),
      mad: mad === null ? null : round6(mad),
      meanAbsoluteDeviation: meanDeviation === null ? null : round6(meanDeviation),
      scale,
      samples: historical.length,
      expectedSamples,
      missingSamples,
      zeroVariance: meanDeviation === 0,
    };
    const baseRow = { start: iso(start), end: iso(end), value, baseline };
    if (value === null) {
      unavailable++;
      missingCurrentSamples++;
      rows.push({
        ...baseRow,
        status: "unavailable",
        reason: point ? (currentCovered ? (beforeActivity ? "before_first_activity" : "missing_current_value") : "incomplete_current_coverage") : "missing_current_point",
        direction: null,
        delta: null,
        score: null,
        explanation: point
          ? currentCovered
            ? beforeActivity
              ? "No activity of this event is known up to this completed slot, so its zero is not evidence."
              : "This completed slot has no value for the selected metric; it is left out rather than treated as zero."
            : "Aggregate coverage does not reach this completed slot, so its stored zero or partial value is not evidence."
          : "This completed slot is absent from the aligned series; it is left out rather than treated as zero.",
      });
      continue;
    }
    if (historical.length < minHistory) {
      unavailable++;
      insufficientHistory++;
      rows.push({
        ...baseRow,
        status: "unavailable",
        reason: "insufficient_history",
        direction: null,
        delta: null,
        score: null,
        explanation: `Only ${historical.length} usable matched historical samples are available (${missingSamples} missing); at least ${minHistory} are required.`,
      });
      continue;
    }
    const deltaValue = deviation(value, center!);
    const robustScore =
      scale === "none" ? null : scale === "median-absolute-deviation" ? (0.6745 * deltaValue) / mad! : deltaValue / (MEAN_AD_FACTOR * meanDeviation!);
    const meetsAbsoluteChange = Math.abs(deltaValue) >= minAbsoluteChange;
    const anomalous = meetsAbsoluteChange && (robustScore === null ? deltaValue !== 0 : Math.abs(robustScore) >= zThreshold);
    const direction = deltaValue === 0 ? null : deltaValue < 0 ? "decrease" : "increase";
    if (anomalous) anomalyCount++;
    evaluated++;
    const scaleExplanation =
      scale === "none"
        ? " All matched samples are equal, so no finite z-score exists; any nonzero change meeting the absolute threshold is flagged."
        : scale === "mean-absolute-deviation"
          ? " The MAD is zero although the matched samples vary, so the score uses their mean absolute deviation."
          : "";
    rows.push({
      ...baseRow,
      status: anomalous ? "anomaly" : "normal",
      reason: null,
      direction,
      delta: round6(deltaValue),
      score: robustScore === null ? null : round6(robustScore),
      explanation: anomalous
        ? `The value moved ${direction === "decrease" ? "down" : "up"} by ${round6(deltaValue)} from the matched median ${round6(center!)}.${scaleExplanation}`
        : robustScore === null
          ? `The value matches or remains within the absolute threshold of a constant matched baseline.${scaleExplanation}`
          : Math.abs(robustScore) >= zThreshold
            ? `The change from the matched median is below minAbsoluteChange.${scaleExplanation}`
            : `The value is within ${zThreshold} robust z-scores of the matched median.${scaleExplanation}`,
    });
  }

  // Without any recorded activity every row would say the same, so the status alone does.
  const selected = selectAnomalyRows(rows, includeNormal);
  const unit = metricUnit(metric, body);
  return {
    status: evaluated ? "ok" : "unavailable",
    unavailableReason: evaluated ? null : noActivity ? "no_recorded_activity" : rows.length ? "insufficient_or_missing_evidence" : "no_completed_slots",
    name,
    metric,
    unit,
    type: body.type ?? "counter",
    method: {
      baseline: "median",
      scale: "median-absolute-deviation",
      matching: "same UTC time of day in the preceding history window",
      robustZScore: "0.6745 * (value - median) / MAD",
      fallbackScale: "mean-absolute-deviation",
      fallbackZScore: `(value - median) / (${MEAN_AD_FACTOR} * mean absolute deviation), when MAD is 0 but the samples vary`,
      minHistory,
      zThreshold,
      minAbsoluteChange,
      zeroVariance: "when all matched samples are equal the score is null; a nonzero change meeting minAbsoluteChange is anomalous",
    },
    activity: {
      firstActiveSlot: firstActive?.start ?? null,
      activeBeforeWindow,
      lookback: `${ACTIVITY_LOOKBACK_DAYS}d`,
      note: "Null activeBeforeWindow means the check was not needed. When it is false, slots before firstActiveSlot are missing samples, not zeros.",
    },
    window: {
      requested: { from: iso(currentFrom), to: iso(currentTo), range: range.raw, history: history.raw },
      analyzed: { from: rows.length ? iso(firstStart) : null, to: lastCompleteEnd === null ? null : iso(lastCompleteEnd) },
      interval: resolvedInterval,
      requestedInterval: interval,
      resolution: body.resolution ?? null,
      countsFrom: body.countsFrom ?? null,
    },
    limits: {
      maxRange: "7d",
      maxHistory: "30d",
      maxPoints: MAX_SERIES_POINTS,
      minHistory: { min: 2, max: 30 },
      zThreshold: { min: 1, max: 20 },
      minAbsoluteChange: { min: 0 },
      maxReturnedPoints: MAX_ANOMALY_POINTS,
      ordering: "points ascending by start; beyond maxReturnedPoints anomalies are kept before unavailable and normal slots, newest first",
    },
    summary: {
      completedSlots: rows.length,
      evaluated,
      anomalies: anomalyCount,
      normal: evaluated - anomalyCount,
      unavailable,
      missingCurrentSamples,
      insufficientHistory,
      partialCurrentSlots,
      rangeEdgeSlots: edgePartialSlots,
      matchedHistorySamples: rows.reduce((sum, row) => sum + (row.baseline?.samples ?? 0), 0),
      missingHistorySamples: rows.reduce((sum, row) => sum + (row.baseline?.missingSamples ?? 0), 0),
    },
    includeNormal,
    truncated: !noActivity && selected.truncated,
    omitted: noActivity ? { anomalies: 0, unavailable, normal: 0 } : selected.omitted,
    points: noActivity ? [] : selected.points,
  };
}

type CorrelationStatus = "all" | "ok" | "fail" | "none";

interface CorrelationSpec {
  name: string;
  metric: StatMetric;
  where: Record<string, unknown>;
  status: CorrelationStatus;
}

interface AlignedCorrelationSeries {
  points: { start: string; value: number | null }[];
  type: string;
  unit: string;
  interval: Interval;
  resolution: string | null;
  countsFrom: string | null;
  source: "rollup" | "raw" | "mixed";
  limitedFrom: string | null;
}

function correlationSpecs(args: Record<string, unknown>): CorrelationSpec[] {
  const raw = args.series;
  if (!Array.isArray(raw)) throw new ToolError("series must be a list of 2 to 5 explicitly selected series");
  if (raw.length < 2 || raw.length > MAX_CORRELATION_SERIES) throw new ToolError(`series must contain from 2 to ${MAX_CORRELATION_SERIES} entries`);
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new ToolError(`series[${index}] must be an object`);
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name : "";
    if (!EVENT_NAME_RE.test(name)) throw new ToolError(`series[${index}].name must be a valid event name`);
    const metric = obj.metric === undefined ? "total" : obj.metric;
    if (typeof metric !== "string" || !(STAT_METRICS as readonly string[]).includes(metric)) {
      throw new ToolError(`series[${index}].metric must be one of ${STAT_METRICS.join(", ")}`);
    }
    const parsedWhere = parseWhere(obj.where, `series[${index}].where`);
    if (typeof parsedWhere === "string") throw new ToolError(parsedWhere);
    const status = obj.status === undefined ? "all" : obj.status;
    if (!["all", "ok", "fail", "none"].includes(status as string)) throw new ToolError(`series[${index}].status must be "all", "ok", "fail" or "none"`);
    return {
      name,
      metric: metric as StatMetric,
      where: Object.fromEntries(parsedWhere.map((w) => [w.key, w.value])),
      status: status as CorrelationStatus,
    };
  });
}

/** Reads the explicitly selected series through the aligned chart contract when any selection is filtered. */
async function filteredCorrelationSeries(specs: CorrelationSpec[], ctx: Ctx, from: number, to: number, interval: Interval): Promise<AlignedCorrelationSeries[]> {
  if (!ctx.at.startsWith("buckets/")) {
    throw new ToolError("Property- or outcome-filtered correlation series read one bucket; pass one of the project's buckets as bucket");
  }
  const body = await send(
    ctx,
    "POST",
    `${ctx.at}/charts/data`,
    params({ from: iso(from), to: iso(to), interval }),
    {
      charts: [
        {
          title: "MCP metric correlations",
          kind: "line",
          series: specs.map((spec) => ({
            name: spec.name,
            metric: spec.metric,
            where: spec.where,
            status: spec.status,
            label: null,
            color: null,
            axis: "left",
            groupBy: null,
            topN: 3,
          })),
        },
      ],
    },
  );
  const data = body?.charts?.[0]?.data;
  if (data?.error?.message) throw new ToolError(String(data.error.message));
  const rows = data?.series;
  if (!Array.isArray(rows) || rows.length < specs.length) throw new ToolError("The aligned series endpoint did not return every selected series");
  return specs.map((spec, index) => {
    const row = rows[index]!;
    const countsCoverage = countsFromMs(body?.charts?.[0]?.data);
    const rawBacked = row.source === "raw";
    const rawLimitedFrom = typeof row.limitedFrom === "string" ? Date.parse(row.limitedFrom) : NaN;
    return {
      points: (Array.isArray(row.points) ? row.points : []).map((p: any) => ({
        start: String(p.start),
        value: typeof p.value === "number" ? p.value : null,
        // Raw-backed filtered series are constrained by raw retention, not the rollup horizon.
        // Rollup coverage only constrains series actually read from rollups.
        complete: rawBacked
          ? !Number.isFinite(rawLimitedFrom) || coverageComplete(String(p.start), rawLimitedFrom)
          : coverageComplete(String(p.start), countsCoverage),
      })),
      type: row.type ?? "counter",
      unit: metricUnit(spec.metric, row.type === "timing" ? { summary: { timing: { unit: "ms" } } } : undefined),
      interval: actualInterval(body?.charts?.[0]?.data, interval),
      resolution: body?.charts?.[0]?.data?.resolution ?? null,
      countsFrom: body?.charts?.[0]?.data?.countsFrom ?? null,
      source: row.source === "raw" ? "raw" : row.source === "mixed" ? "mixed" : "rollup",
      limitedFrom: row.limitedFrom ?? null,
    };
  });
}

async function metricCorrelations(args: Record<string, unknown>, ctx: Ctx) {
  const specs = correlationSpecs(args);
  const range = durationArg(args, "range", "24h", 30 * DAY_MS);
  const interval = intervalArg(args, "interval", "1h");
  const minPairs = integerNumber(args, "minPairs", 3);
  if (minPairs < 3 || minPairs > 500) throw new ToolError("minPairs must be an integer from 3 to 500");
  checkPointBudget(range.ms, interval, "range");

  const now = Date.now();
  const from = now - range.ms;
  const to = now;
  const filtered = specs.some((spec) => Object.keys(spec.where).length > 0 || spec.status !== "all");
  let aligned: AlignedCorrelationSeries[];
  if (filtered) {
    aligned = await filteredCorrelationSeries(specs, ctx, from, to, interval);
  } else {
    const names = [...new Set(specs.map((s) => s.name))];
    const results = await Promise.all(
      names.map(async (seriesName) => [seriesName, await ok(ctx, "series", params({ name: seriesName, from: iso(from), to: iso(to), interval }))] as const),
    );
    const byName = new Map(results);
    aligned = specs.map((spec) => {
      const body = byName.get(spec.name) as any;
      return {
        points: seriesPoints(body).map((point) => ({
          start: point.start,
          value: metricValue(point, spec.metric),
          complete: coverageComplete(point.start, countsFromMs(body)),
        })),
        type: body?.type ?? "counter",
        unit: metricUnit(spec.metric, body),
        interval: actualInterval(body, interval),
        resolution: body?.resolution ?? null,
        countsFrom: body?.countsFrom ?? null,
        source: "rollup" as const,
        limitedFrom: null,
      };
    });
  }
  const intervals = new Set(aligned.map((series) => series.interval));
  const resolutions = new Set(aligned.map((series) => series.resolution));
  const shared = intervals.size === 1 && resolutions.size === 1;
  const sharedInterval = shared ? [...intervals][0]! : interval;
  const seriesInfo = specs.map((spec, index) => ({
    ...spec,
    type: aligned[index]?.type ?? "counter",
    unit: aligned[index]?.unit ?? metricUnit(spec.metric),
    interval: aligned[index]?.interval ?? interval,
    resolution: aligned[index]?.resolution ?? null,
    countsFrom: aligned[index]?.countsFrom ?? null,
    source: aligned[index]?.source ?? "rollup",
    limitedFrom: aligned[index]?.limitedFrom ?? null,
  }));
  const limits = {
    maxSeries: MAX_CORRELATION_SERIES,
    maxRange: "30d",
    maxPoints: MAX_SERIES_POINTS,
    maxGapRanges: MAX_GAP_RANGES,
    minPairs: { min: 3, max: 500 },
    ordering: "series in input order; pairs in nested input-position order; gaps ascending by start",
  };
  if (!shared) {
    return {
      status: "unavailable",
      unavailableReason: "resolution_mismatch",
      method: { name: "pearson", coefficientUnit: "unitless", minPairs },
      series: seriesInfo,
      window: { from: iso(from), to: iso(to), range: range.raw, requestedInterval: interval },
      correlations: [],
      causation: "not-established",
      caveats: ["Correlation is not causation; use coefficients as evidence to investigate, not proof of cause."],
      limits,
    };
  }

  const size = INTERVALS[sharedInterval];
  const correlations: any[] = [];
  for (let leftIndex = 0; leftIndex < specs.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < specs.length; rightIndex++) {
      const left = specs[leftIndex]!;
      const right = specs[rightIndex]!;
      const withPartial = (points: AlignedCorrelationSeries["points"]) => points.map((point) => ({ ...point, partial: edgePartial(point.start, from, to, size) }));
      const alignment = alignValuePairs(withPartial(aligned[leftIndex]!.points), withPartial(aligned[rightIndex]!.points), from, to, size);
      const pearson = pearsonCorrelation(alignment.pairs);
      let status = "ok";
      let unavailableReason: string | null = null;
      let coefficient: number | null = null;
      if (alignment.pairs.length < minPairs) {
        status = "unavailable";
        unavailableReason = "too_few_pairs";
      } else if (pearson.leftConstant || pearson.rightConstant) {
        status = "unavailable";
        unavailableReason = "constant_input";
      } else {
        coefficient = round6(pearson.coefficient!);
      }
      correlations.push({
        left: { index: leftIndex, ...left },
        right: { index: rightIndex, ...right },
        status,
        unavailableReason,
        coefficient,
        pairedSampleCount: alignment.pairs.length,
        slotCount: alignment.slotCount,
        partialSlotCount: alignment.partialSlots,
        incompleteCoverageSlotCount: alignment.incompleteCoverageSlots,
        coverage: alignment.slotCount ? round6(alignment.pairs.length / alignment.slotCount) : 0,
        constant: { left: pearson.leftConstant, right: pearson.rightConstant },
        excludedGaps: alignment.gaps.slice(0, MAX_GAP_RANGES),
        excludedGapCount: alignment.gaps.length,
        gapsTruncated: alignment.gaps.length > MAX_GAP_RANGES,
      });
    }
  }
  const anyOk = correlations.some((c) => c.status === "ok");
  const lattice = alignedLattice(from, to, size);
  return {
    status: anyOk ? "ok" : "unavailable",
    unavailableReason: anyOk ? null : "no_pair_has_sufficient_varying_samples",
    method: { name: "pearson", coefficientUnit: "unitless", minPairs },
    series: seriesInfo,
    window: {
      from: iso(from),
      to: iso(to),
      aligned: { from: iso(lattice.from), to: iso(lattice.to) },
      range: range.raw,
      interval: sharedInterval,
      requestedInterval: interval,
      resolution: [...resolutions][0] ?? null,
    },
    units: { coefficient: "unitless", coverage: "ratio" },
    correlations,
    causation: "not-established",
    caveats: ["Correlation is not causation; use coefficients as evidence to investigate, not proof of cause."],
    limits,
  };
}

function windowEvidence(window: { from: number; to: number }, aggregate: SeriesWindowAggregate) {
  return {
    from: iso(window.from),
    to: iso(window.to),
    seconds: (window.to - window.from) / 1000,
    value: aggregate.value,
    samples: aggregate.samples,
    slots: aggregate.slots,
    coverage: round6(aggregate.coverage),
    complete: aggregate.complete,
    counts: aggregate.parts,
  };
}

async function beforeAfterDeploy(args: Record<string, unknown>, ctx: Ctx) {
  const markId = id(args);
  const name = eventName(args, "name", true)!;
  const metric = metricArg(args);
  const direction = directionArg(args, metric);
  const windowArg = durationArg(args, "window", "24h", 30 * DAY_MS);
  const warmup = durationArg(args, "warmup", "0m", 7 * DAY_MS, true);
  const search = durationArg(args, "searchRange", "90d", 400 * DAY_MS);
  const requestedInterval = str(args, "interval");
  if (requestedInterval !== undefined && !(INTERVAL_NAMES as string[]).includes(requestedInterval)) {
    throw new ToolError(`interval must be one of ${INTERVAL_NAMES.join(", ")}`);
  }

  const now = Date.now();
  const marksBody = await ok(ctx, "marks", params({ range: search.raw, limit: "1000" }));
  const marks = Array.isArray(marksBody?.marks) ? (marksBody.marks as any[]) : [];
  const matches = marks.filter((m) => m?.id === markId);
  if (!matches.length) throw new ToolError(`No authorized mark "${markId}" was found in the last ${search.raw}; list_marks names the marks this key can read`);
  if (matches.length > 1) throw new ToolError(`Mark id "${markId}" is ambiguous in this scope`);
  const mark = matches[0]!;
  const at = Date.parse(mark.at);
  if (!Number.isFinite(at)) throw new ToolError("The mark has an invalid time");

  let interval = requestedInterval ? (requestedInterval as Interval) : automaticDeploymentInterval(windowArg.ms, warmup.ms);
  if (requestedInterval) checkPointBudget(2 * windowArg.ms + warmup.ms + 4 * INTERVALS[interval], interval, "both deployment windows");
  const fetchSeries = async (chosen: Interval) => {
    const margin = 2 * INTERVALS[chosen];
    const from = at - windowArg.ms - margin;
    const to = at + warmup.ms + windowArg.ms + margin;
    return ok(ctx, "series", params({ name, from: iso(from), to: iso(to), interval: chosen, include: "submissionCount" }));
  };
  let body = await fetchSeries(interval);
  // Coarser storage can move the mixed mark slot much farther from the mark, which in turn
  // widens the margin the query needs. Iterate the few rollup tiers until the read is stable.
  for (let attempt = 0; attempt < INTERVAL_NAMES.length; attempt++) {
    const actual = actualInterval(body, interval);
    if (actual === interval) break;
    interval = actual;
    body = await fetchSeries(interval);
  }
  const resolvedInterval = actualInterval(body, interval);
  const size = INTERVALS[resolvedInterval];
  const points = seriesPoints(body);
  const countsFrom = countsFromMs(body);

  const slotStart = Math.floor(at / size) * size;
  const onBoundary = at === slotStart;
  // A non-boundary slot mixes what happened before and after the mark. Because rollups cannot
  // split it, that slot is excluded; exact boundaries need no such exclusion.
  const beforeEnd = onBoundary ? at : slotStart;
  const afterBase = onBoundary ? at : slotStart + size;
  const windowSlots = Math.max(1, Math.round(windowArg.ms / size));
  const warmupSlots = warmup.ms === 0 ? 0 : Math.ceil(warmup.ms / size);
  const afterStart = afterBase + warmupSlots * size;
  const fullBefore = { from: beforeEnd - windowSlots * size, to: beforeEnd };
  const fullAfter = { from: afterStart, to: afterStart + windowSlots * size };
  const completedAfterSlots = Math.max(0, Math.min(windowSlots, Math.floor((now - afterStart) / size)));
  const comparedSlots = completedAfterSlots;
  const beforeWindow = comparedSlots ? { from: fullBefore.to - comparedSlots * size, to: fullBefore.to } : null;
  const afterWindow = comparedSlots ? { from: fullAfter.from, to: fullAfter.from + comparedSlots * size } : null;
  const beforeAggregate = beforeWindow ? aggregateSeriesPoints(points, metric, beforeWindow.from, beforeWindow.to, size, countsFrom) : null;
  const afterAggregate = afterWindow ? aggregateSeriesPoints(points, metric, afterWindow.from, afterWindow.to, size, countsFrom) : null;
  const comparison =
    beforeWindow && afterWindow && beforeAggregate && afterAggregate
      ? compareStatMetric({
          mode: "previous",
          metric,
          direction,
          current: afterAggregate.value,
          windows: [{ from: beforeWindow.from, to: beforeWindow.to, value: beforeAggregate.value, complete: beforeAggregate.complete }],
          currentComplete: afterAggregate.complete,
        })
      : null;

  const overlapWindows = [
    ...(beforeWindow ? [{ key: "before", from: beforeWindow.from, to: beforeWindow.to }] : []),
    ...(onBoundary ? [] : [{ key: "boundary", from: slotStart, to: slotStart + size }]),
    ...(afterStart > at ? [{ key: "warmup", from: at, to: afterStart }] : []),
    ...(afterWindow ? [{ key: "after", from: afterWindow.from, to: afterWindow.to }] : []),
  ];
  const overlapping = overlappingMarks(marks, overlapWindows, markId).map((m) => ({
    id: m.id,
    at: m.at,
    title: m.title,
    note: m.note ?? null,
    name: m.name ?? null,
    url: m.url ?? null,
    bucket: m.bucket ?? null,
    project: m.project ?? null,
    windows: m.windows,
  }));
  const wallClockComplete = comparedSlots === windowSlots;
  const evidenceComplete = Boolean(beforeAggregate?.complete && afterAggregate?.complete);
  const caveats: string[] = [];
  if (!wallClockComplete) {
    caveats.push(
      `Only ${comparedSlots} of ${windowSlots} requested after-window slots had completed; the comparison uses the completed slots after the mark and an equal-length portion immediately before it.`,
    );
  }
  if ((beforeAggregate?.slots.missing ?? 0) || (afterAggregate?.slots.missing ?? 0)) {
    caveats.push("Some aligned series slots are missing; incomplete windows are not treated as zero and suppress the comparison baseline.");
  }
  if ((beforeAggregate?.complete && beforeAggregate.value === null) || (afterAggregate?.complete && afterAggregate.value === null)) {
    caveats.push("The selected metric has no value in at least one otherwise complete window; that null is not treated as zero.");
  }
  if (beforeAggregate?.submissionCount === null || afterAggregate?.submissionCount === null) {
    caveats.push("Some stored slots predate submission counting, so the number of accepted submissions is unknown in at least one window and is null rather than understated.");
  }
  if (overlapping.length) caveats.push(`${overlapping.length} other mark${overlapping.length === 1 ? "" : "s"} overlap the evidence windows and may confound the change.`);
  caveats.push("Timing around a deployment does not establish causation; use this as evidence to investigate, not proof of cause.");

  const seconds = windowSlots * size / 1000;
  return {
    status: comparedSlots ? "ok" : "unavailable",
    unavailableReason: comparedSlots ? null : "no_completed_after_slots",
    mark: {
      id: mark.id,
      at: mark.at,
      title: mark.title,
      note: mark.note ?? null,
      name: mark.name ?? null,
      url: mark.url ?? null,
      bucket: mark.bucket ?? null,
      project: mark.project ?? null,
    },
    name,
    metric,
    unit: metricUnit(metric, body),
    direction,
    type: body.type ?? "counter",
    windows: {
      before: {
        requested: { from: iso(at - windowArg.ms), to: iso(at) },
        aligned: { from: iso(fullBefore.from), to: iso(fullBefore.to) },
        compared: beforeWindow ? { from: iso(beforeWindow.from), to: iso(beforeWindow.to) } : null,
      },
      warmup: {
        requestedSeconds: warmup.ms / 1000,
        actual: { from: iso(at), to: iso(afterStart), seconds: (afterStart - at) / 1000 },
      },
      after: {
        requested: { from: iso(at + warmup.ms), to: iso(at + warmup.ms + windowArg.ms) },
        aligned: { from: iso(fullAfter.from), to: iso(fullAfter.to) },
        compared: afterWindow ? { from: iso(afterWindow.from), to: iso(afterWindow.to) } : null,
      },
      boundarySlotExcluded: onBoundary ? null : { from: iso(slotStart), to: iso(slotStart + size), reason: "the stored slot containing the mark mixes before and after evidence" },
    },
    resolution: body.resolution ?? null,
    interval: resolvedInterval,
    coverage: {
      requestedSlots: windowSlots,
      comparedSlots,
      requestedSeconds: windowArg.ms / 1000,
      alignedSeconds: seconds,
      comparedSeconds: comparedSlots * size / 1000,
      wallClock: wallClockComplete ? "complete" : "partial",
      complete: wallClockComplete && evidenceComplete,
      countsFrom: body.countsFrom ?? null,
    },
    before: beforeWindow && beforeAggregate ? windowEvidence(beforeWindow, beforeAggregate) : null,
    after: afterWindow && afterAggregate ? windowEvidence(afterWindow, afterAggregate) : null,
    comparison,
    overlappingDeployments: overlapping,
    caveats,
    causation: "not-established",
    limits: {
      maxWindow: "30d",
      maxWarmup: "7d",
      markSearchRange: search.raw,
      markLimit: 1000,
      maxMarkSearchRange: "400d",
      maxPoints: MAX_SERIES_POINTS,
      ordering: "overlapping deployments ascending by time, then id",
    },
  };
}

const TOOLS: Tool[] = [
  {
    name: "list_events",
    chart: true,
    description:
      "Every event name seen in the range with its type (counter, gauge or timing), mixed (true when it has received both explicit counters and untyped events with a value), kinds (recorded uses: explicit_counter, untyped_value, untyped, gauge, timing), totals, ok and fail counts, success rate, value sum and average, freshness (lastSeenAt, staleAt and state), uniques (unique visitors summed over the UTC days in the range, null when none were counted), and timing: for timing events, count, sum, mean and approximate histogram percentiles p50, p95 and p99 in ms (null for empty intervals or other types). Most used first.",
    inputSchema: {
      type: "object",
      properties: { range: { ...RANGE, default: "7d" }, limit: { ...LIMIT(1000), default: 100 } },
      additionalProperties: false,
    },
    run: (args, ctx) => ok(ctx, "names", params({ range: str(args, "range", "7d"), limit: int(args, "limit") })),
  },
  {
    name: "query_series",
    chart: true,
    description:
      "Counts over time for one event, or for all events when name is left out: total, ok, fail, success rate, value sum and average per point, plus a summary of the whole range. mixed is true when the named event has received both explicit counter increments and untyped values, and kinds lists its recorded uses. For a gauge, lastValue is the reading at the end of each point. For a timing event, each point and the summary carry timing: count, sum, mean, p50, p95, p99 (approximate histogram bin lower edges in ms, null when empty or incompatible), unit, histogram and bins. uniques is unique visitors (a person once per UTC day): per point with interval 1d in UTC, and summed over the days in the summary.",
    inputSchema: {
      type: "object",
      properties: {
        name: NAME,
        range: { ...RANGE, default: "24h" },
        interval: { type: "string", enum: ["5m", "15m", "30m", "1h", "1d"], description: "Point size. Defaults to 1h." },
        tz: { type: "string", description: "UTC offset for day boundaries, such as +08:00 or -05:00. Defaults to UTC." },
      },
      additionalProperties: false,
    },
    run: (args, ctx) =>
      ok(
        ctx,
        "series",
        params({
          name: str(args, "name"),
          range: str(args, "range", "24h"),
          interval: str(args, "interval"),
          tz: str(args, "tz"),
        }),
      ),
  },
  {
    name: "success_rate",
    chart: true,
    description:
      "Success and failure per event for events reported with ok or fail, highest failure count first. Use it to find what breaks most.",
    inputSchema: {
      type: "object",
      properties: { range: { ...RANGE, default: "7d" }, limit: { ...LIMIT(1000), default: 50 } },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const limit = Number(int(args, "limit") ?? 50);
      if (limit < 1 || limit > 1000) throw new ToolError("limit must be from 1 to 1000");
      const body = await ok(ctx, "names", params({ range: str(args, "range", "7d"), limit: "1000" }));
      const events = (body.names as any[])
        .filter((n) => n.ok + n.fail > 0)
        .sort((a, b) => b.fail - a.fail || (a.successRate ?? 1) - (b.successRate ?? 1))
        .slice(0, limit)
        .map((n) => ({ name: n.name, total: n.total, ok: n.ok, fail: n.fail, successRate: n.successRate }));
      return { from: body.from, to: body.to, events };
    },
  },
  {
    name: "breakdown",
    chart: true,
    description:
      'Splits one event by failure reason (by: "reason") or by a property (by: "prop:<key>", read exactly from a configured property rollup where possible and otherwise from raw events, which only reach as far back as they are kept; rawFrom says where raw events start and rollupFrom where the configured aggregation starts). Reason rows give how many times each reason was sent; reasons past the per-event limit are grouped in a reserved row with key "other" and other: true, separate from a real reason named other. Property rows also give ok, fail and success rate, and a null key counts events without the property. Raw-backed property rows also give uniques, the distinct visitors with that value (a distinctId counts once in the range, an anonymous visitor once per UTC day; null when the bucket recorded none, and only since uniquesFrom), so per-person conversion is uniques of a where={\"variant\":...} success event over uniques of the exposure event. Rollup-backed rows do not record visitor identities and return uniques null. With a property, where narrows to events with given property values, so you can split several levels deep. source: \"archive\" reads raw events archived to R2 past retention instead (a single bucket only, and only when the deployment archives). Raw property scans are row-bounded; an over-limit error says to use a shorter range. Use list_properties to see which properties an event has.',
    inputSchema: {
      type: "object",
      properties: {
        name: NAME,
        by: { type: "string", description: 'reason, or prop:<key> such as prop:plan', default: "reason" },
        where: WHERE,
        range: { ...RANGE, default: "7d" },
        limit: { ...LIMIT(500), default: 50 },
        source: { type: "string", enum: ["raw", "archive"], description: "raw (default): events still kept in the bucket; archive: events archived to R2 past retention", default: "raw" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    run(args, ctx) {
      const name = str(args, "name");
      if (!name) throw new ToolError("name is required");
      const source = str(args, "source");
      return ok(
        ctx,
        "breakdown",
        params({ name, by: str(args, "by", "reason"), where: where(args), range: str(args, "range", "7d"), limit: int(args, "limit"), source: source === "archive" ? source : undefined }),
      );
    },
  },
  {
    name: "web_report",
    chart: true,
    description:
      "Page-view analytics over $pv events: pageviews, visitors, finalized visits, views per visit, mean visit duration in seconds and bounce rate in a summary, an aligned time series and breakdown rows. Rate objects include their numerators and denominators, and are null when the denominator is zero. Dimensions: hostname, pathname, route, entry_path, exit_path, source, channel, referrer, utm_source, utm_medium, utm_campaign, utm_content, utm_term, country, region, city, browser, browser_version, os, os_version, device, language, viewport, or prop:<key>; pass up to two in by for a bounded secondary breakdown. filters exact-match the same dimensions, custom properties keep their stored scalar type, and missing values are the Unknown group. Visitor semantics are explicit in visitorModel: anonymous visitors are daily-salted per UTC day, while a distinctId counts once in the report scope. visitModel explains 30-minute finalization, start-time attribution, daily identity rotation and qualifying interactions. coverage tells how far back raw events reach and whether archive objects filled older data; truncation and cost/cardinality errors mean the scope must be narrowed rather than partial aggregates trusted. In a project, per-bucket visitor counts add because visitor salts are bucket-scoped.",
    inputSchema: {
      type: "object",
      properties: {
        range: { ...RANGE, default: "24h" },
        from: { type: "string", description: "Absolute start as an ISO 8601 time or epoch milliseconds. Overrides the range start." },
        to: { type: "string", description: "Absolute end as an ISO 8601 time or epoch milliseconds. Defaults to now." },
        interval: { type: "string", enum: ["5m", "15m", "30m", "1h", "1d", "hour", "day"], description: "Point size. Defaults to 1h." },
        tz: { type: "string", description: "Fixed UTC offset for point boundaries, such as +08:00 or -05:00, or an IANA timezone such as America/New_York. Defaults to UTC." },
        timezone: { type: "string", description: "Alias of tz; pass one, not both." },
        metrics: { type: "array", items: { type: "string", enum: ["pageviews", "visitors", "visits", "views_per_visit", "visit_duration", "bounce_rate"] }, minItems: 1, maxItems: 6, default: ["pageviews", "visitors"] },
        by: {
          type: "array",
          items: { type: "string" },
          maxItems: 2,
          description: "Breakdown dimensions, or leave out for only the summary and series. Use prop:<key> for a custom event property.",
        },
        filters: {
          type: "object",
          description: 'Exact dimension values, such as {"source":"google","utm_campaign":"launch"}; null matches missing values through Unknown. Up to 5 entries.',
          additionalProperties: { type: ["string", "number", "boolean", "null"] },
          maxProperties: 5,
        },
        limit: { ...LIMIT(100), default: 20 },
        cursor: { type: "string", description: "nextCursor from the previous page of the identical report query; it pins the first page's absolute time window." },
        source: { type: "string", enum: ["auto", "raw", "archive"], description: "auto (default): raw plus archive when configured and authorized; read-only keys use raw only. raw: retained events only. archive: archived events only, requires manage access", default: "auto" },
        buckets: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: MAX_PROJECT_BUCKETS,
          description: "For a project target only, narrow the report to some of its buckets.",
        },
      },
      additionalProperties: false,
    },
    run(args, ctx) {
      const filters = args.filters;
      if (filters !== undefined && filters !== null && (typeof filters !== "object" || Array.isArray(filters))) throw new ToolError("filters must be an object of dimension values");
      if (Array.isArray(args.metrics) && args.metrics.length === 0) throw new ToolError("metrics must not be empty");
      const bucketSubset = list(args, "buckets", MAX_PROJECT_BUCKETS);
      if (args.buckets !== undefined && args.buckets !== null) {
        if (!bucketSubset) throw new ToolError("buckets must not be empty");
        if (!ctx.at.startsWith("projects/")) throw new ToolError("buckets only narrows a project report");
      }
      return ok(
        ctx,
        "web/report",
        params({
          range: str(args, "range", "24h"),
          from: str(args, "from"),
          to: str(args, "to"),
          interval: str(args, "interval"),
          tz: str(args, "tz"),
          timezone: str(args, "timezone"),
          metrics: list(args, "metrics", 6),
          by: list(args, "by", 2),
          filters: filters && typeof filters === "object" && !Array.isArray(filters) && Object.keys(filters).length ? JSON.stringify(filters) : undefined,
          limit: int(args, "limit"),
          cursor: str(args, "cursor"),
          source: str(args, "source"),
          buckets: bucketSubset,
        }),
      );
    },
  },
  {
    name: "list_conversion_goals",
    target: "bucket",
    description:
      "Lists a bucket's conversion goals. A goal matches either one ordinary custom event name or one canonical route, with optional exact scalar event-property filters. Use the returned id with conversion_report.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run(_args, ctx) {
      return ok(ctx, "web/goals", {});
    },
  },
  {
    name: "conversion_report",
    chart: true,
    target: "bucket",
    description:
      "Reports one conversion goal over raw events: conversion events, distinct converted visitors, converted finalized visits, finalized-visit conversion rate with numerator and denominator, plus orphan, cross-boundary and unfinalized counts in a summary, aligned series and breakdown rows. Attribution uses the visit's first page acquisition and entry/exit; device, geography and audience dimensions use first-page context where available. Conversion events count at their own time; denominator visits and converted visits count at visit start time. Events without a visit, events in visits that began before the window and events in still-open visits are explicit rather than silently folded into the rate. The report is raw-event only and is bucket-scoped because goals belong to buckets.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Conversion goal id from list_conversion_goals or create_conversion_goal, such as gl_1a2b3c4d." },
        range: { ...RANGE, default: "24h" },
        from: { type: "string", description: "Absolute start as an ISO 8601 time or epoch milliseconds. Overrides the range start." },
        to: { type: "string", description: "Absolute end as an ISO 8601 time or epoch milliseconds. Defaults to now." },
        interval: { type: "string", enum: ["5m", "15m", "30m", "1h", "1d", "hour", "day"], description: "Point size. Defaults to 1h." },
        tz: { type: "string", description: "Fixed UTC offset for point boundaries, such as +08:00 or -05:00, or an IANA timezone such as America/New_York. Defaults to UTC." },
        timezone: { type: "string", description: "Alias of tz; pass one, not both." },
        metrics: {
          type: "array",
          items: { type: "string", enum: ["conversions", "converted_visitors", "converted_visits", "visit_conversion_rate", "orphaned_conversions", "cross_boundary_conversions", "unfinalized_visit_conversions"] },
          minItems: 1,
          maxItems: 7,
          default: ["conversions", "converted_visitors", "converted_visits", "visit_conversion_rate", "orphaned_conversions", "cross_boundary_conversions", "unfinalized_visit_conversions"],
        },
        by: {
          type: "array",
          items: { type: "string" },
          maxItems: 2,
          description: "Breakdown dimensions such as source, utm_campaign, entry_path or device; pass up to two for a bounded secondary breakdown. Page-path and custom-property dimensions are not conversion-rate dimensions.",
        },
        filters: {
          type: "object",
          description: 'Exact dimension values, such as {"source":"google","entry_path":"/pricing"}; null matches missing values through Unknown. Up to 5 entries.',
          additionalProperties: { type: ["string", "null"] },
          maxProperties: 5,
        },
        limit: { ...LIMIT(100), default: 20 },
        cursor: { type: "string", description: "nextCursor from the previous page of the identical report query; it pins the first page's absolute time window." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    run(args, ctx) {
      const filters = args.filters;
      if (filters !== undefined && filters !== null && (typeof filters !== "object" || Array.isArray(filters))) throw new ToolError("filters must be an object of dimension values");
      if (Array.isArray(args.metrics) && args.metrics.length === 0) throw new ToolError("metrics must not be empty");
      return ok(
        ctx,
        "web/goals/report",
        params({
          id: id(args),
          range: str(args, "range", "24h"),
          from: str(args, "from"),
          to: str(args, "to"),
          interval: str(args, "interval"),
          tz: str(args, "tz"),
          timezone: str(args, "timezone"),
          metrics: list(args, "metrics", 7),
          by: list(args, "by", 2),
          filters: filters && typeof filters === "object" && !Array.isArray(filters) && Object.keys(filters).length ? JSON.stringify(filters) : undefined,
          limit: int(args, "limit"),
          cursor: str(args, "cursor"),
        }),
      );
    },
  },
  {
    name: "list_experiments",
    target: "bucket",
    description:
      "Lists a bucket's A/B experiments: id, key, name, status (draft, running or stopped), variants with their weights, goal ids (the first is the primary goal), and when each started and ended. Use the returned id with experiment_results.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run(_args, ctx) {
      return ok(ctx, "web/experiments", {});
    },
  },
  {
    name: "experiment_results",
    target: "bucket",
    description:
      "Reads one experiment's results. units counts each user once under the first variant it was assigned; sampleRatio flags a split that differs from the weights (p below 0.001), which means the assignment or tracking is broken and the results should not be trusted. Each goal compares every variant with the control (the first variant): conversions, rate, lift with a 95% interval and a two-sided p-value, chanceToBeat (Bayesian chance the variant's rate beats the control's) and expectedLoss (the rate lost on average by choosing the variant if it is worse), plus requiredUnitsPerVariant for the minimum detectable relative effect mde. When hasValue is true the goal's events carried values: value gives the total and value per unit, and valueComparison compares value per unit with Welch's t-test (difference, lift, 95% intervals, p-value), counting units that never converted as 0.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Experiment id from list_experiments, such as ex_1a2b3c4d." },
        mde: { type: "number", exclusiveMinimum: 0, maximum: 10, description: "Minimum detectable relative effect for the sample-size estimate, such as 0.1 for 10%. Defaults to 0.1." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    run(args, ctx) {
      const mde = args.mde;
      if (mde !== undefined && (typeof mde !== "number" || !Number.isFinite(mde) || mde <= 0)) throw new ToolError("mde must be a positive number");
      return ok(ctx, `web/experiments/${id(args)}/results`, params({ mde: mde === undefined ? undefined : String(mde) }));
    },
  },
  {
    name: "create_conversion_goal",
    target: "bucket",
    manage: true,
    description:
      "Creates a conversion goal in a bucket. Exactly one matcher is required: event for an ordinary custom-event name, or route for a canonical route such as /signup. props are optional exact scalar event-property filters.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Printable unique goal name, up to 100 characters." },
        event: { type: "string", description: "Ordinary custom-event name to count, not $pv. Mutually exclusive with route." },
        route: { type: "string", description: "Canonical route to count, such as /checkout/complete. Mutually exclusive with event." },
        props: {
          type: "object",
          description: "Exact scalar event-property filters. Null matches a missing or null property. Up to 5 entries.",
          additionalProperties: { type: ["string", "number", "boolean", "null"] },
          maxProperties: 5,
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    run(args, ctx) {
      return send(ctx, "POST", `${ctx.at}/web/goals`, undefined, {
        name: str(args, "name"),
        ...(args.event !== undefined ? { event: str(args, "event") } : {}),
        ...(args.route !== undefined ? { route: str(args, "route") } : {}),
        ...(args.props !== undefined ? { props: args.props } : {}),
      });
    },
  },
  {
    name: "update_conversion_goal",
    target: "bucket",
    manage: true,
    description: "Updates a conversion goal's name, matcher or exact property filters. At least one field must change.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Goal id, such as gl_1a2b3c4d." },
        name: { type: "string" },
        event: { type: "string", description: "Switch to this ordinary custom-event matcher; mutually exclusive with route." },
        route: { type: "string", description: "Switch to this canonical-route matcher; mutually exclusive with event." },
        props: {
          type: "object",
          description: "Replace all exact property filters; an empty object clears them.",
          additionalProperties: { type: ["string", "number", "boolean", "null"] },
          maxProperties: 5,
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    run(args, ctx) {
      const goalId = id(args);
      return send(ctx, "PATCH", `${ctx.at}/web/goals/${goalId}`, undefined, {
        ...(args.name !== undefined ? { name: str(args, "name") } : {}),
        ...(args.event !== undefined ? { event: str(args, "event") } : {}),
        ...(args.route !== undefined ? { route: str(args, "route") } : {}),
        ...(args.props !== undefined ? { props: args.props } : {}),
      });
    },
  },
  {
    name: "delete_conversion_goal",
    target: "bucket",
    manage: true,
    destructive: true,
    description: "Deletes a conversion goal definition. Stored events and visits are unaffected, but the goal's reports can no longer be read by that id.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Goal id, such as gl_1a2b3c4d." } },
      required: ["id"],
      additionalProperties: false,
    },
    run(args, ctx) {
      return send(ctx, "DELETE", `${ctx.at}/web/goals/${id(args)}`);
    },
  },
  {
    name: "web_engagement",
    chart: true,
    description:
      "Opt-in page engagement by canonical path, joined to $pv page views by ephemeral per-view tokens: summary, aligned time series and path rows. pageviews is unchanged web traffic; instrumentedViews carried a measurement token; measuredViews have usable cumulative updates and are the only views in averages and reach rates. measuredCoverage, reach and rates are percentages 0-100. missingViews means measurement data never arrived (for example offline loss), not a measured zero; partialViews lack a final update and contribute their best cumulative values. averageVisibleMs sums only visible intervals; simultaneous visible tabs are independent measured page views. averageMaxDepth and reach[25/50/75/100] use each view's maximum depth. coverage and cost semantics match web_report; narrow the scope on truncation rather than trusting partial aggregates.",
    inputSchema: {
      type: "object",
      properties: {
        range: { ...RANGE, default: "24h" },
        from: { type: "string", description: "Absolute start as an ISO 8601 time or epoch milliseconds. Overrides the range start." },
        to: { type: "string", description: "Absolute end as an ISO 8601 time or epoch milliseconds. Defaults to now." },
        interval: { type: "string", enum: ["5m", "15m", "30m", "1h", "1d", "hour", "day"], description: "Point size. Defaults to 1h." },
        tz: { type: "string", description: "Fixed UTC offset for point boundaries, such as +08:00 or -05:00, or an IANA timezone such as America/New_York. Defaults to UTC." },
        timezone: { type: "string", description: "Alias of tz; pass one, not both." },
        limit: { ...LIMIT(100), default: 20 },
        cursor: { type: "string", description: "nextCursor from the previous page of the identical report query; it pins the first page's absolute time window." },
        source: { type: "string", enum: ["auto", "raw", "archive"], description: "auto (default): raw plus archive when configured and authorized; read-only keys use raw only. raw: retained measurement rows only. archive: archived rows only, requires manage access", default: "auto" },
        buckets: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: MAX_PROJECT_BUCKETS,
          description: "For a project target only, narrow the report to some of its buckets.",
        },
      },
      additionalProperties: false,
    },
    run(args, ctx) {
      const bucketSubset = list(args, "buckets", MAX_PROJECT_BUCKETS);
      if (args.buckets !== undefined && args.buckets !== null) {
        if (!bucketSubset) throw new ToolError("buckets must not be empty");
        if (!ctx.at.startsWith("projects/")) throw new ToolError("buckets only narrows a project report");
      }
      return ok(
        ctx,
        "web/engagement",
        params({
          range: str(args, "range", "24h"),
          from: str(args, "from"),
          to: str(args, "to"),
          interval: str(args, "interval"),
          tz: str(args, "tz"),
          timezone: str(args, "timezone"),
          limit: int(args, "limit"),
          cursor: str(args, "cursor"),
          source: str(args, "source"),
          buckets: bucketSubset,
        }),
      );
    },
  },
  {
    name: "list_properties",
    description:
      "The property keys sent with one event in the range, with how many events carried each, most used first. Read from raw events, so only as far back as they are kept (rawFrom). Raw scans are row-bounded; an over-limit error says to use a shorter range. Pass where to see what is left to split by after narrowing, then use breakdown with by: \"prop:<key>\".",
    inputSchema: {
      type: "object",
      properties: { name: NAME, where: WHERE, range: { ...RANGE, default: "7d" }, limit: { ...LIMIT(100), default: 25 } },
      required: ["name"],
      additionalProperties: false,
    },
    run(args, ctx) {
      const name = str(args, "name");
      if (!name) throw new ToolError("name is required");
      return ok(ctx, "props", params({ name, where: where(args), range: str(args, "range", "7d"), limit: int(args, "limit") }));
    },
  },
  {
    name: "list_marks",
    description:
      "Marks in the range, oldest first: notes pinned to a point in time, such as a release or a config change, each with its time, title, note, link and the event it is about (null for everything). Read them next to query_series or compare_ranges to tell which change moved a number.",
    inputSchema: {
      type: "object",
      properties: {
        name: { ...NAME, description: "Only marks about this event, plus those about everything." },
        range: { ...RANGE, default: "30d" },
        limit: { ...LIMIT(1000), default: 200 },
      },
      additionalProperties: false,
    },
    run: (args, ctx) =>
      ok(ctx, "marks", params({ name: str(args, "name"), range: str(args, "range", "30d"), limit: int(args, "limit") })),
  },
  {
    name: "list_stats",
    description:
      "The stats pinned on the dashboard, in their order: each a label someone chose and the number it saves, with its value over the range and a trend. A metric stat aggregates an event name, optional property values in where and status all, ok or fail with metric total, valueSum, valueAvg, lastValue for gauges, successRate, ok or fail. A formula stat has metric formula, name null, its formula source, the input stat ids it uses and an optional display unit; seconds in a formula is the range or trend-point duration in seconds. successRate is ok / (ok + fail) from 0 to 1; valueAvg averages events carrying a value; lastValue is a gauge's latest reading. A missing value (empty denominator, no values, or no reading) is null, not zero. Formula division by zero, missing inputs and non-finite results are also null, with unavailable, unavailableInput and pointUnavailable saying why; a real zero stays zero. Start here to read the numbers the owner watches. In a project, each stat names its bucket. A stat with one exact property filter, or a formula using one, can use its configured property rollup over whole slots with raw edge fills; otherwise it counts raw events for filtered input points. since is when that raw count starts when raw events do not reach back over the whole range. The raw-limited filtered stat then gives a partial count, while a formula using it is null with unavailable input_unavailable (a latest gauge reading is still used). If the bounded raw scan refuses a stat or comparison window, scanError says why and asks for a shorter range; narrow the range instead of treating null as zero. With compare, each stat also carries a comparison with baseline windows counted over the same exact boundaries as the current value (raw events for partial rollup slots where kept, whole slots in between): its baseline value, the signed difference, the relative change for counts and sums (percentage points for successRate, never a relative percentage there), whether the movement is in the direction the stat calls better, and whether kept history can represent both windows exactly; a null baseline means there is nothing sound to compare with, including when only a coarser tier covers a baseline without lining up with its ends.",
    inputSchema: {
      type: "object",
      properties: {
        range: { ...RANGE, default: "24h" },
        compare: { type: "string", enum: [...STAT_COMPARISONS], description: "off (default), previous (the equal period just before), yesterday or lastWeek (the same elapsed window a day or a week before), weekAverage (the average of the seven matching daily windows before)." },
        timeZone: { type: "string", description: "The IANA time zone yesterday and lastWeek are calendar days in, such as Europe/Berlin; UTC when omitted." },
      },
      additionalProperties: false,
    },
    run: (args, ctx) => ok(ctx, "stats", params({ range: str(args, "range", "24h"), compare: str(args, "compare"), timeZone: str(args, "timeZone") })),
  },
  {
    name: "compare_ranges",
    chart: true,
    description:
      "Compares the last range with the one just before it (range 7d: the last 7 days against the 7 days before), for one event or all events. Returns both summaries and the changes, to check whether a change helped.",
    inputSchema: {
      type: "object",
      properties: { name: NAME, range: { ...RANGE, default: "7d" } },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const range = str(args, "range", "7d")!;
      const m = /^(\d{1,4})([mhd])$/.exec(range);
      const span = m ? Number(m[1]) * UNITS[m[2]!]! : 0;
      if (!span || span > 200 * UNITS.d!) throw new ToolError("range must look like 30m, 24h or 7d (at most 200d)");
      const now = Date.now();
      const name = str(args, "name");
      // The coarsest interval that still fits, so both summaries come from the same tier.
      const interval = span >= 2 * UNITS.d! ? "1d" : span >= 2 * UNITS.h! ? "1h" : "5m";
      const at = (from: number, to: number) =>
        ok(ctx, "series", params({ name, from: new Date(from).toISOString(), to: new Date(to).toISOString(), interval }));
      const [current, previous] = await Promise.all([at(now - span, now), at(now - 2 * span, now - span)]);
      const a = current.summary;
      const b = previous.summary;
      return {
        name: name ?? null,
        type: current.type,
        current: { from: current.from, to: current.to, ...a },
        previous: { from: previous.from, to: previous.to, ...b },
        change: {
          total: a.total - b.total,
          totalPct: change(a.total, b.total),
          fail: a.fail - b.fail,
          successRate: delta(a.successRate, b.successRate),
          valueAvg: delta(a.valueAvg, b.valueAvg),
          lastValue: delta(a.lastValue, b.lastValue),
        },
      };
    },
  },
  {
    name: "estimate_queue_completion",
    description:
      "Estimates when a gauge backlog will reach zero from a completion counter and an optional arrival counter. Reads the latest fresh backlog reading (fresh zero is valid, stale or missing is unavailable), derives average rates in units/second over the time their indivisible aggregate slots actually sum, and returns the net drain, remaining seconds and UTC completion timestamp. The first slot overlapping the lookback is counted whole, so coverage starts at that slot's start or later at countsFrom or the event's first known activity, and can therefore begin before the requested lookback; time without data is not averaged as zero, completion and arrival use the same window, and coverage is marked partial when the requested lookback is not covered. At least one series interval of covered history (or the whole lookback when shorter) is required. Without an arrival series the forecast assumes no new work arrives; when arrivals meet or exceed completions it reports non-draining. completionMetric and arrivalMetric select the numeric sum for each counter: \"total\" (default) sums explicit increments (type \"counter\", e.g. counter.increment; ordinary events count 1 each), while \"valueSum\" sums numeric value samples from legacy sample-style events.",
    inputSchema: {
      type: "object",
      properties: {
        backlog: { type: "string", description: "Event name of the gauge holding pending backlog." },
        completion: { type: "string", description: "Event name of the counter whose increments are completions." },
        arrival: { type: "string", description: "Optional event name of the counter whose increments are new arrivals." },
        completionMetric: {
          type: "string",
          enum: [...QUEUE_COUNTER_METRICS],
          default: "total",
          description: 'Counter sum for completion: "total" for explicit increments, or "valueSum" for legacy numeric value samples.',
        },
        arrivalMetric: {
          type: "string",
          enum: [...QUEUE_COUNTER_METRICS],
          default: "total",
          description: 'Counter sum for arrival: "total" for explicit increments, or "valueSum" for legacy numeric value samples.',
        },
        lookback: {
          type: "string",
          description: "How far back to measure rates: a number and m, h or d, such as 15m, 1h or 7d (default 1h, at most 30d).",
          pattern: "^\\d{1,4}[mhd]$",
          default: QUEUE_LOOKBACK_DEFAULT,
        },
        range: { type: "string", description: "Alias for lookback.", pattern: "^\\d{1,4}[mhd]$" },
      },
      required: ["backlog", "completion"],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const backlogName = eventName(args, "backlog", true)!;
      const completionName = eventName(args, "completion", true)!;
      const arrivalName = eventName(args, "arrival", false);
      const completionMetric = counterMetric(args, "completionMetric");
      const arrivalMetric = counterMetric(args, "arrivalMetric");
      const lookbackArg = str(args, "lookback");
      const rangeArg = str(args, "range");
      if (lookbackArg && rangeArg && lookbackArg !== rangeArg) throw new ToolError("lookback and range disagree");
      const lookback = lookbackArg ?? rangeArg ?? QUEUE_LOOKBACK_DEFAULT;
      const lookbackMs = parseQueueLookback(lookback);
      if (lookbackMs === null) throw new ToolError("lookback must look like 30m, 1h or 7d (at most 30d)");

      const now = Date.now();
      const from = now - lookbackMs;
      const to = now;
      const interval = queueInterval(lookbackMs);
      // Fetch each distinct event series at most once, with the same window and interval so the inputs align.
      const names = [...new Set([backlogName, completionName, ...(arrivalName ? [arrivalName] : [])])];
      const results = await Promise.all(
        names.map(async (name) => [name, await ok(ctx, "series", params({ name, from: new Date(from).toISOString(), to: new Date(to).toISOString(), interval }))] as const),
      );
      const seriesByName = new Map<string, QueueSeries>(results.map(([name, body]) => [name, body as QueueSeries]));
      // Quiet slots before a rate event's first activity are missing history, not zero throughput:
      // check up to 400 earlier days once, as detect_anomalies does, before forecasting.
      const rateNames = [...new Set([completionName, ...(arrivalName ? [arrivalName] : [])])];
      await Promise.all(
        rateNames.map(async (name) => {
          const body = seriesByName.get(name);
          if (!body || !queueSeriesNeedsActivityLookback(body)) return;
          const before = Math.floor(from / DAY_MS) * DAY_MS;
          const earlier = await ok(
            ctx,
            "series",
            params({ name, from: iso(before - ACTIVITY_LOOKBACK_DAYS * DAY_MS), to: iso(before), interval: "1d" }),
          );
          const earlierCoverage = countsFromMs(earlier);
          const activeBeforeWindow = seriesPoints(earlier).some(
            (point) => coverageComplete(point.start, earlierCoverage) && activePoint(point),
          );
          seriesByName.set(name, { ...body, activeBeforeWindow });
        }),
      );
      const series = (name: string): QueueSeries => seriesByName.get(name) as QueueSeries;
      return forecastQueue({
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
        backlog: series(backlogName),
        completion: series(completionName),
        arrival: arrivalName ? series(arrivalName) : null,
      });
    },
  },
  {
    name: "find_stale_metrics",
    description:
      "Monitored events that stopped reporting (stale: nothing since expectedIntervalMs plus graceMs after their last event) or never reported at all (never_seen), with each event's bucket, expected interval, last seen time and age in milliseconds. Healthy and unwatched events are left out. Use it to notice a pipeline or integration that went quiet. Results come one page at a time: pass nextCursor back as cursor for the next page. Reads freshness monitors only; no events are written or changed.",
    inputSchema: {
      type: "object",
      properties: {
        name: { ...NAME, description: "Only this event." },
        limit: { ...LIMIT(200), default: 50, description: "Page size." },
        cursor: { type: "string", description: "The nextCursor of the previous page." },
      },
      additionalProperties: false,
    },
    text: (r) => {
      const parts = [r.totals.stale ? `${r.totals.stale} stale` : "", r.totals.neverSeen ? `${r.totals.neverSeen} never seen` : ""].filter(Boolean);
      if (!parts.length) return "No stale or never-seen metrics.";
      return `${parts.join(", ")}; showing ${r.metrics.length}${r.nextCursor ? ", more with nextCursor" : ""}.`;
    },
    async run(args, ctx) {
      const limit = Number(int(args, "limit") ?? 50);
      if (limit < 1 || limit > 200) throw new ToolError("limit must be from 1 to 200");
      // A worker can recover between pages. Resume after the last sort key so
      // removing a row from an earlier page cannot skip an unrelated monitor.
      type Position = { lastSeenAt: string | null; name: string; bucket: string };
      const compare = (a: Position, b: Position) =>
        ((a.lastSeenAt === null ? Infinity : Date.parse(a.lastSeenAt)) - (b.lastSeenAt === null ? Infinity : Date.parse(b.lastSeenAt))) ||
        a.name.localeCompare(b.name) || a.bucket.localeCompare(b.bucket);
      const name = eventName(args, "name", false);
      const cursor = str(args, "cursor");
      let after: Position | null = null;
      if (cursor !== undefined) {
        try {
          if (cursor.length > 512) throw new Error();
          const parsed = JSON.parse(atob(cursor));
          if (!Array.isArray(parsed) || parsed.length !== 3) throw new Error();
          const [lastSeenAt, event, bucket] = parsed;
          if (lastSeenAt !== null && (typeof lastSeenAt !== "string" || !Number.isFinite(Date.parse(lastSeenAt)))) throw new Error();
          if (typeof event !== "string" || !EVENT_NAME_RE.test(event) || typeof bucket !== "string" || !bucket) throw new Error();
          after = { lastSeenAt, name: event, bucket };
        } catch {
          throw new ToolError("cursor is not a cursor this tool returned");
        }
      }
      const body = await ok(ctx, "monitoring", {});
      const now = Date.now();
      const rows = (body.monitors as any[])
        .map((m) => ({ ...m, bucket: m.bucket ?? body.bucket }))
        .filter((m) => m.state === "stale" || m.state === "never_seen")
        .filter((m) => name === undefined || m.name === name);
      const ageMs = (m: any) => (m.lastSeenAt === null ? null : now - Date.parse(m.lastSeenAt));
      rows.sort(compare);
      const offset = after ? rows.findIndex((m) => compare(m, after!) > 0) : 0;
      const start = offset < 0 ? rows.length : offset;
      const totals = { stale: rows.filter((m) => m.state === "stale").length, neverSeen: rows.filter((m) => m.state === "never_seen").length };
      const end = start + limit;
      const last = rows[end - 1];
      return {
        metrics: rows.slice(start, end).map((m) => ({
          name: m.name,
          bucket: m.bucket,
          type: m.type,
          expectedIntervalMs: m.expectedIntervalMs,
          graceMs: m.graceMs,
          lastSeenAt: m.lastSeenAt,
          ageMs: ageMs(m),
          state: m.state,
          staleAt: m.staleAt,
        })),
        totals,
        nextCursor: end < rows.length ? btoa(JSON.stringify([last.lastSeenAt, last.name, last.bucket])) : null,
      };
    },
  },
  {
    name: "compare_periods",
    description:
      "Compares one event's metric over a range with a baseline, the way the dashboard compares pinned stats: total (default), valueSum, valueAvg, lastValue for gauges, successRate, ok or fail, with optional property filters in where and status all, ok or fail. Modes: previous (the equal period just before), yesterday or lastWeek (the same elapsed window a day or a week before, calendar days in timeZone), weekAverage (the average of the seven matching daily windows before). Returns both windows with their values and coverage, the absolute difference, the relative change for counts and sums (percentage points for successRate, never a relative percentage there), whether the movement is in the direction direction calls better (inferred from the metric and outcome when omitted), and caveats. A null baseline means there is nothing sound to compare with: incomplete or missing windows are never treated as zero, so a metric that just started reporting has no baseline until history reaches back far enough. Current and baseline windows are counted over the same exact boundaries, using raw events for partial rollup slots where kept and whole slots in between; a baseline that kept history can only cover with coarser slots that do not line up with its ends is incomplete.",
    inputSchema: {
      type: "object",
      properties: {
        name: NAME,
        metric: { type: "string", enum: [...STAT_METRICS], default: "total" },
        status: { type: "string", enum: ["all", "ok", "fail"], default: "all" },
        where: WHERE,
        range: { ...RANGE, default: "24h" },
        compare: { type: "string", enum: ["previous", "yesterday", "lastWeek", "weekAverage"], default: "previous" },
        timeZone: { type: "string", description: "The IANA time zone yesterday and lastWeek are calendar days in, such as Europe/Berlin; UTC when omitted." },
        direction: { type: "string", enum: [...STAT_DIRECTIONS], description: "Which movement is better: higher, lower or neutral. Inferred when omitted." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    text: (r) => {
      const fmt = (v: number | null) => (v === null ? "null" : String(Math.round(v * 1e4) / 1e4));
      const c = r.comparison;
      let change = "no sound baseline to compare with";
      if (c.baseline !== null && c.difference !== null) {
        const signed = (v: number) => `${v >= 0 ? "+" : ""}${fmt(v)}`;
        const rel =
          c.unit === "percentage-points"
            ? `${signed(Math.round(c.difference * 1e6) / 1e4)} points`
            : c.relative !== null
              ? `${signed(Math.round(c.relative * 1e4) / 1e2)}%`
              : "no relative change, baseline is zero";
        change = `${signed(c.difference)} against baseline ${fmt(c.baseline)} (${rel})`;
      }
      const favorable = c.favorable === null ? "" : c.favorable ? "; in the better direction" : "; in the worse direction";
      const incomplete = c.incomplete ? " Kept history does not cover every window." : "";
      return `${r.name} ${r.metric}: current ${fmt(r.current.value)}, ${change}${favorable}.${incomplete}`;
    },
    run(args, ctx) {
      const name = str(args, "name");
      if (!name) throw new ToolError("name is required");
      return ok(
        ctx,
        "compare",
        params({
          name,
          metric: str(args, "metric"),
          status: str(args, "status"),
          where: where(args),
          range: str(args, "range", "24h"),
          compare: str(args, "compare", "previous"),
          timeZone: str(args, "timeZone"),
          direction: str(args, "direction"),
        }),
      );
    },
  },
  {
    name: "detect_anomalies",
    description:
      "Detects anomalous completed slots in one metric. Each completed current slot is compared only with historical slots at the same UTC time of day, using a robust median baseline and median absolute deviation (MAD). The robust z-score is 0.6745 * (value - median) / MAD. When MAD is zero but the samples vary, the score is (value - median) / (1.253314 * mean absolute deviation), and each baseline names its scale. Only when all matched samples are equal (zeroVariance) is there no finite z-score; then a nonzero change meeting minAbsoluteChange is flagged with that uncertainty explained. At least minHistory usable matched samples are required; missing current or historical samples are reported rather than treated as zero. Slots before the event's first known activity are missing, not zero: when the window starts quiet, up to 400 earlier days are checked for activity, and an event with none anywhere is unavailable with no_recorded_activity. The still-open current slot and partial range-edge slot are excluded. Counters' empty completed slots are real zero samples while aggregate coverage reaches them; null rates, averages and slots without a gauge reading of their own are missing. By default only anomalous and unavailable slots are returned, with normal ones counted in summary; includeNormal returns all. At most 100 points are returned, anomalies first, and truncated and omitted say what was left out. Results are ascending by start and include units, windows, sample counts, resolution and explicit limits.",
    inputSchema: {
      type: "object",
      properties: {
        name: { ...NAME, description: "Event name to inspect." },
        metric: { type: "string", enum: [...STAT_METRICS], default: "total", description: "Metric per slot: total, valueSum, valueAvg, lastValue for gauges, successRate, ok or fail." },
        range: { type: "string", pattern: "^\\d{1,4}[mhd]$", default: "24h", description: "Current period to inspect, at most 7d." },
        history: { type: "string", pattern: "^\\d{1,4}[mhd]$", default: "7d", description: "How far before the current period to look for matched slots, at most 30d." },
        interval: { type: "string", enum: ["5m", "15m", "30m", "1h", "1d"], default: "1h", description: "Slot size. The series endpoint may answer at a coarser resolution, which is then used and reported." },
        minHistory: { type: "integer", minimum: 2, maximum: 30, default: 3, description: "Minimum usable matched historical samples per slot." },
        zThreshold: { type: "number", minimum: 1, maximum: 20, default: 3.5, description: "Absolute robust z-score at or above which a slot is anomalous." },
        minAbsoluteChange: { type: "number", minimum: 0, default: 0, description: "Minimum absolute change in the metric's unit needed before any score is flagged; use it to suppress tiny movements." },
        includeNormal: { type: "boolean", default: false, description: "Also return normal slots, within the limit of 100 points." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    text: (r) =>
      r.status === "ok"
        ? `${r.summary.anomalies} anomalous of ${r.summary.evaluated} evaluated ${r.window.interval} slots; ${r.summary.unavailable} unavailable, ${r.summary.partialCurrentSlots} still open.${r.truncated ? ` Only ${r.points.length} points are listed.` : ""}`
        : `Anomaly detection unavailable: ${r.unavailableReason}.`,
    run: detectAnomalies,
  },
  {
    name: "get_metric_correlations",
    description:
      "Correlates a bounded list of 2 to 5 explicitly selected event series over one shared window and resolution. Each selection is an event and metric with optional property filters (where) and outcome filter (status), using the same aligned-series contract as charts; property- or outcome-filtered selections use the aligned chart-data contract of one bucket, including configured property rollups where exact; raw-backed series report limitedFrom when retention truncates them. Series are aligned slot by slot; only positions where both metrics have finite values are paired (a slot without a gauge reading of its own has none), and excluded missing points or values and partial edge slots are coalesced into explicit gap ranges. Reports Pearson's method, coefficient (unitless), paired sample count, coverage as a ratio, constant-input flags and gaps in input order. A pair is unavailable rather than inventing a coefficient when it has fewer than minPairs paired samples (default 3) or either input is constant, ignoring floating-point noise. This is correlation only, not causation.",
    inputSchema: {
      type: "object",
      properties: {
        series: {
          type: "array",
          minItems: 2,
          maxItems: 5,
          description: "Explicitly selected series, in the order they should be reported.",
          items: {
            type: "object",
            properties: {
              name: { ...NAME, description: "Event name." },
              metric: { type: "string", enum: [...STAT_METRICS], default: "total", description: "Metric per slot." },
              where: WHERE,
              status: { type: "string", enum: ["all", "ok", "fail", "none"], default: "all", description: "Outcome filter; none selects events without an outcome." },
            },
            required: ["name"],
            additionalProperties: false,
          },
        },
        range: { type: "string", pattern: "^\\d{1,4}[mhd]$", default: "24h", description: "Shared window ending now, at most 30d." },
        interval: { type: "string", enum: ["5m", "15m", "30m", "1h", "1d"], default: "1h", description: "Requested shared slot size." },
        minPairs: { type: "integer", minimum: 3, maximum: 500, default: 3, description: "Minimum paired samples needed for a coefficient." },
      },
      required: ["series"],
      additionalProperties: false,
    },
    text: (r) => {
      const okCount = r.correlations.filter((c: any) => c.status === "ok").length;
      return `${okCount} of ${r.correlations.length} series pairs have a Pearson coefficient; ${r.correlations.length - okCount} unavailable. Correlation is not causation.`;
    },
    run: metricCorrelations,
  },
  {
    name: "compare_before_after_deploy",
    description:
      "Resolves a deployment or change mark visible to this key, then compares equal aligned metric windows before and after it. window is the requested length (default 24h); warmup optionally excludes time after the mark. Because stored slots cannot be split, the slot containing a non-boundary mark is excluded and the actual aligned windows are returned beside the requested ones. If the after window is still partial, only the completed slots after the mark and an equal-length portion immediately before it are compared, and coverage says so. Missing slots and slots before countsFrom suppress the baseline instead of becoming zero; a gauge with no reading inside a window has no value there, and samples is null when stored counts know only part of it. Other overlapping marks are listed as possible confounders. The result never infers causation from timing or correlation.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Mark id, such as mk_1a2b3c4d; list_marks gives the authorized ids." },
        name: { ...NAME, description: "Event name to compare." },
        metric: { type: "string", enum: [...STAT_METRICS], default: "total", description: "Metric aggregated over each window." },
        direction: { type: "string", enum: [...STAT_DIRECTIONS], description: "Which movement is better: higher, lower or neutral. Inferred from the metric when omitted." },
        window: { type: "string", pattern: "^\\d{1,4}[mhd]$", default: "24h", description: "Requested length of each side, at most 30d." },
        warmup: { type: "string", pattern: "^\\d{1,4}[mhd]$", default: "0m", description: "Time immediately after the mark to exclude, at most 7d; 0m excludes nothing beyond any mixed boundary slot." },
        searchRange: { type: "string", pattern: "^\\d{1,4}[mhd]$", default: "90d", description: "How far back to resolve the mark, at most 400d." },
        interval: { type: "string", enum: ["5m", "15m", "30m", "1h", "1d"], description: "Requested slot size. Defaults to the finest size within the point limit." },
      },
      required: ["id", "name"],
      additionalProperties: false,
    },
    text: (r) => {
      if (r.status !== "ok") return `Deployment comparison unavailable: ${r.unavailableReason}.`;
      const c = r.comparison;
      const change =
        c?.difference === null || c?.difference === undefined
          ? "no sound comparison"
          : c.unit === "percentage-points"
            ? `difference ${Math.round(c.difference * 1e6) / 1e4} percentage points`
            : `difference ${c.difference} ${r.unit}`;
      return `${r.name} around "${r.mark.title}": ${change}; coverage ${r.coverage.comparedSlots}/${r.coverage.requestedSlots} slots. Timing does not establish causation.`;
    },
    run: beforeAfterDeploy,
  },
  {
    name: "list_buckets",
    target: "none",
    scopes: ["all", "multi"],
    description: "Every bucket the key reaches, by name. Pass one as bucket to the other tools.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: (_args, ctx) => send(ctx, "GET", "buckets"),
  },
  {
    name: "list_projects",
    target: "none",
    scopes: ["all", "multi"],
    description: "Every project the key reaches, with its buckets and whether it is public. Pass one as project to the other tools.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: (_args, ctx) => send(ctx, "GET", "projects"),
  },
  {
    name: "create_stat",
    target: "bucket",
    manage: true,
    description:
      "Pins a stat on the dashboard. Either aggregate one event with name plus optional where, status and metric, or give formula combining other stats of the same bucket by their stable ids, using +, -, *, /, parentheses, numeric constants and seconds (the range duration). Metrics: total (default; the sum of increments, one for an ordinary event), valueSum, valueAvg, lastValue (gauges only), successRate, ok or fail. Metrics other than total need status all. Formulas reject missing inputs and cycles. Shown last; reorder_stats moves it.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", minLength: 1, maxLength: 60, description: "What the dashboard calls it, such as Failed checkouts." },
        name: NAME,
        where: WHERE,
        status: { type: "string", enum: ["all", "ok", "fail"], description: "Outcome filter for a metric stat; total defaults to all." },
        metric: { type: "string", enum: [...STAT_METRICS], description: "What a metric stat computes: total, the default sum of increments (one for an ordinary event); valueSum; valueAvg; lastValue for gauges; successRate from 0 to 1; ok or fail." },
        formula: {
          type: "string",
          maxLength: 500,
          description: "Derive the stat instead of aggregating an event: stat ids of this bucket, numeric constants, +, -, *, /, parentheses and seconds, such as 100 * st_ok / st_all. Give no name, where, status or metric with it.",
        },
        unit: { type: ["string", "null"], maxLength: 20, description: 'Display unit of a formula, such as %, events/s or s. No conversion is implied; write 100 * ... yourself for a percent.' },
        direction: { type: "string", enum: [...STAT_DIRECTIONS], description: "Which movement a comparison calls better: higher, lower or neutral. Inferred from the metric and outcome for a metric stat when omitted (failures fall, successes rise); a formula defaults to neutral." },
      },
      required: ["label"],
      additionalProperties: false,
    },
    run: (args, ctx) =>
      send(ctx, "POST", `${ctx.at}/stats`, undefined, {
        label: str(args, "label"),
        name: str(args, "name"),
        where: args.where ?? undefined,
        status: str(args, "status"),
        metric: str(args, "metric"),
        formula: str(args, "formula"),
        unit: args.unit === null ? null : str(args, "unit"),
        direction: str(args, "direction"),
      }),
  },
  {
    name: "update_stat",
    target: "bucket",
    manage: true,
    description: "Changes a pinned stat's label, event, where, status, metric, formula, unit or direction. Fields left out stay as they are; list_stats gives the ids. Metrics other than total need status all; lastValue is only for gauges. A metric stat cannot become a formula stat, nor the reverse; create a new stat instead.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The stat's id, such as st_1a2b3c4d." },
        label: { type: "string", minLength: 1, maxLength: 60 },
        name: NAME,
        where: WHERE,
        status: { type: "string", enum: ["all", "ok", "fail"] },
        metric: { type: "string", enum: [...STAT_METRICS], description: "total, valueSum, valueAvg, lastValue (gauges only), successRate, ok or fail." },
        formula: { type: "string", maxLength: 500, description: "New formula for an existing formula stat, with stat ids, constants, +, -, *, /, parentheses and seconds." },
        unit: { type: ["string", "null"], maxLength: 20, description: "Display unit of a formula stat; null clears it." },
        direction: { type: "string", enum: [...STAT_DIRECTIONS], description: "higher, lower or neutral: which movement a comparison calls better." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    run(args, ctx) {
      const { id: _id, bucket: _b, project: _p, ...fields } = args;
      return send(ctx, "PATCH", `${ctx.at}/stats/${id(args)}`, undefined, fields);
    },
  },
  {
    name: "delete_stat",
    target: "bucket",
    manage: true,
    destructive: true,
    description: "Unpins a stat from the dashboard. The events it counted stay; formulas that referenced it become explicitly missing-input rather than zero.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    run: (args, ctx) => send(ctx, "DELETE", `${ctx.at}/stats/${id(args)}`),
  },
  {
    name: "reorder_stats",
    target: "bucket",
    manage: true,
    description: "Puts the pinned stats in this order: every stat id, first to last.",
    inputSchema: {
      type: "object",
      properties: { ids: { type: "array", items: { type: "string" }, description: "Every stat id, in the new order." } },
      required: ["ids"],
      additionalProperties: false,
    },
    run: (args, ctx) => send(ctx, "PUT", `${ctx.at}/stats/order`, undefined, { ids: args.ids }),
  },
  {
    name: "add_mark",
    manage: true,
    description:
      "Pins a mark to a point in time, such as a release or a config change, so the charts show when it happened. A project's mark is about every bucket in it. An idempotencyKey makes retries return the same mark instead of adding another.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        at: { type: "string", description: "When, as an ISO 8601 time. Defaults to now." },
        note: { type: "string", maxLength: 2000 },
        name: { ...NAME, description: "The event it is about. Leave out for everything." },
        url: { type: "string", description: "An http(s) link, such as the release notes." },
        idempotencyKey: {
          type: "string",
          description: "Optional key for retries: the same key with the same fields returns the mark already added, once per bucket or project.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
    run: (args, ctx) =>
      send(ctx, "POST", `${ctx.at}/marks`, undefined, {
        title: str(args, "title"),
        at: str(args, "at"),
        note: str(args, "note"),
        name: str(args, "name"),
        url: str(args, "url"),
        idempotencyKey: str(args, "idempotencyKey"),
      }),
  },
  {
    name: "delete_mark",
    manage: true,
    destructive: true,
    description: "Removes a mark; list_marks gives the ids. A project's mark is removed through the project, a bucket's through its bucket.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    run: (args, ctx) => send(ctx, "DELETE", `${ctx.at}/marks/${id(args)}`),
  },
  {
    name: "create_bucket",
    target: "none",
    scopes: ["all"],
    manage: true,
    description:
      "Creates a bucket and returns its ingest key, which apps send events with. Every bucket belongs to one project: the one named, created when missing, or else a new project of the bucket's own name. Fails when the bucket exists.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "1-63 lowercase letters, digits or dashes, such as shop-web." },
        project: { type: "string", description: "The project to put it in. Left out, the bucket gets a project of its own name." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    run(args, ctx) {
      const name = slug(args, "name");
      if (!name) throw new ToolError("name is required");
      const project = slug(args, "project");
      return send(ctx, "PUT", `buckets/${name}`, undefined, project ? { project } : undefined);
    },
  },
  {
    name: "create_project",
    target: "none",
    scopes: ["all"],
    manage: true,
    description:
      "Creates a project from existing buckets, which move out of the project they were in (every bucket belongs to exactly one). Fails when the project exists; update_project changes its buckets.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "1-63 lowercase letters, digits or dashes." },
        buckets: { type: "array", items: { type: "string" }, minItems: 1 },
      },
      required: ["name", "buckets"],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const name = slug(args, "name");
      if (!name) throw new ToolError("name is required");
      if ((await ctx.call("GET", `projects/${name}`)).status !== 404) throw new ToolError(`Project "${name}" already exists`);
      return send(ctx, "PUT", `projects/${name}`, undefined, { buckets: args.buckets });
    },
  },
  {
    name: "update_project",
    target: "project",
    scopes: ["all"],
    manage: true,
    destructive: true,
    description:
      "Replaces a project's buckets with this list. Listed buckets move here from their current project. Every bucket belongs to a project, so this fails if it would drop one of the project's buckets: move that bucket to another project first.",
    inputSchema: {
      type: "object",
      properties: { buckets: { type: "array", items: { type: "string" }, minItems: 1 } },
      required: ["buckets"],
      additionalProperties: false,
    },
    async run(args, ctx) {
      await send(ctx, "GET", ctx.at);
      return send(ctx, "PUT", ctx.at, undefined, { buckets: args.buckets });
    },
  },
  {
    name: "set_public",
    target: "project",
    manage: true,
    destructive: true,
    description:
      "Makes a project's dashboard and its event counts readable by anyone with the link (true), or private again (false). ranges limits what the public page shares to some of 1h, 24h, 7d, 30d and 90d; left out, the shared ranges stay as they are (all of them at first).",
    inputSchema: {
      type: "object",
      properties: {
        public: { type: "boolean" },
        ranges: { type: "array", items: { type: "string", enum: ["1h", "24h", "7d", "30d", "90d"] }, minItems: 1 },
      },
      required: ["public"],
      additionalProperties: false,
    },
    run(args, ctx) {
      if (typeof args.public !== "boolean") throw new ToolError("public must be true or false");
      return send(ctx, "PUT", `${ctx.at}/public`, undefined, args.ranges === undefined ? { public: args.public } : { public: args.public, ranges: args.ranges });
    },
  },
  {
    name: "get_retention",
    manage: true,
    global: true,
    description:
      "How long each tier is kept (raw events, then 5m, 1h and 1d points), in days or null for forever: what is set here, and what applies after inheriting from the project and global settings.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: (_args, ctx) => send(ctx, "GET", `${ctx.at}/retention`),
  },
  {
    name: "set_retention",
    manage: true,
    global: true,
    destructive: true,
    description:
      "Sets how long each tier is kept, in whole days (raw from 0, the others from 1, at most 3650) or null for forever. Replaces what was set here; tiers left out inherit. Each tier must be kept at least as long as the one before. Shorter retention deletes older data.",
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        ["raw", "5m", "1h", "1d"].map((t) => [t, { type: ["integer", "null"], minimum: t === "raw" ? 0 : 1, maximum: 3650 }]),
      ),
      additionalProperties: false,
    },
    run(args, ctx) {
      const { bucket: _b, project: _p, global: _g, ...tiers } = args;
      return send(ctx, "PUT", `${ctx.at}/retention`, undefined, tiers);
    },
  },
];

interface RpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: any;
}

function reply(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function instructions(scope: McpScope): string {
  const reach =
    scope.kind === "bucket"
      ? `the bucket "${scope.name}"`
      : scope.kind === "project"
        ? `the project "${scope.name}" (buckets: ${scope.buckets.join(", ")}); pass bucket to act on one of them`
        : scope.kind === "multi"
          ? `${reachOf(scope)}; each tool takes bucket or project`
          : "every bucket and project, existing and new; list_buckets and list_projects name them, and each tool takes bucket or project";
  const verb = scope.access === "manage" ? "Product metrics you can read and manage" : "Read-only product metrics";
  const manage =
    scope.access === "manage"
      ? " To change what is watched, use create_stat, update_stat and reorder_stats; add_mark records a release or change; get_retention and set_retention control how long data is kept."
      : "";
  return `${verb} for ${reach}. Start with list_stats for the numbers the owner pinned, or list_events or success_rate, then breakdown and query_series; list_properties shows what an event can be split by, and breakdown's where drills into a property value; use list_marks to see what was changed when, compare_ranges or compare_periods to check whether a change helped, detect_anomalies for robust slot outliers, get_metric_correlations for aligned correlations, compare_before_after_deploy for evidence around a mark, find_stale_metrics to see what stopped reporting, and estimate_queue_completion to forecast when a gauge backlog will clear.${manage}`;
}

async function handle(msg: RpcRequest, scope: McpScope, call: McpCall): Promise<object | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id, -32600, "Invalid request");
  }
  const isNotification = !("id" in msg);
  if (isNotification) return null;
  const id = msg.id;
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return reply(id, {
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        serverInfo: { name: "opencounter", title: "OpenCounter", version: "0.1.0" },
        instructions: instructions(scope),
      });
    }
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, {
        tools: TOOLS.filter((t) => offered(t, scope)).map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: withTarget(tool, scope),
          annotations: tool.manage
            ? { readOnlyHint: false, destructiveHint: Boolean(tool.destructive), openWorldHint: false }
            : { readOnlyHint: true, openWorldHint: false },
          // MCP Apps; the flat key is the form older hosts read.
          ...(tool.chart ? { _meta: { ui: { resourceUri: CHART_URI }, "ui/resourceUri": CHART_URI } } : {}),
        })),
      });
    case "resources/list":
      return reply(id, {
        resources: [{ uri: CHART_URI, name: "chart", title: "OpenCounter chart", description: "Draws series, breakdowns, comparisons and web reports from a tool result.", mimeType: MCP_APP_MIME }],
      });
    case "resources/templates/list":
      return reply(id, { resourceTemplates: [] });
    case "resources/read": {
      if (msg.params?.uri !== CHART_URI) return rpcError(id, -32002, `Resource not found: ${String(msg.params?.uri)}`);
      return reply(id, {
        contents: [{ uri: CHART_URI, mimeType: MCP_APP_MIME, text: CHART_HTML, _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } } }],
      });
    }
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name && offered(t, scope));
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(msg.params?.name)}`);
      const args = msg.params?.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) return rpcError(id, -32602, "arguments must be an object");
      try {
        const target = tool.target ?? "any";
        let at = "";
        if (tool.global && args.global === true) {
          if (scope.kind !== "all") throw new ToolError("Only an all-scope key reaches the global setting");
          at = "settings";
        } else if (target !== "none") {
          at = resolve(args, scope, target);
        }
        const result = await tool.run(args, { scope, call, at });
        return reply(id, { content: [{ type: "text", text: tool.text ? tool.text(result) : JSON.stringify(result) }], structuredContent: result });
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        return reply(id, { content: [{ type: "text", text: err.message }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

/** Answers one POST body: a message or a batch. Returns null when nothing needs an answer (only notifications). */
export async function handleMcp(body: unknown, scope: McpScope, call: McpCall): Promise<unknown> {
  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, -32600, "Empty batch");
    const out = (await Promise.all(body.map((m) => handle(m, scope, call)))).filter((r) => r !== null);
    return out.length ? out : null;
  }
  return handle(body as RpcRequest, scope, call);
}

/** A tool's schema with the target arguments the scope calls for. */
function withTarget(tool: Tool, scope: McpScope): Record<string, unknown> {
  const extra = targetSchema(tool, scope);
  const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
  const required = [...(schema.required ?? []), ...extra.required];
  return { ...schema, properties: { ...schema.properties, ...extra.properties }, ...(required.length ? { required } : {}) };
}

export const MCP_PARSE_ERROR = rpcError(null, -32700, "Parse error");
