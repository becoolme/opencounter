/**
 * Timing histograms, version `v1`, in milliseconds.
 *
 * A timing event carries one nonnegative sample. Instead of keeping every sample for quantiles,
 * each rollup slot stores how many samples fell in each bin. Bins are fixed for a histogram
 * version so stored counts mean the same thing after deploys and merges stay exact additions.
 *
 * Boundaries are the inclusive lower edges of the bins. A sample equal to a boundary falls in the
 * bin starting at that edge; the last edge is the overflow bin (every sample at or above it).
 * Percentiles use the nearest-rank definition and report the lower edge of the bin holding that
 * rank: exact on a boundary and for zero, otherwise at most 25% below the sample for samples of
 * at least 1 ms, and at most 1 ms below for samples below 1 ms. A percentile in the overflow bin
 * reports the overflow edge (3,600,000 ms = 1 hour) as a lower bound. Count, sum and mean stay
 * exact, and all estimates are marked approximate.
 */
export const HISTOGRAM_VERSION = "v1";
export const HISTOGRAM_UNIT = "ms";

/** Inclusive lower edges of the `v1` bins, in milliseconds. The final entry is the overflow bin. */
export const HISTOGRAM_BOUNDARIES: readonly number[] = [
  0, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12.5, 15, 20, 25, 30, 40, 50, 60, 80, 100, 125, 150, 200, 250, 300, 400, 500, 600, 800, 1000,
  1250, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12500, 15000, 20000, 25000, 30000, 40000, 50000, 60000, 80000, 100000,
  125000, 150000, 200000, 250000, 300000, 400000, 500000, 600000, 800000, 1000000, 1250000, 1500000, 2000000, 2500000, 3000000, 3600000,
];

/** Number of bins in a `v1` histogram, including overflow. */
export const HISTOGRAM_BINS = HISTOGRAM_BOUNDARIES.length;

/** Bin index for a validated finite nonnegative sample in milliseconds. */
export function binOf(sample: number): number {
  let lo = 0;
  let hi = HISTOGRAM_BOUNDARIES.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (HISTOGRAM_BOUNDARIES[mid]! <= sample) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(lo - 1, HISTOGRAM_BOUNDARIES.length - 1);
}

/** Sparse bin counts keyed by bin index as a decimal string. */
export type BinCounts = Record<string, number>;

export interface TimingMetadata {
  unit: string | null;
  histogram: string | null;
}

/** Public timing fields on a series point, summary or name. `bins` stays sparse for merging. */
export interface TimingStats {
  /** Number of timing samples. */
  count: number;
  /** Exact sum of samples in milliseconds, or null when not comparable (incompatible units). */
  sum: number | null;
  /** Exact mean in milliseconds; null when count is zero or sum is unavailable. */
  mean: number | null;
  /** Nearest-rank percentile estimates in milliseconds from the histogram bins; null when empty or incompatible. */
  p50: number | null;
  p95: number | null;
  p99: number | null;
  unit: string | null;
  histogram: string | null;
  /** True when p50/p95/p99 are estimates from bins (so any non-null percentile is approximate). */
  approximate: boolean;
  /** True when stored histogram versions or units could not be combined; percentiles are withheld. */
  incompatible: boolean;
  /** Sparse bin counts: bin index (string) -> count. Empty for incompatible or empty intervals. */
  bins: BinCounts;
}

function cleanBins(bins: BinCounts | null | undefined): BinCounts {
  const out: BinCounts = {};
  if (!bins) return out;
  for (const [key, raw] of Object.entries(bins)) {
    const bin = Number(key);
    const count = Number(raw);
    if (!Number.isInteger(bin) || bin < 0 || bin >= HISTOGRAM_BINS) continue;
    if (!Number.isFinite(count) || count <= 0) continue;
    out[String(bin)] = count;
  }
  return out;
}

/** Merges sparse bin counts by summing each bin's count. */
export function mergeBins(list: (BinCounts | null | undefined)[]): BinCounts {
  const out: BinCounts = {};
  for (const bins of list) {
    if (!bins) continue;
    for (const [key, raw] of Object.entries(bins)) {
      const count = Number(raw);
      if (!Number.isFinite(count) || count === 0) continue;
      out[key] = (out[key] ?? 0) + count;
    }
  }
  return out;
}

