import { describe, expect, it } from "vitest";
import {
  aggregateGoalReport,
  goalEventMatches,
  goalPropsMatch,
  goalReportAggregator,
  mergeGoalReportParts,
  parseGoalCreate,
  parseGoalPatch,
  parseGoalReportQuery,
  goalReportFields,
  sortGoalReportRows,
  type ConversionGoal,
  type GoalReportRow,
} from "../src/goals";
import type { GoalReportQuery } from "../src/goals";
import { HOUR } from "../src/store";
import type { StoredVisitSession } from "../src/sessions";
import type { WebReportEventRow } from "../src/report";
import type { NormalizedEvent } from "../src/validate";
import type { WebContext } from "../src/web";
import { memoryStore } from "./memory-store";

const T0 = Date.UTC(2026, 2, 8, 0, 0, 0);
const MIN = 60_000;

function web(path: string, extra: Partial<WebContext> = {}): WebContext {
  return {
    host: "shop.example",
    path,
    route: path,
    referrerHost: null,
    source: "newsletter",
    channel: "email",
    utmSource: "newsletter",
    utmMedium: "email",
    utmCampaign: "launch",
    utmContent: null,
    utmTerm: null,
    language: "en",
    viewport: "md",
    browser: "Chrome",
    os: "macOS",
    device: "desktop",
    bot: false,
    country: "US",
    region: "CA",
    ...extra,
  };
}

function ev(name: string, ts: number, extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return { name, ts, ok: null, reason: null, value: null, distinctId: null, props: null, ...extra };
}

function row(id: number, ts: number, visitor: string, extra: Partial<WebReportEventRow> = {}): WebReportEventRow {
  return { id, ts, name: "signup", distinctId: null, visitor, props: null, web: null, ...extra };
}

function session(visitorKey: string, id: number, startTs: number, eventIds: number[], extra: Partial<StoredVisitSession> = {}): StoredVisitSession {
  return {
    visitorKey,
    id,
    startTs,
    lastTs: startTs,
    endTs: startTs + 30 * MIN,
    pageviews: 1,
    interactions: 0,
    entryPath: "/offer",
    exitPath: "/offer",
    source: "newsletter",
    channel: "email",
    referrerHost: null,
    utmSource: "newsletter",
    utmMedium: "email",
    utmCampaign: "launch",
    utmContent: null,
    utmTerm: null,
    eventIds,
    ...extra,
  };
}

function goal(extra: Partial<ConversionGoal> = {}): ConversionGoal {
  return {
    id: "gl_test",
    name: "Signup",
    kind: "event",
    eventName: "signup",
    route: null,
    props: {},
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T0).toISOString(),
    ...extra,
  };
}

function query(input: Record<string, string> = {}, now = T0 + 2 * HOUR): GoalReportQuery {
  const parsed = parseGoalReportQuery(
    new URLSearchParams({
      from: new Date(T0 - MIN).toISOString(),
      to: new Date(T0 + HOUR).toISOString(),
      interval: "1h",
      ...input,
    }),
    now,
  );
  if (typeof parsed === "string") throw new Error(parsed);
  return parsed;
}

