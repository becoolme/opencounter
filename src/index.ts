import { Bucket } from "./bucket";
import type { Env } from "./env";
import { renderDashboard, type PublicView } from "./dashboard";
import { renderDocs } from "./docs";
import { renderLanding } from "./landing";
import { MCP_PARSE_ERROR, handleMcp, type McpRead, type McpScope } from "./mcp";
import { NUMBER_FLOW_JS } from "./vendor/number-flow";
import { FAVICON_ICO_BASE64, FAVICON_SVG } from "./favicon";
import { METRICS, autoInterval, parseRange, renderEmbed, renderEmbedError, type EmbedOptions, type Metric } from "./embed";
import {
  generateApiKey,
  generateIngestKey,
  generateProjectKey,
  parseApiKey,
  parseIngestKey,
  parseProjectKey,
  randomHex,
  safeEqual,
  sha256Hex,
} from "./keys";
import { ArchiveTooLarge, archiveBreakdown, archivedNdjson, listArchive } from "./archive";
import { mergeBreakdown, mergeNames, mergePropKeys, mergeSeries } from "./merge";
import { signTicket, verifyTicket } from "./live";
import { MAX_MARKS, parseMark, type Mark } from "./marks";
import { MAX_STATS, parseStat, type StatInput } from "./stats";
import {
  authorizationServerMetadata,
  exchangeToken,
  issueCode,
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
import { Registry } from "./registry";
import { parseRetention, type Retention } from "./retention";
import { DAY, INTERVALS, parseInterval, type Interval, type PropFilter, type SeriesResult } from "./store";
import { BUCKET_RE, LIMITS, NAME_RE, PROP_KEY_RE, parseBatch } from "./validate";

export { Bucket, Registry };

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

/** What an API key may call; everything else needs the admin token. */
const API_KEY_ACTIONS = new Set(["GET /names", "GET /series", "GET /breakdown", "GET /props", "GET /marks", "GET /stats"]);

/**
 * What anyone can read from a public project: counts, failure reasons and marks. Property values
 * can carry more than the owner meant to show, so property breakdowns still need a key.
 */
function publicRead(action: string, q: URLSearchParams): boolean {
  if (action === "GET /breakdown") return (q.get("by") ?? "reason") === "reason";
  return action === "GET /names" || action === "GET /series" || action === "GET /marks";
}

const MAX_POINTS = 2000;
const MAX_API_KEYS = 100;
const MAX_PROJECT_BUCKETS = 20;
const ORIGIN_RE = /^https?:\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/;

export default {
  fetch: handleRequest,
} satisfies ExportedHandler<Env>;

async function handleRequest(request: Request, env: Env): Promise<Response> {
  try {
    return await route(request, env);
  } catch (err) {
    if (err instanceof HttpError) return error(err.status, err.code, err.message);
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

// Page-view analytics on the public pages (landing and docs).
const ANALYTICS_CSP = "script-src https://click.pageview.click; connect-src https://click.pageview.click";

function bearer(req: Request): string {
  const auth = req.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
}

function error(status: number, code: string, message: string, extra: object = {}, headers?: Record<string, string>) {
  return json(status, { error: { code, message, ...extra } }, headers);
}

async function route(req: Request, env: Env): Promise<Response> {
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
    const res = await oauth(req, env, url, path);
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

  if (path === "/dashboard" && (req.method === "GET" || req.method === "HEAD")) return dashboardPage(url, null);

  // A public project's dashboard, read-only and open to anyone.
  const shared = /^\/p\/([^/]+)$/.exec(path);
  if (shared && (req.method === "GET" || req.method === "HEAD")) {
    const name = shared[1]!;
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    const p = BUCKET_RE.test(name) ? await registry.getProject(name) : null;
    return dashboardPage(url, p?.public ? { project: p.name, buckets: p.buckets } : { missing: true });
  }


  if (path === "/v1/events") {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: INGEST_CORS });
    if (req.method !== "POST") return error(405, "method_not_allowed", "Use POST", {}, INGEST_CORS);
    return ingest(req, env, url);
  }

  if (path === "/v1/live/tickets") {
    if (req.method !== "POST") return error(405, "method_not_allowed", "Use POST");
    const denied = await checkAdmin(bearer(req), env);
    if (denied) return denied;
    const body = await readJson(req);
    const raw = body.buckets;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PROJECT_BUCKETS) {
      throw bad(`buckets must be a list of 1 to ${MAX_PROJECT_BUCKETS} bucket names`);
    }
    for (const b of raw) {
      if (typeof b !== "string" || !BUCKET_RE.test(b)) throw bad(`${JSON.stringify(b)} is not a bucket name`);
    }
    const t = await signTicket(env.ADMIN_TOKEN!, [...new Set(raw as string[])], Date.now());
    return json(201, { ticket: t.ticket, expiresAt: iso(t.expiresAt) }, { "cache-control": "no-store" });
  }

  const live = /^\/v1\/buckets\/([^/]+)\/live$/.exec(path);
  if (live) return openLive(req, env, url, live[1]!);

  const projectEmbed = /^\/embed\/p\/([^/]+)$/.exec(path);
  if (projectEmbed) return embed(req, env, url, { project: projectEmbed[1]! });
  const embedMatch = /^\/embed\/([^/]+)$/.exec(path);
  if (embedMatch) return embed(req, env, url, { bucket: embedMatch[1]! });

  if (path === "/v1/projects" || path.startsWith("/v1/projects/")) return projects(req, env, url, path);

  if (path === "/v1/settings/retention") {
    const denied = await checkAdmin(bearer(req), env);
    if (denied) return denied;
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    if (req.method === "GET") return json(200, await registry.getGlobalRetention());
    if (req.method !== "PUT") return error(405, "method_not_allowed", "Use GET or PUT");
    const { push, ...saved } = await registry.setGlobalRetention(await retentionBody(req));
    await pushRetention(env, push);
    return json(200, saved);
  }

  if (path !== "/v1/buckets" && !path.startsWith("/v1/buckets/")) return error(404, "not_found", "No such route");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: READ_CORS });

  const parts = path.split("/").slice(3);
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
  const bucket = parts[0];
  const token = bearer(req);
  const apiKey = token ? parseApiKey(token) : null;
  const ingestKey = token ? parseIngestKey(token) : null;

  if (ingestKey) {
    // A bucket's ingest key may also add marks to it, so a deploy script needs only that key.
    if (req.method !== "POST" || parts.length !== 2 || parts[1] !== "marks") {
      return error(403, "forbidden", "Ingest keys can send events and add marks only");
    }
    if (ingestKey.bucket !== bucket) return error(401, "unauthorized", "Unknown ingest key");
    const stub = env.BUCKET.get(env.BUCKET.idFromName(bucket));
    if (!(await stub.isIngestKey(await sha256Hex(token)))) return error(401, "unauthorized", "Unknown ingest key");
    return bucketAction(req, stub, registry, bucket, "POST /marks", url, env.ARCHIVE);
  }
  if (!apiKey) {
    const denied = await checkAdmin(token, env);
    if (denied) return denied;
  }
  if (bucket === undefined) {
    if (apiKey) return error(403, "forbidden", "API keys can only read their own bucket");
    if (req.method !== "GET") return error(405, "method_not_allowed", "Use GET");
    return json(200, { buckets: await registry.list() });
  }
  if (!BUCKET_RE.test(bucket)) {
    return error(400, "invalid_bucket", "Bucket names are 1-63 lowercase letters, digits or dashes");
  }
  const stub = env.BUCKET.get(env.BUCKET.idFromName(bucket));
  const action = `${req.method} /${parts.slice(1).join("/")}`;

  if (apiKey) {
    if (apiKey.bucket !== bucket || !(await stub.useApiKey(await sha256Hex(token)))) {
      return error(401, "unauthorized", "Unknown API key", {}, READ_CORS);
    }
    if (!API_KEY_ACTIONS.has(action)) {
      return error(403, "forbidden", "API keys can read names, series, breakdowns, properties, marks and stats only", {}, READ_CORS);
    }
    const res = await bucketAction(req, stub, registry, bucket, action, url, env.ARCHIVE);
    for (const [k, v] of Object.entries(READ_CORS)) res.headers.set(k, v);
    return res;
  }
  return bucketAction(req, stub, registry, bucket, action, url, env.ARCHIVE);
}

