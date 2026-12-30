import type { Bucket } from "./bucket";
import type { Registry } from "./registry";
import { newArchiveGeneration } from "./archive";
import { engagementErrorCode, parseEngagementBatch } from "./engagement";
import {
  accessAllowsAction,
  coversBucket,
  coversProject,
  ownerConstraint,
  ownerForCreation,
  permissionDecision,
  type Principal,
} from "./authz";
import { generateIngestKey, keyPrefix, parseIngestKey, randomHex, sha256Hex } from "./keys";
import { MAX_MONITOR_DURATION_MS, type MonitorStatus } from "./monitor";
import { parseOrigins } from "./origins";
import { isBotUserAgent } from "./web";
import { MAX_PROJECT_BUCKETS, parsePublicRanges, type BucketRecord, type Project, type PublicRange } from "./projects";
import { parseRetention, type Retention, type RetentionOverride } from "./retention";
import {
  INTERVALS,
  SERIES_INCLUDES,
  rawScanErrorInfo,
  type BreakdownRow,
  type IngestKey,
  type Interval,
  type NameSummary,
  type PropFilter,
  type PropKey,
  type SeriesInclude,
  type SeriesResult,
  type StoredEvent,
} from "./store";
import {
  BUCKET_RE,
  LIMITS,
  NAME_RE,
  PROP_KEY_RE,
  eventFingerprints,
  parseBatch,
  validationErrorCode,
  type EventType,
  type PropValue,
  type ValidationError,
} from "./validate";

export {
  allKey,
  multiKey,
  ownerAdmin,
  ownerTenancy,
  systemAdmin,
  systemTenancy,
} from "./authz";
export type { Principal, Tenancy } from "./authz";
export type { MonitorStatus } from "./monitor";
export { PUBLIC_RANGES } from "./projects";
export type { PublicRange } from "./projects";
export type { Retention, RetentionOverride } from "./retention";
export type {
  BreakdownRow,
  IngestKey,
  Interval,
  NameSummary,
  PropFilter,
  PropKey,
  SeriesInclude,
  SeriesResult,
  StoredEvent,
} from "./store";
export type { EventType, PropValue, ValidationError } from "./validate";

/** The bindings the Workers adapter uses. Core methods never expose the objects behind them. */
export interface CoreBindings {
  // Only the routing surface appears here; the concrete object classes stay deployment details.
  BUCKET: {
    idFromName(name: string): DurableObjectId;
    get(id: DurableObjectId): unknown;
  };
  REGISTRY: {
    idFromName(name: string): DurableObjectId;
    get(id: DurableObjectId): unknown;
  };
}

export type CoreErrorCode =
  | "invalid_input"
  | "invalid_query"
  | "invalid_bucket"
  | "invalid_project"
  | "invalid_retention"
  | "invalid_monitoring"
  | "unauthorized"
  | "forbidden"
  | "bucket_not_found"
  | "project_not_found"
  | "monitoring_not_found"
  | "key_not_found"
  | "too_many_keys"
  | "bucket_taken"
  | "project_taken"
  | "project_full"
  | "bucket_exists"
  | "unknown_buckets"
  | "buckets_need_project"
  | "project_has_buckets"
  | "raw_scan_limit_exceeded"
  | "raw_scan_budget_exceeded";

/** A typed failure. Indexed validation errors are present on the codes that have them. */
export interface CoreError {
  code: CoreErrorCode;
  message: string;
  details?: ValidationError[];
  buckets?: string[];
}

export type CoreResult<T> = { ok: true; value: T } | { ok: false; error: CoreError };

const ok = <T>(value: T): CoreResult<T> => ({ ok: true, value });
const fail = (code: CoreErrorCode, message: string, extra: Pick<CoreError, "details" | "buckets"> = {}): CoreResult<never> => ({
  ok: false,
  error: { code, message, ...extra },
});

/** A bucket registration. The storage generation is internal and deliberately absent. */
export type CoreBucket = Omit<BucketRecord, "generation" | "owner">;

/** A project registration. The storage generation is internal and deliberately absent. */
export type CoreProject = Omit<Project, "generation">;

export interface CoreCreateBucketInput {
  name: string;
  /** The project to put a new bucket in; omitted, it gets a project of its own name. */
  project?: string;
}

export interface CoreCreatedBucket {
  bucket: string;
  project: string;
  /** Shown only here, as in the standalone service. Store a hash nowhere else. */
  ingestKey: string;
}

/** A new ingest key's settings. With `origins` it is a public browser key, for `$pv` only unless `interactions` is on. */
export interface CoreIngestKeyInput {
  /** Up to 100 characters. */
  label?: string | null;
  /** Up to 10 site origins, such as `https://example.com` or `https://*.example.com`; omitted, the key takes any. */
  origins?: string[] | null;
  /** Lets a browser key send ordinary custom events too; needs `origins`. */
  interactions?: boolean;
}

export interface CoreCreatedIngestKey extends IngestKey {
  bucket: string;
  /** The key itself. The bucket keeps only a hash of it, except for browser keys, which `listIngestKeys` shows again. */
  ingestKey: string;
}

export interface CoreBucketInfo {
  bucket: string;
  createdAt: string;
  rawRetentionDays: number | null;
  retention: Retention;
  lastEventAt: string | null;
}

export interface CorePutProjectInput {
  name: string;
  /** One to twenty existing buckets. Moving a bucket here removes it from its previous project. */
  buckets: string[];
}

export interface CoreProjectPut {
  created: boolean;
  project: CoreProject;
}

export interface CoreGlobalRetention {
  retention: RetentionOverride;
  inherited: Retention;
  effective: Retention;
}

export interface CoreProjectRetention extends CoreGlobalRetention {}

export interface CoreBucketRetention extends CoreGlobalRetention {
  project: string | null;
  projects: string[];
}

