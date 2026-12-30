import { DurableObject } from "cloudflare:workers";
import { retentionDays, type Env } from "./env";
import { serverIngestRateLimit } from "./ingest-rate";
import { MarkStore, type MarkInput } from "./marks";
import { ALERT_EVALUATION_BATCH, AlertStore, type AlertIncidentQuery, type AlertMetricSource, type AlertTransitionQuery } from "./alerts";
import { ALERT_DELIVERY_BACKSTOP_MS, ALERT_DELIVERY_BATCH, ALERT_TESTS_PER_WINDOW, ALERT_TEST_WINDOW_MS, AlertDeliveryStore } from "./alert-deliveries";
import {
  FORMULA_METRIC,
  StatStore,
  evaluateFormula,
  formulaInputs,
  formulaProblem,
  parseFormula,
  statProblem,
  statQuery,
  type FormulaNode,
  type FormulaUnavailable,
  type Stat,
  type StatComparisonMode,
  type StatInput,
  type StatQuery,
} from "./stats";
import { compareStatMetric, comparisonWindows, type StatComparison } from "./merge";
import { ChartStore, type ChartConfig, type ChartData, type ExecutedChart, type SavedChart } from "./charts";
import { DIAGNOSTICS_MAX_ENTRIES, DIAGNOSTICS_TTL_MS, RejectionDiagnostics, inspectStoredEvent, type RejectionInput } from "./inspection";
import type { MetricComparisonRead, MetricQuery } from "./compare";
import { LIVE_FLUSH_MS, LiveBuffer, MAX_LIVE_SOCKETS, MAX_SHARED_LIVE_SOCKETS, SHARED_SOCKET_MS } from "./live";
import { ROLLUP_TIERS, TIERS, clampRetention, defaultRetention, type Retention } from "./retention";
import { ARCHIVE_GENERATION_RE, archiveKeyForEvents, gzipLines, migrateLegacyArchive, newArchiveGeneration } from "./archive";
import type { VisitCursor } from "./sessions";
import { DAY, HOUR, RAW_EDGE_MS, Store, UNIQUE_DAYS, rawCutoff, rawScanBudget, rawScanErrorInfo, type RawScanBudget, type RawScanErrorInfo, type ArchivedEvent, type Access, type IngestKey, type Interval, type PropFilter, type DeletionSnapshot, type SeriesInclude, type SqlLike } from "./store";
import type { WebReportFields } from "./report";
import type { ConversionGoal, ConversionGoalInput } from "./goal-types";
import { goalEventMatches } from "./goals";
import { experimentResults, type ExperimentInput, type ExperimentPatch } from "./experiments";
import type { ExperimentObservation } from "./store";
import type { EngagementUpdate } from "./engagement";
import { ACTIVE_KEEP_MS, ACTIVE_OVERLAP_MS, MAX_ACTIVE_WINDOW_MS, type ActiveAsk } from "./active";
import { EXPOSURE_EVENT, validationErrorCode, type EventFingerprintSet, type NormalizedEvent, type ValidationError } from "./validate";
import { chartNames, failingName, type OverviewAsk } from "./overview";
import { originAllowed } from "./origins";

const PURGE_BATCH = 10_000;
const PURGE_EVERY = 6 * HOUR;
/** Raw events read per archive round, and rounds per alarm. */
const ARCHIVE_BATCH = 5_000;
const ARCHIVE_ROUNDS = 4;
/** How soon a changed retention setting is applied. */
const APPLY_SOON = 5_000;
const LIVE_TAG = "live";
/** Also on the sockets share links opened. */
const SHARED_TAG = "shared";
/** Set by the worker, never by the browser, on a socket a share link opens. */
export const SHARED_LIVE_HEADER = "x-opencounter-shared-live";
/** Soft rate controls for a bucket's ingest keys. */
export const INGEST_RATE_WINDOW_MS = 60_000;
export const INGEST_RATE_PER_IP = 120;
export const INGEST_RATE_PER_KEY = 6_000;

/**
 * One bucket: all events of one product or environment. Each bucket is its own Durable Object
 * with its own SQLite database, so buckets never contend with each other.
 */
export class Bucket extends DurableObject<Env> {
  private readonly store: Store;
  private readonly marks: MarkStore;
  private readonly stats: StatStore;
  private readonly alerts: AlertStore;
  private readonly deliveries: AlertDeliveryStore;
  private readonly charts: ChartStore;
  private alarmSet = false;
  private readonly live = new LiveBuffer();
  private readonly rejections = new RejectionDiagnostics();
  private liveTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Fixed-window request and event counters for ingest rate controls, keyed by key and visitor
   * address. They live in memory only and start again when the bucket restarts.
   */
  private readonly ingestRate = new Map<string, { windowStart: number; count: number }>();

  /** The same counters for server keys, one entry per key. */
  private readonly serverIngestRate = new Map<string, { windowStart: number; count: number }>();

  private pruneIngestRate(now: number): boolean {
    if (this.ingestRate.size > 10_000) {
      for (const [k, v] of this.ingestRate) if (now - v.windowStart >= INGEST_RATE_WINDOW_MS) this.ingestRate.delete(k);
      if (this.ingestRate.size > 10_000) return false;
    }
    return true;
  }

  /** Browser keys keep their fixed per-visitor-IP and per-key request limits. */
  private allowBrowserIngest(keyId: string, clientIp: string | null, now: number): boolean {
    if (!this.pruneIngestRate(now)) return false;
    const check = (id: string, limit: number): boolean => {
      const current = this.ingestRate.get(id);
      if (!current || now - current.windowStart >= INGEST_RATE_WINDOW_MS) {
        this.ingestRate.set(id, { windowStart: now, count: 1 });
        return true;
      }
      if (current.count >= limit) return false;
      current.count += 1;
      return true;
    };
    if (clientIp && !check(`ip:${keyId}:${clientIp}`, INGEST_RATE_PER_IP)) return false;
    return check(`key:${keyId}`, INGEST_RATE_PER_KEY);
  }

