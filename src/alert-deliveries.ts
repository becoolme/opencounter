/**
 * Outbound alert notifications. Destinations live beside the bucket, with their secrets encrypted
 * using a deployment secret; API responses carry only redacted targets and sanitized delivery
 * state. Incident transitions are queued durably before any network work starts, so evaluation
 * latency and process restarts do not decide whether a logical notification exists.
 */
import type { AlertDeliveryEvent } from "./alerts";
import { randomHex } from "./keys";
import type { SqlLike, Transaction } from "./store";

export const ALERT_DESTINATION_KINDS = ["webhook", "telegram"] as const;
export type AlertDestinationKind = (typeof ALERT_DESTINATION_KINDS)[number];

export const MAX_ALERT_DESTINATIONS = 20;
export const MAX_ALERT_DELIVERIES = 500;
export const ALERT_DELIVERY_BATCH = 10;
/** Requests open at once per bucket. Workers allow six; one stays free for test sends and other work. */
export const ALERT_DELIVERY_CONCURRENCY = 5;
export const ALERT_DELIVERY_TIMEOUT_MS = 10_000;
/** While an attempt is in flight the alarm looks again after this long, in case it died with the object. */
export const ALERT_DELIVERY_BACKSTOP_MS = 60_000;
/** Test notifications a bucket may send in one window: each is a request to a host the caller chose. */
export const ALERT_TESTS_PER_WINDOW = 10;
export const ALERT_TEST_WINDOW_MS = 60_000;
export const ALERT_DELIVERY_MAX_ATTEMPTS = 8;
const FIRST_RETRY_MS = 30_000;
const MAX_BACKOFF_MS = 2 * 3_600_000;
const MAX_RETRY_AFTER_MS = 24 * 3_600_000;

export type AlertFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface AlertDestination {
  id: string;
  kind: AlertDestinationKind;
  label: string;
  /** Redacted target: the webhook origin, or the end of the Telegram chat id. Never the secret. */
  target: string;
  status: "never_used" | "ok" | "failing";
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  /** A stable sanitized reason code, never a response body, URL, token or thrown message. */
  lastFailure: string | null;
  lastDeliveryId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AlertDeliveryContext {
  bucket: string;
  project: string | null;
  /** Turns the stored relative dashboard path into a clickable link when a public base URL is known. */
  dashboardLink: (path: string) => string;
  fetcher?: AlertFetch;
  /** Test override; production uses ALERT_DELIVERY_TIMEOUT_MS. */
  timeoutMs?: number;
}

export interface AlertDeliveryRow {
  seq: number;
  deliveryId: string;
  eventId: string;
  destinationId: string;
  ruleId: string;
  kind: string;
  incidentId: string | null;
  event: AlertDeliveryEvent;
  status: "pending" | "succeeded" | "failed" | "cancelled";
  attempts: number;
  nextAttemptAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastAttemptAt: number | null;
  responseStatus: number | null;
  error: string | null;
}

export interface DeliveryAttemptOutcome {
  ok: boolean;
  responseStatus: number | null;
  error: string | null;
  retryable: boolean;
  retryAfterMs: number | null;
}

interface DeliveryCounts {
  attempted: number;
  succeeded: number;
  failed: number;
  retried: number;
}

export type DestinationWriteResult = AlertDestination | "full" | "not_configured" | { error: string };
export type DestinationUpdateResult = AlertDestination | "not_configured" | { error: string } | null;

interface DestinationRow {
  id: string;
  kind: string;
  label: string;
  target: string;
  secret_enc: string;
  created_at: number;
  updated_at: number;
  last_success_at: number | null;
  last_failure_at: number | null;
  last_failure: string | null;
  last_delivery_id: string | null;
}

interface QueueRow {
  seq: number;
  delivery_id: string;
  event_id: string;
  destination_id: string;
  rule_id: string;
  kind: string;
  incident_id: string | null;
  event_json: string;
  status: string;
  attempts: number;
  next_attempt_at: number | null;
  created_at: number;
  updated_at: number;
  last_attempt_at: number | null;
  response_status: number | null;
  error: string | null;
}

const DESTINATION_COLUMNS =
  "id, kind, label, target, secret_enc, created_at, updated_at, last_success_at, last_failure_at, last_failure, last_delivery_id";
const QUEUE_COLUMNS =
  "seq, delivery_id, event_id, destination_id, rule_id, kind, incident_id, event_json, status, attempts, next_attempt_at, created_at, updated_at, last_attempt_at, response_status, error";
const DESTINATION_FIELDS = new Set(["kind", "label", "url", "secret", "botToken", "chatId"]);
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);

function iso(t: number): string {
  return new Date(t).toISOString();
}

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(s: string): Uint8Array<ArrayBuffer> {
  let padded = s.replace(/-/g, "+").replace(/_/g, "/");
  while (padded.length % 4) padded += "=";
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function secretKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`opencounter-alert-destination:${secret}`));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptSecret(master: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await secretKey(master), new TextEncoder().encode(plaintext)),
  );
  return `v1.${base64url(iv)}.${base64url(ciphertext)}`;
}

