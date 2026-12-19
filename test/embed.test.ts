import { describe, expect, it } from "vitest";
import { renderEmbed } from "../src/embed";
import type { SeriesPoint, SeriesResult } from "../src/store";

const T0 = Date.UTC(2026, 11, 9, 0, 0, 0);

function point(slot: number, total: number, submissionCount: number | null, extra: Partial<SeriesPoint> = {}): SeriesPoint {
  return {
    start: new Date(T0 + slot * 300_000).toISOString(),
    total,
    submissionCount,
    ok: 0,
    fail: 0,
    successRate: null,
    valueSum: 0,
    valueCount: 0,
    valueAvg: null,
    lastValue: null,
    uniques: null,
    timing: null,
    ...extra,
  };
}

function series(points: SeriesPoint[], summaryExtra: Partial<SeriesResult["summary"]> = {}): SeriesResult {
  const total = points.reduce((n, p) => n + p.total, 0);
  const submissions = points.reduce((n, p) => n + (p.submissionCount ?? 0), 0);
  return {
    type: "counter",
    mixed: false,
    kinds: [],
    interval: "5m",
    resolution: "5m",
    countsFrom: null,
    from: points[0]?.start ?? new Date(T0).toISOString(),
    to: new Date(T0 + points.length * 300_000).toISOString(),
    expectedIntervalMs: null,
    graceMs: null,
    lastSeenAt: null,
    staleAt: null,
    state: "unmonitored",
    points,
    summary: {
      total,
      submissionCount: submissions,
      ok: 0,
      fail: 0,
      successRate: null,
      valueSum: 0,
      valueCount: 0,
      valueAvg: null,
      lastValue: null,
      uniques: null,
      timing: null,
      ...summaryExtra,
    },
  };
}

function render(s: SeriesResult, extra: Partial<Parameters<typeof renderEmbed>[0]> = {}): string {
  return renderEmbed({
    series: s,
    name: null,
    metric: null,
    type: "line",
    theme: "light",
    transparent: false,
    title: null,
    color: null,
    refresh: 0,
    showSummary: true,
    offsetMinutes: 0,
    rangeLabel: "last 24h",
    ...extra,
  });
}

describe("embedded charts", () => {
  it("defaults an all-events chart to unweighted event entries rather than the increment total", () => {
    const html = render(series([point(0, 5_000_000, 1), point(1, 2, 2)]));
    expect(html).toContain('<div class="headline">3</div>');
    expect(html).toContain("events · last 24h");
    expect(html).not.toContain('<div class="headline">5M</div>');
  });

  it("keeps explicit and named totals visible under a neutral label", () => {
    const s = series([point(0, 5_000_000, 1), point(1, 2, 2)]);
    const explicit = render(s, { metric: "total" });
    expect(explicit).toContain('<div class="headline">5M</div>');
    expect(explicit).toContain("total · last 24h");

    const named = render(s, { name: "signup" });
    expect(named).toContain('<div class="headline">5M</div>');
    expect(named).toContain("total · last 24h");
  });

  it("marks partial and unavailable submission-count coverage instead of presenting it as exact", () => {
    const partial = render(series([point(0, 10, 1, { coverage: "partial" }), point(1, 2, 2)], { coverage: "partial" }));
    expect(partial).toContain('<div class="headline">≥ 3</div>');
    expect(partial).toContain("events · last 24h · 5 min · UTC · partial history");
    expect(partial).toContain("count is a lower bound");

    const unavailable = render(series([point(0, 10, null, { coverage: "unavailable" })], { submissionCount: null, coverage: "unavailable" }));
    expect(unavailable).toContain('<div class="headline">–</div>');
    expect(unavailable).toContain("events · last 24h · 5 min · UTC · count unavailable");
    expect(unavailable).toContain("count unavailable: historical rows do not record it");
  });
});
