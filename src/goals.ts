import { REPORT_LIMITS, ReportError, UNKNOWN_DIMENSION, parseReportTimeQuery, reportPointIndex, reportPointStarts, reportCountsVisitorsDaily, sessionAcquisitionValue, visitorOf, VisitTable, type VisitAttribution, type ReportDimensionValue, type ReportTimeQuery, type WebReportEventRow } from "./report";
import { Column, NEW_IN_GROUP, NEW_IN_POINT, NEW_IN_REPORT, StringTable, VisitorCounter } from "./report-table";
import { VISIT_TIMEOUT_MS, qualifyingInteraction, type StoredVisitSession } from "./sessions";
import { LIMITS, NAME_RE, PAGE_VIEW, PROP_KEY_RE, type PropValue } from "./validate";
import type { WebContext } from "./web";

export { GOAL_LIMITS } from "./goal-types";
export type { ConversionGoal, ConversionGoalInput, GoalKind } from "./goal-types";
import { GOAL_LIMITS, type ConversionGoal, type ConversionGoalInput, type GoalKind } from "./goal-types";

const ROUTE_RE = /^\/[^\s?#\\\u0000-\u001f\u007f]*$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cleanGoalName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return name && name.length <= GOAL_LIMITS.maxNameLength ? name : null;
}

function cleanGoalProps(raw: unknown): Record<string, PropValue> | string {
  if (raw === undefined) return {};
  if (!isObject(raw)) return "props must be an object of exact scalar values";
  const entries = Object.entries(raw);
  if (entries.length > GOAL_LIMITS.maxProps) return `props may have at most ${GOAL_LIMITS.maxProps} keys`;
  const out: Record<string, PropValue> = {};
  for (const [key, value] of entries) {
    if (!PROP_KEY_RE.test(key)) return `props key "${key}" must be 1-50 letters, digits, _ or -`;
    if (typeof value === "string") {
      if (value.length > LIMITS.maxPropStringLength) return `props.${key} is longer than ${LIMITS.maxPropStringLength} characters`;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) return `props.${key} must be a finite number`;
    } else if (typeof value !== "boolean" && value !== null) {
      return `props.${key} must be a string, number, boolean or null`;
    }
    // `__proto__` is a valid property key but a plain assignment would mutate the object's prototype.
    Object.defineProperty(out, key, { value: value as PropValue, writable: true, enumerable: true, configurable: true });
  }
  return out;
}

function goalFields(body: Record<string, unknown>, partial: boolean): { name?: string; kind?: GoalKind; eventName?: string | null; route?: string | null; props?: Record<string, PropValue> } | string {
  const allowed = new Set(["name", "event", "route", "props"]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) return `Unknown field "${key}"`;
  }
  const out: ReturnType<typeof goalFields> & object = {};
  if (!partial || body.name !== undefined) {
    const name = cleanGoalName(body.name);
    if (name === null) return `name must be 1-${GOAL_LIMITS.maxNameLength} printable characters`;
    out.name = name;
  }
  const hasEvent = body.event !== undefined && body.event !== null;
  const hasRoute = body.route !== undefined && body.route !== null;
  if (!partial || hasEvent || hasRoute) {
    if (hasEvent === hasRoute) return "pass exactly one of event or route";
    if (hasEvent) {
      if (typeof body.event !== "string" || !NAME_RE.test(body.event) || body.event === "$pv" || body.event === "$exp") {
        return "event must be an ordinary event name, not $pv or $exp";
      }
      out.kind = "event";
      out.eventName = body.event;
      out.route = null;
    } else {
      if (typeof body.route !== "string" || !ROUTE_RE.test(body.route) || body.route.length > 300) {
        return "route must be a path starting with / without a query, fragment or whitespace";
      }
      out.kind = "route";
      out.eventName = null;
      out.route = body.route;
    }
  }
  if (!partial || body.props !== undefined) {
    const props = cleanGoalProps(body.props);
    if (typeof props === "string") return props;
    out.props = props;
  }
  return out;
}

/** Validates a complete create body. A string is the validation error. */
export function parseGoalCreate(body: unknown): ConversionGoalInput | string {
  if (!isObject(body)) return "A goal must be an object";
  const parsed = goalFields(body, false);
  if (typeof parsed === "string") return parsed;
  return {
    name: parsed.name!,
    kind: parsed.kind!,
    eventName: parsed.eventName!,
    route: parsed.route!,
    props: parsed.props ?? {},
  };
}