  /**
   * Unrestricted server keys get one combined per-key budget, counting one unit per request plus
   * one per event (or engagement update), with no per-IP limit. A limit of 0 turns it off.
   */
  private allowServerIngest(keyId: string, now: number, units: number): boolean {
    const limit = serverIngestRateLimit(this.env);
    if (limit === 0) return true;
    const current = this.serverIngestRate.get(keyId);
    if (!current || now - current.windowStart >= INGEST_RATE_WINDOW_MS) {
      if (units > limit) return false;
      // One entry per active key; a new window also drops the entries of keys no longer in use.
      for (const [k, v] of this.serverIngestRate) if (now - v.windowStart >= INGEST_RATE_WINDOW_MS) this.serverIngestRate.delete(k);
      this.serverIngestRate.set(keyId, { windowStart: now, count: units });
      return true;
    }
    if (current.count + units > limit) return false;
    current.count += units;
    return true;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql as unknown as SqlLike;
    const transaction = <T>(fn: () => T): T => ctx.storage.transactionSync(fn);
    this.store = new Store(sql, transaction);
    this.marks = new MarkStore(sql);
    this.stats = new StatStore(sql);
    const secretKeys = () => [this.env.ALERTS_SECRET_KEY, this.env.ADMIN_TOKEN].filter((x): x is string => typeof x === "string" && x.length > 0);
    this.deliveries = new AlertDeliveryStore(sql, transaction, secretKeys, () => this.alertEmailConfiguration());
    const alertMetrics: AlertMetricSource = {
      monitoring: (name, now) => this.store.monitoring(name, now),
      typeOf: (name) => this.store.typeOf(name),
      countStats: (queries, from, to) => this.store.countStats(queries, from, to),
      rawCompleteFrom: (now) => this.store.rawCompleteFrom(now, this.retention().raw),
      countStatsExact: (queries, from, to, rawCompleteFrom) => this.store.countStatsExact(queries, from, to, rawCompleteFrom, { collectScanErrors: true }),
      statSlotSize: (from) => this.store.statSlotSize(from),
      propertyRollupCoversStat: (query, from, to, rawCompleteFrom) => this.store.propertyRollupCoversStat(query, from, to, rawCompleteFrom),
    };
    this.alerts = new AlertStore(
      sql,
      transaction,
      alertMetrics,
      (ruleId) => this.alertDashboardLink(ruleId),
      // Queue the notification in the same transaction as the incident transition. A restart can
      // therefore never hold a committed transition whose delivery exists only in memory.
      (event) => this.deliveries.enqueue([event], Date.now(), true),
    );
    this.charts = new ChartStore(sql);
    // Keep-alive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** A live socket, handed over by the worker once it has checked the ticket. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    if (!this.store.isReady()) return Response.json({ error: { code: "bucket_not_found", message: "No such bucket" } }, { status: 404 });
    const shared = request.headers.get(SHARED_LIVE_HEADER) === "1";
    if (this.ctx.getWebSockets(LIVE_TAG).length >= MAX_LIVE_SOCKETS || (shared && this.ctx.getWebSockets(SHARED_TAG).length >= MAX_SHARED_LIVE_SOCKETS)) {
      return Response.json({ error: { code: "too_many_sockets", message: "Too many live connections to this bucket" } }, { status: 503 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    // Hibernatable: the runtime may evict this object while the socket stays open.
    this.ctx.acceptWebSocket(server, shared ? [LIVE_TAG, SHARED_TAG] : [LIVE_TAG]);
    server.serializeAttachment({ openedAt: Date.now(), inspect: !shared && request.headers.get("x-opencounter-inspect-live") === "1" });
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
    const push = this.live.take();
    if (!push.items.length && !push.events.length && !push.rejections.length && !push.droppedEvents && !push.droppedRejections) return;
    const now = Date.now();
    // A share link's socket gets nothing after SHARED_SOCKET_MS: it is closed, and the page must
    // show the link is still good to open another.
    const sharedSockets = new Set(this.ctx.getWebSockets(SHARED_TAG));
    for (const ws of sharedSockets) {
      const att = ws.deserializeAttachment() as { openedAt?: number } | null;
      if (now - (att?.openedAt ?? 0) >= SHARED_SOCKET_MS) {
        try {
          ws.close(4001, "renew");
        } catch {
          // already closing
        }
      }
    }
    // Detailed rows and rejection diagnostics are manager-only. A share link keeps the aggregate
    // counts it has always had; its separate, explicitly opt-in recent-events view is unchanged.
    const sharedMsg = JSON.stringify({ type: "events", at: now, items: push.items });
    const managerMsg = JSON.stringify({
      type: "events",
      at: now,
      items: push.items,
      events: push.events,
      rejections: push.rejections,
      droppedEvents: push.droppedEvents,
      droppedRejections: push.droppedRejections,
    });
    for (const ws of this.ctx.getWebSockets(LIVE_TAG)) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      try {
        // A share link is not sent at all when a flush carries only manager-only detail: before
        // detailed rows existed its sockets never saw a push without items.
        if (sharedSockets.has(ws) || (ws.deserializeAttachment() as { inspect?: boolean } | null)?.inspect !== true) {
          if (push.items.length) ws.send(sharedMsg);
        } else {
          ws.send(managerMsg);
        }
      } catch {
        // closing; the runtime drops it
      }
    }
  }

  private queueLiveFlush(): void {
    if (this.ctx.getWebSockets(LIVE_TAG).length) this.liveTimer ??= setTimeout(() => this.flushLive(), LIVE_FLUSH_MS);
  }

  private rememberRejections(entries: RejectionInput[]): void {
    const recorded = this.rejections.record(entries, Date.now());
    if (recorded.length && this.ctx.getWebSockets(LIVE_TAG).length) {
      this.live.addRejections(recorded);
      this.queueLiveFlush();
    }
  }

  private rememberDuplicates(events: NormalizedEvent[], stored: number[]): void {
    const kept = new Set(stored);
    this.rememberRejections(events.flatMap((_, index) => (kept.has(index) ? [] : [{ index, code: "deduplicated" }])));
  }

  private rememberStorageErrors(errors: ValidationError[]): void {
    this.rememberRejections(errors.map((e) => ({ index: e.index, code: validationErrorCode(e.message) })));
  }

  /** False when the bucket already exists. */
  async create(keyHash: string, name: string | null = null, generation: string = newArchiveGeneration(), prefix?: string): Promise<boolean> {
    const created = this.store.initialize(keyHash, Date.now(), generation, prefix);
    if (name !== null) this.rememberName(name);
    return created;
  }

  /** The bucket's name, which archive keys start with. The object only knows it once told. */
  private rememberName(name: string): void {
    if (this.store.getMeta("name") !== name) this.store.setMeta("name", name);
  }

  /** This generation's immutable archive identity, creating one for a bucket from before generations existed. */
  async generation(): Promise<string | null> {
    return this.store.isReady() ? this.ensureGeneration() : null;
  }

  /** The generation, with the legacy archive layout migrated when an archive binding exists. */
  async archiveGeneration(): Promise<string | null> {
    if (!this.store.isReady()) return null;
    const generation = this.ensureGeneration();
    if (this.env.ARCHIVE) await this.migrateArchive(this.env.ARCHIVE, generation);
    return generation;
  }

  private ensureGeneration(): string {
    const saved = this.store.getMeta("generation");
    if (saved && ARCHIVE_GENERATION_RE.test(saved)) return saved;
    const generation = newArchiveGeneration();
    this.store.setMeta("generation", generation);
    return generation;
  }

  private async migrateArchive(r2: R2Bucket, generation: string): Promise<void> {
    if (this.store.getMeta("archive_migration") !== null) return;
    const name = this.store.getMeta("name") ?? this.ctx.id.toString();
    const migrated = await migrateLegacyArchive(r2, name, generation, {
      createdAt: Number(this.store.getMeta("created_at") ?? NaN),
      archivedThrough: Number(this.store.getMeta("archived_id") ?? 0),
    });
    this.store.setMeta("archive_migration", JSON.stringify({ at: new Date().toISOString(), ...migrated }));
  }

  private async registerGeneration(name: string, generation: string): Promise<void> {
    if (this.store.getMeta("generation_registered") === generation) return;
    try {
      const registry = this.env.REGISTRY.get(this.env.REGISTRY.idFromName("registry"));
      if (await registry.ensureArchiveGeneration(name, generation)) this.store.setMeta("generation_registered", generation);
    } catch (err) {
      console.error("archive generation registration failed", err);
    }
  }

  /** Revokes every ingest key and leaves only the one given. Null when the bucket does not exist. */
  async rotateKey(k: { id: string; hash: string; prefix: string; label: string | null; origins?: string[] | null; interactions?: boolean; browserKey?: string | null }) {
    return this.store.isReady() ? this.store.replaceIngestKeys({ ...k, now: Date.now() }) : null;
  }

  /** Null when the bucket does not exist or already has `max` ingest keys. */
  async createIngestKey(k: { id: string; hash: string; prefix: string; label: string | null; origins?: string[] | null; interactions?: boolean; browserKey?: string | null; max: number }) {
    if (!this.store.isReady() || this.store.countIngestKeys() >= k.max) return null;
    return this.store.createIngestKey({ ...k, now: Date.now() });
  }

  async listIngestKeys() {
    return this.store.isReady() ? this.store.listIngestKeys() : null;
  }

  async deleteIngestKey(id: string): Promise<boolean> {
    return this.store.isReady() && this.store.deleteIngestKey(id);
  }

  /**
   * The salted hash of who sent each event, for unique visitor counts: their distinctId, or else
   * `anons[i]`. Null for gauges, for events with neither, and for days whose visitors are already gone.
   */
  private async visitors(events: NormalizedEvent[], anons: (string | null)[], now: number): Promise<(string | null)[]> {
    const oldest = Math.floor(now / DAY) * DAY - (UNIQUE_DAYS - 1) * DAY;
    const cache = new Map<string, Promise<string>>();
    return Promise.all(
      events.map((e, i) => {
        const anon = anons[i] ?? null;
        const id = e.distinctId !== null ? `d:${e.distinctId}` : anon !== null ? `a:${anon}` : null;
        const day = Math.floor(e.ts / DAY) * DAY;
        if (id === null || e.type === "gauge" || day < oldest) return null;
        const k = `${day}\n${id}`;
        let h = cache.get(k);
        if (!h) {
          h = visitorHash(this.store.uniqueSalt(day), id);
          cache.set(k, h);
        }
        return h;
      }),
    );
  }

  /**
   * `anons[i]` identifies who sent event i when it has no distinctId: the `ip` it named, or for a
   * browser request the request's IP address and user agent. It is only hashed with the day's
   * salt, never stored.
   */
  async ingest(
    keyHash: string,
    events: NormalizedEvent[],
    anons: (string | null)[] = [],
    name: string | null = null,
    fingerprints?: (EventFingerprintSet | null)[],
    origin: string | null = null,
    clientIp: string | null = null,
    options: { experiments?: boolean } = {},
  ): Promise<
    | { accepted: number; duplicates: number }
    | { errors: ValidationError[] }
    | { conflicts: ValidationError[] }
    | "unauthorized"
    | "forbidden"
    | "rate_limited"
    | "deleting"
  > {
    if (!this.store.isReady()) return "unauthorized";
    const now = Date.now();
    const key = this.store.useIngestKeyInfo(keyHash, now);
    if (!key) return "unauthorized";
    if (!originAllowed(key.origins, origin)) return "forbidden";
    if (key.origins) {
      const pageviewOnly = (e: NormalizedEvent) => e.name !== "$pv" && e.name !== EXPOSURE_EVENT && !(key.interactions && e.type === undefined && e.expectedIntervalMs === undefined);
      if (events.some((e) => pageviewOnly(e) || e.expectedIntervalMs !== undefined)) return "forbidden";
      if (!this.allowBrowserIngest(key.id, clientIp, now)) return "rate_limited";
    } else if (!this.allowServerIngest(key.id, now, 1 + events.length)) {
      return "rate_limited";
    }
    if (name !== null) this.rememberName(name);
    const retention = this.retention();
    const visitors = await this.visitors(events, anons, now);
    const aliases = await this.activeAliases(events, anons, now);
    const experimentUnits = options.experiments === false ? null : await this.experimentUnits(events, visitors);
    // Check again after the async hashing: an ingest that started before deletion was prepared
    // either writes completely before the deletion snapshot, or is refused here and writes nothing.
    if (this.store.isDeleting()) return "deleting";
    const generation = events.some((e) => e.idempotencyKey !== undefined) ? this.ensureGeneration() : undefined;
    const outcome = this.store.insertIdempotent(events, now, retention.raw !== 0, visitors, {}, { generation, fingerprints, aliases });
    if (!outcome.ok && (outcome.typeConflict || outcome.nameLimit)) {
      this.rememberStorageErrors(outcome.errors);
      return { errors: outcome.errors };
    }
    if (!outcome.ok) {
      this.rememberStorageErrors(outcome.errors);
      return { conflicts: outcome.errors };
    }
    const stored = outcome.stored.map((i) => events[i]!);
    this.rememberDuplicates(events, outcome.stored);
    if (experimentUnits) this.recordExperiments(events, outcome.stored, experimentUnits);
    if (stored.length && this.ctx.getWebSockets(LIVE_TAG).length) {
      this.live.add(stored, now, outcome.stored.map((i) => outcome.rawIds[i] ?? null));
      this.queueLiveFlush();
    }
    const keyed = stored.some((e) => e.idempotencyKey !== undefined);
    if ((hasLimit(retention) || outcome.counted || keyed || stored.some((e) => e.type !== "gauge")) && !this.alarmSet) {
      const scheduled = await this.ctx.storage.getAlarm();
      if (scheduled === null || scheduled > Date.now() + HOUR) await this.ctx.storage.setAlarm(Date.now() + HOUR);
      this.alarmSet = true;
    }
    return { accepted: outcome.accepted, duplicates: outcome.duplicates };
  }

  /**
   * Stores validated engagement measurement updates for an ingest key. They use raw-event
   * retention and archiving, but bypass every event aggregate and short-lived visitor structure.
   */
  async ingestEngagement(
    keyHash: string,
    updates: EngagementUpdate[],
    origin: string | null,
    clientIp: string | null,
  ): Promise<{ accepted: number; raw: number } | "unauthorized" | "forbidden" | "rate_limited" | "deleting"> {
    if (!this.store.isReady()) return "unauthorized";
    const now = Date.now();
    const key = this.store.useIngestKeyInfo(keyHash, now);
    if (!key) return "unauthorized";
    if (!originAllowed(key.origins, origin)) return "forbidden";
    if (key.origins) {
      if (!this.allowBrowserIngest(key.id, clientIp, now)) return "rate_limited";
    } else if (!this.allowServerIngest(key.id, now, 1 + updates.length)) {
      return "rate_limited";
    }
    const retention = this.retention();
    if (this.store.isDeleting()) return "deleting";
    const raw = this.store.insertEngagementUpdates(updates, now, retention.raw !== 0, this.store.keptFrom(retention, now).raw);
    if (hasLimit(retention) && !this.alarmSet) {
      const scheduled = await this.ctx.storage.getAlarm();
      if (scheduled === null || scheduled > Date.now() + HOUR) await this.ctx.storage.setAlarm(Date.now() + HOUR);
      this.alarmSet = true;
    }
    return { accepted: updates.length, raw };
  }

  /**
   * Neighbouring-day salted hashes for recent live events near UTC midnight, so the bounded
   * active overlap counts a visitor crossing midnight once. Null elsewhere and for old events.
   */
  private async activeAliases(events: NormalizedEvent[], anons: (string | null)[], now: number): Promise<(string[] | null)[]> {
    const cache = new Map<string, Promise<string>>();
    const hashFor = (day: number, id: string) => {
      const k = `${day}\n${id}`;
      let h = cache.get(k);
      if (!h) {
        h = visitorHash(this.store.uniqueSalt(day), id);
        cache.set(k, h);
      }
      return h;
    };
    return Promise.all(
      events.map((e, i) => {
        if (e.type === "gauge" || e.ts <= now - MAX_ACTIVE_WINDOW_MS || e.ts > now + ACTIVE_KEEP_MS) return null;
        const anon = anons[i] ?? null;
        const id = e.distinctId !== null ? `d:${e.distinctId}` : anon !== null ? `a:${anon}` : null;
        if (id === null) return null;
        const day = Math.floor(e.ts / DAY) * DAY;
        const days: number[] = [];
        if (e.ts - day < ACTIVE_OVERLAP_MS) days.push(day - DAY);
        if (day + DAY - e.ts < ACTIVE_OVERLAP_MS) days.push(day + DAY);
        return days.length ? Promise.all(days.map((d) => hashFor(d, id))) : null;
      }),
    );
  }

  /**
   * Adds past events, such as history from another tool. Each goes into the tiers that still keep
   * its time; an event older than the daily counts reach is refused, and so is the whole batch.
   * Null when the bucket does not exist.
   */
  async importEvents(
    events: NormalizedEvent[],
    anons: (string | null)[] = [],
    fingerprints?: (EventFingerprintSet | null)[],
  ): Promise<
    | { accepted: number; raw: number; duplicates: number }
    | { tooOld: ValidationError[] }
    | { errors: ValidationError[] } | { conflicts: ValidationError[] }
    | "deleting"
    | null
  > {
    if (!this.store.isReady()) return null;
    const retention = this.retention();
    const now = Date.now();
    const from = this.store.keptFrom(retention, now);
    const tooOld = events.flatMap((e, index) =>
      e.ts < from["1d"] ? [{ index, message: `ts is before ${new Date(from["1d"]).toISOString()}, the oldest day this bucket keeps counts for` }] : [],
    );
    if (tooOld.length) {
      const clipped = tooOld.slice(0, 20);
      this.rememberStorageErrors(clipped);
      return { tooOld: clipped };
    }
    const visitors = await this.visitors(events, anons, now);
    // As in live ingest, keep the deletion check and the writes in one synchronous stretch.
    if (this.store.isDeleting()) return "deleting";
    const generation = events.some((e) => e.idempotencyKey !== undefined) ? this.ensureGeneration() : undefined;
    const outcome = this.store.insertIdempotent(events, now, retention.raw !== 0, visitors, from, { generation, fingerprints, active: false });
    if (!outcome.ok && (outcome.typeConflict || outcome.nameLimit)) {
      this.rememberStorageErrors(outcome.errors);
      return { errors: outcome.errors };
    }
    if (!outcome.ok) {
      this.rememberStorageErrors(outcome.errors);
      return { conflicts: outcome.errors };
    }
    const stored = outcome.stored.map((i) => events[i]!);
    this.rememberDuplicates(events, outcome.stored);
    if (stored.length && this.ctx.getWebSockets(LIVE_TAG).length) {
      // Historical backfill is not a current-count live update, but inspectors still see each accepted row.
      this.live.addDetails(stored, now, outcome.stored.map((i) => outcome.rawIds[i] ?? null));
      this.queueLiveFlush();
    }
    const keyed = stored.some((e) => e.idempotencyKey !== undefined);
    if ((hasLimit(retention) || outcome.counted || keyed) && !this.alarmSet) {
      const scheduled = await this.ctx.storage.getAlarm();
      if (scheduled === null || scheduled > Date.now() + HOUR) await this.ctx.storage.setAlarm(Date.now() + HOUR);
      this.alarmSet = true;
    }
    return { accepted: outcome.accepted, raw: stored.filter((e) => e.ts >= from.raw).length, duplicates: outcome.duplicates };
  }

  /**
   * What this bucket keeps: the setting the worker last pushed, worked out from the global,
   * project and bucket settings, or the built-in defaults until one was pushed.
   */
  private retention(): Retention {
    const saved = this.store.getMeta("retention");
    if (saved) {
      try {
        const r = JSON.parse(saved) as Partial<Retention>;
        if (TIERS.every((t) => r[t] === null || typeof r[t] === "number")) return clampRetention(r as Retention);
      } catch {
        // fall back to the defaults
      }
    }
    return defaultRetention(retentionDays(this.env));
  }

  /** Stores the bucket's effective retention and applies it shortly. False when the bucket does not exist. */
  async setRetention(retention: Retention): Promise<boolean> {
    if (!this.store.isReady()) return false;
    const next = JSON.stringify(clampRetention(retention));
    if (this.store.getMeta("retention") === next) return true;
    this.store.setMeta("retention", next);
    // Purge soon either way: a raw setting of 0 still has to clear the raw events kept so far.
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > Date.now() + APPLY_SOON) await this.ctx.storage.setAlarm(Date.now() + APPLY_SOON);
    this.alarmSet = true;
    return true;
  }

  /** Null when the bucket does not exist or already has `max` keys. */
  async createApiKey(k: { id: string; hash: string; prefix: string; label: string | null; origins: string[] | null; access: Access; max: number }) {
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
      rawRetentionDays: this.retention().raw,
      retention: this.retention(),
      lastEventAt: this.store.lastSeen(),
    };
  }

