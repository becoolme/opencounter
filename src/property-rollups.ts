import { PROP_KEY_RE, type PropValue } from "./validate";

/** At most this many properties of one event are aggregated at write time. */
export const MAX_PROPERTY_ROLLUP_KEYS = 5;
/** At most this many distinct typed values keep their own rows per property; later values group as other. */
export const MAX_PROPERTY_ROLLUP_VALUES = 100;

/**
 * Reserved value key for grouped overflow values. Canonical scalar encoding never produces this
 * bare spelling: a real string is quoted, so a property value literally named "other" stays apart.
 */
export const OTHER_PROPERTY_VALUE = "other";

/** One property chosen for write-time aggregation, and when that aggregation starts. */
export interface PropertyRollupSetting {
  name: string;
  key: string;
  /** Event time from which writes are aggregated, in milliseconds since the epoch. */
  since: number;
}

/**
 * Canonical scalar encoding whose JSON text keeps `true`, `1` and `"1"` apart. Missing and
 * explicit null share the existing filter semantics and both encode as `null`.
 */
export function encodePropertyValue(value: PropValue | undefined): string {
  if (value === undefined || value === null) return "null";
  return JSON.stringify(value);
}

/** The scalar a canonical value key encodes. `other` is handled by callers before this. */
export function decodePropertyValue(encoded: string): PropValue {
  return JSON.parse(encoded) as PropValue;
}

/** A replacement property list in a settings write, or why it cannot be saved. */
export function parsePropertyRollupKeys(raw: unknown): string[] | string {
  if (!Array.isArray(raw)) return "properties must be a list of property keys";
  if (raw.length > MAX_PROPERTY_ROLLUP_KEYS) return `at most ${MAX_PROPERTY_ROLLUP_KEYS} properties per event can be aggregated`;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of raw) {
    if (typeof key !== "string" || !PROP_KEY_RE.test(key)) return "every property key must be 1-50 letters, digits, _ or -";
    if (seen.has(key)) return `property "${key}" is repeated`;
    seen.add(key);
    out.push(key);
  }
  return out;
}
