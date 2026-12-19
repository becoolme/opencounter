import { HISTOGRAM_BOUNDARIES, binOf } from "./histogram";
import { SLOT, type StoredEvent } from "./store";
import { totalIncrement, type EventType, type NormalizedEvent, type PropValue, type WebContext } from "./validate";

/** Rejected-entry diagnostics are kept in memory only, for a short time. */
export const DIAGNOSTICS_TTL_MS = 15 * 60_000;
/** Total rejected entries one bucket remembers. */
export const DIAGNOSTICS_MAX_ENTRIES = 100;
/** Entries of one batch that are remembered; validation reports at most this many already. */
export const DIAGNOSTICS_MAX_BATCH_ENTRIES = 20;
/** Batches whose entries count against the total. Older batches are forgotten first. */
const DIAGNOSTICS_MAX_BATCHES = 25;

/** Rejection diagnostics use small snake_case classifications, never text copied from a request. */
export const SAFE_REJECTION_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** The safe classification of a rejected entry or batch. Never built from user input. */
export interface RejectionInput {
  index: number;
  code: string;
}

export interface RejectionDiagnostic extends RejectionInput {
  id: string;
  /** A short-lived in-memory batch number, unique only since this object started. */
  batch: string;
  receivedAt: number;
}

/**
 * A bounded in-memory ring of rejected entries. It deliberately stores no request body, event
 * payload, credential or network address: only a batch index and a safe validation code. When the
 * Durable Object restarts, the ring and its batch numbering start over. Deduplicated retries are
 * remembered here too: they are valid input, but contribute nothing because an earlier copy was
 * already stored.
 */
export class RejectionDiagnostics {
  private batches: { at: number; entries: RejectionDiagnostic[] }[] = [];
  private nextBatch = 1;

  constructor(private readonly startedAt: number = Date.now()) {}

  record(inputs: RejectionInput[], receivedAt: number = Date.now()): RejectionDiagnostic[] {
    this.prune(receivedAt);
    if (!inputs.length) return [];
    const batch = `b${this.nextBatch++}`;
    const entries = inputs.slice(0, DIAGNOSTICS_MAX_BATCH_ENTRIES).map((input, position) => ({
      id: `${batch}.${position}`,
      batch,
      index: Number.isInteger(input.index) && input.index >= -1 ? input.index : -1,
      code: SAFE_REJECTION_CODE_RE.test(input.code) ? input.code : "invalid_event",
      receivedAt,
    }));
    this.batches.unshift({ at: receivedAt, entries });
    this.batches = this.batches.slice(0, DIAGNOSTICS_MAX_BATCHES);
    let total = this.batches.reduce((n, b) => n + b.entries.length, 0);
    for (let i = this.batches.length - 1; total > DIAGNOSTICS_MAX_ENTRIES && i >= 0; i--) {
      const b = this.batches[i]!;
      const drop = Math.min(b.entries.length, total - DIAGNOSTICS_MAX_ENTRIES);
      b.entries = b.entries.slice(0, b.entries.length - drop);
      total -= drop;
      if (!b.entries.length) this.batches.splice(i, 1);
    }
    return entries;
  }

  /** Newest batches first, and entries in each batch in batch order. */
  list(now: number = Date.now(), limit = DIAGNOSTICS_MAX_ENTRIES): RejectionDiagnostic[] {
    this.prune(now);
    return this.batches.flatMap((b) => b.entries).slice(0, Math.max(0, limit));
  }

  /** The earliest time diagnostics can cover: object start or the end of the expiry window. */
  availableSince(now: number = Date.now()): number {
    return Math.max(this.startedAt, now - DIAGNOSTICS_TTL_MS);
  }

  private prune(now: number): void {
    const before = now - DIAGNOSTICS_TTL_MS;
    this.batches = this.batches.filter((b) => b.at >= before);
  }
}

export type InspectionStatus = "ok" | "fail" | "none";

