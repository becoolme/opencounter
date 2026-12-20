import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { CHARTS_SCHEMA, ChartStore, MAX_CHART_GROUPS, MAX_DRAWN_SERIES, parseChart, type ChartSeriesConfig } from "../src/charts";
import { DAY, HOUR, Store, rawScanBudget } from "../src/store";
import type { NormalizedEvent } from "../src/validate";
import { memorySql, memoryStore, memoryTransaction } from "./memory-store";

const T0 = Date.UTC(2026, 11, 9, 0, 0, 0);

function ev(name: string, ts: number, extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return { name, ts, ok: null, reason: null, value: null, distinctId: null, props: null, ...extra };
}

function readyStore() {
  const store = memoryStore();
  expect(store.initialize("hash", T0)).toBe(true);
  return store;
}

function spec(extra: Partial<ChartSeriesConfig>): ChartSeriesConfig {
  return {
    name: "fetch",
    metric: "total",
    where: {},
    status: "all",
    label: null,
    color: null,
    axis: "left",
    groupBy: null,
    topN: 3,
    ...extra,
  };
}

describe("chart configuration", () => {
  it("accepts mixed units on separate axes of a stacked bar chart and rejects them on one axis", () => {
    const series = [
      { name: "ready_ips", metric: "lastValue", axis: "left" },
      { name: "fetch", metric: "ok", axis: "right" },
    ];
    const accepted = parseChart({ title: "Webshare", kind: "bar", series });
    expect(accepted).toMatchObject({ title: "Webshare", kind: "bar" });
    expect(parseChart({ title: "Bad", kind: "bar", series: series.map((s) => ({ ...s, axis: "left" })) })).toBe(
      "series on the left axis of a stacked bar chart must use compatible units",
    );
    expect(parseChart({ title: "Lines", kind: "line", series: series.map((s) => ({ ...s, axis: "left" })) })).not.toBeTypeOf("string");
  });

  it("validates series fields and defaults", () => {
    const parsed = parseChart({
      title: "  Fetches  ",
      kind: "line",
      series: [{ name: "fetch", where: { provider: "webshare", status: 403 }, status: "fail", color: "#A1B2C3", groupBy: "status", topN: MAX_CHART_GROUPS }],
    });
    expect(parsed).not.toBeTypeOf("string");
    if (typeof parsed === "string") return;
    expect(parsed.title).toBe("Fetches");
    expect(parsed.series[0]).toMatchObject({
      metric: "total",
      where: { provider: "webshare", status: 403 },
      status: "fail",
      color: "a1b2c3",
      axis: "left",
      groupBy: "status",
      topN: MAX_CHART_GROUPS,
    });
    expect(parseChart({ title: "x", series: [{ name: "fetch", topN: 99 }] })).toBe(`series.0.topN must be a whole number from 1 to ${MAX_CHART_GROUPS}`);
    expect(parseChart({ title: "x", series: [{ name: "fetch", color: "red" }] })).toBe("series.0.color must be 6 hex digits");
  });
});

