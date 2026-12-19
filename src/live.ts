/**
 * Live updates: the dashboard opens a WebSocket to each bucket it shows, and the bucket's Durable
 * Object pushes what it has just stored, added up per event name and 5-minute slot.
 *
 * Browsers cannot set headers on a WebSocket, and the admin token must not go into a URL, so the
 * page first trades the token for a ticket: a signed, short-lived pass for a list of buckets.
 * Tickets are signed with the admin token, so changing the token voids every ticket not yet used.
 */
import { HISTOGRAM_UNIT, HISTOGRAM_VERSION, binOf, timingStats, type TimingStats } from "./histogram";
import { inspectAcceptedEvent, type InspectedEvent, type RejectionDiagnostic } from "./inspection";
import { safeEqual } from "./keys";
import { SLOT } from "./store";
import { totalIncrement, type NormalizedEvent } from "./validate";

export const TICKET_TTL_MS = 60_000;
/** Open live sockets one bucket accepts. */
export const MAX_LIVE_SOCKETS = 50;
/**
 * Of those, how many share links may hold, so a link passed around widely cannot lock the owner's
 * own dashboard out.
 */
export const MAX_SHARED_LIVE_SOCKETS = 30;
/**
 * A share link's socket is closed after this long and the page asks for a new ticket, so a revoked
 * link, or one whose live view was turned off, stops receiving events within this time.
 */
export const SHARED_SOCKET_MS = 10 * 60_000;
/** How long a bucket gathers new events before pushing them. */
export const LIVE_FLUSH_MS = 1000;
/** Detailed accepted events one push may carry for manager-only inspectors. */
export const MAX_LIVE_EVENTS = 100;
/** Rejected-entry diagnostics one push may carry. */
export const MAX_LIVE_REJECTIONS = 100;