export interface CoreMonitoringInput {
  bucket: string;
  name: string;
  expectedIntervalMs: number;
  graceMs?: number;
  type?: "counter" | "gauge";
}

/** The event wire shape accepted by ingest. Unknown fields and bad values are runtime validation errors. */
export interface CoreEventInput {
  name: string;
  type?: EventType;
  histogram?: "v1";
  unit?: "ms";
  ts?: number | string;
  ok?: boolean | null;
  reason?: string | null;
  value?: number | null;
  distinctId?: string | null;
  props?: Record<string, PropValue> | null;
  ip?: string | null;
  expectedInterval?: number | string;
  expectedIntervalMs?: number;
  grace?: number | string;
  graceMs?: number;
  web?: {
    url?: string | null;
    referrer?: string | null;
    language?: string | null;
    viewportWidth?: number | null;
    route?: string | null;
    userAgent?: string | null;
    country?: string | null;
    region?: string | null;
    city?: string | null;
    engagementToken?: string | null;
  } | null;
  idempotencyKey?: string | null;
}

export type CoreEventBatchInput = CoreEventInput | CoreEventInput[] | { events: CoreEventInput[] };

/** Request context a host has already derived. No HTTP request object is part of the Core contract. */
export interface CoreIngestContext {
  origin?: string | null;
  clientIp?: string | null;
  userAgent?: string | null;
  country?: string | null;
  region?: string | null;
  city?: string | null;
}

export type CoreIngestResult =
  | { kind: "accepted"; accepted: number; duplicates: number }
  | { kind: "invalid"; errors: ValidationError[] }
  | { kind: "type_conflict"; errors: ValidationError[] }
  | { kind: "idempotency_conflict"; errors: ValidationError[] }
  | { kind: "unauthorized" }
  | { kind: "forbidden" }
  | { kind: "rate_limited" }
  | { kind: "deleting" };

export type CoreEngagementResult =
  | { kind: "accepted"; accepted: number }
  | { kind: "invalid"; errors: ValidationError[] }
  | { kind: "unauthorized" }
  | { kind: "forbidden" }
  | { kind: "rate_limited" }
  | { kind: "deleting" };

export interface CoreSummariesQuery {
  bucket: string;
  from: number;
  to: number;
  limit?: number;
}

export interface CoreSummariesResult {
  from: string;
  to: string;
  names: NameSummary[];
}

export interface CoreSeriesQuery {
  bucket: string;
  name?: string | null;
  from: number;
  to: number;
  interval: Interval;
  /** UTC offset in minutes, in five-minute steps from -14h to +14h. */
  offsetMinutes?: number;
  include?: SeriesInclude[];
}

export interface CoreRecentQuery {
  bucket: string;
  name?: string | null;
  before?: number | null;
  limit?: number;
}

export interface CoreRecentResult {
  events: StoredEvent[];
}

interface CoreBreakdownBase {
  name: string;
  from: string;
  to: string;
  rows: BreakdownRow[];
}

export type CoreBreakdownQuery =
  | {
      bucket: string;
      name: string;
      from: number;
      to: number;
      limit?: number;
      by: "reason";
    }
  | {
      bucket: string;
      name: string;
      from: number;
      to: number;
      limit?: number;
      by: { property: string; where?: PropFilter[] };
    };

export type CoreBreakdownResult =
  | (CoreBreakdownBase & { by: "reason" })
  | (CoreBreakdownBase & {
      by: `prop:${string}`;
      where: Record<string, PropFilter["value"]>;
      source: "raw" | "rollup" | "mixed";
      rawFrom: string;
      uniquesFrom: string | null;
      rollupFrom: string | null;
    });

export interface CorePropertiesQuery {
  bucket: string;
  name: string;
  from: number;
  to: number;
  where?: PropFilter[];
  limit?: number;
}

export interface CorePropertiesResult {
  name: string;
  where: Record<string, PropFilter["value"]>;
  from: string;
  to: string;
  source: "raw";
  rawFrom: string;
  keys: PropKey[];
}

