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

/** Compares a variant's conversion rate with the control's. */
export function compareProportions(controlUnits: number, controlConversions: number, units: number, conversions: number): ProportionComparison | null {
  if (controlUnits <= 0 || units <= 0) return null;
  const pc = controlConversions / controlUnits;
  const pv = conversions / units;
  const difference = pv - pc;
  const se = Math.sqrt((pc * (1 - pc)) / controlUnits + (pv * (1 - pv)) / units);
  const differenceInterval: [number, number] = [difference - Z_975 * se, difference + Z_975 * se];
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

export interface ExperimentCounts {
  /** Units that carried each variant. */
  units: Record<string, number>;
  /** Converted units per goal id, then per variant. */
  conversions: Record<string, Record<string, number>>;
}

/** The results document for one experiment. `mde` is the relative change the sample-size estimate targets. */
export function experimentResults(experiment: Experiment, goals: ConversionGoal[], counts: ExperimentCounts, mde = 0.1): Record<string, unknown> {
  const control = experiment.variants[0]!.key;
  const unitsOf = (variant: string) => counts.units[variant] ?? 0;
  const goalById = new Map(goals.map((goal) => [goal.id, goal]));
  const results = experiment.goalIds.map((goalId, index) => {
    const converted = counts.conversions[goalId] ?? {};
    const controlUnits = unitsOf(control);
    const controlConversions = converted[control] ?? 0;
    const controlRate = controlUnits > 0 ? controlConversions / controlUnits : null;
    const required = controlRate === null ? null : requiredUnitsPerVariant(controlRate, mde);
    return {
      goal: goalId,
      name: goalById.get(goalId)?.name ?? null,
      primary: index === 0,
      requiredUnitsPerVariant: required,
      variants: experiment.variants.map((variant) => {
        const units = unitsOf(variant.key);
        const conversions = converted[variant.key] ?? 0;
        const comparison = variant.key === control ? null : compareProportions(controlUnits, controlConversions, units, conversions);
        return {
          key: variant.key,
          control: variant.key === control,
          units,
          conversions,
          rate: units > 0 ? conversions / units : null,
          ...(variant.key === control
            ? {}
            : {
                difference: comparison?.difference ?? null,
                differenceInterval: comparison?.differenceInterval ?? null,
                lift: comparison?.lift ?? null,
                liftInterval: comparison?.liftInterval ?? null,
                pValue: comparison?.pValue ?? null,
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
    mde,
    goals: results,
  };
}
