import { describe, expect, it } from "vitest";
import {
  aggregateEngagementEvents,
  decodeEngagementCursor,
  encodeEngagementCursor,
  engagementMetrics,
  mergeEngagementParts,
  parseEngagementBatch,
  parseEngagementReportQuery,
  reconstructEngagementSamples,
} from "../src/engagement";
import type { WebReportEventRow } from "../src/report";
import type { WebContext } from "../src/web";

const T0 = Date.UTC(2026, 4, 10, 12, 0, 0);
const HOUR = 3_600_000;

function query(input: Record<string, string> = {}) {
  const parsed = parseEngagementReportQuery(new URLSearchParams({ from: new Date(T0).toISOString(), to: new Date(T0 + 2 * HOUR).toISOString(), interval: "1h", ...input }), T0 + 2 * HOUR);
  if (typeof parsed === "string") throw new Error(parsed);
  return parsed;
}

function web(path: string, token?: string): Partial<WebContext> {
  return {
    host: "shop.example",
    path,
    route: path,
    source: "direct",
    channel: "direct",
    ...(token ? { engagementToken: token } : {}),
  };
}

function pv(id: number, ts: number, path: string, token?: string): WebReportEventRow {
  return { id, ts, distinctId: null, visitor: null, props: null, web: web(path, token) };
}

function update(id: number, ts: number, token: string, path: string, seq: number, visibleMs: number, maxDepth: number, final = false): WebReportEventRow {
  return {
    id,
    ts,
    distinctId: null,
    visitor: null,
    web: null,
    props: { token, path, seq, startedAt: ts - visibleMs, visibleMs, maxDepth, final },
  };
}

describe("engagement update validation", () => {
  it("accepts bounded cumulative updates and rejects unsafe or malformed fields", () => {
    const now = T0;
    const valid = parseEngagementBatch(
      { updates: [{ token: `pv_${"a".repeat(32)}`, path: "/pricing/:id", seq: 2, startedAt: now - 10_000, ts: now, visibleMs: 8_000, maxDepth: 80, final: true }] },
      now,
    );
    expect(valid).toEqual({
      ok: true,
      updates: [{ token: `pv_${"a".repeat(32)}`, path: "/pricing/:id", seq: 2, startedAt: now - 10_000, ts: now, visibleMs: 8_000, maxDepth: 80, final: true }],
    });

    for (const bad of [
      { token: "short", path: "/x", seq: 1, startedAt: now, visibleMs: 0, maxDepth: 0 },
      { token: `pv_${"a".repeat(32)}`, path: "/x?secret=1", seq: 1, startedAt: now, visibleMs: 0, maxDepth: 0 },
      { token: `pv_${"a".repeat(32)}`, path: "/x", seq: 0, startedAt: now, visibleMs: 0, maxDepth: 0 },
      { token: `pv_${"a".repeat(32)}`, path: "/x", seq: 1, startedAt: now, visibleMs: -1, maxDepth: 0 },
      { token: `pv_${"a".repeat(32)}`, path: "/x", seq: 1, startedAt: now, visibleMs: 600_001, maxDepth: 0 },
      { token: `pv_${"a".repeat(32)}`, path: "/x", seq: 1, startedAt: now, visibleMs: 0, maxDepth: 101 },
      { token: `pv_${"a".repeat(32)}`, path: "/x", seq: 1, startedAt: now, visibleMs: 0, maxDepth: 0, text: "element text" },
    ]) {
      const parsed = parseEngagementBatch([bad], now);
      expect(parsed.ok).toBe(false);
    }
  });
});

describe("engagement sample reconstruction", () => {
  it("collapses duplicate finals and out-of-order cumulative updates by sequence", () => {
    const rows = [
      update(3, T0 + 3_000, "pv_a".padEnd(35, "a"), "/p", 3, 15_000, 80, true),
      update(1, T0 + 1_000, "pv_a".padEnd(35, "a"), "/p", 1, 5_000, 50),
      update(2, T0 + 2_000, "pv_a".padEnd(35, "a"), "/p", 2, 10_000, 80),
      update(4, T0 + 3_000, "pv_a".padEnd(35, "a"), "/p", 3, 15_000, 80, true),
    ];
    const sample = reconstructEngagementSamples(rows).get("pv_a".padEnd(35, "a"))!;
    expect(sample).toMatchObject({ seq: 3, visibleMs: 15_000, maxDepth: 80, final: true, updates: 4 });
  });

  it("treats conflicting paths for one token as missing measurement data", () => {
    const token = `pv_${"e".repeat(32)}`;
    const rows = [
      update(1, T0, token, "/one", 1, 2_000, 40, true),
      update(2, T0, token, "/two", 1, 4_000, 80, true),
    ];
    expect(reconstructEngagementSamples(rows).has(token)).toBe(false);
    const part = aggregateEngagementEvents([pv(3, T0, "/one", token)], rows, query());
    expect(engagementMetrics(part.summary)).toMatchObject({ instrumentedViews: 1, measuredViews: 0, missingViews: 1 });
  });

  it("keeps a missing final explicit and ignores updates after a terminal final", () => {
    const token = `pv_${"b".repeat(32)}`;
    const missing = reconstructEngagementSamples([update(1, T0, token, "/p", 1, 2_000, 40), update(2, T0 + 1_000, token, "/p", 2, 4_000, 70)]).get(token)!;
    expect(missing).toMatchObject({ visibleMs: 4_000, maxDepth: 70, final: false });

    const terminal = reconstructEngagementSamples([
      update(1, T0, token, "/p", 4, 99_000, 100),
      update(2, T0 + 1_000, token, "/p", 3, 9_000, 80, true),
    ]).get(token)!;
    expect(terminal).toMatchObject({ seq: 3, visibleMs: 9_000, maxDepth: 80, final: true, updates: 1 });
  });
});

