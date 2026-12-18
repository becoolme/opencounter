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

  it("sends page view web context with original visitor context", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn });
    c.track("$pv", {
      ip: "203.0.113.7",
      web: {
        url: "https://shop.example/pricing?utm_source=newsletter",
        referrer: "https://news.example/",
        language: "en-CA",
        viewportWidth: 1366,
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
        country: "CA",
        region: "ON",
      },
      props: { variant: "B" },
    });
    await c.flush();
    expect(calls[0]!.events).toEqual([
      {
        name: "$pv",
        ip: "203.0.113.7",
        web: {
          url: "https://shop.example/pricing?utm_source=newsletter",
          referrer: "https://news.example/",
          language: "en-CA",
          viewportWidth: 1366,
          userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
          country: "CA",
          region: "ON",
        },
        props: { variant: "B" },
        ts: expect.any(Number),
      },
    ]);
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