/** Management is deliberately absent from the ingest object, and ingest credentials never authorize queries. */
export interface OpenCounterCore {
  manage: {
    createBucket(caller: Principal, input: CoreCreateBucketInput): Promise<CoreResult<CoreCreatedBucket>>;
    listBuckets(caller: Principal): Promise<CoreResult<CoreBucket[]>>;
    getBucket(caller: Principal, bucket: string): Promise<CoreResult<CoreBucketInfo>>;
    deleteBucket(caller: Principal, bucket: string): Promise<CoreResult<{ deleted: string }>>;
    /** Adds an ingest key beside the bucket's others, up to 20. */
    createIngestKey(caller: Principal, bucket: string, input?: CoreIngestKeyInput): Promise<CoreResult<CoreCreatedIngestKey>>;
    /** The bucket's ingest keys, without their secrets. */
    listIngestKeys(caller: Principal, bucket: string): Promise<CoreResult<IngestKey[]>>;
    /** Revokes one ingest key by its id. */
    deleteIngestKey(caller: Principal, bucket: string, id: string): Promise<CoreResult<{ deleted: string }>>;
    /** Revokes every ingest key of the bucket and returns one new one. */
    rotateIngestKeys(caller: Principal, bucket: string, input?: CoreIngestKeyInput): Promise<CoreResult<CoreCreatedIngestKey>>;
    getBucketRetention(caller: Principal, bucket: string): Promise<CoreResult<CoreBucketRetention>>;
    setBucketRetention(caller: Principal, bucket: string, retention: RetentionOverride): Promise<CoreResult<CoreBucketRetention>>;
    setMonitoring(caller: Principal, input: CoreMonitoringInput): Promise<CoreResult<MonitorStatus>>;
    listMonitoring(caller: Principal, bucket: string): Promise<CoreResult<MonitorStatus[]>>;
    getMonitoring(caller: Principal, bucket: string, name: string): Promise<CoreResult<MonitorStatus>>;
    clearMonitoring(caller: Principal, bucket: string, name: string): Promise<CoreResult<{ cleared: string }>>;
    putProject(caller: Principal, input: CorePutProjectInput): Promise<CoreResult<CoreProjectPut>>;
    listProjects(caller: Principal): Promise<CoreResult<CoreProject[]>>;
    getProject(caller: Principal, project: string): Promise<CoreResult<CoreProject>>;
    deleteProject(caller: Principal, project: string): Promise<CoreResult<{ deleted: string }>>;
    setProjectPublic(caller: Principal, project: string, publicVisible: boolean, ranges?: PublicRange[]): Promise<CoreResult<CoreProject>>;
    getProjectRetention(caller: Principal, project: string): Promise<CoreResult<CoreProjectRetention>>;
    setProjectRetention(caller: Principal, project: string, retention: RetentionOverride): Promise<CoreResult<CoreProjectRetention>>;
    getGlobalRetention(caller: Principal): Promise<CoreResult<CoreGlobalRetention>>;
    setGlobalRetention(caller: Principal, retention: RetentionOverride): Promise<CoreResult<CoreGlobalRetention>>;
  };
  ingest: {
    record(key: string, event: CoreEventInput, context?: CoreIngestContext): Promise<CoreIngestResult>;
    recordBatch(key: string, batch: CoreEventBatchInput, context?: CoreIngestContext): Promise<CoreIngestResult>;
    recordEngagement(key: string, batch: unknown, context?: CoreIngestContext): Promise<CoreEngagementResult>;
  };
  query: {
    summaries(caller: Principal, query: CoreSummariesQuery): Promise<CoreResult<CoreSummariesResult>>;
    series(caller: Principal, query: CoreSeriesQuery): Promise<CoreResult<SeriesResult>>;
    recent(caller: Principal, query: CoreRecentQuery): Promise<CoreResult<CoreRecentResult>>;
    breakdown(caller: Principal, query: CoreBreakdownQuery): Promise<CoreResult<CoreBreakdownResult>>;
    properties(caller: Principal, query: CorePropertiesQuery): Promise<CoreResult<CorePropertiesResult>>;
  };
}

const withoutGeneration = <T extends { generation: number }>(resource: T): Omit<T, "generation"> => {
  const { generation: _generation, ...out } = resource;
  return out;
};

const iso = (t: number): string => new Date(t).toISOString();
const MAX_POINTS = 2000;
const MAX_WHERE = 3;
const MAX_INGEST_KEYS = 20;

/** The farthest a JavaScript date reaches from the epoch, either way. */
const MAX_TIME = 8.64e15;

function timeRangeProblem(from: number, to: number): string | null {
  // Written so that NaN fails too.
  if (!(Math.abs(from) <= MAX_TIME && Math.abs(to) <= MAX_TIME)) return `from and to must be milliseconds since the epoch, at most ${MAX_TIME} either way`;
  return from < to ? null : "from must be before to";
}

function validLimit(limit: number | undefined, fallback: number, max: number): number | null {
  if (limit === undefined) return fallback;
  return Number.isInteger(limit) && limit >= 1 && limit <= max ? limit : null;
}

function validEventName(name: string | null | undefined): boolean {
  return name === undefined || name === null || NAME_RE.test(name);
}

function validWhere(where: PropFilter[] | undefined): string | null {
  if (where === undefined) return null;
  if (!Array.isArray(where) || where.length > MAX_WHERE) return `where takes at most ${MAX_WHERE} properties`;
  const seen = new Set<string>();
  for (const w of where) {
    if (!w || typeof w !== "object" || !PROP_KEY_RE.test(w.key)) return "every where key must be 1-50 letters, digits, _ or -";
    if (seen.has(w.key)) return `where key "${w.key}" is repeated`;
    seen.add(w.key);
    const value = w.value;
    const valid =
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && value.length <= LIMITS.maxPropStringLength);
    if (!valid) return `where.${w.key} must be a string, number, boolean or null`;
  }
  return null;
}

function whereJson(where: PropFilter[] | undefined): Record<string, PropFilter["value"]> {
  return Object.fromEntries((where ?? []).map((w) => [w.key, w.value]));
}

function validRetention(raw: RetentionOverride): RetentionOverride | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "retention must be an object";
  return parseRetention(raw as Record<string, unknown>);
}

/** A new key for the bucket and the fields stored for it, or what is wrong with `input`. */
async function newIngestKey(bucket: string, input: CoreIngestKeyInput) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "ingest key settings must be an object";
  const label = input.label ?? null;
  if (label !== null && (typeof label !== "string" || label.length > 100)) return "label must be a string of at most 100 characters";
  const parsed = parseOrigins(input.origins);
  if ("error" in parsed) return parsed.error;
  if (input.interactions !== undefined && typeof input.interactions !== "boolean") return "interactions must be true or false";
  const interactions = input.interactions === true;
  if (interactions && !parsed.origins) return "interactions are for browser keys with origins";
  const key = generateIngestKey(bucket);
  return {
    key,
    fields: {
      id: `ing_${randomHex(8)}`,
      hash: await sha256Hex(key),
      prefix: keyPrefix(key),
      label: label?.trim() || null,
      origins: parsed.origins,
      interactions,
      // A key with origins is public in the page source, so it can be shown again; any other stays hashed.
      browserKey: parsed.origins ? key : null,
    },
  };
}

function validateMonitoring(input: CoreMonitoringInput): string | null {
  if (!NAME_RE.test(input.name)) return "name must be an event name";
  if (!Number.isSafeInteger(input.expectedIntervalMs) || input.expectedIntervalMs <= 0 || input.expectedIntervalMs > MAX_MONITOR_DURATION_MS) {
    return `expectedIntervalMs must be a whole number of milliseconds from 1 to ${MAX_MONITOR_DURATION_MS}`;
  }
  const grace = input.graceMs ?? 0;
  if (!Number.isSafeInteger(grace) || grace < 0 || grace > MAX_MONITOR_DURATION_MS) {
    return `graceMs must be a whole number of milliseconds from 0 to ${MAX_MONITOR_DURATION_MS}`;
  }
  if (input.type !== undefined && input.type !== "counter" && input.type !== "gauge") return 'type must be "counter" or "gauge"';
  if (input.type === "gauge" && input.name === "$pv") return "$pv is a counter";
  return null;
}

