import type { ArchivedEvent, BreakdownRow, PropFilter } from "./store";
import type { PropValue } from "./validate";

/**
 * Raw events past retention can be written to an R2 bucket before they are removed: one gzipped
 * NDJSON object per bucket, UTC day and batch, at `<bucket>/<YYYY-MM-DD>/<first id>-<last id>.ndjson.gz`.
 * Each line is one `ArchivedEvent`. Reading them back happens in the worker, never in the bucket.
 */

/** The part of an R2 bucket the archive uses; an R2 binding fits it. */
export interface ArchiveBucket {
  put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream } | null>;
  list(options: { prefix: string; cursor?: string; startAfter?: string; include?: "customMetadata"[] }): Promise<{
    objects: { key: string; size: number; uploaded: Date; customMetadata?: Record<string, string> }[];
    truncated: boolean;
    cursor?: string;
  }>;
}

/** The most archive objects one read goes through. */
export const MAX_ARCHIVE_OBJECTS = 1000;

const DAY = 86_400_000;

export function archiveKey(bucket: string, day: string, firstId: number, lastId: number): string {
  const pad = (n: number) => String(n).padStart(12, "0");
  return `${bucket}/${day}/${pad(firstId)}-${pad(lastId)}.ndjson.gz`;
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
  uploaded: string;
}

/** The archive objects of `bucket` for UTC days touching [from, to), oldest first. */
export async function listArchive(r2: ArchiveBucket, bucket: string, from: number, to: number): Promise<ArchiveObject[]> {
  const first = new Date(Math.floor(from / DAY) * DAY).toISOString().slice(0, 10);
  const last = new Date(to - 1).toISOString().slice(0, 10);
  const prefix = `${bucket}/`;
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
      out.push({ key: o.key, day, size: o.size, events: Number.isFinite(n) ? n : null, uploaded: o.uploaded.toISOString() });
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

/** Which archived events a read keeps. */
export interface ArchiveFilter {
  name: string | null;
  where: PropFilter[];
  from: number;
  to: number;
}

function matches(e: ArchivedEvent, f: ArchiveFilter): boolean {
  if (f.name !== null && e.name !== f.name) return false;
  const t = Date.parse(e.ts);
  if (t < f.from || t >= f.to) return false;
  // As in raw breakdowns: null matches a missing property too.
  return f.where.every((w) => (e.props?.[w.key] ?? null) === w.value);
}

/** Calls `each` for every archived event in `objects` that passes `filter`, one object at a time. */
export async function eachArchived(r2: ArchiveBucket, objects: ArchiveObject[], filter: ArchiveFilter, each: (e: ArchivedEvent) => void): Promise<void> {
  for (const o of objects) {
    const obj = await r2.get(o.key);
    if (!obj) continue;
    const text = await new Response(obj.body.pipeThrough(new DecompressionStream("gzip"))).text();
    for (const line of text.split("\n")) {
      if (!line) continue;
      const e = JSON.parse(line) as ArchivedEvent;
      if (matches(e, filter)) each(e);
    }
  }
}

/** The archived events that pass `filter`, as NDJSON, streamed object by object. */
export function archivedNdjson(r2: ArchiveBucket, objects: ArchiveObject[], filter: ArchiveFilter): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i >= objects.length) return controller.close();
      const lines: string[] = [];
      await eachArchived(r2, [objects[i++]!], filter, (e) => lines.push(JSON.stringify(e)));
      if (lines.length) controller.enqueue(enc.encode(lines.join("\n") + "\n"));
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
    g.total += 1;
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
