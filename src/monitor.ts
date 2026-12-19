export type MonitorState = "never_seen" | "fresh" | "stale" | "unmonitored";

export interface Freshness {
  expectedIntervalMs: number | null;
  graceMs: number | null;
  lastSeenAt: string | null;
  staleAt: string | null;
  state: MonitorState;
}

export interface MonitorStatus extends Freshness {
  name: string;
  type: "counter" | "gauge" | "timing";
}

export const MAX_MONITOR_DURATION_MS = 3650 * 86_400_000;

const UNITS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

const DURATION_RE = /^\s*\d+(?:\.\d+)?(?:ms|s|m|h|d)(?:\s*\d+(?:\.\d+)?(?:ms|s|m|h|d))*\s*$/i;
const PART_RE = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gi;

export function parseDurationMs(raw: unknown, label: string): number | string | undefined {
  if (raw === undefined || raw === null) return undefined;
  let ms: number;
  if (typeof raw === "number") {
    ms = raw;
  } else if (typeof raw === "string" && DURATION_RE.test(raw)) {
    ms = 0;
    for (const part of raw.matchAll(PART_RE)) ms += Number(part[1]) * UNITS[part[2]!.toLowerCase()]!;
    if (Math.abs(ms - Math.round(ms)) > 1e-6) return `${label} must normalize to a whole number of milliseconds`;
    ms = Math.round(ms);
  } else {
    return `${label} must be milliseconds or a duration such as "30s", "5m", "1h" or "7d"`;
  }
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_MONITOR_DURATION_MS) {
    return `${label} must be a whole number of milliseconds from 0 to ${MAX_MONITOR_DURATION_MS}`;
  }
  return ms;
}

export function durationField(body: Record<string, unknown>, compact: string, millis: string): number | string | undefined {
  const a = parseDurationMs(body[compact], compact);
  const b = parseDurationMs(body[millis], millis);
  if (typeof a === "string") return a;
  if (typeof b === "string") return b;
  if (a !== undefined && b !== undefined && a !== b) return `${compact} and ${millis} disagree`;
  return a ?? b;
}

export function monitorState(expectedIntervalMs: number | null, graceMs: number | null, lastSeenAt: number | null, now: number): { state: MonitorState; staleAt: number | null } {
  if (expectedIntervalMs === null) return { state: "unmonitored", staleAt: null };
  if (lastSeenAt === null) return { state: "never_seen", staleAt: null };
  const staleAt = lastSeenAt + expectedIntervalMs + (graceMs ?? 0);
  return { state: now >= staleAt ? "stale" : "fresh", staleAt };
}
