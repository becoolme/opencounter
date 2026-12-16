/**
 * OAuth 2.1 for the MCP server, so an agent can connect by signing in instead of pasting a key.
 *
 * OpenCounter has no user accounts, so this is a small authorization server of its own:
 *
 * - Discovery: `/.well-known/oauth-protected-resource[/mcp]` names this origin as the authorization
 *   server, and `/.well-known/oauth-authorization-server` lists the endpoints below.
 * - `POST /oauth/register` (dynamic client registration). Nothing is stored: the client id is the
 *   signed registration itself, so it carries its redirect URIs.
 * - `GET /oauth/authorize` shows a consent page. The person pastes a key, which grants what that
 *   key reaches with its access, or the admin token, which then asks for a bucket, a project or
 *   everything, and whether to allow managing it. A client that asks for scope `read` alone never
 *   gets more. PKCE with S256 is required.
 * - `POST /oauth/token` trades a code for a one-hour access token and a 30-day refresh token, and
 *   rotates refresh tokens.
 *
 * Every token is signed with a key derived from the admin token, so changing the admin token voids
 * all of them. A grant made with a key also ends when that key is deleted. Codes and
 * refresh tokens work once; the registry remembers which ones were used until they expire.
 */
import { safeEqual, sha256Hex } from "./keys";

export const OAUTH_SCOPE = "read";
export const OAUTH_SCOPES = ["read", "manage"] as const;
export const CODE_TTL_MS = 5 * 60_000;
export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
const MAX_REDIRECT_URIS = 10;

/**
 * What a token reaches: a bucket, a project, (`all`, name `*`) everything, or (`multi`) the projects
 * and buckets picked on the consent page; a picked project covers buckets added to it later.
 * Specific resources carry the generation of the incarnation consent named, so one deleted and
 * made again under the same name is not covered. `h` is the hash of the key it was granted with,
 * if any; `a: "manage"` lets it change things too, and tokens without it read. `o` is the owner
 * it was granted by when that is not the admin token.
 */
export interface GrantResource {
  n: string;
  g: number;
}

export interface Grant {
  kind: "bucket" | "project" | "all" | "multi";
  name: string;
  g?: number;
  h?: string;
  a?: "manage";
  pj?: GrantResource[];
  bk?: GrantResource[];
  o?: string;
}

interface ClientBody {
  n: string | null;
  r: string[];
}

interface CodeBody extends Grant {
  /** Hash of the client id the code was issued to. */
  c: string;
  r: string;
  p: string;
  e: number;
  j: string;
}

interface TokenBody extends Grant {
  c: string;
  e: number;
  j?: string;
}

const PREFIX = { client: "occ_", code: "ocz_", access: "oca_", refresh: "ocf_" } as const;
type Kind = keyof typeof PREFIX;

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  let out = "";
  for (const b of sig) out += b.toString(16).padStart(2, "0");
  return out;
}

