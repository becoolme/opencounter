/**
 * OpenCounter client. No dependencies; runs in Node, Workers, Deno, Bun and browsers.
 *
 *   const counter = createClient({ key: "oc_myapp_..." });   // sends to https://opencounter.app
 *   // Self-hosted: createClient({ key, endpoint: "https://counter.example.com" })
 *   counter.track("user_signed_up", { props: { plan: "free" } });
 *   counter.increment("whois_inserted", 618);
 *   counter.heartbeat("whois_worker", { expectedInterval: "5m" });
 *   counter.result("export_run", ok, { reason: ok ? undefined : "timeout" });
 *   counter.gauge("users_total", 12873);
 *   counter.timing("request_duration", 350); // ms histogram: count, mean, p50, p95, p99
 *   await counter.flush();
 *
 * In a Worker, set `flushIntervalMs: 0` and call `ctx.waitUntil(counter.flush())` per request.
 */

import { experimentBucket, experimentVariants, pickVariant, type ExperimentVariantInput } from "./experiment";

export type { ExperimentVariantInput } from "./experiment";
export type PropValue = string | number | boolean | null;

/**
 * Normalized page-view context for `$pv`. Send the browser's own location/referrer and viewport
 * from a browser; from a server, pass the original visitor's user agent and geography in
 * `userAgent`, `country`, `region` and `city` so the server's own never gets attributed to visitors.
 */
export interface WebContext {
  /** Page URL; credentials, query, fragment and click IDs are discarded, keeping UTMs and page. */
  url?: string;
  /** Referring URL; only an external referrer's host is kept. */
  referrer?: string | null;
  /** Browser language or Accept-Language value, normalized to one tag such as en-CA. */
  language?: string;
  /** Viewport width in CSS pixels; stored bucketed as sm, md, lg or xl. */
  viewportWidth?: number;
  /** Configured canonical route for dynamic paths, such as "/products/:id". */
  route?: string;
  /** Original visitor's user agent from a server; derived to browser/OS/device/bot and discarded. */
  userAgent?: string | null;
  /** Original visitor's ISO 3166-1 alpha-2 country code from a server. */
  country?: string | null;
  /** Original visitor's region name or code from a server. */
  region?: string | null;
  /** Original visitor's city name from a server. */
  city?: string | null;
  /** Ephemeral random token correlating this view with opt-in engagement measurement. */
  engagementToken?: string | null;
}

export type PageviewOptions = Omit<TrackOptions, "ok" | "value">;

export interface TrackOptions {
  /** true for success, false for failure; leave out for plain counts. */
  ok?: boolean;
  /** Why it failed. Keep the set small ("timeout", "invalid_url"), it is counted per value. */
  reason?: string;
  /** A number to sum and average: a duration, an amount. */
  value?: number;
  /** A user or tenant id. */
  distinctId?: string;
  /** The visitor's IP address, to count unique visitors from a server; hashed, never stored. Required on "$pv". */
  ip?: string;
  /** Normalized page context for the built-in "$pv" or an ordinary counted custom event; engagementToken is only for "$pv". */
  web?: WebContext;
  props?: Record<string, PropValue>;
  /** When it happened. Defaults to now. */
  ts?: number | string | Date;
  /**
   * Experiments this event belongs to, experiment key to variant key (at most 5), as returned by
   * `experiment()`. A conversion counts toward an experiment's goals only when it carries this.
   */
  exp?: Record<string, string>;
  /**
   * Opaque key (1-200 characters) that collapses identical retries for 24 hours. When left out,
   * the client generates one per event unless `autoIdempotencyKey` is false.
   */
  idempotencyKey?: string;
}

export interface FreshnessOptions {
  /** Expected time between samples, as milliseconds or a compact duration such as "30s" or "5m". */
  expectedInterval?: string | number;
  /** Numeric form of expectedInterval. */
  expectedIntervalMs?: number;
  /** Extra time after expectedInterval before the event is stale. Needs expectedInterval. */
  grace?: string | number;
  /** Numeric form of grace. */
  graceMs?: number;
}

export type IncrementOptions = Pick<TrackOptions, "ts" | "props" | "idempotencyKey">;

