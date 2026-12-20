/** Default combined per-minute request-and-event budget for one server ingest key. */
export const DEFAULT_SERVER_INGEST_RATE_LIMIT = 60_000;

/** A deployment's environment slice with the optional server ingest rate limit. */
export interface ServerIngestRateEnv {
  SERVER_INGEST_RATE_LIMIT?: string;
}

/** A server key's configured per-minute budget; 0 turns the limit off. Invalid values use the default. */
export function serverIngestRateLimit(env: ServerIngestRateEnv): number {
  const raw = env.SERVER_INGEST_RATE_LIMIT;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_SERVER_INGEST_RATE_LIMIT;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : DEFAULT_SERVER_INGEST_RATE_LIMIT;
}
