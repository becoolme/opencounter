import type { Env } from "./env";
import type { McpScope } from "./mcp";
import type { Grant, GrantResource } from "./oauth";
import type { Registry } from "./registry";
import type { KeyScope } from "./store";

type RegistryStub = DurableObjectStub<Registry>;

const owned = (owner: string | undefined) => (owner ? { owner } : {});

/** The projects and buckets of `scope` that exist now, with the generation consent names. */
export async function identifyResources(
  registry: RegistryStub,
  scope: KeyScope,
  owner?: string,
): Promise<{ projects: GrantResource[]; buckets: GrantResource[] }> {
  const tenant = owner || undefined;
  const [buckets, projects] = await Promise.all([registry.list(tenant), registry.listProjects(tenant)]);
  return {
    projects: scope.projects.flatMap((name) => {
      const p = projects.find((x) => x.name === name);
      return p ? [{ n: name, g: p.generation }] : [];
    }),
    buckets: scope.buckets.flatMap((name) => {
      const b = buckets.find((x) => x.name === name);
      return b ? [{ n: name, g: b.generation }] : [];
    }),
  };
}

/**
 * What a grant reaches now, or null when it lapsed. Specific projects and buckets must still be
 * the generations consent named; a key-backed grant also ends when its key does. Projects keep
 * their changing bucket list, while an all-projects grant keeps covering new resources.
 */
export async function resolveGrant(grant: Grant, env: Env): Promise<McpScope | null> {
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
  const access = grant.a === "manage" ? "manage" : "read";

  if (grant.kind === "all") {
    if (!grant.h) return { kind: "all", access, ...owned(grant.o) };
    const use = await registry.useAllKey(grant.h);
    if (!use || use.key.scope) return null;
    return { kind: "all", access, ...owned(use.owner) };
  }

  if (grant.kind === "multi") {
    let owner = grant.o ?? "";
    if (grant.h) {
      const use = await registry.useAllKey(grant.h);
      if (!use) return null;
      owner = use.owner;
    }
    const tenant = owner || undefined;
    const [buckets, projects] = await Promise.all([registry.list(tenant), registry.listProjects(tenant)]);
    const liveProjects = projects.filter((p) => (grant.pj ?? []).some((r) => r.n === p.name && r.g === p.generation));
    const explicit = new Set(
      (grant.bk ?? []).flatMap((r) => {
        const b = buckets.find((x) => x.name === r.n && x.generation === r.g);
        return b ? [r.n] : [];
      }),
    );
    const reach = new Set(explicit);
    for (const p of liveProjects) for (const b of p.buckets) reach.add(b);
    if (!liveProjects.length && !explicit.size) return null;
    return { kind: "multi", projects: liveProjects.map((p) => p.name), buckets: [...reach], access, ...owned(owner) };
  }

  if (grant.kind === "bucket") {
    const stub = env.BUCKET.get(env.BUCKET.idFromName(grant.name));
    if (grant.h && !(await stub.useApiKey(grant.h))) return null;
    const current = await registry.getBucket(grant.name);
    if (!current || current.generation !== grant.g || (grant.o && current.owner !== grant.o)) return null;
    if (!grant.h && !(await stub.info())) return null;
    return { kind: "bucket", name: grant.name, access };
  }

  if (grant.h && !(await registry.useProjectKey(grant.name, grant.h))) return null;
  const [current, owners] = await Promise.all([registry.getProject(grant.name), registry.ownerOf(grant.name)]);
  if (!current || current.generation !== grant.g || (grant.o && owners.project !== grant.o)) return null;
  return { kind: "project", name: grant.name, buckets: current.buckets, access };
}