  async names(q: { from: number; to: number; limit: number }) {
    return this.store.isReady() ? this.store.names(q) : null;
  }

  async listMonitoring() {
    return this.store.isReady() ? this.store.listMonitoring() : null;
  }

  async compareMetric(q: MetricQuery & { from: number; to: number; comparison: { mode: Exclude<StatComparisonMode, "off">; timeZone: string } }): Promise<MetricComparisonRead | null> {
    if (!this.store.isReady()) return null;
    const query = { name: q.name, where: q.where, status: q.status, metric: q.metric };
    const rawCompleteFrom = this.store.rawCompleteFrom(Date.now(), this.retention().raw);
    const scanBudget = rawScanBudget();
    const read = (from: number, to: number) => {
      const counted = this.store.countStatsExact([query], from, to, rawCompleteFrom, { scanBudget })[0]!;
      return {
        value: counted.complete ? counted.value : null,
        parts: counted.complete ? counted.parts : { total: 0, ok: 0, fail: 0, valueSum: 0, valueCount: 0, lastValue: null },
        complete: counted.complete,
      };
    };
    const empty = { total: 0, ok: 0, fail: 0, valueSum: 0, valueCount: 0, lastValue: null };
    return {
      current: read(q.from, q.to),
      windows: comparisonWindows(q.comparison.mode, q.from, q.to, q.comparison.timeZone).map((w) =>
        w.to > w.from ? { ...w, ...read(w.from, w.to) } : { ...w, value: null, parts: empty, complete: false },
      ),
    };
  }

