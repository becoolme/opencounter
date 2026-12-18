import { describe, expect, it, vi } from "vitest";
import { createClient } from "../sdk/index";

function fakeFetch(statuses: number[]) {
  const calls: { url: string; headers: Record<string, string>; events: { name: string; ok?: boolean; reason?: string }[] }[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init!.headers as Record<string, string>, events: JSON.parse(String(init!.body)).events });
    const status = statuses.shift() ?? 202;
    if (status === 0) throw new TypeError("network down");
    return new Response("{}", { status });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const base = { endpoint: "https://counter.test/", key: "oc_app_" + "a".repeat(64), flushIntervalMs: 0 };

describe("sdk", () => {
  it("sends to opencounter.app unless an endpoint is set", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ key: base.key, flushIntervalMs: 0, fetch: fn });
    c.track("signup");
    await c.flush();
    expect(calls[0]!.url).toBe("https://opencounter.app/v1/events");
    expect(() => createClient({ key: "" })).toThrow(/key is required/);
    expect(() => createClient({ key: "", disabled: true })).not.toThrow();
  });

  it("sends queued events in one request with the key", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn });
    c.track("signup", { props: { plan: "free" } });
    c.success("export");
    c.failure("export", "timeout");
    c.result("import", false);
    await c.flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://counter.test/v1/events");
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${base.key}`);
    expect(calls[0]!.events.map((e) => [e.name, e.ok, e.reason])).toEqual([
      ["signup", undefined, undefined],
      ["export", true, undefined],
      ["export", false, "timeout"],
      ["import", false, undefined],
    ]);
  });

  it("reports gauges with their value", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn });
    c.gauge("users_total", 12873, { ts: 1_800_000_000_000 });
    await c.flush();
    expect(calls[0]!.events).toEqual([{ name: "users_total", type: "gauge", value: 12873, ts: 1_800_000_000_000 }]);
  });

  it("normalizes a gauge freshness monitor to milliseconds", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn });
    c.gauge("pool_size", 0, { expectedInterval: "5m", grace: "1m" });
    await c.flush();
    expect(calls[0]!.events).toMatchObject([{ name: "pool_size", type: "gauge", value: 0, expectedIntervalMs: 300_000, graceMs: 60_000 }]);
    expect(() => c.gauge("pool_size", 1, { expectedInterval: "soon" })).toThrow(TypeError);
    expect(() => c.gauge("pool_size", 1, { expectedInterval: 0 })).toThrow(TypeError);
    expect(() => c.gauge("pool_size", 1, { expectedInterval: "3651d" })).toThrow(TypeError);
    expect(() => c.gauge("pool_size", 1, { expectedInterval: "5m", expectedIntervalMs: 60_000 })).toThrow(TypeError);
    expect(() => c.gauge("pool_size", 1, { grace: "1m" })).toThrow(TypeError);
  });

  it("flushes on its own once flushAt events are queued", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn, flushAt: 2 });
    c.track("a");
    expect(calls).toHaveLength(0);
    c.track("b");
    await c.flush();
    expect(calls[0]!.events).toHaveLength(2);
  });

  it("retries on 5xx and network errors, then drops after maxAttempts", async () => {
    const onError = vi.fn();
    const { fn, calls } = fakeFetch([503, 0, 500]);
    const c = createClient({ ...base, fetch: fn, onError, maxAttempts: 3 });
    c.track("a");
    await c.flush();
    await c.flush();
    expect(onError).not.toHaveBeenCalled();
    await c.flush();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 1);
    await c.flush();
    expect(calls).toHaveLength(3);
  });

  it("drops a batch the server rejects with 4xx", async () => {
    const onError = vi.fn();
    const { fn, calls } = fakeFetch([400]);
    const c = createClient({ ...base, fetch: fn, onError });
    c.track("a");
    await c.flush();
    await c.flush();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 1);
    expect(calls).toHaveLength(1);
  });

  it("does nothing when disabled", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn, disabled: true });
    c.track("a");
    await c.flush();
    expect(calls).toHaveLength(0);
  });
});