describe("chart data", () => {
  it("aligns gauges and counters to the same slots and preserves empty points", () => {
    const store = readyStore();
    store.insert(
      [
        ev("ready_ips", T0 + 5 * 60_000, { type: "gauge", value: 10 }),
        ev("ready_ips", T0 + HOUR + 5 * 60_000, { type: "gauge", value: 20 }),
        ev("fetch", T0 + 10 * 60_000, { ok: true }),
        ev("fetch", T0 + 20 * 60_000, { ok: false }),
      ],
      T0,
      true,
    );
    const data = store.chartData(
      [spec({ name: "ready_ips", metric: "lastValue" }), spec({ name: "fetch", metric: "ok", axis: "right" }), spec({ name: "fetch", metric: "fail", axis: "right" })],
      { from: T0, to: T0 + 3 * HOUR, interval: "1h", offsetMinutes: 0 },
      T0,
    );
    expect(data.interval).toBe("1h");
    expect(data.series.map((s) => s.points.map((p) => p.value))).toEqual([
      [10, 20, null],
      [1, 0, 0],
      [1, 0, 0],
    ]);
    expect(data.series[0]).toMatchObject({ type: "gauge", source: "rollup", unit: "lastValue" });
    expect(data.series[1]).toMatchObject({ axis: "right", unit: "events" });
  });

  it("raises the effective interval when fine counts are no longer kept", () => {
    const store = readyStore();
    store.setMeta("purged_5m", String(T0 + DAY));
    const data = store.chartData([spec({})], { from: T0, to: T0 + 6 * HOUR, interval: "15m", offsetMinutes: 0 }, T0);
    expect(data.resolution).toBe("1h");
    expect(data.interval).toBe("1h");
    expect(data.series[0]!.points).toHaveLength(6);
  });

  it("filters raw events, groups the top values and marks truncation", () => {
    const store = readyStore();
    const at = (m: number) => T0 + m * 60_000;
    store.insert(
      [
        ev("fetch", at(5), { ok: false, props: { provider: "webshare", status: 403 } }),
        ev("fetch", at(10), { ok: false, props: { provider: "webshare", status: 403 } }),
        ev("fetch", at(20), { ok: false, props: { provider: "webshare", status: 500 } }),
        ev("fetch", at(30), { ok: false, props: { provider: "webshare", status: 404 } }),
        ev("fetch", at(40), { ok: false, props: { provider: "other", status: 403 } }),
        ev("fetch", at(50), { ok: true, props: { provider: "webshare", status: 200 } }),
      ],
      T0,
      true,
    );
    const data = store.chartData(
      [spec({ where: { provider: "webshare" }, status: "fail", groupBy: "status", topN: 1 })],
      { from: T0, to: T0 + HOUR, interval: "15m", offsetMinutes: 0 },
      T0,
    );
    expect(data.series).toHaveLength(1);
    expect(data.series[0]).toMatchObject({ group: 403, truncated: true, source: "raw" });
    expect(data.series[0]!.points.map((p) => p.value)).toEqual([2, 0, 0, 0]);
    expect(data.series[0]!.summary).toEqual({ value: 2, total: 2 });
  });

  it("uses chosen-property rollups for exact filters and groups after raw events expire", () => {
    const store = readyStore();
    store.setPropertyRollups("fetch", ["plan", "status"], T0);
    store.insert(
      [
        ev("fetch", T0 + 5 * 60_000, { ok: false, props: { plan: "pro", status: 403 } }),
        ev("fetch", T0 + 10 * 60_000, { ok: false, props: { plan: "pro", status: 403 } }),
        ev("fetch", T0 + 20 * 60_000, { ok: false, props: { plan: "pro", status: 500 } }),
        ev("fetch", T0 + 30 * 60_000, { ok: true, props: { plan: "free", status: 200 } }),
      ],
      T0,
      true,
    );
    const q = { from: T0, to: T0 + HOUR, interval: "15m" as const, offsetMinutes: 0 };
    const before = store.chartData(
      [spec({ where: { plan: "pro" }, status: "fail" }), spec({ groupBy: "status", topN: 2 })],
      q,
      T0,
    );
    expect(before.series.map((s) => [s.source, s.summary.value])).toEqual([
      ["rollup", 3],
      ["rollup", 2],
      ["rollup", 1],
    ]);
    // Rollup value columns are not split by outcome, so this shape stays on the raw path.
    expect(store.chartData([spec({ where: { plan: "pro" }, status: "fail", metric: "valueSum" })], q, T0).series[0]!.source).toBe("raw");

    store.purge({ raw: 0, "5m": null, "1h": null, "1d": null }, T0 + DAY, 1000);
    const after = store.chartData(
      [spec({ where: { plan: "pro" }, status: "fail" }), spec({ groupBy: "status", topN: 2 })],
      q,
      T0,
    );
    expect(after.error).toBeUndefined();
    expect(after.series.map((s) => [s.source, s.group, s.summary.value])).toEqual([
      ["rollup", undefined, 3],
      ["rollup", 403, 2],
      ["rollup", 200, 1],
    ]);
    expect(after.series[0]!.points.map((p) => p.value)).toEqual([2, 1, 0, 0]);

    // An intersection with another property cannot be reconstructed from one-property rows.
    const intersection = store.chartData([spec({ where: { plan: "pro", status: 403 } })], q, T0);
    expect(intersection.series).toHaveLength(1);
    expect(intersection.series[0]).toMatchObject({ source: "raw", summary: { value: 0, total: 0 } });
    expect(intersection.error).toBeUndefined();
  });

  it("fills aligned chart edges from raw events and refuses a grid that splits rollup slots", () => {
    const store = readyStore();
    store.setPropertyRollups("fetch", ["plan", "status"], T0);
    store.insert(
      [
        ev("fetch", T0 + 5 * 60_000, { ok: false, props: { plan: "pro", status: 403 } }),
        ev("fetch", T0 + 16 * 60_000, { ok: false, props: { plan: "pro", status: 403 } }),
        ev("fetch", T0 + 50 * 60_000 + 10_000, { ok: false, props: { plan: "pro", status: 503 } }),
        ev("fetch", T0 + 50 * 60_000 + 37_000, { ok: false, props: { plan: "pro", status: 500 } }),
      ],
      T0,
      true,
    );
    const unalignedEnd = T0 + 50 * 60_000 + 37_000;
    const q = { from: T0, to: unalignedEnd, interval: "15m" as const, offsetMinutes: 0 };
    const data = store.chartData(
      [spec({ where: { plan: "pro" }, status: "fail" }), spec({ where: { plan: "pro" }, status: "fail", groupBy: "status", topN: 2 })],
      q,
      T0,
    );
    // The event exactly at `to` is outside the range; the 503 event is in the raw trailing edge.
    expect(data.series[0]).toMatchObject({ source: "mixed", summary: { value: 3, total: 3 } });
    expect(data.series[0]!.points.map((p) => p.value)).toEqual([1, 1, 0, 1]);
    expect(data.series.slice(1).map((s) => [s.group, s.summary.value])).toEqual([
      [403, 2],
      [503, 1],
    ]);

    // Starting inside the first slot fills that edge from raw events too; the grid itself is aligned.
    const shifted = store.chartData([spec({ where: { plan: "pro" }, status: "fail" })], { ...q, from: T0 + 1000 }, T0);
    expect(shifted.series[0]).toMatchObject({ source: "mixed", summary: { value: 3, total: 3 } });

    // Once the trailing raw edge is gone the unaligned end is incomplete, but an aligned end remains exact.
    store.purge({ raw: 0, "5m": null, "1h": null, "1d": null }, T0 + DAY, 1000);
    const expired = store.chartData([spec({ where: { plan: "pro" }, status: "fail" })], q, T0);
    expect(expired.series[0]).toMatchObject({ source: "raw", summary: { value: 0, total: 0 } });
    const aligned = store.chartData([spec({ where: { plan: "pro" }, status: "fail" })], { ...q, to: T0 + 50 * 60_000 }, T0);
    expect(aligned.series[0]).toMatchObject({ source: "rollup", summary: { value: 2, total: 2 } });

    // Once only hourly property rows remain, a half-hour-shifted hourly grid would split them and
    // therefore stays raw; the unshifted grid can use the same rows exactly.
    store.purge({ raw: 0, "5m": 1, "1h": null, "1d": null }, T0 + 2 * DAY, 1000);
    const hourQuery = { from: T0, to: T0 + HOUR, interval: "1h" as const, offsetMinutes: 0 };
    expect(store.chartData([spec({ where: { plan: "pro" }, status: "fail" })], hourQuery, T0).series[0]).toMatchObject({ source: "rollup", summary: { value: 4, total: 4 } });
    expect(store.chartData([spec({ where: { plan: "pro" }, status: "fail" })], { ...hourQuery, offsetMinutes: 30 }, T0).series[0]).toMatchObject({ source: "raw", summary: { value: 0, total: 0 } });
  });

  it("shares the raw-scan budget across charts while leaving rollup charts unaffected", () => {
    const store = readyStore();
    store.insert(
      [
        ev("scan-a", T0 + 1, { props: { plan: "pro" } }),
        ev("scan-a", T0 + 2, { props: { plan: "pro" } }),
        ev("scan-b", T0 + 3, { props: { plan: "pro" } }),
        ev("scan-b", T0 + 4, { props: { plan: "pro" } }),
      ],
      T0,
      true,
    );
    const q = { from: T0, to: T0 + HOUR, interval: "1h" as const, offsetMinutes: 0 };
    const budget = rawScanBudget(3);
    const first = store.chartData([spec({ name: "scan-a", where: { plan: "pro" } })], q, T0, budget);
    const second = store.chartData([spec({ name: "scan-b", where: { plan: "pro" } })], q, T0, budget);
    const rollup = store.chartData([spec({ name: "scan-b" })], q, T0, budget);
    expect(first.error).toBeUndefined();
    expect(first.series[0]!.summary.value).toBe(2);
    expect(second.series).toEqual([]);
    expect(second.error).toMatchObject({ code: "raw_scan_budget_exceeded" });
    expect(second.error!.message).toMatch(/shorter range|split the request/);
    expect(rollup.error).toBeUndefined();
    expect(rollup.series[0]!.summary.value).toBe(2);
  });

  it("counts repeated aggregation passes of a grouped raw scan against the budget", () => {
    const store = readyStore();
    store.insert(
      [ev("scan", T0 + 1, { props: { plan: "pro" } }), ev("scan", T0 + 2, { props: { plan: "pro" } })],
      T0,
      true,
    );
    const q = { from: T0, to: T0 + HOUR, interval: "1h" as const, offsetMinutes: 0 };
    const where = { plan: "pro" };
    const ungrouped = store.chartData([spec({ name: "scan", where })], q, T0, rawScanBudget(2));
    expect(ungrouped.error).toBeUndefined();
    const refused = store.chartData([spec({ name: "scan", where, groupBy: "plan" })], q, T0, rawScanBudget(3));
    expect(refused.series).toEqual([]);
    expect(refused.error).toMatchObject({ code: "raw_scan_budget_exceeded" });
    const enough = store.chartData([spec({ name: "scan", where, groupBy: "plan" })], q, T0, rawScanBudget(4));
    expect(enough.error).toBeUndefined();
    expect(enough.series[0]!.summary.value).toBe(2);
  });

  it("leaves filtered slots before raw retention empty and reports the limit", () => {
    const store = readyStore();
    store.insert([ev("fetch", T0 + 70 * 60_000, { props: { provider: "webshare" } })], T0, true);
    const rawFrom = T0 + HOUR;
    const data = store.chartData(
      [spec({ where: { provider: "webshare" } })],
      { from: T0, to: T0 + 2 * HOUR, interval: "1h", offsetMinutes: 0 },
      rawFrom,
    );
    expect(data.series[0]!.limitedFrom).toBe(new Date(rawFrom).toISOString());
    expect(data.series[0]!.points.map((p) => [p.value, p.total])).toEqual([
      [null, null],
      [1, 1],
    ]);
  });

  it("leaves filtered gauge slots without a reading empty", () => {
    const store = readyStore();
    store.insert(
      [
        ev("ready_ips", T0 - 10 * 60_000, { type: "gauge", value: 8, props: { provider: "webshare" } }),
        ev("ready_ips", T0 - 5 * 60_000, { type: "gauge", value: 99, props: { provider: "other" } }),
      ],
      T0,
      true,
    );
    const data = store.chartData(
      [spec({ name: "ready_ips", metric: "lastValue", where: { provider: "webshare" } })],
      { from: T0, to: T0 + 2 * HOUR, interval: "1h", offsetMinutes: 0 },
      T0 - DAY,
    );
    expect(data.series[0]!.points.map((p) => p.value)).toEqual([null, null]);
  });

  it("keeps only observed readings in each gauge group", () => {
    const store = readyStore();
    store.insert(
      [
        ev("ready_ips", T0 - 20 * 60_000, { type: "gauge", value: 8, props: { provider: "webshare" } }),
        ev("ready_ips", T0 - 10 * 60_000, { type: "gauge", value: 99, props: { provider: "other" } }),
        ev("ready_ips", T0 + 70 * 60_000, { type: "gauge", value: 12, props: { provider: "webshare" } }),
        ev("ready_ips", T0 + 80 * 60_000, { type: "gauge", value: 100, props: { provider: "other" } }),
      ],
      T0,
      true,
    );
    const data = store.chartData(
      [spec({ name: "ready_ips", metric: "lastValue", groupBy: "provider", topN: 2 })],
      { from: T0, to: T0 + 3 * HOUR, interval: "1h", offsetMinutes: 0 },
      T0 - DAY,
    );
    const byGroup = new Map(data.series.map((s) => [s.group, s.points.map((p) => p.value)]));
    expect(byGroup.get("webshare")).toEqual([null, 12, null]);
    expect(byGroup.get("other")).toEqual([null, 100, null]);
  });

  it("uses outcome counts from rollups instead of limiting them to raw retention", () => {
    const store = readyStore();
    store.insert(
      [ev("fetch", T0 + 5 * 60_000, { ok: true }), ev("fetch", T0 + 10 * 60_000, { ok: false }), ev("fetch", T0 + 15 * 60_000)],
      T0,
      true,
    );
    const rawGone = T0 + HOUR;
    const data = store.chartData(
      [spec({ status: "ok" }), spec({ status: "fail" }), spec({ status: "none" })],
      { from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 },
      rawGone,
    );
    expect(data.series.map((s) => [s.source, s.limitedFrom, s.points[0]!.value, s.points[0]!.total])).toEqual([
      ["rollup", null, 1, 1],
      ["rollup", null, 1, 1],
      // Events without an outcome have no count of their own in the rollups: their weighted total
      // says nothing about how many they were, so they read raw events like a filtered series.
      ["raw", new Date(rawGone).toISOString(), null, null],
    ]);

    // Within raw retention the same series counts the outcome-less events.
    const kept = store.chartData(
      [spec({ status: "none" })],
      { from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 },
      T0,
    );
    expect(kept.series[0]!.points[0]).toMatchObject({ value: 1, total: 1 });
  });

  it("keeps outcome-filtered value metrics on raw events and caps the drawn series", () => {
    const store = readyStore();
    store.insert(
      ["a", "b", "c", "d", "e"].map((provider, i) => ev("fetch", T0 + (i + 1) * 60_000, { ok: false, value: 10 + i, props: { provider } })),
      T0,
      true,
    );
    const raw = store.chartData(
      [spec({ metric: "valueSum", status: "fail" })],
      { from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 },
      T0 + HOUR,
    );
    expect(raw.series[0]).toMatchObject({ source: "raw", limitedFrom: new Date(T0 + HOUR).toISOString() });

    const fiveGroups = Array.from({ length: 5 }, () => spec({ status: "fail", groupBy: "provider", topN: 5 }));
    const capped = store.chartData(fiveGroups, { from: T0, to: T0 + HOUR, interval: "1h", offsetMinutes: 0 }, T0);
    expect(capped.series).toHaveLength(MAX_DRAWN_SERIES);
    expect(capped.capped).toBe(true);
    expect(capped.series.every((s) => !s.truncated)).toBe(true);
  });

  it("keeps gauges without readings as gaps instead of inventing values", () => {
    const store = readyStore();
    store.insert([ev("ready_ips", T0 + 70 * 60_000, { type: "gauge", value: 12, props: { provider: "webshare" } })], T0, true);
    const data = store.chartData(
      [spec({ name: "ready_ips", metric: "lastValue", where: { provider: "webshare" } })],
      { from: T0, to: T0 + 3 * HOUR, interval: "1h", offsetMinutes: 0 },
      T0,
    );
    expect(data.series[0]!.points.map((p) => p.value)).toEqual([null, 12, null]);
  });
});

