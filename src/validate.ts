import { durationField } from "./monitor";
import { sha256Hex } from "./keys";
import { normalizeWeb, type WebContext, type WebNormalizeOptions } from "./web";

export type { WebContext } from "./web";

/** `$pv` dimensions that a browser request derives from the request itself rather than from the event body. */
export type ServerWebField = "browser" | "os" | "device" | "bot" | "country" | "region" | "city" | "browserVersion" | "osVersion";

const SERVER_WEB_FIELDS: readonly ServerWebField[] = ["browser", "os", "device", "bot", "country", "region", "city", "browserVersion", "osVersion"];

export const LIMITS = {
  maxBatch: 500,
  maxBodyBytes: 256 * 1024,
  maxReasonLength: 200,
  maxDistinctIdLength: 200,
  /** Opaque client key for collapsing retries, up to this many characters. */
  maxIdempotencyKeyLength: 200,
  maxProps: 25,
  maxPropStringLength: 500,
  /** Largest magnitude of an event `value`: measurements, gauges, timings and typed counter increments. */
  maxValue: 1_000_000_000_000,
  /** Events may arrive up to this late (queued SDKs, offline clients). */
  maxPastMs: 7 * 86_400_000,
  /** Small allowance for client clock skew. */
  maxFutureMs: 5 * 60_000,
  /** How far back an import may reach; a bucket refuses what its daily counts no longer keep. */
  maxImportPastMs: 3650 * 86_400_000,
  /** Distinct event names one bucket may hold; existing names keep working. */
  maxEventNamesPerBucket: 1000,
  /** Distinct failure reasons one event name may hold in its rollups; later reasons are grouped as other. */
  maxReasonsPerEventName: 100,
} as const;

/**
 * Internal rollup key for failure reasons past the per-event limit. It is longer than any valid
 * reason (LIMITS.maxReasonLength), so it can never collide with a real reason, including "other".
 */
export const OTHER_REASON = `other:${"x".repeat(LIMITS.maxReasonLength)}`;

/** How a batch is read: live events, or an import of past events that must each carry `ts`. */
export type BatchMode = "live" | "import";

/** Event names: `user_signed_up`, `export.run`, `billing:charge`, and the built-in `$pv`. */
export const NAME_RE = /^(?:[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,99}|\$pv|\$exp)$/;
/** The built-in page view. Each one names its visitor's IP address, so it counts page views and unique visitors together. */
export const PAGE_VIEW = "$pv";
/** The built-in experiment exposure: sent once when a unit is assigned, with exactly one `exp` entry. */
export const EXPOSURE_EVENT = "$exp";
/** Experiment and variant keys inside `exp`. */
const EXP_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/;
const MAX_EXPERIMENTS_PER_EVENT = 5;
/**
 * Internal raw-storage name for opt-in engagement updates. It is deliberately outside NAME_RE:
 * callers cannot ingest, select, chart or delete it as a user-defined event.
 */
export const ENGAGEMENT_EVENT = "$engagement";
/** Property keys stay simple so they can be used in a JSON path safely. */
export const PROP_KEY_RE = /^[A-Za-z0-9_-]{1,50}$/;
/** Bucket names: lowercase, digits and dashes. No underscores, which separate the parts of a key. */
export const BUCKET_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export type PropValue = string | number | boolean | null;

/**
 * `counter` events are added up; a `gauge` reports a reading, and the latest one wins; a
 * `timing` event is one sample of a bounded milliseconds histogram.
 */
export type EventType = "counter" | "gauge" | "timing";

export interface NormalizedEvent {
  name: string;
  /** Present only when the event was sent with an explicit type. */
  type?: EventType;
  /** Timing histogram version, always `"v1"` when present. */
  histogram?: "v1";
  /** Timing unit, always `"ms"` when present. */
  unit?: "ms";
  ts: number;
  ok: boolean | null;
  reason: string | null;
  value: number | null;
  distinctId: string | null;
  props: Record<string, PropValue> | null;
  expectedIntervalMs?: number;
  graceMs?: number;
  /** Normalized page dimensions, always present on `$pv` and optional on ordinary events. */
  web?: WebContext;
  /** Experiment assignments the sender was in: experiment key to variant key. */
  exp?: Record<string, string>;
  /** Optional opaque key that collapses identical retries within the deduplication window. */
  idempotencyKey?: string;
  /** Internal: `ts` was filled by the server because the event named none; it is not part of the event's content. */
  serverTs?: true;
  /** Internal: the explicit visitor IP, kept only to compare keyed content; never stored. */
  idempotencyIp?: string;
  /** Internal: web dimensions filled in from the request rather than stated by the sender. */
  serverWebFields?: readonly ServerWebField[];
}

