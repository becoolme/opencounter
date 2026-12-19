import { ensureMarkIdempotency, MARKS_SCHEMA } from "./marks";
import { applyRetention, longestRetention, type Retention, type RetentionOverride } from "./retention";
import { apiKey, monthStart, nextMonth, parseUsageTotals, type Access, type ApiKey, type ApiKeyRow, type KeyScope, type SqlLike, type Transaction, type UsageDays, type UsageTotals } from "./store";

/** A named group of buckets whose counts are read together, e.g. one product's web, iOS and API buckets. */
export interface Project {
  name: string;
  /** Identifies this incarnation of the name; deleting the project ends it. */
  generation: number;
  buckets: string[];
  /** Anyone can read its counts and open its dashboard at `/p/:project`, without a token. */
  public: boolean;
  /** The time ranges a public project shares, in PUBLIC_RANGES order; every one unless the owner picked some. */
  publicRanges: PublicRange[];
  createdAt: string;
  updatedAt: string;
}

/** The time ranges a public project can share: the dashboard's range buttons. */
export const PUBLIC_RANGES = ["1h", "24h", "7d", "30d", "90d"] as const;
export type PublicRange = (typeof PUBLIC_RANGES)[number];

/** The range a public page opens on: 24h when it is shared, else the shortest shared one. */
export function defaultPublicRange(ranges: readonly PublicRange[]): PublicRange {
  return ranges.includes("24h") ? "24h" : (ranges[0] ?? "24h");
}

/** Ranges from a request body, in PUBLIC_RANGES order; a message when they are not a non-empty list of known ranges. */
export function parsePublicRanges(raw: unknown): PublicRange[] | string {
  const msg = `ranges must be a non-empty list of ${PUBLIC_RANGES.join(", ")}`;
  if (!Array.isArray(raw) || !raw.length || raw.some((r) => !(PUBLIC_RANGES as readonly unknown[]).includes(r))) return msg;
  return PUBLIC_RANGES.filter((r) => raw.includes(r));
}

/**
 * A link that shows a project's dashboard to anyone who has it, read-only like a public page, for
 * some of its buckets and time ranges. A project can have several, each revoked on its own.
 */
