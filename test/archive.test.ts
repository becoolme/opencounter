import { describe, expect, it } from "vitest";
import { ARCHIVE_QUARANTINE_PREFIX, archiveBreakdown, archiveCoverageStart, archiveKey, archiveKeyForEvents, archivedNdjson, archivedReportEvents, gzipLines, listArchive, migrateLegacyArchive } from "../src/archive";
import type { ArchiveBucket } from "../src/archive";
import type { WebReportFields } from "../src/report";
import type { ArchivedEvent } from "../src/store";

type R2Bucket = ArchiveBucket;
type StoredObject = { data: Uint8Array; meta: Record<string, string>; uploaded: Date };

/** Enough of an R2 bucket for the archive: put, get, delete and a single-page list. */
function fakeR2() {
  let clock = 1_000;
  const objects = new Map<string, StoredObject>();
  const r2 = {
    async put(key: string, data: Uint8Array | ReadableStream, opts?: { customMetadata?: Record<string, string> }) {
      const bytes = data instanceof ReadableStream ? new Uint8Array(await new Response(data).arrayBuffer()) : data;
      clock += 1_000;
      objects.set(key, { data: bytes, meta: opts?.customMetadata ?? {}, uploaded: new Date(clock) });
    },
    async get(key: string) {
      const o = objects.get(key);
      return o ? { body: new Blob([o.data as BlobPart]).stream() } : null;
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async list(o: { prefix: string; startAfter?: string; cursor?: string }) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(o.prefix) && (!o.startAfter || k > o.startAfter)).sort();
      const start = o.cursor ? Number(o.cursor) : 0;
      const page = keys.slice(start, start + 2);
      const end = start + page.length;
      return {
        truncated: end < keys.length,
        cursor: String(end),
        objects: page.map((key) => ({ key, size: objects.get(key)!.data.length, uploaded: objects.get(key)!.uploaded, customMetadata: objects.get(key)!.meta })),
      };
    },
  };
  return { r2: r2 as unknown as R2Bucket, objects };
}

function ev(id: number, ts: string, props: ArchivedEvent["props"], who: { visitor?: string; distinctId?: string } = {}, ok: boolean | null = null): ArchivedEvent {
  return { id, ts, receivedAt: ts, name: "checkout", ok, reason: null, value: null, distinctId: who.distinctId ?? null, visitor: who.visitor ?? null, props, web: null };
}

async function put(r2: R2Bucket, bucket: string, generation: string, day: string, events: ArchivedEvent[]) {
  await r2.put(archiveKey(bucket, generation, day, events[0]!.id, events.at(-1)!.id), await gzipLines(events.map((e) => JSON.stringify(e))), {
    customMetadata: { events: String(events.length), first: events[0]!.ts, last: events.at(-1)!.ts, generation },
  });
}

function legacyKey(bucket: string, day: string, firstId: number, lastId: number): string {
  const pad = (n: number) => String(n).padStart(12, "0");
  return `${bucket}/${day}/${pad(firstId)}-${pad(lastId)}.ndjson.gz`;
}

async function putLegacy(r2: R2Bucket, bucket: string, day: string, events: ArchivedEvent[], meta: Record<string, string> | null = null) {
  await r2.put(legacyKey(bucket, day, events[0]!.id, events.at(-1)!.id), await gzipLines(events.map((e) => JSON.stringify(e))), {
    customMetadata: meta ?? { events: String(events.length), first: events[0]!.ts, last: events.at(-1)!.ts },
  });
  return legacyKey(bucket, day, events[0]!.id, events.at(-1)!.id);
}

const GEN_A = `gen_${"a".repeat(32)}`;
const GEN_B = `gen_${"b".repeat(32)}`;

const FIELDS: WebReportFields = { web: ["path"], props: [], visitors: true };
const BUDGET = { limit: 10, maxBytes: 1_000_000, objectEvents: 1_000, objectBytes: 1_000_000 };

