import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { HOUR, Store, type SqlLike } from "../src/store";
import { aggregateWebReportEvents, mergeWebReportParts, parseWebReportQuery, type WebReportEventRow, type WebReportQuery } from "../src/report";
import { qualifyingInteraction, reconstructVisits, VISIT_REBUILD_MAX_EVENTS, VISIT_TIMEOUT_MS, type StoredVisitSession, type VisitCursor, type VisitEventRow } from "../src/sessions";
import type { NormalizedEvent } from "../src/validate";
import type { WebContext } from "../src/web";
import { memorySql, memoryStore, memoryTransaction } from "./memory-store";

const T0 = Date.UTC(2026, 2, 8, 0, 0, 0);
const MIN = 60_000;

function web(path: string, extra: Partial<WebContext> = {}): WebContext {
  return {
    host: "shop.example",
    path,
    route: path,
    referrerHost: null,
    source: "direct",
    channel: "direct",
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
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

function row(id: number, ts: number, name = "$pv", extra: Partial<VisitEventRow> = {}): VisitEventRow {
  return { id, ts, name, props: null, web: name === "$pv" ? web("/offer") : null, ...extra };
}

function ev(name: string, ts: number, extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return { name, ts, ok: null, reason: null, value: null, distinctId: null, props: null, ...extra };
}

function reportQuery(input: Record<string, string>, now = T0 + 2 * HOUR): WebReportQuery {
  const parsed = parseWebReportQuery(new URLSearchParams(input), now);
  if (typeof parsed === "string") throw new Error(parsed);
  return parsed;
}

describe("visit reconstruction", () => {
  it("keeps a 29:59 gap in one visit and starts a new visit at exactly 30:00", () => {
    const close = reconstructVisits([row(1, T0), row(2, T0 + VISIT_TIMEOUT_MS - 1000)]);
    expect(close).toHaveLength(1);
    expect(close[0]).toMatchObject({ pageviews: 2, entryPath: "/offer", exitPath: "/offer" });

    const exact = reconstructVisits([row(1, T0), row(2, T0 + VISIT_TIMEOUT_MS)]);
    expect(exact).toHaveLength(2);
    expect(exact.map((visit) => visit.pageviews)).toEqual([1, 1]);
  });

  it("sorts late rows by event time, so receipt order does not change the gap", () => {
    const visits = reconstructVisits([
      row(3, T0 + VISIT_TIMEOUT_MS + 10_000),
      row(1, T0),
      row(2, T0 + 20 * MIN),
    ]);
    expect(visits).toHaveLength(1);
    expect(visits[0]!.eventIds).toEqual([1, 2, 3]);
  });

  it("uses qualifying interactions for duration and bounce evidence, but never ambient pings", () => {
    expect(qualifyingInteraction(row(1, T0, "signup"))).toBe(true);
    expect(qualifyingInteraction(row(1, T0, "background_ping"))).toBe(false);
    expect(qualifyingInteraction(row(1, T0, "visibility_update"))).toBe(false);
    expect(qualifyingInteraction(row(1, T0, "timer"))).toBe(false);
    expect(qualifyingInteraction(row(1, T0, "heartbeat"))).toBe(false);
    expect(qualifyingInteraction(row(1, T0, "stock", { type: "gauge" }))).toBe(false);
    expect(qualifyingInteraction(row(1, T0, "latency", { type: "timing" }))).toBe(false);
    expect(qualifyingInteraction(row(1, T0, "jobs", { expectedIntervalMs: 60_000 }))).toBe(false);

    const visits = reconstructVisits([
      row(1, T0),
      row(2, T0 + 20 * MIN, "signup"),
      row(3, T0 + 20 * MIN + 29 * MIN, "$pv"),
    ]);
    expect(visits).toHaveLength(1);
    expect(visits[0]).toMatchObject({ interactions: 1, lastTs: T0 + 49 * MIN, pageviews: 2 });
  });

  it("does not let an interaction start a visit, and attributes overlapping tabs to recent activity", () => {
    const orphaned = reconstructVisits([row(1, T0, "signup")]);
    expect(orphaned).toHaveLength(0);

    const visits = reconstructVisits([
      row(1, T0, "$pv", { web: web("/a", { host: "a.example" }) }),
      row(2, T0 + 10 * MIN, "$pv", { web: web("/b", { host: "b.example" }) }),
      row(3, T0 + 20 * MIN, "signup"),
    ]);
    expect(visits).toHaveLength(2);
    expect(visits.find((visit) => visit.entryPath === "/b")).toMatchObject({ interactions: 1, lastTs: T0 + 20 * MIN });
    expect(visits.find((visit) => visit.entryPath === "/a")).toMatchObject({ interactions: 0, lastTs: T0 });
  });
});

describe("stored visit derivation and report metrics", () => {
  function seedAcceptance() {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    const events = [
      ev("$pv", T0, { web: web("/offer", { source: "newsletter", channel: "email", referrerHost: "news.example", utmSource: "newsletter", utmMedium: "email", utmCampaign: "launch" }) }),
      ev("$pv", T0 + MIN, { web: web("/buy", { source: "direct", channel: "direct" }) }),
      ev("$pv", T0 + 30_000, { web: web("/offer", { source: "direct", channel: "direct" }) }),
    ];
    store.insert(events, T0 + 2 * MIN, true, ["visitor-a", "visitor-a", "visitor-b"]);
    return store;
  }

  function acceptanceReport(store: ReturnType<typeof memoryStore>, metrics = "pageviews,visitors,visits,views_per_visit,visit_duration,bounce_rate") {
    const q = reportQuery({
      from: new Date(T0 - MIN).toISOString(),
      to: new Date(T0 + HOUR).toISOString(),
      interval: "1h",
      metrics,
    });
    const scan = store.webReportEvents({
      from: q.from,
      to: q.to,
      limit: 100,
      maxBytes: 1024 * 1024,
      fields: { web: ["host", "path", "source", "channel", "referrerHost", "utmSource", "utmMedium", "utmCampaign"], props: [], visitors: true },
    });
    const visits = store.webReportVisits({ from: q.from, to: q.to, asOf: q.asOf, limit: 100, maxBytes: 1024 * 1024 });
    return { q, part: aggregateWebReportEvents(scan.events, q, visits.sessions), stored: visits.sessions };
  }

  it("uses the visitor/time index for the evidence query the store really runs", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    let evidenceQuery: string | undefined;
    const store = new Store(
      {
        exec: (query: string, ...bindings: unknown[]) => {
          if (query.includes("WHERE events.visitor = ?")) evidenceQuery = query;
          return sql.exec(query, ...bindings);
        },
      } as SqlLike,
      memoryTransaction(db),
    );
    store.initialize("hash", T0 - HOUR);
    const other = db.prepare(`INSERT INTO events (id, ts, received_at, name, visitor, increment) VALUES (?, ?, ?, '$pv', ?, 1)`);
    for (let i = 0; i < 1000; i++) other.run(i + 1, T0 + i, T0 + i, `other-${i % 100}`);
    db.prepare(`UPDATE meta SET v = ? WHERE k = 'events_next_id'`).run("1001");
    store.insert([ev("$pv", T0, { web: web("/offer") })], T0, true, ["visitor"]);
    if (!evidenceQuery) throw new Error("visit evidence query was not run");

    const planDetails = () =>
      (db.prepare(`EXPLAIN QUERY PLAN ${evidenceQuery}`).all("visitor", T0, T0 + 24 * HOUR, "$pv", VISIT_REBUILD_MAX_EVENTS + 1) as { detail: string }[])
        .map((row) => row.detail)
        .join("\n");
    const expectVisitorIndex = () => {
      const details = planDetails();
      expect(details).toMatch(/SEARCH events USING INDEX events_visitor_ts \(visitor=\? AND ts>\? AND ts<\?\)/);
      expect(details).not.toMatch(/SEARCH events USING INDEX events_ts/);
    };
    expectVisitorIndex();
    db.exec(`ANALYZE`);
    expectVisitorIndex();
  });

  it("adds the visitor index to an existing bucket without losing raw events or visits", () => {
    const db = new DatabaseSync(":memory:");
    const transaction = memoryTransaction(db);
    const first = new Store(memorySql(db), transaction);
    first.initialize("hash", T0 - HOUR);
    first.insert(
      [ev("$pv", T0, { web: web("/offer") }), ev("$pv", T0 + MIN, { web: web("/buy") })],
      T0 + MIN,
      true,
      ["visitor", "visitor"],
    );
    const read = (store: Store) => ({
      events: store.webReportEvents({ from: T0 - 1, to: T0 + HOUR, limit: 10, maxBytes: 1024 * 1024, fields: { web: ["path"], props: [], visitors: true } }).events,
      visits: store.webReportVisits({ from: T0 - 1, to: T0 + HOUR, asOf: T0 + 2 * HOUR, limit: 10, maxBytes: 1024 * 1024 }).sessions,
    });
    const before = read(first);

    db.exec(`DROP INDEX events_visitor_ts`);
    const upgraded = new Store(memorySql(db), transaction);
    expect(upgraded.isReady()).toBe(true);

    const index = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'events_visitor_ts'`).get() as { sql: string } | undefined;
    expect(index?.sql).toContain("WHERE visitor IS NOT NULL");
    expect(read(upgraded)).toEqual(before);
  });

  it("stops reading session evidence at the byte cap", () => {
    const store = seedAcceptance();
    const q = { from: T0 - 1, to: T0 + HOUR, asOf: T0 + 2 * HOUR, maxBytes: 1024 * 1024 };
    const full = store.webReportVisits({ ...q, limit: 100 });
    expect(full.truncated).toBe(false);
    expect(full.sessions.flatMap((session) => session.eventIds)).toHaveLength(3);
    expect(store.webReportVisits({ ...q, limit: 100, maxBytes: full.bytes }).truncated).toBe(false);
    const tight = store.webReportVisits({ ...q, limit: 100, maxBytes: full.bytes - 1 });
    expect(tight.truncated).toBe(true);
    expect(tight.sessions.flatMap((session) => session.eventIds)).toHaveLength(2);
  });

  it("reads visits in pages, by start time or by visitor, as in one read", () => {
    for (const byKey of [true, false]) {
      const db = new DatabaseSync(":memory:");
      const sql = memorySql(db);
      const queries: { query: string; bindings: unknown[] }[] = [];
      const store = new Store(
        {
          exec: (query: string, ...bindings: unknown[]) => {
            if (query.includes("FROM visit_sessions s") || query.includes("FROM visit_links l")) queries.push({ query, bindings });
            return sql.exec(query, ...bindings);
          },
        } as SqlLike,
        memoryTransaction(db),
      );
      store.initialize("hash", T0 - 30 * 24 * HOUR);
      // Visits outside the range decide the order: few of them, or more than nine in ten.
      const others = byKey ? 5 : 400;
      const visitors = Array.from({ length: others + 30 }, (_, i) => `v${(i * 7919) % 1000}`);
      const events = visitors.flatMap((_, i) => {
        // Three visitors share each start time, and every third has a second visit.
        const start = i < others ? T0 - 20 * 24 * HOUR + i : T0 + Math.floor((i - others) / 3) * MIN;
        return [start, start + MIN, ...(i % 3 ? [] : [start + 2 * HOUR])].map((ts) => ({ visitor: visitors[i]!, event: ev("$pv", ts, { web: web("/offer") }) }));
      });
      for (let i = 0; i < events.length; i += 100) {
        const batch = events.slice(i, i + 100);
        store.insert(batch.map(({ event }) => event), T0 + 3 * HOUR, true, batch.map(({ visitor }) => visitor));
      }
      const range = { from: T0, to: T0 + 5 * HOUR, asOf: T0 + 6 * HOUR, maxBytes: 1024 * 1024 };
      const sorted = (visits: StoredVisitSession[]) =>
        visits.map((visit) => ({ ...visit, eventIds: [...visit.eventIds].sort((a, b) => a - b) })).sort((a, b) => a.startTs - b.startTs || a.visitorKey.localeCompare(b.visitorKey));
      const whole = store.webReportVisits({ ...range, limit: 1_000 });
      expect(whole).toMatchObject({ truncated: false, next: null });
      expect(whole.sessions).toHaveLength(40);
      expect(whole.sessions.flatMap((visit) => visit.eventIds)).toHaveLength(70);

      for (const limit of [1, 7, 40, 1_000]) {
        queries.length = 0;
        const read: StoredVisitSession[] = [];
        let pages = 0;
        for (let after: VisitCursor | null = null; ; pages++) {
          const page = store.webReportVisits({ ...range, limit, after });
          expect(page.truncated).toBe(false);
          read.push(...page.sessions);
          if (!page.next) break;
          expect(page.next.byKey).toBe(byKey);
          after = page.next;
        }
        expect(pages).toBe(Math.ceil(40 / limit) - 1);
        expect(sorted(read)).toEqual(sorted(whole.sessions));

        // Neither order may sort, or every page would read all the visits of the range.
        for (const { query, bindings } of queries) {
          const plan = (db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(bindings as (string | number)[])) as { detail: string }[]).map((row) => row.detail).join("\n");
          expect(plan).not.toContain("TEMP B-TREE");
          if (byKey) expect(plan).not.toContain("visit_sessions_start");
          else expect(plan).toContain("visit_sessions_start");
        }
      }
      // A page that has no room for even one visit is refused instead of never ending.
      expect(store.webReportVisits({ ...range, limit: 10, maxBytes: 10, after: null })).toMatchObject({ sessions: [], next: null, truncated: true });
    }
  });

  it("derives the acceptance fixture: visits, rates, entries, exits and acquisition", () => {
    const store = seedAcceptance();
    const { part, stored } = acceptanceReport(store);
    expect(stored).toHaveLength(2);
    expect(part.summary).toMatchObject({
      pageviews: 3,
      visitors: 2,
      visits: 2,
      views_per_visit: 1.5,
      visitDurationMs: 60_000,
      visit_duration: 30,
      bounce_rate: 0.5,
      bouncedVisits: 1,
    });

    const entryQuery = reportQuery({
      from: new Date(T0 - MIN).toISOString(),
      to: new Date(T0 + HOUR).toISOString(),
      metrics: "pageviews,visits,bounce_rate",
      by: "entry_path",
    });
    const entries = aggregateWebReportEvents(
      store.webReportEvents({ from: entryQuery.from, to: entryQuery.to, limit: 100, maxBytes: 1024 * 1024, fields: { web: ["path"], props: [], visitors: true } }).events,
      entryQuery,
      stored,
    );
    expect(entries.rows).toHaveLength(1);
    expect(entries.rows[0]).toMatchObject({ dimensions: { entry_path: "/offer" }, visits: 2, pageviews: 3, bounce_rate: 0.5 });

    const exitQuery = reportQuery({
      from: new Date(T0 - MIN).toISOString(),
      to: new Date(T0 + HOUR).toISOString(),
      metrics: "visits",
      by: "exit_path",
    });
    const exits = aggregateWebReportEvents(
      store.webReportEvents({ from: exitQuery.from, to: exitQuery.to, limit: 100, maxBytes: 1024 * 1024, fields: { web: ["path"], props: [], visitors: true } }).events,
      exitQuery,
      stored,
    );
    expect(exits.rows.map((row) => [row.dimensions.exit_path, row.visits])).toEqual(
      expect.arrayContaining([
        ["/offer", 1],
        ["/buy", 1],
      ]),
    );

    const sourceQuery = reportQuery({
      from: new Date(T0 - MIN).toISOString(),
      to: new Date(T0 + HOUR).toISOString(),
      metrics: "pageviews,visits",
      by: "source,utm_campaign",
    });
    const sources = aggregateWebReportEvents(
      store.webReportEvents({ from: sourceQuery.from, to: sourceQuery.to, limit: 100, maxBytes: 1024 * 1024, fields: { web: ["source", "utmCampaign"], props: [], visitors: true } }).events,
      sourceQuery,
      stored,
    );
    expect(sources.rows.map((row) => [row.dimensions.source, row.dimensions.utm_campaign, row.pageviews, row.visits])).toEqual([
      ["newsletter", "launch", 2, 1],
      ["direct", "Unknown", 1, 1],
    ]);
  });

  it("puts finalized visit metrics in the series slot where the visit started", () => {
    const store = seedAcceptance();
    const q = reportQuery({
      from: new Date(T0 - MIN).toISOString(),
      to: new Date(T0 + HOUR).toISOString(),
      interval: "15m",
      metrics: "pageviews,visits",
    });
    const scan = store.webReportEvents({ from: q.from, to: q.to, limit: 100, maxBytes: 1024 * 1024, fields: { web: ["path"], props: [], visitors: true } });
    const visits = store.webReportVisits({ from: q.from, to: q.to, asOf: q.asOf, limit: 100, maxBytes: 1024 * 1024 });
    const part = aggregateWebReportEvents(scan.events, q, visits.sessions);
    expect(part.points.length).toBeGreaterThan(2);
    expect(part.points.map((point) => point.visits)).toEqual([0, 2, ...Array(part.points.length - 2).fill(0)]);
    expect(part.points.reduce((n, point) => n + point.pageviews, 0)).toBe(3);
  });

  it("derives visits before event filters, so filtering to one page does not invent a bounce", () => {
    const store = seedAcceptance();
    const q = reportQuery({
      from: new Date(T0 - MIN).toISOString(),
      to: new Date(T0 + HOUR).toISOString(),
      metrics: "pageviews,visits,views_per_visit,bounce_rate",
      filters: JSON.stringify({ pathname: "/buy" }),
    });
    const scan = store.webReportEvents({ from: q.from, to: q.to, limit: 100, maxBytes: 1024 * 1024, fields: { web: ["path"], props: [], visitors: true } });
    const visits = store.webReportVisits({ from: q.from, to: q.to, asOf: q.asOf, limit: 100, maxBytes: 1024 * 1024 });
    const part = aggregateWebReportEvents(scan.events, q, visits.sessions);
    expect(part.summary).toMatchObject({ pageviews: 1, visits: 1, visitPageviews: 2, views_per_visit: 2, bounce_rate: 0 });
  });

  it("never counts monitored, gauge or timing noise as interactions in stored derivation", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    store.insert(
      [
        ev("$pv", T0, { web: web("/offer") }),
        ev("jobs", T0 + 10 * MIN, { expectedIntervalMs: 60_000 }),
        ev("stock", T0 + 15 * MIN, { type: "gauge", value: 3 }),
        ev("latency", T0 + 20 * MIN, { type: "timing", value: 100 }),
      ],
      T0 + 21 * MIN,
      true,
      ["visitor-a", "visitor-a", "visitor-a", "visitor-a"],
    );
    const before = acceptanceReport(store);
    expect(before.stored).toHaveLength(1);
    expect(before.stored[0]).toMatchObject({ interactions: 0, pageviews: 1 });
    expect(before.part.summary).toMatchObject({ bounce_rate: 1, visit_duration: 0 });

    store.insert([ev("signup", T0 + 25 * MIN)], T0 + 26 * MIN, true, ["visitor-a"]);
    const after = acceptanceReport(store);
    expect(after.stored[0]).toMatchObject({ interactions: 1, lastTs: T0 + 25 * MIN });
    expect(after.part.summary).toMatchObject({ bounce_rate: 0 });
  });

  it("rebuilds after a late conversion so a bounced single-page visit becomes non-bounced", () => {
    const store = seedAcceptance();
    const before = acceptanceReport(store);
    expect(before.part.summary).toMatchObject({ visits: 2, bounce_rate: 0.5, bouncedVisits: 1 });

    store.insert([ev("signup", T0 + 10 * MIN)], T0 + 11 * MIN, true, ["visitor-b"]);
    const after = acceptanceReport(store);
    expect(after.part.summary).toMatchObject({ visits: 2, bounce_rate: 0, bouncedVisits: 0 });
    expect(after.stored.find((visit) => visit.entryPath === "/offer" && visit.pageviews === 1)).toMatchObject({ interactions: 1 });
  });

  it("reconciles a late page view that fills the gap between what were two visits", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    store.insert(
      [ev("$pv", T0, { web: web("/offer") }), ev("$pv", T0 + 31 * MIN, { web: web("/buy") })],
      T0 + 31 * MIN,
      true,
      ["visitor", "visitor"],
    );
    const read = () => store.webReportVisits({ from: T0 - 1, to: T0 + 2 * HOUR, asOf: T0 + 3 * HOUR, limit: 10, maxBytes: 1024 * 1024 }).sessions;
    expect(read()).toHaveLength(2);

    store.insert([ev("$pv", T0 + 15 * MIN, { web: web("/cart") })], T0 + 32 * MIN, true, ["visitor"]);
    const visits = read();
    expect(visits).toHaveLength(1);
    expect(visits[0]).toMatchObject({ pageviews: 3, entryPath: "/offer", exitPath: "/buy", lastTs: T0 + 31 * MIN });
  });

  it("reads the evidence of more visits than one statement can name", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    const count = 120;
    const visitors = Array.from({ length: count }, (_, i) => `visitor-${i}`);
    store.insert(visitors.map((_, i) => ev("$pv", T0 + i * 1000, { web: web("/offer") })), T0 + HOUR, true, visitors);
    const { sessions } = store.webReportVisits({ from: T0 - 1, to: T0 + HOUR, asOf: T0 + 2 * HOUR, limit: 1000, maxBytes: 1024 * 1024 });
    expect(sessions).toHaveLength(count);
    expect(sessions.every((session) => session.eventIds.length === 1)).toBe(true);
    expect(new Set(sessions.flatMap((session) => session.eventIds)).size).toBe(count);
  });

  /** A store that counts the writes to the visit tables. */
  function countingStore() {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    let writes = 0;
    const store = new Store(
      {
        exec: (query: string, ...bindings: unknown[]) => {
          if (/^\s*(INSERT INTO|DELETE FROM|UPDATE) visit_/.test(query)) writes++;
          return sql.exec(query, ...bindings);
        },
      } as SqlLike,
      memoryTransaction(db),
    );
    store.initialize("hash", T0 - HOUR);
    const visitRows = () =>
      ["visit_state", "visit_sessions", "visit_links"].map((table) =>
        db.prepare(`SELECT * FROM ${table}`).all().map((row) => JSON.stringify({ ...row, updated_at: undefined })).sort(),
      );
    return { store, visitRows, writesOf: (run: () => void) => { writes = 0; run(); return writes; } };
  }

  it("writes only what changed when a visitor sends one more page view", () => {
    const { store, writesOf } = countingStore();
    const view = (i: number) => store.insert([ev("$pv", T0 + i * MIN, { web: web(`/p${i}`) })], T0 + i * MIN, true, ["visitor"]);
    view(0);
    for (let i = 1; i <= 60; i++) expect(writesOf(() => view(i))).toBeLessThanOrEqual(3);
    const { sessions } = store.webReportVisits({ from: T0 - 1, to: T0 + 2 * HOUR, asOf: T0 + 3 * HOUR, limit: 10, maxBytes: 1024 * 1024 });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ pageviews: 61, entryPath: "/p0", exitPath: "/p60" });
    expect(sessions[0]!.eventIds).toHaveLength(61);
  });

  it("stores the same visits whether events arrive one by one or rebuilt at once", () => {
    // Splits, a late page view that joins two visits, and one that opens a visit before the others.
    const batches = [
      ev("$pv", T0 + 60 * MIN, { web: web("/a") }),
      ev("$pv", T0 + 100 * MIN, { web: web("/b") }),
      ev("signup", T0 + 105 * MIN),
      ev("$pv", T0 + 80 * MIN, { web: web("/c") }),
      ev("$pv", T0 + 5 * MIN, { web: web("/d") }),
      ev("$pv", T0 + 170 * MIN, { web: web("/e") }),
      ev("signup", T0 + 10 * MIN),
    ];
    const stepwise = countingStore();
    batches.forEach((event) => stepwise.store.insert([event], T0 + 3 * HOUR, true, ["visitor"]));
    const atOnce = countingStore();
    atOnce.store.insert(batches, T0 + 3 * HOUR, true, batches.map(() => "visitor"));
    expect(stepwise.visitRows()).toEqual(atOnce.visitRows());
    expect(atOnce.visitRows()[1]).toHaveLength(3);
  });

  it("splits visits when the daily visitor key rotates at UTC midnight", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    const midnight = T0 + 24 * HOUR;
    store.insert(
      [ev("$pv", midnight - 10 * MIN, { web: web("/offer") }), ev("$pv", midnight + 10 * MIN, { web: web("/buy") })],
      midnight + 10 * MIN,
      true,
      ["visitor-day-one", "visitor-day-two"],
    );
    const visits = store.webReportVisits({ from: midnight - HOUR, to: midnight + HOUR, asOf: midnight + 2 * HOUR, limit: 10, maxBytes: 1024 * 1024 }).sessions;
    expect(visits).toHaveLength(2);
    expect(visits.map((visit) => visit.visitorKey).sort()).toEqual(["visitor-day-one", "visitor-day-two"]);
  });

  it("attributes an interaction after 29:59 to the visit but not one after exactly 30:00", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    store.insert([ev("$pv", T0, { web: web("/offer") })], T0, true, ["visitor"]);
    store.insert([ev("signup", T0 + VISIT_TIMEOUT_MS - 1000)], T0 + VISIT_TIMEOUT_MS, true, ["visitor"]);
    let sessions = store.webReportVisits({ from: T0 - 1, to: T0 + HOUR, asOf: T0 + 2 * HOUR, limit: 10, maxBytes: 1024 * 1024 }).sessions;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ interactions: 1, lastTs: T0 + VISIT_TIMEOUT_MS - 1000 });

    const exact = memoryStore();
    exact.initialize("hash", T0 - HOUR);
    exact.insert([ev("$pv", T0, { web: web("/offer") })], T0, true, ["visitor"]);
    exact.insert([ev("signup", T0 + VISIT_TIMEOUT_MS)], T0 + VISIT_TIMEOUT_MS, true, ["visitor"]);
    sessions = exact.webReportVisits({ from: T0 - 1, to: T0 + HOUR, asOf: T0 + 2 * HOUR, limit: 10, maxBytes: 1024 * 1024 }).sessions;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ interactions: 0, lastTs: T0 });
  });

  it("rebuilds bounce evidence when a conversion event is deleted", () => {
    const store = seedAcceptance();
    store.insert([ev("signup", T0 + 10 * MIN)], T0 + 11 * MIN, true, ["visitor-b"]);
    expect(acceptanceReport(store).part.summary).toMatchObject({ bounce_rate: 0 });
    store.deleteEvent("signup", T0 + 12 * MIN);
    expect(acceptanceReport(store).part.summary).toMatchObject({ bounce_rate: 0.5, bouncedVisits: 1 });
  });

  it("attributes a finalized visit to its start time across report boundaries", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    store.insert(
      [ev("$pv", T0 + 50 * MIN, { distinctId: "user-a", web: web("/offer") }), ev("$pv", T0 + 70 * MIN, { distinctId: "user-a", web: web("/buy") })],
      T0 + 71 * MIN,
      true,
      ["visitor-a", "visitor-a"],
    );
    const q = reportQuery({
      from: new Date(T0).toISOString(),
      to: new Date(T0 + HOUR).toISOString(),
      interval: "1h",
      metrics: "pageviews,visits,views_per_visit,visit_duration",
    });
    const scan = store.webReportEvents({ from: q.from, to: q.to, limit: 100, maxBytes: 1024 * 1024, fields: { web: ["path"], props: [], visitors: true } });
    const visits = store.webReportVisits({ from: q.from, to: q.to, asOf: q.asOf, limit: 100, maxBytes: 1024 * 1024 });
    const part = aggregateWebReportEvents(scan.events, q, visits.sessions);
    expect(scan.events).toHaveLength(1);
    expect(part.summary).toMatchObject({ pageviews: 1, visits: 1, visitPageviews: 2, views_per_visit: 2, visit_duration: 20 * 60 });

    const boundary = T0 + 12 * HOUR;
    const beforeQ = reportQuery({
      from: new Date(boundary).toISOString(),
      to: new Date(boundary + HOUR).toISOString(),
      interval: "1h",
      metrics: "pageviews,visits,views_per_visit,visit_duration",
    });
    const before = memoryStore();
    before.initialize("hash", T0 - 2 * HOUR);
    before.insert(
      [ev("$pv", boundary - 10 * MIN, { distinctId: "user-a", web: web("/offer") }), ev("$pv", boundary + 5 * MIN, { distinctId: "user-a", web: web("/buy") })],
      boundary + 6 * MIN,
      true,
      ["visitor-a", "visitor-a"],
    );
    const beforeScan = before.webReportEvents({ from: beforeQ.from, to: beforeQ.to, limit: 100, maxBytes: 1024 * 1024, fields: { web: ["path"], props: [], visitors: true } });
    const beforeVisits = before.webReportVisits({ from: beforeQ.from, to: beforeQ.to, asOf: beforeQ.asOf, limit: 100, maxBytes: 1024 * 1024 });
    const beforePart = aggregateWebReportEvents(beforeScan.events, beforeQ, beforeVisits.sessions);
    expect(beforePart.summary).toMatchObject({ pageviews: 1, visits: 0, views_per_visit: null });
  });

  it("removes derived visits when page-view data is deleted", () => {
    const store = seedAcceptance();
    expect(store.webReportVisits({ from: T0 - 1, to: T0 + HOUR, asOf: T0 + 2 * HOUR, limit: 10, maxBytes: 1024 * 1024 }).sessions).toHaveLength(2);
    expect(store.deleteEvent("$pv", T0 + 3 * HOUR)).toMatchObject({ raw: 3 });
    expect(store.webReportVisits({ from: T0 - 1, to: T0 + HOUR, asOf: T0 + 2 * HOUR, limit: 10, maxBytes: 1024 * 1024 }).sessions).toHaveLength(0);
    expect(acceptanceReport(store).part.summary.pageviews).toBe(0);
  });

  it("keeps derived visits while their raw events live and expires them with raw retention", () => {
    const forever = seedAcceptance();
    const read = (store: ReturnType<typeof seedAcceptance>) =>
      store.webReportVisits({ from: T0 - 1, to: T0 + HOUR, asOf: T0 + 2 * HOUR, limit: 10, maxBytes: 1024 * 1024 }).sessions;
    expect(read(forever)).toHaveLength(2);
    forever.purge({ raw: null, "5m": null, "1h": null, "1d": null }, T0 + 200 * 24 * HOUR, 100);
    expect(read(forever)).toHaveLength(2);

    const finite = seedAcceptance();
    const availability = (store: ReturnType<typeof seedAcceptance>, asOf: number) =>
      store.webReportVisits({ from: T0 - 1, to: T0 + HOUR, asOf, limit: 10, maxBytes: 1024 * 1024 }).availableFrom;
    finite.purge({ raw: 90, "5m": 90, "1h": 90, "1d": 90 }, T0 + 8 * 24 * HOUR, 100);
    expect(read(finite)).toHaveLength(2);
    expect(availability(finite, T0 + 8 * 24 * HOUR)).toBeLessThanOrEqual(T0);
    finite.purge({ raw: 90, "5m": 90, "1h": 90, "1d": 90 }, T0 + 91 * 24 * HOUR, 100);
    expect(read(finite)).toHaveLength(0);
    // Coverage availability follows the keys a purge really removed, not the current setting.
    expect(availability(finite, T0 + 91 * 24 * HOUR)).toBeGreaterThan(T0);

    // Never shorter than the reconciliation window, even when no raw events are kept at all.
    const rawless = seedAcceptance();
    rawless.purge({ raw: 0, "5m": 90, "1h": 90, "1d": 90 }, T0 + 2 * 24 * HOUR, 100);
    expect(read(rawless)).toHaveLength(2);
  });

  it("attributes current visits without counting them in session metrics", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    store.insert(
      [
        ev("$pv", T0, { distinctId: "user-a", web: web("/offer", { source: "newsletter", channel: "email", utmSource: "newsletter" }) }),
        ev("$pv", T0 + MIN, { distinctId: "user-a", web: web("/buy") }),
      ],
      T0 + 2 * MIN,
      true,
      ["visitor-a", "visitor-a"],
    );
    const q = reportQuery(
      {
        from: new Date(T0 - MIN).toISOString(),
        to: new Date(T0 + HOUR).toISOString(),
        metrics: "pageviews,visits,bounce_rate",
        by: "source,entry_path",
      },
      T0 + 5 * MIN,
    );
    const scan = store.webReportEvents({ from: q.from, to: q.to, limit: 100, maxBytes: 1024 * 1024, fields: { web: ["path", "source"], props: [], visitors: true } });
    const visits = store.webReportVisits({ from: q.from, to: q.to, asOf: q.asOf, limit: 100, maxBytes: 1024 * 1024 });
    const part = aggregateWebReportEvents(scan.events, q, visits.sessions);
    expect(part.summary).toMatchObject({ pageviews: 2, visits: 0, bounce_rate: null });
    expect(part.rows).toHaveLength(1);
    expect(part.rows[0]).toMatchObject({
      dimensions: { source: "newsletter", entry_path: "/offer" },
      pageviews: 2,
      visits: 0,
      bounce_rate: null,
    });
  });

  it("keeps current visits out of session metrics until the idle timeout has passed", () => {
    const store = seedAcceptance();
    const q = reportQuery(
      {
        from: new Date(T0 - MIN).toISOString(),
        to: new Date(T0 + HOUR).toISOString(),
        metrics: "pageviews,visits,bounce_rate",
      },
      T0 + 10 * MIN,
    );
    const scan = store.webReportEvents({ from: q.from, to: q.to, limit: 100, maxBytes: 1024 * 1024, fields: { web: ["path"], props: [], visitors: true } });
    const visits = store.webReportVisits({ from: q.from, to: q.to, asOf: q.asOf, limit: 100, maxBytes: 1024 * 1024 });
    const part = aggregateWebReportEvents(scan.events, q, visits.sessions);
    expect(part.summary).toMatchObject({ pageviews: 3, visits: 0, bounce_rate: null });
  });
});


describe("merged visit rates", () => {
  function session(visitorKey: string, id: number, startTs: number, pageviews: number, eventIds: number[]): StoredVisitSession {
    return {
      visitorKey,
      id,
      startTs,
      lastTs: startTs,
      endTs: startTs + VISIT_TIMEOUT_MS,
      pageviews,
      interactions: 0,
      entryPath: "/offer",
      exitPath: "/offer",
      source: "direct",
      channel: "direct",
      referrerHost: null,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
      eventIds,
    };
  }

  function event(id: number, ts: number): WebReportEventRow {
    return { id, ts, distinctId: null, visitor: "same-person", props: null, web: null };
  }

  it("adds visits across bucket-scoped identities and calculates merged rates from grouped totals", () => {
    const q = reportQuery({
      from: new Date(T0).toISOString(),
      to: new Date(T0 + HOUR).toISOString(),
      metrics: "visits,views_per_visit,bounce_rate",
      by: "entry_path",
    });
    // The same key text in two bucket parts is deliberately not deduplicated: keys are bucket-scoped.
    const a = aggregateWebReportEvents(
      [event(1, T0 + MIN), event(2, T0 + 2 * MIN)],
      q,
      [session("same-key", 1, T0 + MIN, 2, [1, 2])],
    );
    const b = aggregateWebReportEvents(
      [event(1, T0 + 3 * MIN), event(2, T0 + 4 * MIN), event(3, T0 + 5 * MIN)],
      q,
      [session("same-key", 1, T0 + 3 * MIN, 1, [1]), session("same-key", 2, T0 + 4 * MIN, 1, [2]), session("same-key", 3, T0 + 5 * MIN, 1, [3])],
    );
    const merged = mergeWebReportParts([a, b]);
    expect(merged.summary).toMatchObject({ visits: 4, visitPageviews: 5, views_per_visit: 1.25, bounce_rate: 0.75 });
    expect(merged.rows).toHaveLength(1);
    expect(merged.rows[0]).toMatchObject({ visits: 4, visitPageviews: 5, views_per_visit: 1.25, bounce_rate: 0.75 });
  });
});
