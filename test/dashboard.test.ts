import { describe, expect, it, vi } from "vitest";
import { STATS_COMPARE_SCRIPT, STATS_FORMULA_SCRIPT, STATS_ORDER_SCRIPT, renderDashboard } from "../src/dashboard";
import { parseWebReportQuery, reportPointStarts } from "../src/report";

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

  parent: FakeElement | null = null;

  insertBefore(node: FakeElement, before: FakeElement | string | null): void {
    node.remove();
    const at = before === null ? -1 : this.children.indexOf(before);
    this.children.splice(at < 0 ? this.children.length : at, 0, node);
    node.parent = this;
  }

  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }

  append(...children: FakeChild[]): void {
    this.children.push(...children.flat(Infinity).filter((c): c is FakeElement | string => typeof c === "string" || c instanceof FakeElement) as (FakeElement | string)[]);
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

  focus(): void {}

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
  hold: () => () => void;
}

function dashboardInlineScript(): string {
  return renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
}

interface WebHelpers {
  parseWebFilterParam(raw: string | null): Record<string, string>;
  parseWebDimParam(raw: string | null): Record<string, string>;
  orderedWebFilters(input: unknown): Record<string, string>;
  normalizeWebDims(input: unknown): Record<string, string>;
  csvCell(value: unknown): string;
  webReportCsv(input: Record<string, unknown>): string;
  runLimited<T>(items: T[], concurrency: number, worker: (item: T, index: number) => Promise<void>): Promise<void>;
}

function makeWebHelpers(): WebHelpers {
  const script = dashboardInlineScript();
  const start = script.indexOf("const WEB_FILTER_MAX");
  const csvEnd = script.indexOf("\nfunction downloadWebCsv", start);
  const limitedStart = script.indexOf("async function runLimited");
  const limitedEnd = script.indexOf("\n\nlet webReportSeq", limitedStart);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(csvEnd).toBeGreaterThan(start);
  expect(limitedStart).toBeGreaterThanOrEqual(0);
  expect(limitedEnd).toBeGreaterThan(limitedStart);
  return new Function(
    `${script.slice(start, csvEnd)}; ${script.slice(limitedStart, limitedEnd)}; return { parseWebFilterParam, parseWebDimParam, orderedWebFilters, normalizeWebDims, csvCell, webReportCsv, runLimited };`,
  )() as WebHelpers;
}

interface WebPageHarness {
  panel: FakeElement;
  paths: string[];
  signals: AbortSignal[];
  location: { hash: string };
  cancel: () => void;
  intervals: Array<() => void>;
  /** Picks a breakdown in one card's menu, then follows the hash the way the browser does. */
  pick: (group: string, dimension: string) => void;
  /** Runs the dashboard's real router on the current hash; back and forward are a hash and a call. */
  route: () => void;
  menuValue: (group: string) => string;
  /** The Web link in the top bar. */
  webTab: FakeElement;
  /** Page rebuilds the router asked for. */
  rebuilds: () => number;
  /** Replaces what the next active-visitor read answers. */
  activeResponse: (body: unknown) => void;
}

/** Runs the real web analytics page against a fake DOM and API. */
function makeWebAnalyticsPage(options: {
  view?: Record<string, unknown>;
  report?: (path: string) => unknown;
  goals?: (path: string) => unknown;
  conversionReport?: (path: string) => unknown;
  active?: unknown;
  ingestKeys?: (method: string | undefined, data: unknown) => unknown;
  copied?: string[];
  drawSavedChart?: (host: FakeElement) => void;
  downloads?: string[];
  oneColumn?: boolean;
  observers?: Array<{ target: FakeElement; resize: () => void }>;
} = {}): WebPageHarness {
  const script = dashboardInlineScript();
  const start = script.indexOf("const WEB_FILTER_MAX");
  const end = script.indexOf("\n/* ---------------- Live Inspector", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const paths: string[] = [];
  const signals: AbortSignal[] = [];
  const intervals: Array<() => void> = [];
  const location = { hash: "", origin: "https://counter.test" };
  const menus = new Map<string, { value: string; onChange: (value: string) => void }>();
  const webTab = fakeEl("a");
  let rebuilds = 0;
  const el = (tag: string, attrs: Record<string, unknown> = {}, ...children: FakeChild[]) => {
    const node = fakeEl(tag, attrs, ...children) as FakeElement & { style: Record<string, string> };
    node.style = {};
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value as () => void);
    }
    return node;
  };
  const reportBody = (path: string) => {
    if (options.report) return options.report(path);
    const url = new URL(path, "https://dashboard.test");
    const dimension = url.searchParams.get("by") || "";
    const values: Record<string, unknown[]> = {
      route: [{ dimensions: { route: "/pricing" }, pageviews: 4, visitors: 3 }],
      source: [{ dimensions: { source: "newsletter" }, pageviews: 4, visitors: 3 }],
      device: [{ dimensions: { device: "mobile" }, pageviews: 4, visitors: 3 }],
    };
    return {
      from: "2026-12-18T00:00:00.000Z",
      to: "2026-12-19T00:00:00.000Z",
      timezone: "UTC",
      offsetMinutes: 0,
      interval: "15m",
      resolution: "raw",
      summary: { pageviews: 4, visitors: 3 },
      series: [{ start: "2026-12-18T00:00:00.000Z", pageviews: 4, visitors: 3 }],
      rows: values[dimension] || [],
      paging: { limit: 100, returned: (values[dimension] || []).length, totalRows: (values[dimension] || []).length, nextCursor: null },
      coverage: { start: "2026-12-18T00:00:00.000Z", complete: true, rawFrom: "2026-12-18T00:00:00.000Z", rawGap: null, sources: ["raw"], archive: { used: false, objects: 0, start: null } },
      truncated: { rows: false },
      visitorModel: { anonymous: "daily-salted", crossBucket: "additive" },
    };
  };
  const api = async (path: string, method?: string, data?: unknown, init?: { signal?: AbortSignal }) => {
    paths.push(path);
    if (init?.signal) signals.push(init.signal);
    if (path.endsWith("/ingest-keys")) {
      const keys = await options.ingestKeys?.(method, data);
      if (keys instanceof Error) throw keys;
      return keys;
    }
    if (path.includes("/active?")) return options.active ?? { asOf: "2026-12-19T00:00:00.000Z", windowSeconds: 300, activeVisitors: 1, pageviews: 2, coverage: { from: "2026-12-18T23:55:00.000Z", to: "2026-12-19T00:00:00.000Z", complete: true } };
    if (path.includes("/web/goals/report?")) {
      if (options.conversionReport) return options.conversionReport(path);
      return {
        goal: { id: "gl_signup", name: "Signup", type: "event" },
        summary: { conversions: 3, converted_visitors: 2, converted_visits: 2, visits: 4, visit_conversion_rate: 0.5, visit_conversion_rate_numerator: 2, visit_conversion_rate_denominator: 4, orphaned_conversions: 1, cross_boundary_conversions: 0, unfinalized_visit_conversions: 0 },
        rows: [{ dimensions: { source: "newsletter" }, conversions: 3, converted_visitors: 2, converted_visits: 2, visits: 2, visit_conversion_rate: 1 }],
        coverage: { complete: true, visits: { complete: true } },
      };
    }
    if (path.endsWith("/web/goals")) {
      if (options.goals) return options.goals(path);
      return { goals: [{ id: "gl_signup", name: "Signup", type: "event", event: "signup_completed", route: null, props: {} }] };
    }
    const body = await reportBody(path);
    if (body instanceof Error) throw body;
    return body;
  };
  class Unauthorized extends Error {}
  const hashOf = (_kind: string, name: string, tab: string, sel: string[], web?: Record<string, unknown>) => {
    const params = new URLSearchParams();
    if (sel.length) params.set("b", sel.join(","));
    if (web) {
      params.set("wr", String(web.wr || "24h"));
      if (web.wf && Object.keys(web.wf as object).length) params.set("wf", JSON.stringify(web.wf));
      if (web.wd) params.set("wd", JSON.stringify(web.wd));
    }
    return "#p/" + encodeURIComponent(name) + "/" + tab + "?" + params;
  };
  const env = {
    el,
    api,
    shownBuckets: () => ["shop-web"],
    side: { buckets: [{ name: "shop-web" }] },
    location,
    hashOf,
    RANGES: { "24h": "15m" },
    RANGE_DAYS: { "24h": 1 },
    RANGE_NAMES: { "24h": "last 24 hours" },
    prefs: { range: "24h" },
    fmt: (value: unknown) => String(value),
    signed: (value: number, digits: number, unit: string) => (value >= 0 ? "+" : "-") + Math.abs(value).toFixed(digits) + unit,
    pct: (now: number, before: number, vs: string) => {
      const change = before ? (now - before) / before : 0;
      return Math.abs(change) >= 10 ? "was " + String(before) + " " + vs.replace("vs ", "in ") : (change > 0 ? "+" : change < 0 ? "-" : "±") + Math.abs(change * 100).toFixed(1) + "% " + vs;
    },
    drawSavedChart: options.drawSavedChart ?? ((host: FakeElement) => host.append(fakeEl("svg"))),
    ResizeObserver: class {
      constructor(readonly resize: () => void) {}
      observe(target: FakeElement) { options.observers?.push({ target, resize: this.resize }); }
      disconnect() {}
    },
    dropdown: (menu: { label: string; value: string; onChange: (value: string) => void }) => {
      const node = Object.assign(fakeEl("span", { class: "wcat-menu" }), { setValue: (value: string) => { menu.value = value; } });
      menus.set(menu.label, menu);
      return node;
    },
    matchMedia: () => ({ matches: !!options.oneColumn, addEventListener: () => undefined }),
    Blob: class { constructor(parts: string[]) { options.downloads?.push(parts.join("")); } },
    URL: Object.assign(class extends URL {}, { createObjectURL: () => "blob:csv", revokeObjectURL: () => undefined }),
    setTimeout: () => 0,
    token: "t",
    PUB: null,
    navigator: { clipboard: { writeText: async (text: string) => { options.copied?.push(text); } } },
    history: { replaceState: () => undefined },
    bar: { querySelector: () => webTab },
    app: { replaceChildren: () => { rebuilds++; } },
    renderBar: () => undefined,
    bucketChips: () => null,
    stopLive: () => undefined,
    notice: () => undefined,
    fail: () => false,
    Unauthorized,
    mergeActive: (list: unknown[]) => list[0],
    ACTIVE_POLL_MS: 20000,
    document: { hidden: false, createElement: () => Object.assign(fakeEl("a"), { href: "", download: "" }), body: { append: () => undefined } },
    setInterval: (callback: () => void) => intervals.push(callback),
    clearInterval: (id: number) => { intervals[id - 1] = () => undefined; },
  };
  const routeStart = script.indexOf("function route() {");
  const routeEnd = script.indexOf("\n/* ---------------- Create", routeStart);
  expect(routeStart).toBeGreaterThanOrEqual(0);
  expect(routeEnd).toBeGreaterThan(routeStart);
  const factory = new Function(
    ...Object.keys(env),
    `let view = null, narrow, overviewSections, mainEl, activeTimer, loadSeq = 0;
    const parseHash = () => {
      const params = new URLSearchParams(location.hash.split("?")[1]);
      return { kind: "project", name: "shop", tab: "web", sel: [], wr: params.get("wr"), wf: parseWebFilterParam(params.get("wf")), wd: parseWebDimParam(params.get("wd")) };
    };
    ${script.slice(start, end)}; ${script.slice(routeStart, routeEnd)};
    return { open: (v) => { view = v; return webAnalyticsPage(v); }, route, cancelWebAnalytics };`,
  ) as (...args: unknown[]) => { open: (view: Record<string, unknown>) => FakeElement; route: () => void; cancelWebAnalytics: () => void };
  const page = factory(...Object.values(env));
  const view = { kind: "project", name: "shop", tab: "web", sel: [], wr: "24h", wf: {}, wd: null, ...(options.view || {}) };
  const panel = page.open(view);
  const pick = (group: string, dimension: string) => {
    menus.get(group + " dimension")!.onChange(dimension);
    page.route();
  };
  return { panel, paths, signals, location, pick, route: page.route, menuValue: (group) => menus.get(group + " dimension")!.value, rebuilds: () => rebuilds, webTab, cancel: page.cancelWebAnalytics, intervals, activeResponse: (body) => { options.active = body; } };
}

interface SeriesAggregateHarness {
  refreshSubmissionSummary: (series: Record<string, any>) => void;
  mix: (target: Record<string, any>, item: Record<string, any>, sign: number) => void;
  emptyPoint: (time: number, timing: unknown) => Record<string, any>;
  slideTo: (series: Record<string, any>, time: number, step: number) => number;
  addToSeries: (series: Record<string, any>, item: Record<string, any>, step: number) => number;
}

function seriesAggregateSource(): string {
  const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
  const start = script.indexOf("/** Combines the submission-count coverage");
  const end = script.indexOf("\n\n/** The last minute", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end);
}

function makeSeriesAggregates(): SeriesAggregateHarness {
  return new Function(`${seriesAggregateSource()}; return { refreshSubmissionSummary, mix, emptyPoint, slideTo, addToSeries };`)() as SeriesAggregateHarness;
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
    "hms",
    `${inspectorSource()}; return liveInspector;`,
  ) as (
    el: typeof fakeEl,
    api: (path: string) => Promise<unknown>,
    soft: () => null,
    fail: () => boolean,
    loadSeq: number,
    hms: (t: number) => string,
  ) => (buckets: string[], seq: number) => InspectorHarness;
  return factory(fakeEl, api, () => null, () => false, 0, (t) => new Date(t).toISOString().slice(11, 19))(["app"], 0);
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

function clickButton(root: FakeElement, text: string): void {
  const button = descendants(root).find((n) => n.tagName === "button" && n.text() === text);
  expect(button, `button ${text}`).toBeTruthy();
  button!.click();
}

interface StatsUi {
  panel: FakeElement;
  saw: (it: Record<string, any>, bucket: string) => void;
  draw: () => void;
  refresh: (force?: boolean) => Promise<void>;
  rebind: (next: {
    root: string;
    data: { stats: Record<string, any>[] };
    eventNames: () => string[];
    current: () => boolean;
    multi: string[] | null;
    readOnly: boolean;
    gauges: () => unknown[];
    chart: (name: string) => void;
    pageViews: () => unknown;
    active: unknown;
  }) => void;
  formOpen: () => boolean;
}

interface StatsHarness {
  ui: StatsUi;
  grid: FakeElement;
  form: FakeElement;
  requests: string[];
  sparks: { value: number | null }[][];
  holds: () => number;
  setHidden: (value: boolean) => void;
}

function sideSheetSource(): string {
  const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
  const start = script.indexOf("function sideSheet(");
  const end = script.indexOf("\nfunction ", start + 1);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end);
}

/** The bits of a modal <dialog> that sideSheet uses. */
function asDialog(node: FakeElement): FakeElement {
  if (node.tagName !== "dialog") return node;
  return Object.assign(node, {
    open: false,
    showModal() { (node as FakeElement & { open: boolean }).open = true; },
    close() { (node as FakeElement & { open: boolean }).open = false; },
  });
}

