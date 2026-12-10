import { describe, expect, it } from "vitest";
import { archiveBreakdown, archiveKey, archivedNdjson, gzipLines, listArchive } from "../src/archive";
import type { ArchiveBucket } from "../src/archive";
import type { ArchivedEvent } from "../src/store";

type R2Bucket = ArchiveBucket;

/** Enough of an R2 bucket for the archive: put, get and a single-page list. */
function fakeR2() {
  const objects = new Map<string, { data: Uint8Array; meta: Record<string, string> }>();
  const r2 = {
    async put(key: string, data: Uint8Array, opts?: { customMetadata?: Record<string, string> }) {
      objects.set(key, { data, meta: opts?.customMetadata ?? {} });
    },
    async get(key: string) {
      const o = objects.get(key);
      return o ? { body: new Blob([o.data as BlobPart]).stream() } : null;
    },
    async list(o: { prefix: string; startAfter?: string }) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(o.prefix) && (!o.startAfter || k > o.startAfter)).sort();
      return {
        truncated: false,
        objects: keys.map((key) => ({ key, size: objects.get(key)!.data.length, uploaded: new Date(0), customMetadata: objects.get(key)!.meta })),
      };
    },
  };
  return r2 as unknown as R2Bucket;
}

function ev(id: number, ts: string, props: ArchivedEvent["props"], who: { visitor?: string; distinctId?: string } = {}, ok: boolean | null = null): ArchivedEvent {
  return { id, ts, receivedAt: ts, name: "checkout", ok, reason: null, value: null, distinctId: who.distinctId ?? null, visitor: who.visitor ?? null, props };
}

async function put(r2: R2Bucket, bucket: string, day: string, events: ArchivedEvent[]) {
  await r2.put(archiveKey(bucket, day, events[0]!.id, events.at(-1)!.id), await gzipLines(events.map((e) => JSON.stringify(e))), {
    customMetadata: { events: String(events.length) },
  });
}

describe("archive", () => {
  it("lists, exports and breaks down archived days", async () => {
    const r2 = fakeR2();
    await put(r2, "site", "2026-11-01", [
      ev(1, "2026-11-01T10:00:00.000Z", { variant: "A" }, { visitor: "a" }, true),
      ev(2, "2026-11-01T11:00:00.000Z", { variant: "A" }, { visitor: "a" }, true),
      ev(3, "2026-11-01T12:00:00.000Z", { variant: "B" }, { visitor: "b" }),
    ]);
    await put(r2, "site", "2026-11-02", [ev(4, "2026-11-02T10:00:00.000Z", { variant: "B" }, { distinctId: "u1", visitor: "x" }, true)]);
    await put(r2, "site", "2026-11-05", [ev(5, "2026-11-05T10:00:00.000Z", { variant: "A" })]);
    await put(r2, "other", "2026-11-01", [ev(1, "2026-11-01T10:00:00.000Z", { variant: "A" })]);

    const from = Date.parse("2026-11-01T00:00:00Z");
    const to = Date.parse("2026-11-03T00:00:00Z");
    const objects = await listArchive(r2, "site", from, to);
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
});
