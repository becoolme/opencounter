import type { Bucket } from "./bucket";
import type { Registry } from "./registry";

export interface Env {
  BUCKET: DurableObjectNamespace<Bucket>;
  REGISTRY: DurableObjectNamespace<Registry>;
  /** Bearer token for creating buckets and reading data. */
  ADMIN_TOKEN?: string;
  /** Days to keep raw events; hourly counts are kept forever. "0" keeps no raw events. */
  RAW_RETENTION_DAYS?: string;
}

export function retentionDays(env: Env): number {
  const n = Number(env.RAW_RETENTION_DAYS ?? "30");
  return Number.isInteger(n) && n >= 0 && n <= 3650 ? n : 30;
}
