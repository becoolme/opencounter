import { Bucket, SHARED_LIVE_HEADER } from "./bucket";
import type { Env } from "./env";
import { renderDashboard, type DashboardSession, type PublicView } from "./dashboard";
import { renderDocs } from "./docs";
import { renderLanding } from "./landing";
import {
  accessAllowsAction,
  allKey,
  coversBucket,
  coversProject,
  multiKey,
  normalizePrincipal,
  ownerConstraint,
  ownerForCreation,
  permissionDecision,
  systemAdmin,
  tenancyForStoredOwner,
  tenancyOwner,
  type Principal,
  type PrincipalInput,
} from "./authz";
import { MCP_PARSE_ERROR, handleMcp, type McpCall, type McpScope } from "./mcp";
import { NUMBER_FLOW_JS } from "./vendor/number-flow";
import { TRACKER_INTERACTIONS_JS, TRACKER_INTERACTIONS_VERSION, TRACKER_JS, TRACKER_VERSION, TRACKER_WEB_JS, TRACKER_WEB_VERSION } from "./vendor/tracker";
import { parseOrigins } from "./origins";
import { FAVICON_ICO_BASE64, FAVICON_SVG } from "./favicon";
import { OG_PNG_BASE64 } from "./og";
import { MAX_QUERY_TIME, METRICS, autoInterval, parseRange, renderEmbed, renderEmbedError, type EmbedOptions, type Metric } from "./embed";
import {
  generateAllKey,
  generateApiKey,
  keyPrefix,
  generateProjectKey,
  isAllKey,
  parseApiKey,
  parseIngestKey,
  parseProjectKey,
  randomHex,
  safeEqual,
  sha256Hex,
} from "./keys";
import { ArchiveTooLarge, archiveBreakdown, archiveCoverageStart, archiveReadCost, archivedNdjson, archivedReportEvents, listArchive, type ArchiveObject } from "./archive";
import { ACTIVE_EVENT, ACTIVE_WINDOW_MS, mergeActiveSummaries, parseActiveWindow } from "./active";
import { mergeBreakdown, mergeNames, mergePropKeys, mergeSeries, rangeVisitors } from "./merge";
import { OVERVIEW_EVENT_CHARTS, OVERVIEW_MARKS, chartNames, OVERVIEW_NAMES, OVERVIEW_REASONS, OVERVIEW_RECENT, failingName, type OverviewAsk, type SeriesAsk } from "./overview";
import { readTicket, signTicket } from "./live";
import { MAX_MARKS, parseMark, type Mark } from "./marks";
import { ALERT_INCIDENT_STATUSES, ALERT_TRANSITIONS, MAX_ALERTS, type AlertIncidentStatus, type AlertTransitionKind } from "./alerts";
import {
  MAX_STATS,
  STAT_COMPARISONS,
  STAT_DIRECTIONS,
  STAT_METRICS,
  defaultStatDirection,
  parseStat,
  statStatusProblem,
  type StatComparisonMode,
  type StatDirection,
  type StatInput,
  type StatMetric,
  type StatStatus,
} from "./stats";
import { aggregateMetricComparison, comparisonCaveats, type MetricComparisonRead } from "./compare";
import { MAX_ALERT_DESTINATIONS } from "./alert-deliveries";
import { MAX_CHART_BATCH, MAX_CHARTS, parseChart, parseChartList, type ChartConfig } from "./charts";
import { MAX_PROPERTY_ROLLUP_KEYS, MAX_PROPERTY_ROLLUP_VALUES, parsePropertyRollupKeys, type PropertyRollupSetting } from "./property-rollups";
import {
  authorizationServerMetadata,
  exchangeToken,
  issueCode,
  mayManage,
  oauthSecret,
  parseAuthorize,
  protectedResourceMetadata,
  redirectWith,
  registerClient,
  renderConsent,
  renderOAuthError,
  verifyAccessToken,
  type AuthorizeRequest,
  type Grant,
} from "./oauth";
import type { ConsentView } from "./oauth";
import { identifyResources, resolveGrant } from "./grants";
import { MAX_PROJECT_BUCKETS, MAX_SHARE_LINKS, PUBLIC_RANGES, type ShareLink, defaultPublicRange, parsePublicRanges, type PublicRange } from "./projects";
import { Registry } from "./registry";
import { parseRetention } from "./retention";
import { createUsageService, USAGE_MONTH_RE, USAGE_STABLE_ATTEMPTS } from "./usage";
import { DAY, INTERVALS, SERIES_INCLUDES, parseInterval, rawScanErrorInfo, usageMonth, type Access, type Interval, type KeyScope, type PropFilter, type SeriesInclude, type SeriesResult, type UsageDays } from "./store";
import { buildDaily, buildProjects, type UsageDailySource } from "./usage-daily";
import { BUCKET_RE, ENGAGEMENT_EVENT, LIMITS, NAME_RE, PAGE_VIEW, PROP_KEY_RE, eventFingerprints, parseBatch, validationErrorCode } from "./validate";
import { durationField } from "./monitor";
import { VISIT_TIMEOUT_MS, type StoredVisitSession, type VisitCursor } from "./sessions";
import {
  REPORT_DIMENSIONS,
  REPORT_LIMITS,
  REPORT_METRICS,
  ReportError,
  aggregateWebReportEvents,
  decodeReportCursor,
  encodeReportCursor,
  namedTimeZoneOffsetMinutes,
  mergeWebReportParts,
  parseWebReportQuery,
  reportMetrics,
  reportCountsVisitorsDaily,
  reportPieceMiddle,
  reportPieces,
  reportPointStarts,
  sortWebReportRows,
  webReportAggregator,
  webReportFields,
  webReportUsesVisits,
  type WebReportEventRow,
  type WebReportPart,
  type WebReportQuery,
  type WebReportFields,
} from "./report";
import { createCheckedCore, createCore, type CoreError, type CoreEventBatchInput } from "./core";
import {
  GOAL_REPORT_MODEL,
  decodeGoalReportCursor,
  encodeGoalReportCursor,
  goalEventMatches,
  goalJson,
  goalReportAggregator,
  goalReportFields,
  goalReportMetrics,
  mergeGoalReportParts,
  parseGoalCreate,
  parseGoalPatch,
  parseGoalReportQuery,
  sortGoalReportRows,
  type ConversionGoal,
  type GoalReportPart,
  type GoalReportQuery,
} from "./goals";
import { EXPERIMENT_LIMITS, experimentJson, parseExperimentCreate, parseExperimentPatch } from "./experiments";
import {
  aggregateEngagementEvents,
  decodeEngagementCursor,
  encodeEngagementCursor,
  engagementMetrics,
  ENGAGEMENT_REPORT_LOOKAHEAD_MS,
  mergeEngagementParts,
  parseEngagementReportQuery,
  sortEngagementRows,
  type EngagementReportQuery,
} from "./engagement";

export { Bucket, Registry };
export { allKey, multiKey, ownerAdmin, ownerTenancy, systemAdmin, systemTenancy } from "./authz";
export type { LegacyPrincipal, Principal, PrincipalInput, Tenancy } from "./authz";

/** The scripts sites load. web.js is the all-automatic one: browsers keep it for 12 hours, so a new version reaches every site within a day. */
const BROWSER_SCRIPTS = new Map([
  ["/tracker.js", { js: TRACKER_JS, version: TRACKER_VERSION, maxAge: 300 }],
  ["/tracker-interactions.js", { js: TRACKER_INTERACTIONS_JS, version: TRACKER_INTERACTIONS_VERSION, maxAge: 300 }],
  ["/web.js", { js: TRACKER_WEB_JS, version: TRACKER_WEB_VERSION, maxAge: 12 * 3600 }],
]);

const INGEST_CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "86400",
};

/** Read endpoints answer browsers too when called with an API key. */
const READ_CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "authorization",
  "access-control-max-age": "86400",
};

/**
 * What anyone can read from a public project: counts, failure reasons and marks. Property values
 * can carry more than the owner meant to show, so property breakdowns still need a key.
 */
function publicRead(action: string, q: URLSearchParams): boolean {
  if (action === "GET /breakdown") return (q.get("by") ?? "reason") === "reason";
  return action === "GET /names" || action === "GET /series" || action === "GET /marks" || action === "GET /overview";
}

/**
 * A public project that shares only some time ranges answers only for those: `range` must be one
 * of them (left out, the default one) and `from`/`to` are refused. Sharing every range keeps reads
 * as open as before. Returns a message when the query asks for more.
 */
function limitPublicRange(q: URLSearchParams, ranges: readonly PublicRange[]): string | null {
  if (ranges.length === PUBLIC_RANGES.length) return null;
  const shared = `This page shares only ${ranges.join(", ")}`;
  if (q.has("from") || q.has("to")) return shared;
  if (!q.has("range")) q.set("range", defaultPublicRange(ranges));
  return (ranges as readonly string[]).includes(q.get("range")!) ? null : shared;
}

/** A share link reads with `Bearer ocs_<token>`, the token being the hex in its `/s/` path. */
const SHARE_PREFIX = "ocs_";
const SHARE_TOKEN_RE = /^ocs_([0-9a-f]{32})$/;
const MAX_POINTS = 2000;
const MAX_API_KEYS = 100;
const MAX_ALL_KEYS = 100;
/** At most this many projects, and this many buckets, in one limited key's scope. */
const MAX_KEY_SCOPE = 100;

export default {
  fetch: (request, env) => handleRequest(request, env),
} satisfies ExportedHandler<Env>;

/** `as` answers for a caller already known, such as an MCP session, instead of reading the bearer token. */
/** Answers a request; `as`, when given, is who is calling instead of what the request carries. */
/** What a front end that signs people in itself adds: the signed-in person, for the dashboard. */
export interface HandleOptions {
  dashboard?: DashboardSession;
}

export async function handleRequest(request: Request, env: Env, as?: PrincipalInput, options: HandleOptions = {}): Promise<Response> {
  try {
    return await route(request, env, as ? normalizePrincipal(as) : undefined, options);
  } catch (err) {
    if (err instanceof HttpError) return error(err.status, err.code, err.message);
    if (err instanceof ReportError) return error(400, err.code, err.message);
    const scanError = rawScanErrorInfo(err);
    if (scanError) return error(400, scanError.code, scanError.message);
    console.error(err);
    return error(500, "internal_error", "Something went wrong");
  }
}

const MCP_CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "access-control-max-age": "86400",
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

const FAVICON_ICO = Uint8Array.from(atob(FAVICON_ICO_BASE64), (c) => c.charCodeAt(0));
const OG_PNG = Uint8Array.from(atob(OG_PNG_BASE64), (c) => c.charCodeAt(0));

// Page-view analytics on the public pages (landing and docs).
const ANALYTICS_CSP = "script-src https://click.pageview.click; connect-src https://click.pageview.click";

function bearer(req: Request): string {
  const auth = req.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
}

function error(status: number, code: string, message: string, extra: object = {}, headers?: Record<string, string>) {
  return json(status, { error: { code, message, ...extra } }, headers);
}

/** Maps a typed Core failure onto the deployment's existing REST error contract. */
function coreFailure(err: CoreError, headers?: Record<string, string>): Response {
  const status =
    err.code === "unauthorized" ? 401
    : err.code === "forbidden" ? 403
    : err.code === "bucket_not_found" || err.code === "project_not_found" || err.code === "monitoring_not_found" || err.code === "key_not_found" ? 404
    : err.code === "bucket_taken" || err.code === "project_taken" || err.code === "project_full" || err.code === "bucket_exists" || err.code === "buckets_need_project" || err.code === "project_has_buckets" || err.code === "too_many_keys" ? 409
    : 400;
  return error(status, err.code, err.message, { ...(err.details ? { details: err.details } : {}), ...(err.buckets ? { buckets: err.buckets } : {}) }, headers);
}

/** The ingest-key endpoints have always answered bad settings with `invalid_query`. */
const ingestKeyFailure = (err: CoreError) => coreFailure(err.code === "invalid_input" ? { ...err, code: "invalid_query" } : err);

