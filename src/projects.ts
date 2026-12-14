import { MARKS_SCHEMA } from "./marks";
import { applyRetention, longestRetention, type Retention, type RetentionOverride } from "./retention";
import { apiKey, type Access, type ApiKey, type ApiKeyRow, type KeyScope, type SqlLike } from "./store";

/** A named group of buckets whose counts are read together, e.g. one product's web, iOS and API buckets. */
export interface Project {
  name: string;
  buckets: string[];
  /** Anyone can read its counts and open its dashboard at `/p/:project`, without a token. */
  public: boolean;
  createdAt: string;
  updatedAt: string;
}

/** The project key and the project it reads, after a successful lookup. */
export interface ProjectKeyUse {
  key: ApiKey;
  buckets: string[];
}

export type PutProjectResult = { created: boolean; project: Project } | { unknownBuckets: string[] };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS buckets (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS projects (
    name TEXT PRIMARY KEY,
    buckets TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS project_keys (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    label TEXT,
    origins TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS project_keys_project ON project_keys (project)`,
  // All-scope keys: every bucket and project, including ones made later.
  `CREATE TABLE IF NOT EXISTS all_keys (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    label TEXT,
    access TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  )`,
  // Settings for every bucket, such as the global retention.
  `CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  // Marks made for a whole project; `scope` is the project name.
  ...MARKS_SCHEMA,
];

/** Columns added after the first release: [table, column, definition]. */
const COLUMNS: [string, string, string][] = [
  // Retention overrides, as JSON; null inherits every tier.
  ["projects", "retention", "TEXT"],
  ["buckets", "retention", "TEXT"],
  // 1 when anyone may read the project's counts without a token.
  ["projects", "public", "INTEGER"],
  // "manage" for keys that may also change the project; null reads only.
  ["project_keys", "access", "TEXT"],
  // An all-scope key limited to some projects and buckets, as JSON; null reaches everything.
  ["all_keys", "scope", "TEXT"],
];

function parseScope(v: string | null | undefined): KeyScope | null {
  if (!v) return null;
  try {
    const o = JSON.parse(v) as Partial<KeyScope>;
    return { projects: Array.isArray(o.projects) ? o.projects : [], buckets: Array.isArray(o.buckets) ? o.buckets : [] };
  } catch {
    return null;
  }
}

/** The key as it is listed, with its scope. */
function allKey(row: ApiKeyRow & { scope: string | null }): ApiKey {
  return { ...apiKey(row), scope: parseScope(row.scope) };
}

const ALL_KEY_COLUMNS = `id, access, prefix, label, NULL AS origins, scope, created_at, last_used_at`;

/** An all-scope key after a lookup, with the buckets it reaches now; null reach means every bucket. */
export interface AllKeyUse {
  key: ApiKey;
  reach: string[] | null;
}

function parseOverride(v: string | null | undefined): RetentionOverride {
  if (!v) return {};
  try {
    const o = JSON.parse(v) as unknown;
    return o && typeof o === "object" && !Array.isArray(o) ? (o as RetentionOverride) : {};
  } catch {
    return {};
  }
}

interface ProjectRow {
  name: string;
  buckets: string;
  public: number | null;
  created_at: number;
  updated_at: number;
}

function project(row: ProjectRow): Project {
  return {
    name: row.name,
    buckets: JSON.parse(row.buckets) as string[],
    public: Number(row.public ?? 0) === 1,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}

const KEY_COLUMNS = "id, access, prefix, label, origins, created_at, last_used_at";

/** The registry's tables: which buckets exist, and the projects that group them. */
export class RegistryStore {
  constructor(private readonly sql: SqlLike) {
    for (const statement of SCHEMA) sql.exec(statement);
    for (const [table, column, type] of COLUMNS) {
      const has = sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some((c) => c.name === column);
      if (!has) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  getGlobalRetention(): RetentionOverride {
    const row = this.sql.exec<{ v: string }>(`SELECT v FROM settings WHERE k = 'retention'`).toArray()[0];
    return parseOverride(row?.v);
  }

  setGlobalRetention(o: RetentionOverride): void {
    this.sql.exec(
      `INSERT INTO settings (k, v) VALUES ('retention', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`,
      JSON.stringify(o),
    );
  }

  /** Null when there is no such project or bucket. */
  getRetention(kind: "projects" | "buckets", name: string): RetentionOverride | null {
    const row = this.sql.exec<{ retention: string | null }>(`SELECT retention FROM ${kind} WHERE name = ?`, name).toArray()[0];
    return row ? parseOverride(row.retention) : null;
  }

  /** False when there is no such project or bucket. An empty override inherits every tier. */
  setRetention(kind: "projects" | "buckets", name: string, o: RetentionOverride): boolean {
    if (this.getRetention(kind, name) === null) return false;
    this.sql.exec(`UPDATE ${kind} SET retention = ? WHERE name = ?`, Object.keys(o).length ? JSON.stringify(o) : null, name);
    return true;
  }

  /** The global setting over the built-in defaults. */
  globalRetention(defaults: Retention): Retention {
    return applyRetention(defaults, this.getGlobalRetention());
  }

  /** A project's setting over the global one. Null when there is no such project. */
  projectRetention(name: string, defaults: Retention): Retention | null {
    const o = this.getRetention("projects", name);
    return o === null ? null : applyRetention(this.globalRetention(defaults), o);
  }

  /**
   * What each bucket keeps: its own setting over the longest of its projects' settings, or over
   * the global one when no project lists it. `names` defaults to every bucket.
   */
  bucketRetention(defaults: Retention, names?: string[]): Record<string, { inherited: Retention; effective: Retention }> {
    const global = this.globalRetention(defaults);
    const rows = this.sql.exec<{ name: string; retention: string | null }>(`SELECT name, retention FROM buckets`).toArray();
    const wanted = names ? new Set(names) : null;
    const projects = this.sql
      .exec<{ buckets: string; retention: string | null }>(`SELECT buckets, retention FROM projects`)
      .toArray()
      .map((p) => ({ buckets: JSON.parse(p.buckets) as string[], retention: applyRetention(global, parseOverride(p.retention)) }));
    const out: Record<string, { inherited: Retention; effective: Retention }> = {};
    for (const row of rows) {
      if (wanted && !wanted.has(row.name)) continue;
      const inherited = longestRetention(projects.filter((p) => p.buckets.includes(row.name)).map((p) => p.retention)) ?? global;
      out[row.name] = { inherited, effective: applyRetention(inherited, parseOverride(row.retention)) };
    }
    return out;
  }

  addBucket(name: string, now: number): void {
    this.sql.exec(`INSERT OR IGNORE INTO buckets (name, created_at) VALUES (?, ?)`, name, now);
  }

  /** Forgets a bucket and takes it out of every project that listed it. */
  removeBucket(name: string, now: number): void {
    this.sql.exec(`DELETE FROM buckets WHERE name = ?`, name);
    for (const p of this.listProjects()) {
      if (!p.buckets.includes(name)) continue;
      this.sql.exec(
        `UPDATE projects SET buckets = ?, updated_at = ? WHERE name = ?`,
        JSON.stringify(p.buckets.filter((b) => b !== name)),
        now,
        p.name,
      );
    }
  }

  listBuckets(): { name: string; createdAt: string }[] {
    return this.sql
      .exec<{ name: string; created_at: number }>(`SELECT name, created_at FROM buckets ORDER BY name`)
      .toArray()
      .map((r) => ({ name: r.name, createdAt: new Date(Number(r.created_at)).toISOString() }));
  }

  /** Creates or replaces a project. Every bucket must exist. */
  putProject(name: string, buckets: string[], now: number): PutProjectResult {
    const known = new Set(this.listBuckets().map((b) => b.name));
    const unknownBuckets = buckets.filter((b) => !known.has(b));
    if (unknownBuckets.length) return { unknownBuckets };
    const existing = this.getProject(name);
    if (existing) {
      this.sql.exec(`UPDATE projects SET buckets = ?, updated_at = ? WHERE name = ?`, JSON.stringify(buckets), now, name);
    } else {
      this.sql.exec(
        `INSERT INTO projects (name, buckets, created_at, updated_at) VALUES (?, ?, ?, ?)`,
        name,
        JSON.stringify(buckets),
        now,
        now,
      );
    }
    return { created: !existing, project: this.getProject(name)! };
  }

  getProject(name: string): Project | null {
    const row = this.sql
      .exec<ProjectRow>(`SELECT name, buckets, public, created_at, updated_at FROM projects WHERE name = ?`, name)
      .toArray()[0];
    return row ? project(row) : null;
  }

  listProjects(): Project[] {
    return this.sql
      .exec<ProjectRow>(`SELECT name, buckets, public, created_at, updated_at FROM projects ORDER BY name`)
      .toArray()
      .map(project);
  }

  /** Null when there is no such project. */
  setPublic(name: string, on: boolean, now: number): Project | null {
    if (!this.getProject(name)) return null;
    this.sql.exec(`UPDATE projects SET public = ?, updated_at = ? WHERE name = ?`, on ? 1 : 0, now, name);
    return this.getProject(name);
  }

  /** Deletes the project and its keys. False when there was no such project. */
  deleteProject(name: string): boolean {
    if (!this.getProject(name)) return false;
    this.sql.exec(`DELETE FROM project_keys WHERE project = ?`, name);
    this.sql.exec(`DELETE FROM marks WHERE scope = ?`, name);
    this.sql.exec(`DELETE FROM projects WHERE name = ?`, name);
    return true;
  }

  /** Null when the project does not exist or already has `max` keys. */
  createKey(k: {
    project: string;
    id: string;
    hash: string;
    prefix: string;
    label: string | null;
    origins: string[] | null;
    access: Access;
    max: number;
    now: number;
  }): ApiKey | null {
    if (!this.getProject(k.project)) return null;
    const n = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM project_keys WHERE project = ?`, k.project).toArray()[0];
    if (Number(n?.n ?? 0) >= k.max) return null;
    this.sql.exec(
      `INSERT INTO project_keys (id, project, hash, prefix, label, origins, access, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      k.id,
      k.project,
      k.hash,
      k.prefix,
      k.label,
      k.origins ? JSON.stringify(k.origins) : null,
      k.access === "manage" ? "manage" : null,
      k.now,
    );
    return apiKey({ id: k.id, access: k.access, prefix: k.prefix, label: k.label, origins: k.origins ? JSON.stringify(k.origins) : null, created_at: k.now, last_used_at: null });
  }

  /** Null when the project does not exist. */
  listKeys(projectName: string): ApiKey[] | null {
    if (!this.getProject(projectName)) return null;
    return this.sql
      .exec<ApiKeyRow>(`SELECT ${KEY_COLUMNS} FROM project_keys WHERE project = ? ORDER BY created_at, id`, projectName)
      .toArray()
      .map(apiKey);
  }

  deleteKey(projectName: string, id: string): boolean {
    const found =
      this.sql.exec(`SELECT 1 AS x FROM project_keys WHERE project = ? AND id = ?`, projectName, id).toArray().length > 0;
    if (found) this.sql.exec(`DELETE FROM project_keys WHERE id = ?`, id);
    return found;
  }

  /** Looks a key up by hash. Records its use at most once a minute, to keep writes down. */
  useKey(projectName: string, hash: string, now: number): ProjectKeyUse | null {
    const row = this.sql
      .exec<ApiKeyRow & { project: string }>(`SELECT ${KEY_COLUMNS}, project FROM project_keys WHERE hash = ?`, hash)
      .toArray()[0];
    if (!row || row.project !== projectName) return null;
    const p = this.getProject(projectName);
    if (!p) return null;
    if (row.last_used_at === null || now - Number(row.last_used_at) >= 60_000) {
      this.sql.exec(`UPDATE project_keys SET last_used_at = ? WHERE id = ?`, now, row.id);
      row.last_used_at = now;
    }
    return { key: apiKey(row), buckets: p.buckets };
  }

  /** Null when there are already `max` all-scope keys. */
  createAllKey(k: { id: string; hash: string; prefix: string; label: string | null; access: Access; scope: KeyScope | null; max: number; now: number }): ApiKey | null {
    const n = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM all_keys`).toArray()[0];
    if (Number(n?.n ?? 0) >= k.max) return null;
    const scope = k.scope ? JSON.stringify({ projects: k.scope.projects, buckets: k.scope.buckets }) : null;
    this.sql.exec(
      `INSERT INTO all_keys (id, hash, prefix, label, access, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      k.id,
      k.hash,
      k.prefix,
      k.label,
      k.access === "manage" ? "manage" : null,
      scope,
      k.now,
    );
    return allKey({ id: k.id, access: k.access, prefix: k.prefix, label: k.label, origins: null, scope, created_at: k.now, last_used_at: null });
  }

  listAllKeys(): ApiKey[] {
    return this.sql
      .exec<ApiKeyRow & { scope: string | null }>(`SELECT ${ALL_KEY_COLUMNS} FROM all_keys ORDER BY created_at, id`)
      .toArray()
      .map(allKey);
  }

  deleteAllKey(id: string): boolean {
    const found = this.sql.exec(`SELECT 1 AS x FROM all_keys WHERE id = ?`, id).toArray().length > 0;
    if (found) this.sql.exec(`DELETE FROM all_keys WHERE id = ?`, id);
    return found;
  }

  /**
   * Looks an all-scope key up by hash, recording its use at most once a minute. A limited key
   * reaches its buckets and the buckets its projects hold now, so a bucket added to one of its
   * projects later is covered too; projects deleted since are skipped.
   */
  useAllKey(hash: string, now: number): AllKeyUse | null {
    const row = this.sql
      .exec<ApiKeyRow & { scope: string | null }>(`SELECT ${ALL_KEY_COLUMNS} FROM all_keys WHERE hash = ?`, hash)
      .toArray()[0];
    if (!row) return null;
    if (row.last_used_at === null || now - Number(row.last_used_at) >= 60_000) {
      this.sql.exec(`UPDATE all_keys SET last_used_at = ? WHERE id = ?`, now, row.id);
      row.last_used_at = now;
    }
    const key = allKey(row);
    if (!key.scope) return { key, reach: null };
    const reach = new Set(key.scope.buckets);
    for (const name of key.scope.projects) for (const b of this.getProject(name)?.buckets ?? []) reach.add(b);
    return { key, reach: [...reach] };
  }
}
