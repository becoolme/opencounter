import { randomHex } from "./keys";
import { ENGAGEMENT_EVENT } from "./validate";
import { webReportRowBytes, type ArchivedEvent, type BreakdownRow, type PropFilter } from "./store";
import type { WebReportEventRow, WebReportFields } from "./report";
import type { PropValue } from "./validate";

/**
 * Raw events past retention can be written to an R2 bucket before they are removed: one gzipped
 * NDJSON object per bucket generation, UTC day and batch, at
 * `<bucket>/<generation>/<YYYY-MM-DD>/<first id>-<last id>-<batch hash>.ndjson.gz`. Each line is one
 * `ArchivedEvent`. Objects written before batch hashes, and objects migrated from the legacy layout,
 * omit the hash. Reading them back happens in the worker, never in the bucket.
 */

/** The part of an R2 bucket the archive uses; an R2 binding fits it. */
export interface ArchiveBucket {
  put(key: string, value: Uint8Array | ReadableStream, options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream } | null>;
  delete(keys: string): Promise<unknown>;
  list(options: { prefix: string; cursor?: string; startAfter?: string; include?: "customMetadata"[] }): Promise<{
    objects: { key: string; size: number; uploaded: Date; customMetadata?: Record<string, string> }[];
    truncated: boolean;
    cursor?: string;
  }>;
}

/** The most archive objects one read goes through. */
export const MAX_ARCHIVE_OBJECTS = 1000;

/**
 * A bucket generation is random, 128 bits, and outside the `oc*` credential formats OAuth uses.
 * It is not a secret: it only keeps one generation's objects apart from another's.
 */
export const ARCHIVE_GENERATION_RE = /^gen_[0-9a-f]{32}$/;

export function newArchiveGeneration(): string {
  return `gen_${randomHex(16)}`;
}

/** Ambiguous legacy objects are moved under this prefix, which bucket names cannot collide with. */
export const ARCHIVE_QUARANTINE_PREFIX = "_quarantine/";

const DAY = 86_400_000;
const LEGACY_KEY_RE = /^(\d{4}-\d{2}-\d{2})\/(\d{12})-(\d{12})\.ndjson\.gz$/;

export function archiveKey(bucket: string, generation: string, day: string, firstId: number, lastId: number, batch?: string): string {
  const pad = (n: number) => String(n).padStart(12, "0");
  return `${bucket}/${generation}/${day}/${pad(firstId)}-${pad(lastId)}${batch ? `-${batch}` : ""}.ndjson.gz`;
}

/**
 * The object key for one batch of rows. The hash covers the exact id set, so a retry of the same
 * rows converges on the same object while a batch whose membership changed can never overwrite it.
 */
export async function archiveKeyForEvents(bucket: string, generation: string, day: string, events: ArchivedEvent[]): Promise<string> {
  const ids = events.map((event) => event.id).sort((a, b) => a - b);
  if (!ids.length) throw new Error("An archive batch has no events");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ids.join(",")));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return archiveKey(bucket, generation, day, ids[0]!, ids.at(-1)!, hex.slice(0, 32));
}