describe("engagement report aggregation", () => {
  it("distinguishes unmeasured views, missing measurement data and measured zeros", () => {
    const q = query();
    const a = `pv_${"a".repeat(32)}`;
    const b = `pv_${"b".repeat(32)}`;
    const c = `pv_${"c".repeat(32)}`;
    const pages = [
      pv(1, T0 + 10_000, "/a", a),
      pv(2, T0 + 20_000, "/a", b),
      pv(3, T0 + 30_000, "/a"),
      pv(4, T0 + HOUR + 10_000, "/b", c),
    ];
    const updates = [
      update(10, T0 + 11_000, a, "/a", 1, 0, 0, true),
      update(11, T0 + 21_000, b, "/a", 1, 10_000, 80),
    ];
    const part = aggregateEngagementEvents(pages, updates, q);
    expect(engagementMetrics(part.summary)).toEqual({
      pageviews: 4,
      instrumentedViews: 3,
      measuredViews: 2,
      measuredCoverage: 50,
      missingViews: 1,
      partialViews: 1,
      averageVisibleMs: 5_000,
      averageMaxDepth: 40,
      reach: { "25": 50, "50": 50, "75": 50, "100": 0 },
    });
    const rowA = part.rows.find((row) => row.path === "/a")!;
    expect(engagementMetrics(rowA)).toMatchObject({ pageviews: 3, measuredViews: 2, missingViews: 0, averageVisibleMs: 5_000 });
    const rowB = part.rows.find((row) => row.path === "/b")!;
    expect(engagementMetrics(rowB)).toMatchObject({ pageviews: 1, instrumentedViews: 1, measuredViews: 0, missingViews: 1, averageVisibleMs: null });
    expect(part.points.map((point) => engagementMetrics(point).pageviews)).toEqual([3, 1]);
  });

  it("does not join a token whose update path differs from the page-view route", () => {
    const token = `pv_${"d".repeat(32)}`;
    const part = aggregateEngagementEvents(
      [pv(1, T0, "/safe", token)],
      [update(2, T0 + 1_000, token, "/other", 1, 5_000, 80, true)],
      query(),
    );
    expect(engagementMetrics(part.summary)).toMatchObject({ instrumentedViews: 1, measuredViews: 0, missingViews: 1, averageVisibleMs: null });
  });

  it("merges covered sample counts before deriving weighted averages and rates", () => {
    const q = query();
    const one = aggregateEngagementEvents(
      [pv(1, T0, "/a", `pv_${"a".repeat(32)}`)],
      [update(2, T0 + 1_000, `pv_${"a".repeat(32)}`, "/a", 1, 10_000, 100, true)],
      q,
    );
    const two = aggregateEngagementEvents(
      [pv(3, T0, "/a", `pv_${"b".repeat(32)}`), pv(4, T0, "/a")],
      [update(5, T0 + 1_000, `pv_${"b".repeat(32)}`, "/a", 1, 20_000, 50, true)],
      q,
    );
    const merged = mergeEngagementParts([one, two]);
    expect(engagementMetrics(merged.summary)).toMatchObject({
      pageviews: 3,
      measuredViews: 2,
      measuredCoverage: 66.666667,
      averageVisibleMs: 15_000,
      averageMaxDepth: 75,
    });
  });

  it("binds cursors to the query and scope and preserves the first page window", () => {
    const now = T0 + 2 * HOUR;
    const parsed = parseEngagementReportQuery(new URLSearchParams({ range: "2h", interval: "1h", limit: "10" }), now);
    if (typeof parsed === "string") throw new Error(parsed);
    const cursor = encodeEngagementCursor(20, parsed, '["site"]');
    expect(decodeEngagementCursor(cursor, parsed, '["site"]')).toEqual({ offset: 20, from: parsed.from, to: parsed.to });
    expect(decodeEngagementCursor(cursor, parsed, '["other"]')).toBe("cursor belongs to a different engagement report query");
    expect(decodeEngagementCursor(cursor, { ...parsed, limit: 20 }, '["site"]')).toBe("cursor belongs to a different engagement report query");
    expect(decodeEngagementCursor("wr_1_00000000_1_2", parsed, '["site"]')).toBe("cursor is not an engagement-report cursor");
  });
});