export interface EventContribution {
  /**
   * The amount added to `total`: the increment of an explicit counter (its value, defaulting to
   * 1), or 1 for any other accepted event. This is not the aggregate now shown for the metric.
   */
  total: number;
  ok: 0 | 1;
  fail: 0 | 1;
  /** The amount added to `valueSum`; zero when the event carried no value. */
  valueSum: number;
  valueCount: 0 | 1;
  /** Gauges report a reading for which the latest one wins; it is not added to other readings. */
  gaugeReading: number | null;
  /** A timing sample's histogram bin and its inclusive lower edge in milliseconds. */
  timing: { bin: number; edge: number } | null;
  /** Start of the finest stored aggregate slot this event contributes to, ms since the epoch. */
  slot: number;
}

export interface InspectionPayload {
  ok: boolean | null;
  reason: string | null;
  value: number | null;
  distinctId: string | null;
  props: Record<string, PropValue> | null;
  /** Normalized `$pv` dimensions. Raw URLs, referrers, user agents and IPs are never present. */
  web: WebContext | null;
}

export interface InspectedEvent {
  /** The raw event id when raw retention kept it; null for a live-only row. */
  id: number | null;
  eventAt: number;
  receivedAt: number;
  name: string;
  type: EventType;
  status: InspectionStatus;
  value: number | null;
  contribution: EventContribution;
  payload: InspectionPayload;
}

const SENSITIVE_PROP_WORDS = new Set(["apikey", "key", "token", "secret", "password", "passwd", "authorization", "cookie", "session", "credential"]);

/** Whether a property name looks like a credential, including camelCase and separator forms. */
export function sensitivePropKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .split(/[-_]+/)
    .filter(Boolean);
  return words.some((word) => SENSITIVE_PROP_WORDS.has(word));
}

/** Copies validated props, redacting values whose key names look like credentials. */
export function sanitizedProps(props: Record<string, PropValue> | null): Record<string, PropValue> | null {
  if (!props) return null;
  return Object.fromEntries(Object.entries(props).map(([key, value]) => [key, sensitivePropKey(key) ? "[redacted]" : value]));
}

function payloadOf(e: Pick<NormalizedEvent, "ok" | "reason" | "value" | "distinctId" | "props"> & { web?: WebContext | null }): InspectionPayload {
  return { ok: e.ok, reason: e.reason, value: e.value, distinctId: e.distinctId, props: sanitizedProps(e.props), web: e.web ?? null };
}

function statusOf(ok: boolean | null): InspectionStatus {
  return ok === true ? "ok" : ok === false ? "fail" : "none";
}

function typeOf(type: EventType | undefined): EventType {
  return type ?? "counter";
}

function contributionOf(e: { ts: number; type?: EventType; ok: boolean | null; value: number | null }, total: number): EventContribution {
  const type = typeOf(e.type);
  const timingBin = type === "timing" && e.value !== null ? binOf(e.value) : null;
  return {
    total,
    ok: e.ok === true ? 1 : 0,
    fail: e.ok === false ? 1 : 0,
    valueSum: e.value ?? 0,
    valueCount: e.value === null ? 0 : 1,
    gaugeReading: type === "gauge" ? e.value : null,
    timing: timingBin === null ? null : { bin: timingBin, edge: HISTOGRAM_BOUNDARIES[timingBin]! },
    slot: Math.floor(e.ts / SLOT) * SLOT,
  };
}

/** The sanitized live-inspector view of a newly accepted, validated event. */
export function inspectAcceptedEvent(e: NormalizedEvent, receivedAt: number, id: number | null): InspectedEvent {
  return {
    id,
    eventAt: e.ts,
    receivedAt,
    name: e.name,
    type: typeOf(e.type),
    status: statusOf(e.ok),
    value: e.value,
    contribution: contributionOf(e, totalIncrement(e)),
    payload: payloadOf(e),
  };
}

/** The sanitized live-inspector view of a raw event read back from storage. */
export function inspectStoredEvent(e: StoredEvent): InspectedEvent {
  const eventAt = Date.parse(e.ts);
  const type = typeOf(e.type);
  return {
    id: e.id,
    eventAt,
    receivedAt: Date.parse(e.receivedAt),
    name: e.name,
    type,
    status: statusOf(e.ok),
    value: e.value,
    contribution: contributionOf({ ts: eventAt, type, ok: e.ok, value: e.value }, e.increment ?? 1),
    payload: payloadOf(e),
  };
}
