/**
 * Opt-in page engagement measurement. Updates are cumulative snapshots of one ephemeral
 * page-view token, never user events: they carry no visitor, distinct id, URL, element text or
 * form content. Reports join them only to `$pv` rows carrying the same token and canonical path.
 */

import { MAX_QUERY_TIME } from "./embed";
import {
  parseReportTimeQuery,
  REPORT_LIMITS,
  ReportError,
  reportPointIndex,
  reportPointStarts,
  type ReportTimeQuery,
  type WebReportEventRow,
} from "./report";
import { floorTo, INTERVALS } from "./store";
import { LIMITS, type ValidationError } from "./validate";
import { ENGAGEMENT_TOKEN_RE } from "./web";

/** The browser measurement window a token can represent; reports look this far ahead for its final. */
export const ENGAGEMENT_TOKEN_TTL_MS = 10 * 60 * 1000;

export const ENGAGEMENT_LIMITS = {
  maxVisibleMs: ENGAGEMENT_TOKEN_TTL_MS,
  maxSeq: 10_000,
  maxRows: 100,
} as const;

/** One validated cumulative engagement update. */
export interface EngagementUpdate {
  token: string;
  path: string;
  seq: number;
  startedAt: number;
  ts: number;
  visibleMs: number;
  maxDepth: number;
  final: boolean;
}

export type EngagementBatchResult = { ok: true; updates: EngagementUpdate[] } | { ok: false; errors: ValidationError[] };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const UPDATE_FIELDS = new Set(["token", "path", "seq", "startedAt", "ts", "visibleMs", "maxDepth", "final"]);

function timeField(raw: unknown, key: string, now: number, required: boolean): number | string | null {
  if (raw === undefined || raw === null) return required ? `${key} is required` : null;
  let time: number;
  if (typeof raw === "number") time = raw;
  else if (typeof raw === "string") time = Date.parse(raw);
  else return `${key} must be milliseconds since the epoch or an ISO 8601 string`;
  if (!Number.isFinite(time)) return `${key} is not a valid time`;
  if (time < now - LIMITS.maxPastMs) return `${key} is more than 7 days in the past`;
  if (time > now + LIMITS.maxFutureMs) return `${key} is in the future`;
  return Math.floor(time);
}

/** Returns the update, or a message saying what is wrong with it. */
export function normalizeEngagementUpdate(raw: unknown, now: number): EngagementUpdate | string {
  if (!isObject(raw)) return "An engagement update must be an object";
  for (const key of Object.keys(raw)) {
    if (!UPDATE_FIELDS.has(key)) return `Unknown field "${key}"`;
  }
  const { token, path, seq, startedAt, ts, visibleMs, maxDepth, final } = raw;
  if (typeof token !== "string" || !ENGAGEMENT_TOKEN_RE.test(token)) return "token must be 16-100 letters, digits, _ or -";
  if (typeof path !== "string" || path.length === 0 || path.length > 300 || !/^\/[^\s?#\\\u0000-\u001f\u007f]*$/.test(path)) {
    return "path must be a canonical path starting with / without a query, fragment or whitespace";
  }
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1 || seq > ENGAGEMENT_LIMITS.maxSeq) {
    return `seq must be an integer from 1 to ${ENGAGEMENT_LIMITS.maxSeq}`;
  }
  const started = timeField(startedAt, "startedAt", now, true);
  if (typeof started !== "number") return started ?? "startedAt is required";
  const at = timeField(ts, "ts", now, false) ?? now;
  if (typeof at === "string") return at;
  if (typeof visibleMs !== "number" || !Number.isFinite(visibleMs) || visibleMs < 0 || visibleMs > ENGAGEMENT_LIMITS.maxVisibleMs) {
    return `visibleMs must be a finite number from 0 to ${ENGAGEMENT_LIMITS.maxVisibleMs}`;
  }
  if (typeof maxDepth !== "number" || !Number.isFinite(maxDepth) || maxDepth < 0 || maxDepth > 100) {
    return "maxDepth must be a finite number from 0 to 100";
  }
  if (final !== undefined && final !== null && typeof final !== "boolean") return "final must be true or false";
  return {
    token,
    path,
    seq,
    startedAt: started,
    ts: at,
    visibleMs,
    maxDepth,
    final: final === true,
  };
}