/** Retries an idempotent Durable Object step when the call or its response was lost. */
async function retryRpc<T>(call: () => T): Promise<Awaited<T>> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return (await call()) as Awaited<T>;
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

/**
 * Deletes a bucket as a retryable handoff: freeze and snapshot monthly usage in the bucket, move it
 * to owner-level accounting, then destroy local storage. Repeating every step is safe after a lost response.
 */
async function deleteBucketStorage(
  stub: DurableObjectStub<Bucket>,
  registry: DurableObjectStub<Registry>,
  bucket: string,
): Promise<boolean> {
  const pending = await retryRpc(() => registry.beginDeletion(bucket));
  if (!pending) return false;
  if (pending.usage === null) {
    const prepared = await retryRpc(() => stub.prepareDestroy(pending.deletionId));
    if (prepared === false || prepared === "conflict") throw new Error(`Could not prepare bucket "${bucket}" for deletion`);
    if (!(await retryRpc(() => registry.transferDeletionUsage(bucket, pending.deletionId, prepared.usage, prepared.daily)))) {
      throw new Error(`Could not transfer usage for bucket "${bucket}"`);
    }
  }
  if (!(await retryRpc(() => stub.finishDestroy(pending.deletionId)))) throw new Error(`Could not destroy bucket "${bucket}"`);
  if (!(await retryRpc(() => registry.finishDeletion(bucket, pending.deletionId)))) throw new Error(`Could not finish deleting bucket "${bucket}"`);
  return true;
}

/**
 * The Workers adapter: it routes through the same SQLite Durable Object bindings as the standalone
 * service, so no data is copied, reprovisioned or moved. Transactions and retention alarms stay inside
 * the Bucket and Registry implementations; callers only see the typed facade returned here.
 */
export function createCore(bindings: CoreBindings): OpenCounterCore {
  return createCheckedCore(bindings, null);
}

/** A resource whose owner the REST router has already checked for this exact caller. */
export interface CheckedOwner {
  caller: Principal | null;
  bucket?: string;
  project?: string;
}

/**
 * Core for the REST router, which skips the owner lookup it has just made itself. Every other
 * caller or resource is still looked up. Not part of the package: `core-entry.ts` leaves it out.
 */