async function route(req: Request, env: Env, as?: Principal, options: HandleOptions = {}): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/health") return json(200, { ok: true, service: "opencounter" });
  if ((path === "/" || path === "/docs") && (req.method === "GET" || req.method === "HEAD")) {
    const landing = path === "/";
    return new Response(landing ? renderLanding(url.origin) : renderDocs(url.origin), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; ${ANALYTICS_CSP}`,
        "x-content-type-options": "nosniff",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (path === "/mcp") return mcp(req, env, url);
  if (path.startsWith("/.well-known/") || path.startsWith("/oauth/")) {
    const res = await oauth(req, env, url, path, as);
    if (res) return res;
  }

  if ((path === "/favicon.ico" || path === "/favicon.svg") && (req.method === "GET" || req.method === "HEAD")) {
    const ico = path === "/favicon.ico";
    return new Response(ico ? FAVICON_ICO : FAVICON_SVG, {
      headers: {
        "content-type": ico ? "image/x-icon" : "image/svg+xml",
        "x-content-type-options": "nosniff",
        "cache-control": "public, max-age=86400",
      },
    });
  }

  // The share card linked from the public pages' og:image and twitter:image.
  if (path === "/og.png" && (req.method === "GET" || req.method === "HEAD")) {
    return new Response(OG_PNG, {
      headers: { "content-type": "image/png", "x-content-type-options": "nosniff", "cache-control": "public, max-age=86400" },
    });
  }

  // The animated-number component the dashboard loads. The URL carries the version, so it caches for good.
  if (path === "/dashboard/number-flow.js" && (req.method === "GET" || req.method === "HEAD")) {
    return new Response(NUMBER_FLOW_JS, {
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  }

  // The browser trackers: served deferred by the copyable snippets, with or without ?v=.
  const script = BROWSER_SCRIPTS.get(path);
  if (script && (req.method === "GET" || req.method === "HEAD")) {
    const versioned = url.searchParams.get("v") === script.version;
    return new Response(req.method === "HEAD" ? null : script.js, {
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cross-origin-resource-policy": "cross-origin",
        "cache-control": versioned ? "public, max-age=31536000, immutable" : `public, max-age=${script.maxAge}`,
      },
    });
  }

  if (path === "/dashboard" && (req.method === "GET" || req.method === "HEAD")) return dashboardPage(url, null, options.dashboard ?? null);

  // A public project's dashboard, read-only and open to anyone.
  const shared = /^\/p\/([^/]+)$/.exec(path);
  if (shared && (req.method === "GET" || req.method === "HEAD")) {
    const name = shared[1]!;
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    const p = BUCKET_RE.test(name) ? await registry.getProject(name) : null;
    return dashboardPage(url, p?.public ? { project: p.name, buckets: p.buckets, ranges: p.publicRanges } : { missing: true });
  }

  // A share link's dashboard: the buckets and time ranges the link shows, read-only.
  const link = /^\/s\/([0-9a-f]{32})$/.exec(path);
  if (link && (req.method === "GET" || req.method === "HEAD")) {
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    const use = await registry.useShareLink(link[1]!);
    return dashboardPage(url, use ? { project: use.project, buckets: use.buckets, ranges: use.ranges, live: use.live, share: SHARE_PREFIX + link[1] } : { missing: true, share: true });
  }


  if (path === "/v1/events") {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: INGEST_CORS });
    if (req.method !== "POST") return error(405, "method_not_allowed", "Use POST", {}, INGEST_CORS);
    return ingest(req, env, url);
  }

  if (path === "/v1/engagement") {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: INGEST_CORS });
    if (req.method !== "POST") return error(405, "method_not_allowed", "Use POST", {}, INGEST_CORS);
    return ingestEngagement(req, env, url);
  }

  if (path === "/v1/live/tickets") {
    if (req.method !== "POST") return error(405, "method_not_allowed", "Use POST");
    const shareToken = !as ? bearer(req) : null;
    if (shareToken?.startsWith(SHARE_PREFIX)) return shareTicket(req, env, shareToken);
    const who: Principal | Response = as ?? (await principal(bearer(req), env));
    if (who instanceof Response) return who;
    const body = await readJson(req);
    const raw = body.buckets;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PROJECT_BUCKETS) {
      throw bad(`buckets must be a list of 1 to ${MAX_PROJECT_BUCKETS} bucket names`);
    }
    for (const b of raw) {
      if (typeof b !== "string" || !BUCKET_RE.test(b)) throw bad(`${JSON.stringify(b)} is not a bucket name`);
    }
    // Live pushes the same counts a read key may query, so any key may open the buckets it covers.
    const outside = (raw as string[]).find((b) => !coversBucket(who, b));
    if (outside) return error(403, "forbidden", `This key does not cover bucket "${outside}"`);
    const owner = ownerConstraint(who);
    if (owner !== null) {
      const mine = new Set((await env.REGISTRY.get(env.REGISTRY.idFromName("registry")).list(owner)).map((b) => b.name));
      const other = (raw as string[]).find((b) => !mine.has(b));
      if (other) return error(404, "bucket_not_found", `Bucket "${other}" does not exist`);
    }
    const t = await signTicket(env.ADMIN_TOKEN!, [...new Set(raw as string[])], Date.now(), false, who.kind === 'admin' || who.access === 'manage');
    return json(201, { ticket: t.ticket, expiresAt: iso(t.expiresAt) }, { "cache-control": "no-store" });
  }

  const live = /^\/v1\/buckets\/([^/]+)\/live$/.exec(path);
  if (live) return openLive(req, env, url, live[1]!);

  const projectEmbed = /^\/embed\/p\/([^/]+)$/.exec(path);
  if (projectEmbed) return embed(req, env, url, { project: projectEmbed[1]! });
  const embedMatch = /^\/embed\/([^/]+)$/.exec(path);
  if (embedMatch) return embed(req, env, url, { bucket: embedMatch[1]! });

  if (path === "/v1/projects" || path.startsWith("/v1/projects/")) return projects(req, env, url, path, as);

  if (path === "/v1/keys" || path.startsWith("/v1/keys/")) return allKeys(req, env, path, as);

  if (path === "/v1/settings/retention") {
    const who = as ?? (await principal(bearer(req), env));
    if (who instanceof Response) return who;
    const retentionDenied = () => error(403, "forbidden", "Only the admin token or an all-scope key can use the global retention");
    if (permissionDecision(who, "global", "retention", "read") === "forbidden") return retentionDenied();
    if (req.method === "GET") {
      const retention = await createCore(env).manage.getGlobalRetention(who);
      return retention.ok ? json(200, retention.value) : coreFailure(retention.error);
    }
    if (req.method !== "PUT") return error(405, "method_not_allowed", "Use GET or PUT");
    const write = permissionDecision(who, "global", "retention", "write");
    if (write === "manage-required") return readOnly();
    if (write === "forbidden") return retentionDenied();
    const retention = await createCore(env).manage.setGlobalRetention(who, await retentionBody(req));
    return retention.ok ? json(200, retention.value) : coreFailure(retention.error);
  }

  if (path === "/v1/usage") return usage(req, env, url, as);

  if (path !== "/v1/buckets" && !path.startsWith("/v1/buckets/")) return error(404, "not_found", "No such route");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: READ_CORS });

  const parts = path.split("/").slice(3);
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
  const bucket = parts[0];
  const token = bearer(req);
  const ingestKey = !as && token ? parseIngestKey(token) : null;

  if (ingestKey) {
    // A bucket's ingest key may also add marks to it, so a deploy script needs only that key.
    if (req.method !== "POST" || parts.length !== 2 || parts[1] !== "marks") {
      return error(403, "forbidden", "Ingest keys can send events and add marks only");
    }
    if (ingestKey.bucket !== bucket) return error(401, "unauthorized", "Unknown ingest key");
    const stub = env.BUCKET.get(env.BUCKET.idFromName(bucket));
    const allowed = await stub.isIngestKey(await sha256Hex(token));
    if (allowed === "forbidden") return error(403, "forbidden", "This ingest key does not allow this request", {}, INGEST_CORS);
    if (!allowed) return error(401, "unauthorized", "Unknown ingest key", {}, INGEST_CORS);
    return bucketAction(req, stub, registry, bucket, "POST /marks", url, env, env.ARCHIVE);
  }
  if (!as && token?.startsWith(SHARE_PREFIX)) return sharedRecent(req, env, url, parts, token);
  const who = as ?? (await principal(token, env));
  if (who instanceof Response) return who;
  if (bucket === undefined) {
    if (permissionDecision(who, "bucket", "list") !== "allow") return error(403, "forbidden", "This key can only use its own bucket or project");
    if (req.method !== "GET") return error(405, "method_not_allowed", "Use GET");
    const listed = await createCore(env).manage.listBuckets(who);
    if (!listed.ok) return coreFailure(listed.error);
    return json(200, { buckets: listed.value });
  }
  if (!BUCKET_RE.test(bucket)) {
    return error(400, "invalid_bucket", "Bucket names are 1-63 lowercase letters, digits or dashes");
  }
  const stub = env.BUCKET.get(env.BUCKET.idFromName(bucket));
  const action = `${req.method} /${parts.slice(1).join("/")}`;
  const denied = bucketDenied(who, bucket, action);
  if (denied) return denied;
  const owner = ownerConstraint(who);
  if (owner !== null) {
    // Another owner's bucket is answered as if it did not exist, except that its name is taken.
    const held = (await registry.ownerOf(bucket)).bucket;
    if (held !== owner && (held !== null || action !== "PUT /")) {
      return held !== null && action === "PUT /"
        ? error(409, "bucket_taken", `The name "${bucket}" is taken; pick another`)
        : error(404, "bucket_not_found", `Bucket "${bucket}" does not exist`);
    }
  }
  const res =
    action === "GET /overview"
      ? await overviewRead(env, [bucket], url, { bucket }, overviewMode(who))
      : await bucketAction(req, stub, registry, bucket, action, url, env, env.ARCHIVE, who);
  if (who.kind !== "admin" && who.access === "read") for (const [k, v] of Object.entries(READ_CORS)) res.headers.set(k, v);
  return res;
}

const readOnly = () => error(403, "forbidden", "This key is read-only; it can read names, monitoring, series, breakdowns, properties, web and conversion reports, marks, stats, alerts and comparisons only", {}, READ_CORS);

/** The matrix operation an endpoint action performs on its bucket or project. */
function actionOperation(action: string): { operation: "create" | "read" | "update" | "delete" | "retention"; retentionMode: "read" | "write" } {
  if (action === "PUT /") return { operation: "create", retentionMode: "write" };
  if (action.endsWith(" /retention")) return { operation: "retention", retentionMode: action.startsWith("GET ") ? "read" : "write" };
  if (action.includes("/alerts/destinations")) return { operation: "update", retentionMode: "write" };
  if (action.startsWith("GET ") || action === "POST /charts/data") return { operation: "read", retentionMode: "read" };
  if (action === "DELETE /") return { operation: "delete", retentionMode: "write" };
  // Deleting a child object, such as a stat or key, updates its bucket or project.
  return { operation: "update", retentionMode: "write" };
}

/** Why a caller may not call `action` on a bucket, or null when it may. */
function bucketDenied(who: Principal, bucket: string, action: string): Response | null {
  if (!coversBucket(who, bucket)) {
    if (who.kind === "bucket") return error(401, "unauthorized", "Unknown API key", {}, READ_CORS);
    if (who.kind === "project") return error(403, "forbidden", `Project "${who.name}" does not hold bucket "${bucket}"`, {}, READ_CORS);
    if (who.kind === "multi") return error(403, "forbidden", `This key does not cover bucket "${bucket}"`, {}, READ_CORS);
  }
  if (!accessAllowsAction(who, action)) return readOnly();
  const { operation, retentionMode } = actionOperation(action);
  const decision = permissionDecision(who, "bucket", operation, retentionMode);
  if (decision === "allow") return null;
  if (decision === "manage-required") return readOnly();
  // A bucket may sit in other projects too, so a project key does not create or delete one.
  if ((who.kind === "project" || who.kind === "multi") && (action === "PUT /" || action === "DELETE /")) {
    return error(403, "forbidden", `A ${who.kind === "project" ? "project" : "limited"} key cannot create or delete buckets`);
  }
  return error(403, "forbidden", `This key cannot ${operation} bucket "${bucket}"`, {}, READ_CORS);
}

/** Why a caller may not call `action` on a project, or null when it may. */
function projectDenied(who: Principal, project: string, action: string): Response | null {
  if (!coversProject(who, project)) {
    if (who.kind === "bucket") return error(403, "forbidden", "API keys can only use their own bucket", {}, READ_CORS);
    if (who.kind === "project") return error(401, "unauthorized", "Unknown project key", {}, READ_CORS);
    if (who.kind === "multi") return error(403, "forbidden", `This key does not cover project "${project}"`, {}, READ_CORS);
  }
  if (!accessAllowsAction(who, action)) return readOnly();
  const { operation, retentionMode } = actionOperation(action);
  const decision = permissionDecision(who, "project", operation, retentionMode);
  if (decision === "allow") return null;
  if (decision === "manage-required") return readOnly();
  // Choosing the buckets would widen what the key reaches.
  if ((who.kind === "project" || who.kind === "multi") && action === "PUT /") {
    return error(403, "forbidden", "Only the admin token or an all-scope key can create a project or change its buckets");
  }
  return error(403, "forbidden", `This key cannot ${operation} project "${project}"`, {}, READ_CORS);
}

/**
 * The caller behind a bearer token: a key, looked up where it is kept, or else the admin token.
 * An unknown key or wrong token is answered with the error to send.
 */
async function principal(token: string, env: Env): Promise<Principal | Response> {
  const unknown = (what: string) => error(401, "unauthorized", `Unknown ${what}`, {}, READ_CORS);
  if (token) {
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    if (isAllKey(token)) {
      const use = await registry.useAllKey(await sha256Hex(token));
      if (!use) return unknown("all-scope key");
      const tenancy = tenancyForStoredOwner(use.owner);
      return use.key.scope && use.reach ? multiKey(use.key.scope.projects, use.reach, use.key.access, tenancy) : allKey(use.key.access, tenancy);
    }
    const apiKey = parseApiKey(token);
    if (apiKey) {
      const key = await env.BUCKET.get(env.BUCKET.idFromName(apiKey.bucket)).useApiKey(await sha256Hex(token));
      return key ? { kind: "bucket", name: apiKey.bucket, access: key.access } : unknown("API key");
    }
    const projectKey = parseProjectKey(token);
    if (projectKey) {
      const use = await registry.useProjectKey(projectKey.project, await sha256Hex(token));
      return use ? { kind: "project", name: projectKey.project, buckets: use.buckets, access: use.key.access } : unknown("project key");
    }
  }
  return (await checkAdmin(token, env)) ?? systemAdmin();
}

/** `/v1/keys[/:id]`: all-scope keys, which only the admin token can list, make or delete. */
async function allKeys(req: Request, env: Env, path: string, as?: Principal): Promise<Response> {
  const who = as ?? (await principal(bearer(req), env));
  if (who instanceof Response) return who;
  if (who.kind !== "admin") return error(403, "forbidden", "Only the admin token can manage all-scope keys");
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
  const owner = ownerForCreation(who);
  const id = /^\/v1\/keys\/([a-z0-9_]+)$/.exec(path)?.[1];
  if (id) {
    if (req.method !== "DELETE") return error(405, "method_not_allowed", "Use DELETE");
    return (await registry.deleteAllKey(id, owner)) ? json(200, { deleted: id }) : error(404, "key_not_found", "No such all-scope key");
  }
  if (path !== "/v1/keys") return error(404, "not_found", "No such route");
  if (req.method === "GET") return json(200, { keys: await registry.listAllKeys(owner) });
  if (req.method !== "POST") return error(405, "method_not_allowed", "Use GET or POST");
  const key = generateAllKey();
  const { scope, ...k } = await keyRequest(req, key, true);
  if (scope) {
    const [buckets, projects] = await Promise.all([registry.list(ownerConstraint(who) ?? undefined), registry.listProjects(ownerConstraint(who) ?? undefined)]);
    const missingP = scope.projects.filter((p) => !projects.some((x) => x.name === p));
    if (missingP.length) return error(404, "project_not_found", `No such project: ${missingP.join(", ")}`);
    const missingB = scope.buckets.filter((b) => !buckets.some((x) => x.name === b));
    if (missingB.length) return error(404, "bucket_not_found", `No such bucket: ${missingB.join(", ")}`);
  }
  const created = await registry.createAllKey({ ...k, scope, owner, max: MAX_ALL_KEYS });
  if (!created) return error(409, "too_many_keys", `There can be at most ${MAX_ALL_KEYS} all-scope keys`);
  return json(201, { ...created, key });
}

/**
 * `GET /v1/usage[?month=2026-12]`: events received in a UTC month (this one by default), counted
 * per event, so a batch of 50 counts 50; imports count as received too. Events of buckets deleted
 * since the queried month still count under `deleted`, whenever the deletion happened. The admin token also gets every owner's total under `owners`;
 * a caller confined to one owner (and `?owner=` for the unscoped admin) gets that owner's report.
 *
 * Opt-in `?daily=1` splits the month into UTC receipt days (`availableFrom`, null before tracking
 * and `unallocated` for totals with no daily row). Opt-in `?by=project` groups existing buckets by
 * their project now, leaving deleted or otherwise ungrouped events in `unallocated`. Default
 * responses are unchanged and do not read either breakdown.
 */
async function usage(req: Request, env: Env, url: URL, as?: Principal): Promise<Response> {
  const who = as ?? (await principal(bearer(req), env));
  if (who instanceof Response) return who;
  if (permissionDecision(who, "usage", "usage") !== "allow") return error(403, "forbidden", "Only the admin token can read usage");
  if (req.method !== "GET") return error(405, "method_not_allowed", "Use GET");
  const q = url.searchParams;
  const month = q.get("month") ?? usageMonth(Date.now());
  if (!USAGE_MONTH_RE.test(month)) throw bad("month must look like 2026-12");
  const daily = q.get("daily");
  if (daily !== null && daily !== "0" && daily !== "1" && daily !== "false" && daily !== "true") throw bad("daily must be 1 or 0");
  const wantDaily = daily === "1" || daily === "true";
  const by = q.get("by") ?? "bucket";
  if (by !== "bucket" && by !== "project") throw bad('by must be "bucket" or "project"');
  const wantProjects = by === "project";
  const restricted = ownerConstraint(who);
  const requestedOwner = q.get("owner");
  if (restricted !== null && requestedOwner !== null && requestedOwner !== restricted) {
    return error(403, "forbidden", "This caller can only read its own usage");
  }
  const owner = restricted ?? requestedOwner ?? "";
  const all = restricted === null;
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
  const service = createUsageService(env.REGISTRY, env.BUCKET);
  const scope = all ? ({ kind: "global" } as const) : ({ kind: "owner", owner } as const);
  let report = await service.report(month, scope);
  let dailyByBucket: Map<string, UsageDailySource> | null = null;
  let retiredDays: UsageDays | null = null;
  if (wantDaily) {
    // Daily rows are read after the monthly report. A deletion that moves usage in between would
    // split the same receipts between a bucket and `deleted`, so read both again until it holds still.
    for (let attempt = 1; ; attempt++) {
      const mine = report.buckets.filter((b) => b.owner === owner);
      const [infos, retiredInfo] = await Promise.all([
        Promise.all(mine.map(async (b) => (await env.BUCKET.get(env.BUCKET.idFromName(b.bucket)).usageDays(month)) ?? null)),
        registry.retiredUsageDaily(owner, month),
      ]);
      dailyByBucket = new Map(mine.map((b, i) => [b.bucket, { events: b.events, since: infos[i]?.since ?? null, days: infos[i]?.days ?? [] }]));
      retiredDays = retiredInfo;
      if ((await registry.usageOwners(month, owner)).version === report.version) break;
      if (attempt >= USAGE_STABLE_ATTEMPTS) throw new Error("Usage accounting kept changing while it was read");
      report = await service.report(month, scope);
    }
  }
  const mine = report.owners.find((o) => o.owner === owner);
  const ownBuckets = report.buckets.filter((b) => b.owner === owner);
  const events = mine?.events ?? 0;
  const deleted = mine?.retired ?? 0;
  const body: Record<string, unknown> = {
    month: report.month,
    events,
    deleted,
    buckets: ownBuckets.map((b) => ({ bucket: b.bucket, events: b.events })),
  };
  if (all) body.owners = report.owners.map(({ owner, events }) => ({ owner, events }));
  if (wantDaily && dailyByBucket && retiredDays) {
    const sources = ownBuckets.map((b) => ({ bucket: b.bucket, ...dailyByBucket!.get(b.bucket)! }));
    body.daily = buildDaily(month, sources, { events: deleted, since: retiredDays.since, days: retiredDays.days });
  }
  if (wantProjects) {
    const projects = await registry.listProjects(owner);
    const ownEvents = new Map(ownBuckets.map((b) => [b.bucket, b.events]));
    const rows = buildProjects(projects, ownEvents, wantDaily && dailyByBucket ? { month, byBucket: dailyByBucket } : undefined);
    body.projects = rows;
    body.unallocated = events - rows.reduce((n, p) => n + p.events, 0);
  }
  return json(200, body, { "cache-control": "no-store" });
}

/**
 * `POST /mcp` with a key or an OAuth token. Each tool call goes through the REST endpoints as that
 * key, so it gets exactly the access, checks and errors they have.
 */
async function mcp(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: MCP_CORS });
  const scope = await mcpScope(bearer(req), env);
  if (!scope) {
    // Points OAuth clients at the discovery document; key holders keep sending their key.
    return error(401, "unauthorized", "Sign in with OAuth, or send a key (ocr_…, ocp_… or ocg_…) as a Bearer token", {}, {
      ...MCP_CORS,
      "www-authenticate": `Bearer realm="opencounter", resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp", scope="read"`,
    });
  }
  if (req.method !== "POST") {
    return error(405, "method_not_allowed", "Use POST; this server does not stream", {}, { ...MCP_CORS, allow: "POST" });
  }
  let body: unknown;
  try {
    body = JSON.parse(await req.text());
  } catch {
    return json(400, MCP_PARSE_ERROR, MCP_CORS);
  }
  const as: Principal = scope;
  const call: McpCall = async (method, path, query, payload) => {
    const qs = query && Object.keys(query).length ? `?${new URLSearchParams(query)}` : "";
    const init: RequestInit = { method, headers: { "content-type": "application/json" } };
    if (payload !== undefined) init.body = JSON.stringify(payload);
    const res = await handleRequest(new Request(`${url.origin}/v1/${path}${qs}`, init), env, as);
    return { status: res.status, body: await res.json() };
  };
  const answer = await handleMcp(body, scope, call);
  if (answer === null) return new Response(null, { status: 202, headers: MCP_CORS });
  return json(200, answer, { ...MCP_CORS, "cache-control": "no-store" });
}

/**
 * What a bearer token reaches over MCP: a key's scope and access, or an OAuth token's grant.
 * The admin token is not accepted here; over OAuth it grants a scope of its choosing instead.
 */
async function mcpScope(token: string, env: Env): Promise<McpScope | null> {
  if (!token) return null;
  if (token.startsWith("oca_")) {
    if (!env.ADMIN_TOKEN) return null;
    const grant = await verifyAccessToken(await oauthSecret(env.ADMIN_TOKEN), token, Date.now());
    return grant ? resolveGrant(grant, env) : null;
  }
  if (!isAllKey(token) && !parseApiKey(token) && !parseProjectKey(token)) return null;
  const who = await principal(token, env);
  return who instanceof Response || who.kind === "admin" ? null : who;
}


const OAUTH_CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
  "access-control-max-age": "86400",
};

const oauthPageHeaders = (nonce: string): Record<string, string> => ({
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'`,
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
});

function oauthJson(status: number, body: unknown): Response {
  return json(status, body, { ...OAUTH_CORS, "cache-control": "no-store", pragma: "no-cache" });
}

const oauthError = (status: number, error: string, description: string) => oauthJson(status, { error, error_description: description });

/** OAuth discovery and the authorization server's endpoints; null for any other path. */
async function oauth(req: Request, env: Env, url: URL, path: string, as?: Principal): Promise<Response | null> {
  const o = url.origin;
  const get = req.method === "GET" || req.method === "HEAD";
  if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: OAUTH_CORS });
    return get ? json(200, protectedResourceMetadata(o), { ...OAUTH_CORS, "cache-control": "public, max-age=3600" }) : null;
  }
  if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration") {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: OAUTH_CORS });
    return get ? json(200, authorizationServerMetadata(o), { ...OAUTH_CORS, "cache-control": "public, max-age=3600" }) : null;
  }
  if (path !== "/oauth/register" && path !== "/oauth/token" && path !== "/oauth/authorize") return null;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: OAUTH_CORS });
  if (!env.ADMIN_TOKEN) return oauthError(503, "temporarily_unavailable", "ADMIN_TOKEN is not set on this server");
  const secret = await oauthSecret(env.ADMIN_TOKEN);
  const now = Date.now();
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));

  if (path === "/oauth/register") {
    if (req.method !== "POST") return oauthError(405, "invalid_request", "Use POST");
    let input: unknown;
    try {
      input = JSON.parse(await req.text());
    } catch {
      return oauthError(400, "invalid_client_metadata", "The body must be JSON");
    }
    const r = await registerClient(secret, input, now);
    return r.ok ? oauthJson(201, r.body) : oauthError(400, r.error, r.description);
  }

  if (path === "/oauth/token") {
    if (req.method !== "POST") return oauthError(405, "invalid_request", "Use POST");
    const type = req.headers.get("content-type") ?? "";
    let form: URLSearchParams;
    if (type.includes("application/json")) {
      const body = await readJson(req).catch(() => ({}));
      form = new URLSearchParams(Object.entries(body).filter((e): e is [string, string] => typeof e[1] === "string"));
    } else {
      form = new URLSearchParams(await req.text());
    }
    const result = await exchangeToken(form, {
      secret,
      resource: `${o}/mcp`,
      now,
      claim: (id, expiresAt) => registry.claimOnce(id, expiresAt),
      alive: async (grant) => (await resolveGrant(grant, env)) !== null,
    });
    return result.ok ? oauthJson(200, result.body) : oauthError(result.status, result.error, result.description);
  }

  // /oauth/authorize: the consent page, and the form it posts back.
  const nonce = randomHex(16);
  const page = (html: string, status = 200) => new Response(html, { status, headers: oauthPageHeaders(nonce) });
  const consent = (v: Omit<ConsentView, "nonce">) => renderConsent({ ...v, nonce });
  if (!get && req.method !== "POST") return page(renderOAuthError("Use GET or POST."), 405);
  const params = req.method === "POST" ? new URLSearchParams(await req.text()) : url.searchParams;
  const parsed = await parseAuthorize(secret, params, `${o}/mcp`);
  if (!parsed.ok) return "fatal" in parsed ? page(renderOAuthError(parsed.fatal), 400) : Response.redirect(parsed.redirect, 302);
  const ar = parsed.req;
  // A front end that signed the person in already passes them as `as`: they go straight to picking.
  const signedIn = as?.kind === "admin" ? as : null;
  const signedInOwner = signedIn ? { owner: ownerConstraint(signedIn) ?? "" } : null;
  if (get && signedInOwner) return adminConsent(ar, new URLSearchParams(), env, registry, signedInOwner, async () => page("", 500), (html) => page(html), consent);
  if (get) return page(consent({ req: ar }));
  if (params.get("decision") !== "allow") {
    return Response.redirect(redirectWith(ar.redirectUri, { error: "access_denied", error_description: "The request was cancelled", state: ar.state }), 302);
  }
  const credential = (params.get("credential") ?? "").trim();
  const retry = (message: string) => page(consent({ req: ar, error: message }), 401);
  const approve = async (grant: Grant) => {
    if (!(await resolveGrant(grant, env))) return retry("That access no longer exists. Connect it again.");
    return Response.redirect(redirectWith(ar.redirectUri, { code: await issueCode(secret, ar, grant, now), state: ar.state, iss: o }), 302);
  };
  if (signedInOwner) return adminConsent(ar, params, env, registry, signedInOwner, approve, (html) => page(html), consent);
  if (credential && safeEqual(await sha256Hex(credential), await sha256Hex(env.ADMIN_TOKEN))) {
    return adminConsent(ar, params, env, registry, null, approve, (html) => page(html), consent);
  }
  const hash = await sha256Hex(credential);
  // A key grants its own access, but never more than the client asked for.
  const a = (access: Access) => (access === "manage" && mayManage(ar) ? { a: "manage" as const } : {});
  if (isAllKey(credential)) {
    const use = await registry.useAllKey(hash);
    if (!use) return retry("That key is not valid.");
    if (!use.key.scope) return approve({ kind: "all", name: "*", h: hash, ...a(use.key.access) });
    const picked = await identifyResources(registry, use.key.scope, use.owner);
    if (!picked.projects.length && !picked.buckets.length) return retry("That key no longer reaches anything.");
    return approve({ kind: "multi", name: "*", pj: picked.projects, bk: picked.buckets, h: hash, ...a(use.key.access) });
  }
  const apiKey = parseApiKey(credential);
  if (apiKey) {
    const key = await env.BUCKET.get(env.BUCKET.idFromName(apiKey.bucket)).useApiKey(hash);
    const current = key ? await registry.getBucket(apiKey.bucket) : null;
    return key && current ? approve({ kind: "bucket", name: apiKey.bucket, g: current.generation, h: hash, ...a(key.access) }) : retry("That key is not valid.");
  }
  const projectKey = parseProjectKey(credential);
  if (projectKey) {
    const use = await registry.useProjectKey(projectKey.project, hash);
    const current = use ? await registry.getProject(projectKey.project) : null;
    return use && current
      ? approve({ kind: "project", name: projectKey.project, g: current.generation, h: hash, ...a(use.key.access) })
      : retry("That key is not valid.");
  }
  if (parseIngestKey(credential)) return retry("That is an ingest key, which can only send events. Use an API key (ocr_…) instead.");
  return retry("Paste a key (ocr_…, ocp_… or ocg_…) or the admin token.");
}

/**
 * With the admin token, the person picks what to grant, as on the Keys page: all projects, or some
 * projects (with buckets added to them later) and buckets, and with what access. A signed-in
 * owner picks among their own, and the grant stays theirs.
 */
async function adminConsent(
  ar: AuthorizeRequest,
  params: URLSearchParams,
  env: Env,
  registry: RegistryStub,
  /** Who a front end signed in, instead of the admin token riding along in the form. */
  signedIn: { owner: string } | null,
  approve: (grant: Grant) => Promise<Response>,
  page: (html: string) => Response,
  consent: (v: Omit<ConsentView, "nonce">) => string,
): Promise<Response> {
  const owner = signedIn?.owner ?? "";
  const [buckets, projects] = await Promise.all([registry.list(owner || undefined), registry.listProjects(owner || undefined)]);
  const manage = mayManage(ar);
  const a = { ...(manage && params.get("access") === "manage" ? { a: "manage" as const } : {}), ...(owner ? { o: owner } : {}) };
  let error: string | undefined;
  if (params.get("step") === "pick") {
    if (params.get("all") === "1") return approve({ kind: "all", name: "*", ...a });
    const ps = [...new Set(params.getAll("project"))].filter((p) => projects.some((x) => x.name === p));
    const covered = new Set(projects.filter((p) => ps.includes(p.name)).flatMap((p) => p.buckets));
    const bs = [...new Set(params.getAll("bucket"))].filter((b) => buckets.some((x) => x.name === b) && !covered.has(b));
    const projectRef = (name: string) => ({ n: name, g: projects.find((p) => p.name === name)!.generation });
    const bucketRef = (name: string) => ({ n: name, g: buckets.find((b) => b.name === name)!.generation });
    if (ps.length === 1 && !bs.length) return approve({ kind: "project", name: ps[0]!, g: projectRef(ps[0]!).g, ...a });
    if (!ps.length && bs.length === 1) return approve({ kind: "bucket", name: bs[0]!, g: bucketRef(bs[0]!).g, ...a });
    if (ps.length || bs.length) return approve({ kind: "multi", name: "*", pj: ps.map(projectRef), bk: bs.map(bucketRef), ...a });
    error = "Pick all projects, or at least one project or bucket.";
  }
  return page(
    consent({
      req: ar,
      error,
      manage,
      pick: { adminToken: signedIn ? "" : env.ADMIN_TOKEN!, buckets: buckets.map((b) => b.name), projects: projects.map((p) => ({ name: p.name, buckets: p.buckets })) },
    }),
  );
}

/** A retention settings body: tiers to set, `null` for forever; tiers left out inherit. */
async function retentionBody(req: Request) {
  const parsed = parseRetention(await readJson(req));
  if (typeof parsed === "string") throw new HttpError(400, "invalid_retention", parsed);
  return parsed;
}

type BucketStub = DurableObjectStub<Bucket>;
type RegistryStub = DurableObjectStub<Registry>;