export async function gzipLines(lines: string[]): Promise<Uint8Array> {
  const stream = new Blob([lines.join("\n") + "\n"]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export interface ArchiveObject {
  key: string;
  day: string;
  size: number;
  events: number | null;
  /** First and last event times recorded when the object was written; null in older objects. */
  first: string | null;
  last: string | null;
  uploaded: string;
}

/** The archive objects of one bucket generation for UTC days touching [from, to), oldest first. */
export async function listArchive(r2: ArchiveBucket, bucket: string, generation: string, from: number, to: number): Promise<ArchiveObject[]> {
  const first = new Date(Math.floor(from / DAY) * DAY).toISOString().slice(0, 10);
  const last = new Date(to - 1).toISOString().slice(0, 10);
  const prefix = `${bucket}/${generation}/`;
  const out: ArchiveObject[] = [];
  let cursor: string | undefined;
  // Keys sort by day, so start just before the first day and stop after the last.
  let startAfter: string | undefined = `${prefix}${first}`.slice(0, -1);
  do {
    const page = await r2.list({ prefix, cursor, startAfter: cursor ? undefined : startAfter, include: ["customMetadata"] });
    for (const o of page.objects) {
      const day = o.key.slice(prefix.length, prefix.length + 10);
      if (day < first) continue;
      if (day > last) return out;
      if (out.length >= MAX_ARCHIVE_OBJECTS) throw new ArchiveTooLarge();
      const n = Number(o.customMetadata?.events);
      const firstAt = o.customMetadata?.first;
      const lastAt = o.customMetadata?.last;
      out.push({
        key: o.key,
        day,
        size: o.size,
        events: Number.isFinite(n) ? n : null,
        first: typeof firstAt === "string" && Number.isFinite(Date.parse(firstAt)) ? firstAt : null,
        last: typeof lastAt === "string" && Number.isFinite(Date.parse(lastAt)) ? lastAt : null,
        uploaded: o.uploaded.toISOString(),
      });
    }
    cursor = page.truncated ? page.cursor : undefined;
    startAfter = undefined;
  } while (cursor);
  return out;
}

export class ArchiveTooLarge extends Error {
  constructor() {
    super(`The range covers more than ${MAX_ARCHIVE_OBJECTS} archive objects`);
  }
}

interface LegacyObject {
  key: string;
  rest: string;
  day: string;
  firstId: number;
  lastId: number;
  uploaded: number;
  customMetadata: Record<string, string>;
}

export interface ArchiveMigration {
  copied: number;
  quarantined: number;
}

function validDay(day: string): number | null {
  const at = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === day ? at : null;
}

async function legacyObjects(r2: ArchiveBucket, bucket: string): Promise<LegacyObject[]> {
  const prefix = `${bucket}/`;
  const out: LegacyObject[] = [];
  let cursor: string | undefined;
  do {
    const page = await r2.list({ prefix, cursor, include: ["customMetadata"] });
    for (const o of page.objects) {
      const rest = o.key.slice(prefix.length);
      const day = /^(\d{4}-\d{2}-\d{2})\//.exec(rest)?.[1];
      if (!day) continue;
      const match = LEGACY_KEY_RE.exec(rest);
      out.push({
        key: o.key,
        rest,
        day,
        firstId: match ? Number(match[2]) : NaN,
        lastId: match ? Number(match[3]) : NaN,
        uploaded: o.uploaded.getTime(),
        customMetadata: o.customMetadata ?? {},
      });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

/**
 * Whether a legacy object can be attributed to the generation created at `proof.createdAt`: it is
 * well-formed, was uploaded after that creation, and its id range was archived by that generation.
 */
function provenLegacy(o: LegacyObject, proof: { createdAt: number; archivedThrough: number }): boolean {
  const dayAt = validDay(o.day);
  if (dayAt === null || !Number.isInteger(o.firstId) || !Number.isInteger(o.lastId) || o.firstId < 1 || o.firstId > o.lastId) return false;
  if (!Number.isFinite(proof.createdAt) || o.uploaded < proof.createdAt) return false;
  if (!Number.isFinite(proof.archivedThrough) || o.lastId > proof.archivedThrough) return false;
  const events = Number(o.customMetadata.events);
  const first = Date.parse(o.customMetadata.first ?? "");
  const last = Date.parse(o.customMetadata.last ?? "");
  if (!Number.isInteger(events) || events <= 0 || !Number.isFinite(first) || !Number.isFinite(last)) return false;
  return first >= dayAt && first < dayAt + DAY && last >= dayAt && last < dayAt + DAY;
}

async function copyObject(r2: ArchiveBucket, from: string, to: string, customMetadata: Record<string, string>): Promise<boolean> {
  const obj = await r2.get(from);
  if (!obj) return false;
  await r2.put(to, obj.body, { httpMetadata: { contentType: "application/gzip" }, customMetadata });
  return true;
}

/**
 * Moves the pre-generation archive layout into a generation namespace. Attributable objects are
 * copied, leaving the originals for rollback; ambiguous ones are copied to quarantine and removed
 * from the legacy prefix. Repeating it is safe: every destination key is deterministic.
 */
export async function migrateLegacyArchive(
  r2: ArchiveBucket,
  bucket: string,
  generation: string,
  proof: { createdAt: number; archivedThrough: number },
): Promise<ArchiveMigration> {
  const legacy = await legacyObjects(r2, bucket);
  let copied = 0;
  let quarantined = 0;
  for (const o of legacy) {
    if (provenLegacy(o, proof)) {
      const metadata = { ...o.customMetadata, generation };
      if (await copyObject(r2, o.key, `${bucket}/${generation}/${o.rest}`, metadata)) copied += 1;
    } else {
      const metadata = { ...o.customMetadata, quarantinedBy: generation };
      const target = `${ARCHIVE_QUARANTINE_PREFIX}${bucket}/${generation}/${o.rest}`;
      if (await copyObject(r2, o.key, target, metadata)) {
        await r2.delete(o.key);
        quarantined += 1;
      }
    }
  }
  return { copied, quarantined };
}

/** Which archived events a read keeps. */
export interface ArchiveFilter {
  name: string | null;
  where: PropFilter[];
  from: number;
  to: number;
  /** Raw-event ids per event name hidden by a deletion. Objects are immutable, so reads filter them. */
  deletedThrough?: Record<string, number>;
}

function matches(e: ArchivedEvent, f: ArchiveFilter): boolean {
  // Internal engagement rows are archived for measurement reports, but they are not user events
  // and never appear in an unfiltered public archive export.
  if (f.name === null && e.name === ENGAGEMENT_EVENT) return false;
  if (f.name !== null && e.name !== f.name) return false;
  const deletedThrough = f.deletedThrough?.[e.name];
  if (deletedThrough !== undefined && e.id <= deletedThrough) return false;
  const t = Date.parse(e.ts);
  if (t < f.from || t >= f.to) return false;
  // As in raw breakdowns: null matches a missing property too.
  return f.where.every((w) => (e.props?.[w.key] ?? null) === w.value);
}

/** Compact positive-id set for deduplicating overlapping archive objects. */
class ArchiveIdSet {
  private readonly chunks = new Map<number, Uint32Array>();
  private readonly irregular = new Set<number>();

  /** True when `id` was already seen; otherwise records it. */
  seen(id: number): boolean {
    if (!Number.isSafeInteger(id) || id < 1) {
      if (this.irregular.has(id)) return true;
      this.irregular.add(id);
      return false;
    }
    const bit = id - 1;
    const chunkIndex = Math.floor(bit / 32768);
    const within = bit % 32768;
    let chunk = this.chunks.get(chunkIndex);
    if (!chunk) {
      chunk = new Uint32Array(1024);
      this.chunks.set(chunkIndex, chunk);
    }
    const word = Math.floor(within / 32);
    const mask = 1 << (within % 32);
    if ((chunk[word]! & mask) !== 0) return true;
    chunk[word]! |= mask;
    return false;
  }
}

/**
 * Calls `each` for every archived event in `objects` that passes `filter`, one object at a time.
 * A raw-event id repeats when an archive write was retried or a pre-fix row had to be written
 * again; within one generation it names the same event, so only its first copy is read. Return
 * false to stop early.
 */
export async function eachArchived(
  r2: ArchiveBucket,
  objects: ArchiveObject[],
  filter: ArchiveFilter,
  each: (e: ArchivedEvent) => void | boolean,
  seen: ArchiveIdSet = new ArchiveIdSet(),
): Promise<void> {
  for (const o of objects) {
    const obj = await r2.get(o.key);
    if (!obj) continue;
    const text = await new Response(obj.body.pipeThrough(new DecompressionStream("gzip"))).text();
    for (const line of text.split("\n")) {
      if (!line) continue;
      const e = JSON.parse(line) as ArchivedEvent;
      if (seen.seen(e.id) || !matches(e, filter)) continue;
      if (each(e) === false) return;
    }
  }
}

/** Only `keys` of a stored object; null when none is asked for. */
function pick<T extends object>(from: T | null | undefined, keys: readonly string[]): Partial<T> | null {
  if (!from || !keys.length) return null;
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(from, key)).map((key) => [key, from[key as keyof T]])) as Partial<T>;
}

/** From when `objects` cover [from, …): the UTC day of the oldest one, as each holds events of one whole day. Null without any. */
export function archiveCoverageStart(objects: ArchiveObject[], from: number): number | null {
  return objects.length ? Math.max(from, Date.parse(`${objects[0]!.day}T00:00:00.000Z`)) : null;
}

/** What reading `objects` takes, from their listing alone. Older objects without a count add only their size. */
export function archiveReadCost(objects: ArchiveObject[]): { events: number; bytes: number } {
  return {
    events: objects.reduce((n, o) => n + (o.events ?? 0), 0),
    bytes: objects.reduce((n, o) => n + o.size, 0),
  };
}

/** What one archive read for a web report may take. */
export interface ArchiveReportBudget {
  /** Matching rows, and the size of the `fields` kept of them. */
  limit: number;
  maxBytes: number;
  /** Events of any name in the objects and their compressed size, checked before fetching any. */
  objectEvents: number;
  objectBytes: number;
}

/**
 * Archived rows for a web report, bounded in the same way as the raw scan. `truncated` means at
 * least one matching row was or could be left unread, so an aggregate over `events` must not be
 * presented as covering the requested scope.
 */
export async function archivedReportEvents(
  r2: ArchiveBucket,
  objects: ArchiveObject[],
  filter: ArchiveFilter,
  fields: WebReportFields,
  budget: ArchiveReportBudget,
): Promise<{ events: WebReportEventRow[]; bytes: number; truncated: boolean }> {
  const cost = archiveReadCost(objects);
  if (cost.events > budget.objectEvents || cost.bytes > budget.objectBytes) return { events: [], bytes: 0, truncated: true };
  const events: WebReportEventRow[] = [];
  let bytes = 0;
  let truncated = false;
  await eachArchived(r2, objects, filter, (e) => {
    const event: WebReportEventRow = {
      id: e.id,
      ts: Date.parse(e.ts),
      distinctId: (fields.visitors ? e.distinctId : null) ?? null,
      visitor: (fields.visitors ? e.visitor : null) ?? null,
      props: pick(e.props, fields.props) as Record<string, PropValue> | null,
      web: pick(e.web, fields.web),
    };
    bytes += webReportRowBytes(event);
    if (events.length >= budget.limit || bytes > budget.maxBytes) {
      truncated = true;
      return false;
    }
    events.push(event);
    return true;
  });
  return { events, bytes, truncated };
}

/** The archived events that pass `filter`, as NDJSON, streamed object by object. */
export function archivedNdjson(r2: ArchiveBucket, objects: ArchiveObject[], filter: ArchiveFilter): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const seen = new ArchiveIdSet();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      // An object can be entirely filtered out, or entirely repeat earlier rows. Keep moving:
      // returning without enqueueing or closing would leave the reader waiting forever.
      for (;;) {
        if (i >= objects.length) return controller.close();
        const lines: string[] = [];
        await eachArchived(r2, [objects[i++]!], filter, (e) => {
          lines.push(JSON.stringify(e));
        }, seen);
        if (lines.length) return controller.enqueue(enc.encode(lines.join("\n") + "\n"));
      }
    },
  });
}