/**
 * `POST /mcp` with a read-only key. Each tool call goes through the key's own read endpoints,
 * so it gets exactly the access, checks and errors those endpoints have.
 */
async function mcp(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: MCP_CORS });
  const auth = await mcpScope(bearer(req), env);
  if (!auth) {
    // Points OAuth clients at the discovery document; key holders keep sending their key.
    return error(401, "unauthorized", "Sign in with OAuth, or send a read-only key (ocr_… or ocp_…) as a Bearer token", {}, {
      ...MCP_CORS,
      "www-authenticate": `Bearer realm="opencounter", resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp", scope="read"`,
    });
  }
  if (req.method !== "POST") {
    return error(405, "method_not_allowed", "Use POST; this server does not stream", {}, { ...MCP_CORS, allow: "POST" });
  }
  const { scope, token } = auth;
  let body: unknown;
  try {
    body = JSON.parse(await req.text());
  } catch {
    return json(400, MCP_PARSE_ERROR, MCP_CORS);
  }
  const base = `${url.origin}/v1/${scope.kind === "bucket" ? "buckets" : "projects"}/${scope.name}/`;
  const read: McpRead = async (endpoint, params) => {
    const res = await handleRequest(
      new Request(`${base}${endpoint}?${new URLSearchParams(params)}`, { headers: { authorization: `Bearer ${token}` } }),
      env,
    );
    return { status: res.status, body: await res.json() };
  };
  const answer = await handleMcp(body, scope, read);
  if (answer === null) return new Response(null, { status: 202, headers: MCP_CORS });
  return json(200, answer, { ...MCP_CORS, "cache-control": "no-store" });
}