export function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(s: string): string {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

async function seal(secret: string, kind: Kind, body: object): Promise<string> {
  const payload = base64url(new TextEncoder().encode(JSON.stringify(body)));
  return `${PREFIX[kind]}${payload}.${await hmacHex(secret, `oauth-${kind}:${payload}`)}`;
}

async function open<T>(secret: string, kind: Kind, token: string): Promise<T | null> {
  if (!token.startsWith(PREFIX[kind]) || token.length > 8192) return null;
  const m = /^([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/.exec(token.slice(PREFIX[kind].length));
  if (!m) return null;
  if (!safeEqual(await hmacHex(secret, `oauth-${kind}:${m[1]}`), m[2]!)) return null;
  try {
    const body = JSON.parse(fromBase64url(m[1]!));
    return body && typeof body === "object" ? (body as T) : null;
  } catch {
    return null;
  }
}

const generation = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0 && Number.isSafeInteger(v);
const resource = (v: unknown): v is GrantResource =>
  !!v && typeof v === "object" && typeof (v as GrantResource).n === "string" && generation((v as GrantResource).g);
const resources = (v: unknown): v is GrantResource[] => Array.isArray(v) && v.every(resource);

function grantOf(b: Partial<Grant>): Grant | null {
  if ((b.kind !== "bucket" && b.kind !== "project" && b.kind !== "all" && b.kind !== "multi") || typeof b.name !== "string") return null;
  if (b.h !== undefined && typeof b.h !== "string") return null;
  // Tokens written before generations carry no verifiable identity for specific resources, so they fail closed.
  if ((b.kind === "bucket" || b.kind === "project") && !generation(b.g)) return null;
  if (b.kind === "multi" && (!resources(b.pj) || !resources(b.bk) || (!b.pj.length && !b.bk.length))) return null;
  if (b.o !== undefined && typeof b.o !== "string") return null;
  return {
    kind: b.kind,
    name: b.name,
    ...(generation(b.g) ? { g: b.g } : {}),
    ...(b.h ? { h: b.h } : {}),
    ...(b.a === "manage" ? { a: "manage" as const } : {}),
    ...(b.kind === "multi" ? { pj: b.pj, bk: b.bk } : {}),
    ...(b.o ? { o: b.o } : {}),
  };
}

const grantScope = (g: Grant) => (g.a === "manage" ? "read manage" : "read");

const clientHash = async (clientId: string) => (await sha256Hex(clientId)).slice(0, 32);
const jti = () => base64url(crypto.getRandomValues(new Uint8Array(12)));

// ---------- Clients ----------

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const BANNED_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:", "ws:", "wss:"]);

/** https anywhere, http on loopback only, or an app's own scheme (cursor://, vscode://). */
export function validRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > 512) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) && !BANNED_SCHEMES.has(u.protocol);
}