  async setMonitoring(name: string, settings: { expectedIntervalMs: number; graceMs: number; type?: "counter" | "gauge" }) {
    if (!this.store.isReady()) return null;
    const monitor = this.store.setMonitoring(name, settings);
    const now = Date.now();
    this.alerts.refreshMonitored(now);
    await this.scheduleAlertAlarm(now);
    return monitor;
  }

  async clearMonitoring(name: string) {
    if (!this.store.isReady()) return null;
    const cleared = this.store.clearMonitoring(name);
    const now = Date.now();
    this.alerts.refreshMonitored(now);
    await this.scheduleAlertAlarm(now);
    return cleared;
  }

  /** The dashboard page and query that opens an alert rule's state and history. */
  private alertDashboardLink(ruleId: string): string {
    const id = this.ctx.id as unknown as { name?: string };
    const name = this.store.getMeta("name") ?? id.name ?? this.ctx.id.toString();
    return `/dashboard#b/${encodeURIComponent(name)}/alerts?rule=${encodeURIComponent(ruleId)}`;
  }

  /** Remembers the deployment origin seen on an alert management call for absolute notification links. */
  private noteAlertOrigin(origin: string | null | undefined): void {
    if (!origin || this.env.PUBLIC_BASE_URL) return;
    try {
      const url = new URL(origin);
      if ((url.protocol !== "https:" && url.protocol !== "http:") || this.store.getMeta("public_origin") === url.origin) return;
      this.store.setMeta("public_origin", url.origin);
    } catch {
      // A relative or malformed caller URL simply leaves notifications with relative links.
    }
  }

  private absoluteDashboardLink(path: string): string {
    const configured = this.env.PUBLIC_BASE_URL ?? this.store.getMeta("public_origin");
    if (!configured) return path;
    try {
      return new URL(path, configured).toString();
    } catch {
      return path;
    }
  }

  private alertEmailConfiguration() {
    return { emailProvider: this.env.EMAIL, emailFrom: this.env.ALERTS_EMAIL_FROM };
  }

  /** Project and link context added to every outbound notification. */
  private async alertDeliveryContext() {
    const id = this.ctx.id as unknown as { name?: string };
    const bucket = this.store.getMeta("name") ?? id.name ?? this.ctx.id.toString();
    let project: string | null = null;
    try {
      const registry = this.env.REGISTRY.get(this.env.REGISTRY.idFromName("registry"));
      project = await registry.projectOf(bucket);
    } catch (err) {
      console.error("alert project lookup failed");
    }
    return {
      bucket,
      project,
      dashboardLink: (path: string) => this.absoluteDashboardLink(path),
      ...this.alertEmailConfiguration(),
    };
  }

  /**
   * Starts network delivery after the synchronous alarm work. `waitUntil` lets the notification
   * finish without making rule evaluation wait for a webhook or Telegram; the queue and its stable
   * delivery ids are already durable, so a crash only delays the attempt.
   */
  private startAlertDeliveries(): void {
    if (!this.store.isReady()) return;
    const due = this.deliveries.nextDeliveryAt();
    if (due === null || due > Date.now()) return;
    const reschedule = async () => {
      try {
        await this.scheduleAlertAlarm();
      } catch (err) {
        console.error("alert delivery scheduling failed");
      }
    };
    const task = (async () => {
      try {
        await this.deliveries.processDue(Date.now(), ALERT_DELIVERY_BATCH, () => this.alertDeliveryContext(), reschedule);
      } catch (err) {
        console.error("alert delivery failed");
        await reschedule();
      }
    })();
    this.ctx.waitUntil(task);
  }

  /**
   * When alerts next need the alarm: an evaluation, a delivery that can start, or, while attempts
   * are in flight, a later look in case they were lost with the object. Attempts that finish
   * schedule what follows them, so the alarm does not wait on them.
   */
  private nextAlertWake(now: number): number | null {
    const times = [this.alerts.nextCheckAt(), this.deliveries.nextDeliveryAt(), this.deliveries.sending ? now + ALERT_DELIVERY_BACKSTOP_MS : null];
    const known = times.filter((at): at is number => at !== null);
    if (!known.length) return null;
    const next = Math.min(...known);
    return next <= now ? now + 1_000 : next;
  }

  /** Moves the bucket alarm earlier when an alert evaluation or delivery retry needs it sooner. */
  private async scheduleAlertAlarm(now: number = Date.now()): Promise<void> {
    const at = this.nextAlertWake(now);
    if (at === null) return;
    const scheduled = await this.ctx.storage.getAlarm();
    if (scheduled === null || at < scheduled) {
      await this.ctx.storage.setAlarm(at);
      if (at <= now + HOUR) this.alarmSet = true;
    }
  }

  async listAlertDestinations() {
    return this.store.isReady() ? { destinations: this.deliveries.listDestinations(), emailAvailable: this.deliveries.emailAvailable() } : null;
  }

  async createAlertDestination(id: string, body: Record<string, unknown>, origin?: string) {
    if (!this.store.isReady()) return null;
    this.noteAlertOrigin(origin);
    return this.deliveries.createDestination(id, body, Date.now());
  }

  async updateAlertDestination(id: string, body: Record<string, unknown>, origin?: string) {
    if (!this.store.isReady()) return null;
    this.noteAlertOrigin(origin);
    return this.deliveries.updateDestination(id, body, Date.now());
  }

  async deleteAlertDestination(id: string): Promise<boolean> {
    return this.store.isReady() && this.deliveries.deleteDestination(id, Date.now());
  }

  async testAlertDestination(id: string, origin?: string) {
    if (!this.store.isReady() || !this.deliveries.getDestination(id)) return null;
    const retryAfterMs = this.countAlertTest(Date.now());
    if (retryAfterMs !== null) return { rateLimited: true as const, retryAfterMs };
    this.noteAlertOrigin(origin);
    return this.deliveries.testDestination(id, await this.alertDeliveryContext(), Date.now());
  }

  /**
   * Counts a test send, or returns how long to wait when the window is full. Kept in storage: an
   * idle object leaves memory within seconds, which would make an in-memory limit easy to reset.
   */
  private countAlertTest(now: number): number | null {
    const [start = 0, sent = 0] = (this.store.getMeta("alert_tests") ?? "").split(":").map(Number);
    const open = now >= start && now - start < ALERT_TEST_WINDOW_MS;
    if (open && sent >= ALERT_TESTS_PER_WINDOW) return start + ALERT_TEST_WINDOW_MS - now;
    this.store.setMeta("alert_tests", open ? `${start}:${sent + 1}` : `${now}:1`);
    return null;
  }

  async listAlerts() {
    return this.store.isReady() ? this.alerts.list() : null;
  }

  async createAlert(id: string, body: Record<string, unknown>) {
    if (!this.store.isReady()) return null;
    const now = Date.now();
    const result = this.alerts.create(id, body, now);
    if (result !== "full" && !("error" in result)) await this.scheduleAlertAlarm(now);
    return result;
  }

  async updateAlert(id: string, body: Record<string, unknown>) {
    if (!this.store.isReady()) return null;
    const now = Date.now();
    const result = this.alerts.update(id, body, now);
    if (result && !("error" in result)) await this.scheduleAlertAlarm(now);
    return result;
  }

  async setAlertPaused(id: string, paused: boolean) {
    if (!this.store.isReady()) return null;
    const now = Date.now();
    const result = this.alerts.setPaused(id, paused, now);
    if (result) await this.scheduleAlertAlarm(now);
    return result;
  }

  async deleteAlert(id: string): Promise<boolean> {
    return this.store.isReady() && this.alerts.remove(id, () => this.deliveries.cancelRule(id, Date.now()));
  }

  async previewAlert(body: Record<string, unknown>) {
    return this.store.isReady() ? this.alerts.preview(body, Date.now()) : null;
  }

  async listAlertTransitions(q: AlertTransitionQuery) {
    return this.store.isReady() ? this.alerts.transitions(q) : null;
  }

  async listAlertIncidents(q: AlertIncidentQuery) {
    return this.store.isReady() ? this.alerts.incidents(q) : null;
  }

  async series(q: { name: string | null; from: number; to: number; interval: Interval; offsetMinutes: number; include?: SeriesInclude[] }) {
    return this.store.isReady() ? this.store.series(q) : null;
  }

