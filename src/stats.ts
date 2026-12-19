import { LIMITS, NAME_RE, PROP_KEY_RE } from "./validate";
import type { PropFilter, SqlLike } from "./store";

/**
 * Stats: numbers pinned above a bucket's chart. Each is a label and a saved aggregation: the events
 * of one name, optionally only those whose properties match, optionally only successes or failures.
 */

export const MAX_STATS = 24;
export const MAX_STAT_WHERE = 3;

export type StatStatus = "all" | "ok" | "fail";

/** The baseline a caller asks stats to compare with. `off` leaves responses as they were. */
export const STAT_COMPARISONS = ["off", "previous", "yesterday", "lastWeek", "weekAverage"] as const;
export type StatComparisonMode = (typeof STAT_COMPARISONS)[number];

/** Which movement a stat calls better; `neutral` reports the change without judging it. */
export const STAT_DIRECTIONS = ["higher", "lower", "neutral"] as const;
export type StatDirection = (typeof STAT_DIRECTIONS)[number];

/** A useful starting direction for a stat whose owner did not pick one. The dashboard form mirrors this in `inferStatDirection`. */
export function defaultStatDirection(metric: StatMetric, status: StatStatus): StatDirection {
  if (metric === "fail" || (metric === "total" && status === "fail")) return "lower";
  if (metric === "successRate" || metric === "ok" || (metric === "total" && status === "ok")) return "higher";
  return "neutral";
}

/** How a stat turns matching events into its number. Names and units match the Series API metrics. */
export const STAT_METRICS = ["total", "valueSum", "valueAvg", "lastValue", "successRate", "ok", "fail"] as const;
export type StatMetric = (typeof STAT_METRICS)[number];

export interface StatQuery {
  name: string;
  where: PropFilter[];
  status: StatStatus;
  /** Optional only for callers from before metric existed; defaults to total. */
  metric?: StatMetric;
}

export interface StatMetricParts {
  total: number;
  ok: number;
  fail: number;
  valueSum: number;
  valueCount: number;
  lastValue: number | null;
}

export function sumStatMetricParts(list: StatMetricParts[]): StatMetricParts {
  const out: StatMetricParts = { total: 0, ok: 0, fail: 0, valueSum: 0, valueCount: 0, lastValue: null };
  for (const p of list) {
    out.total += p.total;
    out.ok += p.ok;
    out.fail += p.fail;
    out.valueSum += p.valueSum;
    out.valueCount += p.valueCount;
    if (p.lastValue !== null) out.lastValue = (out.lastValue ?? 0) + p.lastValue;
  }
  return out;
}

export function statMetricValue(metric: StatMetric, status: StatStatus, p: StatMetricParts): number | null {
  if (metric === "successRate") return p.ok + p.fail === 0 ? null : p.ok / (p.ok + p.fail);
  if (metric === "valueAvg") return p.valueCount ? p.valueSum / p.valueCount : null;
  if (metric === "valueSum") return p.valueSum;
  if (metric === "lastValue") return p.lastValue;
  if (metric === "ok") return p.ok;
  if (metric === "fail") return p.fail;
  return status === "ok" ? p.ok : status === "fail" ? p.fail : p.total;
}

export interface Stat {
  id: string;
  label: string;
  name: string;
  where: Record<string, PropFilter["value"]>;
  status: StatStatus;
  metric: StatMetric;
  direction: StatDirection;
  createdAt: string;
}

export interface StatInput {
  label: string;
  name: string;
  where: PropFilter[];
  status: StatStatus;
  /** Defaults to total for callers from before metric existed. */
  metric?: StatMetric;
  /** Defaults to a direction inferred from the metric and outcome. */
  direction?: StatDirection;
}

export const STATS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS stats (
    id TEXT PRIMARY KEY,
    position INTEGER NOT NULL,
    label TEXT NOT NULL,
    name TEXT NOT NULL,
    filter TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
];

/** Added after the first stats release; existing rows keep counting events (`total`). */
export const STATS_MIGRATIONS = [`ALTER TABLE stats ADD COLUMN metric TEXT NOT NULL DEFAULT 'total'`];