function statsSectionSource(): string {
  const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
  const start = script.indexOf("function statsSection(");
  const end = script.indexOf("\nfunction marksSection(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end);
}

function makeStatsSection(options: {
  stats: Record<string, any>[];
  api?: (path: string, method?: string, data?: unknown) => Promise<unknown>;
  hidden?: () => boolean;
}): StatsHarness {
  const requests: string[] = [];
  const sparks: { value: number | null }[][] = [];
  let holds = 0;
  let hidden = false;
  const documentHidden = options.hidden ?? (() => hidden);
  const api = options.api ?? (async (path: string) => {
    if (path.includes("/props?")) return { keys: [] };
    if (path.includes("/breakdown?")) return { rows: [] };
    return { from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T01:00:00.000Z", stats: options.stats };
  });
  const wrap = (node: FakeElement) => Object.assign(node, {
    focus: () => {},
    select: () => {},
    setSelectionRange: () => {},
    scrollIntoView: () => {},
    querySelector: () => null,
    removeAttribute: (name: string) => { delete node.attrs[name]; },
    append: (...children: FakeChild[]) => {
      for (const child of children.flat(Infinity)) {
        if (typeof child === "string" || child instanceof FakeElement) node.children.push(child);
      }
    },
    replaceWith: () => {},
    style: {},
    isConnected: true,
  });
  const el = (tag: string, attrs: Record<string, unknown> = {}, ...children: FakeChild[]) => {
    const node = asDialog(wrap(fakeEl(tag, attrs, ...children)));
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value as () => void);
    }
    return node;
  };
  const dropdown = (opts: { label?: string; value?: string; cls?: string; onChange?: (value: string) => void }) => Object.assign(
    el("div", { class: opts.cls ?? "dd" }, el("button", { type: "button", text: opts.label ?? "" })),
    { choose: (value: string) => opts.onChange?.(value) },
  );
  const store = new Map<string, string | null>();
  const factory = new Function(
    "el", "api", "soft", "fail", "current", "holdWhileHidden", "read", "write", "dropdown", "gauges", "chart", "pageViews", "active",
    "num", "monitorNum", "monitorStateOf", "monitorAge", "spark", "flushNums", "propText", "fmt", "stamp",
    `const PUB = false;
     const view = { name: "app" };
     const prefs = { range: "1h" };
     const RANGE_DAYS = { "1h": 1 / 24, "24h": 1, "7d": 7, "30d": 30, "90d": 90 };
     const RANGE_NAMES = { "1h": "last hour", "24h": "last 24 hours", "7d": "last 7 days", "30d": "last 30 days", "90d": "last 90 days" };
     const STATS_MS = 30000;
     const requestAnimationFrame = (fn) => { fn(); return 1; };
     ${STATS_ORDER_SCRIPT}
     ${STATS_COMPARE_SCRIPT}
     ${STATS_FORMULA_SCRIPT}
     ${sideSheetSource()}
     ${statsSectionSource()}
     return statsSection;`,
  ) as (...args: unknown[]) => (
    root: string,
    data: unknown,
    eventNames: () => string[],
    current: () => boolean,
    multi: string[] | null,
    readOnly: boolean,
    gauges: () => unknown[],
    chart: (name: string) => void,
    pageViews: () => unknown,
    active: unknown,
  ) => StatsUi;
  const callsApi = async (path: string, method?: string, data?: unknown) => {
    requests.push(path);
    return api(path, method, data);
  };
  const statsSection = factory(
    el,
    callsApi,
    () => null,
    () => false,
    () => true,
    () => {
      if (!documentHidden()) return false;
      holds++;
      return true;
    },
    (key: string) => store.get(key) ?? null,
    (key: string, value: string | null) => { store.set(key, value); },
    dropdown,
    () => [],
    () => {},
    () => null,
    null,
    (_id: string, value: unknown) => el("span", { text: value === null || value === undefined ? "—" : String(value) }),
    () => el("span", { text: "0" }),
    () => "unmonitored",
    () => "",
    (points: { value: number | null }[]) => { sparks.push(points); return el("span"); },
    () => {},
    (value: unknown) => String(value === null || value === undefined ? "(not set)" : value),
    (value: unknown) => String(value ?? ""),
    () => "",
  );
  const ui = statsSection("/v1/buckets/app", { stats: options.stats }, () => ["job"], () => true, null, false, () => [], () => {}, () => null, null);
  const all = descendants(ui.panel);
  return {
    ui,
    grid: all.find((n) => n.className === "stats")!,
    form: all.find((n) => n.className === "mform")!,
    requests,
    sparks,
    holds: () => holds,
    setHidden: (value: boolean) => { hidden = value; },
  };
}

function statCardValue(grid: FakeElement, label: string): string {
  const button = descendants(grid).find((n) => n.tagName === "button" && n.className === "st"
    && n.children.some((c) => c instanceof FakeElement && c.className === "l" && c.textContent === label));
  expect(button).toBeTruthy();
  const value = button!.children.find((c) => c instanceof FakeElement && c.className.startsWith("v"));
  expect(value).toBeTruthy();
  return (value as FakeElement).text();
}

interface ChartsUi {
  panel: FakeElement;
  saw: (items: Record<string, unknown>[]) => void;
  refresh: (full?: boolean) => Promise<void>;
  rebind: (next: {
    root: string;
    eventNames: () => string[];
    current: () => boolean;
    initiallyReadOnly: boolean;
    marks: unknown[];
  }) => void;
  formOpen: () => boolean;
}

interface ChartsHarness {
  ui: ChartsUi;
  form: FakeElement;
  requests: string[];
}

