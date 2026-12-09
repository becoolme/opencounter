import { NAME_RE } from "./validate";
import type { SqlLike } from "./store";

/**
 * Marks: a note pinned to a point in time ("shipped v2 onboarding", "turned on the new
 * cache") so a change in the counts can be traced to what was done. A bucket keeps its own;
 * the registry keeps the ones made for a whole project. Retention never removes them.
 */

export const MAX_MARKS = 5000;

export interface Mark {
  id: string;
  at: string;
  title: string;
  note: string | null;
  /** The event the mark is about, or null for the whole bucket or project. */
  name: string | null;
  url: string | null;
  createdAt: string;
}

export interface MarkInput {
  at: number;
  title: string;
  note: string | null;
  name: string | null;
  url: string | null;
}

/** `scope` is "" in a bucket and the project name in the registry. */
export const MARKS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS marks (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    ts INTEGER NOT NULL,
    title TEXT NOT NULL,
    note TEXT,
    name TEXT,
    url TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS marks_scope_ts ON marks (scope, ts)`,
];

interface MarkRow {
  id: string;
  ts: number;
  title: string;
  note: string | null;
  name: string | null;
  url: string | null;
  created_at: number;
}

function iso(t: number): string {
  return new Date(t).toISOString();
}

function mark(r: MarkRow): Mark {
  return { id: r.id, at: iso(Number(r.ts)), title: r.title, note: r.note, name: r.name, url: r.url, createdAt: iso(Number(r.created_at)) };
}

export class MarkStore {
  constructor(private readonly sql: SqlLike) {}

  /** Null when the scope already has `MAX_MARKS` marks. */
  add(scope: string, id: string, m: MarkInput, now: number): Mark | null {
    const n = Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM marks WHERE scope = ?`, scope).toArray()[0]?.n ?? 0);
    if (n >= MAX_MARKS) return null;
    this.sql.exec(
      `INSERT INTO marks (id, scope, ts, title, note, name, url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      scope,
      m.at,
      m.title,
      m.note,
      m.name,
      m.url,
      now,
    );
    return { id, at: iso(m.at), title: m.title, note: m.note, name: m.name, url: m.url, createdAt: iso(now) };
  }

  /** Marks in [from, to), oldest first. With `name`, only marks about that event or about everything. */
  list(scope: string, q: { from: number; to: number; name: string | null; limit: number }): Mark[] {
    const byName = q.name === null ? "" : "AND (name IS NULL OR name = ?)";
    const bindings: unknown[] = [scope, q.from, q.to, ...(q.name === null ? [] : [q.name]), q.limit];
    return this.sql
      .exec<MarkRow>(
        `SELECT id, ts, title, note, name, url, created_at FROM marks
         WHERE scope = ? AND ts >= ? AND ts < ? ${byName} ORDER BY ts DESC, id LIMIT ?`,
        ...bindings,
      )
      .toArray()
      .map(mark)
      .reverse();
  }

  delete(scope: string, id: string): boolean {
    const found = this.sql.exec(`SELECT 1 AS x FROM marks WHERE scope = ? AND id = ?`, scope, id).toArray().length > 0;
    if (found) this.sql.exec(`DELETE FROM marks WHERE scope = ? AND id = ?`, scope, id);
    return found;
  }

  clear(scope: string): void {
    this.sql.exec(`DELETE FROM marks WHERE scope = ?`, scope);
  }
}

const URL_RE = /^https?:\/\/[^\s]{1,490}$/;

/** A mark from a request body, or an error message. `at` is ms or ISO 8601 and defaults to now. */
export function parseMark(body: Record<string, unknown>, now: number): MarkInput | string {
  let at = now;
  if (body.at !== undefined && body.at !== null) {
    const raw = body.at;
    at = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN;
    if (!Number.isFinite(at)) return "at must be milliseconds since the epoch or an ISO 8601 time";
    at = Math.round(at);
    if (at < Date.UTC(2000, 0, 1) || at > now + 366 * 86_400_000) return "at must be after 2000 and at most a year ahead";
  }
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title || title.length > 200) return "title must be 1 to 200 characters";
  const note = body.note ?? null;
  if (note !== null && (typeof note !== "string" || note.length > 2000)) return "note must be a string of at most 2000 characters";
  const name = body.name ?? null;
  if (name !== null && (typeof name !== "string" || !NAME_RE.test(name))) return "name must be a valid event name";
  const url = body.url ?? null;
  if (url !== null && (typeof url !== "string" || !URL_RE.test(url))) return "url must be an http(s) link of at most 500 characters";
  return { at, title, note: (note as string | null) || null, name: name as string | null, url: url as string | null };
}
