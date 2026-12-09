import { Bucket } from "./bucket";
import type { Env } from "./env";
import { generateIngestKey, parseIngestKey, safeEqual, sha256Hex } from "./keys";
import { Registry } from "./registry";
import { DAY, INTERVALS, parseInterval } from "./store";
import { BUCKET_RE, LIMITS, NAME_RE, PROP_KEY_RE, parseBatch } from "./validate";

export { Bucket, Registry };

const INGEST_CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "86400",
};

const MAX_POINTS = 2000;

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof HttpError) return error(err.status, err.code, err.message);
      console.error(err);
      return error(500, "internal_error", "Something went wrong");
    }
  },
} satisfies ExportedHandler<Env>;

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

function error(status: number, code: string, message: string, extra: object = {}, headers?: Record<string, string>) {
  return json(status, { error: { code, message, ...extra } }, headers);
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/" || path === "/health") return json(200, { ok: true, service: "opencounter" });

  if (path === "/v1/events") {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: INGEST_CORS });
    if (req.method !== "POST") return error(405, "method_not_allowed", "Use POST", {}, INGEST_CORS);
    return ingest(req, env, url);
  }

  if (path !== "/v1/buckets" && !path.startsWith("/v1/buckets/")) return error(404, "not_found", "No such route");

  const denied = await checkAdmin(req, env);
  if (denied) return denied;

  const parts = path.split("/").slice(3);
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
  if (parts.length === 0) {
    if (req.method !== "GET") return error(405, "method_not_allowed", "Use GET");
    return json(200, { buckets: await registry.list() });
  }

  const bucket = parts[0]!;
  if (!BUCKET_RE.test(bucket)) {
    return error(400, "invalid_bucket", "Bucket names are 1-63 lowercase letters, digits or dashes");
  }
  const stub = env.BUCKET.get(env.BUCKET.idFromName(bucket));
  const action = `${req.method} /${parts.slice(1).join("/")}`;
  const q = url.searchParams;
  const now = Date.now();
  const missing = () => error(404, "bucket_not_found", `Bucket "${bucket}" does not exist`);

  switch (action) {
    case "PUT /": {
      const key = generateIngestKey(bucket);
      if (!(await stub.create(await sha256Hex(key)))) {
        return error(409, "bucket_exists", `Bucket "${bucket}" already exists`);
      }
      await registry.add(bucket);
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
    case "POST /rotate-key": {
      const key = generateIngestKey(bucket);
      return (await stub.rotateKey(await sha256Hex(key))) ? json(200, { bucket, ingestKey: key }) : missing();
    }
    case "GET /names": {
      const { from, to } = range(q, now, 7 * DAY);
      const names = await stub.names({ from, to, limit: intParam(q, "limit", 100, 1, 1000) });
      return names ? json(200, { from: iso(from), to: iso(to), names }) : missing();
    }
    case "GET /series": {
      const interval = parseInterval(q.get("interval") ?? "1h");
      if (!interval) throw bad(`interval must be one of ${Object.keys(INTERVALS).join(", ")}`);
      const size = INTERVALS[interval];
      // Default range: 1d for minute intervals and hours, 30d for days.
      const { from, to } = range(q, now, interval === "1d" ? 30 * DAY : DAY);
      if ((to - from) / size > MAX_POINTS) throw bad(`At most ${MAX_POINTS} points; narrow the range or use a larger interval`);
      const series = await stub.series({ name: nameParam(q, false), from, to, interval, offsetMinutes: tzParam(q) });
      return series ? json(200, series) : missing();
    }
    case "GET /breakdown": {
      const name = nameParam(q, true)!;
      const by = q.get("by") ?? "reason";
      const { from, to } = range(q, now, 7 * DAY);
      const limit = intParam(q, "limit", 50, 1, 500);
      if (by === "reason") {
        const rows = await stub.reasons({ name, from, to, limit });
        return rows ? json(200, { name, by, from: iso(from), to: iso(to), rows }) : missing();
      }
      const key = by.startsWith("prop:") ? by.slice(5) : "";
      if (!PROP_KEY_RE.test(key)) throw bad('by must be "reason" or "prop:<key>"');
      const rows = await stub.byProp({ name, key, from, to, limit });
      return rows ? json(200, { name, by, from: iso(from), to: iso(to), source: "raw", rows }) : missing();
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
  const result = await stub.ingest(await sha256Hex(key), batch.events);
  if (result !== "ok") return error(401, "unauthorized", "Unknown ingest key", {}, INGEST_CORS);
  return json(202, { accepted: batch.events.length }, INGEST_CORS);
}

function tooLarge(): Response {
  return error(413, "too_large", `The body is larger than ${LIMITS.maxBodyBytes} bytes`, {}, INGEST_CORS);
}

async function checkAdmin(req: Request, env: Env): Promise<Response | null> {
  if (!env.ADMIN_TOKEN) return error(503, "not_configured", "ADMIN_TOKEN is not set");
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const [given, expected] = await Promise.all([sha256Hex(token), sha256Hex(env.ADMIN_TOKEN)]);
  return token && safeEqual(given, expected) ? null : error(401, "unauthorized", "Missing or wrong admin token");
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

/** [from, to) defaulting to the last `span` up to now. */
function range(q: URLSearchParams, now: number, span: number): { from: number; to: number } {
  const to = q.has("to") ? timeParam(q, "to") : now + 1;
  const from = q.has("from") ? timeParam(q, "from") : to - span;
  if (from >= to) throw bad("from must be before to");
  return { from, to };
}

function intParam(q: URLSearchParams, key: string, fallback: number, min: number, max: number): number {
  if (!q.has(key)) return fallback;
  const n = Number(q.get(key));
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${key} must be an integer from ${min} to ${max}`);
  return n;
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
