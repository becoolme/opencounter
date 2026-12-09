import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

/** A single instance that remembers which buckets exist, for listing them. Not on the ingest path. */
export class Registry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS buckets (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`);
  }

  async add(name: string): Promise<void> {
    this.ctx.storage.sql.exec(`INSERT OR IGNORE INTO buckets (name, created_at) VALUES (?, ?)`, name, Date.now());
  }

  async remove(name: string): Promise<void> {
    this.ctx.storage.sql.exec(`DELETE FROM buckets WHERE name = ?`, name);
  }

  async list(): Promise<{ name: string; createdAt: string }[]> {
    return this.ctx.storage.sql
      .exec<{ name: string; created_at: number }>(`SELECT name, created_at FROM buckets ORDER BY name`)
      .toArray()
      .map((r) => ({ name: r.name, createdAt: new Date(r.created_at).toISOString() }));
  }
}