/** The plaintext and the index of the master key that opened it; anything but 0 is a fallback key. */
async function decryptSecret(masters: string[], sealed: string): Promise<{ plaintext: string; key: number } | null> {
  const parts = sealed.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  for (const [key, master] of masters.entries()) {
    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64url(parts[1]!) },
        await secretKey(master),
        fromBase64url(parts[2]!),
      );
      return { plaintext: new TextDecoder().decode(plain), key };
    } catch {
      // Try the previous key: ALERTS_SECRET_KEY can be introduced after secrets were sealed with ADMIN_TOKEN.
    }
  }
  return null;
}

function parseIpv4(host: string): number[] | null {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
  const parts = host.split(".").map((x) => Number(x));
  return parts.every((x) => Number.isInteger(x) && x >= 0 && x <= 255) ? parts : null;
}

function privateIpv4(parts: number[]): boolean {
  const [a, b, c] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function parseIpv6(host: string): number[] | null {
  if (host.includes("%")) return null;
  const v4tail = host.lastIndexOf(":");
  let embeddedV4: number[] | null = null;
  if (v4tail !== -1 && host.slice(v4tail + 1).includes(".")) {
    embeddedV4 = parseIpv4(host.slice(v4tail + 1));
    if (!embeddedV4) return null;
    host = `${host.slice(0, v4tail)}:${((embeddedV4[0]! << 8) | embeddedV4[1]!).toString(16)}:${((embeddedV4[2]! << 8) | embeddedV4[3]!).toString(16)}`;
  }
  const sides = host.split("::");
  if (sides.length > 2) return null;
  const groups = (x: string) => (x ? x.split(":") : []);
  const left = groups(sides[0]!);
  const right = sides.length === 2 ? groups(sides[1]!) : [];
  if (sides.length === 1 && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;
  const missing = 8 - left.length - right.length;
  const all = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (all.length !== 8) return null;
  const out: number[] = [];
  for (const group of all) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    out.push(parseInt(group, 16));
  }
  return out;
}

function privateIpv6(parts: number[]): boolean {
  const [a, b, c, d, e, f, g, h] = parts as [number, number, number, number, number, number, number, number];
  if (parts.every((x) => x === 0)) return true; // unspecified
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && h === 1) return true; // loopback
  if ((a & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((a & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((a & 0xff00) === 0xff00) return true; // multicast
  if (a === 0x2001 && b === 0x0db8) return true; // documentation range
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) {
    return privateIpv4([(g! >> 8) & 0xff, g! & 0xff, (h! >> 8) & 0xff, h! & 0xff]);
  }
  return false;
}

/** Whether a hostname is syntactically private, loopback, local-only, documentation-only or internal. */
export function blockedHostname(hostname: string): boolean {
  let host = hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const v4 = parseIpv4(host);
  if (v4) return privateIpv4(v4);
  if (host.includes(":")) {
    const v6 = parseIpv6(host);
    return v6 === null || privateIpv6(v6);
  }
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan") || host.endsWith(".corp") || host.endsWith(".home.arpa")) return true;
  // Single-label names are intranet names, not public HTTPS endpoints.
  return !host.includes(".");
}

/** Canonical HTTPS URL for a webhook, or why it may not be used. */
export function parseWebhookTarget(raw: unknown): string | { error: string } {
  if (typeof raw !== "string" || raw.length > 2048) return { error: "url must be an HTTPS URL of at most 2048 characters" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: "url must be a valid HTTPS URL" };
  }
  if (url.protocol !== "https:") return { error: "webhook url must use https" };
  if (url.username || url.password) return { error: "webhook url must not contain credentials" };
  if (!url.hostname || blockedHostname(url.hostname)) return { error: "webhook url must not point at a private or internal address" };
  return url.toString();
}

function validWebhookSecret(raw: unknown): string | null {
  return typeof raw === "string" && raw.length >= 8 && raw.length <= 256 && !/[\x00-\x1f\x7f]/.test(raw) ? raw : null;
}

function validBotToken(raw: unknown): string | null {
  return typeof raw === "string" && /^\d{5,}:[A-Za-z0-9_-]{20,100}$/.test(raw) ? raw : null;
}

function validChatId(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 100 || /[\x00-\x20\x7f]/.test(raw)) return null;
  return /^@?[A-Za-z0-9_-]+$/.test(raw) ? raw : null;
}

function redactedTarget(kind: AlertDestinationKind, target: string): string {
  if (kind === "telegram") return target.length <= 4 ? "…" : `…${target.slice(-4)}`;
  try {
    const url = new URL(target);
    return `${url.origin}${url.pathname === "/" && !url.search ? "/" : "/…"}`;
  } catch {
    return "…";
  }
}

function destinationStatus(row: DestinationRow): AlertDestination["status"] {
  if (row.last_failure_at !== null && (row.last_success_at === null || row.last_failure_at > row.last_success_at)) return "failing";
  return row.last_success_at === null ? "never_used" : "ok";
}

function toDestination(row: DestinationRow): AlertDestination {
  const kind: AlertDestinationKind = row.kind === "telegram" ? "telegram" : "webhook";
  return {
    id: row.id,
    kind,
    label: row.label,
    target: redactedTarget(kind, row.target),
    status: destinationStatus(row),
    lastSuccessAt: row.last_success_at === null ? null : iso(Number(row.last_success_at)),
    lastFailureAt: row.last_failure_at === null ? null : iso(Number(row.last_failure_at)),
    lastFailure: row.last_failure,
    lastDeliveryId: row.last_delivery_id,
    createdAt: iso(Number(row.created_at)),
    updatedAt: iso(Number(row.updated_at)),
  };
}

function parseLabel(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim().length >= 1 && raw.trim().length <= 80 ? raw.trim() : null;
}

function parseDestinationCreate(body: Record<string, unknown>):
  | { kind: AlertDestinationKind; label: string; target: string; secret: string }
  | { error: string } {
  for (const key of Object.keys(body)) if (!DESTINATION_FIELDS.has(key)) return { error: `Unknown field "${key}"` };
  const kind = body.kind;
  if (kind !== "webhook" && kind !== "telegram") return { error: 'kind must be "webhook" or "telegram"' };
  const label = parseLabel(body.label);
  if (!label) return { error: "label must be 1 to 80 characters" };
  if (kind === "webhook") {
    if (body.botToken !== undefined || body.chatId !== undefined) return { error: "botToken and chatId are for telegram destinations" };
    const target = parseWebhookTarget(body.url);
    if (typeof target !== "string") return target;
    const secret = validWebhookSecret(body.secret);
    if (!secret) return { error: "secret must be 8 to 256 characters without control characters" };
    return { kind, label, target, secret };
  }
  if (body.url !== undefined || body.secret !== undefined) return { error: "url and secret are for webhook destinations" };
  const secret = validBotToken(body.botToken);
  if (!secret) return { error: "botToken must look like a Telegram bot token" };
  const target = validChatId(body.chatId);
  if (!target) return { error: "chatId must be a Telegram chat id or @channel username" };
  return { kind, label, target, secret };
}

function toQueue(row: QueueRow): AlertDeliveryRow {
  let event: AlertDeliveryEvent;
  try {
    event = JSON.parse(row.event_json) as AlertDeliveryEvent;
  } catch {
    event = {
      eventId: row.event_id,
      timestamp: iso(row.created_at),
      rule: {
        id: "",
        label: "",
        name: "",
        metric: "total",
        condition: "above",
        threshold: null,
        windowMs: 60_000,
        minSamples: 0,
        consecutiveViolations: 1,
        cooldownMs: 0,
        where: {},
        status: "all",
        destinationIds: [],
        paused: false,
      },
      kind: row.kind === "recovered" ? "recovered" : "firing",
      incidentId: row.incident_id,
      observedValue: null,
      threshold: null,
      sampleCount: null,
      windowFrom: null,
      windowTo: null,
      dashboardLink: "/dashboard",
    };
  }
  return {
    seq: Number(row.seq),
    deliveryId: row.delivery_id,
    eventId: row.event_id,
    destinationId: row.destination_id,
    ruleId: row.rule_id,
    kind: row.kind,
    incidentId: row.incident_id,
    event,
    status: TERMINAL_STATUSES.has(row.status) ? (row.status as AlertDeliveryRow["status"]) : "pending",
    attempts: Number(row.attempts),
    nextAttemptAt: row.next_attempt_at === null ? null : Number(row.next_attempt_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastAttemptAt: row.last_attempt_at === null ? null : Number(row.last_attempt_at),
    responseStatus: row.response_status === null ? null : Number(row.response_status),
    error: row.error,
  };
}

/** Exponential retry delay after `attempts` unsuccessful tries. */
export function deliveryBackoffMs(attempts: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

function retryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  let ms: number;
  if (/^\d+$/.test(trimmed)) ms = Number(trimmed) * 1000;
  else {
    const at = Date.parse(trimmed);
    if (!Number.isFinite(at)) return null;
    ms = at - now;
  }
  return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, ms));
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function escapeTelegram(value: unknown): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function displayNumber(value: number | null): string {
  if (value === null) return "—";
  if (!Number.isFinite(value)) return String(value);
  return Math.abs(value) >= 100 ? String(Math.round(value * 100) / 100) : String(Math.round(value * 10000) / 10000);
}

function transitionWire(row: AlertDeliveryRow, context: AlertDeliveryContext): Record<string, unknown> {
  const event = row.event;
  const timestamp = Date.parse(event.timestamp);
  const windowTo = event.windowTo ?? event.timestamp;
  const windowFrom = event.windowFrom ?? iso((Number.isFinite(timestamp) ? timestamp : Date.now()) - event.rule.windowMs);
  const fromMs = Date.parse(windowFrom);
  const toMs = Date.parse(windowTo);
  const windowMs = Number.isFinite(fromMs) && Number.isFinite(toMs) ? Math.max(0, toMs - fromMs) : event.rule.windowMs;
  return {
    type: "opencounter.alert.transition",
    id: row.deliveryId,
    deliveryId: row.deliveryId,
    eventId: event.eventId,
    timestamp: event.timestamp,
    transition: event.kind,
    incidentId: event.incidentId,
    project: context.project,
    bucket: context.bucket,
    rule: event.rule,
    observedValue: event.observedValue,
    threshold: event.threshold,
    sampleCount: event.sampleCount,
    window: { from: windowFrom, to: windowTo, ms: windowMs },
    dashboardLink: context.dashboardLink(event.dashboardLink),
  };
}

function testWire(deliveryId: string, context: AlertDeliveryContext, now: number): Record<string, unknown> {
  return {
    type: "opencounter.alert.test",
    id: deliveryId,
    deliveryId,
    eventId: `alt_${randomHex(8)}`,
    timestamp: iso(now),
    transition: "test",
    incidentId: null,
    project: context.project,
    bucket: context.bucket,
    rule: null,
    observedValue: null,
    threshold: null,
    sampleCount: null,
    window: null,
    dashboardLink: context.dashboardLink(`/dashboard#b/${encodeURIComponent(context.bucket)}/alerts`),
  };
}

function telegramText(wire: Record<string, unknown>): string {
  const transition = wire.transition;
  const title = transition === "recovered" ? "OpenCounter alert recovered" : transition === "test" ? "OpenCounter alert test" : "OpenCounter alert firing";
  const rule = wire.rule as { label?: unknown; name?: unknown; metric?: unknown; condition?: unknown } | null;
  const window = wire.window as { from?: unknown; to?: unknown } | null;
  const lines = [
    `<b>${escapeTelegram(title)}</b>`,
    `Project: ${escapeTelegram(wire.project ?? "unknown")}`,
    `Bucket: ${escapeTelegram(wire.bucket)}`,
  ];
  if (rule) lines.push(`Rule: ${escapeTelegram(rule.label ?? "")} (${escapeTelegram(rule.name ?? "")})`);
  lines.push(`Transition: ${escapeTelegram(transition)}`);
  if (rule) {
    lines.push(`Observed: ${escapeTelegram(displayNumber(wire.observedValue as number | null))}`);
    lines.push(`Threshold: ${escapeTelegram(displayNumber(wire.threshold as number | null))}`);
  }
  if (window?.from && window.to) lines.push(`UTC window: ${escapeTelegram(window.from)} – ${escapeTelegram(window.to)}`);
  if (wire.incidentId) lines.push(`Incident: ${escapeTelegram(wire.incidentId)}`);
  const link = String(wire.dashboardLink ?? "");
  if (/^https?:\/\//.test(link)) lines.push(`<a href="${escapeTelegram(link)}">Open dashboard</a>`);
  else if (link) lines.push(`Dashboard: ${escapeTelegram(link)}`);
  return lines.join("\n");
}

async function fetchWithTimeout(fetcher: AlertFetch, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetcher(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Stores and delivers alert notifications for one bucket. */
export class AlertDeliveryStore {
  /** Destinations with an attempt in flight; each is sent to by one attempt at a time. */
  private readonly inFlight = new Set<string>();
  /** When each destination last had an attempt, as a counter, so a long backlog cannot keep the others waiting. */
  private readonly turns = new Map<string, number>();
  private turn = 0;

  constructor(
    private readonly sql: SqlLike,
    private readonly transaction: Transaction,
    private readonly secretKeys: () => string[],
  ) {}

  private destinationRow(id: string): DestinationRow | null {
    return this.sql.exec<DestinationRow>(`SELECT ${DESTINATION_COLUMNS} FROM alert_destinations WHERE id = ?`, id).toArray()[0] ?? null;
  }

  listDestinations(): AlertDestination[] {
    return this.sql
      .exec<DestinationRow>(`SELECT ${DESTINATION_COLUMNS} FROM alert_destinations ORDER BY created_at, id`)
      .toArray()
      .map(toDestination);
  }

  getDestination(id: string): AlertDestination | null {
    const row = this.destinationRow(id);
    return row ? toDestination(row) : null;
  }

  async createDestination(id: string, body: Record<string, unknown>, now: number): Promise<DestinationWriteResult> {
    const parsed = parseDestinationCreate(body);
    if ("error" in parsed) return parsed;
    const keys = this.secretKeys();
    if (!keys.length) return "not_configured";
    const sealed = await encryptSecret(keys[0]!, parsed.secret);
    // Encryption is asynchronous, so the cap and id checks happen only after it: concurrent
    // management calls can interleave at that await, but not inside this synchronous transaction.
    return this.transaction(() => {
      const count = Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM alert_destinations`).toArray()[0]?.n ?? 0);
      if (count >= MAX_ALERT_DESTINATIONS) return "full" as const;
      if (this.destinationRow(id)) return { error: "An alert destination with this id already exists" };
      this.sql.exec(
        `INSERT INTO alert_destinations (id, kind, label, target, secret_enc, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        parsed.kind,
        parsed.label,
        parsed.target,
        sealed,
        now,
        now,
      );
      return this.getDestination(id)!;
    });
  }

  async updateDestination(id: string, body: Record<string, unknown>, now: number): Promise<DestinationUpdateResult> {
    const row = this.destinationRow(id);
    if (!row) return null;
    for (const key of Object.keys(body)) if (!DESTINATION_FIELDS.has(key)) return { error: `Unknown field "${key}"` };
    const kind: AlertDestinationKind = row.kind === "telegram" ? "telegram" : "webhook";
    if (body.kind !== undefined && body.kind !== kind) return { error: "kind cannot be changed" };

    let suppliedLabel: string | null = null;
    if (body.label !== undefined) {
      suppliedLabel = parseLabel(body.label);
      if (!suppliedLabel) return { error: "label must be 1 to 80 characters" };
    }
    let suppliedTarget: string | null = null;
    let plaintext: string | null = null;
    if (kind === "webhook") {
      if (body.botToken !== undefined || body.chatId !== undefined) return { error: "botToken and chatId are for telegram destinations" };
      if (body.url !== undefined) {
        const parsed = parseWebhookTarget(body.url);
        if (typeof parsed !== "string") return parsed;
        suppliedTarget = parsed;
      }
      if (body.secret !== undefined) {
        plaintext = validWebhookSecret(body.secret);
        if (!plaintext) return { error: "secret must be 8 to 256 characters without control characters" };
      }
    } else {
      if (body.url !== undefined || body.secret !== undefined) return { error: "url and secret are for webhook destinations" };
      if (body.chatId !== undefined) {
        const parsed = validChatId(body.chatId);
        if (!parsed) return { error: "chatId must be a Telegram chat id or @channel username" };
        suppliedTarget = parsed;
      }
      if (body.botToken !== undefined) {
        plaintext = validBotToken(body.botToken);
        if (!plaintext) return { error: "botToken must look like a Telegram bot token" };
      }
    }
    let suppliedSeal: string | null = null;
    if (plaintext !== null) {
      const keys = this.secretKeys();
      if (!keys.length) return "not_configured";
      suppliedSeal = await encryptSecret(keys[0]!, plaintext);
    }
    return this.transaction(() => {
      // Secret encryption can yield. Re-read and merge inside the synchronous transaction so a
      // concurrent partial update or delete is neither overwritten nor turned into a phantom row.
      const current = this.destinationRow(id);
      if (!current) return null;
      this.sql.exec(
        `UPDATE alert_destinations SET label = ?, target = ?, secret_enc = ?, updated_at = ? WHERE id = ?`,
        suppliedLabel ?? current.label,
        suppliedTarget ?? current.target,
        suppliedSeal ?? current.secret_enc,
        now,
        id,
      );
      return this.getDestination(id)!;
    });
  }

  /** Deletes a destination, its queued deliveries and its selection on every rule. */
  deleteDestination(id: string, now = Date.now()): boolean {
    if (!this.destinationRow(id)) return false;
    this.transaction(() => {
      const rules = this.sql.exec<{ id: string; destination_ids: string | null }>(`SELECT id, destination_ids FROM alerts`).toArray();
      for (const rule of rules) {
        let ids: unknown;
        try {
          ids = JSON.parse(rule.destination_ids ?? "[]");
        } catch {
          ids = [];
        }
        if (!Array.isArray(ids) || !ids.includes(id)) continue;
        this.sql.exec(`UPDATE alerts SET destination_ids = ?, updated_at = ? WHERE id = ?`, JSON.stringify(ids.filter((x) => x !== id)), now, rule.id);
      }
      this.sql.exec(`DELETE FROM alert_deliveries WHERE destination_id = ?`, id);
      this.sql.exec(`DELETE FROM alert_destinations WHERE id = ?`, id);
    });
    this.turns.delete(id);
    return true;
  }

  private async plaintext(row: DestinationRow): Promise<string | null> {
    const keys = this.secretKeys();
    const opened = keys.length ? await decryptSecret(keys, row.secret_enc) : null;
    if (opened && opened.key > 0) await this.resealSecrets();
    return opened?.plaintext ?? null;
  }

  /** Seals every secret that only a fallback key opens with the first key, so the fallback can be rotated. */
  private async resealSecrets(): Promise<void> {
    const keys = this.secretKeys();
    if (keys.length < 2) return;
    for (const row of this.sql.exec<{ id: string; secret_enc: string }>(`SELECT id, secret_enc FROM alert_destinations`).toArray()) {
      const opened = await decryptSecret(keys, row.secret_enc);
      if (!opened || opened.key === 0) continue;
      const sealed = await encryptSecret(keys[0]!, opened.plaintext);
      // Only over the value that was read: a secret changed during the awaits must win.
      this.sql.exec(`UPDATE alert_destinations SET secret_enc = ? WHERE id = ? AND secret_enc = ?`, sealed, row.id, row.secret_enc);
    }
  }

  /**
   * Queues firing and recovery transitions selected by their rules. `UNIQUE(event_id, destination_id)`
   * is the exactly-once logical boundary: repeated alarms, restarts and duplicate enqueue calls reuse
   * the existing row and therefore the existing delivery id.
   */
  enqueue(events: AlertDeliveryEvent[], now: number, inTransaction = false): number {
    if (inTransaction) return this.enqueueRows(events, now);
    return this.transaction(() => this.enqueueRows(events, now));
  }

  private enqueueRows(events: AlertDeliveryEvent[], now: number): number {
    let enqueued = 0;
    {
      for (const event of events) {
        if ((event.kind !== "firing" && event.kind !== "recovered") || !event.incidentId) continue;
        if (event.kind === "recovered") {
          this.sql.exec(
            `UPDATE alert_deliveries SET status = 'cancelled', error = 'superseded_by_recovery', next_attempt_at = NULL, updated_at = ?
             WHERE incident_id = ? AND kind = 'firing' AND status = 'pending'`,
            now,
            event.incidentId,
          );
        }
        for (const destinationId of [...new Set(event.rule.destinationIds)]) {
          if (!this.destinationRow(destinationId)) continue;
          const existing = this.sql
            .exec(`SELECT 1 AS x FROM alert_deliveries WHERE event_id = ? AND destination_id = ?`, event.eventId, destinationId)
            .toArray();
          if (existing.length) continue;
          this.sql.exec(
            `INSERT INTO alert_deliveries (delivery_id, event_id, destination_id, rule_id, kind, incident_id, event_json, status, attempts, next_attempt_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
            `adl_${randomHex(8)}`,
            event.eventId,
            destinationId,
            event.rule.id,
            event.kind,
            event.incidentId,
            JSON.stringify(event),
            now,
            now,
            now,
          );
          enqueued++;
        }
      }
      this.pruneQueue();
    }
    return enqueued;
  }

  /** Bounds the queue. Completed rows go first; under extreme pressure old firing retries yield to recoveries. */
  private pruneQueue(): void {
    const excess = () =>
      Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM alert_deliveries`).toArray()[0]?.n ?? 0) - MAX_ALERT_DELIVERIES;
    let n = excess();
    if (n <= 0) return;
    this.sql.exec(
      `DELETE FROM alert_deliveries WHERE seq IN (SELECT seq FROM alert_deliveries WHERE status IN ('succeeded', 'failed', 'cancelled') ORDER BY seq LIMIT ?)`,
      n,
    );
    n = excess();
    if (n <= 0) return;
    this.sql.exec(
      `DELETE FROM alert_deliveries WHERE seq IN (SELECT seq FROM alert_deliveries WHERE status = 'pending' AND kind = 'firing' ORDER BY seq LIMIT ?)`,
      n,
    );
    n = excess();
    if (n <= 0) return;
    this.sql.exec(`DELETE FROM alert_deliveries WHERE seq IN (SELECT seq FROM alert_deliveries ORDER BY seq LIMIT ?)`, n);
  }

  /** Stops deliveries that can never recover because their rule is being deleted. */
  cancelRule(ruleId: string, now: number): void {
    this.sql.exec(
      `UPDATE alert_deliveries SET status = 'cancelled', error = 'rule_deleted', next_attempt_at = NULL, updated_at = ? WHERE rule_id = ? AND status = 'pending'`,
      now,
      ruleId,
    );
  }

  /** When each destination without an attempt in flight is next due. None while every slot is taken. */
  private waiting(): { id: string; at: number }[] {
    if (this.inFlight.size >= ALERT_DELIVERY_CONCURRENCY) return [];
    return this.sql
      .exec<{ id: string; at: number }>(
        `SELECT destination_id AS id, MIN(next_attempt_at) AS at FROM alert_deliveries WHERE status = 'pending' AND next_attempt_at IS NOT NULL
         GROUP BY destination_id ORDER BY at, MIN(seq)`,
      )
      .toArray()
      .map((row) => ({ id: row.id, at: Number(row.at) }))
      .filter((row) => !this.inFlight.has(row.id));
  }

  /** The next delivery that could start, leaving out those waiting for an attempt in flight. */
  nextDeliveryAt(): number | null {
    return this.waiting()[0]?.at ?? null;
  }

  get sending(): boolean {
    return this.inFlight.size > 0;
  }

  /** Takes the next due delivery and its destination's turn, synchronously, so no other attempt can take either. */
  private claim(now: number): AlertDeliveryRow | null {
    const turnOf = (id: string) => this.turns.get(id) ?? 0;
    const next = this.waiting()
      .filter((row) => row.at <= now)
      .sort((a, b) => turnOf(a.id) - turnOf(b.id))[0];
    if (!next) return null;
    const row = this.sql
      .exec<QueueRow>(
        `SELECT ${QUEUE_COLUMNS} FROM alert_deliveries WHERE destination_id = ? AND status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at, seq LIMIT 1`,
        next.id,
        now,
      )
      .toArray()[0]!;
    this.inFlight.add(next.id);
    this.turns.set(next.id, ++this.turn);
    return toQueue(row);
  }

  /** All queue rows, oldest first. Exposed for tests and internal inspection, not as a public API shape. */
  listDeliveries(): AlertDeliveryRow[] {
    return this.sql.exec<QueueRow>(`SELECT ${QUEUE_COLUMNS} FROM alert_deliveries ORDER BY seq`).toArray().map(toQueue);
  }

  private queueRow(deliveryId: string): AlertDeliveryRow | null {
    const row = this.sql.exec<QueueRow>(`SELECT ${QUEUE_COLUMNS} FROM alert_deliveries WHERE delivery_id = ?`, deliveryId).toArray()[0];
    return row ? toQueue(row) : null;
  }

  private noteDestination(destinationId: string, outcome: DeliveryAttemptOutcome, deliveryId: string, now: number): void {
    if (outcome.ok) {
      this.sql.exec(`UPDATE alert_destinations SET last_success_at = ?, last_delivery_id = ?, updated_at = ? WHERE id = ?`, now, deliveryId, now, destinationId);
    } else {
      this.sql.exec(
        `UPDATE alert_destinations SET last_failure_at = ?, last_failure = ?, last_delivery_id = ?, updated_at = ? WHERE id = ?`,
        now,
        outcome.error ?? "delivery_failed",
        deliveryId,
        now,
        destinationId,
      );
    }
  }

  private async send(
    destination: DestinationRow,
    secret: string,
    wire: Record<string, unknown>,
    timeoutMs: number,
    fetcher: AlertFetch,
    stillPending?: () => boolean,
  ): Promise<DeliveryAttemptOutcome> {
    const kind: AlertDestinationKind = destination.kind === "telegram" ? "telegram" : "webhook";
    let url: string;
    let body: string;
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "opencounter-alerts/1" };
    if (kind === "webhook") {
      const target = parseWebhookTarget(destination.target);
      if (typeof target !== "string") return { ok: false, responseStatus: null, error: "blocked_destination", retryable: false, retryAfterMs: null };
      url = target;
      body = JSON.stringify(wire);
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = await hmacHex(secret, `${timestamp}.${body}`);
      headers["x-opencounter-event"] = wire.type === "opencounter.alert.test" ? "alert.test" : "alert.transition";
      headers["x-opencounter-delivery-id"] = String(wire.deliveryId);
      headers["x-opencounter-event-id"] = String(wire.eventId);
      headers["x-opencounter-timestamp"] = String(timestamp);
      headers["x-opencounter-signature"] = `t=${timestamp},v1=${signature}`;
    } else {
      url = `https://api.telegram.org/bot${secret}/sendMessage`;
      body = JSON.stringify({
        chat_id: destination.target,
        text: telegramText(wire),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
    }
    // Secret decryption and webhook signing are asynchronous. A recovery or deletion can commit
    // during those yields; check once more in the same synchronous stretch that starts the request.
    if (stillPending && !stillPending()) return { ok: false, responseStatus: null, error: "cancelled_before_send", retryable: false, retryAfterMs: null };
    let response: Response;
    try {
      response = await fetchWithTimeout(fetcher, url, { method: "POST", headers, body, redirect: "manual" }, timeoutMs);
    } catch (err) {
      const timeout = typeof err === "object" && err !== null && "name" in err && /(abort|timeout)/i.test(String((err as { name?: unknown }).name));
      return {
        ok: false,
        responseStatus: null,
        error: timeout ? "timeout" : "network_error",
        retryable: true,
        retryAfterMs: null,
      };
    }
    const status = response.status;
    try {
      await response.body?.cancel();
    } catch {
      // The body is never read; cancellation failure has no bearing on delivery.
    }
    if (status >= 200 && status < 300) return { ok: true, responseStatus: status, error: null, retryable: false, retryAfterMs: null };
    if ((response as { type: string }).type === "opaqueredirect" || (status >= 300 && status < 400)) return { ok: false, responseStatus: status, error: "redirect_blocked", retryable: false, retryAfterMs: null };
    if (status === 401 || status === 403) return { ok: false, responseStatus: status, error: "invalid_credentials", retryable: false, retryAfterMs: null };
    if (status === 429 || status === 408 || status >= 500) {
      return {
        ok: false,
        responseStatus: status,
        error: `http_${status}`,
        retryable: true,
        retryAfterMs: retryAfterMs(response.headers.get("retry-after"), Date.now()),
      };
    }
    return { ok: false, responseStatus: status, error: `http_${status}`, retryable: false, retryAfterMs: null };
  }

  /** Sends a synthetic manager-initiated test at once, without putting it in the incident retry queue. */
  async testDestination(
    id: string,
    context: AlertDeliveryContext,
    now: number,
  ): Promise<({ deliveryId: string } & DeliveryAttemptOutcome) | null> {
    // Always the whole bucket, so one test is enough to finish moving to a new ALERTS_SECRET_KEY.
    await this.resealSecrets();
    const destination = this.destinationRow(id);
    if (!destination) return null;
    const secret = await this.plaintext(destination);
    const deliveryId = `adt_${randomHex(8)}`;
    const outcome = secret === null
      ? { ok: false, responseStatus: null, error: "secret_unavailable", retryable: true, retryAfterMs: null }
      : await this.send(
          destination,
          secret,
          testWire(deliveryId, context, now),
          context.timeoutMs ?? ALERT_DELIVERY_TIMEOUT_MS,
          context.fetcher ?? ((url, init) => fetch(url, init)),
        );
    this.noteDestination(id, outcome, deliveryId, Date.now());
    return { deliveryId, ...outcome };
  }

  /**
   * Starts up to `limit` due queued deliveries, several destinations at once and one attempt at a
   * time per destination, oldest due first. Calls may overlap: the slots and turns are shared. The
   * first deliveries are claimed before this returns its promise. `moved` runs whenever a slot has
   * been handed on or given up, when the caller may want to look at `nextDeliveryAt` again.
   */
  async processDue(
    now: number,
    limit: number,
    context: AlertDeliveryContext | (() => Promise<AlertDeliveryContext>),
    moved?: () => Promise<void>,
  ): Promise<DeliveryCounts> {
    const out = { attempted: 0, succeeded: 0, failed: 0, retried: 0 };
    let left = Math.max(1, Math.min(ALERT_DELIVERY_BATCH, Math.floor(limit)));
    const take = () => {
      const row = left > 0 ? this.claim(now) : null;
      if (row) left--;
      return row;
    };
    let shared: Promise<AlertDeliveryContext> | null = null;
    const resolved = () => (shared ??= typeof context === "function" ? context() : Promise.resolve(context));
    const lane = async () => {
      let row = take();
      while (row) {
        try {
          await this.attempt(row, await resolved(), out);
        } finally {
          this.inFlight.delete(row.destinationId);
        }
        row = take();
        await moved?.();
      }
    };
    const lanes = await Promise.allSettled(Array.from({ length: ALERT_DELIVERY_CONCURRENCY }, lane));
    for (const result of lanes) if (result.status === "rejected") throw result.reason;
    return out;
  }

  private async attempt(row: AlertDeliveryRow, context: AlertDeliveryContext, out: DeliveryCounts): Promise<void> {
    const current = this.queueRow(row.deliveryId);
    if (!current || current.status !== "pending") return;
    const fetcher = context.fetcher ?? ((url, init) => fetch(url, init));
    out.attempted++;
    const destination = this.destinationRow(current.destinationId);
    let outcome: DeliveryAttemptOutcome;
    if (!destination) {
      outcome = { ok: false, responseStatus: null, error: "destination_deleted", retryable: false, retryAfterMs: null };
    } else {
      const secret = await this.plaintext(destination);
      outcome = secret === null
        ? { ok: false, responseStatus: null, error: "secret_unavailable", retryable: true, retryAfterMs: null }
        : await this.send(
            destination,
            secret,
            transitionWire(current, context),
            context.timeoutMs ?? ALERT_DELIVERY_TIMEOUT_MS,
            fetcher,
            () => this.queueRow(current.deliveryId)?.status === "pending",
          );
    }
    const completedAt = Date.now();
    const attempts = current.attempts + 1;
    // `cancelled_before_send` means the preflight check stopped the request before it started.
    // Otherwise a real transport outcome still counts for destination status even when a recovery
    // cancelled the logical row while that request was in flight.
    if (destination && outcome.error !== "cancelled_before_send") this.noteDestination(destination.id, outcome, current.deliveryId, completedAt);
    // A recovery enqueued while this attempt was in flight may have cancelled the row. Never revive it.
    const latest = this.queueRow(current.deliveryId);
    if (!latest || latest.status !== "pending") return;
    if (outcome.ok) {
      this.sql.exec(
        `UPDATE alert_deliveries SET status = 'succeeded', attempts = ?, next_attempt_at = NULL, last_attempt_at = ?, updated_at = ?, response_status = ?, error = NULL WHERE delivery_id = ?`,
        attempts,
        completedAt,
        completedAt,
        outcome.responseStatus,
        current.deliveryId,
      );
      out.succeeded++;
    } else if (outcome.retryable && attempts < ALERT_DELIVERY_MAX_ATTEMPTS) {
      const wait = Math.max(deliveryBackoffMs(attempts), outcome.retryAfterMs ?? 0);
      this.sql.exec(
        `UPDATE alert_deliveries SET attempts = ?, next_attempt_at = ?, last_attempt_at = ?, updated_at = ?, response_status = ?, error = ? WHERE delivery_id = ?`,
        attempts,
        completedAt + wait,
        completedAt,
        completedAt,
        outcome.responseStatus,
        outcome.error,
        current.deliveryId,
      );
      out.retried++;
    } else {
      this.sql.exec(
        `UPDATE alert_deliveries SET status = 'failed', attempts = ?, next_attempt_at = NULL, last_attempt_at = ?, updated_at = ?, response_status = ?, error = ? WHERE delivery_id = ?`,
        attempts,
        completedAt,
        completedAt,
        outcome.responseStatus,
        outcome.error,
        current.deliveryId,
      );
      out.failed++;
    }
  }
}