interface WebReportRowsScan {
  bucket: string;
  events: WebReportEventRow[];
  /** Finalized visits starting in the window; empty unless the read asked for them. */
  sessions: StoredVisitSession[];
  scanned: number;
  bytes: number;
  rawFrom: number;
  archiveUsed: boolean;
  archiveObjects: number;
  archiveStart: number | null;
  coverageStart: number;
  complete: boolean;
  visitsUsed: boolean;
  visitSince: number;
  visitAvailableFrom: number;
  visitsIncomplete: boolean;
}

interface WebReportBucketScan extends Omit<WebReportRowsScan, "events" | "sessions" | "scanned" | "bytes"> {
  part: WebReportPart;
}

function isReportCostError(err: unknown): boolean {
  return err instanceof ReportError && err.code === "report_cost_exceeded";
}

function reportCostError(web = false): ReportError {
  const mib = (bytes: number) => `${bytes / 1024 / 1024} MiB`;
  const archive = `more than ${REPORT_LIMITS.maxArchiveEvents} archived events or ${mib(REPORT_LIMITS.maxArchiveBytes)} of archive objects`;
  const held = `${REPORT_LIMITS.maxScanEventsPerBucket} rows or ${mib(REPORT_LIMITS.maxScanBytesPerBucket)} of their fields`;
  return new ReportError(
    "report_cost_exceeded",
    web
      ? `The report scans more than ${REPORT_LIMITS.maxWebReportEvents} rows, more than ${REPORT_LIMITS.maxDayScanEvents} rows or derived visits or ${mib(REPORT_LIMITS.maxHeldBytes)} of counted visitors and visits in one bucket (in one UTC day of it over a range of more than 24 hours), more than ${held} there when it needs archived events, or ${archive}; narrow the range or read fewer buckets`
      : `The report scans more than ${REPORT_LIMITS.maxScanEvents} rows (at most ${held} and derived visits in one bucket), or ${archive}; narrow the range or read fewer buckets`,
  );
}

/** What is left of a report's cost budget after the buckets read so far. */
interface WebReportBudget {
  /** Whether this is a web report, which has its own total. */
  web?: true;
  events: number;
  archiveEvents: number;
  archiveBytes: number;
}

/** The start of the UTC day an archive object holds. */
function archiveDay(object: ArchiveObject): number {
  return Date.parse(`${object.day}T00:00:00.000Z`);
}

/** From where a bucket's raw and archived events cover the range; `archiveStart` is null when no archive was read. */
function webReportCoverage(
  query: Pick<WebReportQuery, "from" | "to" | "source">,
  raw: { rawFrom: number; lostBefore: number },
  archiveStart: number | null,
): { coverageStart: number; complete: boolean } {
  // Where events reached neither raw nor the archive, objects from before do not make up for them.
  const evidence =
    query.source === "raw"
      ? raw.rawFrom
      : Math.max(raw.lostBefore, query.source === "archive" ? (archiveStart ?? Infinity) : Math.min(raw.rawFrom, archiveStart ?? Infinity));
  const complete = evidence <= query.from;
  return { complete, coverageStart: complete ? query.from : Math.min(evidence, query.to) };
}

/**
 * Reads one raw-table event name and, when asked and available, its archived rows within the
 * report cost budget. Raw and archive rows share the same id sequence, so overlap after an
 * archive write and before its purge is deduplicated exactly.
 */
async function scanWebReportRows(
  r2: R2Bucket | undefined,
  registry: RegistryStub,
  target: { bucket: string; stub: BucketStub },
  query: Pick<WebReportQuery, "from" | "to" | "source">,
  fields: WebReportFields,
  budget: WebReportBudget,
  scanCap: { events: number; bytes: number },
  name: string = PAGE_VIEW,
  visits?: { asOf: number },
  /** Archive objects of a longer range, already listed; null when the bucket has none to list. */
  listed?: { objects: ArchiveObject[] | null },
): Promise<WebReportRowsScan | null> {
  const scanRaw = query.source !== "archive";
  const rawLimit = Math.min(scanCap.events, budget.events);
  const raw = await target.stub.webReportEvents({
    from: query.from,
    to: query.to,
    limit: Math.max(1, rawLimit),
    maxBytes: scanCap.bytes,
    fields,
    scan: scanRaw,
    name,
    asOf: visits?.asOf ?? query.to,
    visits: visits !== undefined,
    visitLimit: Math.max(1, rawLimit),
  });
  if (!raw) return null;
  const rawBytes = raw.bytes + raw.visits.bytes;
  // Visits and their evidence rows are bounded by the visit limit and the byte cap, not charged as event rows.
  const rawRows = raw.events.length;
  if (raw.truncated || raw.visits.truncated || rawRows > scanCap.events || rawRows > budget.events || rawBytes > scanCap.bytes) throw reportCostError(budget.web);
  budget.events -= rawRows;

  let archiveUsed = false;
  let archiveCount = 0;
  let archiveStart: number | null = null;
  let archived: WebReportEventRow[] = [];
  let archivedBytes = 0;
  if (query.source === "archive" && !r2) needArchive(undefined);
  const archiveTo = query.source === "archive" ? query.to : Math.min(query.to, raw.rawFrom);
  const useArchive = archiveTo > query.from && (query.source === "archive" || (query.source === "auto" && r2 !== undefined));
  if (useArchive && r2) {
    const objects = listed
      ? (listed.objects?.filter((object) => archiveDay(object) < archiveTo && archiveDay(object) + DAY > query.from) ?? null)
      : await archiveObjects(r2, target.stub, registry, target.bucket, query.from, archiveTo, true);
    if (objects !== null) archiveUsed = true;
    if (objects !== null && objects.length) {
      archiveStart = archiveCoverageStart(objects, query.from);
      const archiveLimit = Math.min(scanCap.events - rawRows, budget.events);
      const rows = await archivedReportEvents(
        r2,
        objects,
        { name, where: [], from: query.from, to: archiveTo, deletedThrough: (await target.stub.eventDeletions()) ?? {} },
        fields,
        {
          limit: Math.max(1, archiveLimit),
          maxBytes: scanCap.bytes - rawBytes,
          objectEvents: budget.archiveEvents,
          objectBytes: budget.archiveBytes,
        },
      );
      if (rows.truncated || rows.events.length > archiveLimit || rows.bytes > scanCap.bytes - rawBytes) throw reportCostError(budget.web);
      archived = rows.events;
      archivedBytes = rows.bytes;
      archiveCount = objects.length;
      budget.events -= rows.events.length;
      const cost = archiveReadCost(objects);
      budget.archiveEvents -= cost.events;
      budget.archiveBytes -= cost.bytes;
    }
  }

  const seen = new Set<number>();
  const events: WebReportEventRow[] = [];
  for (const event of [...raw.events, ...archived]) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    events.push(event);
  }

  return {
    bucket: target.bucket,
    events,
    sessions: raw.visits.sessions,
    scanned: raw.events.length + archived.length,
    bytes: rawBytes + archivedBytes,
    rawFrom: raw.rawFrom,
    archiveUsed,
    archiveObjects: archiveCount,
    archiveStart,
    ...webReportCoverage(query, raw, archiveStart),
    visitsUsed: visits !== undefined,
    visitSince: raw.visits.since,
    visitAvailableFrom: raw.visits.availableFrom,
    visitsIncomplete: raw.visits.incomplete,
  };
}

/**
 * Hands the derived visits of [from, to) to `each`, holding only a page of them at a time. Returns
 * what is known of the bucket's rows and visits; null when there is no bucket.
 */
async function readVisitPages(stub: BucketStub, q: { from: number; to: number; asOf: number; visits: boolean }, each: (sessions: StoredVisitSession[]) => void) {
  let left: number = REPORT_LIMITS.maxDayScanEvents;
  for (let after: VisitCursor | null = null; ; ) {
    const scan = await stub.webReportEvents({
      ...q,
      limit: 1,
      maxBytes: REPORT_LIMITS.maxVisitBytes,
      fields: { web: [], props: [], visitors: false },
      scan: false,
      visitLimit: REPORT_LIMITS.maxScanEventsPerBucket,
      visitsAfter: after,
    });
    if (!scan) return null;
    const { sessions, next, truncated, since, availableFrom, incomplete } = scan.visits;
    left -= sessions.length;
    if (truncated || left < 0) throw reportCostError(true);
    each(sessions);
    if (!next) return { rawFrom: scan.rawFrom, lostBefore: scan.lostBefore, since, availableFrom, incomplete };
    after = next;
  }
}

/** Refuses a report whose counting tables outgrow what a Worker can hold beside a page of rows. */
function checkHeld(aggregator: { readonly bytes: number }): void {
  if (aggregator.bytes > REPORT_LIMITS.maxHeldBytes) throw reportCostError(true);
}

/**
 * Hands the raw rows of one event name in [from, to) to `each` in event-time order, holding only a
 * page of them at a time, and charges them to every budget. False when there is no bucket.
 */
async function readRawPages(
  stub: BucketStub,
  q: { from: number; to: number; name: string; fields: WebReportFields; maxBytes: number },
  budgets: { events: number }[],
  each: (rows: WebReportEventRow[]) => void | Promise<void>,
): Promise<boolean> {
  for (let from = q.from; ; ) {
    const left = Math.min(...budgets.map((budget) => budget.events));
    const page = await stub.webReportEvents({
      from,
      to: q.to,
      limit: Math.max(1, Math.min(REPORT_LIMITS.maxScanEventsPerBucket, left)),
      maxBytes: q.maxBytes,
      fields: q.fields,
      scan: true,
      name: q.name,
      asOf: q.to,
      visits: false,
      visitLimit: 1,
    });
    if (!page) return false;
    // More rows may share the last time of a cut page, so the next page starts with that time again.
    const last = page.events.at(-1)?.ts;
    const rows = page.truncated ? page.events.filter((event) => event.ts !== last) : page.events;
    if (rows.length > left || (page.truncated && !rows.length)) throw reportCostError(true);
    for (const budget of budgets) budget.events -= rows.length;
    await each(rows);
    if (!page.truncated) return true;
    from = last!;
  }
}

/**
 * Reads one bucket's `$pv` rows within the report cost budget and aggregates them, so a project
 * report never holds the rows of more than one bucket. Over more than a day it holds only a piece of
 * whole UTC days at a time: visitors and visits never span two of them, so the pieces simply add up.
 */
async function scanWebReportBucket(
  r2: R2Bucket | undefined,
  registry: RegistryStub,
  target: { bucket: string; stub: BucketStub },
  query: WebReportQuery,
  budget: WebReportBudget,
): Promise<WebReportBucketScan | null> {
  const read = async (piece: { from: number; to: number }, listed?: { objects: ArchiveObject[] | null }): Promise<WebReportBucketScan | null> => {
    const scan = await scanWebReportRows(
      r2,
      registry,
      target,
      { ...piece, source: query.source },
      webReportFields(query),
      budget,
      { events: REPORT_LIMITS.maxScanEventsPerBucket, bytes: REPORT_LIMITS.maxScanBytesPerBucket },
      PAGE_VIEW,
      webReportUsesVisits(query) ? { asOf: query.asOf } : undefined,
      listed,
    );
    if (!scan) return null;
    const { events, sessions, scanned: _scanned, bytes: _bytes, ...rest } = scan;
    return { ...rest, part: aggregateWebReportEvents(events, query, sessions) };
  };
  /** A piece too large to hold at once, a page at a time; null when it needs archived rows, which are not read in pages. */
  const readPaged = async (piece: { from: number; to: number }): Promise<WebReportBucketScan | null> => {
    if (query.source === "archive") return null;
    const visitsUsed = webReportUsesVisits(query);
    const aggregator = webReportAggregator(query);
    const scan = await readVisitPages(target.stub, { ...piece, asOf: query.asOf, visits: visitsUsed }, (sessions) => {
      aggregator.addVisits(sessions);
      checkHeld(aggregator);
    });
    if (!scan || (query.source === "auto" && r2 !== undefined && scan.rawFrom > piece.from)) return null;
    const found = await readRawPages(
      target.stub,
      { ...piece, name: PAGE_VIEW, fields: webReportFields(query), maxBytes: REPORT_LIMITS.maxScanBytesPerBucket },
      [budget, { events: REPORT_LIMITS.maxDayScanEvents }],
      (rows) => {
        aggregator.add(rows);
        checkHeld(aggregator);
      },
    );
    if (!found) return null;
    return {
      bucket: target.bucket,
      part: aggregator.finish(),
      rawFrom: scan.rawFrom,
      archiveUsed: false,
      archiveObjects: 0,
      archiveStart: null,
      ...webReportCoverage({ ...piece, source: query.source }, scan, null),
      visitsUsed,
      visitSince: scan.since,
      visitAvailableFrom: scan.availableFrom,
      visitsIncomplete: scan.incomplete,
    };
  };
  if (!reportCountsVisitorsDaily(query)) {
    const before = { ...budget };
    try {
      return await read({ from: query.from, to: query.to });
    } catch (err) {
      if (!isReportCostError(err)) throw err;
      Object.assign(budget, before);
      const paged = await readPaged({ from: query.from, to: query.to });
      if (!paged) throw err;
      return paged;
    }
  }

  const plan = await target.stub.webReportDays({ from: query.from, to: query.to, scan: query.source !== "archive" });
  if (!plan) return null;
  const perDay = new Map(plan.days.map(({ day, events }) => [day, events]));
  if (plan.days.reduce((n, { events }) => n + events, 0) > budget.events) throw reportCostError(true);

  if (query.source === "archive") needArchive(r2);
  const archiveTo = query.source === "archive" ? query.to : Math.min(query.to, plan.rawFrom);
  const useArchive = r2 !== undefined && query.source !== "raw" && archiveTo > query.from;
  const objects = useArchive ? await archiveObjects(r2, target.stub, registry, target.bucket, query.from, archiveTo, true) : null;
  if (objects) {
    const cost = archiveReadCost(objects);
    if (cost.events > budget.archiveEvents || cost.bytes > budget.archiveBytes) throw reportCostError(true);
    // Objects hold events of every name, so this overestimates and only makes smaller pieces.
    for (const object of objects) perDay.set(archiveDay(object), (perDay.get(archiveDay(object)) ?? 0) + (object.events ?? 0));
  }

  let part: WebReportPart | null = null;
  let last: WebReportBucketScan | null = null;
  let visitsIncomplete = false;
  // Half the row limit leaves the byte limit room for the visits read beside the page views.
  const pieces = reportPieces(query.from, query.to, perDay, REPORT_LIMITS.maxScanEventsPerBucket / 2);
  while (pieces.length) {
    const piece = pieces.shift()!;
    const before = { ...budget };
    let scan: WebReportBucketScan | null;
    try {
      scan = await read(piece, { objects });
    } catch (err) {
      // Counts say nothing of field sizes: days too large together may still fit apart.
      if (!isReportCostError(err)) throw err;
      Object.assign(budget, before);
      const middle = reportPieceMiddle(piece.from, piece.to);
      if (middle !== null) {
        pieces.unshift({ from: piece.from, to: middle }, { from: middle, to: piece.to });
        continue;
      }
      scan = await readPaged(piece);
      if (!scan) throw err;
    }
    if (!scan) return null;
    part = part ? mergeWebReportParts([part, scan.part]) : scan.part;
    visitsIncomplete ||= scan.visitsIncomplete;
    last = scan;
  }
  const archiveStart = objects ? archiveCoverageStart(objects, query.from) : null;
  return {
    ...last!,
    part: part!,
    rawFrom: plan.rawFrom,
    archiveUsed: objects !== null,
    archiveObjects: objects?.length ?? 0,
    archiveStart,
    ...webReportCoverage(query, plan, archiveStart),
    visitsIncomplete,
  };
}

function webReportVisitorModel(scope: "range" | "daily" | "either" = "range") {
  return {
    anonymous: "daily-salted",
    detail:
      "Within one bucket, anonymous visitors use a bucket-scoped salted hash that changes every UTC day, so one anonymous person counts once per UTC day in the report scope; " +
      {
        range: "a distinctId counts once over the whole report scope.",
        daily: "over more than 24 hours a distinctId also counts once per UTC day, and the days are added.",
        either: "a distinctId counts once over the whole report scope up to 24 hours, and once per UTC day, added over the days, beyond that.",
      }[scope],
    crossBucket: "additive: visitor counts are summed over buckets; anonymous salts are bucket-scoped, and the same additive rule applies to distinctId counts",
  };
}

/** The reusable `$pv` report read behind bucket, project and MCP surfaces. */
async function webReportRead(
  archive: R2Bucket | undefined,
  registry: RegistryStub,
  targets: { bucket: string; stub: BucketStub }[],
  inputQuery: WebReportQuery,
  includeBuckets: boolean,
  allowArchive: boolean,
): Promise<Response> {
  // Enforce the same archive policy for direct REST reads and MCP calls routed through REST.
  if (!allowArchive) {
    if (inputQuery.source === "archive") return error(403, "forbidden", "Archived web reports require manage access");
    inputQuery = { ...inputQuery, source: "raw" };
    archive = undefined;
  }
  const scope = JSON.stringify(targets.map((target) => target.bucket));
  const cursor = decodeReportCursor(inputQuery.cursor, inputQuery, scope);
  if (typeof cursor === "string") throw bad(cursor);
  const query = { ...inputQuery, from: cursor.from, to: cursor.to, asOf: cursor.asOf };
  if (query.timeZoneName) query.offsetMinutes = namedTimeZoneOffsetMinutes(query.timeZoneName, query.from);
  if (reportPointStarts(query).length > REPORT_LIMITS.maxPoints) throw bad(`At most ${REPORT_LIMITS.maxPoints} points; narrow the range or use a larger interval`);

  const scans: Omit<WebReportBucketScan, "part">[] = [];
  let merged: WebReportPart | null = null;
  const budget: WebReportBudget = { web: true, events: REPORT_LIMITS.maxWebReportEvents, archiveEvents: REPORT_LIMITS.maxArchiveEvents, archiveBytes: REPORT_LIMITS.maxArchiveBytes };
  for (const target of targets) {
    const scan = await scanWebReportBucket(archive, registry, target, query, budget);
    if (!scan) continue;
    const { part, ...rest } = scan;
    merged = merged ? mergeWebReportParts([merged, part]) : part;
    scans.push(rest);
  }
  merged ??= aggregateWebReportEvents([], query);
  const sorted = sortWebReportRows(merged.rows, query);
  const offset = cursor.offset;
  const pageRows = sorted.slice(offset, offset + query.limit);
  const nextOffset = offset + query.limit;
  const nextCursor = nextOffset < sorted.length ? encodeReportCursor(nextOffset, query, scope) : null;
  const starts = reportPointStarts(query);

  const rawFrom = scans.length ? Math.max(...scans.map((scan) => scan.rawFrom)) : query.from;
  const coverageStart = scans.length ? Math.max(...scans.map((scan) => scan.coverageStart)) : query.from;
  const complete = scans.every((scan) => scan.complete);
  const archiveStarts = scans.map((scan) => scan.archiveStart).filter((t): t is number => t !== null);
  const archiveObjects = scans.reduce((n, scan) => n + scan.archiveObjects, 0);
  const archiveUsed = scans.some((scan) => scan.archiveUsed);
  const rawGap = rawFrom > query.from ? { from: iso(query.from), to: iso(Math.min(rawFrom, query.to)), reason: "raw_retention" } : null;
  const visitsUsed = scans.some((scan) => scan.visitsUsed);
  const visitSince = scans.length ? Math.max(...scans.map((scan) => scan.visitSince)) : query.from;
  const visitAvailableFrom = scans.length ? Math.max(...scans.map((scan) => scan.visitAvailableFrom)) : query.from;
  const visitsComplete = !visitsUsed || (scans.every((scan) => !scan.visitsIncomplete) && visitAvailableFrom <= query.from);
  const perBucket = scans.map((scan) => ({
    bucket: scan.bucket,
    start: iso(scan.coverageStart),
    rawFrom: iso(scan.rawFrom),
    complete: scan.complete,
    archiveObjects: scan.archiveObjects,
  }));

  return json(200, {
    from: iso(query.from),
    to: iso(query.to),
    timezone: query.timezone,
    offsetMinutes: query.offsetMinutes,
    interval: query.interval,
    resolution: "raw",
    metrics: query.metrics,
    dimensions: query.dimensions.map((dimension) => dimension.name),
    filters: query.filterInput,
    source: query.source,
    summary: reportMetrics(query, merged.summary),
    series: merged.points.map((point, i) => ({ start: iso(starts[i]!), ...reportMetrics(query, point) })),
    rows: pageRows.map((row) => ({ dimensions: row.dimensions, ...reportMetrics(query, row) })),
    paging: {
      limit: query.limit,
      returned: pageRows.length,
      totalRows: sorted.length,
      nextCursor,
    },
    coverage: {
      start: iso(coverageStart),
      complete,
      rawFrom: iso(rawFrom),
      rawGap,
      sources: [...(query.source === "archive" ? [] : ["raw"]), ...(archiveUsed ? ["archive"] : [])],
      archive: {
        used: archiveUsed,
        objects: archiveObjects,
        start: archiveStarts.length ? iso(Math.min(...archiveStarts)) : null,
      },
      visits: {
        used: visitsUsed,
        since: visitSince ? iso(visitSince) : null,
        availableFrom: visitAvailableFrom ? iso(visitAvailableFrom) : null,
        complete: visitsComplete,
        finalizedAt: iso(query.asOf),
        current: "attributed_not_counted",
        timeAttribution: "visit_start",
      },
      ...(includeBuckets ? { perBucket } : {}),
    },
    truncated: { rows: nextCursor !== null },
    visitorModel: webReportVisitorModel(reportCountsVisitorsDaily(query) ? "daily" : "range"),
    visitModel: {
      timeoutSeconds: VISIT_TIMEOUT_MS / 1000,
      boundary: "a gap of exactly 30 minutes starts a new visit",
      attribution: "a finalized visit and its rates are attributed to its start time; page views remain attributed to their own event time",
      finalized: "session metrics include a visit only when its 30-minute idle timeout has passed by the report read time; an open visit still carries provisional acquisition and entry/exit attribution",
      identity: "bucket-scoped daily salted visitor hashes; UTC midnight or an identity change starts a different visitor key and therefore a different visit",
      interactions: "ordinary counted custom events qualify; gauges, timing samples, monitored heartbeat streams and heartbeat/ping/visibility/timer ambient names never do",
      retention: "only bounded derivation state is kept, for as long as the raw events it is rebuilt from: the bucket's raw retention window, never less than the seven-day late-event reconciliation window",
    },
    ...(includeBuckets ? { buckets: targets.map((target) => target.bucket) } : {}),
  });
}