/** What one event adds to `total`: an explicit counter's increment, otherwise one event or reading. */
export function totalIncrement(e: Pick<NormalizedEvent, "name" | "type" | "value">): number {
  return e.name !== PAGE_VIEW && e.type === "counter" ? (e.value ?? 1) : 1;
}

export interface ValidationError {
  /** Position in the batch, or -1 for an error about the batch itself. */
  index: number;
  message: string;
}

/**
 * A stable, safe classification of a rejected entry for diagnostics. Unlike messages, codes never
 * interpolate attacker-controlled field names, event names or values.
 */
export function validationErrorCode(message: string): string {
  if (message.startsWith("Send an event")) return "invalid_batch_shape";
  if (message === "The batch is empty") return "empty_batch";
  if (message.startsWith("At most ")) return "batch_too_large";
  if (message === "An event must be an object") return "invalid_event_shape";
  if (message.startsWith("Unknown field")) return "unknown_field";
  if (message.startsWith("name must")) return "invalid_name";
  if (message === "ip must be an IPv4 or IPv6 address") return "invalid_ip";
  if (message.startsWith("$pv needs ip")) return "missing_ip";
  if (message === "ts is required when importing") return "missing_ts";
  if (message.startsWith("ts must") || message === "ts is not a valid time") return "invalid_ts";
  if (message.startsWith("ts is more than 7 days")) return "ts_too_old_for_live";
  if (message.startsWith("ts is more than 3650 days")) return "ts_out_of_range";
  if (message === "ts is in the future") return "ts_in_future";
  if (message.startsWith("ts is before ")) return "event_before_retention";
  if (message.startsWith("ok must")) return "invalid_ok";
  if (message.startsWith("reason must")) return "invalid_reason";
  if (message.startsWith("value must")) return "invalid_value";
  if (message.startsWith("type must")) return "invalid_type";
  if (message === "a gauge needs a value") return "gauge_needs_value";
  if (message === "a timing needs a value in milliseconds") return "timing_needs_value";
  if (message.startsWith("a timing value must")) return "invalid_timing_value";
  if (message === 'unit must be "ms"') return "invalid_timing_unit";
  if (message === 'histogram must be "v1"') return "invalid_timing_histogram";
  if (message === "unit is only for timing events") return "unexpected_timing_unit";
  if (message === "histogram is only for timing events") return "unexpected_timing_histogram";
  if (message === "$pv is a counter") return "page_view_cannot_be_gauge";
  if (message === "web is only allowed on ordinary events and $pv") return "unexpected_web_context";
  if (message.startsWith("web.")) return "invalid_web_context";
  if (message === "web must be an object" || message === "web has an unknown field") return "invalid_web_context";
  if (message.startsWith("distinctId must")) return "invalid_distinct_id";
  if (message.startsWith("exp ") || message.startsWith("exp.") || message.startsWith("$exp ")) return "invalid_experiments";
  if (message.startsWith("idempotencyKey must")) return "invalid_idempotency_key";
  if (message === "idempotencyKey was already used with different content") return "idempotency_key_conflict";
  if (message.startsWith("props may have")) return "too_many_props";
  if (message === "props must be an object") return "invalid_props";
  if (message.startsWith("props key")) return "invalid_prop_key";
  if (message.startsWith("props.") && message.includes("longer than")) return "prop_value_too_long";
  if (message.startsWith("props.")) return "invalid_prop_value";
  if (message.startsWith("expectedInterval") || message.startsWith("grace")) return "invalid_monitoring_schedule";
  if (message.startsWith("event \"") && message.includes("is already a")) return "event_type_conflict";
  if (message.startsWith("event name \"") && message.includes("would exceed the bucket limit")) return "event_name_limit";
  if (message.startsWith("event \"") && message.includes("uses histogram")) return "timing_metadata_conflict";
  if (message.startsWith("timing histograms support only")) return "unsupported_timing_histogram";
  return "invalid_event";
}

