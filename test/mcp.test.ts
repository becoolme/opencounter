import { describe, expect, it } from "vitest";
import { handleMcp, type McpCall, type McpScope } from "../src/mcp";

const SIZE: Record<string, number> = { "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "1d": 86_400_000 };

function seriesBody(query: Record<string, string>) {
  const from = Date.parse(query.from!);
  const to = Date.parse(query.to!);
  const interval = query.interval ?? "5m";
  const size = SIZE[interval]!;
  const start = Math.floor(from / size) * size;
  const count = Math.max(1, Math.ceil((to - start) / size));
  const name = query.name!;
  const gauge = name === "pending";
  const total = gauge ? 0 : name === "done" ? 1200 : 300;
  const points = Array.from({ length: count }, (_, i) => ({
    start: new Date(start + i * size).toISOString(),
    total: total / count,
    valueSum: total / count,
    valueCount: gauge ? 0 : 1,
    lastValue: gauge ? 900 : null,
  }));
  return {
    type: gauge ? "gauge" : "counter",
    interval,
    resolution: "5m",
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    state: "fresh",
    expectedIntervalMs: 300_000,
    graceMs: 0,
    lastSeenAt: new Date(to - 1_000).toISOString(),
    staleAt: new Date(to + 300_000).toISOString(),
    points,
    summary: {
      total,
      valueSum: total,
      valueCount: gauge ? 0 : 1,
      lastValue: gauge ? 900 : null,
      submissionCount: null,
    },
  };
}

function harness(scope: McpScope, deny = false) {
  const calls: { method: string; path: string; query?: Record<string, string>; body?: unknown }[] = [];
  const call: McpCall = async (method, path, query, body) => {
    calls.push({ method, path, query, body });
    if (deny && path.startsWith("buckets/other")) return { status: 403, body: { error: { message: "This key does not cover bucket \"other\"" } } };
    return { status: 200, body: seriesBody(query ?? {}) };
  };
  const rpc = (method: string, params?: unknown) => handleMcp({ jsonrpc: "2.0", id: 1, method, params }, scope, call) as Promise<any>;
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const res = await rpc("tools/call", { name, arguments: args });
    return res.result;
  };
  return { calls, rpc, invoke };
}

describe("estimate_queue_completion MCP tool", () => {
  it("is a read-only tool that reads only aligned series and returns a structured forecast", async () => {
    const scope: McpScope = { kind: "bucket", name: "q", access: "read" };
    const { calls, rpc, invoke } = harness(scope);
    const list = await rpc("tools/list");
    const tool = list.result.tools.find((t: { name: string }) => t.name === "estimate_queue_completion");
    expect(tool).toBeDefined();
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
    expect(tool.description).toMatch(/valueSum/);
    expect(tool.description).toMatch(/explicit increment/i);
    expect(tool.inputSchema.required).toEqual(["backlog", "completion"]);

    const result = await invoke("estimate_queue_completion", {
      backlog: "pending",
      completion: "done",
      arrival: "arrived",
      lookback: "10m",
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: "ok",
      available: true,
      backlog: 900,
      completionRate: 2,
      arrivalRate: 0.5,
      netDrainRate: 1.5,
      estimatedRemainingSeconds: 600,
    });
    expect(result.structuredContent.coverage).toMatchObject({ seconds: 600, requestedSeconds: 600, complete: true, partial: false });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ backlog: 900, estimatedRemainingSeconds: 600 });

    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.method).toBe("GET");
      expect(c.path).toBe("buckets/q/series");
      expect(c.body).toBeUndefined();
      expect(c.query?.name).toBeTruthy();
    }
    // All rate series are read over one identical window and interval, and nothing touches raw events or writes.
    expect(new Set(calls.map((c) => `${c.query?.from}|${c.query?.to}|${c.query?.interval}`)).size).toBe(1);
    expect(calls.every((c) => !c.path.includes("/events"))).toBe(true);
  });

  it("reuses one series call when two labels name the same event and accepts the range alias", async () => {
    const { calls, invoke } = harness({ kind: "bucket", name: "q", access: "read" });
    const result = await invoke("estimate_queue_completion", {
      backlog: "pending",
      completion: "done",
      arrival: "done",
      range: "10m",
    });
    expect(result.structuredContent.status).toBe("non_draining");
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map((c) => c.query?.name))).toEqual(new Set(["pending", "done"]));
  });

  it("validates inputs and denies cross-bucket or out-of-scope targets", async () => {
    const bucket = harness({ kind: "bucket", name: "q", access: "read" });
    expect((await bucket.invoke("estimate_queue_completion", { backlog: "pending", completion: "done", lookback: "31d" })).isError).toBe(true);
    expect((await bucket.invoke("estimate_queue_completion", { backlog: "pending", completion: "done", completionMetric: "sum" })).isError).toBe(true);
    expect((await bucket.invoke("estimate_queue_completion", { backlog: "pending" })).isError).toBe(true);
    expect((await bucket.invoke("estimate_queue_completion", { backlog: "pending", completion: "done", lookback: "1h", range: "2h" })).isError).toBe(true);
    expect((await bucket.invoke("estimate_queue_completion", { backlog: "pending", completion: "done", bucket: "other" })).isError).toBe(true);
    expect(bucket.calls).toHaveLength(0);

    // A project key naming a bucket outside its project is refused by the REST scope check.
    const project = harness({ kind: "project", name: "p", buckets: ["q"], access: "read" }, true);
    const denied = await project.invoke("estimate_queue_completion", { backlog: "pending", completion: "done", bucket: "other" });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toMatch(/does not cover/);
    expect(project.calls.every((c) => c.method === "GET" && c.path.startsWith("buckets/"))).toBe(true);
  });
});