export interface ShareLink {
  id: string;
  /** The secret in the link, `/s/:token`; sent as `Bearer ocs_:token` to read. */
  token: string;
  /** A note for the owner, such as who the link is for. */
  label: string | null;
  /** The buckets it shows; null shows every bucket the project holds, later ones too. */
  buckets: string[] | null;
  /** The time ranges it shows, in PUBLIC_RANGES order. */
  ranges: PublicRange[];
  /** Also shows events as they arrive, with their properties, and the latest few events. Off unless chosen. */
  live: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

/** What a share link reads now: its project and the buckets it shows that the project still holds. */
export interface ShareLinkUse {
  project: string;
  buckets: string[];
  ranges: PublicRange[];
  live: boolean;
}

/** The most share links one project has. */
export const MAX_SHARE_LINKS = 50;

/** The project key and the project it reads, after a successful lookup. */
export interface ProjectKeyUse {
  key: ApiKey;
  buckets: string[];
  generation: number;
  owner: string;
}

export type PutProjectResult =
  | { created: boolean; project: Project }
  | { unknownBuckets: string[] }
  | { orphanBuckets: string[] }
  | { tooMany: true };

/** The most buckets one project holds. */
export const MAX_PROJECT_BUCKETS = 20;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS buckets (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL, generation INTEGER)`,
  `CREATE TABLE IF NOT EXISTS projects (
    name TEXT PRIMARY KEY,
    buckets TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    generation INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS resource_generations (
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    generation INTEGER NOT NULL,
    PRIMARY KEY (kind, name)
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
  // Links that show a project's dashboard read-only; `token` is the secret in the link.
  `CREATE TABLE IF NOT EXISTS share_links (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    label TEXT,
    buckets TEXT,
    ranges TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS share_links_project ON share_links (project)`,
  // Settings for every bucket, such as the global retention.
  `CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  // Marks made for a whole project; `scope` is the project name.
  ...MARKS_SCHEMA,
  // Events received by buckets since deleted, so deleting a bucket does not reset its owner's usage.
  `CREATE TABLE IF NOT EXISTS retired_usage (owner TEXT NOT NULL, month TEXT NOT NULL, events INTEGER NOT NULL, PRIMARY KEY (owner, month))`,
  // A deletion being handed off from bucket storage to owner-level usage accounting.
  `CREATE TABLE IF NOT EXISTS pending_deletions (
    name TEXT PRIMARY KEY,
    deletion_id TEXT NOT NULL UNIQUE,
    owner TEXT NOT NULL,
    usage TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Daily detail for deleted buckets, with the earliest time daily counts were kept for that month.
  `CREATE TABLE IF NOT EXISTS retired_usage_daily (
    owner TEXT NOT NULL,
    day TEXT NOT NULL,
    events INTEGER NOT NULL,
    PRIMARY KEY (owner, day)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS retired_usage_daily_from (
    owner TEXT NOT NULL,
    month TEXT NOT NULL,
    since INTEGER NOT NULL,
    PRIMARY KEY (owner, month)
  ) WITHOUT ROWID`,
];

/** Columns added after the first release: [table, column, definition]. */
const COLUMNS: [string, string, string][] = [
  // Retention overrides, as JSON; null inherits every tier.
  ["projects", "retention", "TEXT"],
  ["buckets", "retention", "TEXT"],
  // 1 when a share link also shows events as they arrive.
  ["share_links", "live", "INTEGER"],
  // 1 when anyone may read the project's counts without a token.
  ["projects", "public", "INTEGER"],
  // The time ranges a public project shares, as JSON; null shares every one.
  ["projects", "public_ranges", "TEXT"],
  // "manage" for keys that may also change the project; null reads only.
  ["project_keys", "access", "TEXT"],
  // An all-scope key limited to some projects and buckets, as JSON; null reaches everything.
  ["all_keys", "scope", "TEXT"],
  // Sites a read-only all-scope key may embed charts on, as JSON; null allows any.
  ["all_keys", "origins", "TEXT"],
  // Who owns a bucket, project or all-scope key; null (and "") is the admin token's, the only
  // owner a self-hosted server has. Names are unique across owners.
  ["buckets", "owner", "TEXT"],
  // The live bucket's immutable archive identity (its R2 namespace). Null on rows written before
  // archive generations. Distinct from `generation`, which numbers incarnations of the name.
  ["buckets", "archive_generation", "TEXT"],
  ["projects", "owner", "TEXT"],
  ["all_keys", "owner", "TEXT"],
  // Which incarnation of the name this row is; a row created after one was deleted gets a new one.
  ["buckets", "generation", "INTEGER"],
  ["projects", "generation", "INTEGER"],
];

const retentionSetting = (owner: string) => (owner ? `retention:${owner}` : "retention");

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

const ALL_KEY_COLUMNS = `id, access, prefix, label, origins, scope, created_at, last_used_at`;

/** An all-scope key after a lookup, with the buckets it reaches now; null reach means every bucket. */
export interface AllKeyUse {
  key: ApiKey;
  reach: string[] | null;
  owner: string;
}

/** Why a bucket could not be recorded: its name, or its project's, belongs to another owner. */
export type Taken = { taken: "bucket" | "project" };

/** A bucket row, with the generation that identifies this incarnation of its name. */
export interface BucketRecord {
  name: string;
  generation: number;
  owner: string;
  createdAt: string;
}

/** A project row together with its owner, for authorization checks rather than the public API. */
export interface ProjectRecord extends Project {
  owner: string;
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
  public_ranges: string | null;
  created_at: number;
  updated_at: number;
  generation: number | null;
}

function project(row: ProjectRow): Project {
  return {
    name: row.name,
    generation: Number(row.generation ?? 0),
    buckets: JSON.parse(row.buckets) as string[],
    public: Number(row.public ?? 0) === 1,
    publicRanges: storedRanges(row.public_ranges),
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}

function storedRanges(raw: string | null): PublicRange[] {
  if (!raw) return [...PUBLIC_RANGES];
  const parsed = parsePublicRanges(JSON.parse(raw));
  return typeof parsed === "string" ? [...PUBLIC_RANGES] : parsed;
}

interface ShareRow {
  id: string;
  token: string;
  label: string | null;
  buckets: string | null;
  ranges: string | null;
  live: number | null;
  created_at: number;
  last_used_at: number | null;
}

function shareLink(row: ShareRow): ShareLink {
  return {
    id: row.id,
    token: row.token,
    label: row.label,
    buckets: row.buckets ? (JSON.parse(row.buckets) as string[]) : null,
    ranges: storedRanges(row.ranges),
    live: Number(row.live) === 1,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    lastUsedAt: row.last_used_at === null ? null : new Date(Number(row.last_used_at)).toISOString(),
  };
}

const SHARE_COLUMNS = "id, token, label, buckets, ranges, live, created_at, last_used_at";
/** How often a share link's last use is written down; a page open on it reads every 30 seconds. */
const SHARE_USE_EVERY = 10 * 60 * 1000;

/** Every bucket the project holds is stored as null, so buckets added later are shown too. */
function storedBuckets(buckets: string[] | null, inProject: string[]): string | null {
  if (!buckets || inProject.every((b) => buckets.includes(b))) return null;
  return JSON.stringify(inProject.filter((b) => buckets.includes(b)));
}

function storedRangeList(ranges: PublicRange[]): string | null {
  return ranges.length === PUBLIC_RANGES.length ? null : JSON.stringify(ranges);
}

const KEY_COLUMNS = "id, access, prefix, label, origins, created_at, last_used_at";

export interface PendingDeletion {
  name: string;
  deletionId: string;
  owner: string;
  /** The frozen monthly totals once they have been transferred; null before that handoff commits. */
  usage: UsageTotals | null;
}

interface PendingDeletionRow {
  name: string;
  deletion_id: string;
  owner: string;
  usage: string | null;
}

function pendingDeletion(row: PendingDeletionRow): PendingDeletion {
  return { name: row.name, deletionId: row.deletion_id, owner: row.owner, usage: parseUsageTotals(row.usage) };
}

const DELETION_VERSION_KEY = "deletion_version";

/** The registry's tables: which buckets exist, and the projects that group them. */
export class RegistryStore {
  constructor(
    private readonly sql: SqlLike,
    private readonly transaction: Transaction = (fn) => fn(),
  ) {
    for (const statement of SCHEMA) sql.exec(statement);
    for (const [table, column, type] of COLUMNS) {
      const has = sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some((c) => c.name === column);
      if (!has) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    ensureMarkIdempotency(sql);
    this.ensureGenerations();
    this.settleBuckets(Date.now());
  }

  private nextGeneration(kind: "bucket" | "project", name: string): number {
    const row = this.sql
      .exec<{ generation: number }>(`SELECT generation FROM resource_generations WHERE kind = ? AND name = ?`, kind, name)
      .toArray()[0];
    const generation = Number(row?.generation ?? 0) + 1;
    this.sql.exec(
      `INSERT INTO resource_generations (kind, name, generation) VALUES (?, ?, ?)
       ON CONFLICT (kind, name) DO UPDATE SET generation = excluded.generation`,
      kind,
      name,
      generation,
    );
    return generation;
  }

  private ensureGenerations(): void {
    for (const [kind, table] of [
      ["bucket", "buckets"],
      ["project", "projects"],
    ] as const) {
      for (const row of this.sql.exec<{ name: string }>(`SELECT name FROM ${table} WHERE generation IS NULL`).toArray()) {
        this.sql.exec(`UPDATE ${table} SET generation = ? WHERE name = ?`, this.nextGeneration(kind, row.name), row.name);
      }
    }
  }

  /**
   * Every bucket sits in exactly one project. Older data may have a bucket in none, which then gets
   * a project of its own name, or in several, which keeps it in the first by name only.
   */
  private settleBuckets(now: number): void {
    const seen = new Set<string>();
    for (const p of this.listProjects()) {
      const kept = p.buckets.filter((b) => !seen.has(b));
      for (const b of kept) seen.add(b);
      if (kept.length !== p.buckets.length) this.setBuckets(p.name, kept, now);
    }
    for (const b of this.listBuckets()) if (!seen.has(b.name)) this.placeBucket(b.name, b.name, now, this.bucketOwner(b.name) ?? "");
  }

  private setBuckets(project: string, buckets: string[], now: number): void {
    this.sql.exec(`UPDATE projects SET buckets = ?, updated_at = ? WHERE name = ?`, JSON.stringify(buckets), now, project);
  }

  /** Appends a bucket to a project, creating the project for `owner` when there is none of that name. */
  private placeBucket(bucket: string, project: string, now: number, owner: string): void {
    const p = this.getProject(project);
    if (p) this.setBuckets(project, [...p.buckets, bucket], now);
    else {
      this.sql.exec(
        `INSERT INTO projects (name, buckets, owner, created_at, updated_at, generation) VALUES (?, ?, ?, ?, ?, ?)`,
        project,
        JSON.stringify([bucket]),
        owner || null,
        now,
        now,
        this.nextGeneration("project", project),
      );
    }
  }

  /** Who owns a bucket; null when there is no such bucket. */
  bucketOwner(name: string): string | null {
    const row = this.sql.exec<{ owner: string | null }>(`SELECT owner FROM buckets WHERE name = ?`, name).toArray()[0];
    return row ? (row.owner ?? "") : null;
  }

  /** Who owns a project; null when there is no such project. */
  projectOwner(name: string): string | null {
    const row = this.sql.exec<{ owner: string | null }>(`SELECT owner FROM projects WHERE name = ?`, name).toArray()[0];
    return row ? (row.owner ?? "") : null;
  }

  /** The project holding a bucket; null when it is in none (or does not exist). */
  projectOf(bucket: string): string | null {
    return this.listProjects().find((p) => p.buckets.includes(bucket))?.name ?? null;
  }

  /**
   * Deletes a project left without buckets when nothing of its own would go with it: no keys,
   * marks, retention setting or public page.
   */
  private dropIfBare(project: string): void {
    const p = this.getProject(project);
    if (!p || p.buckets.length || p.public) return;
    const has = (q: string) => this.sql.exec(q, project).toArray().length > 0;
    if (has(`SELECT 1 FROM project_keys WHERE project = ? LIMIT 1`) || has(`SELECT 1 FROM marks WHERE scope = ? LIMIT 1`)) return;
    if (Object.keys(this.getRetention("projects", project) ?? {}).length) return;
    this.sql.exec(`DELETE FROM projects WHERE name = ?`, project);
  }

  /** The retention setting for all of an owner's buckets. */
  getGlobalRetention(owner = ""): RetentionOverride {
    const row = this.sql.exec<{ v: string }>(`SELECT v FROM settings WHERE k = ?`, retentionSetting(owner)).toArray()[0];
    return parseOverride(row?.v);
  }

  setGlobalRetention(o: RetentionOverride, owner = ""): void {
    this.sql.exec(
      `INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`,
      retentionSetting(owner),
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

  /** An owner's global setting over the built-in defaults. */
  globalRetention(defaults: Retention, owner = ""): Retention {
    return applyRetention(defaults, this.getGlobalRetention(owner));
  }

  /** A project's setting over its owner's global one. Null when there is no such project. */
  projectRetention(name: string, defaults: Retention): Retention | null {
    const o = this.getRetention("projects", name);
    return o === null ? null : applyRetention(this.globalRetention(defaults, this.projectOwner(name) ?? ""), o);
  }

  /**
   * What each bucket keeps: its own setting over the longest of its projects' settings, or over
   * the global one when no project lists it. `names` defaults to every bucket.
   */
  bucketRetention(defaults: Retention, names?: string[]): Record<string, { inherited: Retention; effective: Retention }> {
    const globals = new Map<string, Retention>();
    const global = (owner: string | null) => {
      const o = owner ?? "";
      if (!globals.has(o)) globals.set(o, this.globalRetention(defaults, o));
      return globals.get(o)!;
    };
    const rows = this.sql.exec<{ name: string; retention: string | null; owner: string | null }>(`SELECT name, retention, owner FROM buckets`).toArray();
    const wanted = names ? new Set(names) : null;
    const projects = this.sql
      .exec<{ buckets: string; retention: string | null; owner: string | null }>(`SELECT buckets, retention, owner FROM projects`)
      .toArray()
      .map((p) => ({ buckets: JSON.parse(p.buckets) as string[], retention: applyRetention(global(p.owner), parseOverride(p.retention)) }));
    const out: Record<string, { inherited: Retention; effective: Retention }> = {};
    for (const row of rows) {
      if (wanted && !wanted.has(row.name)) continue;
      const inherited = longestRetention(projects.filter((p) => p.buckets.includes(row.name)).map((p) => p.retention)) ?? global(row.owner);
      out[row.name] = { inherited, effective: applyRetention(inherited, parseOverride(row.retention)) };
    }
    return out;
  }

  /**
   * Whether a bucket could be added to `project`: "full" when it already holds the most buckets.
   * A project that does not exist yet is created by adding its first bucket.
   */
  roomIn(project: string): "ok" | "full" {
    return (this.getProject(project)?.buckets.length ?? 0) >= MAX_PROJECT_BUCKETS ? "full" : "ok";
  }

  /**
   * Records a bucket and returns the project it sits in. A new bucket goes into `project`, or into a
   * project of its own name when none is given; a bucket already in a project stays where it is.
   */
  addBucket(name: string, now: number, project?: string, owner = "", archiveGeneration?: string): string | Taken {
    const had = this.bucketOwner(name);
    if (had !== null && had !== owner) return { taken: "bucket" };
    if (had !== null && archiveGeneration) {
      this.sql.exec(`UPDATE buckets SET archive_generation = ? WHERE name = ? AND archive_generation IS NULL`, archiveGeneration, name);
    }
    const holder = had === null ? null : this.projectOf(name);
    if (holder) return holder;
    const target = project ?? name;
    const projectOwner = this.projectOwner(target);
    if (projectOwner !== null && projectOwner !== owner) return { taken: "project" };
    if (had === null) {
      this.sql.exec(
        `INSERT INTO buckets (name, owner, archive_generation, created_at, generation) VALUES (?, ?, ?, ?, ?)`,
        name,
        owner || null,
        archiveGeneration ?? null,
        now,
        this.nextGeneration("bucket", name),
      );
    }
    this.placeBucket(name, target, now, owner);
    return target;
  }

  /** The archive generation recorded for a live bucket; null when it does not exist or predates archive generations. */
  bucketArchiveGeneration(name: string): string | null {
    const row = this.sql.exec<{ archive_generation: string | null }>(`SELECT archive_generation FROM buckets WHERE name = ?`, name).toArray()[0];
    return row?.archive_generation ?? null;
  }

  /** Records a legacy bucket's archive generation once. False when the bucket is missing or has another one. */
  ensureArchiveGeneration(name: string, generation: string): boolean {
    const row = this.sql.exec<{ archive_generation: string | null }>(`SELECT archive_generation FROM buckets WHERE name = ?`, name).toArray()[0];
    if (!row) return false;
    if (row.archive_generation) return row.archive_generation === generation;
    this.sql.exec(`UPDATE buckets SET archive_generation = ? WHERE name = ?`, generation, name);
    return true;
  }

  /** Forgets a bucket and takes it out of its project, which goes too if nothing else is left in it. */
  removeBucket(name: string, now: number): void {
    this.sql.exec(`DELETE FROM buckets WHERE name = ?`, name);
    for (const p of this.listProjects()) {
      if (!p.buckets.includes(name)) continue;
      this.setBuckets(p.name, p.buckets.filter((b) => b !== name), now);
      this.dropIfBare(p.name);
    }
  }

  private deletionVersion(): number {
    return Number(this.sql.exec<{ v: string }>(`SELECT v FROM settings WHERE k = ?`, DELETION_VERSION_KEY).toArray()[0]?.v ?? 0);
  }

  /** A version that changes whenever a deletion handoff does, so usage reads can notice a race. */
  usageVersion(): number {
    return this.deletionVersion();
  }

  private bumpDeletionVersion(): void {
    this.sql.exec(
      `INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT)`,
      DELETION_VERSION_KEY,
      "1",
    );
  }

  private pendingDeletion(name: string): PendingDeletion | null {
    const row = this.sql.exec<PendingDeletionRow>(`SELECT name, deletion_id, owner, usage FROM pending_deletions WHERE name = ?`, name).toArray()[0];
    return row ? pendingDeletion(row) : null;
  }

  /** Every deletion whose handoff has started, whether or not its usage has transferred yet. */
  pendingDeletions(): PendingDeletion[] {
    return this.sql
      .exec<PendingDeletionRow>(`SELECT name, deletion_id, owner, usage FROM pending_deletions ORDER BY name`)
      .toArray()
      .map(pendingDeletion);
  }

  /**
   * Starts deleting `name`, or returns the deletion already in progress so a retry resumes it.
   * Null when the bucket is unknown. The bucket stays listed until `finishDeletion`.
   */
  beginDeletion(name: string, deletionId: string, now: number): PendingDeletion | null {
    const existing = this.pendingDeletion(name);
    if (existing) return existing;
    const owner = this.bucketOwner(name);
    if (owner === null) return null;
    this.transaction(() => {
      this.sql.exec(
        `INSERT INTO pending_deletions (name, deletion_id, owner, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
        name,
        deletionId,
        owner,
        now,
        now,
      );
      this.bumpDeletionVersion();
    });
    return this.pendingDeletion(name);
  }

  /**
   * Durably adds a frozen usage snapshot to the owner's totals. Repeating the same deletion is a
   * no-op, so a caller cannot tell whether an earlier attempt committed before its response was lost.
   */
  transferDeletionUsage(name: string, deletionId: string, usage: UsageTotals, now: number, daily?: UsageDays): boolean {
    const pending = this.pendingDeletion(name);
    if (!pending || pending.deletionId !== deletionId) return false;
    if (pending.usage !== null) return true;
    this.transaction(() => {
      for (const [month, events] of Object.entries(usage)) {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !Number.isInteger(events) || events < 0) continue;
        this.sql.exec(
          `INSERT INTO retired_usage (owner, month, events) VALUES (?, ?, ?) ON CONFLICT (owner, month) DO UPDATE SET events = events + excluded.events`,
          pending.owner,
          month,
          events,
        );
      }
      for (const d of daily?.days ?? []) {
        if (!/^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(d.day) || !Number.isInteger(d.events) || d.events <= 0) continue;
        this.sql.exec(
          `INSERT INTO retired_usage_daily (owner, day, events) VALUES (?, ?, ?) ON CONFLICT (owner, day) DO UPDATE SET events = events + excluded.events`,
          pending.owner,
          d.day,
          d.events,
        );
      }
      // Daily detail exists for each moved month that ends after the bucket started recording it.
      const since = daily?.since ?? null;
      if (since !== null) {
        for (const month of Object.keys(usage)) {
          if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || Date.parse(`${nextMonth(month)}-01T00:00:00.000Z`) <= since) continue;
          this.sql.exec(
            `INSERT INTO retired_usage_daily_from (owner, month, since) VALUES (?, ?, ?)
             ON CONFLICT (owner, month) DO UPDATE SET since = MIN(since, excluded.since)`,
            pending.owner,
            month,
            since,
          );
        }
      }
      this.sql.exec(`UPDATE pending_deletions SET usage = ?, updated_at = ? WHERE name = ?`, JSON.stringify(usage), now, name);
      this.bumpDeletionVersion();
    });
    return true;
  }

  /**
   * Finishes a transferred deletion by removing the bucket from the registry. A missing pending row
   * means a concurrent retry already finished it, so this is an idempotent no-op.
   */
  finishDeletion(name: string, deletionId: string, now: number): boolean {
    const pending = this.pendingDeletion(name);
    if (!pending) return true;
    if (pending.deletionId !== deletionId || pending.usage === null) return false;
    this.transaction(() => {
      this.removeBucket(name, now);
      this.sql.exec(`DELETE FROM pending_deletions WHERE name = ?`, name);
      this.bumpDeletionVersion();
    });
    return true;
  }

  /** Every bucket, or with `owner` only that owner's. */
  listBuckets(owner?: string): { name: string; generation: number; createdAt: string }[] {
    return this.sql
      .exec<{ name: string; created_at: number; owner: string | null; generation: number | null }>(`SELECT name, created_at, owner, generation FROM buckets ORDER BY name`)
      .toArray()
      .filter((r) => owner === undefined || (r.owner ?? "") === owner)
      .map((r) => ({ name: r.name, generation: Number(r.generation ?? 0), createdAt: new Date(Number(r.created_at)).toISOString() }));
  }

  getBucket(name: string): BucketRecord | null {
    const row = this.sql
      .exec<{ name: string; created_at: number; owner: string | null; generation: number | null }>(
        `SELECT name, created_at, owner, generation FROM buckets WHERE name = ?`,
        name,
      )
      .toArray()[0];
    return row
      ? { name: row.name, generation: Number(row.generation ?? 0), owner: row.owner ?? "", createdAt: new Date(Number(row.created_at)).toISOString() }
      : null;
  }

  /** Every bucket's owner, by bucket name, or with `owner` only that owner's buckets. */
  bucketOwners(owner?: string): Map<string, string> {
    const rows =
      owner === undefined
        ? this.sql.exec<{ name: string; owner: string | null }>(`SELECT name, owner FROM buckets`).toArray()
        : this.sql.exec<{ name: string; owner: string | null }>(`SELECT name, owner FROM buckets WHERE COALESCE(owner, '') = ?`, owner).toArray();
    return new Map(rows.map((r) => [r.name, r.owner ?? ""]));
  }

  /**
   * The buckets usage reads live, or with `owner` only that owner's. A pending deletion still counts
   * until its frozen totals transfer; after that only its owner-level totals count, so it is counted
   * exactly once while cleanup finishes.
   */
  countedBucketOwners(owner?: string): Map<string, string> {
    const owners = this.bucketOwners(owner);
    for (const pending of this.pendingDeletions()) {
      if (pending.usage !== null) owners.delete(pending.name);
    }
    return owners;
  }

  /** What deleted buckets received in `month`, by owner, or with `owner` only that owner's. */
  retiredUsage(month: string, owner?: string): Map<string, number> {
    const rows =
      owner === undefined
        ? this.sql.exec<{ owner: string; events: number }>(`SELECT owner, events FROM retired_usage WHERE month = ?`, month).toArray()
        : this.sql.exec<{ owner: string; events: number }>(`SELECT owner, events FROM retired_usage WHERE month = ? AND owner = ?`, month, owner).toArray();
    return new Map(rows.map((r) => [r.owner, Number(r.events)]));
  }

  /** Daily detail of what an owner's deleted buckets received in `month`, and since when it was kept. */
  retiredUsageDaily(owner: string, month: string): UsageDays {
    const since = this.sql
      .exec<{ since: number }>(`SELECT since FROM retired_usage_daily_from WHERE owner = ? AND month = ?`, owner, month)
      .toArray()[0]?.since;
    const days = this.sql
      .exec<{ day: string; events: number }>(
        `SELECT day, events FROM retired_usage_daily WHERE owner = ? AND day >= ? AND day < ? ORDER BY day`,
        owner,
        monthStart(month),
        monthStart(nextMonth(month)),
      )
      .toArray()
      .map((r) => ({ day: r.day, events: Number(r.events) }));
    return { since: since === undefined ? null : Number(since), days };
  }

  /**
   * Creates a project or replaces its buckets. Every bucket must exist. A bucket listed here moves
   * out of the project it was in; one dropped from this project must have somewhere else to go, so
   * dropping a bucket is refused (move it into another project, or delete it, instead).
   */
  putProject(name: string, buckets: string[], now: number, owner = ""): PutProjectResult {
    // A project holds only its owner's buckets; a new one is `owner`'s.
    const own = this.projectOwner(name) ?? owner;
    const known = new Set(this.listBuckets(own).map((b) => b.name));
    const unknownBuckets = buckets.filter((b) => !known.has(b));
    if (unknownBuckets.length) return { unknownBuckets };
    if (buckets.length > MAX_PROJECT_BUCKETS) return { tooMany: true };
    const existing = this.getProject(name);
    const orphanBuckets = (existing?.buckets ?? []).filter((b) => !buckets.includes(b));
    if (orphanBuckets.length) return { orphanBuckets };
    const emptied: string[] = [];
    for (const p of this.listProjects()) {
      if (p.name === name || !p.buckets.some((b) => buckets.includes(b))) continue;
      this.setBuckets(p.name, p.buckets.filter((b) => !buckets.includes(b)), now);
      emptied.push(p.name);
    }
    if (existing) this.setBuckets(name, buckets, now);
    else {
      this.sql.exec(
        `INSERT INTO projects (name, buckets, owner, created_at, updated_at, generation) VALUES (?, ?, ?, ?, ?, ?)`,
        name,
        JSON.stringify(buckets),
        own || null,
        now,
        now,
        this.nextGeneration("project", name),
      );
    }
    for (const p of emptied) this.dropIfBare(p);
    return { created: !existing, project: this.getProject(name)! };
  }

  getProject(name: string): Project | null {
    const row = this.sql
      .exec<ProjectRow>(`SELECT name, buckets, public, public_ranges, created_at, updated_at, generation FROM projects WHERE name = ?`, name)
      .toArray()[0];
    return row ? project(row) : null;
  }

  /** The project and its owner in one read; null when there is no such project. */
  getProjectRecord(name: string): ProjectRecord | null {
    const row = this.sql
      .exec<ProjectRow & { owner: string | null }>(`SELECT name, buckets, public, public_ranges, owner, created_at, updated_at, generation FROM projects WHERE name = ?`, name)
      .toArray()[0];
    return row ? { ...project(row), owner: row.owner ?? "" } : null;
  }

  /** Every project, or with `owner` only that owner's. */
  listProjects(owner?: string): Project[] {
    return this.sql
      .exec<ProjectRow & { owner: string | null }>(`SELECT name, buckets, public, public_ranges, owner, created_at, updated_at, generation FROM projects ORDER BY name`)
      .toArray()
      .filter((r) => owner === undefined || (r.owner ?? "") === owner)
      .map(project);
  }

  /** Null when there is no such project. `ranges` replaces the shared time ranges; left out, they stay. */
  setPublic(name: string, on: boolean, now: number, ranges?: PublicRange[]): Project | null {
    if (!this.getProject(name)) return null;
    this.sql.exec(`UPDATE projects SET public = ?, updated_at = ? WHERE name = ?`, on ? 1 : 0, now, name);
    if (ranges) {
      const all = ranges.length === PUBLIC_RANGES.length;
      this.sql.exec(`UPDATE projects SET public_ranges = ? WHERE name = ?`, all ? null : JSON.stringify(ranges), name);
    }
    return this.getProject(name);
  }

  /**
   * Deletes the project and its keys. False when there was no such project; "has_buckets" while it
   * still holds buckets, which would be left without a project.
   */
  deleteProject(name: string): boolean | "has_buckets" {
    const p = this.getProject(name);
    if (!p) return false;
    if (p.buckets.length) return "has_buckets";
    this.sql.exec(`DELETE FROM project_keys WHERE project = ?`, name);
    this.sql.exec(`DELETE FROM share_links WHERE project = ?`, name);
    this.sql.exec(`DELETE FROM marks WHERE scope = ?`, name);
    this.sql.exec(`DELETE FROM projects WHERE name = ?`, name);
    return true;
  }

  /**
   * A new share link. `buckets` null shows them all; named ones must be the project's. Null when
   * the project does not exist, "full" at `max` links, and the names that are not the project's.
   */
  createShare(
    s: { project: string; id: string; token: string; label: string | null; buckets: string[] | null; ranges: PublicRange[]; live: boolean; max: number },
    now: number,
  ): ShareLink | null | "full" | { notInProject: string[] } {
    const p = this.getProject(s.project);
    if (!p) return null;
    const outside = (s.buckets ?? []).filter((b) => !p.buckets.includes(b));
    if (outside.length) return { notInProject: outside };
    const count = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM share_links WHERE project = ?`, s.project).toArray()[0]!.n;
    if (Number(count) >= s.max) return "full";
    this.sql.exec(
      `INSERT INTO share_links (id, project, token, label, buckets, ranges, live, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      s.id, s.project, s.token, s.label, storedBuckets(s.buckets, p.buckets), storedRangeList(s.ranges), s.live ? 1 : 0, now,
    );
    return this.getShare(s.project, s.id);
  }

  private getShare(project: string, id: string): ShareLink | null {
    const row = this.sql.exec<ShareRow>(`SELECT ${SHARE_COLUMNS} FROM share_links WHERE project = ? AND id = ?`, project, id).toArray()[0];
    return row ? shareLink(row) : null;
  }

  /** The project's share links, oldest first; null when there is no such project. */
  listShares(project: string): ShareLink[] | null {
    if (!this.getProject(project)) return null;
    return this.sql
      .exec<ShareRow>(`SELECT ${SHARE_COLUMNS} FROM share_links WHERE project = ? ORDER BY created_at, id`, project)
      .toArray()
      .map(shareLink);
  }

  /** Changes what a link shows; fields left out stay. Null when there is no such link. */
  updateShare(
    project: string,
    id: string,
    change: { label?: string | null; buckets?: string[] | null; ranges?: PublicRange[]; live?: boolean },
  ): ShareLink | null | { notInProject: string[] } {
    const p = this.getProject(project);
    if (!p || !this.getShare(project, id)) return null;
    if (change.buckets !== undefined) {
      const outside = (change.buckets ?? []).filter((b) => !p.buckets.includes(b));
      if (outside.length) return { notInProject: outside };
      this.sql.exec(`UPDATE share_links SET buckets = ? WHERE id = ?`, storedBuckets(change.buckets, p.buckets), id);
    }
    if (change.label !== undefined) this.sql.exec(`UPDATE share_links SET label = ? WHERE id = ?`, change.label, id);
    if (change.ranges) this.sql.exec(`UPDATE share_links SET ranges = ? WHERE id = ?`, storedRangeList(change.ranges), id);
    if (change.live !== undefined) this.sql.exec(`UPDATE share_links SET live = ? WHERE id = ?`, change.live ? 1 : 0, id);
    return this.getShare(project, id);
  }

  deleteShare(project: string, id: string): boolean {
    const found = this.getShare(project, id) !== null;
    if (found) this.sql.exec(`DELETE FROM share_links WHERE id = ?`, id);
    return found;
  }

  /** What the link with `token` shows now; null when there is none or it shows no bucket the project still holds. */
  useShare(token: string, now: number): ShareLinkUse | null {
    const row = this.sql
      .exec<ShareRow & { project: string }>(`SELECT ${SHARE_COLUMNS}, project FROM share_links WHERE token = ?`, token)
      .toArray()[0];
    if (!row) return null;
    const p = this.getProject(row.project);
    if (!p) return null;
    const link = shareLink(row);
    const buckets = link.buckets ? p.buckets.filter((b) => link.buckets!.includes(b)) : p.buckets;
    if (!buckets.length) return null;
    if (row.last_used_at === null || now - Number(row.last_used_at) > SHARE_USE_EVERY) {
      this.sql.exec(`UPDATE share_links SET last_used_at = ? WHERE id = ?`, now, row.id);
    }
    return { project: p.name, buckets, ranges: link.ranges, live: link.live };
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
    const p = this.getProjectRecord(projectName);
    if (!p) return null;
    if (row.last_used_at === null || now - Number(row.last_used_at) >= 60_000) {
      this.sql.exec(`UPDATE project_keys SET last_used_at = ? WHERE id = ?`, now, row.id);
      row.last_used_at = now;
    }
    return { key: apiKey(row), buckets: p.buckets, generation: p.generation, owner: p.owner };
  }

  /** Null when there are already `max` all-scope keys. */
  createAllKey(k: {
    id: string;
    hash: string;
    prefix: string;
    label: string | null;
    access: Access;
    scope: KeyScope | null;
    origins: string[] | null;
    owner: string;
    max: number;
    now: number;
  }): ApiKey | null {
    const n = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM all_keys WHERE COALESCE(owner, '') = ?`, k.owner).toArray()[0];
    if (Number(n?.n ?? 0) >= k.max) return null;
    const scope = k.scope ? JSON.stringify({ projects: k.scope.projects, buckets: k.scope.buckets }) : null;
    const origins = k.origins ? JSON.stringify(k.origins) : null;
    this.sql.exec(
      `INSERT INTO all_keys (id, hash, prefix, label, access, scope, origins, owner, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      k.id,
      k.hash,
      k.prefix,
      k.label,
      k.access === "manage" ? "manage" : null,
      scope,
      origins,
      k.owner || null,
      k.now,
    );
    return allKey({ id: k.id, access: k.access, prefix: k.prefix, label: k.label, origins, scope, created_at: k.now, last_used_at: null });
  }

  /** An owner's all-scope keys. */
  listAllKeys(owner = ""): ApiKey[] {
    return this.sql
      .exec<ApiKeyRow & { scope: string | null }>(`SELECT ${ALL_KEY_COLUMNS} FROM all_keys WHERE COALESCE(owner, '') = ? ORDER BY created_at, id`, owner)
      .toArray()
      .map(allKey);
  }

  deleteAllKey(id: string, owner = ""): boolean {
    const found = this.sql.exec(`SELECT 1 AS x FROM all_keys WHERE id = ? AND COALESCE(owner, '') = ?`, id, owner).toArray().length > 0;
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
      .exec<ApiKeyRow & { scope: string | null; owner: string | null }>(`SELECT ${ALL_KEY_COLUMNS}, owner FROM all_keys WHERE hash = ?`, hash)
      .toArray()[0];
    if (!row) return null;
    const owner = row.owner ?? "";
    if (row.last_used_at === null || now - Number(row.last_used_at) >= 60_000) {
      this.sql.exec(`UPDATE all_keys SET last_used_at = ? WHERE id = ?`, now, row.id);
      row.last_used_at = now;
    }
    const key = allKey(row);
    if (!key.scope) return { key, reach: null, owner };
    const reach = new Set(key.scope.buckets);
    for (const name of key.scope.projects) for (const b of this.getProject(name)?.buckets ?? []) reach.add(b);
    return { key, reach: [...reach], owner };
  }
}
