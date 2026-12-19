import { describe, expect, it } from "vitest";
import { STATS_COMPARE_SCRIPT, STATS_ORDER_SCRIPT, renderDashboard } from "../src/dashboard";

type FakeChild = FakeElement | string | null | undefined | false;

class FakeElement {
  children: (FakeElement | string)[] = [];
  attrs: Record<string, string> = {};
  listeners = new Map<string, (() => void)[]>();
  textContent = "";
  value = "";
  hidden = false;
  className = "";

  constructor(readonly tagName: string) {}

  replaceChildren(...children: FakeChild[]): void {
    this.children = children.flat(Infinity).filter((c): c is FakeElement | string => typeof c === "string" || c instanceof FakeElement) as (FakeElement | string)[];
  }

  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  click(): void {
    this.dispatch("click");
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  text(): string {
    return this.textContent + this.children.map((c) => (typeof c === "string" ? c : c.text())).join("");
  }
}

function fakeEl(tag: string, attrs: Record<string, unknown> = {}, ...children: FakeChild[]): FakeElement {
  const node = new FakeElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "text") node.textContent = String(value);
    else if (key === "class") node.className = String(value);
    else if (key === "hidden") node.hidden = Boolean(value);
    else {
      node.attrs[key] = String(value);
      if (key === "value") node.value = String(value);
    }
  }
  node.replaceChildren(...children);
  if (tag === "select") {
    const first = node.children.find((c): c is FakeElement => c instanceof FakeElement);
    node.value = first?.attrs.value ?? "";
  }
  return node;
}

function descendants(node: FakeElement): FakeElement[] {
  return node.children.flatMap((c) => (typeof c === "string" ? [] : [c, ...descendants(c)]));
}

interface InspectorHarness {
  panel: FakeElement;
  saw: (bucket: string, push: Record<string, unknown>) => void;
  refresh: () => Promise<void>;
}

function inspectorSource(): string {
  const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
  const start = script.indexOf("const INSPECTOR_ROWS");
  const end = script.indexOf("\nfunction change", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end);
}

function makeInspector(api: (path: string) => Promise<unknown>): InspectorHarness {
  const factory = new Function(
    "el",
    "api",
    "soft",
    "fail",
    "loadSeq",
    `${inspectorSource()}; return liveInspector;`,
  ) as (
    el: typeof fakeEl,
    api: (path: string) => Promise<unknown>,
    soft: () => null,
    fail: () => boolean,
    loadSeq: number,
  ) => (buckets: string[], seq: number) => InspectorHarness;
  return factory(fakeEl, api, () => null, () => false, 0)(["app"], 0);
}