/** Validates a partial update. Match-type changes clear the other matcher field. */
export function parseGoalPatch(body: unknown): Partial<ConversionGoalInput> | string {
  if (!isObject(body)) return "A goal update must be an object";
  const parsed = goalFields(body, true);
  if (typeof parsed === "string") return parsed;
  if (!Object.keys(parsed).length) return "A goal update must change name, event, route or props";
  return parsed as Partial<ConversionGoalInput>;
}

/** Public JSON shape of a stored goal. */
export function goalJson(goal: ConversionGoal): Record<string, unknown> {
  return {
    id: goal.id,
    name: goal.name,
    type: goal.kind,
    event: goal.eventName,
    route: goal.route,
    props: goal.props,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
  };
}

interface GoalDimensionDefinition {
  name: string;
  aliases: string[];
  field: keyof WebContext | null;
  visitField?: "entryPath" | "exitPath";
  acquisition?: boolean;
  description: string;
}

/** Visit-attributed dimensions available to conversion filters and breakdowns. */
export const GOAL_REPORT_DIMENSIONS: readonly GoalDimensionDefinition[] = [
  { name: "hostname", aliases: ["host"], field: "host", description: "Lowercase hostname of the conversion or first visit page" },
  { name: "source", aliases: [], field: "source", acquisition: true, description: "Campaign source, external referrer host, direct or Unknown preserved by the visit" },
  { name: "channel", aliases: [], field: "channel", acquisition: true, description: "Campaign medium, referral, direct or Unknown preserved by the visit" },
  { name: "referrer", aliases: ["referrer_host", "referrerHost"], field: "referrerHost", acquisition: true, description: "External referrer host preserved by the visit" },
  { name: "utm_source", aliases: ["utmSource"], field: "utmSource", acquisition: true, description: "utm_source preserved by the visit" },
  { name: "utm_medium", aliases: ["utmMedium"], field: "utmMedium", acquisition: true, description: "utm_medium preserved by the visit" },
  { name: "utm_campaign", aliases: ["utmCampaign", "campaign"], field: "utmCampaign", acquisition: true, description: "utm_campaign preserved by the visit" },
  { name: "utm_content", aliases: ["utmContent"], field: "utmContent", acquisition: true, description: "utm_content preserved by the visit" },
  { name: "utm_term", aliases: ["utmTerm"], field: "utmTerm", acquisition: true, description: "utm_term preserved by the visit" },
  { name: "country", aliases: [], field: "country", description: "ISO 3166-1 alpha-2 country code" },
  { name: "region", aliases: [], field: "region", description: "Region name or code" },
  { name: "city", aliases: [], field: "city", description: "City name; add country to tell cities of the same name apart" },
  { name: "browser", aliases: [], field: "browser", description: "Browser family" },
  { name: "browser_version", aliases: ["browserVersion"], field: "browserVersion", description: "Browser family and major version, such as Chrome 126" },
  { name: "os", aliases: [], field: "os", description: "Operating system family" },
  { name: "os_version", aliases: ["osVersion"], field: "osVersion", description: "Operating system and version, such as iOS 17.5; only the family when the browser hides the version" },
  { name: "device", aliases: [], field: "device", description: "desktop, mobile, tablet or bot" },
  { name: "language", aliases: [], field: "language", description: "First normalized language tag" },
  { name: "viewport", aliases: ["viewport_band"], field: "viewport", description: "Viewport width band: sm, md, lg or xl" },
  { name: "entry_path", aliases: ["entryPath", "entry_page", "landing_path", "entry"], field: null, visitField: "entryPath", description: "Path where the visit started" },
  { name: "exit_path", aliases: ["exitPath", "exit_page", "exit"], field: null, visitField: "exitPath", description: "Path of the visit's last page view" },
];

export interface GoalDimensionRef {
  name: string;
  canonical: string;
  field: keyof WebContext | null;
  visitField: "entryPath" | "exitPath" | null;
  acquisition: boolean;
}

export interface GoalReportFilter {
  ref: GoalDimensionRef;
  value: string;
  input: string | null;
}

export const GOAL_REPORT_METRICS = [
  "conversions",
  "converted_visitors",
  "converted_visits",
  "visit_conversion_rate",
  "orphaned_conversions",
  "cross_boundary_conversions",
  "unfinalized_visit_conversions",
] as const;
export type GoalReportMetric = (typeof GOAL_REPORT_METRICS)[number];

