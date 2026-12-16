/**
 * How long each tier of data is kept, in days. `null` keeps it forever; a raw `0` keeps no raw
 * events at all. Tiers go from finest to coarsest, and a tier is never kept shorter than the one
 * before it, so a coarser view always reaches at least as far back as a finer one.
 */
export const TIERS = ["raw", "5m", "1h", "1d"] as const;
export type Tier = (typeof TIERS)[number];
export type RollupTier = Exclude<Tier, "raw">;
export const ROLLUP_TIERS: readonly RollupTier[] = ["5m", "1h", "1d"];

export type Retention = Record<Tier, number | null>;
/** Saved settings: a tier left out inherits from the level above. */
export type RetentionOverride = Partial<Retention>;

export const MAX_RETENTION_DAYS = 3650;

/** The built-in defaults, before any saved setting. `RAW_RETENTION_DAYS` sets the raw default. */
export function defaultRetention(rawDays: number): Retention {
  return clampRetention({ raw: rawDays, "5m": 90, "1h": 400, "1d": null });
}

/** `null` (forever) is longer than any number of days. */
function longer(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : Math.max(a, b);
}

/** Raises each tier to at least the tier before it. */
export function clampRetention(r: Retention): Retention {
  const out = { ...r };
  for (let i = 1; i < TIERS.length; i++) out[TIERS[i]!] = longer(out[TIERS[i - 1]!], out[TIERS[i]!]);
  return out;
}

/** `base` with the tiers `override` sets, then clamped. */
export function applyRetention(base: Retention, override: RetentionOverride | null | undefined): Retention {
  return clampRetention({ ...base, ...(override ?? {}) });
}

/** The longer of each tier: what a bucket shared by several projects keeps. */
export function longestRetention(list: Retention[]): Retention | null {
  if (!list.length) return null;
  const out = { ...list[0]! };
  for (const r of list.slice(1)) for (const t of TIERS) out[t] = longer(out[t], r[t]);
  return out;
}

/**
 * Checks a settings body: only known tiers, whole days (raw may be 0), `null` for forever, and
 * the tiers given never shorter than a finer tier given. Returns an error message or the override.
 */
export function parseRetention(body: Record<string, unknown>): RetentionOverride | string {
  const out: RetentionOverride = {};
  for (const [k, v] of Object.entries(body)) {
    if (!(TIERS as readonly string[]).includes(k)) return `Unknown tier "${k}"; use ${TIERS.join(", ")}`;
    const min = k === "raw" ? 0 : 1;
    if (v !== null && (typeof v !== "number" || !Number.isInteger(v) || v < min || v > MAX_RETENTION_DAYS)) {
      return `${k} must be null (forever) or a whole number of days from ${min} to ${MAX_RETENTION_DAYS}`;
    }
    out[k as Tier] = v as number | null;
  }
  let prev: { tier: Tier; days: number | null } | null = null;
  for (const t of TIERS) {
    if (!(t in out)) continue;
    const days = out[t]!;
    if (prev && longer(prev.days, days) !== days) {
      return `${t} must be kept at least as long as ${prev.tier}`;
    }
    prev = { tier: t, days: out[t] ?? null };
  }
  return out;
}