describe("saved charts", () => {
  it("round trips, replaces and deletes configurations", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const store = new Store(sql, memoryTransaction(db));
    store.initialize("hash", T0);
    expect((sql.exec(`SELECT name FROM sqlite_master WHERE name = 'charts'`).toArray() as unknown[]).length).toBe(1);
    const charts = new ChartStore(sql);
    const input = parseChart({ title: "Webshare", kind: "line", series: [{ name: "fetch", metric: "fail" }] });
    expect(input).not.toBeTypeOf("string");
    if (typeof input === "string") return;
    const created = charts.add("ch_one", input, T0);
    expect(created).toMatchObject({ id: "ch_one", title: "Webshare", createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString() });
    expect(charts.list()[0]!.series[0]).toMatchObject({ name: "fetch", metric: "fail", status: "all", axis: "left" });
    const replaced = charts.replace("ch_one", { ...input, title: "Replacement" }, T0 + 1000);
    expect(replaced).toMatchObject({ title: "Replacement", createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0 + 1000).toISOString() });
    expect(charts.replace("ch_missing", input, T0)).toBeNull();
    expect(charts.delete("ch_one")).toBe(true);
    expect(charts.delete("ch_one")).toBe(false);
  });

  it("adds the charts table to existing buckets in the migration chain", () => {
    expect(CHARTS_SCHEMA[0]).toContain("CREATE TABLE IF NOT EXISTS charts");
    const store = readyStore();
    expect(store.isReady()).toBe(true);
  });
});

it("keeps boolean and numeric groups distinct and filters summary counts", () => {
  const store = readyStore();
  store.insert([
    ev("size", T0 + 1, { type:"gauge", value:7, props:{ mode:true } }),
    ev("size", T0 + 2, { type:"gauge", value:8, props:{ mode:1 } }),
    ev("size", T0 + 3, { type:"gauge", value:9, props:{ mode:0.5 } }),
    ev("fetch", T0 + 4, {ok:true}), ev("fetch", T0 + 5, {ok:false}),
  ], T0, true);
  const result = store.chartData([
    spec({ name:"size", metric:"lastValue", groupBy:"mode", topN:3 }),
    spec({ name:"fetch", status:"fail" }),
  ], {from:T0, to:T0+HOUR, interval:"1h", offsetMinutes:0}, T0);
  const groups = new Map(result.series.map(row => [row.group, row.points[0]?.value]));
  expect([groups.get(true), groups.get(1), groups.get(0.5)]).toEqual([7,8,9]);
  expect(result.series.at(-1)?.summary.total).toBe(1);
});
