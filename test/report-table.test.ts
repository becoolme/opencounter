import { describe, expect, it } from "vitest";
import { Column, GroupMembers, NEW_IN_GROUP, NEW_IN_POINT, NEW_IN_REPORT, NumberMap, StringTable, VisitorCounter } from "../src/report-table";
import { parseWebReportQuery, webReportAggregator, type WebReportEventRow } from "../src/report";
import type { StoredVisitSession } from "../src/sessions";

/** The same numbers from [0, 1) on every run. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("report tables", () => {
  it("keeps a column's zeros and numbers over 32 bits", () => {
    const column = new Column(true);
    column.set(40_000, 2 ** 45 + 1);
    expect([column.get(0), column.get(39_999), column.get(40_000), column.get(1_000_000)]).toEqual([0, 0, 2 ** 45 + 1, 0]);
  });

  it("answers like a Map while it grows, for ids past 32 bits too", () => {
    const next = random(1);
    const table = new NumberMap("map");
    const map = new Map<number, number>();
    for (let i = 0; i < 60_000; i++) {
      const key = Math.floor(next() * 30_000) + (next() < 0.5 ? 0 : 2 ** 40);
      expect(table.add(key, i)).toBe(!map.has(key));
      if (!map.has(key)) map.set(key, i);
    }
    for (const [key, value] of map) if (table.get(key) !== value) expect([key, table.get(key)]).toEqual([key, value]);
    expect([table.get(30_001), table.get(2 ** 32), new NumberMap("set").get(0)]).toEqual([-1, -1, -1]);
  });

  it("numbers strings in order of arrival and gives them back unchanged", () => {
    const table = new StringTable();
    const long = "长".repeat(200_000);
    const texts = ["", "a", "é", "路径", "n😀", "\ud800", long, ...Array.from({ length: 5_000 }, (_, i) => `/page/${i}`)];
    expect(texts.map((text) => table.intern(text))).toEqual(texts.map((_, i) => i));
    expect(texts.map((text) => table.intern(text))).toEqual(texts.map((_, i) => i));
    expect(table.size).toBe(texts.length);
    expect(texts.every((text, i) => table.get(i) === text && table.find(text) === i)).toBe(true);
    expect(table.find("/page/5000")).toBe(-1);
  });

  it("tells a member's first time in each group", () => {
    const members = new GroupMembers();
    expect([members.add(3, 0), members.add(3, 0), members.add(3, 7), members.add(3, 7), members.add(4, 7)]).toEqual([true, false, true, false, true]);
  });

  it("tells where a visitor is new", () => {
    const counter = new VisitorCounter();
    expect(counter.add("a", 0, 0)).toBe(NEW_IN_REPORT | NEW_IN_POINT | NEW_IN_GROUP);
    expect(counter.add("a", 0, 1)).toBe(NEW_IN_GROUP);
    expect(counter.add("a", 1, 1)).toBe(NEW_IN_POINT);
    expect(counter.add("b", 1, null)).toBe(NEW_IN_REPORT | NEW_IN_POINT);
  });
});

describe("web report over pages", () => {
  const T0 = Date.UTC(2026, 9, 1);
  const HOUR = 3_600_000;

  it("counts what sets of strings count", () => {
    let seen = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const next = random(seed);
      const pick = <T>(of: T[]) => of[Math.floor(next() * of.length)]!;
      const q = parseWebReportQuery(
        new URLSearchParams({
          from: new Date(T0).toISOString(),
          to: new Date(T0 + 24 * HOUR).toISOString(),
          interval: "1h",
          metrics: "pageviews,visitors,visits,bounce_rate,visit_duration",
          by: "pathname",
        }),
        T0 + 26 * HOUR,
      );
      if (typeof q === "string") throw new Error(q);
      const visits: StoredVisitSession[] = [];
      const rows: (WebReportEventRow & { visit: StoredVisitSession | null })[] = [];
      for (let id = 1, v = 0; v < 120; v++) {
        const visitorKey = `v${Math.floor(next() * 50)}`;
        const pageviews = 1 + Math.floor(next() * 4);
        const startTs = T0 + Math.floor(next() * 23 * HOUR);
        const linked = next() < 0.9;
        const visit: StoredVisitSession = {
          visitorKey, id: v, startTs, lastTs: startTs + (pageviews - 1) * 1000, endTs: startTs + (pageviews - 1) * 1000 + HOUR / 2,
          pageviews, interactions: pick([0, 0, 1]), entryPath: "/", exitPath: "/", source: "direct", channel: "direct", referrerHost: null,
          utmSource: null, utmMedium: null, utmCampaign: null, utmContent: null, utmTerm: null, eventIds: [],
        };
        for (let k = 0; k < pageviews; k++, id++) {
          rows.push({
            id, ts: startTs + k * 1000, distinctId: null, visitor: visitorKey, props: null,
            web: { path: pick(["/", "/a", "/路径"]) } as WebReportEventRow["web"], visit: linked ? visit : null,
          });
          if (linked) visit.eventIds.push(id);
        }
        visits.push(visit);
      }
      rows.sort((a, b) => a.ts - b.ts || a.id - b.id);

      const aggregator = webReportAggregator(q);
      for (let i = 0; i < visits.length; i += 7) aggregator.addVisits(visits.slice(i, i + 7));
      for (let i = 0; i < rows.length; i += 11) aggregator.add(rows.slice(i, i + 11).map(({ visit: _, ...row }) => row));
      const report = aggregator.finish();

      const expected = (of: typeof rows) => {
        const counted = [...new Set(of.flatMap((row) => (row.visit ? [row.visit] : [])))];
        return {
          pageviews: of.length,
          visitors: new Set(of.map((row) => row.visitor)).size,
          visits: counted.length,
          bounces: counted.filter((visit) => visit.pageviews === 1 && visit.interactions === 0).length,
        };
      };
      const actual = (counts: typeof report.summary) => ({ pageviews: counts.pageviews, visitors: counts.visitors, visits: counts.visits, bounces: counts.bouncedVisits });
      expect(actual(report.summary)).toEqual(expected(rows));
      for (const path of ["/", "/a", "/路径"]) {
        expect(actual(report.rows.find((row) => row.dimensions.pathname === path)!)).toEqual(expected(rows.filter((row) => row.web?.path === path)));
      }
      seen += report.summary.visits;
    }
    expect(seen).toBeGreaterThan(1_000);
  });

  it("holds a visitor and visit of its own per row in under 120 bytes", () => {
    const q = parseWebReportQuery(
      new URLSearchParams({ from: new Date(T0).toISOString(), to: new Date(T0 + 24 * HOUR).toISOString(), interval: "1h", metrics: "pageviews,visitors,visits" }),
      T0 + 26 * HOUR,
    );
    if (typeof q === "string") throw new Error(q);
    const aggregator = webReportAggregator(q);
    const count = 100_000;
    for (let at = 0; at < count; at += 10_000) {
      aggregator.addVisits(
        Array.from({ length: 10_000 }, (_, i) => ({
          visitorKey: (at + i).toString(16).padStart(16, "0"), id: at + i, startTs: T0 + at + i, lastTs: T0 + at + i, endTs: T0 + at + i + HOUR / 2,
          pageviews: 1, interactions: 0, entryPath: "/", exitPath: "/", source: "direct", channel: "direct", referrerHost: null,
          utmSource: null, utmMedium: null, utmCampaign: null, utmContent: null, utmTerm: null, eventIds: [at + i],
        })),
      );
    }
    for (let i = 0; i < count; i++) {
      aggregator.add([{ id: i, ts: T0 + i, distinctId: null, visitor: i.toString(16).padStart(16, "0"), props: null, web: null }]);
    }
    expect(aggregator.finish().summary).toMatchObject({ pageviews: count, visitors: count, visits: count });
    expect(aggregator.bytes).toBeGreaterThan(count * 16);
    expect(aggregator.bytes).toBeLessThan(count * 120);
  });
});
