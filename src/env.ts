import type { Bucket } from "./bucket";
import type { Registry } from "./registry";

export interface Env {
  BUCKET: DurableObjectNamespace<Bucket>;
  REGISTRY: DurableObjectNamespace<Registry>;
  /** Bearer token for creating buckets and reading data. */
  ADMIN_TOKEN?: string;
  /** Optional separate key encrypting alert destination secrets; ADMIN_TOKEN is the fallback. */
  ALERTS_SECRET_KEY?: string;
  /** Optional Cloudflare Email Service binding used by email alert destinations. */
  EMAIL?: SendEmail;
  /** Sender address for alert email; required only when an email destination is used. */
  ALERTS_EMAIL_FROM?: string;
  /** Optional public origin used for absolute dashboard links in outbound notifications. */
  PUBLIC_BASE_URL?: string;
  /** Days to keep raw events; hourly counts are kept forever. "0" keeps no raw events. */
  RAW_RETENTION_DAYS?: string;
  /**
   * Combined requests and events per minute allowed for each unrestricted server ingest key.
   * Default 60,000; "0" turns the limit off. Browser keys keep their fixed limits.
   */
  SERVER_INGEST_RATE_LIMIT?: string;
  /** Optional R2 bucket: raw events are written here before retention removes them. */
  ARCHIVE?: R2Bucket;
}

export function retentionDays(env: Env): number {
  const n = Number(env.RAW_RETENTION_DAYS ?? "90");
  return Number.isInteger(n) && n >= 0 && n <= 3650 ? n : 90;
}