/**
 * The direction column, added after stats first shipped. Like the marks idempotency key this is
 * ensured outside the counted migrations: those are ordered, and a migration added in the middle
 * of them would never run on buckets that already passed its position.
 */
export function ensureStatDirection(sql: SqlLike): void {
  const exists = sql.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'stats'`).toArray().length > 0;
  if (!exists) return;
  const hasColumn = sql.exec<{ name: string }>(`PRAGMA table_info(stats)`).toArray().some((c) => c.name === "direction");
  if (hasColumn) return;
  sql.exec(`ALTER TABLE stats ADD COLUMN direction TEXT NOT NULL DEFAULT 'neutral'`);
  sql.exec(`UPDATE stats SET direction = CASE
    WHEN metric = 'fail' OR (metric = 'total' AND status = 'fail') THEN 'lower'
    WHEN metric IN ('successRate', 'ok') OR (metric = 'total' AND status = 'ok') THEN 'higher'
    ELSE 'neutral'
  END`);
}

interface StatRow {
  id: string;
  label: string;
  name: string;
  filter: string;
  status: string;
  metric: string | null;
  direction: string | null;
  created_at: number;
}

function stat(r: StatRow): Stat {
  const where = JSON.parse(r.filter) as PropFilter[];
  const metric = STAT_METRICS.includes(r.metric as StatMetric) ? (r.metric as StatMetric) : "total";
  const status = r.status as StatStatus;
  return {
    id: r.id,
    label: r.label,
    name: r.name,
    where: Object.fromEntries(where.map((w) => [w.key, w.value])),
    status,
    metric,
    direction: STAT_DIRECTIONS.includes(r.direction as StatDirection) ? (r.direction as StatDirection) : defaultStatDirection(metric, status),
    createdAt: new Date(Number(r.created_at)).toISOString(),
  };
}

export function statQuery(s: Stat): StatQuery {
  return { name: s.name, where: Object.entries(s.where).map(([key, value]) => ({ key, value })), status: s.status, metric: s.metric };
}

export class StatStore {
  constructor(private readonly sql: SqlLike) {}

  list(): Stat[] {
    return this.sql
      .exec<StatRow>(`SELECT id, label, name, filter, status, metric, direction, created_at FROM stats ORDER BY position, created_at, id`)
      .toArray()
      .map(stat);
  }

  /** Null when there are already `MAX_STATS`. New stats go last. */
  add(id: string, s: StatInput, now: number): Stat | null {
    const row = this.sql.exec<{ n: number; p: number | null }>(`SELECT COUNT(*) AS n, MAX(position) AS p FROM stats`).toArray()[0];
    if (Number(row?.n ?? 0) >= MAX_STATS) return null;
    const position = row?.p === null || row?.p === undefined ? 0 : Number(row.p) + 1;
    const metric = s.metric ?? "total";
    this.sql.exec(
      `INSERT INTO stats (id, position, label, name, filter, status, metric, direction, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      position,
      s.label,
      s.name,
      JSON.stringify(s.where),
      s.status,
      metric,
      s.direction ?? defaultStatDirection(metric, s.status),
      now,
    );
    return this.list().find((x) => x.id === id)!;
  }

  /** Null when there is no such stat. */
  update(id: string, s: Partial<StatInput>): Stat | null {
    const current = this.list().find((x) => x.id === id);
    if (!current) return null;
    const next = { ...statQuery(current), label: current.label, ...s };
    this.sql.exec(
      `UPDATE stats SET label = ?, name = ?, filter = ?, status = ?, metric = ?, direction = ? WHERE id = ?`,
      next.label,
      next.name,
      JSON.stringify(next.where),
      next.status,
      next.metric ?? current.metric,
      s.direction ?? current.direction,
      id,
    );
    return this.list().find((x) => x.id === id)!;
  }

  /** Puts the stats in the given order; ids not named keep their order after the named ones. False when an id is unknown. */
  reorder(ids: string[]): boolean {
    const current = this.list().map((s) => s.id);
    if (ids.some((id) => !current.includes(id))) return false;
    const order = [...new Set(ids), ...current.filter((id) => !ids.includes(id))];
    order.forEach((id, i) => this.sql.exec(`UPDATE stats SET position = ? WHERE id = ?`, i, id));
    return true;
  }

  delete(id: string): boolean {
    const found = this.sql.exec(`SELECT 1 AS x FROM stats WHERE id = ?`, id).toArray().length > 0;
    if (found) this.sql.exec(`DELETE FROM stats WHERE id = ?`, id);
    return found;
  }
}