/** RFC 8252: a native app's loopback redirect may use any port, so the port is not compared. */
function sameRedirect(registered: string, given: string): boolean {
  if (registered === given) return true;
  try {
    const a = new URL(registered);
    const b = new URL(given);
    return a.protocol === "http:" && b.protocol === "http:" && LOOPBACK.has(a.hostname) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

export type Registration = { ok: true; body: Record<string, unknown> } | { ok: false; error: string; description: string };

export async function registerClient(secret: string, input: unknown, now: number): Promise<Registration> {
  const bad = (description: string): Registration => ({ ok: false, error: "invalid_client_metadata", description });
  if (!input || typeof input !== "object" || Array.isArray(input)) return bad("Send the client metadata as a JSON object");
  const m = input as Record<string, unknown>;
  const uris = m.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
    return { ok: false, error: "invalid_redirect_uri", description: `redirect_uris needs 1 to ${MAX_REDIRECT_URIS} URIs` };
  }
  if (!uris.every(validRedirectUri)) {
    return { ok: false, error: "invalid_redirect_uri", description: "Redirect URIs must use https, http on localhost, or an app scheme, without a fragment" };
  }
  if (m.token_endpoint_auth_method !== undefined && m.token_endpoint_auth_method !== "none") {
    return bad("Only public clients (token_endpoint_auth_method none) are supported");
  }
  const grantTypes = m.grant_types ?? ["authorization_code", "refresh_token"];
  if (!Array.isArray(grantTypes) || !grantTypes.every((g) => g === "authorization_code" || g === "refresh_token")) {
    return bad("Only the authorization_code and refresh_token grants are supported");
  }
  const name = typeof m.client_name === "string" ? m.client_name.trim().slice(0, 80) || null : null;
  const body: ClientBody = { n: name, r: [...new Set(uris as string[])] };
  const clientId = await seal(secret, "client", body);
  return {
    ok: true,
    body: {
      client_id: clientId,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: name ?? undefined,
      redirect_uris: body.r,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: OAUTH_SCOPES.join(" "),
    },
  };
}

export async function readClient(secret: string, clientId: string): Promise<{ name: string | null; redirectUris: string[] } | null> {
  const b = await open<ClientBody>(secret, "client", clientId);
  if (!b || !Array.isArray(b.r) || !b.r.every((r) => typeof r === "string")) return null;
  return { name: typeof b.n === "string" ? b.n : null, redirectUris: b.r };
}

// ---------- Authorization requests ----------

export interface AuthorizeRequest {
  clientId: string;
  clientName: string | null;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  resource: string | null;
  /** The scope the client asked for, if any. */
  scope: string | null;
}

/** Whether the client allows a grant that can change things: it asked for `manage`, or for no scope. */
export const mayManage = (req: AuthorizeRequest) => !req.scope || req.scope.split(/\s+/).includes("manage");

/**
 * Checks `/oauth/authorize` parameters. `fatal` errors cannot go back to the client (unknown client or
 * redirect URI) and are shown on the page; the others are sent to the redirect URI.
 */
export async function parseAuthorize(
  secret: string,
  p: URLSearchParams,
  resource: string,
): Promise<{ ok: true; req: AuthorizeRequest } | { ok: false; fatal: string } | { ok: false; redirect: string }> {
  const clientId = p.get("client_id") ?? "";
  const client = clientId ? await readClient(secret, clientId) : null;
  if (!client) return { ok: false, fatal: "This app is not registered here. Connect it again from the app." };
  const given = p.get("redirect_uri");
  const redirectUri = given ? client.redirectUris.find((r) => sameRedirect(r, given)) && given : client.redirectUris.length === 1 ? client.redirectUris[0]! : null;
  if (!redirectUri) return { ok: false, fatal: "The app asked to return to an address it did not register." };
  const state = p.get("state");
  const fail = (error: string, description: string) => ({ ok: false as const, redirect: redirectWith(redirectUri, { error, error_description: description, state }) });
  if (p.get("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported");
  const challenge = p.get("code_challenge") ?? "";
  if (p.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
  }
  const scope = p.get("scope");
  if (scope && !scope.split(/\s+/).filter(Boolean).every((s) => (OAUTH_SCOPES as readonly string[]).includes(s))) {
    return fail("invalid_scope", `The scopes are ${OAUTH_SCOPES.join(" and ")}`);
  }
  const res = p.get("resource");
  if (res && !sameResource(res, resource)) return fail("invalid_target", `The resource must be ${resource}`);
  return { ok: true, req: { clientId, clientName: client.name, redirectUri, state, codeChallenge: challenge, resource: res, scope: scope?.trim() || null } };
}

function sameResource(given: string, resource: string): boolean {
  const strip = (s: string) => s.replace(/\/+$/, "");
  return strip(given) === strip(resource) || strip(given) === strip(new URL(resource).origin);
}

export function redirectWith(uri: string, params: Record<string, string | null>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
  return u.href;
}

export async function issueCode(secret: string, req: AuthorizeRequest, grant: Grant, now: number): Promise<string> {
  const body: CodeBody = { ...grant, c: await clientHash(req.clientId), r: req.redirectUri, p: req.codeChallenge, e: now + CODE_TTL_MS, j: jti() };
  return seal(secret, "code", body);
}

// ---------- Tokens ----------

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export type TokenResult = { ok: true; body: TokenResponse } | { ok: false; status: number; error: string; description: string };

/**
 * `claim` marks a code or refresh token id as used and says whether it was unused; `alive` says
 * whether the grant still stands for the resources and key it named.
 */
export interface TokenDeps {
  secret: string;
  resource: string;
  now: number;
  claim(id: string, expiresAt: number): Promise<boolean>;
  alive(grant: Grant): Promise<boolean>;
}

const invalidGrant = (description: string): TokenResult => ({ ok: false, status: 400, error: "invalid_grant", description });

export async function exchangeToken(p: URLSearchParams, d: TokenDeps): Promise<TokenResult> {
  const clientId = p.get("client_id") ?? "";
  if (!clientId || !(await readClient(d.secret, clientId))) {
    return { ok: false, status: 401, error: "invalid_client", description: "Unknown client_id" };
  }
  const res = p.get("resource");
  if (res && !sameResource(res, d.resource)) return { ok: false, status: 400, error: "invalid_target", description: `The resource must be ${d.resource}` };
  const c = await clientHash(clientId);
  const type = p.get("grant_type");
  let grant: Grant | null;
  if (type === "authorization_code") {
    const code = await open<CodeBody>(d.secret, "code", p.get("code") ?? "");
    if (!code || code.c !== c || typeof code.e !== "number" || code.e < d.now) return invalidGrant("The code is invalid or expired");
    if (p.get("redirect_uri") !== code.r) return invalidGrant("redirect_uri does not match the authorization request");
    const verifier = p.get("code_verifier") ?? "";
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return invalidGrant("code_verifier is missing or malformed");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    if (!safeEqual(base64url(digest), code.p)) return invalidGrant("code_verifier does not match the code challenge");
    grant = grantOf(code);
    if (!grant) return invalidGrant("The access that was granted no longer exists");
    if (!(await d.claim(`code:${code.j}`, code.e))) return invalidGrant("The code was already used");
  } else if (type === "refresh_token") {
    const r = await open<TokenBody>(d.secret, "refresh", p.get("refresh_token") ?? "");
    if (!r || r.c !== c || typeof r.e !== "number" || r.e < d.now || typeof r.j !== "string") return invalidGrant("The refresh token is invalid or expired");
    grant = grantOf(r);
    if (!grant) return invalidGrant("The access that was granted no longer exists");
    if (!(await d.claim(`refresh:${r.j}`, r.e))) return invalidGrant("The refresh token was already used");
  } else {
    return { ok: false, status: 400, error: "unsupported_grant_type", description: "Use authorization_code or refresh_token" };
  }
  if (!(await d.alive(grant))) return invalidGrant("The access that was granted no longer exists");
  return { ok: true, body: await issueTokens(d.secret, grant, c, d.now) };
}

async function issueTokens(secret: string, grant: Grant, c: string, now: number): Promise<TokenResponse> {
  return {
    access_token: await seal(secret, "access", { ...grant, c, e: now + ACCESS_TTL_MS } satisfies TokenBody),
    token_type: "Bearer",
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: await seal(secret, "refresh", { ...grant, c, e: now + REFRESH_TTL_MS, j: jti() } satisfies TokenBody),
    scope: grantScope(grant),
  };
}

/** The grant an access token carries, or null when it is not one of ours, forged or expired. */
export async function verifyAccessToken(secret: string, token: string, now: number): Promise<Grant | null> {
  const b = await open<TokenBody>(secret, "access", token);
  if (!b || typeof b.e !== "number" || b.e < now) return null;
  return grantOf(b);
}

/** The key the tokens are signed with; kept apart from the admin token itself and from live tickets. */
export async function oauthSecret(adminToken: string): Promise<string> {
  return sha256Hex(`opencounter-oauth:${adminToken}`);
}

// ---------- Discovery ----------

export function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "OpenCounter",
    resource_documentation: `${origin}/docs#mcp`,
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    scopes_supported: [...OAUTH_SCOPES],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    service_documentation: `${origin}/docs#mcp`,
  };
}

