// Experiment assignment shared by the server client and the browser tracker.

/** A variant key, or a variant with a relative weight (whole number, default 1). The first is the control. */
export type ExperimentVariantInput = string | { key: string; weight?: number };

/** Experiment and variant keys: 1-50 letters, digits, `_` or `-`, starting with a letter or digit. */
export const EXPERIMENT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/;
/** Events carry at most this many experiment assignments. */
export const MAX_EXPERIMENTS_PER_EVENT = 5;

/** Checks the inputs and returns the variants with weights, or throws a TypeError. */
export function experimentVariants(key: string, variants: readonly ExperimentVariantInput[]): { key: string; weight: number }[] {
  if (typeof key !== "string" || !EXPERIMENT_KEY_RE.test(key)) {
    throw new TypeError("[opencounter] experiment key must be 1-50 letters, digits, _ or -, starting with a letter or digit");
  }
  if (!Array.isArray(variants) || variants.length < 2 || variants.length > 5) {
    throw new TypeError("[opencounter] an experiment needs 2-5 variants, the control first");
  }
  const out = variants.map((v) => {
    const variant = typeof v === "string" ? { key: v, weight: 1 } : { key: v?.key, weight: v?.weight ?? 1 };
    if (typeof variant.key !== "string" || !EXPERIMENT_KEY_RE.test(variant.key)) {
      throw new TypeError("[opencounter] variant keys must be 1-50 letters, digits, _ or -, starting with a letter or digit");
    }
    if (!Number.isInteger(variant.weight) || variant.weight < 1 || variant.weight > 1000) {
      throw new TypeError("[opencounter] variant weights must be whole numbers from 1 to 1000");
    }
    return variant as { key: string; weight: number };
  });
  if (new Set(out.map((v) => v.key)).size !== out.length) throw new TypeError("[opencounter] variant keys must be unique");
  return out;
}

/** FNV-1a over UTF-16 code units, mapped to [0, 1). The same input always gives the same number. */
export function experimentBucket(experiment: string, id: string): number {
  const input = `${experiment}\n${id}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  // FNV's low bits mix poorly for short inputs; one avalanche round spreads them.
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash = (hash ^ (hash >>> 16)) >>> 0;
  return hash / 0x1_0000_0000;
}

/** Picks the variant that a point in [0, 1) falls into, by weight. */
export function pickVariant(variants: readonly { key: string; weight: number }[], point: number): string {
  const total = variants.reduce((sum, v) => sum + v.weight, 0);
  let edge = 0;
  for (const v of variants) {
    edge += v.weight / total;
    if (point < edge) return v.key;
  }
  return variants[variants.length - 1]!.key;
}