/**
 * The bucket or project a bearer token may read, and the token to read it with: a read-only key reads
 * with itself; an OAuth access token reads with the admin token, limited to its grant's base path.
 */
async function mcpScope(token: string, env: Env): Promise<{ scope: McpScope; token: string } | null> {
  if (!token) return null;
  if (token.startsWith("oca_")) {
    if (!env.ADMIN_TOKEN) return null;
    const grant = await verifyAccessToken(await oauthSecret(env.ADMIN_TOKEN), token, Date.now());
    if (!grant || !(await grantAlive(grant, env))) return null;
    return { scope: { kind: grant.kind, name: grant.name }, token: env.ADMIN_TOKEN };
  }
  const hash = await sha256Hex(token);
  const apiKey = parseApiKey(token);
  if (apiKey) {
    const stub = env.BUCKET.get(env.BUCKET.idFromName(apiKey.bucket));
    return (await stub.useApiKey(hash)) ? { scope: { kind: "bucket", name: apiKey.bucket }, token } : null;
  }
  const projectKey = parseProjectKey(token);
  if (projectKey) {
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    return (await registry.useProjectKey(projectKey.project, hash)) ? { scope: { kind: "project", name: projectKey.project }, token } : null;
  }
  return null;
}

/** A grant made with a read-only key lasts as long as the key; one made with the admin token, as long as its target. */
async function grantAlive(grant: Grant, env: Env): Promise<boolean> {
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
  if (grant.kind === "bucket") {
    const stub = env.BUCKET.get(env.BUCKET.idFromName(grant.name));
    return grant.h ? Boolean(await stub.useApiKey(grant.h)) : (await stub.info()) !== null;
  }
  return grant.h ? Boolean(await registry.useProjectKey(grant.name, grant.h)) : (await registry.getProject(grant.name)) !== null;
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
async function oauth(req: Request, env: Env, url: URL, path: string): Promise<Response | null> {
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
      alive: (grant) => grantAlive(grant, env),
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
  if (get) return page(consent({ req: ar }));
  if (params.get("decision") !== "allow") {
    return Response.redirect(redirectWith(ar.redirectUri, { error: "access_denied", error_description: "The request was cancelled", state: ar.state }), 302);
  }
  const credential = (params.get("credential") ?? "").trim();
  const approve = async (grant: Grant) =>
    Response.redirect(redirectWith(ar.redirectUri, { code: await issueCode(secret, ar, grant, now), state: ar.state, iss: o }), 302);
  const retry = (message: string) => page(consent({ req: ar, error: message }), 401);
  if (credential && safeEqual(await sha256Hex(credential), await sha256Hex(env.ADMIN_TOKEN))) {
    return adminConsent(ar, params, env, registry, approve, (html) => page(html), consent);
  }
  const hash = await sha256Hex(credential);
  const apiKey = parseApiKey(credential);
  if (apiKey) {
    const ok = await env.BUCKET.get(env.BUCKET.idFromName(apiKey.bucket)).useApiKey(hash);
    return ok ? approve({ kind: "bucket", name: apiKey.bucket, h: hash }) : retry("That key is not valid.");
  }
  const projectKey = parseProjectKey(credential);
  if (projectKey) {
    const ok = await registry.useProjectKey(projectKey.project, hash);
    return ok ? approve({ kind: "project", name: projectKey.project, h: hash }) : retry("That key is not valid.");
  }
  if (parseIngestKey(credential)) return retry("That is an ingest key, which can only send events. Use a read-only key (ocr_…) instead.");
  return retry("Paste a read-only key (ocr_… or ocp_…) or the admin token.");
}

/** With the admin token, the person picks the bucket or project to grant. */
async function adminConsent(
  ar: AuthorizeRequest,
  params: URLSearchParams,
  env: Env,
  registry: RegistryStub,
  approve: (grant: Grant) => Promise<Response>,
  page: (html: string) => Response,
  consent: (v: Omit<ConsentView, "nonce">) => string,
): Promise<Response> {
  const [buckets, projects] = await Promise.all([registry.list(), registry.listProjects()]);
  const target = params.get("target");
  const m = target ? /^(bucket|project):(.+)$/.exec(target) : null;
  if (m) {
    const kind = m[1] as "bucket" | "project";
    const exists = kind === "bucket" ? buckets.some((b) => b.name === m[2]) : projects.some((p) => p.name === m[2]);
    if (exists) return approve({ kind, name: m[2]! });
  }
  return page(
    consent({
      req: ar,
      error: target ? "Choose a bucket or project from the list." : undefined,
      pick: { adminToken: env.ADMIN_TOKEN!, buckets: buckets.map((b) => b.name), projects: projects.map((p) => ({ name: p.name, buckets: p.buckets })) },
    }),
  );
}

/** A retention settings body: tiers to set, `null` for forever; tiers left out inherit. */
async function retentionBody(req: Request) {
  const parsed = parseRetention(await readJson(req));
  if (typeof parsed === "string") throw new HttpError(400, "invalid_retention", parsed);
  return parsed;
}

/** Tells each bucket what it keeps now. */
async function pushRetention(env: Env, push: Record<string, Retention>): Promise<void> {
  await Promise.all(Object.entries(push).map(([b, r]) => env.BUCKET.get(env.BUCKET.idFromName(b)).setRetention(r)));
}

type BucketStub = DurableObjectStub<Bucket>;
type RegistryStub = DurableObjectStub<Registry>;

async function bucketAction(
  req: Request,
  stub: BucketStub,
  registry: RegistryStub,
  bucket: string,
  action: string,
  url: URL,
  archive: R2Bucket | undefined,
): Promise<Response> {
  const q = url.searchParams;
  const now = Date.now();
  const missing = () => error(404, "bucket_not_found", `Bucket "${bucket}" does not exist`);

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
    return updated ? json(200, { bucket, ...updated }) : error(404, "stat_not_found", "No such stat");
  }

  switch (action) {
    case "PUT /": {
      const key = generateIngestKey(bucket);
      if (!(await stub.create(await sha256Hex(key), bucket))) {
        // The bucket keeps its data even if the list lost it; asking again puts it back in the list.
        await registry.add(bucket);
        return error(409, "bucket_exists", `Bucket "${bucket}" already exists`);
      }
      const push = await registry.add(bucket);
      if (push[bucket]) await stub.setRetention(push[bucket]);
      return json(201, { bucket, ingestKey: key });
    }
    case "GET /": {
      const info = await stub.info();
      return info ? json(200, { bucket, ...info }) : missing();
    }
    case "DELETE /": {
      if (!(await stub.destroy())) return missing();
      await registry.remove(bucket);
      return json(200, { deleted: bucket });
    }
    case "GET /retention": {
      const r = await registry.getBucketRetention(bucket);
      return r ? json(200, { bucket, ...r }) : missing();
    }
    case "PUT /retention": {
      const result = await registry.setBucketRetention(bucket, await retentionBody(req));
      if (!result) return missing();
      const { push, ...saved } = result;
      if (push[bucket]) await stub.setRetention(push[bucket]);
      return json(200, { bucket, ...saved });
    }
    case "POST /rotate-key": {
      const key = generateIngestKey(bucket);
      return (await stub.rotateKey(await sha256Hex(key))) ? json(200, { bucket, ingestKey: key }) : missing();
    }
    case "GET /keys": {
      const keys = await stub.listApiKeys();
      return keys ? json(200, { keys }) : missing();
    }
    case "POST /keys": {
      const key = generateApiKey(bucket);
      const created = await stub.createApiKey({ ...(await keyRequest(req, key)), max: MAX_API_KEYS });
      if (!created) {
        if (!(await stub.info())) return missing();
        return error(409, "too_many_keys", `A bucket can have at most ${MAX_API_KEYS} API keys`);
      }
      return json(201, { ...created, key });
    }
    case "GET /names": {
      const { from, to } = range(q, now, 7 * DAY);
      const names = await stub.names({ from, to, limit: intParam(q, "limit", 100, 1, 1000) });
      return names ? json(200, { from: iso(from), to: iso(to), names }) : missing();
    }
    case "GET /series": {
      const series = await stub.series(seriesParams(q, now, false));
      return series ? json(200, series) : missing();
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
        const rows = await stub.reasons({ name, from, to, limit });
        return rows ? json(200, { name, by, from: iso(from), to: iso(to), rows }) : missing();
      }
      const key = by.startsWith("prop:") ? by.slice(5) : "";
      if (!PROP_KEY_RE.test(key)) throw bad('by must be "reason" or "prop:<key>"');
      const where = whereParam(q);
      if (source === "archive") {
        const r2 = needArchive(archive);
        if (!(await stub.info())) return missing();
        const objects = await archiveObjects(r2, bucket, from, to);
        const rows = await archiveBreakdown(r2, objects, { name, key, where, from, to, limit });
        return json(200, { name, by, where: whereJson(where), from: iso(from), to: iso(to), source, objects: objects.length, rows });
      }
      const r = await stub.byProp({ name, key, where, from, to, limit });
      return r ? json(200, { name, by, where: whereJson(where), from: iso(from), to: iso(to), source: "raw", rawFrom: iso(r.rawFrom), uniquesFrom: r.uniquesFrom === null ? null : iso(r.uniquesFrom), rows: r.rows }) : missing();
    }
    case "GET /archive": {
      const r2 = needArchive(archive);
      const { from, to } = range(q, now, 30 * DAY);
      if (!(await stub.info())) return missing();
      return json(200, { bucket, from: iso(from), to: iso(to), objects: await archiveObjects(r2, bucket, from, to) });
    }
    case "GET /archive/events": {
      const r2 = needArchive(archive);
      const { from, to } = range(q, now, 1 * DAY);
      const name = nameParam(q, false);
      const where = whereParam(q);
      if (!(await stub.info())) return missing();
      const objects = await archiveObjects(r2, bucket, from, to);
      return new Response(archivedNdjson(r2, objects, { name, where, from, to }), {
        headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" },
      });
    }
    case "GET /props": {
      const name = nameParam(q, true)!;
      const { from, to } = range(q, now, 7 * DAY);
      const where = whereParam(q);
      const r = await stub.propKeys({ name, where, from, to, limit: intParam(q, "limit", 25, 1, 100) });
      return r ? json(200, { name, where: whereJson(where), from: iso(from), to: iso(to), source: "raw", rawFrom: iso(r.rawFrom), keys: r.keys }) : missing();
    }
    case "POST /marks": {
      const added = await stub.addMark(`mk_${randomHex(8)}`, await markBody(req, now));
      if (added === null) return missing();
      if (added === "full") return error(409, "too_many_marks", `A bucket can have at most ${MAX_MARKS} marks`);
      return json(201, { bucket, ...added });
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
    case "GET /stats": {
      const { from, to } = range(q, now, 1 * DAY);
      const r = await stub.listStats({ from, to });
      if (!r) return missing();
      return json(200, {
        from: iso(from),
        to: iso(to),
        rawFrom: iso(r.rawFrom),
        stats: statRows(r, from),
      });
    }
    case "POST /stats": {
      const added = await stub.addStat(`st_${randomHex(8)}`, (await statBody(req, false)) as StatInput);
      if (added === null) return missing();
      if (added === "full") return error(409, "too_many_stats", `A bucket can have at most ${MAX_STATS} stats`);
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
      return json(200, { stats: r!.stats.map(({ value: _v, ...st }) => st) });
    }
    case "GET /events": {
      const before = q.has("before") ? timeParam(q, "before") : null;
      const events = await stub.recent({ name: nameParam(q, false), before, limit: intParam(q, "limit", 50, 1, 500) });
      return events ? json(200, { events }) : missing();
    }
    default:
      return error(404, "not_found", "No such route");
  }
}

