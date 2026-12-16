import { describe, expect, it } from "vitest";
import {
  PERMISSION_MATRIX,
  allKey,
  callerType,
  coversBucket,
  coversProject,
  multiKey,
  normalizePrincipal,
  ownerAdmin,
  ownerConstraint,
  ownerForCreation,
  ownerTenancy,
  permissionDecision,
  systemAdmin,
  systemTenancy,
  type AuthzOperation,
  type AuthzResource,
  type Principal,
} from "../src/authz";

const owner = ownerTenancy("u1");
const system = systemTenancy();

describe("principal tenancy", () => {
  it("makes system-wide and owner-scoped admins explicit", () => {
    expect(systemTenancy()).toEqual({ kind: "system" });
    expect(systemAdmin()).toEqual({ kind: "admin", tenancy: { kind: "system" } });
    expect(ownerAdmin("u1")).toEqual({ kind: "admin", tenancy: { kind: "owner", owner: "u1" } });
    expect(callerType(systemAdmin())).toBe("global-admin");
    expect(callerType(ownerAdmin("u1"))).toBe("owner-admin");
    expect(ownerConstraint(ownerAdmin("u1"))).toBe("u1");
    expect(ownerForCreation(ownerAdmin("u1"))).toBe("u1");
    expect(ownerConstraint(systemAdmin())).toBeNull();
    expect(ownerForCreation(systemAdmin())).toBe("");
    expect(() => ownerAdmin("")).toThrow("non-empty owner");
  });

  it("normalizes the legacy optional-owner shape without changing its meaning", () => {
    expect(normalizePrincipal({ kind: "admin" })).toEqual(systemAdmin());
    expect(normalizePrincipal({ kind: "admin", owner: "" })).toEqual(systemAdmin());
    expect(normalizePrincipal({ kind: "admin", owner: "u1" })).toEqual(ownerAdmin("u1"));
    expect(normalizePrincipal({ kind: "all", access: "read" })).toEqual(allKey("read", system));
    expect(normalizePrincipal({ kind: "all", access: "manage", owner: "u1" })).toEqual(allKey("manage", owner));
    expect(normalizePrincipal({ kind: "multi", projects: ["p"], buckets: ["b"], access: "read", owner: "u1" })).toEqual(multiKey(["p"], ["b"], "read", owner));
    const already = ownerAdmin("u1");
    expect(normalizePrincipal(already)).toBe(already);
  });

  it("checks resource scopes exhaustively", () => {
    const bucket: Principal = { kind: "bucket", name: "b", access: "manage" };
    const project: Principal = { kind: "project", name: "p", buckets: ["b"], access: "manage" };
    const multi = multiKey(["p"], ["x"], "manage", system);
    expect(coversBucket(bucket, "b")).toBe(true);
    expect(coversBucket(bucket, "x")).toBe(false);
    expect(coversBucket(project, "b")).toBe(true);
    expect(coversProject(project, "p")).toBe(true);
    expect(coversProject(project, "other")).toBe(false);
    expect(coversBucket(multi, "x")).toBe(true);
    expect(coversProject(multi, "p")).toBe(true);
    expect(coversBucket(allKey("read", system), "anything")).toBe(true);
    expect(coversProject(ownerAdmin("u1"), "anything")).toBe(true);
  });
});

