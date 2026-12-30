import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  REPORT_LIMITS,
  ReportError,
  aggregateWebReportEvents,
  decodeReportCursor,
  encodeReportCursor,
  mergeWebReportParts,
  parseWebReportQuery,
  reportMetrics,
  reportPieceMiddle,
  reportPieces,
  reportPointStarts,
  sortWebReportRows,
  webReportFields,
  type WebReportEventRow,
  type WebReportFields,
  type WebReportQuery,
} from "../src/report";
import { Store, webReportScanSql } from "../src/store";
import { parseBatch } from "../src/validate";
import type { WebContext } from "../src/web";
import { memorySql, memoryTransaction } from "./memory-store";

const T0 = Date.UTC(2026, 2, 8, 0, 0, 0); // 2026-03-08T00:00:00Z, at a DST transition in several zones
const HOUR = 3_600_000;

function web(extra: Partial<WebContext> = {}): WebContext {
  return {
    host: "shop.example",
    path: "/pricing",
    route: "/pricing",
    referrerHost: "google.com",
    source: "google",
    channel: "organic",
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

function pv(id: number, ts: number, visitor: string | null, extra: Partial<WebContext> = {}, props: WebReportEventRow["props"] = null, distinctId: string | null = null): WebReportEventRow {
  return { id, ts, distinctId, visitor, props, web: web(extra) };
}

function rowCounts<T extends { key: string; values: ("x" | "z" | "a")[] | string[]; dimensions: Record<string, string>; pageviews: number; visitors: number }>(row: T) {
  return { visits: 0, visitPageviews: 0, visitDurationMs: 0, bouncedVisits: 0, views_per_visit: null, visit_duration: null, bounce_rate: null, ...row };
}

function query(input: Record<string, string>, now = T0 + 2 * 24 * HOUR): WebReportQuery {
  const parsed = parseWebReportQuery(new URLSearchParams(input), now);
  if (typeof parsed === "string") throw new Error(parsed);
  return parsed;
}

function fixture(): WebReportEventRow[] {
  // Visitor A sees two pages; visitor B sees one.
  return [
    pv(1, T0 + HOUR, "visitor-a", { path: "/pricing", source: "google", channel: "organic", utmCampaign: "launch" }),
    pv(2, T0 + HOUR + 60_000, "visitor-a", { path: "/docs", source: "google", channel: "organic", utmCampaign: "launch" }),
    pv(3, T0 + HOUR + 120_000, "visitor-b", { path: "/pricing", source: "direct", channel: "direct", referrerHost: null }),
  ];
}

describe("web report aggregation", () => {
  it("breaks down by city, browser version and OS version, with older events under Unknown", () => {
    const rows = [
      pv(1, T0 + HOUR, "visitor-a", { city: "Berlin", browserVersion: "Chrome 126", osVersion: "Windows 10/11" }),
      pv(2, T0 + HOUR, "visitor-b", { city: "Berlin", browserVersion: "Chrome 125", osVersion: "iOS 17.5" }),
      pv(3, T0 + HOUR, "visitor-c"),
    ];
    const by = (dimension: string, filters?: object) => {
      const report = aggregateWebReportEvents(rows, query({ range: "24h", by: dimension, ...(filters ? { filters: JSON.stringify(filters) } : {}) }, T0 + 2 * HOUR));
      return Object.fromEntries(report.rows.map((r) => [Object.values(r.dimensions).join(), r.pageviews]));
    };
    expect(by("city")).toEqual({ Berlin: 2, Unknown: 1 });
    expect(by("browser_version")).toEqual({ "Chrome 126": 1, "Chrome 125": 1, Unknown: 1 });
    expect(by("os_version")).toEqual({ "Windows 10/11": 1, "iOS 17.5": 1, Unknown: 1 });
    expect(by("city", { browserVersion: "Chrome 126" })).toEqual({ Berlin: 1 });
  });

  it("counts the acceptance fixture independently as views and visitors", () => {
    const q = query({ from: new Date(T0).toISOString(), to: new Date(T0 + 2 * HOUR).toISOString(), interval: "1h", metrics: "pageviews,visitors", by: "source" });
    const part = aggregateWebReportEvents(fixture(), q);
    expect(part.summary).toMatchObject({ pageviews: 3, visitors: 2 });
    expect(part.points.map((p) => [p.pageviews, p.visitors])).toEqual([
      [0, 0],
      [3, 2],
    ]);
    expect(part.rows.map((r) => [r.dimensions.source, r.pageviews, r.visitors])).toEqual([
      ["google", 2, 1],
      ["direct", 1, 1],
    ]);

    const pathQuery = query({ from: new Date(T0).toISOString(), to: new Date(T0 + 2 * HOUR).toISOString(), interval: "1h", metrics: "pageviews,visitors", by: "pathname" });
    const byPath = aggregateWebReportEvents(fixture(), pathQuery);
    expect(byPath.summary).toMatchObject({ pageviews: 3, visitors: 2 });
    expect(sortWebReportRows(byPath.rows, pathQuery).map((r) => [r.dimensions.pathname, r.pageviews, r.visitors])).toEqual([
      ["/pricing", 2, 2],
      ["/docs", 1, 1],
    ]);
  });

  it("filters exact source, campaign and property values within the same $pv scope", () => {
    const rows = [
      ...fixture(),
      pv(4, T0 + HOUR + 180_000, "visitor-c", { source: "newsletter", channel: "email", utmSource: "newsletter", utmMedium: "email", utmCampaign: "launch" }, { variant: "blue" }),
    ];
    const params = {
      from: new Date(T0).toISOString(),
      to: new Date(T0 + 2 * HOUR).toISOString(),
      interval: "1h",
      by: "utm_campaign,pathname",
      filters: JSON.stringify({ source: "google", utm_campaign: "launch" }),
    };
    const google = aggregateWebReportEvents(rows, query(params));
    expect(google.summary).toMatchObject({ pageviews: 2, visitors: 1 });
    expect(google.rows.map((r) => [r.dimensions.utm_campaign, r.dimensions.pathname, r.pageviews])).toEqual([
      ["launch", "/pricing", 1],
      ["launch", "/docs", 1],
    ]);

    const prop = aggregateWebReportEvents(rows, query({ ...params, by: "prop:variant", filters: JSON.stringify({ "prop:variant": "blue" }) }));
    expect(prop.summary).toMatchObject({ pageviews: 1, visitors: 1 });
    expect(prop.rows[0]).toMatchObject({ dimensions: { "prop:variant": "blue" }, pageviews: 1, visitors: 1 });

    const landing = aggregateWebReportEvents(
      [pv(5, T0 + HOUR, "visitor-d", {}, { landing: true }), pv(6, T0 + HOUR + 1, "visitor-e", {}, { landing: false })],
      query({ ...params, by: "prop:landing", filters: JSON.stringify({ "prop:landing": true }) }),
    );
    expect(landing.summary.pageviews).toBe(1);
    expect(landing.rows[0]!.dimensions["prop:landing"]).toBe(true);
  });

  it("keeps custom-property scalar types distinct in groups and exact filters", () => {
    const rows = [
      pv(1, T0 + 1, "visitor-a", {}, { value: "1" }),
      pv(2, T0 + 2, "visitor-b", {}, { value: 1 }),
      pv(3, T0 + 3, "visitor-c", {}, { value: "true" }),
      pv(4, T0 + 4, "visitor-d", {}, { value: true }),
    ];
    const params = { from: new Date(T0).toISOString(), to: new Date(T0 + HOUR).toISOString(), by: "prop:value" };
    const q = query(params);
    const part = aggregateWebReportEvents(rows, q);
    expect(part.rows).toHaveLength(4);
    expect(sortWebReportRows(part.rows, q).map((row) => row.dimensions["prop:value"])).toEqual(["1", "true", 1, true]);

    const numeric = aggregateWebReportEvents(rows, query({ ...params, filters: JSON.stringify({ "prop:value": 1 }) }));
    expect(numeric.summary.pageviews).toBe(1);
    expect(numeric.rows[0]!.dimensions["prop:value"]).toBe(1);
    const string = aggregateWebReportEvents(rows, query({ ...params, filters: JSON.stringify({ "prop:value": "1" }) }));
    expect(string.summary.pageviews).toBe(1);
    expect(string.rows[0]!.dimensions["prop:value"]).toBe("1");
  });

  it("keeps delimiter-like property values in separate dimension combinations", () => {
    const params = { from: new Date(T0).toISOString(), to: new Date(T0 + HOUR).toISOString(), interval: "1h", metrics: "pageviews,visitors", by: "prop:first,prop:second" };
    const part = aggregateWebReportEvents(
      [
        pv(1, T0 + 1, "visitor-a", {}, { first: "x\u0001y", second: "z" }),
        pv(2, T0 + 2, "visitor-b", {}, { first: "x", second: "y\u0001z" }),
      ],
      query(params),
    );
    expect(part.rows).toHaveLength(2);
    expect(part.rows.every((row) => row.pageviews === 1)).toBe(true);

    const exact = aggregateWebReportEvents(
      [pv(3, T0 + 3, "visitor-c", {}, { first: "x\u0001y", second: "z" }), pv(4, T0 + 4, "visitor-d", {}, { first: "x", second: "y\u0001z" })],
      query({ ...params, filters: JSON.stringify({ "prop:first": "x\u0001y" }) }),
    );
    expect(exact.summary.pageviews).toBe(1);
    expect(exact.rows[0]!.dimensions["prop:first"]).toBe("x\u0001y");
  });

  it("groups missing built-in and property dimensions as Unknown and can filter them", () => {
    const missing: WebReportEventRow = { id: 9, ts: T0 + 1, distinctId: null, visitor: "v", props: null, web: null };
    const q = query({
      from: new Date(T0).toISOString(),
      to: new Date(T0 + HOUR).toISOString(),
      by: "pathname,utm_campaign",
      filters: JSON.stringify({ utm_campaign: null, pathname: "Unknown" }),
    });
    const part = aggregateWebReportEvents([missing], q);
    expect(part.summary.pageviews).toBe(1);
    expect(part.rows).toHaveLength(1);
    expect(part.rows[0]!.dimensions).toEqual({ pathname: "Unknown", utm_campaign: "Unknown" });
    const prop = aggregateWebReportEvents([missing], query({ from: new Date(T0).toISOString(), to: new Date(T0 + HOUR).toISOString(), by: "prop:variant" }));
    expect(prop.rows[0]!.dimensions).toEqual({ "prop:variant": "Unknown" });
  });

  it("sorts metric ties deterministically and pages them with a stable query-bound cursor", () => {
    const q = query({ from: new Date(T0).toISOString(), to: new Date(T0 + 2 * HOUR).toISOString(), by: "source", limit: "1" });
    const part = aggregateWebReportEvents(fixture(), q);
    const sorted = sortWebReportRows(part.rows, q);
    expect(sorted.map((r) => [r.dimensions.source, r.pageviews])).toEqual([
      ["google", 2],
      ["direct", 1],
    ]);

    const tied = sortWebReportRows(
      [
        rowCounts({ key: '["z"]', values: ["z"], dimensions: { source: "z" }, pageviews: 1, visitors: 1 }),
        rowCounts({ key: '["a"]', values: ["a"], dimensions: { source: "a" }, pageviews: 1, visitors: 1 }),
      ],
      q,
    );
    expect(tied.map((r) => r.dimensions.source)).toEqual(["a", "z"]);

    const cursor = encodeReportCursor(1, q);
    expect(decodeReportCursor(cursor, q)).toEqual({ offset: 1, from: q.from, to: q.to, asOf: q.asOf });
    expect(decodeReportCursor(cursor, query({ from: String(T0), to: String(T0 + 2 * HOUR), by: "source", limit: "1" }))).toEqual({ offset: 1, from: q.from, to: q.to, asOf: q.asOf });
    expect(decodeReportCursor(cursor, query({ from: new Date(T0).toISOString(), to: new Date(T0 + 2 * HOUR).toISOString(), by: "source", limit: "2" }))).toBe(
      "cursor belongs to a different report query",
    );
    const numericFilter = query({ from: new Date(T0).toISOString(), to: new Date(T0 + 2 * HOUR).toISOString(), by: "prop:value", filters: JSON.stringify({ "prop:value": 1 }) });
    const numericCursor = encodeReportCursor(1, numericFilter);
    expect(decodeReportCursor(numericCursor, numericFilter)).toEqual({ offset: 1, from: numericFilter.from, to: numericFilter.to, asOf: numericFilter.asOf });
    expect(
      decodeReportCursor(
        numericCursor,
        query({ from: new Date(T0).toISOString(), to: new Date(T0 + 2 * HOUR).toISOString(), by: "prop:value", filters: JSON.stringify({ "prop:value": "1" }) }),
      ),
    ).toBe("cursor belongs to a different report query");
    expect(decodeReportCursor("not-a-cursor", q)).toBe("cursor is not a web-report cursor");
  });

  it("aligns points to fixed-offset boundaries across a DST transition date", () => {
    const q = query({ from: new Date(T0).toISOString(), to: new Date(T0 + 2 * 24 * HOUR).toISOString(), interval: "1d", tz: "-05:00" });
    expect(q.offsetMinutes).toBe(-300);
    expect(reportPointStarts(q).map((t) => new Date(t).toISOString())).toEqual([
      "2026-03-07T05:00:00.000Z",
      "2026-03-08T05:00:00.000Z",
      "2026-03-09T05:00:00.000Z",
    ]);
    const part = aggregateWebReportEvents(
      [pv(1, Date.parse("2026-03-08T04:59:59.000Z"), "v"), pv(2, Date.parse("2026-03-08T05:00:00.000Z"), "v")],
      q,
    );
    expect(part.points.map((p) => p.pageviews)).toEqual([1, 1, 0]);
  });

  it("follows IANA timezone day boundaries across a DST transition", () => {
    const q = query({ from: new Date(T0).toISOString(), to: new Date(T0 + 2 * 24 * HOUR).toISOString(), interval: "1d", timezone: "America/New_York" });
    expect(q.timezone).toBe("America/New_York");
    expect(q.offsetMinutes).toBe(-300);
    expect(reportPointStarts(q).map((t) => new Date(t).toISOString())).toEqual([
      "2026-03-07T05:00:00.000Z",
      "2026-03-08T05:00:00.000Z",
      "2026-03-09T04:00:00.000Z",
    ]);
    const part = aggregateWebReportEvents(
      [pv(1, Date.parse("2026-03-09T03:59:59.000Z"), "v"), pv(2, Date.parse("2026-03-09T04:00:00.000Z"), "v")],
      q,
    );
    expect(part.points.map((p) => p.pageviews)).toEqual([0, 1, 1]);
  });

  it("follows IANA timezone day boundaries when DST ends", () => {
    const q = query({ from: "2026-10-31T04:00:00Z", to: "2026-11-03T05:00:00Z", interval: "1d", timezone: "America/New_York" });
    expect(reportPointStarts(q).map((t) => new Date(t).toISOString())).toEqual([
      "2026-10-31T04:00:00.000Z",
      "2026-11-01T04:00:00.000Z",
      "2026-11-02T05:00:00.000Z",
    ]);
    const part = aggregateWebReportEvents(
      [
        pv(1, Date.parse("2026-11-01T03:59:59.000Z"), "v"),
        pv(2, Date.parse("2026-11-01T04:00:00.000Z"), "v"),
        pv(3, Date.parse("2026-11-02T04:59:59.000Z"), "v"),
        pv(4, Date.parse("2026-11-02T05:00:00.000Z"), "v"),
      ],
      q,
    );
    expect(part.points.map((p) => p.pageviews)).toEqual([1, 2, 1]);
  });

  it("starts the day at the transition when local midnight is skipped", () => {
    const q = query({ from: "2018-11-04T00:00:00Z", to: "2018-11-04T05:00:00Z", interval: "1d", timezone: "America/Sao_Paulo" });
    const transition = Date.parse("2018-11-04T03:00:00Z");
    expect(reportPointStarts(q)).toEqual([Date.parse("2018-11-03T03:00:00Z"), transition]);
    expect(reportPointStarts({ ...q, to: transition - 30 * 60_000 })).toEqual([Date.parse("2018-11-03T03:00:00Z")]);
    const part = aggregateWebReportEvents([pv(1, transition - 30 * 60_000, "v"), pv(2, transition + 30 * 60_000, "v")], q);
    expect(part.points.map((p) => p.pageviews)).toEqual([1, 1]);
  });

  it("uses the first occurrence of a repeated local midnight", () => {
    const q = query({ from: "2020-11-01T03:00:00Z", to: "2020-11-01T07:00:00Z", interval: "1d", timezone: "America/Havana" });
    expect(reportPointStarts(q)).toEqual([Date.parse("2020-10-31T04:00:00Z"), Date.parse("2020-11-01T04:00:00Z")]);
  });

  it("does not emit a daily point for a skipped civil date", () => {
    const q = query({ from: "2011-12-30T09:00:00Z", to: "2011-12-30T12:00:00Z", interval: "1d", timezone: "Pacific/Apia" });
    expect(reportPointStarts(q)).toEqual([Date.parse("2011-12-29T10:00:00Z"), Date.parse("2011-12-30T10:00:00Z")]);
  });

  it("counts daily-salted anonymous visitor hashes as presented and distinctIds once in scope", () => {
    const q = query({ from: new Date(T0).toISOString(), to: new Date(T0 + 2 * HOUR).toISOString(), interval: "1h" });
    const part = aggregateWebReportEvents(
      [
        pv(1, T0 + 1, "anon-day-one"),
        pv(2, T0 + 2, "anon-day-one"),
        pv(3, T0 + 3, "anon-day-two"),
        pv(4, T0 + 4, "ignored-hash", {}, null, "user-1"),
        pv(5, T0 + 5, "ignored-hash", {}, null, "user-1"),
      ],
      q,
    );
    // Two different daily salts are two anonymous visitors; the identified person is one.
    expect(part.summary).toMatchObject({ pageviews: 5, visitors: 3 });
  });

  it("adds per-bucket visitor counts and rejects too many merged dimension combinations", () => {
    const q = query({ from: new Date(T0).toISOString(), to: new Date(T0 + HOUR).toISOString(), by: "pathname" });
    const a = aggregateWebReportEvents([pv(1, T0 + 1, "same-person", { path: "/a" })], q);
    const b = aggregateWebReportEvents([pv(1, T0 + 2, "same-person", { path: "/a" }), pv(2, T0 + 3, "other", { path: "/b" })], q);
    const merged = mergeWebReportParts([a, b]);
    expect(merged.summary).toMatchObject({ pageviews: 3, visitors: 3 });
    expect(merged.rows.find((r) => r.dimensions.pathname === "/a")).toMatchObject({ pageviews: 2, visitors: 2 });

    const many = Array.from({ length: REPORT_LIMITS.maxGroups + 1 }, (_, i) => pv(i + 1, T0 + i, `v${i}`, { path: `/p${i}` }));
    expect(() => aggregateWebReportEvents(many, q)).toThrow(ReportError);
    expect(() => aggregateWebReportEvents(many, q)).toThrow(/dimension combinations/);

    const half = Math.floor(REPORT_LIMITS.maxGroups / 2);
    const firstHalf = aggregateWebReportEvents(many.slice(0, half), q);
    const secondHalf = aggregateWebReportEvents(many.slice(half), q);
    expect(() => mergeWebReportParts([firstHalf, secondHalf])).toThrow(ReportError);
  });
});

describe("web report query parsing", () => {
  it("accepts aliases and validates dimensions, filters, metrics and pagination bounds", () => {
    const q = query({ range: "24h", interval: "hour", metrics: "visitors", by: "host,campaign", filters: JSON.stringify({ referrer_host: "news.example" }), limit: "100" });
    expect(q.metrics).toEqual(["visitors"]);
    expect(q.dimensions.map((d) => d.canonical)).toEqual(["hostname", "utm_campaign"]);
    expect(q.filters[0]).toMatchObject({ value: "news.example" });
    expect(q.limit).toBe(100);
    expect(query({ filters: JSON.stringify({ "prop:empty": "" }) }).filters[0]!.value).toBe("");
    expect(query({ filters: JSON.stringify({ "prop:long": "x".repeat(REPORT_LIMITS.maxFilterValueLength) }) }).filters[0]!.value).toHaveLength(REPORT_LIMITS.maxFilterValueLength);
    expect(parseWebReportQuery(new URLSearchParams({ filters: JSON.stringify({ "prop:long": "x".repeat(REPORT_LIMITS.maxFilterValueLength + 1) }) }), T0)).toEqual(
      expect.stringMatching(/at most/),
    );

    for (const [input, message] of [
      [{ by: "nope" }, /Unknown dimension/],
      [{ by: "source,channel,path" }, /at most two dimensions/],
      [{ metrics: "sessions" }, /Unknown metric/],
      [{ limit: "101" }, /limit must be/],
      [{ filters: "{bad" }, /JSON object/],
      [{ tz: "+24:00" }, /tz must be/],
      [{ timezone: "Etc/Unknown" }, /IANA timezone/],
    ] as const) {
      const parsed = parseWebReportQuery(new URLSearchParams(input), T0);
      expect(parsed).toEqual(expect.stringMatching(message));
    }
  });
});


describe("raw web-report scan", () => {
  it("reads only bounded $pv rows in time order and its plan uses the name/time index", () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), memoryTransaction(db));
    store.initialize("hash", T0, `gen_${"c".repeat(32)}`);
    const parsed = parseBatch(
      [
        { name: "$pv", ip: "203.0.113.10", ts: T0 + 3, distinctId: "user-a", web: { url: "https://shop.example/a?utm_source=google" }, props: { variant: "a" } },
        { name: "signup", ts: T0 + 2 },
        { name: "$pv", ip: "203.0.113.11", ts: T0 + 1, web: { url: "https://shop.example/b" } },
        { name: "$pv", ip: "203.0.113.10", ts: T0 + 2, web: { url: "https://shop.example/c" } },
      ],
      T0,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    store.insert(parsed.events, T0, true, ["va", null, "vb", "va"]);

    const fields: WebReportFields = { web: ["path", "utmSource", "source"], props: ["variant"], visitors: true };
    const maxBytes = REPORT_LIMITS.maxScanBytesPerBucket;
    const scan = store.webReportEvents({ from: T0, to: T0 + 4, limit: 10, maxBytes, fields });
    expect(scan.truncated).toBe(false);
    expect(scan.events.map((e) => [e.ts, e.web?.path, e.visitor])).toEqual([
      [T0 + 1, "/b", "vb"],
      [T0 + 2, "/c", "va"],
      [T0 + 3, "/a", "va"],
    ]);
    expect(scan.events[2]).toMatchObject({ distinctId: "user-a", props: { variant: "a" }, web: { utmSource: "google", source: "google" } });

    const bounded = store.webReportEvents({ from: T0, to: T0 + 4, limit: 2, maxBytes, fields });
    expect(bounded.truncated).toBe(true);
    expect(bounded.events).toHaveLength(2);

    const plan = db.prepare(`EXPLAIN QUERY PLAN ${webReportScanSql(fields)}`).all("$.path", "$.utmSource", "$.source", "$.variant", "$pv", T0, T0 + 4, 3) as { detail: string }[];
    expect(plan.some((row) => row.detail.includes("events_name_ts") && row.detail.startsWith("SEARCH events"))).toBe(true);

    db.prepare(
      `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
       INSERT INTO events (ts, received_at, name) SELECT x, x, '$pv' FROM seq`,
    ).run(REPORT_LIMITS.maxScanEventsPerBucket + 1);
    expect(store.webReportEvents({ from: 0, to: REPORT_LIMITS.maxScanEventsPerBucket + 2, limit: REPORT_LIMITS.maxScanEventsPerBucket, maxBytes, fields }).truncated).toBe(true);
  });

  it("closes a partially consumed raw scan cursor", () => {
    const db = new DatabaseSync(":memory:");
    const inner = memorySql(db);
    let closes = 0;
    const sql = {
      exec<T>(query: string, ...bindings: unknown[]) {
        const cursor = inner.exec<T>(query, ...bindings);
        return {
          toArray: () => cursor.toArray(),
          [Symbol.iterator]: () => cursor[Symbol.iterator](),
          close: () => {
            closes += 1;
          },
        };
      },
    };
    const store = new Store(sql, memoryTransaction(db));
    store.initialize("hash", T0, `gen_${"c".repeat(32)}`);
    db.prepare(`INSERT INTO events (ts, received_at, name) VALUES (?, ?, '$pv'), (?, ?, '$pv')`).run(T0, T0, T0 + 1, T0 + 1);
    const scan = store.webReportEvents({ from: T0, to: T0 + 2, limit: 1, maxBytes: REPORT_LIMITS.maxScanBytesPerBucket, fields: { web: [], props: [], visitors: false } });
    expect(scan.truncated).toBe(true);
    expect(closes).toBe(1);
  });

  it("returns only the fields a report reads and stops at the byte budget", () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), memoryTransaction(db));
    store.initialize("hash", T0, `gen_${"c".repeat(32)}`);
    const props = { plan: true, seats: 3, unused: "x".repeat(400) };
    const parsed = parseBatch(
      Array.from({ length: 3 }, (_, i) => ({ name: "$pv", ip: "203.0.113.10", ts: T0 + i, distinctId: "user-a", web: { url: "https://shop.example/a" }, props })),
      T0,
    );
    if (!parsed.ok) throw new Error("invalid fixture");
    store.insert(parsed.events, T0, true, ["va", "va", "va"]);

    const q = query({ metrics: "pageviews", by: "pathname,prop:plan", filters: JSON.stringify({ "prop:seats": 3 }) });
    const fields = webReportFields(q);
    const scan = (maxBytes: number) => store.webReportEvents({ from: T0, to: T0 + 3, limit: 10, maxBytes, fields });
    const { events, bytes, truncated } = scan(REPORT_LIMITS.maxScanBytesPerBucket);
    expect(truncated).toBe(false);
    expect(events[0]).toEqual({ id: 1, ts: T0, distinctId: null, visitor: null, web: { path: "/a" }, props: { plan: true, seats: 3 } });
    expect(bytes).toBeGreaterThanOrEqual(JSON.stringify(events).length);
    expect(scan(bytes).truncated).toBe(false);
    expect(scan(bytes - 1)).toMatchObject({ truncated: true });
    expect(scan(bytes - 1).events).toHaveLength(2);
  });
});

