import { describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import type { AlertIncident, AlertRule, AlertTransition } from "../src/alerts";
import type { AlertDestination } from "../src/alert-deliveries";
import { archiveKey, archivedNdjson, gzipLines, listArchive, type ArchiveBucket } from "../src/archive";
import type { NormalizedEvent } from "../src/validate";
import { RAW_SCAN_QUERY_ROWS } from "../src/store";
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

// Workers' keep-alive pair type is only used in the Bucket constructor; node has no global one.
(globalThis as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair = class {
  constructor(
    readonly request: string,
    readonly response: string,
  ) {}
};

const T0 = Date.UTC(2026, 11, 9, 12, 0, 0);
const MIN = 60_000;
const DAY = 86_400_000;

type StoredArchiveObject = { data: Uint8Array; meta: Record<string, string>; uploaded: Date };

/** Enough of an R2 bucket for the archive alarm, with put failure injection. */
function fakeArchiveR2() {
  let clock = 1_000;
  let putAttempts = 0;
  const failures: ("before" | "after")[] = [];
  let successesBeforeFailure = 0;
  const objects = new Map<string, StoredArchiveObject>();
  const writtenKeys: string[] = [];
  const r2 = {
    async put(key: string, data: Uint8Array | ReadableStream, opts?: { customMetadata?: Record<string, string> }) {
      putAttempts += 1;
      const failure = successesBeforeFailure > 0 ? null : (failures.shift() ?? null);
      if (successesBeforeFailure > 0) successesBeforeFailure -= 1;
      const write = async () => {
        const bytes = data instanceof ReadableStream ? new Uint8Array(await new Response(data).arrayBuffer()) : data;
        clock += 1_000;
        objects.set(key, { data: bytes, meta: opts?.customMetadata ?? {}, uploaded: new Date(clock) });
        writtenKeys.push(key);
      };
      if (failure === "before") throw new Error("injected archive put failure");
      await write();
      if (failure === "after") throw new Error("injected ambiguous archive put failure");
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
  return {
    r2: r2 as unknown as ArchiveBucket,
    objects,
    writtenKeys,
    failPut(mode: "before" | "after" = "before", afterSuccesses = 0) {
      successesBeforeFailure += afterSuccesses;
      failures.push(mode);
    },
    get putAttempts() {
      return putAttempts;
    },
  };
}

async function archivedLines(objects: Map<string, StoredArchiveObject>): Promise<{ id: number; name: string; ts: string }[]> {
  const rows: { id: number; name: string; ts: string }[] = [];
  for (const o of objects.values()) {
    const text = await new Response(new Blob([o.data as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    for (const line of text.split("\n")) if (line) rows.push(JSON.parse(line));
  }
  return rows;
}

function ev(name: string, ts: number, extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return { name, ts, ok: null, reason: null, value: null, distinctId: null, props: null, ...extra };
}

/** The worker class imports Cloudflare-only globals, which the node test project does not type. */
const BUCKET_MODULE: string = "../src/bucket";
const INDEX_MODULE: string = "../src/index";
type BucketLike = {
  create(keyHash: string, name?: string | null): Promise<boolean>;
  alarm(): Promise<void>;
  ingest(keyHash: string, events: NormalizedEvent[], anons?: (string | null)[], name?: string | null): Promise<unknown>;
  importEvents(events: NormalizedEvent[]): Promise<unknown>;
  webReportEvents(q: Record<string, unknown>): Promise<{ events: unknown[]; rawFrom: number; lostBefore: number } | null>;
  recent(q: { name: string | null; before: number | null; limit: number }): Promise<unknown>;
  setRetention(r: Record<string, number | null>): Promise<boolean>;
  setMonitoring(name: string, settings: Record<string, unknown>): Promise<unknown>;
  createAlert(id: string, body: Record<string, unknown>): Promise<AlertRule | "full" | { error: string } | null>;
  listAlertDestinations(): Promise<{ destinations: AlertDestination[]; emailAvailable: boolean } | null>;
  createAlertDestination(id: string, body: Record<string, unknown>, origin?: string): Promise<Record<string, unknown> | "full" | "not_configured" | "email_not_configured" | { error: string } | null>;
  testAlertDestination(id: string, origin?: string): Promise<Record<string, unknown> | null>;
  listAlerts(): Promise<AlertRule[] | null>;
  setAlertPaused(id: string, paused: boolean): Promise<AlertRule | null>;
  deleteEvent(name: string): Promise<unknown>;
  listAlertTransitions(q: { ruleId?: string; limit: number }): Promise<AlertTransition[] | null>;
  listAlertIncidents(q: { ruleId?: string; limit: number }): Promise<AlertIncident[] | null>;
  overview(a: { uvRange?: { from: number; to: number }; stats?: { from: number; to: number } }): Promise<{ stats?: { stats: { value: number | null }[] } | null; uvRange: { total: number; names: unknown[] } | null; uvRangeError?: { code: string; message: string } | null } | null>;
  addStat(id: string, body: Record<string, unknown>): Promise<Record<string, unknown> | "full" | { error: string } | null>;
  listStats(q: { from: number; to: number; comparison?: { mode: "previous" | "yesterday" | "lastWeek" | "weekAverage"; timeZone: string } }): Promise<{ stats: Record<string, unknown>[] } | null>;
  compareMetric(q: Record<string, unknown>): Promise<{ current: { complete: boolean } } | null>;
  byProp(q: Record<string, unknown>): Promise<{ rawFrom: number } | null>;
  propKeys(q: Record<string, unknown>): Promise<{ rawFrom: number } | null>;
  chartData(ask: Record<string, unknown>, q: Record<string, unknown>): Promise<{ charts: { data: { rawFrom: string; series: { limitedFrom?: string | null }[] } }[] } | null>;
};
async function loadBucket(): Promise<{ Bucket: new (ctx: never, env: never) => BucketLike }> {
  return (await import(BUCKET_MODULE)) as { Bucket: new (ctx: never, env: never) => BucketLike };
}

async function loadHandleRequest(): Promise<(request: Request, env: unknown, as?: unknown) => Promise<Response>> {
  return ((await import(INDEX_MODULE)) as { handleRequest: (request: Request, env: unknown, as?: unknown) => Promise<Response> }).handleRequest;
}

/** Runs the real Bucket class against node:sqlite and an in-memory alarm slot. */
async function bucketHarness(rawRetention = "90", archive?: ReturnType<typeof fakeArchiveR2>) {
  const { Bucket } = await loadBucket();
  const db = new DatabaseSync(":memory:");
  const sql = memorySql(db);
  const transaction = memoryTransaction(db);
  let alarmAt: number | null = null;
  const storage = {
    sql,
    transactionSync: transaction,
    getAlarm: async () => alarmAt,
    setAlarm: async (at: number) => {
      alarmAt = at;
    },
    deleteAlarm: async () => {
      alarmAt = null;
    },
  };
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    id: { name: "test-bucket", toString: () => "bucket-id" },
    storage,
    setWebSocketAutoResponse: () => {},
    getWebSockets: () => [],
    acceptWebSocket: () => {},
    waitUntil: (task: Promise<unknown>) => {
      tasks.push(task);
    },
  };
  const env: Record<string, unknown> = {
    RAW_RETENTION_DAYS: rawRetention,
    ADMIN_TOKEN: "test-admin-token",
    ALERTS_SECRET_KEY: "test-alert-secret",
    ...(archive
      ? {
          ARCHIVE: archive.r2,
          REGISTRY: {
            idFromName: () => "registry",
            get: () => ({ ensureArchiveGeneration: async () => true }),
          },
        }
      : {}),
  };
  const make = () => new Bucket(ctx as never, env as never);
  const bucket = make();
  await bucket.create("hash", "test-bucket");
  return { db, bucket, tasks, env, reopen: make, alarmNow: () => alarmAt, setAlarmNow: (at: number | null) => (alarmAt = at) };
}

describe("bucket alarm archiving", () => {
  it("archives out-of-order live events and old imports before purging them", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const archive = fakeArchiveR2();
      const { db, bucket } = await bucketHarness("10", archive);
      await bucket.ingest("hash", [ev("live", T0)], [], "test-bucket");
      await bucket.importEvents([ev("import", T0 - 3 * DAY)]);

      for (let day = 1; day <= 14; day++) {
        vi.setSystemTime(T0 + day * DAY);
        await bucket.alarm();
      }

      const rows = await archivedLines(archive.objects);
      expect(rows.map((row) => row.id).sort((a, b) => a - b)).toEqual([1, 2]);
      expect((db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("archives more than one batch of mixed timestamps and retries a failed put without rewriting objects", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.setSystemTime(T0);
      const archive = fakeArchiveR2();
      const { db, bucket } = await bucketHarness("1", archive);
      const count = 5_100;
      const newest = T0 - 2 * DAY;
      const middle = T0 - 3 * DAY;
      const oldest = T0 - 4 * DAY;
      db.prepare(
        `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
         INSERT INTO events (id, ts, received_at, name)
         SELECT x, CASE x % 3 WHEN 0 THEN ? + x WHEN 1 THEN ? + x ELSE ? + x END, ?, 'bulk' FROM seq`,
      ).run(count, newest, middle, oldest, T0 - DAY);
      db.prepare(`UPDATE meta SET v = ? WHERE k = 'events_next_id'`).run(String(count + 1));

      archive.failPut("before", 1);
      await bucket.alarm();
      expect((db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n).toBeGreaterThan(0);
      expect(archive.putAttempts).toBeGreaterThan(1);

      await bucket.alarm();
      const rows = await archivedLines(archive.objects);
      const ids = rows.map((row) => row.id);
      expect(new Set(ids).size).toBe(count);
      expect(ids).toHaveLength(count);
      expect((db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n).toBe(0);
      // Rows of a day whose object write succeeded are not written again when a later day's put fails.
      expect(new Set(archive.writtenKeys).size).toBe(archive.writtenKeys.length);
      expect(archive.writtenKeys.every((key) => /-[0-9a-f]{32}\.ndjson\.gz$/.test(key))).toBe(true);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("deduplicates overlapping objects when an ambiguously successful put is retried", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.setSystemTime(T0);
      const archive = fakeArchiveR2();
      const { db, bucket } = await bucketHarness("10", archive);
      await bucket.importEvents([ev("first", T0 - 2 * DAY), ev("second", T0 - 2 * DAY + 1)]);
      vi.setSystemTime(T0 + 11 * DAY);

      // The object reached R2 but the write outcome did not, so neither row may be marked yet.
      archive.failPut("after");
      await bucket.alarm();
      expect(archive.objects.size).toBe(1);
      expect((db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n).toBe(2);

      // Another expired row joins the retry, so its object overlaps the first without replacing it.
      db.prepare(`INSERT INTO events (id, ts, received_at, name) VALUES (3, ?, ?, 'third')`).run(T0 - 2 * DAY + 2, T0 + 11 * DAY);
      db.prepare(`UPDATE meta SET v = '4' WHERE k = 'events_next_id'`).run();
      await bucket.alarm();
      expect(archive.objects.size).toBe(2);
      expect((db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n).toBe(0);

      const generation = (db.prepare(`SELECT v FROM meta WHERE k = 'generation'`).get() as { v: string }).v;
      const from = T0 - 3 * DAY;
      const to = T0 + 12 * DAY;
      const objects = await listArchive(archive.r2, "test-bucket", generation, from, to);
      const text = await new Response(archivedNdjson(archive.r2, objects, { name: null, where: [], from, to })).text();
      const ids = text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { id: number }).id);
      expect(ids).toEqual([1, 2, 3]);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("rescues unarchived rows below a legacy archive watermark instead of deleting them", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const archive = fakeArchiveR2();
      const { db, bucket } = await bucketHarness("10", archive);
      await bucket.ingest("hash", [ev("live", T0)], [], "test-bucket");
      await bucket.importEvents([ev("import", T0 - 3 * DAY)]);
      const generation = (db.prepare(`SELECT v FROM meta WHERE k = 'generation'`).get() as { v: string }).v;
      const oldTs = new Date(T0 - 3 * DAY).toISOString();
      const alreadyArchived = {
        id: 2,
        ts: oldTs,
        receivedAt: new Date(T0).toISOString(),
        name: "import",
        ok: null,
        reason: null,
        value: null,
        distinctId: null,
        visitor: null,
        props: null,
        web: null,
      };
      await archive.r2.put(
        archiveKey("test-bucket", generation, oldTs.slice(0, 10), 2, 2),
        await gzipLines([JSON.stringify(alreadyArchived)]),
        { customMetadata: { events: "1", first: oldTs, last: oldTs, generation } },
      );
      db.prepare(`INSERT INTO meta (k, v) VALUES ('archived_id', '2') ON CONFLICT (k) DO UPDATE SET v = excluded.v`).run();

      vi.setSystemTime(T0 + 11 * DAY);
      await bucket.alarm();
      expect((db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n).toBe(0);

      const from = T0 - 4 * DAY;
      const to = T0 + DAY;
      const objects = await listArchive(archive.r2, "test-bucket", generation, from, to);
      const text = await new Response(archivedNdjson(archive.r2, objects, { name: null, where: [], from, to })).text();
      const ids = text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { id: number }).id);
      expect(ids.sort((a, b) => a - b)).toEqual([1, 2]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("bucket alarm with alerts", () => {
  it("reports email availability and refuses only new email destinations when it is missing", async () => {
    const { bucket, env } = await bucketHarness();
    env.EMAIL = { send: async () => ({ ok: true }) };
    env.ALERTS_EMAIL_FROM = "alerts@example.com";
    const workerEnv = {
      ADMIN_TOKEN: "unused",
      BUCKET: { idFromName: (name: string) => name, get: () => bucket },
      REGISTRY: { idFromName: () => "registry", get: () => ({ ensureArchiveGeneration: async () => true }) },
    };
    const handleRequest = await loadHandleRequest();
    const as = { kind: "admin", tenancy: { kind: "system" } };
    const call = (method: string, path: string, body?: unknown) =>
      handleRequest(new Request(`http://test${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), workerEnv, as);
    const destinationBody = { kind: "email", label: "Operations email", email: "ops@example.com" };

    const available = await call("GET", "/v1/buckets/test-bucket/alerts/destinations");
    expect(available.status).toBe(200);
    expect(await available.json()).toMatchObject({ emailAvailable: true, destinations: [] });
    const created = await call("POST", "/v1/buckets/test-bucket/alerts/destinations", destinationBody);
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { id: string };
    expect(JSON.stringify(createdBody)).not.toContain("alerts@example.com");

    // Losing either half of the configuration afterwards does not hide or freeze the row.
    env.ALERTS_EMAIL_FROM = "not an address";
    const unavailable = await call("GET", "/v1/buckets/test-bucket/alerts/destinations");
    expect(unavailable.status).toBe(200);
    const unavailableBody = await unavailable.json();
    expect(unavailableBody).toMatchObject({ emailAvailable: false, destinations: [{ id: createdBody.id, kind: "email" }] });
    expect(JSON.stringify(unavailableBody)).not.toContain("not an address");

    const refused = await call("POST", "/v1/buckets/test-bucket/alerts/destinations", { ...destinationBody, label: "Another" });
    expect(refused.status).toBe(503);
    const refusedBody = await refused.json();
    expect(refusedBody).toMatchObject({
      error: {
        code: "email_not_configured",
        message: "Email alert destinations need the EMAIL binding and a valid ALERTS_EMAIL_FROM sender address",
      },
    });
    expect(JSON.stringify(refusedBody)).not.toContain("not an address");

    const tested = await call("POST", `/v1/buckets/test-bucket/alerts/destinations/${createdBody.id}/test`);
    expect(tested.status).toBe(200);
    expect(await tested.json()).toMatchObject({ ok: false, error: "email_not_configured", retryable: true });

    const patched = await call("PATCH", `/v1/buckets/test-bucket/alerts/destinations/${createdBody.id}`, { label: "Still editable", email: "alerts@example.org" });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ label: "Still editable", target: "a…@example.org" });
    expect((await call("DELETE", `/v1/buckets/test-bucket/alerts/destinations/${createdBody.id}`)).status).toBe(200);
  });

  it("wakes an idle bucket at the earliest alert deadline and fires once", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket, alarmNow } = await bucketHarness();
      const created = await bucket.createAlert("al_idle", { label: "Silent worker", name: "heartbeat", condition: "noData", window: "15m" });
      expect(created).toMatchObject({ id: "al_idle", state: "healthy" });
      expect(alarmNow()).toBe(T0 + 1000);

      // The prompt first check sees silence shorter than the window and schedules the exact deadline.
      vi.setSystemTime(T0 + 1000);
      await bucket.alarm();
      expect((await bucket.listAlerts())![0]).toMatchObject({ state: "healthy", nextEvaluationAt: new Date(T0 + 15 * MIN).toISOString() });
      expect(alarmNow()).toBe(T0 + 15 * MIN);

      // No events ever arrived; the idle alarm still fires the rule.
      vi.setSystemTime(T0 + 15 * MIN);
      await bucket.alarm();
      expect((await bucket.listAlerts())![0]).toMatchObject({ state: "firing" });
      expect((await bucket.listAlertTransitions({ ruleId: "al_idle", limit: 10 }))!.map((t) => t.kind)).toEqual(["firing"]);
      expect(alarmNow()).toBe(T0 + 15 * MIN + MIN);

      // Running the same alarm again at the same time is a duplicate and adds nothing.
      await bucket.alarm();
      expect((await bucket.listAlertTransitions({ ruleId: "al_idle", limit: 10 }))).toHaveLength(1);
      expect((await bucket.listAlertIncidents({ ruleId: "al_idle", limit: 10 }))).toHaveLength(1);

      // Pausing leaves no alert deadline; the bucket has nothing else in a hurry to do.
      await bucket.setAlertPaused("al_idle", true);
      expect(await bucket.listAlerts().then((list) => list![0]!.paused)).toBe(true);
      expect((await bucket.listAlerts())![0]!.nextEvaluationAt).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits a full window after deleting an event's data before firing noData", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness();
      await bucket.createAlert("al_deleted", { label: "Silent worker", name: "heartbeat", condition: "noData", window: "15m" });
      const deletedAt = T0 + 20 * MIN;
      await bucket.ingest("hash", [ev("heartbeat", deletedAt)], [], "test-bucket");
      vi.setSystemTime(deletedAt);
      await bucket.deleteEvent("heartbeat");
      expect((await bucket.listAlerts())![0]).toMatchObject({
        state: "healthy",
        silenceFrom: new Date(deletedAt).toISOString(),
        nextEvaluationAt: new Date(deletedAt + 1000).toISOString(),
      });

      vi.setSystemTime(deletedAt + 1000);
      await bucket.alarm();
      expect((await bucket.listAlerts())![0]).toMatchObject({
        state: "healthy",
        nextEvaluationAt: new Date(deletedAt + 15 * MIN).toISOString(),
      });
      expect(await bucket.listAlertTransitions({ ruleId: "al_deleted", limit: 10 })).toEqual([]);

      vi.setSystemTime(deletedAt + 15 * MIN - 1);
      await bucket.alarm();
      expect(await bucket.listAlertTransitions({ ruleId: "al_deleted", limit: 10 })).toEqual([]);
      vi.setSystemTime(deletedAt + 15 * MIN);
      await bucket.alarm();
      expect((await bucket.listAlerts())![0]).toMatchObject({ state: "firing" });
      expect((await bucket.listAlertTransitions({ ruleId: "al_deleted", limit: 10 }))!.map((t) => t.kind)).toEqual(["firing"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers an open noData incident on the check after its event data is deleted", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness();
      await bucket.createAlert("al_del_inc", { label: "Silent worker", name: "heartbeat", condition: "noData", window: "15m" });
      vi.setSystemTime(T0 + 1000);
      await bucket.alarm();
      vi.setSystemTime(T0 + 15 * MIN);
      await bucket.alarm();
      const firing = (await bucket.listAlerts())![0]!;
      expect(firing).toMatchObject({ state: "firing" });
      const incident = firing.incidentId!;

      const deletedAt = T0 + 20 * MIN;
      vi.setSystemTime(deletedAt);
      await bucket.deleteEvent("heartbeat");
      vi.setSystemTime(deletedAt + 1000);
      await bucket.alarm();
      expect((await bucket.listAlerts())![0]).toMatchObject({
        state: "recovered",
        incidentId: null,
        nextEvaluationAt: new Date(deletedAt + 15 * MIN).toISOString(),
      });
      expect((await bucket.listAlertTransitions({ ruleId: "al_del_inc", limit: 10 }))!.map((t) => t.kind)).toEqual(["recovered", "firing"]);
      expect((await bucket.listAlertIncidents({ ruleId: "al_del_inc", limit: 10 }))![0]).toMatchObject({ id: incident, status: "recovered" });

      vi.setSystemTime(deletedAt + 15 * MIN);
      await bucket.alarm();
      expect((await bucket.listAlerts())![0]).toMatchObject({ state: "firing" });
      expect((await bucket.listAlertTransitions({ ruleId: "al_del_inc", limit: 10 }))!.map((t) => t.kind)).toEqual(["firing", "recovered", "firing"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves archive and retention work while evaluating alerts and schedules both deadlines", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket, alarmNow } = await bucketHarness("1");
      await bucket.setRetention({ raw: 1, "5m": 1, "1h": 1, "1d": 1 });
      await bucket.ingest("hash", [ev("old_event", T0)], [], "test-bucket");
      expect((await bucket.recent({ name: "old_event", before: null, limit: 10 }))).toHaveLength(1);
      await bucket.createAlert("al_ret", { label: "Silent", name: "heartbeat", condition: "noData", window: "15m" });

      // Two days later the alarm still purges expired raw events and fires the alert in one run.
      const later = T0 + 2 * 86_400_000;
      vi.setSystemTime(later);
      await bucket.alarm();
      expect((await bucket.recent({ name: "old_event", before: null, limit: 10 }))).toEqual([]);
      expect((await bucket.listAlerts())![0]!.state).toBe("firing");
      // The next wake is the alert cadence (1 minute), earlier than the retention schedule.
      expect(alarmNow()).toBe(later + MIN);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the bucket's resolved raw retention when evaluating filtered alerts", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness("2");
      const DAY = 86_400_000;
      await bucket.importEvents(
        Array.from({ length: 10 }, (_, day) =>
          Array.from({ length: 10 }, (_, i) => ev("signup", T0 - day * DAY - (i + 1) * 1000, { props: { plan: "pro" } })),
        ).flat(),
      );
      await bucket.createAlert("al_pro", {
        label: "Few pro signups",
        name: "signup",
        condition: "below",
        metric: "total",
        threshold: 50,
        window: "7d",
        where: { plan: "pro" },
      });
      await bucket.alarm();
      vi.setSystemTime(T0 + MIN);
      await bucket.alarm();
      expect((await bucket.listAlerts())![0]).toMatchObject({
        state: "healthy",
        lastError: "incomplete_data",
      });
      expect(await bucket.listAlertTransitions({ ruleId: "al_pro", limit: 10 })).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not count a filtered alert window as zero when raw retention is zero", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness("0");
      await bucket.createAlert("al_no_raw", {
        label: "Few pro signups",
        name: "signup",
        condition: "below",
        metric: "total",
        threshold: 5,
        window: "5m",
        where: { plan: "pro" },
      });
      vi.setSystemTime(T0 + MIN);
      await bucket.alarm();
      expect((await bucket.listAlerts())![0]).toMatchObject({
        state: "healthy",
        lastError: "incomplete_data",
      });
      expect(await bucket.listAlertTransitions({ ruleId: "al_no_raw", limit: 10 })).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses aligned exact windows for metric alerts when raw events are not kept", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness("0");
      await bucket.createAlert("al_win", {
        label: "High",
        name: "hit",
        condition: "above",
        metric: "total",
        threshold: 49,
        window: "5m",
      });
      const now = T0 + 3 * MIN;
      vi.setSystemTime(now);
      const events: NormalizedEvent[] = [];
      for (let t = T0 - 10 * MIN; t < now; t += 6_000) events.push(ev("hit", t));
      await bucket.ingest("hash", events, [], "test-bucket");
      await bucket.alarm();
      expect((await bucket.listAlerts())![0]).toMatchObject({
        state: "firing",
        lastObservedValue: 50,
        lastError: null,
      });
      expect(await bucket.listAlertTransitions({ ruleId: "al_win", limit: 10 })).toMatchObject([
        {
          kind: "firing",
          observedValue: 50,
          sampleCount: 50,
          windowFrom: new Date(T0 - 5 * MIN).toISOString(),
          windowTo: new Date(T0).toISOString(),
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a retention deadline when it is earlier than the next alert check", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket, alarmNow } = await bucketHarness("1");
      const heap = await bucket.ingest("hash", [ev("tick", T0)], [], "test-bucket");
      expect(heap).toMatchObject({ accepted: 1 });
      await bucket.setRetention({ raw: 1, "5m": 1, "1h": 1, "1d": 1 });
      // A noData alert with a long window (7 days) next wakes at its deadline; the bucket's
      // retention deadline and short-lived active-state wake must still be kept if earlier.
      await bucket.createAlert("al_long", { label: "Long silence", name: "heartbeat", condition: "noData", window: "7d" });
      const first = alarmNow()!;
      expect(first).toBe(T0 + 1000);
      vi.setSystemTime(T0 + 1000);
      await bucket.alarm();
      const afterFirst = alarmNow()!;
      // Purge of raw events is at least 1 day away; active state wake is an hour away, so the
      // earliest retained deadline is one hour (the active-state keep-alive), not 7 days.
      expect(afterFirst).toBe(T0 + 1000 + 60 * MIN);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reschedules stale gauge alerts when a freshness monitor is changed", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket, alarmNow } = await bucketHarness();
      await bucket.ingest("hash", [ev("pool", T0, { type: "gauge", value: 1 })], [], "test-bucket");
      await bucket.setMonitoring("pool", { expectedIntervalMs: 60 * MIN, graceMs: 0, type: "gauge" });
      await bucket.createAlert("al_gauge", { label: "Stale pool", name: "pool", condition: "staleGauge", window: "1m" });
      vi.setSystemTime(T0 + 1000);
      await bucket.alarm();
      expect((await bucket.listAlerts())![0]).toMatchObject({ state: "healthy", nextEvaluationAt: new Date(T0 + 60 * MIN).toISOString() });
      expect(alarmNow()).toBe(T0 + 60 * MIN);

      // A manager tightens the monitor: the stale deadline moves earlier and the alarm follows.
      await bucket.setMonitoring("pool", { expectedIntervalMs: 5 * MIN, graceMs: 0, type: "gauge" });
      // The monitor's staleAt is based on the stored lastSeenAt (T0), which is already in the past
      // relative to the new interval, so next check is due promptly.
      expect(alarmNow()!).toBeLessThan(T0 + 60 * MIN);
      expect((await bucket.listAlerts())![0]!.nextEvaluationAt).not.toBe(new Date(T0 + 60 * MIN).toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps retention alarms running when the alert store itself fails", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.setSystemTime(T0);
      const { db, bucket, alarmNow } = await bucketHarness("1");
      await bucket.setRetention({ raw: 1, "5m": 1, "1h": 1, "1d": 1 });
      await bucket.ingest("hash", [ev("old_event", T0)], [], "test-bucket");
      const later = T0 + 2 * 86_400_000;
      // A recent event survives the purge and gives retention a future expiry to schedule.
      await bucket.ingest("hash", [ev("kept_event", later - 60 * MIN)], [], "test-bucket");
      db.exec(`DROP TABLE alerts`);
      vi.setSystemTime(later);
      await bucket.alarm();
      expect((await bucket.recent({ name: "old_event", before: null, limit: 10 }))).toEqual([]);
      expect((await bucket.recent({ name: "kept_event", before: null, limit: 10 }))).toHaveLength(1);
      // Retention expiry was still scheduled even though alert evaluation and scheduling failed.
      expect(alarmNow()).not.toBeNull();
      expect(alarmNow()!).toBeGreaterThan(later);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps delivery ids across a restart and cancels stale firing retries on recovery", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    try {
      vi.setSystemTime(T0);
      const first = await bucketHarness();
      const destination = await first.bucket.createAlertDestination("ad_hook", {
        kind: "webhook",
        label: "Operations",
        url: "https://hooks.example.com/opencounter",
        secret: "webhook-secret",
      });
      expect(destination).toMatchObject({ id: "ad_hook", kind: "webhook" });
      const created = await first.bucket.createAlert("al_delivery", {
        label: "Silent worker",
        name: "heartbeat",
        condition: "noData",
        window: "15m",
        destinationIds: ["ad_hook"],
      });
      expect(created).toMatchObject({ id: "al_delivery" });
      const queueRows = () => first.db.prepare(`SELECT * FROM alert_deliveries ORDER BY seq`).all() as Record<string, unknown>[];
      expect(queueRows()).toEqual([]);

      // Fire on an idle bucket. The first transport failure is queued for retry with the same id.
      let status = 503;
      const calls: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown>, headers: new Headers(init?.headers) });
        return new Response(null, { status });
      });
      vi.setSystemTime(T0 + 15 * MIN);
      await first.bucket.alarm();
      await Promise.all(first.tasks.splice(0));
      const firingRows = queueRows();
      expect(firingRows).toHaveLength(1);
      expect(firingRows[0]).toMatchObject({ kind: "firing", status: "pending", attempts: 1, response_status: 503 });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.body).toMatchObject({ transition: "firing", bucket: "test-bucket" });

      // Restart the Durable Object over the same storage; the retry reuses the stable delivery id.
      const { Bucket } = await loadBucket();
      let alarmAt: number | null = T0 + 15 * MIN + 30_000;
      const restartedTasks: Promise<unknown>[] = [];
      const restarted: BucketLike = new Bucket(
        {
          id: { name: "test-bucket", toString: () => "bucket-id" },
          storage: {
            sql: memorySql(first.db),
            transactionSync: memoryTransaction(first.db),
            getAlarm: async () => alarmAt,
            setAlarm: async (at: number) => {
              alarmAt = at;
            },
          },
          setWebSocketAutoResponse: () => {},
          getWebSockets: () => [],
          waitUntil: (task: Promise<unknown>) => {
            restartedTasks.push(task);
          },
        } as never,
        { RAW_RETENTION_DAYS: "90", ADMIN_TOKEN: "test-admin-token", ALERTS_SECRET_KEY: "test-alert-secret" } as never,
      );
      vi.setSystemTime(T0 + 15 * MIN + 30_000);
      await restarted.alarm();
      await Promise.all(restartedTasks.splice(0));
      expect(calls).toHaveLength(2);
      expect(calls[1]!.body.deliveryId).toBe(calls[0]!.body.deliveryId);
      expect(queueRows()[0]).toMatchObject({ kind: "firing", status: "pending", attempts: 2 });

      // A heartbeat recovers the incident before the next firing retry. Recovery is delivered and
      // the obsolete firing retry stays cancelled instead of arriving after it.
      vi.setSystemTime(T0 + 15 * MIN + 31_000);
      await restarted.ingest("hash", [ev("heartbeat", T0 + 15 * MIN + 31_000)], [], "test-bucket");
      status = 200;
      vi.setSystemTime(T0 + 15 * MIN + 60_000);
      await restarted.alarm();
      await Promise.all(restartedTasks.splice(0));
      const rows = queueRows();
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.kind === "firing")).toMatchObject({ status: "cancelled", error: "superseded_by_recovery", attempts: 2 });
      expect(rows.find((row) => row.kind === "recovered")).toMatchObject({ status: "succeeded", attempts: 1, response_status: 200 });
      expect(calls).toHaveLength(3);
      expect(calls[2]!.body).toMatchObject({ transition: "recovered", incidentId: calls[0]!.body.incidentId });
      expect(calls[2]!.body.deliveryId).not.toBe(calls[0]!.body.deliveryId);
      expect(calls.filter((call) => call.body.transition === "firing")).toHaveLength(2);
      expect(calls.filter((call) => call.body.transition === "recovered")).toHaveLength(1);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
      vi.useRealTimers();
    }
  });

  it("finishes alert evaluation without waiting for a slow notification transport", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    try {
      vi.setSystemTime(T0);
      const { bucket, tasks, db } = await bucketHarness();
      await bucket.createAlertDestination("ad_slow", {
        kind: "webhook",
        label: "Slow operations",
        url: "https://hooks.example.com/slow",
        secret: "webhook-secret",
      });
      await bucket.createAlert("al_slow", { label: "Silent worker", name: "heartbeat", condition: "noData", window: "15m", destinationIds: ["ad_slow"] });
      let release!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        release = resolve;
      });
      vi.stubGlobal("fetch", () => pending);

      vi.setSystemTime(T0 + 15 * MIN);
      await bucket.alarm();
      // The alarm is done and the delivery is only a background task while the transport is still open.
      expect(tasks).toHaveLength(1);
      expect(db.prepare(`SELECT status, attempts FROM alert_deliveries`).all()[0]).toMatchObject({ status: "pending", attempts: 0 });

      release(new Response(null, { status: 200 }));
      await Promise.all(tasks.splice(0));
      expect(db.prepare(`SELECT status, attempts FROM alert_deliveries`).all()[0]).toMatchObject({ status: "succeeded", attempts: 1 });
    } finally {
      vi.stubGlobal("fetch", originalFetch);
      vi.useRealTimers();
    }
  });

  it("does not wake again and again while a notification is in flight, and follows up when it ends", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    try {
      vi.setSystemTime(T0);
      const { bucket, tasks, db, alarmNow } = await bucketHarness();
      await bucket.createAlertDestination("ad_slow", { kind: "webhook", label: "Slow", url: "https://hooks.example.com/slow", secret: "webhook-secret" });
      // Paused below, so only the delivery needs the alarm.
      await bucket.createAlert("al_slow", { label: "Silent worker", name: "heartbeat", condition: "noData", window: "15m", destinationIds: ["ad_slow"] });
      const held: ((response: Response) => void)[] = [];
      vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => held.push(resolve)));
      const at = T0 + 15 * MIN;
      vi.setSystemTime(at);
      await bucket.alarm();
      await bucket.setAlertPaused("al_slow", true);
      await vi.waitFor(() => expect(held).toHaveLength(1));
      // Not at + 1s: the next look is the one for attempts lost with the object.
      expect(alarmNow()).toBe(at + MIN);

      // Waking early does not send it twice or shorten the wait.
      vi.setSystemTime(at + 1_000);
      await bucket.alarm();
      expect(held).toHaveLength(1);
      expect(alarmNow()).toBe(at + 1_000 + MIN);

      // A failure schedules its own retry as soon as it is known.
      vi.setSystemTime(at + 2_000);
      held[0]!(new Response(null, { status: 500 }));
      await Promise.all(tasks.splice(0));
      const row = db.prepare(`SELECT next_attempt_at FROM alert_deliveries`).all()[0] as { next_attempt_at: number };
      expect(row.next_attempt_at).toBe(at + 32_000);
      expect(alarmNow()).toBe(at + 32_000);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
      vi.useRealTimers();
    }
  });

  it("limits test notifications per bucket and says when to retry", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness();
      await bucket.createAlertDestination("ad_hook", { kind: "webhook", label: "Ops", url: "https://hooks.example.com/ops", secret: "webhook-secret" });
      let sent = 0;
      vi.stubGlobal("fetch", async () => {
        sent++;
        return new Response(null, { status: 200 });
      });
      // Unknown destinations send nothing, so they do not count.
      for (let i = 0; i < 12; i++) expect(await bucket.testAlertDestination("ad_missing")).toBeNull();
      const results = await Promise.all(Array.from({ length: 12 }, () => bucket.testAlertDestination("ad_hook")));
      expect(results.filter((r) => r!.ok)).toHaveLength(10);
      vi.setSystemTime(T0 + 15_000);
      expect(await bucket.testAlertDestination("ad_hook")).toEqual({ rateLimited: true, retryAfterMs: 45_000 });
      expect(sent).toBe(10);
      vi.setSystemTime(T0 + MIN);
      expect(await bucket.testAlertDestination("ad_hook")).toMatchObject({ ok: true });
    } finally {
      vi.stubGlobal("fetch", originalFetch);
      vi.useRealTimers();
    }
  });

  it("persists alert history and recovers after the Durable Object restarts", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const first = await bucketHarness();
      await first.bucket.createAlert("al_restart", { label: "High pool", name: "pool", condition: "above", metric: "lastValue", threshold: 10, window: "1m" });
      await first.bucket.ingest("hash", [ev("pool", T0, { type: "gauge", value: 20 })], [], "test-bucket");
      vi.setSystemTime(T0 + MIN);
      await first.bucket.alarm();
      const incident = (await first.bucket.listAlerts())![0]!.incidentId;
      expect(incident).toMatch(/^inc_/);

      // A fresh Bucket over the same storage has the persisted state and next deadline.
      const { Bucket } = await loadBucket();
      let alarmAt: number | null = T0 + MIN;
      const restarted: BucketLike = new Bucket(
        {
          id: { name: "test-bucket", toString: () => "bucket-id" },
          storage: {
            sql: memorySql(first.db),
            transactionSync: (fn: () => unknown) => fn(),
            getAlarm: async () => alarmAt,
            setAlarm: async (at: number) => {
              alarmAt = at;
            },
          },
          setWebSocketAutoResponse: () => {},
          getWebSockets: () => [],
        } as never,
        { RAW_RETENTION_DAYS: "90" } as never,
      );
      expect((await restarted.listAlerts())![0]).toMatchObject({ state: "firing", incidentId: incident });
      await restarted.ingest("hash", [ev("pool", T0 + 2 * MIN, { type: "gauge", value: 1 })], [], "test-bucket");
      vi.setSystemTime(T0 + 3 * MIN);
      await restarted.alarm();
      expect((await restarted.listAlerts())![0]!.state).toBe("recovered");
      expect(await restarted.listAlertTransitions({ ruleId: "al_restart", limit: 10 }).then((list) => list!.map((t) => t.kind))).toEqual([
        "recovered",
        "firing",
      ]);
      expect(await restarted.listAlertIncidents({ ruleId: "al_restart", limit: 10 }).then((list) => list![0]!.id)).toBe(incident);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("raw coverage at the retention edge", () => {
  const DAY = 86_400_000;
  const from = T0 - 60 * DAY;
  const read = async (bucket: BucketLike, start = from) =>
    (await bucket.webReportEvents({ from: start, to: Date.now(), limit: 100, maxBytes: 1_000_000, fields: { web: [], props: [], visitors: true }, scan: true }))!;
  const view = (ts: number) => ev("$pv", ts);

  it("remembers what was purged when raw retention is raised afterwards", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness();
      await bucket.setRetention({ raw: 90 });
      await bucket.importEvents([view(T0 - 5 * DAY), view(T0 - 3 * DAY), view(T0 - 1000)]);
      expect(await read(bucket)).toMatchObject({ rawFrom: from, lostBefore: 0 });

      await bucket.setRetention({ raw: 1 });
      await bucket.alarm();
      await bucket.setRetention({ raw: 90 });
      // Nothing was archived either, so no archive may fill the range.
      const after = await read(bucket);
      expect(after.events).toHaveLength(1);
      expect(after).toMatchObject({ rawFrom: T0 - 3 * DAY + 1, lostBefore: T0 - 3 * DAY + 1 });
      expect(await read(bucket, T0 - 2 * DAY)).toMatchObject({ rawFrom: T0 - 2 * DAY });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps raw purged under a legacy archive watermark uncertain for report scans", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const archive = fakeArchiveR2();
      const { db, bucket, reopen } = await bucketHarness("10", archive);
      await bucket.importEvents([view(T0 - 2 * DAY), view(T0 - DAY)]);
      const purged = T0 - DAY + 1;
      db.prepare(`INSERT INTO meta (k, v) VALUES ('archived_id', '2') ON CONFLICT (k) DO UPDATE SET v = excluded.v`).run();
      db.prepare(`UPDATE meta SET v = ? WHERE k = 'purged_raw'`).run(String(purged));
      db.prepare(`UPDATE meta SET v = '0' WHERE k = 'lost_raw'`).run();
      db.exec(`DROP INDEX events_archived_ts_id`);
      db.exec(`ALTER TABLE events DROP COLUMN archived`);

      const upgraded = reopen();
      expect(await read(upgraded)).toMatchObject({ lostBefore: purged });
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts events never stored raw as missing", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness();
      await bucket.setRetention({ raw: 0 });
      await bucket.ingest("hash", [view(T0 - 1000)], [null]);
      await bucket.setRetention({ raw: 90 });
      expect(await read(bucket)).toMatchObject({ events: [], rawFrom: T0 - 999, lostBefore: T0 - 999 });

      // An import older than raw retention reaches the counts only.
      const other = (await bucketHarness()).bucket;
      await other.setRetention({ raw: 7 });
      await other.importEvents([view(T0 - 20 * DAY)]);
      await other.setRetention({ raw: 90 });
      expect(await read(other)).toMatchObject({ rawFrom: T0 - 20 * DAY + 1, lostBefore: T0 - 20 * DAY + 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a recorded raw gap inside the request clock edge", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness();
      await bucket.setRetention({ raw: 0 });
      vi.setSystemTime(T0 + 4999);
      await bucket.ingest("hash", [view(T0 + 4999)], [null]);
      await bucket.setRetention({ raw: 1 });
      vi.setSystemTime(T0 + DAY + 37);
      expect(await read(bucket, T0)).toMatchObject({ rawFrom: T0 + 5000, lostBefore: T0 + 5000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("covers a full-retention report within the request clock edge without reading the archive", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness();
      const workerNow = T0 + 200;
      const to = workerNow + 1;
      const from = to - 90 * DAY;
      vi.setSystemTime(workerNow);
      const readRaw = bucket.webReportEvents.bind(bucket);
      bucket.webReportEvents = async (q) => {
        vi.setSystemTime(workerNow + 37);
        return readRaw(q);
      };
      let lists = 0;
      const r2 = {
        list: async () => {
          lists++;
          return { objects: [], truncated: false };
        },
      };
      const registry = { ensureArchiveGeneration: async () => true };
      const env = {
        ADMIN_TOKEN: "unused",
        BUCKET: { idFromName: (name: string) => name, get: () => bucket },
        REGISTRY: { idFromName: () => "registry", get: () => registry },
        ARCHIVE: r2,
      };
      const handleRequest = await loadHandleRequest();
      const res = await handleRequest(new Request("http://test/v1/buckets/test-bucket/web/report?range=90d&interval=1d"), env, {
        kind: "admin",
        tenancy: { kind: "system" },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        coverage: { start: new Date(from).toISOString(), complete: true, rawFrom: new Date(from).toISOString(), rawGap: null, archive: { used: false, objects: 0 } },
      });
      expect(lists).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still reports a full-retention gap beyond the request clock edge", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness();
      const workerNow = T0 + 200;
      const from = workerNow - 90 * DAY;
      const readRaw = () => bucket.webReportEvents({ from, to: workerNow, limit: 100, maxBytes: 1_000_000, fields: { web: [], props: [], visitors: true }, scan: true });
      vi.setSystemTime(workerNow + 10_000);
      expect((await readRaw())!.rawFrom).toBe(from);
      vi.setSystemTime(workerNow + 10_001);
      expect((await readRaw())!.rawFrom).toBe(from + 10_001);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts exact range visitors within the same request clock edge", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness("1");
      const at = T0 + 30 * MIN;
      vi.setSystemTime(at);
      await bucket.ingest("hash", [ev("signup", at, { distinctId: "user-1" })], [null], "test-bucket");
      const workerNow = T0 + 60 * MIN + 200;
      const from = workerNow - DAY;
      vi.setSystemTime(workerNow + 37);
      const out = await bucket.overview({ uvRange: { from, to: workerNow } });
      expect(out?.uvRange).toMatchObject({ total: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports filtered property and chart coverage within the same request clock edge", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness("1");
      const at = T0 + 30 * MIN;
      vi.setSystemTime(at);
      await bucket.ingest("hash", [ev("signup", at, { props: { plan: "pro" } })], [null], "test-bucket");
      const workerNow = T0 + 60 * MIN + 200;
      const from = workerNow - DAY;
      vi.setSystemTime(workerNow + 37);
      const q = { name: "signup", key: "plan", from, to: workerNow, limit: 10 };
      expect((await bucket.byProp(q))?.rawFrom).toBe(from);
      expect((await bucket.propKeys(q))?.rawFrom).toBe(from);
      const chart = await bucket.chartData(
        {
          ids: [],
          charts: [
            {
              title: "Signups",
              kind: "line",
              series: [{ name: "signup", metric: "total", where: { plan: "pro" }, status: "all", label: null, color: null, axis: "left", groupBy: null, topN: 5 }],
            },
          ],
        },
        { from, to: workerNow, interval: "1h", offsetMinutes: 0 },
      );
      expect(chart?.charts[0]?.data.rawFrom).toBe(new Date(from).toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not limit a filtered chart whose range equals raw retention when the clocks are read apart", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const first = (await bucketHarness("30")).bucket;
      const second = (await bucketHarness("30")).bucket;
      const at = T0 + 30 * MIN;
      vi.setSystemTime(at);
      for (const bucket of [first, second]) {
        await bucket.ingest("hash", [ev("signup", at, { props: { plan: "pro" } })], [null], "test-bucket");
      }
      const workerNow = T0 + 60 * MIN;
      const from = workerNow - 30 * DAY;
      const series = { name: "signup", metric: "total" as const, where: { plan: "pro" }, status: "all" as const, label: null, color: null, axis: "left" as const, groupBy: null, topN: 5 };
      const limitedFrom = async (bucket: typeof first, start: number) => {
        const out = await bucket.chartData(
          { ids: [], charts: [{ title: "Signups", kind: "line", series: [series] }] },
          { from: start, to: workerNow, interval: "1d", offsetMinutes: 0 },
        );
        return out?.charts[0]?.data.series[0]?.limitedFrom;
      };

      // A project chart asks each bucket with the same range, and each reads its own clock.
      vi.setSystemTime(workerNow + 4);
      expect(await limitedFrom(first, from)).toBeNull();
      vi.setSystemTime(workerNow + 80);
      expect(await limitedFrom(second, from)).toBeNull();

      // A range that starts a day before retention is still limited, in both buckets.
      const cutoff = new Date(workerNow + 80 - 30 * DAY).toISOString();
      expect(await limitedFrom(first, from - DAY)).toBe(cutoff);
      expect(await limitedFrom(second, from - DAY)).toBe(cutoff);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a filtered metric comparison complete within the same request clock edge", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { bucket } = await bucketHarness("1");
      const at = T0 + 30 * MIN;
      vi.setSystemTime(at);
      await bucket.ingest("hash", [ev("signup", at, { props: { plan: "pro" } })], [null], "test-bucket");
      const workerNow = T0 + 60 * MIN + 200;
      const from = workerNow - DAY;
      vi.setSystemTime(workerNow + 37);
      const out = await bucket.compareMetric({
        name: "signup",
        where: [{ key: "plan", value: "pro" }],
        status: "all",
        metric: "total",
        from,
        to: workerNow,
        comparison: { mode: "previous", timeZone: "UTC" },
      });
      expect(out?.current.complete).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("raw scan limits", () => {
  it("degrades over-limit stats and range uniques while other stats keep loading", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0 + 2 * 60 * MIN);
      const { db, bucket } = await bucketHarness("90");
      db.prepare(
        `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
         INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
         SELECT ?, ?, 'scan', NULL, NULL, NULL, NULL, 'v' || x, '{"plan":"pro"}', 1, NULL FROM seq`,
      ).run(RAW_SCAN_QUERY_ROWS + 1, T0 + 1, T0);
      db.prepare(
        `INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
         VALUES (?, ?, 'small', NULL, NULL, NULL, NULL, 'small-v', '{"plan":"pro"}', 1, NULL)`,
      ).run(T0 + 2, T0);
      db.prepare(`INSERT INTO meta (k, v) VALUES ('raw_visitors_since', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`).run(String(T0));

      const addedScan = await bucket.addStat("st_scan", { label: "Scan", name: "scan", where: [{ key: "plan", value: "pro" }] });
      const addedSmall = await bucket.addStat("st_small", { label: "Small", name: "small", where: [{ key: "plan", value: "pro" }] });
      const addedFormula = await bucket.addStat("st_formula", { label: "Formula", formula: "st_scan * 2" });
      for (const added of [addedScan, addedSmall, addedFormula]) expect(added).not.toMatchObject({ error: expect.any(String) });

      const out = await bucket.listStats({ from: T0, to: T0 + 60 * MIN });
      const stats = new Map((out?.stats ?? []).map((s) => [s.id, s]));
      expect(stats.get("st_scan")).toMatchObject({
        value: null,
        unavailable: "raw_scan_limit_exceeded",
        scanError: { code: "raw_scan_limit_exceeded" },
      });
      expect(String((stats.get("st_scan")?.scanError as { message?: string } | undefined)?.message)).toMatch(/shorter range/);
      expect(stats.get("st_formula")).toMatchObject({
        value: null,
        unavailable: "raw_scan_limit_exceeded",
        scanError: { code: "raw_scan_limit_exceeded" },
      });
      expect(stats.get("st_small")).toMatchObject({ value: 1 });
      expect(stats.get("st_small")).not.toHaveProperty("unavailable");
      expect(stats.get("st_small")).not.toHaveProperty("scanError");

      const overview = await bucket.overview({ uvRange: { from: T0, to: T0 + 60 * MIN } });
      expect(overview?.uvRange).toBeNull();
      expect(overview?.uvRangeError).toMatchObject({ code: "raw_scan_limit_exceeded" });
      expect(overview?.uvRangeError?.message).toMatch(/shorter range/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps filtered cards and range visitors on a busy day", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0 + 2 * 60 * MIN);
      const { db, bucket } = await bucketHarness("90");
      // Visitors alone use 2 x 200,000 rows and the two cards another 2 x 200,000: more than one
      // 500,000-row budget would allow if they shared it.
      const rows = 200_000;
      db.prepare(
        `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
         INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
         SELECT ?, ?, 'fetch', NULL, NULL, NULL, NULL, 'v' || (x % 7000), CASE WHEN x % 8 = 0 THEN '{"provider":"b"}' ELSE '{"provider":"a"}' END, 1, NULL FROM seq`,
      ).run(rows, T0 + 1, T0);
      db.prepare(`INSERT INTO meta (k, v) VALUES ('raw_visitors_since', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`).run(String(T0));
      for (const provider of ["a", "b"]) {
        const added = await bucket.addStat(`st_${provider}`, { label: provider, name: "fetch", where: [{ key: "provider", value: provider }] });
        expect(added).not.toMatchObject({ error: expect.any(String) });
      }

      const range = { from: T0, to: T0 + 60 * MIN };
      const overview = await bucket.overview({ uvRange: range, stats: range });
      expect(overview?.uvRangeError).toBeNull();
      expect(overview?.uvRange).toEqual({ total: 7000, names: [{ name: "fetch", uniques: 7000 }] });
      expect(overview?.stats?.stats.map((s) => s.value)).toEqual([rows - rows / 8, rows / 8]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a comparison whose baseline scan is refused without hiding the current value", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0 + 2 * 60 * MIN);
      const { db, bucket } = await bucketHarness("90");
      db.prepare(
        `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
         INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
         SELECT ?, ?, 'cmp_scan', NULL, NULL, NULL, NULL, 'v' || x, '{"plan":"pro"}', 1, NULL FROM seq`,
      ).run(RAW_SCAN_QUERY_ROWS + 1, T0 + 1, T0);
      db.prepare(
        `INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
         VALUES (?, ?, 'cmp_scan', NULL, NULL, NULL, NULL, 'current-v', '{"plan":"pro"}', 1, NULL)`,
      ).run(T0 + 60 * MIN + 1, T0);
      const added = await bucket.addStat("st_cmp_scan", { label: "Compared scan", name: "cmp_scan", where: [{ key: "plan", value: "pro" }] });
      expect(added).not.toMatchObject({ error: expect.any(String) });

      const out = await bucket.listStats({ from: T0 + 60 * MIN, to: T0 + 120 * MIN, comparison: { mode: "previous", timeZone: "UTC" } });
      const stat = out?.stats[0] as { value?: unknown; comparison?: { baseline?: unknown; incomplete?: boolean; scanError?: { code?: string; message?: string } } } | undefined;
      expect(stat?.value).toBe(1);
      expect(stat?.comparison).toMatchObject({ baseline: null, incomplete: true, scanError: { code: "raw_scan_limit_exceeded" } });
      expect(stat?.comparison?.scanError?.message).toMatch(/shorter range/);
    } finally {
      vi.useRealTimers();
    }
  });
});