/** Whether every id names one of the bucket's conversion goals. */
async function goalsExist(stub: BucketStub, ids: string[]): Promise<boolean> {
  const goals = await stub.listGoals();
  if (!goals) return false;
  const known = new Set(goals.map((goal) => goal.id));
  return ids.every((id) => known.has(id));
}

/**
 * Reads one bucket's conversion candidates and derived visits within the same bounded scan model as
 * web reports. Conversion reports deliberately use retained raw rows only: archive objects do not
 * contain the derived visit links needed to tell visit conversions, boundary crossings and orphans apart.
 */
async function scanGoalReport(stub: BucketStub, goal: ConversionGoal, query: GoalReportQuery) {
  const fields = goalReportFields(goal, query);
  const name = goal.kind === "route" ? PAGE_VIEW : goal.eventName!;
  const needsPages = fields.firstPageWeb.length > 0;
  const range = { from: query.from, to: query.to, scan: true };
  const [plan, pagePlan] = await Promise.all([stub.webReportDays({ ...range, name }), name === PAGE_VIEW ? null : stub.webReportDays({ ...range, name: PAGE_VIEW })]);
  if (!plan) return null;
  const count = (days: { events: number }[]) => days.reduce((n, { events }) => n + events, 0);
  const budget = { events: REPORT_LIMITS.maxWebReportEvents };
  if (count(plan.days) + (needsPages ? count(pagePlan?.days ?? []) : 0) > budget.events) throw reportCostError(true);

  const readPiece = async (piece: { from: number; to: number }) => {
    const aggregator = goalReportAggregator(goal, query);
    const visits = await readVisitPages(stub, { ...piece, asOf: query.asOf, visits: true }, (sessions) => {
      aggregator.addVisits(sessions);
      checkHeld(aggregator);
    });
    if (!visits) return null;
    // Rows and the visits they link to are held together.
    const maxBytes = REPORT_LIMITS.maxScanBytesPerBucket / 2;
    const day = { events: REPORT_LIMITS.maxDayScanEvents };
    if (needsPages) {
      // A route goal reads the same page views again below, where they are charged.
      const budgets = name === PAGE_VIEW ? [{ ...day }] : [budget, day];
      const pages = { ...piece, name: PAGE_VIEW, fields: { web: fields.firstPageWeb, props: [], visitors: false }, maxBytes };
      const addPages = (rows: WebReportEventRow[]) => {
        aggregator.addFirstPages(rows);
        checkHeld(aggregator);
      };
      if (!(await readRawPages(stub, pages, budgets, addPages))) return null;
    }
    const addConversions = async (rows: WebReportEventRow[]): Promise<void> => {
      if (!rows.length) return;
      const linked = await stub.conversionLinks({ eventIds: rows.map((event) => event.id), maxBytes });
      if (!linked) throw new HttpError(404, "bucket_not_found", "No such bucket");
      if (!linked.truncated) {
        aggregator.addConversions(rows, new Map(linked.links.map((link) => [link.eventId, link.session])));
        return checkHeld(aggregator);
      }
      if (rows.length === 1) throw reportCostError(true);
      const half = rows.length >> 1;
      await addConversions(rows.slice(0, half));
      await addConversions(rows.slice(half));
    };
    const conversions = { ...piece, name, fields: { web: fields.conversionWeb, props: fields.props, visitors: true, eventMeta: true }, maxBytes };
    if (!(await readRawPages(stub, conversions, [budget, day], (rows) => addConversions(rows.filter((event) => goalEventMatches(goal, event)))))) return null;
    return { part: aggregator.finish(), visits };
  };

  const perDay = new Map<number, number>();
  for (const { day, events } of [...plan.days, ...(pagePlan?.days ?? [])]) perDay.set(day, (perDay.get(day) ?? 0) + events);
  // Visits never span UTC midnight, so a conversion and the visit it belongs to are in the same piece.
  const pieces = reportCountsVisitorsDaily(query)
    ? reportPieces(query.from, query.to, perDay, REPORT_LIMITS.maxScanEventsPerBucket / 2)
    : [{ from: query.from, to: query.to }];
  let part: GoalReportPart | null = null;
  let visits = { since: 0, availableFrom: query.from, incomplete: false };
  while (pieces.length) {
    const piece = pieces.shift()!;
    const before = budget.events;
    let scan: Awaited<ReturnType<typeof readPiece>>;
    try {
      scan = await readPiece(piece);
    } catch (err) {
      const middle = isReportCostError(err) && reportCountsVisitorsDaily(query) ? reportPieceMiddle(piece.from, piece.to) : null;
      if (middle === null) throw err;
      budget.events = before;
      pieces.unshift({ from: piece.from, to: middle }, { from: middle, to: piece.to });
      continue;
    }
    if (!scan) return null;
    part = part ? mergeGoalReportParts([part, scan.part]) : scan.part;
    visits = { ...scan.visits, incomplete: visits.incomplete || scan.visits.incomplete };
  }
  return { part: part!, visits, rawFrom: plan.rawFrom };
}

async function goalReportRead(stub: BucketStub, bucket: string, goal: ConversionGoal, inputQuery: ReturnType<typeof parseGoalReportQuery> & object): Promise<Response | null> {
  const initial = inputQuery;
  const cursor = decodeGoalReportCursor(initial.cursor, goal, initial, bucket);
  if (typeof cursor === "string") throw bad(cursor);
  const query = { ...initial, from: cursor.from, to: cursor.to, asOf: cursor.asOf };
  if (query.timeZoneName) query.offsetMinutes = namedTimeZoneOffsetMinutes(query.timeZoneName, query.from);
  if (reportPointStarts(query).length > REPORT_LIMITS.maxPoints) throw bad(`At most ${REPORT_LIMITS.maxPoints} points; narrow the range or use a larger interval`);

  const scan = await scanGoalReport(stub, goal, query);
  if (!scan) return null;
  const { part, visits, rawFrom } = scan;
  const sorted = sortGoalReportRows(part.rows, query);
  const offset = cursor.offset;
  const pageRows = sorted.slice(offset, offset + query.limit);
  const nextOffset = offset + query.limit;
  const nextCursor = nextOffset < sorted.length ? encodeGoalReportCursor(nextOffset, goal, query, bucket) : null;
  const starts = reportPointStarts(query);

  const coverageStart = rawFrom <= query.from ? query.from : Math.min(rawFrom, query.to);
  const rawGap = rawFrom > query.from ? { from: iso(query.from), to: iso(Math.min(rawFrom, query.to)), reason: "raw_retention" } : null;
  const visitsComplete = !visits.incomplete && visits.availableFrom <= query.from;

  return json(200, {
    bucket,
    goal: goalJson(goal),
    from: iso(query.from),
    to: iso(query.to),
    timezone: query.timezone,
    offsetMinutes: query.offsetMinutes,
    interval: query.interval,
    resolution: "raw",
    source: "raw",
    metrics: query.metrics,
    dimensions: query.dimensions.map((dimension) => dimension.name),
    filters: query.filterInput,
    summary: goalReportMetrics(query, part.summary),
    series: part.points.map((point, i) => ({ start: iso(starts[i]!), ...goalReportMetrics(query, point) })),
    rows: pageRows.map((row) => ({ dimensions: row.dimensions, ...goalReportMetrics(query, row) })),
    rateDenominator: {
      metric: "visit_conversion_rate",
      kind: "finalized_visits",
      label: "finalized visits that started in the same half-open report window",
    },
    paging: {
      limit: query.limit,
      returned: pageRows.length,
      totalRows: sorted.length,
      nextCursor,
    },
    coverage: {
      start: iso(coverageStart),
      complete: rawFrom <= query.from,
      rawFrom: iso(rawFrom),
      rawGap,
      sources: ["raw"],
      archive: {
        used: false,
        reason: "conversion reports use retained raw events because archive objects do not carry derived visit links",
      },
      visits: {
        used: true,
        since: visits.since ? iso(visits.since) : null,
        availableFrom: visits.availableFrom ? iso(visits.availableFrom) : null,
        complete: visitsComplete,
        finalizedAt: iso(query.asOf),
        current: "reported_as_unfinalized_not_counted",
        timeAttribution: "visit_start_for_denominator_and_converted_visits; conversion_event_time_for_conversion_events",
      },
    },
    truncated: { rows: nextCursor !== null },
    visitorModel: webReportVisitorModel(reportCountsVisitorsDaily(query) ? "daily" : "range"),
    conversionModel: GOAL_REPORT_MODEL,
  });
}

/** The reusable opt-in engagement report behind bucket, project and MCP surfaces. */
async function engagementReportRead(
  archive: R2Bucket | undefined,
  registry: RegistryStub,
  targets: { bucket: string; stub: BucketStub }[],
  inputQuery: EngagementReportQuery,
  includeBuckets: boolean,
  allowArchive: boolean,
): Promise<Response> {
  if (!allowArchive) {
    if (inputQuery.source === "archive") return error(403, "forbidden", "Archived engagement reports require manage access");
    inputQuery = { ...inputQuery, source: "raw" };
    archive = undefined;
  }
  const scope = JSON.stringify(targets.map((target) => target.bucket));
  const cursor = decodeEngagementCursor(inputQuery.cursor, inputQuery, scope);
  if (typeof cursor === "string") throw bad(cursor);
  const query = { ...inputQuery, from: cursor.from, to: cursor.to };
  if (query.timeZoneName) query.offsetMinutes = namedTimeZoneOffsetMinutes(query.timeZoneName, query.from);
  if (reportPointStarts(query).length > REPORT_LIMITS.maxPoints) throw bad(`At most ${REPORT_LIMITS.maxPoints} points; narrow the range or use a larger interval`);

  const pageFields: WebReportFields = { web: ["engagementToken", "route", "path"], props: ["page"], visitors: false };
  const updateFields: WebReportFields = {
    web: [],
    props: ["token", "path", "seq", "visibleMs", "maxDepth", "final"],
    visitors: false,
  };
  const budget = { events: REPORT_LIMITS.maxScanEvents, archiveEvents: REPORT_LIMITS.maxArchiveEvents, archiveBytes: REPORT_LIMITS.maxArchiveBytes };
  const scans: {
    bucket: string;
    rawFrom: number;
    coverageStart: number;
    complete: boolean;
    archiveUsed: boolean;
    archiveObjects: number;
    archiveStart: number | null;
  }[] = [];
  let merged = null as ReturnType<typeof aggregateEngagementEvents> | null;

  for (const target of targets) {
    const cap = { events: REPORT_LIMITS.maxScanEventsPerBucket, bytes: REPORT_LIMITS.maxScanBytesPerBucket };
    const pages = await scanWebReportRows(archive, registry, target, query, pageFields, budget, cap, PAGE_VIEW);
    if (!pages) continue;
    cap.events -= pages.scanned;
    cap.bytes -= pages.bytes;
    // A view near the report end can finish after it. Scan only the bounded token lookahead;
    // page-view attribution itself still uses the unextended window.
    const updates = await scanWebReportRows(
      archive,
      registry,
      target,
      { ...query, to: query.to + ENGAGEMENT_REPORT_LOOKAHEAD_MS },
      updateFields,
      budget,
      cap,
      ENGAGEMENT_EVENT,
    );
    if (!updates) continue;
    // The lookahead can reach past the report end, but coverage describes the requested window.
    updates.rawFrom = Math.min(updates.rawFrom, query.to);
    updates.coverageStart = Math.min(updates.coverageStart, query.to);
    const part = aggregateEngagementEvents(pages.events, updates.events, query);
    merged = merged ? mergeEngagementParts([merged, part]) : part;
    scans.push({
      bucket: target.bucket,
      rawFrom: Math.max(pages.rawFrom, updates.rawFrom),
      coverageStart: Math.max(pages.coverageStart, updates.coverageStart),
      complete: pages.complete && updates.complete,
      archiveUsed: pages.archiveUsed || updates.archiveUsed,
      archiveObjects: Math.max(pages.archiveObjects, updates.archiveObjects),
      archiveStart:
        pages.archiveStart === null
          ? updates.archiveStart
          : updates.archiveStart === null
            ? pages.archiveStart
            : Math.min(pages.archiveStart, updates.archiveStart),
    });
  }

  merged ??= aggregateEngagementEvents([], [], query);
  const sorted = sortEngagementRows(merged.rows);
  const offset = cursor.offset;
  const pageRows = sorted.slice(offset, offset + query.limit);
  const nextOffset = offset + query.limit;
  const nextCursor = nextOffset < sorted.length ? encodeEngagementCursor(nextOffset, query, scope) : null;
  const starts = reportPointStarts(query);

  const rawFrom = scans.length ? Math.max(...scans.map((scan) => scan.rawFrom)) : query.from;
  const coverageStart = scans.length ? Math.max(...scans.map((scan) => scan.coverageStart)) : query.from;
  const complete = scans.every((scan) => scan.complete);
  const archiveStarts = scans.map((scan) => scan.archiveStart).filter((t): t is number => t !== null);
  const archiveObjects = scans.reduce((n, scan) => n + scan.archiveObjects, 0);
  const archiveUsed = scans.some((scan) => scan.archiveUsed);
  const rawGap = rawFrom > query.from ? { from: iso(query.from), to: iso(Math.min(rawFrom, query.to)), reason: "raw_retention" } : null;
  const perBucket = scans.map((scan) => ({
    bucket: scan.bucket,
    start: iso(scan.coverageStart),
    rawFrom: iso(scan.rawFrom),
    complete: scan.complete,
    archiveObjects: scan.archiveObjects,
  }));

  return json(200, {
    from: iso(query.from),
    to: iso(query.to),
    timezone: query.timezone,
    offsetMinutes: query.offsetMinutes,
    interval: query.interval,
    resolution: "raw",
    dimension: "path",
    source: query.source,
    summary: engagementMetrics(merged.summary),
    series: merged.points.map((point, i) => ({ start: iso(starts[i]!), ...engagementMetrics(point) })),
    rows: pageRows.map((row) => ({ path: row.path, ...engagementMetrics(row) })),
    paging: {
      limit: query.limit,
      returned: pageRows.length,
      totalRows: sorted.length,
      nextCursor,
    },
    coverage: {
      start: iso(coverageStart),
      complete,
      rawFrom: iso(rawFrom),
      rawGap,
      sources: [...(query.source === "archive" ? [] : ["raw"]), ...(archiveUsed ? ["archive"] : [])],
      archive: {
        used: archiveUsed,
        objects: archiveObjects,
        start: archiveStarts.length ? iso(Math.min(...archiveStarts)) : null,
      },
      ...(includeBuckets ? { perBucket } : {}),
    },
    truncated: { rows: nextCursor !== null },
    measurement: {
      token: "ephemeral per measured page view",
      simultaneousTabs: "simultaneous visible tabs are independent measured page views; neither pauses the other",
      missingViews: "instrumented page views whose updates did not arrive are missing measurement data, not measured zeros",
      partialViews: "measured page views without a final update contribute their best cumulative values",
    },
    ...(includeBuckets ? { buckets: targets.map((target) => target.bucket) } : {}),
  });
}

function webReportDimensionsResponse() {
  return json(200, {
    metrics: REPORT_METRICS,
    dimensions: REPORT_DIMENSIONS.map((dimension) => ({
      name: dimension.name,
      aliases: dimension.aliases,
      description: dimension.description,
      missing: "Unknown",
    })),
    props: {
      name: "prop:<key>",
      description: "A validated exact user-property dimension, such as prop:variant; stored scalar types are kept and missing values group as Unknown",
    },
    maxBreakdownDimensions: 2,
    visitorModel: webReportVisitorModel("either"),
  });
}

function monitorBad(message: string): HttpError {
  return new HttpError(400, "invalid_monitoring", message);
}

function monitorName(body: Record<string, unknown>, url: URL): string {
  const query = url.searchParams.get("name");
  const named = body.name ?? query;
  if (query !== null && body.name !== undefined && body.name !== query) throw monitorBad("name in the query and body disagree");
  if (typeof named !== "string" || !NAME_RE.test(named)) throw monitorBad("name must be an event name");
  return named;
}

async function parseMonitorWrite(req: Request, url: URL): Promise<{ name: string; expectedIntervalMs: number; graceMs: number; type?: "counter" | "gauge" }> {
  const body = await readJson(req);
  for (const key of Object.keys(body)) {
    if (!["name", "type", "expectedInterval", "expectedIntervalMs", "grace", "graceMs"].includes(key)) throw monitorBad(`Unknown field "${key}"`);
  }
  const name = monitorName(body, url);
  const expected = durationField(body, "expectedInterval", "expectedIntervalMs");
  if (typeof expected === "string") throw monitorBad(expected);
  if (expected === undefined || expected <= 0) throw monitorBad("expectedInterval must be longer than zero");
  const grace = durationField(body, "grace", "graceMs");
  if (typeof grace === "string") throw monitorBad(grace);
  if (body.type !== undefined && body.type !== "counter" && body.type !== "gauge") throw monitorBad('type must be "counter" or "gauge"');
  if (body.type === "gauge" && name === "$pv") throw monitorBad("$pv is a counter");
  return { name, expectedIntervalMs: expected, graceMs: grace ?? 0, ...(body.type ? { type: body.type as "counter" | "gauge" } : {}) };
}

function propertyRollupSettingsJson(bucket: string, rows: PropertyRollupSetting[]) {
  const events = new Map<string, { key: string; since: string }[]>();
  for (const row of rows) {
    const list = events.get(row.name) ?? [];
    list.push({ key: row.key, since: iso(row.since) });
    events.set(row.name, list);
  }
  return {
    bucket,
    limits: { propertiesPerEvent: MAX_PROPERTY_ROLLUP_KEYS, valuesPerProperty: MAX_PROPERTY_ROLLUP_VALUES },
    events: [...events.entries()].map(([name, properties]) => ({ name, properties })),
  };
}