export interface GoalReportQuery extends ReportTimeQuery {
  metrics: GoalReportMetric[];
  dimensions: GoalDimensionRef[];
  filters: GoalReportFilter[];
  filterInput: Record<string, string | null>;
  limit: number;
  cursor: string | null;
  asOf: number;
}

function dimensionList(): string {
  return GOAL_REPORT_DIMENSIONS.map((dimension) => dimension.name).join(", ");
}

export function goalReportDimension(rawName: string): GoalDimensionRef | string {
  const name = rawName.trim();
  if (!name) return "dimension names must not be empty";
  const found = GOAL_REPORT_DIMENSIONS.find((dimension) => dimension.name === name || dimension.aliases.includes(name));
  if (!found) return `Unknown conversion dimension "${name}"; use ${dimensionList()}`;
  return { name, canonical: found.name, field: found.field, visitField: found.visitField ?? null, acquisition: found.acquisition === true };
}

/** Parses a goal report query. There is no archive source: visit attribution is raw derived state. */
export function parseGoalReportQuery(q: URLSearchParams, now: number): GoalReportQuery | string {
  const source = q.get("source");
  if (source !== null && source !== "raw") return 'source must be "raw"; conversion reports do not read archive objects';
  const time = parseReportTimeQuery(q, now);
  if (typeof time === "string") return time;
  const metrics: GoalReportMetric[] = [];
  const metricKeys = new Set<string>();
  const rawMetrics = q.get("metrics");
  if (rawMetrics !== null && rawMetrics !== "") {
    for (const part of rawMetrics.split(",")) {
      if (!(GOAL_REPORT_METRICS as readonly string[]).includes(part)) {
        return `Unknown conversion metric "${part}"; use ${GOAL_REPORT_METRICS.join(", ")}`;
      }
      if (metricKeys.has(part)) return `metric "${part}" is repeated`;
      metricKeys.add(part);
      metrics.push(part as GoalReportMetric);
    }
    if (!metrics.length) return "metrics must not be empty";
  } else {
    metrics.push(...GOAL_REPORT_METRICS);
  }

  const dimensions: GoalDimensionRef[] = [];
  const dimensionKeys = new Set<string>();
  if (q.has("by") && q.get("by") !== "") {
    for (const part of q.get("by")!.split(",")) {
      const ref = goalReportDimension(part);
      if (typeof ref === "string") return ref;
      if (dimensionKeys.has(ref.canonical)) return `dimension "${ref.name}" is already in the breakdown`;
      dimensionKeys.add(ref.canonical);
      dimensions.push(ref);
    }
    if (dimensions.length > 2) return "by takes at most two dimensions, such as source,device";
  }

  const filters: GoalReportFilter[] = [];
  const filterInput: Record<string, string | null> = {};
  const rawFilters = q.get("filters");
  if (rawFilters !== null && rawFilters !== "") {
    let obj: unknown;
    try {
      obj = JSON.parse(rawFilters);
    } catch {
      return "filters must be a JSON object of exact dimension values";
    }
    if (!isObject(obj)) return "filters must be a JSON object of exact dimension values";
    const entries = Object.entries(obj);
    if (entries.length > REPORT_LIMITS.maxFilters) return `filters takes at most ${REPORT_LIMITS.maxFilters} dimensions`;
    const filterKeys = new Set<string>();
    for (const [key, raw] of entries) {
      const ref = goalReportDimension(key);
      if (typeof ref === "string") return ref;
      if (filterKeys.has(ref.canonical)) return `filters names "${key}" more than once`;
      filterKeys.add(ref.canonical);
      if (raw !== null && typeof raw !== "string") return `filters.${key} must be a string or null`;
      if (typeof raw === "string" && raw.length > REPORT_LIMITS.maxFilterValueLength) {
        return `filters.${key} must be at most ${REPORT_LIMITS.maxFilterValueLength} characters`;
      }
      const value = raw === null ? UNKNOWN_DIMENSION : raw as string;
      filters.push({ ref, value, input: raw as string | null });
      filterInput[key] = raw as string | null;
    }
  }

  const limitRaw = q.get("limit");
  const limit = limitRaw === null ? 20 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > REPORT_LIMITS.maxRows) return `limit must be an integer from 1 to ${REPORT_LIMITS.maxRows}`;
  const built: GoalReportQuery = {
    ...time,
    metrics,
    dimensions,
    filters,
    filterInput,
    limit,
    cursor: q.get("cursor"),
    asOf: now,
  };
  if (reportPointStarts(built).length > REPORT_LIMITS.maxPoints) return `At most ${REPORT_LIMITS.maxPoints} points; narrow the range or use a larger interval`;
  return built;
}

