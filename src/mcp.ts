/**
 * A Model Context Protocol server at `/mcp`: stateless JSON-RPC over HTTP POST (the streamable
 * HTTP transport, answering with plain JSON). It takes a read-only key, `ocr_…` for a bucket or
 * `ocp_…` for a project, and every tool reads through the same endpoints that key can call.
 */

import { CHART_HTML, CHART_URI, MCP_APP_MIME } from "./mcp-app";

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/** Reads one of the key's endpoints (`names`, `series`, `breakdown`, `props`, `marks`, `stats`) and returns its JSON body. */
export type McpRead = (endpoint: "names" | "series" | "breakdown" | "props" | "marks" | "stats", params: Record<string, string>) => Promise<{ status: number; body: any }>;

export interface McpScope {
  kind: "bucket" | "project";
  name: string;
}

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Whether MCP Apps clients show the result as a chart. */
  chart?: boolean;
  run(args: Record<string, unknown>, read: McpRead): Promise<unknown>;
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

/** Drops parameters that were left out. */
function params(p: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(p).filter((e): e is [string, string] => e[1] !== undefined));
}

async function ok(read: McpRead, endpoint: Parameters<McpRead>[0], p: Record<string, string>) {
  const res = await read(endpoint, p);
  if (res.status >= 400) throw new ToolError(res.body?.error?.message ?? `Request failed with status ${res.status}`);
  return res.body;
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
      "Every event name seen in the range with its type (counter or gauge), totals, ok and fail counts, success rate, value sum and average, when it was last seen, and uniques: unique visitors summed over the UTC days in the range (null when none were counted). Most used first.",
    inputSchema: {
      type: "object",
      properties: { range: { ...RANGE, default: "7d" }, limit: { ...LIMIT(1000), default: 100 } },
      additionalProperties: false,
    },
    run: (args, read) => ok(read, "names", params({ range: str(args, "range", "7d"), limit: int(args, "limit") })),
  },
  {
    name: "query_series",
    chart: true,
    description:
      "Counts over time for one event, or for all events when name is left out: total, ok, fail, success rate, value sum and average per point, plus a summary of the whole range. For a gauge, lastValue is the reading at the end of each point. uniques is unique visitors (a person once per UTC day): per point with interval 1d in UTC, and summed over the days in the summary.",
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
    run: (args, read) =>
      ok(
        read,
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
    async run(args, read) {
      const limit = Number(int(args, "limit") ?? 50);
      if (limit < 1 || limit > 1000) throw new ToolError("limit must be from 1 to 1000");
      const body = await ok(read, "names", params({ range: str(args, "range", "7d"), limit: "1000" }));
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
    run(args, read) {
      const name = str(args, "name");
      if (!name) throw new ToolError("name is required");
      const source = str(args, "source");
      return ok(
        read,
        "breakdown",
        params({ name, by: str(args, "by", "reason"), where: where(args), range: str(args, "range", "7d"), limit: int(args, "limit"), source: source === "archive" ? source : undefined }),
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
    run(args, read) {
      const name = str(args, "name");
      if (!name) throw new ToolError("name is required");
      return ok(read, "props", params({ name, where: where(args), range: str(args, "range", "7d"), limit: int(args, "limit") }));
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
    run: (args, read) =>
      ok(read, "marks", params({ name: str(args, "name"), range: str(args, "range", "30d"), limit: int(args, "limit") })),
  },
  {
    name: "list_stats",
    description:
      "The stats pinned on the dashboard, in their order: each a label someone chose and the count it saves (an event name, optional property values in where, and status all, ok or fail), with its value over the range. Start here to read the numbers the owner watches. In a project, each stat names its bucket. A stat with where counts raw events only; since is when that count starts when raw events do not reach back over the whole range.",
    inputSchema: {
      type: "object",
      properties: { range: { ...RANGE, default: "24h" } },
      additionalProperties: false,
    },
    run: (args, read) => ok(read, "stats", params({ range: str(args, "range", "24h") })),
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
    async run(args, read) {
      const range = str(args, "range", "7d")!;
      const m = /^(\d{1,4})([mhd])$/.exec(range);
      const span = m ? Number(m[1]) * UNITS[m[2]!]! : 0;
      if (!span || span > 200 * UNITS.d!) throw new ToolError("range must look like 30m, 24h or 7d (at most 200d)");
      const now = Date.now();
      const name = str(args, "name");
      // The coarsest interval that still fits, so both summaries come from the same tier.
      const interval = span >= 2 * UNITS.d! ? "1d" : span >= 2 * UNITS.h! ? "1h" : "5m";
      const at = (from: number, to: number) =>
        ok(read, "series", params({ name, from: new Date(from).toISOString(), to: new Date(to).toISOString(), interval }));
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

async function handle(msg: RpcRequest, scope: McpScope, read: McpRead): Promise<object | null> {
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
        instructions: `Read-only product metrics for the ${scope.kind} "${scope.name}". Start with list_stats for the numbers the owner pinned, or list_events or success_rate, then breakdown and query_series; list_properties shows what an event can be split by, and breakdown's where drills into a property value; use list_marks to see what was changed when, and compare_ranges to check whether a change helped.`,
      });
    }
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, {
        tools: TOOLS.map(({ name, description, inputSchema, chart }) => ({
          name,
          description,
          inputSchema,
          annotations: { readOnlyHint: true, openWorldHint: false },
          // MCP Apps; the flat key is the form older hosts read.
          ...(chart ? { _meta: { ui: { resourceUri: CHART_URI }, "ui/resourceUri": CHART_URI } } : {}),
        })),
      });
    case "resources/list":
      return reply(id, {
        resources: [{ uri: CHART_URI, name: "chart", title: "OpenCounter chart", description: "Draws series, breakdowns and comparisons from a tool result.", mimeType: MCP_APP_MIME }],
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
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(msg.params?.name)}`);
      const args = msg.params?.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) return rpcError(id, -32602, "arguments must be an object");
      try {
        const result = await tool.run(args, read);
        return reply(id, { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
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
export async function handleMcp(body: unknown, scope: McpScope, read: McpRead): Promise<unknown> {
  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, -32600, "Empty batch");
    const out = (await Promise.all(body.map((m) => handle(m, scope, read)))).filter((r) => r !== null);
    return out.length ? out : null;
  }
  return handle(body as RpcRequest, scope, read);
}

export const MCP_PARSE_ERROR = rpcError(null, -32700, "Parse error");