/** Nearest-rank percentile over sparse bins, reporting the lower edge of the bin holding that rank. */
export function percentileFromBins(bins: BinCounts, count: number, percentile: number): number | null {
  if (count <= 0 || !(percentile > 0 && percentile <= 1)) return null;
  const target = Math.ceil(percentile * count);
  if (target <= 0) return null;
  let cumulative = 0;
  for (const key of Object.keys(bins).sort((a, b) => Number(a) - Number(b))) {
    const bin = Number(key);
    if (!Number.isInteger(bin) || bin < 0 || bin >= HISTOGRAM_BINS) continue;
    const n = Number(bins[key]!);
    if (!Number.isFinite(n) || n <= 0) continue;
    cumulative += n;
    if (cumulative >= target) return HISTOGRAM_BOUNDARIES[bin]!;
  }
  return null;
}

/** The timing summary for a count, sum and sparse bins; incompatible metadata withholds percentiles. */
export function timingStats(count: number, sum: number | null, bins: BinCounts | null | undefined, meta: TimingMetadata): TimingStats {
  const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  const safeSum = sum !== null && Number.isFinite(sum) ? sum : null;
  const mean = safeCount > 0 && safeSum !== null ? safeSum / safeCount : null;
  const compatible = meta.histogram === HISTOGRAM_VERSION && meta.unit === HISTOGRAM_UNIT;
  if (!compatible) {
    return {
      count: safeCount,
      sum: safeSum,
      mean,
      p50: null,
      p95: null,
      p99: null,
      unit: meta.unit,
      histogram: meta.histogram,
      approximate: false,
      incompatible: true,
      bins: {},
    };
  }
  const clean = cleanBins(bins);
  const nonEmpty = safeCount > 0;
  const p50 = nonEmpty ? percentileFromBins(clean, safeCount, 0.5) : null;
  const p95 = nonEmpty ? percentileFromBins(clean, safeCount, 0.95) : null;
  const p99 = nonEmpty ? percentileFromBins(clean, safeCount, 0.99) : null;
  return {
    count: safeCount,
    sum: safeSum,
    mean,
    p50,
    p95,
    p99,
    unit: meta.unit,
    histogram: meta.histogram,
    approximate: p50 !== null || p95 !== null || p99 !== null,
    incompatible: false,
    bins: nonEmpty ? clean : {},
  };
}

/**
 * Combines timing summaries from several buckets or points. Empty buckets contribute nothing.
 * Percentiles are recomputed from the merged bins, never averaged. If histogram versions or
 * units differ (or a source is already incompatible), bins are not mixed: percentiles are null
 * and `incompatible` is true, while counts still add up and sums/means add only when units match.
 */
export function mergeTiming(list: (TimingStats | null | undefined)[]): TimingStats | null {
  const present = list.filter((t): t is TimingStats => t !== null && t !== undefined);
  if (!present.length) return null;
  const first = present[0]!;
  const sameMeta = present.every((t) => t.unit === first.unit && t.histogram === first.histogram);
  const allCompatible = sameMeta && present.every((t) => !t.incompatible);
  const count = present.reduce((n, t) => n + t.count, 0);
  if (allCompatible && first.histogram === HISTOGRAM_VERSION && first.unit === HISTOGRAM_UNIT) {
    const sums = present.map((t) => t.sum);
    const sum = sums.every((s) => s !== null) ? sums.reduce<number>((a, s) => a + s!, 0) : null;
    const bins = mergeBins(present.map((t) => t.bins));
    return timingStats(count, sum, bins, { unit: first.unit, histogram: first.histogram });
  }
  const units = new Set(present.map((t) => t.unit));
  const sameUnit = units.size === 1 && first.unit !== null;
  const sums = present.map((t) => t.sum);
  const sum = sameUnit && sums.every((s) => s !== null) ? sums.reduce<number>((a, s) => a + s!, 0) : null;
  const histograms = new Set(present.map((t) => t.histogram));
  const histogram = sameMeta ? first.histogram : null;
  return {
    count,
    sum,
    mean: count > 0 && sum !== null ? sum / count : null,
    p50: null,
    p95: null,
    p99: null,
    unit: sameUnit ? first.unit : null,
    histogram: histograms.size === 1 ? histogram : null,
    approximate: false,
    incompatible: true,
    bins: {},
  };
}