export function goalReportFields(goal: ConversionGoal, query: Pick<GoalReportQuery, "dimensions" | "filters">): { conversionWeb: (keyof WebContext)[]; firstPageWeb: (keyof WebContext)[]; props: string[] } {
  const refs = [...query.dimensions, ...query.filters.map((filter) => filter.ref)];
  const conversionWeb = new Set<keyof WebContext>();
  const firstPageWeb = new Set<keyof WebContext>();
  for (const ref of refs) {
    if (ref.field === null) continue;
    conversionWeb.add(ref.field);
    if (!ref.acquisition) firstPageWeb.add(ref.field);
  }
  if (goal.kind === "route") {
    conversionWeb.add("route");
    conversionWeb.add("path");
  }
  return { conversionWeb: [...conversionWeb], firstPageWeb: [...firstPageWeb], props: Object.keys(goal.props) };
}

/** Exact goal property match; null means the property is missing or stored as null, as in report filters. */
export function goalPropsMatch(props: Record<string, PropValue> | null, expected: Record<string, PropValue>): boolean {
  return Object.entries(expected).every(([key, value]) => {
    const actual = props && Object.hasOwn(props, key) ? props[key] : null;
    if (value === null) return actual === null || actual === undefined;
    return actual === value;
  });
}

/** Whether one scanned candidate is an ordinary conversion event for this goal. */
export function goalEventMatches(goal: ConversionGoal, event: WebReportEventRow): boolean {
  if (!goalPropsMatch(event.props, goal.props)) return false;
  // Scans materialize the candidate name. If it is absent, fail closed rather than risking a
  // match against an event the scan never intended to represent.
  const name = event.name;
  if (!name) return false;
  if (goal.kind === "event") {
    if (name !== goal.eventName) return false;
    // Conversion goals use the same person-initiated boundary as visit derivation: gauges,
    // timing samples, monitored streams and ambient heartbeat/ping-style events never qualify.
    return qualifyingInteraction({ name, type: event.type, expectedIntervalMs: event.expectedIntervalMs });
  }
  if (name !== PAGE_VIEW) return false;
  const route = event.web?.route ?? event.web?.path ?? null;
  return route === goal.route;
}

function scalar(value: unknown): ReportDimensionValue {
  if (typeof value === "string" && value !== "") return value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  return UNKNOWN_DIMENSION;
}

/** Visit attribution first, then the conversion event's own sanitized context as fallback. */
export function goalDimensionValue(
  dimension: GoalDimensionRef,
  event: WebReportEventRow | null,
  session: VisitAttribution | undefined,
  firstPage: Pick<WebReportEventRow, "web"> | undefined,
): ReportDimensionValue {
  if (dimension.visitField !== null) {
    return scalar(session?.[dimension.visitField]);
  }
  if (dimension.acquisition && session && dimension.field !== null) {
    const value = sessionAcquisitionValue(session, dimension.field);
    if (value !== null && value !== "") return value;
  }
  const first = dimension.field ? firstPage?.web?.[dimension.field] : null;
  if (first !== null && first !== undefined && first !== "") return first;
  const own = dimension.field ? event?.web?.[dimension.field] : null;
  return scalar(own);
}

export interface GoalReportCounts {
  conversions: number;
  converted_visitors: number;
  converted_visits: number;
  visits: number;
  visit_conversion_rate: number | null;
  visit_conversion_rate_numerator: number;
  visit_conversion_rate_denominator: number;
  orphaned_conversions: number;
  cross_boundary_conversions: number;
  unfinalized_visit_conversions: number;
}

export interface GoalReportRow extends GoalReportCounts {
  key: string;
  values: ReportDimensionValue[];
  dimensions: Record<string, ReportDimensionValue>;
}

export interface GoalReportPart {
  summary: GoalReportCounts;
  points: GoalReportCounts[];
  rows: GoalReportRow[];
}

const newCounts = (): GoalReportCounts => ({
  conversions: 0,
  converted_visitors: 0,
  converted_visits: 0,
  visits: 0,
  visit_conversion_rate: null,
  visit_conversion_rate_numerator: 0,
  visit_conversion_rate_denominator: 0,
  orphaned_conversions: 0,
  cross_boundary_conversions: 0,
  unfinalized_visit_conversions: 0,
});