describe("permission matrix", () => {
  it("covers the shared operations for every caller column", () => {
    const columns = ["global-admin", "owner-admin", "global-key", "owner-key", "multi", "project", "bucket"];
    const operations: (Exclude<AuthzOperation, "retention">)[] = ["list", "create", "read", "update", "delete"];
    for (const resource of ["bucket", "project"] as const) {
      for (const operation of operations) {
        expect(Object.keys(PERMISSION_MATRIX[resource][operation] ?? {}), `${resource} ${operation}`).toEqual(columns);
      }
      expect(Object.keys(PERMISSION_MATRIX[resource].retention?.read ?? {}), `${resource} retention read`).toEqual(columns);
      expect(Object.keys(PERMISSION_MATRIX[resource].retention?.write ?? {}), `${resource} retention write`).toEqual(columns);
    }
    expect(Object.keys(PERMISSION_MATRIX.global.retention?.read ?? {})).toEqual(columns);
    expect(Object.keys(PERMISSION_MATRIX.global.retention?.write ?? {})).toEqual(columns);
    expect(Object.keys(PERMISSION_MATRIX.usage.usage ?? {})).toEqual(columns);
  });

  const readBucket: Principal = { kind: "bucket", name: "b", access: "read" };
  const manageBucket: Principal = { kind: "bucket", name: "b", access: "manage" };
  const readProject: Principal = { kind: "project", name: "p", buckets: ["b"], access: "read" };
  const manageProject: Principal = { kind: "project", name: "p", buckets: ["b"], access: "manage" };
  const cases: [string, Principal, AuthzResource, AuthzOperation, "read" | "write" | undefined, string][] = [
    ["global admins list", systemAdmin(), "bucket", "list", undefined, "allow"],
    ["owner-scoped admins list their namespace", ownerAdmin("u1"), "project", "list", undefined, "allow"],
    ["all-scope keys list", allKey("read", system), "bucket", "list", undefined, "allow"],
    ["multi-resource keys list their reach", multiKey(["p"], ["b"], "read", system), "project", "list", undefined, "allow"],
    ["bucket keys do not list", manageBucket, "bucket", "list", undefined, "forbidden"],
    ["project keys do not list", manageProject, "project", "list", undefined, "forbidden"],

    ["global admins create", systemAdmin(), "bucket", "create", undefined, "allow"],
    ["owner-scoped admins create in their namespace", ownerAdmin("u1"), "project", "create", undefined, "allow"],
    ["manage all-scope keys create", allKey("manage", owner), "bucket", "create", undefined, "allow"],
    ["read all-scope keys cannot create", allKey("read", system), "bucket", "create", undefined, "manage-required"],
    ["multi-resource keys cannot create", multiKey(["p"], ["b"], "manage", system), "bucket", "create", undefined, "forbidden"],
    ["project keys cannot create projects", manageProject, "project", "create", undefined, "forbidden"],

    ["bucket callers read their bucket", readBucket, "bucket", "read", undefined, "allow"],
    ["project callers read their project", readProject, "project", "read", undefined, "allow"],
    ["bucket callers do not read projects as projects", readBucket, "project", "read", undefined, "forbidden"],
    ["multi-resource callers read", multiKey(["p"], ["b"], "read", system), "bucket", "read", undefined, "allow"],

    ["manage bucket callers update", manageBucket, "bucket", "update", undefined, "allow"],
    ["read bucket callers cannot update", readBucket, "bucket", "update", undefined, "manage-required"],
    ["manage project callers update", manageProject, "project", "update", undefined, "allow"],
    ["bucket callers cannot update projects", manageBucket, "project", "update", undefined, "forbidden"],

    ["bucket callers can delete their own bucket", manageBucket, "bucket", "delete", undefined, "allow"],
    ["project callers cannot delete buckets", manageProject, "bucket", "delete", undefined, "forbidden"],
    ["project callers can delete their own project", manageProject, "project", "delete", undefined, "allow"],
    ["multi-resource keys cannot delete buckets", multiKey(["p"], ["b"], "manage", system), "bucket", "delete", undefined, "forbidden"],

    ["admins read usage", systemAdmin(), "usage", "usage", undefined, "allow"],
    ["owner-scoped admins read their usage", ownerAdmin("u1"), "usage", "usage", undefined, "allow"],
    ["keys never read usage", allKey("manage", system), "usage", "usage", undefined, "forbidden"],

    ["read all-scope keys read global retention", allKey("read", system), "global", "retention", "read", "allow"],
    ["read all-scope keys cannot write global retention", allKey("read", system), "global", "retention", "write", "manage-required"],
    ["resource retention needs manage", readBucket, "bucket", "retention", "read", "manage-required"],
    ["manage resource callers write retention", manageProject, "project", "retention", "write", "allow"],
    ["multi-resource keys cannot use global retention", multiKey(["p"], ["b"], "manage", system), "global", "retention", "read", "forbidden"],
  ];

  it.each(cases)("%s", (_name, who, resource, operation, mode, expected) => {
    expect(permissionDecision(who, resource, operation, mode)).toBe(expected);
  });
});