describe("conversion goal definitions", () => {
  it("validates event and route matchers with bounded exact property filters", () => {
    expect(parseGoalCreate({ name: "Signed up", event: "signup", props: { plan: "free", trial: true } })).toMatchObject({
      kind: "event",
      eventName: "signup",
      props: { plan: "free", trial: true },
    });
    expect(parseGoalCreate({ name: "Pricing", route: "/pricing/:plan" })).toMatchObject({ kind: "route", route: "/pricing/:plan" });
    expect(parseGoalCreate({ name: "Bad", event: "$pv" })).toBe("event must be an ordinary event name, not $pv or $exp");
    expect(parseGoalCreate({ name: "Bad", event: "signup", route: "/x" })).toBe("pass exactly one of event or route");
    expect(parseGoalCreate({ name: "Bad", event: "signup", props: { nested: {} } })).toBe("props.nested must be a string, number, boolean or null");
    const proto = parseGoalCreate({ name: "Proto", event: "signup", props: JSON.parse('{"__proto__":"safe"}') });
    expect(typeof proto).not.toBe("string");
    if (typeof proto !== "string") {
      expect(Object.prototype.hasOwnProperty.call(proto.props, "__proto__")).toBe(true);
      expect((proto.props as Record<string, unknown>).__proto__).toBe("safe");
    }
    const routeFields = goalReportFields(goal({ kind: "route", eventName: null, route: "/checkout/complete" }), { dimensions: [], filters: [] });
    expect(routeFields.conversionWeb).toEqual(expect.arrayContaining(["route", "path"]));
    expect(parseGoalPatch({})).toBe("A goal update must change name, event, route or props");
    expect(query().metrics).toEqual([
      "conversions",
      "converted_visitors",
      "converted_visits",
      "visit_conversion_rate",
      "orphaned_conversions",
      "cross_boundary_conversions",
      "unfinalized_visit_conversions",
    ]);
    expect(query({ metrics: "conversions,visit_conversion_rate" }).metrics).toEqual(["conversions", "visit_conversion_rate"]);
    expect(parseGoalReportQuery(new URLSearchParams("metrics=pageviews"), T0)).toContain("Unknown conversion metric");
    expect(parseGoalReportQuery(new URLSearchParams("source=archive"), T0)).toContain("conversion reports do not read archive");
    expect(typeof parseGoalReportQuery(new URLSearchParams("source=raw"), T0)).not.toBe("string");

  });

  it("matches exact properties and treats null as missing", () => {
    expect(goalPropsMatch({ plan: "free" }, { plan: "free" })).toBe(true);
    expect(goalPropsMatch({ plan: "pro" }, { plan: "free" })).toBe(false);
    expect(goalPropsMatch({}, { missing: null })).toBe(true);
    expect(goalPropsMatch({ missing: null }, { missing: null })).toBe(true);
  });
});

