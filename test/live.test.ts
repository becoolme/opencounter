import { describe, expect, it } from "vitest";
import { LiveBuffer, MAX_LIVE_EVENTS, MAX_LIVE_REJECTIONS, TICKET_TTL_MS, readTicket, signTicket, verifyTicket } from "../src/live";
import { parseBatch } from "../src/validate";

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

describe("live tickets", () => {
  it("open the buckets they were signed for until they expire", async () => {
    const { ticket, expiresAt } = await signTicket("secret", ["a", "b"], NOW);
    expect(ticket).toMatch(/^olt_[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
    expect(expiresAt).toBe(NOW + TICKET_TTL_MS);
    expect(await verifyTicket("secret", ticket, NOW + 1000)).toEqual(["a", "b"]);
    expect(await verifyTicket("secret", ticket, expiresAt + 1)).toBeNull();
  });

  it("are refused when signed with another token or altered", async () => {
    const { ticket } = await signTicket("secret", ["a"], NOW);
    expect(await verifyTicket("rotated", ticket, NOW)).toBeNull();
    const [payload, sig] = ticket.slice(4).split(".");
    const forged = btoa(JSON.stringify({ b: ["a", "other"], e: NOW + TICKET_TTL_MS })).replace(/=+$/, "");
    expect(await verifyTicket("secret", `olt_${forged}.${sig}`, NOW)).toBeNull();
    expect(await verifyTicket("secret", `olt_${payload}.${"0".repeat(64)}`, NOW)).toBeNull();
    expect(await verifyTicket("secret", "nonsense", NOW)).toBeNull();
  });

  it("say whether a share link asked for them", async () => {
    const own = await signTicket("secret", ["a"], NOW);
    const shared = await signTicket("secret", ["a"], NOW, true);
    expect(await readTicket("secret", own.ticket, NOW)).toEqual({ buckets: ["a"], shared: false });
    expect(await readTicket("secret", shared.ticket, NOW)).toEqual({ buckets: ["a"], shared: true });
    expect(await verifyTicket("secret", shared.ticket, NOW)).toEqual(["a"]);
  });
});

describe("LiveBuffer", () => {
  it("adds events up per name and 5-minute slot", () => {
    const buf = new LiveBuffer();
    const ev = (name: string, ts: number, ok: boolean | null, value: number | null) =>
      ({ name, ts, ok, value, reason: null, distinctId: null, props: null });
    buf.add([ev("a", NOW + 10, true, 5), ev("a", NOW + 20, false, null), ev("a", NOW + 300_000, null, 1), ev("b", NOW, true, null)]);
    expect(buf.size).toBe(3);
    const push = buf.take();
    const items = push.items;
    expect(items).toContainEqual({ name: "a", slot: NOW, total: 2, submissionCount: 2, ok: 1, fail: 1, valueSum: 5, valueCount: 1, last: NOW + 20, lastValue: 5, lastValueTs: NOW + 10 });
    expect(items).toContainEqual({ name: "a", slot: NOW + 300_000, total: 1, submissionCount: 1, ok: 0, fail: 0, valueSum: 1, valueCount: 1, last: NOW + 300_000, lastValue: 1, lastValueTs: NOW + 300_000 });
    expect(items).toContainEqual({ name: "b", slot: NOW, total: 1, submissionCount: 1, ok: 1, fail: 0, valueSum: 0, valueCount: 0, last: NOW, lastValue: null, lastValueTs: null });
    expect(buf.size).toBe(0);
  });

  it("uses an explicit counter's value as its increment", () => {
    const buf = new LiveBuffer();
    const ev = (name: string, ts: number, value: number | null, type?: "counter") =>
      ({ name, ts, ok: null, value, reason: null, distinctId: null, props: null, ...(type ? { type } : {}) });
    buf.add([ev("jobs", NOW + 1, 738, "counter"), ev("jobs", NOW + 2, 0, "counter"), ev("jobs", NOW + 3, null, "counter")]);
    buf.add([ev("jobs", NOW + 4, 616, "counter"), ev("latency", NOW + 5, 100), ev("latency", NOW + 6, 200)]);

    expect(buf.take().items).toEqual([
      { name: "jobs", slot: NOW, total: 1355, submissionCount: 4, ok: 0, fail: 0, valueSum: 1354, valueCount: 3, last: NOW + 4, lastValue: 616, lastValueTs: NOW + 4 },
      { name: "latency", slot: NOW, total: 2, submissionCount: 2, ok: 0, fail: 0, valueSum: 300, valueCount: 2, last: NOW + 6, lastValue: 200, lastValueTs: NOW + 6 },
    ]);
  });

  it("marks gauges and keeps the latest reading", () => {
    const buf = new LiveBuffer();
    const g = (ts: number, value: number) =>
      ({ name: "users", type: "gauge" as const, ts, ok: null, value, reason: null, distinctId: null, props: null });
    buf.add([g(NOW + 20, 12), g(NOW + 10, 11)]);
    expect(buf.take().items).toEqual([expect.objectContaining({ name: "users", type: "gauge", lastValue: 12, lastValueTs: NOW + 20 })]);
  });

  it("broadcasts only aggregated counts, never props or web context", () => {
    const parsed = parseBatch(
      {
        name: "$pv",
        ip: "203.0.113.7",
        props: { secret: "do-not-broadcast" },
        web: { url: "https://shop.example/pricing?token=secret", referrer: "https://news.example/" },
      },
      NOW,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const buf = new LiveBuffer();
    buf.add(parsed.events);
    const push = buf.take();
    const items = push.items;
    expect(items).toHaveLength(1);
    expect(items[0]).not.toHaveProperty("props");
    expect(items[0]).not.toHaveProperty("web");
    expect(JSON.stringify(items)).not.toContain("secret");
    expect(JSON.stringify(items)).not.toContain("news.example");
    expect(push.events).toHaveLength(1);
    expect(push.events[0]!.payload.props).toEqual({ secret: "[redacted]" });
    expect(push.events[0]!.payload.web).toMatchObject({ host: "shop.example", path: "/pricing" });
    expect(JSON.stringify(push.events)).not.toContain("token=secret");
  });

  it("keeps timing bins and approximate percentiles on live items", () => {
    const buf = new LiveBuffer();
    const t = (ts: number, value: number) =>
      ({ name: "lat", type: "timing" as const, histogram: "v1" as const, unit: "ms" as const, ts, ok: null, value, reason: null, distinctId: null, props: null });
    buf.add([t(NOW + 10, 0), t(NOW + 20, 350), t(NOW + 30, 1000)]);
    expect(buf.take().items).toEqual([
      expect.objectContaining({
        name: "lat",
        type: "timing",
        total: 3,
        valueSum: 1350,
        valueCount: 3,
        timing: expect.objectContaining({
          count: 3,
          sum: 1350,
          mean: 450,
          p50: 300,
          p95: 1000,
          p99: 1000,
          unit: "ms",
          histogram: "v1",
          approximate: true,
          incompatible: false,
        }),
      }),
    ]);
  });

  it("carries detailed accepted rows with their ids and contributions", () => {
    const buf = new LiveBuffer();
    buf.add([{ name: "export_run", ts: NOW, ok: true, value: 738, reason: null, distinctId: "u_1", props: { plan: "pro" } }], NOW + 1000, [41]);
    expect(buf.take().events).toEqual([
      {
        id: 41,
        eventAt: NOW,
        receivedAt: NOW + 1000,
        name: "export_run",
        type: "counter",
        status: "ok",
        value: 738,
        payload: { ok: true, reason: null, value: 738, distinctId: "u_1", props: { plan: "pro" }, web: null },
        contribution: { total: 1, ok: 1, fail: 0, valueSum: 738, valueCount: 1, gaugeReading: null, timing: null, slot: NOW },
      },
    ]);
  });

  it("uses the explicit increment in a detailed counter row", () => {
    const buf = new LiveBuffer();
    buf.add([{ name: "jobs", type: "counter" as const, ts: NOW, ok: null, value: 738, reason: null, distinctId: null, props: null }], NOW, [42]);
    expect(buf.take().events[0]?.contribution).toMatchObject({ total: 738, valueSum: 738, valueCount: 1 });
  });

  it("caps detailed rows per push instead of growing without bound", () => {
    const buf = new LiveBuffer();
    buf.add(Array.from({ length: MAX_LIVE_EVENTS + 3 }, (_, i) => ({ name: "a", ts: NOW + i, ok: null, value: null, reason: null, distinctId: null, props: null })), NOW);
    buf.addRejections(Array.from({ length: MAX_LIVE_REJECTIONS + 2 }, (_, i) => ({ id: "r" + i, batch: "b", index: i, code: "invalid_event", receivedAt: NOW })));
    const push = buf.take();
    expect(push.events).toHaveLength(MAX_LIVE_EVENTS);
    expect(push.rejections).toHaveLength(MAX_LIVE_REJECTIONS);
    expect(push.droppedEvents).toBe(3);
    expect(push.droppedRejections).toBe(2);
    expect(buf.take()).toEqual({ items: [], events: [], rejections: [], droppedEvents: 0, droppedRejections: 0 });
  });

  it("discards pending detailed rows when an event's data is deleted", () => {
    const buf = new LiveBuffer();
    const ev = (name: string) => ({ name, ts: NOW, ok: null, value: null, reason: null, distinctId: null, props: null });
    buf.add([ev("gone"), ev("kept")], NOW, [1, 2]);
    buf.discard("gone");
    const push = buf.take();
    expect(push.items.map((it) => it.name)).toEqual(["kept"]);
    expect(push.events.map((e) => e.name)).toEqual(["kept"]);
  });
});