async function bucketAction(
  req: Request,
  stub: BucketStub,
  registry: RegistryStub,
  bucket: string,
  action: string,
  url: URL,
  env: Env,
  archive: R2Bucket | undefined,
  who: Principal | null = null,
): Promise<Response> {
  const q = url.searchParams;
  const now = Date.now();
  // The route checked the owner already, so Core does not ask the registry again.
  const core = createCheckedCore(env, { caller: who, bucket });
  const missing = () => error(404, "bucket_not_found", `Bucket "${bucket}" does not exist`);

  const ingestMatch = /^DELETE \/ingest-keys\/([a-z0-9_]+)$/.exec(action);
  if (ingestMatch) {
    const deleted = await core.manage.deleteIngestKey(who!, bucket, ingestMatch[1]!);
    return deleted.ok ? json(200, deleted.value) : coreFailure(deleted.error);
  }
  const keyMatch = /^DELETE \/keys\/([a-z0-9_]+)$/.exec(action);
  if (keyMatch) {
    return (await stub.deleteApiKey(keyMatch[1]!)) ? json(200, { deleted: keyMatch[1] }) : error(404, "key_not_found", "No such API key");
  }
  const markMatch = /^DELETE \/marks\/([a-z0-9_]+)$/.exec(action);
  if (markMatch) {
    return (await stub.deleteMark(markMatch[1]!)) ? json(200, { deleted: markMatch[1] }) : error(404, "mark_not_found", "No such mark");
  }
  const statMatch = /^(PATCH|DELETE) \/stats\/([a-z0-9_]+)$/.exec(action);
  if (statMatch && statMatch[2] !== "order") {
    const id = statMatch[2]!;
    if (statMatch[1] === "DELETE") {
      return (await stub.deleteStat(id)) ? json(200, { deleted: id }) : error(404, "stat_not_found", "No such stat");
    }
    const updated = await stub.updateStat(id, (await statBody(req, true)) as Partial<StatInput>);
    if (updated && "error" in updated) throw new HttpError(400, "invalid_stat", updated.error);
    return updated ? json(200, { bucket, ...updated }) : error(404, "stat_not_found", "No such stat");
  }
  const destinationMatch = /^(PATCH|DELETE) \/alerts\/destinations\/([a-z0-9_]+)$/.exec(action);
  if (destinationMatch) {
    const id = destinationMatch[2]!;
    if (destinationMatch[1] === "DELETE") {
      return (await stub.deleteAlertDestination(id)) ? json(200, { deleted: id }) : error(404, "destination_not_found", "No such alert destination");
    }
    const updated = await stub.updateAlertDestination(id, await readJson(req), url.origin);
    if (updated === "not_configured") return error(503, "alerts_not_configured", "ADMIN_TOKEN or ALERTS_SECRET_KEY must be set before destination secrets can be stored");
    if (updated && "error" in updated) throw new HttpError(400, "invalid_destination", updated.error);
    return updated ? json(200, { bucket, ...updated }) : error(404, "destination_not_found", "No such alert destination");
  }
  const destinationTest = /^POST \/alerts\/destinations\/([a-z0-9_]+)\/test$/.exec(action);
  if (destinationTest) {
    const result = await stub.testAlertDestination(destinationTest[1]!, url.origin);
    if (!result) return error(404, "destination_not_found", "No such alert destination");
    if ("rateLimited" in result) {
      return error(429, "rate_limited", "Too many test notifications for this bucket; retry shortly", {}, { "retry-after": String(Math.ceil(result.retryAfterMs / 1000)) });
    }
    return json(200, {
      bucket,
      destination: destinationTest[1],
      deliveryId: result.deliveryId,
      ok: result.ok,
      responseStatus: result.responseStatus,
      error: result.error,
      retryable: result.retryable,
      retryAfterMs: result.retryAfterMs,
    });
  }

  const alertMatch = /^(PATCH|DELETE) \/alerts\/([a-z0-9_]+)$/.exec(action);
  if (alertMatch) {
    const id = alertMatch[2]!;
    if (alertMatch[1] === "DELETE") {
      return (await stub.deleteAlert(id)) ? json(200, { deleted: id }) : error(404, "alert_not_found", "No such alert");
    }
    const updated = await stub.updateAlert(id, await readJson(req));
    if (updated && "error" in updated) throw new HttpError(400, "invalid_alert", updated.error);
    return updated ? json(200, { bucket, ...updated }) : error(404, "alert_not_found", "No such alert");
  }
  const alertControl = /^POST \/alerts\/([a-z0-9_]+)\/(pause|resume)$/.exec(action);
  if (alertControl) {
    const id = alertControl[1]!;
    const updated = await stub.setAlertPaused(id, alertControl[2] === "pause");
    return updated ? json(200, { bucket, ...updated }) : error(404, "alert_not_found", "No such alert");
  }

  const chartMatch = /^(PUT|DELETE) \/charts\/([a-z0-9_]+)$/.exec(action);
  if (chartMatch) {
    const id = chartMatch[2]!;
    if (chartMatch[1] === "DELETE") {
      return (await stub.deleteChart(id)) ? json(200, { deleted: id }) : error(404, "chart_not_found", "No such chart");
    }
    const replaced = await stub.replaceChart(id, await chartBody(req));
    return replaced ? json(200, { bucket, ...replaced }) : error(404, "chart_not_found", "No such chart");
  }

  const goalMatch = /^(GET|PATCH|DELETE) \/web\/goals\/(gl_[a-z0-9]+)$/.exec(action);
  if (goalMatch) {
    const id = goalMatch[2]!;
    if (goalMatch[1] === "GET") {
      const goal = await stub.getGoal(id);
      return goal ? json(200, { bucket, goal: goalJson(goal) }) : error(404, "goal_not_found", "No such conversion goal");
    }
    const inUse = () => error(409, "goal_in_use", "A running or stopped experiment measures this goal; delete the experiment first");
    if (goalMatch[1] === "DELETE") {
      const deleted = await stub.deleteGoal(id);
      if (deleted === "in_use") return inUse();
      return deleted ? json(200, { deleted: id }) : error(404, "goal_not_found", "No such conversion goal");
    }
    const parsedPatch = parseGoalPatch(await readJson(req));
    if (typeof parsedPatch === "string") throw new HttpError(400, "invalid_goal", parsedPatch);
    const updated = await stub.updateGoal(id, parsedPatch);
    if (updated === null) return error(404, "goal_not_found", "No such conversion goal");
    if (updated === "exists") return error(409, "goal_exists", "A conversion goal with this name already exists");
    if (updated === "in_use") return inUse();
    return json(200, { bucket, goal: goalJson(updated) });
  }

  const experimentMatch = /^(GET|PATCH|DELETE) \/web\/experiments\/(ex_[a-z0-9]+)$/.exec(action);
  if (experimentMatch) {
    const id = experimentMatch[2]!;
    const notFound = () => error(404, "experiment_not_found", "No such experiment");
    if (experimentMatch[1] === "GET") {
      const experiment = await stub.getExperiment(id);
      return experiment ? json(200, { bucket, experiment: experimentJson(experiment) }) : notFound();
    }
    if (experimentMatch[1] === "DELETE") {
      return (await stub.deleteExperiment(id)) ? json(200, { deleted: id }) : notFound();
    }
    const patch = parseExperimentPatch(await readJson(req));
    if (typeof patch === "string") throw new HttpError(400, "invalid_experiment", patch);
    if (patch.goalIds && !(await goalsExist(stub, patch.goalIds))) throw new HttpError(400, "invalid_experiment", "goals must name this bucket's conversion goals");
    const updated = await stub.updateExperiment(id, patch);
    if (updated === null) return notFound();
    if (updated === "exists") return error(409, "experiment_exists", "An experiment with this key already exists");
    if (updated === "locked") return error(409, "experiment_locked", "The key and variants can change only while the experiment is a draft");
    if (updated === "transition") return error(409, "invalid_transition", "An experiment moves from draft to running to stopped");
    return json(200, { bucket, experiment: experimentJson(updated) });
  }
  const experimentResultsMatch = /^GET \/web\/experiments\/(ex_[a-z0-9]+)\/results$/.exec(action);
  if (experimentResultsMatch) {
    const rawMde = q.get("mde");
    const mde = rawMde === null ? undefined : Number(rawMde);
    if (mde !== undefined && !(mde > 0 && mde <= 10)) throw bad("mde must be a relative change above 0 and at most 10, such as 0.1 for 10%");
    const results = await stub.experimentResults(experimentResultsMatch[1]!, mde);
    if (results) return json(200, { bucket, ...(results as Record<string, unknown>) });
    return (await stub.info()) ? error(404, "experiment_not_found", "No such experiment") : missing();
  }

  switch (action) {
    case "PUT /": {
      // Every bucket sits in a project: the one named here, or else one of the bucket's own name.
      const body = await readJson(req);
      const named = q.get("project") ?? (typeof body.project === "string" ? body.project : null);
      if (named !== null && !BUCKET_RE.test(named)) {
        return error(400, "invalid_project", "Project names are 1-63 lowercase letters, digits or dashes");
      }
      const created = await core.manage.createBucket(who!, { name: bucket, ...(named !== null ? { project: named } : {}) });
      if (!created.ok) return coreFailure(created.error);
      return json(201, created.value);
    }
    case "GET /": {
      const info = await core.manage.getBucket(who!, bucket);
      return info.ok ? json(200, info.value) : coreFailure(info.error);
    }
    case "GET /monitoring": {
      const name = q.get("name") ?? undefined;
      const monitor = name === undefined
        ? await core.manage.listMonitoring(who!, bucket)
        : await core.manage.getMonitoring(who!, bucket, name);
      if (!monitor.ok) return coreFailure(monitor.error);
      return Array.isArray(monitor.value) ? json(200, { bucket, monitors: monitor.value }) : json(200, { bucket, ...monitor.value });
    }
    case "PUT /monitoring": {
      const input = await parseMonitorWrite(req, url);
      const monitor = await core.manage.setMonitoring(who!, { bucket, ...input });
      return monitor.ok ? json(200, { bucket, ...monitor.value }) : coreFailure(monitor.error);
    }
    case "DELETE /monitoring": {
      const body = await readJson(req);
      for (const key of Object.keys(body)) {
        if (key !== "name") throw monitorBad(`Unknown field "${key}"`);
      }
      const name = monitorName(body, url);
      const cleared = await core.manage.clearMonitoring(who!, bucket, name);
      return cleared.ok ? json(200, { bucket, ...cleared.value }) : coreFailure(cleared.error);
    }
    case "DELETE /": {
      const deleted = await core.manage.deleteBucket(who!, bucket);
      return deleted.ok ? json(200, deleted.value) : coreFailure(deleted.error);
    }
    case "GET /retention": {
      const retention = await core.manage.getBucketRetention(who!, bucket);
      return retention.ok ? json(200, { bucket, ...retention.value }) : coreFailure(retention.error);
    }
    case "PUT /retention": {
      const retention = await core.manage.setBucketRetention(who!, bucket, await retentionBody(req));
      return retention.ok ? json(200, { bucket, ...retention.value }) : coreFailure(retention.error);
    }
    case "POST /rotate-key": {
      // Revokes every ingest key of the bucket; POST /ingest-keys adds one beside the others.
      const made = await core.manage.rotateIngestKeys(who!, bucket, await readJson(req));
      return made.ok ? json(200, made.value) : ingestKeyFailure(made.error);
    }
    case "GET /ingest-keys": {
      const keys = await core.manage.listIngestKeys(who!, bucket);
      return keys.ok ? json(200, { bucket, keys: keys.value }) : coreFailure(keys.error);
    }
    case "POST /ingest-keys": {
      const made = await core.manage.createIngestKey(who!, bucket, await readJson(req));
      return made.ok ? json(201, made.value) : ingestKeyFailure(made.error);
    }
    case "GET /keys": {
      const keys = await stub.listApiKeys();
      return keys ? json(200, { keys }) : missing();
    }
    case "POST /keys": {
      const key = generateApiKey(bucket);
      const { scope: _s, ...k } = await keyRequest(req, key);
      const created = await stub.createApiKey({ ...k, max: MAX_API_KEYS });
      if (!created) {
        if (!(await stub.info())) return missing();
        return error(409, "too_many_keys", `A bucket can have at most ${MAX_API_KEYS} API keys`);
      }
      return json(201, { ...created, key });
    }
    case "GET /property-rollups": {
      const name = q.get("name");
      if (name !== null && !NAME_RE.test(name)) throw bad("name is not a valid event name");
      const rows = await stub.propertyRollups();
      if (!rows) return missing();
      return json(200, propertyRollupSettingsJson(bucket, rows.filter((row) => name === null || row.name === name)));
    }
    case "PUT /property-rollups": {
      const body = await readJson(req);
      for (const key of Object.keys(body)) {
        if (key !== "name" && key !== "properties") throw bad(`Unknown field "${key}"`);
      }
      if (typeof body.name !== "string" || !NAME_RE.test(body.name)) throw bad("name is required and must be a valid event name");
      const keys = parsePropertyRollupKeys(body.properties);
      if (typeof keys === "string") throw bad(keys);
      const rows = await stub.setPropertyRollups(body.name, keys);
      if (!rows) return missing();
      return json(200, propertyRollupSettingsJson(bucket, rows));
    }
    case "GET /names": {
      const { from, to } = range(q, now, 7 * DAY);
      const names = await core.query.summaries(who!, { bucket, from, to, limit: intParam(q, "limit", 100, 1, 1000) });
      return names.ok ? json(200, names.value) : coreFailure(names.error);
    }
    case "GET /series": {
      const params = seriesParams(q, now, false);
      const series = await core.query.series(who!, { bucket, ...params });
      return series.ok ? json(200, series.value) : coreFailure(series.error);
    }
    case "GET /charts": {
      const charts = await stub.listCharts();
      const access = who && who.kind !== "admin" && who.access === "read" ? "read" : "manage";
      return charts ? json(200, { bucket, access, charts }) : missing();
    }
    case "POST /charts": {
      const added = await stub.addChart(`ch_${randomHex(8)}`, await chartBody(req));
      if (added === null) return missing();
      if (added === "full") return error(409, "too_many_charts", `A bucket can have at most ${MAX_CHARTS} charts`);
      return json(201, { bucket, ...added });
    }
    case "POST /charts/data": {
      const body = await readJson(req);
      const rawIds = body.ids ?? [];
      if (!Array.isArray(rawIds) || rawIds.some((x) => typeof x !== "string") || rawIds.length > MAX_CHART_BATCH) {
        throw bad(`ids must be a list of at most ${MAX_CHART_BATCH} chart ids`);
      }
      const parsed = body.charts === undefined ? [] : parseChartList(body.charts);
      if (typeof parsed === "string") throw new HttpError(400, "invalid_chart", parsed);
      const ids = [...new Set(rawIds as string[])];
      if (!ids.length && !parsed.length) throw bad("ids or charts must name at least one chart");
      if (ids.length + parsed.length > MAX_CHART_BATCH) throw bad(`At most ${MAX_CHART_BATCH} charts per data request`);
      const params = seriesParams(q, now, true);
      const r = await stub.chartData({ ids, charts: parsed as ChartConfig[] }, params);
      if (!r) return missing();
      const first = r.charts[0]?.data;
      return json(200, {
        ...(first ? { interval: first.interval, resolution: first.resolution, countsFrom: first.countsFrom, from: first.from, to: first.to, rawFrom: first.rawFrom } : {}),
        missing: r.missing,
        charts: r.charts,
      });
    }
    case "GET /active": {
      const windowMs = parseActiveWindow(q.get("window"));
      if (windowMs === null) throw bad("window must look like 30s, 5m or 1h (at most 1h)");
      const chosen = q.has("name") ? nameParam(q, false) : q.has("event") ? q.get("event") : null;
      if (q.has("event") && chosen !== null && chosen !== "" && !NAME_RE.test(chosen)) throw bad("event is not a valid event name");
      const name = chosen || ACTIVE_EVENT;
      const identifiedOnly = boolParam(q, ["identified", "identifiedOnly", "distinctIdOnly"]);
      const active = await stub.active({ name, windowMs, identifiedOnly, asOf: now });
      return active ? json(200, active) : missing();
    }
    case "GET /web/experiments": {
      const experiments = await stub.listExperiments();
      return experiments ? json(200, { bucket, experiments: experiments.map(experimentJson) }) : missing();
    }
    case "POST /web/experiments": {
      const parsed = parseExperimentCreate(await readJson(req));
      if (typeof parsed === "string") throw new HttpError(400, "invalid_experiment", parsed);
      if (!(await stub.info())) return missing();
      if (!(await goalsExist(stub, parsed.goalIds))) throw new HttpError(400, "invalid_experiment", "goals must name this bucket's conversion goals");
      const created = await stub.createExperiment(`ex_${randomHex(8)}`, parsed);
      if (created === null) return missing();
      if (created === "full") return error(409, "too_many_experiments", `A bucket can have at most ${EXPERIMENT_LIMITS.maxExperiments} experiments`);
      if (created === "exists") return error(409, "experiment_exists", "An experiment with this key already exists");
      return json(201, { bucket, experiment: experimentJson(created) });
    }
    case "GET /web/goals": {
      const goals = await stub.listGoals();
      return goals ? json(200, { bucket, goals: goals.map(goalJson) }) : missing();
    }
    case "POST /web/goals": {
      const parsedGoal = parseGoalCreate(await readJson(req));
      if (typeof parsedGoal === "string") throw new HttpError(400, "invalid_goal", parsedGoal);
      const created = await stub.createGoal(`gl_${randomHex(8)}`, parsedGoal);
      if (created === null) return missing();
      if (created === "full") return error(409, "too_many_goals", "A bucket can have at most 100 conversion goals");
      if (created === "exists") return error(409, "goal_exists", "A conversion goal with this name already exists");
      return json(201, { bucket, goal: goalJson(created) });
    }
    case "GET /web/goals/report": {
      const id = q.get("id") ?? q.get("goal");
      if (!id) throw bad("pass the conversion goal id as id");
      if (q.getAll("id").length + q.getAll("goal").length !== 1) throw bad("pass exactly one conversion goal id");
      const goal = await stub.getGoal(id);
      if (!goal) return (await stub.info()) ? error(404, "goal_not_found", "No such conversion goal") : missing();
      const parsed = parseGoalReportQuery(q, now);
      if (typeof parsed === "string") throw bad(parsed);
      const report = await goalReportRead(stub, bucket, goal, parsed);
      return report ?? missing();
    }
    case "GET /web/report": {
      const parsed = parseWebReportQuery(q, now);
      if (typeof parsed === "string") throw bad(parsed);
      if (!(await stub.info())) return missing();
      return webReportRead(archive, registry, [{ bucket, stub }], parsed, false, who !== null && (who.kind === "admin" || who.access === "manage"));
    }
    case "GET /web/engagement": {
      const parsed = parseEngagementReportQuery(q, now);
      if (typeof parsed === "string") throw bad(parsed);
      if (!(await stub.info())) return missing();
      return engagementReportRead(archive, registry, [{ bucket, stub }], parsed, false, who !== null && (who.kind === "admin" || who.access === "manage"));
    }
    case "GET /web/dimensions": {
      return (await stub.info()) ? webReportDimensionsResponse() : missing();
    }
    case "GET /breakdown": {
      const name = nameParam(q, true)!;
      const by = q.get("by") ?? "reason";
      const { from, to } = range(q, now, 7 * DAY);
      const limit = intParam(q, "limit", 50, 1, 500);
      const source = q.get("source") ?? "raw";
      if (source !== "raw" && source !== "archive") throw bad('source must be "raw" or "archive"');
      if (by === "reason") {
        if (q.has("where")) throw bad("where works with by=prop:<key> only");
        if (source === "archive") throw bad("source=archive works with by=prop:<key> only");
        const rows = await core.query.breakdown(who!, { bucket, name, from, to, limit, by: "reason" });
        return rows.ok ? json(200, rows.value) : coreFailure(rows.error);
      }
      const key = by.startsWith("prop:") ? by.slice(5) : "";
      if (!PROP_KEY_RE.test(key)) throw bad('by must be "reason" or "prop:<key>"');
      const where = whereParam(q);
      if (source === "archive") {
        const r2 = needArchive(archive);
        if (!(await stub.info())) return missing();
        const objects = await archiveObjects(r2, stub, registry, bucket, from, to);
        if (objects === null) return missing();
        const rows = await archiveBreakdown(r2, objects, { name, key, where, from, to, limit, deletedThrough: (await stub.eventDeletions()) ?? {} });
        return json(200, { name, by, where: whereJson(where), from: iso(from), to: iso(to), source, objects: objects.length, rows });
      }
      const r = await core.query.breakdown(who!, { bucket, name, from, to, limit, by: { property: key, where } });
      return r.ok ? json(200, r.value) : coreFailure(r.error);
    }
    case "GET /archive": {
      const r2 = needArchive(archive);
      const { from, to } = range(q, now, 30 * DAY);
      const objects = await archiveObjects(r2, stub, registry, bucket, from, to);
      if (objects === null) return missing();
      return json(200, {
        bucket,
        from: iso(from),
        to: iso(to),
        objects: objects.map(({ first: _first, last: _last, ...object }) => object),
      });
    }
    case "GET /archive/events": {
      const r2 = needArchive(archive);
      const { from, to } = range(q, now, 1 * DAY);
      const name = nameParam(q, false);
      const where = whereParam(q);
      const objects = await archiveObjects(r2, stub, registry, bucket, from, to);
      if (objects === null) return missing();
      return new Response(archivedNdjson(r2, objects, { name, where, from, to, deletedThrough: (await stub.eventDeletions()) ?? {} }), {
        headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" },
      });
    }
    case "GET /props": {
      const name = nameParam(q, true)!;
      const { from, to } = range(q, now, 7 * DAY);
      const where = whereParam(q);
      const r = await core.query.properties(who!, { bucket, name, where, from, to, limit: intParam(q, "limit", 25, 1, 100) });
      return r.ok ? json(200, r.value) : coreFailure(r.error);
    }
    case "POST /import": {
      const body = await readImportBody(req, async (code) => {
        await stub.recordRejected([{ index: -1, code }]);
      });
      const batch = parseBatch(body, now, "import");
      if (!batch.ok) {
        await stub.recordRejected(batch.errors.map((e) => ({ index: e.index, code: validationErrorCode(e.message) })));
        return error(400, "invalid_events", "Some events are invalid; nothing was stored", { details: batch.errors });
      }
      const result = await stub.importEvents(
        batch.events,
        batch.ips.map((ip) => (ip === null ? null : `ip:${ip}`)),
        await eventFingerprints(batch.events),
      );
      if (!result) return missing();
      if (result === "deleting") return error(409, "bucket_deleting", "This bucket is being deleted");
      if ("errors" in result) {
        return error(400, "invalid_events", "Some events conflict with this bucket's event types or limits; nothing was stored", { details: result.errors });
      }
      if ("tooOld" in result) {
        return error(400, "invalid_events", "Some events are older than this bucket keeps; nothing was stored", { details: result.tooOld });
      }
      if ("conflicts" in result) {
        return error(400, "invalid_events", "Some events reuse an idempotencyKey with different content; nothing was stored", {
          details: result.conflicts,
        });
      }
      return json(200, { bucket, ...result });
    }
    case "POST /marks": {
      const added = await stub.addMark(`mk_${randomHex(8)}`, await markBody(req, now));
      if (added === null) return missing();
      if (added === "full") return error(409, "too_many_marks", `A bucket can have at most ${MAX_MARKS} marks`);
      if (added === "conflict") return error(409, "mark_conflict", "A mark with this idempotencyKey already exists with different fields");
      return json(added.duplicate ? 200 : 201, { bucket, ...added.mark });
    }
    case "GET /marks": {
      // The bucket's own marks, then those pinned to a project that holds it: a project mark is
      // about every bucket in the project. Each project mark carries the project's name.
      const mq = markQuery(q, now);
      const own = await stub.listMarks(mq);
      if (!own) return missing();
      const holders = (await registry.listProjects()).filter((p) => p.buckets.includes(bucket)).map((p) => p.name);
      const perProject = await Promise.all(holders.map((p) => registry.listProjectMarks(p, mq)));
      const marks: (Mark & { project?: string })[] = [
        ...own,
        ...perProject.flatMap((list, i) => (list ?? []).map((m) => ({ ...m, project: holders[i]! }))),
      ];
      marks.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
      return json(200, { marks: marks.slice(-mq.limit) });
    }
    case "GET /alerts/destinations": {
      const result = await stub.listAlertDestinations();
      return result ? json(200, { bucket, ...result }) : missing();
    }
    case "POST /alerts/destinations": {
      const result = await stub.createAlertDestination(`ad_${randomHex(8)}`, await readJson(req), url.origin);
      if (result === null) return missing();
      if (result === "full") return error(409, "too_many_destinations", `A bucket can have at most ${MAX_ALERT_DESTINATIONS} alert destinations`);
      if (result === "not_configured") return error(503, "alerts_not_configured", "ADMIN_TOKEN or ALERTS_SECRET_KEY must be set before destination secrets can be stored");
      if (result === "email_not_configured") {
        return error(503, "email_not_configured", "Email alert destinations need the EMAIL binding and a valid ALERTS_EMAIL_FROM sender address");
      }
      if ("error" in result) throw new HttpError(400, "invalid_destination", result.error);
      return json(201, { bucket, ...result });
    }
    case "GET /alerts": {
      const alerts = await stub.listAlerts();
      return alerts ? json(200, { bucket, alerts }) : missing();
    }
    case "POST /alerts": {
      const id = `al_${randomHex(8)}`;
      const result = await stub.createAlert(id, await readJson(req));
      if (result === null) return missing();
      if (result === "full") return error(409, "too_many_alerts", `A bucket can have at most ${MAX_ALERTS} alerts`);
      if ("error" in result) throw new HttpError(400, "invalid_alert", result.error);
      return json(201, { bucket, ...result });
    }
    case "POST /alerts/preview": {
      const result = await stub.previewAlert(await readJson(req));
      if (result === null) return missing();
      if ("error" in result) throw new HttpError(400, "invalid_alert", result.error);
      return json(200, { bucket, ...result });
    }
    case "GET /alerts/transitions": {
      const kind = q.get("kind");
      if (kind !== null && !ALERT_TRANSITIONS.includes(kind as AlertTransitionKind)) {
        throw bad(`kind must be one of ${ALERT_TRANSITIONS.join(", ")}`);
      }
      const from = q.has("from") ? timeParam(q, "from") : null;
      const to = q.has("to") ? timeParam(q, "to") : null;
      if (from !== null && to !== null && from >= to) throw bad("from must be before to");
      const transitions = await stub.listAlertTransitions({
        ruleId: q.get("ruleId"),
        incidentId: q.get("incidentId"),
        kind: kind as AlertTransitionKind | null,
        from,
        to,
        limit: intParam(q, "limit", 100, 1, 1000),
      });
      return transitions ? json(200, { bucket, transitions }) : missing();
    }
    case "GET /alerts/incidents": {
      const status = q.get("status");
      if (status !== null && !ALERT_INCIDENT_STATUSES.includes(status as AlertIncidentStatus)) {
        throw bad(`status must be one of ${ALERT_INCIDENT_STATUSES.join(", ")}`);
      }
      const incidents = await stub.listAlertIncidents({
        ruleId: q.get("ruleId"),
        status: status as AlertIncidentStatus | null,
        limit: intParam(q, "limit", 100, 1, 1000),
      });
      return incidents ? json(200, { bucket, incidents }) : missing();
    }
    case "GET /stats": {
      const { from, to } = range(q, now, 1 * DAY);
      const r = await stub.listStats({ from, to, comparison: comparisonParam(q) });
      if (!r) return missing();
      return json(200, {
        from: iso(from),
        to: iso(to),
        rawFrom: iso(r.rawFrom),
        stats: statRows(r, from),
      });
    }
    case "GET /compare": {
      const ask = compareAsk(q, now);
      const read = await stub.compareMetric(ask);
      return read ? json(200, compareJson(ask, [read], { bucket })) : missing();
    }
    case "POST /stats": {
      const added = await stub.addStat(`st_${randomHex(8)}`, (await statBody(req, false)) as StatInput);
      if (added === null) return missing();
      if (added === "full") return error(409, "too_many_stats", `A bucket can have at most ${MAX_STATS} stats`);
      if ("error" in added) throw new HttpError(400, "invalid_stat", added.error);
      return json(201, { bucket, ...added });
    }
    case "PUT /stats/order": {
      const ids = (await readJson(req)).ids;
      if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string") || ids.length > MAX_STATS) {
        throw bad("ids must be a list of stat ids");
      }
      const ok = await stub.reorderStats(ids as string[]);
      if (ok === null) return missing();
      if (!ok) return error(404, "stat_not_found", "No such stat");
      const r = await stub.listStats({ from: now, to: now });
      return json(200, {
        stats: r!.stats.map((row) => {
          const read = row as typeof row & { unavailable?: unknown; unavailableInput?: unknown; pointUnavailable?: unknown; since?: unknown; scanError?: unknown };
          const { value: _v, trend: _t, trendStep: _s, unavailable: _u, unavailableInput: _i, pointUnavailable: _p, since: _since, scanError: _scan, ...st } = read;
          return st;
        }),
      });
    }
    case "DELETE /events": {
      if (q.getAll("name").length > 1) throw bad("Provide exactly one event name");
      const name = nameParam(q, true)!;
      const deleted = await stub.deleteEvent(name);
      if (!deleted) return missing();
      return json(200, {
        bucket,
        name,
        deletedAt: iso(deleted.deletedAt),
        removed: {
          rawEvents: deleted.raw,
          rollupRows: deleted.rollups,
          reasonRows: deleted.reasons,
          uniqueDays: deleted.uniqueDays,
          typeMetadata: deleted.typeMetadata,
        },
        // Archive objects are immutable; reads hide this name's rows through the deletion watermark.
        archive: { rewritten: false, filteredThroughId: deleted.throughId },
      });
    }
    case "GET /inspect": {
      const result = await stub.inspect({ name: nameParam(q, false), limit: intParam(q, "limit", 50, 1, 100) });
      if (!result) return missing();
      return json(200, {
        bucket,
        events: result.events.map((e) => ({
          ...e,
          eventAt: iso(e.eventAt),
          receivedAt: iso(e.receivedAt),
          contribution: { ...e.contribution, slot: iso(e.contribution.slot) },
        })),
        rejections: result.rejections.map((r) => ({ ...r, receivedAt: iso(r.receivedAt) })),
        history: {
          ...result.history,
          rawFrom: result.history.rawFrom === null ? null : iso(result.history.rawFrom),
          diagnosticsSince: iso(result.history.diagnosticsSince),
        },
      }, { "cache-control": "no-store" });
    }
    case "GET /events": {
      const before = q.has("before") ? timeParam(q, "before") : null;
      const events = await core.query.recent(who!, { bucket, name: nameParam(q, false), before, limit: intParam(q, "limit", 50, 1, 500) });
      return events.ok ? json(200, events.value) : coreFailure(events.error);
    }
    default:
      return error(404, "not_found", "No such route");
  }
}

