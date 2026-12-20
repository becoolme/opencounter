import { describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { AlertStore, type AlertDeliveryEvent, type AlertRuleSnapshot } from "../src/alerts";
import {
  ALERT_DELIVERY_CONCURRENCY,
  ALERT_DELIVERY_MAX_ATTEMPTS,
  MAX_ALERT_DELIVERIES,
  AlertDeliveryStore,
  blockedHostname,
  deliveryBackoffMs,
  parseSlackTarget,
  parseWebhookTarget,
  validEmailAddress,
  type AlertDeliveryContext,
  type AlertEmailProvider,
  type AlertFetch,
} from "../src/alert-deliveries";
import { Store } from "../src/store";
import type { NormalizedEvent } from "../src/validate";
import { memorySql, memoryTransaction } from "./memory-store";

const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
const MIN = 60_000;

function ev(name: string, ts: number, extra: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return { name, ts, ok: null, reason: null, value: null, distinctId: null, props: null, ...extra };
}

function snapshot(destinationIds: string[] = ["ad_hook"]): AlertRuleSnapshot {
  return {
    id: "al_rule",
    label: "Checkout <low> & \"quoted\"",
    name: "checkout",
    metric: "total",
    condition: "below",
    threshold: 5,
    windowMs: 5 * MIN,
    minSamples: 1,
    consecutiveViolations: 1,
    cooldownMs: 0,
    where: {},
    status: "all",
    destinationIds,
    paused: false,
  };
}

let eventN = 0;
function deliveryEvent(kind: "firing" | "recovered", destinationIds = ["ad_hook"], incidentId = "inc_one"): AlertDeliveryEvent {
  eventN++;
  return {
    eventId: `ale_${kind}_${eventN}`,
    timestamp: new Date(T0 + eventN * 1000).toISOString(),
    rule: snapshot(destinationIds),
    kind,
    incidentId,
    incidentStartedAt: new Date(T0).toISOString(),
    observedValue: 2,
    threshold: 5,
    sampleCount: 3,
    windowFrom: new Date(T0 + eventN * 1000 - 5 * MIN).toISOString(),
    windowTo: new Date(T0 + eventN * 1000).toISOString(),
    dashboardLink: "/dashboard#b/test/alerts?rule=al_rule",
  };
}

function setup(
  keys = ["master-secret"],
  emailConfiguration: { emailProvider?: AlertEmailProvider; emailFrom?: string } = {
    emailProvider: { send: async () => ({ ok: true }) },
    emailFrom: "alerts@example.com",
  },
) {
  const db = new DatabaseSync(":memory:");
  const sql = memorySql(db);
  const transaction = memoryTransaction(db);
  const store = new Store(sql, transaction);
  store.initialize("hash", T0, undefined, "oc_test_aaaaaaaa");
  const deliveries = new AlertDeliveryStore(sql, transaction, () => keys, () => emailConfiguration);
  return { db, sql, transaction, store, deliveries };
}

type Call = { url: string; init: RequestInit };

function transport(handler: (call: Call, n: number) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const fetcher: AlertFetch = async (url, init = {}) => {
    const call = { url, init };
    calls.push(call);
    return handler(call, calls.length);
  };
  return { calls, fetcher };
}

function context(fetcher: AlertFetch, timeoutMs = 5_000, extra: Partial<AlertDeliveryContext> = {}): AlertDeliveryContext {
  return { bucket: "test", project: "shop", dashboardLink: (path: string) => `https://dash.example.com${path}`, fetcher, timeoutMs, ...extra };
}

async function createWebhook(deliveries: AlertDeliveryStore, id = "ad_hook") {
  const created = await deliveries.createDestination(
    id,
    { kind: "webhook", label: "Hooks", url: "https://hooks.example.com/opencounter?tenant=a", secret: "webhook-secret" },
    T0,
  );
  expect(created).toMatchObject({ id, kind: "webhook" });
  return created;
}

const SLACK_URL = "https://hooks.slack.com/services/T01234567/B01234567/slackSecretToken";

async function createSlack(deliveries: AlertDeliveryStore, id = "ad_slack", url = SLACK_URL) {
  const created = await deliveries.createDestination(id, { kind: "slack", label: "Slack ops", url }, T0);
  expect(created).toMatchObject({ id, kind: "slack" });
  return created;
}

async function createEmail(deliveries: AlertDeliveryStore, id = "ad_email", email = "ops@example.com") {
  const created = await deliveries.createDestination(id, { kind: "email", label: "Email ops", email }, T0);
  expect(created).toMatchObject({ id, kind: "email" });
  return created;
}

describe("alert destination configuration", () => {
  it("stores secrets encrypted and returns only redacted destination status", async () => {
    const { sql, deliveries } = setup();
    const created = await createWebhook(deliveries);
    expect(created).toMatchObject({ target: "https://hooks.example.com/…", status: "never_used", lastSuccessAt: null });
    const rendered = JSON.stringify(created);
    expect(rendered).not.toContain("webhook-secret");
    expect(rendered).not.toContain("tenant=a");
    const raw = sql.exec<{ target: string; secret_enc: string }>(`SELECT target, secret_enc FROM alert_destinations WHERE id = 'ad_hook'`).toArray()[0]!;
    expect(raw.target).toBe("https://hooks.example.com/opencounter?tenant=a");
    expect(raw.secret_enc).not.toContain("webhook-secret");
    expect(raw.secret_enc).toMatch(/^v1\./);

    const got = deliveries.getDestination("ad_hook")!;
    const listed = deliveries.listDestinations();
    expect(got.target).toBe("https://hooks.example.com/…");
    expect(listed).toHaveLength(1);
  });

  it("rejects private, internal, credentialed and non-HTTPS webhook endpoints", () => {
    for (const host of [
      "localhost",
      "service.localhost",
      "printer.local",
      "db.internal",
      "intranet",
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.8",
      "192.168.1.10",
      "169.254.1.1",
      "[::1]",
      "[fd00::1]",
      "[fe80::1]",
      "[::ffff:127.0.0.1]",
      "[2001:db8::1]",
    ]) {
      expect(blockedHostname(host), host).toBe(true);
      expect(parseWebhookTarget(`https://${host}/hook`)).toHaveProperty("error");
    }
    expect(parseWebhookTarget("http://hooks.example.com/hook")).toHaveProperty("error");
    expect(parseWebhookTarget("https://user:pass@hooks.example.com/hook")).toHaveProperty("error");
    expect(parseWebhookTarget("https://hooks.example.com/hook")).toBe("https://hooks.example.com/hook");
  });

  it("validates Slack webhook URLs and keeps their secret path out of stored targets and responses", async () => {
    expect(parseSlackTarget(SLACK_URL)).toBe(SLACK_URL);
    for (const url of [
      "https://example.com/services/T01234567/B01234567/slackSecretToken",
      "https://hooks.slack.com/services/T01234567/B01234567",
      "https://hooks.slack.com/services/T01234567/B01234567/slackSecretToken/extra",
      "https://hooks.slack.com/services/T01234567/B01234567/slackSecretToken?x=1",
      "https://user@hooks.slack.com/services/T01234567/B01234567/slackSecretToken",
      "http://hooks.slack.com/services/T01234567/B01234567/slackSecretToken",
    ]) {
      expect(parseSlackTarget(url), url).toHaveProperty("error");
    }

    const { deliveries, sql } = setup();
    const created = await createSlack(deliveries);
    expect(created).toMatchObject({ target: "https://hooks.slack.com/", status: "never_used" });
    expect(JSON.stringify(created)).not.toContain("slackSecretToken");
    const raw = sql.exec<{ target: string; secret_enc: string }>(`SELECT target, secret_enc FROM alert_destinations WHERE id = 'ad_slack'`).toArray()[0]!;
    expect(raw.target).toBe("https://hooks.slack.com");
    expect(raw.target).not.toContain("slackSecretToken");
    expect(raw.secret_enc).not.toContain("slackSecretToken");

    const replacement = "https://hooks.slack.com/services/T76543210/B76543210/replacementSecret";
    const updated = await deliveries.updateDestination("ad_slack", { url: replacement }, T0 + 1000);
    expect(updated).toMatchObject({ target: "https://hooks.slack.com/" });
    expect(JSON.stringify(updated)).not.toContain("replacementSecret");
    const { calls, fetcher } = transport(() => new Response(null, { status: 200 }));
    expect(await deliveries.testDestination("ad_slack", context(fetcher), T0 + 2000)).toMatchObject({ ok: true });
    expect(calls[0]!.url).toBe(replacement);
    expect(String(calls[0]!.init.body)).not.toContain("replacementSecret");
  });

  it("validates and redacts email recipients, rejecting header-injection characters", async () => {
    for (const email of [
      "ops@example.com",
      "first.last+alerts@example.co.uk",
    ]) expect(validEmailAddress(email)).toBe(email);
    for (const email of [
      "ops@example.com\r\nBcc: attacker@example.com",
      "ops@example.com\nBcc: attacker@example.com",
      "ops@@example.com",
      "ops example@example.com",
      "ops@example",
      "ops@.example.com",
      "ops@example..com",
      " ops@example.com",
    ]) expect(validEmailAddress(email), JSON.stringify(email)).toBeNull();

    const { deliveries, sql } = setup();
    const created = await createEmail(deliveries);
    expect(created).toMatchObject({ target: "o…@example.com", status: "never_used" });
    expect(JSON.stringify(created)).not.toContain("ops@example.com");
    expect(sql.exec<{ target: string }>(`SELECT target FROM alert_destinations WHERE id = 'ad_email'`).toArray()[0]!.target).toBe("ops@example.com");

    const bad = await deliveries.createDestination("ad_bad", { kind: "email", label: "Bad", email: "ops@example.com\r\nBcc: attacker@example.com" }, T0);
    expect(bad).toHaveProperty("error");
    const updated = await deliveries.updateDestination("ad_email", { email: "alerts@example.org" }, T0 + 1000);
    expect(updated).toMatchObject({ target: "a…@example.org" });
    expect(JSON.stringify(updated)).not.toContain("alerts@example.org");

    // Recipients are not credentials, so email configuration does not depend on the encryption key.
    const keyless = setup([]);
    expect(await keyless.deliveries.createDestination("ad_email", { kind: "email", label: "Email", email: "ops@example.com" }, T0)).toMatchObject({ kind: "email" });
    expect(await keyless.deliveries.createDestination("ad_hook", { kind: "webhook", label: "Hook", url: "https://hooks.example.com/x", secret: "webhook-secret" }, T0)).toBe("not_configured");
  });

  it("refuses new email destinations unless both the provider binding and a valid sender are configured", async () => {
    const emailProvider: AlertEmailProvider = { send: async () => ({ ok: true }) };
    for (const emailConfiguration of [
      {},
      { emailProvider },
      { emailFrom: "alerts@example.com" },
      { emailProvider, emailFrom: "not an address" },
    ]) {
      const { deliveries } = setup(["master-secret"], emailConfiguration);
      expect(deliveries.emailAvailable()).toBe(false);
      expect(await deliveries.createDestination("ad_email", { kind: "email", label: "Email", email: "ops@example.com" }, T0)).toBe("email_not_configured");
      expect(await createWebhook(deliveries)).toMatchObject({ kind: "webhook" });
    }

    const configured: { emailProvider?: AlertEmailProvider; emailFrom?: string } = { emailProvider, emailFrom: "alerts@example.com" };
    const existing = setup(["master-secret"], configured);
    expect(existing.deliveries.emailAvailable()).toBe(true);
    await createEmail(existing.deliveries);

    // Configuration can disappear after a destination exists. It stays listed and editable, and
    // deletion still works; only creating another email destination is refused.
    configured.emailProvider = undefined;
    expect(existing.deliveries.emailAvailable()).toBe(false);
    expect(existing.deliveries.listDestinations()).toHaveLength(1);
    expect(await existing.deliveries.updateDestination("ad_email", { label: "Still editable", email: "alerts@example.org" }, T0 + 1000)).toMatchObject({
      label: "Still editable",
      target: "a…@example.org",
    });
    expect(await existing.deliveries.createDestination("ad_second", { kind: "email", label: "Second", email: "ops@example.com" }, T0)).toBe("email_not_configured");
    expect(existing.deliveries.deleteDestination("ad_email")).toBe(true);
  });

  it("updates destination metadata and rotates secrets without ever returning them", async () => {
    const { deliveries, sql, transaction } = setup(["old-master", "fallback"]);
    await createWebhook(deliveries);
    const renamed = await deliveries.updateDestination("ad_hook", { label: "Renamed" }, T0 + 1000);
    expect(renamed).toMatchObject({ label: "Renamed", target: "https://hooks.example.com/…" });
    const rotated = await deliveries.updateDestination("ad_hook", { secret: "replacement-secret" }, T0 + 2000);
    expect(JSON.stringify(rotated)).not.toContain("replacement-secret");

    const { calls, fetcher } = transport(() => new Response(null, { status: 200 }));
    const probe = await deliveries.testDestination("ad_hook", context(fetcher), T0 + 3000);
    expect(probe).toMatchObject({ ok: true, responseStatus: 200, error: null });
    expect(calls).toHaveLength(1);
    const headers = calls[0]!.init.headers as Record<string, string>;
    const body = String(calls[0]!.init.body);
    const timestamp = headers["x-opencounter-timestamp"]!;
    const expected = createHmac("sha256", "replacement-secret").update(`${timestamp}.${body}`).digest("hex");
    expect(headers["x-opencounter-signature"]).toBe(`t=${timestamp},v1=${expected}`);
    expect(headers["x-opencounter-event"]).toBe("alert.test");
    expect(JSON.parse(body)).toMatchObject({
      type: "opencounter.alert.test",
      transition: "test",
      bucket: "test",
      project: "shop",
      dashboardLink: "https://dash.example.com/dashboard#b/test/alerts",
    });
    expect(deliveries.getDestination("ad_hook")).toMatchObject({ status: "ok", lastDeliveryId: probe!.deliveryId });

    // New secrets are sealed with the first configured key; the fallback cannot open them by itself.
    const newOnly = new AlertDeliveryStore(sql, transaction, () => ["fallback"]);
    expect(await newOnly.testDestination("ad_hook", context(fetcher), T0 + 4000)).toMatchObject({ ok: false, error: "secret_unavailable" });
  });

  it("merges concurrent partial destination updates instead of losing one field", async () => {
    const { deliveries } = setup();
    await createWebhook(deliveries);
    const rotatedPromise = deliveries.updateDestination(
      "ad_hook",
      { url: "https://hooks.example.com/rotated", secret: "rotated-secret" },
      T0 + 1,
    );
    const relabeled = await deliveries.updateDestination("ad_hook", { label: "Operations relabeled" }, T0 + 2);
    const rotated = await rotatedPromise;
    expect(relabeled).toMatchObject({ label: "Operations relabeled" });
    expect(rotated).toMatchObject({ label: "Operations relabeled", target: "https://hooks.example.com/…" });
  });

  it("validates per-rule destination selection and deleting a destination removes it", async () => {
    const { deliveries, store, sql, transaction } = setup();
    await createWebhook(deliveries);
    const alerts = new AlertStore(sql, transaction, store);
    const bad = alerts.create("al_bad", { label: "x", name: "checkout", condition: "below", threshold: 5, window: "5m", destinationIds: ["ad_missing"] }, T0);
    expect(bad).toEqual({ error: "Unknown alert destination: ad_missing" });
    const good = alerts.create("al_good", { label: "x", name: "checkout", condition: "below", threshold: 5, window: "5m", destinationIds: ["ad_hook"] }, T0);
    expect(good).toMatchObject({ destinationIds: ["ad_hook"] });
    expect(alerts.update("al_good", { destinationIds: ["ad_missing"] }, T0)).toEqual({ error: "Unknown alert destination: ad_missing" });
    expect(deliveries.deleteDestination("ad_hook")).toBe(true);
    expect(alerts.get("al_good")!.destinationIds).toEqual([]);
  });
});

describe("alert delivery transport", () => {
  it("sends the transition payload with a timestamped HMAC signature and absolute dashboard link", async () => {
    const { deliveries } = setup();
    await createWebhook(deliveries);
    const { calls, fetcher } = transport(() => new Response(null, { status: 204 }));
    const event = deliveryEvent("firing");
    expect(deliveries.enqueue([event], T0)).toBe(1);
    const result = await deliveries.processDue(T0, 10, context(fetcher));
    expect(result).toMatchObject({ attempted: 1, succeeded: 1, failed: 0 });

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe("https://hooks.example.com/opencounter?tenant=a");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    const headers = init.headers as Record<string, string>;
    const timestamp = headers["x-opencounter-timestamp"]!;
    const body = String(init.body);
    const expected = createHmac("sha256", "webhook-secret").update(`${timestamp}.${body}`).digest("hex");
    expect(headers["x-opencounter-signature"]).toBe(`t=${timestamp},v1=${expected}`);
    expect(headers["x-opencounter-delivery-id"]).toBe(deliveries.listDeliveries()[0]!.deliveryId);
    expect(headers["x-opencounter-event"]).toBe("alert.transition");

    const wire = JSON.parse(body) as Record<string, any>;
    expect(wire).toMatchObject({
      type: "opencounter.alert.transition",
      eventId: event.eventId,
      transition: "firing",
      incidentId: "inc_one",
      project: "shop",
      bucket: "test",
      observedValue: 2,
      threshold: 5,
      sampleCount: 3,
      dashboardLink: "https://dash.example.com/dashboard#b/test/alerts?rule=al_rule",
    });
    expect(wire.window).toMatchObject({ from: event.windowFrom, to: event.windowTo, ms: 5 * MIN });
    expect(wire.rule.destinationIds).toEqual(["ad_hook"]);
  });

  it("escapes Telegram HTML content instead of interpreting it", async () => {
    const { deliveries } = setup();
    const created = await deliveries.createDestination(
      "ad_tg",
      { kind: "telegram", label: "Ops", botToken: "123456:ABCDEFGHIJKLMNOPQRST", chatId: "-1001234567890" },
      T0,
    );
    expect(created).toMatchObject({ kind: "telegram", target: "…7890" });
    const { calls, fetcher } = transport(() => new Response(null, { status: 200 }));
    deliveries.enqueue([deliveryEvent("firing", ["ad_tg"])], T0);
    await deliveries.processDue(T0, 10, context(fetcher));

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRST/sendMessage");
    const payload = JSON.parse(String(calls[0]!.init.body)) as { chat_id: string; text: string; parse_mode: string };
    expect(payload.chat_id).toBe("-1001234567890");
    expect(payload.parse_mode).toBe("HTML");
    expect(payload.text).toContain("Checkout &lt;low&gt; &amp; &quot;quoted&quot;");
    expect(payload.text).not.toContain("Checkout <low>");
    expect(payload.text).toContain('<a href="https://dash.example.com/dashboard#b/test/alerts?rule=al_rule">Open dashboard</a>');
  });

  it("sends compact escaped Slack firing and recovery messages without mention injection", async () => {
    const { deliveries } = setup();
    await createSlack(deliveries);
    const { calls, fetcher } = transport(() => new Response(null, { status: 200 }));

    const firing = deliveryEvent("firing", ["ad_slack"], "inc_slack");
    firing.timestamp = new Date(T0 + 2 * MIN).toISOString();
    firing.windowFrom = new Date(T0 + 2 * MIN - 5 * MIN).toISOString();
    firing.windowTo = firing.timestamp;
    firing.rule.label = "Checkout <!channel> <@U123> & ops";
    deliveries.enqueue([firing], T0);
    await deliveries.processDue(T0, 10, context(fetcher));

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(SLACK_URL);
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["x-opencounter-signature"]).toBeUndefined();
    const firingPayload = JSON.parse(String(calls[0]!.init.body)) as { text: string; blocks: { text: { text: string } }[] };
    expect(firingPayload.text).toBe(firingPayload.blocks[0]!.text.text);
    expect(firingPayload.text).toContain("State: firing");
    expect(firingPayload.text).toContain("Observed: 2");
    expect(firingPayload.text).toContain("Expected: ≥ 5");
    expect(firingPayload.text).toContain("Incident duration: 2m");
    expect(firingPayload.text).toContain("UTC window:");
    expect(firingPayload.text).toContain("<https://dash.example.com/dashboard#b/test/alerts?rule=al_rule|Open dashboard>");
    expect(firingPayload.text).toContain("&lt;!channel&gt; &lt;@U123&gt; &amp; ops");
    expect(firingPayload.text).not.toContain("<!channel>");
    expect(firingPayload.text).not.toContain("<@U123>");

    const recovered = deliveryEvent("recovered", ["ad_slack"], "inc_slack");
    recovered.timestamp = new Date(T0 + 4 * MIN).toISOString();
    recovered.windowFrom = new Date(T0 + 4 * MIN - 5 * MIN).toISOString();
    recovered.windowTo = recovered.timestamp;
    deliveries.enqueue([recovered], T0 + 1000);
    await deliveries.processDue(T0 + 1000, 10, context(fetcher));
    const recoveryPayload = JSON.parse(String(calls[1]!.init.body)) as { text: string };
    expect(recoveryPayload.text).toContain("OpenCounter alert recovered");
    expect(recoveryPayload.text).toContain("State: recovered");
    expect(recoveryPayload.text).toContain("Incident duration: 4m");
  });

  it("sends compact escaped email firing and recovery messages with a header-safe subject", async () => {
    const { deliveries } = setup();
    await createEmail(deliveries);
    const sent: Parameters<AlertEmailProvider["send"]>[0][] = [];
    const emailProvider: AlertEmailProvider = { send: async (message) => { sent.push(message); } };
    const { calls, fetcher } = transport(() => new Response(null, { status: 200 }));
    const emailContext = (timeoutMs = 5_000) => context(fetcher, timeoutMs, { emailProvider, emailFrom: "alerts@example.com" });

    const firing = deliveryEvent("firing", ["ad_email"], "inc_email");
    firing.timestamp = new Date(T0 + 2 * MIN).toISOString();
    firing.rule.label = "Checkout <script>\r\nBcc: attacker@example.com";
    deliveries.enqueue([firing], T0);
    await deliveries.processDue(T0, 10, emailContext());

    expect(calls).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "ops@example.com", from: "alerts@example.com" });
    expect(sent[0]!.subject).not.toMatch(/[\r\n]/);
    expect(sent[0]!.subject).toContain("firing");
    expect(sent[0]!.text).toContain("State: firing");
    expect(sent[0]!.text).toContain("Observed: 2");
    expect(sent[0]!.text).toContain("Expected: ≥ 5");
    expect(sent[0]!.text).toContain("Incident duration: 2m");
    expect(sent[0]!.text).toContain("Dashboard: https://dash.example.com/dashboard#b/test/alerts?rule=al_rule");
    expect(sent[0]!.html).toContain("Checkout &lt;script&gt;");
    expect(sent[0]!.html).not.toContain("Checkout <script>");
    expect(sent[0]!.html).toContain('<a href="https://dash.example.com/dashboard#b/test/alerts?rule=al_rule">Open dashboard</a>');

    const recovered = deliveryEvent("recovered", ["ad_email"], "inc_email");
    recovered.timestamp = new Date(T0 + 3 * MIN).toISOString();
    deliveries.enqueue([recovered], T0 + 1000);
    await deliveries.processDue(T0 + 1000, 10, emailContext());
    expect(sent).toHaveLength(2);
    expect(sent[1]!.subject).toContain("recovered");
    expect(sent[1]!.text).toContain("State: recovered");
    expect(sent[1]!.text).toContain("Incident duration: 3m");
  });

  it("reports missing email provider settings without using fetch or losing the queued delivery", async () => {
    for (const withProvider of [false, true]) {
      const { deliveries } = setup();
      await createEmail(deliveries);
      const emailProvider: AlertEmailProvider = { send: async () => ({ ok: true }) };
      const { calls, fetcher } = transport(() => new Response(null, { status: 200 }));
      deliveries.enqueue([deliveryEvent("firing", ["ad_email"], `inc_missing_${withProvider}`)], T0);
      await deliveries.processDue(T0, 10, context(fetcher, 5_000, withProvider ? { emailProvider } : {}));
      expect(calls).toEqual([]);
      expect(deliveries.listDeliveries()[0]).toMatchObject({ status: "pending", error: "email_not_configured", attempts: 1 });
      expect(deliveries.getDestination("ad_email")).toMatchObject({ status: "failing", lastFailure: "email_not_configured" });
    }
  });

  it("sanitizes email provider failures and retries transient provider errors", async () => {
    for (const [code, expected, status] of [
      ["E_VALIDATION_ERROR", "email_rejected", "failed"],
      ["E_SENDER_DOMAIN_NOT_AVAILABLE", "email_rejected", "failed"],
      ["E_RATE_LIMIT_EXCEEDED", "email_unavailable", "pending"],
      ["E_EMAIL_SENDING_NOT_READY", "email_unavailable", "pending"],
      ["E_DELIVERY_FAILED", "email_unavailable", "pending"],
      ["", "email_send_failed", "pending"],
    ] as const) {
      const { deliveries } = setup();
      await createEmail(deliveries);
      const emailProvider: AlertEmailProvider = {
        send: async () => {
          throw Object.assign(new Error("recipient ops@example.com provider secret detail"), { code });
        },
      };
      const { fetcher } = transport(() => new Response(null, { status: 200 }));
      deliveries.enqueue([deliveryEvent("firing", ["ad_email"])], T0);
      await deliveries.processDue(T0, 10, context(fetcher, 5_000, { emailProvider, emailFrom: "alerts@example.com" }));
      expect(deliveries.listDeliveries()[0]).toMatchObject({ status, error: expected });
      const rendered = JSON.stringify(deliveries.getDestination("ad_email"));
      expect(rendered).not.toContain("provider secret detail");
      expect(rendered).not.toContain("ops@example.com");
    }
  });

  it("times out a stuck email provider as a retryable failure without fetching", async () => {
    const { deliveries } = setup();
    await createEmail(deliveries);
    const emailProvider: AlertEmailProvider = { send: () => new Promise(() => {}) };
    const { calls, fetcher } = transport(() => new Response(null, { status: 200 }));
    deliveries.enqueue([deliveryEvent("firing", ["ad_email"], "inc_timeout")], T0);
    await deliveries.processDue(T0, 10, context(fetcher, 20, { emailProvider, emailFrom: "alerts@example.com" }));
    expect(calls).toEqual([]);
    expect(deliveries.listDeliveries()[0]).toMatchObject({ status: "pending", error: "email_timeout", attempts: 1 });
    expect(deliveries.getDestination("ad_email")).toMatchObject({ status: "failing", lastFailure: "email_timeout" });
  });

  it("applies delivery success and retry state independently across webhook, Slack and email", async () => {
    const { deliveries } = setup();
    await createWebhook(deliveries);
    await createSlack(deliveries);
    await createEmail(deliveries);
    const emailProvider: AlertEmailProvider = { send: async () => ({ ok: true }) };
    const { calls, fetcher } = transport((call) => new Response(null, { status: call.url.startsWith("https://hooks.example.com") ? 500 : 200 }));
    deliveries.enqueue([deliveryEvent("firing", ["ad_hook", "ad_slack", "ad_email"], "inc_mixed")], T0);
    const result = await deliveries.processDue(T0, 10, context(fetcher, 5_000, { emailProvider, emailFrom: "alerts@example.com" }));

    expect(result).toMatchObject({ attempted: 3, succeeded: 2, failed: 0, retried: 1 });
    const rows = deliveries.listDeliveries();
    expect(rows.find((row) => row.destinationId === "ad_hook")).toMatchObject({ status: "pending", error: "http_500" });
    expect(rows.find((row) => row.destinationId === "ad_slack")).toMatchObject({ status: "succeeded", responseStatus: 200 });
    expect(rows.find((row) => row.destinationId === "ad_email")).toMatchObject({ status: "succeeded", responseStatus: null });
    expect(new Set(rows.map((row) => row.deliveryId)).size).toBe(3);
    expect(calls.map((call) => call.url).sort()).toEqual([SLACK_URL, "https://hooks.example.com/opencounter?tenant=a"].sort());
  });

  it("keeps one logical delivery per transition and destination and reuses its delivery id across retries", async () => {
    const { deliveries } = setup();
    await createWebhook(deliveries);
    let fail = true;
    const { calls, fetcher } = transport(() => new Response(null, { status: fail ? 500 : 200 }));
    const event = deliveryEvent("firing");
    expect(deliveries.enqueue([event], T0)).toBe(1);
    expect(deliveries.enqueue([event], T0)).toBe(0);
    expect(deliveries.listDeliveries()).toHaveLength(1);
    const original = deliveries.listDeliveries()[0]!;

    await deliveries.processDue(T0, 10, context(fetcher));
    const retried = deliveries.listDeliveries()[0]!;
    expect(retried).toMatchObject({ deliveryId: original.deliveryId, status: "pending", attempts: 1, responseStatus: 500, error: "http_500" });
    expect(retried.nextAttemptAt! - retried.lastAttemptAt!).toBe(deliveryBackoffMs(1));

    fail = false;
    await deliveries.processDue(retried.nextAttemptAt!, 10, context(fetcher));
    const done = deliveries.listDeliveries()[0]!;
    expect(done).toMatchObject({ deliveryId: original.deliveryId, status: "succeeded", attempts: 2, responseStatus: 200 });
    expect(calls).toHaveLength(2);
    for (const call of calls) expect((call.init.headers as Record<string, string>)["x-opencounter-delivery-id"]).toBe(original.deliveryId);
  });

  it("honors Retry-After when it is longer than exponential backoff", async () => {
    const { deliveries } = setup();
    await createWebhook(deliveries);
    const { fetcher } = transport(() => new Response(null, { status: 429, headers: { "retry-after": "120" } }));
    deliveries.enqueue([deliveryEvent("firing")], T0);
    await deliveries.processDue(T0, 10, context(fetcher));
    const row = deliveries.listDeliveries()[0]!;
    expect(row).toMatchObject({ status: "pending", responseStatus: 429, error: "http_429", attempts: 1 });
    expect(row.nextAttemptAt! - row.lastAttemptAt!).toBe(120_000);
  });

  it("honors Retry-After on 408 and 5xx as on 429", async () => {
    for (const status of [408, 500, 503]) {
      const { deliveries } = setup();
      await createWebhook(deliveries);
      const { fetcher } = transport(() => new Response(null, { status, headers: { "retry-after": "3600" } }));
      deliveries.enqueue([deliveryEvent("firing")], T0);
      await deliveries.processDue(T0, 10, context(fetcher));
      const row = deliveries.listDeliveries()[0]!;
      expect(row).toMatchObject({ status: "pending", responseStatus: status, error: `http_${status}`, attempts: 1 });
      expect(row.nextAttemptAt! - row.lastAttemptAt!).toBe(3_600_000);
    }
  });

  it("marks timeouts retryable without exposing transport details", async () => {
    const { deliveries } = setup();
    await createWebhook(deliveries);
    const { fetcher } = transport(
      (_call) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = _call.init.signal;
          signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")));
        }),
    );
    deliveries.enqueue([deliveryEvent("firing")], T0);
    await deliveries.processDue(T0, 10, context(fetcher, 20));
    const row = deliveries.listDeliveries()[0]!;
    expect(row).toMatchObject({ status: "pending", error: "timeout", responseStatus: null });
    expect(deliveries.getDestination("ad_hook")).toMatchObject({ status: "failing", lastFailure: "timeout" });
  });

  it("blocks a stored private destination before using the transport", async () => {
    const { deliveries, sql } = setup();
    await createWebhook(deliveries);
    // Simulates a row written before validation tightened; delivery validates again every time.
    sql.exec(`UPDATE alert_destinations SET target = 'https://127.0.0.1/hook' WHERE id = 'ad_hook'`);
    const { calls, fetcher } = transport(() => new Response(null, { status: 200 }));
    deliveries.enqueue([deliveryEvent("firing")], T0);
    await deliveries.processDue(T0, 10, context(fetcher));
    expect(calls).toEqual([]);
    expect(deliveries.listDeliveries()[0]).toMatchObject({ status: "failed", error: "blocked_destination", responseStatus: null });
    expect(deliveries.getDestination("ad_hook")).toMatchObject({ status: "failing", lastFailure: "blocked_destination" });
  });

  it("does not retry redirects or invalid credentials and records only sanitized reason codes", async () => {
    for (const [status, error] of [
      [302, "redirect_blocked"],
      [401, "invalid_credentials"],
      [403, "invalid_credentials"],
    ] as const) {
      const { deliveries } = setup();
      await createWebhook(deliveries);
      const { fetcher } = transport(() => new Response("secret response body", { status }));
      deliveries.enqueue([deliveryEvent("firing")], T0);
      await deliveries.processDue(T0, 10, context(fetcher));
      expect(deliveries.listDeliveries()[0]).toMatchObject({ status: "failed", attempts: 1, responseStatus: status, error });
      expect(JSON.stringify(deliveries.getDestination("ad_hook"))).not.toContain("secret response body");
    }
  });

  it("cancels pending firing retries when the incident recovers, and delivers one firing and one recovery", async () => {
    const { deliveries } = setup();
    await createWebhook(deliveries);
    let failFiring = true;
    const seen: string[] = [];
    const { fetcher } = transport((call) => {
      const wire = JSON.parse(String(call.init.body)) as { transition: string };
      seen.push(wire.transition);
      return new Response(null, { status: failFiring && wire.transition === "firing" ? 500 : 200 });
    });
    const firing = deliveryEvent("firing", ["ad_hook"], "inc_same");
    deliveries.enqueue([firing], T0);
    await deliveries.processDue(T0, 10, context(fetcher));
    expect(deliveries.listDeliveries()[0]).toMatchObject({ kind: "firing", status: "pending" });

    const recovery = deliveryEvent("recovered", ["ad_hook"], "inc_same");
    deliveries.enqueue([recovery], T0 + 1000);
    const rows = deliveries.listDeliveries();
    expect(rows.find((r) => r.kind === "firing")).toMatchObject({ status: "cancelled", error: "superseded_by_recovery" });
    expect(rows.find((r) => r.kind === "recovered")).toMatchObject({ status: "pending" });
    await deliveries.processDue(T0 + 2000, 10, context(fetcher));
    expect(seen).toEqual(["firing", "recovered"]);
    expect(deliveries.listDeliveries().map((r) => [r.kind, r.status])).toEqual([
      ["firing", "cancelled"],
      ["recovered", "succeeded"],
    ]);
    expect(deliveries.enqueue([firing, recovery], T0 + 3000)).toBe(0);
  });

  it("does not start a firing request when recovery commits during asynchronous send preparation", async () => {
    const { deliveries } = setup();
    await createWebhook(deliveries);
    const { calls, fetcher } = transport(() => new Response(null, { status: 200 }));
    deliveries.enqueue([deliveryEvent("firing", ["ad_hook"], "inc_race")], T0);
    const processing = deliveries.processDue(T0, 10, context(fetcher));
    // Decryption/signing yields before the network request. A recovery committed in that window
    // must win; only a request already on the network is allowed to finish as an obsolete firing.
    deliveries.enqueue([deliveryEvent("recovered", ["ad_hook"], "inc_race")], T0 + 1);
    await processing;
    expect(calls).toEqual([]);
    expect(deliveries.listDeliveries().find((r) => r.kind === "firing")).toMatchObject({ status: "cancelled", attempts: 0, error: "superseded_by_recovery" });
    expect(deliveries.listDeliveries().find((r) => r.kind === "recovered")).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("never revives a firing row cancelled while its network request is in flight", async () => {
    const { deliveries } = setup();
    await createWebhook(deliveries);
    let release!: (response: Response) => void;
    const { calls, fetcher } = transport(() => {
      // The request has already started, so this byte stream may still reach the receiver; the
      // durable logical row must nevertheless stay cancelled when the response returns.
      deliveries.enqueue([deliveryEvent("recovered", ["ad_hook"], "inc_inflight")], T0 + 1);
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    deliveries.enqueue([deliveryEvent("firing", ["ad_hook"], "inc_inflight")], T0);
    const processing = deliveries.processDue(T0, 10, context(fetcher));
    for (let i = 0; i < 50 && !calls.length; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(1);
    release(new Response(null, { status: 200 }));
    await processing;
    expect(deliveries.listDeliveries().find((r) => r.kind === "firing")).toMatchObject({ status: "cancelled", attempts: 0, error: "superseded_by_recovery" });
    expect(deliveries.listDeliveries().find((r) => r.kind === "recovered")).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("retries when the sealing key is temporarily unavailable instead of dropping the notification", async () => {
    const first = setup();
    await createWebhook(first.deliveries);
    first.deliveries.enqueue([deliveryEvent("firing")], T0);
    const withoutKeys = new AlertDeliveryStore(first.sql, first.transaction, () => []);
    await withoutKeys.processDue(T0, 10, context(transport(() => new Response(null, { status: 200 })).fetcher));
    expect(withoutKeys.listDeliveries()[0]).toMatchObject({ status: "pending", attempts: 1, error: "secret_unavailable" });
    expect(withoutKeys.listDeliveries()[0]!.nextAttemptAt).not.toBeNull();

    const restored = new AlertDeliveryStore(first.sql, first.transaction, () => ["master-secret"]);
    const { fetcher } = transport(() => new Response(null, { status: 200 }));
    await restored.processDue(withoutKeys.listDeliveries()[0]!.nextAttemptAt!, 10, context(fetcher));
    expect(restored.listDeliveries()[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  });

  it("delivers queue rows written before incident-start tracking", async () => {
    const { deliveries, sql } = setup();
    await createWebhook(deliveries);
    deliveries.enqueue([deliveryEvent("firing")], T0);
    const row = deliveries.listDeliveries()[0]!;
    const stored = sql.exec<{ event_json: string }>(`SELECT event_json FROM alert_deliveries WHERE delivery_id = ?`, row.deliveryId).toArray()[0]!.event_json;
    const oldFormat = JSON.parse(stored) as Record<string, unknown>;
    delete oldFormat.incidentStartedAt;
    sql.exec(`UPDATE alert_deliveries SET event_json = ? WHERE delivery_id = ?`, JSON.stringify(oldFormat), row.deliveryId);

    const { calls, fetcher } = transport(() => new Response(null, { status: 200 }));
    await deliveries.processDue(T0, 10, context(fetcher));
    expect(deliveries.listDeliveries()[0]).toMatchObject({ status: "succeeded" });
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ incidentStartedAt: null });
  });

  it("survives a restart because queue rows, event payloads and encrypted secrets are durable", async () => {
    const first = setup();
    await createWebhook(first.deliveries);
    first.deliveries.enqueue([deliveryEvent("firing")], T0);
    const before = first.deliveries.listDeliveries()[0]!;

    const restarted = new AlertDeliveryStore(first.sql, first.transaction, () => ["master-secret"]);
    const { fetcher, calls } = transport(() => new Response(null, { status: 200 }));
    await restarted.processDue(T0, 10, context(fetcher));
    expect(calls).toHaveLength(1);
    expect(restarted.listDeliveries()[0]).toMatchObject({ deliveryId: before.deliveryId, status: "succeeded" });
  });

  it("can decrypt with the previous key while rotating the encryption secret", async () => {
    const oldSetup = setup(["old-master"]);
    await createWebhook(oldSetup.deliveries);
    const rotated = new AlertDeliveryStore(oldSetup.sql, oldSetup.transaction, () => ["new-master", "old-master"]);
    const { fetcher } = transport(() => new Response(null, { status: 200 }));
    rotated.enqueue([deliveryEvent("firing")], T0);
    const result = await rotated.processDue(T0, 10, context(fetcher));
    expect(result.succeeded).toBe(1);
  });

  it("reseals every destination with the new key once an old secret is used", async () => {
    for (const use of ["delivery", "test"] as const) {
      const old = setup(["admin-token"]);
      await createWebhook(old.deliveries);
      await createWebhook(old.deliveries, "ad_idle");
      const both = new AlertDeliveryStore(old.sql, old.transaction, () => ["alerts-key", "admin-token"]);
      // The notification itself fails: resealing must not depend on the receiver.
      const { fetcher } = transport(() => new Response(null, { status: 500 }));
      if (use === "test") {
        // Any destination will do, even one that was sealed with the new key from the start.
        await createWebhook(both, "ad_new");
        await both.testDestination("ad_new", context(fetcher), T0);
      } else {
        both.enqueue([deliveryEvent("firing")], T0);
        await both.processDue(T0, 10, context(fetcher));
      }
      // The admin token is rotated: only the new key is left to open the secrets.
      const rotated = new AlertDeliveryStore(old.sql, old.transaction, () => ["alerts-key", "admin-token-2"]);
      const ok = transport(() => new Response(null, { status: 200 }));
      for (const id of ["ad_hook", "ad_idle"]) {
        expect(await rotated.testDestination(id, context(ok.fetcher), T0)).toMatchObject({ ok: true, error: null });
      }
      const headers = ok.calls[1]!.init.headers as Record<string, string>;
      const [, timestamp, signature] = headers["x-opencounter-signature"]!.match(/^t=(\d+),v1=([0-9a-f]+)$/)!;
      expect(signature).toBe(createHmac("sha256", "webhook-secret").update(`${timestamp}.${ok.calls[1]!.init.body}`).digest("hex"));
    }
  });

  it("does not reseal over a secret changed in the meantime", async () => {
    const old = setup(["admin-token"]);
    await createWebhook(old.deliveries);
    const sealed = () => old.sql.exec<{ secret_enc: string }>(`SELECT secret_enc FROM alert_destinations`).toArray()[0]!.secret_enc;
    // The edit lands while the reseal is encrypting the value it read.
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, "encrypt").mockImplementationOnce(async (...args: Parameters<typeof encrypt>) => {
      const out = await encrypt(...args);
      old.sql.exec(`UPDATE alert_destinations SET secret_enc = 'v1.edited'`);
      return out;
    });
    try {
      const both = new AlertDeliveryStore(old.sql, old.transaction, () => ["alerts-key", "admin-token"]);
      await both.testDestination("ad_hook", context(transport(() => new Response(null, { status: 200 })).fetcher), T0);
      expect(spy).toHaveBeenCalled();
      expect(sealed()).toBe("v1.edited");
    } finally {
      spy.mockRestore();
    }
  });

  it("sends to several destinations at once, one at a time and in order for each", async () => {
    const { deliveries } = setup();
    const ids = Array.from({ length: ALERT_DELIVERY_CONCURRENCY + 1 }, (_, i) => `ad_${i}`);
    for (const id of ids) await createWebhook(deliveries, id);
    const held: { id: string; release: () => void }[] = [];
    const open = new Map<string, number>();
    let most = 0;
    const sent: string[] = [];
    const { fetcher } = transport(async (call) => {
      const body = JSON.parse(String(call.init.body)) as { deliveryId: string };
      const row = deliveries.listDeliveries().find((d) => d.deliveryId === body.deliveryId)!;
      const id = row.destinationId;
      sent.push(`${id}:${row.incidentId}`);
      open.set(id, (open.get(id) ?? 0) + 1);
      expect(open.get(id)).toBe(1);
      most = Math.max(most, [...open.values()].reduce((a, b) => a + b, 0));
      await new Promise<void>((release) => held.push({ id, release }));
      open.set(id, 0);
      return new Response(null, { status: 200 });
    });
    deliveries.enqueue([deliveryEvent("firing", ids, "inc_1")], T0);
    deliveries.enqueue([deliveryEvent("firing", ["ad_0"], "inc_2")], T0 + 1);
    const first = deliveries.processDue(T0 + 1, 10, context(fetcher));
    // A second alarm during the batch shares the slots instead of doubling them.
    const second = deliveries.processDue(T0 + 1, 10, context(fetcher));
    await vi.waitFor(() => expect(held).toHaveLength(ALERT_DELIVERY_CONCURRENCY));
    expect(deliveries.nextDeliveryAt()).toBeNull();

    // ad_0 hangs; the others finish and the last destination is served without waiting for it.
    for (const h of held.filter((h) => h.id !== "ad_0")) h.release();
    await vi.waitFor(() => expect(held.at(-1)!.id).toBe(ids.at(-1)));
    held.at(-1)!.release();
    await vi.waitFor(() => expect(deliveries.listDeliveries().filter((d) => d.status === "succeeded")).toHaveLength(ids.length - 1));
    expect(sent).not.toContain("ad_0:inc_2");

    held.find((h) => h.id === "ad_0")!.release();
    await vi.waitFor(() => expect(sent).toContain("ad_0:inc_2"));
    held.at(-1)!.release();
    const counts = await Promise.all([first, second]);
    expect(counts[0].succeeded + counts[1].succeeded).toBe(ids.length + 1);
    expect(sent).toHaveLength(ids.length + 1);
    expect(most).toBe(ALERT_DELIVERY_CONCURRENCY);
  });

  it("bounds the persisted retry queue per bucket", async () => {
    const { deliveries } = setup();
    await createWebhook(deliveries);
    for (let i = 0; i < MAX_ALERT_DELIVERIES + 3; i++) deliveries.enqueue([deliveryEvent("firing", ["ad_hook"], `inc_${i}`)], T0 + i);
    const rows = deliveries.listDeliveries();
    expect(rows).toHaveLength(MAX_ALERT_DELIVERIES);
    expect(rows.some((row) => row.incidentId === "inc_0")).toBe(false);
    expect(rows.some((row) => row.incidentId === `inc_${MAX_ALERT_DELIVERIES + 2}`)).toBe(true);
  });

  it("gives up after the bounded attempt count", async () => {
    const { deliveries } = setup();
    await createWebhook(deliveries);
    const { fetcher, calls } = transport(() => new Response(null, { status: 500 }));
    deliveries.enqueue([deliveryEvent("firing")], T0);
    let due = T0;
    for (let i = 0; i < ALERT_DELIVERY_MAX_ATTEMPTS; i++) {
      await deliveries.processDue(due, 10, context(fetcher));
      due = deliveries.listDeliveries()[0]!.nextAttemptAt ?? due + 1;
    }
    expect(calls).toHaveLength(ALERT_DELIVERY_MAX_ATTEMPTS);
    expect(deliveries.listDeliveries()[0]).toMatchObject({ status: "failed", attempts: ALERT_DELIVERY_MAX_ATTEMPTS, error: "http_500" });
  });
});

describe("alert evaluation outbox", () => {
  it("queues firing and recovery atomically with their transitions for the destinations selected on the rule", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const { deliveries, store, sql, transaction } = setup();
      await createWebhook(deliveries);
      const alerts = new AlertStore(
        sql,
        transaction,
        store,
        (id) => `/dashboard#b/test/alerts?rule=${id}`,
        (event) => deliveries.enqueue([event], Date.now(), true),
      );
      alerts.create("al_outbox", { label: "High pool", name: "pool", condition: "above", metric: "lastValue", threshold: 10, window: "1m", destinationIds: ["ad_hook"] }, T0);
      store.insert([ev("pool", T0, { type: "gauge", value: 20 })], T0, true);
      const fired = alerts.evaluateDue(T0 + MIN, 10);
      expect(fired.deliveries).toHaveLength(1);
      expect(deliveries.listDeliveries()).toHaveLength(1);
      expect(deliveries.listDeliveries()[0]).toMatchObject({ eventId: fired.deliveries[0]!.eventId, kind: "firing", status: "pending" });

      store.insert([ev("pool", T0 + MIN, { type: "gauge", value: 0 })], T0 + MIN, true);
      const recovered = alerts.evaluateDue(T0 + 2 * MIN, 10);
      expect(recovered.deliveries).toHaveLength(1);
      const rows = deliveries.listDeliveries();
      expect(rows.find((r) => r.kind === "firing")).toMatchObject({ status: "cancelled" });
      expect(rows.find((r) => r.kind === "recovered")).toMatchObject({ status: "pending", eventId: recovered.deliveries[0]!.eventId });
    } finally {
      vi.useRealTimers();
    }
  });
});
