import { DurableObject } from "cloudflare:workers";
import { retentionDays, type Env } from "./env";
import { MarkStore, type MarkInput } from "./marks";
import { MAX_SHARE_LINKS, RegistryStore, type PublicRange } from "./projects";
import { defaultRetention, type Retention, type RetentionOverride } from "./retention";
import type { Access, KeyScope, SqlLike, UsageDays, UsageTotals } from "./store";

/**
 * A single instance that remembers which buckets exist and which projects group them.
 * Not on the ingest path; read queries touch it only to resolve a project.
 */
export class Registry extends DurableObject<Env> {
  private readonly store: RegistryStore;
  private readonly marks: MarkStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new RegistryStore(ctx.storage.sql as unknown as SqlLike, (fn) => ctx.storage.transactionSync(fn));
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

  /**
   * Records a bucket for `owner`, in `project` (or one of its own name) when it is new; returns that
   * and what it keeps, or which name another owner holds.
   */
  async add(name: string, project?: string, owner = "", archiveGeneration?: string) {
    const holder = this.store.addBucket(name, Date.now(), project, owner, archiveGeneration);
    if (typeof holder !== "string") return holder;
    return { project: holder, push: this.push([name]) };
  }

  async archiveGeneration(name: string) {
    return this.store.bucketArchiveGeneration(name);
  }

  async ensureArchiveGeneration(name: string, generation: string) {
    return this.store.ensureArchiveGeneration(name, generation);
  }

  /** Starts a deletion handoff, or resumes the one already in progress for `name`. */
  async beginDeletion(name: string) {
    return this.store.beginDeletion(name, crypto.randomUUID(), Date.now());
  }

  /** Durably moves the frozen monthly totals, and their daily rows, of a pending deletion to its owner. */
  async transferDeletionUsage(name: string, deletionId: string, usage: UsageTotals, daily?: UsageDays) {
    return this.store.transferDeletionUsage(name, deletionId, usage, Date.now(), daily);
  }

  /** Removes the bucket registration once its local storage has been destroyed. */
  async finishDeletion(name: string, deletionId: string) {
    return this.store.finishDeletion(name, deletionId, Date.now());
  }

  /** Every bucket, or with `owner` only that owner's. */
  async list(owner?: string) {
    return this.store.listBuckets(owner);
  }

  async getBucket(name: string) {
    return this.store.getBucket(name);
  }

  /** Who owns a bucket and a project of the same name; null for one that does not exist. */
  async ownerOf(name: string) {
    return { bucket: this.store.bucketOwner(name), project: this.store.projectOwner(name) };
  }

  /**
   * Every registered bucket's owner, the subset usage still reads live, what deleted buckets received
   * in `month` by owner, and a deletion handoff version; with `owner`, only that owner's rows. Once a
   * deletion's totals have transferred, its bucket is left out of `counted` so it is counted exactly
   * once while local cleanup is pending.
   */
  async usageOwners(month: string, owner?: string) {
    return {
      buckets: Object.fromEntries(this.store.bucketOwners(owner)),
      counted: Object.fromEntries(this.store.countedBucketOwners(owner)),
      retired: Object.fromEntries(this.store.retiredUsage(month, owner)),
      version: this.store.usageVersion(),
    };
  }

  /** Daily detail of an owner's deleted buckets in `month`. */
  async retiredUsageDaily(owner: string, month: string) {
    return this.store.retiredUsageDaily(owner, month);
  }

  /** Also returns what the buckets it adds or drops keep now. A new project is `owner`'s. */
  async putProject(name: string, buckets: string[], owner = "") {
    const before = this.store.getProject(name)?.buckets ?? [];
    const result = this.store.putProject(name, buckets, Date.now(), owner);
    return { ...result, push: "project" in result ? this.push([...new Set([...before, ...buckets])]) : {} };
  }

  async getProject(name: string) {
    return this.store.getProject(name);
  }

  /** The project currently holding a bucket, or null when it is in none. */
  async projectOf(bucket: string) {
    return this.store.projectOf(bucket);
  }

  async getProjectRecord(name: string) {
    return this.store.getProjectRecord(name);
  }

  async setProjectPublic(name: string, on: boolean, ranges?: PublicRange[]) {
    return this.store.setPublic(name, on, Date.now(), ranges);
  }

  /** Every project, or with `owner` only that owner's. */
  async listProjects(owner?: string) {
    return this.store.listProjects(owner);
  }

  /** Null when there was no such project, "has_buckets" while it holds any; otherwise done. */
  async deleteProject(name: string) {
    const done = this.store.deleteProject(name);
    if (done === "has_buckets") return done;
    return done ? { push: {} } : null;
  }

  /** The setting for all of an owner's buckets. */
  async getGlobalRetention(owner = "") {
    const defaults = this.defaults();
    return { retention: this.store.getGlobalRetention(owner), inherited: defaults, effective: this.store.globalRetention(defaults, owner) };
  }

  async setGlobalRetention(o: RetentionOverride, owner = "") {
    this.store.setGlobalRetention(o, owner);
    return { ...(await this.getGlobalRetention(owner)), push: this.push(this.store.listBuckets(owner).map((b) => b.name)) };
  }

  async getProjectRetention(name: string) {
    const retention = this.store.getRetention("projects", name);
    if (retention === null) return null;
    const defaults = this.defaults();
    return { retention, inherited: this.store.globalRetention(defaults, this.store.projectOwner(name) ?? ""), effective: this.store.projectRetention(name, defaults)! };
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

  async createShareLink(s: { project: string; id: string; token: string; label: string | null; buckets: string[] | null; ranges: PublicRange[]; live: boolean }) {
    return this.store.createShare({ ...s, max: MAX_SHARE_LINKS }, Date.now());
  }

  async listShareLinks(project: string) {
    return this.store.listShares(project);
  }

  async updateShareLink(project: string, id: string, change: { label?: string | null; buckets?: string[] | null; ranges?: PublicRange[]; live?: boolean }) {
    return this.store.updateShare(project, id, change);
  }

  async deleteShareLink(project: string, id: string) {
    return this.store.deleteShare(project, id);
  }

  async useShareLink(token: string) {
    return this.store.useShare(token, Date.now());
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

  async createAllKey(k: { id: string; hash: string; prefix: string; label: string | null; access: Access; scope: KeyScope | null; origins: string[] | null; owner: string; max: number }) {
    return this.store.createAllKey({ ...k, now: Date.now() });
  }

  async listAllKeys(owner = "") {
    return this.store.listAllKeys(owner);
  }

  async deleteAllKey(id: string, owner = "") {
    return this.store.deleteAllKey(id, owner);
  }

  async useAllKey(hash: string) {
    return this.store.useAllKey(hash, Date.now());
  }

  /** Null when the project does not exist; otherwise what adding the mark did. */
  async addProjectMark(project: string, id: string, m: MarkInput) {
    if (!this.store.getProject(project)) return null;
    return this.marks.add(project, id, m, Date.now());
  }

  async listProjectMarks(project: string, q: { from: number; to: number; name: string | null; limit: number }) {
    return this.store.getProject(project) ? this.marks.list(project, q) : null;
  }

  async deleteProjectMark(project: string, id: string) {
    return this.marks.delete(project, id);
  }
}