/** The fields of a new key, from a `POST …/keys` body. `access` is "read" (the default) or "manage". */
async function keyRequest(req: Request, key: string, scoped = false) {
  const body = await readJson(req);
  const label = body.label ?? null;
  if (label !== null && (typeof label !== "string" || label.length > 100)) throw bad("label must be a string of at most 100 characters");
  const access = body.access ?? "read";
  if (access !== "read" && access !== "manage") throw bad('access must be "read" or "manage"');
  const origins = embedOrigins(body.origins);
  // Embeds carry their key in the page, so only read-only keys go there.
  if (origins && access === "manage") throw bad("origins are for embedding, which takes read-only keys only");
  const scope = parseKeyScope(body);
  if (scope && !scoped) throw bad("projects and buckets limit keys made at /v1/keys; this key already covers one bucket or project");
  return {
    scope,
    id: `key_${randomHex(8)}`,
    hash: await sha256Hex(key),
    prefix: keyPrefix(key),
    label: label as string | null,
    origins,
    access: access as Access,
  };
}

/**
 * `projects` and `buckets` limit an all-scope key; leaving both out reaches everything, now and later.
 * Null when neither is given.
 */
function parseKeyScope(body: Record<string, unknown>): KeyScope | null {
  if (body.projects === undefined && body.buckets === undefined) return null;
  const list = (v: unknown, what: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > MAX_KEY_SCOPE) throw bad(`${what} must be a list of at most ${MAX_KEY_SCOPE} names`);
    for (const n of v) if (typeof n !== "string" || !BUCKET_RE.test(n)) throw bad(`${JSON.stringify(n)} is not a ${what.slice(0, -1)} name`);
    return [...new Set(v as string[])];
  };
  const scope = { projects: list(body.projects, "projects"), buckets: list(body.buckets, "buckets") };
  if (!scope.projects.length && !scope.buckets.length) throw bad("Pick at least one project or bucket, or leave projects and buckets out to reach everything");
  return scope;
}

/** `/v1/projects[/:project[/…]]`: the admin token, or a key whose scope covers the project. */
async function projects(req: Request, env: Env, url: URL, path: string, as?: Principal): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: READ_CORS });
  const parts = path.split("/").slice(3);
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
  const project = parts[0];
  const token = bearer(req);
  const action = `${req.method} /${parts.slice(1).join("/")}`;

  // A public project answers the read endpoints without a token.
  if (!as && !token && project !== undefined && BUCKET_RE.test(project) && publicRead(action, url.searchParams)) {
    const p = await registry.getProject(project);
    if (p?.public) {
      const refused = limitPublicRange(url.searchParams, p.publicRanges);
      if (refused) return error(403, "range_not_shared", refused, {}, READ_CORS);
      const res =
        action === "GET /overview"
          ? await overviewRead(env, p.buckets, url, { project }, "public")
          : await projectRead(env, p.buckets, action, url, project);
      for (const [k, v] of Object.entries(READ_CORS)) res.headers.set(k, v);
      return res;
    }
  }
  // A share link reads what a public page reads, for its own buckets and time ranges.
  if (!as && token?.startsWith(SHARE_PREFIX)) {
    const m = SHARE_TOKEN_RE.exec(token);
    const use = m && project !== undefined ? await registry.useShareLink(m[1]!) : null;
    if (!use || use.project !== project) return error(401, "unauthorized", "Unknown share link", {}, READ_CORS);
    if (!publicRead(action, url.searchParams) && action !== "GET /stats") {
      return error(403, "forbidden", "A share link reads counts, event names, failure reasons, marks and stats only", {}, READ_CORS);
    }
    const refused = limitPublicRange(url.searchParams, use.ranges);
    if (refused) return error(403, "range_not_shared", refused, {}, READ_CORS);
    // A comparison's baseline windows reach before the shared range, so share links do not compare.
    const shared = new URL(url);
    shared.searchParams.delete("compare");
    shared.searchParams.delete("timeZone");
    const res =
      action === "GET /overview"
        ? await overviewRead(env, use.buckets, shared, { project }, "share")
        : await projectRead(env, use.buckets, action, shared, project);
    for (const [k, v] of Object.entries(READ_CORS)) res.headers.set(k, v);
    return res;
  }
  const who = as ?? (await principal(token, env));
  if (who instanceof Response) return who;
  if (project === undefined) {
    if (permissionDecision(who, "project", "list") !== "allow") return error(403, "forbidden", "This key can only use its own bucket or project");
    if (req.method !== "GET") return error(405, "method_not_allowed", "Use GET");
    const listed = await createCore(env).manage.listProjects(who);
    if (!listed.ok) return coreFailure(listed.error);
    return json(200, { projects: listed.value });
  }
  if (!BUCKET_RE.test(project)) {
    return error(400, "invalid_project", "Project names are 1-63 lowercase letters, digits or dashes");
  }
  const denied = projectDenied(who, project, action);
  if (denied) return denied;
  const owner = ownerConstraint(who);
  if (owner !== null) {
    // Another owner's project is answered as if it did not exist, except that its name is taken.
    const held = (await registry.ownerOf(project)).project;
    if (held !== null && held !== owner) {
      return action === "PUT /"
        ? error(409, "project_taken", `The project name "${project}" is taken; pick another`)
        : error(404, "project_not_found", `Project "${project}" does not exist`);
    }
  }
  if (action === "GET /overview") {
    // A project key reads the buckets it was looked up with.
    const buckets = who.kind === "project" ? who.buckets : (await registry.getProject(project))?.buckets;
    const res = buckets
      ? await overviewRead(env, buckets, url, { project }, overviewMode(who))
      : error(404, "project_not_found", `Project "${project}" does not exist`);
    if (who.kind !== "admin" && who.access === "read") for (const [k, v] of Object.entries(READ_CORS)) res.headers.set(k, v);
    return res;
  }
  if (who.kind === "admin" || who.access === "manage") return projectAction(req, env, registry, project, action, url, who);
  // Reads through a project key use the buckets it was looked up with.
  if (who.kind === "project") {
    const res = await projectRead(env, who.buckets, action, url, project);
    for (const [k, v] of Object.entries(READ_CORS)) res.headers.set(k, v);
    return res;
  }
  const res = await projectAction(req, env, registry, project, action, url, who);
  for (const [k, v] of Object.entries(READ_CORS)) res.headers.set(k, v);
  return res;
}

async function projectAction(
  req: Request,
  env: Env,
  registry: RegistryStub,
  project: string,
  action: string,
  url: URL,
  who: Principal,
): Promise<Response> {
  // The route checked the owner already, so Core does not ask the registry again.
  const core = createCheckedCore(env, { caller: who, project });
  const allowReportArchive = who.kind === "admin" || who.access === "manage";
  const missing = () => error(404, "project_not_found", `Project "${project}" does not exist`);

  const markMatch = /^DELETE \/marks\/([a-z0-9_]+)$/.exec(action);
  if (markMatch) {
    return (await registry.deleteProjectMark(project, markMatch[1]!))
      ? json(200, { deleted: markMatch[1] })
      : error(404, "mark_not_found", "No such project mark; delete a bucket's mark through its bucket");
  }
  const shareMatch = /^(PUT|DELETE) \/shares\/([a-z0-9_]+)$/.exec(action);
  if (shareMatch) {
    const id = shareMatch[2]!;
    if (shareMatch[1] === "DELETE") {
      return (await registry.deleteShareLink(project, id)) ? json(200, { deleted: id }) : error(404, "share_not_found", "No such share link");
    }
    const updated = await registry.updateShareLink(project, id, await shareBody(req));
    if (updated && "notInProject" in updated) return notInProject(updated.notInProject);
    return updated ? json(200, shareJson(url, updated)) : error(404, "share_not_found", "No such share link");
  }
  const keyMatch = /^DELETE \/keys\/([a-z0-9_]+)$/.exec(action);
  if (keyMatch) {
    return (await registry.deleteProjectKey(project, keyMatch[1]!))
      ? json(200, { deleted: keyMatch[1] })
      : error(404, "key_not_found", "No such project key");
  }

  switch (action) {
    case "PUT /": {
      const body = await readJson(req);
      const raw = body.buckets;
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PROJECT_BUCKETS) {
        throw bad(`buckets must be a list of 1 to ${MAX_PROJECT_BUCKETS} bucket names`);
      }
      for (const b of raw) {
        if (typeof b !== "string" || !BUCKET_RE.test(b)) throw bad(`${JSON.stringify(b)} is not a bucket name`);
      }
      const result = await core.manage.putProject(who, { name: project, buckets: [...new Set(raw as string[])] });
      if (!result.ok) return coreFailure(result.error);
      return json(result.value.created ? 201 : 200, result.value.project);
    }
    case "GET /": {
      const found = await core.manage.getProject(who, project);
      return found.ok ? json(200, found.value) : coreFailure(found.error);
    }
    case "DELETE /": {
      const result = await core.manage.deleteProject(who, project);
      return result.ok ? json(200, result.value) : coreFailure(result.error);
    }
    case "PUT /public": {
      const body = await readJson(req);
      if (typeof body.public !== "boolean") throw bad("public must be true or false");
      let ranges: PublicRange[] | undefined;
      if (body.ranges !== undefined) {
        const parsed = parsePublicRanges(body.ranges);
        if (typeof parsed === "string") throw bad(parsed);
        ranges = parsed;
      }
      const p = await core.manage.setProjectPublic(who, project, body.public, ranges);
      return p.ok ? json(200, p.value) : coreFailure(p.error);
    }
    case "GET /retention": {
      const r = await core.manage.getProjectRetention(who, project);
      return r.ok ? json(200, { project, ...r.value }) : coreFailure(r.error);
    }
    case "PUT /retention": {
      const result = await core.manage.setProjectRetention(who, project, await retentionBody(req));
      return result.ok ? json(200, { project, ...result.value }) : coreFailure(result.error);
    }
    case "GET /shares": {
      const shares = await registry.listShareLinks(project);
      return shares ? json(200, { shares: shares.map((s) => shareJson(url, s)) }) : missing();
    }
    case "POST /shares": {
      const body = await shareBody(req);
      const created = await registry.createShareLink({
        project,
        id: `sh_${randomHex(8)}`,
        token: randomHex(16),
        label: body.label ?? null,
        buckets: body.buckets ?? null,
        ranges: body.ranges ?? [...PUBLIC_RANGES],
        live: body.live ?? false,
      });
      if (created === null) return missing();
      if (created === "full") return error(409, "too_many_shares", `A project can have at most ${MAX_SHARE_LINKS} share links`);
      if ("notInProject" in created) return notInProject(created.notInProject);
      return json(201, shareJson(url, created));
    }
    case "GET /keys": {
      const keys = await registry.listProjectKeys(project);
      return keys ? json(200, { keys }) : missing();
    }
    case "POST /keys": {
      const key = generateProjectKey(project);
      const { scope: _s, ...k } = await keyRequest(req, key);
      const created = await registry.createProjectKey({ project, ...k, max: MAX_API_KEYS });
      if (!created) {
        if (!(await registry.getProject(project))) return missing();
        return error(409, "too_many_keys", `A project can have at most ${MAX_API_KEYS} keys`);
      }
      return json(201, { ...created, key });
    }
    case "POST /marks": {
      const added = await registry.addProjectMark(project, `mk_${randomHex(8)}`, await markBody(req, Date.now()));
      if (added === null) return missing();
      if (added === "full") return error(409, "too_many_marks", `A project can have at most ${MAX_MARKS} marks`);
      if (added === "conflict") return error(409, "mark_conflict", "A mark with this idempotencyKey already exists with different fields");
      return json(added.duplicate ? 200 : 201, { project, bucket: null, ...added.mark });
    }
    case "GET /names":
    case "GET /series":
    case "GET /breakdown":
    case "GET /web/report":
    case "GET /web/engagement":
    case "GET /web/dimensions":
    case "GET /props":
    case "GET /marks":
    case "GET /stats":
    case "GET /compare":
    case "GET /monitoring": {
      const p = await registry.getProject(project);
      return p ? projectRead(env, p.buckets, action, url, project, allowReportArchive) : missing();
    }
    default:
      return error(404, "not_found", "No such route");
  }
}

/** How many of a bucket's latest events a share link with live view on reads at once. */
const SHARED_RECENT_MAX = 20;

/**
 * `GET /v1/buckets/:bucket/events` with a share link whose live view is on: the latest few events
 * of a bucket it shows, with their properties. Nothing else of a bucket answers a share link.
 */
async function sharedRecent(req: Request, env: Env, url: URL, parts: string[], token: string): Promise<Response> {
  const m = SHARE_TOKEN_RE.exec(token);
  const use = m ? await env.REGISTRY.get(env.REGISTRY.idFromName("registry")).useShareLink(m[1]!) : null;
  // Without live view a share link reads nothing under a bucket, as before the option existed.
  if (!use || !use.live) return error(401, "unauthorized", "Unknown share link, or one without live view", {}, READ_CORS);
  const bucket = parts[0];
  if (req.method !== "GET" || parts.length !== 2 || parts[1] !== "events" || bucket === undefined || !use.buckets.includes(bucket)) {
    return error(403, "forbidden", "A share link with live view on reads the latest events of its buckets only", {}, READ_CORS);
  }
  const q = url.searchParams;
  const events = await env.BUCKET.get(env.BUCKET.idFromName(bucket)).recent({ name: nameParam(q, false), before: null, limit: intParam(q, "limit", 8, 1, SHARED_RECENT_MAX) });
  const res = events ? json(200, { events }) : error(404, "bucket_not_found", `Bucket "${bucket}" does not exist`);
  for (const [k, v] of Object.entries(READ_CORS)) res.headers.set(k, v);
  return res;
}

/** A share link as the API gives it, with the address to open it at. */
function shareJson(url: URL, s: ShareLink) {
  return { ...s, url: `${url.origin}/s/${s.token}` };
}

const notInProject = (buckets: string[]) => error(400, "unknown_buckets", "A share link shows only buckets of its project", { buckets });

type ShareChange = { label?: string | null; buckets?: string[] | null; ranges?: PublicRange[]; live?: boolean };

/** A share link's label, buckets and ranges from a request body; fields left out stay as they are. */
async function shareBody(req: Request): Promise<ShareChange> {
  const body = await readJson(req);
  const out: ShareChange = {};
  if (body.label !== undefined) {
    if (body.label !== null && (typeof body.label !== "string" || body.label.length > 100)) throw bad("label must be text of at most 100 characters, or null");
    out.label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : null;
  }
  if (body.buckets === null) out.buckets = null;
  else if (body.buckets !== undefined) {
    const raw = body.buckets;
    if (!Array.isArray(raw) || !raw.length || raw.some((b) => typeof b !== "string" || !BUCKET_RE.test(b))) {
      throw bad("buckets must be a non-empty list of bucket names, or null for every bucket of the project");
    }
    out.buckets = [...new Set(raw as string[])];
  }
  if (body.ranges !== undefined) {
    const parsed = parsePublicRanges(body.ranges);
    if (typeof parsed === "string") throw bad(parsed);
    out.ranges = parsed;
  }
  if (body.live !== undefined) {
    if (typeof body.live !== "boolean") throw bad("live must be true or false");
    out.live = body.live;
  }
  return out;
}

/** Stats as the API gives them. One still counted from raw events is kept for a while only; `since` says from when. */
function statRows<T extends { where: Record<string, unknown>; since?: string | null; readsRaw?: boolean }>(r: { stats: T[]; rawFrom: number }, from: number) {
  return r.stats.map((st) => {
    const { readsRaw, ...row } = st;
    return {
      ...row,
      // Formula stats already carry `since` when any transitive input reads raw; metric stats derive
      // it from their own filter. A filter answered by its property rollup is not raw-limited.
      since: st.since !== undefined ? st.since : readsRaw && r.rawFrom > from ? iso(r.rawFrom) : null,
    };
  });
}

/**
 * `buckets=a,b` narrows a project read to some of its buckets; names outside the project are
 * ignored, and leaving it out reads them all.
 */
function pickBuckets(buckets: string[], q: URLSearchParams): string[] {
  const raw = q.get("buckets");
  if (raw === null || raw === "") return buckets;
  const want = new Set(raw.split(","));
  const picked = buckets.filter((b) => want.has(b));
  if (!picked.length) throw bad("buckets names none of this project's buckets");
  return picked;
}

