import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unstable_startWorker } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Runs the worker with callers confined to an owner, as the hosted edition does: `x-test-owner`
 * stands in for a signed-in user, who is the admin of their own buckets and nobody else's.
 */
const ADMIN = "test-admin-token";
let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let base: string;
let stateDir: string;

beforeAll(async () => {
  stateDir = mkdtempSync(join(tmpdir(), "opencounter-tenant-"));
  worker = await unstable_startWorker({
    config: join(import.meta.dirname, "..", "wrangler.jsonc"),
    entrypoint: join(import.meta.dirname, "tenant-worker.ts"),
    bindings: { ADMIN_TOKEN: { type: "plain_text", value: ADMIN } },
    triggers: [],
    dev: { server: { port: 0 }, inspector: false, persist: stateDir, logLevel: "error" },
  } as Parameters<typeof unstable_startWorker>[0]);
  await worker.ready;
  base = String(await worker.url).replace(/\/$/, "");
});

afterAll(async () => {
  await worker?.dispose();
  rmSync(stateDir, { recursive: true, force: true });
});

const as = (owner: string) => (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { "x-test-owner": owner, ...init.headers } });
const admin = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN}`, ...init.headers } });
const withKey = (key: string) => (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });
const u1 = as("u1");
const u2 = as("u2");
const code = async (res: Response) => (((await res.json()) as any).error?.code as string | undefined);
const names = async (res: Response, key: "buckets" | "projects") => (((await res.json()) as any)[key] as { name: string }[]).map((x) => x.name);
const send = (ingestKey: string, n: number) =>
  fetch(`${base}/v1/events`, {
    method: "POST",
    headers: { authorization: `Bearer ${ingestKey}` },
    body: JSON.stringify(Array.from({ length: n }, () => ({ name: "tick" }))),
  });
const put = (body: unknown): RequestInit => ({ method: "PUT", body: JSON.stringify(body) });

describe("owners", () => {
  it("keeps each owner's buckets and projects to themselves, with names unique site-wide", async () => {
    const made = await u1("/v1/buckets/t-web", { method: "PUT" });
    expect(made.status).toBe(201);
    expect((await admin("/v1/buckets/t-admin", { method: "PUT" })).status).toBe(201);

    // A name someone else holds is taken; the rest of their bucket does not exist.
    const taken = await u2("/v1/buckets/t-web", { method: "PUT" });
    expect([taken.status, await code(taken)]).toEqual([409, "bucket_taken"]);
    expect([(await u1("/v1/buckets/t-admin", { method: "PUT" })).status]).toEqual([409]);
    for (const [path, init] of [
      ["/v1/buckets/t-web/names", {}],
      ["/v1/buckets/t-web/overview", {}],
      ["/v1/buckets/t-web/keys", { method: "POST", body: "{}" }],
      ["/v1/buckets/t-web", { method: "DELETE" }],
      ["/v1/buckets/t-admin/names", {}],
    ] as const) {
      const res = await u2(path, init);
      expect([path, res.status, await code(res)]).toEqual([path, 404, "bucket_not_found"]);
    }
    expect((await u1("/v1/buckets/t-admin/names")).status).toBe(404);

    // Lists hold only the caller's own; the admin token sees everyone's.
    expect(await names(await u1("/v1/buckets"), "buckets")).toEqual(["t-web"]);
    expect(await names(await u2("/v1/buckets"), "buckets")).toEqual([]);
    expect(await names(await admin("/v1/buckets"), "buckets")).toEqual(expect.arrayContaining(["t-web", "t-admin"]));

    // Projects: the bucket's own project is taken with it, and another owner's buckets are unknown.
    const intoTheirs = await u2("/v1/buckets/t-api?project=t-web", { method: "PUT" });
    expect([intoTheirs.status, await code(intoTheirs)]).toEqual([409, "project_taken"]);
    expect((await u2("/v1/buckets/t-api", { method: "PUT" })).status).toBe(201);
    const projectTaken = await u2("/v1/projects/t-web", put({ buckets: ["t-api"] }));
    expect([projectTaken.status, await code(projectTaken)]).toEqual([409, "project_taken"]);
    expect(await code(await u2("/v1/projects/t-web"))).toBe("project_not_found");
    const theirs = await u2("/v1/projects/t-mine", put({ buckets: ["t-api", "t-web"] }));
    expect([theirs.status, ((await theirs.json()) as any).error.buckets]).toEqual([400, ["t-web"]]);
    expect((await u1("/v1/projects/t-shop", put({ buckets: ["t-web"] }))).status).toBeLessThan(300);
    expect(await names(await u1("/v1/projects"), "projects")).toEqual(["t-shop"]);
    expect(await names(await u2("/v1/projects"), "projects")).toEqual(["t-api"]);
    expect(await code(await u2("/v1/projects/t-shop/overview"))).toBe("project_not_found");

    // Live views open only on the caller's own buckets.
    const live = (owner: typeof u1, buckets: string[]) => owner("/v1/live/tickets", { method: "POST", body: JSON.stringify({ buckets }) });
    expect((await live(u1, ["t-web"])).status).toBe(201);
    expect(await code(await live(u2, ["t-web"]))).toBe("bucket_not_found");

    // The global retention setting is the owner's own.
    expect((await u1("/v1/settings/retention", put({ raw: 5 }))).status).toBe(200);
    expect(((await (await u1("/v1/settings/retention")).json()) as any).retention.raw).toBe(5);
    expect(((await (await u2("/v1/settings/retention")).json()) as any).retention.raw).toBeUndefined();
    expect(((await (await admin("/v1/settings/retention")).json()) as any).retention.raw).toBeUndefined();
    expect(((await (await u1("/v1/buckets/t-web/retention")).json()) as any).effective.raw).toBe(5);

    // Deleting frees the name for anyone.
    expect((await u1("/v1/buckets/t-web", { method: "DELETE" })).status).toBe(200);
    expect((await u2("/v1/buckets/t-web", { method: "PUT" })).status).toBe(201);
  });

  it("keeps all-scope keys to their owner's buckets", async () => {
    for (const b of ["k-mine", "k-other"]) await (b === "k-mine" ? u1 : u2)(`/v1/buckets/${b}`, { method: "PUT" });
    const created = await u1("/v1/keys", { method: "POST", body: "{}" });
    expect(created.status).toBe(201);
    const { id, key } = (await created.json()) as { id: string; key: string };
    expect((await (await u2("/v1/keys")).json()) as any).toEqual({ keys: [] });
    expect((await u2(`/v1/keys/${id}`, { method: "DELETE" })).status).toBe(404);
    const scoped = await u1("/v1/keys", { method: "POST", body: JSON.stringify({ buckets: ["k-other"] }) });
    expect(await code(scoped)).toBe("bucket_not_found");

    const k = withKey(key);
    expect(await names(await k("/v1/buckets"), "buckets")).toEqual(expect.arrayContaining(["k-mine"]));
    expect(await names(await k("/v1/buckets"), "buckets")).not.toContain("k-other");
    expect((await k("/v1/buckets/k-mine/names")).status).toBe(200);
    expect((await k("/v1/buckets/k-other/names")).status).toBe(404);
    expect((await k("/v1/buckets/t-admin/names")).status).toBe(404);
    expect((await fetch(`${base}/embed/k-mine?key=${key}&name=tick`)).status).toBe(200);
    expect((await fetch(`${base}/embed/k-other?key=${key}&name=tick`)).status).toBe(403);
    const scopedRes = await u1("/v1/keys", { method: "POST", body: JSON.stringify({ buckets: ["k-mine"] }) });
    expect(scopedRes.status).toBe(201);
    const scopedKey = ((await scopedRes.json()) as { key: string }).key;
    expect((await fetch(`${base}/embed/k-mine?key=${scopedKey}&name=tick`)).status).toBe(200);
    // The admin token's own keys still reach everything.
    const adminKey = ((await (await admin("/v1/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    expect((await withKey(adminKey)("/v1/buckets/k-other/names")).status).toBe(200);
    // If a scoped name is deleted and someone else takes it, the key does not follow it across owners.
    expect((await u1("/v1/buckets/k-mine", { method: "DELETE" })).status).toBe(200);
    expect((await u2("/v1/buckets/k-mine", { method: "PUT" })).status).toBe(201);
    expect((await fetch(`${base}/embed/k-mine?key=${scopedKey}&name=tick`)).status).toBe(403);
  });

  it("counts usage per owner", async () => {
    for (const [owner, b] of [[u1, "m-one"], [u2, "m-two"]] as const) {
      const { ingestKey } = (await (await owner(`/v1/buckets/${b}`, { method: "PUT" })).json()) as { ingestKey: string };
      expect((await send(ingestKey, b === "m-one" ? 30 : 4)).status).toBeLessThan(300);
    }
    // Only these tests' buckets received events, so the totals are exact.
    const mine = (await (await u1("/v1/usage")).json()) as any;
    expect(mine.buckets).toContainEqual({ bucket: "m-one", events: 30 });
    expect(mine.buckets.map((b: { bucket: string }) => b.bucket)).not.toContain("m-two");
    expect(mine.events).toBe(30);
    expect(mine.owners).toBeUndefined();
    expect((await u1("/v1/buckets/m-one", { method: "DELETE" })).status).toBe(200);
    const after = (await (await u1("/v1/usage")).json()) as any;
    expect([after.events, after.deleted]).toEqual([30, 30]);
    expect(after.buckets.map((b: { bucket: string }) => b.bucket)).not.toContain("m-one");

    const all = (await (await admin("/v1/usage")).json()) as any;
    expect(all.owners).toEqual(expect.arrayContaining([{ owner: "u1", events: 30 }, { owner: "u2", events: 4 }]));
  });

  it("keeps usage buckets ordered, counts zero buckets and leaves the default owner out", async () => {
    const u3 = as("u3");
    const before = (await (await admin("/v1/usage")).json()) as any;
    const keys = new Map<string, string>();
    for (const b of ["q-zed", "q-alpha", "q-zero"]) {
      const created = (await (await u3(`/v1/buckets/${b}`, { method: "PUT" })).json()) as { ingestKey: string };
      keys.set(b, created.ingestKey);
    }
    expect((await send(keys.get("q-zed")!, 1)).status).toBeLessThan(300);
    expect((await send(keys.get("q-alpha")!, 2)).status).toBeLessThan(300);
    for (const [owner, bucket, n] of [[as("u4"), "r-high", 5], [as("u5"), "r-mid", 4]] as const) {
      const created = (await (await owner(`/v1/buckets/${bucket}`, { method: "PUT" })).json()) as { ingestKey: string };
      expect((await send(created.ingestKey, n)).status).toBeLessThan(300);
    }

    const mine = (await (await u3("/v1/usage")).json()) as any;
    expect(mine.events).toBe(3);
    expect(mine.deleted).toBe(0);
    expect(mine.owners).toBeUndefined();
    expect(mine.buckets).toEqual([
      { bucket: "q-alpha", events: 2 },
      { bucket: "q-zed", events: 1 },
      { bucket: "q-zero", events: 0 },
    ]);

    expect((await u3("/v1/buckets/q-zed", { method: "DELETE" })).status).toBe(200);
    const after = (await (await u3("/v1/usage")).json()) as any;
    expect(after.events).toBe(3);
    expect(after.deleted).toBe(1);
    expect(after.buckets).toEqual([
      { bucket: "q-alpha", events: 2 },
      { bucket: "q-zero", events: 0 },
    ]);

    // The admin token's own default-owner total does not include another owner's events,
    // while its owners list does.
    const all = (await (await admin("/v1/usage")).json()) as any;
    expect(all.events).toBe(before.events);
    expect(all.owners).toContainEqual({ owner: "u3", events: 3 });
    expect(all.owners.map((o: { owner: string }) => o.owner).filter((owner: string) => ["u3", "u4", "u5"].includes(owner))).toEqual(["u4", "u5", "u3"]);
  });

  it("still accepts the legacy optional-owner caller at the handleRequest boundary", async () => {
    const legacy = (path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, { ...init, headers: { "x-test-legacy-owner": "legacy-u", ...init.headers } });
    expect((await legacy("/v1/buckets/legacy-owned", { method: "PUT" })).status).toBe(201);
    expect(await names(await legacy("/v1/buckets"), "buckets")).toEqual(["legacy-owned"]);
    expect((await u1("/v1/buckets/legacy-owned/names")).status).toBe(404);
  });

  it("keeps active visitor reads inside the caller's owner", async () => {
    const one = (await (await u1("/v1/buckets/t-active-one", { method: "PUT" })).json()) as { ingestKey: string };
    const two = (await (await u2("/v1/buckets/t-active-two", { method: "PUT" })).json()) as { ingestKey: string };
    const pv = (key: string) =>
      fetch(`${base}/v1/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({ name: "$pv", ip: "203.0.113.7", props: { page: "/owner" } }),
      });
    expect((await pv(one.ingestKey)).status).toBe(202);
    expect((await pv(two.ingestKey)).status).toBe(202);

    const mine = await u1("/v1/buckets/t-active-one/active?window=5m");
    expect(mine.status).toBe(200);
    expect(await mine.json()).toMatchObject({ activeVisitors: 1, pageviews: 1, pages: { rows: [{ path: "/owner", visitors: 1 }] } });
    const denied = await u2("/v1/buckets/t-active-one/active?window=5m");
    expect([denied.status, await code(denied)]).toEqual([404, "bucket_not_found"]);
    const overview = await u2("/v1/buckets/t-active-one/overview?range=24h");
    expect([overview.status, await code(overview)]).toEqual([404, "bucket_not_found"]);
    // A read key scoped to the bucket works; the owner's key does not reach another owner.
    const readKey = ((await (await u1("/v1/buckets/t-active-one/keys", { method: "POST", body: "{}" })).json()) as { key: string }).key;
    expect((await withKey(readKey)("/v1/buckets/t-active-one/active?window=5m")).status).toBe(200);
    expect((await withKey(readKey)("/v1/buckets/t-active-two/active?window=5m")).status).toBe(401);
  });

  it("serves the dashboard signed in, without a token", async () => {
    const signed = await (await u1("/dashboard")).text();
    expect(signed).toContain('const SESSION = {"who":"u1@example.com","signIn":"/signin","signOut":"/signout","limit":100};');
    const plain = await (await fetch(`${base}/dashboard`)).text();
    expect(plain).toContain("const SESSION = null;");
  });

  it("lets a signed-in owner grant MCP access to their own buckets only", async () => {
    for (const [owner, b] of [[u1, "o-mine"], [u2, "o-theirs"]] as const) expect((await owner(`/v1/buckets/${b}`, { method: "PUT" })).status).toBe(201);
    const reg = await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "T", redirect_uris: ["http://127.0.0.1:3000/callback"] }) });
    const { client_id } = (await reg.json()) as { client_id: string };
    const verifier = "w".repeat(43);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const redirect = "http://127.0.0.1:3000/callback";
    const q = { response_type: "code", client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "s", resource: `${base}/mcp` };
    // Signed in, the page skips the key and goes straight to the owner's own buckets.
    const page = await (await u1(`/oauth/authorize?${new URLSearchParams(q)}`)).text();
    expect(page).toContain('name="bucket" value="o-mine"');
    expect(page).not.toContain("o-theirs");
    expect(page).not.toContain('name="credential"');
    expect(page).not.toContain(ADMIN);
    const submit = (extra: Record<string, string>) =>
      u1("/oauth/authorize", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...q, decision: "allow", step: "pick", ...extra }) });
    // Someone else's bucket is not on offer, so picking it shows the page again.
    expect((await submit({ bucket: "o-theirs" })).status).toBe(200);
    const res = await submit({ all: "1" });
    expect(res.status).toBe(302);
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const tok = (await (await fetch(`${base}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier, client_id }) })).json()) as { access_token: string };
    const rpc = async (name: string, args: unknown) =>
      ((await (await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()) as any).result;
    // "All projects" granted by an owner means all of theirs.
    expect((await rpc("list_events", { bucket: "o-mine" })).isError).toBeFalsy();
    expect((await rpc("list_events", { bucket: "o-theirs" })).isError).toBe(true);

    // A grant to one bucket dies with it, even when another owner then takes the same name.
    const one = await submit({ bucket: "o-mine" });
    expect(one.status).toBe(302);
    const oneCode = new URL(one.headers.get("location")!).searchParams.get("code")!;
    const oneTok = (await (await fetch(`${base}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: oneCode, redirect_uri: redirect, code_verifier: verifier, client_id }) })).json()) as { access_token: string };
    const ping = () => fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${oneTok.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) });
    expect((await ping()).status).toBe(200);
    expect((await u1("/v1/buckets/o-mine", { method: "DELETE" })).status).toBe(200);
    expect((await u2("/v1/buckets/o-mine", { method: "PUT" })).status).toBe(201);
    expect((await ping()).status).toBe(401);
  });
});

