import { DurableObject } from "cloudflare:workers";
import { retentionDays, type Env } from "./env";
import { safeEqual } from "./keys";
import { DAY, HOUR, Store, type Interval, type SqlLike } from "./store";
import type { NormalizedEvent } from "./validate";

const PURGE_BATCH = 10_000;
const PURGE_EVERY = 6 * HOUR;

/**
 * One bucket: all events of one product or environment. Each bucket is its own Durable Object
 * with its own SQLite database, so buckets never contend with each other.
 */
export class Bucket extends DurableObject<Env> {
  private readonly store: Store;
  private alarmSet = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql as unknown as SqlLike, (fn) => ctx.storage.transactionSync(fn));
  }

  /** False when the bucket already exists. */
  async create(keyHash: string): Promise<boolean> {
    return this.store.initialize(keyHash, Date.now());
  }

  async rotateKey(keyHash: string): Promise<boolean> {
    if (!this.store.isReady()) return false;
    this.store.setMeta("key_hash", keyHash);
    return true;
  }

  async ingest(keyHash: string, events: NormalizedEvent[]): Promise<"ok" | "unauthorized"> {
    const stored = this.store.isReady() ? this.store.getMeta("key_hash") : null;
    if (!stored || !safeEqual(stored, keyHash)) return "unauthorized";
    const days = retentionDays(this.env);
    this.store.insert(events, Date.now(), days > 0);
    if (days > 0 && !this.alarmSet) {
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + HOUR);
      this.alarmSet = true;
    }
    return "ok";
  }

  /** Null when the bucket does not exist or already has `max` keys. */
  async createApiKey(k: { id: string; hash: string; prefix: string; label: string | null; origins: string[] | null; max: number }) {
    if (!this.store.isReady() || this.store.countApiKeys() >= k.max) return null;
    return this.store.createApiKey({ ...k, now: Date.now() });
  }

  async listApiKeys() {
    return this.store.isReady() ? this.store.listApiKeys() : null;
  }

  async deleteApiKey(id: string): Promise<boolean> {
    return this.store.isReady() && this.store.deleteApiKey(id);
  }

  async useApiKey(hash: string) {
    return this.store.isReady() ? this.store.useApiKey(hash, Date.now()) : null;
  }

  async info() {
    if (!this.store.isReady()) return null;
    return {
      createdAt: new Date(Number(this.store.getMeta("created_at"))).toISOString(),
      rawRetentionDays: retentionDays(this.env),
      lastEventAt: this.store.lastSeen(),
    };
  }

  async names(q: { from: number; to: number; limit: number }) {
    return this.store.isReady() ? this.store.names(q) : null;
  }

  async series(q: { name: string | null; from: number; to: number; interval: Interval; offsetMinutes: number }) {
    return this.store.isReady() ? this.store.series(q) : null;
  }

  async reasons(q: { name: string; from: number; to: number; limit: number }) {
    return this.store.isReady() ? this.store.reasons(q) : null;
  }

  async byProp(q: { name: string; key: string; from: number; to: number; limit: number }) {
    return this.store.isReady() ? this.store.byProp(q) : null;
  }

  async recent(q: { name: string | null; before: number | null; limit: number }) {
    return this.store.isReady() ? this.store.recent(q) : null;
  }

  /** Deletes everything in the bucket. False when it did not exist. */
  async destroy(): Promise<boolean> {
    if (!this.store.isReady()) return false;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.store.forget();
    this.alarmSet = false;
    return true;
  }

  /** Removes raw events past the retention period. */
  async alarm(): Promise<void> {
    this.alarmSet = false;
    if (!this.store.isReady()) return;
    const days = retentionDays(this.env);
    const cutoff = days > 0 ? Date.now() - days * DAY : Number.MAX_SAFE_INTEGER;
    const deleted = this.store.purgeRaw(cutoff, PURGE_BATCH);
    if (deleted === PURGE_BATCH) {
      await this.ctx.storage.setAlarm(Date.now() + 1000);
      this.alarmSet = true;
    } else if (this.store.hasRawEvents()) {
      await this.ctx.storage.setAlarm(Date.now() + PURGE_EVERY);
      this.alarmSet = true;
    }
  }
}