export interface HeartbeatOptions extends Pick<TrackOptions, "ts" | "props" | "idempotencyKey">, FreshnessOptions {}

export interface GaugeOptions extends Pick<TrackOptions, "props" | "ts" | "idempotencyKey">, FreshnessOptions {}

/** Where events go unless `endpoint` names your own deployment. */
export const DEFAULT_ENDPOINT = "https://opencounter.app";

export interface ClientOptions {
  /** Base URL of the OpenCounter service. Default https://opencounter.app; set it for a self-hosted Worker. */
  endpoint?: string;
  /** Ingest key of the bucket: `oc_<bucket>_<secret>`. */
  key: string;
  /** Send once this many events are queued. Default 50. */
  flushAt?: number;
  /** Send queued events after this long. Default 5000; 0 turns the timer off. */
  flushIntervalMs?: number;
  /** Events beyond this many are dropped while the server is unreachable. Default 10000. */
  maxQueueSize?: number;
  /**
   * How long an event keeps being retried after it was queued, as milliseconds or a duration such
   * as "30m". Default "1h", at most "24h" (the server's idempotency window).
   */
  maxRetryAge?: string | number;
  /** Optional cap on tries per event, on top of `maxRetryAge`. Default: no cap. */
  maxAttempts?: number;
  /**
   * Give every event without an `idempotencyKey` a generated one, so a retry of a request the
   * server already stored is not counted twice. Default true.
   */
  autoIdempotencyKey?: boolean;
  /**
   * Keeps undelivered events across restarts: `load` returns what `save` last stored (or null),
   * either directly or as a promise. Use one storage per process. Default: memory only.
   */
  storage?: QueueStorage;
  /** Turns the client into a no-op, for tests and local development. */
  disabled?: boolean;
  /** Called when events are dropped. Default: console.warn. */
  onError?: (error: Error, dropped: number) => void;
  fetch?: typeof fetch;
}

/** Where a client keeps undelivered events. The data is an opaque string. */
export interface QueueStorage {
  load(): string | null | undefined | Promise<string | null | undefined>;
  save(data: string): void | Promise<void>;
}

interface WireEvent {
  name: string;
  type?: "counter" | "gauge" | "timing";
  /** Timing histograms are v1 in milliseconds; both fields are optional on the wire and default to these. */
  histogram?: "v1";
  unit?: "ms";
  ts: number;
  ok?: boolean;
  reason?: string;
  value?: number;
  distinctId?: string;
  ip?: string;
  web?: WebContext;
  props?: Record<string, PropValue>;
  exp?: Record<string, string>;
  expectedIntervalMs?: number;
  graceMs?: number;
  idempotencyKey?: string;
}

interface Queued {
  event: WireEvent;
  attempts: number;
  /** When the event was queued, in epoch milliseconds; bounds how long it is retried. */
  queuedAt: number;
}

/** Version tag of the stored queue format. */
const STORAGE_VERSION = 1;
/** Longest wait between automatic retries without a Retry-After. */
const MAX_BACKOFF_MS = 60_000;
/** Matches the server's idempotency window, so a retried event is never counted twice. */
const MAX_RETRY_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETRY_AGE_MS = 60 * 60 * 1000;

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (typeof c?.getRandomValues === "function") c.getRandomValues(buf);
  else for (let i = 0; i < bytes; i++) buf[i] = Math.floor(Math.random() * 256);
  let out = "";
  for (const b of buf) out += b.toString(16).padStart(2, "0");
  return out;
}

const MAX_DURATION_MS = 3650 * 86_400_000;
const UNITS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const DURATION_RE = /^\s*\d+(?:\.\d+)?(?:ms|s|m|h|d)(?:\s*\d+(?:\.\d+)?(?:ms|s|m|h|d))*\s*$/i;
const PART_RE = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gi;

