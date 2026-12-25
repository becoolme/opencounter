import { describe, expect, it } from "vitest";
import {
  chiSquareSurvival,
  compareProportions,
  experimentResults,
  normalCdf,
  parseExperimentCreate,
  parseExperimentPatch,
  requiredUnitsPerVariant,
  sampleRatioMismatch,
  type Experiment,
} from "../src/experiments";
import { DAY, HOUR } from "../src/store";
import { memoryStore } from "./memory-store";

const T0 = Date.UTC(2026, 11, 1);

describe("experiment parsing", () => {
  it("accepts variant keys or weighted variants and defaults the name to the key", () => {
    expect(parseExperimentCreate({ key: "checkout-cta", variants: ["control", { key: "green", weight: 3 }], goals: ["gl_a1"] })).toEqual({
      key: "checkout-cta",
      name: "checkout-cta",
      variants: [
        { key: "control", weight: 1 },
        { key: "green", weight: 3 },
      ],
      goalIds: ["gl_a1"],
    });
  });

  it("rejects bad shapes with a readable message", () => {
    expect(parseExperimentCreate({ key: "x", variants: ["only"], goals: ["gl_a"] })).toMatch(/variants must be a list of 2-5/);
    expect(parseExperimentCreate({ key: "x", variants: ["a", "a"], goals: ["gl_a"] })).toBe('variant "a" is listed twice');
    expect(parseExperimentCreate({ key: "x", variants: ["a", { key: "b", weight: 0 }], goals: ["gl_a"] })).toMatch(/weights/);
    expect(parseExperimentCreate({ key: "-x", variants: ["a", "b"], goals: ["gl_a"] })).toMatch(/^key must be/);
    expect(parseExperimentCreate({ key: "x", variants: ["a", "b"], goals: [] })).toMatch(/^goals must list 1-5/);
    expect(parseExperimentCreate({ key: "x", variants: ["a", "b"], goals: ["gl_a", "gl_a"] })).toBe("goals must not repeat a goal");
    expect(parseExperimentCreate({ key: "x", variants: ["a", "b"], goals: ["gl_a"], status: "running" })).toBe('Unknown field "status"');
  });

  it("patches only what is sent and checks the status value", () => {
    expect(parseExperimentPatch({ status: "running" })).toEqual({ status: "running" });
    expect(parseExperimentPatch({ status: "draft" })).toBe('status must be "running" or "stopped"');
    expect(parseExperimentPatch({})).toMatch(/must change/);
  });
});

describe("experiment statistics", () => {
  it("computes the normal and chi-square tails", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 7);
    expect(normalCdf(1.959963984540054)).toBeCloseTo(0.975, 6);
    expect(chiSquareSurvival(3.841458820694124, 1)).toBeCloseTo(0.05, 6);
    expect(chiSquareSurvival(5.991464547107979, 2)).toBeCloseTo(0.05, 6);
  });

  it("compares two proportions with a pooled z-test and an unpooled interval", () => {
    const result = compareProportions(1000, 100, 1000, 130)!;
    expect(result.difference).toBeCloseTo(0.03, 10);
    expect(result.lift).toBeCloseTo(0.3, 10);
    // z = 0.03 / sqrt(0.115 * 0.885 * 2 / 1000) = 2.1083
    expect(result.pValue).toBeCloseTo(0.035, 3);
    expect(result.differenceInterval[0]).toBeCloseTo(0.03 - 1.96 * Math.sqrt((0.1 * 0.9 + 0.13 * 0.87) / 1000), 3);
    expect(result.liftInterval![0]).toBeCloseTo(result.differenceInterval[0] / 0.1, 10);
    expect(compareProportions(0, 0, 10, 1)).toBeNull();
  });

  it("flags a sample ratio mismatch only when it is very unlikely", () => {
    expect(sampleRatioMismatch([5000, 5100], [1, 1]).mismatch).toBe(false);
    expect(sampleRatioMismatch([5000, 5600], [1, 1]).mismatch).toBe(true);
    expect(sampleRatioMismatch([2500, 7500], [1, 3]).mismatch).toBe(false);
    expect(sampleRatioMismatch([0, 0], [1, 1])).toEqual({ pValue: null, mismatch: false });
  });

  it("estimates the units each variant needs", () => {
    // 10% baseline, detect 10% relative lift (to 11%) at alpha 0.05 and power 0.8: about 14,750 per variant.
    const n = requiredUnitsPerVariant(0.1, 0.1)!;
    expect(n).toBeGreaterThan(14_000);
    expect(n).toBeLessThan(15_500);
    expect(requiredUnitsPerVariant(0, 0.1)).toBeNull();
  });
});