export function createCheckedCore(bindings: CoreBindings, checked: CheckedOwner | null): OpenCounterCore {
  const bucketNamespace = bindings.BUCKET as DurableObjectNamespace<Bucket>;
  const registryNamespace = bindings.REGISTRY as DurableObjectNamespace<Registry>;
  const registry = () => registryNamespace.get(registryNamespace.idFromName("registry"));
  const bucketStub = (name: string) => bucketNamespace.get(bucketNamespace.idFromName(name));
  const pushRetention = async (push: Record<string, Retention>): Promise<void> => {
    await Promise.all(Object.entries(push).map(([name, retention]) => bucketStub(name).setRetention(retention)));
  };

  const permissionFailure = (
    caller: Principal,
    resource: "bucket" | "project" | "global",
    operation: "list" | "create" | "read" | "update" | "delete" | "retention",
    name: string,
    retentionMode: "read" | "write" = "read",
    // The endpoint action a read answers. Read-only keys may not use `GET /`, so leaving it out refuses them.
    readAction = "GET /",
  ): CoreError | null => {
    const covered = operation === "list" || resource === "global" ? true : resource === "project" ? coversProject(caller, name) : coversBucket(caller, name);
    if (!covered) {
      if (caller.kind === "bucket") return { code: "unauthorized", message: "Unknown API key" };
      if (caller.kind === "project" && resource === "bucket") return { code: "forbidden", message: `Project "${caller.name}" does not hold bucket "${name}"` };
      return { code: "forbidden", message: `This key does not cover ${resource} "${name}"` };
    }
    const decision = permissionDecision(caller, resource, operation, retentionMode);
    if (decision === "allow" && (operation !== "read" || accessAllowsAction(caller, readAction))) return null;
    if (decision === "allow" || decision === "manage-required") return { code: "forbidden", message: "This key is read-only" };
    return { code: "forbidden", message: `This key cannot ${operation} ${resource} "${name}"` };
  };

  const bucketAccess = async (
    caller: Principal,
    bucket: string,
    operation: "create" | "read" | "update" | "delete" | "retention",
    retentionMode: "read" | "write" = "read",
    readAction?: string,
  ): Promise<CoreError | null> => {
    if (!BUCKET_RE.test(bucket)) return { code: "invalid_bucket", message: "Bucket names are 1-63 lowercase letters, digits or dashes" };
    const denied = permissionFailure(caller, "bucket", operation, bucket, retentionMode, readAction);
    if (denied) return denied;
    const owner = ownerConstraint(caller);
    if (owner === null || (checked?.caller === caller && checked.bucket === bucket)) return null;
    const held = (await registry().ownerOf(bucket)).bucket;
    if (operation === "create") {
      return held !== null && held !== owner ? { code: "bucket_taken", message: `The name "${bucket}" is taken; pick another` } : null;
    }
    return held === owner ? null : { code: "bucket_not_found", message: `Bucket "${bucket}" does not exist` };
  };

  const projectAccess = async (
    caller: Principal,
    project: string,
    operation: "create" | "read" | "update" | "delete" | "retention",
    retentionMode: "read" | "write" = "read",
  ): Promise<CoreError | null> => {
    if (!BUCKET_RE.test(project)) return { code: "invalid_project", message: "Project names are 1-63 lowercase letters, digits or dashes" };
    const denied = permissionFailure(caller, "project", operation, project, retentionMode);
    if (denied) return denied;
    const owner = ownerConstraint(caller);
    if (owner === null || (checked?.caller === caller && checked.project === project)) return null;
    const held = (await registry().ownerOf(project)).project;
    if (operation === "create") {
      return held !== null && held !== owner ? { code: "project_taken", message: `The project name "${project}" is taken; pick another` } : null;
    }
    return held === owner ? null : { code: "project_not_found", message: `Project "${project}" does not exist` };
  };

  const queryBucket = async (caller: Principal, bucket: string, action: string): Promise<CoreError | null> => bucketAccess(caller, bucket, "read", "read", action);

  const manage: OpenCounterCore["manage"] = {
    async createBucket(caller, input) {
      if (!input || typeof input !== "object" || typeof input.name !== "string") return fail("invalid_input", "name must be a bucket name");
      const bucket = input.name;
      const denied = await bucketAccess(caller, bucket, "create");
      if (denied) return { ok: false, error: denied };
      const project = input.project;
      if (project !== undefined && !BUCKET_RE.test(project)) return fail("invalid_project", "Project names are 1-63 lowercase letters, digits or dashes");
      const owner = ownerConstraint(caller);
      const own = ownerForCreation(caller);
      const reg = registry();
      const targetProject = project ?? bucket;
      const projectHolder = (await reg.ownerOf(targetProject)).project;
      if (projectHolder !== null && projectHolder !== own) return fail("project_taken", `The project name "${targetProject}" is taken; pick another project`);
      if (project && (await reg.roomIn(project)) === "full") return fail("project_full", `Project "${project}" already holds ${MAX_PROJECT_BUCKETS} buckets`);

      const key = generateIngestKey(bucket);
      const generation = newArchiveGeneration();
      const stub = bucketStub(bucket);
      if (!(await stub.create(await sha256Hex(key), bucket, generation, keyPrefix(key)))) {
        // A bucket object can outlive its registration; asking again restores the registration but does not rotate data or keys.
        const existing = (await stub.generation()) ?? generation;
        if (owner === null || (await reg.ownerOf(bucket)).bucket === owner) await reg.add(bucket, project, own, existing);
        return fail("bucket_exists", `Bucket "${bucket}" already exists`);
      }
      const added = await reg.add(bucket, project, own, generation);
      if ("taken" in added) {
        await stub.discard();
        return added.taken === "project"
          ? fail("project_taken", `The project name "${targetProject}" is taken; pick another project`)
          : fail("bucket_taken", `The name "${bucket}" is taken; pick another`);
      }
      if (added.push[bucket]) await stub.setRetention(added.push[bucket]);
      return ok({ bucket, project: added.project, ingestKey: key });
    },

    async listBuckets(caller) {
      const denied = permissionFailure(caller, "bucket", "list", "");
      if (denied) return { ok: false, error: denied };
      const all = await registry().list(ownerConstraint(caller) ?? undefined);
      const visible = caller.kind === "multi" ? all.filter((b) => caller.buckets.includes(b.name)) : all;
      return ok(visible.map(withoutGeneration));
    },

    async getBucket(caller, bucket) {
      const denied = await bucketAccess(caller, bucket, "read");
      if (denied) return { ok: false, error: denied };
      const info = await bucketStub(bucket).info();
      return info ? ok({ bucket, ...info }) : fail("bucket_not_found", `Bucket "${bucket}" does not exist`);
    },

    async deleteBucket(caller, bucket) {
      const denied = await bucketAccess(caller, bucket, "delete");
      if (denied) return { ok: false, error: denied };
      return (await deleteBucketStorage(bucketStub(bucket), registry(), bucket))
        ? ok({ deleted: bucket })
        : fail("bucket_not_found", `Bucket "${bucket}" does not exist`);
    },

    async createIngestKey(caller, bucket, input = {}) {
      const denied = await bucketAccess(caller, bucket, "update");
      if (denied) return { ok: false, error: denied };
      const made = await newIngestKey(bucket, input);
      if (typeof made === "string") return fail("invalid_input", made);
      const stub = bucketStub(bucket);
      const saved = await stub.createIngestKey({ ...made.fields, max: MAX_INGEST_KEYS });
      if (saved) return ok({ bucket, ...saved, ingestKey: made.key });
      return (await stub.info())
        ? fail("too_many_keys", `A bucket can have at most ${MAX_INGEST_KEYS} ingest keys`)
        : fail("bucket_not_found", `Bucket "${bucket}" does not exist`);
    },

    async listIngestKeys(caller, bucket) {
      const denied = await bucketAccess(caller, bucket, "read", "read", "GET /ingest-keys");
      if (denied) return { ok: false, error: denied };
      const keys = await bucketStub(bucket).listIngestKeys();
      return keys ? ok(keys) : fail("bucket_not_found", `Bucket "${bucket}" does not exist`);
    },

    async deleteIngestKey(caller, bucket, id) {
      const denied = await bucketAccess(caller, bucket, "update");
      if (denied) return { ok: false, error: denied };
      if (typeof id !== "string") return fail("invalid_input", "id must be an ingest key id");
      return (await bucketStub(bucket).deleteIngestKey(id)) ? ok({ deleted: id }) : fail("key_not_found", "No such ingest key");
    },

    async rotateIngestKeys(caller, bucket, input = {}) {
      const denied = await bucketAccess(caller, bucket, "update");
      if (denied) return { ok: false, error: denied };
      const made = await newIngestKey(bucket, input);
      if (typeof made === "string") return fail("invalid_input", made);
      const saved = await bucketStub(bucket).rotateKey(made.fields);
      return saved ? ok({ bucket, ...saved, ingestKey: made.key }) : fail("bucket_not_found", `Bucket "${bucket}" does not exist`);
    },

    async getBucketRetention(caller, bucket) {
      const denied = await bucketAccess(caller, bucket, "retention", "read");
      if (denied) return { ok: false, error: denied };
      const retention = await registry().getBucketRetention(bucket);
      return retention ? ok(retention) : fail("bucket_not_found", `Bucket "${bucket}" does not exist`);
    },

    async setBucketRetention(caller, bucket, retention) {
      const denied = await bucketAccess(caller, bucket, "retention", "write");
      if (denied) return { ok: false, error: denied };
      const parsed = validRetention(retention);
      if (typeof parsed === "string") return fail("invalid_retention", parsed);
      const result = await registry().setBucketRetention(bucket, parsed);
      if (!result) return fail("bucket_not_found", `Bucket "${bucket}" does not exist`);
      const { push, ...saved } = result;
      if (push[bucket]) await bucketStub(bucket).setRetention(push[bucket]);
      return ok(saved);
    },

    async setMonitoring(caller, input) {
      if (!input || typeof input !== "object") return fail("invalid_monitoring", "monitoring settings must be an object");
      const denied = await bucketAccess(caller, input.bucket, "update");
      if (denied) return { ok: false, error: denied };
      const problem = validateMonitoring(input);
      if (problem) return fail("invalid_monitoring", problem);
      const monitor = await bucketStub(input.bucket).setMonitoring(input.name, {
        expectedIntervalMs: input.expectedIntervalMs,
        graceMs: input.graceMs ?? 0,
        ...(input.type ? { type: input.type } : {}),
      });
      return monitor ? ok(monitor) : fail("bucket_not_found", `Bucket "${input.bucket}" does not exist`);
    },

    async listMonitoring(caller, bucket) {
      const denied = await queryBucket(caller, bucket, "GET /monitoring");
      if (denied) return { ok: false, error: denied };
      const monitors = await bucketStub(bucket).listMonitoring();
      return monitors ? ok(monitors) : fail("bucket_not_found", `Bucket "${bucket}" does not exist`);
    },

    async getMonitoring(caller, bucket, name) {
      const denied = await queryBucket(caller, bucket, "GET /monitoring");
      if (denied) return { ok: false, error: denied };
      const monitors = await bucketStub(bucket).listMonitoring();
      if (!monitors) return fail("bucket_not_found", `Bucket "${bucket}" does not exist`);
      if (!NAME_RE.test(name)) return fail("invalid_monitoring", "name must be an event name");
      const monitor = monitors.find((m) => m.name === name);
      return monitor ? ok(monitor) : fail("monitoring_not_found", `No freshness monitor for "${name}"`);
    },

    async clearMonitoring(caller, bucket, name) {
      const denied = await bucketAccess(caller, bucket, "update");
      if (denied) return { ok: false, error: denied };
      if (!NAME_RE.test(name)) return fail("invalid_monitoring", "name must be an event name");
      const cleared = await bucketStub(bucket).clearMonitoring(name);
      if (cleared === null) return fail("bucket_not_found", `Bucket "${bucket}" does not exist`);
      return cleared ? ok({ cleared: name }) : fail("monitoring_not_found", `No freshness monitor for "${name}"`);
    },

    async putProject(caller, input) {
      if (!input || typeof input !== "object" || typeof input.name !== "string") return fail("invalid_input", "name must be a project name");
      const project = input.name;
      const denied = await projectAccess(caller, project, "create");
      if (denied) return { ok: false, error: denied };
      if (!Array.isArray(input.buckets) || input.buckets.length === 0 || input.buckets.length > MAX_PROJECT_BUCKETS) {
        return fail("invalid_input", `buckets must be a list of 1 to ${MAX_PROJECT_BUCKETS} bucket names`);
      }
      for (const bucket of input.buckets) {
        if (typeof bucket !== "string" || !BUCKET_RE.test(bucket)) return fail("invalid_input", `${JSON.stringify(bucket)} is not a bucket name`);
      }
      const result = await registry().putProject(project, [...new Set(input.buckets)], ownerForCreation(caller));
      if ("unknownBuckets" in result) return fail("unknown_buckets", "Some buckets do not exist", { buckets: result.unknownBuckets });
      if ("orphanBuckets" in result) {
        return fail("buckets_need_project", "Every bucket belongs to a project: move these into another project, or delete them, instead of dropping them", {
          buckets: result.orphanBuckets,
        });
      }
      if ("tooMany" in result) return fail("invalid_input", `A project holds at most ${MAX_PROJECT_BUCKETS} buckets`);
      await pushRetention(result.push);
      return ok({ created: result.created, project: withoutGeneration(result.project) });
    },

    async listProjects(caller) {
      const denied = permissionFailure(caller, "project", "list", "");
      if (denied) return { ok: false, error: denied };
      const all = await registry().listProjects(ownerConstraint(caller) ?? undefined);
      const visible = caller.kind === "multi" ? all.filter((p) => caller.projects.includes(p.name)) : all;
      return ok(visible.map(withoutGeneration));
    },

    async getProject(caller, project) {
      const denied = await projectAccess(caller, project, "read");
      if (denied) return { ok: false, error: denied };
      const found = await registry().getProject(project);
      return found ? ok(withoutGeneration(found)) : fail("project_not_found", `Project "${project}" does not exist`);
    },

    async deleteProject(caller, project) {
      const denied = await projectAccess(caller, project, "delete");
      if (denied) return { ok: false, error: denied };
      const result = await registry().deleteProject(project);
      if (!result) return fail("project_not_found", `Project "${project}" does not exist`);
      if (result === "has_buckets") return fail("project_has_buckets", "Delete or move the project's buckets first; every bucket belongs to a project");
      await pushRetention(result.push);
      return ok({ deleted: project });
    },

    async setProjectPublic(caller, project, publicVisible, ranges) {
      const denied = await projectAccess(caller, project, "update");
      if (denied) return { ok: false, error: denied };
      if (typeof publicVisible !== "boolean") return fail("invalid_input", "public must be true or false");
      if (ranges !== undefined) {
        const parsed = parsePublicRanges(ranges);
        if (typeof parsed === "string") return fail("invalid_input", parsed);
        ranges = parsed;
      }
      const updated = await registry().setProjectPublic(project, publicVisible, ranges);
      return updated ? ok(withoutGeneration(updated)) : fail("project_not_found", `Project "${project}" does not exist`);
    },

    async getProjectRetention(caller, project) {
      const denied = await projectAccess(caller, project, "retention", "read");
      if (denied) return { ok: false, error: denied };
      const retention = await registry().getProjectRetention(project);
      return retention ? ok(retention) : fail("project_not_found", `Project "${project}" does not exist`);
    },

    async setProjectRetention(caller, project, retention) {
      const denied = await projectAccess(caller, project, "retention", "write");
      if (denied) return { ok: false, error: denied };
      const parsed = validRetention(retention);
      if (typeof parsed === "string") return fail("invalid_retention", parsed);
      const result = await registry().setProjectRetention(project, parsed);
      if (!result) return fail("project_not_found", `Project "${project}" does not exist`);
      const { push, ...saved } = result;
      await pushRetention(push);
      return ok(saved);
    },

    async getGlobalRetention(caller) {
      const denied = permissionFailure(caller, "global", "retention", "", "read");
      if (denied) return { ok: false, error: denied };
      return ok(await registry().getGlobalRetention(ownerForCreation(caller)));
    },

    async setGlobalRetention(caller, retention) {
      const denied = permissionFailure(caller, "global", "retention", "", "write");
      if (denied) return { ok: false, error: denied };
      const parsed = validRetention(retention);
      if (typeof parsed === "string") return fail("invalid_retention", parsed);
      const { push, ...saved } = await registry().setGlobalRetention(parsed, ownerForCreation(caller));
      await pushRetention(push);
      return ok(saved);
    },
  };

  const ingest: OpenCounterCore["ingest"] = {
    record(key, event, context = {}) {
      return ingest.recordBatch(key, event, context);
    },

    async recordBatch(key, batchInput, context = {}) {
      const parsedKey = typeof key === "string" ? parseIngestKey(key) : null;
      if (!parsedKey) return { kind: "unauthorized" };
      const keyHash = await sha256Hex(key);
      const ip = context.clientIp ?? null;
      const isBrowser = Boolean(context.origin && ip);
      const batch = parseBatch(batchInput, Date.now(), "live", {
        browser: isBrowser,
        userAgent: isBrowser ? context.userAgent : null,
        country: isBrowser ? context.country : null,
        region: isBrowser ? context.region : null,
        city: isBrowser ? context.city : null,
      });
      if (!batch.ok) {
        const entries = batch.errors.map((e) => ({ index: e.index, code: validationErrorCode(e.message) }));
        const recorded = await bucketStub(parsedKey.bucket).recordIngestRejection(keyHash, entries, context.origin ?? null, ip);
        if (recorded === "rate_limited") return { kind: "rate_limited" };
        return recorded ? { kind: "invalid", errors: batch.errors } : { kind: "unauthorized" };
      }
      const anons = batch.ips.map((named) => (isBrowser ? `${ip}\n${context.userAgent ?? ""}` : named !== null ? `ip:${named}` : null));
      const result = await bucketStub(parsedKey.bucket).ingest(
        keyHash,
        batch.events,
        anons,
        parsedKey.bucket,
        await eventFingerprints(batch.events),
        context.origin ?? null,
        ip,
        // Crawlers and headless browsers that run the page's script would otherwise count as units.
        { experiments: !(isBrowser && isBotUserAgent(context.userAgent)) },
      );
      if (result === "unauthorized" || result === "forbidden" || result === "rate_limited" || result === "deleting") return { kind: result };
      if ("errors" in result) return { kind: "type_conflict", errors: result.errors };
      if ("conflicts" in result) return { kind: "idempotency_conflict", errors: result.conflicts };
      return { kind: "accepted", accepted: result.accepted, duplicates: result.duplicates };
    },

    async recordEngagement(key, batchInput, context = {}) {
      const parsedKey = typeof key === "string" ? parseIngestKey(key) : null;
      if (!parsedKey) return { kind: "unauthorized" };
      const keyHash = await sha256Hex(key);
      const ip = context.clientIp ?? null;
      const batch = parseEngagementBatch(batchInput, Date.now());
      if (!batch.ok) {
        const entries = batch.errors.map((e) => ({ index: e.index, code: engagementErrorCode(e.message) }));
        const recorded = await bucketStub(parsedKey.bucket).recordIngestRejection(keyHash, entries, context.origin ?? null, ip);
        if (recorded === "rate_limited") return { kind: "rate_limited" };
        return recorded ? { kind: "invalid", errors: batch.errors } : { kind: "unauthorized" };
      }
      const result = await bucketStub(parsedKey.bucket).ingestEngagement(keyHash, batch.updates, context.origin ?? null, ip);
      if (result === "unauthorized" || result === "forbidden" || result === "rate_limited" || result === "deleting") return { kind: result };
      return { kind: "accepted", accepted: result.accepted };
    },
  };

  const query: OpenCounterCore["query"] = {
    async summaries(caller, q) {
      const denied = await queryBucket(caller, q.bucket, "GET /names");
      if (denied) return { ok: false, error: denied };
      const rangeProblem = timeRangeProblem(q.from, q.to);
      if (rangeProblem) return fail("invalid_query", rangeProblem);
      const limit = validLimit(q.limit, 100, 1000);
      if (limit === null) return fail("invalid_query", "limit must be a whole number from 1 to 1000");
      const names = await bucketStub(q.bucket).names({ from: q.from, to: q.to, limit });
      return names ? ok({ from: iso(q.from), to: iso(q.to), names }) : fail("bucket_not_found", `Bucket "${q.bucket}" does not exist`);
    },

    async series(caller, q) {
      const denied = await queryBucket(caller, q.bucket, "GET /series");
      if (denied) return { ok: false, error: denied };
      if (!validEventName(q.name)) return fail("invalid_query", "name is not a valid event name");
      const rangeProblem = timeRangeProblem(q.from, q.to);
      if (rangeProblem) return fail("invalid_query", rangeProblem);
      if (!Object.hasOwn(INTERVALS, q.interval)) return fail("invalid_query", `interval must be one of ${Object.keys(INTERVALS).join(", ")}`);
      const badInclude = q.include?.find((part) => !(SERIES_INCLUDES as readonly string[]).includes(part));
      if (badInclude !== undefined) return fail("invalid_query", `Unknown include "${badInclude}"; use ${SERIES_INCLUDES.join(", ")}`);
      if ((q.to - q.from) / INTERVALS[q.interval] > MAX_POINTS) {
        return fail("invalid_query", `At most ${MAX_POINTS} points; narrow the range or use a larger interval`);
      }
      const offset = q.offsetMinutes ?? 0;
      if (!Number.isInteger(offset) || Math.abs(offset) > 14 * 60 || offset % 5 !== 0) {
        return fail("invalid_query", "offsetMinutes must be a five-minute UTC offset from -840 to +840 minutes");
      }
      const series = await bucketStub(q.bucket).series({
        name: q.name ?? null,
        from: q.from,
        to: q.to,
        interval: q.interval,
        offsetMinutes: offset,
        include: q.include ?? [],
      });
      return series ? ok(series) : fail("bucket_not_found", `Bucket "${q.bucket}" does not exist`);
    },

    async recent(caller, q) {
      const denied = await queryBucket(caller, q.bucket, "GET /events");
      if (denied) return { ok: false, error: denied };
      if (!validEventName(q.name)) return fail("invalid_query", "name is not a valid event name");
      if (q.before !== undefined && q.before !== null && !Number.isFinite(q.before)) return fail("invalid_query", "before must be milliseconds since the epoch");
      const limit = validLimit(q.limit, 50, 500);
      if (limit === null) return fail("invalid_query", "limit must be a whole number from 1 to 500");
      const events = await bucketStub(q.bucket).recent({ name: q.name ?? null, before: q.before ?? null, limit });
      return events ? ok({ events }) : fail("bucket_not_found", `Bucket "${q.bucket}" does not exist`);
    },

    async breakdown(caller, q) {
      const denied = await queryBucket(caller, q.bucket, "GET /breakdown");
      if (denied) return { ok: false, error: denied };
      if (!NAME_RE.test(q.name)) return fail("invalid_query", "name is not a valid event name");
      const rangeProblem = timeRangeProblem(q.from, q.to);
      if (rangeProblem) return fail("invalid_query", rangeProblem);
      const limit = validLimit(q.limit, 50, 500);
      if (limit === null) return fail("invalid_query", "limit must be a whole number from 1 to 500");
      if (q.by === "reason") {
        const rows = await bucketStub(q.bucket).reasons({ name: q.name, from: q.from, to: q.to, limit });
        return rows ? ok({ name: q.name, by: "reason", from: iso(q.from), to: iso(q.to), rows }) : fail("bucket_not_found", `Bucket "${q.bucket}" does not exist`);
      }
      if (!q.by || typeof q.by !== "object" || !PROP_KEY_RE.test(q.by.property)) return fail("invalid_query", 'by must be "reason" or a property breakdown');
      const whereProblem = validWhere(q.by.where);
      if (whereProblem) return fail("invalid_query", whereProblem);
      try {
        const result = await bucketStub(q.bucket).byProp({ name: q.name, key: q.by.property, where: q.by.where ?? [], from: q.from, to: q.to, limit });
        return result
          ? ok({
              name: q.name,
              by: `prop:${q.by.property}`,
              where: whereJson(q.by.where),
              from: iso(q.from),
              to: iso(q.to),
              source: result.source,
              rawFrom: iso(result.rawFrom),
              uniquesFrom: result.uniquesFrom === null ? null : iso(result.uniquesFrom),
              rollupFrom: result.rollupFrom === null ? null : iso(result.rollupFrom),
              rows: result.rows,
            })
          : fail("bucket_not_found", `Bucket "${q.bucket}" does not exist`);
      } catch (err) {
        const scan = rawScanErrorInfo(err);
        if (scan) return fail(scan.code, scan.message);
        throw err;
      }
    },

    async properties(caller, q) {
      const denied = await queryBucket(caller, q.bucket, "GET /props");
      if (denied) return { ok: false, error: denied };
      if (!NAME_RE.test(q.name)) return fail("invalid_query", "name is not a valid event name");
      const rangeProblem = timeRangeProblem(q.from, q.to);
      if (rangeProblem) return fail("invalid_query", rangeProblem);
      const whereProblem = validWhere(q.where);
      if (whereProblem) return fail("invalid_query", whereProblem);
      const limit = validLimit(q.limit, 25, 100);
      if (limit === null) return fail("invalid_query", "limit must be a whole number from 1 to 100");
      try {
        const result = await bucketStub(q.bucket).propKeys({ name: q.name, where: q.where ?? [], from: q.from, to: q.to, limit });
        return result
          ? ok({
              name: q.name,
              where: whereJson(q.where),
              from: iso(q.from),
              to: iso(q.to),
              source: "raw",
              rawFrom: iso(result.rawFrom),
              keys: result.keys,
            })
          : fail("bucket_not_found", `Bucket "${q.bucket}" does not exist`);
      } catch (err) {
        const scan = rawScanErrorInfo(err);
        if (scan) return fail(scan.code, scan.message);
        throw err;
      }
    },
  };

  return { manage, ingest, query };
}
