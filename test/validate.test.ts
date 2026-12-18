import { describe, expect, it } from "vitest";
import { eventFingerprint, LIMITS, parseBatch, parseIp } from "../src/validate";

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

describe("parseBatch", () => {
  it("accepts one event, an array, or an events wrapper", () => {
    for (const body of [{ name: "a" }, [{ name: "a" }], { events: [{ name: "a" }] }]) {
      const r = parseBatch(body, NOW);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.events).toEqual([
        { name: "a", ts: NOW, ok: null, reason: null, value: null, distinctId: null, props: null },
      ]);
    }
  });

  it("keeps every field it knows", () => {
    const r = parseBatch(
      { name: "export_run", ts: "2026-12-09T11:30:00Z", ok: false, reason: "timeout", value: 1.5, distinctId: "u1", props: { plan: "pro", n: 2, beta: true, x: null } },
      NOW,
    );
    expect(r).toEqual({
      ok: true,
      events: [{ name: "export_run", ts: NOW - 30 * 60_000, ok: false, reason: "timeout", value: 1.5, distinctId: "u1", props: { plan: "pro", n: 2, beta: true, x: null } }],
      ips: [null],
    });
  });

  it("keeps explicit types and marks gauges, which need a value", () => {
    expect(parseBatch({ name: "users", type: "gauge", value: 12873 }, NOW)).toEqual({
      ok: true,
      events: [{ name: "users", type: "gauge", ts: NOW, ok: null, reason: null, value: 12873, distinctId: null, props: null }],
      ips: [null],
    });
    const counter = parseBatch({ name: "a", type: "counter" }, NOW);
    expect(counter.ok && counter.events[0]).toMatchObject({ type: "counter" });
    expect(parseBatch({ name: "users", type: "gauge" }, NOW)).toMatchObject({ ok: false, errors: [{ message: "a gauge needs a value" }] });
    expect(parseBatch({ name: "a", type: "sum" }, NOW)).toMatchObject({ ok: false });
  });

  it("rejects the whole batch and says which events are wrong", () => {
    const r = parseBatch([{ name: "ok" }, { name: "has space" }, { name: "x", extra: 1 }, { name: "y", ok: "yes" }], NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.index)).toEqual([1, 2, 3]);
  });

  it("rejects times too far in the past or future", () => {
    expect(parseBatch({ name: "a", ts: NOW - LIMITS.maxPastMs - 1 }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", ts: NOW + LIMITS.maxFutureMs + 1 }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", ts: "yesterday" }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", ts: NOW - 86_400_000 }, NOW).ok).toBe(true);
  });

  it("limits props", () => {
    const many = Object.fromEntries(Array.from({ length: LIMITS.maxProps + 1 }, (_, i) => [`k${i}`, i]));
    expect(parseBatch({ name: "a", props: many }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", props: { "bad key": 1 } }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", props: { nested: { x: 1 } } }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", props: { s: "x".repeat(LIMITS.maxPropStringLength + 1) } }, NOW).ok).toBe(false);
  });

  it("limits the batch size and refuses empty batches", () => {
    expect(parseBatch([], NOW).ok).toBe(false);
    expect(parseBatch(Array.from({ length: LIMITS.maxBatch + 1 }, () => ({ name: "a" })), NOW).ok).toBe(false);
    expect(parseBatch("nope", NOW).ok).toBe(false);
  });
  it("needs ts on imports and lets them reach back past 7 days", () => {
    const old = NOW - 90 * 86_400_000;
    expect(parseBatch({ name: "a", ts: old }, NOW)).toMatchObject({ ok: false, errors: [{ message: expect.stringContaining("/import") }] });
    expect(parseBatch({ name: "a", ts: old }, NOW, "import")).toMatchObject({ ok: true, events: [{ ts: old }] });
    expect(parseBatch({ name: "a" }, NOW, "import")).toMatchObject({ ok: false, errors: [{ message: "ts is required when importing" }] });
    expect(parseBatch({ name: "a", ts: NOW - 3651 * 86_400_000 }, NOW, "import")).toMatchObject({ ok: false });
    expect(parseBatch({ name: "a", ts: NOW + 3_600_000 }, NOW, "import")).toMatchObject({ ok: false, errors: [{ message: "ts is in the future" }] });
  });

  it("takes a visitor IP for $pv and keeps it out of the event", () => {
    const r = parseBatch([{ name: "$pv", ip: "203.0.113.7", props: { page: "home" } }, { name: "signup", ip: "2001:DB8::1" }], NOW);
    expect(r).toMatchObject({ ok: true, ips: ["203.0.113.7", "2001:db8::1"] });
    if (r.ok) for (const e of r.events) expect(e).not.toHaveProperty("ip");
    expect(parseBatch({ name: "$pv" }, NOW)).toMatchObject({ ok: false, errors: [{ message: expect.stringContaining("$pv needs ip") }] });
    // From a browser the IP comes from the request.
    expect(parseBatch({ name: "$pv" }, NOW, "live", { browser: true })).toMatchObject({ ok: true, ips: [null] });
    expect(parseBatch({ name: "$pv", ip: "localhost" }, NOW)).toMatchObject({ ok: false, errors: [{ message: "ip must be an IPv4 or IPv6 address" }] });
    expect(parseBatch({ name: "$pv", ip: "1.2.3.4", type: "gauge", value: 1 }, NOW)).toMatchObject({ ok: false, errors: [{ message: "$pv is a counter" }] });
    // $pv is the only name that may start with $.
    expect(parseBatch({ name: "$other" }, NOW)).toMatchObject({ ok: false });
  });

  it("accepts a bounded opaque idempotencyKey and marks server-assigned timestamps", () => {
    const keyed = parseBatch({ name: "a", idempotencyKey: "order-42", props: { b: 2, a: 1 } }, NOW);
    expect(keyed).toMatchObject({
      ok: true,
      events: [{ name: "a", ts: NOW, idempotencyKey: "order-42", props: { b: 2, a: 1 } }],
    });
    expect(keyed.ok && keyed.events[0]).not.toHaveProperty("ip");
    // The internal timestamp marker is not enumerable, and server-assigned times are ignored.
    if (keyed.ok) expect(Object.keys(keyed.events[0]!)).not.toContain("serverTs");
    const later = parseBatch({ name: "a", idempotencyKey: "order-42", props: { b: 2, a: 1 } }, NOW + 5000);
    expect(keyed.ok && later.ok && eventFingerprint(keyed.events[0]!)).toBe(later.ok && eventFingerprint(later.events[0]!));
    const explicit = parseBatch({ name: "a", ts: "2026-12-09T11:00:00Z", idempotencyKey: "order-43" }, NOW);
    const explicitLater = parseBatch({ name: "a", ts: "2026-12-09T12:00:00Z", idempotencyKey: "order-43" }, NOW);
    expect(explicit.ok && explicitLater.ok && eventFingerprint(explicit.events[0]!)).not.toBe(
      explicitLater.ok && eventFingerprint(explicitLater.events[0]!),
    );
    // Unkeyed events stay exactly as before, and null means no key.
    expect(parseBatch({ name: "a", idempotencyKey: null }, NOW)).toEqual({
      ok: true,
      events: [{ name: "a", ts: NOW, ok: null, reason: null, value: null, distinctId: null, props: null }],
      ips: [null],
    });
    expect(parseBatch({ name: "a", idempotencyKey: "" }, NOW)).toMatchObject({ ok: false, errors: [{ index: 0, message: expect.stringContaining("idempotencyKey") }] });
    expect(parseBatch({ name: "a", idempotencyKey: 7 }, NOW)).toMatchObject({ ok: false });
    expect(parseBatch({ name: "a", idempotencyKey: "k".repeat(LIMITS.maxIdempotencyKeyLength) }, NOW).ok).toBe(true);
    expect(parseBatch({ name: "a", idempotencyKey: "k".repeat(LIMITS.maxIdempotencyKeyLength + 1) }, NOW).ok).toBe(false);
    const pv = parseBatch({ name: "$pv", ip: "203.0.113.7", idempotencyKey: "pv-1" }, NOW);
    const pvOther = parseBatch({ name: "$pv", ip: "203.0.113.8", idempotencyKey: "pv-1" }, NOW);
    expect(pv.ok && pv.events[0]).not.toHaveProperty("ip");
    expect(pv.ok && pvOther.ok && eventFingerprint(pv.events[0]!)).not.toBe(pvOther.ok && eventFingerprint(pvOther.events[0]!));
  });

  it("reads IPv4 and IPv6 addresses", () => {
    expect(parseIp("192.168.0.1")).toBe("192.168.0.1");
    expect(parseIp("256.1.1.1")).toBeNull();
    expect(parseIp("::1")).toBe("::1");
    expect(parseIp("FE80::1")).toBe("fe80::1");
    expect(parseIp("1.2.3")).toBeNull();
  });
});

it("passes only digests of keyed payloads to storage",async()=>{
  const {eventFingerprints}=await import("../src/validate");
  const parsed=parseBatch({name:"$pv",ip:"203.0.113.7",idempotencyKey:"pv"},Date.now());
  expect(parsed.ok && (await eventFingerprints(parsed.events))[0]).toMatch(/^[0-9a-f]{64}$/);
});