/** The fields of a new read-only key, from a `POST …/keys` body. */
async function keyRequest(req: Request, key: string) {
  const body = await readJson(req);
  const label = body.label ?? null;
  if (label !== null && (typeof label !== "string" || label.length > 100)) throw bad("label must be a string of at most 100 characters");
  return {
    id: `key_${randomHex(8)}`,
    hash: await sha256Hex(key),
    prefix: key.slice(0, key.lastIndexOf("_") + 7),
    label: label as string | null,
    origins: parseOrigins(body.origins),
  };
}

/** `/v1/projects[/:project[/…]]`: admin token, or a project key for the read endpoints. */
async function projects(req: Request, env: Env, url: URL, path: string): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: READ_CORS });
  const parts = path.split("/").slice(3);
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
  const project = parts[0];
  const token = bearer(req);
  const projectKey = token ? parseProjectKey(token) : null;
  const action = `${req.method} /${parts.slice(1).join("/")}`;

  if (!projectKey) {
    // A public project answers the read endpoints without a token.
    if (!token && project !== undefined && BUCKET_RE.test(project) && publicRead(action, url.searchParams)) {
      const p = await registry.getProject(project);
      if (p?.public) {
        const res = await projectRead(env, p.buckets, action, url, project);
        for (const [k, v] of Object.entries(READ_CORS)) res.headers.set(k, v);
        return res;
      }
    }
    const denied = await checkAdmin(token, env);
    if (denied) return denied;
  }
  if (project === undefined) {
    if (projectKey) return error(403, "forbidden", "Project keys can only read their own project");
    if (req.method !== "GET") return error(405, "method_not_allowed", "Use GET");
    return json(200, { projects: await registry.listProjects() });
  }
  if (!BUCKET_RE.test(project)) {
    return error(400, "invalid_project", "Project names are 1-63 lowercase letters, digits or dashes");
  }

  if (projectKey) {
    const use = projectKey.project === project ? await registry.useProjectKey(project, await sha256Hex(token)) : null;
    if (!use) return error(401, "unauthorized", "Unknown project key", {}, READ_CORS);
    if (!API_KEY_ACTIONS.has(action)) {
      return error(403, "forbidden", "Project keys can read names, series, breakdowns, properties, marks and stats only", {}, READ_CORS);
    }
    const res = await projectRead(env, use.buckets, action, url, project);
    for (const [k, v] of Object.entries(READ_CORS)) res.headers.set(k, v);
    return res;
  }
  return projectAction(req, env, registry, project, action, url);
}