  /** Rolling active visitors with their latest pages; null when the bucket does not exist. */
  async active(q: ActiveAsk & { asOf: number }) {
    return this.store.isReady() ? this.store.active(q) : null;
  }

  async reasons(q: { name: string; from: number; to: number; limit: number }) {
    return this.store.isReady() ? this.store.reasons(q) : null;
  }

  /** Breakdown rows and where they came from, with the time raw events start for this bucket: see `rawFrom`. */
  async byProp(q: { name: string; key: string; where?: PropFilter[]; from: number; to: number; limit: number }) {
    if (!this.store.isReady()) return null;
    const rawFrom = this.rawCoverageFrom(q.from, q.to);
    const rawCompleteFrom = this.store.rawCompleteFrom(Date.now(), this.retention().raw);
    const result = this.store.byPropAuto(q, rawScanBudget(), rawCompleteFrom);
    const since = result.source === "raw" ? this.store.rawUniquesFrom(q.from, q.to) : null;
    return {
      rows: result.rows,
      source: result.source,
      rawFrom,
      uniquesFrom: since === null ? null : Math.max(since, rawFrom),
      rollupFrom: result.rollupFrom,
    };
  }

  async propertyRollups() {
    return this.store.isReady() ? this.store.propertyRollups() : null;
  }

  async setPropertyRollups(name: string, keys: string[]) {
    if (!this.store.isReady()) return null;
    return this.store.setPropertyRollups(name, keys, Date.now());
  }

  async propKeys(q: { name: string; where?: PropFilter[]; from: number; to: number; limit: number }) {
    return this.store.isReady() ? { keys: this.store.propKeys(q), rawFrom: this.rawCoverageFrom(q.from, q.to) } : null;
  }

  /**
   * Bounded raw `$pv` rows for a web report. `rawFrom` is from when raw events are complete: kept by
   * the current retention and not removed under an earlier one. Before `lostBefore` the archive may
   * lack events too. Null when there is no bucket.
   */
  async webReportEvents(q: {
    from: number;
    to: number;
    limit: number;
    maxBytes: number;
    fields: WebReportFields;
    scan: boolean;
    asOf: number;
    visits: boolean;
    visitLimit: number;
    /** Asks for a page of the visits, the one after this; null for the first. */
    visitsAfter?: VisitCursor | null;
    name?: string;
  }) {
    if (!this.store.isReady()) return null;
    const scanned = q.scan ? this.store.webReportEvents(q) : { events: [], bytes: 0, truncated: false };
    const visits = q.visits
      ? this.store.webReportVisits({ from: q.from, to: q.to, asOf: q.asOf, limit: q.visitLimit, maxBytes: Math.max(1, q.maxBytes - scanned.bytes), after: q.visitsAfter })
      : { sessions: [], bytes: 0, truncated: false, next: null, since: 0, availableFrom: q.from, incomplete: false };
    const gap = this.store.rawGap();
    return { ...scanned, visits, rawFrom: Math.min(q.to, Math.max(this.rawCoverageFrom(q.from, q.to), gap.purged)), lostBefore: gap.lost };
  }

  /** Raw rows of one event name, page views by default, in [from, to) by UTC day, with the coverage fields of `webReportEvents`. */
  async webReportDays(q: { from: number; to: number; scan: boolean; name?: string }) {
    if (!this.store.isReady()) return null;
    const gap = this.store.rawGap();
    return {
      days: q.scan ? this.store.webReportDays(q) : [],
      rawFrom: Math.min(q.to, Math.max(this.rawCoverageFrom(q.from, q.to), gap.purged)),
      lostBefore: gap.lost,
    };
  }

  /** Conversion-candidate event links inside the bucket; null when the bucket does not exist. */
  async conversionLinks(q: { eventIds: number[]; maxBytes: number }) {
    return this.store.isReady() ? this.store.conversionLinks(q.eventIds, q.maxBytes) : null;
  }

  /**
   * Visitors over exactly [from, to), or null when raw events do not cover the whole range. None
   * when no raw event ever recorded who sent it, as the daily counts would also have none.
   */
  private rangeUniques(from: number, to: number) {
    if (this.rawCoverageFrom(from, to) > from) return null;
    if (this.store.rawUniquesFrom(from, to) === null) return { total: 0, names: [] };
    return this.store.rangeUniques(from, to);
  }

  /** From when raw events are kept, for a query that starts at `from`; `to` when none are kept. */
  private rawFrom(from: number, to: number): number {
    const days = this.retention().raw;
    if (days === null) return from;
    if (days === 0) return to;
    return Math.min(to, Math.max(from, Date.now() - days * 24 * HOUR));
  }

  /**
   * `rawFrom` as range coverage. A range as long as raw retention starts moments before the cutoff,
   * because the request took its own time before this clock was read; that is full coverage, not a gap.
   */
  private rawCoverageFrom(from: number, to: number): number {
    const at = this.rawFrom(from, to);
    return at < to && at - from <= RAW_EDGE_MS ? from : at;
  }

  async recent(q: { name: string | null; before: number | null; limit: number }) {
    return this.store.isReady() ? this.store.recent(q) : null;
  }

  /**
   * Remembers rejected entries of a request already authenticated as a manager. Only their batch
   * indexes and safe error codes are held, in memory only.
   */
  async recordRejected(entries: RejectionInput[]): Promise<boolean> {
    if (!this.store.isReady()) return false;
    this.rememberRejections(entries);
    return true;
  }

  /**
   * Authenticates an ingest key and remembers its rejected entries in the same call. A wrong or
   * revoked key leaves no diagnostic anywhere, and never one in another bucket.
   */
  async recordIngestRejection(keyHash: string, entries: RejectionInput[], origin: string | null, ip: string | null): Promise<boolean | "rate_limited"> {
    if (!this.store.isReady()) return false;
    const now = Date.now();
    const key = this.store.useIngestKeyInfo(keyHash, now);
    if (!key || !originAllowed(key.origins, origin)) return false;
    if (key.origins) {
      if (!this.allowBrowserIngest(key.id, ip, now)) return false;
    } else if (!this.allowServerIngest(key.id, now, 1)) {
      return "rate_limited";
    }
    this.rememberRejections(entries);
    return true;
  }

  /** Recent accepted rows and short-lived rejection diagnostics for the manager-only inspector. */
  async inspect(q: { name: string | null; limit: number }) {
    if (!this.store.isReady()) return null;
    const now = Date.now();
    const retention = this.retention();
    const events = this.store.recentReceived({ name: q.name, limit: q.limit }).map(inspectStoredEvent);
    return {
      events,
      rejections: this.rejections.list(now, q.limit),
      history: {
        rawRetentionDays: retention.raw,
        rawAvailable: retention.raw !== 0,
        rawUnbounded: retention.raw === null,
        rawFrom: typeof retention.raw === "number" && retention.raw > 0 ? rawCutoff(retention.raw, now) : null,
        diagnosticsSince: this.rejections.availableSince(now),
        diagnosticsTtlMs: DIAGNOSTICS_TTL_MS,
        diagnosticsMaxEntries: DIAGNOSTICS_MAX_ENTRIES,
        diagnosticsPersistent: false,
      },
    };
  }

  async deleteEvent(name: string) {
    if (!this.store.isReady()) return null;
    const now = Date.now();
    const deleted = this.store.deleteEvent(name, now);
    this.live.discard(name);
    if (this.alerts.eventDeleted(name, now)) await this.scheduleAlertAlarm(now);
    return deleted;
  }

  async eventDeletions() {
    return this.store.isReady() ? this.store.eventDeletions() : null;
  }

  /** Only unrestricted server keys may create deployment marks. */
  async isIngestKey(keyHash: string): Promise<boolean | "forbidden"> {
    if (!this.store.isReady()) return false;
    const key: IngestKey | null = this.store.useIngestKeyInfo(keyHash, Date.now());
    if (!key) return false;
    return key.origins ? "forbidden" : true;
  }

  /** Null when the bucket does not exist; otherwise what adding the mark did. */
  async addMark(id: string, m: MarkInput) {
    if (!this.store.isReady()) return null;
    return this.marks.add("", id, m, Date.now());
  }

  async listMarks(q: { from: number; to: number; name: string | null; limit: number }) {
    return this.store.isReady() ? this.marks.list("", q) : null;
  }

  async deleteMark(id: string): Promise<boolean> {
    return this.store.isReady() && this.marks.delete("", id);
  }

  /**
   * The bucket's stats with their counts over [from, to), optionally compared with a baseline.
   * `rawFrom` is from when raw events are kept, which is where counts of stats with property filters start.
   */
  async listStats(q: { from: number; to: number; comparison?: { mode: StatComparisonMode; timeZone: string } }) {
    return this.store.isReady() ? this.statCounts(q) : null;
  }

