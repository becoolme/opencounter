import { describe, expect, it } from "vitest";
import { STATS_ORDER_SCRIPT, renderDashboard } from "../src/dashboard";

describe("dashboard", () => {
  it("ships an inline script that parses", () => {
    const html = renderDashboard("n");
    const scripts = [...html.matchAll(/<script nonce="n">([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(scripts).toHaveLength(1);
    // Compiles without running: a syntax error here would leave the page blank.
    expect(() => new Function(scripts[0]!)).not.toThrow();
    expect(scripts[0]).toContain(String.raw`^\s*[0-9]+`);
    expect(scripts[0]).toContain("Freshness monitor · ");
    const start = scripts[0]!.indexOf("function durationValue");
    const end = scripts[0]!.indexOf("\n\n/** Sets", start);
    const durationValue = new Function(`${scripts[0]!.slice(start, end)}; return durationValue`)() as (text: string) => number | null;
    expect(durationValue("5m")).toBe(300_000);
    expect(durationValue("90s")).toBe(90_000);
    expect(durationValue("300000")).toBe(300_000);
    expect(durationValue("soon")).toBeNull();
    const bumpStart = scripts[0]!.indexOf("function bumpSeen");
    const bumpEnd = scripts[0]!.indexOf("\nfunction monitorAge", bumpStart);
    const bumpSeen = new Function(`${scripts[0]!.slice(bumpStart, bumpEnd)}; return bumpSeen`)() as (row: Record<string, unknown>, ts: number) => void;
    const before = Date.now();
    const row: Record<string, unknown> = { lastSeenAt: new Date(before - 400_000).toISOString(), staleAt: new Date(before - 40_000).toISOString(), state: "stale", expectedIntervalMs: 300_000, graceMs: 60_000 };
    bumpSeen(row, before);
    expect(row.state).toBe("fresh");
    expect(Date.parse(String(row.staleAt))).toBe(before + 360_000);
    const stateStart = scripts[0]!.indexOf("function monitorStateOf");
    const stateEnd = scripts[0]!.indexOf("\nfunction monitorNum", stateStart);
    const monitorStateOf = new Function(`${scripts[0]!.slice(stateStart, stateEnd)}; return monitorStateOf`)() as (row: Record<string, unknown>, now?: number) => string;
    const sample = { lastSeenAt: new Date(before).toISOString(), staleAt: new Date(before + 360_000).toISOString(), expectedIntervalMs: 300_000, graceMs: 60_000 };
    expect(monitorStateOf(sample, before + 359_999)).toBe("fresh");
    expect(monitorStateOf(sample, before + 360_000)).toBe("stale");
    // Timing summaries surface count, mean and approximate percentiles, with bin edges for live updates.
    expect(scripts[0]!).toContain("P50 (");
    expect(scripts[0]!).toContain("P95 (");
    expect(scripts[0]!).toContain("P99 (");
    expect(scripts[0]!).toContain("TIMING_BOUNDS");
    expect(scripts[0]!).toContain("approx. bin lower edge");
    expect(scripts[0]).toContain(STATS_ORDER_SCRIPT);
    expect(scripts[0]).toContain("Custom order");
    expect(scripts[0]).toContain("Move stat left");
    // Monitored events expose their latest activity and an explicit overdue state.
    expect(scripts[0]).toContain("Last seen");
    expect(scripts[0]).toContain("Overdue (stale) since ");
    expect(scripts[0]).toContain('class: "seen"');
    expect(html).toContain(".ev .seen.stale{color:var(--fail-ink);font-weight:500}");
  });

  it("renders the rolling active card with a bounded page breakdown and visible-tab refresh", () => {
    const html = renderDashboard("n");
    expect(html).toContain("Active now");
    expect(html).toContain("Other / Unknown");
    expect(html).toContain("ACTIVE_POLL_MS = 20000");
    expect(html).toContain("/active?window=5m");
    expect(html).toContain("active visitors / views");
    expect(html).toContain("if (!document.hidden) refreshActive();");
  });

  it("ships the alerts editor with condition, metric, filter, window and thresholds", () => {
    const html = renderDashboard("n");
    const script = html.match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
    for (const text of [
      "function alertsPage",
      "Alerts",
      "No data for the window",
      "Stale gauge (freshness monitor)",
      "Percentage drop vs previous window",
      "Low success rate",
      "Minimum samples",
      "Consecutive violations",
      "Cooldown",
      "Property filter (optional JSON object)",
      "Outcome filter",
      "Preview",
      "/alerts/preview",
      "/alerts/transitions",
      "History · ",
    ]) {
      expect(script).toContain(text);
    }
  });

  it("escapes a signed-in person's name in the page", () => {
    const html = renderDashboard("n", null, { who: "</script><b>", signIn: "/in", signOut: "/out", limit: 10 });
    const script = html.match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
    expect(script).toContain('"who":"\\u003c/script>\\u003cb>"');
    expect(() => new Function(script)).not.toThrow();
  });
});

describe("Stats card ordering", () => {
  type Mode = "manual" | "name-asc" | "name-desc" | "value-asc" | "value-desc";
  type Order = {
    normalizeStatsSortMode(mode: unknown): Mode;
    statsSortStorageKey(project: string): string;
    orderStatCards<T extends { label: string; value: number | null | undefined }>(cards: T[], mode: unknown): T[];
  };
  const order = new Function(STATS_ORDER_SCRIPT + "; return { normalizeStatsSortMode, statsSortStorageKey, orderStatCards };")() as Order;
  const ids = (cards: { id: string }[]) => cards.map((c) => c.id);

  it("keeps the custom order in manual mode, including for unknown stored modes", () => {
    const cards = [
      { id: "c", label: "Charlie", value: 3 },
      { id: "a", label: "Alpha", value: 10 },
      { id: "b", label: "Bravo", value: null },
    ];
    expect(ids(order.orderStatCards(cards, "manual"))).toEqual(["c", "a", "b"]);
    expect(ids(order.orderStatCards(cards, "not-a-mode"))).toEqual(["c", "a", "b"]);
    expect(ids(cards)).toEqual(["c", "a", "b"]);
    expect(order.normalizeStatsSortMode("value-desc")).toBe("value-desc");
    expect(order.normalizeStatsSortMode("not-a-mode")).toBe("manual");
  });

  it("sorts by name in either direction and keeps exact ties in custom order", () => {
    const cards = [
      { id: "z", label: "zulu", value: 0 },
      { id: "tie1", label: "same", value: 0 },
      { id: "A", label: "alpha", value: 0 },
      { id: "tie2", label: "same", value: 0 },
    ];
    expect(ids(order.orderStatCards(cards, "name-asc"))).toEqual(["A", "tie1", "tie2", "z"]);
    expect(ids(order.orderStatCards(cards, "name-desc"))).toEqual(["z", "tie1", "tie2", "A"]);
  });

  it("compares values numerically, ties by name and keeps missing readings last", () => {
    const cards = [
      { id: "ten", label: "Ten", value: 10 },
      { id: "missing-z", label: "Zed missing", value: null },
      { id: "two-b", label: "Beta", value: 2 },
      { id: "minus", label: "Minus", value: -1 },
      { id: "two-a", label: "Alpha", value: 2 },
      { id: "missing-a", label: "Alpha missing", value: undefined },
      { id: "nan", label: "Nan missing", value: NaN },
    ];
    expect(ids(order.orderStatCards(cards, "value-asc"))).toEqual(["minus", "two-a", "two-b", "ten", "missing-a", "nan", "missing-z"]);
    expect(ids(order.orderStatCards(cards, "value-desc"))).toEqual(["ten", "two-a", "two-b", "minus", "missing-a", "nan", "missing-z"]);
  });

  it("uses a project-scoped browser storage key", () => {
    expect(order.statsSortStorageKey("my-project")).toBe("opencounter.statsOrder.my-project");
  });
});
