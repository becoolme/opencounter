import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unstable_startWorker } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleVibeployWebhook, type VibeployEnv } from "../examples/vibeploy/worker";

const ADMIN = "test-admin-token";
const WEBHOOK_SECRET = "vibeploy-test-secret";
const fixture = JSON.parse(
  readFileSync(new URL("../examples/vibeploy/fixtures/deployment-succeeded.json", import.meta.url), "utf8"),
) as Record<string, any>;

let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let base: string;
let stateDir: string;

beforeAll(async () => {
  stateDir = mkdtempSync(join(tmpdir(), "opencounter-vibeploy-e2e-"));
  worker = await unstable_startWorker({
    config: join(import.meta.dirname, "..", "wrangler.jsonc"),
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

const admin = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN}`, ...init.headers } });

function cloneFixture(): Record<string, any> {
  return JSON.parse(JSON.stringify(fixture));
}

function signedRequest(payload: unknown, secret = WEBHOOK_SECRET): Request {
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const event = (payload as Record<string, unknown>).event;
  return new Request("https://adapter.test/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vibeploy-event": String(event),
      "x-vibeploy-signature-256": signature,
    },
    body,
  });
}

function adapterEnv(key: string, targets: Record<string, unknown>): VibeployEnv {
  return {
    VIBEPLOY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    OPENCOUNTER_ENDPOINT: base,
    OPENCOUNTER_KEY: key,
    OPENCOUNTER_TARGETS: JSON.stringify(targets),
  };
}

const SPAN = "from=2026-12-17T00:00:00Z&to=2026-12-19T00:00:00Z";

describe("Vibeploy marks integration e2e", () => {
  it("replays a fixture twice into exactly one mark on the chart and covers failures, targets and authorization", async () => {
    const web = (await (await admin("/v1/buckets/shop-web?project=shop", { method: "PUT" })).json()) as { ingestKey: string };
    expect(web.ingestKey).toMatch(/^oc_shop-web_/);
    const api = (await (await admin("/v1/buckets/shop-api?project=shop", { method: "PUT" })).json()) as { ingestKey: string };
    expect(api.ingestKey).toMatch(/^oc_shop-api_/);

    const projectKeyRes = await admin("/v1/projects/shop/keys", {
      method: "POST",
      body: JSON.stringify({ label: "vibeploy webhook", access: "manage" }),
    });
    expect(projectKeyRes.status).toBe(201);
    const projectKey = ((await projectKeyRes.json()) as { key: string }).key;
    expect(projectKey).toMatch(/^ocp_shop_/);
    const readKeyRes = await admin("/v1/projects/shop/keys", {
      method: "POST",
      body: JSON.stringify({ label: "reader" }),
    });
    const readKey = ((await readKeyRes.json()) as { key: string }).key;
    expect(readKey).toMatch(/^ocp_shop_/);

    const targets = {
      app_web_example: { project: "shop" },
      app_ios_example: { project: "shop" },
      app_api_example: { bucket: "shop-api" },
    };
    const env = adapterEnv(projectKey, targets);

    // Replay the sanitized success fixture twice. Both calls succeed and return the same mark.
    const firstRes = await handleVibeployWebhook(signedRequest(fixture), env);
    expect(firstRes.status).toBe(200);
    const first = (await firstRes.json()) as { ok: boolean; duplicate: boolean; markId: string };
    expect(first).toMatchObject({ ok: true, duplicate: false });
    const secondRes = await handleVibeployWebhook(signedRequest(fixture), env);
    expect(secondRes.status).toBe(200);
    const second = (await secondRes.json()) as { ok: boolean; duplicate: boolean; markId: string };
    expect(second).toMatchObject({ ok: true, duplicate: true, markId: first.markId });

    const marksRes = await admin(`/v1/projects/shop/marks?${SPAN}`);
    expect(marksRes.status).toBe(200);
    const listed = (await marksRes.json()) as { marks: Record<string, unknown>[] };
    expect(listed.marks).toHaveLength(1);
    expect(listed.marks[0]).toMatchObject({
      id: first.markId,
      title: "Deploy shop-web to production (3f9a2c7)",
      at: "2026-12-18T10:04:12.000Z",
      note: "Vibeploy deployment dep_20261218_example",
      url: fixture.data.deploymentUrl,
      idempotencyKey: "vibeploy:project:shop:dep_20261218_example",
      bucket: null,
    });
    // The mark is at the deployment completion time, not the webhook envelope timestamp.
    expect(listed.marks[0]!.at).not.toBe(fixture.timestamp);

    const overviewRes = await admin(`/v1/projects/shop/overview?${SPAN}&interval=1h`);
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as { marks: { at: string; title: string }[] };
    expect(overview.marks).toHaveLength(1);
    expect(overview.marks[0]).toMatchObject({
      at: "2026-12-18T10:04:12.000Z",
      title: "Deploy shop-web to production (3f9a2c7)",
    });

    // Pending, failed and cancelled events are acknowledged but do not add marks.
    for (const [event, status] of [
      ["deployment.started", "DEPLOYING"],
      ["deployment.failed", "FAILED"],
      ["deployment.cancelled", "CANCELLED"],
      ["deployment.succeeded", "FAILED"],
    ] as const) {
      const payload = cloneFixture();
      payload.event = event;
      payload.data.status = status;
      const ignored = await handleVibeployWebhook(signedRequest(payload), env);
      expect(ignored.status, event).toBe(202);
      expect(await ignored.json()).toEqual({ ok: true, ignored: true });
    }
    expect(((await (await admin(`/v1/projects/shop/marks?${SPAN}`)).json()) as { marks: unknown[] }).marks).toHaveLength(1);

    // A second deployment of the same SHA is a different deployment id, so it gets its own mark.
    const secondDeploy = cloneFixture();
    secondDeploy.deliveryId = "5f7a6c5d-4e3b-4a2f-9d1c-0b9a8f7e6d5c";
    secondDeploy.timestamp = "2026-12-18T11:16:00.000Z";
    secondDeploy.data.deploymentId = "dep_20261218_second";
    secondDeploy.data.completedAt = "2026-12-18T11:15:30.000Z";
    secondDeploy.data.deploymentUrl = "https://deploy.vibeploy.example/applications/app_web_example/deployments/dep_20261218_second";
    const deployRes = await handleVibeployWebhook(signedRequest(secondDeploy), env);
    expect(deployRes.status).toBe(200);
    const deploy = (await deployRes.json()) as { duplicate: boolean; markId: string };
    expect(deploy.duplicate).toBe(false);
    expect(deploy.markId).not.toBe(first.markId);
    const replayRes = await handleVibeployWebhook(signedRequest(secondDeploy), env);
    expect(await replayRes.json()).toMatchObject({ duplicate: true, markId: deploy.markId });

    const two = ((await (await admin(`/v1/projects/shop/marks?${SPAN}`)).json()) as { marks: Record<string, unknown>[] }).marks;
    expect(two).toHaveLength(2);
    expect(two.map((m) => m.title)).toEqual([
      "Deploy shop-web to production (3f9a2c7)",
      "Deploy shop-web to production (3f9a2c7)",
    ]);
    expect(two.map((m) => m.at)).toEqual(["2026-12-18T10:04:12.000Z", "2026-12-18T11:15:30.000Z"]);
    expect(new Set(two.map((m) => m.idempotencyKey)).size).toBe(2);

    // An application without an explicit target is refused and does not write a mark.
    const unknown = cloneFixture();
    unknown.application.id = "app_not_mapped";
    unknown.data.deploymentId = "dep_unknown_target";
    const unknownRes = await handleVibeployWebhook(signedRequest(unknown), env);
    expect(unknownRes.status).toBe(422);
    expect((await unknownRes.json()) as unknown).toMatchObject({ error: { code: "unknown_target" } });
    expect(((await (await admin(`/v1/projects/shop/marks?${SPAN}`)).json()) as { marks: unknown[] }).marks).toHaveLength(2);

    // A bucket ingest key can add a mark to its own bucket, which also shows in the project marks.
    const bucketEnv = adapterEnv(api.ingestKey, {
      app_api_example: { bucket: "shop-api" },
      app_web_example: { project: "shop" },
    });
    const bucketPayload = cloneFixture();
    bucketPayload.application = { id: "app_api_example", name: "shop-api" };
    bucketPayload.data.deploymentId = "dep_bucket_example";
    bucketPayload.data.completedAt = "2026-12-18T12:00:00.000Z";
    bucketPayload.data.commitUrl = "https://git.example.com/acme/api/commit/3f9a2c7d1b6e5f4a8c9d0e1f2a3b4c5d6e7f8a9b";
    delete bucketPayload.data.deploymentUrl;
    const bucketRes = await handleVibeployWebhook(signedRequest(bucketPayload), bucketEnv);
    expect(bucketRes.status).toBe(200);
    const bucketMarkId = ((await bucketRes.json()) as { markId: string }).markId;
    const bucketMarks = ((await (await admin(`/v1/buckets/shop-api/marks?${SPAN}`)).json()) as { marks: Record<string, unknown>[] }).marks;
    // The bucket view also includes the holding project's marks; find the bucket's own mark.
    const ownBucketMarks = bucketMarks.filter((m) => m.project === undefined);
    expect(ownBucketMarks).toHaveLength(1);
    expect(ownBucketMarks[0]).toMatchObject({
      id: bucketMarkId,
      title: "Deploy shop-api to production (3f9a2c7)",
      at: "2026-12-18T12:00:00.000Z",
      url: bucketPayload.data.commitUrl,
      idempotencyKey: "vibeploy:bucket:shop-api:dep_bucket_example",
    });
    expect(((await (await admin(`/v1/projects/shop/marks?${SPAN}`)).json()) as { marks: unknown[] }).marks).toHaveLength(3);
    // The same deployment id sent to the project target is a different target and gets its own mark.
    const projectTarget = cloneFixture();
    projectTarget.application = { id: "app_web_example", name: "shop-api" };
    projectTarget.data.deploymentId = "dep_bucket_example";
    projectTarget.data.completedAt = "2026-12-18T12:00:00.000Z";
    const crossTarget = await handleVibeployWebhook(signedRequest(projectTarget), env);
    expect(crossTarget.status).toBe(200);
    expect(((await (await admin(`/v1/projects/shop/marks?${SPAN}`)).json()) as { marks: unknown[] }).marks).toHaveLength(4);

    // Bad signatures are refused before anything reaches OpenCounter.
    const beforeUnauthorized = ((await (await admin(`/v1/projects/shop/marks?${SPAN}`)).json()) as { marks: unknown[] }).marks
      .length;
    const badSig = await handleVibeployWebhook(signedRequest(cloneFixture(), "wrong-secret"), env);
    expect(badSig.status).toBe(401);
    expect((await badSig.json()) as unknown).toMatchObject({ error: { code: "unauthorized" } });

    // A read-only destination key cannot add marks; the adapter surfaces the rejection.
    const readOnlyEnv = adapterEnv(readKey, targets);
    const readOnly = cloneFixture();
    readOnly.data.deploymentId = "dep_readonly_key";
    const readOnlyRes = await handleVibeployWebhook(signedRequest(readOnly), readOnlyEnv);
    expect(readOnlyRes.status).toBe(502);
    const readOnlyText = await readOnlyRes.text();
    expect(readOnlyText).toContain("opencounter_error");
    expect(readOnlyText).toContain("403");
    expect(readOnlyText).not.toContain(readKey);
    expect(readOnlyText).not.toContain(WEBHOOK_SECRET);

    // The bucket ingest key is narrow: it cannot write a mark to another bucket or a project.
    const wrongBucketEnv = adapterEnv(web.ingestKey, { app_api_example: { bucket: "shop-api" } });
    const wrongBucket = cloneFixture();
    wrongBucket.application.id = "app_api_example";
    wrongBucket.data.deploymentId = "dep_wrong_bucket_key";
    const wrongBucketRes = await handleVibeployWebhook(signedRequest(wrongBucket), wrongBucketEnv);
    expect(wrongBucketRes.status).toBe(502);
    const wrongBucketText = await wrongBucketRes.text();
    expect(wrongBucketText).not.toContain(web.ingestKey);
    expect(wrongBucketText).not.toContain(WEBHOOK_SECRET);

    const wrongProject = cloneFixture();
    wrongProject.data.deploymentId = "dep_wrong_project_key";
    const wrongProjectRes = await handleVibeployWebhook(signedRequest(wrongProject), bucketEnv);
    expect(wrongProjectRes.status).toBe(502);
    expect((await wrongProjectRes.text())).not.toContain(api.ingestKey);

    expect(
      ((await (await admin(`/v1/projects/shop/marks?${SPAN}`)).json()) as { marks: unknown[] }).marks,
    ).toHaveLength(beforeUnauthorized);
    const stillOwn = (
      ((await (await admin(`/v1/buckets/shop-api/marks?${SPAN}`)).json()) as { marks: Record<string, unknown>[] }).marks
    ).filter((m) => m.project === undefined);
    expect(stillOwn).toHaveLength(1);

    // Manual marks are unchanged and do not need an idempotency key.
    const manual = await admin("/v1/projects/shop/marks", {
      method: "POST",
      body: JSON.stringify({ title: "Manual note", at: "2026-12-18T13:00:00Z" }),
    });
    expect(manual.status).toBe(201);
    const manualBody = (await manual.json()) as { idempotencyKey: string | null };
    expect(manualBody.idempotencyKey).toBeNull();
    const manualAgain = await admin("/v1/projects/shop/marks", {
      method: "POST",
      body: JSON.stringify({ title: "Manual note", at: "2026-12-18T13:00:00Z" }),
    });
    expect(manualAgain.status).toBe(201);
    const manualList = ((await (await admin(`/v1/projects/shop/marks?${SPAN}`)).json()) as { marks: { title: string }[] }).marks;
    expect(manualList.filter((m) => m.title === "Manual note")).toHaveLength(2);
  });
});
