import { describe, expect, it } from "vitest";
import { LIMITS, parseBatch } from "../src/validate";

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
    });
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
});