const STATUSES: StatStatus[] = ["all", "ok", "fail"];

/** Why a metric and status cannot be combined, or null when they can. Outcome metrics select their own outcome. */
export function statStatusProblem(metric: StatMetric, status: StatStatus): string | null {
  return metric !== "total" && status !== "all" ? `metric "${metric}" needs status "all"` : null;
}

/** Why a stat cannot be saved as given, or null when it can. Only gauges have a latest reading. */
export function statProblem(metric: StatMetric, status: StatStatus, gauge: boolean): string | null {
  const problem = statStatusProblem(metric, status);
  if (problem) return problem;
  return metric === "lastValue" && !gauge ? 'metric "lastValue" is only for gauge events' : null;
}

/** Property filters from a JSON object, or an error message. */
export function parseWhere(obj: unknown, field = "where"): PropFilter[] | string {
  if (obj === undefined || obj === null) return [];
  if (typeof obj !== "object" || Array.isArray(obj)) return `${field} must be a JSON object of property values`;
  const entries = Object.entries(obj as Record<string, unknown>);
  if (entries.length > MAX_STAT_WHERE) return `${field} takes at most ${MAX_STAT_WHERE} properties`;
  const out: PropFilter[] = [];
  for (const [key, value] of entries) {
    if (!PROP_KEY_RE.test(key)) return `${field} key "${key}" must be 1-50 letters, digits, _ or -`;
    const ok =
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && value.length <= LIMITS.maxPropStringLength);
    if (!ok) return `${field}.${key} must be a string, number, boolean or null`;
    out.push({ key, value: value as PropFilter["value"] });
  }
  return out;
}

/**
 * A stat from a request body, or an error message. With `partial`, only the fields given are
 * checked and returned, for an update.
 */
export function parseStat(body: Record<string, unknown>, partial: boolean): Partial<StatInput> | string {
  const out: Partial<StatInput> = {};
  if (!partial || body.label !== undefined) {
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label || label.length > 60) return "label must be 1 to 60 characters";
    out.label = label;
  }
  if (!partial || body.name !== undefined) {
    if (typeof body.name !== "string" || !NAME_RE.test(body.name)) return "name must be a valid event name";
    out.name = body.name;
  }
  if (!partial || body.where !== undefined) {
    const where = parseWhere(body.where);
    if (typeof where === "string") return where;
    out.where = where;
  }
  if (!partial || body.status !== undefined) {
    const status = body.status ?? "all";
    if (!STATUSES.includes(status as StatStatus)) return 'status must be "all", "ok" or "fail"';
    out.status = status as StatStatus;
  }
  if (!partial || body.metric !== undefined) {
    const metric = body.metric ?? "total";
    if (!STAT_METRICS.includes(metric as StatMetric)) return `metric must be one of ${STAT_METRICS.join(", ")}`;
    out.metric = metric as StatMetric;
  }
  if (!partial || body.direction !== undefined) {
    const direction = body.direction ?? defaultStatDirection((out.metric ?? "total") as StatMetric, (out.status ?? "all") as StatStatus);
    if (!STAT_DIRECTIONS.includes(direction as StatDirection)) return `direction must be one of ${STAT_DIRECTIONS.join(", ")}`;
    out.direction = direction as StatDirection;
  }
  if (out.metric !== undefined && out.status !== undefined) {
    const problem = statStatusProblem(out.metric, out.status);
    if (problem) return problem;
  }
  return out;
}