function deriveRate(counts: GoalReportCounts): GoalReportCounts {
  counts.visit_conversion_rate_numerator = counts.converted_visits;
  counts.visit_conversion_rate_denominator = counts.visits;
  counts.visit_conversion_rate = counts.visits ? counts.converted_visits / counts.visits : null;
  return counts;
}

function goalCardinalityError(): ReportError {
  return new ReportError(
    "report_cardinality_exceeded",
    `The conversion breakdown has more than ${REPORT_LIMITS.maxGroups} dimension combinations; narrow the range or filters`,
  );
}

function goalDimensionValues(
  dimensions: GoalDimensionRef[],
  event: WebReportEventRow | null,
  session: VisitAttribution | undefined,
  firstPage: Pick<WebReportEventRow, "web"> | undefined,
): ReportDimensionValue[] {
  return dimensions.map((dimension) => goalDimensionValue(dimension, event, session, firstPage));
}

function filtersMatch(
  event: WebReportEventRow | null,
  session: VisitAttribution | undefined,
  firstPage: Pick<WebReportEventRow, "web"> | undefined,
  filters: GoalReportFilter[],
): boolean {
  return filters.every((filter) => goalDimensionValue(filter.ref, event, session, firstPage) === filter.value);
}

/**
 * Aggregates one bucket's conversion candidates, derived visits and conversion-to-visit links.
 * Events count by their own time. A visit conversion counts once, in the visit's own start point;
 * it enters the rate only when the visit both starts inside the window and has finalized by asOf.
 */
export function aggregateGoalReport(
  goal: ConversionGoal,
  events: WebReportEventRow[],
  firstPages: WebReportEventRow[],
  sessions: StoredVisitSession[],
  links: ReadonlyMap<number, StoredVisitSession>,
  query: GoalReportQuery,
): GoalReportPart {
  const aggregator = goalReportAggregator(goal, query);
  aggregator.addVisits(sessions);
  aggregator.addFirstPages(firstPages);
  aggregator.addConversions(events, links);
  return aggregator.finish();
}

export interface GoalReportAggregator {
  /** The visits starting in the piece read, all of them before any row. */
  addVisits(sessions: StoredVisitSession[]): void;
  /** Page views to take the visits' first pages from; all of them come before any conversion. */
  addFirstPages(events: WebReportEventRow[]): void;
  /** Conversion candidates with the visits they belong to, in event-time order across calls. */
  addConversions(events: WebReportEventRow[], links: ReadonlyMap<number, StoredVisitSession>): void;
  finish(): GoalReportPart;
  /** Bytes held for what was added so far. */
  readonly bytes: number;
}

const VISIT_FINAL = 1;
const VISIT_CONVERTED = 2;

/** The first page view of each visit, with only the fields the report asks for. */
class FirstPages {
  private readonly times = new Column(true);
  private readonly ids = new Column(true);
  private readonly values = new StringTable();
  private readonly columns: { field: keyof WebContext; column: Column }[];

  constructor(fields: (keyof WebContext)[]) {
    this.columns = fields.map((field) => ({ field, column: new Column() }));
    // Number 0 stands for no value.
    this.values.intern("");
  }

  offer(visit: number, page: WebReportEventRow): void {
    const time = this.times.get(visit);
    if (time !== 0 && (page.ts > time || (page.ts === time && page.id >= this.ids.get(visit)))) return;
    this.times.set(visit, page.ts);
    this.ids.set(visit, page.id);
    for (const { field, column } of this.columns) {
      const value = page.web?.[field];
      column.set(visit, value === null || value === undefined || value === "" ? 0 : this.values.intern(JSON.stringify(value)));
    }
  }

  get(visit: number): Pick<WebReportEventRow, "web"> | undefined {
    if (!this.columns.length || this.times.get(visit) === 0) return undefined;
    const web: Record<string, unknown> = {};
    for (const { field, column } of this.columns) {
      const value = column.get(visit);
      web[field] = value === 0 ? null : JSON.parse(this.values.get(value));
    }
    return { web: web as Partial<WebContext> };
  }

  get bytes(): number {
    return this.times.bytes + this.ids.bytes + this.values.bytes + this.columns.reduce((n, { column }) => n + column.bytes, 0);
  }
}

