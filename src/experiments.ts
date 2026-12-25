import type { ConversionGoal } from "./goal-types";

/**
 * A/B experiments. The browser or server picks each unit's variant and sends it on its events as
 * `exp: { [experimentKey]: variantKey }`; the bucket counts, per variant, the units that carried an
 * assignment and the units that reached each of the experiment's conversion goals.
 */
export const EXPERIMENT_LIMITS = {
  maxExperiments: 50,
  maxNameLength: 100,
  minVariants: 2,
  maxVariants: 5,
  maxWeight: 1000,
  /** One primary goal and up to four secondary ones. */
  maxGoals: 5,
  /** Experiment assignments one event may carry. */
  maxPerEvent: 5,
  /** Units one experiment counts; later new units are left out, units already counted still convert. */
  maxUnitsPerExperiment: 500_000,
  /** Units all of a bucket's experiments count together. */
  maxUnitsPerBucket: 2_000_000,
} as const;

/** Experiment and variant keys: what the SDK and events name them by. */
export const EXPERIMENT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/;
const GOAL_ID_RE = /^gl_[a-z0-9]+$/;

export type ExperimentStatus = "draft" | "running" | "stopped";

export interface ExperimentVariant {
  key: string;
  weight: number;
}

export interface Experiment {
  id: string;
  key: string;
  name: string;
  /** The first variant is the control. */
  variants: ExperimentVariant[];
  /** The first goal is the primary metric. */
  goalIds: string[];
  status: ExperimentStatus;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExperimentInput {
  key: string;
  name: string;
  variants: ExperimentVariant[];
  goalIds: string[];
}

export interface ExperimentPatch extends Partial<ExperimentInput> {
  status?: "running" | "stopped";
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return name && name.length <= EXPERIMENT_LIMITS.maxNameLength ? name : null;
}

function cleanVariants(raw: unknown): ExperimentVariant[] | string {
  const { minVariants, maxVariants, maxWeight } = EXPERIMENT_LIMITS;
  const shape = `variants must be a list of ${minVariants}-${maxVariants} variants, each a key or { key, weight }`;
  if (!Array.isArray(raw) || raw.length < minVariants || raw.length > maxVariants) return shape;
  const out: ExperimentVariant[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const variant = typeof item === "string" ? { key: item } : item;
    if (!isObject(variant)) return shape;
    for (const field of Object.keys(variant)) {
      if (field !== "key" && field !== "weight") return `Unknown variant field "${field}"`;
    }
    if (typeof variant.key !== "string" || !EXPERIMENT_KEY_RE.test(variant.key)) {
      return "variant keys must be 1-50 letters, digits, _ or -, starting with a letter or digit";
    }
    if (seen.has(variant.key)) return `variant "${variant.key}" is listed twice`;
    seen.add(variant.key);
    const weight = variant.weight ?? 1;
    if (typeof weight !== "number" || !Number.isInteger(weight) || weight < 1 || weight > maxWeight) {
      return `variant weights must be whole numbers from 1 to ${maxWeight}`;
    }
    out.push({ key: variant.key, weight });
  }
  return out;
}

function cleanGoalIds(raw: unknown): string[] | string {
  const message = `goals must list 1-${EXPERIMENT_LIMITS.maxGoals} conversion goal ids, the primary goal first`;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > EXPERIMENT_LIMITS.maxGoals) return message;
  if (!raw.every((id) => typeof id === "string" && GOAL_ID_RE.test(id))) return message;
  if (new Set(raw).size !== raw.length) return "goals must not repeat a goal";
  return raw as string[];
}

function experimentFields(body: Record<string, unknown>, partial: boolean): ExperimentPatch | string {
  const allowed = new Set(partial ? ["key", "name", "variants", "goals", "status"] : ["key", "name", "variants", "goals"]);
  for (const field of Object.keys(body)) {
    if (!allowed.has(field)) return `Unknown field "${field}"`;
  }
  const out: ExperimentPatch = {};
  if (!partial || body.key !== undefined) {
    if (typeof body.key !== "string" || !EXPERIMENT_KEY_RE.test(body.key)) {
      return "key must be 1-50 letters, digits, _ or -, starting with a letter or digit";
    }
    out.key = body.key;
  }
  if (!partial || body.name !== undefined) {
    const name = cleanName(body.name ?? (partial ? undefined : body.key));
    if (name === null) return `name must be 1-${EXPERIMENT_LIMITS.maxNameLength} printable characters`;
    out.name = name;
  }
  if (!partial || body.variants !== undefined) {
    const variants = cleanVariants(body.variants);
    if (typeof variants === "string") return variants;
    out.variants = variants;
  }
  if (!partial || body.goals !== undefined) {
    const goals = cleanGoalIds(body.goals);
    if (typeof goals === "string") return goals;
    out.goalIds = goals;
  }
  if (body.status !== undefined) {
    if (body.status !== "running" && body.status !== "stopped") return 'status must be "running" or "stopped"';
    out.status = body.status;
  }
  return out;
}

