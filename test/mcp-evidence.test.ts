import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMcp, type McpCall, type McpScope } from "../src/mcp";
import type { NormalizedEvent } from "../src/validate";
import { memoryStore } from "./memory-store";

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const HOUR = 3_600_000;
const SIZE: Record<string, number> = { "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": HOUR, "1d": 86_400_000 };

function point(start: number, total: number | null) {
  const value = total ?? 0;
  return {
    start: new Date(start).toISOString(),
    total: value,
    ok: value,
    fail: 0,
    successRate: total === null ? null : 1,
    valueSum: value,
    valueCount: total === null ? 0 : 1,
    valueAvg: total,
    lastValue: total,
    submissionCount: total === null ? 0 : 1,
    uniques: null,
    timing: null,
  };
}

function seriesBody(query: Record<string, string>, valueAt: (at: number) => number | null, omit: Set<number> = new Set(), countsFrom: string | null = null, actual?: string) {
  const interval = actual ?? query.interval ?? "1h";
  const size = SIZE[interval]!;
  const from = Date.parse(query.from!);
  const to = Date.parse(query.to!);
  const first = Math.floor(from / size) * size;
  const points = [];
  for (let at = first; at < to; at += size) {
    if (!omit.has(at)) points.push(point(at, valueAt(at)));
  }
  return {
    type: "counter",
    interval,
    resolution: "5m",
    countsFrom,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    state: "fresh",
    expectedIntervalMs: HOUR,
    graceMs: 0,
    lastSeenAt: new Date(to - 1_000).toISOString(),
    staleAt: new Date(to + HOUR).toISOString(),
    points,
    summary: { total: 0, ok: 0, fail: 0, successRate: null, valueSum: 0, valueCount: 0, valueAvg: null, lastValue: null },
  };
}

function harness(options: {
  scope?: McpScope;
  values?: Record<string, (at: number) => number | null>;
  omit?: Record<string, Set<number>>;
  marks?: any[];
  denyPrefix?: string;
  chartValues?: ((at: number) => number | null)[];
  chartLimitedFrom?: string | null;
  countsFrom?: string | null;
  actualInterval?: string;
}) {
  const scope = options.scope ?? { kind: "bucket", name: "app", access: "read" };
  const calls: { method: string; path: string; query?: Record<string, string>; body?: unknown }[] = [];
  const call: McpCall = async (method, path, query, body) => {
    calls.push({ method, path, query, body });
    if (options.denyPrefix && path.startsWith(options.denyPrefix)) {
      return { status: 403, body: { error: { message: "This key does not cover that target" } } };
    }
    if (path.endsWith("/marks")) return { status: 200, body: { marks: options.marks ?? [] } };
    if (path.endsWith("/charts/data")) {
      const chart = (body as any)?.charts?.[0];
      const rows = (chart?.series ?? []).map((spec: any, index: number) => {
        const valueAt = options.chartValues?.[index] ?? (() => 0);
        const base = seriesBody(query ?? {}, valueAt, new Set(), options.countsFrom ?? null);
        return {
          key: `s${index}`,
          event: spec.name,
          label: spec.name,
          color: null,
          axis: "left",
          metric: spec.metric,
          unit: "events",
          type: "counter",
          source:
            Object.keys(spec.where ?? {}).length > 0 || spec.status === "none" ||
            (spec.status !== "all" && ["valueAvg", "valueSum", "lastValue"].includes(spec.metric))
              ? "raw"
              : "rollup",
          truncated: false,
          limitedFrom: options.chartLimitedFrom ?? null,
          points: base.points.map((p) => ({ start: p.start, value: p.total, total: p.total })),
          summary: { value: null, total: null },
        };
      });
      const interval = query?.interval ?? "1h";
      return {
        status: 200,
        body: {
          interval,
          resolution: "5m",
          countsFrom: options.countsFrom ?? null,
          from: query?.from,
          to: query?.to,
          rawFrom: query?.from,
          missing: [],
          charts: [{ title: chart?.title, kind: chart?.kind, series: chart?.series, data: { interval, resolution: "5m", countsFrom: options.countsFrom ?? null, from: query?.from, to: query?.to, rawFrom: query?.from, series: rows, capped: false } }],
        },
      };
    }
    if (path.endsWith("/series")) {
      const name = query?.name ?? "";
      const valueAt = options.values?.[name] ?? (() => 0);
      return { status: 200, body: seriesBody(query ?? {}, valueAt, options.omit?.[name] ?? new Set(), options.countsFrom ?? null, options.actualInterval) };
    }
    return { status: 404, body: { error: { message: `No mock for ${path}` } } };
  };
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const res = (await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, scope, call)) as any;
    return res.result;
  };
  const list = async () => (await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, scope, call)) as any;
  return { calls, invoke, list };
}

const at = (day: number, hour: number) => Date.UTC(2026, 11, day, hour, 0, 0);