const TICKET_RE = /^olt_([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/;

/** `shared` marks a ticket a share link asked for; its sockets count against MAX_SHARED_LIVE_SOCKETS. */
export async function signTicket(secret: string, buckets: string[], now: number, shared = false, inspect = false): Promise<{ ticket: string; expiresAt: number }> {
  const expiresAt = now + TICKET_TTL_MS;
  const payload = base64url(JSON.stringify(shared ? { b: buckets, e: expiresAt, s: 1 } : { b: buckets, e: expiresAt, ...(inspect ? { i: 1 } : {}) }));
  return { ticket: `olt_${payload}.${await hmacHex(secret, payload)}`, expiresAt };
}

/** The buckets a ticket opens, or null when it is malformed, forged or expired. */
export async function verifyTicket(secret: string, ticket: string, now: number): Promise<string[] | null> {
  return (await readTicket(secret, ticket, now))?.buckets ?? null;
}

/** The buckets a ticket opens and whether a share link asked for it; null when it is malformed, forged or expired. */
export async function readTicket(secret: string, ticket: string, now: number): Promise<{ buckets: string[]; shared: boolean; inspect?: boolean } | null> {
  const m = TICKET_RE.exec(ticket);
  if (!m) return null;
  const expected = await hmacHex(secret, m[1]!);
  if (!safeEqual(expected, m[2]!)) return null;
  try {
    const body = JSON.parse(fromBase64url(m[1]!)) as { b?: unknown; e?: unknown; s?: unknown; i?: unknown };
    if (typeof body.e !== "number" || body.e < now) return null;
    if (!Array.isArray(body.b) || !body.b.every((x) => typeof x === "string")) return null;
    return { buckets: body.b as string[], shared: body.s === 1, ...(body.s !== 1 && body.i === 1 ? { inspect: true } : {}) };
  } catch {
    return null;
  }
}

/** What one push carries for one event name in one 5-minute slot. */
export interface LiveItem {
  name: string;
  /** Start of the 5-minute slot, ms since the epoch. */
  slot: number;
  /** Explicit counter increments added up; otherwise one per event or gauge report. */
  total: number;
  /** Accepted event entries added up; never weighted by an explicit counter's amount. */
  submissionCount: number;
  ok: number;
  fail: number;
  valueSum: number;
  valueCount: number;
  /** Latest event time in this slot, ms since the epoch. */
  last: number;
  /** Present when an event in this push was reported as a gauge or timing. */
  type?: "gauge" | "timing";
  /** The latest `value` in this slot and when it was reported; null when no event carried one. */
  lastValue: number | null;
  lastValueTs: number | null;
  /** Present when this push included timing samples: their distribution for this slot. */
  timing?: TimingStats;
}

/** One detailed accepted event for a manager-only inspector: validated, and without IPs, keys or visitor hashes. */
export type LiveEvent = InspectedEvent;
/** One rejected entry diagnostic in a live push. */
export type LiveRejection = RejectionDiagnostic;

export interface LivePush {
  items: LiveItem[];
  events: LiveEvent[];
  rejections: LiveRejection[];
  /** Details dropped by the per-push caps, so an inspector can say they are incomplete. */
  droppedEvents: number;
  droppedRejections: number;
}

/**
 * Adds events up per name and slot until they are taken, and keeps a bounded number of detailed
 * rows beside them. The detailed rows are what the Live Inspector shows; they stay in memory only
 * until the next one-second flush and are capped even when a burst is larger than a batch.
 */
export class LiveBuffer {
  private items = new Map<string, LiveItem>();
  private events: LiveEvent[] = [];
  private rejections: LiveRejection[] = [];
  private droppedEvents = 0;
  private droppedRejections = 0;

  add(events: NormalizedEvent[], receivedAt: number = Date.now(), rawIds: (number | null)[] = []): void {
    events.forEach((e, index) => {
      const slot = Math.floor(e.ts / SLOT) * SLOT;
      const k = `${e.name}\u0000${slot}`;
      let it = this.items.get(k);
      if (!it) {
        it = { name: e.name, slot, total: 0, submissionCount: 0, ok: 0, fail: 0, valueSum: 0, valueCount: 0, last: e.ts, lastValue: null, lastValueTs: null };
        this.items.set(k, it);
      }
      it.total += totalIncrement(e);
      it.submissionCount += 1;
      if (e.ok === true) it.ok++;
      else if (e.ok === false) it.fail++;
      if (e.value !== null) {
        it.valueSum += e.value;
        it.valueCount++;
        if (it.lastValueTs === null || e.ts >= it.lastValueTs) {
          it.lastValue = e.value;
          it.lastValueTs = e.ts;
        }
      }
      if (e.type === "timing") {
        it.type = "timing";
        const bins = { ...(it.timing?.bins ?? {}) };
        if (e.value !== null) {
          const bin = String(binOf(e.value));
          bins[bin] = (bins[bin] ?? 0) + 1;
        }
        it.timing = timingStats(it.valueCount, it.valueSum, bins, {
          unit: e.unit ?? HISTOGRAM_UNIT,
          histogram: e.histogram ?? HISTOGRAM_VERSION,
        });
      }
      if (e.type === "gauge") it.type = "gauge";
      if (e.ts > it.last) it.last = e.ts;
    });
    this.addDetails(events, receivedAt, rawIds);
  }

  /** Keeps detailed rows without adding aggregate items, for imports whose backfill is not a live count update. */
  addDetails(events: NormalizedEvent[], receivedAt: number = Date.now(), rawIds: (number | null)[] = []): void {
    events.forEach((e, index) => {
      if (this.events.length < MAX_LIVE_EVENTS) this.events.push(inspectAcceptedEvent(e, receivedAt, rawIds[index] ?? null));
      else this.droppedEvents++;
    });
  }

  addRejections(entries: LiveRejection[]): void {
    for (const entry of entries) {
      if (this.rejections.length < MAX_LIVE_REJECTIONS) this.rejections.push(entry);
      else this.droppedRejections++;
    }
  }

  get size(): number {
    return this.items.size;
  }

  discard(name: string): void {
    for (const [key, item] of this.items) if (item.name === name) this.items.delete(key);
    this.events = this.events.filter((e) => e.name !== name);
  }

  take(): LivePush {
    const out = {
      items: [...this.items.values()],
      events: this.events,
      rejections: this.rejections,
      droppedEvents: this.droppedEvents,
      droppedRejections: this.droppedRejections,
    };
    this.items.clear();
    this.events = [];
    this.rejections = [];
    this.droppedEvents = 0;
    this.droppedRejections = 0;
    return out;
  }
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`live-ticket:${data}`)));
  let out = "";
  for (const b of sig) out += b.toString(16).padStart(2, "0");
  return out;
}

function base64url(s: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(s: string): string {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