describe("web reports over several days", () => {
  const DAY = 24 * HOUR;
  const read = (from: number, to: number) => query({ from: String(from), to: String(to), interval: "1d", metrics: "pageviews,visitors", by: "pathname", timezone: "America/New_York" });

  it("counts an identified visitor once up to 24 hours and once per UTC day beyond", () => {
    const events = [0, 1, 23, 25].map((hour, i) => pv(i + 1, T0 + 12 * HOUR + hour * HOUR, null, {}, null, "user-a"));
    expect(aggregateWebReportEvents(events, read(T0 + 12 * HOUR, T0 + 36 * HOUR)).summary.visitors).toBe(1);
    expect(aggregateWebReportEvents(events, read(T0, T0 + 2 * DAY)).summary).toMatchObject({ pageviews: 4, visitors: 2 });
  });

  it("gives the same report from pieces cut at UTC midnights as from one scan", () => {
    const events = Array.from({ length: 400 }, (_, i) => {
      const ts = T0 + i * 0.6 * HOUR;
      const day = Math.floor(ts / DAY);
      return i % 3 ? pv(i, ts, `${day}-v${i % 7}`, { path: `/p${i % 4}` }) : pv(i, ts, null, { path: `/p${i % 4}` }, null, `user-${i % 5}`);
    });
    const q = read(T0 + 5 * HOUR, T0 + 10 * DAY);
    const perDay = new Map<number, number>();
    for (const event of events) perDay.set(Math.floor(event.ts / DAY) * DAY, (perDay.get(Math.floor(event.ts / DAY) * DAY) ?? 0) + 1);
    const pieces = reportPieces(q.from, q.to, perDay, 100);
    expect(pieces.length).toBeGreaterThan(3);
    const merged = mergeWebReportParts(pieces.map((piece) => aggregateWebReportEvents(events.filter((event) => event.ts >= piece.from && event.ts < piece.to), q)));
    const whole = aggregateWebReportEvents(events, q);
    expect({ ...merged, rows: sortWebReportRows(merged.rows, q) }).toEqual({ ...whole, rows: sortWebReportRows(whole.rows, q) });
  });

  it("packs whole days up to the limit and splits only at UTC midnights", () => {
    const perDay = new Map([[T0, 40], [T0 + DAY, 50], [T0 + 2 * DAY, 500], [T0 + 4 * DAY, 100]]);
    const [from, to] = [T0 + HOUR, T0 + 5 * DAY - HOUR];
    expect(reportPieces(from, to, perDay, 100)).toEqual([
      { from, to: T0 + 2 * DAY },
      { from: T0 + 2 * DAY, to: T0 + 3 * DAY },
      { from: T0 + 3 * DAY, to },
    ]);
    expect(reportPieces(from, to, new Map(), 100)).toEqual([{ from, to }]);
    expect(reportPieceMiddle(from, to)).toBe(T0 + 2 * DAY);
    expect(reportPieceMiddle(T0 + HOUR, T0 + 2 * DAY)).toBe(T0 + DAY);
    expect(reportPieceMiddle(T0, T0 + DAY)).toBeNull();
    expect(reportPieceMiddle(T0 + HOUR, T0 + 2 * HOUR)).toBeNull();
  });
});