/** `aggregateGoalReport` for visits and rows that arrive in pages. */
export function goalReportAggregator(goal: ConversionGoal, query: GoalReportQuery): GoalReportAggregator {
  const daily = reportCountsVisitorsDaily(query);
  const starts = reportPointStarts(query);
  const pointIndexOf = (ts: number) => reportPointIndex(starts, ts);
  const summary = newCounts();
  const points = starts.map(newCounts);
  const groups = new Map<string, { index: number; counts: GoalReportCounts; values: ReportDimensionValue[]; dimensions: Record<string, ReportDimensionValue> }>();
  const groupOf = (values: ReportDimensionValue[]) => {
    const key = JSON.stringify(values);
    let group = groups.get(key);
    if (!group) {
      if (groups.size >= REPORT_LIMITS.maxGroups) throw goalCardinalityError();
      group = {
        index: groups.size,
        counts: newCounts(),
        values,
        dimensions: Object.fromEntries(query.dimensions.map((dimension, i) => [dimension.name, values[i]!])),
      };
      groups.set(key, group);
    }
    return group;
  };

  const visits = new VisitTable([...query.dimensions, ...query.filters.map((filter) => filter.ref)]);
  const visitKeys = new StringTable();
  const visitPoint = new Column();
  const visitFlags = new Column();
  const firstPageWeb = goalReportFields(goal, query).firstPageWeb;
  const firstPages = new FirstPages(firstPageWeb);
  if (!firstPageWeb.length) visits.dropEvents();
  const visitors = new VisitorCounter();
  const visitKey = (session: StoredVisitSession) => `${session.visitorKey}\0${session.id}`;

  /** Adds a visit unless a page before already had it. Visits and their keys are numbered alike. */
  const addVisit = (session: StoredVisitSession): number => {
    const known = visitKeys.find(visitKey(session));
    if (known >= 0) return known;
    const visit = visits.add(session);
    visitKeys.intern(visitKey(session));
    visitPoint.set(visit, pointIndexOf(session.startTs));
    visitFlags.set(visit, session.endTs <= query.asOf ? VISIT_FINAL : 0);
    return visit;
  };
  const addVisits = (sessions: StoredVisitSession[]) => {
    for (const session of sessions) addVisit(session);
  };
  const addFirstPages = (events: WebReportEventRow[]) => {
    for (const page of events) {
      const visit = visits.ofEvent(page.id);
      if (visit >= 0) firstPages.offer(visit, page);
    }
  };

  // Visits take their dimensions from their first pages, so they count once all of those are in.
  let visitsCounted = false;
  const countVisits = () => {
    if (visitsCounted) return;
    visitsCounted = true;
    visits.dropEvents();
    for (let visit = 0; visit < visits.size; visit++) {
      if (!(visitFlags.get(visit) & VISIT_FINAL)) continue;
      const attribution = visits.attribution(visit);
      const firstPage = firstPages.get(visit);
      if (!filtersMatch(null, attribution, firstPage, query.filters)) continue;
      summary.visits += 1;
      const point = points[visitPoint.get(visit)];
      if (point) point.visits += 1;
      if (query.dimensions.length) groupOf(goalDimensionValues(query.dimensions, null, attribution, firstPage)).counts.visits += 1;
    }
  };

  const addConversions = (events: WebReportEventRow[], links: ReadonlyMap<number, StoredVisitSession>) => {
    countVisits();
    const candidates = [...events].sort((a, b) => a.ts - b.ts || a.id - b.id);
    for (const event of candidates) {
      if (event.ts < query.from || event.ts >= query.to || !goalEventMatches(goal, event)) continue;
      const session = links.get(event.id);
      // A visit in the window has exactly one set of dimension values, the one its denominator uses.
      // Borrowing the event's own context would put the numerator in another group than its visit.
      const inWindow = session !== undefined && session.startTs >= query.from && session.startTs < query.to;
      // A visit from before the window, or first written after the visits were read, is not among them.
      const visit = session ? (inWindow ? addVisit(session) : visitKeys.find(visitKey(session))) : -1;
      const attribution = visit >= 0 ? visits.attribution(visit) : session;
      const firstPage = visit >= 0 ? firstPages.get(visit) : undefined;
      const context = inWindow ? null : event;
      if (!filtersMatch(context, attribution, firstPage, query.filters)) continue;
      const pointIndex = pointIndexOf(event.ts);
      const point = points[pointIndex];
      const group = query.dimensions.length ? groupOf(goalDimensionValues(query.dimensions, context, attribution, firstPage)) : null;
      const targets = [summary, ...(point ? [point] : []), ...(group ? [group.counts] : [])];
      for (const counts of targets) counts.conversions += 1;
      const visitor = visitorOf(event, daily);
      if (visitor) {
        const found = visitors.add(visitor, pointIndex, group ? group.index : null);
        if (found & NEW_IN_REPORT) summary.converted_visitors += 1;
        if (point && found & NEW_IN_POINT) point.converted_visitors += 1;
        if (group && found & NEW_IN_GROUP) group.counts.converted_visitors += 1;
      }
      if (!session) {
        for (const counts of targets) counts.orphaned_conversions += 1;
        continue;
      }
      if (!inWindow) {
        for (const counts of targets) counts.cross_boundary_conversions += 1;
        continue;
      }
      const flags = visitFlags.get(visit);
      if (!(flags & VISIT_FINAL)) {
        for (const counts of targets) counts.unfinalized_visit_conversions += 1;
        continue;
      }
      if (flags & VISIT_CONVERTED) continue;
      visitFlags.set(visit, flags | VISIT_CONVERTED);
      // A converted visit belongs to the same time cohort as its denominator: the visit start.
      // Conversion events themselves remain in the later point at which they happened.
      summary.converted_visits += 1;
      const start = points[visitPoint.get(visit)];
      if (start) start.converted_visits += 1;
      if (group) group.counts.converted_visits += 1;
    }
  };

  return {
    addVisits,
    addFirstPages,
    addConversions,
    finish: () => {
      countVisits();
      return {
        summary: deriveRate(summary),
        points: points.map(deriveRate),
        rows: [...groups.entries()].map(([key, group]) => ({ key, values: group.values, dimensions: group.dimensions, ...deriveRate(group.counts) })),
      };
    },
    get bytes() {
      return visits.bytes + visitKeys.bytes + visitPoint.bytes + visitFlags.bytes + firstPages.bytes + visitors.bytes;
    },
  };
}

