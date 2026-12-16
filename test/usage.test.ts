import { describe, expect, it } from "vitest";
import { UsageService, type UsageSource } from "../src/usage";

function source(buckets: Record<string, string>, retired: Record<string, number>, read: (bucket: string) => number | null | Promise<number | null>, calls?: string[]): UsageSource {
  return {
    ownership: async () => ({ buckets, retired }),
    bucketUsage: async (bucket) => {
      calls?.push(bucket);
      return read(bucket);
    },
  };
}

describe("UsageService", () => {
  it("filters a scoped report before reading buckets and includes zero counts", async () => {
    const calls: string[] = [];
    const service = new UsageService(
      source(
        { "z-one": "u1", "a-two": "u2", "m-one": "u1", "n-zero": "u1" },
        { u1: 7, u3: 9 },
        (bucket) => ({ "z-one": 5, "m-one": 3 })[bucket] ?? null,
        calls,
      ),
      2,
    );

    const report = await service.report("2026-12", { kind: "owner", owner: "u1" });
    expect(calls).toEqual(["m-one", "n-zero", "z-one"]);
    expect(report).toEqual({
      month: "2026-12",
      buckets: [
        { bucket: "m-one", owner: "u1", events: 3 },
        { bucket: "n-zero", owner: "u1", events: 0 },
        { bucket: "z-one", owner: "u1", events: 5 },
      ],
      owners: [{ owner: "u1", events: 15, retired: 7 }],
    });
  });

  it("reads each live bucket once globally and includes retired-only owners", async () => {
    const calls: string[] = [];
    const service = new UsageService(
      source(
        { "b-small": "u2", "a-large": "u1", "c-zero": "u3", "d-mid": "u2" },
        { u4: 8, u1: 5, u0: 10 },
        (bucket) => ({ "a-large": 10, "b-small": 4, "d-mid": 6 })[bucket] ?? null,
        calls,
      ),
      3,
    );

    const report = await service.report("2026-12", { kind: "global" });
    expect(calls).toEqual(["a-large", "b-small", "c-zero", "d-mid"]);
    expect(new Set(calls).size).toBe(calls.length);
    expect(report.buckets).toEqual([
      { bucket: "a-large", owner: "u1", events: 10 },
      { bucket: "b-small", owner: "u2", events: 4 },
      { bucket: "c-zero", owner: "u3", events: 0 },
      { bucket: "d-mid", owner: "u2", events: 6 },
    ]);
    expect(report.owners).toEqual([
      { owner: "u1", events: 15, retired: 5 },
      { owner: "u0", events: 10, retired: 10 },
      { owner: "u2", events: 10, retired: 0 },
      { owner: "u4", events: 8, retired: 8 },
      { owner: "u3", events: 0, retired: 0 },
    ]);
  });

  it("accumulates a large multi-owner fixture once per bucket within the concurrency bound", async () => {
    const buckets: Record<string, string> = {};
    const counts = new Map<string, number>();
    for (let i = 0; i < 240; i++) {
      const bucket = `b${String(i).padStart(3, "0")}`;
      buckets[bucket] = `u${i % 17}`;
      counts.set(bucket, (i * 7) % 23);
    }
    const retired = Object.fromEntries([...Array(9)].map((_, i) => [`u${i + 20}`, i * 2]));
    const reads = new Map<string, number>();
    let ownershipReads = 0;
    let active = 0;
    let mostActive = 0;
    const service = new UsageService(
      {
        ownership: async () => {
          ownershipReads++;
          return { buckets, retired };
        },
        bucketUsage: async (bucket) => {
          reads.set(bucket, (reads.get(bucket) ?? 0) + 1);
          active++;
          mostActive = Math.max(mostActive, active);
          await Promise.resolve();
          active--;
          return counts.get(bucket)!;
        },
      },
      7,
    );

    const report = await service.report("2026-12", { kind: "global" });
    expect(ownershipReads).toBe(1);
    expect(reads.size).toBe(240);
    expect([...reads.values()]).toEqual(Array(240).fill(1));
    expect(mostActive).toBeLessThanOrEqual(7);
    expect(report.buckets).toHaveLength(240);

    const expected = new Map<string, number>();
    for (const [bucket, owner] of Object.entries(buckets)) expected.set(owner, (expected.get(owner) ?? 0) + counts.get(bucket)!);
    for (const [owner, events] of Object.entries(retired)) expected.set(owner, (expected.get(owner) ?? 0) + events);
    expect(report.owners).toHaveLength(expected.size);
    expect(report.owners.reduce((n, o) => n + o.events, 0)).toBe([...expected.values()].reduce((a, b) => a + b, 0));
    for (const total of report.owners) expect(total.events).toBe(expected.get(total.owner));
  });

  it("reports an empty owner as zero without reading another owner's buckets", async () => {
    const calls: string[] = [];
    const service = new UsageService(source({ mine: "u1" }, { u1: 4 }, () => 3, calls));
    const report = await service.report("2026-12", { kind: "owner", owner: "nobody" });
    expect(calls).toEqual([]);
    expect(report).toEqual({ month: "2026-12", buckets: [], owners: [{ owner: "nobody", events: 0, retired: 0 }] });
  });

  it("fails with a bucket read failure instead of counting it as zero", async () => {
    const failure = new Error("bucket storage failed");
    const service = new UsageService(
      source({ "a-ok": "u1", "b-bad": "u1" }, {}, async (bucket) => {
        if (bucket === "b-bad") throw failure;
        return 1;
      }),
      1,
    );
    await expect(service.report("2026-12", { kind: "global" })).rejects.toBe(failure);
  });

  it("stops new reads after a concurrent failure and throws it unchanged", async () => {
    const gate = () => {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => (open = resolve));
      return { promise, open };
    };
    const gates = { a: gate(), b: gate() };
    const failure = new Error("bucket storage failed");
    const calls: string[] = [];
    let started = 0;
    let bothStarted!: () => void;
    const both = new Promise<void>((resolve) => (bothStarted = resolve));
    const service = new UsageService(
      {
        ownership: async () => ({ buckets: { a: "u1", b: "u1", c: "u1" }, retired: {} }),
        bucketUsage: async (bucket) => {
          calls.push(bucket);
          if (++started === 2) bothStarted();
          if (bucket === "a") {
            await gates.a.promise;
            return 1;
          }
          if (bucket === "b") {
            await gates.b.promise;
            throw failure;
          }
          return 1;
        },
      },
      2,
    );

    const report = service.report("2026-12", { kind: "global" });
    await both;
    // Resolving the failing read first orders its rejection ahead of the slow read completing.
    gates.b.open();
    gates.a.open();
    await expect(report).rejects.toBe(failure);
    expect(calls).toEqual(["a", "b"]);
  });

  it("rejects a malformed month before reading anything", async () => {
    let ownershipReads = 0;
    const service = new UsageService({
      ownership: async () => {
        ownershipReads++;
        return { buckets: {}, retired: {} };
      },
      bucketUsage: async () => 0,
    });
    await expect(service.report("2026-13", { kind: "global" })).rejects.toThrow(TypeError);
    expect(ownershipReads).toBe(0);
  });
});