function durationMs(raw: string | number | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  let ms: number;
  if (typeof raw === "number") ms = raw;
  else if (DURATION_RE.test(raw)) {
    ms = 0;
    for (const part of raw.matchAll(PART_RE)) ms += Number(part[1]) * UNITS[part[2]!.toLowerCase()]!;
    if (Math.abs(ms - Math.round(ms)) > 1e-6) throw new TypeError(`[opencounter] ${label} must normalize to a whole number of milliseconds`);
    ms = Math.round(ms);
  } else throw new TypeError(`[opencounter] ${label} must be milliseconds or a duration such as "30s", "5m", "1h" or "7d"`);
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_DURATION_MS) throw new TypeError(`[opencounter] ${label} must be a whole number of milliseconds from 0 to ${MAX_DURATION_MS}`);
  return ms;
}

/** Parses compact/numeric freshness durations into the wire's millisecond fields. */
function freshness(options: FreshnessOptions): { expectedIntervalMs?: number; graceMs?: number } {
  const compact = durationMs(options.expectedInterval, "expectedInterval");
  const millis = durationMs(options.expectedIntervalMs, "expectedIntervalMs");
  if (compact !== undefined && millis !== undefined && compact !== millis) {
    throw new TypeError("[opencounter] expectedInterval and expectedIntervalMs disagree");
  }
  const expectedIntervalMs = compact ?? millis;
  if (expectedIntervalMs !== undefined && expectedIntervalMs <= 0) {
    throw new TypeError("[opencounter] expectedInterval must be longer than zero");
  }
  const graceCompact = durationMs(options.grace, "grace");
  const graceMillis = durationMs(options.graceMs, "graceMs");
  if (graceCompact !== undefined && graceMillis !== undefined && graceCompact !== graceMillis) {
    throw new TypeError("[opencounter] grace and graceMs disagree");
  }
  const graceMs = graceCompact ?? graceMillis;
  if (graceMs !== undefined && expectedIntervalMs === undefined) {
    throw new TypeError("[opencounter] grace needs expectedInterval");
  }
  return expectedIntervalMs === undefined ? {} : { expectedIntervalMs, graceMs: graceMs ?? 0 };
}

/** Matches the server's per-request limit. */
const MAX_BATCH = 500;
/** Longest Retry-After wait honored, so a bad header cannot overflow a timer. */
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

function retryAfterMs(res: Response, now = Date.now()): number | null {
  const raw = res.headers?.get?.("retry-after");
  if (!raw) return null;
  const value = raw.trim();
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS);
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return null;
  return Math.min(Math.max(0, at - now), MAX_RETRY_AFTER_MS);
}

export interface ExperimentOptions {
  /** The user to assign. The same user always gets the same variant of an experiment. */
  distinctId: string;
  /** Send the `$exp` exposure event (at most once per user, experiment and UTC day per client). Default true. */
  expose?: boolean;
}

/** Remembered exposures per UTC day, so a busy server sends each one once a day. */
const MAX_EXPOSURES_REMEMBERED = 10_000;

export function createClient(options: ClientOptions): OpenCounter {
  return new OpenCounter(options);
}

export class OpenCounter {
  private queue: Queued[] = [];
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly url: string;
  private readonly flushAt: number;
  private readonly flushIntervalMs: number;
  private readonly maxQueueSize: number;
  private readonly maxAttempts: number;
  private readonly maxRetryAgeMs: number;
  private readonly autoKey: boolean;
  /** Random per-client prefix for generated idempotency keys; a counter follows it. */
  private readonly keyPrefix = randomHex(12);
  private keySeq = 0;
  private readonly storage: QueueStorage | undefined;
  private exposures = new Set<string>();
  private exposureDay = -1;
  /** Whether storage may still hold events, so an empty queue is saved once, not after every send. */
  private stored = false;
  /** Automatic sends refused or failed in a row, for backoff. */
  private failures = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly onError: (error: Error, dropped: number) => void;
  private lastError: Error | null = null;
  /** Automatic sends wait until then, as the last refusal's Retry-After asked. */
  private notBefore = 0;

