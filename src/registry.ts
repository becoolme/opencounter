import { DurableObject } from "cloudflare:workers";
import { retentionDays, type Env } from "./env";
import { MarkStore, type MarkInput } from "./marks";
import { RegistryStore } from "./projects";
import { defaultRetention, type Retention, type RetentionOverride } from "./retention";
import type { Access, KeyScope, SqlLike } from "./store";

/**
 * A single instance that remembers which buckets exist and which projects group them.
 * Not on the ingest path; read queries touch it only to resolve a project.
 */
export class Registry extends DurableObject<Env> {
  private readonly store: RegistryStore;
  private readonly marks: MarkStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new RegistryStore(ctx.storage.sql as unknown as SqlLike);
    this.marks = new MarkStore(ctx.storage.sql as unknown as SqlLike);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS oauth_used (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`);
  }

  /** Marks an OAuth code or refresh token as used; false when it already was. Forgets expired ones. */
  async claimOnce(id: string, expiresAt: number): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    sql.exec(`DELETE FROM oauth_used WHERE expires_at < ?`, Date.now());
    if (sql.exec(`SELECT 1 FROM oauth_used WHERE id = ?`, id).toArray().length) return false;
    sql.exec(`INSERT INTO oauth_used (id, expires_at) VALUES (?, ?)`, id, expiresAt);
    return true;
  }

  private defaults(): Retention {
    return defaultRetention(retentionDays(this.env));
  }

  /** What each named bucket keeps now, for the worker to pass on to the buckets. */
  private push(names?: string[]): Record<string, Retention> {
    return Object.fromEntries(Object.entries(this.store.bucketRetention(this.defaults(), names)).map(([b, r]) => [b, r.effective]));
  }

  /** Whether `project` has room for another bucket; a missing project has. */
  async roomIn(project: string) {
    return this.store.roomIn(project);
  }

  /** Records a bucket, in `project` (or one of its own name) when it is new; returns that and what it keeps. */
  async add(name: string, project?: string) {
    const holder = this.store.addBucket(name, Date.now(), project);
    return { project: holder, push: this.push([name]) };
  }

  async remove(name: string) {
    this.store.removeBucket(name, Date.now());
  }

  async list() {
    return this.store.listBuckets();
  }

  /** Also returns what the buckets it adds or drops keep now. */
  async putProject(name: string, buckets: string[]) {
    const before = this.store.getProject(name)?.buckets ?? [];
    const result = this.store.putProject(name, buckets, Date.now());
    return { ...result, push: "project" in result ? this.push([...new Set([...before, ...buckets])]) : {} };
  }

  async getProject(name: string) {
    return this.store.getProject(name);
  }

  async setProjectPublic(name: string, on: boolean) {
    return this.store.setPublic(name, on, Date.now());
  }

  async listProjects() {
    return this.store.listProjects();
  }

  /** Null when there was no such project, "has_buckets" while it holds any; otherwise done. */
  async deleteProject(name: string) {
    const done = this.store.deleteProject(name);
    if (done === "has_buckets") return done;
    return done ? { push: {} } : null;
  }

  async getGlobalRetention() {
    const defaults = this.defaults();
    return { retention: this.store.getGlobalRetention(), inherited: defaults, effective: this.store.globalRetention(defaults) };
  }

  async setGlobalRetention(o: RetentionOverride) {
    this.store.setGlobalRetention(o);
    return { ...(await this.getGlobalRetention()), push: this.push() };
  }

  async getProjectRetention(name: string) {
    const retention = this.store.getRetention("projects", name);
    if (retention === null) return null;
    const defaults = this.defaults();
    return { retention, inherited: this.store.globalRetention(defaults), effective: this.store.projectRetention(name, defaults)! };
  }

  async setProjectRetention(name: string, o: RetentionOverride) {
    if (!this.store.setRetention("projects", name, o)) return null;
    return { ...(await this.getProjectRetention(name))!, push: this.push(this.store.getProject(name)!.buckets) };
  }

  async getBucketRetention(name: string) {
    const retention = this.store.getRetention("buckets", name);
    if (retention === null) return null;
    const r = this.store.bucketRetention(this.defaults(), [name])[name]!;
    const project = this.store.projectOf(name);
    return { retention, ...r, project, projects: project ? [project] : [] };
  }

  async setBucketRetention(name: string, o: RetentionOverride) {
    if (!this.store.setRetention("buckets", name, o)) return null;
    return { ...(await this.getBucketRetention(name))!, push: this.push([name]) };
  }

  async createProjectKey(k: { project: string; id: string; hash: string; prefix: string; label: string | null; origins: string[] | null; access: Access; max: number }) {
    return this.store.createKey({ ...k, now: Date.now() });
  }

  async listProjectKeys(project: string) {
    return this.store.listKeys(project);
  }

  async deleteProjectKey(project: string, id: string) {
    return this.store.deleteKey(project, id);
  }

  async useProjectKey(project: string, hash: string) {
    return this.store.useKey(project, hash, Date.now());
  }

  async createAllKey(k: { id: string; hash: string; prefix: string; label: string | null; access: Access; scope: KeyScope | null; origins: string[] | null; max: number }) {
    return this.store.createAllKey({ ...k, now: Date.now() });
  }

  async listAllKeys() {
    return this.store.listAllKeys();
  }

  async deleteAllKey(id: string) {
    return this.store.deleteAllKey(id);
  }

  async useAllKey(hash: string) {
    return this.store.useAllKey(hash, Date.now());
  }

  /** Null when the project does not exist; "full" when it has as many marks as it may. */
  async addProjectMark(project: string, id: string, m: MarkInput) {
    if (!this.store.getProject(project)) return null;
    return this.marks.add(project, id, m, Date.now()) ?? "full";
  }

  async listProjectMarks(project: string, q: { from: number; to: number; name: string | null; limit: number }) {
    return this.store.getProject(project) ? this.marks.list(project, q) : null;
  }

  async deleteProjectMark(project: string, id: string) {
    return this.marks.delete(project, id);
  }
}