/** Validates a create body. `name` defaults to the key. A string is the validation error. */
export function parseExperimentCreate(body: unknown): ExperimentInput | string {
  if (!isObject(body)) return "An experiment must be an object";
  const parsed = experimentFields(body, false);
  if (typeof parsed === "string") return parsed;
  return { key: parsed.key!, name: parsed.name!, variants: parsed.variants!, goalIds: parsed.goalIds! };
}

/** Validates a partial update, including the `status` transitions `running` and `stopped`. */
export function parseExperimentPatch(body: unknown): ExperimentPatch | string {
  if (!isObject(body)) return "An experiment update must be an object";
  const parsed = experimentFields(body, true);
  if (typeof parsed === "string") return parsed;
  if (!Object.keys(parsed).length) return "An experiment update must change key, name, variants, goals or status";
  return parsed;
}

/** Public JSON shape of a stored experiment. */
export function experimentJson(experiment: Experiment): Record<string, unknown> {
  return {
    id: experiment.id,
    key: experiment.key,
    name: experiment.name,
    status: experiment.status,
    variants: experiment.variants,
    goals: experiment.goalIds,
    startedAt: experiment.startedAt,
    endedAt: experiment.endedAt,
    createdAt: experiment.createdAt,
    updatedAt: experiment.updatedAt,
  };
}

// ---------------------------------------------------------------------------------------------
// Statistics

const Z_975 = 1.959963984540054;
const Z_80 = 0.8416212335729143;

/** Standard normal CDF, accurate to about 1e-7 (Abramowitz and Stegun 7.1.26 on erf). */
export function normalCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

function logGamma(x: number): number {
  // Lanczos approximation, g = 7.
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  x -= 1;
  let a = c[0]!;
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += c[i]! / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Regularized upper incomplete gamma Q(a, x). */
function gammaQ(a: number, x: number): number {
  if (x <= 0) return 1;
  const lead = Math.exp(-x + a * Math.log(x) - logGamma(a));
  if (x < a + 1) {
    let sum = 1 / a;
    let term = sum;
    for (let n = 1; n < 500; n++) {
      term *= x / (a + n);
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * 1e-15) break;
    }
    return Math.max(0, 1 - sum * lead);
  }
  // Continued fraction (modified Lentz).
  let b = x + 1 - a;
  let c = 1 / 1e-300;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an / c;
    if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 1e-15) break;
  }
  return Math.min(1, lead * h);
}

/** P(X >= stat) for a chi-square distribution with `df` degrees of freedom. */
export function chiSquareSurvival(stat: number, df: number): number {
  return gammaQ(df / 2, stat / 2);
}

export interface ProportionComparison {
  /** Variant rate minus control rate. */
  difference: number;
  /** 95% interval of the difference (unpooled standard error). */
  differenceInterval: [number, number];
  /** Relative change against the control rate; null when the control rate is zero. */
  lift: number | null;
  /** The difference interval divided by the control rate; null when the control rate is zero. */
  liftInterval: [number, number] | null;
  /** Two-sided p-value of the pooled two-proportion z-test; null when there is nothing to test. */
  pValue: number | null;
}

