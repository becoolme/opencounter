import { describe, expect, it } from "vitest";
import { LiveBuffer, TICKET_TTL_MS, readTicket, signTicket, verifyTicket } from "../src/live";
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
    const items = buf.take();
    expect(items).toContainEqual({ name: "a", slot: NOW, total: 2, ok: 1, fail: 1, valueSum: 5, valueCount: 1, last: NOW + 20, lastValue: 5, lastValueTs: NOW + 10 });
    expect(items).toContainEqual({ name: "a", slot: NOW + 300_000, total: 1, ok: 0, fail: 0, valueSum: 1, valueCount: 1, last: NOW + 300_000, lastValue: 1, lastValueTs: NOW + 300_000 });
    expect(items).toContainEqual({ name: "b", slot: NOW, total: 1, ok: 1, fail: 0, valueSum: 0, valueCount: 0, last: NOW, lastValue: null, lastValueTs: null });
    expect(buf.size).toBe(0);
  });

  it("marks gauges and keeps the latest reading", () => {
    const buf = new LiveBuffer();
    const g = (ts: number, value: number) =>
      ({ name: "users", type: "gauge" as const, ts, ok: null, value, reason: null, distinctId: null, props: null });
    buf.add([g(NOW + 20, 12), g(NOW + 10, 11)]);
    expect(buf.take()).toEqual([expect.objectContaining({ name: "users", type: "gauge", lastValue: 12, lastValueTs: NOW + 20 })]);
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
    const items = buf.take();
    expect(items).toHaveLength(1);
    expect(items[0]).not.toHaveProperty("props");
    expect(items[0]).not.toHaveProperty("web");
    expect(JSON.stringify(items)).not.toContain("secret");
    expect(JSON.stringify(items)).not.toContain("news.example");
  });
});