/** Asks every bucket of a project the same question at once and adds the answers up. */
async function projectRead(env: Env, inProject: string[], action: string, url: URL, project: string, allowReportArchive = false): Promise<Response> {
  const q = url.searchParams;
  const buckets = pickBuckets(inProject, q);
  const now = Date.now();
  const stubs = buckets.map((b) => env.BUCKET.get(env.BUCKET.idFromName(b)));
  const all = async <T>(ask: (stub: BucketStub) => Promise<T | null>) =>
    (await Promise.all(stubs.map(ask))).filter((r): r is Awaited<T> => r !== null);

  switch (action) {
    case "GET /names": {
      const { from, to } = range(q, now, 7 * DAY);
      const limit = intParam(q, "limit", 100, 1, 1000);
      // Ask each bucket for its full list so a name spread thin over many buckets still ranks right.
      const names = mergeNames(await all((s) => s.names({ from, to, limit: 1000 })), limit);
      return json(200, { from: iso(from), to: iso(to), buckets, names });
    }
    case "GET /series": {
      const by = q.get("by");
      if (by !== null && by !== "bucket") throw bad('by must be "bucket" or left out');
      const params = seriesParams(q, now, false);
      const { results, series } = await projectSeries(stubs, params, buckets);
      if (by !== "bucket") return json(200, { ...series, buckets });
      const perBucket = buckets.flatMap((bucket, i) => {
        const r = results[i];
        return r ? [{ bucket, type: r.type, points: r.points, summary: r.summary }] : [];
      });
      return json(200, { ...series, buckets, byBucket: perBucket });
    }
    case "GET /web/report": {
      const parsed = parseWebReportQuery(q, now);
      if (typeof parsed === "string") throw bad(parsed);
      const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
      return webReportRead(
        env.ARCHIVE,
        registry,
        buckets.map((bucket, i) => ({ bucket, stub: stubs[i]! })),
        parsed,
        true,
        allowReportArchive,
      );
    }
    case "GET /web/engagement": {
      const parsed = parseEngagementReportQuery(q, now);
      if (typeof parsed === "string") throw bad(parsed);
      const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
      return engagementReportRead(
        env.ARCHIVE,
        registry,
        buckets.map((bucket, i) => ({ bucket, stub: stubs[i]! })),
        parsed,
        true,
        allowReportArchive,
      );
    }
    case "GET /web/dimensions": {
      return webReportDimensionsResponse();
    }
    case "GET /breakdown": {
      const name = nameParam(q, true)!;
      const by = q.get("by") ?? "reason";
      const { from, to } = range(q, now, 7 * DAY);
      const limit = intParam(q, "limit", 50, 1, 500);
      if (by === "reason") {
        if (q.has("where")) throw bad("where works with by=prop:<key> only");
        const rows = mergeBreakdown(await all((s) => s.reasons({ name, from, to, limit: 500 })), limit);
        return json(200, { name, by, from: iso(from), to: iso(to), buckets, rows });
      }
      const key = by.startsWith("prop:") ? by.slice(5) : "";
      if (!PROP_KEY_RE.test(key)) throw bad('by must be "reason" or "prop:<key>"');
      const where = whereParam(q);
      if ((q.get("source") ?? "raw") !== "raw") throw bad("source=archive works on a single bucket");
      const parts = await all((s) => s.byProp({ name, key, where, from, to, limit: 500 }));
      const merged = mergeBreakdown(parts.map((r) => r.rows), limit);
      const source = parts.every((r) => r.source === "rollup") ? "rollup" : parts.some((r) => r.source === "rollup" || r.source === "mixed") ? "mixed" : "raw";
      // Visitor identities cannot be reconstructed from property rows. One rollup-backed bucket makes
      // the merged per-value visitor count unavailable, rather than a partial sum of the raw buckets.
      const rows = source === "raw" ? merged : merged.map((row) => ({ ...row, uniques: null }));
      const since = source === "raw" ? parts.map((r) => r.uniquesFrom).filter((t): t is number => t !== null) : [];
      const uniquesFrom = since.length ? iso(Math.max(...since)) : null;
      const configured = parts.map((r) => r.rollupFrom).filter((t): t is number => t !== null);
      const rollupFrom = configured.length === parts.length ? iso(Math.max(...configured)) : null;
      return json(200, { name, by, where: whereJson(where), from: iso(from), to: iso(to), source, rawFrom: iso(latestRawFrom(parts, from)), uniquesFrom, rollupFrom, buckets, rows });
    }
    case "GET /props": {
      const name = nameParam(q, true)!;
      const { from, to } = range(q, now, 7 * DAY);
      const where = whereParam(q);
      const limit = intParam(q, "limit", 25, 1, 100);
      const parts = await all((s) => s.propKeys({ name, where, from, to, limit: 100 }));
      const keys = mergePropKeys(parts.map((r) => r.keys), limit);
      return json(200, { name, where: whereJson(where), from: iso(from), to: iso(to), source: "raw", rawFrom: iso(latestRawFrom(parts, from)), buckets, keys });
    }
    case "GET /stats": {
      // Each bucket's stats, in bucket order; a project has none of its own.
      const { from, to } = range(q, now, 1 * DAY);
      const comparison = comparisonParam(q);
      const lists = await Promise.all(stubs.map((s) => s.listStats({ from, to, comparison })));
      const stats = lists.flatMap((r, i) => (r ? statRows(r, from).map((st) => ({ bucket: buckets[i]!, ...st })) : []));
      return json(200, { from: iso(from), to: iso(to), buckets, stats });
    }
    case "GET /compare": {
      // One ad-hoc metric compared across the project: buckets' raw count parts are added up
      // before the metric is derived, so rates and averages over the project are of all its events.
      const ask = compareAsk(q, now);
      const reads = await all((s) => s.compareMetric(ask));
      if (!reads.length) return error(404, "bucket_not_found", "None of the project's buckets exist");
      return json(200, compareJson(ask, reads, { buckets }));
    }
    case "GET /monitoring": {
      // Every bucket's freshness monitors with the bucket they belong to, by event name.
      const lists = await Promise.all(stubs.map((s) => s.listMonitoring()));
      const monitors = lists.flatMap((rows, i) => (rows ?? []).map((m) => ({ bucket: buckets[i]!, ...m })));
      monitors.sort((a, b) => a.name.localeCompare(b.name) || a.bucket.localeCompare(b.bucket));
      return json(200, { buckets, monitors });
    }
    case "GET /marks": {
      // The project's own marks and those of each of its buckets, oldest first.
      const mq = markQuery(q, now);
      const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
      const own = ((await registry.listProjectMarks(project, mq)) ?? []).map((m) => ({ ...m, bucket: null as string | null }));
      const perBucket = await Promise.all(stubs.map((s) => s.listMarks(mq)));
      const marks: (Mark & { bucket: string | null })[] = [
        ...own,
        ...perBucket.flatMap((list, i) => (list ?? []).map((m) => ({ ...m, bucket: buckets[i]! }))),
      ];
      marks.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
      return json(200, { buckets, marks: marks.slice(-mq.limit) });
    }
    default:
      return error(404, "not_found", "No such route");
  }
}

/**
 * What an overview may include: recent raw events need a key that may read them (`GET /events`),
 * and a public page shows neither those nor stats, which it cannot read otherwise either. A share
 * link reads like a public page, plus the stats of its buckets, which the owner pinned to be seen.
 */
type OverviewMode = "full" | "read" | "share" | "public";

function overviewMode(who: Principal): OverviewMode {
  return who.kind === "admin" || who.access === "manage" ? "full" : "read";
}

/**
 * `GET …/overview?range=24h&interval=15m&tz=+08:00[&name=…]`: what the dashboard shows for a
 * bucket or project, in one request. Each bucket is called once; a project's buckets once more,
 * for the charts of the names that rank highest across all of them.
 */
async function overviewRead(env: Env, inProject: string[], url: URL, scope: { bucket: string } | { project: string }, mode: OverviewMode): Promise<Response> {
  const q = url.searchParams;
  const buckets = "project" in scope ? pickBuckets(inProject, q) : inProject;
  const now = Date.now();
  const params = seriesParams(q, now, false);
  const { name, from, to } = params;
  const span = to - from;
  const one = "bucket" in scope;
  // Unique visitors are counted per UTC day: the last `uvDays` whole days, today included, and
  // as many before them to compare with; the chart shows at least a week. A range of a day or
  // less is shorter than those counts, so its visitors are counted from its raw events.
  const uvDays = Math.max(1, Math.round(span / DAY));
  const uvFrom = Math.floor(now / DAY) * DAY - (uvDays - 1) * DAY;
  // Each bucket ranks its full list, so a name spread thin over many buckets still ranks right.
  const nameLimit = one ? OVERVIEW_NAMES : 1000;
  const stubs = buckets.map((b) => env.BUCKET.get(env.BUCKET.idFromName(b)));
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
  const mq = { from, to, name, limit: OVERVIEW_MARKS };
  // A public page reads nothing outside its range: no previous span, and visitors only for the
  // range's own days; a range of a day or less has its own visitor count and no daily ones.
  const pub = mode === "public" || mode === "share";
  const daily = !pub || span > DAY;
  const ask: OverviewAsk = {
    series: params,
    // Rolling active visitors are global to the bucket, never tied to the chart range.
    active: { name: ACTIVE_EVENT, windowMs: ACTIVE_WINDOW_MS, identifiedOnly: false, asOf: now },
    ...(pub ? {} : { prev: { ...params, from: from - span, to: from } }),
    names: { from, to, limit: nameLimit },
    ...(daily
      ? {
          uv: { name, from: pub ? uvFrom : uvFrom - Math.max(uvDays, 6) * DAY, to: now + 1, interval: "1d" as const, offsetMinutes: 0 },
          uvNames: { from: uvFrom, to: now + 1, limit: nameLimit },
          // Page views and visitors per day: the range's days, and at least a week where allowed.
          pv: { name: "$pv", from: pub ? uvFrom : Math.min(uvFrom, Math.floor(now / DAY) * DAY - 6 * DAY), to: now + 1, interval: "1d" as const, offsetMinutes: 0 },
        }
      : {}),
    ...(span <= DAY ? { uvRange: { from, to } } : {}),
    marks: mq,
    ...(mode === "full" ? { recent: { name, before: null, limit: OVERVIEW_RECENT } } : {}),
    // Public pages have no stats, and a share link's stats do not compare: baselines read outside its ranges.
    ...(mode !== "public" ? { stats: { from, to, comparison: mode === "share" ? undefined : comparisonParam(q) } } : {}),
    ...(one ? { top: { count: OVERVIEW_EVENT_CHARTS, reasons: OVERVIEW_REASONS } } : {}),
  };
  // Marks pinned to a project are about each of its buckets, so a bucket shows its projects' too.
  const projectMarks = async () => {
    if (!one) return ((await registry.listProjectMarks(scope.project, mq)) ?? []).map((m) => ({ ...m, bucket: null as string | null }));
    const holders = (await registry.listProjects()).filter((p) => p.buckets.includes(scope.bucket)).map((p) => p.name);
    const lists = await Promise.all(holders.map((p) => registry.listProjectMarks(p, mq)));
    return lists.flatMap((list, i) => (list ?? []).map((m) => ({ ...m, project: holders[i]! })));
  };
  const [parts, pinned] = await Promise.all([Promise.all(stubs.map((s) => s.overview(ask))), projectMarks()]);
  const found = parts.flatMap((p, i) => (p ? [{ bucket: buckets[i]!, ...p }] : []));
  if (one && !found.length) return error(404, "bucket_not_found", `Bucket "${scope.bucket}" does not exist`);

  const seriesOf = (list: (SeriesResult | null)[], s: SeriesAsk) =>
    mergeSeries(
      list.filter((r): r is SeriesResult => r !== null),
      { interval: s.interval, from: iso(s.from), to: iso(s.to) },
      s.include ?? [],
    );
  let series = seriesOf(found.map((p) => p.series), params);
  const names = mergeNames(found.map((p) => p.names ?? []), OVERVIEW_NAMES);
  let perEvent = found[0]?.each ?? [];
  let reasons = found[0]?.reasons ?? null;
  if (!one) {
    // A bucket whose finer counts are gone answers at a coarser interval; then every bucket is
    // asked at that one, so the points line up.
    const coarsest = found.reduce<Interval>((acc, p) => (p.series && INTERVALS[p.series.interval] > INTERVALS[acc] ? p.series.interval : acc), params.interval);
    const base = { ...params, interval: coarsest };
    const failing = failingName(names, name);
    const charted = chartNames(names);
    const second = await Promise.all(
      found.map((p) =>
        env.BUCKET.get(env.BUCKET.idFromName(p.bucket)).overview({
          ...(coarsest !== params.interval ? { series: base } : {}),
          each: { base, names: charted },
          ...(failing ? { reasons: { name: failing.name, from, to, limit: 500 } } : {}),
        }),
      ),
    );
    const again = second.filter((p) => p !== null);
    if (coarsest !== params.interval) {
      series = seriesOf(again.map((p) => p.series), base);
      found.forEach((p, i) => (p.series = second[i]?.series ?? null));
    }
    perEvent = charted.map((n, i) => ({ name: n, series: seriesOf(again.map((p) => p.each[i]?.series ?? null), base) }));
    reasons = failing
      ? {
          name: failing.name,
          rows: mergeBreakdown(again.map((p) => p.reasons?.rows ?? []), OVERVIEW_REASONS),
          used: Math.max(0, ...again.map((p) => p.reasons?.used ?? 0)),
        }
      : null;
  }
  const failing = reasons ? names.find((n) => n.name === reasons!.name) : null;
  const limitParts = found.map((p) => ({ bucket: p.bucket, ...p.limits }));
  const mostNames = limitParts.reduce<(typeof limitParts)[number] | null>(
    (best, p) => (best === null || p.eventNames.used > best.eventNames.used ? p : best),
    null,
  );
  const limits = {
    eventNames: {
      used: mostNames?.eventNames.used ?? 0,
      limit: mostNames?.eventNames.limit ?? LIMITS.maxEventNamesPerBucket,
      bucket: mostNames?.bucket ?? null,
    },
    reasons: { limit: mostNames?.reasons.limit ?? LIMITS.maxReasonsPerEventName },
  };
  const marks = [...pinned, ...found.flatMap((p) => (p.marks ?? []).map((m) => (one ? m : { ...m, bucket: p.bucket })))];
  marks.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const statParts = found.filter((p) => p.stats);
  const uvErrors = found.flatMap((p) => (p.uvRangeError ? [{ bucket: p.bucket, ...p.uvRangeError }] : []));
  const uvRangeScanError = uvErrors.find((e) => e.code === "raw_scan_budget_exceeded") ?? uvErrors[0];
  const uvRangeError = uvRangeScanError
    ? {
        code: uvRangeScanError.code,
        message: uvRangeScanError.message,
        ...(one ? {} : { buckets: uvErrors.map((e) => e.bucket) }),
      }
    : null;
  return json(200, {
    from: iso(from),
    to: iso(to),
    ...(one ? {} : { buckets }),
    series: one
      ? series
      : { ...series, byBucket: found.flatMap((p) => (p.series ? [{ bucket: p.bucket, type: p.series.type, points: p.series.points, summary: p.series.summary }] : [])) },
    prev: ask.prev ? { summary: seriesOf(found.map((p) => p.prev), ask.prev).summary } : null,
    names,
    active: mergeActiveSummaries(found.map((p) => p.active).filter((a): a is NonNullable<typeof a> => a !== null)),
    perEvent,
    reasons: reasons && failing ? { name: reasons.name, fail: failing.fail, rows: reasons.rows, used: reasons.used } : null,
    limits,
    marks: marks.slice(-OVERVIEW_MARKS),
    recent:
      mode === "full"
        ? found
            .flatMap((p) => (p.recent ?? []).map((e) => ({ bucket: p.bucket, ...e })))
            .sort((a, b) => b.ts.localeCompare(a.ts))
            .slice(0, OVERVIEW_RECENT)
        : null,
    uv: ask.uv ? seriesOf(found.map((p) => p.uv), ask.uv) : null,
    pv: ask.pv ? seriesOf(found.map((p) => p.pv), ask.pv) : null,
    uvFrom: iso(uvFrom),
    uvRange: rangeVisitors(found.map((p) => p.uvRange)),
    uvRangeError,
    uvNames: mergeNames(found.map((p) => p.uvNames ?? []), OVERVIEW_NAMES).map((n) => ({ name: n.name, uniques: n.uniques })),
    stats:
      mode === "public"
        ? null
        : {
            stats: statParts.flatMap((p) => statRows(p.stats!, from).map((st) => (one ? st : { bucket: p.bucket, ...st }))),
            rawFrom: iso(latestRawFrom(statParts.map((p) => p.stats!), from)),
          },
  });
}

/**
 * One series over several buckets. A bucket whose finer counts are gone answers at a coarser
 * interval; then every bucket is asked again at that interval so the points line up.
 */
async function projectSeries(stubs: BucketStub[], params: ReturnType<typeof seriesParams>, buckets: string[]) {
  let results = await Promise.all(stubs.map((s) => s.series(params)));
  const coarsest = results.reduce<Interval>(
    (acc, r) => (r && INTERVALS[r.interval] > INTERVALS[acc] ? r.interval : acc),
    params.interval,
  );
  if (coarsest !== params.interval) results = await Promise.all(stubs.map((s) => s.series({ ...params, interval: coarsest })));
  const merged = mergeSeries(
    results.filter((r): r is SeriesResult => r !== null),
    { interval: coarsest, from: iso(params.from), to: iso(params.to) },
    params.include,
  );
  const series: SeriesResult =
    merged.type === "gauge"
      ? {
          ...merged,
          lastValueContributors: results.flatMap((r, i) => {
            const lastValue = r?.type === "gauge" ? r.summary.lastValue : null;
            if (r === null || lastValue === null) return [];
            return [
              {
                bucket: buckets[i]!,
                lastValue,
                state: r.state,
                lastSeenAt: r.lastSeenAt,
              },
            ];
          }),
        }
      : merged;
  return { results, series };
}

/**
 * `GET /v1/buckets/:bucket/live?ticket=olt_…` with a WebSocket upgrade: hands the socket to the
 * bucket's Durable Object, which pushes new counts as they arrive.
 */
async function openLive(req: Request, env: Env, url: URL, bucket: string): Promise<Response> {
  if (req.method !== "GET") return error(405, "method_not_allowed", "Use GET");
  if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return error(426, "upgrade_required", "Open this URL as a WebSocket");
  }
  if (!BUCKET_RE.test(bucket)) return error(400, "invalid_bucket", "Bucket names are 1-63 lowercase letters, digits or dashes");
  if (!env.ADMIN_TOKEN) return error(503, "not_configured", "ADMIN_TOKEN is not set");
  const t = await readTicket(env.ADMIN_TOKEN, url.searchParams.get("ticket") ?? "", Date.now());
  if (!t) return error(401, "unauthorized", "Missing, wrong or expired ticket");
  if (!t.buckets.includes(bucket)) return error(403, "forbidden", "This ticket is for other buckets");
  const stub = env.BUCKET.get(env.BUCKET.idFromName(bucket));
  // Pass the upgrade on without the ticket in the URL. Only the worker says a share link opened it.
  const headers = new Headers(req.headers);
  headers.delete("x-opencounter-inspect-live");
  if (t.inspect) headers.set("x-opencounter-inspect-live", "1");
  headers.delete(SHARED_LIVE_HEADER);
  if (t.shared) headers.set(SHARED_LIVE_HEADER, "1");
  return stub.fetch(new Request("https://bucket/live", { headers }));
}

/** A live ticket for a share link whose live view is on, for some of the buckets it shows. */
async function shareTicket(req: Request, env: Env, token: string): Promise<Response> {
  const m = SHARE_TOKEN_RE.exec(token);
  const use = m ? await env.REGISTRY.get(env.REGISTRY.idFromName("registry")).useShareLink(m[1]!) : null;
  if (!use) return error(401, "unauthorized", "Unknown share link");
  if (!use.live) return error(403, "forbidden", "This share link does not show live events");
  const raw = (await readJson(req)).buckets;
  if (!Array.isArray(raw) || !raw.length || raw.some((b) => typeof b !== "string" || !use.buckets.includes(b))) {
    throw bad("buckets must be a list of buckets this share link shows");
  }
  const t = await signTicket(env.ADMIN_TOKEN!, [...new Set(raw as string[])], Date.now(), true);
  return json(201, { ticket: t.ticket, expiresAt: iso(t.expiresAt) }, { "cache-control": "no-store" });
}

async function ingest(req: Request, env: Env, url: URL): Promise<Response> {
  const auth = req.headers.get("authorization");
  // `?key=` exists for navigator.sendBeacon, which cannot set headers.
  const key = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : url.searchParams.get("key");
  const parsed = key ? parseIngestKey(key) : null;
  if (!key || !parsed) return error(401, "unauthorized", "Missing or malformed ingest key", {}, INGEST_CORS);

  // Diagnostics are written only after the key authenticates inside the bucket, in the same call
  // that records them. A wrong or revoked key therefore leaves no diagnostic anywhere.
  const keyHash = await sha256Hex(key);
  const stub = env.BUCKET.get(env.BUCKET.idFromName(parsed.bucket));
  const unauthorized = () => error(401, "unauthorized", "Unknown ingest key", {}, INGEST_CORS);
  const diagnosed = async (entries: { index: number; code: string }[], response: Response) => {
    const recorded = await stub.recordIngestRejection(keyHash, entries, req.headers.get("origin"), req.headers.get("cf-connecting-ip"));
    if (recorded === "rate_limited") return ingestRateLimited();
    return recorded ? response : unauthorized();
  };

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > LIMITS.maxBodyBytes) return diagnosed([{ index: -1, code: "body_too_large" }], tooLarge());
  const text = await req.text();
  if (new TextEncoder().encode(text).length > LIMITS.maxBodyBytes) return diagnosed([{ index: -1, code: "body_too_large" }], tooLarge());

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return diagnosed([{ index: -1, code: "invalid_json" }], error(400, "invalid_json", "The body is not valid JSON", {}, INGEST_CORS));
  }
  // Browser requests (they carry an Origin) without a distinctId or ip count visitors by IP
  // address and user agent, hashed in the bucket with a salt that changes daily. Server requests
  // do not: their IP address is the server's, so they name the visitor's in each event's ip.
  const ip = req.headers.get("cf-connecting-ip");
  const result = await createCore(env).ingest.recordBatch(key, body as CoreEventBatchInput, {
    origin: req.headers.get("origin"),
    clientIp: ip,
    userAgent: req.headers.get("user-agent"),
    country: edgeCountry(req),
    region: edgeRegion(req),
    city: edgeCity(req),
  });
  if (result.kind === "deleting") return error(409, "bucket_deleting", "This bucket is being deleted", {}, INGEST_CORS);
  if (result.kind === "unauthorized") return error(401, "unauthorized", "Unknown ingest key", {}, INGEST_CORS);
  if (result.kind === "forbidden") return error(403, "forbidden", "This ingest key does not allow this request", {}, INGEST_CORS);
  if (result.kind === "rate_limited") return ingestRateLimited();
  if (result.kind === "invalid") {
    return error(400, "invalid_events", "Some events are invalid; nothing was stored", { details: result.errors }, INGEST_CORS);
  }
  if (result.kind === "type_conflict") return error(400, "invalid_events", "Some events conflict with this bucket; nothing was stored", { details: result.errors }, INGEST_CORS);
  if (result.kind === "idempotency_conflict") {
    return error(400, "invalid_events", "Some events reuse an idempotencyKey with different content; nothing was stored", { details: result.errors }, INGEST_CORS);
  }
  return json(202, { accepted: result.accepted, duplicates: result.duplicates }, INGEST_CORS);
}

