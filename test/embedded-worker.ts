// Minimal host Worker used by the Core end-to-end tests. It never proxies the standalone
// OpenCounter HTTP API: every operation below goes through the typed Core facade directly.
import { createCore, ownerAdmin, systemAdmin, type CoreBindings, type CoreEventBatchInput, type CoreIngestContext, type Interval } from "opencounter/core";
import { Bucket, Registry } from "opencounter/core/objects";

export { Bucket, Registry };

const json = (body: unknown, status = 200) => Response.json(body, { status });

function caller(request: Request) {
  const owner = request.headers.get("x-test-owner");
  return owner ? ownerAdmin(owner) : systemAdmin();
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const parsed: unknown = await request.json().catch(() => ({}));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const core = createCore(env);
    const who = caller(request);

    const bucketWrite = /^\/core\/buckets\/([a-z0-9][a-z0-9-]{0,62})$/.exec(path);
    if (bucketWrite && request.method === "PUT") {
      const input = await body(request);
      return json(await core.manage.createBucket(who, {
        name: bucketWrite[1]!,
        ...(typeof input.project === "string" ? { project: input.project } : {}),
      }));
    }
    if (path === "/core/buckets" && request.method === "GET") return json(await core.manage.listBuckets(who));

    const retention = /^\/core\/buckets\/([a-z0-9][a-z0-9-]{0,62})\/retention$/.exec(path);
    if (retention && request.method === "GET") return json(await core.manage.getBucketRetention(who, retention[1]!));
    if (retention && request.method === "PUT") {
      return json(await core.manage.setBucketRetention(who, retention[1]!, await body(request)));
    }

    const keys = /^\/core\/buckets\/([a-z0-9][a-z0-9-]{0,62})\/ingest-keys(?:\/([a-z0-9_]+))?$/.exec(path);
    if (keys && request.method === "GET") return json(await core.manage.listIngestKeys(who, keys[1]!));
    if (keys && keys[2] === "rotate" && request.method === "POST") return json(await core.manage.rotateIngestKeys(who, keys[1]!, await body(request)));
    if (keys && !keys[2] && request.method === "POST") return json(await core.manage.createIngestKey(who, keys[1]!, await body(request)));
    if (keys?.[2] && request.method === "DELETE") return json(await core.manage.deleteIngestKey(who, keys[1]!, keys[2]));

    const projectWrite = /^\/core\/projects\/([a-z0-9][a-z0-9-]{0,62})$/.exec(path);
    if (projectWrite && request.method === "PUT") {
      const input = await body(request);
      return json(await core.manage.putProject(who, {
        name: projectWrite[1]!,
        buckets: Array.isArray(input.buckets) ? (input.buckets as string[]) : [],
      }));
    }
    if (path === "/core/projects" && request.method === "GET") return json(await core.manage.listProjects(who));

    if (path === "/core/ingest" && request.method === "POST") {
      const input = await body(request);
      if (typeof input.key !== "string") return json({ error: "key is required" }, 400);
      return json(await core.ingest.recordBatch(
        input.key,
        (input.batch ?? input.events) as CoreEventBatchInput,
        (input.context ?? {}) as CoreIngestContext,
      ));
    }

    const series = /^\/core\/series\/([a-z0-9][a-z0-9-]{0,62})$/.exec(path);
    if (series && request.method === "GET") {
      return json(await core.query.series(who, {
        bucket: series[1]!,
        name: url.searchParams.get("name"),
        from: Number(url.searchParams.get("from")),
        to: Number(url.searchParams.get("to")),
        interval: (url.searchParams.get("interval") ?? "1h") as Interval,
      }));
    }

    const summaries = /^\/core\/summaries\/([a-z0-9][a-z0-9-]{0,62})$/.exec(path);
    if (summaries && request.method === "GET") {
      return json(await core.query.summaries(who, {
        bucket: summaries[1]!,
        from: Number(url.searchParams.get("from")),
        to: Number(url.searchParams.get("to")),
        limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
      }));
    }

    const recent = /^\/core\/recent\/([a-z0-9][a-z0-9-]{0,62})$/.exec(path);
    if (recent && request.method === "GET") {
      return json(await core.query.recent(who, {
        bucket: recent[1]!,
        name: url.searchParams.get("name"),
        limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
      }));
    }

    const breakdown = /^\/core\/breakdown\/([a-z0-9][a-z0-9-]{0,62})$/.exec(path);
    if (breakdown && request.method === "GET") {
      const name = url.searchParams.get("name") ?? "";
      const property = url.searchParams.get("property");
      return json(await core.query.breakdown(who, {
        bucket: breakdown[1]!,
        name,
        from: Number(url.searchParams.get("from")),
        to: Number(url.searchParams.get("to")),
        ...(property ? { by: { property } } : { by: "reason" as const }),
      }));
    }

    const properties = /^\/core\/properties\/([a-z0-9][a-z0-9-]{0,62})$/.exec(path);
    if (properties && request.method === "GET") {
      return json(await core.query.properties(who, {
        bucket: properties[1]!,
        name: url.searchParams.get("name") ?? "",
        from: Number(url.searchParams.get("from")),
        to: Number(url.searchParams.get("to")),
      }));
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<CoreBindings>;