describe("web report rate output", () => {
  it("returns null rates with explicit zero denominators when there are no finalized visits", () => {
    const q = query({ metrics: "pageviews,visitors,visits,views_per_visit,visit_duration,bounce_rate" });
    const part = aggregateWebReportEvents([], q);
    expect(reportMetrics(q, part.summary)).toEqual({
      pageviews: 0,
      visitors: 0,
      visits: 0,
      views_per_visit: null,
      views_per_visit_numerator: 0,
      views_per_visit_denominator: 0,
      visit_duration: null,
      visit_duration_numerator: 0,
      visit_duration_denominator: 0,
      bounce_rate: null,
      bounce_rate_numerator: 0,
      bounce_rate_denominator: 0,
    });
  });
});

describe("web report input checks", () => {
  it("accepts only a cursor window the query could have had", () => {
    const now = T0 + 2 * 24 * HOUR;
    const tamper = (q: WebReportQuery, change: { from?: number; to?: number }) => encodeReportCursor(20, q).replace(/_[^_]+_[^_]+_[^_]+$/, `_${q.asOf.toString(36)}_${(change.from ?? q.from).toString(36)}_${(change.to ?? q.to).toString(36)}`);
    const relative = query({ range: "1h" }, now);
    const later = query({ range: "1h" }, now + HOUR);
    expect(decodeReportCursor(encodeReportCursor(20, relative), later)).toEqual({ offset: 20, from: relative.from, to: relative.to, asOf: relative.asOf });
    expect(decodeReportCursor(tamper(relative, { from: relative.to - 80 * 24 * HOUR }), later)).toMatch(/does not match the report window/);

    const fixed = query({ from: String(T0), to: String(T0 + HOUR) }, now);
    expect(decodeReportCursor(encodeReportCursor(20, fixed), fixed)).toMatchObject({ from: T0, to: T0 + HOUR });
    expect(decodeReportCursor(tamper(fixed, { from: T0 - HOUR, to: T0 }), fixed)).toMatch(/does not match the report window/);

    // With only `from` given the window grows with the clock, so its size is checked by arithmetic.
    const open = query({ from: String(T0), interval: "5m" }, now);
    expect(decodeReportCursor(encodeReportCursor(20, open), query({ from: String(T0), interval: "5m" }, now + HOUR))).toMatchObject({ from: T0, to: open.to });
    expect(decodeReportCursor(tamper(open, { to: T0 + 3000 * 24 * HOUR }), open)).toMatch(/At most 2000 points/);
  });

  it("reads only an event's own properties", () => {
    const events = [pv(1, T0, "a", {}, { plan: "pro" }), pv(2, T0 + 1, "b", {}, { constructor: "own" })];
    const q = query({ from: String(T0), to: String(T0 + HOUR), by: "prop:constructor" });
    expect(aggregateWebReportEvents(events, q).rows.map((r) => r.dimensions["prop:constructor"])).toEqual(["Unknown", "own"]);
    const none = query({ from: String(T0), to: String(T0 + HOUR), filters: JSON.stringify({ "prop:constructor": null }) });
    expect(aggregateWebReportEvents(events, none).summary.pageviews).toBe(1);
  });

  it("refuses times no date can hold", () => {
    for (const input of ["to=9000000000000000&range=1h", "from=9000000000000000&to=9000000000000001", "to=-8640000000000000&range=1h", "to=8640000000000000&range=1h"]) {
      expect(parseWebReportQuery(new URLSearchParams(input), T0)).toMatch(/must be milliseconds since the epoch/);
    }
  });
});