async function ingestEngagement(req: Request, env: Env, url: URL): Promise<Response> {
  const auth = req.headers.get("authorization");
  // `?key=` exists for navigator.sendBeacon, which cannot set headers.
  const key = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : url.searchParams.get("key");
  const parsed = key ? parseIngestKey(key) : null;
  if (!key || !parsed) return error(401, "unauthorized", "Missing or malformed ingest key", {}, INGEST_CORS);

  const keyHash = await sha256Hex(key);
  const stub = env.BUCKET.get(env.BUCKET.idFromName(parsed.bucket));
  const unauthorized = () => error(401, "unauthorized", "Unknown ingest key", {}, INGEST_CORS);
  const diagnosed = async (entries: { index: number; code: string }[], response: Response) => {
    const recorded = await stub.recordIngestRejection(keyHash, entries, req.headers.get("origin"), req.headers.get("cf-connecting-ip"));
    if (recorded === "rate_limited") return ingestRateLimited();
    return recorded ? response : unauthorized();
  };

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > LIMITS.maxBodyBytes) return diagnosed([{ index: -1, code: "body_too_large" }], tooLarge());
  const text = await req.text();
  if (new TextEncoder().encode(text).length > LIMITS.maxBodyBytes) return diagnosed([{ index: -1, code: "body_too_large" }], tooLarge());

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return diagnosed([{ index: -1, code: "invalid_json" }], error(400, "invalid_json", "The body is not valid JSON", {}, INGEST_CORS));
  }
  const result = await createCore(env).ingest.recordEngagement(key, body, {
    origin: req.headers.get("origin"),
    clientIp: req.headers.get("cf-connecting-ip"),
  });
  if (result.kind === "deleting") return error(409, "bucket_deleting", "This bucket is being deleted", {}, INGEST_CORS);
  if (result.kind === "unauthorized") return error(401, "unauthorized", "Unknown ingest key", {}, INGEST_CORS);
  if (result.kind === "forbidden") return error(403, "forbidden", "This ingest key does not allow this request", {}, INGEST_CORS);
  if (result.kind === "rate_limited") return ingestRateLimited();
  if (result.kind === "invalid") {
    return error(400, "invalid_engagement", "Some engagement updates are invalid; nothing was stored", { details: result.errors }, INGEST_CORS);
  }
  return json(202, { accepted: result.accepted }, INGEST_CORS);
}

function tooLarge(): Response {
  return error(413, "too_large", `The body is larger than ${LIMITS.maxBodyBytes} bytes`, {}, INGEST_CORS);
}

function ingestRateLimited(): Response {
  return error(429, "rate_limited", "Too many ingest requests; retry shortly", {}, { ...INGEST_CORS, "retry-after": "60" });
}

/** The visitor country Cloudflare supplies on the request, if any. */
function edgeCountry(req: Request): string | null {
  const header = req.headers.get("cf-ipcountry");
  if (header) return header;
  const cf = (req as Request & { cf?: Record<string, unknown> }).cf;
  return typeof cf?.country === "string" ? cf.country : null;
}

/** The visitor region Cloudflare supplies on the request, preferring its code over its name. */
function edgeRegion(req: Request): string | null {
  const code = req.headers.get("cf-region-code");
  if (code) return code;
  const cf = (req as Request & { cf?: Record<string, unknown> }).cf;
  if (typeof cf?.regionCode === "string") return cf.regionCode;
  const region = req.headers.get("cf-region");
  if (region) return region;
  return typeof cf?.region === "string" ? cf.region : null;
}

/** The visitor city Cloudflare supplies. The header is only there with a zone's location transform on. */
function edgeCity(req: Request): string | null {
  const cf = (req as Request & { cf?: Record<string, unknown> }).cf;
  return typeof cf?.city === "string" && cf.city ? cf.city : req.headers.get("cf-ipcity");
}

/** The dashboard: the admin view, or with `pub` a public project's read-only view (404 when it is not public). */
function dashboardPage(url: URL, pub: PublicView | null, session: DashboardSession | null = null): Response {
  const nonce = randomHex(16);
  // 'self' covers same-host WebSockets in current browsers; name the ws(s) origin for older ones.
  const ws = (url.protocol === "https:" ? "wss://" : "ws://") + url.host;
  // The signed-in person's picture may live on another host; allow that one and drop anything else.
  let img = "'self'";
  if (session?.avatar) {
    const at = URL.canParse(session.avatar) ? new URL(session.avatar) : null;
    if (at && at.protocol === "https:") img += " " + at.origin;
    else session = { ...session, avatar: undefined };
  }
  return new Response(renderDashboard(nonce, pub, session), {
    status: pub && "missing" in pub ? 404 : 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src ${img}; connect-src 'self' ${ws}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}

async function checkAdmin(token: string, env: Env): Promise<Response | null> {
  if (!env.ADMIN_TOKEN) return error(503, "not_configured", "ADMIN_TOKEN is not set");
  const [given, expected] = await Promise.all([sha256Hex(token), sha256Hex(env.ADMIN_TOKEN)]);
  return token && safeEqual(given, expected) ? null : error(401, "unauthorized", "Missing or wrong admin token");
}

function needArchive(archive: R2Bucket | undefined): R2Bucket {
  if (!archive) throw new HttpError(501, "archive_not_configured", "This deployment has no ARCHIVE R2 binding");
  return archive;
}

async function archiveObjects(r2: R2Bucket, stub: BucketStub, registry: RegistryStub, bucket: string, from: number, to: number, reportCost = false) {
  const generation = await stub.archiveGeneration();
  if (!generation) return null;
  await registry.ensureArchiveGeneration(bucket, generation);
  try {
    return await listArchive(r2, bucket, generation, from, to);
  } catch (err) {
    if (err instanceof ArchiveTooLarge) {
      if (reportCost) throw new ReportError("report_cost_exceeded", `${err.message}; narrow the range or read fewer buckets`);
      throw bad(`${err.message}; pick a shorter range`);
    }
    throw err;
  }
}

function bad(message: string): HttpError {
  return new HttpError(400, "invalid_query", message);
}

function iso(t: number): string {
  return new Date(t).toISOString();
}

/** Milliseconds since the epoch, or an ISO 8601 string. */
function timeParam(q: URLSearchParams, key: string): number {
  const raw = q.get(key)!;
  const t = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
  if (!(Math.abs(t) <= MAX_QUERY_TIME)) throw bad(`${key} must be milliseconds since the epoch or an ISO 8601 time`);
  return t;
}

/** [from, to): `from`/`to`, or `range=24h` back from `to`, defaulting to the last `span` up to now. */
function range(q: URLSearchParams, now: number, span: number): { from: number; to: number } {
  const to = q.has("to") ? timeParam(q, "to") : now + 1;
  let back = span;
  if (q.has("range")) {
    const r = parseRange(q.get("range")!);
    if (r === null) throw bad("range must look like 30m, 6h, 24h or 7d (at most 400d)");
    back = r;
  }
  const from = q.has("from") ? timeParam(q, "from") : to - back;
  if (from >= to) throw bad("from must be before to");
  return { from, to };
}

function intParam(q: URLSearchParams, key: string, fallback: number, min: number, max: number): number {
  if (!q.has(key)) return fallback;
  const n = Number(q.get(key));
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${key} must be an integer from ${min} to ${max}`);
  return n;
}

/** The most property filters one query takes: enough to drill a few levels down. */
const MAX_WHERE = 3;

/** `where={"plan":"pro","region":"eu"}`: raw events whose properties have these exact values. */
function whereParam(q: URLSearchParams): PropFilter[] {
  const raw = q.get("where");
  if (raw === null || raw === "") return [];
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw bad("where must be a JSON object of property values");
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw bad("where must be a JSON object of property values");
  const entries = Object.entries(obj as Record<string, unknown>);
  if (entries.length > MAX_WHERE) throw bad(`where takes at most ${MAX_WHERE} properties`);
  return entries.map(([key, value]) => {
    if (!PROP_KEY_RE.test(key)) throw bad(`where key "${key}" must be 1-50 letters, digits, _ or -`);
    const ok =
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && value.length <= LIMITS.maxPropStringLength);
    if (!ok) throw bad(`where.${key} must be a string, number, boolean or null`);
    return { key, value: value as PropFilter["value"] };
  });
}

function whereJson(where: PropFilter[]): Record<string, PropFilter["value"]> {
  return Object.fromEntries(where.map((w) => [w.key, w.value]));
}

/** The time from which every bucket still has raw events. */
function latestRawFrom(parts: { rawFrom: number }[], from: number): number {
  return parts.reduce((acc, p) => Math.max(acc, p.rawFrom), from);
}

/** `name` parameter for events; absent or empty means the default. */
function nameParam(q: URLSearchParams, required: boolean): string | null {
  const name = q.get("name");
  if (!name) {
    if (required) throw bad("name is required");
    return null;
  }
  if (!NAME_RE.test(name)) throw bad("name is not a valid event name");
  return name;
}

/** A boolean query flag: `1`/`true`/`yes` or `0`/`false`/`no`; absent is false. */
function boolParam(q: URLSearchParams, keys: string[]): boolean {
  for (const key of keys) {
    if (!q.has(key)) continue;
    const raw = q.get(key)!.trim().toLowerCase();
    if (raw === "" || raw === "1" || raw === "true" || raw === "yes") return true;
    if (raw === "0" || raw === "false" || raw === "no") return false;
    throw bad(`${key} must be true or false`);
  }
  return false;
}

/** `compare` and the IANA time zone daily comparison windows use; undefined preserves the pre-comparison response. */
function comparisonParam(q: URLSearchParams): { mode: StatComparisonMode; timeZone: string } | undefined {
  const raw = q.get("compare") ?? "off";
  if (!(STAT_COMPARISONS as readonly string[]).includes(raw)) throw bad(`compare must be one of ${STAT_COMPARISONS.join(", ")}`);
  const mode = raw as StatComparisonMode;
  if (mode === "off") return undefined;
  const requested = q.get("timeZone") ?? "UTC";
  if (requested.length > 100) throw bad("timeZone must be an IANA time zone such as UTC or Europe/Berlin");
  try {
    return { mode, timeZone: new Intl.DateTimeFormat("en-US", { timeZone: requested }).resolvedOptions().timeZone };
  } catch {
    throw bad("timeZone must be an IANA time zone such as UTC or Europe/Berlin");
  }
}

interface CompareAsk {
  name: string;
  where: PropFilter[];
  status: StatStatus;
  metric: StatMetric;
  direction: StatDirection;
  from: number;
  to: number;
  comparison: { mode: Exclude<StatComparisonMode, "off">; timeZone: string };
}

/**
 * The ad-hoc comparison `GET …/compare` answers: one event's metric over a range against the
 * baseline windows its comparison mode shifts out, with the same rules a pinned stat follows.
 */
function compareAsk(q: URLSearchParams, now: number): CompareAsk {
  const name = nameParam(q, true)!;
  const where = whereParam(q);
  const rawMetric = q.get("metric") ?? "total";
  if (!(STAT_METRICS as readonly string[]).includes(rawMetric)) throw bad(`metric must be one of ${STAT_METRICS.join(", ")}`);
  const metric = rawMetric as StatMetric;
  const rawStatus = q.get("status") ?? "all";
  if (!["all", "ok", "fail"].includes(rawStatus)) throw bad('status must be "all", "ok" or "fail"');
  const status = rawStatus as StatStatus;
  const problem = statStatusProblem(metric, status);
  if (problem) throw bad(problem);
  const rawDirection = q.get("direction") ?? defaultStatDirection(metric, status);
  if (!(STAT_DIRECTIONS as readonly string[]).includes(rawDirection)) throw bad(`direction must be one of ${STAT_DIRECTIONS.join(", ")}`);
  const comparison = comparisonParam(q);
  if (!comparison) throw bad("compare must be one of previous, yesterday, lastWeek, weekAverage");
  const { from, to } = range(q, now, 1 * DAY);
  return { name, where, status, metric, direction: rawDirection as StatDirection, from, to, comparison: comparison as CompareAsk["comparison"] };
}

/** The comparison as the API returns it: both windows' values, the deltas against the baseline, and what to watch out for. */
function compareJson(ask: CompareAsk, reads: MetricComparisonRead[], extra: Record<string, unknown> = {}) {
  const query = { name: ask.name, where: ask.where, status: ask.status, metric: ask.metric };
  const merged = aggregateMetricComparison(query, ask.comparison.mode, ask.direction, reads);
  return {
    name: ask.name,
    metric: ask.metric,
    status: ask.status,
    where: whereJson(ask.where),
    direction: ask.direction,
    from: iso(ask.from),
    to: iso(ask.to),
    mode: ask.comparison.mode,
    timeZone: ask.comparison.timeZone,
    ...extra,
    current: merged.current,
    windows: merged.windows.map((w) => ({ from: iso(w.from), to: iso(w.to), value: w.value, complete: w.complete })),
    comparison: merged.comparison,
    caveats: comparisonCaveats({ usesRaw: ask.where.length > 0, current: merged.current, windows: merged.windows, comparison: merged.comparison }),
  };
}

/** `tz=+08:00`, `tz=-05:00`, `tz=+05:30` or `tz=Z`. A multiple of 5 minutes, because counts are stored per 5 minutes. */
function tzParam(q: URLSearchParams): number {
  const raw = q.get("tz");
  if (!raw || raw === "Z" || raw === "UTC") return 0;
  // An unencoded "+" arrives as a space.
  const m = /^([+\- ])(\d{2}):?(\d{2})$/.exec(raw);
  const minutes = m ? Number(m[2]) * 60 + Number(m[3]) : NaN;
  if (!m || Number(m[3]) >= 60 || minutes > 14 * 60 || minutes % 5 !== 0) {
    throw bad("tz must be a UTC offset such as +08:00, -05:00 or +05:30");
  }
  return (m[1] === "-" ? -1 : 1) * minutes;
}

/**
 * Series parameters. The API defaults to hourly points over a day (30 days for `1d`); charts
 * default to the last 24 hours and pick the interval from the range.
 */
function seriesParams(q: URLSearchParams, now: number, chart: boolean) {
  let interval: Interval | null = null;
  if (q.has("interval")) {
    interval = parseInterval(q.get("interval")!);
    if (!interval) throw bad(`interval must be one of ${Object.keys(INTERVALS).join(", ")}`);
  }
  const { from, to } = range(q, now, !chart && interval === "1d" ? 30 * DAY : DAY);
  interval ??= chart ? autoInterval(to - from) : "1h";
  if ((to - from) / INTERVALS[interval] > MAX_POINTS) {
    throw bad(`At most ${MAX_POINTS} points; narrow the range or use a larger interval`);
  }
  return { name: nameParam(q, false), from, to, interval, offsetMinutes: tzParam(q), include: includeParam(q) };
}

/** `include=submissionCount,valueMin,valueMax,valueAvg`: optional series metrics to add to points and summary. */
function includeParam(q: URLSearchParams): SeriesInclude[] {
  if (!q.has("include")) return [];
  const raw = q.getAll("include").join(",");
  const out: SeriesInclude[] = [];
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!(SERIES_INCLUDES as readonly string[]).includes(token)) {
      throw bad(
        token
          ? `Unknown include "${token}"; use ${SERIES_INCLUDES.join(", ")}`
          : `include must be a comma-separated list of ${SERIES_INCLUDES.join(", ")}`,
      );
    }
    if (!out.includes(token as SeriesInclude)) out.push(token as SeriesInclude);
  }
  return out;
}

async function markBody(req: Request, now: number) {
  const parsed = parseMark(await readJson(req), now);
  if (typeof parsed === "string") throw new HttpError(400, "invalid_mark", parsed);
  return parsed;
}

async function statBody(req: Request, partial: boolean) {
  const parsed = parseStat(await readJson(req), partial);
  if (typeof parsed === "string") throw new HttpError(400, "invalid_stat", parsed);
  return parsed;
}

async function chartBody(req: Request) {
  const parsed = parseChart(await readJson(req));
  if (typeof parsed === "string") throw new HttpError(400, "invalid_chart", parsed);
  return parsed;
}

/** Marks to list: `from`/`to` or `range` (default the last 90 days), `name`, `limit` (default 200). */
function markQuery(q: URLSearchParams, now: number) {
  const { from, to } = range(q, now, 90 * DAY);
  return { from, to, name: nameParam(q, false), limit: intParam(q, "limit", 200, 1, 1000) };
}

/** An import's body: JSON in the same shapes and size limit as `/v1/events`. */
async function readImportBody(req: Request, rejected?: (code: string) => Promise<void>): Promise<unknown> {
  const tooLarge = async (): Promise<never> => {
    if (rejected) await rejected("body_too_large");
    throw new HttpError(413, "too_large", `The body is larger than ${LIMITS.maxBodyBytes} bytes`);
  };
  if (Number(req.headers.get("content-length") ?? "0") > LIMITS.maxBodyBytes) await tooLarge();
  const text = await req.text();
  if (new TextEncoder().encode(text).length > LIMITS.maxBodyBytes) await tooLarge();
  try {
    return JSON.parse(text);
  } catch {
    if (rejected) await rejected("invalid_json");
    throw new HttpError(400, "invalid_json", "The body is not valid JSON");
  }
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, "invalid_json", "The body must be a JSON object");
}

/** Sites allowed to embed charts, e.g. `https://example.com` or `https://*.example.com`. */
function embedOrigins(raw: unknown): string[] | null {
  const parsed = parseOrigins(raw);
  if ("error" in parsed) throw bad(parsed.error);
  return parsed.origins;
}

const EMBED_THEMES = ["auto", "light", "dark"] as const;

function embedHeaders(origins: string[] | null): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${origins ? origins.join(" ") : "*"}`,
    // The key is in the URL; keep it out of Referer headers.
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "cache-control": "private, max-age=30",
  };
}

/**
 * `GET /embed/:bucket?key=…&name=…`, or `GET /embed/p/:project?key=…` for a project's
 * buckets added up: a chart page made to sit in an iframe. The key is a read-only `ocg_` key that
 * reaches the bucket or every bucket of the project; older `ocr_` and `ocp_` keys still work.
 */
async function embed(req: Request, env: Env, url: URL, target: { bucket: string } | { project: string }): Promise<Response> {
  const q = url.searchParams;
  const themeRaw = q.get("theme") ?? "auto";
  const theme = (EMBED_THEMES as readonly string[]).includes(themeRaw) ? (themeRaw as EmbedOptions["theme"]) : "auto";
  const fail = (status: number, message: string) =>
    new Response(renderEmbedError(message, theme), { status, headers: embedHeaders(null) });

  if (req.method !== "GET" && req.method !== "HEAD") return fail(405, "Use GET");
  const key = q.get("key") ?? "";
  let origins: string[] | null;
  let load: (params: ReturnType<typeof seriesParams>) => Promise<SeriesResult | null>;
  if (isAllKey(key)) {
    // One key for everything: it embeds whatever it reaches, a project only when it reaches every bucket in it.
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    const use = await registry.useAllKey(await sha256Hex(key));
    if (!use) return fail(401, "This chart's key was revoked or does not exist.");
    if (use.key.access !== "read") return fail(403, "Embeds take a read-only key; this key can also change settings.");
    // A key with an owner reaches only that owner's buckets.
    const keyOwner = tenancyOwner(tenancyForStoredOwner(use.owner));
    const owned = keyOwner !== null ? new Set((await registry.list(keyOwner)).map((b) => b.name)) : null;
    const reaches = (b: string) => (use.reach === null || use.reach.includes(b)) && (owned === null || owned.has(b));
    origins = use.key.origins;
    if ("bucket" in target) {
      if (!reaches(target.bucket)) return fail(403, "This key does not reach this bucket.");
      const stub = env.BUCKET.get(env.BUCKET.idFromName(target.bucket));
      load = (params) => stub.series(params);
    } else {
      const p = await registry.getProject(target.project);
      if (!p) return fail(404, "This project does not exist.");
      if (!p.buckets.every(reaches)) return fail(403, "This key does not reach every bucket of this project.");
      load = async (params) => (await projectSeries(p.buckets.map((b) => env.BUCKET.get(env.BUCKET.idFromName(b))), params, p.buckets)).series;
    }
  } else if ("bucket" in target) {
    const parsed = parseApiKey(key);
    if (!parsed || parsed.bucket !== target.bucket) return fail(401, "This chart needs a valid API key for its bucket.");
    const stub = env.BUCKET.get(env.BUCKET.idFromName(target.bucket));
    const apiKey = await stub.useApiKey(await sha256Hex(key));
    if (!apiKey) return fail(401, "This chart's API key was revoked or does not exist.");
    if (apiKey.access !== "read") return fail(403, "Embeds take a read-only key; this key can also manage the bucket.");
    origins = apiKey.origins;
    load = (params) => stub.series(params);
  } else {
    const parsed = parseProjectKey(key);
    if (!parsed || parsed.project !== target.project) return fail(401, "This chart needs a valid key for its project.");
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    const use = await registry.useProjectKey(target.project, await sha256Hex(key));
    if (!use) return fail(401, "This chart's project key was revoked or does not exist.");
    if (use.key.access !== "read") return fail(403, "Embeds take a read-only key; this key can also manage the project.");
    origins = use.key.origins;
    load = async (params) =>
      (await projectSeries(use.buckets.map((b) => env.BUCKET.get(env.BUCKET.idFromName(b))), params, use.buckets)).series;
  }

  let opts: Omit<EmbedOptions, "series">;
  let params: ReturnType<typeof seriesParams>;
  try {
    params = seriesParams(q, Date.now(), true);
    const metric = q.get("metric") as Metric | null;
    if (metric !== null && !METRICS.includes(metric)) throw bad(`metric must be one of ${METRICS.join(", ")}`);
    if ((metric === "submissionCount" || (metric === null && params.name === null)) && !params.include.includes("submissionCount")) {
      params.include.push("submissionCount");
    }
    const type = q.get("type") ?? "line";
    if (type !== "line" && type !== "bar") throw bad("type must be line or bar");
    if (!(EMBED_THEMES as readonly string[]).includes(themeRaw)) throw bad("theme must be auto, light or dark");
    const title = q.get("title");
    if (title !== null && title.length > 100) throw bad("title must be at most 100 characters");
    const color = q.get("color");
    if (color !== null && !/^[0-9a-fA-F]{6}$/.test(color)) throw bad("color must be 6 hex digits, without #");
    const refresh = intParam(q, "refresh", 0, 0, 86_400);
    if (refresh > 0 && refresh < 30) throw bad("refresh must be 0 or at least 30 seconds");
    opts = {
      name: params.name,
      metric,
      type,
      theme,
      transparent: q.get("transparent") === "1" || q.get("transparent") === "true",
      title: title || null,
      color,
      refresh,
      showSummary: q.get("summary") !== "0",
      offsetMinutes: params.offsetMinutes,
      rangeLabel: q.has("from") || q.has("to") ? "custom range" : `last ${q.get("range") ?? "24h"}`,
    };
  } catch (err) {
    if (err instanceof HttpError) return fail(400, err.message);
    throw err;
  }

  const series = await load(params);
  if (!series) return fail(404, "This bucket does not exist.");
  return new Response(renderEmbed({ ...opts, series }), { headers: embedHeaders(origins) });
}