function addGoalCounts(into: GoalReportCounts, from: GoalReportCounts): void {
  into.conversions += from.conversions;
  into.converted_visitors += from.converted_visitors;
  into.converted_visits += from.converted_visits;
  into.visits += from.visits;
  into.orphaned_conversions += from.orphaned_conversions;
  into.cross_boundary_conversions += from.cross_boundary_conversions;
  into.unfinalized_visit_conversions += from.unfinalized_visit_conversions;
  deriveRate(into);
}

/** Adds the UTC-day pieces of one report. Neither a visit nor a daily visitor spans two of them. */
export function mergeGoalReportParts(parts: GoalReportPart[]): GoalReportPart {
  const summary = newCounts();
  const points = (parts[0]?.points ?? []).map(() => newCounts());
  const rows = new Map<string, GoalReportRow>();
  for (const part of parts) {
    addGoalCounts(summary, part.summary);
    part.points.forEach((point, i) => addGoalCounts(points[i]!, point));
    for (const row of part.rows) {
      const merged = rows.get(row.key);
      if (merged) {
        addGoalCounts(merged, row);
        continue;
      }
      if (rows.size >= REPORT_LIMITS.maxGroups) throw goalCardinalityError();
      rows.set(row.key, { ...row });
    }
  }
  return { summary, points, rows: [...rows.values()] };
}

function compareDimensionValues(a: ReportDimensionValue, b: ReportDimensionValue): number {
  if (a === b) return 0;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return String(a) < String(b) ? -1 : 1;
}

