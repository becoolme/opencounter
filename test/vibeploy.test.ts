import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import vibeployWorker, {
  handleVibeployWebhook,
  mapDeploymentMark,
  verifyVibeploySignature,
  type VibeployEnv,
} from "../examples/vibeploy/worker";

const fixtureUrl = new URL("../examples/vibeploy/fixtures/deployment-succeeded.json", import.meta.url);
const fixture = JSON.parse(readFileSync(fixtureUrl, "utf8")) as Record<string, any>;
const SECRET = "test-webhook-secret";
const OPENCounter_KEY = "ocp_shop_" + "a".repeat(64);
const env: VibeployEnv = {
  VIBEPLOY_WEBHOOK_SECRET: SECRET,
  OPENCOUNTER_ENDPOINT: "https://counter.test",
  OPENCOUNTER_KEY: OPENCounter_KEY,
  OPENCOUNTER_TARGETS: JSON.stringify({
    app_web_example: { project: "shop" },
    app_ios_example: { project: "shop" },
    app_api_example: { bucket: "shop-api" },
  }),
};

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function webhookRequest(payload: unknown, options: { secret?: string; signature?: string | null; eventHeader?: string | null } = {}): Request {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const headers: Record<string, string> = { "content-type": "application/json" };
  const signature = options.signature === undefined ? sign(body, options.secret ?? SECRET) : options.signature;
  if (signature !== null) headers["x-vibeploy-signature-256"] = signature;
  const event = (payload as Record<string, unknown> | null)?.event;
  const eventHeader = options.eventHeader === undefined ? (typeof event === "string" ? event : null) : options.eventHeader;
  if (eventHeader !== null) headers["x-vibeploy-event"] = eventHeader;
  return new Request("https://adapter.test/", { method: "POST", headers, body });
}

function cloneFixture(): Record<string, any> {
  return JSON.parse(JSON.stringify(fixture));
}

function counterFetch(statuses: number[] = [201]) {
  const calls: { url: string; init: RequestInit; body: Record<string, any> }[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const status = statuses.shift() ?? 201;
    calls.push({ url: String(input), init: init ?? {}, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ id: `mk_${calls.length}`, title: "created" }), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  return { fetch: fetchImpl as unknown as typeof fetch, calls };
}

describe("Vibeploy adapter mapping", () => {
  it("maps application, environment, deployment id, completion time, short SHA and trusted URL", () => {
    const mapped = mapDeploymentMark(fixture, { kind: "project", name: "shop" });
    expect(mapped).toEqual({
      target: { kind: "project", name: "shop" },
      title: "Deploy shop-web to production (3f9a2c7)",
      note: "Vibeploy deployment dep_20261218_example",
      at: "2026-12-18T10:04:12.000Z",
      url: fixture.data.deploymentUrl,
      idempotencyKey: "vibeploy:project:shop:dep_20261218_example",
    });
    // The marker uses the deployment completion time, not the webhook delivery timestamp.
    expect((mapped as { at: string }).at).not.toBe(fixture.timestamp);
  });

  it("uses the commit URL when no deployment URL is present and scopes the key to the target", () => {
    const payload = cloneFixture();
    delete payload.data.deploymentUrl;
    const bucket = mapDeploymentMark(payload, { kind: "bucket", name: "shop-api" });
    const project = mapDeploymentMark(payload, { kind: "project", name: "shop" });
    expect(bucket).toMatchObject({ url: fixture.data.commitUrl, idempotencyKey: "vibeploy:bucket:shop-api:dep_20261218_example" });
    expect(project).toMatchObject({ idempotencyKey: "vibeploy:project:shop:dep_20261218_example" });
  });

  it("keeps the same short SHA title for a second deployment while its deployment id differs", () => {
    const second = cloneFixture();
    second.data.deploymentId = "dep_20261218_second";
    const first = mapDeploymentMark(fixture, { kind: "project", name: "shop" });
    const other = mapDeploymentMark(second, { kind: "project", name: "shop" });
    expect(first).toMatchObject({ title: "Deploy shop-web to production (3f9a2c7)" });
    expect(other).toMatchObject({ title: "Deploy shop-web to production (3f9a2c7)", idempotencyKey: "vibeploy:project:shop:dep_20261218_second" });
  });

  it("refuses missing or invalid completion fields rather than writing an inaccurate mark", () => {
    for (const [field, message] of [
      ["environment", /environment/],
      ["completedAt", /completedAt/],
      ["commitSha", /commitSha/],
    ] as const) {
      const payload = cloneFixture();
      delete payload.data[field];
      expect(mapDeploymentMark(payload, { kind: "project", name: "shop" })).toMatch(/missing|invalid/);
      expect(String(mapDeploymentMark(payload, { kind: "project", name: "shop" }))).toMatch(message);
    }
    const noUrl = cloneFixture();
    delete noUrl.data.deploymentUrl;
    delete noUrl.data.commitUrl;
    expect(mapDeploymentMark(noUrl, { kind: "project", name: "shop" })).toMatch(/deploymentUrl or data\.commitUrl/);
    const badUrl = cloneFixture();
    badUrl.data.deploymentUrl = "javascript:alert(1)";
    expect(mapDeploymentMark(badUrl, { kind: "project", name: "shop" })).toMatch(/deploymentUrl/);
    const badCreds = cloneFixture();
    badCreds.data.commitUrl = "https://user:pass@git.example.com/acme/app/commit/abc1234";
    delete badCreds.data.deploymentUrl;
    expect(mapDeploymentMark(badCreds, { kind: "project", name: "shop" })).toMatch(/commitUrl/);
  });
});

describe("Vibeploy adapter Worker entry", () => {
  it("answers health checks and rejects other methods", async () => {
    const health = await vibeployWorker.fetch(new Request("https://adapter.test/health"), {});
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "opencounter-vibeploy-adapter" });
    const get = await vibeployWorker.fetch(new Request("https://adapter.test/"), {});
    expect(get.status).toBe(405);
  });
});

