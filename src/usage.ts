/** The month usage is counted over, as "2026-12". */
export const USAGE_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** At most this many buckets are asked for their usage at once. */
export const USAGE_RPC_CONCURRENCY = 20;

/** Which buckets a usage report reads: every live bucket, or only one owner's. */
export type UsageScope = { kind: "global" } | { kind: "owner"; owner: string };

/** At most this many times a report reads usage again because a bucket deletion moved it meanwhile. */
export const USAGE_STABLE_ATTEMPTS = 5;

/**
 * The registry's view for a month: each registered bucket's owner, and deleted buckets' events by
 * owner. `counted` is the subset of `buckets` read live; a bucket whose deletion has already moved
 * its totals to `retired` is left out, so it is not counted twice. Without it, every bucket is read.
 * `version` changes whenever a deletion moves usage; a source without one is read only once.
 */
export interface UsageOwnership {
  buckets: Record<string, string>;
  counted?: Record<string, string>;
  retired: Record<string, number>;
  version?: number;
}

/** What the usage service reads. `null` from `bucketUsage` is a bucket with no stored data yet. */
export interface UsageSource {
  ownership(month: string, scope: UsageScope): Promise<UsageOwnership>;
  bucketUsage(bucket: string, month: string): Promise<number | null>;
}

/** A live bucket's events in the month. */
export interface UsageBucketCount {
  bucket: string;
  owner: string;
  events: number;
}

/** An owner's events in the month: live buckets and retired ones together, with the retired part separate. */
export interface UsageOwnerTotal {
  owner: string;
  events: number;
  retired: number;
}

/**
 * Monthly usage in a scope. `buckets` is sorted by bucket name; `owners` by events descending and
 * then owner. Owners with only retired usage are included, as are live owners whose count is zero.
 */
export interface MonthlyUsageReport {
  month: string;
  buckets: UsageBucketCount[];
  owners: UsageOwnerTotal[];
  /** The ownership version the report was read at, when the source has one. */
  version?: number;
}

/**
 * Reads monthly usage independently of the HTTP API. Aggregation is O(B + R) for B bucket rows
 * and R retired-owner rows in scope, not owners times buckets: ownership is read once, each live
 * bucket in scope is asked at most once, and counts are accumulated into their owner in one pass.
 * At most `concurrency` bucket reads are open at a time. A bucket with no stored data counts as
 * zero; a failing bucket read fails the report with that error rather than being counted as zero.
 * When the ownership version changes while buckets are read, a deletion moved usage from live to
 * retired meanwhile, so the report is read again, up to USAGE_STABLE_ATTEMPTS times.
 */
export class UsageService {
  private readonly concurrency: number;

  constructor(
    private readonly source: UsageSource,
    concurrency = USAGE_RPC_CONCURRENCY,
  ) {
    this.concurrency = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1;
  }

  async report(month: string, scope: UsageScope): Promise<MonthlyUsageReport> {
    if (!USAGE_MONTH_RE.test(month)) throw new TypeError("month must look like 2026-12");
    const inScope = (owner: string) => scope.kind === "global" || owner === scope.owner;
    let ownership = await this.source.ownership(month, scope);
    let live: [string, string][] = [];
    let counts: number[] = [];
    for (let attempt = 1; ; attempt++) {
      live = Object.entries(ownership.counted ?? ownership.buckets)
        .filter(([, owner]) => inScope(owner))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      counts = await mapBounded(live, this.concurrency, async ([bucket]) => (await this.source.bucketUsage(bucket, month)) ?? 0);
      if (ownership.version === undefined) break;
      const after = await this.source.ownership(month, scope);
      if (after.version === ownership.version) break;
      if (attempt >= USAGE_STABLE_ATTEMPTS) throw new Error("Usage accounting kept changing while it was read");
      ownership = after;
    }

    const totals = new Map<string, UsageOwnerTotal>();
    for (const [owner, retired] of Object.entries(ownership.retired)) {
      if (inScope(owner)) totals.set(owner, { owner, events: retired, retired });
    }
    const buckets = live.map(([bucket, owner], i) => {
      const events = counts[i]!;
      const total = totals.get(owner);
      if (total) total.events += events;
      else totals.set(owner, { owner, events, retired: 0 });
      return { bucket, owner, events };
    });
    if (scope.kind === "owner" && !totals.has(scope.owner)) totals.set(scope.owner, { owner: scope.owner, events: 0, retired: 0 });
    const owners = [...totals.values()].sort((x, y) => y.events - x.events || x.owner.localeCompare(y.owner));
    return ownership.version === undefined ? { month, buckets, owners } : { month, buckets, owners, version: ownership.version };
  }
}

/** The registry object usage is read from. */
export interface UsageRegistryReader {
  usageOwners(month: string, owner?: string): Promise<UsageOwnership>;
}

/** The bucket object usage is read from. */
export interface UsageBucketReader {
  usage(month: string): Promise<number | null>;
}

/** A namespace of objects addressed by name, parameterized by the id type the runtime uses. */
export interface UsageObjectNamespace<Id, T> {
  idFromName(name: string): Id;
  get(id: Id): T;
}

/** The service over the worker's registry and bucket objects. */
export function createUsageService<Id>(
  registryNamespace: UsageObjectNamespace<Id, UsageRegistryReader>,
  bucketNamespace: UsageObjectNamespace<Id, UsageBucketReader>,
  concurrency = USAGE_RPC_CONCURRENCY,
): UsageService {
  const registry = registryNamespace.get(registryNamespace.idFromName("registry"));
  return new UsageService(
    {
      ownership: (month, scope) => registry.usageOwners(month, scope.kind === "owner" ? scope.owner : undefined),
      bucketUsage: (bucket, month) => bucketNamespace.get(bucketNamespace.idFromName(bucket)).usage(month),
    },
    concurrency,
  );
}

/**
 * Runs `read` for every item in order with at most `limit` open at once. The first failure stops
 * new reads and is thrown as-is once the reads already open have settled.
 */
async function mapBounded<T, R>(items: readonly T[], limit: number, read: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  let failure: unknown;
  const lane = async () => {
    while (!failed) {
      const i = next++;
      if (i >= items.length) return;
      try {
        out[i] = await read(items[i]!);
      } catch (err) {
        if (!failed) {
          failed = true;
          failure = err;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => lane()));
  if (failed) throw failure;
  return out;
}