describe("experiment storage", () => {
  const input = { key: "cta", name: "CTA", variants: [{ key: "control", weight: 1 }, { key: "green", weight: 1 }], goalIds: ["gl_signup"] };

  it("moves draft to running to stopped and locks the variants once running", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    const created = store.createExperiment("ex_one", input, T0) as Experiment;
    expect(created).toMatchObject({ status: "draft", startedAt: null });
    expect(store.createExperiment("ex_two", input, T0)).toBe("exists");
    expect(store.updateExperiment("ex_one", { status: "stopped" }, T0)).toBe("transition");
    expect(store.updateExperiment("ex_one", { status: "running" }, T0 + 1000)).toMatchObject({ status: "running", startedAt: new Date(T0 + 1000).toISOString() });
    expect(store.updateExperiment("ex_one", { variants: input.variants }, T0 + 2000)).toBe("locked");
    expect(store.updateExperiment("ex_one", { name: "Renamed" }, T0 + 2000)).toMatchObject({ name: "Renamed" });
    expect(store.updateExperiment("ex_one", { status: "stopped" }, T0 + 3000)).toMatchObject({ status: "stopped", endedAt: new Date(T0 + 3000).toISOString() });
    expect(store.updateExperiment("ex_one", { status: "running" }, T0 + 4000)).toBe("transition");
    expect(store.deleteExperiment("ex_one")).toBe(true);
    expect(store.getExperiment("ex_one")).toBeNull();
  });

  it("counts each unit once, keeps its first variant and counts each goal once per unit", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    store.createExperiment("ex_one", input, T0);
    const obs = (unit: string, variant: string, goalIds: string[] = []) => ({ experimentId: "ex_one", unit, variant, day: T0, goalIds });
    store.recordExperimentObservations([obs("u1", "control"), obs("u2", "green"), obs("u3", "green", ["gl_signup"])]);
    store.recordExperimentObservations([obs("u1", "control", ["gl_signup"]), obs("u1", "control", ["gl_signup"]), obs("u2", "control", ["gl_signup"])]);
    expect(store.experimentCounts("ex_one")).toEqual({ units: { control: 1, green: 2 }, conversions: { gl_signup: { control: 1, green: 1 } } });
    store.deleteExperiment("ex_one");
    expect(store.experimentCounts("ex_one")).toEqual({ units: {}, conversions: {} });
  });

  it("builds results per goal with the first variant as control", () => {
    const experiment: Experiment = {
      id: "ex_one",
      ...input,
      status: "running",
      startedAt: new Date(T0).toISOString(),
      endedAt: null,
      createdAt: new Date(T0).toISOString(),
      updatedAt: new Date(T0 + DAY).toISOString(),
    };
    const results = experimentResults(experiment, [], { units: { control: 1000, green: 1000 }, conversions: { gl_signup: { control: 100, green: 130 } } }) as any;
    expect(results.units).toEqual([
      { key: "control", weight: 1, units: 1000 },
      { key: "green", weight: 1, units: 1000 },
    ]);
    expect(results.sampleRatio.mismatch).toBe(false);
    expect(results.goals[0]).toMatchObject({ goal: "gl_signup", name: null, primary: true });
    expect(results.goals[0].variants[0]).toEqual({ key: "control", control: true, units: 1000, conversions: 100, rate: 0.1 });
    expect(results.goals[0].variants[1]).toMatchObject({ key: "green", control: false, rate: 0.13 });
    expect(results.goals[0].variants[1].lift).toBeCloseTo(0.3, 10);
  });
});