/**
 * `ips` holds each event's `ip`, or null. An IP address is only hashed for unique visitor counts
 * and is never stored, so it is kept apart from the events.
 */
export type BatchResult = { ok: true; events: NormalizedEvent[]; ips: (string | null)[] } | { ok: false; errors: ValidationError[] };

/** How the batch arrived: `browser` when the request's own IP address can stand in for a missing `ip`. */
export interface BatchOptions extends WebNormalizeOptions {
  browser?: boolean;
}

const FIELDS = new Set(["name", "type", "histogram", "unit", "ts", "ok", "reason", "value", "distinctId", "props", "ip", "expectedInterval", "expectedIntervalMs", "grace", "graceMs", "web", "exp", "idempotencyKey"]);

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6_RE = /^[0-9a-f:.]{2,45}$/;

/** The address in canonical-enough form (lowercase), or null when it is not an IPv4 or IPv6 address. */
export function parseIp(raw: string): string | null {
  const ip = raw.trim().toLowerCase();
  if (IPV4_RE.test(ip)) return ip;
  if (!IPV6_RE.test(ip) || !ip.includes(":") || (ip.match(/::/g)?.length ?? 0) > 1) return null;
  const groups = ip.split(":");
  if (groups.length < 3 || groups.length > 8) return null;
  const last = groups[groups.length - 1]!;
  if (last.includes(".") && !IPV4_RE.test(last)) return null;
  return groups.every((g, i) => g === "" || /^[0-9a-f]{1,4}$/.test(g) || (i === groups.length - 1 && IPV4_RE.test(g))) ? ip : null;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Accepts one event, an array of events, or `{ "events": [...] }`. */
export function parseBatch(body: unknown, now: number, mode: BatchMode = "live", options: BatchOptions = {}): BatchResult {
  let list: unknown[];
  if (Array.isArray(body)) list = body;
  else if (isObject(body) && Array.isArray(body.events)) list = body.events;
  else if (isObject(body) && "name" in body) list = [body];
  else return fail('Send an event, an array of events, or {"events": [...]}');

  if (list.length === 0) return fail("The batch is empty");
  if (list.length > LIMITS.maxBatch) return fail(`At most ${LIMITS.maxBatch} events per request`);

  const events: NormalizedEvent[] = [];
  const ips: (string | null)[] = [];
  const errors: ValidationError[] = [];
  const kinds = new Map<string, EventType>();
  list.forEach((raw, index) => {
    const result = normalizeEvent(raw, now, mode, options);
    if (typeof result === "string") return errors.push({ index, message: result });
    const { ip, ...fields } = result;
    const event = attachInternal(fields, result);
    if (event.name === PAGE_VIEW && ip === undefined && !options.browser) {
      return errors.push({ index, message: "$pv needs ip, the visitor's IP address; from a browser it is taken from the request" });
    }
    const kind: EventType = event.type ?? "counter";
    const existing = kinds.get(event.name);
    if (existing !== undefined && existing !== kind) {
      return errors.push({
        index,
        message: `event "${event.name}" is already a ${existing} in this batch; send ${kind} events with another name`,
      });
    }
    kinds.set(event.name, kind);
    events.push(event);
    ips.push(options.browser ? null : (ip ?? null));
  });
  return errors.length ? { ok: false, errors: errors.slice(0, 20) } : { ok: true, events, ips };
}

function fail(message: string): BatchResult {
  return { ok: false, errors: [{ index: -1, message }] };
}

/** Returns the event, with its `ip` when it has one, or a message saying what is wrong with it. */
export function normalizeEvent(
  raw: unknown,
  now: number,
  mode: BatchMode = "live",
  options: BatchOptions = {},
): (NormalizedEvent & { ip?: string }) | string {
  if (!isObject(raw)) return "An event must be an object";
  for (const key of Object.keys(raw)) {
    if (!FIELDS.has(key)) return `Unknown field "${key}"`;
  }

  const { name, type, histogram, unit, ts, ok, reason, value, distinctId, props, ip, web, exp, idempotencyKey } = raw;
  const expectedIntervalMs = durationField(raw, "expectedInterval", "expectedIntervalMs");
  if (typeof expectedIntervalMs === "string") return expectedIntervalMs;
  const graceMs = durationField(raw, "grace", "graceMs");
  if (typeof graceMs === "string") return graceMs;
  if (expectedIntervalMs !== undefined && expectedIntervalMs <= 0) return "expectedInterval must be longer than zero";
  if (graceMs !== undefined && expectedIntervalMs === undefined) return "grace needs expectedInterval";
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    return "name must be 1-100 characters: letters, digits and _ . : / -, starting with a letter or digit, or $pv or $exp";
  }
  // A browser request's own address is authoritative: an event's ip must not override it.
  let cleanIp: string | null = null;
  if (!options.browser && ip !== undefined && ip !== null) {
    cleanIp = typeof ip === "string" ? parseIp(ip) : null;
    if (cleanIp === null) return "ip must be an IPv4 or IPv6 address";
  }

  let time = now;
  let tsDefaulted = false;
  if (mode === "import" && (ts === undefined || ts === null)) return "ts is required when importing";
  if (ts !== undefined && ts !== null) {
    if (typeof ts === "number") time = ts;
    else if (typeof ts === "string") time = Date.parse(ts);
    else return "ts must be milliseconds since the epoch or an ISO 8601 string";
    if (!Number.isFinite(time)) return "ts is not a valid time";
    if (mode === "live" && time < now - LIMITS.maxPastMs) {
      return "ts is more than 7 days in the past; send older events to POST /v1/buckets/:bucket/import";
    }
    if (time < now - LIMITS.maxImportPastMs) return "ts is more than 3650 days in the past";
    if (time > now + LIMITS.maxFutureMs) return "ts is in the future";
    time = Math.floor(time);
  } else {
    tsDefaulted = true;
  }

  let key: string | null = null;
  if (idempotencyKey !== undefined && idempotencyKey !== null) {
    if (
      typeof idempotencyKey !== "string" ||
      idempotencyKey.length === 0 ||
      idempotencyKey.length > LIMITS.maxIdempotencyKeyLength
    ) {
      return `idempotencyKey must be a string of 1-${LIMITS.maxIdempotencyKeyLength} characters`;
    }
    key = idempotencyKey;
  }

  if (ok !== undefined && ok !== null && typeof ok !== "boolean") return "ok must be true or false";
  if (reason !== undefined && reason !== null) {
    if (typeof reason !== "string" || reason.length === 0 || reason.length > LIMITS.maxReasonLength) {
      return `reason must be a string of 1-${LIMITS.maxReasonLength} characters`;
    }
  }
  if (value !== undefined && value !== null) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "value must be a finite number";
    if (Math.abs(value) > LIMITS.maxValue) return `value must be between -${LIMITS.maxValue} and ${LIMITS.maxValue}`;
  }
  if (type !== undefined && type !== null && type !== "counter" && type !== "gauge" && type !== "timing") {
    return 'type must be "counter", "gauge" or "timing"';
  }
  // Imports keep historical explicit counters, including negative increments, so restoring old data
  // neither fails nor rewrites totals. Live ingest and the SDK require nonnegative increments.
  if (mode === "live" && type === "counter" && typeof value === "number" && value < 0) {
    return 'value must be nonnegative when type is "counter"; use a gauge for a number that goes up and down';
  }
  if (type === "gauge" && typeof value !== "number") return "a gauge needs a value";
  if (type === "timing") {
    if (typeof value !== "number") return "a timing needs a value in milliseconds";
    if (!Number.isFinite(value) || value < 0) return "a timing value must be a finite nonnegative number of milliseconds";
    if (unit !== undefined && unit !== null && unit !== "ms") return 'unit must be "ms"';
    if (histogram !== undefined && histogram !== null && histogram !== "v1") return 'histogram must be "v1"';
  } else {
    if (unit !== undefined && unit !== null) return "unit is only for timing events";
    if (histogram !== undefined && histogram !== null) return "histogram is only for timing events";
  }
  if ((type === "gauge" || type === "timing") && name === PAGE_VIEW) return "$pv is a counter";
  const hasWeb = web !== undefined && web !== null;
  if (hasWeb && name !== PAGE_VIEW && (type === "gauge" || type === "timing" || expectedIntervalMs !== undefined)) {
    return "web is only allowed on ordinary events and $pv";
  }
  if (hasWeb && name !== PAGE_VIEW && isObject(web) && web.engagementToken !== undefined && web.engagementToken !== null) {
    return "web.engagementToken is only allowed on $pv";
  }
  let cleanWeb: WebContext | null = null;
  if (name === PAGE_VIEW || hasWeb) {
    const normalized = normalizeWeb(web, options);
    if (typeof normalized === "string") return normalized;
    cleanWeb = normalized;
  }
  if (distinctId !== undefined && distinctId !== null) {
    if (typeof distinctId !== "string" || distinctId.length === 0 || distinctId.length > LIMITS.maxDistinctIdLength) {
      return `distinctId must be a string of 1-${LIMITS.maxDistinctIdLength} characters`;
    }
  }

  let cleanExp: Record<string, string> | null = null;
  if (exp !== undefined && exp !== null) {
    if (!isObject(exp)) return "exp must be an object of experiment keys to variant keys";
    const entries = Object.entries(exp);
    if (entries.length > MAX_EXPERIMENTS_PER_EVENT) return `exp may name at most ${MAX_EXPERIMENTS_PER_EVENT} experiments`;
    if (entries.length && mode === "import") return "exp is not accepted when importing: experiments only count live events";
    if (entries.length && (type === "gauge" || type === "timing" || expectedIntervalMs !== undefined)) {
      return "exp is only allowed on ordinary events, $pv and $exp";
    }
    if (entries.length) {
      cleanExp = {};
      for (const [key, v] of entries) {
        if (!EXP_KEY_RE.test(key)) return `exp key "${key}" must be 1-50 letters, digits, _ or -, starting with a letter or digit`;
        if (typeof v !== "string" || !EXP_KEY_RE.test(v)) return `exp.${key} must be a variant key of 1-50 letters, digits, _ or -`;
        Object.defineProperty(cleanExp, key, { value: v, writable: true, enumerable: true, configurable: true });
      }
    }
  }
  if (name === EXPOSURE_EVENT) {
    if (cleanExp === null || Object.keys(cleanExp).length !== 1) return "$exp needs exp with exactly one experiment";
    if (type !== undefined && type !== null) return "$exp is a counter";
    if (value !== undefined && value !== null) return "$exp takes no value";
  }

  let cleanProps: Record<string, PropValue> | null = null;
  if (props !== undefined && props !== null) {
    if (!isObject(props)) return "props must be an object";
    const entries = Object.entries(props);
    if (entries.length > LIMITS.maxProps) return `props may have at most ${LIMITS.maxProps} keys`;
    if (entries.length > 0) {
      cleanProps = {};
      for (const [key, v] of entries) {
        if (!PROP_KEY_RE.test(key)) return `props key "${key}" must be 1-50 letters, digits, _ or -`;
        if (typeof v === "string") {
          if (v.length > LIMITS.maxPropStringLength) return `props.${key} is longer than ${LIMITS.maxPropStringLength} characters`;
        } else if (typeof v === "number") {
          if (!Number.isFinite(v)) return `props.${key} must be a finite number`;
        } else if (typeof v !== "boolean" && v !== null) {
          return `props.${key} must be a string, number, boolean or null`;
        }
        // `__proto__` is a valid analytics property key but a plain assignment would mutate the object.
        Object.defineProperty(cleanProps, key, { value: v as PropValue, writable: true, enumerable: true, configurable: true });
      }
    }
  }

  const event = {
    name,
    ...(type === "gauge" || type === "counter" ? { type } : type === "timing" ? { type: "timing" as const, histogram: "v1" as const, unit: "ms" as const } : {}),
    ts: time,
    ok: typeof ok === "boolean" ? ok : null,
    reason: typeof reason === "string" ? reason : null,
    value: typeof value === "number" ? value : null,
    distinctId: typeof distinctId === "string" ? distinctId : null,
    props: cleanProps,
    ...(expectedIntervalMs !== undefined ? { expectedIntervalMs, graceMs: graceMs ?? 0 } : {}),
    ...(cleanWeb !== null ? { web: cleanWeb } : {}),
    ...(cleanExp !== null ? { exp: cleanExp } : {}),
    ...(cleanIp !== null ? { ip: cleanIp } : {}),
    ...(key !== null ? { idempotencyKey: key } : {}),
  } as NormalizedEvent & { ip?: string };
  return attachInternal(event, {
    serverTs: key !== null && tsDefaulted,
    idempotencyIp: key !== null && cleanIp !== null ? cleanIp : undefined,
    serverWebFields: key !== null && options.browser && cleanWeb !== null ? SERVER_WEB_FIELDS : undefined,
  });
}

