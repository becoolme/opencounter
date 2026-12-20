import { describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_SERVER_INGEST_RATE_LIMIT, serverIngestRateLimit, type ServerIngestRateEnv } from "../src/ingest-rate";
import type { NormalizedEvent } from "../src/validate";
import { memorySql, memoryTransaction } from "./memory-store";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

(globalThis as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair = class {
  constructor(
    readonly request: string,
    readonly response: string,
  ) {}
};

const T0 = Date.UTC(2026, 11, 9, 12, 0, 0);

function ev(name: string, ts: number): NormalizedEvent {
  return { name, ts, ok: null, reason: null, value: null, distinctId: null, props: null };
}

const BUCKET_MODULE: string = "../src/bucket";
type BucketLike = {
  create(keyHash: string, name?: string | null): Promise<boolean>;
  createIngestKey(k: { id: string; hash: string; prefix: string; label: string | null; origins?: string[] | null; interactions?: boolean; max: number }): Promise<unknown>;
  ingest(keyHash: string, events: NormalizedEvent[], anons?: (string | null)[], name?: string | null, fingerprints?: unknown, origin?: string | null, clientIp?: string | null): Promise<unknown>;
  ingestEngagement(keyHash: string, updates: Record<string, unknown>[], origin: string | null, clientIp: string | null): Promise<unknown>;
  recordIngestRejection(keyHash: string, entries: unknown[], origin: string | null, ip: string | null): Promise<unknown>;
};

async function harness(rateLimit?: string) {
  const { Bucket } = (await import(BUCKET_MODULE)) as { Bucket: new (ctx: never, env: never) => BucketLike };
  const db = new DatabaseSync(":memory:");
  const sql = memorySql(db);
  const transaction = memoryTransaction(db);
  const storage = {
    sql,
    transactionSync: transaction,
    getAlarm: async () => null,
    setAlarm: async () => {},
    deleteAlarm: async () => {},
  };
  const ctx = {
    id: { name: "test-bucket", toString: () => "bucket-id" },
    storage,
    setWebSocketAutoResponse: () => {},
    getWebSockets: () => [],
    acceptWebSocket: () => {},
  };
  const env: { RAW_RETENTION_DAYS: string } & { SERVER_INGEST_RATE_LIMIT?: string } = {
    RAW_RETENTION_DAYS: "90",
    ...(rateLimit === undefined ? {} : { SERVER_INGEST_RATE_LIMIT: rateLimit }),
  };
  const bucket = new Bucket(ctx as never, env as never);
  await bucket.create("server", "test-bucket");
  return { bucket, env };
}

describe("server ingest key rate limit", () => {
  it("counts requests and events toward one per-key budget and resets each minute", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await harness("10");
      await bucket.createIngestKey({ id: "ing_b", hash: "server-b", prefix: "oc_test_", label: null, origins: null, max: 20 });
      const two = () => [ev("tick", T0), ev("tick", T0)];
      // Each two-event request costs three units: 3, 6, 9 accepted; the fourth would reach 12.
      for (let i = 0; i < 3; i++) expect(await bucket.ingest("server", two(), [], "test-bucket")).toMatchObject({ accepted: 2 });
      expect(await bucket.ingest("server", two(), [], "test-bucket")).toBe("rate_limited");

      // A fresh window: five events cost six units, three more reach ten exactly, one more is refused.
      vi.setSystemTime(T0 + 60_000);
      expect(await bucket.ingest("server", Array.from({ length: 5 }, () => ev("tick", T0 + 60_000)), [], "test-bucket")).toMatchObject({ accepted: 5 });
      expect(await bucket.ingest("server", Array.from({ length: 3 }, () => ev("tick", T0 + 60_000)), [], "test-bucket")).toMatchObject({ accepted: 3 });
      expect(await bucket.ingest("server", [ev("tick", T0 + 60_000)], [], "test-bucket")).toBe("rate_limited");

      // Another key of the same bucket keeps working, and the first key recovers after its window.
      expect(await bucket.ingest("server-b", [ev("tick", T0 + 60_000)], [], "test-bucket")).toMatchObject({ accepted: 1 });
      vi.setSystemTime(T0 + 120_000);
      expect(await bucket.ingest("server", [ev("tick", T0 + 120_000)], [], "test-bucket")).toMatchObject({ accepted: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("limits invalid ingest requests too and returns the server-key refusal separately from auth", async () => {
    const { bucket } = await harness("2");
    expect(await bucket.recordIngestRejection("server", [], null, "203.0.113.1")).toBe(true);
    expect(await bucket.recordIngestRejection("server", [], null, "203.0.113.2")).toBe(true);
    // The budget is per key, not per IP: another address still hits the key limit.
    expect(await bucket.recordIngestRejection("server", [], null, "203.0.113.3")).toBe("rate_limited");
  });

  it("has no per-IP limit for server keys and keeps browser-key limits unchanged", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await harness("5");
      await bucket.createIngestKey({ id: "ing_web", hash: "browser", prefix: "oc_test_", label: null, origins: ["https://shop.example"], max: 20 });

      // The small server-key budget does not apply to a browser key.
      for (let i = 0; i < 10; i++) {
        expect(await bucket.recordIngestRejection("browser", [], "https://shop.example", "203.0.113.9")).toBe(true);
      }
      // The browser key keeps its fixed 120-requests-a-minute per-IP budget.
      for (let i = 10; i < 120; i++) {
        expect(await bucket.recordIngestRejection("browser", [], "https://shop.example", "203.0.113.9")).toBe(true);
      }
      expect(await bucket.recordIngestRejection("browser", [], "https://shop.example", "203.0.113.9")).toBe(false);

      const many = await harness("300");
      for (let i = 0; i < 130; i++) {
        expect(await many.bucket.recordIngestRejection("server", [], null, "203.0.113.5")).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts server keys apart from browser keys", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await harness("4");
      const counters = (bucket as unknown as { ingestRate: Map<string, { windowStart: number; count: number }> }).ingestRate;
      for (let i = 0; i <= 10_000; i++) counters.set(`ip:ing_web:${i}`, { windowStart: T0, count: 1 });
      expect(await bucket.ingest("server", [ev("tick", T0)], [], "test-bucket")).toMatchObject({ accepted: 1 });
      expect(await bucket.ingest("server", [ev("tick", T0)], [], "test-bucket")).toMatchObject({ accepted: 1 });
      expect(await bucket.ingest("server", [ev("tick", T0)], [], "test-bucket")).toBe("rate_limited");
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts engagement updates on the server-key budget", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await harness("5");
      const update = (seq: number) => ({
        token: `pv_${"a".repeat(32)}`,
        path: "/pricing",
        seq,
        ts: T0,
        visibleMs: 1_000,
        maxDepth: 50,
        final: false,
      });
      expect(await bucket.ingestEngagement("server", [update(1), update(2)], null, null)).toMatchObject({ accepted: 2 });
      expect(await bucket.ingestEngagement("server", [update(3)], null, null)).toMatchObject({ accepted: 1 });
      expect(await bucket.ingestEngagement("server", [update(4)], null, null)).toBe("rate_limited");
    } finally {
      vi.useRealTimers();
    }
  });

  it("can be turned off or changed through the environment", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket, env } = await harness("2");
      expect(await bucket.recordIngestRejection("server", [], null, null)).toBe(true);
      expect(await bucket.recordIngestRejection("server", [], null, null)).toBe(true);
      expect(await bucket.recordIngestRejection("server", [], null, null)).toBe("rate_limited");
      env.SERVER_INGEST_RATE_LIMIT = "0";
      for (let i = 0; i < 20; i++) expect(await bucket.recordIngestRejection("server", [], null, null)).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    const env = (value?: string): ServerIngestRateEnv => ({ SERVER_INGEST_RATE_LIMIT: value });
    expect(DEFAULT_SERVER_INGEST_RATE_LIMIT).toBe(60_000);
    expect(serverIngestRateLimit({})).toBe(60_000);
    expect(serverIngestRateLimit(env("250"))).toBe(250);
    expect(serverIngestRateLimit(env("0"))).toBe(0);
    expect(serverIngestRateLimit(env("-1"))).toBe(60_000);
    expect(serverIngestRateLimit(env("soon"))).toBe(60_000);
  });
});
