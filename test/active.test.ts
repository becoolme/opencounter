import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { mergeActiveSummaries, parseActiveWindow } from "../src/active";
import { DAY, Store, type SqlLike } from "../src/store";
import type { NormalizedEvent } from "../src/validate";
import { memorySql, memoryTransaction } from "./memory-store";

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 18, 12, 0, 0);
const iso = (t: number) => new Date(t).toISOString();

function ev(name: string, ts: number, extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return { name, ts, ok: null, reason: null, value: null, distinctId: null, props: null, ...extra };
}

/** A Store whose SQL records statements, so reads can be proved read-only and bounded. */
function trackedStore() {
  const db = new DatabaseSync(":memory:");
  const base = memorySql(db);
  const writes: string[] = [];
  const queries: string[] = [];
  const sql: SqlLike = {
    exec<T>(q: string, ...bindings: unknown[]) {
      queries.push(q);
      if (!/^\s*SELECT\b/i.test(q)) writes.push(q);
      return base.exec<T>(q, ...bindings);
    },
  };
  const store = new Store(sql, memoryTransaction(db));
  return { db, store, writes, queries };
}

/** Same digest as Bucket's visitorHash: first 8 bytes of SHA-256(salt\nid), in hex. */
function hash(salt: string, id: string): string {
  return createHash("sha256").update(`${salt}\n${id}`).digest("hex").slice(0, 16);
}

