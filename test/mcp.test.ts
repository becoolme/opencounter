import { describe, expect, it, vi } from "vitest";
import { handleMcp, type McpCall, type McpScope } from "../src/mcp";
import { CHART_HTML } from "../src/mcp-app";
import { parseInterval } from "../src/store";
import { memoryStore } from "./memory-store";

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

function harness(
  scope: McpScope,
  deny = false,
  respond?: (query: Record<string, string>, body: ReturnType<typeof seriesBody>) => unknown,
) {
  const calls: { method: string; path: string; query?: Record<string, string>; body?: unknown }[] = [];
  const call: McpCall = async (method, path, query, body) => {
    calls.push({ method, path, query, body });
    if (deny && path.startsWith("buckets/other")) return { status: 403, body: { error: { message: "This key does not cover bucket \"other\"" } } };
    const query_ = query ?? {};
    const body_ = seriesBody(query_);
    return { status: 200, body: respond ? respond(query_, body_) : body_ };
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
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.UTC(2026, 11, 9, 12, 0, 0));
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
    } finally {
      vi.useRealTimers();
    }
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

  it("uses countsFrom from the series response and reports the shortened rate window partial", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.UTC(2026, 11, 9, 0, 0, 0));
      const { calls, invoke } = harness({ kind: "bucket", name: "q", access: "read" }, false, (query, body) => {
        if (query.name === "pending") return body;
        const to = Date.parse(query.to ?? "");
        const countsFrom = new Date(to - 300_000).toISOString();
        const total = query.name === "done" ? 1200 : 300;
        const points = body.points.map((point, i) => ({
          ...point,
          total: i === body.points.length - 1 ? total : 0,
          valueSum: i === body.points.length - 1 ? total : 0,
          valueCount: i === body.points.length - 1 ? 1 : 0,
        }));
        return { ...body, countsFrom, points, summary: { ...body.summary, total, valueSum: total } };
      });
      const result = await invoke("estimate_queue_completion", {
        backlog: "pending",
        completion: "done",
        arrival: "arrived",
        lookback: "10m",
      });
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent;
      expect(sc.coverage).toMatchObject({
        seconds: 300,
        requestedSeconds: 600,
        complete: false,
        partial: true,
        series: {
          completion: { complete: false, seconds: 300 },
          arrival: { complete: false, seconds: 300 },
        },
      });
      expect(sc.coverage.from).toBe(sc.coverage.series.completion.countsFrom);
      expect(sc).toMatchObject({
        status: "ok",
        completionRate: 4,
        arrivalRate: 1,
        netDrainRate: 3,
        estimatedRemainingSeconds: 300,
      });
      expect(calls).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("looks up earlier daily activity before deciding quiet slots are missing", async () => {
    const now = Date.UTC(2026, 11, 9, 0, 0, 0);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      const quietThenActive = (query: Record<string, string>, body: ReturnType<typeof seriesBody>) => {
        if (query.name !== "done" || query.interval === "1d") return body;
        const points = body.points.map((point, i) => ({
          ...point,
          total: i === body.points.length - 1 ? 1200 : 0,
          valueSum: i === body.points.length - 1 ? 1200 : 0,
          valueCount: i === body.points.length - 1 ? 1 : 0,
        }));
        return { ...body, points, summary: { ...body.summary, total: 1200, valueSum: 1200, valueCount: 1 } };
      };
      const missingEarlier = harness({ kind: "bucket", name: "q", access: "read" }, false, (query, body) => {
        if (query.name === "done" && query.interval === "1d") {
          return { ...body, points: body.points.map((point) => ({ ...point, total: 0, valueSum: 0, valueCount: 0 })) };
        }
        return quietThenActive(query, body);
      });
      const result = await missingEarlier.invoke("estimate_queue_completion", {
        backlog: "pending",
        completion: "done",
        lookback: "10m",
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        status: "ok",
        completionRate: 4,
        coverage: {
          from: new Date(now - 5 * 60_000).toISOString(),
          seconds: 300,
          requestedSeconds: 600,
          complete: false,
          partial: true,
          series: { completion: { from: new Date(now - 5 * 60_000).toISOString(), seconds: 300, complete: false } },
        },
      });
      const daily = missingEarlier.calls.filter((call) => call.query?.interval === "1d");
      expect(daily).toHaveLength(1);
      expect(daily[0]!.query).toMatchObject({
        name: "done",
        from: new Date(now - 86_400_000 - 400 * 86_400_000).toISOString(),
        to: new Date(now - 86_400_000).toISOString(),
      });

      const activeEarlier = harness({ kind: "bucket", name: "q", access: "read" }, false, (query, body) => {
        if (query.name === "done" && query.interval === "1d") {
          return { ...body, points: body.points.map((point) => ({ ...point, total: 10, valueSum: 10, valueCount: 1 })) };
        }
        return quietThenActive(query, body);
      });
      const activeResult = await activeEarlier.invoke("estimate_queue_completion", {
        backlog: "pending",
        completion: "done",
        lookback: "10m",
      });
      expect(activeResult.structuredContent).toMatchObject({
        status: "ok",
        completionRate: 2,
        coverage: { from: new Date(now - 10 * 60_000).toISOString(), seconds: 600, complete: true, partial: false },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps steady rates true over a real store at every minute offset in a slot", async () => {
    vi.useFakeTimers();
    try {
      for (let minuteOffset = 0; minuteOffset < 5; minuteOffset++) {
        const minute = 60_000;
        const slot = 300_000;
        const slotStart = Date.UTC(2026, 11, 9, 12, 0, 0);
        const now = slotStart + minuteOffset * minute + 59_000;
        vi.setSystemTime(now);
        const store = memoryStore();
        store.initialize("hash", now);
        const event = (name: string, type: "counter" | "gauge", value: number, ts: number) => ({
          name,
          type,
          value,
          ts,
          ok: null,
          reason: null,
          distinctId: null,
          props: null,
        });
        const firstNeeded = Math.floor((now - 60 * minute) / slot) * slot;
        const events = [];
        for (let at = firstNeeded; at < now; at += slot) {
          if (at + slot <= now) {
            events.push(event("done", "counter", 600, at + slot - 1_000), event("arrived", "counter", 300, at + slot - 1_000));
          } else {
            for (let ts = at; ts < now; ts += 1_000) {
              events.push(event("done", "counter", 2, ts), event("arrived", "counter", 1, ts));
            }
          }
        }
        events.push(event("pending", "gauge", 600, now));
        store.insert(events, now, false);
        const call: McpCall = async (_method, path, query) => {
          if (path !== "buckets/q/series") return { status: 404, body: { error: { message: "not found" } } };
          const interval = parseInterval(query?.interval ?? "");
          if (!query?.name || !query.from || !query.to || !interval) throw new Error("unexpected series query");
          return {
            status: 200,
            body: store.series({ name: query.name, from: Date.parse(query.from), to: Date.parse(query.to), interval, offsetMinutes: 0 }),
          };
        };
        const scope: McpScope = { kind: "bucket", name: "q", access: "read" };
        for (const [lookback, lookbackMs] of [
          ["5m", 5 * minute],
          ["15m", 15 * minute],
          ["1h", 60 * minute],
        ] as const) {
          const response = (await handleMcp(
            {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "estimate_queue_completion", arguments: { backlog: "pending", completion: "done", arrival: "arrived", lookback } },
            },
            scope,
            call,
          )) as any;
          const result = response.result;
          const measuredFrom = Math.floor((now - lookbackMs) / slot) * slot;
          expect(result.isError).toBeFalsy();
          expect(result.structuredContent.status).toBe("ok");
          expect(result.structuredContent.completionRate).toBeCloseTo(2, 5);
          expect(result.structuredContent.arrivalRate).toBeCloseTo(1, 5);
          expect(result.structuredContent.netDrainRate).toBeCloseTo(1, 5);
          expect(result.structuredContent.estimatedRemainingSeconds).toBeCloseTo(600, 3);
          expect(result.structuredContent.coverage).toMatchObject({
            from: new Date(measuredFrom).toISOString(),
            to: new Date(now).toISOString(),
            seconds: (now - measuredFrom) / 1000,
            requestedSeconds: lookbackMs / 1000,
            complete: true,
            partial: false,
          });
        }
      }
    } finally {
      vi.useRealTimers();
    }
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

describe("MCP chart view", () => {
  it("recognizes conversion reports before the generic web-report shape", () => {
    const conversionBranch = 's.goal && s.summary && typeof s.summary.conversions === "number" && Array.isArray(s.rows)';
    const webBranch = '"Web report" + (s.dimensions';
    expect(CHART_HTML).toContain("function conversion(s)");
    expect(CHART_HTML).toContain("Converted visitors");
    expect(CHART_HTML).toContain("visit conversion");
    expect(CHART_HTML.indexOf(conversionBranch)).toBeGreaterThan(-1);
    expect(CHART_HTML.indexOf(conversionBranch)).toBeLessThan(CHART_HTML.indexOf(webBranch));
  });
});