describe("Vibeploy adapter handler", () => {
  it("posts the mapped mark to the existing project marks endpoint with the narrow key", async () => {
    const mock = counterFetch([201]);
    const res = await handleVibeployWebhook(webhookRequest(fixture), env, mock.fetch);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, duplicate: false, markId: "mk_1" });
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.url).toBe("https://counter.test/v1/projects/shop/marks");
    expect(mock.calls[0]!.init.method).toBe("POST");
    expect(mock.calls[0]!.init.redirect).toBe("error");
    expect(mock.calls[0]!.init.headers).toMatchObject({ authorization: `Bearer ${OPENCounter_KEY}` });
    expect(mock.calls[0]!.body).toEqual({
      title: "Deploy shop-web to production (3f9a2c7)",
      at: "2026-12-18T10:04:12.000Z",
      note: "Vibeploy deployment dep_20261218_example",
      url: fixture.data.deploymentUrl,
      idempotencyKey: "vibeploy:project:shop:dep_20261218_example",
    });
  });

  it("replays the same fixture twice as one mark and reports the duplicate", async () => {
    const mock = counterFetch([201, 200]);
    const first = await handleVibeployWebhook(webhookRequest(fixture), env, mock.fetch);
    const second = await handleVibeployWebhook(webhookRequest(fixture), env, mock.fetch);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, duplicate: false });
    expect(await second.json()).toMatchObject({ ok: true, duplicate: true });
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[0]!.body).toEqual(mock.calls[1]!.body);
    expect(mock.calls[0]!.body.idempotencyKey).toBe("vibeploy:project:shop:dep_20261218_example");
  });

  it("supports multiple applications mapped explicitly to project or bucket targets", async () => {
    const project = cloneFixture();
    project.application = { id: "app_ios_example", name: "shop-ios" };
    const bucket = cloneFixture();
    bucket.application = { id: "app_api_example", name: "shop-api" };

    const projectMock = counterFetch();
    expect((await handleVibeployWebhook(webhookRequest(project), env, projectMock.fetch)).status).toBe(200);
    expect(projectMock.calls[0]!.url).toBe("https://counter.test/v1/projects/shop/marks");
    expect(projectMock.calls[0]!.body.title).toBe("Deploy shop-ios to production (3f9a2c7)");

    const bucketMock = counterFetch();
    expect((await handleVibeployWebhook(webhookRequest(bucket), env, bucketMock.fetch)).status).toBe(200);
    expect(bucketMock.calls[0]!.url).toBe("https://counter.test/v1/buckets/shop-api/marks");
    expect(bucketMock.calls[0]!.body.idempotencyKey).toBe("vibeploy:bucket:shop-api:dep_20261218_example");
  });

  it("ignores pending, failed, cancelled, test and unknown events", async () => {
    for (const [event, status] of [
      ["deployment.started", "DEPLOYING"],
      ["deployment.failed", "FAILED"],
      ["deployment.cancelled", "CANCELLED"],
      ["deployment.succeeded", "FAILED"],
      ["deployment.succeeded", "PENDING"],
      ["webhook.test", "RUNNING"],
      ["application.created", "RUNNING"],
    ] as const) {
      const payload = cloneFixture();
      payload.event = event;
      payload.data.status = status;
      const mock = counterFetch();
      const res = await handleVibeployWebhook(webhookRequest(payload), env, mock.fetch);
      expect(res.status, `${event}/${status}`).toBe(202);
      expect(await res.json()).toEqual({ ok: true, ignored: true });
      expect(mock.calls, `${event}/${status}`).toHaveLength(0);
    }
  });

  it("refuses an unknown target and incomplete payloads without calling OpenCounter", async () => {
    const mock = counterFetch();
    const unknown = cloneFixture();
    unknown.application.id = "app_not_mapped";
    const unknownRes = await handleVibeployWebhook(webhookRequest(unknown), env, mock.fetch);
    expect(unknownRes.status).toBe(422);
    expect((await unknownRes.json()) as any).toMatchObject({ error: { code: "unknown_target" } });

    const incomplete = cloneFixture();
    delete incomplete.data.completedAt;
    const incompleteRes = await handleVibeployWebhook(webhookRequest(incomplete), env, mock.fetch);
    expect(incompleteRes.status).toBe(422);
    expect((await incompleteRes.json()) as any).toMatchObject({ error: { code: "invalid_payload", message: expect.stringMatching(/completedAt/) } });
    expect(mock.calls).toHaveLength(0);
  });

  it("rejects missing, wrong and tampered signatures", async () => {
    const mock = counterFetch();
    expect((await handleVibeployWebhook(webhookRequest(fixture, { signature: null }), env, mock.fetch)).status).toBe(401);
    expect((await handleVibeployWebhook(webhookRequest(fixture, { secret: "wrong-secret" }), env, mock.fetch)).status).toBe(401);
    const body = JSON.stringify(fixture);
    const tampered = body.replace("shop-web", "evil-web");
    const request = new Request("https://adapter.test/", {
      method: "POST",
      headers: { "x-vibeploy-signature-256": sign(body), "x-vibeploy-event": fixture.event },
      body: tampered,
    });
    expect((await handleVibeployWebhook(request, env, mock.fetch)).status).toBe(401);
    expect(mock.calls).toHaveLength(0);
    expect(await verifyVibeploySignature(SECRET, body, sign(body))).toBe(true);
    // Hex digits are case-insensitive; the sha256= prefix is too.
    expect(await verifyVibeploySignature(SECRET, body, sign(body).replace("sha256=", "SHA256=").toUpperCase().replace("SHA256=", "sha256="))).toBe(true);
    expect(await verifyVibeploySignature(SECRET, body, "sha256=not-hex")).toBe(false);
  });

  it("refuses an event header that does not match the signed body", async () => {
    const mock = counterFetch();
    const res = await handleVibeployWebhook(webhookRequest(fixture, { eventHeader: "deployment.failed" }), env, mock.fetch);
    expect(res.status).toBe(400);
    expect((await res.json()) as any).toMatchObject({ error: { code: "invalid_event" } });
    expect(mock.calls).toHaveLength(0);
  });

  it("surfaces OpenCounter rejections without logging or echoing credentials", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warns = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const failing = vi.fn(async () => new Response(JSON.stringify({ error: { code: "forbidden" } }), { status: 403 }));
      const res = await handleVibeployWebhook(webhookRequest(fixture), env, failing as unknown as typeof fetch);
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).toContain("opencounter_error");
      expect(text).toContain("403");
      expect(text).not.toContain(OPENCounter_KEY);
      expect(text).not.toContain(SECRET);
      expect(logs).not.toHaveBeenCalled();
      expect(warns).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();

      const unreachable = vi.fn(async () => {
        throw new Error(`connect failed ${OPENCounter_KEY}`);
      });
      const unreachableRes = await handleVibeployWebhook(webhookRequest(fixture), env, unreachable as unknown as typeof fetch);
      expect(unreachableRes.status).toBe(502);
      const unreachableText = await unreachableRes.text();
      expect(unreachableText).toContain("opencounter_unreachable");
      expect(unreachableText).not.toContain(OPENCounter_KEY);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      logs.mockRestore();
      warns.mockRestore();
      errors.mockRestore();
    }
  });

  it("returns a configuration error without echoing values when setup is incomplete", async () => {
    const mock = counterFetch();
    for (const bad of [
      { ...env, VIBEPLOY_WEBHOOK_SECRET: undefined },
      { ...env, OPENCOUNTER_KEY: undefined },
      { ...env, OPENCOUNTER_ENDPOINT: "not a url" },
      { ...env, OPENCOUNTER_TARGETS: "{" },
      { ...env, OPENCOUNTER_TARGETS: JSON.stringify({ app_web_example: { project: "Bad Name" } }) },
      { ...env, OPENCOUNTER_TARGETS: JSON.stringify({ app_web_example: { project: "a", bucket: "b" } }) },
    ]) {
      const res = await handleVibeployWebhook(webhookRequest(fixture), bad, mock.fetch);
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(text).toContain("not_configured");
      expect(text).not.toContain(OPENCounter_KEY);
      expect(text).not.toContain(SECRET);
    }
    expect(mock.calls).toHaveLength(0);
  });
});

it("bounds unsigned bodies and refuses plaintext remote credentials", async () => {
  const mock = counterFetch();
  expect((await handleVibeployWebhook(webhookRequest("x".repeat(65537)), env, mock.fetch)).status).toBe(413);
  expect((await handleVibeployWebhook(webhookRequest(fixture), {...env, OPENCOUNTER_ENDPOINT:"http://counter.test"}, mock.fetch)).status).toBe(503);
  expect(mock.calls).toHaveLength(0);
});