async function projectAction(
  req: Request,
  env: Env,
  registry: RegistryStub,
  project: string,
  action: string,
  url: URL,
): Promise<Response> {
  const missing = () => error(404, "project_not_found", `Project "${project}" does not exist`);

  const markMatch = /^DELETE \/marks\/([a-z0-9_]+)$/.exec(action);
  if (markMatch) {
    return (await registry.deleteProjectMark(project, markMatch[1]!))
      ? json(200, { deleted: markMatch[1] })
      : error(404, "mark_not_found", "No such project mark; delete a bucket's mark through its bucket");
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
      const result = await registry.putProject(project, [...new Set(raw as string[])]);
      if ("unknownBuckets" in result) {
        return error(400, "unknown_buckets", "Some buckets do not exist", { buckets: result.unknownBuckets });
      }
      await pushRetention(env, result.push);
      return json(result.created ? 201 : 200, result.project);
    }
    case "GET /": {
      const p = await registry.getProject(project);
      return p ? json(200, p) : missing();
    }
    case "DELETE /": {
      const result = await registry.deleteProject(project);
      if (!result) return missing();
      await pushRetention(env, result.push);
      return json(200, { deleted: project });
    }
    case "PUT /public": {
      const body = await readJson(req);
      if (typeof body.public !== "boolean") throw bad("public must be true or false");
      const p = await registry.setProjectPublic(project, body.public);
      return p ? json(200, p) : missing();
    }
    case "GET /retention": {
      const r = await registry.getProjectRetention(project);
      return r ? json(200, { project, ...r }) : missing();
    }
    case "PUT /retention": {
      const result = await registry.setProjectRetention(project, await retentionBody(req));
      if (!result) return missing();
      const { push, ...saved } = result;
      await pushRetention(env, push);
      return json(200, { project, ...saved });
    }
    case "GET /keys": {
      const keys = await registry.listProjectKeys(project);
      return keys ? json(200, { keys }) : missing();
    }
    case "POST /keys": {
      const key = generateProjectKey(project);
      const created = await registry.createProjectKey({ project, ...(await keyRequest(req, key)), max: MAX_API_KEYS });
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
      return json(201, { project, bucket: null, ...added });
    }
    case "GET /names":
    case "GET /series":
    case "GET /breakdown":
    case "GET /props":
    case "GET /marks":
    case "GET /stats": {
      const p = await registry.getProject(project);
      return p ? projectRead(env, p.buckets, action, url, project) : missing();
    }
    default:
      return error(404, "not_found", "No such route");
  }
}