/** Deterministic conversion-row order: the requested metrics in order, then dimensions. */
export function sortGoalReportRows(rows: GoalReportRow[], query: GoalReportQuery): GoalReportRow[] {
  return [...rows].sort((a, b) => {
    for (const metric of query.metrics) {
      const av = a[metric];
      const bv = b[metric];
      if (av === null && bv === null) continue;
      if (av === null) return 1;
      if (bv === null) return -1;
      const diff = bv - av;
      if (diff) return diff;
    }
    for (let i = 0; i < query.dimensions.length; i++) {
      const diff = compareDimensionValues(a.values[i] ?? UNKNOWN_DIMENSION, b.values[i] ?? UNKNOWN_DIMENSION);
      if (diff) return diff;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

/** The selected public metrics, always beside the finalized-visit population that makes the rate auditable. */
export function goalReportMetrics(query: GoalReportQuery, counts: GoalReportCounts): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const metric of query.metrics) out[metric] = counts[metric];
  if (query.metrics.includes("visit_conversion_rate")) {
    out.visit_conversion_rate_numerator = counts.visit_conversion_rate_numerator;
    out.visit_conversion_rate_denominator = counts.visit_conversion_rate_denominator;
  }
  out.visits = counts.visits;
  return out;
}

function canonicalGoalQuery(goal: ConversionGoal, query: GoalReportQuery, bucket: string): string {
  return JSON.stringify({
    bucket,
    goal: { id: goal.id, kind: goal.kind, event: goal.eventName, route: goal.route, props: goal.props },
    time: {
      range: query.timeInput.range,
      from: query.timeInput.from === null ? null : String(query.from),
      to: query.timeInput.to === null ? null : String(query.to),
    },
    interval: query.interval,
    metrics: query.metrics,
    offsetMinutes: query.timeZoneName ? null : query.offsetMinutes,
    timeZoneName: query.timeZoneName,
    dimensions: query.dimensions.map((dimension) => [dimension.canonical, dimension.name]),
    filters: query.filters.map((filter) => JSON.stringify([filter.ref.canonical, filter.ref.name, filter.value])).sort(),
    limit: query.limit,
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

export interface GoalReportCursor {
  offset: number;
  from: number;
  to: number;
  asOf: number;
}

export function encodeGoalReportCursor(offset: number, goal: ConversionGoal, query: GoalReportQuery, bucket: string): string {
  return `gr_${offset.toString(36)}_${fingerprint(canonicalGoalQuery(goal, query, bucket))}_${query.asOf.toString(36)}_${query.from.toString(36)}_${query.to.toString(36)}`;
}

/** Reads a cursor for the identical goal query, or returns a validation error. */
export function decodeGoalReportCursor(raw: string | null, goal: ConversionGoal, query: GoalReportQuery, bucket: string): GoalReportCursor | string {
  if (raw === null || raw === "") return { offset: 0, from: query.from, to: query.to, asOf: query.asOf };
  const match = /^gr_([1-9a-z][0-9a-z]*)_([0-9a-f]{8})_(-?[0-9a-z]+)_(-?[0-9a-z]+)_(-?[0-9a-z]+)$/.exec(raw);
  if (!match) return "cursor is not a conversion-report cursor";
  if (match[2] !== fingerprint(canonicalGoalQuery(goal, query, bucket))) return "cursor belongs to a different conversion report query";
  const offset = Number.parseInt(match[1]!, 36);
  const asOf = Number.parseInt(match[3]!, 36);
  const from = Number.parseInt(match[4]!, 36);
  const to = Number.parseInt(match[5]!, 36);
  if (!Number.isSafeInteger(offset) || offset <= 0 || !Number.isSafeInteger(asOf) || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) {
    return "cursor does not carry a valid page and report window";
  }
  const fromPinned = query.timeInput.from !== null;
  const toPinned = query.timeInput.to !== null;
  if ((fromPinned && from !== query.from) || (toPinned && to !== query.to) || (!fromPinned && to - from !== query.to - query.from)) {
    return "cursor does not match the report window of this query";
  }
  return { offset, from, to, asOf };
}

export const GOAL_REPORT_MODEL = {
  window: "half-open [from,to): conversion events count at their event time; rate-denominator visits and converted visits count at their visit start time",
  conversion:
    "a conversion is a scanned ordinary counted event matching the goal exactly; multiple matching events in one visit count as conversion events but only one converted visit",
  attribution:
    "visits preserve acquisition from their first page view; entry_path and exit_path are visit fields; other dimensions use the first page when available and then the conversion event's own sanitized context",
  orphans:
    "an orphaned conversion has no overlapping derived visit; it counts in conversions and converted_visitors, but never in converted_visits or the visit conversion rate",
  boundaries:
    "a conversion linked to a visit that started outside the window counts in conversions and converted_visitors and is reported as cross_boundary_conversions, but is outside the visit-rate numerator and denominator; conversions in visits still open at the read time are unfinalized_visit_conversions until the 30-minute timeout passes",
  denominator: "visit_conversion_rate is converted_visits divided by finalized visits that started in the same half-open report window",
  interactions: `ordinary counted custom events qualify for session attribution; gauges, timing samples, monitored heartbeat streams and ambient heartbeat/ping/visibility/timer names do not; visits close after ${VISIT_TIMEOUT_MS / 1000} seconds idle`,
} as const;
