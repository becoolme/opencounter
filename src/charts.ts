import { parseWhere } from "./stats";
import type { PropFilter, SqlLike } from "./store";
import { NAME_RE, PROP_KEY_RE, type EventType, type PropValue } from "./validate";

export const MAX_CHARTS = 8;
export const MAX_CHART_SERIES = 8;
export const MAX_CHART_GROUPS = 5;
export const MAX_DRAWN_SERIES = 24;
export const MAX_CHART_BATCH = 8;

export const CHART_METRICS = ["total", "ok", "fail", "successRate", "valueAvg", "valueSum", "lastValue"] as const;
export type ChartMetric = (typeof CHART_METRICS)[number];
export type ChartStatus = "all" | "ok" | "fail" | "none";
export type ChartAxis = "left" | "right";
export type ChartKind = "line" | "bar";
export type ChartUnit = "events" | "rate" | "valueAvg" | "valueSum" | "lastValue";

export interface ChartSeriesConfig {
  name: string;
  metric: ChartMetric;
  where: Record<string, PropValue>;
  status: ChartStatus;
  label: string | null;
  color: string | null;
  axis: ChartAxis;
  groupBy: string | null;
  topN: number;
}

export interface ChartConfig {
  title: string;
  kind: ChartKind;
  series: ChartSeriesConfig[];
}

