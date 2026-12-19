/**
 * Vibeploy → OpenCounter Marks adapter, as a Cloudflare Worker with no dependencies.
 *
 * Vibeploy POSTs signed deployment events here. A successful deployment becomes a mark in an
 * existing OpenCounter bucket or project, using its normal Marks API. Retries are safe because
 * the mark carries an idempotencyKey derived from the deployment and its target. Pending and
 * failed deployments are acknowledged and ignored. See README.md for setup and the upstream
 * webhook contract.
 */

const SIGNATURE_HEADER = "x-vibeploy-signature-256";
const EVENT_HEADER = "x-vibeploy-event";
const MAX_BODY_BYTES = 64 * 1024;

const TARGET_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const APP_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const DEPLOYMENT_ID_RE = /^[A-Za-z0-9._:-]{1,100}$/;
const ENVIRONMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/;
const COMMIT_SHA_RE = /^[0-9a-fA-F]{7,64}$/;
const URL_RE = /^https?:\/\/[^\s]{1,490}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export interface VibeployEnv {
  /** Shared secret configured on the Vibeploy webhook, used to verify its HMAC signature. */
  VIBEPLOY_WEBHOOK_SECRET?: string;
  /** Base URL of the OpenCounter deployment, such as https://opencounter.app. */
  OPENCOUNTER_ENDPOINT?: string;
  /** Destination key: a bucket ingest key or a project manage key. Never the admin token. */
  OPENCOUNTER_KEY?: string;
  /** JSON object mapping Vibeploy application ids to {"project":"…"} or {"bucket":"…"}. */
  OPENCOUNTER_TARGETS?: string;
}

type Target = { kind: "project" | "bucket"; name: string };

interface Config {
  secret: string;
  endpoint: string;
  key: string;
  targets: Record<string, Target>;
}