describe("evidence MCP tools", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("lists the three tools as read-only with bounded explicit inputs", async () => {
    const { list } = harness({});
    const res = await list();
    for (const name of ["detect_anomalies", "get_metric_correlations", "compare_before_after_deploy"]) {
      const tool = res.result.tools.find((t: { name: string }) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool.annotations).toMatchObject({ readOnlyHint: true });
      expect(tool.description).toMatch(/missing|coverage|causation/i);
    }
    const correlation = res.result.tools.find((t: { name: string }) => t.name === "get_metric_correlations");
    expect(correlation.inputSchema.properties.series.maxItems).toBe(5);
  });

  it("detects a planted drop against matched historical slots and reports evidence", async () => {
    const currentFrom = NOW - 4 * HOUR;
    const planted = at(18, 11);
    const { invoke, calls } = harness({
      values: {
        signups: (t) => (t >= currentFrom && t === planted ? 20 : 100),
      },
    });
    const result = await invoke("detect_anomalies", { name: "signups", range: "4h", history: "7d", interval: "1h", minHistory: 3 });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent;
    expect(out).toMatchObject({
      status: "ok",
      name: "signups",
      metric: "total",
      unit: "events",
      method: { baseline: "median", scale: "median-absolute-deviation", minHistory: 3 },
      window: { interval: "1h", resolution: "5m" },
    });
    expect(out.summary).toMatchObject({ completedSlots: 4, evaluated: 4, anomalies: 1, partialCurrentSlots: 0 });
    const anomaly = out.points.find((p: any) => p.status === "anomaly");
    expect(anomaly).toMatchObject({
      start: new Date(planted).toISOString(),
      value: 20,
      direction: "decrease",
      delta: -80,
      score: null,
      baseline: { median: 100, mad: 0, samples: 7, expectedSamples: 7, missingSamples: 0, zeroVariance: true },
    });
    expect(anomaly.explanation).toMatch(/All matched samples are equal/);
    expect(out.points).toHaveLength(1);
    expect(out.summary.normal).toBe(3);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", path: "buckets/app/series" });

    const suppressed = await invoke("detect_anomalies", { name: "signups", range: "4h", history: "7d", interval: "1h", minHistory: 3, minAbsoluteChange: 100 });
    expect(suppressed.structuredContent.summary).toMatchObject({ evaluated: 4, anomalies: 0 });
  });

  it("scores a planted drop against a varying median/MAD baseline", async () => {
    const currentFrom = NOW - 4 * HOUR;
    const planted = at(18, 11);
    const baseline = [90, 100, 110, 100, 95, 105, 100];
    const { invoke } = harness({
      values: {
        signups: (t) => {
          if (t >= currentFrom) return t === planted ? 60 : 100;
          const dayAgo = Math.round((planted - t) / 86_400_000);
          return t % 86_400_000 === planted % 86_400_000 && dayAgo >= 1 && dayAgo <= 7 ? baseline[dayAgo - 1]! : 100;
        },
      },
    });
    const result = await invoke("detect_anomalies", { name: "signups", range: "4h", history: "7d", interval: "1h", minHistory: 3 });
    const anomaly = result.structuredContent.points.find((p: any) => p.start === new Date(planted).toISOString());
    expect(anomaly).toMatchObject({ status: "anomaly", value: 60, direction: "decrease", delta: -40, baseline: { median: 100, mad: 5, zeroVariance: false } });
    expect(anomaly.score).toBeCloseTo(-5.392);
  });

  it("does not flag constant data and explains the zero-width robust baseline", async () => {
    const { invoke } = harness({ values: { signups: () => 100 } });
    const result = await invoke("detect_anomalies", { name: "signups", range: "4h", history: "7d", interval: "1h", minHistory: 3, includeNormal: true });
    const out = result.structuredContent;
    expect(out.status).toBe("ok");
    expect(out.points).toHaveLength(4);
    expect(out.summary.anomalies).toBe(0);
    expect(out.points.every((p: any) => p.status === "normal" && p.baseline.zeroVariance)).toBe(true);
    expect(out.points[0].explanation).toMatch(/constant matched baseline/);
  });

  it("reports missing current and historical samples instead of treating them as zero", async () => {
    const currentMissing = at(18, 11);
    const historicalMissing = new Set([at(17, 10), at(16, 10), at(15, 10), at(14, 10), at(13, 10)]);
    const omit = new Set([currentMissing, ...historicalMissing]);
    const { invoke } = harness({ values: { signups: () => 100 }, omit: { signups: omit } });
    const result = await invoke("detect_anomalies", { name: "signups", range: "4h", history: "7d", interval: "1h", minHistory: 3 });
    const out = result.structuredContent;
    const missingCurrent = out.points.find((p: any) => p.start === new Date(currentMissing).toISOString());
    expect(missingCurrent).toMatchObject({ status: "unavailable", reason: "missing_current_point" });
    expect(missingCurrent.explanation).toMatch(/left out rather than treated as zero/);
    const shortHistory = out.points.find((p: any) => p.start === new Date(at(18, 10)).toISOString());
    expect(shortHistory).toMatchObject({ status: "unavailable", reason: "insufficient_history" });
    expect(shortHistory.baseline).toMatchObject({ samples: 2, missingSamples: 5, expectedSamples: 7 });
    expect(out.summary).toMatchObject({ missingCurrentSamples: 1, insufficientHistory: 1 });
  });

  it("excludes a partial current slot and a partial range-edge slot", async () => {
    vi.setSystemTime(NOW + 30 * 60_000);
    const { invoke } = harness({ values: { signups: () => 100 } });
    const result = await invoke("detect_anomalies", { name: "signups", range: "4h", history: "7d", interval: "1h", minHistory: 3 });
    const out = result.structuredContent;
    expect(out.summary).toMatchObject({ completedSlots: 3, partialCurrentSlots: 1, rangeEdgeSlots: 1 });
    expect(out.window.analyzed).toEqual({ from: new Date(at(18, 9)).toISOString(), to: new Date(at(18, 12)).toISOString() });
  });

  it("returns known positive and negative Pearson correlations with full coverage", async () => {
    const first = NOW - 4 * HOUR;
    const step = (t: number) => Math.floor((t - first) / HOUR) + 1;
    const { invoke } = harness({
      values: {
        ready_ips: (t) => step(t),
        proxy_success: (t) => 2 * step(t),
        proxy_403: (t) => 10 - step(t),
      },
    });
    const result = await invoke("get_metric_correlations", {
      series: [{ name: "ready_ips" }, { name: "proxy_success" }, { name: "proxy_403" }],
      range: "4h",
      interval: "1h",
    });
    const out = result.structuredContent;
    expect(out).toMatchObject({ status: "ok", method: { name: "pearson", coefficientUnit: "unitless", minPairs: 3 } });
    expect(out.series.map((s: any) => s.unit)).toEqual(["events", "events", "events"]);
    expect(out.correlations.map((c: any) => [c.left.name, c.right.name, c.coefficient])).toEqual([
      ["ready_ips", "proxy_success", 1],
      ["ready_ips", "proxy_403", -1],
      ["proxy_success", "proxy_403", -1],
    ]);
    for (const c of out.correlations) expect(c).toMatchObject({ pairedSampleCount: 4, slotCount: 4, coverage: 1, excludedGaps: [] });
  });

  it("uses the aligned chart contract for Webshare property-filtered 403 and success series", async () => {
    const first = NOW - 4 * HOUR;
    const step = (t: number) => Math.floor((t - first) / HOUR) + 1;
    const { invoke, calls } = harness({
      chartValues: [(t) => step(t), (t) => 2 * step(t), (t) => 10 - step(t)],
    });
    const result = await invoke("get_metric_correlations", {
      series: [
        { name: "ready_ips", metric: "lastValue" },
        { name: "fetch", metric: "fail", where: { provider: "webshare", status: 403 } },
        { name: "fetch", metric: "ok", where: { provider: "webshare" } },
      ],
      range: "4h",
      interval: "1h",
    });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent;
    expect(out.status).toBe("ok");
    expect(out.causation).toBe("not-established");
    expect(out.caveats.join(" ")).toMatch(/not causation/);
    expect(out.series).toMatchObject([
      { name: "ready_ips", metric: "lastValue", source: "rollup" },
      { name: "fetch", metric: "fail", where: { provider: "webshare", status: 403 }, source: "raw" },
      { name: "fetch", metric: "ok", where: { provider: "webshare" }, source: "raw" },
    ]);
    expect(out.correlations[0]).toMatchObject({ coefficient: 1, pairedSampleCount: 4, coverage: 1 });
    expect(out.correlations[1]).toMatchObject({ coefficient: -1, pairedSampleCount: 4, coverage: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", path: "buckets/app/charts/data" });
    expect((calls[0]!.body as any).charts[0].series[1]).toMatchObject({ name: "fetch", metric: "fail", where: { provider: "webshare", status: 403 } });
    expect(calls.some((c) => c.path.endsWith("/series"))).toBe(false);
  });

  it("uses the chart contract for an outcome filter even without property filters", async () => {
    const first = NOW - 4 * HOUR;
    const step = (t: number) => Math.floor((t - first) / HOUR) + 1;
    const { invoke, calls } = harness({ chartValues: [(t) => step(t), (t) => 2 * step(t)] });
    const result = await invoke("get_metric_correlations", {
      series: [
        { name: "api_request", metric: "total", status: "ok" },
        { name: "worker_run", metric: "total" },
      ],
      range: "4h",
      interval: "1h",
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.series[0]).toMatchObject({ name: "api_request", metric: "total", status: "ok", source: "rollup" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", path: "buckets/app/charts/data" });
    expect((calls[0]!.body as any).charts[0].series[0]).toMatchObject({ name: "api_request", metric: "total", status: "ok" });
  });

  it("reports correlation gaps, constant inputs and too few pairs as unavailable", async () => {
    const first = NOW - 4 * HOUR;
    const oneMissing = new Set([first + HOUR]);
    const twoMissing = new Set([first + 2 * HOUR, first + 3 * HOUR]);
    const { invoke } = harness({
      values: {
        changing: (t) => Math.floor((t - first) / HOUR) + 1,
        constant: () => 7,
        sparse: (t) => Math.floor((t - first) / HOUR) + 2,
      },
      omit: { changing: oneMissing, sparse: twoMissing },
    });
    const result = await invoke("get_metric_correlations", {
      series: [{ name: "changing" }, { name: "constant" }, { name: "sparse" }],
      range: "4h",
      interval: "1h",
    });
    const out = result.structuredContent;
    const constantPair = out.correlations.find((c: any) => c.right.name === "constant");
    expect(constantPair).toMatchObject({ status: "unavailable", unavailableReason: "constant_input", coefficient: null, pairedSampleCount: 3 });
    expect(constantPair.constant).toEqual({ left: false, right: true });
    expect(constantPair.excludedGaps[0]).toMatchObject({ slots: 1, reasons: ["missing-left-point"] });
    const sparsePair = out.correlations.find((c: any) => c.right.name === "sparse");
    expect(sparsePair).toMatchObject({ status: "unavailable", unavailableReason: "too_few_pairs", coefficient: null });
    expect(sparsePair.pairedSampleCount).toBeLessThan(3);
    expect(constantPair.incompleteCoverageSlotCount).toBe(0);
    expect(sparsePair.incompleteCoverageSlotCount).toBe(0);
    expect(out.status).toBe("unavailable");
  });

  it("compares equal completed windows around a deployment, excludes warm-up and reports overlapping releases", async () => {
    const deployAt = at(18, 8);
    const overlappingAt = at(18, 10);
    const { invoke } = harness({
      values: {
        signups: (t) => {
          const hour = Math.floor(t / HOUR) * HOUR;
          if (hour === at(18, 8)) return 500; // inside the warm-up and excluded
          return hour < at(18, 8) ? 100 : 50;
        },
      },
      marks: [
        { id: "mk_deploy", at: new Date(deployAt).toISOString(), title: "Deploy billing", note: null, name: null, url: null },
        { id: "mk_followup", at: new Date(overlappingAt).toISOString(), title: "Follow-up release", note: null, name: null, url: null },
      ],
    });
    const result = await invoke("compare_before_after_deploy", {
      id: "mk_deploy",
      name: "signups",
      window: "4h",
      warmup: "1h",
      interval: "1h",
    });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent;
    expect(out).toMatchObject({ status: "ok", causation: "not-established", unit: "events" });
    expect(out.windows.before.compared).toEqual({ from: new Date(at(18, 5)).toISOString(), to: new Date(at(18, 8)).toISOString() });
    expect(out.windows.after.compared).toEqual({ from: new Date(at(18, 9)).toISOString(), to: new Date(at(18, 12)).toISOString() });
    expect(out.before).toMatchObject({ value: 300, samples: 3, slots: { expected: 3, present: 3, missing: 0 } });
    expect(out.after).toMatchObject({ value: 150, samples: 3, slots: { expected: 3, present: 3, missing: 0 } });
    expect(out.comparison).toMatchObject({ baseline: 300, difference: -150, unit: "percent", incomplete: false });
    expect(out.comparison.relative).toBeCloseTo(-0.5);
    expect(out.coverage).toMatchObject({ requestedSlots: 4, comparedSlots: 3, wallClock: "partial", complete: false });
    expect(out.overlappingDeployments).toHaveLength(1);
    expect(out.overlappingDeployments[0]).toMatchObject({ id: "mk_followup", windows: ["after"] });
    expect(out.caveats.join(" ")).toMatch(/does not establish causation/);
    expect(out.caveats.join(" ")).toMatch(/Only 3 of 4/);
  });

  it("reads deployment evidence through an authorized project scope", async () => {
    const scope: McpScope = { kind: "project", name: "shop", buckets: ["app"], access: "read" };
    const deploy = at(18, 8);
    const { invoke, calls } = harness({
      scope,
      values: { signups: () => 10 },
      marks: [{ id: "mk_project", at: new Date(deploy).toISOString(), title: "Project deploy", project: "shop" }],
    });
    const result = await invoke("compare_before_after_deploy", { id: "mk_project", name: "signups", window: "2h", interval: "1h" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.status).toBe("ok");
    expect(calls.map((c) => c.path)).toEqual(["projects/shop/marks", "projects/shop/series"]);
  });

  it("refuses marks outside the key's authorized target", async () => {
    const scope: McpScope = { kind: "project", name: "shop", buckets: ["app"], access: "read" };
    const { invoke, calls } = harness({ scope, denyPrefix: "buckets/other" });
    const result = await invoke("compare_before_after_deploy", { bucket: "other", id: "mk_deploy", name: "signups", window: "4h" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/does not cover/);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", path: "buckets/other/marks" });
  });

  it("explains current slots that precede aggregate coverage instead of calling their values missing", async () => {
    const { invoke } = harness({ values: { fetch: () => 10 }, countsFrom: new Date(NOW - 2 * HOUR).toISOString() });
    const result = await invoke("detect_anomalies", { name: "fetch", metric: "total", range: "4h", history: "2d", interval: "1h", minHistory: 2 });
    expect(result.isError).toBeFalsy();
    const preCoverage = result.structuredContent.points.find((p: any) => Date.parse(p.end) <= NOW - 2 * HOUR);
    expect(preCoverage).toMatchObject({ status: "unavailable", reason: "incomplete_current_coverage", value: null });
    expect(preCoverage.explanation).toMatch(/Aggregate coverage does not reach/);
  });

  it("does not count slots before aggregate coverage as zero anomaly history", async () => {
    const { invoke } = harness({ values: { fetch: () => 10 }, countsFrom: new Date(at(15, 12)).toISOString() });
    const result = await invoke("detect_anomalies", { name: "fetch", metric: "total", range: "24h", history: "7d", interval: "1h", minHistory: 3 });
    expect(result.isError).toBeFalsy();
    const first = result.structuredContent.points[0];
    expect(first).toMatchObject({ status: "unavailable", reason: "insufficient_history" });
    expect(first.baseline).toMatchObject({ samples: 2, expectedSamples: 7, missingSamples: 5 });
    expect(result.structuredContent.window.countsFrom).toBe(new Date(at(15, 12)).toISOString());
  });

  it("treats pre-coverage slots as correlation gaps rather than zero pairs", async () => {
    const first = NOW - 4 * HOUR;
    const linear = (t: number) => Math.floor((t - first) / HOUR) + 1;
    const { invoke } = harness({
      values: { one: linear, two: (t) => 2 * linear(t) },
      countsFrom: new Date(NOW - 2 * HOUR).toISOString(),
    });
    const result = await invoke("get_metric_correlations", {
      series: [{ name: "one" }, { name: "two" }],
      range: "4h",
      interval: "1h",
    });
    const pair = result.structuredContent.correlations[0];
    expect(pair).toMatchObject({ status: "unavailable", unavailableReason: "too_few_pairs", pairedSampleCount: 2, slotCount: 4, coverage: 0.5 });
    expect(pair.excludedGaps[0].reasons).toEqual(["incomplete-left-coverage", "incomplete-right-coverage"]);
    expect(result.structuredContent.series[0].countsFrom).toBe(new Date(NOW - 2 * HOUR).toISOString());
  });

  it("suppresses a deployment baseline when retention does not cover the before window", async () => {
    const deploy = NOW - 2 * HOUR;
    const { invoke } = harness({
      values: { deploys: () => 10 },
      countsFrom: new Date(NOW - 3 * HOUR).toISOString(),
      marks: [{ id: "mk_cov", at: new Date(deploy).toISOString(), title: "Retention boundary" }],
    });
    const result = await invoke("compare_before_after_deploy", { id: "mk_cov", name: "deploys", metric: "total", window: "2h", interval: "1h" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.status).toBe("ok");
    expect(result.structuredContent.before).toMatchObject({ value: null, coverage: 0.5, complete: false, slots: { expected: 2, present: 1, missing: 1 } });
    expect(result.structuredContent.comparison).toMatchObject({ baseline: null, difference: null, incomplete: true });
    expect(result.structuredContent.coverage).toMatchObject({ complete: false, countsFrom: new Date(NOW - 3 * HOUR).toISOString() });
  });

  it("excludes partial correlation edge slots instead of treating them as complete", async () => {
    vi.setSystemTime(NOW + 30 * 60_000);
    const first = NOW - 4 * HOUR;
    const linear = (t: number) => Math.floor(t / HOUR) - Math.floor(first / HOUR) + 1;
    const { invoke } = harness({ values: { one: linear, two: (t) => 3 * linear(t) } });
    const result = await invoke("get_metric_correlations", {
      series: [{ name: "one" }, { name: "two" }],
      range: "4h",
      interval: "1h",
    });
    const pair = result.structuredContent.correlations[0];
    expect(pair).toMatchObject({ status: "ok", coefficient: 1, pairedSampleCount: 3, slotCount: 5, partialSlotCount: 2, coverage: 0.6 });
    expect(result.structuredContent.window.aligned).toEqual({ from: new Date(at(18, 8)).toISOString(), to: new Date(at(18, 13)).toISOString() });
    expect(pair.excludedGaps).toHaveLength(2);
    expect(pair.excludedGaps[0].reasons).toEqual(["partial-left-slot", "partial-right-slot"]);
    expect(pair.excludedGaps[1].reasons).toEqual(["partial-left-slot", "partial-right-slot"]);
  });

  it("does not apply rollup coverage horizons to raw-backed filtered correlation series", async () => {
    const first = NOW - 4 * HOUR;
    const linear = (t: number) => Math.floor((t - first) / HOUR) + 1;
    const { invoke } = harness({
      countsFrom: new Date(NOW - 2 * HOUR).toISOString(),
      chartValues: [linear, (t) => 2 * linear(t)],
    });
    const result = await invoke("get_metric_correlations", {
      range: "4h",
      interval: "1h",
      series: [
        { name: "one", where: { provider: "webshare" } },
        { name: "two", where: { provider: "webshare" } },
      ],
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.correlations[0]).toMatchObject({ status: "ok", coefficient: 1, pairedSampleCount: 4, incompleteCoverageSlotCount: 0 });
  });

  it("marks raw-truncated correlation slots as incomplete coverage", async () => {
    const first = NOW - 4 * HOUR;
    const linear = (t: number) => Math.floor((t - first) / HOUR) + 1;
    const limited = new Date(NOW - 2 * HOUR).toISOString();
    const { invoke } = harness({ chartValues: [linear, (t) => 2 * linear(t)], chartLimitedFrom: limited });
    const result = await invoke("get_metric_correlations", {
      range: "4h",
      interval: "1h",
      series: [
        { name: "one", where: { provider: "webshare" } },
        { name: "two", where: { provider: "webshare" } },
      ],
    });
    const pair = result.structuredContent.correlations[0];
    expect(pair).toMatchObject({ status: "unavailable", unavailableReason: "too_few_pairs", pairedSampleCount: 2, incompleteCoverageSlotCount: 2 });
    expect(pair.excludedGaps[0].reasons).toEqual(["incomplete-left-coverage", "incomplete-right-coverage"]);
    expect(result.structuredContent.series[0].limitedFrom).toBe(limited);
  });

  it("keeps filtered correlations to one authorized bucket while plain series can use a project", async () => {
    const scope: McpScope = { kind: "project", name: "shop", buckets: ["app"], access: "read" };
    const first = NOW - 4 * HOUR;
    const linear = (t: number) => Math.floor((t - first) / HOUR) + 1;
    const { invoke, calls } = harness({ scope, values: { one: linear, two: (t) => 2 * linear(t) } });
    const plain = await invoke("get_metric_correlations", { series: [{ name: "one" }, { name: "two" }], range: "4h", interval: "1h" });
    expect(plain.isError).toBeFalsy();
    expect(calls.every((c) => c.path === "projects/shop/series")).toBe(true);

    const filtered = await invoke("get_metric_correlations", {
      series: [{ name: "one" }, { name: "two", where: { provider: "webshare" } }],
      range: "4h",
      interval: "1h",
    });
    expect(filtered.isError).toBe(true);
    expect(filtered.content[0].text).toMatch(/pass one of the project's buckets as bucket/i);

    const bucketed = await invoke("get_metric_correlations", {
      bucket: "app",
      series: [{ name: "one" }, { name: "two", where: { provider: "webshare" } }],
      range: "4h",
      interval: "1h",
    });
    expect(bucketed.isError).toBeFalsy();
    expect(calls.at(-1)).toMatchObject({ method: "POST", path: "buckets/app/charts/data" });
  });

  it("rejects invalid evidence inputs and unknown marks as tool errors", async () => {
    const { invoke } = harness({});
    expect((await invoke("detect_anomalies", { name: "signups", minHistory: 1 })).isError).toBe(true);
    expect((await invoke("detect_anomalies", { name: "signups", range: "8d" })).isError).toBe(true);
    expect((await invoke("get_metric_correlations", { series: [{ name: "one" }] })).isError).toBe(true);
    expect((await invoke("get_metric_correlations", { series: [{ name: "one" }, { name: "two", where: { "bad key": "x" } }] })).isError).toBe(true);
    expect((await invoke("get_metric_correlations", { series: [{ name: "one" }, { name: "two" }], minPairs: 2 })).isError).toBe(true);
    const missing = await invoke("compare_before_after_deploy", { id: "mk_missing", name: "signups" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/No authorized mark/);
    expect((await invoke("compare_before_after_deploy", { id: "mk_missing", name: "signups", window: "31d" })).isError).toBe(true);
  });


  it("explains a null deployment metric instead of treating it as zero", async () => {
    const deploy = at(18, 8);
    const { invoke } = harness({
      values: { signups: () => null },
      marks: [{ id: "mk_null", at: new Date(deploy).toISOString(), title: "Null metric deploy" }],
    });
    const result = await invoke("compare_before_after_deploy", { id: "mk_null", name: "signups", metric: "successRate", window: "2h", interval: "1h" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.comparison).toMatchObject({ baseline: null, difference: null, incomplete: false });
    expect(result.structuredContent.caveats.join(" ")).toMatch(/no value in at least one otherwise complete window/);
  });

  it("distinguishes requested and aligned deployment window durations", async () => {
    const deploy = at(18, 8);
    const { invoke } = harness({
      values: { signups: () => 10 },
      marks: [{ id: "mk_rounded", at: new Date(deploy).toISOString(), title: "Rounded window deploy" }],
    });
    const result = await invoke("compare_before_after_deploy", { id: "mk_rounded", name: "signups", window: "80m", interval: "1h" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.coverage).toMatchObject({ requestedSlots: 1, requestedSeconds: 4800, alignedSeconds: 3600, comparedSeconds: 3600 });
    expect(result.structuredContent.windows.before.requested).toEqual({ from: new Date(deploy - 80 * 60_000).toISOString(), to: new Date(deploy).toISOString() });
    expect(result.structuredContent.windows.before.aligned).toEqual({ from: new Date(deploy - 60 * 60_000).toISOString(), to: new Date(deploy).toISOString() });
  });

  it("excludes the mixed slot around a non-boundary deployment mark", async () => {
    const deployAt = at(18, 8) + 30 * 60_000;
    const { invoke } = harness({
      values: { signups: (t) => (Math.floor(t / HOUR) * HOUR < at(18, 8) ? 100 : 50) },
      marks: [
        { id: "mk_mid", at: new Date(deployAt).toISOString(), title: "Mid-hour deploy" },
        { id: "mk_pre_boundary", at: new Date(deployAt - 10 * 60_000).toISOString(), title: "Boundary predecessor" },
        { id: "mk_boundary", at: new Date(deployAt + 10 * 60_000).toISOString(), title: "Boundary follow-up" },
      ],
    });
    const result = await invoke("compare_before_after_deploy", { id: "mk_mid", name: "signups", window: "2h", interval: "1h" });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent;
    expect(out.windows.boundarySlotExcluded).toEqual({
      from: new Date(at(18, 8)).toISOString(),
      to: new Date(at(18, 9)).toISOString(),
      reason: "the stored slot containing the mark mixes before and after evidence",
    });
    expect(out.windows.before.compared).toEqual({ from: new Date(at(18, 6)).toISOString(), to: new Date(at(18, 8)).toISOString() });
    expect(out.windows.after.compared).toEqual({ from: new Date(at(18, 9)).toISOString(), to: new Date(at(18, 11)).toISOString() });
    expect(out.before.value).toBe(200);
    expect(out.after.value).toBe(100);
    expect(out.overlappingDeployments.map((m: any) => [m.id, m.windows])).toEqual([
      ["mk_pre_boundary", ["boundary"]],
      ["mk_boundary", ["boundary", "warmup"]],
    ]);
  });

  it("refetches deployment series at a coarser stored interval", async () => {
    const deploy = NOW - 2 * 86_400_000;
    const { invoke, calls } = harness({
      actualInterval: "1d",
      values: { signups: () => 10 },
      marks: [{ id: "mk_old", at: new Date(deploy).toISOString(), title: "Old deploy" }],
    });
    const result = await invoke("compare_before_after_deploy", { id: "mk_old", name: "signups", window: "1d", interval: "1h" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.interval).toBe("1d");
    expect(calls.filter((c) => c.path.endsWith("/series")).map((c) => c.query?.interval)).toEqual(["1h", "1d"]);
  });

  it("reports a deployment with no completed after slots as unavailable", async () => {
    const deploy = NOW - 30 * 60_000;
    const { invoke } = harness({ marks: [{ id: "mk_new", at: new Date(deploy).toISOString(), title: "Just deployed" }] });
    const result = await invoke("compare_before_after_deploy", { id: "mk_new", name: "signups", window: "2h", interval: "1h" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "unavailable", unavailableReason: "no_completed_after_slots", before: null, after: null, comparison: null });
    expect(result.structuredContent.coverage.comparedSlots).toBe(0);
  });

});

describe("evidence edge cases", () => {
  const DAY = 86_400_000;
  const planted = at(18, 11);
  /** One value per matched day before `planted`, nearest day first; every other slot holds 10. */
  const matched = (current: number, history: number[]) => (t: number) => {
    if (t === planted) return current;
    const daysAgo = (planted - t) / DAY;
    return Number.isInteger(daysAgo) && daysAgo >= 1 && daysAgo <= history.length ? history[daysAgo - 1]! : 10;
  };
  const args = { name: "jobs", range: "4h", history: "7d", interval: "1h", includeNormal: true };
  const plantedPoint = (out: any) => out.points.find((p: any) => p.start === new Date(planted).toISOString());

  /** Runs the tools over a real store, read the way the HTTP API reads it. */
  function stored(events: Partial<NormalizedEvent>[], marks: any[] = []) {
    const store = memoryStore();
    store.initialize("h", NOW);
    store.insert(events.map((e) => ({ name: "jobs", ts: NOW, type: "counter", ok: null, reason: null, value: null, increment: 1, user: null, props: null, ...e }) as NormalizedEvent), NOW, false);
    const calls: Record<string, string>[] = [];
    const call: McpCall = async (_method, path, query = {}, body) => {
      if (path.endsWith("/marks")) return { status: 200, body: { marks } };
      calls.push(query);
      const q = { from: Date.parse(query.from!), to: Date.parse(query.to!), interval: query.interval as "1h", offsetMinutes: 0 };
      if (path.endsWith("/charts/data")) return { status: 200, body: { charts: [{ data: store.chartData((body as any).charts[0].series, q, 0) }] } };
      return { status: 200, body: store.series({ ...q, name: query.name!, include: query.include ? ["submissionCount"] : [] }) };
    };
    const invoke = async (name: string, input: Record<string, unknown>) => {
      const res = (await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } }, { kind: "bucket", name: "app", access: "read" }, call)) as any;
      expect(res.result.isError).toBeFalsy();
      return res.result.structuredContent;
    };
    return { invoke, calls };
  }
  const hourly = (from: number, to: number, event: (t: number) => Partial<NormalizedEvent>) => {
    const out: Partial<NormalizedEvent>[] = [];
    for (let t = from; t < to; t += HOUR) out.push({ ts: t + 60_000, ...event(t) });
    return out;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("does not correlate two constant fractional series through rounding noise", async () => {
    const { invoke } = harness({ values: { one: () => 0.1, two: () => 0.7 } });
    const result = await invoke("get_metric_correlations", { series: [{ name: "one" }, { name: "two" }], range: "10h", interval: "1h" });
    expect(result.structuredContent.correlations[0]).toMatchObject({
      status: "unavailable",
      unavailableReason: "constant_input",
      coefficient: null,
      constant: { left: true, right: true },
    });
  });

  it("does not take the time before an event existed as a zero baseline", async () => {
    const { invoke, calls } = stored(hourly(NOW - 2 * DAY, NOW, () => ({})));
    const out = await invoke("detect_anomalies", { name: "jobs", range: "24h", history: "7d", interval: "1h" });
    expect(out).toMatchObject({ status: "unavailable", unavailableReason: "insufficient_or_missing_evidence" });
    expect(out.activity).toMatchObject({ firstActiveSlot: new Date(NOW - 2 * DAY).toISOString(), activeBeforeWindow: false });
    expect(out.summary).toMatchObject({ anomalies: 0, evaluated: 0, insufficientHistory: 24 });
    expect(out.points[0].baseline).toMatchObject({ samples: 1, missingSamples: 6 });
    expect(calls).toHaveLength(2);
  });

  it("keeps quiet slots as zeros for an event that was active before the window", async () => {
    const { invoke } = stored([{ ts: NOW - 60 * DAY }, ...hourly(NOW - 2 * DAY, NOW, () => ({}))]);
    const out = await invoke("detect_anomalies", { name: "jobs", range: "24h", history: "7d", interval: "1h" });
    expect(out.activity.activeBeforeWindow).toBe(true);
    expect(out.summary).toMatchObject({ evaluated: 24, missingHistorySamples: 0 });
  });

  it("answers an event with no recorded activity as unavailable", async () => {
    const { invoke } = stored([]);
    const out = await invoke("detect_anomalies", { name: "unknown_event" });
    expect(out).toMatchObject({ status: "unavailable", unavailableReason: "no_recorded_activity", points: [], truncated: false });
    expect(out.summary).toMatchObject({ evaluated: 0, anomalies: 0 });
  });

  it("does not take a gauge reading carried into silent slots as evidence", async () => {
    const { invoke } = stored(
      [
        ...hourly(NOW - 9 * DAY, NOW - 5 * DAY, (t) => ({ type: "gauge", value: 40 + ((t / HOUR) % 5) })),
        ...hourly(NOW - 8 * HOUR, NOW, (t) => ({ name: "other", value: (t / HOUR) % 3 })),
      ],
      [{ id: "mk_gauge", at: new Date(NOW - DAY).toISOString(), title: "Deploy" }],
    );
    const anomalies = await invoke("detect_anomalies", { ...args, metric: "lastValue" });
    expect(anomalies.summary).toMatchObject({ evaluated: 0, missingCurrentSamples: 4 });
    expect(anomalies.points[0].reason).toBe("missing_current_value");

    const compared = await invoke("compare_before_after_deploy", { id: "mk_gauge", name: "jobs", metric: "lastValue", window: "12h", interval: "1h" });
    expect(compared.before).toMatchObject({ value: null, samples: 0 });
    expect(compared.comparison).toMatchObject({ baseline: null, difference: null });
    expect(compared.caveats.join(" ")).toMatch(/no value in at least one/);
  });

  it("flags a deploy window whose submission count is only partly known", async () => {
    const marks = [{ id: "mk_partial", at: new Date(NOW - 4 * HOUR).toISOString(), title: "Deploy" }];
    const compare = async (partialAt: number | null) => {
      const call: McpCall = async (_method, path, query = {}) => {
        if (path.endsWith("/marks")) return { status: 200, body: { marks } };
        const points = [];
        for (let t = Date.parse(query.from!); t < Date.parse(query.to!); t += HOUR) {
          points.push({ ...point(t, 10), submissionCount: t === partialAt ? 2 : 10, ...(t === partialAt ? { coverage: "partial" } : {}) });
        }
        return { status: 200, body: { interval: "1h", from: query.from, to: query.to, points } };
      };
      const args = { id: "mk_partial", name: "jobs", window: "4h", interval: "1h" };
      const res = (await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "compare_before_after_deploy", arguments: args } }, { kind: "bucket", name: "app", access: "read" }, call)) as any;
      return res.result.structuredContent;
    };
    const partial = await compare(NOW - 6 * HOUR);
    expect(partial.before).toMatchObject({ value: 40, samples: null });
    expect(partial.after.samples).toBe(40);
    expect(partial.caveats.join(" ")).toMatch(/accepted submissions is unknown/);
    const known = await compare(null);
    expect(known.before.samples).toBe(40);
    expect(known.caveats.join(" ")).not.toMatch(/accepted submissions is unknown/);
  });

  it("pairs the same gauge slots through the series and the chart reads", async () => {
    const reading = (t: number) => (t / HOUR) % 3 === 0;
    const { invoke } = stored([
      ...hourly(NOW - 24 * HOUR, NOW, (t) => ({ name: "other", value: t / HOUR })),
      ...hourly(NOW - 24 * HOUR, NOW, (t) => ({ type: "gauge", value: t / HOUR })).filter((e) => reading(e.ts! - 60_000)),
    ]);
    const gauge = { name: "jobs", metric: "lastValue" };
    const plain = await invoke("get_metric_correlations", { range: "24h", series: [gauge, { name: "other", metric: "total" }, { name: "other", metric: "valueSum" }] });
    const charted = await invoke("get_metric_correlations", { range: "24h", series: [gauge, { name: "other", metric: "total", status: "none" }, { name: "other", metric: "valueSum" }] });
    expect(plain.correlations[1]).toMatchObject({ status: "ok", pairedSampleCount: 8 });
    expect(charted.correlations[1].pairedSampleCount).toBe(8);
    expect(charted.correlations[1].coefficient).toBe(plain.correlations[1].coefficient);
  });

  it("scores against the mean deviation when the MAD is zero but the samples vary", async () => {
    const history = [10, 10, 10, 10, 20, 5, 12];
    const near = plantedPoint((await harness({ values: { jobs: matched(11, history) } }).invoke("detect_anomalies", args)).structuredContent);
    expect(near).toMatchObject({ status: "normal", baseline: { mad: 0, zeroVariance: false, scale: "mean-absolute-deviation" } });
    expect(near.baseline.meanAbsoluteDeviation).toBeCloseTo(17 / 7);
    expect(near.score).toBeCloseTo(1 / ((1.253314 * 17) / 7));
    const far = plantedPoint((await harness({ values: { jobs: matched(40, history) } }).invoke("detect_anomalies", args)).structuredContent);
    expect(far).toMatchObject({ status: "anomaly", direction: "increase" });
    const constant = plantedPoint((await harness({ values: { jobs: matched(11, []) } }).invoke("detect_anomalies", args)).structuredContent);
    expect(constant).toMatchObject({ status: "anomaly", score: null, baseline: { zeroVariance: true, scale: "none" } });
  });

  it("does not flag floating-point noise but keeps small real changes", async () => {
    const noisy = 0.1 + Number.EPSILON / 4;
    const point = async (current: number, history: number[]) => plantedPoint((await harness({ values: { jobs: matched(current, history) } }).invoke("detect_anomalies", args)).structuredContent);
    expect(noisy).not.toBe(0.1);
    expect(await point(noisy, Array(7).fill(0.1))).toMatchObject({ status: "normal", delta: 0, direction: null, baseline: { zeroVariance: true } });
    expect(await point(0.1, [0.1, noisy, 0.1, noisy, 0.1, noisy, 0.1])).toMatchObject({ status: "normal", baseline: { zeroVariance: true } });
    expect(await point(0.10001, Array(7).fill(0.1))).toMatchObject({ status: "anomaly", delta: 0.00001 });
  });

  it("returns only notable points by default and caps the rest with anomalies first", async () => {
    const start = NOW - 7 * DAY;
    const { invoke } = harness({ values: { jobs: (t) => (t === start + HOUR ? 500 : 100) } });
    const wide = { name: "jobs", range: "7d", history: "7d", interval: "15m", minHistory: 2 };
    const brief = (await invoke("detect_anomalies", wide)).structuredContent;
    expect(brief.points.every((p: any) => p.status !== "normal")).toBe(true);
    expect(brief).toMatchObject({ truncated: false, omitted: { anomalies: 0, unavailable: 0 } });
    expect(brief.omitted.normal).toBe(brief.summary.normal);

    const full = (await invoke("detect_anomalies", { ...wide, includeNormal: true })).structuredContent;
    expect(full.points).toHaveLength(100);
    expect(full.truncated).toBe(true);
    expect(full.points[0]).toMatchObject({ start: new Date(start + HOUR).toISOString(), status: "anomaly" });
    expect(full.points.map((p: any) => p.start)).toEqual(full.points.map((p: any) => p.start).sort());
    expect(full.omitted.normal).toBe(full.summary.normal - 99);
    expect(JSON.stringify(full).length).toBeLessThan(100_000);
    expect((await invoke("detect_anomalies", { ...wide, includeNormal: "yes" })).isError).toBe(true);
  });
});