/** The 95% Wilson score interval of a proportion. */
export function wilsonInterval(successes: number, trials: number): [number, number] {
  if (trials <= 0) return [0, 1];
  const p = successes / trials;
  const z2 = Z_975 * Z_975;
  const centre = (p + z2 / (2 * trials)) / (1 + z2 / trials);
  const half = (Z_975 / (1 + z2 / trials)) * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials));
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** Compares a variant's conversion rate with the control's. */
export function compareProportions(controlUnits: number, controlConversions: number, units: number, conversions: number): ProportionComparison | null {
  if (controlUnits <= 0 || units <= 0) return null;
  const pc = controlConversions / controlUnits;
  const pv = conversions / units;
  const difference = pv - pc;
  // Newcombe's hybrid score interval from two Wilson intervals: unlike the Wald interval it keeps
  // its coverage near 0% and 100% and with small samples, where Wald collapses to a point.
  const [lc, uc] = wilsonInterval(controlConversions, controlUnits);
  const [lv, uv] = wilsonInterval(conversions, units);
  const differenceInterval: [number, number] = [
    difference - Math.sqrt((pv - lv) ** 2 + (uc - pc) ** 2),
    difference + Math.sqrt((uv - pv) ** 2 + (pc - lc) ** 2),
  ];
  const pooled = (controlConversions + conversions) / (controlUnits + units);
  const pooledSe = Math.sqrt(pooled * (1 - pooled) * (1 / controlUnits + 1 / units));
  const pValue = pooledSe > 0 ? 2 * (1 - normalCdf(Math.abs(difference) / pooledSe)) : null;
  return {
    difference,
    differenceInterval,
    lift: pc > 0 ? difference / pc : null,
    liftInterval: pc > 0 ? [differenceInterval[0] / pc, differenceInterval[1] / pc] : null,
    pValue,
  };
}

/**
 * Sample-ratio mismatch: a chi-square test of the observed units per variant against the
 * configured weights. A p-value under 0.001 means assignment or tracking is likely broken.
 */
export function sampleRatioMismatch(units: number[], weights: number[]): { pValue: number | null; mismatch: boolean } {
  const total = units.reduce((a, b) => a + b, 0);
  const weightSum = weights.reduce((a, b) => a + b, 0);
  if (total === 0 || weightSum === 0 || units.length < 2) return { pValue: null, mismatch: false };
  let stat = 0;
  for (let i = 0; i < units.length; i++) {
    const expected = (total * weights[i]!) / weightSum;
    stat += (units[i]! - expected) ** 2 / expected;
  }
  const pValue = chiSquareSurvival(stat, units.length - 1);
  return { pValue, mismatch: pValue < 0.001 };
}

/**
 * Units each variant needs to detect a relative change of `mde` on `baseRate` with a two-sided
 * 5% significance level and 80% power. Null when the base rate leaves nothing to detect.
 */
export function requiredUnitsPerVariant(baseRate: number, mde: number): number | null {
  if (!(baseRate > 0 && baseRate < 1) || !(mde > 0)) return null;
  const p1 = baseRate;
  const p2 = baseRate * (1 + mde);
  if (p2 >= 1) return null;
  const mean = (p1 + p2) / 2;
  const n = (Z_975 * Math.sqrt(2 * mean * (1 - mean)) + Z_80 * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2))) ** 2 / (p2 - p1) ** 2;
  return Math.ceil(n);
}

/**
 * Regularized incomplete beta I_x(a, b), by the continued fraction of Numerical Recipes 6.4
 * (modified Lentz), using the symmetry relation where it converges faster.
 */
function betaIncomplete(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  const fraction = (a: number, b: number, x: number) => {
    let c = 1;
    let d = 1 - ((a + b) * x) / (a + 1);
    if (Math.abs(d) < 1e-300) d = 1e-300;
    d = 1 / d;
    let h = d;
    for (let m = 1; m < 500; m++) {
      const m2 = 2 * m;
      let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
      d = 1 + aa * d;
      if (Math.abs(d) < 1e-300) d = 1e-300;
      c = 1 + aa / c;
      if (Math.abs(c) < 1e-300) c = 1e-300;
      d = 1 / d;
      h *= d * c;
      aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
      d = 1 + aa * d;
      if (Math.abs(d) < 1e-300) d = 1e-300;
      c = 1 + aa / c;
      if (Math.abs(c) < 1e-300) c = 1e-300;
      d = 1 / d;
      const delta = d * c;
      h *= delta;
      if (Math.abs(delta - 1) < 1e-15) break;
    }
    return h;
  };
  return x < (a + 1) / (a + b + 2) ? (front * fraction(a, b, x)) / a : 1 - (front * fraction(b, a, 1 - x)) / b;
}

/** Two-sided p-value of Student's t with `df` degrees of freedom: P(|T| >= |t|). */
export function studentTTwoSided(t: number, df: number): number {
  if (!Number.isFinite(t)) return 0;
  return betaIncomplete(df / 2, 0.5, df / (df + t * t));
}