describe("usage reporting", () => {
  const DAY = 86_400_000;

  it("reports opt-in daily receipt usage, including late imports, and unavailable history as null", async () => {
    const u = as("usage-daily");
    const { ingestKey } = (await (await u("/v1/buckets/u-daily", { method: "PUT" })).json()) as { ingestKey: string };
    expect((await send(ingestKey, 3)).status).toBeLessThan(300);
    // An old event timestamp still counts on the UTC day it was received.
    const oldTs = new Date(Date.now() - 10 * DAY).toISOString();
    expect((await u("/v1/buckets/u-daily/import", { method: "POST", body: JSON.stringify([{ name: "tick", ts: oldTs }]) })).status).toBe(200);
    const month = new Date().toISOString().slice(0, 7);
    const today = new Date().toISOString().slice(0, 10);

    const plain = (await (await u(`/v1/usage?month=${month}`)).json()) as any;
    expect(plain.events).toBe(4);
    expect(plain).not.toHaveProperty("daily");
    expect(plain).not.toHaveProperty("projects");
    expect(plain).not.toHaveProperty("unallocated");

    const body = (await (await u(`/v1/usage?month=${month}&daily=1`)).json()) as any;
    expect(body.events).toBe(4);
    expect(body.daily).toMatchObject({ events: 4, unallocated: 0 });
    expect(body.daily.availableFrom).not.toBeNull();
    expect(body.daily.days.find((d: any) => d.day === today)).toEqual({ day: today, events: 4 });
    // Days before tracking began are null, not zero.
    for (const d of body.daily.days) if (d.day < today) expect(d.events).toBeNull();
    const row = body.daily.buckets.find((b: any) => b.bucket === "u-daily");
    expect(row).toMatchObject({ events: 4, unallocated: 0 });
    expect(row.days.find((d: any) => d.day === today)).toEqual({ day: today, events: 4 });
    expect(body.daily.days.reduce((n: number, d: any) => n + (d.events ?? 0), 0) + body.daily.unallocated).toBe(4);

    // A month before any instrumentation has no daily rows: null days, not zeroes.
    const old = (await (await u("/v1/usage?month=2001-01&daily=1")).json()) as any;
    expect(old.events).toBe(0);
    expect(old.daily.days.every((d: any) => d.events === null)).toBe(true);
    expect(old.daily.unallocated).toBe(0);
    expect(old.daily.buckets[0]).toMatchObject({ bucket: "u-daily", events: 0, unallocated: 0 });
    expect(old.daily.buckets[0].days.every((d: any) => d.events === null)).toBe(true);
  });

  it("groups usage by current project, reattributes moved buckets and reconciles deleted buckets", async () => {
    const u = as("usage-proj");
    const { ingestKey: webKey } = (await (await u("/v1/buckets/u-web?project=usage-shop", { method: "PUT" })).json()) as { ingestKey: string };
    const { ingestKey: iosKey } = (await (await u("/v1/buckets/u-ios?project=usage-shop", { method: "PUT" })).json()) as { ingestKey: string };
    await send(webKey, 5);
    await send(iosKey, 2);
    const month = new Date().toISOString().slice(0, 7);
    const today = new Date().toISOString().slice(0, 10);

    const grouped = (await (await u(`/v1/usage?month=${month}&by=project`)).json()) as any;
    expect(grouped.events).toBe(7);
    expect(grouped.projects).toEqual([
      {
        project: "usage-shop",
        events: 7,
        buckets: [{ bucket: "u-ios", events: 2 }, { bucket: "u-web", events: 5 }],
      },
    ]);
    expect(grouped.unallocated).toBe(0);
    expect(grouped.projects[0]).not.toHaveProperty("days");

    // Moving the bucket moves its whole month's usage to the new project.
    expect((await u("/v1/projects/usage-apps", put({ buckets: ["u-web"] }))).status).toBe(201);
    const moved = (await (await u(`/v1/usage?month=${month}&by=project`)).json()) as any;
    expect(moved.projects.map((p: any) => [p.project, p.events])).toEqual([["usage-apps", 5], ["usage-shop", 2]]);
    expect(moved.unallocated).toBe(0);

    // Deleting a bucket keeps its monthly and daily usage, outside any project.
    expect((await u("/v1/buckets/u-web", { method: "DELETE" })).status).toBe(200);
    const after = (await (await u(`/v1/usage?month=${month}&by=project&daily=1`)).json()) as any;
    expect(after).toMatchObject({ events: 7, deleted: 5, unallocated: 5 });
    expect(after.buckets).toEqual([{ bucket: "u-ios", events: 2 }]);
    expect(after.projects.map((p: any) => [p.project, p.events])).toEqual([["usage-shop", 2]]);
    expect(after.projects[0].days.find((d: any) => d.day === today)).toEqual({ day: today, events: 2 });

    expect(after.daily.events).toBe(7);
    expect(after.daily.days.find((d: any) => d.day === today)).toEqual({ day: today, events: 7 });
    expect(after.daily.unallocated).toBe(0);
    expect(after.daily.buckets).toEqual([
      expect.objectContaining({ bucket: "u-ios", events: 2, unallocated: 0 }),
    ]);
    expect(after.daily.deleted).toMatchObject({ events: 5, unallocated: 0 });
    expect(after.daily.deleted.days.find((d: any) => d.day === today)).toEqual({ day: today, events: 5 });
    expect(after.daily.days.reduce((n: number, d: any) => n + (d.events ?? 0), 0) + after.daily.unallocated).toBe(7);
  });

  it("keeps breakdowns to the caller's owner and rejects another owner", async () => {
    const a = as("usage-iso-a");
    const b = as("usage-iso-b");
    const { ingestKey: keyA } = (await (await a("/v1/buckets/u-iso-a", { method: "PUT" })).json()) as { ingestKey: string };
    const { ingestKey: keyB } = (await (await b("/v1/buckets/u-iso-b", { method: "PUT" })).json()) as { ingestKey: string };
    await send(keyA, 3);
    await send(keyB, 4);
    const month = new Date().toISOString().slice(0, 7);

    const mine = (await (await a(`/v1/usage?month=${month}&daily=1&by=project`)).json()) as any;
    expect(mine.events).toBe(3);
    expect(mine.buckets.map((x: any) => x.bucket)).toEqual(["u-iso-a"]);
    expect(mine.projects.map((p: any) => p.project)).toEqual(["u-iso-a"]);
    expect(mine.daily.buckets.map((x: any) => x.bucket)).toEqual(["u-iso-a"]);
    expect(mine.owners).toBeUndefined();

    const denied = await a(`/v1/usage?month=${month}&owner=usage-iso-b&daily=1`);
    expect([denied.status, await code(denied)]).toEqual([403, "forbidden"]);
    expect((await a(`/v1/usage?month=${month}&owner=usage-iso-a`)).status).toBe(200);

    // The unscoped admin can select one owner without receiving the others' buckets.
    const other = (await (await admin(`/v1/usage?month=${month}&owner=usage-iso-b&daily=1&by=project`)).json()) as any;
    expect(other.events).toBe(4);
    expect(other.buckets.map((x: any) => x.bucket)).toEqual(["u-iso-b"]);
    expect(other.projects.map((p: any) => p.project)).toEqual(["u-iso-b"]);
    expect(other.daily.buckets.map((x: any) => x.bucket)).toEqual(["u-iso-b"]);
    expect(other.owners).toContainEqual({ owner: "usage-iso-b", events: 4 });

    expect((await a(`/v1/usage?daily=maybe`)).status).toBe(400);
    expect((await a(`/v1/usage?by=week`)).status).toBe(400);
  });
});