describe("archive", () => {
  it("lists, exports and breaks down archived days", async () => {
    const { r2 } = fakeR2();
    await put(r2, "site", GEN_A, "2026-11-01", [
      ev(1, "2026-11-01T10:00:00.000Z", { variant: "A" }, { visitor: "a" }, true),
      ev(2, "2026-11-01T11:00:00.000Z", { variant: "A" }, { visitor: "a" }, true),
      ev(3, "2026-11-01T12:00:00.000Z", { variant: "B" }, { visitor: "b" }),
    ]);
    await put(r2, "site", GEN_A, "2026-11-02", [ev(4, "2026-11-02T10:00:00.000Z", { variant: "B" }, { distinctId: "u1", visitor: "x" }, true)]);
    await put(r2, "site", GEN_A, "2026-11-05", [ev(5, "2026-11-05T10:00:00.000Z", { variant: "A" })]);
    await put(r2, "other", GEN_A, "2026-11-01", [ev(1, "2026-11-01T10:00:00.000Z", { variant: "A" })]);

    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-03T00:00:00Z");
    const objects = await listArchive(r2, "site", GEN_A, from, to);
    expect(objects.map((o) => [o.day, o.events])).toEqual([
      ["2026-11-01", 3],
      ["2026-11-02", 1],
    ]);

    const rows = await archiveBreakdown(r2, objects, { name: "checkout", key: "variant", where: [], from, to, limit: 10 });
    expect(rows.map((r) => [r.key, r.total, r.ok, r.uniques])).toEqual([
      ["A", 2, 2, 1],
      ["B", 2, 1, 2],
    ]);

    const text = await new Response(archivedNdjson(r2, objects, { name: null, where: [{ key: "variant", value: "B" }], from, to })).text();
    expect(text.trim().split("\n").map((l) => JSON.parse(l).id)).toEqual([3, 4]);
  });

  it("keys objects by their exact id set, not only their first and last id", async () => {
    const day = "2026-11-01";
    const one = ev(1, "2026-11-01T10:00:00.000Z", null);
    const two = ev(2, "2026-11-01T11:00:00.000Z", null);
    const three = ev(3, "2026-11-01T12:00:00.000Z", null);
    const first = await archiveKeyForEvents("site", GEN_A, day, [one, three]);
    expect(first).toBe(await archiveKeyForEvents("site", GEN_A, day, [three, one]));
    expect(first).not.toBe(await archiveKeyForEvents("site", GEN_A, day, [one, two, three]));
    expect(first).toMatch(/000000000001-000000000003-[0-9a-f]{32}\.ndjson\.gz$/);
  });

  it("deduplicates an event repeated in overlapping objects", async () => {
    const { r2 } = fakeR2();
    await put(r2, "site", GEN_A, "2026-11-01", [
      ev(1, "2026-11-01T10:00:00.000Z", { variant: "A" }, { visitor: "a" }),
      ev(2, "2026-11-01T11:00:00.000Z", { variant: "A" }, { visitor: "a" }),
    ]);
    await put(r2, "site", GEN_A, "2026-11-01", [
      ev(2, "2026-11-01T11:00:00.000Z", { variant: "A" }, { visitor: "a" }),
      ev(3, "2026-11-01T12:00:00.000Z", { variant: "B" }, { visitor: "b" }),
    ]);

    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-02T00:00:00Z");
    const objects = await listArchive(r2, "site", GEN_A, from, to);
    expect(objects).toHaveLength(2);
    const text = await new Response(archivedNdjson(r2, objects, { name: null, where: [], from, to })).text();
    expect(text.trim().split("\n").map((line) => JSON.parse(line).id)).toEqual([1, 2, 3]);

    const rows = await archiveBreakdown(r2, objects, { name: "checkout", key: "variant", where: [], from, to, limit: 10 });
    expect(rows.map((r) => [r.key, r.total, r.uniques])).toEqual([
      ["A", 2, 1],
      ["B", 1, 1],
    ]);

    const report = await archivedReportEvents(r2, objects, { name: "checkout", where: [], from, to }, FIELDS, { ...BUDGET, limit: 10 });
    expect(report.events.map((event) => event.id)).toEqual([1, 2, 3]);
  });

  it("deduplicates ids beyond the 32-bit range without aliasing small ids", async () => {
    const { r2 } = fakeR2();
    const high = 2 ** 32 + 1;
    await put(r2, "site", GEN_A, "2026-11-01", [ev(1, "2026-11-01T10:00:00.000Z", { variant: "A" })]);
    await put(r2, "site", GEN_A, "2026-11-01", [ev(high, "2026-11-01T11:00:00.000Z", { variant: "B" })]);

    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-02T00:00:00Z");
    const objects = await listArchive(r2, "site", GEN_A, from, to);
    const text = await new Response(archivedNdjson(r2, objects, { name: null, where: [], from, to })).text();
    expect(text.trim().split("\n").map((line) => JSON.parse(line).id).sort((a, b) => a - b)).toEqual([1, high]);
  });

  it("reads and exports archived events with negative increments unchanged", async () => {
    const { r2 } = fakeR2();
    const at = (id: number, increment: number): ArchivedEvent => ({ ...ev(id, `2026-11-01T1${id}:00:00.000Z`, { variant: "A" }), name: "rows", value: increment, increment });
    await put(r2, "site", GEN_A, "2026-11-01", [at(1, 10), at(2, -30)]);
    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-02T00:00:00Z");
    const objects = await listArchive(r2, "site", GEN_A, from, to);
    const rows = await archiveBreakdown(r2, objects, { name: "rows", key: "variant", where: [], from, to, limit: 10 });
    expect(rows).toMatchObject([{ key: "A", total: -20 }]);
    const text = await new Response(archivedNdjson(r2, objects, { name: "rows", where: [], from, to })).text();
    expect(text.trim().split("\n").map((line) => JSON.parse(line).increment)).toEqual([10, -30]);
  });

  it("hides archived rows a deletion covers while keeping unrelated and later rows", async () => {
    const { r2 } = fakeR2();
    const other = { ...ev(2, "2026-11-01T11:00:00.000Z", { variant: "A" }), name: "other" };
    await put(r2, "site", GEN_A, "2026-11-01", [
      ev(1, "2026-11-01T10:00:00.000Z", { variant: "A" }),
      other,
      ev(3, "2026-11-01T12:00:00.000Z", { variant: "B" }),
    ]);

    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-02T00:00:00Z");
    const objects = await listArchive(r2, "site", GEN_A, from, to);
    const filter = { name: null, where: [], from, to, deletedThrough: { checkout: 2 } };
    const text = await new Response(archivedNdjson(r2, objects, filter)).text();
    expect(text.trim().split("\n").map((l) => [JSON.parse(l).id, JSON.parse(l).name])).toEqual([
      [2, "other"],
      [3, "checkout"],
    ]);

    const rows = await archiveBreakdown(r2, objects, { ...filter, name: "checkout", key: "variant", limit: 10 });
    expect(rows.map((r) => [r.key, r.total])).toEqual([["B", 1]]);
  });

  it("keeps generations of one bucket name apart", async () => {
    const { r2 } = fakeR2();
    await put(r2, "site", GEN_A, "2026-11-01", [ev(1, "2026-11-01T10:00:00.000Z", { variant: "old" })]);
    await put(r2, "site", GEN_B, "2026-11-01", [ev(1, "2026-11-01T11:00:00.000Z", { variant: "new" })]);

    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-02T00:00:00Z");
    const a = await listArchive(r2, "site", GEN_A, from, to);
    const b = await listArchive(r2, "site", GEN_B, from, to);
    expect(a.map((o) => o.key)).toEqual([archiveKey("site", GEN_A, "2026-11-01", 1, 1)]);
    expect(b.map((o) => o.key)).toEqual([archiveKey("site", GEN_B, "2026-11-01", 1, 1)]);

    const rows = await archiveBreakdown(r2, b, { name: "checkout", key: "variant", where: [], from, to, limit: 10 });
    expect(rows.map((r) => [r.key, r.total])).toEqual([["new", 1]]);
    const text = await new Response(archivedNdjson(r2, b, { name: null, where: [], from, to })).text();
    expect(text).toContain("2026-11-01T11:00:00.000Z");
    expect(text).not.toContain("2026-11-01T10:00:00.000Z");
  });

  it("keeps sanitized web dimensions in archived events", async () => {
    const { r2 } = fakeR2();
    const web = {
      host: "shop.example",
      path: "/pricing",
      route: "/pricing",
      referrerHost: "news.example",
      source: "newsletter",
      channel: "email",
      utmSource: "newsletter",
      utmMedium: "email",
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
      language: "en-CA",
      viewport: "md" as const,
      browser: "Safari",
      os: "iOS",
      device: "mobile" as const,
      bot: false,
      country: "CA",
      region: "ON",
    };
    await put(r2, "site", GEN_A, "2026-11-01", [{ ...ev(1, "2026-11-01T10:00:00.000Z", { page: "pricing" }), name: "$pv", web }]);
    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-02T00:00:00Z");
    const objects = await listArchive(r2, "site", GEN_A, from, to);
    const text = await new Response(archivedNdjson(r2, objects, { name: "$pv", where: [], from, to })).text();
    const line = JSON.parse(text.trim());
    expect(line.web).toEqual(web);
    expect(text).not.toMatch(/secret|token|rawUrl|userAgent/);
  });

  it("keeps internal engagement rows out of public archive exports but available to engagement scans", async () => {
    const { r2 } = fakeR2();
    const day = "2026-11-01";
    const page = { ...ev(1, `${day}T10:00:00.000Z`, null), name: "$pv" };
    const internal = {
      ...ev(2, `${day}T10:01:00.000Z`, { token: `pv_${"a".repeat(32)}`, path: "/pricing", seq: 1, visibleMs: 1_000, maxDepth: 50, final: true }),
      name: "$engagement",
    };
    await put(r2, "site", GEN_A, day, [page, internal]);
    const from = Date.parse(`${day}T00:00:00Z`);
    const to = from + 86_400_000;
    const objects = await listArchive(r2, "site", GEN_A, from, to);
    const text = await new Response(archivedNdjson(r2, objects, { name: null, where: [], from, to })).text();
    expect(text).toContain('"$pv"');
    expect(text).not.toContain('"$engagement"');
    expect(text).not.toContain("pv_aaaa");

    const scan = await archivedReportEvents(r2, objects, { name: "$engagement", where: [], from, to }, { web: [], props: ["token", "path", "seq", "visibleMs", "maxDepth", "final"], visitors: false }, BUDGET);
    expect(scan.events).toHaveLength(1);
    expect(scan.events[0]!.props).toMatchObject({ token: `pv_${"a".repeat(32)}`, visibleMs: 1_000, final: true });
  });

  it("reads bounded archived $pv rows for reports and never calls a truncated scan complete", async () => {
    const { r2 } = fakeR2();
    const page = (id: number, ts: string, visitor: string) => ({ ...ev(id, ts, null, { visitor }), name: "$pv" });
    await put(r2, "site", GEN_A, "2026-11-01", [
      page(1, "2026-11-01T10:00:00.000Z", "a"),
      { ...ev(2, "2026-11-01T10:30:00.000Z", null), name: "signup" },
      page(3, "2026-11-01T11:00:00.000Z", "a"),
      page(4, "2026-11-01T12:00:00.000Z", "b"),
    ]);

    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-02T00:00:00Z");
    const objects = await listArchive(r2, "site", GEN_A, from, to);
    const all = await archivedReportEvents(r2, objects, { name: "$pv", where: [], from, to }, FIELDS, { ...BUDGET, limit: 10 });
    expect(all.truncated).toBe(false);
    expect(all.events.map((e) => [e.id, e.visitor])).toEqual([
      [1, "a"],
      [3, "a"],
      [4, "b"],
    ]);

    const bounded = await archivedReportEvents(r2, objects, { name: "$pv", where: [], from, to }, FIELDS, { ...BUDGET, limit: 2 });
    expect(bounded.truncated).toBe(true);
    expect(bounded.events.map((e) => e.id)).toEqual([1, 3]);

    const filtered = await archivedReportEvents(r2, objects, { name: "$pv", where: [], from, to, deletedThrough: { $pv: 3 } }, FIELDS, { ...BUDGET, limit: 10 });
    expect(filtered.events.map((e) => e.id)).toEqual([4]);

    const legacy = page(5, "2026-11-01T12:30:00.000Z", "legacy") as Partial<ArchivedEvent>;
    delete legacy.distinctId;
    delete legacy.visitor;
    await put(r2, "site", GEN_A, "2026-11-01", [legacy as ArchivedEvent]);
    const oldObjects = await listArchive(r2, "site", GEN_A, from, to);
    const legacyRows = await archivedReportEvents(r2, oldObjects, { name: "$pv", where: [], from: Date.parse("2026-11-01T12:15:00Z"), to }, FIELDS, { ...BUDGET, limit: 10 });
    expect(legacyRows.events[0]).toMatchObject({ id: 5, distinctId: null, visitor: null });
  });

  it("refuses a report by the size of its archive objects before fetching any", async () => {
    const { r2 } = fakeR2();
    const day = "2026-11-01";
    await put(r2, "site", GEN_A, day, [1, 2, 3].map((id) => ev(id, `${day}T10:00:0${id}.000Z`, null, { visitor: "a" })));
    const from = Date.parse(`${day}T00:00:00Z`);
    const objects = await listArchive(r2, "site", GEN_A, from, from + 86_400_000);
    let fetched = 0;
    const counting = { ...r2, get: (key: string) => (fetched++, r2.get(key)) } as R2Bucket;
    const read = (budget: Partial<typeof BUDGET>) =>
      archivedReportEvents(counting, objects, { name: "$pv", where: [], from, to: from + 86_400_000 }, FIELDS, { ...BUDGET, ...budget });
    // None of these is a page view, so a limit on matching rows alone would unpack them all.
    expect((await read({ objectEvents: 2 })).truncated).toBe(true);
    expect((await read({ objectBytes: objects[0]!.size - 1 })).truncated).toBe(true);
    expect(fetched).toBe(0);
    expect(await read({ objectEvents: 3, objectBytes: objects[0]!.size })).toEqual({ events: [], bytes: 0, truncated: false });
    expect(fetched).toBe(1);
  });

  it("keeps only the asked fields of archived rows, within a byte budget", async () => {
    const { r2 } = fakeR2();
    const day = "2026-11-01";
    const rows = [1, 2].map((id) => ({ ...ev(id, `${day}T10:00:0${id}.000Z`, { plan: "pro", unused: "x".repeat(400) }, { visitor: "a" }), name: "$pv" }));
    await put(r2, "site", GEN_A, day, rows);
    const from = Date.parse(`${day}T00:00:00Z`);
    const filter = { name: "$pv", where: [], from, to: from + 86_400_000 };
    const objects = await listArchive(r2, "site", GEN_A, from, filter.to);
    const read = (maxBytes: number) => archivedReportEvents(r2, objects, filter, { web: [], props: ["plan"], visitors: false }, { ...BUDGET, maxBytes });
    expect((await read(BUDGET.maxBytes)).events[0]).toEqual({ id: 1, ts: from + 10 * 3_600_000 + 1000, distinctId: null, visitor: null, props: { plan: "pro" }, web: null });
    expect(await read(200)).toMatchObject({ truncated: true, events: [{ id: 1 }] });
  });

  it("counts archived coverage from the start of the oldest object's day", async () => {
    const { r2 } = fakeR2();
    await put(r2, "site", GEN_A, "2026-11-01", [ev(1, "2026-11-01T00:00:05.000Z", null)]);
    const day = Date.parse("2026-11-01T00:00:00Z");
    const objects = await listArchive(r2, "site", GEN_A, day, day + 86_400_000);
    expect(archiveCoverageStart(objects, day)).toBe(day);
    expect(archiveCoverageStart(objects, day + 3_600_000)).toBe(day + 3_600_000);
    expect(archiveCoverageStart(objects, day - 86_400_000)).toBe(day);
    expect(archiveCoverageStart([], day)).toBeNull();
  });

  it("copies proven legacy objects into the generation and leaves rollback originals", async () => {
    const { r2, objects } = fakeR2();
    const event = ev(1, "2026-11-01T10:00:00.000Z", { variant: "A" });
    const source = await putLegacy(r2, "site", "2026-11-01", [event]);
    objects.get(source)!.uploaded = new Date(20_000);

    const proof = { createdAt: 10_000, archivedThrough: 3 };
    expect(await migrateLegacyArchive(r2, "site", GEN_A, proof)).toEqual({ copied: 1, quarantined: 0 });
    const target = archiveKey("site", GEN_A, "2026-11-01", 1, 1);
    expect(objects.has(source)).toBe(true);
    expect(objects.has(target)).toBe(true);
    expect(objects.get(target)!.meta.generation).toBe(GEN_A);

    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-02T00:00:00Z");
    const listed = await listArchive(r2, "site", GEN_A, from, to);
    expect(listed.map((o) => o.key)).toEqual([target]);
    const text = await new Response(archivedNdjson(r2, listed, { name: null, where: [], from, to })).text();
    expect(text).toContain('"variant":"A"');

    // Retrying copies the same deterministic key again rather than making a duplicate or moving the original.
    expect(await migrateLegacyArchive(r2, "site", GEN_A, proof)).toEqual({ copied: 1, quarantined: 0 });
    expect([...objects.keys()].filter((k) => k === target)).toHaveLength(1);
    expect(objects.has(source)).toBe(true);
  });

  it("quarantines legacy objects it cannot prove to the current generation", async () => {
    const { r2, objects } = fakeR2();
    const beforeCreation = await putLegacy(r2, "site", "2026-11-01", [ev(1, "2026-11-01T10:00:00.000Z", null)]);
    const beyondArchivedId = await putLegacy(r2, "site", "2026-11-02", [ev(4, "2026-11-02T10:00:00.000Z", null)]);
    const malformed = await putLegacy(r2, "site", "2026-11-03", [ev(2, "2026-11-03T10:00:00.000Z", null)], { events: "x" });
    const malformedKey = "site/2026-11-04/corrupt.ndjson.gz";
    await r2.put(malformedKey, await gzipLines([JSON.stringify(ev(2, "2026-11-04T10:00:00.000Z", null))]), {
      customMetadata: { events: "1", first: "2026-11-04T10:00:00.000Z", last: "2026-11-04T10:00:00.000Z" },
    });
    objects.get(beforeCreation)!.uploaded = new Date(5_000);
    objects.get(beyondArchivedId)!.uploaded = new Date(20_000);
    objects.get(malformed)!.uploaded = new Date(21_000);
    objects.get(malformedKey)!.uploaded = new Date(22_000);

    const result = await migrateLegacyArchive(r2, "site", GEN_A, { createdAt: 10_000, archivedThrough: 3 });
    expect(result).toEqual({ copied: 0, quarantined: 4 });
    for (const source of [beforeCreation, beyondArchivedId, malformed, malformedKey]) {
      expect(objects.has(source)).toBe(false);
      const rest = source.slice("site/".length);
      expect(objects.has(`${ARCHIVE_QUARANTINE_PREFIX}site/${GEN_A}/${rest}`)).toBe(true);
    }
    expect([...objects.keys()].some((k) => k.startsWith(`site/${GEN_A}/`))).toBe(false);
  });
});