/** The t value whose two-sided p-value is 0.05, found by bisection. */
export function tCritical975(df: number): number {
  if (df > 1e6) return Z_975;
  let lo = 0;
  let hi = 1000;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (studentTTwoSided(mid, df) > 0.05) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export interface MeanComparison {
  /** Variant value per unit minus the control's. */
  difference: number;
  /** 95% Welch interval of the difference. */
  differenceInterval: [number, number];
  /** Relative change against the control's value per unit; null when that is zero. */
  lift: number | null;
  liftInterval: [number, number] | null;
  /** Two-sided p-value of Welch's t-test; null when neither side varies. */
  pValue: number | null;
}

/**
 * Compares value per unit (units that never converted count as 0) with Welch's t-test, from each
 * side's unit count, value sum and sum of squared per-unit values. Null with fewer than two units.
 */
export function compareMeans(
  control: { units: number; sum: number; sumSquares: number },
  variant: { units: number; sum: number; sumSquares: number },
): MeanComparison | null {
  if (control.units < 2 || variant.units < 2) return null;
  const stats = (side: { units: number; sum: number; sumSquares: number }) => {
    const mean = side.sum / side.units;
    const variance = Math.max(0, (side.sumSquares - side.units * mean * mean) / (side.units - 1));
    return { mean, se2: variance / side.units };
  };
  const c = stats(control);
  const v = stats(variant);
  const difference = v.mean - c.mean;
  const se = Math.sqrt(c.se2 + v.se2);
  let pValue: number | null = null;
  let half = 0;
  if (se > 0) {
    const df = (c.se2 + v.se2) ** 2 / ((c.se2 * c.se2) / (control.units - 1) + (v.se2 * v.se2) / (variant.units - 1));
    pValue = studentTTwoSided(difference / se, df);
    half = tCritical975(df) * se;
  }
  const differenceInterval: [number, number] = [difference - half, difference + half];
  return {
    difference,
    differenceInterval,
    lift: c.mean !== 0 ? difference / Math.abs(c.mean) : null,
    liftInterval: c.mean !== 0 ? [differenceInterval[0] / Math.abs(c.mean), differenceInterval[1] / Math.abs(c.mean)] : null,
    pValue,
  };
}

function normalPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

export interface BayesComparison {
  /** Posterior probability that the variant's rate is higher than the control's. */
  chanceToBeat: number;
  /** Expected conversion-rate loss (absolute) if the variant is chosen and the control is better. */
  expectedLoss: number;
}

function logBeta(a: number, b: number): number {
  return logGamma(a) + logGamma(b) - logGamma(a + b);
}

/**
 * P(X > Y) for X ~ Beta(a, b) and Y ~ Beta(c, d) with integer a, by the exact finite sum
 * (Evan Miller, "Formulas for Bayesian A/B testing"). Takes `a` terms.
 */
function betaBeatProbability(a: number, b: number, c: number, d: number): number {
  let total = 0;
  const base = logBeta(c, d);
  for (let i = 0; i < a; i++) {
    total += Math.exp(logBeta(c + i, b + d) - Math.log(b + i) - logBeta(1 + i, b) - base);
  }
  return Math.min(1, Math.max(0, total));
}

/** Above this many conversions on the shorter side the exact sums get slow and the normal approximation is already close. */
const EXACT_BAYES_MAX_TERMS = 20_000;

/**
 * Bayesian comparison of two conversion rates with uniform Beta(1, 1) priors. Both numbers are
 * computed exactly from the Beta posteriors; with very many conversions they fall back to a normal
 * approximation of each posterior, which is close at that size.
 */
export function bayesProportions(controlUnits: number, controlConversions: number, units: number, conversions: number): BayesComparison | null {
  if (controlUnits <= 0 || units <= 0) return null;
  const av = 1 + conversions;
  const bv = 1 + units - conversions;
  const ac = 1 + controlConversions;
  const bc = 1 + controlUnits - controlConversions;
  if (Math.min(av, ac) <= EXACT_BAYES_MAX_TERMS) {
    // P(V > C), summing over whichever side has fewer conversions.
    const beat = (a: number, b: number, c: number, d: number) => (a <= c ? betaBeatProbability(a, b, c, d) : 1 - betaBeatProbability(c, d, a, b));
    const chanceToBeat = beat(av, bv, ac, bc);
    // E[max(C - V, 0)] = E[C]·P(C' > V) - E[V]·P(C > V'), where a prime adds one success to that side.
    const loss = (ac / (ac + bc)) * (1 - beat(av, bv, ac + 1, bc)) - (av / (av + bv)) * (1 - beat(av + 1, bv, ac, bc));
    return { chanceToBeat, expectedLoss: Math.max(0, loss) };
  }
  const posterior = (n: number, k: number) => {
    const a = 1 + k;
    const b = 1 + n - k;
    return { mean: a / (a + b), variance: (a * b) / ((a + b) ** 2 * (a + b + 1)) };
  };
  const c = posterior(controlUnits, controlConversions);
  const v = posterior(units, conversions);
  const mu = v.mean - c.mean;
  const sigma = Math.sqrt(c.variance + v.variance);
  return {
    chanceToBeat: normalCdf(mu / sigma),
    expectedLoss: Math.max(0, sigma * normalPdf(mu / sigma) - mu * normalCdf(-mu / sigma)),
  };
}

export interface ExperimentCounts {
  /** Units that carried each variant. */
  units: Record<string, number>;
  /** Converted units per goal id, then per variant. */
  conversions: Record<string, Record<string, number>>;
  /** Per goal id, then per variant: the sum of converted units' goal values and of their squares. */
  values?: Record<string, Record<string, { sum: number; sumSquares: number }>>;
  /** Units without a distinctId: visitor-days, which count a returning visitor again on each new day. */
  anonymousUnits?: number;
}

/** The results document for one experiment. `mde` is the relative change the sample-size estimate targets. */
export function experimentResults(experiment: Experiment, goals: ConversionGoal[], counts: ExperimentCounts, mde = 0.1): Record<string, unknown> {
  const control = experiment.variants[0]!.key;
  const unitsOf = (variant: string) => counts.units[variant] ?? 0;
  const goalById = new Map(goals.map((goal) => [goal.id, goal]));
  const results = experiment.goalIds.map((goalId, index) => {
    const converted = counts.conversions[goalId] ?? {};
    const valued = counts.values?.[goalId] ?? {};
    const valueOf = (variant: string) => ({ units: unitsOf(variant), sum: valued[variant]?.sum ?? 0, sumSquares: valued[variant]?.sumSquares ?? 0 });
    const hasValue = experiment.variants.some((v) => (valued[v.key]?.sumSquares ?? 0) > 0);
    const controlUnits = unitsOf(control);
    const controlConversions = converted[control] ?? 0;
    const controlRate = controlUnits > 0 ? controlConversions / controlUnits : null;
    const required = controlRate === null ? null : requiredUnitsPerVariant(controlRate, mde);
    return {
      goal: goalId,
      name: goalById.get(goalId)?.name ?? null,
      primary: index === 0,
      requiredUnitsPerVariant: required,
      hasValue,
      variants: experiment.variants.map((variant) => {
        const units = unitsOf(variant.key);
        const conversions = converted[variant.key] ?? 0;
        const isControl = variant.key === control;
        const comparison = isControl ? null : compareProportions(controlUnits, controlConversions, units, conversions);
        const bayes = isControl ? null : bayesProportions(controlUnits, controlConversions, units, conversions);
        const value = valueOf(variant.key);
        const valueComparison = isControl || !hasValue ? null : compareMeans(valueOf(control), value);
        return {
          key: variant.key,
          control: isControl,
          units,
          conversions,
          rate: units > 0 ? conversions / units : null,
          ...(hasValue ? { value: { total: value.sum, perUnit: units > 0 ? value.sum / units : null } } : {}),
          ...(isControl
            ? {}
            : {
                difference: comparison?.difference ?? null,
                differenceInterval: comparison?.differenceInterval ?? null,
                lift: comparison?.lift ?? null,
                liftInterval: comparison?.liftInterval ?? null,
                pValue: comparison?.pValue ?? null,
                chanceToBeat: bayes?.chanceToBeat ?? null,
                expectedLoss: bayes?.expectedLoss ?? null,
                ...(hasValue ? { valueComparison } : {}),
              }),
        };
      }),
    };
  });
  const srm = sampleRatioMismatch(experiment.variants.map((v) => unitsOf(v.key)), experiment.variants.map((v) => v.weight));
  return {
    experiment: experimentJson(experiment),
    units: experiment.variants.map((v) => ({ key: v.key, weight: v.weight, units: unitsOf(v.key) })),
    sampleRatio: srm,
    anonymousUnits: counts.anonymousUnits ?? 0,
    unitLimit: EXPERIMENT_LIMITS.maxUnitsPerExperiment,
    mde,
    goals: results,
  };
}
