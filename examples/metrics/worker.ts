/**
 * Minimal Cloudflare Worker showing the five common SDK instrumentation paths:
 * ordinary track, explicit counter increment, gauge reading, heartbeat liveness and outcome.
 * One request records one example of each, then flushes them together with ctx.waitUntil.
 */
import { createClient } from "../../sdk/index";

export interface MetricsEnv {
  /** Bucket ingest key (oc_<bucket>_<secret>). */
  OPENCOUNTER_KEY: string;
  /** Optional; defaults to https://opencounter.app. Set it for a self-hosted Worker. */
  OPENCOUNTER_ENDPOINT?: string;
}

export default {
  async fetch(_request: Request, env: MetricsEnv, ctx: ExecutionContext): Promise<Response> {
    const counter = createClient({
      key: env.OPENCOUNTER_KEY,
      ...(env.OPENCOUNTER_ENDPOINT ? { endpoint: env.OPENCOUNTER_ENDPOINT } : {}),
      // Send explicitly with ctx.waitUntil(counter.flush()) at the end of the request.
      flushIntervalMs: 0,
    });

    // Ordinary track: counts one event. value is a sample (here ms) and does not inflate total.
    counter.track("user_signed_up", { props: { plan: "free" }, value: 1240 });
    // Explicit counter: total increases by the amount; omitted amount is 1, zero is preserved.
    counter.increment("whois_inserted", 618);
    // Gauge: a reading, so charts show the latest value instead of adding readings up.
    counter.gauge("queue_depth", 12, { expectedInterval: "5m", grace: "1m" });
    // Heartbeat: counted liveness event with a freshness monitor. Keep one stable name per
    // service or worker role, never one per process ID. The dashboard shows last activity
    // (Last seen) and an overdue state after expectedInterval plus grace.
    counter.heartbeat("whois_worker", { expectedInterval: "5m" });
    // Outcome: result(name, ok, options) records ok/fail and successRate; a failure can name
    // a reason, and each failed result counts as one failure.
    const lookupOk = true;
    counter.result("whois_lookup", lookupOk, lookupOk ? {} : { reason: "timeout" });

    ctx.waitUntil(counter.flush());
    return Response.json({ ok: true });
  },
};
