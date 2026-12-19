/**
 * A Model Context Protocol server at `/mcp`: stateless JSON-RPC over HTTP POST (the streamable
 * HTTP transport, answering with plain JSON). It takes a key, `ocr_…` for a bucket, `ocp_…` for a
 * project or `ocg_…` for everything, or an OAuth token standing for one, and every tool goes
 * through the REST endpoints as that key, so it gets exactly the access, checks and errors they
 * have. A read key gets the read tools; a manage key also adds and edits stats, marks, buckets,
 * projects and retention. No tool deletes a bucket or project, rotates an ingest key or touches keys.
 */

import type { KeyPrincipal } from "./authz";
import { CHART_HTML, CHART_URI, MCP_APP_MIME } from "./mcp-app";
import { MAX_PROJECT_BUCKETS } from "./projects";
import {
  QUEUE_COUNTER_METRICS,
  QUEUE_LOOKBACK_DEFAULT,
  forecastQueue,
  parseQueueLookback,
  queueInterval,
  type QueueCounterMetric,
  type QueueSeries,
} from "./queue";
import { STAT_COMPARISONS, STAT_DIRECTIONS, STAT_METRICS } from "./stats";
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

const TOOLS: Tool[] = [
  {
    name: "list_events",
    chart: true,
    description:
      "Every event name seen in the range with its type (counter, gauge or timing), totals, ok and fail counts, success rate, value sum and average, freshness (lastSeenAt, staleAt and state), uniques (unique visitors summed over the UTC days in the range, null when none were counted), and timing: for timing events, count, sum, mean and approximate histogram percentiles p50, p95 and p99 in ms (null for empty intervals or other types). Most used first.",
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
      "Counts over time for one event, or for all events when name is left out: total, ok, fail, success rate, value sum and average per point, plus a summary of the whole range. For a gauge, lastValue is the reading at the end of each point. For a timing event, each point and the summary carry timing: count, sum, mean, p50, p95, p99 (approximate histogram bin lower edges in ms, null when empty or incompatible), unit, histogram and bins. uniques is unique visitors (a person once per UTC day): per point with interval 1d in UTC, and summed over the days in the summary.",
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
      'Splits one event by failure reason (by: "reason") or by a property (by: "prop:<key>", read from raw events, so only as far back as they are kept; rawFrom says where they start). Reason rows give how many times each reason was sent; property rows also give ok, fail and success rate, and a null key counts events without the property. Property rows also give uniques, the distinct visitors with that value (a distinctId counts once in the range, an anonymous visitor once per UTC day; null when the bucket recorded none, and only since uniquesFrom), so per-person conversion is uniques of a where={\"variant\":...} success event over uniques of the exposure event. With a property, where narrows to events with given property values, so you can split several levels deep. source: \"archive\" reads raw events archived to R2 past retention instead (a single bucket only, and only when the deployment archives). Use list_properties to see which properties an event has.',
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
      "Page-view analytics over $pv events: pageviews and visitors in a summary, an aligned time series and breakdown rows. Dimensions: hostname, pathname, route, source, channel, referrer, utm_source, utm_medium, utm_campaign, utm_content, utm_term, country, region, browser, os, device, language, viewport, or prop:<key>; pass up to two in by for a bounded secondary breakdown. filters exact-match the same dimensions, custom properties keep their stored scalar type, and missing values are the Unknown group. Visitor semantics are explicit in visitorModel: anonymous visitors are daily-salted per UTC day, while a distinctId counts once in the report scope. coverage tells how far back raw events reach and whether archive objects filled older data; truncation and cost/cardinality errors mean the scope must be narrowed rather than partial aggregates trusted. In a project, per-bucket visitor counts add because visitor salts are bucket-scoped.",
    inputSchema: {
      type: "object",
      properties: {
        range: { ...RANGE, default: "24h" },
        from: { type: "string", description: "Absolute start as an ISO 8601 time or epoch milliseconds. Overrides the range start." },
        to: { type: "string", description: "Absolute end as an ISO 8601 time or epoch milliseconds. Defaults to now." },
        interval: { type: "string", enum: ["5m", "15m", "30m", "1h", "1d", "hour", "day"], description: "Point size. Defaults to 1h." },
        tz: { type: "string", description: "Fixed UTC offset for point boundaries, such as +08:00 or -05:00, or an IANA timezone such as America/New_York. Defaults to UTC." },
        timezone: { type: "string", description: "Alias of tz; pass one, not both." },
        metrics: { type: "array", items: { type: "string", enum: ["pageviews", "visitors"] }, minItems: 1, maxItems: 2, default: ["pageviews", "visitors"] },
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
          metrics: list(args, "metrics", 2),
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
    name: "list_properties",
    description:
      "The property keys sent with one event in the range, with how many events carried each, most used first. Read from raw events, so only as far back as they are kept (rawFrom). Pass where to see what is left to split by after narrowing, then use breakdown with by: \"prop:<key>\".",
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
      "The stats pinned on the dashboard, in their order: each a label someone chose and the number it saves (an event name, optional property values in where, status all, ok or fail, and metric: total, valueSum, valueAvg, lastValue for gauges, successRate, ok or fail), with its value over the range and a trend. successRate is ok / (ok + fail) from 0 to 1; valueAvg averages events carrying a value; lastValue is a gauge's latest reading. A missing value (empty denominator, no values, or no reading) is null, not zero. Start here to read the numbers the owner watches. In a project, each stat names its bucket. A stat with where counts raw events only; since is when that count starts when raw events do not reach back over the whole range. With compare, each stat also carries a comparison with a baseline window: its baseline value, the signed difference, the relative change for counts and sums (percentage points for successRate, never a relative percentage there), whether the movement is in the direction the stat calls better, and whether kept history covers both windows; a null baseline means there is nothing sound to compare with.",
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
      "Estimates when a gauge backlog will reach zero from a completion counter and an optional arrival counter. Reads the latest fresh backlog reading (fresh zero is valid, stale or missing is unavailable), derives average rates in units/second over the covered lookback window, and returns the net drain, remaining seconds and UTC completion timestamp. Without an arrival series the forecast assumes no new work arrives; when arrivals meet or exceed completions it reports non-draining. completionMetric and arrivalMetric select the numeric sum for each counter: \"total\" (default) sums explicit increments (type \"counter\", e.g. counter.increment; ordinary events count 1 each), while \"valueSum\" sums numeric value samples from legacy sample-style events.",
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
      const seriesByName = new Map(results);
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
      "Compares one event's metric over a range with a baseline, the way the dashboard compares pinned stats: total (default), valueSum, valueAvg, lastValue for gauges, successRate, ok or fail, with optional property filters in where and status all, ok or fail. Modes: previous (the equal period just before), yesterday or lastWeek (the same elapsed window a day or a week before, calendar days in timeZone), weekAverage (the average of the seven matching daily windows before). Returns both windows with their values and coverage, the absolute difference, the relative change for counts and sums (percentage points for successRate, never a relative percentage there), whether the movement is in the direction direction calls better (inferred from the metric and outcome when omitted), and caveats. A null baseline means there is nothing sound to compare with: incomplete or missing windows are never treated as zero, so a metric that just started reporting has no baseline until history reaches back far enough.",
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
      "Pins a stat on the dashboard: a label and the number it saves: an event name with optional property values (where), status all, ok or fail, and metric to aggregate. Metrics: total (default event count), valueSum, valueAvg, lastValue (gauges only), successRate, ok or fail. Metrics other than total need status all. Shown last; reorder_stats moves it.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", minLength: 1, maxLength: 60, description: "What the dashboard calls it, such as Failed checkouts." },
        name: NAME,
        where: WHERE,
        status: { type: "string", enum: ["all", "ok", "fail"], default: "all" },
        metric: { type: "string", enum: [...STAT_METRICS], default: "total", description: "What to compute: total event count (default), valueSum, valueAvg, lastValue for gauges, successRate from 0 to 1, ok or fail." },
        direction: { type: "string", enum: [...STAT_DIRECTIONS], description: "Which movement a comparison calls better: higher, lower or neutral. Inferred from the metric and outcome when omitted (failures fall, successes rise)." },
      },
      required: ["label", "name"],
      additionalProperties: false,
    },
    run: (args, ctx) =>
      send(ctx, "POST", `${ctx.at}/stats`, undefined, {
        label: str(args, "label"),
        name: str(args, "name"),
        where: args.where ?? undefined,
        status: str(args, "status"),
        metric: str(args, "metric"),
        direction: str(args, "direction"),
      }),
  },
  {
    name: "update_stat",
    target: "bucket",
    manage: true,
    description: "Changes a pinned stat's label, event, where, status, metric or direction. Fields left out stay as they are; list_stats gives the ids. Metrics other than total need status all; lastValue is only for gauges.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The stat's id, such as st_1a2b3c4d." },
        label: { type: "string", minLength: 1, maxLength: 60 },
        name: NAME,
        where: WHERE,
        status: { type: "string", enum: ["all", "ok", "fail"] },
        metric: { type: "string", enum: [...STAT_METRICS], description: "total, valueSum, valueAvg, lastValue (gauges only), successRate, ok or fail." },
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
    description: "Unpins a stat from the dashboard. The events it counted stay.",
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
  return `${verb} for ${reach}. Start with list_stats for the numbers the owner pinned, or list_events or success_rate, then breakdown and query_series; list_properties shows what an event can be split by, and breakdown's where drills into a property value; use list_marks to see what was changed when, compare_ranges or compare_periods to check whether a change helped, find_stale_metrics to see what stopped reporting, and estimate_queue_completion to forecast when a gauge backlog will clear.${manage}`;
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
