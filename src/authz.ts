import type { Access } from "./store";

/** A caller confined to nothing: the self-hosted owner, or the deployment as a whole. */
export interface SystemTenancy {
  kind: "system";
}

/** A caller confined to one owner's namespace. */
export interface OwnerTenancy {
  kind: "owner";
  owner: string;
}

/**
 * Whether a caller reaches every owner or only one. Keeping this as a discriminated union makes
 * the two admin meanings explicit: there is no optional owner whose absence a route can forget.
 */
export type Tenancy = SystemTenancy | OwnerTenancy;

/** A tenancy confined to nothing. Constructing it makes a system-wide reach an explicit choice. */
export function systemTenancy(): SystemTenancy {
  return { kind: "system" };
}

/** The tenancy of one owner. Owner ids are non-empty; the empty owner is the system namespace. */
export function ownerTenancy(owner: string): OwnerTenancy {
  if (!owner) throw new Error("ownerTenancy requires a non-empty owner");
  return { kind: "owner", owner };
}

/** The tenancy a stored owner names: the empty owner is the system namespace's storage encoding. */
export const tenancyForStoredOwner = (owner: string): Tenancy => (owner ? ownerTenancy(owner) : systemTenancy());

/** The owner a tenancy is confined to, or null when it is system-wide. */
export function tenancyOwner(tenancy: Tenancy): string | null {
  switch (tenancy.kind) {
    case "owner":
      return tenancy.owner;
    case "system":
      return null;
    default:
      return assertNever(tenancy);
  }
}

/** What the legacy optional owner meant: empty or absent was unrestricted, not owner-scoped. */
const legacyTenancy = (owner: string | undefined): Tenancy => tenancyForStoredOwner(owner ?? "");

/**
 * Who is calling. The admin token and all-scope keys carry an explicit tenancy. A key reads
 * (`read`) or also changes (`manage`) its bucket, its project and that project's buckets, or,
 * all-scope, everything its tenancy reaches. An all-scope key limited to some projects and buckets
 * is `multi`: `buckets` is what it reaches now, its own buckets and those its projects hold.
 */
export type Principal =
  | { kind: "admin"; tenancy: Tenancy }
  | { kind: "all"; access: Access; tenancy: Tenancy }
  | { kind: "multi"; projects: string[]; buckets: string[]; access: Access; tenancy: Tenancy }
  | { kind: "bucket"; name: string; access: Access }
  | { kind: "project"; name: string; buckets: string[]; access: Access };

/** The principal kinds a key or OAuth grant can use; the admin token is not one over MCP. */
export type KeyPrincipal = Extract<Principal, { kind: "all" | "multi" | "bucket" | "project" }>;

/**
 * The caller shape accepted before tenancy became explicit. Keep accepting it at the embedding
 * boundary so downstream workers can migrate caller by caller instead of in one flag day.
 */
export type LegacyPrincipal =
  | { kind: "admin"; owner?: string }
  | { kind: "all"; access: Access; owner?: string }
  | { kind: "multi"; projects: string[]; buckets: string[]; access: Access; owner?: string }
  | { kind: "bucket"; name: string; access: Access }
  | { kind: "project"; name: string; buckets: string[]; access: Access };

export type PrincipalInput = Principal | LegacyPrincipal;

/** An unrestricted admin caller, such as the admin token itself. */
export function systemAdmin(): Extract<Principal, { kind: "admin" }> {
  return { kind: "admin", tenancy: systemTenancy() };
}

/** An admin caller confined to one owner's buckets, projects, keys and usage. */
export function ownerAdmin(owner: string): Extract<Principal, { kind: "admin" }> {
  return { kind: "admin", tenancy: ownerTenancy(owner) };
}

/** An all-scope key, unrestricted or owner-scoped through `tenancy`. */
export function allKey(access: Access, tenancy: Tenancy): Extract<Principal, { kind: "all" }> {
  return { kind: "all", access, tenancy };
}

/** An all-scope key limited to the projects and buckets named here. */
export function multiKey(projects: string[], buckets: string[], access: Access, tenancy: Tenancy): Extract<Principal, { kind: "multi" }> {
  return { kind: "multi", projects, buckets, access, tenancy };
}

function assertNever(x: never): never {
  throw new Error(`Unexpected principal kind: ${JSON.stringify(x)}`);
}

/** Normalizes the compatibility shape once, at the boundary; everything inside uses `Principal`. */
export function normalizePrincipal(input: PrincipalInput): Principal {
  switch (input.kind) {
    case "admin":
      return "tenancy" in input ? input : { kind: "admin", tenancy: legacyTenancy(input.owner) };
    case "all":
      return "tenancy" in input ? input : allKey(input.access, legacyTenancy(input.owner));
    case "multi":
      return "tenancy" in input ? input : multiKey(input.projects, input.buckets, input.access, legacyTenancy(input.owner));
    case "bucket":
    case "project":
      return input;
    default:
      return assertNever(input);
  }
}

/**
 * The owner a caller is confined to, or null when it reaches every owner. Bucket and project keys
 * are confined by their resource name instead, so they have no owner filter of their own.
 */
export function ownerConstraint(who: Principal): string | null {
  switch (who.kind) {
    case "admin":
    case "all":
    case "multi":
      return tenancyOwner(who.tenancy);
    case "bucket":
    case "project":
      return null;
    default:
      return assertNever(who);
  }
}

/** The owner new buckets, projects and all-scope keys belong to. */
export const ownerForCreation = (who: Principal): string => ownerConstraint(who) ?? "";

