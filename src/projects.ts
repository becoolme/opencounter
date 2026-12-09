import { apiKey, type ApiKey, type ApiKeyRow, type SqlLike } from "./store";

/** A named group of buckets whose counts are read together, e.g. one product's web, iOS and API buckets. */
export interface Project {
  name: string;
  buckets: string[];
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
];

interface ProjectRow {
  name: string;
  buckets: string;
  created_at: number;
  updated_at: number;
}

function project(row: ProjectRow): Project {
  return {
    name: row.name,
    buckets: JSON.parse(row.buckets) as string[],
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}

const KEY_COLUMNS = "id, prefix, label, origins, created_at, last_used_at";

/** The registry's tables: which buckets exist, and the projects that group them. */
export class RegistryStore {
  constructor(private readonly sql: SqlLike) {
    for (const statement of SCHEMA) sql.exec(statement);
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
      .exec<ProjectRow>(`SELECT name, buckets, created_at, updated_at FROM projects WHERE name = ?`, name)
      .toArray()[0];
    return row ? project(row) : null;
  }

  listProjects(): Project[] {
    return this.sql
      .exec<ProjectRow>(`SELECT name, buckets, created_at, updated_at FROM projects ORDER BY name`)
      .toArray()
      .map(project);
  }

  /** Deletes the project and its keys. False when there was no such project. */
  deleteProject(name: string): boolean {
    if (!this.getProject(name)) return false;
    this.sql.exec(`DELETE FROM project_keys WHERE project = ?`, name);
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
    max: number;
    now: number;
  }): ApiKey | null {
    if (!this.getProject(k.project)) return null;
    const n = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM project_keys WHERE project = ?`, k.project).toArray()[0];
    if (Number(n?.n ?? 0) >= k.max) return null;
    this.sql.exec(
      `INSERT INTO project_keys (id, project, hash, prefix, label, origins, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      k.id,
      k.project,
      k.hash,
      k.prefix,
      k.label,
      k.origins ? JSON.stringify(k.origins) : null,
      k.now,
    );
    return apiKey({ id: k.id, prefix: k.prefix, label: k.label, origins: k.origins ? JSON.stringify(k.origins) : null, created_at: k.now, last_used_at: null });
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
}
