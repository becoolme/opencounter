import { describe, expect, it } from "vitest";
import { applyRetention, clampRetention, defaultRetention, longestRetention, parseRetention } from "../src/retention";

describe("retention", () => {
  it("never keeps a coarser tier shorter than a finer one", () => {
    expect(defaultRetention(30)).toEqual({ raw: 30, "5m": 90, "1h": 400, "1d": null });
    expect(defaultRetention(90)).toEqual({ raw: 90, "5m": 90, "1h": 400, "1d": null });
    expect(defaultRetention(365)).toEqual({ raw: 365, "5m": 365, "1h": 400, "1d": null });
    expect(clampRetention({ raw: null, "5m": 7, "1h": 30, "1d": 60 })).toEqual({ raw: null, "5m": null, "1h": null, "1d": null });
    expect(clampRetention({ raw: 0, "5m": 7, "1h": 3, "1d": 60 })).toEqual({ raw: 0, "5m": 7, "1h": 7, "1d": 60 });
  });

  it("applies only the tiers an override sets", () => {
    const base = defaultRetention(30);
    expect(applyRetention(base, { "1h": 90 })).toEqual({ raw: 30, "5m": 90, "1h": 90, "1d": null });
    expect(applyRetention(base, { "5m": 500 })).toEqual({ raw: 30, "5m": 500, "1h": 500, "1d": null });
    expect(applyRetention(base, null)).toEqual(base);
  });

  it("takes the longest of each tier, forever winning", () => {
    expect(longestRetention([])).toBeNull();
    expect(
      longestRetention([
        { raw: 7, "5m": 30, "1h": 90, "1d": 365 },
        { raw: 30, "5m": 14, "1h": 90, "1d": null },
      ]),
    ).toEqual({ raw: 30, "5m": 30, "1h": 90, "1d": null });
  });

  it("checks settings bodies", () => {
    expect(parseRetention({})).toEqual({});
    expect(parseRetention({ raw: 0, "1d": null })).toEqual({ raw: 0, "1d": null });
    expect(parseRetention({ "1w": 3 })).toMatch(/Unknown tier/);
    expect(parseRetention({ "5m": 0 })).toMatch(/5m must be/);
    expect(parseRetention({ raw: 1.5 })).toMatch(/raw must be/);
    expect(parseRetention({ raw: "7" })).toMatch(/raw must be/);
    expect(parseRetention({ raw: 4000 })).toMatch(/raw must be/);
    expect(parseRetention({ "5m": 60, "1d": 30 })).toMatch(/1d must be kept at least as long as 5m/);
    expect(parseRetention({ "5m": null, "1h": 400 })).toMatch(/1h must be kept/);
    expect(parseRetention({ raw: 7, "1h": null })).toEqual({ raw: 7, "1h": null });
  });
});
