import { describe, expect, it } from "vitest";
import { DAY } from "../src/store";
import { buildDaily, buildProjects, daysOfMonth } from "../src/usage-daily";

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);

describe("usage breakdowns", () => {
  it("lists UTC calendar days, bounded by the month", () => {
    expect(daysOfMonth("2026-12")).toHaveLength(31);
    expect(daysOfMonth("2026-12")[0]).toBe("2026-12-01");
    expect(daysOfMonth("2026-12").at(-1)).toBe("2026-12-31");
    expect(daysOfMonth("2024-02")).toHaveLength(29);
    expect(daysOfMonth("2026-02")).toHaveLength(28);
  });

  it("splits monthly totals into UTC days and exposes unallocated legacy receipts", () => {
    const sinceWeb = Date.UTC(2026, 11, 15, 12);
    const sinceApi = Date.UTC(2026, 11, 16, 0);
    const daily = buildDaily(
      "2026-12",
      [
        { bucket: "web", events: 10, since: sinceWeb, days: [{ day: "2026-12-15", events: 3 }, { day: "2026-12-16", events: 4 }] },
        { bucket: "api", events: 2, since: sinceApi, days: [{ day: "2026-12-16", events: 2 }] },
      ],
      { events: 5, since: null, days: [{ day: "2026-12-10", events: 2 }] },
    );
    const at = (days: { day: string; events: number | null }[], day: string) => days.find((d) => d.day === day)!.events;

    // Days before tracking are null, never zero; the day tracking begins in has known receipts only.
    expect(at(daily.days, "2026-12-14")).toBeNull();
    expect(at(daily.days, "2026-12-15")).toBe(3);
    expect(daily.days.find((d) => d.day === "2026-12-15")!.partial).toBe(true);
    expect(at(daily.days, "2026-12-16")).toBe(6);
    // Deleted receipts with no daily rows could have fallen on any day, so those days are partial.
    expect(daily.days.find((d) => d.day === "2026-12-16")!.partial).toBe(true);
    // Once tracking exists, a day with no receipts is zero.
    expect(at(daily.days, "2026-12-20")).toBe(0);
    expect(daily.events).toBe(17);
    expect(daily.unallocated).toBe(8);
    expect(daily.availableFrom).toBe(new Date(sinceWeb).toISOString());

    const web = daily.buckets.find((b) => b.bucket === "web")!;
    expect(web).toMatchObject({ events: 10, unallocated: 3, availableFrom: new Date(sinceWeb).toISOString() });
    expect(at(web.days, "2026-12-15")).toBe(3);
    expect(at(web.days, "2026-12-16")).toBe(4);
    expect(at(daily.buckets.find((b) => b.bucket === "api")!.days, "2026-12-15")).toBeNull();
    // Deleted receipts without daily tracking stay in their own unallocated amount.
    expect(daily.deleted).toMatchObject({ events: 5, unallocated: 5, availableFrom: null });
    expect(daily.deleted.days.every((d) => d.events === null)).toBe(true);

    // Every part reconciles its monthly total with its days and unallocated amount.
    for (const part of [daily, ...daily.buckets, daily.deleted]) {
      expect(part.days.reduce((n, d) => n + (d.events ?? 0), 0) + part.unallocated).toBe(part.events);
    }
  });

  it("groups current projects, reattributes moved buckets and leaves missing ones unallocated", () => {
    const events = new Map([["web", 10], ["ios", 5], ["api", 2]]);
    const projects = [
      { name: "shop", buckets: ["web", "ios", "deleted-bucket"] },
      { name: "apps", buckets: ["api"] },
      { name: "empty", buckets: [] },
    ];
    expect(buildProjects(projects, events)).toEqual([
      { project: "shop", events: 15, buckets: [{ bucket: "ios", events: 5 }, { bucket: "web", events: 10 }] },
      { project: "apps", events: 2, buckets: [{ bucket: "api", events: 2 }] },
    ]);

    // Moving web to apps moves its whole month's total to apps.
    const moved = buildProjects(
      [{ name: "shop", buckets: ["ios"] }, { name: "apps", buckets: ["api", "web"] }],
      events,
      {
        month: "2026-12",
        byBucket: new Map([
          ["web", { events: 10, since: T0 + 14 * DAY, days: [{ day: "2026-12-15", events: 10 }] }],
          ["api", { events: 2, since: T0, days: [{ day: "2026-12-02", events: 2 }] }],
        ]),
      },
    );
    expect(moved[0]).toMatchObject({ project: "apps", events: 12, unallocated: 0, availableFrom: new Date(T0).toISOString() });
    expect(moved[0]!.days!.find((d) => d.day === "2026-12-15")!.events).toBe(10);
    expect(moved[1]).toMatchObject({ project: "shop", events: 5, unallocated: 5 });
  });
});