/** Stats as the API gives them. One with property filters counts raw events, which are kept for a while only; `since` says from when. */
function statRows<T extends { where: Record<string, unknown> }>(r: { stats: T[]; rawFrom: number }, from: number) {
  return r.stats.map((st) => ({ ...st, since: Object.keys(st.where).length && r.rawFrom > from ? iso(r.rawFrom) : null }));
}

/** Asks every bucket of a project the same question at once and adds the answers up. */
async function projectRead(env: Env, buckets: string[], action: string, url: URL, project: string): Promise<Response> {
  const q = url.searchParams;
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
      const { results, series } = await projectSeries(stubs, params);
      if (by !== "bucket") return json(200, { ...series, buckets });
      const perBucket = buckets.flatMap((bucket, i) => {
        const r = results[i];
        return r ? [{ bucket, type: r.type, points: r.points, summary: r.summary }] : [];
      });
      return json(200, { ...series, buckets, byBucket: perBucket });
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
      const rows = mergeBreakdown(parts.map((r) => r.rows), limit);
      const since = parts.map((r) => r.uniquesFrom).filter((t): t is number => t !== null);
      const uniquesFrom = since.length ? iso(Math.max(...since)) : null;
      return json(200, { name, by, where: whereJson(where), from: iso(from), to: iso(to), source: "raw", rawFrom: iso(latestRawFrom(parts, from)), uniquesFrom, buckets, rows });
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
      const lists = await Promise.all(stubs.map((s) => s.listStats({ from, to })));
      const stats = lists.flatMap((r, i) => (r ? statRows(r, from).map((st) => ({ bucket: buckets[i]!, ...st })) : []));
      return json(200, { from: iso(from), to: iso(to), buckets, stats });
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
 * One series over several buckets. A bucket whose finer counts are gone answers at a coarser
 * interval; then every bucket is asked again at that interval so the points line up.
 */
async function projectSeries(stubs: BucketStub[], params: ReturnType<typeof seriesParams>) {
  let results = await Promise.all(stubs.map((s) => s.series(params)));
  const coarsest = results.reduce<Interval>(
    (acc, r) => (r && INTERVALS[r.interval] > INTERVALS[acc] ? r.interval : acc),
    params.interval,
  );
  if (coarsest !== params.interval) results = await Promise.all(stubs.map((s) => s.series({ ...params, interval: coarsest })));
  const series = mergeSeries(
    results.filter((r): r is SeriesResult => r !== null),
    { interval: coarsest, from: iso(params.from), to: iso(params.to) },
  );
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
  const buckets = await verifyTicket(env.ADMIN_TOKEN, url.searchParams.get("ticket") ?? "", Date.now());
  if (!buckets) return error(401, "unauthorized", "Missing, wrong or expired ticket");
  if (!buckets.includes(bucket)) return error(403, "forbidden", "This ticket is for other buckets");
  const stub = env.BUCKET.get(env.BUCKET.idFromName(bucket));
  // Pass the upgrade on without the ticket in the URL.
  return stub.fetch(new Request("https://bucket/live", { headers: req.headers }));
}

async function ingest(req: Request, env: Env, url: URL): Promise<Response> {
  const auth = req.headers.get("authorization");
  // `?key=` exists for navigator.sendBeacon, which cannot set headers.
  const key = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : url.searchParams.get("key");
  const parsed = key ? parseIngestKey(key) : null;
  if (!key || !parsed) return error(401, "unauthorized", "Missing or malformed ingest key", {}, INGEST_CORS);

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > LIMITS.maxBodyBytes) return tooLarge();
  const text = await req.text();
  if (new TextEncoder().encode(text).length > LIMITS.maxBodyBytes) return tooLarge();

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return error(400, "invalid_json", "The body is not valid JSON", {}, INGEST_CORS);
  }
  const batch = parseBatch(body, Date.now());
  if (!batch.ok) {
    return error(400, "invalid_events", "Some events are invalid; nothing was stored", { details: batch.errors }, INGEST_CORS);
  }

  const stub = env.BUCKET.get(env.BUCKET.idFromName(parsed.bucket));
  // Browser requests (they carry an Origin) without a distinctId count visitors by IP address and
  // user agent, hashed in the bucket with a salt that changes daily. Server requests do not: their
  // IP address is the server's.
  const ip = req.headers.get("cf-connecting-ip");
  const anon = req.headers.get("origin") && ip ? `${ip}\n${req.headers.get("user-agent") ?? ""}` : null;
  const result = await stub.ingest(await sha256Hex(key), batch.events, anon, parsed.bucket);
  if (result !== "ok") return error(401, "unauthorized", "Unknown ingest key", {}, INGEST_CORS);
  return json(202, { accepted: batch.events.length }, INGEST_CORS);
}

