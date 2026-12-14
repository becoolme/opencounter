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

  it("marks gauges, which need a value", () => {
    expect(parseBatch({ name: "users", type: "gauge", value: 12873 }, NOW)).toEqual({
      ok: true,
      events: [{ name: "users", type: "gauge", ts: NOW, ok: null, reason: null, value: 12873, distinctId: null, props: null }],
    });
    const counter = parseBatch({ name: "a", type: "counter" }, NOW);
    expect(counter.ok && counter.events[0]).not.toHaveProperty("type");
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
});
