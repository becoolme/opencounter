import { describe, expect, it } from "vitest";
import {
  bayesProportions,
  chiSquareSurvival,
  compareMeans,
  compareProportions,
  experimentResults,
  normalCdf,
  parseExperimentCreate,
  parseExperimentPatch,
  requiredUnitsPerVariant,
  sampleRatioMismatch,
  studentTTwoSided,
  tCritical975,
  wilsonInterval,
  EXPERIMENT_LIMITS,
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

  it("keeps the difference interval honest at 0% and 100% and with few units", () => {
    // Newcombe's hybrid score interval; a Wald interval gives [0, 0] and [1, 1] here.
    const none = compareProportions(1000, 0, 1000, 0)!;
    expect(none.differenceInterval[0]).toBeLessThan(-0.003);
    expect(none.differenceInterval[1]).toBeGreaterThan(0.003);
    const tiny = compareProportions(5, 0, 5, 5)!;
    expect(tiny.differenceInterval[0]).toBeCloseTo(0.3855, 3);
    expect(tiny.differenceInterval[1]).toBe(1);
    // Wilson 95% for 0/10 is [0, 0.2775]; for 5/10 [0.2366, 0.7634].
    expect(wilsonInterval(0, 10)[1]).toBeCloseTo(0.2775, 4);
    expect(wilsonInterval(5, 10)[0]).toBeCloseTo(0.2366, 4);
  });

  it("compares two proportions with a pooled z-test and a Newcombe interval", () => {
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

  it("computes Student's t tail and critical value", () => {
    expect(studentTTwoSided(2, 10)).toBeCloseTo(0.07339, 4);
    expect(studentTTwoSided(0, 5)).toBeCloseTo(1, 10);
    expect(tCritical975(1)).toBeCloseTo(12.706, 3);
    expect(tCritical975(10)).toBeCloseTo(2.228, 3);
    expect(tCritical975(1000)).toBeCloseTo(1.962, 3);
  });

  it("compares value per unit with Welch's t-test", () => {
    // Control: 4 units with values 0, 0, 2, 2; variant: 4 units with values 2, 2, 4, 4.
    const result = compareMeans({ units: 4, sum: 4, sumSquares: 8 }, { units: 4, sum: 12, sumSquares: 40 })!;
    expect(result.difference).toBe(2);
    expect(result.lift).toBe(2);
    // Each side's variance is 4/3; t = 2 / sqrt(2/3) with 6 degrees of freedom.
    expect(result.pValue).toBeCloseTo(studentTTwoSided(2 / Math.sqrt(2 / 3), 6), 10);
    expect(result.differenceInterval[0]).toBeCloseTo(2 - tCritical975(6) * Math.sqrt(2 / 3), 6);
    expect(compareMeans({ units: 1, sum: 1, sumSquares: 1 }, { units: 5, sum: 1, sumSquares: 1 })).toBeNull();
    expect(compareMeans({ units: 3, sum: 0, sumSquares: 0 }, { units: 3, sum: 0, sumSquares: 0 })).toMatchObject({ difference: 0, pValue: null, lift: null });
  });

  it("gives the chance to beat the control and the expected loss", () => {
    const even = bayesProportions(1000, 100, 1000, 100)!;
    expect(even.chanceToBeat).toBeCloseTo(0.5, 6);
    expect(even.expectedLoss).toBeGreaterThan(0);
    const better = bayesProportions(3000, 300, 3000, 330)!;
    // A Monte Carlo run of the exact Beta posteriors gives about 0.89 and 0.0004.
    expect(better.chanceToBeat).toBeGreaterThan(0.88);
    expect(better.chanceToBeat).toBeLessThan(0.91);
    expect(better.expectedLoss).toBeLessThan(even.expectedLoss);
    expect(bayesProportions(0, 0, 10, 1)).toBeNull();
  });

  it("computes the Bayesian numbers from the exact Beta posteriors", () => {
    // Checked by numeric integration of the two posteriors.
    const rare = bayesProportions(1000, 1, 1000, 6)!;
    expect(rare.chanceToBeat).toBeCloseTo(0.9651, 3);
    expect(rare.expectedLoss).toBeCloseTo(4.24e-5, 6);
    const small = bayesProportions(30, 1, 30, 0)!;
    expect(small.chanceToBeat).toBeCloseTo(0.2459, 3);
    expect(small.expectedLoss).toBeCloseTo(0.03869, 4);
    // Large counts take the normal approximation and stay sensible.
    const large = bayesProportions(200_000, 30_000, 200_000, 30_500)!;
    expect(large.chanceToBeat).toBeGreaterThan(0.98);
    expect(large.chanceToBeat).toBeLessThan(0.99);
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
    expect(store.experimentCounts("ex_one")).toMatchObject({ units: { control: 1, green: 2 }, conversions: { gl_signup: { control: 1, green: 1 } } });
    store.deleteExperiment("ex_one");
    expect(store.experimentCounts("ex_one")).toEqual({ units: {}, conversions: {}, values: {}, anonymousUnits: 0 });
  });

  it("stops adding new units at the per-experiment limit and still counts known units' conversions", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    store.createExperiment("ex_one", input, T0);
    const limit = EXPERIMENT_LIMITS.maxUnitsPerExperiment;
    const obs = (unit: string, variant: string, goalIds: string[] = []) => ({ experimentId: "ex_one", unit, variant, day: T0, goalIds });
    const batch = Array.from({ length: limit }, (_, i) => obs(`d:${i}`, i % 2 ? "green" : "control"));
    store.recordExperimentObservations(batch);
    store.recordExperimentObservations([obs("d:new", "green", ["gl_signup"]), obs("d:1", "green", ["gl_signup"])]);
    const counts = store.experimentCounts("ex_one");
    expect(counts.units.control! + counts.units.green!).toBe(limit);
    expect(counts.conversions).toEqual({ gl_signup: { green: 1 } });
  }, 120_000);

  it("reports how many units are anonymous", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    store.createExperiment("ex_one", input, T0);
    const obs = (unit: string, variant: string) => ({ experimentId: "ex_one", unit, variant, day: T0, goalIds: [] });
    store.recordExperimentObservations([obs("d:a", "control"), obs("v:b:control", "control"), obs("v:b:green", "green")]);
    expect(store.experimentCounts("ex_one")).toMatchObject({ units: { control: 2, green: 1 }, anonymousUnits: 2 });
  });

  it("refuses to delete or redefine a goal a started experiment measures, but allows renaming", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    store.createGoal("gl_signup", { name: "Signup", kind: "event", eventName: "signup", route: null, props: {} }, T0);
    store.createExperiment("ex_one", input, T0);
    // A draft does not hold the goal yet.
    expect(store.updateGoal("gl_signup", { eventName: "signup_done" }, T0)).toMatchObject({ eventName: "signup_done" });
    store.updateExperiment("ex_one", { status: "running" }, T0 + 1000);
    expect(store.deleteGoal("gl_signup")).toBe("in_use");
    expect(store.updateGoal("gl_signup", { eventName: "other" }, T0 + 2000)).toBe("in_use");
    expect(store.updateGoal("gl_signup", { name: "Sign-up" }, T0 + 2000)).toMatchObject({ name: "Sign-up", eventName: "signup_done" });
    store.deleteExperiment("ex_one");
    expect(store.deleteGoal("gl_signup")).toBe(true);
  });

  it("sums goal values per unit under its variant and keeps the squares of those sums", () => {
    const store = memoryStore();
    store.initialize("hash", T0 - HOUR);
    store.createExperiment("ex_one", input, T0);
    const obs = (unit: string, variant: string, value: number | null) => ({ experimentId: "ex_one", unit, variant, day: T0, goalIds: ["gl_signup"], value });
    store.recordExperimentObservations([obs("u1", "control", 10), obs("u1", "control", 5), obs("u2", "green", 4), obs("u3", "green", null)]);
    // u1 is a control unit: a later event under another variant adds nothing.
    store.recordExperimentObservations([obs("u1", "green", 100)]);
    expect(store.experimentCounts("ex_one").values).toEqual({
      gl_signup: { control: { sum: 15, sumSquares: 225 }, green: { sum: 4, sumSquares: 16 } },
    });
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
    expect(results.goals[0]).toMatchObject({ hasValue: false });
    expect(results.goals[0].variants[1]).toMatchObject({ key: "green", control: false, rate: 0.13 });
    expect(results.goals[0].variants[1].lift).toBeCloseTo(0.3, 10);
    expect(results.goals[0].variants[1].chanceToBeat).toBeGreaterThan(0.97);
    expect(results.goals[0].variants[1]).not.toHaveProperty("valueComparison");

    const valued = experimentResults(experiment, [], {
      units: { control: 4, green: 4 },
      conversions: { gl_signup: { control: 2, green: 4 } },
      values: { gl_signup: { control: { sum: 4, sumSquares: 8 }, green: { sum: 12, sumSquares: 40 } } },
    }) as any;
    expect(valued.goals[0].hasValue).toBe(true);
    expect(valued.goals[0].variants[0].value).toEqual({ total: 4, perUnit: 1 });
    expect(valued.goals[0].variants[1].value).toEqual({ total: 12, perUnit: 3 });
    expect(valued.goals[0].variants[1].valueComparison).toMatchObject({ difference: 2, lift: 2 });
  });
});