function tooLarge(): Response {
  return error(413, "too_large", `The body is larger than ${LIMITS.maxBodyBytes} bytes`, {}, INGEST_CORS);
}

/** The dashboard: the admin view, or with `pub` a public project's read-only view (404 when it is not public). */
function dashboardPage(url: URL, pub: PublicView | null): Response {
  const nonce = randomHex(16);
  // 'self' covers same-host WebSockets in current browsers; name the ws(s) origin for older ones.
  const ws = (url.protocol === "https:" ? "wss://" : "ws://") + url.host;
  return new Response(renderDashboard(nonce, pub), {
    status: pub && "missing" in pub ? 404 : 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; connect-src 'self' ${ws}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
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

async function archiveObjects(r2: R2Bucket, bucket: string, from: number, to: number) {
  try {
    return await listArchive(r2, bucket, from, to);
  } catch (err) {
    if (err instanceof ArchiveTooLarge) throw bad(`${err.message}; pick a shorter range`);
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
  if (!Number.isFinite(t)) throw bad(`${key} must be milliseconds since the epoch or an ISO 8601 time`);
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

function nameParam(q: URLSearchParams, required: boolean): string | null {
  const name = q.get("name");
  if (!name) {
    if (required) throw bad("name is required");
    return null;
  }
  if (!NAME_RE.test(name)) throw bad("name is not a valid event name");
  return name;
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
  return { name: nameParam(q, false), from, to, interval, offsetMinutes: tzParam(q) };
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

/** Marks to list: `from`/`to` or `range` (default the last 90 days), `name`, `limit` (default 200). */
function markQuery(q: URLSearchParams, now: number) {
  const { from, to } = range(q, now, 90 * DAY);
  return { from, to, name: nameParam(q, false), limit: intParam(q, "limit", 200, 1, 1000) };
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
function parseOrigins(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length > 10) throw bad("origins must be a list of at most 10 origins");
  const origins = raw.map((o) => (typeof o === "string" ? o.trim().toLowerCase().replace(/\/+$/, "") : ""));
  for (const o of origins) {
    if (!ORIGIN_RE.test(o)) throw bad(`"${o}" is not an origin like https://example.com or https://*.example.com`);
  }
  return origins.length ? [...new Set(origins)] : null;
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
 * `GET /embed/:bucket?key=ocr_…&name=…`, or `GET /embed/p/:project?key=ocp_…` for a project's
 * buckets added up: a chart page made to sit in an iframe.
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
  if ("bucket" in target) {
    const parsed = parseApiKey(key);
    if (!parsed || parsed.bucket !== target.bucket) return fail(401, "This chart needs a valid API key for its bucket.");
    const stub = env.BUCKET.get(env.BUCKET.idFromName(target.bucket));
    const apiKey = await stub.useApiKey(await sha256Hex(key));
    if (!apiKey) return fail(401, "This chart's API key was revoked or does not exist.");
    origins = apiKey.origins;
    load = (params) => stub.series(params);
  } else {
    const parsed = parseProjectKey(key);
    if (!parsed || parsed.project !== target.project) return fail(401, "This chart needs a valid key for its project.");
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    const use = await registry.useProjectKey(target.project, await sha256Hex(key));
    if (!use) return fail(401, "This chart's project key was revoked or does not exist.");
    origins = use.key.origins;
    load = async (params) =>
      (await projectSeries(use.buckets.map((b) => env.BUCKET.get(env.BUCKET.idFromName(b))), params)).series;
  }

  let opts: Omit<EmbedOptions, "series">;
  let params: ReturnType<typeof seriesParams>;
  try {
    params = seriesParams(q, Date.now(), true);
    const metric = q.get("metric") as Metric | null;
    if (metric !== null && !METRICS.includes(metric)) throw bad(`metric must be one of ${METRICS.join(", ")}`);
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