interface ParsedMark {
  target: Target;
  title: string;
  note: string;
  at: string;
  url: string;
  idempotencyKey: string;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function error(status: number, code: string, message: string): Response {
  return json(status, { error: { code, message } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseEndpoint(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${path === "/" ? "" : path}`;
  } catch {
    return null;
  }
}

function parseTargets(raw: string | undefined): Record<string, Target> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || Object.keys(parsed).length === 0) return null;
  const targets: Record<string, Target> = Object.create(null);
  for (const [appId, value] of Object.entries(parsed)) {
    if (!APP_ID_RE.test(appId) || !isRecord(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== 1) return null;
    const kind = keys[0];
    if (kind !== "project" && kind !== "bucket") return null;
    const name = value[kind];
    if (typeof name !== "string" || !TARGET_NAME_RE.test(name)) return null;
    targets[appId] = { kind, name };
  }
  return targets;
}

function readConfig(env: VibeployEnv): Config | null {
  if (!env.VIBEPLOY_WEBHOOK_SECRET || !env.OPENCOUNTER_KEY) return null;
  const endpoint = parseEndpoint(env.OPENCOUNTER_ENDPOINT);
  const targets = parseTargets(env.OPENCOUNTER_TARGETS);
  if (!endpoint || !targets) return null;
  return { secret: env.VIBEPLOY_WEBHOOK_SECRET, endpoint, key: env.OPENCOUNTER_KEY, targets };
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function equalHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Verifies `X-Vibeploy-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>`. */
export async function verifyVibeploySignature(secret: string, rawBody: string, header: string | null): Promise<boolean> {
  const match = /^sha256=([0-9a-f]{64})$/i.exec((header ?? "").trim());
  if (!match) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  return equalHex(signature, match[1]!.toLowerCase());
}

function parseUrlField(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !URL_RE.test(value) || CONTROL_RE.test(value)) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
  } catch {
    return null;
  }
  return value;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? Math.round(parsed) : null;
  }
  return null;
}

/**
 * Maps a verified `deployment.succeeded` Vibeploy event to the OpenCounter mark body. Returns a
 * message when a required field is missing or malformed. See README.md for the fields the
 * upstream webhook must include beyond Vibeploy's current payload.
 */
export function mapDeploymentMark(payload: Record<string, unknown>, target: Target): ParsedMark | string {
  const data = payload.data;
  if (!isRecord(data)) return "data must be an object";
  if (typeof data.status !== "string") return "data.status must be a string";
  if (data.status !== "RUNNING" && data.status !== "SUCCESS") return "deployment is not successful";

  const application = payload.application;
  if (!isRecord(application)) return "application must be an object";
  const applicationId = application.id;
  if (typeof applicationId !== "string" || !APP_ID_RE.test(applicationId)) return "application.id is missing or invalid";
  const applicationName = typeof application.name === "string" ? application.name.trim() : "";
  if (!applicationName || applicationName.length > 100 || CONTROL_RE.test(applicationName)) return "application.name is missing or invalid";

  const deploymentId = data.deploymentId;
  if (typeof deploymentId !== "string" || !DEPLOYMENT_ID_RE.test(deploymentId)) return "data.deploymentId is missing or invalid";
  const environment = data.environment;
  if (typeof environment !== "string" || !ENVIRONMENT_RE.test(environment)) return "data.environment is missing or invalid";
  const completedAt = parseTimestamp(data.completedAt);
  if (completedAt === null || completedAt < Date.UTC(2000, 0, 1) || completedAt > Date.now() + 366 * 86_400_000) {
    return "data.completedAt is missing or invalid";
  }
  const commitSha = data.commitSha;
  if (typeof commitSha !== "string" || !COMMIT_SHA_RE.test(commitSha)) return "data.commitSha is missing or invalid";

  const deploymentUrl = parseUrlField(data.deploymentUrl);
  if (deploymentUrl === null) return "data.deploymentUrl must be an http(s) URL";
  const commitUrl = parseUrlField(data.commitUrl);
  if (commitUrl === null) return "data.commitUrl must be an http(s) URL";
  if (!deploymentUrl && !commitUrl) return "data.deploymentUrl or data.commitUrl is required";
  const url = deploymentUrl ?? commitUrl!;

  const shortSha = commitSha.slice(0, 7);
  const title = `Deploy ${applicationName} to ${environment} (${shortSha})`;
  if (title.length > 200) return "the mapped mark title is longer than 200 characters";
  const idempotencyKey = `vibeploy:${target.kind}:${target.name}:${deploymentId}`;
  if (idempotencyKey.length > 200) return "the mapped idempotency key is longer than 200 characters";
  return {
    target,
    title,
    note: `Vibeploy deployment ${deploymentId}`,
    at: new Date(completedAt).toISOString(),
    url,
    idempotencyKey,
  };
}

/**
 * Handles one Vibeploy webhook request. `fetchImpl` is injectable for tests; the Worker uses
 * the platform fetch. Credentials are never logged or echoed.
 */
export async function handleVibeployWebhook(request: Request, env: VibeployEnv, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (request.method !== "POST") return error(405, "method_not_allowed", "Use POST");
  const config = readConfig(env);
  if (!config) return error(503, "not_configured", "The adapter is missing or has invalid configuration");

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return error(413, "too_large", "The webhook body is too large");
  const reader = request.body?.getReader();
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.byteLength > MAX_BODY_BYTES) {
      void reader.cancel().catch(() => {});
      return error(413, "too_large", "The webhook body is too large");
    }
    bytes.set(value, length);
    length += value.byteLength;
  }
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
  } catch {
    return error(400, "invalid_payload", "Invalid UTF-8");
  }

  if (!(await verifyVibeploySignature(config.secret, raw, request.headers.get(SIGNATURE_HEADER)))) {
    return error(401, "unauthorized", "Missing or invalid webhook signature");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return error(400, "invalid_json", "The body is not a JSON object");
  }
  if (!isRecord(payload)) return error(400, "invalid_json", "The body is not a JSON object");
  const event = payload.event;
  if (typeof event !== "string" || !event) return error(400, "invalid_event", "event must be a string");
  const headerEvent = request.headers.get(EVENT_HEADER);
  if (headerEvent !== null && headerEvent !== event) return error(400, "invalid_event", "X-Vibeploy-Event does not match the body");

  // Only completed, successful deployments become marks. Everything else is acknowledged so
  // the sender does not retry it.
  if (event !== "deployment.succeeded") return json(202, { ok: true, ignored: true });
  if (isRecord(payload.data) && typeof payload.data.status === "string" && payload.data.status !== "RUNNING" && payload.data.status !== "SUCCESS") {
    return json(202, { ok: true, ignored: true });
  }

  const application = payload.application;
  if (!isRecord(application) || typeof application.id !== "string" || !APP_ID_RE.test(application.id)) {
    return error(422, "invalid_payload", "application.id is missing or invalid");
  }
  const target = config.targets[application.id];
  if (!target) return error(422, "unknown_target", `No OpenCounter target is mapped for application ${application.id}`);

  const mapped = mapDeploymentMark(payload, target);
  if (typeof mapped === "string") return error(422, "invalid_payload", mapped);

  const path =
    mapped.target.kind === "project"
      ? `/v1/projects/${encodeURIComponent(mapped.target.name)}/marks`
      : `/v1/buckets/${encodeURIComponent(mapped.target.name)}/marks`;
  let response: Response;
  try {
    response = await fetchImpl(`${config.endpoint}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: mapped.title,
        at: mapped.at,
        note: mapped.note,
        url: mapped.url,
        idempotencyKey: mapped.idempotencyKey,
      }),
      // Never follow a redirect with the destination key attached.
      redirect: "error",
    });
  } catch {
    return error(502, "opencounter_unreachable", "Could not reach OpenCounter");
  }
  if (response.status < 200 || response.status >= 300) {
    return error(502, "opencounter_error", `OpenCounter rejected the mark with HTTP ${response.status}`);
  }

  let markId: string | undefined;
  try {
    const body: unknown = await response.json();
    if (isRecord(body) && typeof body.id === "string") markId = body.id;
  } catch {
    // The mark was accepted; only its id could not be read.
  }
  // OpenCounter answers 201 for a new mark and 200 for the existing mark on a retry.
  return json(200, { ok: true, duplicate: response.status === 200, ...(markId ? { markId } : {}) });
}

export default {
  async fetch(request: Request, env: VibeployEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json(200, { ok: true, service: "opencounter-vibeploy-adapter" });
    }
    return handleVibeployWebhook(request, env);
  },
};