/** Parses one update, an array, or `{updates: [...]}`; one invalid entry rejects the whole batch. */
export function parseEngagementBatch(body: unknown, now: number): EngagementBatchResult {
  let list: unknown[];
  if (Array.isArray(body)) list = body;
  else if (isObject(body) && Array.isArray(body.updates)) list = body.updates;
  else if (isObject(body) && "token" in body) list = [body];
  else return { ok: false, errors: [{ index: -1, message: 'Send an engagement update, an array of updates, or {"updates": [...]}' }] };
  if (list.length === 0) return { ok: false, errors: [{ index: -1, message: "The batch is empty" }] };
  if (list.length > LIMITS.maxBatch) return { ok: false, errors: [{ index: -1, message: `At most ${LIMITS.maxBatch} updates per request` }] };
  const updates: EngagementUpdate[] = [];
  const errors: ValidationError[] = [];
  list.forEach((raw, index) => {
    const result = normalizeEngagementUpdate(raw, now);
    if (typeof result === "string") errors.push({ index, message: result });
    else updates.push(result);
  });
  return errors.length ? { ok: false, errors: errors.slice(0, 20) } : { ok: true, updates };
}

/** A stable, safe classification of a rejected engagement entry for diagnostics. */
export function engagementErrorCode(message: string): string {
  if (message.startsWith("Send an engagement")) return "invalid_batch_shape";
  if (message === "The batch is empty") return "empty_batch";
  if (message.startsWith("At most ")) return "batch_too_large";
  if (message === "An engagement update must be an object") return "invalid_update_shape";
  if (message.startsWith("Unknown field")) return "unknown_field";
  if (message.startsWith("token must")) return "invalid_token";
  if (message.startsWith("path must")) return "invalid_path";
  if (message.startsWith("seq must")) return "invalid_seq";
  if (message.startsWith("startedAt") || message.startsWith("ts")) return "invalid_ts";
  if (message.startsWith("visibleMs must")) return "invalid_visible_ms";
  if (message.startsWith("maxDepth must")) return "invalid_max_depth";
  if (message.startsWith("final must")) return "invalid_final";
  return "invalid_update";
}

/** The public engagement-report window. Rows are always grouped by canonical path. */
export interface EngagementReportQuery extends ReportTimeQuery {
  limit: number;
  cursor: string | null;
  source: "auto" | "raw" | "archive";
}

/** Parses the engagement report query; a string is the validation error. */
export function parseEngagementReportQuery(q: URLSearchParams, now: number): EngagementReportQuery | string {
  const time = parseReportTimeQuery(q, now);
  if (typeof time === "string") return time;
  for (const key of ["metrics", "by", "filters"]) {
    if (q.has(key)) return `web/engagement does not take ${key}`;
  }
  const source = q.get("source") ?? "auto";
  if (source !== "auto" && source !== "raw" && source !== "archive") return 'source must be "auto", "raw" or "archive"';
  const limitRaw = q.get("limit");
  const limit = limitRaw === null ? 20 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > ENGAGEMENT_LIMITS.maxRows) {
    return `limit must be an integer from 1 to ${ENGAGEMENT_LIMITS.maxRows}`;
  }
  return { ...time, limit, cursor: q.get("cursor"), source };
}

/** One token's best cumulative measurement after duplicate and out-of-order updates are collapsed. */
export interface EngagementSample {
  token: string;
  path: string;
  seq: number;
  startedAt: number;
  ts: number;
  visibleMs: number;
  maxDepth: number;
  final: boolean;
  updates: number;
}