describe("conversion report aggregation", () => {
  function acceptance() {
    const a = session("visitor-a", 1, T0, [1], { interactions: 2, lastTs: T0 + 10 * MIN, endTs: T0 + 40 * MIN });
    const b = session("visitor-b", 1, T0 + 20 * MIN, [4], { source: "newsletter" });
    const conversionA1 = row(2, T0 + 5 * MIN, "visitor-a", { web: web("/offer"), type: "counter", expectedIntervalMs: null });
    const conversionA2 = row(3, T0 + 10 * MIN, "visitor-a", { web: web("/offer"), type: "counter", expectedIntervalMs: null });
    const pageA = row(1, T0, "visitor-a", { web: web("/offer") });
    const pageB = row(4, T0 + 20 * MIN, "visitor-b", { web: web("/offer", { device: "mobile" }) });
    const links = new Map([
      [2, a],
      [3, a],
    ]);
    return {
      a,
      b,
      events: [conversionA1, conversionA2],
      firstPages: [pageA, pageB],
      sessions: [a, b],
      links,
    };
  }

  it("meets the acceptance fixture: two conversion events, one converted visit, 50% visit conversion", () => {
    const fixture = acceptance();
    const part = aggregateGoalReport(goal(), fixture.events, fixture.firstPages, fixture.sessions, fixture.links, query());
    expect(part.summary).toMatchObject({
      conversions: 2,
      converted_visitors: 1,
      converted_visits: 1,
      visits: 2,
      visit_conversion_rate: 0.5,
      visit_conversion_rate_numerator: 1,
      visit_conversion_rate_denominator: 2,
      orphaned_conversions: 0,
      cross_boundary_conversions: 0,
      unfinalized_visit_conversions: 0,
    });
  });

  it("breaks down and filters by visit acquisition, entry page and device without requiring them in by", () => {
    const fixture = acceptance();
    const q = query({ by: "source,device", filters: JSON.stringify({ source: "newsletter", entry_path: "/offer" }) });
    const part = aggregateGoalReport(goal(), fixture.events, fixture.firstPages, fixture.sessions, fixture.links, q);
    expect(part.summary.visit_conversion_rate).toBe(0.5);
    expect(part.rows).toHaveLength(2);
    expect(part.rows.find((row) => row.dimensions.device === "desktop")).toMatchObject({ conversions: 2, converted_visits: 1, visits: 1, visit_conversion_rate: 1 });
    expect(part.rows.find((row) => row.dimensions.device === "mobile")).toMatchObject({ conversions: 0, converted_visits: 0, visits: 1, visit_conversion_rate: 0 });
  });

  it("gives the same report from pages of rows as from all of them", () => {
    const fixture = acceptance();
    const q = query({ by: "device" });
    const paged = goalReportAggregator(goal(), q);
    for (const visit of fixture.sessions) paged.addVisits([visit]);
    for (const page of [...fixture.firstPages].reverse()) paged.addFirstPages([page]);
    for (const event of fixture.events) paged.addConversions([event], fixture.links);
    expect(paged.finish()).toEqual(aggregateGoalReport(goal(), fixture.events, fixture.firstPages, fixture.sessions, fixture.links, q));
  });

  it("adds the days of a longer range, counting a distinctId once in each", () => {
    const DAY = 24 * HOUR;
    const q = query({ from: new Date(T0).toISOString(), to: new Date(T0 + 2 * DAY).toISOString(), interval: "1d", by: "source" }, T0 + 3 * DAY);
    const visits = [session("visitor-a", 1, T0, [1]), session("visitor-a", 1, T0 + DAY, [3]), session("visitor-b", 1, T0 + DAY, [5], { source: "Google" })];
    visits[1]!.visitorKey = "visitor-a2";
    const events = [
      row(2, T0 + MIN, "visitor-a", { distinctId: "user-1" }),
      row(4, T0 + DAY + MIN, "visitor-a2", { distinctId: "user-1" }),
      row(6, T0 + DAY + 2 * MIN, "visitor-a2", { distinctId: "user-1" }),
    ];
    const links = new Map([[2, visits[0]!], [4, visits[1]!], [6, visits[1]!]]);
    const whole = aggregateGoalReport(goal(), events, [], visits, links, q);
    expect(whole.summary).toMatchObject({ conversions: 3, converted_visitors: 2, converted_visits: 2, visits: 3 });

    const merged = mergeGoalReportParts([
      aggregateGoalReport(goal(), events.slice(0, 1), [], visits.slice(0, 1), links, q),
      aggregateGoalReport(goal(), events.slice(1), [], visits.slice(1), links, q),
    ]);
    expect(merged).toEqual(whole);
    expect(merged.rows.map((r) => [r.dimensions.source, r.conversions, r.visits, r.visit_conversion_rate])).toEqual([["newsletter", 3, 2, 1], ["Google", 0, 1, 0]]);
  });

  it("puts a converted visit in the group and filter its denominator visit uses", () => {
    // The first page carries no country, the conversion event does.
    const visit = session("visitor-a", 1, T0, [1], { interactions: 1, lastTs: T0 + MIN, endTs: T0 + 31 * MIN });
    const firstPage = row(1, T0, "visitor-a", { name: "$pv", web: web("/offer", { country: null }) });
    const conversion = row(2, T0 + MIN, "visitor-a", { web: web("/offer", { country: "US" }) });
    const links = new Map([[2, visit]]);
    const report = (input: Record<string, string>) => aggregateGoalReport(goal(), [conversion], [firstPage], [visit], links, query(input));

    const grouped = report({ by: "country" });
    expect(grouped.rows).toHaveLength(1);
    expect(grouped.rows[0]).toMatchObject({ dimensions: { country: "Unknown" }, conversions: 1, converted_visits: 1, visits: 1, visit_conversion_rate: 1 });
    expect(report({ filters: JSON.stringify({ country: "US" }) }).summary).toMatchObject({ conversions: 0, converted_visits: 0, visits: 0, visit_conversion_rate: null });

    // Without a visit in the window there is no denominator to agree with, so the event's own context is used.
    const orphan = aggregateGoalReport(goal(), [conversion], [], [], new Map(), query({ by: "country" }));
    expect(orphan.rows[0]).toMatchObject({ dimensions: { country: "US" }, conversions: 1, orphaned_conversions: 1, visits: 0 });
  });

  it("attributes a converted visit to its visit-start point while conversion events keep event time", () => {
    const visit = session("visitor-a", 1, T0, [1], { interactions: 1, lastTs: T0 + 20 * MIN, endTs: T0 + 50 * MIN });
    const conversion = row(2, T0 + 20 * MIN, "visitor-a");
    const q = query({ from: new Date(T0).toISOString(), to: new Date(T0 + HOUR).toISOString(), interval: "15m" }, T0 + HOUR);
    const part = aggregateGoalReport(goal(), [conversion], [], [visit], new Map([[2, visit]]), q);
    expect(part.points).toHaveLength(4);
    expect(part.points.map((point) => [point.conversions, point.converted_visits, point.visits])).toEqual([
      [0, 1, 1],
      [1, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ]);
    expect(part.summary).toMatchObject({ conversions: 1, converted_visits: 1, visits: 1, visit_conversion_rate: 1 });
  });

  it("distinguishes orphan, cross-boundary and unfinalized conversion events", () => {
    const inWindow = session("visitor-a", 1, T0, [1], { endTs: T0 + 30 * MIN });
    const before = session("visitor-a", 2, T0 - 2 * HOUR, [], { endTs: T0 + 10 * MIN });
    const open = session("visitor-b", 1, T0 + 20 * MIN, [4], { endTs: T0 + 3 * HOUR });
    const events = [
      row(2, T0 + 5 * MIN, "visitor-a"),
      row(3, T0 + 6 * MIN, "visitor-a"),
      row(4, T0 + 7 * MIN, "visitor-b"),
      row(5, T0 + 8 * MIN, "visitor-c"),
    ];
    const links = new Map([
      [2, inWindow],
      [3, before],
      [4, open],
    ]);
    const now = T0 + HOUR;
    const part = aggregateGoalReport(goal(), events, [], [inWindow, open], links, query({}, now));
    expect(part.summary).toMatchObject({
      conversions: 4,
      converted_visitors: 3,
      converted_visits: 1,
      visits: 1,
      visit_conversion_rate: 1,
      orphaned_conversions: 1,
      cross_boundary_conversions: 1,
      unfinalized_visit_conversions: 1,
    });
  });

  it("matches route goals against canonical routes with goal property filters", () => {
    const g = goal({ kind: "route", eventName: null, route: "/pricing/:plan", props: { plan: "pro" } });
    const matching = row(1, T0, "visitor-a", { name: "$pv", web: web("/pricing/acme", { route: "/pricing/:plan" }), props: { plan: "pro" } });
    const wrongPlan = row(2, T0 + MIN, "visitor-a", { name: "$pv", web: web("/pricing/acme", { route: "/pricing/:plan" }), props: { plan: "free" } });
    expect(goalEventMatches(g, matching)).toBe(true);
    expect(goalEventMatches(g, wrongPlan)).toBe(false);
  });

  it("does not count gauges, timings, monitored streams or ambient events as conversion events", () => {
    const g = goal();
    expect(goalEventMatches(g, row(1, T0, "v", { type: "gauge" }))).toBe(false);
    expect(goalEventMatches(g, row(1, T0, "v", { type: "timing" }))).toBe(false);
    expect(goalEventMatches(g, row(1, T0, "v", { type: "counter", expectedIntervalMs: 60_000 }))).toBe(false);
    expect(goalEventMatches(g, row(1, T0, "v", { type: "counter", expectedIntervalMs: null }))).toBe(true);
    expect(goalEventMatches(g, row(1, T0, "v", { name: "other", type: "counter" }))).toBe(false);
    const ambient = goal({ eventName: "heartbeat_ping" });
    expect(goalEventMatches(ambient, row(1, T0, "v", { name: "heartbeat_ping", type: "counter", expectedIntervalMs: null }))).toBe(false);
  });

  it("orders breakdown rows by the requested metric order", () => {
    const counts = (conversions: number, rate: number): GoalReportRow => ({
      key: String(conversions),
      values: ["newsletter"],
      dimensions: { source: "newsletter" },
      conversions,
      converted_visitors: conversions,
      converted_visits: conversions,
      visits: 10,
      visit_conversion_rate: rate,
      visit_conversion_rate_numerator: conversions,
      visit_conversion_rate_denominator: 10,
      orphaned_conversions: 0,
      cross_boundary_conversions: 0,
      unfinalized_visit_conversions: 0,
    });
    const many = { ...counts(10, 0.1), key: "many" };
    const efficient = { ...counts(1, 0.9), key: "efficient" };
    const q = query({ metrics: "visit_conversion_rate", by: "source" });
    expect(sortGoalReportRows([many, efficient], q)[0]).toBe(efficient);
    expect(sortGoalReportRows([efficient, many], query({ metrics: "conversions", by: "source" }))[0]).toBe(many);
  });
});

describe("stored conversion goals and links", () => {
  it("stores goals and finds conversion links through session derivation", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    const input = parseGoalCreate({ name: "Signup", event: "signup", props: { plan: "free" } });
    if (typeof input === "string") throw new Error(input);
    const created = store.createGoal("gl_one", input, T0);
    expect(created).toMatchObject({ id: "gl_one", name: "Signup", eventName: "signup" });
    expect(store.createGoal("gl_two", input, T0)).toBe("exists");

    store.insert(
      [
        ev("$pv", T0, { web: web("/offer") }),
        ev("signup", T0 + MIN, { web: web("/offer"), props: { plan: "free" } }),
      ],
      T0 + 2 * MIN,
      true,
      ["visitor-a", "visitor-a"],
    );
    const scan = store.webReportEvents({
      from: T0 - 1,
      to: T0 + HOUR,
      limit: 10,
      maxBytes: 1024 * 1024,
      fields: { web: ["route", "device"], props: ["plan"], visitors: true, eventMeta: true },
      name: "signup",
    });
    expect(scan.events).toHaveLength(1);
    expect(scan.events[0]).toMatchObject({ name: "signup", props: { plan: "free" }, web: { route: "/offer", device: "desktop" }, type: "counter", expectedIntervalMs: null });
    const links = store.conversionLinks(scan.events.map((event) => event.id), 1024 * 1024);
    expect(links.truncated).toBe(false);
    expect(links.links).toHaveLength(1);
    expect(links.links[0]!.session).toMatchObject({ entryPath: "/offer", source: "newsletter", interactions: 1 });
  });

  it("chunks conversion-link lookups within the SQL binding limit", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    const events = [ev("$pv", T0, { web: web("/offer") })];
    for (let i = 0; i < 101; i++) events.push(ev("signup", T0 + i + 1, { web: web("/offer") }));
    store.insert(events, T0 + 2 * MIN, true, events.map(() => "visitor-a"));
    const scan = store.webReportEvents({
      from: T0 - 1,
      to: T0 + HOUR,
      limit: 200,
      maxBytes: 1024 * 1024,
      fields: { web: [], props: [], visitors: true, eventMeta: true },
      name: "signup",
    });
    expect(scan.events).toHaveLength(101);
    const links = store.conversionLinks(scan.events.map((event) => event.id), 1024 * 1024);
    expect(links.truncated).toBe(false);
    expect(links.links).toHaveLength(101);
  });
});
