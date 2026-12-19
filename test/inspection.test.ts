import { describe, expect, it } from "vitest";
import { RejectionDiagnostics, inspectAcceptedEvent, inspectStoredEvent, sanitizedProps } from "../src/inspection";
import type { NormalizedEvent } from "../src/validate";

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const base: NormalizedEvent = { name: "export_run", ts: NOW, ok: true, value: 738, reason: null, distinctId: "u_1", props: { plan: "pro" } };

describe("inspection rows", () => {
  it("shows an ordinary numeric sample as one event plus a value-sum contribution", () => {
    expect(inspectAcceptedEvent(base, NOW + 10, 7)).toMatchObject({
      id: 7,
      type: "counter",
      status: "ok",
      value: 738,
      contribution: { total: 1, valueSum: 738, valueCount: 1, gaugeReading: null, timing: null, slot: NOW },
    });
  });

  it("uses an explicit counter value as the increment contribution", () => {
    const row = inspectAcceptedEvent({ ...base, type: "counter" }, NOW + 10, 7);
    expect(row.contribution).toMatchObject({ total: 738, valueSum: 738, valueCount: 1 });
  });

  it("shows a zero gauge as a reading without dropping the zero", () => {
    const row = inspectAcceptedEvent({ ...base, name: "users", type: "gauge", value: 0, ok: null }, NOW, null);
    expect(row.type).toBe("gauge");
    expect(row.contribution).toMatchObject({ total: 1, valueSum: 0, valueCount: 1, gaugeReading: 0 });
  });

  it("shows the histogram bin a timing sample contributes to", () => {
    const row = inspectAcceptedEvent({ ...base, name: "latency", type: "timing", histogram: "v1", unit: "ms", value: 350 }, NOW, 8);
    expect(row.type).toBe("timing");
    expect(row.contribution).toMatchObject({ total: 1, valueSum: 350, valueCount: 1, timing: { edge: 300 } });
    expect(row.contribution.timing?.bin).toBeGreaterThan(0);
  });

  it("redacts sensitive-looking property values but keeps ordinary payload fields", () => {
    const props = {
      plan: "pro",
      password: "secret",
      apiKey: "secret",
      "auth-token": "secret",
      session_id: "secret",
      authorization: "secret",
      cookie: "secret",
      csrf_token: "secret",
      tokenExpiry: "secret",
      authToken: "secret",
      monkey: "not-sensitive",
    };
    expect(sanitizedProps(props)).toEqual({ plan: "pro", password: "[redacted]", apiKey: "[redacted]", "auth-token": "[redacted]", session_id: "[redacted]", authorization: "[redacted]", cookie: "[redacted]", csrf_token: "[redacted]", tokenExpiry: "[redacted]", authToken: "[redacted]", monkey: "not-sensitive" });
  });

  it("keeps stored rows exact without exposing visitor hashes or idempotency keys", () => {
    const row = inspectStoredEvent({
      id: 9,
      ts: new Date(NOW).toISOString(),
      receivedAt: new Date(NOW + 5).toISOString(),
      name: "export_run",
      type: "counter",
      increment: 616,
      ok: true,
      reason: null,
      value: 616,
      distinctId: "u_1",
      props: { token: "secret" },
      web: null,
    });
    expect(row.type).toBe("counter");
    expect(row.contribution.total).toBe(616);
    expect(row.payload.props).toEqual({ token: "[redacted]" });
    expect(row).not.toHaveProperty("visitor");
    expect(JSON.stringify(row)).not.toContain("visitor");
    expect(JSON.stringify(row)).not.toContain("idempotencyKey");
  });
});

describe("RejectionDiagnostics", () => {
  it("keeps only batch positions and safe codes, expiring after fifteen minutes", () => {
    const d = new RejectionDiagnostics(NOW);
    const rows = d.record([{ index: 2, code: "invalid_name" }, { index: 3, code: "not a code; drop me" }], NOW);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ index: 2, code: "invalid_name" });
    expect(rows[1]).toMatchObject({ index: 3, code: "invalid_event" });
    expect(d.list(NOW + 14 * 60_000, 10)).toHaveLength(2);
    expect(d.list(NOW + 15 * 60_000 + 1, 10)).toEqual([]);
    expect(d.availableSince(NOW + 16 * 60_000)).toBe(NOW + 60_000);
  });

  it("is bounded and evicts the oldest diagnostics", () => {
    const d = new RejectionDiagnostics(NOW);
    for (let batch = 0; batch < 6; batch++) {
      d.record(Array.from({ length: 20 }, (_, index) => ({ index, code: "b" + batch })), NOW + batch);
    }
    const rows = d.list(NOW + 10, 200);
    expect(rows).toHaveLength(100);
    expect(rows[0]!.code).toBe("b5");
    expect(rows.some((r) => r.code === "b0")).toBe(false);
    expect(rows.some((r) => r.code === "b1")).toBe(true);
  });
});