/** Copies non-enumerable idempotency metadata onto an event (spreads and RPC clone drop it). */
function attachInternal<T extends NormalizedEvent>(
  event: T,
  meta: { serverTs?: boolean; idempotencyIp?: string; serverWebFields?: readonly ServerWebField[] },
): T {
  if (meta.serverTs) {
    Object.defineProperty(event, "serverTs", { value: true, enumerable: false, configurable: true });
  }
  if (meta.idempotencyIp !== undefined) {
    Object.defineProperty(event, "idempotencyIp", { value: meta.idempotencyIp, enumerable: false, configurable: true });
  }
  if (meta.serverWebFields !== undefined) {
    Object.defineProperty(event, "serverWebFields", { value: meta.serverWebFields, enumerable: false, configurable: true });
  }
  return event;
}

/**
 * Canonical content of a normalized event for idempotency comparisons. Property key order,
 * omitted-versus-null fields and explicit time formats normalize away; the server-assigned `ts`
 * of an event that named no time is ignored, and so are `$pv` dimensions a browser request derived
 * from the request itself. The key itself is identity, not content.
 */
export function eventFingerprint(event: NormalizedEvent): string {
  return fingerprint(event, false);
}

/** The canonical content before request-derived web dimensions were left out. */
function legacyEventFingerprint(event: NormalizedEvent): string {
  return fingerprint(event, true);
}