export interface SavedChart extends ChartConfig {
  id: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChartPoint {
  start: string;
  value: number | null;
  total: number | null;
}

export interface ChartSeriesData {
  key: string;
  event: string;
  label: string;
  color: string | null;
  axis: ChartAxis;
  metric: ChartMetric;
  unit: ChartUnit;
  type: EventType;
  source: "rollup" | "raw" | "mixed";
  group?: PropValue;
  /** This group holds every value past the property's cardinality limit, not one literal value. */
  other?: true;
  truncated: boolean;
  limitedFrom: string | null;
  points: ChartPoint[];
  summary: { value: number | null; total: number | null };
}

export interface ChartError {
  code: "raw_scan_limit_exceeded" | "raw_scan_budget_exceeded";
  message: string;
}

export interface ChartData {
  interval: "5m" | "15m" | "30m" | "1h" | "1d";
  resolution: "5m" | "1h" | "1d";
  /** From when aggregate counts are complete, or null when no counts were removed. */
  countsFrom: string | null;
  from: string;
  to: string;
  rawFrom: string;
  series: ChartSeriesData[];
  capped: boolean;
  error?: ChartError;
}

export interface ExecutedChart extends ChartConfig {
  id?: string;
  createdAt?: string;
  updatedAt?: string;
  data: ChartData;
}

export function metricUnit(metric: ChartMetric): ChartUnit {
  if (metric === "total" || metric === "ok" || metric === "fail") return "events";
  if (metric === "successRate") return "rate";
  return metric;
}

export function chartFilters(series: ChartSeriesConfig): PropFilter[] {
  return Object.entries(series.where).map(([key, value]) => ({ key, value }));
}

export const CHARTS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS charts (
    id TEXT PRIMARY KEY,
    position INTEGER NOT NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL,
    config TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

interface ChartRow {
  id: string;
  title: string;
  kind: string;
  config: string;
  created_at: number;
  updated_at: number;
}

function chart(r: ChartRow): SavedChart {
  return {
    id: r.id,
    title: r.title,
    kind: r.kind === "bar" ? "bar" : "line",
    series: JSON.parse(r.config) as ChartSeriesConfig[],
    createdAt: new Date(Number(r.created_at)).toISOString(),
    updatedAt: new Date(Number(r.updated_at)).toISOString(),
  };
}

export class ChartStore {
  constructor(private readonly sql: SqlLike) {}

  list(): SavedChart[] {
    return this.sql
      .exec<ChartRow>(`SELECT id, title, kind, config, created_at, updated_at FROM charts ORDER BY position, created_at, id`)
      .toArray()
      .map(chart);
  }

  add(id: string, c: ChartConfig, now: number): SavedChart | null {
    const row = this.sql.exec<{ n: number; p: number | null }>(`SELECT COUNT(*) AS n, MAX(position) AS p FROM charts`).toArray()[0];
    if (Number(row?.n ?? 0) >= MAX_CHARTS) return null;
    const position = row?.p === null || row?.p === undefined ? 0 : Number(row.p) + 1;
    this.sql.exec(
      `INSERT INTO charts (id, position, title, kind, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      position,
      c.title,
      c.kind,
      JSON.stringify(c.series),
      now,
      now,
    );
    return this.list().find((x) => x.id === id)!;
  }

  replace(id: string, c: ChartConfig, now: number): SavedChart | null {
    const found = this.sql.exec(`SELECT 1 AS x FROM charts WHERE id = ?`, id).toArray().length > 0;
    if (!found) return null;
    this.sql.exec(`UPDATE charts SET title = ?, kind = ?, config = ?, updated_at = ? WHERE id = ?`, c.title, c.kind, JSON.stringify(c.series), now, id);
    return this.list().find((x) => x.id === id)!;
  }

  delete(id: string): boolean {
    const found = this.sql.exec(`SELECT 1 AS x FROM charts WHERE id = ?`, id).toArray().length > 0;
    if (found) this.sql.exec(`DELETE FROM charts WHERE id = ?`, id);
    return found;
  }
}

function parseColor(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return undefined;
  const color = raw.trim().replace(/^#/, "").toLowerCase();
  return /^[0-9a-f]{6}$/.test(color) ? color : undefined;
}

function parseSeries(raw: unknown, index: number): ChartSeriesConfig | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return `series.${index} must be an object`;
  const body = raw as Record<string, unknown>;
  if (typeof body.name !== "string" || !NAME_RE.test(body.name)) return `series.${index}.name must be a valid event name`;
  const metric = body.metric ?? "total";
  if (!CHART_METRICS.includes(metric as ChartMetric)) return `series.${index}.metric must be one of ${CHART_METRICS.join(", ")}`;
  const where = parseWhere(body.where, `series.${index}.where`);
  if (typeof where === "string") return where;
  const status = body.status ?? "all";
  if (!["all", "ok", "fail", "none"].includes(status as string)) return `series.${index}.status must be "all", "ok", "fail" or "none"`;
  const label = body.label ?? null;
  if (label !== null && (typeof label !== "string" || !label.trim() || label.trim().length > 80)) return `series.${index}.label must be 1 to 80 characters`;
  const color = parseColor(body.color);
  if (color === undefined) return `series.${index}.color must be 6 hex digits`;
  const axis = body.axis ?? "left";
  if (axis !== "left" && axis !== "right") return `series.${index}.axis must be "left" or "right"`;
  const groupBy = body.groupBy ?? null;
  if (groupBy !== null && (typeof groupBy !== "string" || !PROP_KEY_RE.test(groupBy))) return `series.${index}.groupBy must be a valid property key`;
  const topN = body.topN ?? 3;
  if (!Number.isInteger(topN) || (topN as number) < 1 || (topN as number) > MAX_CHART_GROUPS) {
    return `series.${index}.topN must be a whole number from 1 to ${MAX_CHART_GROUPS}`;
  }
  return {
    name: body.name,
    metric: metric as ChartMetric,
    where: Object.fromEntries(where.map((w) => [w.key, w.value])),
    status: status as ChartStatus,
    label: label === null ? null : (label as string).trim(),
    color,
    axis: axis as ChartAxis,
    groupBy: groupBy as string | null,
    topN: topN as number,
  };
}

export function parseChart(body: Record<string, unknown>): ChartConfig | string {
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title || title.length > 80) return "title must be 1 to 80 characters";
  const kind = body.kind ?? "line";
  if (kind !== "line" && kind !== "bar") return 'kind must be "line" or "bar"';
  if (!Array.isArray(body.series) || body.series.length < 1 || body.series.length > MAX_CHART_SERIES) {
    return `series must be a list of 1 to ${MAX_CHART_SERIES} series`;
  }
  const series: ChartSeriesConfig[] = [];
  for (const [i, raw] of body.series.entries()) {
    const parsed = parseSeries(raw, i);
    if (typeof parsed === "string") return parsed;
    series.push(parsed);
  }
  if (kind === "bar") {
    for (const axis of ["left", "right"] as const) {
      const units = new Set(series.filter((s) => s.axis === axis).map((s) => metricUnit(s.metric)));
      if (units.size > 1) return `series on the ${axis} axis of a stacked bar chart must use compatible units`;
    }
  }
  return { title, kind, series };
}

export function parseChartList(raw: unknown): ChartConfig[] | string {
  if (!Array.isArray(raw)) return "charts must be a list";
  if (raw.length > MAX_CHART_BATCH) return `At most ${MAX_CHART_BATCH} charts per data request`;
  const out: ChartConfig[] = [];
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return `charts.${i} must be an object`;
    const parsed = parseChart(item as Record<string, unknown>);
    if (typeof parsed === "string") return `charts.${i}: ${parsed}`;
    out.push(parsed);
  }
  return out;
}