/** Whether the principal's own resource scope covers a bucket, before any owner check. */
export function coversBucket(who: Principal, bucket: string): boolean {
  switch (who.kind) {
    case "admin":
    case "all":
      return true;
    case "multi":
    case "project":
      return who.buckets.includes(bucket);
    case "bucket":
      return who.name === bucket;
    default:
      return assertNever(who);
  }
}

/** Whether the principal's own resource scope covers a project, before any owner check. */
export function coversProject(who: Principal, project: string): boolean {
  switch (who.kind) {
    case "admin":
    case "all":
      return true;
    case "multi":
      return who.projects.includes(project);
    case "project":
      return who.name === project;
    case "bucket":
      return false;
    default:
      return assertNever(who);
  }
}

/** The caller columns in the permission matrix: admins and all-scope keys, system-wide or owner-scoped, then narrower keys. */
export type CallerType = "global-admin" | "owner-admin" | "global-key" | "owner-key" | "multi" | "project" | "bucket";

export function callerType(who: Principal): CallerType {
  switch (who.kind) {
    case "admin":
      return tenancyOwner(who.tenancy) === null ? "global-admin" : "owner-admin";
    case "all":
      return tenancyOwner(who.tenancy) === null ? "global-key" : "owner-key";
    case "multi":
      return "multi";
    case "project":
      return "project";
    case "bucket":
      return "bucket";
    default:
      return assertNever(who);
  }
}

/** The credential strength a matrix cell asks for. */
export type AccessRequirement = "admin" | "manage" | "read" | "never";

type MatrixRow = Record<CallerType, AccessRequirement>;
type RetentionRows = { read: MatrixRow; write: MatrixRow };
type ResourceRules = Partial<Record<"list" | "create" | "read" | "update" | "delete" | "usage", MatrixRow>> & { retention?: RetentionRows };

export type AuthzResource = "bucket" | "project" | "global" | "usage";
export type AuthzOperation = "list" | "create" | "read" | "update" | "delete" | "usage" | "retention";

const row = (admin: AccessRequirement, key: AccessRequirement, multi: AccessRequirement, project: AccessRequirement, bucket: AccessRequirement): MatrixRow => ({
  "global-admin": admin,
  "owner-admin": admin,
  "global-key": key,
  "owner-key": key,
  multi,
  project,
  bucket,
});

const manage = row("admin", "manage", "manage", "manage", "manage");

/**
 * The shared operation policy. Scope membership and owner isolation are checked beside this table;
 * these rows say which credential strength each caller shape needs for each operation. Read-only
 * keys are further limited to the analytic read endpoints they have always had. Resource retention
 * remains manage-only, while a read-only all-scope key may inspect the global setting.
 */
export const PERMISSION_MATRIX: Record<AuthzResource, ResourceRules> = {
  bucket: {
    list: row("admin", "read", "read", "never", "never"),
    // A bucket key's PUT can only name its own already existing bucket, so it is idempotent there.
    create: row("admin", "manage", "never", "never", "manage"),
    read: row("admin", "read", "read", "read", "read"),
    update: manage,
    delete: row("admin", "manage", "never", "never", "manage"),
    retention: { read: manage, write: manage },
  },
  project: {
    list: row("admin", "read", "read", "never", "never"),
    create: row("admin", "manage", "never", "never", "never"),
    read: row("admin", "read", "read", "read", "never"),
    update: row("admin", "manage", "manage", "manage", "never"),
    delete: row("admin", "manage", "manage", "manage", "never"),
    retention: { read: row("admin", "manage", "manage", "manage", "never"), write: row("admin", "manage", "manage", "manage", "never") },
  },
  global: {
    retention: { read: row("admin", "read", "never", "never", "never"), write: row("admin", "manage", "never", "never", "never") },
  },
  usage: {
    usage: row("admin", "never", "never", "never", "never"),
  },
};

export type PermissionDecision = "allow" | "manage-required" | "forbidden";

/** Looks up one operation in the matrix and applies the caller's credential strength to it. */
export function permissionDecision(who: Principal, resource: AuthzResource, operation: AuthzOperation, retentionMode: keyof RetentionRows = "read"): PermissionDecision {
  const rules = PERMISSION_MATRIX[resource];
  const cells = operation === "retention" ? rules.retention?.[retentionMode] : rules[operation];
  const need = cells?.[callerType(who)] ?? "never";
  if (need === "never") return "forbidden";
  if (need === "admin") return who.kind === "admin" ? "allow" : "forbidden";
  if (need === "manage" && who.kind !== "admin" && who.access !== "manage") return "manage-required";
  return "allow";
}

/** What a read-only key may call within its scope; a manage key may call everything else there too. */
const API_KEY_ACTIONS = new Set(["GET /charts", "POST /charts/data", "GET /names", "GET /monitoring", "GET /series", "GET /breakdown", "GET /props", "GET /property-rollups", "GET /marks", "GET /stats", "GET /compare", "GET /overview", "GET /active", "GET /alerts", "GET /alerts/transitions", "GET /alerts/incidents", "GET /web/report", "GET /web/engagement", "GET /web/dimensions", "GET /web/goals", "GET /web/goals/report", "GET /web/experiments"]);

/** Whether a caller's access allows an endpoint action: everything but a read-only key does, scope aside. */
export function accessAllowsAction(who: Principal, action: string): boolean {
  return who.kind === "admin" || who.access !== "read" || API_KEY_ACTIONS.has(action) || /^GET \/web\/goals\/gl_[a-z0-9]+$/.test(action) || /^GET \/web\/experiments\/ex_[a-z0-9]+(?:\/results)?$/.test(action);
}