  /**
   * Evaluates every pinned stat over one range. Metric stats are passed to `countStats` in one
   * batch for trends, including the transitive metric inputs of every formula, so shared reads are
   * reused. With `exactCompleteFrom`, their headline values are read over the exact [from, to) from
   * raw edges and whole rollup slots, falling back to the aligned count when it is incomplete.
   * Formula headlines evaluate the whole-range input aggregates; trend points evaluate the aligned
   * input points with that point's own duration in seconds.
   */
  private evaluateStats(
    stats: Stat[],
    from: number,
    to: number,
    rawFrom: number,
    options: { exactCompleteFrom?: number; headlineOnly?: boolean; scanBudget?: RawScanBudget } = {},
  ): {
    value: number | null;
    trend: (number | null)[];
    step: number;
    samples: number;
    unavailable: FormulaUnavailable | null;
    input?: string;
    pointUnavailable: (FormulaUnavailable | null)[];
    complete: boolean;
    scanError?: RawScanErrorInfo;
    readsRaw: boolean;
  }[] {
    type Evaluated = {
      value: number | null;
      trend: (number | null)[];
      step: number;
      samples: number;
      unavailable: FormulaUnavailable | null;
      input?: string;
      pointUnavailable: (FormulaUnavailable | null)[];
      complete: boolean;
      scanError?: RawScanErrorInfo;
      readsRaw: boolean;
    };
    const failed = (unavailable: FormulaUnavailable, input?: string): Evaluated => ({
      value: null,
      trend: [],
      step: 0,
      samples: 0,
      unavailable,
      ...(input ? { input } : {}),
      pointUnavailable: [],
      complete: true,
      readsRaw: true,
    });
    const byId = new Map(stats.map((s) => [s.id, s]));
    const parsed = new Map<string, FormulaNode | string>();
    const parseCached = (s: Stat): FormulaNode | string => {
      if (!parsed.has(s.id)) parsed.set(s.id, s.formula ? parseFormula(s.formula) : "formula is required");
      return parsed.get(s.id)!;
    };
    const rawMemo = new Map<string, boolean>();
    const readsRaw = (s: Stat, stack: string[] = []): boolean => {
      const cached = rawMemo.get(s.id);
      if (cached !== undefined) return cached;
      if (stack.includes(s.id)) return true;
      const raw = (() => {
        if (!s.formula) {
          const query = statQuery(s);
          const completeFrom = options.exactCompleteFrom ?? this.store.rawCompleteFrom(Date.now(), this.retention().raw);
          return query.where.length > 0 && !this.store.propertyRollupCoversStat(query, from, to, completeFrom);
        }
        const ast = parseCached(s);
        if (typeof ast === "string") return true;
        return formulaInputs(ast).some((input) => {
          const child = byId.get(input);
          return child ? readsRaw(child, [...stack, s.id]) : true;
        });
      })();
      rawMemo.set(s.id, raw);
      return raw;
    };

    const queries: StatQuery[] = [];
    const queryOwners: string[] = [];
    const collected = new Set<string>();
    const collect = (id: string, stack: string[]): void => {
      const s = byId.get(id);
      if (!s || collected.has(id) || stack.includes(id)) return;
      if (!s.formula) {
        collected.add(id);
        queries.push(statQuery(s));
        queryOwners.push(id);
        return;
      }
      collected.add(id);
      const ast = parseCached(s);
      if (typeof ast === "string") return;
      for (const input of formulaInputs(ast)) collect(input, [...stack, id]);
    };
    for (const s of stats) collect(s.id, []);

    const shape = this.store.statTrendShape(from, to);
    const scanBudget = options.scanBudget ?? rawScanBudget();
    const scanOptions = { scanBudget, collectScanErrors: true, ...(options.exactCompleteFrom === undefined ? {} : { rawCompleteFrom: options.exactCompleteFrom }) };
    const counted = options.headlineOnly ? null : this.store.countStats(queries, from, to, scanOptions);
    const exact =
      options.exactCompleteFrom === undefined ? null : this.store.countStatsExact(queries, from, to, options.exactCompleteFrom, { ...scanOptions, counted });
    const base = new Map<string, Evaluated>();
    queryOwners.forEach((id, i) => {
      const s = byId.get(id)!;
      const c = counted?.[i];
      const x = exact?.[i];
      const useExact = x?.complete === true;
      const trend = c?.trend ?? [];
      const step = c?.step ?? 0;
      const raw = readsRaw(s);
      // A filtered stat itself keeps its partial count, marked by `since`. Within formulas, a headline
      // or point that raw events cover only in part is unavailable, because it would be combined with
      // inputs and a duration of the whole span. A latest reading stands for itself whenever there is one.
      const covered = (start: number): FormulaUnavailable | null =>
        raw && s.metric !== "lastValue" && rawFrom > start ? "input_unavailable" : null;
      const scanError = c?.error ?? x?.error ?? null;
      base.set(id, {
        value: scanError ? null : useExact ? x!.value : (c?.value ?? null),
        trend: scanError ? trend.map(() => null) : trend.map((v, j) => (raw && Math.min(to, from + (j + 1) * step) <= rawFrom ? null : v)),
        step,
        samples: useExact ? x!.samples : (c?.samples ?? 0),
        unavailable: scanError?.code ?? covered(from),
        pointUnavailable: trend.map((_, j) => scanError?.code ?? covered(from + j * step)),
        complete: scanError ? false : x ? x.complete : true,
        readsRaw: raw,
        ...(scanError ? { scanError } : {}),
      });
    });

    const memo = new Map<string, Evaluated>();
    const evalOne = (id: string, stack: string[]): Evaluated => {
      const s = byId.get(id);
      if (!s) return failed("missing_input", id);
      const direct = base.get(id);
      if (direct) return direct;
      if (memo.has(id)) return memo.get(id)!;
      if (stack.includes(id)) return failed("cycle", id);
      if (!s.formula) return failed("missing_input", id);
      const ast = parseCached(s);
      if (typeof ast === "string") return failed("invalid_formula", id);
      const inputIds = formulaInputs(ast);
      const inputStates = inputIds.map((input) => evalOne(input, [...stack, id]));
      const resolveAt = (point: number | null) => (input: string) => {
        if (!byId.has(input)) return { found: false, value: null };
        const state = inputStates[inputIds.indexOf(input)];
        if (!state) return { found: false, value: null };
        return point === null
          ? { found: true, value: state.value, unavailable: state.unavailable }
          : { found: true, value: state.trend[point] ?? null, unavailable: state.pointUnavailable[point] ?? null };
      };
      const headline = evaluateFormula(ast, resolveAt(null), (to - from) / 1000);
      // Missing inputs have no points of their own, but their dependents still answer every
      // aligned point explicitly instead of losing the trend line.
      const step = shape.step;
      const length = shape.points;
      const trend: (number | null)[] = [];
      const pointUnavailable: (FormulaUnavailable | null)[] = [];
      if (!options.headlineOnly) {
        for (let i = 0; i < length; i++) {
          const start = from + i * step;
          const end = Math.min(to, start + step);
          const result = evaluateFormula(ast, resolveAt(i), Math.max(0, end - start) / 1000);
          trend.push(result.value);
          pointUnavailable.push(result.unavailable);
        }
      }
      // A formula's coverage is that of every metric input it evaluates.
      const complete = inputIds.every((input, index) => !byId.has(input) || inputStates[index]?.complete !== false);
      const scanInput = headline.input ? inputStates[inputIds.indexOf(headline.input)] : undefined;
      const scanError = headline.unavailable === "raw_scan_limit_exceeded" || headline.unavailable === "raw_scan_budget_exceeded" ? scanInput?.scanError : undefined;
      const out: Evaluated = {
        value: headline.value,
        trend,
        step: options.headlineOnly ? 0 : step,
        samples: 0,
        unavailable: headline.unavailable,
        ...(headline.input ? { input: headline.input } : {}),
        pointUnavailable,
        complete,
        readsRaw: inputIds.some((input, index) => inputStates[index]?.readsRaw !== false),
        ...(scanError ? { scanError } : {}),
      };
      memo.set(id, out);
      return out;
    };
    return stats.map((s) => evalOne(s.id, []));
  }