function inspectorParts(panel: FakeElement) {
  const all = descendants(panel);
  return {
    list: all.find((n) => n.className === "insp-list")!,
    button: all.find((n) => n.tagName === "button" && ["Pause", "Resume"].includes(n.text()))!,
    name: all.find((n) => n.tagName === "input")!,
    status: all.find((n) => n.tagName === "select")!,
  };
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

const INSPECT_AT = Date.UTC(2026, 11, 9, 12, 0, 0);

function storedInspectionRow(id = 7, value = 0.123456) {
  return {
    id,
    eventAt: new Date(INSPECT_AT).toISOString(),
    receivedAt: new Date(INSPECT_AT + 1000).toISOString(),
    name: "export_run",
    type: "counter",
    status: "ok",
    value,
    contribution: { total: 1, ok: 1, fail: 0, valueSum: value, valueCount: 1, gaugeReading: null, timing: null, slot: new Date(INSPECT_AT).toISOString() },
    payload: { ok: true, reason: null, value, distinctId: null, props: { plan: "pro" }, web: null },
  };
}

function liveInspectionRow(row: ReturnType<typeof storedInspectionRow>) {
  return {
    ...row,
    eventAt: Date.parse(row.eventAt),
    receivedAt: Date.parse(row.receivedAt),
    contribution: { ...row.contribution, slot: Date.parse(row.contribution.slot) },
  };
}

function inspectionResponse(events: unknown[] = [storedInspectionRow()], rejections: unknown[] = []) {
  return {
    events,
    rejections,
    history: {
      rawRetentionDays: 90,
      rawAvailable: true,
      rawUnbounded: false,
      rawFrom: new Date(INSPECT_AT).toISOString(),
      diagnosticsSince: new Date(INSPECT_AT).toISOString(),
      diagnosticsTtlMs: 900000,
      diagnosticsMaxEntries: 100,
      diagnosticsPersistent: false,
    },
  };
}

/** Runs the real alerts page against a fake DOM and API; `api` gets every request it makes. */
function makeAlertsPage(api: (path: string, method?: string, body?: unknown) => Promise<unknown>): FakeElement {
  const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
  const start = script.indexOf("function alertsPage");
  const end = script.indexOf("/* ---------------- Marks", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const el = (tag: string, attrs: Record<string, unknown> = {}, ...children: FakeChild[]) => {
    const node = fakeEl(tag, attrs, ...children);
    for (const child of node.children) if (typeof child !== "string") Object.assign(child, { parentNode: node });
    return Object.assign(node, {
      onclick: attrs.onclick,
      onsubmit: attrs.onsubmit,
      focus: () => {},
      scrollIntoView: () => {},
      querySelectorAll: (selector: string) => descendants(node).filter((n) => n.tagName === selector),
    });
  };
  const env: Record<string, unknown> = {
    el,
    api,
    shownBuckets: () => ["app"],
    side: { buckets: [{ name: "app" }] },
    location: { hash: "" },
    loadSeq: 0,
    soft: () => null,
    fail: () => false,
    notice: () => {},
    ask: async () => true,
    stamp: String,
    fmt: String,
    durationText: (ms: number) => `${ms / 60_000}m`,
    durationValue: (text: string) => Number.parseInt(text, 10) * 60_000,
  };
  const main = new FakeElement("main");
  new Function(...Object.keys(env), "main", `${script.slice(start, end)}; alertsPage({}, main);`)(...Object.values(env), main);
  return main;
}

describe("dashboard", () => {
  it("drops deleted destinations from an edited rule but keeps them while the list cannot load", async () => {
    const rule = { id: "al_1", label: "Silent", name: "heartbeat", condition: "noData", metric: "total", threshold: null, windowMs: 900_000, minSamples: 0, consecutiveViolations: 1, cooldownMs: 0, where: {}, status: "all", destinationIds: ["ad_live", "ad_gone"], paused: false, state: "healthy", lastEvaluatedAt: null };
    const live = { id: "ad_live", label: "Ops", kind: "webhook", target: "https://hooks.example.com/…", status: "ok" };
    let listFails = false;
    const saved: string[][] = [];
    const open = async () => {
      const main = makeAlertsPage(async (path, method, body) => {
        if (method === "PATCH") saved.push((body as { destinationIds: string[] }).destinationIds);
        if (path.endsWith("/alerts/destinations")) {
          if (listFails) throw new Error("unavailable");
          return { destinations: [live] };
        }
        if (path.endsWith("/alerts")) return { alerts: [rule] };
        return { names: [] };
      });
      await flushPromises();
      type Handlers = { onclick: () => Promise<void>; onsubmit: (e: unknown) => Promise<void> };
      const button = (text: string) => descendants(main).filter((n) => n.tagName === "button" && n.text() === text).at(-1)! as unknown as Handlers;
      const form = () => descendants(main).filter((n) => n.tagName === "form").at(-1)! as unknown as Handlers;
      return { edit: () => button("Edit").onclick(), pause: () => button("Pause").onclick(), save: () => form().onsubmit({ preventDefault() {} }) };
    };

    const loaded = await open();
    loaded.edit();
    await loaded.save();
    expect(saved.pop()).toEqual(["ad_live"]);
    // A later refresh that fails keeps the list that was there.
    loaded.edit();
    listFails = true;
    await loaded.pause();
    await loaded.save();
    expect(saved.pop()).toEqual(["ad_live"]);

    const failing = await open();
    failing.edit();
    await failing.save();
    expect(saved.pop()).toEqual(["ad_live", "ad_gone"]);
    // The list arrives with the form open: the saved selection shows up checked.
    failing.edit();
    listFails = false;
    await failing.pause();
    await failing.save();
    expect(saved.pop()).toEqual(["ad_live"]);
  });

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
    expect(scripts[0]).toContain(STATS_COMPARE_SCRIPT);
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

  it("ships the manager-only inspector controls and keeps share links on the recent panel", () => {
    const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
    for (const text of ["Live Inspector", "Filter event name", "Filter by status", "Pause", "sanitized payload", "not the current aggregate"]) {
      expect(script).toContain(text);
    }
    expect(script).toContain("inspectorUi ? inspectorUi.panel : recentPanel");
    expect(script).toContain("!PUB && Array.isArray(o.recent) && buckets.length");
  });

  it("deduplicates inspection rows and applies pause, resume and filters", async () => {
    const ui = makeInspector(async () => inspectionResponse());
    await flushPromises();
    const parts = inspectorParts(ui.panel);
    expect(parts.list.children).toHaveLength(1);
    expect(parts.list.text()).toContain("export_run");
    expect(parts.list.text()).toContain("succeeded");
    expect(parts.list.text()).toContain("0.123456");

    // The live copy of the same raw row does not duplicate the row fetched from /inspect.
    ui.saw("app", { events: [liveInspectionRow(storedInspectionRow())], rejections: [], droppedEvents: 0, droppedRejections: 0 });
    expect(parts.list.children).toHaveLength(1);

    parts.button.click();
    ui.saw("app", { events: [liveInspectionRow(storedInspectionRow(8, 616))], rejections: [], droppedEvents: 0, droppedRejections: 0 });
    expect(parts.list.text()).not.toContain("616");
    parts.button.click();
    await flushPromises();
    expect(parts.list.text()).toContain("616");

    ui.saw("app", { events: [], rejections: [{ id: "b1.0", batch: "b1", index: 1, code: "invalid_name", receivedAt: INSPECT_AT + 2000 }], droppedEvents: 0, droppedRejections: 0 });
    expect(parts.list.text()).toContain("invalid_name");

    parts.name.value = "does-not-match";
    parts.name.dispatch("input");
    expect(parts.list.text()).toContain("No rows match these filters.");
    parts.name.value = "";
    parts.name.dispatch("input");
    parts.status.value = "rejected";
    parts.status.dispatch("change");
    expect(parts.list.text()).toContain("invalid_name");
    expect(parts.list.text()).not.toContain("export_run");
  });

  it("keeps an in-flight inspection refresh paused instead of moving the rows", async () => {
    let answer: (value: unknown) => void = () => undefined;
    const waiting = new Promise((resolve) => { answer = resolve; });
    const ui = makeInspector(() => waiting);
    const parts = inspectorParts(ui.panel);
    parts.button.click();
    answer(inspectionResponse());
    await flushPromises();
    expect(parts.list.text()).toContain("No inspection rows yet.");
    parts.button.click();
    await flushPromises();
    expect(parts.list.text()).toContain("export_run");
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

describe("Stat comparisons", () => {
  type Delta = { cls: string; text: string; title: string } | null;
  type Compare = {
    normalizeStatsCompare(mode: unknown): string;
    statsCompareStorageKey(project: string): string;
    inferStatDirection(metric: string, status: string): string;
    statDelta(value: number | null, comparison: unknown, metric: string, direction: string): Delta;
  };
  const cmp = new Function(STATS_COMPARE_SCRIPT + "; return { normalizeStatsCompare, statsCompareStorageKey, inferStatDirection, statDelta };")() as Compare;
  const comparison = (over: Record<string, unknown> = {}) => ({ mode: "yesterday", baseline: 100, incomplete: false, ...over });

  it("writes 100 to 125 as +25 with the relative change behind it", () => {
    const d = cmp.statDelta(125, comparison(), "total", "higher")!;
    expect(d.text).toBe("▲ +25 (+25.0%) vs 100");
    expect(d.cls).toBe("good");
    expect(d.title).toContain("100");
    expect(d.title).toContain("125");
    expect(d.title).toContain("better");
  });

  it("writes a rate's move in percentage points without a relative percentage", () => {
    const d = cmp.statDelta(0.78, comparison({ baseline: 0.75 }), "successRate", "higher")!;
    expect(d.text).toBe("▲ +3.0 pp vs 75.0%");
    expect(d.cls).toBe("good");
    expect(d.title).toContain("78.0%");
    expect(d.title).toContain("75.0%");
  });

  it("calls a falling backlog good news when lower is better, and colors neutral moves flat", () => {
    expect(cmp.statDelta(80, comparison(), "total", "lower")!.cls).toBe("good");
    expect(cmp.statDelta(80, comparison(), "total", "lower")!.text).toBe("▼ −20 (−20.0%) vs 100");
    expect(cmp.statDelta(120, comparison(), "total", "lower")!.cls).toBe("worse");
    expect(cmp.statDelta(125, comparison(), "total", "neutral")!.cls).toBe("flat");
    expect(cmp.statDelta(100, comparison(), "total", "higher")!.cls).toBe("flat");
  });

  it("shows no baseline or partial history instead of a difference without one", () => {
    expect(cmp.statDelta(5, comparison({ baseline: null }), "total", "higher")!.text).toBe("— no baseline");
    const partial = cmp.statDelta(5, comparison({ baseline: null, incomplete: true }), "total", "higher")!;
    expect(partial.text).toBe("— partial history");
    expect(partial.title).toContain("kept history");
    expect(cmp.statDelta(null, comparison(), "total", "higher")!.text).toBe("— no data");
  });

  it("suppresses the relative percentage for a zero baseline", () => {
    const d = cmp.statDelta(40, comparison({ baseline: 0 }), "total", "higher")!;
    expect(d.text).toBe("▲ +40 vs 0");
    expect(d.text).not.toContain("%");
  });

  it("normalizes modes, keys storage per project and mirrors the server's direction inference", () => {
    expect(cmp.normalizeStatsCompare("lastWeek")).toBe("lastWeek");
    expect(cmp.normalizeStatsCompare("bogus")).toBe("off");
    expect(cmp.normalizeStatsCompare(null)).toBe("off");
    expect(cmp.statsCompareStorageKey("my-project")).toBe("opencounter.statsCompare.my-project");
    expect(cmp.inferStatDirection("fail", "all")).toBe("lower");
    expect(cmp.inferStatDirection("total", "fail")).toBe("lower");
    expect(cmp.inferStatDirection("successRate", "all")).toBe("higher");
    expect(cmp.inferStatDirection("ok", "all")).toBe("higher");
    expect(cmp.inferStatDirection("total", "ok")).toBe("higher");
    expect(cmp.inferStatDirection("total", "all")).toBe("neutral");
    expect(cmp.inferStatDirection("valueAvg", "all")).toBe("neutral");
  });

  it("returns nothing without a comparison", () => {
    expect(cmp.statDelta(5, null, "total", "higher")).toBeNull();
  });
});
