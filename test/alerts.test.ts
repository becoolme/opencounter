import { describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { AlertStore, MAX_ALERTS, parseAlertInput, type AlertRule } from "../src/alerts";
import { RAW_SCAN_QUERY_ROWS, Store } from "../src/store";
import type { NormalizedEvent } from "../src/validate";
import { memorySql, memoryTransaction } from "./memory-store";

const T0 = Date.UTC(2026, 11, 9, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function retention(raw: number | null) {
  return { raw, "5m": 90, "1h": 400, "1d": null };
}

function setRetention(store: Store, raw: number | null) {
  const value = retention(raw);
  store.setMeta("retention", JSON.stringify(value));
  return value;
}

/** Ten matching events on each of ten UTC days ending just before `now`. */
function dailyPlanEvents(now: number, name: string): NormalizedEvent[] {
  return Array.from({ length: 10 }, (_, day) =>
    Array.from({ length: 10 }, (_, i) => ev(name, now - day * DAY - (i + 1) * 1000, { props: { plan: "pro" } })),
  ).flat();
}

function ev(name: string, ts: number, extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return { name, ts, ok: null, reason: null, value: null, distinctId: null, props: null, ...extra };
}

function setup(now = T0, metrics?: ConstructorParameters<typeof AlertStore>[2]) {
  const db = new DatabaseSync(":memory:");
  const sql = memorySql(db);
  const transaction = memoryTransaction(db);
  const store = new Store(sql, transaction);
  store.initialize("hash", now, undefined, "oc_test_aaaaaaaa");
  const alerts = new AlertStore(sql, transaction, metrics ?? store, (id) => `/dashboard#b/test/alerts?rule=${id}`);
  return { db, sql, transaction, store, alerts };
}

function body(overrides: Record<string, unknown> = {}) {
  return { label: "Silent", name: "heartbeat", condition: "noData", window: "15m", ...overrides };
}

/** Advances the fake clock and evaluates due rules once. */
function tick(alerts: AlertStore, now: number) {
  vi.setSystemTime(now);
  return alerts.evaluateDue(now, 50);
}

describe("parseAlertInput", () => {
  it("applies condition-specific defaults and rejects invalid combinations", () => {
    expect(parseAlertInput(body(), null)).toEqual({
      label: "Silent",
      name: "heartbeat",
      metric: "total",
      condition: "noData",
      threshold: null,
      windowMs: 15 * MIN,
      minSamples: 0,
      consecutiveViolations: 1,
      cooldownMs: 0,
      where: {},
      status: "all",
      destinationIds: [],
      paused: false,
    });
    expect(parseAlertInput({ label: "Low ready IPs", name: "ready_ips", condition: "below", metric: "lastValue", threshold: 10, window: "5m" }, null)).toMatchObject({
      metric: "lastValue",
      threshold: 10,
      windowMs: 5 * MIN,
    });
    expect(
      parseAlertInput(
        { label: "Checkout low", name: "checkout", condition: "lowSuccessRate", threshold: 0.2, window: "30m", minSamples: 50, consecutiveViolations: 2, cooldown: "10m" },
        null,
      ),
    ).toMatchObject({ metric: "successRate", threshold: 0.2, minSamples: 50, consecutiveViolations: 2, cooldownMs: 10 * MIN });

    expect(parseAlertInput(body({ metric: "lastValue" }), null)).toBe('condition "noData" needs metric "total"');
    expect(parseAlertInput(body({ threshold: 5 }), null)).toBe('threshold must be null for condition "noData"');
    expect(parseAlertInput(body({ window: "0m" }), null)).toBe("window must be longer than zero");
    expect(parseAlertInput({ label: "x", name: "a", condition: "above", threshold: 1, window: "1m", metric: "successRate", status: "fail" }, null)).toBe(
      'metric "successRate" needs status "all"',
    );
    expect(parseAlertInput({ label: "x", name: "a", condition: "lowSuccessRate", threshold: 1.5, window: "1m" }, null)).toBe(
      "threshold for lowSuccessRate must be between 0 and 1",
    );
    expect(parseAlertInput({ label: "x", name: "a", condition: "drop", threshold: 120, window: "1m" }, null)).toBe(
      "threshold for drop must be greater than 0 and at most 100 (percent)",
    );
    expect(parseAlertInput(body({ where: { plan: "pro" } }), null)).toBe('where is not supported for condition "noData"');
    expect(parseAlertInput(body({ nope: 1 }), null)).toBe('Unknown field "nope"');
    expect(parseAlertInput({ label: "x", name: "a", condition: "above", threshold: 1, window: "1m", where: { plan: "pro" } }, null)).toMatchObject({
      where: { plan: "pro" },
    });
  });

  it("merges partial updates while normalizing fields tied to a new condition", () => {
    const existing = parseAlertInput(body(), null) as ReturnType<typeof parseAlertInput> & object;
    expect(typeof existing).toBe("object");
    const rule = { id: "al_1", ...(existing as object), state: "healthy" } as AlertRule;
    expect(parseAlertInput({ label: "Renamed" }, rule)).toMatchObject({ label: "Renamed", condition: "noData", windowMs: 15 * MIN });
    expect(parseAlertInput({ condition: "above", threshold: 3, metric: "total", window: "5m" }, rule)).toMatchObject({
      condition: "above",
      threshold: 3,
      windowMs: 5 * MIN,
    });
  });
});

describe("AlertStore evaluation", () => {
  it("fires noData after silence from rule creation, using the exact deadline", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { alerts } = setup(T0);
      const rule = alerts.create("al_no", body(), T0) as AlertRule;
      // First check is prompt; while quiet it then follows the exact silence deadline.
      expect(rule.nextEvaluationAt).toBe(new Date(T0 + 1000).toISOString());
      expect(tick(alerts, T0 + 1000).deliveries).toEqual([]);
      expect(alerts.get("al_no")!.nextEvaluationAt).toBe(new Date(T0 + 15 * MIN).toISOString());

      expect(alerts.preview(body(), T0 + 15 * MIN - 1)).toMatchObject({
        evaluation: { outcome: "ok", violated: false, threshold: 15 * MIN },
      });
      const before = tick(alerts, T0 + 15 * MIN - 1);
      expect(before.deliveries).toEqual([]);
      const fired = tick(alerts, T0 + 15 * MIN);
      expect(fired.deliveries).toHaveLength(1);
      expect(fired.deliveries[0]).toMatchObject({
        kind: "firing",
        observedValue: 15 * MIN,
        threshold: 15 * MIN,
        rule: { id: "al_no", condition: "noData", windowMs: 15 * MIN },
      });
      expect(fired.deliveries[0]!.dashboardLink).toBe("/dashboard#b/test/alerts?rule=al_no");
      const after = alerts.get("al_no")!;
      expect(after.state).toBe("firing");
      expect(after.incidentId).toMatch(/^inc_/);
      expect(fired.deliveries[0]!.incidentId).toBe(after.incidentId);
      expect(alerts.transitions({ ruleId: "al_no", limit: 10 }).map((t) => t.kind)).toEqual(["firing"]);
      expect(alerts.incidents({ ruleId: "al_no", limit: 10 })).toMatchObject([
        { id: after.incidentId, status: "firing", firingEventId: fired.deliveries[0]!.eventId },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("previews noData from the last sample, or as just started when nothing was ever sent", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      const draft = { ...body(), name: "heartbeat" };
      expect(alerts.preview(draft, T0)).toMatchObject({ evaluation: { outcome: "ok", observedValue: 0 } });
      store.insert([ev("heartbeat", T0 - 30 * MIN)], T0, true);
      const stale = alerts.preview(draft, T0);
      expect(stale).toMatchObject({ evaluation: { outcome: "violation", violated: true, observedValue: 30 * MIN, threshold: 15 * MIN } });
      expect(stale).not.toHaveProperty("rule.silenceFrom");
      store.insert([ev("heartbeat", T0 - 5 * MIN)], T0, true);
      expect(alerts.preview(draft, T0)).toMatchObject({ evaluation: { outcome: "ok", observedValue: 5 * MIN } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts noData silence on a rename so an old rule waits a full window", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const dayAgo = T0 - DAY;
      const { store, alerts } = setup(dayAgo);
      alerts.create("al_rename", body({ window: "1h" }), dayAgo);
      store.insert([ev("heartbeat", T0 - MIN)], T0 - MIN, true);
      expect(tick(alerts, T0).deliveries).toEqual([]);
      expect(alerts.get("al_rename")).toMatchObject({ state: "healthy", silenceFrom: new Date(dayAgo).toISOString() });

      // Pointing the day-old rule at a new event restarts silence at the update, not at creation.
      const renamed = alerts.update("al_rename", { name: "new_event" }, T0) as AlertRule;
      expect(renamed).toMatchObject({
        name: "new_event",
        silenceFrom: new Date(T0).toISOString(),
        nextEvaluationAt: new Date(T0 + 1000).toISOString(),
      });
      expect(tick(alerts, T0 + 1000).deliveries).toEqual([]);
      expect(alerts.get("al_rename")!.nextEvaluationAt).toBe(new Date(T0 + HOUR).toISOString());
      expect(tick(alerts, T0 + HOUR - 1).deliveries).toEqual([]);
      expect(tick(alerts, T0 + HOUR).deliveries).toMatchObject([{ kind: "firing", observedValue: HOUR, threshold: HOUR }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts noData silence when the condition changes", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const dayAgo = T0 - DAY;
      const { alerts } = setup(dayAgo);
      alerts.create("al_cond", { label: "High", name: "heartbeat", condition: "above", metric: "total", threshold: 1, window: "1h" }, dayAgo);
      const converted = alerts.update("al_cond", { condition: "noData" }, T0) as AlertRule;
      expect(converted).toMatchObject({
        condition: "noData",
        silenceFrom: new Date(T0).toISOString(),
        nextEvaluationAt: new Date(T0 + 1000).toISOString(),
      });
      expect(tick(alerts, T0 + 1000).deliveries).toEqual([]);
      expect(alerts.get("al_cond")!.nextEvaluationAt).toBe(new Date(T0 + HOUR).toISOString());
      expect(tick(alerts, T0 + HOUR - 1).deliveries).toEqual([]);
      expect(tick(alerts, T0 + HOUR).deliveries).toMatchObject([{ kind: "firing", observedValue: HOUR, threshold: HOUR }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the noData baseline and deadline when unrelated fields change", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { db, alerts } = setup(T0);
      alerts.create("al_edit", body({ window: "15m" }), T0);
      db.prepare(
        `INSERT INTO alert_destinations (id, kind, label, target, secret_enc, created_at, updated_at)
         VALUES ('ad_keep', 'webhook', 'Ops', 'https://hooks.example.com/ops', 'sealed', ?, ?)`,
      ).run(T0, T0);
      expect(tick(alerts, T0 + 1000).deliveries).toEqual([]);
      const before = alerts.get("al_edit")!;
      expect(before.nextEvaluationAt).toBe(new Date(T0 + 15 * MIN).toISOString());

      const edited = alerts.update("al_edit", { label: "Still silent", destinationIds: ["ad_keep"] }, T0 + 14 * MIN) as AlertRule;
      expect(edited).toMatchObject({
        label: "Still silent",
        destinationIds: ["ad_keep"],
        silenceFrom: before.silenceFrom,
        nextEvaluationAt: before.nextEvaluationAt,
      });
      expect(tick(alerts, T0 + 15 * MIN - 1).deliveries).toEqual([]);
      expect(tick(alerts, T0 + 15 * MIN).deliveries).toMatchObject([{ kind: "firing", observedValue: 15 * MIN }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers an open noData incident on the check after a rename, then starts a fresh window", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { alerts } = setup(T0);
      alerts.create("al_inc_rename", body({ window: "15m" }), T0);
      tick(alerts, T0 + 1000);
      const fired = tick(alerts, T0 + 15 * MIN);
      expect(fired.deliveries).toMatchObject([{ kind: "firing" }]);
      const incident = alerts.get("al_inc_rename")!.incidentId!;

      const changedAt = T0 + 20 * MIN;
      const renamed = alerts.update("al_inc_rename", { name: "new_event" }, changedAt) as AlertRule;
      expect(renamed).toMatchObject({
        state: "firing",
        incidentId: incident,
        silenceFrom: new Date(changedAt).toISOString(),
        nextEvaluationAt: new Date(changedAt + 1000).toISOString(),
      });
      const recovered = tick(alerts, changedAt + 1000);
      expect(recovered.deliveries).toMatchObject([{ kind: "recovered", incidentId: incident }]);
      expect(alerts.get("al_inc_rename")).toMatchObject({
        state: "recovered",
        incidentId: null,
        nextEvaluationAt: new Date(changedAt + 15 * MIN).toISOString(),
      });
      expect(tick(alerts, changedAt + 15 * MIN - 1).deliveries).toEqual([]);
      const refired = tick(alerts, changedAt + 15 * MIN);
      expect(refired.deliveries).toMatchObject([{ kind: "firing" }]);
      expect(refired.deliveries[0]!.incidentId).not.toBe(incident);
      expect(alerts.transitions({ ruleId: "al_inc_rename", limit: 10 }).map((t) => t.kind)).toEqual(["firing", "recovered", "firing"]);
      expect(alerts.incidents({ ruleId: "al_inc_rename", limit: 10 }).find((i) => i.id === incident)).toMatchObject({ status: "recovered" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("distinguishes a true zero gauge reading from a missing reading", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      store.insert([ev("ready_ips", T0, { type: "gauge", value: 0 })], T0, true);
      alerts.create("al_zero", { label: "Low ready", name: "ready_ips", condition: "below", metric: "lastValue", threshold: 10, window: "5m" }, T0);
      alerts.create("al_missing", { label: "Missing ready", name: "missing_ips", condition: "below", metric: "lastValue", threshold: 10, window: "5m" }, T0);
      const result = tick(alerts, T0 + MIN);
      expect(result.deliveries.map((d) => d.rule.id)).toEqual(["al_zero"]);
      expect(result.deliveries[0]).toMatchObject({
        windowFrom: new Date(T0 + MIN - 5 * MIN).toISOString(),
        windowTo: new Date(T0 + MIN).toISOString(),
      });
      expect(alerts.get("al_zero")).toMatchObject({ state: "firing", lastObservedValue: 0 });
      expect(alerts.get("al_missing")).toMatchObject({ state: "healthy", lastError: "no_value" });

      // A missing gauge has no reading at all, so a below rule cannot decide.
      alerts.create("al_absent", { label: "Absent gauge", name: "never_sent", condition: "below", metric: "lastValue", threshold: 10, window: "5m" }, T0);
      tick(alerts, T0 + 2 * MIN);
      expect(alerts.get("al_absent")).toMatchObject({ state: "healthy", lastError: "no_value" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires consecutive violations before firing and clears a pending false alarm", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      store.insert(Array.from({ length: 5 }, (_, i) => ev("checkout", T0 + i, { ok: true })), T0 + 10, true);
      alerts.create(
        "al_consecutive",
        { label: "Few checkouts", name: "checkout", condition: "below", metric: "total", threshold: 1, window: "5m", consecutiveViolations: 2 },
        T0,
      );
      // First check: healthy. Then make it violate for two consecutive evaluations.
      tick(alerts, T0 + MIN);
      let row = alerts.get("al_consecutive")!;
      expect(row.state).toBe("healthy");
      store.insert([ev("checkout", T0 + MIN + 1, { ok: true })], T0 + MIN + 1, true);
      // The window has events, so above threshold violates; use a fresh rule below with threshold 10 instead.
      alerts.remove("al_consecutive");
      store.insert(Array.from({ length: 3 }, (_, i) => ev("checkout", T0 + 2 * MIN + i, { ok: true })), T0 + 2 * MIN + 10, true);
      alerts.create(
        "al_two",
        { label: "Too few", name: "checkout", condition: "below", metric: "total", threshold: 10, window: "5m", consecutiveViolations: 2 },
        T0 + 2 * MIN,
      );
      tick(alerts, T0 + 3 * MIN);
      expect(alerts.transitions({ ruleId: "al_two", limit: 10 }).map((t) => t.kind)).toEqual(["pending"]);
      row = alerts.get("al_two")!;
      expect(row).toMatchObject({ state: "pending", consecutive: 1, incidentId: null });
      expect(alerts.incidents({ ruleId: "al_two", limit: 10 })).toEqual([]);

      // The next evaluation still violates, so the rule fires once.
      const fired = tick(alerts, T0 + 4 * MIN);
      expect(fired.deliveries).toHaveLength(1);
      expect(fired.deliveries[0]).toMatchObject({ kind: "firing", rule: { id: "al_two" } });
      expect(alerts.get("al_two")).toMatchObject({ state: "firing", consecutive: 1 });
      expect(alerts.transitions({ ruleId: "al_two", limit: 10 }).map((t) => t.kind)).toEqual(["firing", "pending"]);

      // A separate rule that stops violating while pending emits a healthy transition, not an incident.
      alerts.remove("al_two");
      alerts.create(
        "al_cancel",
        { label: "Few", name: "later", condition: "below", metric: "total", threshold: 10, window: "5m", consecutiveViolations: 2 },
        T0 + 5 * MIN,
      );
      tick(alerts, T0 + 6 * MIN); // no events -> zero < 10 -> pending
      expect(alerts.get("al_cancel")!.state).toBe("pending");
      store.insert(Array.from({ length: 20 }, (_, i) => ev("later", T0 + 6 * MIN + 10 + i)), T0 + 6 * MIN + 20, true);
      tick(alerts, T0 + 7 * MIN);
      expect(alerts.get("al_cancel")).toMatchObject({ state: "healthy", consecutive: 0, incidentId: null });
      expect(alerts.transitions({ ruleId: "al_cancel", limit: 10 }).map((t) => t.kind)).toEqual(["healthy", "pending"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a zero baseline as undecidable for a percentage drop and fires on a real drop", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      alerts.create("al_drop", { label: "Traffic drop", name: "hit", condition: "drop", metric: "total", threshold: 50, window: "10m" }, T0);
      // Current window has events, previous equal window has zero: no false 100% drop.
      store.insert(Array.from({ length: 5 }, (_, i) => ev("hit", T0 + 2 * MIN + i)), T0 + 2 * MIN + 10, true);
      tick(alerts, T0 + 10 * MIN);
      expect(alerts.get("al_drop")).toMatchObject({ state: "healthy", lastError: "zero_baseline" });
      expect(alerts.transitions({ ruleId: "al_drop", limit: 10 })).toEqual([]);

      // At 12:20 the previous window has 100 hits and the current has 20: an 80% drop fires.
      store.insert(Array.from({ length: 95 }, (_, i) => ev("hit", T0 + 2 * MIN + 100 + i)), T0 + 2 * MIN + 200, true);
      store.insert(Array.from({ length: 20 }, (_, i) => ev("hit", T0 + 12 * MIN + i)), T0 + 12 * MIN + 100, true);
      const fired = tick(alerts, T0 + 20 * MIN);
      expect(fired.deliveries).toHaveLength(1);
      expect(fired.deliveries[0]).toMatchObject({ kind: "firing", observedValue: 80, threshold: 50 });
      expect(alerts.get("al_drop")).toMatchObject({ state: "firing" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks filtered rules unavailable when raw retention is shorter than the window", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      store.insert(dailyPlanEvents(T0, "signup"), T0, true);
      const kept = setRetention(store, 2);
      store.purge(kept, T0, 1000);

      const rule = {
        label: "Few pro signups",
        name: "signup",
        condition: "below",
        metric: "total",
        threshold: 50,
        window: "7d",
        where: { plan: "pro" },
      };
      // Raw events only reach back two days; the missing five days must not count as zero.
      expect(alerts.preview(rule, T0)).toMatchObject({
        evaluation: { outcome: "unavailable", reason: "incomplete_data", violated: null, observedValue: null },
      });
      alerts.create("al_pro", rule, T0);
      expect(tick(alerts, T0 + MIN).deliveries).toEqual([]);
      expect(alerts.get("al_pro")).toMatchObject({
        state: "healthy",
        consecutive: 0,
        incidentId: null,
        lastError: "incomplete_data",
      });

      // The same rule without a property filter reads complete rollups, so it stays healthy.
      expect(alerts.preview({ ...rule, where: {} }, T0)).toMatchObject({
        evaluation: { outcome: "ok", observedValue: 70 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks filtered rules unavailable when raw retention is zero", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      // Even a purge long before the window leaves current raw retention of zero decisive.
      store.insert([ev("signup", T0 - 30 * DAY, { props: { plan: "pro" } })], T0, true);
      const kept = setRetention(store, 0);
      store.purge(kept, T0, 1000);
      const rule = {
        label: "Few pro signups",
        name: "signup",
        condition: "below",
        metric: "total",
        threshold: 5,
        window: "5m",
        where: { plan: "pro" },
      };
      expect(alerts.preview(rule, T0)).toMatchObject({
        evaluation: { outcome: "unavailable", reason: "incomplete_data" },
      });
      alerts.create("al_no_raw", rule, T0);
      expect(tick(alerts, T0 + MIN).deliveries).toEqual([]);
      expect(alerts.get("al_no_raw")).toMatchObject({ state: "healthy", incidentId: null, lastError: "incomplete_data" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a configured property rollup for filtered alerts after raw events expire", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      store.setPropertyRollups("signup", ["plan"], T0 - 31 * DAY);
      store.insert(dailyPlanEvents(T0, "signup"), T0, true);
      const kept = setRetention(store, 0);
      store.purge(kept, T0, 1000);
      const rule = {
        label: "Few pro signups",
        name: "signup",
        condition: "below",
        metric: "total",
        threshold: 50,
        window: "7d",
        where: { plan: "pro" },
      };
      expect(alerts.preview(rule, T0)).toMatchObject({
        evaluation: { outcome: "ok", observedValue: 70 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a filtered window exactly as long as raw retention as covered", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      store.insert(dailyPlanEvents(T0, "signup"), T0, true);
      const kept = setRetention(store, 7);
      store.purge(kept, T0, 1000);
      const base = {
        label: "Few pro signups",
        name: "signup",
        condition: "below",
        metric: "total",
        threshold: 50,
        where: { plan: "pro" },
      };
      expect(alerts.preview({ ...base, window: "7d" }, T0)).toMatchObject({
        evaluation: { outcome: "ok", observedValue: 70 },
      });
      // Only the small clock-skew edge (up to 10 seconds) counts as covered, not a longer window.
      expect(alerts.preview({ ...base, windowMs: 7 * DAY + 11_000 }, T0)).toMatchObject({
        evaluation: { outcome: "unavailable", reason: "incomplete_data" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a drop rule unavailable when its baseline starts before raw retention", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      store.insert(dailyPlanEvents(T0, "signup"), T0, true);
      const kept = setRetention(store, 3);
      store.purge(kept, T0, 1000);
      const rule = {
        label: "Pro signup drop",
        name: "signup",
        condition: "drop",
        metric: "total",
        threshold: 50,
        window: "2d",
        where: { plan: "pro" },
      };
      // The current two days are covered, but the previous two-day baseline is only partly kept.
      expect(alerts.preview(rule, T0)).toMatchObject({
        evaluation: { outcome: "unavailable", reason: "incomplete_data", violated: null },
      });
      alerts.create("al_drop_pro", rule, T0);
      expect(tick(alerts, T0 + MIN).deliveries).toEqual([]);
      expect(alerts.get("al_drop_pro")).toMatchObject({ state: "healthy", lastError: "incomplete_data" });

      // With four days of raw retention from the start the equal baseline is covered and the drop is a real zero.
      const second = setup(T0);
      second.store.insert(dailyPlanEvents(T0, "signup"), T0, true);
      const four = setRetention(second.store, 4);
      second.store.purge(four, T0, 1000);
      expect(second.alerts.preview(rule, T0)).toMatchObject({ evaluation: { outcome: "ok", observedValue: 0 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("remembers purged raw gaps after retention is raised", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      store.insert(dailyPlanEvents(T0, "signup"), T0, true);
      const small = setRetention(store, 1);
      store.purge(small, T0, 1000);
      // Raising raw retention later does not bring back events already purged under the old one.
      const large = setRetention(store, 30);
      store.purge(large, T0, 1000);
      const rule = {
        label: "Few pro signups",
        name: "signup",
        condition: "below",
        metric: "total",
        threshold: 50,
        window: "7d",
        where: { plan: "pro" },
      };
      expect(alerts.preview(rule, T0)).toMatchObject({
        evaluation: { outcome: "unavailable", reason: "incomplete_data" },
      });
      // A window entirely after the recorded gap is complete.
      expect(alerts.preview({ ...rule, window: "12h" }, T0)).toMatchObject({
        evaluation: { outcome: "violation", observedValue: 10 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not recover a firing filtered rule when its window has incomplete raw events", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      setRetention(store, 30);
      store.insert(
        Array.from({ length: 10 }, (_, i) => ev("signup", T0 - 2 * DAY - (i + 1) * 1000, { props: { plan: "pro" } })),
        T0,
        true,
      );
      alerts.create(
        "al_firing",
        {
          label: "Pro signups",
          name: "signup",
          condition: "above",
          metric: "total",
          threshold: 0,
          window: "7d",
          where: { plan: "pro" },
        },
        T0,
      );
      expect(tick(alerts, T0 + MIN).deliveries).toMatchObject([{ kind: "firing" }]);
      const incident = alerts.get("al_firing")!.incidentId!;

      // Shortening retention removes the events; the now-uncovered window must not read as zero
      // and emit a false recovery.
      const short = setRetention(store, 1);
      store.purge(short, T0 + MIN, 1000);
      expect(tick(alerts, T0 + 2 * MIN).deliveries).toEqual([]);
      expect(alerts.get("al_firing")).toMatchObject({
        state: "firing",
        incidentId: incident,
        lastError: "incomplete_data",
      });
      expect(alerts.transitions({ ruleId: "al_firing", limit: 10 }).map((t) => t.kind)).toEqual(["firing"]);
      expect(alerts.incidents({ ruleId: "al_firing", limit: 10 })).toMatchObject([{ id: incident, status: "firing" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("neither fires nor recovers a filtered rule when its raw scan is over the limit", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { db, alerts } = setup(T0);
      db.prepare(
        `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
         INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, visitor, props, increment, web)
         SELECT ?, ?, 'scan_alert', NULL, NULL, NULL, NULL, NULL, '{"plan":"pro"}', 1, NULL FROM seq`,
      ).run(RAW_SCAN_QUERY_ROWS + 1, T0 - 1000, T0);
      const input = {
        label: "Scan refusal",
        name: "scan_alert",
        condition: "above",
        metric: "total",
        threshold: 0,
        window: "5m",
        where: { plan: "pro" },
      };
      expect(alerts.preview(input, T0)).toMatchObject({
        evaluation: {
          outcome: "unavailable",
          reason: "raw_scan_limit_exceeded",
          violated: null,
          observedValue: null,
          scanError: { code: "raw_scan_limit_exceeded", message: expect.stringMatching(/shorter range/) },
        },
      });

      alerts.create("al_scan", input, T0);
      expect(tick(alerts, T0 + MIN).deliveries).toEqual([]);
      expect(alerts.get("al_scan")).toMatchObject({ state: "healthy", incidentId: null, lastError: "raw_scan_limit_exceeded" });

      // A firing rule keeps its incident too: the refusal is not evidence that the value recovered.
      db.prepare(`UPDATE alerts SET state = 'firing', incident_id = 'inc_scan', incident_started_at = ? WHERE id = 'al_scan'`).run(T0);
      expect(tick(alerts, T0 + 2 * MIN).deliveries).toEqual([]);
      expect(alerts.get("al_scan")).toMatchObject({ state: "firing", incidentId: "inc_scan", lastError: "raw_scan_limit_exceeded" });
      expect(alerts.transitions({ ruleId: "al_scan", limit: 10 })).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports stale gauges through freshness monitors and never fires on never_seen or unmonitored events", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      store.insert([ev("pool", T0, { type: "gauge", value: 7, expectedIntervalMs: 5 * MIN, graceMs: MIN })], T0, true);
      alerts.create("al_stale", { label: "Stale pool", name: "pool", condition: "staleGauge", window: "1m" }, T0);
      alerts.create("al_unknown", { label: "Unknown gauge", name: "unknown_pool", condition: "staleGauge", window: "1m" }, T0);
      tick(alerts, T0 + 5 * MIN);
      expect(alerts.get("al_stale")!.state).toBe("healthy");
      expect(alerts.get("al_unknown")).toMatchObject({ state: "healthy", lastError: "never_seen" });
      const fired = tick(alerts, T0 + 6 * MIN);
      expect(fired.deliveries.map((d) => d.rule.id)).toEqual(["al_stale"]);
      expect(fired.deliveries[0]).toMatchObject({ kind: "firing", observedValue: 6 * MIN, threshold: 6 * MIN });
      expect(alerts.get("al_unknown")!.state).toBe("healthy");

      store.insert([ev("pool", T0 + 7 * MIN, { type: "gauge", value: 0 })], T0 + 7 * MIN, true);
      const recovered = tick(alerts, T0 + 8 * MIN);
      expect(recovered.deliveries).toMatchObject([{ kind: "recovered", rule: { id: "al_stale" } }]);
      expect(alerts.get("al_stale")!.state).toBe("recovered");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fires once per incident through flapping and emits a recovery for each incident", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      alerts.create("al_flap", { label: "High pool", name: "pool", condition: "above", metric: "lastValue", threshold: 10, window: "1m" }, T0);
      const put = (at: number, value: number) => store.insert([ev("pool", at, { type: "gauge", value })], at, true);
      put(T0, 20);
      const first = tick(alerts, T0 + MIN);
      expect(first.deliveries).toMatchObject([{ kind: "firing", incidentStartedAt: new Date(T0 + MIN).toISOString() }]);
      const inc1 = alerts.get("al_flap")!.incidentId!;
      // Repeated violating evaluations while firing emit nothing new.
      expect(tick(alerts, T0 + 2 * MIN).deliveries).toEqual([]);
      put(T0 + 2 * MIN, 5);
      const recover1 = tick(alerts, T0 + 3 * MIN);
      expect(recover1.deliveries).toMatchObject([{ kind: "recovered", incidentId: inc1, incidentStartedAt: new Date(T0 + MIN).toISOString() }]);
      expect(alerts.get("al_flap")!.state).toBe("recovered");
      // Another healthy evaluation moves quietly back to healthy without another transition.
      expect(tick(alerts, T0 + 4 * MIN).deliveries).toEqual([]);
      expect(alerts.get("al_flap")!.state).toBe("healthy");
      put(T0 + 4 * MIN, 30);
      const second = tick(alerts, T0 + 5 * MIN);
      expect(second.deliveries).toMatchObject([{ kind: "firing" }]);
      const inc2 = alerts.get("al_flap")!.incidentId!;
      expect(inc2).not.toBe(inc1);
      put(T0 + 5 * MIN, 0);
      const recover2 = tick(alerts, T0 + 6 * MIN);
      expect(recover2.deliveries).toMatchObject([{ kind: "recovered", incidentId: inc2 }]);
      const flapTransitions = alerts.transitions({ ruleId: "al_flap", limit: 20 });
      expect(flapTransitions.map((t) => [t.kind, t.incidentId])).toEqual([
        ["recovered", inc2],
        ["firing", inc2],
        ["recovered", inc1],
        ["firing", inc1],
      ]);
      expect(flapTransitions.map((t) => t.incidentStartedAt)).toEqual([
        new Date(T0 + 5 * MIN).toISOString(),
        new Date(T0 + 5 * MIN).toISOString(),
        new Date(T0 + MIN).toISOString(),
        new Date(T0 + MIN).toISOString(),
      ]);
      expect(alerts.incidents({ ruleId: "al_flap", limit: 20 }).map((i) => [i.id, i.status])).toEqual([
        [inc2, "recovered"],
        [inc1, "recovered"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("suppresses repeated incidents during cooldown and allows a new one after it", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      alerts.create("al_cool", { label: "High pool", name: "pool", condition: "above", metric: "lastValue", threshold: 10, window: "1m", cooldown: "5m" }, T0);
      const put = (at: number, value: number) => store.insert([ev("pool", at, { type: "gauge", value })], at, true);
      put(T0, 20);
      expect(tick(alerts, T0 + MIN).deliveries).toMatchObject([{ kind: "firing" }]);
      const firstIncident = alerts.get("al_cool")!.incidentId!;
      put(T0 + MIN, 5);
      expect(tick(alerts, T0 + 2 * MIN).deliveries).toMatchObject([{ kind: "recovered", incidentId: firstIncident }]);
      expect(alerts.get("al_cool")!.cooldownUntil).toBe(new Date(T0 + 7 * MIN).toISOString());

      // Flapping inside cooldown is ignored.
      put(T0 + 2 * MIN, 20);
      expect(tick(alerts, T0 + 3 * MIN).deliveries).toEqual([]);
      expect(alerts.get("al_cool")!.state).toBe("recovered");
      expect(tick(alerts, T0 + 4 * MIN).deliveries).toEqual([]);
      // At and after the end of cooldown the same lingering condition opens a new incident.
      const after = tick(alerts, T0 + 7 * MIN);
      expect(after.deliveries).toMatchObject([{ kind: "firing" }]);
      expect(after.deliveries[0]!.incidentId).not.toBe(firstIncident);
      expect(alerts.get("al_cool")!.incidentId).not.toBe(firstIncident);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not evaluate paused rules and resumes from the persisted state", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      alerts.create("al_pause", { label: "High pool", name: "pool", condition: "above", metric: "lastValue", threshold: 10, window: "1m" }, T0);
      store.insert([ev("pool", T0, { type: "gauge", value: 20 })], T0, true);
      expect(tick(alerts, T0 + MIN).deliveries).toMatchObject([{ kind: "firing" }]);
      const incident = alerts.get("al_pause")!.incidentId!;
      alerts.setPaused("al_pause", true, T0 + MIN);
      expect(alerts.get("al_pause")).toMatchObject({ paused: true, state: "firing", incidentId: incident, nextEvaluationAt: null });
      expect(alerts.nextCheckAt()).toBeNull();
      store.insert([ev("pool", T0 + 2 * MIN, { type: "gauge", value: 0 })], T0 + 2 * MIN, true);
      expect(tick(alerts, T0 + 3 * MIN).deliveries).toEqual([]);
      expect(alerts.get("al_pause")).toMatchObject({ state: "firing", incidentId: incident });

      alerts.setPaused("al_pause", false, T0 + 4 * MIN);
      expect(alerts.get("al_pause")!.nextEvaluationAt).toBe(new Date(T0 + 4 * MIN + 1000).toISOString());
      const recovered = tick(alerts, T0 + 4 * MIN + 1000);
      expect(recovered.deliveries).toMatchObject([{ kind: "recovered", incidentId: incident }]);
      expect(alerts.get("al_pause")!.state).toBe("recovered");
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers once and keeps the same incident id from firing through recovery", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      alerts.create(
        "al_rate",
        { label: "Low success", name: "job", condition: "lowSuccessRate", threshold: 0.2, window: "30m", minSamples: 50 },
        T0,
      );
      store.insert(
        [
          ...Array.from({ length: 45 }, (_, i) => ev("job", T0 + i, { ok: false, reason: "x" })),
          ...Array.from({ length: 5 }, (_, i) => ev("job", T0 + 45 + i, { ok: true })),
        ],
        T0 + 100,
        true,
      );
      // 5 ok / 50 outcomes = 10% < 20% -> fire after some time has passed; evaluate at T0+1m.
      const fired = tick(alerts, T0 + MIN);
      expect(fired.deliveries).toMatchObject([{ kind: "firing", observedValue: 0.1, threshold: 0.2 }]);
      const incident = fired.deliveries[0]!.incidentId!;
      expect(incident).toMatch(/^inc_/);
      expect(alerts.get("al_rate")).toMatchObject({ state: "firing", incidentId: incident });

      // A healthy evaluation closes the incident and emits exactly one recovery with the same id.
      store.insert(Array.from({ length: 50 }, (_, i) => ev("job", T0 + 2 * MIN + i, { ok: true })), T0 + 2 * MIN + 100, true);
      const recovered = tick(alerts, T0 + 3 * MIN);
      expect(recovered.deliveries).toMatchObject([{ kind: "recovered", incidentId: incident }]);
      expect(alerts.get("al_rate")).toMatchObject({ state: "recovered", incidentId: null });
      expect(tick(alerts, T0 + 4 * MIN).deliveries).toEqual([]);
      expect(alerts.transitions({ ruleId: "al_rate", limit: 10 }).map((t) => [t.kind, t.incidentId])).toEqual([
        ["recovered", incident],
        ["firing", incident],
      ]);
      expect(alerts.incidents({ ruleId: "al_rate", limit: 10 })).toMatchObject([
        { id: incident, status: "recovered", recoveryEventId: recovered.deliveries[0]!.eventId },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists rules, deadlines and open incidents across a store restart", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const first = setup(T0);
      first.alerts.create("al_restart", body(), T0);
      tick(first.alerts, T0 + 1000);
      const fired = tick(first.alerts, T0 + 15 * MIN);
      expect(fired.deliveries).toMatchObject([{ kind: "firing" }]);
      const incident = first.alerts.get("al_restart")!.incidentId!;
      const next = first.alerts.get("al_restart")!.nextEvaluationAt;

      // Reopen the same SQLite database with fresh Store and AlertStore instances.
      const store2 = new Store(first.sql, first.transaction);
      const alerts2 = new AlertStore(first.sql, first.transaction, store2, (id) => `/dashboard#b/test/alerts?rule=${id}`);
      expect(store2.isReady()).toBe(true);
      expect(alerts2.get("al_restart")).toMatchObject({ state: "firing", incidentId: incident, nextEvaluationAt: next });
      // A duplicate alarm at the same moment does nothing, even on the restarted object.
      expect(alerts2.evaluateDue(T0 + 15 * MIN, 50)).toMatchObject({ evaluated: 0, deliveries: [] });
      expect(alerts2.transitions({ ruleId: "al_restart", limit: 10 }).map((t) => t.kind)).toEqual(["firing"]);

      store2.insert([ev("heartbeat", T0 + 16 * MIN)], T0 + 16 * MIN, true);
      const recovered = alerts2.evaluateDue(T0 + 16 * MIN + MIN, 50);
      expect(recovered.deliveries).toMatchObject([{ kind: "recovered", incidentId: incident }]);
      expect(alerts2.get("al_restart")!.state).toBe("recovered");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores duplicate alarm runs and keeps transitions bounded", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { alerts } = setup(T0);
      alerts.create("al_dup", body(), T0);
      tick(alerts, T0 + 1000);
      const first = alerts.evaluateDue(T0 + 15 * MIN, 50);
      expect(first.deliveries).toHaveLength(1);
      const again = alerts.evaluateDue(T0 + 15 * MIN, 50);
      expect(again).toMatchObject({ evaluated: 0, deliveries: [] });
      expect(alerts.transitions({ ruleId: "al_dup", limit: 10 })).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resolve an incident on evaluation errors", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { db, store, alerts } = setup(T0);
      alerts.create("al_err", { label: "High pool", name: "pool", condition: "above", metric: "lastValue", threshold: 10, window: "1m" }, T0);
      store.insert([ev("pool", T0, { type: "gauge", value: 20 })], T0, true);
      expect(tick(alerts, T0 + MIN).deliveries).toMatchObject([{ kind: "firing" }]);
      const incident = alerts.get("al_err")!.incidentId!;
      // Break the metric table so the evaluator throws; the incident and state must survive.
      db.exec(`DROP TABLE rollups`);
      const broken = tick(alerts, T0 + 2 * MIN);
      expect(broken.deliveries).toEqual([]);
      expect(alerts.get("al_err")).toMatchObject({ state: "firing", incidentId: incident, lastError: "evaluation_failed" });
      expect(alerts.incidents({ ruleId: "al_err", limit: 10 })).toMatchObject([{ id: incident, status: "firing", recoveryEventId: null }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resolve an incident on insufficient samples or a zero baseline", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      alerts.create(
        "al_few",
        { label: "Low success", name: "job", condition: "lowSuccessRate", threshold: 0.2, window: "5m", minSamples: 50 },
        T0,
      );
      store.insert(Array.from({ length: 50 }, (_, i) => ev("job", T0 + i, { ok: false, reason: "x" })), T0 + 100, true);
      expect(tick(alerts, T0 + MIN).deliveries).toMatchObject([{ kind: "firing" }]);
      const incident = alerts.get("al_few")!.incidentId!;

      // After the original outcomes leave the 5m window only one outcome remains: too few samples to decide.
      store.insert([ev("job", T0 + 10 * MIN, { ok: true })], T0 + 10 * MIN, true);
      const insufficient = tick(alerts, T0 + 12 * MIN);
      expect(insufficient.deliveries).toEqual([]);
      expect(alerts.get("al_few")).toMatchObject({ state: "firing", incidentId: incident, lastError: "insufficient_samples" });
      expect(alerts.incidents({ ruleId: "al_few", limit: 10 })).toMatchObject([{ id: incident, status: "firing" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("evaluates above and below thresholds with property and outcome filters in preview", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { store, alerts } = setup(T0);
      store.insert(
        [
          ev("api", T0 + 1, { ok: false, reason: "timeout", props: { provider: "webshare" } }),
          ev("api", T0 + 2, { ok: false, reason: "timeout", props: { provider: "other" } }),
          ev("api", T0 + 3, { ok: true, props: { provider: "webshare" } }),
        ],
        T0 + 10,
        true,
      );
      const preview = alerts.preview(
        {
          label: "Webshare failures",
          name: "api",
          condition: "above",
          metric: "total",
          status: "fail",
          threshold: 0,
          window: "5m",
          where: { provider: "webshare" },
        },
        T0 + MIN,
      );
      expect(preview).toMatchObject({
        rule: { label: "Webshare failures", where: { provider: "webshare" }, status: "fail" },
        evaluation: { outcome: "violation", violated: true, observedValue: 1, threshold: 0, sampleCount: 2 },
      });
      expect(alerts.list()).toEqual([]);
      expect(alerts.transitions({ limit: 10 })).toEqual([]);
      const created = alerts.create(
        "al_filter",
        { label: "Webshare failures", name: "api", condition: "above", metric: "total", status: "fail", threshold: 0, window: "5m", where: { provider: "webshare" } },
        T0,
      ) as AlertRule;
      expect(created.where).toEqual({ provider: "webshare" });
      const fired = tick(alerts, T0 + MIN);
      expect(fired.deliveries).toMatchObject([{ kind: "firing", rule: { where: { provider: "webshare" }, status: "fail" } }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports CRUD, pause/resume, caps rules and cascades history on delete", () => {
    const { alerts } = setup(T0);
    const made = alerts.create("al_crud", { label: "One", name: "heartbeat", condition: "noData", window: "5m" }, T0) as AlertRule;
    expect(made).toMatchObject({ id: "al_crud", label: "One", state: "healthy", paused: false });
    const edited = alerts.update("al_crud", { label: "Renamed", window: "10m" }, T0 + 1) as AlertRule;
    expect(edited).toMatchObject({ label: "Renamed", windowMs: 10 * MIN });
    expect(alerts.update("al_crud", { threshold: 2 }, T0 + 2)).toMatchObject({ error: 'threshold must be null for condition "noData"' });
    expect(alerts.update("missing", { label: "x" }, T0 + 2)).toBeNull();
    expect(alerts.setPaused("al_crud", true, T0 + 3)).toMatchObject({ paused: true, nextEvaluationAt: null });
    expect(alerts.setPaused("al_crud", false, T0 + 4)).toMatchObject({ paused: false });
    for (let i = 1; i < MAX_ALERTS; i++) {
      expect(alerts.create(`al_${String(i).padStart(3, "0")}`, { label: `Rule ${i}`, name: "heartbeat", condition: "noData", window: "5m" }, T0 + 10 + i)).not.toBe("full");
    }
    expect(alerts.create("al_full", { label: "Full", name: "heartbeat", condition: "noData", window: "5m" }, T0 + 100)).toBe("full");
    expect(alerts.remove("al_crud")).toBe(true);
    expect(alerts.remove("al_crud")).toBe(false);
    expect(alerts.get("al_crud")).toBeNull();
  });

  it("creates alert tables for an existing bucket when it next opens", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const tx = memoryTransaction(db);
    const first = new Store(sql, tx);
    first.initialize("hash", T0);
    first.insert([ev("old", T0)], T0, true);
    db.exec(`DROP TABLE alert_transitions; DROP TABLE alert_incidents; DROP TABLE alerts;`);
    db.exec(`DELETE FROM meta WHERE k = 'alerts_schema'`);
    const reopened = new Store(sql, tx);
    expect(reopened.isReady()).toBe(true);
    expect(reopened.recent({ name: "old", before: null, limit: 1 })).toHaveLength(1);
    const alerts = new AlertStore(sql, tx, reopened);
    expect(alerts.list()).toEqual([]);
    expect(alerts.create("al_up", { label: "Up", name: "old", condition: "noData", window: "5m" }, T0)).toMatchObject({ id: "al_up" });
  });

  it("upgrades the first alert schema with empty destinations and nullable incident start and window fields", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    const tx = memoryTransaction(db);
    const first = new Store(sql, tx);
    first.initialize("hash", T0);
    db.exec(`DROP TABLE alert_deliveries; DROP TABLE alert_destinations; DROP TABLE alert_transitions; DROP TABLE alert_incidents; DROP TABLE alerts;`);
    db.exec(`CREATE TABLE alerts (
      id TEXT PRIMARY KEY, label TEXT NOT NULL, name TEXT NOT NULL, metric TEXT NOT NULL, condition TEXT NOT NULL,
      threshold REAL, window_ms INTEGER NOT NULL, min_samples INTEGER NOT NULL, consecutive_violations INTEGER NOT NULL,
      cooldown_ms INTEGER NOT NULL, filter TEXT NOT NULL, outcome TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL, consecutive INTEGER NOT NULL DEFAULT 0, incident_id TEXT, incident_started_at INTEGER,
      cooldown_until INTEGER, last_evaluated_at INTEGER, last_transition_at INTEGER, last_observed_value REAL,
      last_error TEXT, next_eval_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`);
    db.exec(`CREATE TABLE alert_transitions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, rule_id TEXT NOT NULL, incident_id TEXT,
      kind TEXT NOT NULL, timestamp INTEGER NOT NULL, rule_snapshot TEXT NOT NULL, observed_value REAL,
      threshold REAL, sample_count INTEGER, dashboard_link TEXT NOT NULL
    )`);
    db.exec(`CREATE TABLE alert_incidents (
      id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, rule_snapshot TEXT NOT NULL, status TEXT NOT NULL,
      started_at INTEGER NOT NULL, recovered_at INTEGER, firing_event_id TEXT NOT NULL, recovery_event_id TEXT,
      observed_value REAL, threshold REAL, dashboard_link TEXT NOT NULL
    )`);
    const oldCreated = T0 - DAY;
    db.prepare(`INSERT INTO alerts (id, label, name, metric, condition, threshold, window_ms, min_samples, consecutive_violations, cooldown_ms, filter, outcome, paused, state, consecutive, next_eval_at, created_at, updated_at)
      VALUES ('al_old', 'Old rule', 'old', 'total', 'noData', NULL, 300000, 0, 1, 0, '{}', 'all', 0, 'healthy', 0, ?, ?, ?)`).run(T0, oldCreated, oldCreated);
    const oldSnapshot = JSON.stringify({
      id: "al_old", label: "Old rule", name: "old", metric: "total", condition: "noData", threshold: null,
      windowMs: 300000, minSamples: 0, consecutiveViolations: 1, cooldownMs: 0, where: {}, status: "all", paused: false,
    });
    db.prepare(`INSERT INTO alert_transitions (event_id, rule_id, incident_id, kind, timestamp, rule_snapshot, observed_value, threshold, sample_count, dashboard_link)
      VALUES ('ale_old', 'al_old', NULL, 'healthy', ?, ?, NULL, NULL, NULL, '/dashboard#b/test/alerts?rule=al_old')`).run(T0, oldSnapshot);
    db.exec(`DELETE FROM meta WHERE k = 'alerts_schema'`);

    const reopened = new Store(sql, tx);
    expect(reopened.isReady()).toBe(true);
    const alerts = new AlertStore(sql, tx, reopened);
    expect(alerts.get("al_old")).toMatchObject({
      id: "al_old",
      destinationIds: [],
      silenceFrom: new Date(oldCreated).toISOString(),
      createdAt: new Date(oldCreated).toISOString(),
    });
    expect(alerts.transitions({ limit: 10 })[0]).toMatchObject({ eventId: "ale_old", incidentStartedAt: null, windowFrom: null, windowTo: null, rule: { destinationIds: [] } });
    expect(alerts.create("al_new", { label: "New", name: "old", condition: "noData", window: "5m" }, T0)).toMatchObject({ id: "al_new" });
    // The upgraded rule keeps its creation as the silence baseline: a day-old window fires as before.
    expect(alerts.evaluateDue(T0, 10).deliveries).toMatchObject([{ kind: "firing", rule: { id: "al_old" } }]);
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('alert_destinations', 'alert_deliveries') ORDER BY name`).all().map((row) => row.name);
    expect(tables).toEqual(["alert_deliveries", "alert_destinations"]);
  });
});

it("uses accepted entries for minimum samples, including zero increments", () => {
  const { store, alerts } = setup();
  const event = (amount: number) => ev("jobs", T0 + 1, { type: "counter", value: amount, props: { provider: "a" } });
  store.insert([event(738)], T0 + 10, true);
  const preview = (where: Record<string, string>) => alerts.preview({
    label: "Jobs", name: "jobs", condition: "above", metric: "total",
    window: "5m", threshold: 700, minSamples: 2, where,
  }, T0 + MIN);
  for (const filter of [{}, {provider: "a"}] as Record<string,string>[]) {
    expect(preview(filter)).toMatchObject({ evaluation: { outcome: "unavailable", reason: "insufficient_samples", sampleCount: 1 } });
  }
  store.insert([event(0)], T0 + 20, true);
  for (const filter of [{}, {provider: "a"}] as Record<string,string>[]) {
    expect(preview(filter)).toMatchObject({ evaluation: { outcome: "violation", observedValue: 738, sampleCount: 2 } });
  }
});

describe("exact alert windows", () => {
  const evaluate = (alerts: AlertStore, body: Record<string, unknown>, now: number) => {
    const preview = alerts.preview(body, now);
    if ("error" in preview) throw new Error(preview.error);
    return preview.evaluation;
  };

  it("counts steady traffic exactly for above, below and drop at every minute offset in a slot", () => {
    const { store, alerts } = setup(T0);
    const events: NormalizedEvent[] = [];
    for (let t = T0 - 2 * HOUR; t < T0 + 25 * MIN; t += 6_000) events.push(ev("hit", t));
    store.insert(events, T0 + 25 * MIN, true);
    const slotStart = T0 + 10 * MIN;
    for (const windowMs of [MIN, 5 * MIN, 15 * MIN, HOUR]) {
      const window = `${windowMs / MIN}m`;
      const offsets = Array.from({ length: 5 }, (_, i) => slotStart + i * MIN);
      const currents = offsets.map((at) => events.filter((e) => e.ts >= at - windowMs && e.ts <= at).length);
      const previous = offsets.map(
        (at) => events.filter((e) => e.ts >= at - 2 * windowMs && e.ts < at - windowMs).length,
      );
      const maxCurrent = Math.max(...currents);
      const minCurrent = Math.min(...currents);
      for (const [i, at] of offsets.entries()) {
        const high = evaluate(
          alerts,
          { label: "High", name: "hit", condition: "above", metric: "total", threshold: maxCurrent, window },
          at,
        );
        expect(high).toMatchObject({
          outcome: "ok",
          violated: false,
          observedValue: currents[i],
          sampleCount: currents[i],
          from: new Date(at - windowMs).toISOString(),
          to: new Date(at).toISOString(),
        });
        const low = evaluate(
          alerts,
          { label: "Low", name: "hit", condition: "below", metric: "total", threshold: minCurrent, window },
          at,
        );
        expect(low).toMatchObject({
          outcome: "ok",
          violated: false,
          observedValue: currents[i],
          sampleCount: currents[i],
        });
        const expectedDrop = ((previous[i]! - currents[i]!) / previous[i]!) * 100;
        const drop = evaluate(
          alerts,
          { label: "Drop", name: "hit", condition: "drop", metric: "total", threshold: 1, window },
          at,
        );
        expect(drop).toMatchObject({ outcome: "ok", violated: false });
        expect(drop.observedValue).toBeCloseTo(expectedDrop, 6);
      }
    }
  });

  it("fires below 1 over 1m at the first evaluation after an empty minute", () => {
    const { store, alerts } = setup(T0);
    const stopAt = T0 + 6 * MIN;
    const events: NormalizedEvent[] = [];
    for (let t = T0 - 10 * MIN; t < stopAt; t += 6_000) events.push(ev("hit", t));
    store.insert(events, stopAt, true);
    alerts.create(
      "al_empty",
      { label: "Stopped", name: "hit", condition: "below", metric: "total", threshold: 1, window: "1m" },
      stopAt,
    );
    const fired = alerts.evaluateDue(stopAt + MIN, 10);
    expect(fired.deliveries).toMatchObject([{ kind: "firing", observedValue: 0, sampleCount: 0 }]);
    expect(fired.deliveries[0]).toMatchObject({
      windowFrom: new Date(stopAt).toISOString(),
      windowTo: new Date(stopAt + MIN).toISOString(),
    });
  });

  it("keeps lowSuccessRate outcomes from before the trailing window out", () => {
    const { store, alerts } = setup(T0);
    const at = T0 + 4 * MIN;
    store.insert(
      [
        ...Array.from({ length: 50 }, (_, i) => ev("job", T0 + i, { ok: false, reason: "x" })),
        ...Array.from({ length: 10 }, (_, i) => ev("job", at, { ok: true })),
      ],
      at + 100,
      true,
    );
    const preview = evaluate(
      alerts,
      { label: "Low success", name: "job", condition: "lowSuccessRate", threshold: 0.5, window: "1m" },
      at,
    );
    expect(preview).toMatchObject({
      outcome: "ok",
      violated: false,
      observedValue: 1,
      sampleCount: 10,
      from: new Date(T0 + 3 * MIN).toISOString(),
      to: new Date(at).toISOString(),
    });
  });

  it("uses aligned non-overlapping windows and reports their bounds when raw events are not kept", () => {
    const { store, alerts } = setup(T0);
    const now = T0 + 3 * MIN;
    const events: NormalizedEvent[] = [];
    for (let t = T0 - 10 * MIN; t < now; t += 6_000) events.push(ev("hit", t));
    store.insert(events, now, false);

    const alignedFrom = T0 - 5 * MIN;
    const alignedTo = T0;
    const counted = events.filter((e) => e.ts >= alignedFrom && e.ts < alignedTo).length;
    expect(
      store.countStatsExact([{ name: "hit", where: [], status: "all", metric: "total" }], alignedFrom, alignedTo)[0],
    ).toMatchObject({ complete: true, value: counted, samples: counted });
    const previousFrom = alignedFrom - 5 * MIN;
    const previousCount = events.filter((e) => e.ts >= previousFrom && e.ts < alignedFrom).length;
    const high = evaluate(
      alerts,
      { label: "High", name: "hit", condition: "above", metric: "total", threshold: counted, window: "5m" },
      now,
    );
    expect(high).toMatchObject({
      outcome: "ok",
      violated: false,
      observedValue: counted,
      sampleCount: counted,
      from: new Date(alignedFrom).toISOString(),
      to: new Date(alignedTo).toISOString(),
    });
    const drop = evaluate(
      alerts,
      { label: "Drop", name: "hit", condition: "drop", metric: "total", threshold: 1, window: "5m" },
      now,
    );
    expect(drop).toMatchObject({
      outcome: "ok",
      violated: false,
      from: new Date(alignedFrom).toISOString(),
      to: new Date(alignedTo).toISOString(),
    });
    expect(drop.observedValue).toBeCloseTo(((previousCount - counted) / previousCount) * 100, 6);

    const short = evaluate(
      alerts,
      { label: "Short", name: "hit", condition: "below", metric: "total", threshold: 1, window: "1m" },
      now,
    );
    expect(short).toMatchObject({ outcome: "unavailable", reason: "window_too_short" });

    alerts.create(
      "al_aligned",
      { label: "Aligned", name: "hit", condition: "above", metric: "total", threshold: 0, window: "5m" },
      T0 - 10 * MIN,
    );
    expect(alerts.evaluateDue(now, 10).deliveries).toMatchObject([
      {
        kind: "firing",
        observedValue: counted,
        windowFrom: new Date(alignedFrom).toISOString(),
        windowTo: new Date(alignedTo).toISOString(),
      },
    ]);
  });

  it("aligns fallback windows to a coarser tier when finer rollups were purged", () => {
    const { store, alerts } = setup(T0);
    const now = T0 + 10 * MIN;
    const events: NormalizedEvent[] = [];
    for (let t = T0 - 3 * HOUR; t < now; t += 6_000) events.push(ev("hit", t));
    store.insert(events, now, false);
    store.purge({ raw: 0, "5m": 1, "1h": 400, "1d": null }, T0 + 2 * 24 * HOUR, 1_000_000);
    const query = { name: "hit", where: [], status: "all" as const, metric: "total" as const };
    expect(store.countStatsExact([query], T0 - 10 * MIN, T0 + 5 * MIN)[0]).toMatchObject({ complete: false });
    expect(store.countStatsExact([query], T0 - HOUR, T0)[0]).toMatchObject({ complete: true });
    const alignedFrom = T0 - HOUR;
    const alignedTo = T0;
    const counted = events.filter((e) => e.ts >= alignedFrom && e.ts < alignedTo).length;
    const high = evaluate(
      alerts,
      { label: "High", name: "hit", condition: "above", metric: "total", threshold: counted, window: "1h" },
      now,
    );
    expect(high).toMatchObject({
      outcome: "ok",
      violated: false,
      observedValue: counted,
      sampleCount: counted,
      from: new Date(alignedFrom).toISOString(),
      to: new Date(alignedTo).toISOString(),
    });
  });
});

it("does not silence minSamples on legacy rollup rows or a legacy drop baseline", () => {
  const FIVE_MIN = 5 * MIN;
  const now = T0 + 20 * MIN;
  const db = new DatabaseSync(":memory:");
  const sql = memorySql(db);
  const transaction = memoryTransaction(db);
  const old = new Store(sql, transaction);
  expect(old.initialize("hash", T0, undefined, "oc_test_aaaaaaaa")).toBe(true);
  // An older bucket has no submission counts or stats_complete flag.
  for (const table of ["rollups", "rollups_1h", "rollups_1d"]) {
    db.exec(`ALTER TABLE ${table} DROP COLUMN submissions`);
    db.exec(`ALTER TABLE ${table} DROP COLUMN value_min`);
    db.exec(`ALTER TABLE ${table} DROP COLUMN value_max`);
    db.exec(`ALTER TABLE ${table} DROP COLUMN stats_complete`);
  }
  for (const [table, slot, total] of [
    ["rollups", T0, 60],
    ["rollups", T0 + FIVE_MIN, 30],
    ["rollups_1h", T0, 90],
    ["rollups_1d", T0, 90],
  ] as const) {
    db.prepare(`INSERT INTO ${table} (name, slot, total, ok, fail, value_sum, value_count) VALUES ('jobs', ?, ?, 0, 0, 0, 0)`).run(slot, total);
  }

  const store = new Store(sql, transaction);
  expect(store.isReady()).toBe(true);
  const alerts = new AlertStore(sql, transaction, store, (id) => `/dashboard#b/test/alerts?rule=${id}`);
  store.insert(
    [
      // The second legacy slot also receives a new event, so its row is only partly covered.
      ev("jobs", T0 + FIVE_MIN + 1000),
      ...Array.from({ length: 30 }, (_, i) => ev("jobs", T0 + 10 * MIN + 1000 + i)),
      ...Array.from({ length: 50 }, (_, i) => ev("jobs", T0 + 15 * MIN + 1000 + i)),
    ],
    now,
    true,
  );

  // Legacy 60 + legacy/partial 31 = 91 samples; an old row alone would read as 0 and the
  // partial row as 1, both below the minimum of 80.
  expect(
    alerts.preview(
      { label: "Old jobs", name: "jobs", condition: "above", metric: "total", threshold: 50, window: "10m", minSamples: 80 },
      T0 + 10 * MIN,
    ),
  ).toMatchObject({ evaluation: { outcome: "violation", violated: true, observedValue: 91, sampleCount: 91 } });

  // The previous equal window of a drop rule has 91 samples (legacy + partial) and the current
  // has 80 fresh submissions, so the 12.1% drop is decided instead of silenced.
  const drop = alerts.preview(
    { label: "Drop", name: "jobs", condition: "drop", metric: "total", threshold: 10, window: "10m", minSamples: 80 },
    now,
  );
  expect(drop).toMatchObject({ evaluation: { outcome: "violation", violated: true, sampleCount: 80, threshold: 10 } });
  if ("evaluation" in drop) expect(drop.evaluation.observedValue).toBeCloseTo(((91 - 80) / 91) * 100);
});