describe("active visitors", () => {
  it("counts distinct visitors, pageviews and latest pages in a rolling window", () => {
    const { store, writes, queries } = trackedStore();
    store.initialize("hash", T0 - 60 * MIN);
    const at = (s: number) => T0 + s * 1000;
    // A: /a at 12:01 and /b at 12:05; B: /c at 12:00:30; C: /b at 12:04.
    store.insert(
      [
        ev("$pv", at(60), { props: { page: "/a" } }),
        ev("$pv", at(300), { props: { page: "/b" } }),
        ev("$pv", at(30), { props: { page: "/c" } }),
        ev("$pv", at(240), { props: { page: "/b" } }),
      ],
      at(330),
      false,
      ["a", "a", "b", "c"],
    );
    writes.length = 0;
    queries.length = 0;

    const res = store.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: at(330) });
    expect(res).toEqual({
      asOf: iso(at(330)),
      windowSeconds: 300,
      activeVisitors: 2,
      pageviews: 3,
      coverage: { from: iso(at(30)), to: iso(at(330)), complete: true },
      pages: { rows: [{ path: "/b", visitors: 2 }], otherVisitors: 0, unknownVisitors: 0 },
    });
    // B at exactly asOf - window (12:00:30) is outside the open left bound; A's latest page is /b.
    expect(writes).toHaveLength(0);
    // Reads only the indexed short-lived table and meta, never raw events or rollups.
    expect(queries.some((q) => /FROM active_events WHERE name = \? AND ts > \? AND ts <= \?/.test(q))).toBe(true);
    expect(queries.every((q) => !/FROM (events|rollups|uniques)/.test(q))).toBe(true);

    writes.length = 0;
    const later = store.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: at(600) });
    expect(later).toMatchObject({
      activeVisitors: 0,
      pageviews: 0,
      pages: { rows: [], otherVisitors: 0, unknownVisitors: 0 },
    });
    // Idle visitors expire on the read itself, without an event or any write.
    expect(writes).toHaveLength(0);
  });

  it("counts duplicate tabs once as a visitor while counting every view", () => {
    const { store } = trackedStore();
    store.initialize("hash", T0 - 60 * MIN);
    store.insert(
      [
        ev("$pv", T0 + 1_000, { props: { page: "/x" } }),
        ev("$pv", T0 + 2_000, { props: { page: "/x" } }),
        ev("$pv", T0 + 3_000, { props: { page: "/y" } }),
      ],
      T0 + 4_000,
      false,
      ["a", "a", "a"],
    );
    const res = store.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: T0 + 5_000 });
    expect(res).toMatchObject({
      activeVisitors: 1,
      pageviews: 3,
      pages: { rows: [{ path: "/y", visitors: 1 }], otherVisitors: 0, unknownVisitors: 0 },
    });
  });

  it("supports an explicit event selection and identified-only mode", () => {
    const { store } = trackedStore();
    store.initialize("hash", T0 - 60 * MIN);
    store.insert(
      [
        ev("$pv", T0 + 1_000, { props: { page: "/home" } }),
        ev("$pv", T0 + 2_000, { props: { page: "/home" } }),
        ev("$pv", T0 + 3_000, { distinctId: "u1", props: { page: "/pricing" } }),
        ev("signup", T0 + 4_000, { distinctId: "u1", props: { page: "/pricing" } }),
        ev("signup", T0 + 5_000, { props: { page: "/pricing" } }),
      ],
      T0 + 6_000,
      false,
      ["a", "a", "id:u1", "id:u1", "a"],
    );
    const ask = { windowMs: 5 * MIN, asOf: T0 + 10_000 };
    expect(store.active({ ...ask, name: "$pv", identifiedOnly: false })).toMatchObject({
      activeVisitors: 2,
      pageviews: 3,
      pages: { rows: [{ path: "/home", visitors: 1 }, { path: "/pricing", visitors: 1 }] },
    });
    expect(store.active({ ...ask, name: "$pv", identifiedOnly: true })).toMatchObject({
      activeVisitors: 1,
      pageviews: 1,
      pages: { rows: [{ path: "/pricing", visitors: 1 }] },
    });
    expect(store.active({ ...ask, name: "signup", identifiedOnly: false })).toMatchObject({
      activeVisitors: 2,
      pageviews: 2,
      pages: { rows: [{ path: "/pricing", visitors: 2 }] },
    });
    expect(store.active({ ...ask, name: "signup", identifiedOnly: true })).toMatchObject({
      activeVisitors: 1,
      pageviews: 1,
    });
  });

  it("bounds latest-page rows and folds the rest into Other and Unknown", () => {
    const { store } = trackedStore();
    store.initialize("hash", T0 - 60 * MIN);
    const events: NormalizedEvent[] = [];
    const visitors: string[] = [];
    for (let i = 1; i <= 10; i++) {
      events.push(ev("$pv", T0 + i * 1_000, { props: { page: `/p${i}` } }));
      visitors.push(`v${i}`);
    }
    events.push(ev("$pv", T0 + 20_000), ev("$pv", T0 + 21_000, { props: { page: "  " } }), ev("$pv", T0 + 22_000, { props: { page: 7 } }));
    visitors.push("u1", "u2", "u3");
    store.insert(events, T0 + 30_000, false, visitors);
    const res = store.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: T0 + 30_000 });
    expect(res.activeVisitors).toBe(13);
    expect(res.pageviews).toBe(13);
    expect(res.pages.rows).toEqual(["/p1", "/p10", "/p2", "/p3", "/p4", "/p5", "/p6", "/p7"].map((path) => ({ path, visitors: 1 })));
    expect(res.pages.otherVisitors).toBe(2);
    expect(res.pages.unknownVisitors).toBe(3);
  });

  it("excludes imports, gauges and other events from the default $pv count", () => {
    const { store } = trackedStore();
    store.initialize("hash", T0 - 60 * MIN);
    store.insert([ev("$pv", T0 + 1_000, { props: { page: "/live" } })], T0 + 1_000, true, ["live"]);
    // An import is historical even when the imported event is recent.
    store.insert([ev("$pv", T0 + 2_000, { props: { page: "/import" } })], T0 + 2_000, true, ["imported"], {}, { active: false });
    store.insert([ev("mem", T0 + 3_000, { type: "gauge", value: 5 })], T0 + 3_000, true, ["gauge"]);
    store.insert([ev("job", T0 + 4_000), ev("heartbeat", T0 + 5_000)], T0 + 5_000, true, ["job", "hb"]);
    const ask = { windowMs: 5 * MIN, identifiedOnly: false, asOf: T0 + 10_000 };
    expect(store.active({ ...ask, name: "$pv" })).toMatchObject({
      activeVisitors: 1,
      pageviews: 1,
      pages: { rows: [{ path: "/live", visitors: 1 }] },
    });
    expect(store.active({ ...ask, name: "mem" })).toMatchObject({ activeVisitors: 0, pageviews: 0 });
    expect(store.active({ ...ask, name: "job" })).toMatchObject({ activeVisitors: 1, pageviews: 1 });
  });

  it("keeps lastSeen from moving backwards on late events and holds future ones until due", () => {
    const { store, writes } = trackedStore();
    store.initialize("hash", T0 - 60 * MIN);
    store.insert([ev("$pv", T0 + 300_000, { props: { page: "/new" } })], T0 + 300_000, false, ["a"]);
    // An out-of-order event arrives after the newer one.
    store.insert([ev("$pv", T0 + 180_000, { props: { page: "/old" } })], T0 + 300_000, false, ["a"]);
    // Its latest page stays /new, and at 12:08 the newer view still counts (the old one has aged out).
    expect(store.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: T0 + 300_000 })).toMatchObject({
      activeVisitors: 1,
      pageviews: 2,
      pages: { rows: [{ path: "/new", visitors: 1 }] },
    });
    expect(store.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: T0 + 480_000 })).toMatchObject({
      activeVisitors: 1,
      pageviews: 1,
      pages: { rows: [{ path: "/new", visitors: 1 }] },
    });

    // An observation two minutes ahead is stored but not counted until due, with no new event.
    store.insert([ev("$pv", T0 + 420_000, { props: { page: "/future" } })], T0 + 300_000, false, ["f"]);
    writes.length = 0;
    expect(store.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: T0 + 300_000 }).pageviews).toBe(2);
    expect(writes).toHaveLength(0);
    expect(store.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: T0 + 420_000 })).toMatchObject({
      activeVisitors: 2,
      pageviews: 3,
      pages: { rows: [{ path: "/future", visitors: 1 }, { path: "/new", visitors: 1 }] },
    });
    expect(writes).toHaveLength(0);
  });

  it("counts a visitor once across UTC midnight with a bounded short-lived overlap", () => {
    const midnight = Date.UTC(2026, 11, 19, 0, 0, 0);
    const { db, store } = trackedStore();
    store.initialize("hash", midnight - 60 * MIN);
    const prevSalt = store.uniqueSalt(midnight - DAY);
    const curSalt = store.uniqueSalt(midnight);
    const prevA = hash(prevSalt, "a:same");
    const curA = hash(curSalt, "a:same");
    const curB = hash(curSalt, "b:other");
    // A at 23:58 (previous day's salt) and 00:02 (today's salt), with neighbouring-day aliases.
    store.insert(
      [ev("$pv", midnight - 2 * MIN, { props: { page: "/before" } })],
      midnight + 2 * MIN,
      false,
      [prevA],
      {},
      { aliases: [[curA]] },
    );
    store.insert(
      [
        ev("$pv", midnight + 2 * MIN, { props: { page: "/after" } }),
        ev("$pv", midnight + 1 * MIN, { props: { page: "/other" } }),
      ],
      midnight + 2 * MIN,
      false,
      [curA, curB],
      {},
      { aliases: [[prevA], null] },
    );
    expect(store.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: midnight + 2 * MIN })).toMatchObject({
      activeVisitors: 2,
      pageviews: 3,
      pages: { rows: [{ path: "/after", visitors: 1 }, { path: "/other", visitors: 1 }] },
    });

    // After the overlap no alias rows or active events are kept.
    store.purge({ raw: null, "5m": null, "1h": null, "1d": null }, midnight + 2 * DAY, 100);
    expect(Number(db.prepare(`SELECT COUNT(*) AS n FROM active_aliases`).get()!.n)).toBe(0);
    expect(Number(db.prepare(`SELECT COUNT(*) AS n FROM active_events`).get()!.n)).toBe(0);
  });

  it("reports partial coverage at upgrade and keeps state across a restart", () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), memoryTransaction(db));
    store.initialize("hash", T0);
    const partial = store.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: T0 + 120_000 });
    expect(partial.coverage).toEqual({ from: iso(T0), to: iso(T0 + 120_000), complete: false });
    const full = store.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: T0 + 600_000 });
    expect(full.coverage).toEqual({ from: iso(T0 + 300_000), to: iso(T0 + 600_000), complete: true });

    store.insert([ev("$pv", T0 + 1_000, { props: { page: "/kept" } })], T0 + 1_000, false, ["a"]);
    const reopened = new Store(memorySql(db), memoryTransaction(db));
    expect(reopened.isReady()).toBe(true);
    expect(reopened.active({ name: "$pv", windowMs: 5 * MIN, identifiedOnly: false, asOf: T0 + 10_000 })).toMatchObject({
      activeVisitors: 1,
      pageviews: 1,
      pages: { rows: [{ path: "/kept", visitors: 1 }] },
    });
  });

  it("uses an index bounded to recent active events", () => {
    const { db, store } = trackedStore();
    store.initialize("hash", T0 - 60 * MIN);
    store.insert([ev("$pv", T0, { props: { page: "/a" } })], T0, false, ["a"]);
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT COUNT(DISTINCT visitor) AS n FROM active_events WHERE name = ? AND ts > ? AND ts <= ? AND visitor IS NOT NULL`)
      .all("$pv", T0 - 5 * MIN, T0) as { detail: string }[];
    const details = plan.map((r) => r.detail).join("\n");
    expect(details).toMatch(/SEARCH active_events USING (COVERING )?INDEX active_events_name_ts/);
    expect(details).not.toMatch(/SCAN active_events/);
    const pagePlan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT page, COUNT(*) AS visitors FROM (
           SELECT visitor, page, ROW_NUMBER() OVER (PARTITION BY visitor ORDER BY ts DESC, id DESC) AS rn
           FROM active_events WHERE name = ? AND ts > ? AND ts <= ? AND visitor IS NOT NULL
         ) WHERE rn = 1 GROUP BY page`,
      )
      .all("$pv", T0 - 5 * MIN, T0) as { detail: string }[];
    expect(pagePlan.map((r) => r.detail).join("\n")).not.toMatch(/SCAN active_events/);
  });

  it("parses windows and merges active summaries for a project", () => {
    expect(parseActiveWindow(null)).toBe(5 * MIN);
    expect(parseActiveWindow("30s")).toBe(30_000);
    expect(parseActiveWindow("5m")).toBe(5 * MIN);
    expect(parseActiveWindow("1h")).toBe(60 * MIN);
    expect(parseActiveWindow("0s")).toBeNull();
    expect(parseActiveWindow("2h")).toBeNull();
    expect(parseActiveWindow("5")).toBeNull();
    const merged = mergeActiveSummaries([
      {
        asOf: iso(T0),
        windowSeconds: 300,
        activeVisitors: 2,
        pageviews: 3,
        coverage: { from: iso(T0 - 300_000), to: iso(T0), complete: true },
      },
      {
        asOf: iso(T0),
        windowSeconds: 300,
        activeVisitors: 1,
        pageviews: 1,
        coverage: { from: iso(T0 - 120_000), to: iso(T0), complete: false },
      },
    ]);
    expect(merged).toEqual({
      asOf: iso(T0),
      windowSeconds: 300,
      activeVisitors: 3,
      pageviews: 4,
      coverage: { from: iso(T0 - 120_000), to: iso(T0), complete: false },
    });
    expect(mergeActiveSummaries([])).toBeNull();
  });
});