  constructor(private readonly options: ClientOptions) {
    if (!options.disabled && !options.key) throw new Error("[opencounter] key is required: the bucket's ingest key, oc_<bucket>_…");
    this.url = `${(options.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, "")}/v1/events`;
    this.flushAt = Math.min(Math.max(options.flushAt ?? 50, 1), MAX_BATCH);
    this.flushIntervalMs = options.flushIntervalMs ?? 5000;
    this.maxQueueSize = options.maxQueueSize ?? 10_000;
    this.maxAttempts = options.maxAttempts ?? Infinity;
    const age = durationMs(options.maxRetryAge, "maxRetryAge") ?? DEFAULT_RETRY_AGE_MS;
    if (age <= 0 || age > MAX_RETRY_AGE_MS) throw new RangeError("[opencounter] maxRetryAge must be longer than zero and at most 24h");
    this.maxRetryAgeMs = age;
    this.autoKey = options.autoIdempotencyKey ?? true;
    this.storage = options.disabled ? undefined : options.storage;
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.onError = options.onError ?? ((err, n) => console.warn(`[opencounter] dropped ${n} event(s): ${err.message}`));
    if (this.storage) this.chain = this.chain.then(() => this.restore());
  }

  track(name: string, options: TrackOptions = {}): void {
    this.push({ ...options, name });
  }

  /**
   * Sends the built-in `$pv` page view. From a server pass `ip` and the original visitor's
   * `web` context (never the server's own user agent or geography); from a browser the request
   * supplies the IP and user agent automatically.
   */
  pageview(options: PageviewOptions = {}): void {
    this.track("$pv", options);
  }

  private push(e: TrackOptions & { name: string; type?: "counter" | "gauge" | "timing"; histogram?: "v1"; expectedIntervalMs?: number; graceMs?: number; unit?: "ms" }): void {
    if (this.options.disabled) return;
    if (this.queue.length >= this.maxQueueSize) {
      this.onError(new Error("queue is full"), 1);
      return;
    }
    const { ts, ...rest } = e;
    const now = Date.now();
    const time = ts === undefined ? now : ts instanceof Date ? ts.getTime() : typeof ts === "string" ? Date.parse(ts) : ts;
    const event: WireEvent = { ...rest, ts: time };
    if (event.idempotencyKey === undefined && this.autoKey) event.idempotencyKey = `oc-${this.keyPrefix}-${(this.keySeq++).toString(36)}`;
    this.queue.push({ event, attempts: 0, queuedAt: now });

    if (this.queue.length >= this.flushAt && Date.now() >= this.notBefore) void this.enqueueDrain(true);
    else this.schedule();
  }

  /**
   * Assigns `distinctId` to one of `variants` (the first is the control; `{ key, weight }` sets a
   * relative weight) and returns its key. The choice is a hash of the experiment key and the
   * user, so it is stable across calls, processes and devices without any stored state. Unless
   * `expose` is false it also sends a `$exp` exposure event. Pass the result as
   * `exp: { [key]: variant }` on the events that may convert. Variants must match the
   * experiment defined in OpenCounter; throws a TypeError on invalid keys or weights.
   */
  experiment(key: string, variants: readonly ExperimentVariantInput[], options: ExperimentOptions): string {
    const list = experimentVariants(key, variants);
    if (typeof options?.distinctId !== "string" || !options.distinctId) throw new TypeError("[opencounter] experiment() needs a distinctId on the server");
    const variant = pickVariant(list, experimentBucket(key, options.distinctId));
    if (options.expose !== false && !this.options.disabled) {
      const day = Math.floor(Date.now() / 86_400_000);
      if (day !== this.exposureDay || this.exposures.size >= MAX_EXPOSURES_REMEMBERED) {
        this.exposures = new Set();
        this.exposureDay = day;
      }
      const seen = `${key}\n${variant}\n${options.distinctId}`;
      if (!this.exposures.has(seen)) {
        this.exposures.add(seen);
        this.push({ name: "$exp", distinctId: options.distinctId, exp: { [key]: variant } });
      }
    }
    return variant;
  }

  success(name: string, options: Omit<TrackOptions, "ok"> = {}): void {
    this.track(name, { ...options, ok: true });
  }

  failure(name: string, reason?: string, options: Omit<TrackOptions, "ok" | "reason"> = {}): void {
    this.track(name, { ...options, ok: false, ...(reason ? { reason } : {}) });
  }

