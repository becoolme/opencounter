import { DAY } from "./store";

/** Events on one UTC day, or null when daily detail was not recorded then. */
export interface UsageDayValue {
  day: string;
  /** Null for a day before daily tracking started, never a stand-in for zero. */
  events: number | null;
  /**
   * True when some source has receipts that daily rows do not cover for this day (before its
   * tracking started or on the day it started), so `events` is only the tracked part.
   */
  partial?: boolean;
}

/** A monthly total split into UTC days, with any part that has no daily detail called out. */
export interface UsagePart {
  /** The monthly total this part reconciles with. */
  events: number;
  /** Events not covered by any daily row, such as receipts before daily tracking started. */
  unallocated: number;
  /** From when daily detail exists, or null when none was recorded for this part. */
  availableFrom: string | null;
  days: UsageDayValue[];
}

export interface UsageBucketDaily extends UsagePart {
  bucket: string;
}

/** Opt-in detail of one owner's month: overall, per existing bucket and for deleted buckets. */
export interface UsageDaily extends UsagePart {
  buckets: UsageBucketDaily[];
  deleted: UsagePart;
}

export interface UsageDailySource {
  /** Existing bucket's monthly total. */
  events: number;
  /** When daily tracking started for this source. */
  since: number | null;
  days: { day: string; events: number }[];
}

export interface UsageProject {
  project: string;
  events: number;
  buckets: { bucket: string; events: number }[];
  /** Only when daily detail was requested; totals and days of the project's existing buckets. */
  unallocated?: number;
  availableFrom?: string | null;
  days?: UsageDayValue[];
}

/** Every UTC day ("2026-12-01", ...) in a month. */
export function daysOfMonth(month: string): string[] {
  const year = Number(month.slice(0, 4));
  const monthNumber = Number(month.slice(5, 7));
  const end = new Date(0);
  end.setUTCFullYear(year, monthNumber, 0);
  return Array.from({ length: end.getUTCDate() }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);
}

function iso(t: number | null): string | null {
  return t === null ? null : new Date(t).toISOString();
}

function dayStart(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

function aggregate(
  month: string,
  sources: { events: number; since: number | null; days: { day: string; events: number }[] }[],
  events: number,
): UsagePart {
  const earliest = sources.reduce<number | null>((min, s) => (s.since !== null && (min === null || s.since < min) ? s.since : min), null);
  const maps = sources.map((s) => new Map(s.days.map((d) => [d.day, d.events])));
  const coveredBySource = sources.map((source, i) => {
    if (source.since === null) return 0;
    return source.days.reduce((n, d) => (dayStart(d.day) + DAY > source.since! ? n + d.events : n), 0);
  });
  const missingBySource = sources.map((source, i) => source.events - coveredBySource[i]!);
  const days = daysOfMonth(month).map((day): UsageDayValue => {
    if (earliest === null) return { day, events: null };
    const start = dayStart(day);
    const end = start + DAY;
    // A day before tracking started has no detail; the day tracking started in has partial detail.
    if (end <= earliest) return { day, events: null };
    let total = 0;
    let partial = false;
    sources.forEach((source, i) => {
      if (source.since !== null && end > source.since) total += maps[i]!.get(day) ?? 0;
      // Receipts outside daily rows could fall before the source's tracking started, including
      // earlier on its first tracked day.
      if (missingBySource[i]! > 0 && (source.since === null || start < source.since)) partial = true;
    });
    return partial ? { day, events: total, partial: true } : { day, events: total };
  });
  const covered = days.reduce((n, d) => n + (d.events ?? 0), 0);
  return { events, unallocated: events - covered, availableFrom: iso(earliest), days };
}

/**
 * Builds the opt-in daily breakdown of one owner's month. Each part reconciles as
 * `events = sum(days where events !== null) + unallocated`; days before tracking are null.
 */
export function buildDaily(month: string, buckets: (UsageDailySource & { bucket: string })[], deleted: UsageDailySource): UsageDaily {
  const parts = buckets.map((s) => ({ bucket: s.bucket, ...aggregate(month, [s], s.events) }));
  const deletedPart = aggregate(month, [deleted], deleted.events);
  const events = buckets.reduce((n, s) => n + s.events, 0) + deleted.events;
  const all = aggregate(month, [...buckets, deleted], events);
  return { ...all, buckets: parts, deleted: deletedPart };
}

/**
 * Groups existing buckets by the project they are in now. A bucket's whole month moves with it
 * when it is reassigned; buckets that no longer exist are left out (so they fall in unallocated).
 */
export function buildProjects(
  projects: { name: string; buckets: string[] }[],
  eventsByBucket: Map<string, number>,
  daily?: { month: string; byBucket: Map<string, UsageDailySource> },
): UsageProject[] {
  const out: UsageProject[] = [];
  for (const p of projects) {
    const buckets = p.buckets.filter((b) => eventsByBucket.has(b)).sort();
    if (!buckets.length) continue;
    const rows = buckets.map((bucket) => ({ bucket, events: eventsByBucket.get(bucket)! }));
    const events = rows.reduce((n, b) => n + b.events, 0);
    const row: UsageProject = { project: p.name, events, buckets: rows };
    if (daily) {
      const sources = buckets.map((bucket) => daily.byBucket.get(bucket) ?? { events: eventsByBucket.get(bucket)!, since: null, days: [] });
      const part = aggregate(daily.month, sources, events);
      Object.assign(row, part);
    }
    out.push(row);
  }
  return out.sort((a, b) => b.events - a.events || a.project.localeCompare(b.project));
}
