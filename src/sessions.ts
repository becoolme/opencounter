import { EXPOSURE_EVENT, PAGE_VIEW, type EventType, type PropValue } from "./validate";
import type { WebContext } from "./web";

/**
 * Visit derivation for the built-in page-view event. A visit is grouped inside one bucket by
 * the normalized site host and the bucket-scoped visitor hash of the day. The hash rotates at
 * UTC midnight, so visits never carry a persistent cross-day or cross-site identity.
 */
export const VISIT_TIMEOUT_MS = 30 * 60_000;
/**
 * One visitor-day is rebuilt at a time after a write. This bound stops an abusive event volume
 * from making a reconciliation scan unbounded; buckets that hit it report incomplete visit coverage.
 */
export const VISIT_REBUILD_MAX_EVENTS = 10_000;

/** Acquisition fields fixed on the first page view of a visit. */
export interface VisitAcquisition {
  source: string;
  channel: string;
  referrerHost: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
}

/** The visit shape joined into a web report. No visitor key is part of it. */
export interface VisitReportSession extends VisitAcquisition {
  id: number;
  startTs: number;
  /** Last page view or qualifying interaction. */
  lastTs: number;
  /** `lastTs + VISIT_TIMEOUT_MS`: outside the visit at exactly this instant. */
  endTs: number;
  pageviews: number;
  interactions: number;
  entryPath: string | null;
  exitPath: string | null;
}

/** A visit's place in the order visits are read in, page by page. */
export interface VisitCursor {
  /** Whether the pages go by visitor key instead of by start time. */
  byKey: boolean;
  startTs: number;
  visitorKey: string;
  id: number;
}

/** A stored session with the bucket-local key and evidence needed inside report aggregation. */
export interface StoredVisitSession extends VisitReportSession {
  /** Ephemeral bucket-scoped visitor key. Internal only; it is never serialized in an API report. */
  visitorKey: string;
  eventIds: number[];
}

/** The raw-event slice needed to rebuild one visitor-day's visits. */
export interface VisitEventRow {
  id: number;
  ts: number;
  name: string;
  type?: EventType | null;
  expectedIntervalMs?: number | null;
  props: Record<string, PropValue> | null;
  web: Partial<WebContext> | null;
}

/** One rebuilt visit, plus the raw rows and interaction names needed to persist its derivation. */
export interface ReconstructedVisit extends Omit<VisitReportSession, "id"> {
  eventIds: number[];
  interactionCounts: Map<string, number>;
}

/** Event-name segments reserved for ambient traffic rather than person-initiated interactions. */
const AMBIENT_INTERACTION_NAMES = new Set(["heartbeat", "keepalive", "ping", "visibility", "timer"]);

/**
 * Whether a custom event is a qualifying interaction. Only ordinary counted events qualify:
 * gauges, timing samples and monitored/heartbeat streams are mechanical, as are the reserved
 * ambient name segments. A conversion such as `signup` or `purchase` qualifies by being explicit.
 */
export function qualifyingInteraction(event: Pick<VisitEventRow, "name" | "type" | "expectedIntervalMs">): boolean {
  // An experiment exposure is sent by the page on assignment, not by a person.
  if (event.name === PAGE_VIEW || event.name === EXPOSURE_EVENT || event.type === "gauge" || event.type === "timing") return false;
  if (event.expectedIntervalMs !== null && event.expectedIntervalMs !== undefined) return false;
  const segments = event.name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return !segments.some((segment) => AMBIENT_INTERACTION_NAMES.has(segment));
}

/** The normalized path used for entry and exit reports, with the legacy page property as fallback. */
export function visitPath(event: Pick<VisitEventRow, "props" | "web">): string | null {
  const path = event.web?.path ?? event.web?.route;
  if (typeof path === "string" && path) return path;
  const legacy = event.props?.page;
  return typeof legacy === "string" && legacy.trim() ? legacy.trim() : null;
}

function acquisition(web: Partial<WebContext> | null): VisitAcquisition {
  return {
    source: web?.source ?? "Unknown",
    channel: web?.channel ?? "Unknown",
    referrerHost: web?.referrerHost ?? null,
    utmSource: web?.utmSource ?? null,
    utmMedium: web?.utmMedium ?? null,
    utmCampaign: web?.utmCampaign ?? null,
    utmContent: web?.utmContent ?? null,
    utmTerm: web?.utmTerm ?? null,
  };
}

interface DraftVisit extends Omit<ReconstructedVisit, "endTs"> {
  lastPvTs: number;
}

/**
 * Rebuilds the visits of one visitor key from the visitor's stored rows, sorted by event time and
 * storage id. Because all late rows are reordered before derivation, visits are deterministic and
 * retroactive gaps do not depend on ingestion order. Rows with the same timestamp use storage order.
 *
 * Interactions never start a visit. One that overlaps visits on several sites is attributed to the
 * visit with the most recent activity; that is the only cross-site use of the ephemeral key and it
 * is never persisted as a cross-site identifier.
 */
export function reconstructVisits(rows: VisitEventRow[]): ReconstructedVisit[] {
  const sorted = [...rows].sort((a, b) => a.ts - b.ts || a.id - b.id);
  const visits: DraftVisit[] = [];
  const current = new Map<string, DraftVisit>();

  const addPageview = (visit: DraftVisit, row: VisitEventRow): void => {
    visit.pageviews += 1;
    visit.eventIds.push(row.id);
    if (row.ts >= visit.lastPvTs) {
      visit.lastPvTs = row.ts;
      visit.exitPath = visitPath(row);
    }
    if (row.ts > visit.lastTs) visit.lastTs = row.ts;
  };

  for (const row of sorted) {
    if (row.name === PAGE_VIEW) {
      const site = row.web?.host ?? "";
      const existing = current.get(site);
      if (existing && row.ts - existing.lastTs < VISIT_TIMEOUT_MS) {
        addPageview(existing, row);
        continue;
      }
      const path = visitPath(row);
      const visit: DraftVisit = {
        ...acquisition(row.web),
        startTs: row.ts,
        lastTs: row.ts,
        lastPvTs: row.ts,
        pageviews: 0,
        interactions: 0,
        entryPath: path,
        exitPath: path,
        eventIds: [],
        interactionCounts: new Map(),
      };
      visits.push(visit);
      current.set(site, visit);
      addPageview(visit, row);
      continue;
    }

    if (!qualifyingInteraction(row)) continue;
    let best: DraftVisit | null = null;
    for (const visit of current.values()) {
      if (visit.startTs > row.ts || row.ts - visit.lastTs >= VISIT_TIMEOUT_MS) continue;
      if (!best || visit.lastTs > best.lastTs) best = visit;
    }
    if (!best) continue;
    best.interactions += 1;
    best.eventIds.push(row.id);
    best.interactionCounts.set(row.name, (best.interactionCounts.get(row.name) ?? 0) + 1);
    if (row.ts > best.lastTs) best.lastTs = row.ts;
  }

  return visits.map(({ lastPvTs: _lastPvTs, ...visit }) => ({ ...visit, endTs: visit.lastTs + VISIT_TIMEOUT_MS }));
}