function numberProp(row: WebReportEventRow, key: string): number | null {
  const value = row.props?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringProp(row: WebReportEventRow, key: string): string | null {
  const value = row.props?.[key];
  return typeof value === "string" ? value : null;
}

/**
 * Collapses raw `$engagement` rows into one best sample per token and path. Sequence order, not
 * receipt order, decides the terminal prefix; duplicate rows are harmless, and cumulative values
 * are maxima so a late lower sequence cannot erase a newer one. A missing final is explicit.
 */
export function reconstructEngagementSamples(rows: WebReportEventRow[]): Map<string, EngagementSample> {
  const grouped = new Map<string, { token: string; path: string; rows: { seq: number; ts: number; startedAt: number; visibleMs: number; maxDepth: number; final: boolean }[] }>();
  for (const row of rows) {
    const token = stringProp(row, "token");
    const path = stringProp(row, "path");
    const seq = numberProp(row, "seq");
    const startedAt = numberProp(row, "startedAt");
    const visibleMs = numberProp(row, "visibleMs");
    const maxDepth = numberProp(row, "maxDepth");
    if (
      token === null ||
      !ENGAGEMENT_TOKEN_RE.test(token) ||
      path === null ||
      seq === null ||
      startedAt === null ||
      visibleMs === null ||
      maxDepth === null
    ) {
      continue;
    }
    const key = `${token}\u0000${path}`;
    const item = {
      seq,
      ts: row.ts,
      startedAt,
      visibleMs,
      maxDepth,
      final: row.props?.final === true,
    };
    const existing = grouped.get(key);
    if (existing) existing.rows.push(item);
    else grouped.set(key, { token, path, rows: [item] });
  }

  const pathsByToken = new Map<string, Set<string>>();
  for (const group of grouped.values()) {
    const paths = pathsByToken.get(group.token) ?? new Set<string>();
    paths.add(group.path);
    pathsByToken.set(group.token, paths);
  }

  const out = new Map<string, EngagementSample>();
  for (const group of grouped.values()) {
    // One ephemeral token measures one route. Conflicting paths mean corrupted or replayed input;
    // joining either would attribute one path's measurement to another, so both are missing data.
    if ((pathsByToken.get(group.token)?.size ?? 0) !== 1) continue;
    group.rows.sort((a, b) => a.seq - b.seq);
    const finalSeqs = group.rows.filter((row) => row.final).map((row) => row.seq);
    // A valid final is the last generated update. If several finals were replayed or corrupted,
    // the highest sequence is the terminal one; anything after it is outside the measurement.
    const terminal = finalSeqs.length ? Math.max(...finalSeqs) : Math.max(...group.rows.map((row) => row.seq));
    const relevant = group.rows.filter((row) => row.seq <= terminal);
    const best = relevant.reduce(
      (acc, row) => ({
        seq: Math.max(acc.seq, row.seq),
        startedAt: Math.min(acc.startedAt, row.startedAt),
        ts: Math.max(acc.ts, row.ts),
        visibleMs: Math.max(acc.visibleMs, row.visibleMs),
        maxDepth: Math.max(acc.maxDepth, row.maxDepth),
      }),
      { seq: 0, startedAt: Infinity, ts: 0, visibleMs: 0, maxDepth: 0 },
    );
    out.set(group.token, {
      token: group.token,
      path: group.path,
      seq: best.seq,
      startedAt: best.startedAt,
      ts: best.ts,
      visibleMs: best.visibleMs,
      maxDepth: best.maxDepth,
      final: finalSeqs.length > 0,
      updates: relevant.length,
    });
  }
  return out;
}

/** Mergeable engagement counts. Sums stay internal; public metrics are derived after merging. */
export interface EngagementCounts {
  pageviews: number;
  instrumentedViews: number;
  measuredViews: number;
  missingViews: number;
  partialViews: number;
  visibleMsSum: number;
  depthSum: number;
  reach25: number;
  reach50: number;
  reach75: number;
  reach100: number;
}

export interface EngagementRowCounts extends EngagementCounts {
  key: string;
  path: string;
}

export interface EngagementPart {
  summary: EngagementCounts;
  points: EngagementCounts[];
  rows: EngagementRowCounts[];
}

function blankEngagementCounts(): EngagementCounts {
  return {
    pageviews: 0,
    instrumentedViews: 0,
    measuredViews: 0,
    missingViews: 0,
    partialViews: 0,
    visibleMsSum: 0,
    depthSum: 0,
    reach25: 0,
    reach50: 0,
    reach75: 0,
    reach100: 0,
  };
}

function addCounts(target: EngagementCounts, source: EngagementCounts): void {
  target.pageviews += source.pageviews;
  target.instrumentedViews += source.instrumentedViews;
  target.measuredViews += source.measuredViews;
  target.missingViews += source.missingViews;
  target.partialViews += source.partialViews;
  target.visibleMsSum += source.visibleMsSum;
  target.depthSum += source.depthSum;
  target.reach25 += source.reach25;
  target.reach50 += source.reach50;
  target.reach75 += source.reach75;
  target.reach100 += source.reach100;
}

/** The canonical report path of a `$pv`, matching web reports: route, then path, then legacy page. */
export function pageviewPath(row: WebReportEventRow): string {
  const route = row.web?.route;
  if (typeof route === "string" && route) return route;
  const path = row.web?.path;
  if (typeof path === "string" && path) return path;
  const legacy = row.props?.page;
  return typeof legacy === "string" && legacy ? legacy : "Unknown";
}

function countPageview(target: EngagementCounts, measured: EngagementSample | null, instrumented: boolean): void {
  target.pageviews += 1;
  if (!instrumented) return;
  target.instrumentedViews += 1;
  if (measured === null) {
    target.missingViews += 1;
    return;
  }
  target.measuredViews += 1;
  if (!measured.final) target.partialViews += 1;
  target.visibleMsSum += measured.visibleMs;
  target.depthSum += measured.maxDepth;
  if (measured.maxDepth >= 25) target.reach25 += 1;
  if (measured.maxDepth >= 50) target.reach50 += 1;
  if (measured.maxDepth >= 75) target.reach75 += 1;
  if (measured.maxDepth >= 100) target.reach100 += 1;
}

/**
 * Aggregates one bucket's `$pv` and engagement rows without copying rows across a project merge.
 * Attribution uses the page view's timestamp and canonical path. A token with no usable update is
 * missing measurement data, not a measured zero; a page view without a token is unmeasured.
 */
export function aggregateEngagementEvents(
  pageviews: WebReportEventRow[],
  updates: WebReportEventRow[],
  query: ReportTimeQuery,
): EngagementPart {
  const starts = reportPointStarts(query);
  const size = INTERVALS[query.interval];
  const offset = query.offsetMinutes * 60_000;
  const first = starts[0] ?? floorTo(query.from + offset, size) - offset;
  const points = starts.map(() => blankEngagementCounts());
  const summary = blankEngagementCounts();
  const rows = new Map<string, EngagementRowCounts>();
  const samples = reconstructEngagementSamples(updates);
  const claimed = new Set<string>();

  for (const row of [...pageviews].sort((a, b) => a.id - b.id)) {
    const path = pageviewPath(row);
    const token = typeof row.web?.engagementToken === "string" ? row.web.engagementToken : null;
    let measured: EngagementSample | null = null;
    let instrumented = false;
    if (token !== null && !claimed.has(token)) {
      instrumented = true;
      claimed.add(token);
      const sample = samples.get(token) ?? null;
      if (sample !== null && sample.path === path) measured = sample;
    }

    countPageview(summary, measured, instrumented);
    if (row.ts >= query.from && row.ts < query.to) {
      const index =
        query.timeZoneName && query.interval === "1d"
          ? reportPointIndex(starts, row.ts)
          : Math.floor((floorTo(row.ts + offset, size) - offset - first) / size);
      if (points[index]) countPageview(points[index]!, measured, instrumented);
    }
    let group = rows.get(path);
    if (!group) {
      if (rows.size >= REPORT_LIMITS.maxGroups) {
        throw new ReportError(
          "report_cardinality_exceeded",
          `The report has more than ${REPORT_LIMITS.maxGroups} paths; narrow the range`,
        );
      }
      group = { ...blankEngagementCounts(), key: path, path };
      rows.set(path, group);
    }
    countPageview(group, measured, instrumented);
  }
  return { summary, points, rows: [...rows.values()] };
}

/** Adds mergeable partial counts, point by point and path by path. */
export function mergeEngagementParts(parts: EngagementPart[]): EngagementPart {
  const first = parts[0];
  if (!first) return { summary: blankEngagementCounts(), points: [], rows: [] };
  const summary = blankEngagementCounts();
  const points = first.points.map(() => blankEngagementCounts());
  const rows = new Map<string, EngagementRowCounts>();
  for (const part of parts) {
    addCounts(summary, part.summary);
    part.points.forEach((point, i) => {
      if (points[i]) addCounts(points[i]!, point);
    });
    for (const row of part.rows) {
      let target = rows.get(row.key);
      if (!target) {
        if (rows.size >= REPORT_LIMITS.maxGroups) {
          throw new ReportError(
            "report_cardinality_exceeded",
            `The report has more than ${REPORT_LIMITS.maxGroups} paths across these buckets; narrow the range`,
          );
        }
        target = { ...blankEngagementCounts(), key: row.key, path: row.path };
        rows.set(row.key, target);
      }
      addCounts(target, row);
    }
  }
  return { summary, points, rows: [...rows.values()] };
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** Public metrics derived from merged sample counts. Rates are percentages from 0 to 100. */
export function engagementMetrics(counts: EngagementCounts) {
  const measured = counts.measuredViews;
  return {
    pageviews: counts.pageviews,
    instrumentedViews: counts.instrumentedViews,
    measuredViews: measured,
    measuredCoverage: counts.pageviews === 0 ? null : round6((measured / counts.pageviews) * 100),
    missingViews: counts.missingViews,
    partialViews: counts.partialViews,
    averageVisibleMs: measured === 0 ? null : round6(counts.visibleMsSum / measured),
    averageMaxDepth: measured === 0 ? null : round6(counts.depthSum / measured),
    reach: {
      "25": measured === 0 ? null : round6((counts.reach25 / measured) * 100),
      "50": measured === 0 ? null : round6((counts.reach50 / measured) * 100),
      "75": measured === 0 ? null : round6((counts.reach75 / measured) * 100),
      "100": measured === 0 ? null : round6((counts.reach100 / measured) * 100),
    },
  };
}

/** Deterministic row order: page views descending, then measured views, then path. */
export function sortEngagementRows(rows: EngagementRowCounts[]): EngagementRowCounts[] {
  return [...rows].sort(
    (a, b) => b.pageviews - a.pageviews || b.measuredViews - a.measuredViews || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
}

function canonicalEngagementQuery(query: EngagementReportQuery, scope: string): string {
  return JSON.stringify({
    scope,
    time: {
      range: query.timeInput.range,
      from: query.timeInput.from === null ? null : String(query.from),
      to: query.timeInput.to === null ? null : String(query.to),
    },
    interval: query.interval,
    offsetMinutes: query.timeZoneName ? null : query.offsetMinutes,
    timeZoneName: query.timeZoneName,
    limit: query.limit,
    source: query.source,
  });
}

function fingerprint(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export interface EngagementCursor {
  offset: number;
  from: number;
  to: number;
}

export function encodeEngagementCursor(offset: number, query: EngagementReportQuery, scope = ""): string {
  return `er_${offset.toString(36)}_${fingerprint(canonicalEngagementQuery(query, scope))}_${query.from.toString(36)}_${query.to.toString(36)}`;
}

/** Reads a cursor for the identical query, or returns a validation error. */
export function decodeEngagementCursor(raw: string | null, query: EngagementReportQuery, scope = ""): EngagementCursor | string {
  if (raw === null || raw === "") return { offset: 0, from: query.from, to: query.to };
  const match = /^er_([1-9a-z][0-9a-z]*)_([0-9a-f]{8})_(-?[0-9a-z]+)_(-?[0-9a-z]+)$/.exec(raw);
  if (!match) return "cursor is not an engagement-report cursor";
  if (match[2] !== fingerprint(canonicalEngagementQuery(query, scope))) return "cursor belongs to a different engagement report query";
  const offset = Number.parseInt(match[1]!, 36);
  const from = Number.parseInt(match[3]!, 36);
  const to = Number.parseInt(match[4]!, 36);
  if (!Number.isSafeInteger(offset) || offset <= 0 || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) {
    return "cursor does not carry a valid page and report window";
  }
  const fromPinned = query.timeInput.from !== null;
  const toPinned = query.timeInput.to !== null;
  if (
    Math.abs(from) > MAX_QUERY_TIME ||
    Math.abs(to) > MAX_QUERY_TIME ||
    (fromPinned && from !== query.from) ||
    (toPinned && to !== query.to) ||
    (!fromPinned && to - from !== query.to - query.from)
  ) {
    return "cursor does not match the report window of this query";
  }
  if (reportPointStarts({ ...query, from, to }).length > 500) return "cursor report window has too many points";
  return { offset, from, to };
}