/** A property breakdown over archived events, counted the same way as the raw one. */
export async function archiveBreakdown(r2: ArchiveBucket, objects: ArchiveObject[], filter: ArchiveFilter & { key: string; limit: number }): Promise<BreakdownRow[]> {
  const groups = new Map<string, { key: PropValue | null; total: number; ok: number; fail: number; who: Set<string>; known: boolean }>();
  await eachArchived(r2, objects, filter, (e) => {
    const v = e.props?.[filter.key] ?? null;
    const k = JSON.stringify(v);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { key: v, total: 0, ok: 0, fail: 0, who: new Set(), known: false }));
    g.total += e.increment ?? 1;
    if (e.ok === true) g.ok += 1;
    if (e.ok === false) g.fail += 1;
    const who = e.distinctId !== null ? `d:${e.distinctId}` : e.visitor;
    if (who) g.who.add(who);
    if (e.visitor !== undefined) g.known = true;
  });
  const anyKnown = [...groups.values()].some((g) => g.known);
  return [...groups.values()]
    .map((g) => ({
      key: g.key as BreakdownRow["key"],
      total: g.total,
      ok: g.ok,
      fail: g.fail,
      successRate: g.ok + g.fail === 0 ? null : g.ok / (g.ok + g.fail),
      uniques: anyKnown ? g.who.size : null,
    }))
    .sort((a, b) => b.total - a.total || (JSON.stringify(a.key) < JSON.stringify(b.key) ? -1 : 1))
    .slice(0, filter.limit);
}