  /**
   * Reports a reading, such as total users or queue depth. Charts show the latest reading
   * instead of adding readings up.
   */
  gauge(name: string, value: number, options: GaugeOptions = {}): void {
    const { expectedInterval: _expectedInterval, expectedIntervalMs: _expectedIntervalMs, grace: _grace, graceMs: _graceMs, ...rest } = options;
    this.push({ ...rest, name, type: "gauge", value, ...freshness(options) });
  }

  /**
   * Counts an explicit amount, such as items processed or credits spent. Unlike `track`, the
   * amount itself is added to the event's total. The amount defaults to 1 and is kept when 0;
   * zero and fractions are allowed, while negative amounts throw a `TypeError` (use `gauge` for
   * a number that can go up and down). Forwards `ts`, `props` and `idempotencyKey`.
   */
  increment(name: string, amount = 1, options: IncrementOptions = {}): void {
    if (this.options.disabled) return;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
      throw new TypeError("[opencounter] increment amount must be a finite nonnegative number; use gauge() for a value that goes up and down");
    }
    this.push({ ...options, name, type: "counter", value: amount });
  }

  /**
   * Records a liveness beat as one counted event with a freshness monitor. Use one stable name
   * per service or worker role, never one per process id, so beats add up in one series. Repeated
   * identical freshness configuration is cheap: the server updates the monitor only when it changes.
   */
  heartbeat(name: string, options: HeartbeatOptions = {}): void {
    if (this.options.disabled) return;
    const { expectedInterval: _expectedInterval, expectedIntervalMs: _expectedIntervalMs, grace: _grace, graceMs: _graceMs, ...rest } = options;
    this.push({ ...rest, name, ...freshness(options) });
  }

  /**
   * Records one timing sample in milliseconds, for distributions: series and summaries carry its
   * count, mean, p50, p95 and p99 from a bounded v1 histogram. A name cannot mix timings with
   * counter, gauge or numeric track events. Throws a RangeError when `milliseconds` is not a
   * finite nonnegative number.
   */
  timing(name: string, milliseconds: number, options: Omit<TrackOptions, "value"> = {}): void {
    if (this.options.disabled) return;
    if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds) || milliseconds < 0) {
      throw new RangeError("[opencounter] timing milliseconds must be a finite nonnegative number");
    }
    this.push({ ...options, name, type: "timing", histogram: "v1", unit: "ms", value: milliseconds });
  }

  /**
   * Records an outcome for things that can succeed or fail. `ok` counts toward ok or fail and
   * successRate; a reason such as "timeout" counts under failures for that reason. Forwards the
   * rest of `TrackOptions`.
   */
  result(name: string, ok: boolean, options: Omit<TrackOptions, "ok"> = {}): void {
    this.track(name, { ...options, ok });
  }

  /**
   * Sends everything queued, without waiting out an earlier `Retry-After`. Never rejects; failures
   * go to `onError`.
   */
  flush(): Promise<void> {
    return this.enqueueDrain(false);
  }

  private enqueueDrain(automatic: boolean): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.chain = this.chain.then(() => this.drain(automatic));
    return this.chain;
  }

  /**
   * Flushes and stops the timer. Call before the process exits; undelivered events are kept in
   * `storage` when there is one, and reported otherwise.
   */
  async shutdown(): Promise<void> {
    await this.flush();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // Saved events are not lost, so they are not reported as dropped.
    if (this.queue.length > 0 && this.storage && (await this.persist())) return;
    if (this.queue.length > 0) {
      const dropped = this.queue.splice(0).length;
      this.onError(this.lastError ?? new Error("events were not delivered before shutdown"), dropped);
    }
  }

  private schedule(): void {
    const delayMs = Math.max(this.flushIntervalMs, this.notBefore - Date.now());
    if (this.timer || delayMs <= 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.enqueueDrain(true);
    }, delayMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private async drain(automatic: boolean): Promise<void> {
    // Checked here rather than when queued: a send ahead of this one may have just been refused.
    if (automatic && this.queue.length > 0 && Date.now() < this.notBefore) {
      this.schedule();
      return;
    }
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, MAX_BATCH);
      const outcome = await this.send(batch);
      if (outcome.kind === "retry") {
        this.lastError = outcome.error;
        const now = Date.now();
        const keep = batch.filter((q) => ++q.attempts < this.maxAttempts && now - q.queuedAt < this.maxRetryAgeMs);
        if (keep.length < batch.length) this.onError(outcome.error, batch.length - keep.length);
        this.queue.unshift(...keep);
        this.failures++;
        // Exponential backoff from the flush interval, with jitter so many clients do not retry in step.
        const backoff = this.flushIntervalMs > 0
          ? Math.min(this.flushIntervalMs * 2 ** (this.failures - 1), MAX_BACKOFF_MS) * (0.8 + Math.random() * 0.4)
          : 0;
        const wait = Math.max(outcome.retryAfterMs ?? 0, backoff);
        this.notBefore = wait > 0 ? now + wait : 0;
        // Events queued during the send may have set a timer that is now too early.
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        await this.persist();
        if (this.queue.length) this.schedule();
        return;
      }
      this.lastError = null;
      this.notBefore = 0;
      this.failures = 0;
    }
    if (this.stored) await this.persist();
  }

  /**
   * Saves the queue to storage; an empty queue clears what an earlier save left. Returns whether
   * storage now holds the queue.
   */
  private async persist(): Promise<boolean> {
    if (!this.storage) return false;
    if (this.queue.length === 0 && !this.stored) return true;
    const data = JSON.stringify({ v: STORAGE_VERSION, events: this.queue });
    try {
      await this.storage.save(data);
      this.stored = this.queue.length > 0;
      return true;
    } catch (err) {
      this.onError(err instanceof Error ? err : new Error("storage save failed"), 0);
      return false;
    }
  }

  /** Puts events a previous run saved ahead of anything queued since. */
  private async restore(): Promise<void> {
    let raw: string | null | undefined;
    try {
      raw = await this.storage!.load();
    } catch (err) {
      this.onError(err instanceof Error ? err : new Error("storage load failed"), 0);
      return;
    }
    if (!raw) return;
    this.stored = true;
    let saved: Queued[] = [];
    try {
      const parsed = JSON.parse(raw) as { v?: unknown; events?: unknown };
      if (parsed?.v === STORAGE_VERSION && Array.isArray(parsed.events)) saved = parsed.events as Queued[];
    } catch {
      // Unreadable data is replaced by the next save.
    }
    const now = Date.now();
    const fresh = saved.filter(
      (q) => q && typeof q.event?.name === "string" && Number.isFinite(q.queuedAt) && now - q.queuedAt < this.maxRetryAgeMs && (q.attempts ?? 0) < this.maxAttempts,
    );
    const room = Math.max(0, this.maxQueueSize - this.queue.length);
    const restored = fresh.slice(0, room);
    const dropped = saved.length - restored.length;
    if (dropped > 0) this.onError(new Error("stored events were too old or did not fit in the queue"), dropped);
    if (restored.length === 0) {
      await this.persist();
      return;
    }
    this.queue.unshift(...restored.map((q) => ({ event: q.event, attempts: q.attempts ?? 0, queuedAt: q.queuedAt })));
    this.schedule();
  }

  private async send(batch: Queued[]): Promise<{ kind: "done" } | { kind: "retry"; error: Error; retryAfterMs: number | null }> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { authorization: `Bearer ${this.options.key}`, "content-type": "application/json" },
        body: JSON.stringify({ events: batch.map((q) => q.event) }),
      });
    } catch (err) {
      return { kind: "retry", error: err instanceof Error ? err : new Error("network error"), retryAfterMs: null };
    }
    if (res.ok) return { kind: "done" };
    const detail = await res.text().catch(() => "");
    const message = `HTTP ${res.status} ${detail}`.trim();
    if (res.status === 429) {
      const delay = retryAfterMs(res);
      const suffix = delay !== null ? `; retry after ${Math.ceil(delay / 1000)}s` : "";
      return { kind: "retry", error: new Error(`${message}${suffix}`), retryAfterMs: delay };
    }
    if (res.status >= 500) return { kind: "retry", error: new Error(message), retryAfterMs: null };
    // A 4xx will not succeed on retry: wrong key or invalid events.
    this.onError(new Error(message), batch.length);
    return { kind: "done" };
  }
}
