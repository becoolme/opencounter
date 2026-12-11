import { LIMITS, NAME_RE, PROP_KEY_RE } from "./validate";
import type { PropFilter, SqlLike } from "./store";

/**
 * Stats: numbers pinned above a bucket's chart. Each is a label and a saved count: the events of
 * one name, optionally only those whose properties match, optionally only successes or failures.
 */

export const MAX_STATS = 24;
export const MAX_STAT_WHERE = 3;

export type StatStatus = "all" | "ok" | "fail";

export interface StatQuery {
  name: string;
  where: PropFilter[];
  status: StatStatus;
}

export interface Stat {
  id: string;
  label: string;
  name: string;
  where: Record<string, PropFilter["value"]>;
  status: StatStatus;
  createdAt: string;
}

export interface StatInput {
  label: string;
  name: string;
  where: PropFilter[];
  status: StatStatus;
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

interface StatRow {
  id: string;
  label: string;
  name: string;
  filter: string;
  status: string;
  created_at: number;
}

function stat(r: StatRow): Stat {
  const where = JSON.parse(r.filter) as PropFilter[];
  return {
    id: r.id,
    label: r.label,
    name: r.name,
    where: Object.fromEntries(where.map((w) => [w.key, w.value])),
    status: r.status as StatStatus,
    createdAt: new Date(Number(r.created_at)).toISOString(),
  };
}

export function statQuery(s: Stat): StatQuery {
  return { name: s.name, where: Object.entries(s.where).map(([key, value]) => ({ key, value })), status: s.status };
}

export class StatStore {
  constructor(private readonly sql: SqlLike) {}

  list(): Stat[] {
    return this.sql
      .exec<StatRow>(`SELECT id, label, name, filter, status, created_at FROM stats ORDER BY position, created_at, id`)
      .toArray()
      .map(stat);
  }

  /** Null when there are already `MAX_STATS`. New stats go last. */
  add(id: string, s: StatInput, now: number): Stat | null {
    const row = this.sql.exec<{ n: number; p: number | null }>(`SELECT COUNT(*) AS n, MAX(position) AS p FROM stats`).toArray()[0];
    if (Number(row?.n ?? 0) >= MAX_STATS) return null;
    const position = row?.p === null || row?.p === undefined ? 0 : Number(row.p) + 1;
    this.sql.exec(
      `INSERT INTO stats (id, position, label, name, filter, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      position,
      s.label,
      s.name,
      JSON.stringify(s.where),
      s.status,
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
      `UPDATE stats SET label = ?, name = ?, filter = ?, status = ? WHERE id = ?`,
      next.label,
      next.name,
      JSON.stringify(next.where),
      next.status,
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
  return out;
}