  private statCounts(q: { from: number; to: number; comparison?: { mode: StatComparisonMode; timeZone: string } }) {
    const stats = this.stats.list();
    const byId = new Map(stats.map((s) => [s.id, s]));
    const rawFrom = this.rawCoverageFrom(q.from, q.to);
    const rawCompleteFrom = this.store.rawCompleteFrom(Date.now(), this.retention().raw);
    const scanBudget = rawScanBudget();
    const counts = this.evaluateStats(stats, q.from, q.to, rawFrom, { exactCompleteFrom: rawCompleteFrom, scanBudget });
    const mode = q.comparison?.mode ?? "off";
    // Every stat in a baseline window is read in one batch; the week average reuses the same batch
    // for each of its seven windows rather than querying one stat at a time.
    const windows = mode === "off" ? [] : comparisonWindows(mode, q.from, q.to, q.comparison!.timeZone);
    const rawStarts = windows.map((w) => this.rawCoverageFrom(w.from, w.to));
    // A clock change can collapse or reverse a shifted wall-clock interval.
    // Do not turn an invalid baseline into a measured zero.
    const baseline = windows.map((w, j) =>
      w.to > w.from
        ? this.evaluateStats(stats, w.from, w.to, rawStarts[j]!, { exactCompleteFrom: rawCompleteFrom, headlineOnly: true, scanBudget })
        : null,
    );
    return {
      stats: stats.map((s, i) => {
        const { value, trend, step, unavailable, input, pointUnavailable, complete, scanError } = counts[i]!;
        // A stat with property filters, or a formula using one, has no input for steps that end
        // before raw events start.
        const raw = counts[i]!.readsRaw;
        let comparison: StatComparison | null = null;
        if (mode !== "off") {
          const values = windows.map((w, j) => {
            const read = baseline[j]?.[i];
            const covered = w.to > w.from && read?.complete === true;
            return { ...w, value: covered ? (read?.value ?? null) : null, complete: covered };
          });
          let comparisonScanError: RawScanErrorInfo | undefined;
          for (const read of baseline) {
            const scanError = read?.[i]?.scanError;
            if (scanError) {
              comparisonScanError = scanError;
              break;
            }
          }
          const compared = compareStatMetric({
            mode,
            // Formula values are plain numbers in whatever unit the owner wrote; the API does
            // not infer rate semantics from the display unit.
            metric: s.metric === FORMULA_METRIC ? "total" : s.metric,
            direction: s.direction,
            current: value,
            windows: values,
            currentComplete: complete,
          });
          comparison = {
            mode,
            ...compared,
            ...(comparisonScanError ? { scanError: comparisonScanError } : {}),
            windows: values.map((w) => ({
              from: new Date(w.from).toISOString(),
              to: new Date(w.to).toISOString(),
              value: w.value,
              complete: w.complete,
            })),
          };
        }
        // Without a comparison the answer is exactly what it was before comparisons existed.
        return {
          ...s,
          value,
          trend,
          trendStep: step,
          readsRaw: raw,
          ...(s.formula
            ? {
                unavailable,
                ...(input ? { unavailableInput: input } : {}),
                pointUnavailable,
                since: raw && rawFrom > q.from ? new Date(rawFrom).toISOString() : null,
              }
            : unavailable
              ? { unavailable }
              : {}),
          ...(scanError ? { scanError } : {}),
          ...(comparison ? { comparison } : {}),
        };
      }),
      rawFrom,
    };
  }

  /** The parts of a dashboard page `a` asks for, in one call; see `OverviewAsk`. */
  async overview(a: OverviewAsk) {
    if (!this.store.isReady()) return null;
    const s = this.store;
    const names = a.names ? s.names(a.names) : null;
    const series = a.series ? s.series(a.series) : null;
    const active = a.active ? s.activeSummary(a.active) : null;
    let each = a.each ?? null;
    let reasons = a.reasons ?? null;
    if (a.top && names && a.series) {
      each = { base: a.series, names: chartNames(names, a.top.count) };
      const failing = failingName(names, a.series.name);
      reasons = failing ? { name: failing.name, from: a.series.from, to: a.series.to, limit: a.top.reasons } : null;
    }
    let uvRange: { total: number; names: { name: string; uniques: number }[] } | null = null;
    let uvRangeError: RawScanErrorInfo | null = null;
    if (a.uvRange) {
      try {
        // Has its own budget, so a busy bucket's visitor count leaves the stat cards all of theirs.
        uvRange = this.rangeUniques(a.uvRange.from, a.uvRange.to);
      } catch (err) {
        uvRangeError = rawScanErrorInfo(err);
        if (!uvRangeError) throw err;
      }
    }
    return {
      series,
      prev: a.prev ? s.series(a.prev) : null,
      names,
      active,
      uv: a.uv ? s.series(a.uv) : null,
      uvNames: a.uvNames ? s.names(a.uvNames) : null,
      pv: a.pv ? s.series(a.pv) : null,
      uvRange,
      uvRangeError,
      marks: a.marks ? this.marks.list("", a.marks) : null,
      recent: a.recent ? s.recent(a.recent) : null,
      stats: a.stats ? this.statCounts(a.stats) : null,
      each: each ? each.names.map((name) => ({ name, series: s.series({ ...each.base, name }) })) : [],
      reasons: reasons ? { name: reasons.name, rows: s.reasons(reasons), used: s.reasonCount(reasons.name) } : null,
      limits: s.limits(),
    };
  }

  async listCharts() {
    return this.store.isReady() ? this.charts.list() : null;
  }

  async addChart(id: string, c: ChartConfig) {
    if (!this.store.isReady()) return null;
    return this.charts.add(id, c, Date.now()) ?? "full";
  }

  async replaceChart(id: string, c: ChartConfig) {
    return this.store.isReady() ? this.charts.replace(id, c, Date.now()) : null;
  }

  async deleteChart(id: string): Promise<boolean> {
    return this.store.isReady() && this.charts.delete(id);
  }

  async chartData(
    ask: { ids: string[]; charts: ChartConfig[] },
    q: { from: number; to: number; interval: Interval; offsetMinutes: number },
  ): Promise<{ charts: ExecutedChart[]; missing: string[] } | null> {
    if (!this.store.isReady()) return null;
    const saved = this.charts.list();
    const chosen: (ChartConfig & { id?: string })[] = [];
    const missing: string[] = [];
    for (const id of ask.ids) {
      const found = saved.find((c) => c.id === id);
      if (found) chosen.push(found);
      else missing.push(id);
    }
    chosen.push(...ask.charts);
    const rawFrom = this.rawCoverageFrom(q.from, q.to);
    const scanBudget = rawScanBudget();
    return {
      missing,
      charts: chosen.map((c) => {
        const data: ChartData = this.store.chartData(c.series, q, rawFrom, scanBudget, this.store.rawCompleteFrom(Date.now(), this.retention().raw));
        const out: ExecutedChart = { title: c.title, kind: c.kind, series: c.series, data };
        if ("id" in c) {
          out.id = c.id;
          out.createdAt = (c as SavedChart).createdAt;
          out.updatedAt = (c as SavedChart).updatedAt;
        }
        return out;
      }),
    };
  }

  /**
   * The unit each event counts as in experiments: a salted hash of its distinctId, stable across
   * days, or else its daily visitor hash. Null when no event carries experiment assignments.
   */
  private async experimentUnits(events: NormalizedEvent[], visitors: (string | null)[]): Promise<(string | null)[] | null> {
    if (!events.some((e) => e.exp)) return null;
    let salt = this.store.getMeta("experiment_salt");
    if (salt === null) {
      salt = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
      this.store.setMeta("experiment_salt", salt);
    }
    const unitSalt = salt;
    return Promise.all(
      events.map(async (e, i) => {
        if (!e.exp) return null;
        if (e.distinctId !== null) return `d:${await visitorHash(unitSalt, e.distinctId)}`;
        const visitor = visitors[i] ?? null;
        return visitor === null ? null : `v:${visitor}`;
      }),
    );
  }

  /** Counts stored events' experiment assignments and the goals they reached, for running or stopped experiments. */
  private recordExperiments(events: NormalizedEvent[], stored: number[], units: (string | null)[]): void {
    const candidates = stored.filter((i) => events[i]!.exp && units[i] !== null);
    if (!candidates.length) return;
    const experiments = new Map(this.store.listExperiments().filter((x) => x.status !== "draft").map((x) => [x.key, x]));
    if (!experiments.size) return;
    const goals = new Map<string, ConversionGoal | null>();
    const goal = (id: string) => {
      if (!goals.has(id)) goals.set(id, this.store.getGoal(id));
      return goals.get(id)!;
    };
    const observations: ExperimentObservation[] = [];
    for (const i of candidates) {
      const e = events[i]!;
      for (const [key, variant] of Object.entries(e.exp!)) {
        const x = experiments.get(key);
        if (!x || !x.variants.some((v) => v.key === variant)) continue;
        if (x.startedAt === null || e.ts < Date.parse(x.startedAt)) continue;
        if (x.endedAt !== null && e.ts >= Date.parse(x.endedAt)) continue;
        const row = { id: 0, ts: e.ts, name: e.name, distinctId: e.distinctId, visitor: null, props: e.props, web: e.web ?? null, type: e.type ?? null, expectedIntervalMs: e.expectedIntervalMs ?? null };
        const reached = x.goalIds.filter((id) => {
          const g = goal(id);
          return g !== null && goalEventMatches(g, row);
        });
        // Anonymous units are visitor-days, and people behind one address with the same browser share
        // one. Keying them per variant keeps such a collision from dropping the later variant's conversions.
        const unit = units[i]!.startsWith("v:") ? `${units[i]}:${variant}` : units[i]!;
        observations.push({ experimentId: x.id, variant, unit, day: Math.floor(e.ts / DAY) * DAY, goalIds: reached, value: e.value });
      }
    }
    this.store.recordExperimentObservations(observations);
  }

  async listExperiments() {
    return this.store.isReady() ? this.store.listExperiments() : null;
  }

  async getExperiment(id: string) {
    return this.store.isReady() ? this.store.getExperiment(id) : null;
  }

  async createExperiment(id: string, input: ExperimentInput) {
    return this.store.isReady() ? this.store.createExperiment(id, input, Date.now()) : null;
  }

  async updateExperiment(id: string, patch: ExperimentPatch) {
    return this.store.isReady() ? this.store.updateExperiment(id, patch, Date.now()) : null;
  }

  async deleteExperiment(id: string): Promise<boolean> {
    return this.store.isReady() && this.store.deleteExperiment(id);
  }