// ---------- Consent page ----------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Where the app sends the person back to, shown so they can tell a real app from a lookalike. */
function destination(uri: string): string {
  const u = new URL(uri);
  return u.protocol === "http:" || u.protocol === "https:" ? u.host : u.protocol.replace(/:$/, "") + " app";
}

export interface ConsentView {
  req: AuthorizeRequest;
  /** Allows the page's one script, which offers the admin token the dashboard saved in this browser. */
  nonce: string;
  error?: string;
  /**
   * Set once the admin token was accepted: what it may grant. The token rides along in a hidden
   * field; it is empty when the person was signed in some other way.
   */
  pick?: { adminToken: string; buckets: string[]; projects: { name: string; buckets: string[] }[] };
  /** Whether the admin may pick managing access: the client did not limit itself to `read`. */
  manage?: boolean;
}

export function renderConsent(v: ConsentView): string {
  const { req } = v;
  const app = esc(req.clientName ?? "An MCP client");
  const hidden = (
    [
      ["client_id", req.clientId],
      ["redirect_uri", req.redirectUri],
      ["state", req.state],
      ["code_challenge", req.codeChallenge],
      ["code_challenge_method", "S256"],
      ["response_type", "code"],
      ["resource", req.resource],
      ["scope", req.scope],
    ] as const
  )
    .filter(([, value]) => value !== null)
    .map(([k, value]) => `<input type="hidden" name="${k}" value="${esc(value!)}">`)
    .join("");
  const pick = v.pick;
  const any = pick ? pick.buckets.length > 0 : false;
  const box = (name: string, value: string, attrs = "") => `<input type="checkbox" name="${name}" value="${esc(value)}"${attrs}>`;
  const inProject = new Set(pick ? pick.projects.flatMap((p) => p.buckets) : []);
  const loose = pick ? pick.buckets.filter((b) => !inProject.has(b)) : [];
  const chip = (b: string, of: string) => `<label class="chip">${box("bucket", b, of ? ` data-of="${esc(of)}"` : "")}<span>${esc(b)}</span></label>`;
  const body = pick
    ? any
      ? `${pick.adminToken ? `<input type="hidden" name="credential" value="${esc(pick.adminToken)}">` : ""}<input type="hidden" name="step" value="pick">
<fieldset class="reach"><legend>What may ${app} use?</legend>
<label class="opt">${box("all", "1", ' id="all"')}<span class="n">All projects</span><span class="k">every project and bucket, now and later</span></label>
<div id="tree">
${pick.projects
  .map(
    (p) => `<div class="proj"><label class="opt">${box("project", p.name, ` data-p="${esc(p.name)}"`)}<span class="n">${esc(p.name)}</span><span class="k">all buckets, now and later</span></label>
<div class="kids">${p.buckets.map((b) => chip(b, p.name)).join("")}</div></div>`,
  )
  .join("\n")}
${loose.length ? `<div class="proj"><p class="k">Buckets in no project</p><div class="kids">${loose.map((b) => chip(b, "")).join("")}</div></div>` : ""}
</div>
</fieldset>
<fieldset class="access"><legend>Access</legend>
<label class="opt"><input type="radio" name="access" value="read" checked><span class="n">Read</span><span class="k">counts, stats and marks</span></label>
${v.manage ? `<label class="opt"><input type="radio" name="access" value="manage"><span class="n">Manage</span><span class="k">also edit stats, marks, buckets, projects and retention</span></label>` : ""}
</fieldset>`
      : `<p class="err">There are no buckets yet. Create one in the dashboard first.</p>`
    : `<div id="saved" class="saved" hidden><p>This browser is signed in to the dashboard.</p>
<button class="primary wide" type="button" id="use-saved">Continue as admin</button>
<p class="or">or paste a key</p></div>
<label for="credential">Key or admin token</label>
<input id="credential" name="credential" type="password" autocomplete="off" spellcheck="false" required autofocus placeholder="ocg_… key or admin token">
<p class="hint">A key grants what it reaches, with its own access; make one in the dashboard under Keys. With the admin token you pick the projects and buckets, and the access, next.</p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Connect ${app} · OpenCounter</title>
<style>
:root{--bg:#FAFAF8;--panel:#fff;--line:#E3E6E4;--ink:#111614;--ink2:#3B4541;--muted:#6E7873;--green:#12A36E;--fail-ink:#B23A28;--sel:#F1F7F4;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#0F1211;--panel:#161A19;--line:#262C2A;--ink:#E6EAE8;--ink2:#C3CAC7;--muted:#8E9894;--green:#2FBF86;--fail-ink:#F28B7A;--sel:#17231E;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:24px 16px}
main{width:100%;max-width:420px;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:28px}
.brand{display:flex;align-items:center;gap:8px;font-weight:600;margin-bottom:20px}.dot{width:10px;height:10px;border-radius:50%;background:var(--green)}
h1{font-size:18px;font-weight:600;margin:0 0 6px}p{margin:0 0 16px;color:var(--ink2)}.meta{font-size:13px;color:var(--muted)}
code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}
label{display:block;font-weight:500;margin-bottom:6px}input[type=password]{width:100%;height:38px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--ink);padding:0 10px;font:13px ui-monospace,SFMono-Regular,Menlo,monospace}
.hint{font-size:12.5px;color:var(--muted);margin:8px 0 0}.err{color:var(--fail-ink);margin:0 0 14px}
fieldset{border:0;margin:0;padding:0;display:grid;gap:6px;max-height:300px;overflow:auto}legend{font-weight:500;margin-bottom:8px;padding:0}
.opt{display:flex;align-items:center;gap:10px;border:1px solid var(--line);border-radius:6px;padding:8px 10px;margin:0;font-weight:400;cursor:pointer}.opt:has(input:checked){background:var(--sel);border-color:var(--green)}
.access{margin-top:14px}.opt .n{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;flex:1 1 auto;min-width:5em;overflow-wrap:anywhere}.opt .k{font-size:12px;color:var(--muted);flex:0 1 auto;text-align:right}
.row{display:flex;gap:8px;justify-content:flex-end;margin-top:22px}button{height:36px;padding:0 16px;border-radius:6px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font:inherit;font-weight:500;cursor:pointer}
button.primary{background:var(--ink);border-color:var(--ink);color:var(--bg)}
ul{margin:0 0 18px;padding-left:18px;color:var(--ink2)}li{margin:2px 0}
.reach{max-height:380px}#tree{display:grid;gap:8px;margin-top:4px}#tree.off{opacity:.45}
.proj .kids{display:flex;flex-wrap:wrap;gap:4px 14px;padding:6px 0 0 30px}.proj>.k{margin:0;font-size:12px;color:var(--muted)}
.chip{display:flex;align-items:center;gap:6px;margin:0;font-weight:400;font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace;cursor:pointer}
.saved p{margin:0 0 10px}button.wide{width:100%}.saved .or{margin:14px 0 10px;font-size:12.5px;color:var(--muted);text-align:center}
</style></head><body><main>
<div class="brand"><span class="dot"></span>OpenCounter</div>
<h1>Connect ${app}</h1>
<p class="meta">It will return to <code>${esc(destination(req.redirectUri))}</code>.</p>
<ul><li>Read event counts, series, breakdowns, stats and marks</li><li>With manage access, also edit stats, marks, buckets, projects and retention</li><li>Never sends events, deletes buckets or projects, or touches keys</li></ul>
${v.error ? `<p class="err" role="alert">${esc(v.error)}</p>` : ""}
<form method="post" action="/oauth/authorize">${hidden}
${body}
<div class="row"><button type="submit" name="decision" value="deny" formnovalidate>Cancel</button>${pick && !any ? "" : `<button class="primary" type="submit" name="decision" value="allow">${pick ? "Allow access" : "Continue"}</button>`}</div>
</form></main>${
    pick
      ? `<script nonce="${esc(v.nonce)}">
// "All projects" covers everything; a project's "all buckets" covers its buckets. Covered boxes are
// ticked and disabled, so they are not sent.
const all = document.getElementById("all"), tree = document.getElementById("tree");
const sync = () => {
  if (!all) return;
  tree.classList.toggle("off", all.checked);
  for (const i of tree.querySelectorAll("input")) i.disabled = all.checked;
  if (all.checked) return;
  for (const p of tree.querySelectorAll("input[data-p]")) for (const b of tree.querySelectorAll("input[data-of]")) {
    if (b.dataset.of !== p.dataset.p) continue;
    b.disabled = p.checked;
    if (p.checked) b.checked = true;
  }
};
if (tree) tree.addEventListener("change", (e) => {
  const t = e.target;
  if (t.dataset.p && !t.checked) for (const b of tree.querySelectorAll("input[data-of]")) if (b.dataset.of === t.dataset.p) b.checked = false;
  sync();
});
if (all) all.addEventListener("change", sync);
</script>`
      : `<script nonce="${esc(v.nonce)}">
// The dashboard keeps the admin token in this origin's storage. Offer it, but only send it on a click:
// this page is opened by another app, so it must never grant access by itself.
try {
  const token = localStorage.getItem("opencounter.adminToken");
  if (token) {
    document.getElementById("saved").hidden = false;
    document.getElementById("credential").required = false;
    document.querySelector('button[value="allow"]').classList.remove("primary");
    document.getElementById("use-saved").addEventListener("click", () => {
      document.getElementById("credential").value = token;
      document.querySelector("form").requestSubmit(document.querySelector('button[value="allow"]'));
    });
  }
} catch {}
</script>`
  }</body></html>`;
}

export function renderOAuthError(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cannot connect · OpenCounter</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:14px/1.5 system-ui,sans-serif;background:#FAFAF8;color:#111614;padding:16px}@media (prefers-color-scheme:dark){body{background:#0F1211;color:#E6EAE8}}main{max-width:420px}h1{font-size:18px}</style>
</head><body><main><h1>Cannot connect</h1><p>${esc(message)}</p></main></body></html>`;
}
