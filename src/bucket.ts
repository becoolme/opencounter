import { DurableObject } from "cloudflare:workers";
import { retentionDays, type Env } from "./env";
import { safeEqual } from "./keys";
import { LIVE_FLUSH_MS, LiveBuffer, MAX_LIVE_SOCKETS } from "./live";
import { DAY, HOUR, Store, type Interval, type SqlLike } from "./store";
import type { NormalizedEvent } from "./validate";

const PURGE_BATCH = 10_000;
const PURGE_EVERY = 6 * HOUR;
const LIVE_TAG = "live";

/**
 * One bucket: all events of one product or environment. Each bucket is its own Durable Object
 * with its own SQLite database, so buckets never contend with each other.
 */
export class Bucket extends DurableObject<Env> {
  private readonly store: Store;
  private alarmSet = false;
  private readonly live = new LiveBuffer();
  private liveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql as unknown as SqlLike, (fn) => ctx.storage.transactionSync(fn));
    // Keep-alive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** A live socket, handed over by the worker once it has checked the ticket. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    if (!this.store.isReady()) return Response.json({ error: { code: "bucket_not_found", message: "No such bucket" } }, { status: 404 });
    if (this.ctx.getWebSockets(LIVE_TAG).length >= MAX_LIVE_SOCKETS) {
      return Response.json({ error: { code: "too_many_sockets", message: "Too many live connections to this bucket" } }, { status: 503 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    // Hibernatable: the runtime may evict this object while the socket stays open.
    this.ctx.acceptWebSocket(server, [LIVE_TAG]);
    server.serializeAttachment({ openedAt: Date.now() });
    server.send(JSON.stringify({ type: "ready", at: Date.now() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Clients only ping, which the auto response answers. Anything else gets a plain reply.
    if (message === "hello") {
      const att = ws.deserializeAttachment() as { openedAt?: number } | null;
      ws.send(JSON.stringify({ type: "hello", openedAt: att?.openedAt ?? null, sockets: this.ctx.getWebSockets(LIVE_TAG).length }));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // already closed
    }
  }

  async webSocketError(): Promise<void> {}

  /** Pushes what was stored in the last second to every live socket. */
  private flushLive(): void {
    this.liveTimer = null;
    const items = this.live.take();
    if (!items.length) return;
    const msg = JSON.stringify({ type: "events", at: Date.now(), items });
    for (const ws of this.ctx.getWebSockets(LIVE_TAG)) {
      try {
        ws.send(msg);
      } catch {
        // closing; the runtime drops it
      }
    }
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
    if (this.ctx.getWebSockets(LIVE_TAG).length) {
      this.live.add(events);
      this.liveTimer ??= setTimeout(() => this.flushLive(), LIVE_FLUSH_MS);
    }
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
    for (const ws of this.ctx.getWebSockets(LIVE_TAG)) ws.close(1000, "bucket deleted");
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