describe("idempotency isolation", () => {
  it("scopes keys to each owner's bucket", async () => {
    const a = as("idem-owner-a");
    const b = as("idem-owner-b");
    const { ingestKey: keyA } = (await (await a("/v1/buckets/idem-a", { method: "PUT" })).json()) as { ingestKey: string };
    const { ingestKey: keyB } = (await (await b("/v1/buckets/idem-b", { method: "PUT" })).json()) as { ingestKey: string };
    const send = (key: string, body: unknown) =>
      fetch(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
    const job = { name: "job", value: 10, idempotencyKey: "shared-key" };
    expect(await (await send(keyA, job)).json()).toMatchObject({ accepted: 1, duplicates: 0 });
    expect(await (await send(keyB, job)).json()).toMatchObject({ accepted: 1, duplicates: 0 });
    expect(await (await send(keyA, job)).json()).toMatchObject({ accepted: 0, duplicates: 1 });

    const total = async (user: ReturnType<typeof as>, bucket: string) =>
      ((await (await user(`/v1/buckets/${bucket}/series?name=job&interval=1h&range=24h`)).json()) as { summary: { total: number } }).summary
        .total;
    expect(await total(a, "idem-a")).toBe(1);
    expect(await total(b, "idem-b")).toBe(1);
    expect((await b("/v1/buckets/idem-a/series?name=job")).status).toBe(404);
  });
});