function chartsSectionSource(): string {
  const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
  const start = script.indexOf("function chartsSection(");
  const end = script.indexOf("\nfunction statsSection(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end);
}

function makeChartsSection(options: {
  configs: Record<string, any>[];
  data?: Record<string, any>[];
}): ChartsHarness {
  const requests: string[] = [];
  const wrap = (node: FakeElement) => Object.assign(node, {
    focus: () => {},
    append: (...children: FakeChild[]) => {
      for (const child of children.flat(Infinity)) {
        if (typeof child === "string" || child instanceof FakeElement) node.children.push(child);
      }
    },
    removeAttribute: (name: string) => { delete node.attrs[name]; },
    style: {},
    clientWidth: 720,
    isConnected: true,
  });
  const el = (tag: string, attrs: Record<string, unknown> = {}, ...children: FakeChild[]) => {
    const node = asDialog(wrap(fakeEl(tag, attrs, ...children)));
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value as () => void);
    }
    return node;
  };
  const factory = new Function(
    "el", "api", "soft", "fail", "ask", "dialog", "stamp", "fmt", "propText", "chartColor", "drawSavedChart", "chartSeriesQuery", "holdWhileHidden", "ResizeObserver",
    `const PUB = false;
     const prefs = { range: "1h" };
     const RANGES = { "1h": "5m", "24h": "15m", "7d": "1h", "30d": "1d", "90d": "1d" };
     const CHART_METRICS = [["total", "Events"], ["ok", "Succeeded"], ["fail", "Failed"], ["successRate", "Success rate"], ["valueAvg", "Average value"], ["valueSum", "Value sum"], ["lastValue", "Latest value"]];
     const CHART_NAME_RE = /^(?:[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,99}|\$pv)$/;
     const CHART_PROP_RE = /^[A-Za-z0-9_-]{1,50}$/;
     const CHART_REFRESH_MS = 5000;
     const chartUnit = (metric) => metric === "total" || metric === "ok" || metric === "fail" ? "events" : metric === "successRate" ? "rate" : metric;
     const tz = () => "+00:00";
     ${sideSheetSource()}
     ${chartsSectionSource()}
     return chartsSection;`,
  ) as (...args: unknown[]) => (
    root: string,
    eventNames: () => string[],
    current: () => boolean,
    initiallyReadOnly: boolean,
    marks: unknown[],
  ) => ChartsUi;
  const api = async (path: string) => {
    requests.push(path);
    if (path.endsWith("/charts")) return { charts: options.configs, access: "manage" };
    return { charts: options.data ?? options.configs.map((chart) => ({ ...chart, data: { from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T01:00:00.000Z", series: [] } })) };
  };
  const chartsSection = factory(
    el,
    api,
    () => null,
    () => false,
    async () => false,
    () => null,
    () => "",
    (value: unknown) => String(value ?? ""),
    (value: unknown) => String(value ?? ""),
    () => "#123456",
    () => {},
    () => "",
    () => false,
    class { observe() {} disconnect() {} },
  );
  const ui = chartsSection("/v1/buckets/app", () => ["job"], () => true, false, []);
  const form = descendants(ui.panel).find((n) => n.className === "mform chform")!;
  return { ui, form, requests };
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

describe("Saved chart editor", () => {
  const chartConfig = {
    id: "ch_saved",
    title: "Operations",
    kind: "line",
    updatedAt: "2026-01-01T00:00:00.000Z",
    series: [{ name: "job", metric: "total", where: {}, status: "all", label: null, color: null, axis: "left", groupBy: null, topN: 3 }],
  };
  const rebindCharts = (harness: ChartsHarness) => {
    harness.ui.rebind({
      root: "/v1/buckets/app",
      eventNames: () => ["job", "signup"],
      current: () => true,
      initiallyReadOnly: false,
      marks: [],
    });
  };
  const inputsIn = (form: FakeElement) => descendants(form).filter((n) => n.tagName === "input");

  it("keeps a new chart draft when the section is rebound and refreshed", async () => {
    const harness = makeChartsSection({ configs: [chartConfig] });
    await flushPromises();
    clickButton(harness.ui.panel, "Add chart");
    expect(harness.form.hidden).toBe(false);
    const [title, event] = inputsIn(harness.form) as [FakeElement, FakeElement];
    title.value = "Draft chart";
    event.value = "signup";

    rebindCharts(harness);
    await harness.ui.refresh(true);
    await flushPromises();

    expect(harness.ui.formOpen()).toBe(true);
    expect(descendants(harness.ui.panel).find((n) => n.className === "mform chform")).toBe(harness.form);
    expect(inputsIn(harness.form)[0]).toBe(title);
    expect(inputsIn(harness.form)[1]).toBe(event);
    expect(title.value).toBe("Draft chart");
    expect(event.value).toBe("signup");
  });

  it("keeps chart edits when the section is rebound and refreshed", async () => {
    const harness = makeChartsSection({ configs: [chartConfig] });
    await flushPromises();
    clickButton(harness.ui.panel, "Edit");
    expect(harness.form.hidden).toBe(false);
    const [title, event] = inputsIn(harness.form) as [FakeElement, FakeElement];
    expect(title.value).toBe("Operations");
    expect(event.value).toBe("job");
    title.value = "Operations draft";
    event.value = "signup";

    rebindCharts(harness);
    await harness.ui.refresh(true);
    await flushPromises();

    expect(harness.ui.formOpen()).toBe(true);
    expect(descendants(harness.ui.panel).find((n) => n.className === "mform chform")).toBe(harness.form);
    expect(title.value).toBe("Operations draft");
    expect(event.value).toBe("signup");
  });
});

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

  it("declares each palette's color scheme, so native controls match the text color they inherit", () => {
    const html = renderDashboard("n");
    expect(html).toMatch(/\n:root\{[^}]*;color-scheme:light\}/);
    expect(html).toMatch(/@media \(prefers-color-scheme:dark\)\{:root\{[^}]*;color-scheme:dark\}\}/);
    expect(html).toContain("@media (prefers-color-scheme:dark){select{color:var(--ink)}}");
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

    const visitStart = scripts[0]!.indexOf("const visitTiles");
    const visitEnd = scripts[0]!.indexOf("const drawActiveDetails", visitStart);
    expect(visitStart).toBeGreaterThanOrEqual(0);
    expect(visitEnd).toBeGreaterThan(visitStart);
    const visitTiles = new Function(
      "el",
      "num",
      "fmt",
      "pageViews",
      `${scripts[0]!.slice(visitStart, visitEnd)}; return visitTiles`,
    )(
      fakeEl,
      (_key: string, value: number | null) => fakeEl("span", { text: value === null ? "—" : String(value) }),
      (value: number | null) => (value === null ? "—" : String(value)),
      () => ({
        pv: 3,
        uv: 2,
        visits: {
          visits: 2,
          views_per_visit: 1.5,
          views_per_visit_numerator: 3,
          views_per_visit_denominator: 2,
          visit_duration: 30,
          visit_duration_numerator: 60,
          visit_duration_denominator: 2,
          bounce_rate: 0.5,
          bounce_rate_numerator: 1,
          bounce_rate_denominator: 2,
        },
      }),
    ) as () => { label: string; node: FakeElement }[];
    const tiles = visitTiles();
    expect(tiles.map((tile) => tile.label)).toEqual(["Visits", "Pages / visit", "Visit duration", "Bounce rate"]);
    expect(tiles.map((tile) => tile.node.text()).join("\n")).toContain("3 views / 2 visits");
    expect(tiles.map((tile) => tile.node.text()).join("\n")).toContain("1 bounced / 2 visits");
    expect(scripts[0]).toContain('metrics: "visits,views_per_visit,visit_duration,bounce_rate"');
    expect(scripts[0]).toContain(STATS_COMPARE_SCRIPT);
    expect(scripts[0]).toContain(STATS_FORMULA_SCRIPT);
    expect(scripts[0]).toContain("Formula from stats");
    expect(scripts[0]).toContain("seconds is the range duration in seconds");
    expect(scripts[0]).toContain("estimated drain time");
    // Regex escapes survive the nested template literals rather than turning into control characters.
    expect(scripts[0]).toContain(String.raw`/\bst_[0-9a-f]+\b/g`);
    expect(scripts[0]).toContain(String.raw`/[\s(+\-*/]$/`);
    expect(scripts[0]).toContain("Custom order");
    expect(scripts[0]).toContain("Move stat left");
    // Monitored events expose their latest activity and an explicit overdue state.
    expect(scripts[0]).toContain("Last seen");
    expect(scripts[0]).toContain("Overdue (stale) since ");
    expect(scripts[0]).toContain('class: "seen"');
    expect(html).toContain(".ev .seen.stale{color:var(--fail-ink);font-weight:500}");
  });

  it("keeps web analytics filters and drilldown choices valid, bounded and shareable", () => {
    const helpers = makeWebHelpers();
    const raw = JSON.stringify({
      utm_campaign: "launch",
      pathname: "/pricing",
      "prop:variant": "B",
      source: "newsletter",
      hostname: "",
      device: "mobile",
      browser: "Safari",
      os: "iOS",
    });
    expect(helpers.parseWebFilterParam(raw)).toEqual({
      browser: "Safari",
      device: "mobile",
      pathname: "/pricing",
      source: "newsletter",
      utm_campaign: "launch",
    });
    expect(helpers.parseWebFilterParam("not json")).toEqual({});
    expect(helpers.parseWebFilterParam(JSON.stringify({ pathname: "/" + "x".repeat(499) }))).toEqual({ pathname: "/" + "x".repeat(499) });
    expect(helpers.parseWebFilterParam(JSON.stringify({ pathname: "/" + "x".repeat(500) }))).toEqual({});

    const dims = helpers.parseWebDimParam(JSON.stringify({ pages: "hostname", devices: "viewport", sources: "not-real" }));
    expect(dims).toMatchObject({ pages: "hostname", devices: "viewport", sources: "source", campaigns: "utm_campaign", locations: "country" });

    const script = dashboardInlineScript();
    const start = script.indexOf("function hashOf");
    const end = script.indexOf("\n/** The view of one bucket", start);
    const hashOf = new Function("RANGES", "prefs", "orderedWebFilters", "normalizeWebDims", `${script.slice(start, end)}; return hashOf;`)(
      { "7d": "1h" },
      { range: "24h" },
      helpers.orderedWebFilters,
      helpers.normalizeWebDims,
    ) as (kind: string, name: string, tab: string, sel: string[], web?: Record<string, unknown>) => string;
    const hash = hashOf("project", "shop", "web", ["web"], { wr: "7d", wf: { source: "newsletter" }, wd: { pages: "hostname" } });
    expect(hash.startsWith("#p/shop/web?")).toBe(true);
    const params = new URLSearchParams(hash.slice(hash.indexOf("?") + 1));
    expect(params.get("b")).toBe("web");
    expect(params.get("wr")).toBe("7d");
    expect(JSON.parse(params.get("wf")!)).toEqual({ source: "newsletter" });
    expect(JSON.parse(params.get("wd")!)).toMatchObject({ pages: "hostname" });
  });

  it("guards spreadsheet formulas in the web analytics CSV and carries totals, timezone and coverage", () => {
    const helpers = makeWebHelpers();
    expect(helpers.csvCell("=1+1")).toBe("\"'=1+1\"");
    expect(helpers.csvCell("-10")).toBe("\"-10\"");
    expect(helpers.csvCell("-10+1")).toBe("\"'-10+1\"");
    expect(helpers.csvCell("@cmd")).toBe("\"'@cmd\"");
    expect(helpers.csvCell('a,"b"')).toBe("\"a,\"\"b\"\"\"");
    expect(helpers.csvCell(null)).toBe("\"\"");

    const report = {
      from: "2026-12-18T00:00:00.000Z",
      to: "2026-12-19T00:00:00.000Z",
      timezone: "America/New_York",
      offsetMinutes: -300,
      interval: "1h",
      resolution: "raw",
      summary: { pageviews: 3, visitors: 2 },
      series: [{ start: "2026-12-18T00:00:00.000Z", pageviews: 3, visitors: 2 }],
      coverage: {
        start: "2026-12-18T02:00:00.000Z",
        complete: false,
        rawFrom: "2026-12-18T02:00:00.000Z",
        rawGap: { from: "2026-12-18T00:00:00.000Z", to: "2026-12-18T02:00:00.000Z", reason: "raw_retention" },
        sources: ["raw"],
        archive: { used: false, objects: 0, start: null },
      },
      visitorModel: { anonymous: "daily-salted", crossBucket: "additive" },
    };
    const csv = helpers.webReportCsv({
      project: "shop",
      buckets: ["web"],
      range: "24h",
      timezone: "America/New_York",
      filters: { source: "newsletter" },
      dimensions: { pages: "route" },
      report,
      previous: { summary: { pageviews: 2, visitors: 1 }, coverage: { start: "2026-12-17T02:00:00.000Z", complete: false, rawFrom: "2026-12-17T02:00:00.000Z", sources: ["raw"], archive: { used: false } } },
      active: { asOf: "2026-12-19T00:00:00.000Z", windowSeconds: 300, activeVisitors: 4, pageviews: 5, coverage: { from: "2026-12-18T23:56:00.000Z", to: "2026-12-19T00:00:00.000Z", complete: false } },
      groups: [
        {
          title: "Pages",
          dimension: "route",
          report: {
            rows: [{ dimensions: { route: "=pricing" }, pageviews: 3, visitors: 2 }],
            paging: { totalRows: 1 },
            truncated: { rows: false },
          },
          error: null,
        },
        { title: "Sources", dimension: "source", report: null, error: new Error("cost exceeded") },
      ],
    });
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain('"timezone","America/New_York"');
    expect(csv).toContain('"coverage_complete","false"');
    expect(csv).toContain('"coverage_raw_gap","{""from"":""2026-12-18T00:00:00.000Z""');
    expect(csv).toContain('"previous_coverage_complete","false"');
    expect(csv).toContain('"previous_coverage_start","2026-12-17T02:00:00.000Z"');
    expect(csv).toContain('"pageviews","3","2","50.00",""');
    expect(csv).toContain('"visits","","","","unavailable"');
    expect(csv).toContain('"active_as_of","2026-12-19T00:00:00.000Z"');
    expect(csv).toContain('"active_window_seconds","300"');
    expect(csv).toContain('"active_coverage_complete","false"');
    expect(csv).toContain('"active_visitors_rolling_5m","4","","","separate rolling five-minute scope; report filters not applied; partial coverage"');
    expect(csv).toContain('"Pages","route","1","\'=pricing","3","2","1","false"');
    expect(csv).toContain('"export_errors","Sources: cost exceeded"');
    expect(csv).toContain("\r\n");
  });

  it("bounds concurrent web analytics report jobs", async () => {
    const helpers = makeWebHelpers();
    let running = 0;
    let highest = 0;
    const done: number[] = [];
    await helpers.runLimited([0, 1, 2, 3, 4, 5], 3, async (item) => {
      running++;
      highest = Math.max(highest, running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running--;
      done.push(item);
    });
    expect(highest).toBe(3);
    expect(done.sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("labels count axes with whole numbers and keeps every point inside the plot", () => {
    const script = dashboardInlineScript();
    const start = script.indexOf("function chartPointStep(");
    const end = script.indexOf("\nfunction chartsSection(", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const node = (tag: string, attrs: Record<string, unknown> = {}, ...children: FakeChild[]) => Object.assign(fakeEl(tag, attrs, ...children), { style: {} });
    const { drawSavedChart, wholeStep } = new Function(
      "el", "svg", "fmt", "two", "chartColor", "tip", "stamp",
      `${script.slice(start, end)}; return { drawSavedChart, wholeStep };`,
    )(node, node, String, String, () => "#000", () => undefined, String) as {
      drawSavedChart: (host: FakeElement, chart: unknown, hidden: Set<string>, marks: unknown[]) => void;
      wholeStep: (value: number) => number;
    };
    const ticks = (unit: string, values: number[]) => {
      const host = fakeEl("div");
      const points = values.map((value, i) => ({ start: new Date(i * 900_000).toISOString(), value }));
      drawSavedChart(host, { kind: "line", title: "t", data: { from: points[0]!.start, to: points.at(-1)!.start, interval: "15m", series: [{ key: "a", label: "a", metric: "total", unit, axis: "left", points }] } }, new Set(), []);
      return descendants(host).filter((n) => n.tagName === "text" && n.attrs["text-anchor"] === "end" && n.attrs.x === "45").map((n) => Number(n.text()));
    };
    for (const unit of ["count", "events"]) {
      for (const max of [0, 1, 2, 3, 7, 40, 41, 99, 1961, 123_456]) {
        const axis = ticks(unit, [0, max]);
        expect(axis).toHaveLength(4);
        expect(axis.every(Number.isInteger)).toBe(true);
        expect(axis[0]).toBe(0);
        expect(axis[3]).toBeGreaterThanOrEqual(max);
      }
    }
    expect(ticks("count", [0, 3])).toEqual([0, 1, 2, 3]);
    expect(ticks("ms", [0, 1]).some((tick) => !Number.isInteger(tick))).toBe(true);
    expect([0.4, 1, 7, 9, 10, 14.2, 1000].map(wholeStep)).toEqual([1, 1, 8, 10, 10, 20, 1000]);
  });

  it("draws the traffic chart inside its panel and again when the panel's width changes", async () => {
    const observers: Array<{ target: FakeElement; resize: () => void }> = [];
    const attached: boolean[] = [];
    makeWebAnalyticsPage({
      observers,
      drawSavedChart: (host) => {
        attached.push(observers.some(({ target }) => target.children.includes(host)));
        host.append(fakeEl("svg"));
      },
    });
    await flushPromises();
    const drawn = attached.length;
    expect(drawn).toBeGreaterThan(0);
    // A host outside the panel has no width, so the plot would fall back to a fixed size.
    expect(attached.every(Boolean)).toBe(true);

    const { target, resize } = observers.find((entry) => entry.target.attrs["aria-label"] === "Web traffic over time")!;
    const panel = target as FakeElement & { clientWidth: number };
    panel.clientWidth = 1200;
    resize();
    expect(attached).toHaveLength(drawn + 1);
    resize();
    expect(attached).toHaveLength(drawn + 1);
    panel.clientWidth = 800;
    resize();
    expect(attached).toHaveLength(drawn + 2);
    panel.clientWidth = 0;
    resize();
    expect(attached).toHaveLength(drawn + 2);
    expect(attached.every(Boolean)).toBe(true);
  });

  it("gives the web chart a fixed number of points in any time zone", () => {
    const script = dashboardInlineScript();
    const start = script.indexOf("const WEB_POINTS");
    const end = script.indexOf("\n/**\n * The project Web Analytics tab", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    type Window = { interval: string; from: number; to: number; previousFrom: number; previousTo: number };
    const webWindow = new Function(`${script.slice(start, end)}; return webWindow;`)() as (range: string, now: number) => Window;
    const points = (window: Window, from: number, to: number, zone: string) => {
      const query = parseWebReportQuery(new URLSearchParams({ from: String(from), to: String(to), interval: window.interval, tz: zone }), to);
      if (typeof query === "string") throw new Error(query);
      return reportPointStarts(query);
    };
    const expected = { "1h": 12, "24h": 24, "7d": 7, "30d": 30, "90d": 90 };
    const saved = process.env.TZ;
    try {
      for (const zone of ["UTC", "Asia/Shanghai", "Asia/Kolkata", "America/New_York"]) {
        process.env.TZ = zone;
        // Mid-hour, exactly on an hour, exactly at midnight in UTC and Shanghai, and just after both clock changes.
        for (const at of ["2026-12-29T09:37:12.345Z", "2026-12-29T09:00:00Z", "2026-12-29T00:00:00Z", "2026-12-28T16:00:00Z", "2026-03-10T15:20:00Z", "2026-11-03T15:20:00Z"]) {
          const now = Date.parse(at);
          for (const [range, count] of Object.entries(expected)) {
            const window = webWindow(range, now);
            const current = points(window, window.from, window.to, zone);
            expect(current, `${range} ${zone} ${at}`).toHaveLength(count);
            // The first point is whole, so the totals and the chart cover the same time.
            expect(current[0]).toBe(window.from);
            const previous = points(window, window.previousFrom, window.previousTo, zone);
            expect(previous[0]).toBe(window.previousFrom);
            expect(window.previousTo).toBeLessThanOrEqual(window.from);
          }
        }
      }
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });

  it("queries only aggregate web endpoints and turns ranked rows and chips into hash filters", async () => {
    const ui = makeWebAnalyticsPage();
    await flushPromises();
    expect(ui.paths[0]).toBe("/v1/buckets/shop-web/active?window=5m");
    const reports = ui.paths.filter((path) => path.includes("/web/report?"));
    expect(reports).toHaveLength(7);
    expect(ui.paths.some((path) => path.includes("/events"))).toBe(false);
    expect(ui.paths).toContain("/v1/buckets/shop-web/active?window=5m");
    expect(ui.intervals).toHaveLength(1);
    const activeBefore = ui.paths.filter((path) => path.includes("/active?")).length;
    ui.intervals[0]!();
    await flushPromises();
    expect(ui.paths.filter((path) => path.includes("/active?")).length).toBe(activeBefore + 1);
    const first = new URL(reports[0]!, "https://dashboard.test");
    // Only the two summaries read visits; the ranked tables stay on the cheaper metrics.
    const metrics = reports.map((path) => new URL(path, "https://dashboard.test").searchParams.get("metrics"));
    const withVisits = "pageviews,visitors,visits,views_per_visit,visit_duration,bounce_rate";
    expect(metrics.filter((value) => value === withVisits)).toHaveLength(2);
    expect(metrics.filter((value) => value === "pageviews,visitors")).toHaveLength(5);
    expect(first.searchParams.get("metrics")).toBe(withVisits);
    expect(first.searchParams.get("interval")).toBe("1h");
    expect(first.searchParams.get("limit")).toBe("100");
    expect(ui.panel.text()).toContain("newsletter");
    expect(ui.panel.text()).toContain("rolling 5-minute scope · report filters not applied");

    const row = descendants(ui.panel).find((node) => node.tagName === "button" && node.className === "wrow" && node.text().includes("newsletter"));
    expect(row).toBeDefined();
    row!.click();
    expect(ui.location.hash).toContain("wf=");
    expect(decodeURIComponent(ui.location.hash)).toContain('"source":"newsletter"');

    const filtered = makeWebAnalyticsPage({ view: { wf: { source: "newsletter" } } });
    await flushPromises();
    const filteredReports = filtered.paths.filter((path) => path.includes("/web/report?"));
    expect(filteredReports).toHaveLength(7);
    expect(filteredReports.every((path) => JSON.parse(new URL(path, "https://dashboard.test").searchParams.get("filters") || "{}").source === "newsletter")).toBe(true);
    expect(filtered.paths.some((path) => path.includes("/active?") && path.includes("filters="))).toBe(false);
    const chip = descendants(filtered.panel).find((node) => node.tagName === "button" && node.className === "chip" && node.text().includes("source: newsletter"));
    expect(chip).toBeDefined();
    chip!.click();
    expect(filtered.location.hash).not.toContain("wf=");
  });

  it("reads conversion goals and reports aggregate conversion attribution", async () => {
    const ui = makeWebAnalyticsPage({ view: { wf: { source: "newsletter", pathname: "/pricing" } } });
    await flushPromises();
    const goalLists = ui.paths.filter((path) => path.endsWith("/web/goals"));
    expect(goalLists).toEqual(["/v1/buckets/shop-web/web/goals"]);
    const reports = ui.paths.filter((path) => path.includes("/web/goals/report?"));
    expect(reports).toHaveLength(1);
    const url = new URL(reports[0]!, "https://dashboard.test");
    expect(url.searchParams.get("id")).toBe("gl_signup");
    expect(url.searchParams.get("by")).toBe("source");
    expect(url.searchParams.get("metrics")).toContain("visit_conversion_rate");
    expect(JSON.parse(url.searchParams.get("filters") || "{}")).toEqual({ source: "newsletter" });
    const text = ui.panel.text();
    expect(text).toContain("Conversions");
    expect(text).toContain("3 conversions");
    expect(text).toContain("50.0% visit conversion");
    expect(text).toContain("2 / 4 finalized visits");
    expect(text).toContain("Boundary detail: 1 without visit evidence");
    expect(text).toContain("newsletter");
  });

  describe("visit metrics", () => {
    const totals = (summary: Record<string, unknown>, visits: Record<string, unknown> = { complete: true }) => ({
      from: "2026-12-18T00:00:00.000Z", to: "2026-12-19T00:00:00.000Z", interval: "15m", summary, series: [], rows: [],
      coverage: { complete: true, visits }, truncated: { rows: false },
    });
    const now = { pageviews: 40, visitors: 12, visits: 20, views_per_visit: 2, visit_duration: 185, bounce_rate: 0.25 };
    const past = { pageviews: 20, visitors: 10, visits: 10, views_per_visit: 2, visit_duration: 370, bounce_rate: 0.2 };
    const summaryOf = (path: string) => {
      const query = new URL(path, "https://dashboard.test").searchParams;
      return { totals: !query.get("by"), visits: query.get("metrics")!.includes("visits") };
    };
    const tile = (ui: WebPageHarness, label: string) => descendants(ui.panel).find((node) => node.className === "kpi" && node.text().startsWith(label))!.text();
    /** The first summary read is the current range, the second the one before it. */
    const inOrder = (first: unknown, second: unknown) => {
      let read = 0;
      return (path: string) => (summaryOf(path).totals ? (read++ === 0 ? first : second) : totals({}));
    };

    it("shows visits, views per visit, duration and bounce rate against the previous range", async () => {
      const ui = makeWebAnalyticsPage({ report: inOrder(totals(now), totals(past)) });
      await flushPromises();
      expect(tile(ui, "Visits")).toContain("+100.0% vs previous 24h");
      expect(tile(ui, "Views per visit")).toContain("2");
      expect(tile(ui, "Visit duration")).toContain("3m 05s");
      expect(tile(ui, "Bounce rate")).toContain("+5.0 pp vs previous 24h");
      // A higher bounce rate is worse.
      const bounce = descendants(ui.panel).find((node) => node.className === "kpi" && node.text().startsWith("Bounce rate"))!;
      expect(descendants(bounce).some((node) => /\bbad\b/.test(node.className))).toBe(true);
    });

    it("keeps page views and visitors when reading visits costs too much", async () => {
      const ui = makeWebAnalyticsPage({
        report: (path) => summaryOf(path).visits ? Object.assign(new Error("too much"), { code: "report_cost_exceeded" }) : totals({ pageviews: 40, visitors: 12 }),
      });
      await flushPromises();
      expect(tile(ui, "Pageviews")).toContain("40");
      expect(tile(ui, "Visits")).toContain("—");
      expect(tile(ui, "Bounce rate")).toContain("too many visits to read in this range");
    });

    it("does not show missing visits as zero or compare a partial history", async () => {
      const none = makeWebAnalyticsPage({ report: inOrder(totals({ pageviews: 1, visitors: 1, visits: 0, views_per_visit: null, visit_duration: null, bounce_rate: null }), totals(past)) });
      await flushPromises();
      expect(tile(none, "Bounce rate")).toContain("—");
      expect(tile(none, "Bounce rate")).toContain("no finished visits");
      const partial = makeWebAnalyticsPage({ report: inOrder(totals(now, { complete: false }), totals(past)) });
      await flushPromises();
      expect(tile(partial, "Visits")).toContain("partial visit history");
      expect(tile(partial, "Visits")).not.toContain("vs previous");
    });
  });

  describe("install script", () => {
    const button = (ui: WebPageHarness, text: string) => descendants(ui.panel).find((node) => node.tagName === "button" && node.text() === text);
    const site = { id: "ing_site", label: "site", origins: ["https://shop.example"], interactions: true, ingestKey: "oc_shop-web_visible" };

    it("reads keys only when opened and gives a script tag to copy", async () => {
      const copied: string[] = [];
      const ui = makeWebAnalyticsPage({ copied, ingestKeys: () => ({ keys: [{ id: "ing_server", label: "server", origins: null, prefix: "oc_shop-web_abc" }, site] }) });
      await flushPromises();
      expect(ui.paths.some((path) => path.endsWith("/ingest-keys"))).toBe(false);
      button(ui, "Install script")!.click();
      await flushPromises();
      const tag = '<script defer src="https://counter.test/web.js" data-key="oc_shop-web_visible" data-origins="https://shop.example"></' + "script>";
      expect(ui.panel.text()).toContain(tag);
      button(ui, "Copy script")!.click();
      await flushPromises();
      expect(copied).toEqual([tag]);
    });

    it("turns interactions off for a key that takes only page views", async () => {
      const ui = makeWebAnalyticsPage({ ingestKeys: () => ({ keys: [{ ...site, interactions: false }] }) });
      await flushPromises();
      button(ui, "Install script")!.click();
      await flushPromises();
      expect(ui.panel.text()).toContain('data-autocapture="false"');
    });

    it("offers a new key when earlier ones cannot be shown", async () => {
      const ui = makeWebAnalyticsPage({ ingestKeys: () => ({ keys: [{ ...site, ingestKey: undefined }] }) });
      await flushPromises();
      button(ui, "Install script")!.click();
      await flushPromises();
      expect(ui.panel.text()).toContain("1 earlier browser key was stored only as a hash");
      expect(button(ui, "Create key and script")).toBeDefined();
      expect(button(ui, "Copy script")).toBeUndefined();
    });

    it("explains a read-only refusal", async () => {
      const ui = makeWebAnalyticsPage({ ingestKeys: () => Object.assign(new Error("forbidden"), { status: 403 }) });
      await flushPromises();
      button(ui, "Install script")!.click();
      await flushPromises();
      expect(ui.panel.text()).toContain("cannot read the ingest keys of shop-web");
    });
  });

  it("polls the active count without rebuilding the rest of the page", async () => {
    const ui = makeWebAnalyticsPage();
    await flushPromises();
    const before = descendants(ui.panel);
    const active = before.find((node) => node.className === "kpi" && node.text().includes("Active visitors"))!;
    expect(active.text()).toContain("2 pageviews");

    ui.activeResponse({ asOf: "2026-12-19T00:00:20.000Z", windowSeconds: 300, activeVisitors: 7, pageviews: 9, coverage: { complete: true } });
    ui.intervals[0]!();
    await flushPromises();
    // The same nodes are still in place, so focus and an open menu survive; only the count moved.
    const after = descendants(ui.panel);
    expect(after).toHaveLength(before.length);
    expect(after.every((node, i) => node === before[i])).toBe(true);
    expect(active.text()).toContain("9 pageviews");
  });

  const card = (ui: WebPageHarness, title: string) => descendants(ui.panel).find((node) => node.className === "panel wcat" && node.attrs["aria-label"] === title)!;
  const dimensionReport = (path: string, rows: Record<string, string[]>) => {
    const by = new URL(path, "https://dashboard.test").searchParams.get("by") || "";
    return {
      from: "2026-12-18T00:00:00.000Z", to: "2026-12-19T00:00:00.000Z", interval: "15m", summary: { pageviews: 4, visitors: 3 }, series: [],
      rows: (rows[by] || []).map((value) => ({ dimensions: { [by]: value }, pageviews: 1, visitors: 1 })), coverage: { complete: true }, truncated: { rows: false },
    };
  };

  it("requests and redraws only the card whose breakdown changed", async () => {
    const downloads: string[] = [];
    const ui = makeWebAnalyticsPage({ downloads, report: (path) => dimensionReport(path, { country: ["US"], region: ["Ontario"], source: ["newsletter"] }) });
    await flushPromises();
    const locations = card(ui, "Locations");
    const outside = () => descendants(ui.panel).filter((node) => !descendants(locations).includes(node));
    const before = outside();
    const menu = descendants(locations).find((node) => node.className === "wcat-menu");
    const asked = ui.paths.length;

    ui.pick("Locations", "region");
    expect(locations.attrs["aria-busy"]).toBe("true");
    expect(locations.text()).toContain("Loading…");
    expect(card(ui, "Sources").text()).toContain("newsletter");
    // No CSV can be taken while a card is between two breakdowns.
    expect(descendants(ui.panel).some((node) => node.tagName === "button" && node.text() === "Preparing…")).toBe(true);
    await flushPromises();

    const requests = ui.paths.slice(asked);
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]!, "https://dashboard.test").searchParams.get("by")).toBe("region");
    expect(ui.rebuilds()).toBe(0);
    const after = outside();
    expect(after).toHaveLength(before.length);
    expect(after.every((node, i) => node === before[i])).toBe(true);
    expect(card(ui, "Locations")).toBe(locations);
    expect(descendants(locations)).toContain(menu);
    expect(locations.attrs["aria-busy"]).toBe("false");
    expect(locations.text()).toContain("Ontario");
    expect(locations.text()).not.toContain("US");

    ui.intervals[0]!();
    await flushPromises();
    expect(locations.text()).toContain("Ontario");
    clickButton(ui.panel, "Export CSV");
    expect(downloads[0]).toContain('"Locations","region","1","Ontario"');
    expect(downloads[0]).toContain('""locations"":""region""');
    expect(downloads[0]).not.toContain('"country"');
  });

  it("keeps the picked breakdowns in the URL and follows back and forward in place", async () => {
    const ui = makeWebAnalyticsPage({ report: (path) => dimensionReport(path, { country: ["US"], region: ["Ontario"] }) });
    await flushPromises();
    ui.pick("Locations", "region");
    ui.pick("Devices", "browser");
    const picked = ui.location.hash;
    const dims = (hash: string) => JSON.parse(new URLSearchParams(hash.split("?")[1]).get("wd")!);
    expect(dims(picked)).toMatchObject({ pages: "route", locations: "region", devices: "browser" });
    // The Web link in the bar opens the same view, although the bar was not redrawn.
    expect(ui.webTab.attrs.href).toBe(picked);
    await flushPromises();

    const asked = ui.paths.length;
    ui.location.hash = "#p/shop/web?wr=24h";
    ui.route();
    await flushPromises();
    expect(ui.paths.slice(asked).map((path) => new URL(path, "https://dashboard.test").searchParams.get("by"))).toEqual(["country", "device"]);
    expect(ui.menuValue("Locations")).toBe("country");
    expect(card(ui, "Locations").text()).toContain("US");
    ui.location.hash = picked;
    ui.route();
    await flushPromises();
    expect(ui.menuValue("Locations")).toBe("region");
    expect(card(ui, "Locations").text()).toContain("Ontario");
    expect(ui.rebuilds()).toBe(0);

    // A filter concerns every report, so it still rebuilds the page, with the picks kept.
    descendants(ui.panel).find((node) => node.tagName === "button" && node.className === "wrow" && node.text().includes("Ontario"))!.click();
    expect(dims(ui.location.hash)).toMatchObject({ locations: "region", devices: "browser" });
    ui.route();
    expect(ui.rebuilds()).toBe(1);

    const shared = makeWebAnalyticsPage({ view: { wd: dims(picked) } });
    await flushPromises();
    expect(shared.paths.some((path) => path.includes("by=region"))).toBe(true);
    expect(shared.paths.some((path) => path.includes("by=country"))).toBe(false);
  });

  it("drops the late answer of a breakdown that was switched away from", async () => {
    const waiting = new Map<string, (value: unknown) => void>();
    const ui = makeWebAnalyticsPage({ report: (path) => {
      const by = new URL(path, "https://dashboard.test").searchParams.get("by") || "";
      return by === "browser" || by === "os" ? new Promise((resolve) => waiting.set(by, () => resolve(dimensionReport(path, { browser: ["Firefox"], os: ["Linux"] })))) : dimensionReport(path, {});
    } });
    await flushPromises();
    ui.pick("Devices", "browser");
    const old = ui.signals.at(-1)!;
    ui.pick("Devices", "os");
    expect(old.aborted).toBe(true);
    waiting.get("os")!(null);
    await flushPromises();
    waiting.get("browser")!(null);
    await flushPromises();
    expect(card(ui, "Devices").text()).toContain("Linux");
    expect(card(ui, "Devices").text()).not.toContain("Firefox");
    expect(descendants(ui.panel).some((node) => node.tagName === "button" && node.text() === "Export CSV")).toBe(true);
  });

  it("asks once for a breakdown picked before the first load reached its card", async () => {
    const release: Array<() => void> = [];
    const ui = makeWebAnalyticsPage({ report: (path) => new Promise((resolve) => release.push(() => resolve(dimensionReport(path, { os: ["Linux"] })))) });
    ui.pick("Devices", "os");
    for (let i = 0; i < 10; i++) {
      await flushPromises();
      release.splice(0).forEach((done) => done());
    }
    const asked = ui.paths.map((path) => new URL(path, "https://dashboard.test").searchParams.get("by"));
    expect(asked.filter((by) => by === "os")).toHaveLength(1);
    expect(asked).not.toContain("device");
    expect(card(ui, "Devices").text()).toContain("Linux");
    expect(descendants(ui.panel).some((node) => node.tagName === "button" && node.text() === "Export CSV")).toBe(true);
    expect(ui.intervals).toHaveLength(1);
  });

  it("shows a failed breakdown in its own card only", async () => {
    const ui = makeWebAnalyticsPage({ report: (path) => (path.includes("by=region") ? new Error("Regions are unavailable") : dimensionReport(path, { country: ["US"], source: ["newsletter"] })) });
    await flushPromises();
    ui.pick("Locations", "region");
    await flushPromises();
    expect(card(ui, "Locations").text()).toContain("Regions are unavailable");
    expect(card(ui, "Sources").text()).toContain("newsletter");
    ui.pick("Locations", "country");
    await flushPromises();
    expect(card(ui, "Locations").text()).toContain("US");
    expect(card(ui, "Locations").text()).not.toContain("unavailable");
  });

  it("orders the cards by column when there are two, and by group when there is one", () => {
    const order = (ui: WebPageHarness) => descendants(ui.panel).filter((node) => node.className === "panel wcat").map((node) => node.attrs["aria-label"]);
    const wide = makeWebAnalyticsPage();
    const columns = descendants(wide.panel).filter((node) => node.className === "webcol");
    expect(columns.map((column) => column.children.length)).toEqual([3, 2]);
    expect(order(wide)).toEqual(["Pages", "Campaigns", "Devices", "Sources", "Locations"]);
    expect(order(makeWebAnalyticsPage({ oneColumn: true }))).toEqual(["Pages", "Sources", "Campaigns", "Locations", "Devices"]);
  });

  it("keeps finished sections and menus in place while other reports load", async () => {
    let release: (value: unknown) => void = () => undefined;
    const ui = makeWebAnalyticsPage({ report: () => new Promise((resolve) => { release = resolve; }) });
    await flushPromises();
    const menus = descendants(ui.panel).filter((node) => node.className === "wcat-menu");
    const head = descendants(ui.panel).find((node) => node.className === "phead");
    expect(menus.length).toBeGreaterThan(0);
    release(Object.assign(new Error("one report failed"), {}));
    await flushPromises();
    const now = descendants(ui.panel);
    expect(menus.every((menu) => now.includes(menu))).toBe(true);
    expect(now).toContain(head);
  });

  it("keeps web analytics empty and restricted states distinct and aborts in-flight report requests", async () => {
    const empty = makeWebAnalyticsPage({
      report: (path) => {
        const url = new URL(path, "https://dashboard.test");
        return {
          from: "2026-12-18T00:00:00.000Z", to: "2026-12-19T00:00:00.000Z", timezone: "UTC", offsetMinutes: 0, interval: url.searchParams.get("interval"), resolution: "raw",
          summary: { pageviews: 0, visitors: 0 }, series: [], rows: [], paging: { limit: 100, returned: 0, totalRows: 0, nextCursor: null },
          coverage: { start: "2026-12-18T00:00:00.000Z", complete: true, rawFrom: "2026-12-18T00:00:00.000Z", rawGap: null, sources: ["raw"], archive: { used: false, objects: 0, start: null } },
          truncated: { rows: false }, visitorModel: { anonymous: "daily-salted", crossBucket: "additive" },
        };
      },
    });
    await flushPromises();
    expect(empty.panel.text()).toContain("No page views in this range");
    expect(empty.panel.text()).toContain("No values in this range");
    expect(empty.panel.text()).not.toContain("Restricted:");

    const forbidden = Object.assign(new Error("This key does not cover the project"), { status: 403 });
    const restricted = makeWebAnalyticsPage({ report: () => forbidden });
    await flushPromises();
    expect(restricted.panel.text()).toContain("Restricted:");
    expect(restricted.panel.text()).toContain("Unavailable");
    expect(restricted.panel.text()).not.toContain("No page views in this range");
    expect(restricted.intervals).toHaveLength(0);

    const waiting = makeWebAnalyticsPage({ report: () => new Promise(() => undefined) });
    expect(waiting.signals.length).toBeGreaterThan(0);
    waiting.cancel();
    expect(waiting.signals.every((signal) => signal.aborted)).toBe(true);

    const cancellable = makeWebAnalyticsPage();
    await flushPromises();
    const activeBefore = cancellable.paths.filter((path) => path.includes("/active?")).length;
    cancellable.cancel();
    cancellable.intervals[0]!();
    await flushPromises();
    expect(cancellable.paths.filter((path) => path.includes("/active?")).length).toBe(activeBefore);
  });

  it("labels current and previous partial-history coverage separately", async () => {
    const partial = makeWebAnalyticsPage({
      report: (path) => {
        const url = new URL(path, "https://dashboard.test");
        return {
          from: url.searchParams.get("from"), to: url.searchParams.get("to"), timezone: "UTC", offsetMinutes: 0, interval: "15m", resolution: "raw",
          summary: { pageviews: 1, visitors: 1 }, series: [{ start: "2026-12-18T00:00:00.000Z", pageviews: 1, visitors: 1 }], rows: [], paging: { limit: 100, returned: 0, totalRows: 0, nextCursor: null },
          coverage: { start: "2026-12-18T12:00:00.000Z", complete: false, rawFrom: "2026-12-18T13:00:00.000Z", rawGap: { from: "2026-12-18T00:00:00.000Z", to: "2026-12-18T13:00:00.000Z", reason: "raw_retention" }, sources: ["raw"], archive: { used: false, objects: 0, start: null } },
          truncated: { rows: false }, visitorModel: { anonymous: "daily-salted", crossBucket: "additive" },
        };
      },
    });
    await flushPromises();
    expect(partial.panel.text()).toContain("Partial history:");
    expect(partial.panel.text()).toContain("current range: coverage evidence starts at 2026-12-18T12:00:00.000Z");
    expect(partial.panel.text()).toContain("previous comparison: coverage evidence starts at 2026-12-18T12:00:00.000Z");
    expect(partial.panel.text()).toContain("comparison partial · incomplete previous history");
  });

  it("ships the web analytics view with cancellation, distinct states, linked filters and export", () => {
    const script = dashboardInlineScript();
    for (const text of [
      "Web analytics",
      "Active visitors · rolling 5 minutes",
      "rolling 5-minute scope",
      "Partial history:",
      "Restricted:",
      "Click a ranked row to filter every report",
      "clear all",
      "Export CSV",
      "web/report?",
      "signal: controller.signal",
      "cancelWebAnalytics",
      "runLimited(jobs, 3",
      "retention|keys|alerts|web|experiments",
    ]) {
      expect(script).toContain(text);
    }
    expect(script).not.toContain("web/report\"");
  });

  it("warns on an event row whose name mixes explicit counters and untyped values", () => {
    const html = renderDashboard("n");
    const script = html.match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
    expect(script).toContain("n.mixed");
    expect(script).toContain("Mixed kinds:");
    expect(script).toContain('text: "mixed"');
    expect(html).toContain(".ev .name .mixed{");
    expect(script).toContain('class: "nm"');
  });

  it("keeps all-events counts unweighted as live updates merge and windows slide", () => {
    const aggregates = makeSeriesAggregates();
    const at = Date.UTC(2026, 11, 9, 12, 0, 0);
    const point = (start: number, total: number, submissionCount: number | null, extra: Record<string, unknown> = {}) => ({
      start: new Date(start).toISOString(),
      total,
      submissionCount,
      ok: 0,
      fail: 0,
      successRate: null,
      valueSum: 0,
      valueCount: 0,
      valueAvg: null,
      ...extra,
    });
    const item = (slot: number, total: number, submissionCount: number) => ({ slot, total, submissionCount, ok: 0, fail: 0, valueSum: 0, valueCount: 0 });

    const series = {
      type: "counter",
      points: [point(at, 5_000_000, 2)],
      summary: point(at, 5_000_000, 2),
    };
    aggregates.addToSeries(series, item(at, 5_000, 1), 300_000);
    expect(series.summary.total).toBe(5_005_000);
    expect(series.summary.submissionCount).toBe(3);
    expect(series.summary).not.toHaveProperty("coverage");

    const legacy = {
      type: "counter",
      points: [point(at, 10, null, { coverage: "unavailable" }), point(at + 300_000, 0, 0)],
      summary: point(at, 10, null, { coverage: "unavailable" }),
    };
    aggregates.addToSeries(legacy, item(at, 5_000, 1), 300_000);
    expect(legacy.points[0]).toMatchObject({ total: 5010, submissionCount: 1, coverage: "partial" });
    expect(legacy.summary).toMatchObject({ submissionCount: 1, coverage: "partial" });

    // Once the partly unknown point leaves the window, the count is exact again rather than
    // keeping a stale lower-bound marker.
    aggregates.slideTo(legacy, at + 600_000, 300_000);
    expect(legacy.summary).toMatchObject({ submissionCount: 0 });
    expect(legacy.summary).not.toHaveProperty("coverage");
  });

  it("warns before the event-name and failure-reason limits", () => {
    const script = dashboardInlineScript();
    const start = script.indexOf("const LIMIT_WARN_RATIO");
    const end = script.indexOf("\n\n/**\n * Loads and draws", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const limitWarnings = new Function(`${script.slice(start, end)}; return limitWarnings;`)() as (
      limits: { eventNames: { used: number; limit: number; bucket: string }; reasons: { limit: number } },
      reasons: { name: string; used: number } | null,
    ) => { title: string; text: string }[];
    const limits = { eventNames: { used: 799, limit: 1000, bucket: "web" }, reasons: { limit: 100 } };
    expect(limitWarnings(limits, null)).toEqual([]);
    const nameWarn = limitWarnings({ ...limits, eventNames: { used: 800, limit: 1000, bucket: "web" } }, null);
    expect(nameWarn).toHaveLength(1);
    expect(nameWarn[0]!.title).toBe("Event name limit");
    expect(nameWarn[0]!.text).toContain("Bucket web holds 800 of " + (1000).toLocaleString() + " event names.");
    expect(nameWarn[0]!.text).toContain("props");
    const over = limitWarnings({ ...limits, eventNames: { used: 1001, limit: 1000, bucket: "web" } }, null);
    expect(over[0]!.title).toBe("Event name limit reached");
    expect(over[0]!.text).toContain("Existing names still work");
    const reasonWarn = limitWarnings(limits, { name: "export", used: 80 });
    expect(reasonWarn).toEqual([{ title: "Failure reason limit", text: "Event export has 80 of 100 failure reasons. New reasons are counted as other." }]);
    const both = limitWarnings({ ...limits, eventNames: { used: 800, limit: 1000, bucket: "web" } }, { name: "export", used: 100 });
    expect(both.map((w) => w.title)).toEqual(["Event name limit", "Failure reason limit reached"]);
    expect(script).toContain("limitWarnings(limits, d.reasons)");
    expect(script).toContain("other (grouped)");
  });

  it("requests submission counts for the overview and labels weighted totals neutrally", () => {
    const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
    expect(script).toContain('include: "submissionCount"');
    expect(script).toContain('k(allEvents ? "Events" : "Total"');
    expect(script).toContain('const countKey = allEvents ? "submissionCount" : "total"');
    expect(script).toContain('countNode("bk:" + b.bucket, b.summary)');
    expect(script).toContain('pulse[PULSE_BINS - 1] += typeof it.submissionCount === "number" ? it.submissionCount : 0');
    expect(script).toContain('["total", "Total"]');
    expect(script).not.toContain('["total", "Events"]');
    expect(script).not.toContain('text: "Event count"');
  });

  it("shows Active now only where there are page views", () => {
    const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
    const start = script.indexOf("function showsActive(");
    const end = script.indexOf("\n}\n", start) + 2;
    expect(start).toBeGreaterThanOrEqual(0);
    const showsActive = new Function(`${script.slice(start, end)}; return showsActive;`)() as (names: unknown[], pv: unknown, active: unknown) => boolean;
    const idle = { activeVisitors: 0, pageviews: 0 };
    const job = { name: "job", type: "counter" };
    const empty = { name: "$pv", points: [{ total: 0 }, { total: 0 }] };
    expect(showsActive([job], empty, idle)).toBe(false);
    expect(showsActive([job], null, idle)).toBe(false);
    expect(showsActive([{ name: "$pv", type: "gauge" }], { type: "gauge", points: [{ total: 3 }] }, idle)).toBe(false);
    // A quiet site keeps its card: page views in the range, or earlier in the week.
    expect(showsActive([job, { name: "$pv", type: "counter" }], empty, idle)).toBe(true);
    expect(showsActive([job], { name: "$pv", points: [{ total: 7 }, { total: 0 }] }, idle)).toBe(true);
    // The first page views arrive while the dashboard is open.
    expect(showsActive([job], empty, { activeVisitors: 1, pageviews: 1 })).toBe(true);
    expect(showsActive([{ name: "$pv" }], empty, null)).toBe(false);
    expect(script).toContain("showsActive(d.names, o.pv, activeData) ? activeData : null");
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
    for (const text of ["Live Inspector", "Filter event name", "Filter by status", "Pause", "not the current aggregate"]) {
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

  it("keeps each inspection row to one line and moves the rest into the part that opens", async () => {
    const failed = { ...storedInspectionRow(9, 42), status: "fail" };
    const ui = makeInspector(async () => inspectionResponse([storedInspectionRow(), failed]));
    await flushPromises();
    const rows = inspectorParts(ui.panel).list.children as FakeElement[];
    const line = (row: FakeElement) => row.children[0] as FakeElement;
    const time = new Date(INSPECT_AT + 1000).toISOString().slice(11, 19);
    expect(rows.map((r) => r.tagName)).toEqual(["details", "details"]);
    expect(line(rows[0]!).text()).toBe(time + "export_run" + "failed" + "42");
    // A row that succeeded on time carries no tags.
    expect(line(rows[1]!).text()).toBe(time + "export_run" + "0.123456");
    const opened = (rows[1]!.children[1] as FakeElement).text();
    for (const text of ["event", "received", "counter", "succeeded", "+1 event · +1 ok", "slot", "\"plan\": \"pro\""]) expect(opened).toContain(text);
  });

  it("keeps row elements across draws and holds the reading position when rows arrive above", async () => {
    const ui = makeInspector(async () => inspectionResponse());
    await flushPromises();
    const { list, name } = inspectorParts(ui.panel);
    const first = list.children[0] as FakeElement;
    const geometry = list as FakeElement & { scrollTop: number; offsetTop: number };
    geometry.offsetTop = 0;
    geometry.scrollTop = 0;
    const measure = (node: FakeElement) => {
      Object.defineProperty(node, "offsetTop", { get: () => list.children.indexOf(node) * 30 });
      Object.assign(node, { offsetHeight: 30 });
    };
    measure(first);
    const push = (id: number) => ui.saw("app", { events: [{ ...liveInspectionRow(storedInspectionRow(id)), receivedAt: INSPECT_AT + id * 1000 }], rejections: [] });

    // At the top with nothing open, the newest row simply appears.
    push(8);
    expect(list.children[1]).toBe(first);
    expect(geometry.scrollTop).toBe(0);

    measure(list.children[0] as FakeElement);
    geometry.scrollTop = 30;
    push(9);
    expect(list.children[2]).toBe(first);
    expect(geometry.scrollTop).toBe(60);

    name.value = "nothing";
    name.dispatch("input");
    expect(list.text()).toContain("No rows match these filters.");
    name.value = "";
    name.dispatch("input");
    expect(list.children[2]).toBe(first);
  });

  it("puts the scroll position and the filter's focus back after the page redraws around it", async () => {
    const script = renderDashboard("n");
    // The redraw that detaches the panel must be wrapped by the hold.
    const from = script.indexOf("inspectorUi.hold() : null;");
    const to = script.indexOf("if (putBack) putBack();", from);
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const redraw = script.slice(from, to);
    expect(redraw).toContain("box.replaceChildren(");
    expect(redraw).toContain("listShown.side.replaceChildren(");

    const ui = makeInspector(async () => inspectionResponse());
    await flushPromises();
    const { list, name } = inspectorParts(ui.panel);
    const page = { activeElement: name as unknown };
    const carets: number[][] = [];
    Object.assign(ui.panel, { contains: (n: unknown) => n === name });
    Object.assign(name, { isConnected: true, selectionStart: 2, selectionEnd: 4, focus: () => { page.activeElement = name; }, setSelectionRange: (a: number, b: number) => carets.push([a, b]) });
    const scroller = list as FakeElement & { scrollTop: number };
    scroller.scrollTop = 90;
    vi.stubGlobal("document", page);
    try {
      const putBack = ui.hold();
      scroller.scrollTop = 0;
      page.activeElement = null;
      putBack();
      expect(scroller.scrollTop).toBe(90);
      expect(page.activeElement).toBe(name);
      expect(carets).toEqual([[2, 4]]);
    } finally {
      vi.unstubAllGlobals();
    }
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

  it("disables email destinations until availability loads, while keeping existing ones editable", async () => {
    const existing = { id: "ad_email", label: "Ops email", kind: "email", target: "o…@example.com", status: "ok", bucket: "app" };
    const rule = {
      id: "al_rule",
      label: "Silent",
      name: "heartbeat",
      condition: "noData",
      metric: "total",
      threshold: null,
      windowMs: 900_000,
      minSamples: 0,
      consecutiveViolations: 1,
      cooldownMs: 0,
      where: {},
      status: "all",
      destinationIds: ["ad_email"],
      paused: false,
      state: "healthy",
      lastEvaluatedAt: null,
      bucket: "app",
    };
    const writes: { method?: string; path: string; body?: unknown }[] = [];
    const main = makeAlertsPage(async (path, method, body) => {
      if (method) writes.push({ method, path, body });
      if (path.endsWith("/alerts/destinations")) return { destinations: [existing], emailAvailable: false };
      if (path.endsWith("/alerts")) return { alerts: [rule] };
      return { names: [] };
    });
    await flushPromises();
    expect(main.text()).toContain("not configured");
    const stateBadge = descendants(main).find((n) => n.text() === "not configured")!;
    expect(stateBadge.className).not.toContain("healthy");

    type Handler = { onclick?: () => void; onsubmit?: (e: unknown) => Promise<void> };
    const button = (text: string, first = false) => (first ? descendants(main).filter((n) => n.tagName === "button" && n.text() === text)[0] : descendants(main).filter((n) => n.tagName === "button" && n.text() === text).at(-1)) as unknown as Handler;
    const forms = () => descendants(main).filter((n) => n.tagName === "form");
    const destinationForm = () => forms()[0]!;

    button("Add destination", true).onclick!();
    const selects = descendants(destinationForm()).filter((n) => n.tagName === "select");
    const kind = selects[1]!;
    const emailOption = kind.children.find((c): c is FakeElement => c instanceof FakeElement && c.attrs.value === "email")!;
    expect((emailOption as unknown as { disabled: boolean }).disabled).toBe(true);
    expect(emailOption.text()).toBe("Email (not configured)");
    expect(destinationForm().text()).toContain("EMAIL binding");
    expect(destinationForm().text()).toContain("valid ALERTS_EMAIL_FROM sender address");

    // Even if a client-side DOM manipulation selects the disabled option, the form itself refuses it.
    kind.value = "email";
    const inputs = descendants(destinationForm()).filter((n) => n.tagName === "input");
    inputs[0]!.value = "New email";
    inputs.at(-1)!.value = "ops@example.com";
    await (destinationForm() as unknown as Handler).onsubmit!({ preventDefault() {} });
    expect(writes).toEqual([]);
    expect(destinationForm().text()).toContain("Email is not configured");

    // The rule editor marks the same destination instead of presenting it as a working channel.
    const editButtons = descendants(main).filter((n) => n.tagName === "button" && n.text() === "Edit");
    (editButtons.at(-1) as unknown as Handler).onclick!();
    const ruleForm = forms().at(-1)!;
    expect(ruleForm.text()).toContain("Ops email · email (not configured) · o…@example.com");

    // An existing destination can still be opened and edited while email is unavailable.
    button("Edit", true).onclick!();
    expect(kind.value).toBe("email");
    inputs[0]!.value = "Ops email edited";
    inputs.at(-1)!.value = "alerts@example.org";
    await (destinationForm() as unknown as Handler).onsubmit!({ preventDefault() {} });
    expect(writes[0]).toMatchObject({
      method: "PATCH",
      path: "/v1/buckets/app/alerts/destinations/ad_email",
      body: { kind: "email", label: "Ops email edited", email: "alerts@example.org" },
    });
  });

  it("enables the email destination kind only when the API reports it available", async () => {
    const writes: { method?: string; path: string; body?: unknown }[] = [];
    const main = makeAlertsPage(async (path, method, body) => {
      if (method) writes.push({ method, path, body });
      if (path.endsWith("/alerts/destinations")) return { destinations: [], emailAvailable: true };
      if (path.endsWith("/alerts")) return { alerts: [] };
      return { names: [] };
    });
    await flushPromises();
    type Handler = { onclick?: () => void; onsubmit?: (e: unknown) => Promise<void> };
    const add = descendants(main).filter((n) => n.tagName === "button" && n.text() === "Add destination")[0] as unknown as Handler;
    add.onclick!();
    const form = descendants(main).filter((n) => n.tagName === "form")[0]!;
    const kind = descendants(form).filter((n) => n.tagName === "select")[1]!;
    const emailOption = kind.children.find((c): c is FakeElement => c instanceof FakeElement && c.attrs.value === "email")!;
    expect((emailOption as unknown as { disabled: boolean }).disabled).toBe(false);
    expect(emailOption.text()).toBe("Email");
    expect(form.text()).toContain("configured provider");

    kind.value = "email";
    const inputs = descendants(form).filter((n) => n.tagName === "input");
    inputs[0]!.value = "Ops email";
    inputs.at(-1)!.value = "ops@example.com";
    await (form as unknown as Handler).onsubmit!({ preventDefault() {} });
    expect(writes[0]).toMatchObject({
      method: "POST",
      path: "/v1/buckets/app/alerts/destinations",
      body: { kind: "email", label: "Ops email", email: "ops@example.com" },
    });
  });

  it("does not offer email as working when the destination list cannot load", async () => {
    const main = makeAlertsPage(async (path) => {
      if (path.endsWith("/alerts/destinations")) throw new Error("unavailable");
      if (path.endsWith("/alerts")) return { alerts: [] };
      return { names: [] };
    });
    await flushPromises();
    const add = descendants(main).filter((n) => n.tagName === "button" && n.text() === "Add destination")[0] as unknown as { onclick?: () => void };
    add.onclick!();
    const form = descendants(main).filter((n) => n.tagName === "form")[0]!;
    const kind = descendants(form).filter((n) => n.tagName === "select")[1]!;
    const emailOption = kind.children.find((c): c is FakeElement => c instanceof FakeElement && c.attrs.value === "email")!;
    expect((emailOption as unknown as { disabled: boolean }).disabled).toBe(true);
    expect(emailOption.text()).toBe("Email (not configured)");
  });

  it("shows the unavailable reason note on an alert rule", async () => {
    const rule = {
      id: "al_incomplete",
      label: "Few pro signups",
      name: "signup",
      condition: "below",
      metric: "total",
      threshold: 50,
      windowMs: 7 * 86_400_000,
      minSamples: 0,
      consecutiveViolations: 1,
      cooldownMs: 0,
      where: { plan: "pro" },
      status: "all",
      destinationIds: [],
      paused: false,
      state: "healthy",
      lastEvaluatedAt: null,
      lastError: "incomplete_data",
    };
    const main = makeAlertsPage(async (path) => {
      if (path.endsWith("/alerts/destinations")) return { destinations: [] };
      if (path.endsWith("/alerts")) return { alerts: [rule] };
      return { names: [] };
    });
    await flushPromises();
    expect(main.text()).toContain("last note: incomplete_data");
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
      "Slack webhook URL",
      "Email recipient",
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
    const scan = cmp.statDelta(5, comparison({ baseline: null, scanError: { message: "This read would scan too many raw events. Use a shorter range" } }), "total", "higher")!;
    expect(scan.text).toBe("— scan limit; use shorter range");
    expect(scan.title).toContain("shorter range");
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

  it("keeps small formula values, differences and baselines apart from zero", () => {
    const rate = cmp.statDelta(0.0347, comparison({ baseline: 0.0301 }), "formula", "higher")!;
    expect(rate.text).toBe("▲ +0.0046 (+15.3%) vs 0.0301");
    expect(rate.title).toContain("Now 0.0347 against 0.0301");
    expect(cmp.statDelta(125, comparison(), "formula", "higher")!.text).toBe("▲ +25 (+25.0%) vs 100");
    // Rounding noise of the arithmetic is not a movement, and metric stats keep one decimal.
    expect(cmp.statDelta(0.1 + 0.2, comparison({ baseline: 0.3 }), "formula", "higher")).toMatchObject({ cls: "flat", text: "• ±0 (±0.0%) vs 0.3" });
    expect(cmp.statDelta(0.0347, comparison({ baseline: 0 }), "valueAvg", "higher")!.text).toBe("▲ +0 vs 0");
  });

  it("returns nothing without a comparison", () => {
    expect(cmp.statDelta(5, null, "total", "higher")).toBeNull();
  });
});


describe("Stat formulas in the dashboard script", () => {
  type FormulaScript = {
    parseStatFormula(source: string): unknown;
    statFormulaInputs(node: unknown): string[];
    evalStatFormula(node: unknown, resolve: (id: string) => { found: boolean; value: number | null; unavailable?: string | null }, seconds: number): { value: number | null; unavailable: string | null; input?: string };
    evaluateStatFormula(source: string, stats: Record<string, unknown>[], bucket: string, selfId: string, seconds: number, point: number | null): { value: number | null; unavailable: string | null; input?: string; error?: string };
    updateLiveFormulaStats(stats: Record<string, any>[], name: string, bucket: string, project: boolean, seconds: number, pointSeconds: (st: Record<string, any>, point: number) => number): { moved: boolean; refreshNeeded: boolean };
  };
  const formulas = new Function(STATS_FORMULA_SCRIPT + "; return { parseStatFormula, statFormulaInputs, evalStatFormula, evaluateStatFormula, updateLiveFormulaStats };")() as FormulaScript;

  it("parses precedence and evaluates constants, inputs, zero and seconds without eval", () => {
    const ast = formulas.parseStatFormula("2 * (st_a + 3) - 4 / 2 + seconds / 60");
    expect(typeof ast).not.toBe("string");
    const resolve = (id: string) => ({ found: id === "st_a", value: id === "st_a" ? 0 : null });
    expect(formulas.statFormulaInputs(ast)).toEqual(["st_a"]);
    expect(formulas.evalStatFormula(ast, resolve, 120)).toMatchObject({ value: 0 + 6 - 2 + 2, unavailable: null });
    expect(formulas.evalStatFormula(formulas.parseStatFormula("st_a / st_a"), resolve, 120)).toMatchObject({ value: null, unavailable: "division_by_zero" });
    expect(formulas.evalStatFormula(formulas.parseStatFormula("st_missing + 1"), resolve, 120)).toMatchObject({ value: null, unavailable: "missing_input", input: "st_missing" });
  });

  it("evaluates nested same-bucket stats for cards and reports missing inputs and cycles", () => {
    const stats = [
      { id: "st_a", label: "A", bucket: "web", value: 7, trend: [7], pointUnavailable: [null] },
      { id: "st_b", label: "B", bucket: "web", value: 5, trend: [5], pointUnavailable: [null] },
      { id: "st_sum", label: "Sum", bucket: "web", formula: "st_a + st_b" },
      { id: "st_other", label: "Other", bucket: "api", value: 100 },
    ];
    expect(formulas.evaluateStatFormula("2 * st_sum", stats, "web", "st_new", 60, null)).toMatchObject({ value: 24, unavailable: null });
    expect(formulas.evaluateStatFormula("st_sum", stats, "web", "st_new", 60, 0)).toMatchObject({ value: 12, unavailable: null });
    expect(formulas.evaluateStatFormula("st_other + 1", stats, "web", "st_new", 60, null).error).toContain("not a stat in this bucket");
    const cyclic = [...stats, { id: "st_c", label: "C", bucket: "web", formula: "st_d + 1" }, { id: "st_d", label: "D", bucket: "web", formula: "st_c + 1" }];
    expect(formulas.evaluateStatFormula("st_c + 1", cyclic, "web", "st_new", 60, null).unavailable).toBe("input_unavailable");
    expect(formulas.evaluateStatFormula("st_a + 1", stats, "web", "st_a", 60, null).error).toContain("cycle");
    const indirect = [...stats, { id: "st_edit", label: "Edit", bucket: "web", value: 1 }, { id: "st_back", label: "Back", bucket: "web", formula: "st_edit + 1" }];
    expect(formulas.evaluateStatFormula("st_back + 1", indirect, "web", "st_edit", 60, null).error).toContain("cycle");
  });

  it("re-evaluates exactly known live formulas and defers filtered or ratio inputs", () => {
    const base = { id: "st_base", label: "Base", name: "job", bucket: "web", where: {}, metric: "total", status: "all", value: 1, trend: [1] };
    const double = { id: "st_double", label: "Double", bucket: "web", formula: "st_base * 2", value: 2, trend: [2], trendStep: 30000, pointUnavailable: [null] };
    const nested = { id: "st_nested", label: "Nested", bucket: "web", formula: "st_double + 1", value: 3, trend: [3], trendStep: 30000, pointUnavailable: [null] };
    const filtered = { id: "st_filtered", label: "Filtered", name: "job", bucket: "web", where: { plan: "pro" }, metric: "total", value: 1, trend: [1] };
    const usesFiltered = { id: "st_uses_filtered", label: "Uses filtered", bucket: "web", formula: "st_filtered + 1", value: 2, trend: [2] };
    const stats = [base, double, nested, filtered, usesFiltered];
    // The ordinary live path has already added the pushed event to every exact metric input.
    base.value = 2;
    base.trend[0] = 2;
    const live = formulas.updateLiveFormulaStats(stats, "job", "web", true, 60, (st) => (st.trendStep || 0) / 1000);
    expect(live).toEqual({ moved: true, refreshNeeded: true });
    expect(double).toMatchObject({ value: 4, unavailable: null });
    expect(double.trend).toEqual([4]);
    expect(double.pointUnavailable).toEqual([null]);
    expect(nested).toMatchObject({ value: 5 });
    expect(nested.trend).toEqual([5]);
    expect(usesFiltered.value).toBe(2);

    const zero = { id: "st_zero", label: "Zero", name: "none", bucket: "web", where: {}, metric: "total", value: 0, trend: [0] };
    const ratio = { id: "st_ratio", label: "Ratio", bucket: "web", formula: "st_base / st_zero", value: null as number | null, unavailable: null as string | null, trend: [null], pointUnavailable: [null] };
    const unavailable = formulas.updateLiveFormulaStats([base, zero, ratio], "job", "web", true, 60, () => 30);
    expect(unavailable).toEqual({ moved: true, refreshNeeded: false });
    expect(ratio.value).toBeNull();
    expect(ratio.unavailable).toBe("division_by_zero");
    expect(ratio.trend).toEqual([null]);
    expect(ratio.pointUnavailable).toEqual(["division_by_zero"]);
  });

  it("does not preview a formula over a filtered count that covers only part of the range", () => {
    const since = "2026-01-01T00:00:00.000Z";
    const stats = [
      { id: "st_part", bucket: "web", where: { plan: "pro" }, metric: "total", value: 10, since },
      { id: "st_last", bucket: "web", where: { plan: "pro" }, metric: "lastValue", value: 4, since },
      { id: "st_all", bucket: "web", where: {}, metric: "total", value: 20, since: null },
      { id: "st_pct", bucket: "web", formula: "100 * st_part / st_all", value: null, since },
    ];
    const preview = (source: string) => formulas.evaluateStatFormula(source, stats, "web", "", 60, null);
    expect(preview("100 * st_part / st_all")).toMatchObject({ value: null, unavailable: "input_unavailable", input: "st_part" });
    expect(preview("st_pct + 1")).toMatchObject({ value: null, unavailable: "input_unavailable", input: "st_pct" });
    expect(preview("st_last / st_all")).toMatchObject({ value: 0.2, unavailable: null });
  });

  it("keeps scan-unavailable metric inputs explicit in formula previews", () => {
    const stats = [
      { id: "st_scan", bucket: "web", where: { plan: "pro" }, metric: "total", value: null, trend: [null], unavailable: "raw_scan_limit_exceeded" },
      { id: "st_all", bucket: "web", where: {}, metric: "total", value: 20, trend: [20] },
    ];
    expect(formulas.evaluateStatFormula("st_scan / st_all", stats, "web", "", 60, null)).toMatchObject({ value: null, unavailable: "raw_scan_limit_exceeded", input: "st_scan" });
    expect(formulas.evaluateStatFormula("st_scan / st_all", stats, "web", "", 60, 0)).toMatchObject({ value: null, unavailable: "raw_scan_limit_exceeded", input: "st_scan" });
  });

  it("leaves an unavailable headline over a filtered input alone on a live push", () => {
    const all = { id: "st_all", name: "job", bucket: "web", where: {}, metric: "total", value: 21, trend: [21] };
    const part = { id: "st_part", name: "job", bucket: "web", where: { plan: "pro" }, metric: "total", value: 10, trend: [10], since: "2026-01-01T00:00:00.000Z" };
    const pct = { id: "st_pct", bucket: "web", formula: "100 * st_part / st_all", value: null, unavailable: "input_unavailable", trend: [null], pointUnavailable: ["input_unavailable"] };
    expect(formulas.updateLiveFormulaStats([all, part, pct], "job", "web", true, 60, () => 60)).toEqual({ moved: false, refreshNeeded: true });
    expect(pct).toMatchObject({ value: null, unavailable: "input_unavailable", trend: [null] });
  });

  it("asks for a refresh only for formulas that depend on the pushed event", () => {
    const stat = (id: string, name: string, metric = "total") => ({ id, name, bucket: "web", where: {}, metric, value: 1, trend: [1] });
    const formula = (id: string, source: string) => ({ id, bucket: "web", formula: source, value: -1, trend: [-1] });
    const stats = [stat("st_job", "job"), stat("st_rate", "lookup", "successRate"), stat("st_page", "page"), formula("st_pct", "100 * st_rate"), formula("st_nested", "st_pct + 1"), formula("st_pages", "st_page * 2")];
    const push = (name: string) => formulas.updateLiveFormulaStats(stats, name, "web", true, 60, () => 60);
    expect(push("job")).toEqual({ moved: false, refreshNeeded: false });
    expect(stats.find((st) => st.id === "st_pages")!.value).toBe(-1);
    expect(push("page")).toEqual({ moved: true, refreshNeeded: false });
    expect(stats.find((st) => st.id === "st_pages")!.value).toBe(2);
    expect(push("lookup")).toEqual({ moved: false, refreshNeeded: true });
    // A cycle has no value to move: it neither hangs nor refreshes, whichever formula comes first.
    const cyclic = [stat("st_job", "job"), formula("st_a", "st_b + 1"), formula("st_b", "st_a + st_job"), formula("st_c", "st_a + 1")];
    for (const order of [cyclic, [...cyclic].reverse()]) {
      const out = formulas.updateLiveFormulaStats(order, "job", "web", true, 60, () => 60);
      expect(out.moved).toBe(false);
      expect(order.filter((st) => "formula" in st).every((st) => st.value === -1)).toBe(true);
    }
  });

  it("walks densely nested formulas once per stat on a live push", () => {
    let reads = 0;
    const stats: Record<string, any>[] = [{ id: "st_0", name: "job", bucket: "web", where: {}, metric: "total", value: 1, trend: [1] }];
    for (let i = 1; i < 24; i++) {
      const source = stats.slice(-12).map((st) => st.id).join(" + ");
      stats.push({ id: "st_" + i, bucket: "web", get formula() { reads++; return source; }, value: 0, trend: [0] });
    }
    expect(formulas.updateLiveFormulaStats(stats, "job", "web", true, 60, () => 60)).toEqual({ moved: true, refreshNeeded: false });
    expect(stats[3]!.value).toBe(4);
    // Following every path through this graph reads the formulas millions of times.
    expect(reads).toBeLessThan(50_000);
  });
});

describe("Stat card drawing", () => {
  const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
  const cut = (from: string, to: string) => script.slice(script.indexOf(from), script.indexOf(to, script.indexOf(from)));

  it("writes small formula values with significant digits and leaves metric stats at one decimal", () => {
    const fmt = new Function(cut("function numOpts(", "/**") + "; return fmt;")() as (v: number | null, metric: string) => string;
    expect(fmt(3000 / 86_400, "formula")).toBe("0.0347");
    expect(fmt(-0.00116, "formula")).toBe("-0.00116");
    expect(fmt(0, "formula")).toBe("0");
    for (const v of [1.25, 80, 12_345, 1_234_567]) expect(fmt(v, "formula")).toBe(fmt(v, "total"));
    expect(fmt(0.0347, "valueAvg")).toBe("0");
    // The editor preview and the input picker write formula values the same way.
    expect(script).toContain('const unitText = (value, unit) => fmt(value, "formula")');
    expect(script).not.toContain('st.metric === "formula" ? "total"');
  });

  it("keeps negative and mixed-sign trend lines inside the sparkline", () => {
    const svg = (tag: string, attrs: Record<string, unknown>) => Object.assign(fakeEl(tag, attrs), { append(this: FakeElement, ...c: FakeElement[]) { this.children.push(...c); } });
    const el = (tag: string, attrs: Record<string, unknown>, ...children: FakeElement[]) => Object.assign(fakeEl(tag, attrs, ...children), { style: {} });
    const spark = new Function("el", "svg", cut("function spark(", "/**") + "; return spark;")(el, svg) as (points: { v: number | null }[], key: string, color: string, relative?: boolean) => FakeElement;
    const ys = (...values: (number | null)[]) =>
      descendants(spark(values.map((v) => ({ v })), "v", "red")).find((n) => n.tagName === "polyline")!.attrs.points!.split(" ").map((p) => Number(p.split(",")[1]));
    expect(ys(0, 5, 10)).toEqual([22, 12, 2]);
    expect(ys(0, 0)).toEqual([22, 22]);
    expect(ys(-10, -5, 0)).toEqual([22, 12, 2]);
    expect(ys(-5, 0, 5)).toEqual([22, 12, 2]);
    expect(ys(-5, -5)).toEqual([22, 22]);
  });

  it("spreads a trend line from its first to its last known value over the full width", () => {
    const svg = (tag: string, attrs: Record<string, unknown>) => fakeEl(tag, attrs);
    const el = (tag: string, attrs: Record<string, unknown>, ...children: FakeElement[]) => Object.assign(fakeEl(tag, attrs, ...children), { style: {} as Record<string, string> });
    const spark = new Function("el", "svg", cut("function spark(", "/**") + "; return spark;")(el, svg) as (points: { v?: number | null }[], key: string, color: string, relative?: boolean) => FakeElement;
    const draw = (...values: (number | null | undefined)[]) => {
      const nodes = descendants(spark(values.map((v) => ({ v })), "v", "red"));
      const dot = nodes.find((n) => n.className === "dot") as (FakeElement & { style: Record<string, string> }) | undefined;
      return {
        lines: nodes.filter((n) => n.tagName === "polyline").map((n) => n.attrs.points),
        alone: nodes.filter((n) => n.tagName === "circle").map((n) => n.attrs.cx + "," + n.attrs.cy),
        dot: dot?.style.top,
      };
    };
    const complete = { lines: ["0.0,22.0 60.0,12.0 120.0,2.0"], alone: [], dot: "8.3%" };
    expect(draw(0, 5, 10)).toEqual(complete);
    expect(draw(null, undefined, null, 0, 5, 10)).toEqual(complete);
    // The dot is pinned to the right edge, so the last known value has to be there too.
    expect(draw(0, 5, 10, null, null)).toEqual(complete);
    expect(draw(null, 0, 5, 10, null)).toEqual(complete);
    // A gap between known values keeps its width and stays a break.
    expect(draw(null, 0, 10, null, 10, 0, null)).toEqual({ lines: ["0.0,22.0 30.0,2.0", "90.0,2.0 120.0,22.0"], alone: [], dot: "91.7%" });
    expect(draw(null, 10, null, 0, 10)).toEqual({ lines: ["80.0,22.0 120.0,2.0"], alone: ["0.0,2.0"], dot: "8.3%" });
    expect(draw(null, 0, 10)).toEqual({ lines: ["0.0,22.0 120.0,2.0"], alone: [], dot: "8.3%" });
    // Zeros are known values, and one value is no line.
    expect(draw(0, 0, 10).lines).toEqual(["0.0,22.0 60.0,22.0 120.0,2.0"]);
    expect(draw(null, 5, null)).toEqual({ lines: [], alone: [], dot: undefined });
  });
});

describe("Live stat cards", () => {
  const NOW = Date.UTC(2026, 0, 1, 1, 0, 0);
  const iso = (t: number) => new Date(t).toISOString();
  const eventsStat = (over: Record<string, any> = {}) => ({
    id: "st_events", label: "Events", name: "job", where: {}, status: "all", metric: "total", formula: null, inputs: [], unit: null,
    direction: "neutral", createdAt: iso(NOW - 3600000), value: 360, trend: [10, 10], trendStep: 300000, comparison: null,
    unavailable: null, pointUnavailable: [null, null], since: null, ...over,
  });
  const doubleStat = (over: Record<string, any> = {}) => ({
    id: "st_double", label: "Double", name: null, where: {}, status: "all", metric: "formula", formula: "st_events * 2", inputs: ["st_events"], unit: null,
    direction: "neutral", createdAt: iso(NOW - 3600000), value: 720, trend: [20, 20], trendStep: 300000, comparison: null,
    unavailable: null, pointUnavailable: [null, null], since: null, ...over,
  });

  it("refreshes values, trends, comparisons and formulas when the window slides", async () => {
    const updated = eventsStat({
      value: 60, trend: [3, 4],
      comparison: { mode: "previous", baseline: 30, difference: 30, relative: 1, favorable: null, incomplete: false, windows: [] },
    });
    const rate = doubleStat({ value: 120, trend: [6, 8] });
    const harness = makeStatsSection({
      stats: [eventsStat({ comparison: { mode: "previous", baseline: 60, difference: 300, relative: 5, favorable: null, incomplete: false, windows: [] } }), doubleStat()],
      api: async () => ({ from: iso(NOW - 3600000), to: iso(NOW), stats: [updated, rate] }),
    });
    expect(statCardValue(harness.grid, "Events")).toBe("360");
    expect(statCardValue(harness.grid, "Double")).toBe("720");
    expect(harness.grid.text()).toContain("vs 60");

    await harness.ui.refresh();

    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]).toContain("/stats?range=1h");
    expect(statCardValue(harness.grid, "Events")).toBe("60");
    expect(statCardValue(harness.grid, "Double")).toBe("120");
    expect(harness.grid.text()).toContain("vs 30");
    expect(harness.grid.text()).not.toContain("vs 60");
    expect(harness.sparks.some((points) => points.map((p) => p.value).join(",") === "3,4")).toBe(true);
    expect(harness.sparks.some((points) => points.map((p) => p.value).join(",") === "6,8")).toBe(true);
  });

  it("shows pushed counts at once and neither loses nor doubles an event during a refresh", async () => {
    let answer: (value: unknown) => void = () => {};
    const harness = makeStatsSection({
      stats: [eventsStat({ value: 10, trend: [10, 10] }), doubleStat({ value: 20, trend: [20, 20] })],
      api: () => new Promise((resolve) => { answer = resolve; }),
    });
    const pending = harness.ui.refresh();
    const cutoff = NOW + 1000;
    harness.ui.saw({ name: "job", slot: NOW, total: 1, ok: 0, fail: 0, valueSum: 0, valueCount: 0, last: cutoff + 500 }, "app");
    expect(statCardValue(harness.grid, "Events")).toBe("11");
    expect(statCardValue(harness.grid, "Double")).toBe("22");
    answer({ to: iso(cutoff), stats: [eventsStat({ value: 10, trend: [10, 10] }), doubleStat({ value: 20, trend: [20, 20] })] });
    await pending;
    expect(statCardValue(harness.grid, "Events")).toBe("11");
    expect(statCardValue(harness.grid, "Double")).toBe("22");

    let answerIncluded: (value: unknown) => void = () => {};
    const included = makeStatsSection({
      stats: [eventsStat({ value: 10, trend: [10, 10] }), doubleStat({ value: 20, trend: [20, 20] })],
      api: () => new Promise((resolve) => { answerIncluded = resolve; }),
    });
    const pendingIncluded = included.ui.refresh();
    included.ui.saw({ name: "job", slot: NOW, total: 1, ok: 0, fail: 0, valueSum: 0, valueCount: 0, last: cutoff - 100 }, "app");
    expect(statCardValue(included.grid, "Events")).toBe("11");
    expect(statCardValue(included.grid, "Double")).toBe("22");
    answerIncluded({ to: iso(cutoff), stats: [eventsStat({ value: 11, trend: [10, 11] }), doubleStat({ value: 22, trend: [20, 22] })] });
    await pendingIncluded;
    expect(statCardValue(included.grid, "Events")).toBe("11");
    expect(statCardValue(included.grid, "Double")).toBe("22");
  });

  it("does not poll stats in a hidden tab and fetches again once shown", async () => {
    vi.useFakeTimers();
    try {
      let answered = 0;
      const harness = makeStatsSection({
        stats: [eventsStat({ where: { plan: "pro" }, value: 5 })],
        api: async () => {
          answered++;
          return { from: iso(NOW - 3600000), to: iso(NOW), stats: [eventsStat({ where: { plan: "pro" }, value: 4 })] };
        },
      });
      harness.setHidden(true);
      await harness.ui.refresh();
      expect(answered).toBe(0);
      expect(harness.holds()).toBeGreaterThan(0);
      harness.ui.saw({ name: "job", slot: NOW, total: 1, ok: 0, fail: 0, valueSum: 0, valueCount: 0, last: NOW }, "app");
      await vi.advanceTimersByTimeAsync(30000);
      expect(answered).toBe(0);
      expect(harness.holds()).toBeGreaterThan(1);

      harness.setHidden(false);
      await harness.ui.refresh();
      expect(answered).toBe(1);
      expect(statCardValue(harness.grid, "Events")).toBe("4");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an open formula form when the stats refresh", async () => {
    const harness = makeStatsSection({
      stats: [eventsStat(), doubleStat()],
      api: async () => ({ from: iso(NOW - 3600000), to: iso(NOW), stats: [eventsStat({ value: 12 }), doubleStat({ value: 24 })] }),
    });
    const rateCard = descendants(harness.grid).find((n) => n.tagName === "button" && n.className === "st"
      && n.children.some((c) => c instanceof FakeElement && c.className === "l" && c.textContent === "Double"))!;
    rateCard.dispatch("click");
    expect(harness.form.hidden).toBe(false);
    const formula = descendants(harness.form).find((n) => n.tagName === "textarea") as FakeElement;
    expect(formula.value).toBe("st_events * 2");

    await harness.ui.refresh();

    expect(harness.form.hidden).toBe(false);
    expect(formula.value).toBe("st_events * 2");
    expect(statCardValue(harness.grid, "Events")).toBe("12");
    expect(statCardValue(harness.grid, "Double")).toBe("24");
  });

  const rebindStats = (harness: StatsHarness, stats: Record<string, any>[]) => {
    harness.ui.rebind({
      root: "/v1/buckets/app",
      data: { stats },
      eventNames: () => ["job"],
      current: () => true,
      multi: null,
      readOnly: false,
      gauges: () => [],
      chart: () => {},
      pageViews: () => null,
      active: null,
    });
  };

  it("keeps a new metric stat draft when the section is rebound", () => {
    const harness = makeStatsSection({ stats: [eventsStat()] });
    clickButton(harness.ui.panel, "Add stat");
    expect(harness.form.hidden).toBe(false);
    const label = descendants(harness.form).find((n) => n.tagName === "input")!;
    label.value = "Draft metric";

    rebindStats(harness, [eventsStat({ value: 12 })]);

    expect(harness.ui.formOpen()).toBe(true);
    expect(descendants(harness.ui.panel).find((n) => n.className === "mform")).toBe(harness.form);
    expect(descendants(harness.form).find((n) => n.tagName === "input")).toBe(label);
    expect(label.value).toBe("Draft metric");
    expect(statCardValue(harness.grid, "Events")).toBe("12");
  });

  it("keeps a new formula draft when the section is rebound", () => {
    const harness = makeStatsSection({ stats: [eventsStat()] });
    clickButton(harness.ui.panel, "Add stat");
    const kind = descendants(harness.form).find((n) => n.className === "sel"
      && n.children[0] instanceof FakeElement && n.children[0].text() === "Kind") as FakeElement & { choose: (value: string) => void };
    expect(kind).toBeTruthy();
    kind.choose("formula");
    const formula = descendants(harness.form).find((n) => n.tagName === "textarea")!;
    formula.value = "st_events * 4";

    rebindStats(harness, [eventsStat({ value: 12 })]);

    expect(harness.ui.formOpen()).toBe(true);
    expect(descendants(harness.ui.panel).find((n) => n.className === "mform")).toBe(harness.form);
    expect(descendants(harness.form).find((n) => n.tagName === "textarea")).toBe(formula);
    expect(formula.value).toBe("st_events * 4");
    expect(statCardValue(harness.grid, "Events")).toBe("12");
  });

  it("keeps metric and formula edits when the section is rebound", () => {
    const metricHarness = makeStatsSection({ stats: [eventsStat()] });
    const metricCard = descendants(metricHarness.grid).find((n) => n.tagName === "button" && n.className === "st"
      && n.children.some((c) => c instanceof FakeElement && c.className === "l" && c.textContent === "Events"))!;
    metricCard.click();
    const label = descendants(metricHarness.form).find((n) => n.tagName === "input")!;
    expect(label.value).toBe("Events");
    label.value = "Renamed draft";

    rebindStats(metricHarness, [eventsStat({ value: 12 })]);

    expect(metricHarness.ui.formOpen()).toBe(true);
    expect(descendants(metricHarness.ui.panel).find((n) => n.className === "mform")).toBe(metricHarness.form);
    expect(label.value).toBe("Renamed draft");
    expect(statCardValue(metricHarness.grid, "Events")).toBe("12");

    const formulaHarness = makeStatsSection({ stats: [eventsStat(), doubleStat()] });
    const formulaCard = descendants(formulaHarness.grid).find((n) => n.tagName === "button" && n.className === "st"
      && n.children.some((c) => c instanceof FakeElement && c.className === "l" && c.textContent === "Double"))!;
    formulaCard.click();
    const formula = descendants(formulaHarness.form).find((n) => n.tagName === "textarea")!;
    expect(formula.value).toBe("st_events * 2");
    formula.value = "st_events * 3";

    rebindStats(formulaHarness, [eventsStat({ value: 12 }), doubleStat({ value: 24 })]);

    expect(formulaHarness.ui.formOpen()).toBe(true);
    expect(descendants(formulaHarness.ui.panel).find((n) => n.className === "mform")).toBe(formulaHarness.form);
    expect(formula.value).toBe("st_events * 3");
    expect(statCardValue(formulaHarness.grid, "Events")).toBe("12");
    expect(statCardValue(formulaHarness.grid, "Double")).toBe("24");
  });

  it("does not fetch stats on a slide when no stat cards are shown", async () => {
    const harness = makeStatsSection({ stats: [] });
    await harness.ui.refresh();
    expect(harness.requests).toHaveLength(0);
  });

  it("asks for a stats refresh when the clock or a pushed point slides the window", () => {
    const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
    expect(script).toContain("The stats window moves with the chart: fetch their values, trends and baselines again.");
    expect(script).toContain("if (statsUi) statsUi.refresh();");
    expect(script).toContain("if (slid && statsUi) statsUi.refresh();");
  });

  it("wires automatic overview reloads to preserve editable sections and restore focus", () => {
    const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
    expect(script).toContain("load(mainEl, true, true, true);");
    expect(script).toContain("load(main, true, true, true);");
    expect(script).toContain("load(main, true, false, true);");
    expect(script).toContain("previousSections");
    expect(script).toContain("statsUi.rebind(statsArgs);");
    expect(script).toContain("chartsUi.rebind(chartArgs);");
    expect(script).toContain("focusBefore.focus({ preventScroll: true });");
    expect(script).toContain("focusBefore.setSelectionRange(selection[0], selection[1]);");
    expect(script).toContain("const focus = (name) => { v.event = name === v.event ? \"\" : name; load(main, true, true); };");
    expect(script).toContain("if (mainEl) load(mainEl);");
  });
});

/** Runs the real experiments page against a fake DOM and API; `api` gets every request it makes. */
function makeExperimentsPage(api: (path: string, method?: string, body?: unknown) => Promise<unknown>, hash = "#p/web/experiments"): FakeElement {
  const script = renderDashboard("n").match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
  const start = script.indexOf("function experimentsPage");
  const end = script.indexOf("/* ---------------- Alerts", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const el = (tag: string, attrs: Record<string, unknown> = {}, ...children: FakeChild[]) =>
    Object.assign(fakeEl(tag, attrs, ...children), { onclick: attrs.onclick, onsubmit: attrs.onsubmit, onchange: attrs.onchange, focus: () => {} });
  const sideSheet = (form: FakeElement) => {
    const node = fakeEl("dialog", {}, form);
    return { node, open: (title: string) => { node.attrs.open = title; }, close: () => { delete node.attrs.open; }, isOpen: () => "open" in node.attrs };
  };
  const env: Record<string, unknown> = {
    el,
    api,
    sideSheet,
    shownBuckets: () => ["app"],
    side: { buckets: [{ name: "app" }] },
    location: { hash },
    loadSeq: 0,
    soft: () => null,
    fail: () => false,
    notice: () => {},
    ask: async () => true,
    stamp: String,
  };
  const main = new FakeElement("main");
  new Function(...Object.keys(env), "main", `${script.slice(start, end)}; experimentsPage({}, main);`)(...Object.values(env), main);
  return main;
}

describe("Experiments page", () => {
  const goals = [
    { id: "g_signup", name: "Signup", type: "event", event: "signup", route: null, props: {} },
    { id: "g_buy", name: "Purchase", type: "event", event: "buy", route: null, props: {} },
  ];
  const draft = {
    id: "ex_draft", key: "hero", name: "Hero copy", status: "draft",
    variants: [{ key: "control", weight: 1 }, { key: "bold", weight: 1 }], goals: ["g_signup"],
    startedAt: null, endedAt: null, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const running = {
    ...draft, id: "ex_run", key: "pricing", name: "Pricing layout", status: "running",
    variants: [{ key: "control", weight: 1 }, { key: "green", weight: 1 }], goals: ["g_signup", "g_buy"], startedAt: "2026-12-02T00:00:00.000Z",
  };
  const results = (mismatch: boolean) => ({
    bucket: "app",
    experiment: running,
    units: [{ key: "control", weight: 1, units: 5000 }, { key: "green", weight: 1, units: 5100 }],
    sampleRatio: { pValue: mismatch ? 0.0001 : 0.32, mismatch },
    mde: 0.1,
    goals: [
      {
        goal: "g_signup", name: "Signup", primary: true, requiredUnitsPerVariant: 4000,
        variants: [
          { key: "control", control: true, units: 5000, conversions: 500, rate: 0.1 },
          { key: "green", control: false, units: 5100, conversions: 612, rate: 0.12, difference: 0.02, differenceInterval: [0.008, 0.032], lift: 0.2, liftInterval: [0.08, 0.32], pValue: 0.001, chanceToBeat: 0.9996, expectedLoss: 0.00001 },
        ],
      },
      {
        goal: "g_buy", name: "Purchase", primary: false, requiredUnitsPerVariant: 90000, hasValue: true,
        variants: [
          { key: "control", control: true, units: 5000, conversions: 50, rate: 0.01, value: { total: 2500, perUnit: 0.5 } },
          {
            key: "green", control: false, units: 5100, conversions: 52, rate: 0.0102, value: { total: 3060, perUnit: 0.6 },
            difference: 0.0002, differenceInterval: [-0.0037, 0.0041], lift: 0.02, liftInterval: [-0.37, 0.41], pValue: 0.92, chanceToBeat: 0.554, expectedLoss: 0.0012,
            valueComparison: { difference: 0.1, differenceInterval: [-0.1, 0.3], lift: 0.2, liftInterval: [-0.2, 0.6], pValue: 0.31 },
          },
        ],
      },
    ],
  });
  type Handlers = { onclick: () => Promise<void>; onsubmit: (e: unknown) => Promise<void>; onchange: () => void };
  const button = (main: FakeElement, text: string) => descendants(main).filter((n) => n.tagName === "button" && n.text() === text).at(-1) as unknown as Handlers | undefined;

  it("lists experiments, picks the one in the hash and shows its results against the control", async () => {
    const calls: string[] = [];
    const main = makeExperimentsPage(async (path, method) => {
      calls.push(`${method ?? "GET"} ${path}`);
      if (path.endsWith("/web/experiments")) return { experiments: [draft, running] };
      if (path.endsWith("/web/goals")) return { goals };
      if (path.includes("/results")) return results(false);
      throw new Error("unexpected " + path);
    }, "#p/web/experiments?x=ex_run");
    await flushPromises();
    const text = main.text();
    expect(text).toContain("Hero copy");
    expect(text).toContain("Pricing layout");
    expect(calls).toContain("GET /v1/buckets/app/web/experiments/ex_run/results?mde=0.1");
    expect(calls.some((c) => c.includes("ex_draft/results"))).toBe(false);
    expect(text).toContain("green");
    expect(text).toContain("+20.0%");
    expect(text).toContain("better");
    // The secondary goal has reached neither significance nor its sample.
    expect(text).toContain("keep collecting");
    expect(text).toContain("5,000 of 4,000 units per variant");
    expect(text).toContain("sample reached");
    // Bayesian chance to beat and risk per goal; value per unit only for the goal whose events carry values.
    expect(text).toContain("> 99.9%");
    expect(text).toContain("<0.01%");
    expect(text).toContain("55.4%");
    expect(text).toContain("0.12%");
    expect(text).toContain("Per unit");
    expect(text.match(/Per unit/g)).toHaveLength(1);
    expect(text).toContain("0.60");
    expect(text).toContain("0.310");
    expect(text).not.toContain("Sample ratio mismatch");
    expect(button(main, "Stop")).toBeDefined();
    expect(button(main, "Start")).toBeUndefined();
  });

  it("warns about a sample ratio mismatch", async () => {
    const main = makeExperimentsPage(async (path) => {
      if (path.endsWith("/web/experiments")) return { experiments: [running] };
      if (path.endsWith("/web/goals")) return { goals };
      return results(true);
    });
    await flushPromises();
    expect(main.text()).toContain("Sample ratio mismatch");
  });

  it("shows a draft's code and starts it", async () => {
    const sent: unknown[] = [];
    let list: Record<string, unknown>[] = [draft];
    const main = makeExperimentsPage(async (path, method, body) => {
      if (method === "PATCH") {
        sent.push(body);
        list = [{ ...draft, status: "running", startedAt: "2026-12-03T00:00:00.000Z" }];
        return { experiment: list[0] };
      }
      if (path.endsWith("/web/experiments")) return { experiments: list };
      if (path.endsWith("/web/goals")) return { goals };
      if (path.includes("/results")) return { ...results(false), units: [], goals: [] };
      throw new Error("unexpected " + path);
    });
    await flushPromises();
    expect(main.text()).toContain("Nothing is counted while this is a draft");
    expect(main.text()).toContain('counter.experiment("hero", ["control","bold"], { distinctId: user.id })');
    await button(main, "Start")!.onclick();
    await flushPromises();
    expect(sent).toEqual([{ status: "running" }]);
    expect(button(main, "Stop")).toBeDefined();
  });

  it("creates an experiment from the form with weights and goals", async () => {
    const posted: unknown[] = [];
    const main = makeExperimentsPage(async (path, method, body) => {
      if (method === "POST") {
        posted.push(body);
        return { experiment: { ...draft, id: "ex_new" } };
      }
      if (path.endsWith("/web/experiments")) return { experiments: [] };
      if (path.endsWith("/web/goals")) return { goals };
      throw new Error("unexpected " + path);
    });
    await flushPromises();
    expect(main.text()).toContain("No experiments in app yet");
    await button(main, "New experiment")!.onclick();
    const inputs = descendants(main).filter((n) => n.tagName === "input");
    const [name, key, variants] = inputs;
    name!.value = "Checkout";
    key!.value = "checkout";
    variants!.value = "control, fast:3";
    const buy = inputs.find((n) => n.attrs.value === "g_buy")! as unknown as { checked: boolean };
    buy.checked = true;
    const form = descendants(main).find((n) => n.tagName === "form")! as unknown as Handlers;
    await form.onsubmit({ preventDefault() {} });
    expect(posted).toEqual([{ name: "Checkout", goals: ["g_signup", "g_buy"], key: "checkout", variants: ["control", { key: "fast", weight: 3 }] }]);
  });

  it("asks for goals first when the bucket has none", async () => {
    const main = makeExperimentsPage(async (path) => {
      if (path.endsWith("/web/experiments")) return { experiments: [] };
      if (path.endsWith("/web/goals")) return { goals: [] };
      throw new Error("unexpected " + path);
    });
    await flushPromises();
    await button(main, "New experiment")!.onclick();
    expect(main.text()).toContain("This bucket has no conversion goals yet");
  });
});

it("turns off scroll anchoring, which moves the page when a live redraw replaces what is on screen", () => {
  expect(renderDashboard("n")).toContain("html{overflow-anchor:none}");
});

it("lets the top bar and the retention page shrink to a phone's width instead of widening the page", () => {
  const html = renderDashboard("n");
  expect(html).toMatch(/@media \(max-width:900px\)\{[^\n]*#bar\{flex-basis:100%;min-width:0;/);
  expect(html).toContain("@media (max-width:900px){.rt{grid-template-columns:minmax(0,1fr)}");
});

describe("holding the events list under the mouse", () => {
  type Handler = (e: Record<string, unknown>) => void;
  function makeHold() {
    const script = dashboardInlineScript();
    const start = script.indexOf("let overList = false;");
    const end = script.indexOf("// A hidden tab fetches nothing.", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const handlers = new Map<string, Handler>();
    const document = { hidden: false, addEventListener: (type: string, fn: Handler) => handlers.set(type, fn) };
    const hold = new Function(
      "document",
      `let ctxClose = null; ${script.slice(start, end)}; return { listHeld, whenListFree, settleList, menu: (open) => { ctxClose = open ? () => {} : null; if (!open) settleList(); } };`,
    )(document) as { listHeld: () => boolean; whenListFree: (fn: () => void) => void; menu: (open: boolean) => void };
    const move = (inside: boolean, pointerType = "mouse") => handlers.get("pointermove")!({ pointerType, target: { closest: (s: string) => (inside && s === ".evlist" ? {} : null) } });
    return { ...hold, move, handlers, document };
  }

  it("runs only the last waiting redraw, after the mouse leaves", () => {
    vi.useFakeTimers();
    try {
      const h = makeHold();
      const first = vi.fn(), last = vi.fn();
      h.move(true);
      expect(h.listHeld()).toBe(true);
      h.whenListFree(first);
      h.whenListFree(last);
      vi.advanceTimersByTime(60_000);
      expect(last).not.toHaveBeenCalled();
      h.move(false);
      vi.advanceTimersByTime(200);
      expect(first).not.toHaveBeenCalled();
      expect(last).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("stays held while the right-click menu is open, and when closing it uncovers the list", () => {
    vi.useFakeTimers();
    try {
      const h = makeHold();
      const redraw = vi.fn();
      h.move(true);
      h.whenListFree(redraw);
      h.menu(true);
      h.move(false);
      vi.advanceTimersByTime(5000);
      expect(redraw).not.toHaveBeenCalled();
      h.menu(false);
      h.move(true);
      vi.advanceTimersByTime(5000);
      expect(redraw).not.toHaveBeenCalled();
      h.handlers.get("pointerout")!({ relatedTarget: null });
      vi.advanceTimersByTime(200);
      expect(redraw).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("does not hold for touch or in a hidden tab", () => {
    const h = makeHold();
    h.move(true, "touch");
    expect(h.listHeld()).toBe(false);
    h.move(true);
    h.document.hidden = true;
    h.handlers.get("visibilitychange")!({});
    expect(h.listHeld()).toBe(false);
  });
});