function fingerprint(event: NormalizedEvent, includeServerWeb: boolean): string {
  const props =
    event.props === null
      ? null
      : Object.fromEntries(Object.keys(event.props).sort().map((key) => [key, event.props![key]]));
  let web: Partial<WebContext> | undefined = event.web;
  if (!includeServerWeb && web && event.serverWebFields?.length) {
    web = { ...web };
    for (const field of event.serverWebFields) delete web[field];
  }
  if (web) {
    // Left out so that a retry still matches a copy accepted before these fields existed.
    web = { ...web };
    delete web.browserVersion;
    delete web.osVersion;
    if (web.city === null || event.serverWebFields?.length) delete web.city;
  }
  return JSON.stringify([
    event.name,
    event.type ?? null,
    event.serverTs ? null : event.ts,
    event.ok,
    event.reason,
    event.value,
    event.distinctId,
    props,
    event.idempotencyIp ?? null,
    ...(event.expectedIntervalMs !== undefined ? [event.expectedIntervalMs, event.graceMs] : []),
    ...(web ? [web] : []),
    // Appended only when present, so fingerprints of events without experiments are unchanged.
    ...(event.exp ? [{ exp: Object.fromEntries(Object.keys(event.exp).sort().map((key) => [key, event.exp![key]])) }] : []),
  ]);
}

/** The current fingerprint, plus the pre-change one when request-derived web fields make it differ. */
export interface EventFingerprintSet {
  current: string;
  legacy?: string;
}

/** Fingerprints for one normalized event, in canonical form inside the object storage boundary. */
export function eventFingerprintSet(event: NormalizedEvent): EventFingerprintSet {
  const current = eventFingerprint(event);
  if (!event.serverWebFields?.length) return { current };
  const legacy = legacyEventFingerprint(event);
  return legacy === current ? { current } : { current, legacy };
}

/** Digest fingerprints for a whole batch, preserving metadata that RPC arguments would otherwise drop. */
export async function eventFingerprints(events: NormalizedEvent[]): Promise<(EventFingerprintSet | null)[]> {
  // Never persist the canonical input, which can contain an IP or arbitrary props.
  return Promise.all(events.map(async (event) => {
    if (event.idempotencyKey === undefined) return null;
    const both = eventFingerprintSet(event);
    const [current, legacy] = await Promise.all([
      sha256Hex(both.current),
      both.legacy === undefined ? Promise.resolve(undefined) : sha256Hex(both.legacy),
    ]);
    return legacy === undefined ? { current } : { current, legacy };
  }));
}