  /** Null when the bucket or experiment does not exist. */
  async experimentResults(id: string, mde?: number) {
    if (!this.store.isReady()) return null;
    const experiment = this.store.getExperiment(id);
    if (!experiment) return null;
    const goals = experiment.goalIds.map((goalId) => this.store.getGoal(goalId)).filter((g): g is ConversionGoal => g !== null);
    return experimentResults(experiment, goals, this.store.experimentCounts(id), mde);
  }

  async listGoals() {
    return this.store.isReady() ? this.store.listGoals() : null;
  }

  async getGoal(id: string) {
    return this.store.isReady() ? this.store.getGoal(id) : null;
  }

  async createGoal(id: string, input: ConversionGoalInput) {
    return this.store.isReady() ? this.store.createGoal(id, input, Date.now()) : null;
  }

  async updateGoal(id: string, patch: Partial<ConversionGoalInput>) {
    return this.store.isReady() ? this.store.updateGoal(id, patch, Date.now()) : null;
  }

  async deleteGoal(id: string): Promise<boolean | "in_use"> {
    return this.store.isReady() && this.store.deleteGoal(id);
  }

  /** Null when the bucket does not exist; "full" when it has as many stats as it may; an error for an unsupported combination. */
  async addStat(id: string, s: StatInput) {
    if (!this.store.isReady()) return null;
    if (typeof s.formula === "string") {
      if (s.name !== undefined || s.where !== undefined || s.status !== undefined || s.metric !== undefined) {
        return { error: "a formula stat does not take name, where, status or metric" };
      }
      const problem = formulaProblem(s.formula, this.stats.list(), id);
      if (problem) return { error: problem };
      return this.stats.add(id, s, Date.now()) ?? "full";
    }
    if (s.unit !== undefined) return { error: "unit is only for formula stats" };
    if (!s.name) return { error: "name must be a valid event name" };
    const metric = s.metric ?? "total";
    const status = s.status ?? "all";
    const problem = statProblem(metric, status, this.store.typeOf(s.name) === "gauge");
    if (problem) return { error: problem };
    return this.stats.add(id, { ...s, status, metric }, Date.now()) ?? "full";
  }

  /** Null when the bucket or the stat does not exist; an error for an unsupported combination. */
  async updateStat(id: string, s: Partial<StatInput>) {
    if (!this.store.isReady()) return null;
    const stats = this.stats.list();
    const current = stats.find((x) => x.id === id);
    if (!current) return null;
    if (current.formula) {
      if (s.name !== undefined || s.where !== undefined || s.status !== undefined || s.metric !== undefined) {
        return { error: "a formula stat does not take name, where, status or metric" };
      }
      // Validate a changed expression against the other cards. Renaming or changing the unit of a
      // formula whose input was later deleted stays possible, so the broken card remains editable.
      if (s.formula !== undefined) {
        const problem = formulaProblem(s.formula, stats, id);
        if (problem) return { error: problem };
      }
      return this.stats.update(id, s);
    }
    if (s.formula !== undefined) return { error: "a metric stat cannot become a formula stat; create a new stat" };
    if (s.unit !== undefined) return { error: "unit is only for formula stats" };
    const problem = statProblem(
      s.metric ?? (current.metric === FORMULA_METRIC ? "total" : current.metric),
      s.status ?? current.status,
      this.store.typeOf(s.name ?? current.name ?? "") === "gauge",
    );
    if (problem) return { error: problem };
    return this.stats.update(id, s);
  }

  /** Null when the bucket does not exist; false when an id is unknown. */
  async reorderStats(ids: string[]) {
    return this.store.isReady() ? this.stats.reorder(ids) : null;
  }

  async deleteStat(id: string): Promise<boolean> {
    return this.store.isReady() && this.stats.delete(id);
  }

  /** Events received in a UTC month ("2026-12"); null when the bucket does not exist. */
  async usage(month: string): Promise<number | null> {
    return this.store.isReady() ? this.store.usage(month) : null;
  }

  /** Events received per UTC day in a month, and since when daily detail exists; null when the bucket does not exist. */
  async usageDays(month: string) {
    return this.store.isReady() ? this.store.usageDays(month) : null;
  }

  /**
   * Freezes ingest and takes every monthly usage total for the deletion identified by `deletionId`.
   * Repeating it with the same id is a no-op; false means there is no bucket, and "conflict" that
   * another deletion id is in progress.
   */
  async prepareDestroy(deletionId: string): Promise<DeletionSnapshot | false | "conflict"> {
    if (!this.store.isReady()) return false;
    return this.store.prepareDeletion(deletionId);
  }

  /**
   * Removes everything after the registry has durably counted `deletionId`. Repeating it after a
   * successful wipe succeeds; once the name has been created again, the old deletion id no longer matches.
   */
  async finishDestroy(deletionId: string): Promise<boolean> {
    if (this.store.isReady() && this.store.getMeta("deletion_id") !== deletionId) return false;
    await this.wipe();
    return true;
  }

  /** Removes a bucket whose creation is being rolled back, before its ingest key was ever returned. */
  async discard(): Promise<void> {
    await this.wipe();
  }

  private async wipe(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    for (const ws of this.ctx.getWebSockets(LIVE_TAG)) ws.close(1000, "bucket deleted");
    this.store.forget();
    this.alarmSet = false;
  }

  /**
   * Writes raw events older than `before` to R2, one gzipped NDJSON object per UTC day and batch,
   * before retention removes them. Rows are marked only after their own object's write succeeds;
   * everything else stays in place for the next alarm. Object keys include the exact id set, so a
   * retry cannot overwrite a different batch with the same first and last id.
   */
  private async archive(r2: R2Bucket, before: number): Promise<{ more: boolean }> {
    const name = this.store.getMeta("name") ?? this.ctx.id.toString();
    const generation = this.ensureGeneration();
    try {
      await this.migrateArchive(r2, generation);
      await this.registerGeneration(name, generation);
    } catch (err) {
      console.error("archive migration failed", err);
      return { more: false };
    }
    for (let round = 0; round < ARCHIVE_ROUNDS; round++) {
      const rows = this.store.archivable(before, ARCHIVE_BATCH);
      if (!rows.length) return { more: false };
      const days = new Map<string, ArchivedEvent[]>();
      for (const e of rows) {
        const day = e.ts.slice(0, 10);
        const list = days.get(day);
        if (list) list.push(e);
        else days.set(day, [e]);
      }
      for (const [day, events] of days) {
        const ordered = [...events].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.id - b.id);
        try {
          const body = await gzipLines(ordered.map((e) => JSON.stringify(e)));
          await r2.put(await archiveKeyForEvents(name, generation, day, events), body, {
            httpMetadata: { contentType: "application/gzip" },
            customMetadata: { events: String(events.length), first: ordered[0]!.ts, last: ordered.at(-1)!.ts, generation },
          });
          this.store.markArchived(events.map((event) => event.id));
        } catch (err) {
          console.error("archive failed", err);
          return { more: false };
        }
      }
      if (rows.length < ARCHIVE_BATCH) return { more: false };
    }
    return { more: true };
  }

  /** Removes raw events and counts past their retention, then wakes again when more run out. */
  async alarm(): Promise<void> {
    this.alarmSet = false;
    if (!this.store.isReady()) return;
    const now = Date.now();
    const retention = this.retention();
    let archived = { more: false };
    if (this.env.ARCHIVE && retention.raw !== null) archived = await this.archive(this.env.ARCHIVE, rawCutoff(retention.raw, now));
    const purged = this.store.purge(retention, now, PURGE_BATCH, this.env.ARCHIVE !== undefined);
    // Alerts run beside retention/archive work on the same bounded alarm. A failure in one rule
    // is recorded on that rule and never stops retention or the other rules; a failure of the
    // alert store itself must still leave the retention alarm scheduled.
    try {
      this.alerts.evaluateDue(now, ALERT_EVALUATION_BATCH);
    } catch (err) {
      console.error("alert evaluation failed", err);
    }
    const more = purged.more || archived.more;
    const nextExpiry = purged.nextExpiry;
    const regular = nextExpiry === null ? null : Math.max(now + PURGE_EVERY, nextExpiry);
    // Keep cleaning short-lived visitor state even when the next retention deadline is days away.
    const retentionNext = more ? now + 1000 : this.store.hasActiveState() ? now + HOUR : regular;
    // Wake for the earliest alert check too, even on an idle bucket.
    // Deliveries start first, so the ones now in flight do not count as due.
    let alertWake: number | null = null;
    try {
      this.startAlertDeliveries();
      alertWake = this.nextAlertWake(now);
    } catch (err) {
      console.error("alert schedule read failed", err);
      alertWake = now + 60_000;
    }
    const next =
      retentionNext === null ? alertWake : alertWake === null ? retentionNext : Math.min(retentionNext, alertWake);
    if (next !== null) {
      await this.ctx.storage.setAlarm(next);
      this.alarmSet = next <= now + HOUR;
    }
  }
}

/** The first 8 bytes of SHA-256(salt, id) in hex: enough to keep visitors of one day apart. */
async function visitorHash(salt: string, id: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}\n${id}`));
  return [...new Uint8Array(digest, 0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether any tier is kept for a limited time, so the bucket needs to purge. */
function hasLimit(r: Retention): boolean {
  return (r.raw !== null && r.raw > 0) || ROLLUP_TIERS.some((t) => r[t] !== null);
}
