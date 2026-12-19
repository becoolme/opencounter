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
  /** Optional caller key that makes retries return this mark instead of adding another. */
  idempotencyKey: string | null;
  createdAt: string;
}

export interface MarkInput {
  at: number;
  /** False when `at` was omitted and defaulted to now; an omitted time is not compared on replay. */
  atExplicit?: boolean;
  title: string;
  note: string | null;
  name: string | null;
  url: string | null;
  idempotencyKey: string | null;
}

/** What adding a mark did: a new mark, the one an earlier call with the same key made, or an error. */
export type MarkAddResult = { mark: Mark; duplicate: boolean } | "full" | "conflict";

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
    idempotency_key TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS marks_scope_ts ON marks (scope, ts)`,
];

/**
 * Brings a marks table created before idempotency keys existed up to date: adds the nullable
 * column when missing and ensures its partial unique index. Safe to call on every open.
 */
export function ensureMarkIdempotency(sql: SqlLike): void {
  const exists = sql.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'marks'`).toArray().length > 0;
  if (!exists) return;
  const hasColumn = sql.exec<{ name: string }>(`PRAGMA table_info(marks)`).toArray().some((c) => c.name === "idempotency_key");
  if (!hasColumn) sql.exec(`ALTER TABLE marks ADD COLUMN idempotency_key TEXT`);
  sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS marks_scope_idempotency ON marks (scope, idempotency_key) WHERE idempotency_key IS NOT NULL`);
}

interface MarkRow {
  id: string;
  ts: number;
  title: string;
  note: string | null;
  name: string | null;
  url: string | null;
  idempotency_key: string | null;
  created_at: number;
}

function iso(t: number): string {
  return new Date(t).toISOString();
}

function mark(r: MarkRow): Mark {
  return {
    id: r.id,
    at: iso(Number(r.ts)),
    title: r.title,
    note: r.note,
    name: r.name,
    url: r.url,
    idempotencyKey: r.idempotency_key,
    createdAt: iso(Number(r.created_at)),
  };
}

function sameMark(existing: MarkRow, m: MarkInput): boolean {
  if (m.atExplicit !== false && Number(existing.ts) !== m.at) return false;
  return existing.title === m.title && existing.note === m.note && existing.name === m.name && existing.url === m.url;
}

export class MarkStore {
  constructor(private readonly sql: SqlLike) {}

  /**
   * Adds a mark, or returns the existing one when `idempotencyKey` was already used in `scope`
   * with the same fields. "conflict" when the key was used with different fields; "full" when
   * the scope already has `MAX_MARKS` marks.
   */
  add(scope: string, id: string, m: MarkInput, now: number): MarkAddResult {
    if (m.idempotencyKey !== null) {
      const existing = this.sql
        .exec<MarkRow>(
          `SELECT id, ts, title, note, name, url, idempotency_key, created_at FROM marks
           WHERE scope = ? AND idempotency_key = ? LIMIT 1`,
          scope,
          m.idempotencyKey,
        )
        .toArray()[0];
      if (existing) {
        if (!sameMark(existing, m)) return "conflict";
        return { mark: mark(existing), duplicate: true };
      }
    }
    const n = Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM marks WHERE scope = ?`, scope).toArray()[0]?.n ?? 0);
    if (n >= MAX_MARKS) return "full";
    this.sql.exec(
      `INSERT INTO marks (id, scope, ts, title, note, name, url, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      scope,
      m.at,
      m.title,
      m.note,
      m.name,
      m.url,
      m.idempotencyKey,
      now,
    );
    return {
      mark: { id, at: iso(m.at), title: m.title, note: m.note, name: m.name, url: m.url, idempotencyKey: m.idempotencyKey, createdAt: iso(now) },
      duplicate: false,
    };
  }

  /** Marks in [from, to), oldest first. With `name`, only marks about that event or about everything. */
  list(scope: string, q: { from: number; to: number; name: string | null; limit: number }): Mark[] {
    const byName = q.name === null ? "" : "AND (name IS NULL OR name = ?)";
    const bindings: unknown[] = [scope, q.from, q.to, ...(q.name === null ? [] : [q.name]), q.limit];
    return this.sql
      .exec<MarkRow>(
        `SELECT id, ts, title, note, name, url, idempotency_key, created_at FROM marks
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

export interface MarkOverlapWindow {
  key: string;
  from: number;
  to: number;
}

/**
 * Marks whose timestamps fall in any half-open window, oldest first with ties by id. `windows`
 * carries the keys of every window each mark overlaps, so callers can explain where a possibly
 * confounding change landed without guessing at causation.
 */
export function overlappingMarks<T extends Pick<Mark, "id" | "at" | "title">>(
  marks: T[],
  windows: MarkOverlapWindow[],
  excludeId?: string,
): (T & { windows: string[] })[] {
  const out: (T & { windows: string[] })[] = [];
  const ordered = [...marks].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  for (const mark of ordered) {
    if (mark.id === excludeId) continue;
    const at = Date.parse(mark.at);
    if (!Number.isFinite(at)) continue;
    const keys = windows.filter((w) => w.to > w.from && at >= w.from && at < w.to).map((w) => w.key);
    if (keys.length) out.push({ ...mark, windows: keys });
  }
  return out;
}

const URL_RE = /^https?:\/\/[^\s]{1,490}$/;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,200}$/;

/** A mark from a request body, or an error message. `at` is ms or ISO 8601 and defaults to now. */
export function parseMark(body: Record<string, unknown>, now: number): MarkInput | string {
  let at = now;
  const atExplicit = body.at !== undefined && body.at !== null;
  if (atExplicit) {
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
  const idempotencyKey = body.idempotencyKey ?? null;
  if (idempotencyKey !== null && (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY_RE.test(idempotencyKey))) {
    return "idempotencyKey must be 1 to 200 visible ASCII characters without spaces";
  }
  return {
    at,
    atExplicit,
    title,
    note: (note as string | null) || null,
    name: name as string | null,
    url: url as string | null,
    idempotencyKey: idempotencyKey as string | null,
  };
}
