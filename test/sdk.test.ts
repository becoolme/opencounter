import { describe, expect, it, vi } from "vitest";
import { createClient } from "../sdk/index";
import { experimentBucket, pickVariant } from "../sdk/experiment";
import { parseBatch } from "../src/validate";

type FakeStatus = number | { status: number; headers?: Record<string, string> };

function fakeFetch(statuses: FakeStatus[]) {
  const calls: { url: string; headers: Record<string, string>; events: { name: string; idempotencyKey?: string; type?: string; histogram?: string; unit?: string; value?: number; ok?: boolean; reason?: string; ts?: number; props?: Record<string, unknown>; expectedIntervalMs?: number; graceMs?: number }[] }[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init!.headers as Record<string, string>, events: JSON.parse(String(init!.body)).events });
    const next = statuses.shift() ?? 202;
    const status = typeof next === "number" ? next : next.status;
    if (status === 0) throw new TypeError("network down");
    return new Response("{}", { status, headers: typeof next === "number" ? undefined : next.headers });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

// Generated idempotency keys are random, so wire-format tests turn them off; the retry tests below cover them.
const base = { endpoint: "https://counter.test/", key: "oc_app_" + "a".repeat(64), flushIntervalMs: 0, autoIdempotencyKey: false };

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

  it("passes idempotencyKey through event options and retries unchanged", async () => {
    const onError = vi.fn();
    const { fn, calls } = fakeFetch([503, 202]);
    const c = createClient({ ...base, fetch: fn, onError });
    c.track("signup", { idempotencyKey: "signup-1" });
    c.success("export", { idempotencyKey: "export-1" });
    c.failure("export", "timeout", { idempotencyKey: "export-2" });
    c.result("import", false, { idempotencyKey: "import-1" });
    c.gauge("users_total", 5, { idempotencyKey: "gauge-1" });
    await c.flush();
    await c.flush();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.events).toEqual(calls[1]!.events);
    expect(calls[0]!.events.map((e) => e.idempotencyKey)).toEqual([
      "signup-1",
      "export-1",
      "export-2",
      "import-1",
      "gauge-1",
    ]);
    expect(onError).not.toHaveBeenCalled();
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


  it("sends page views through the pageview helper", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn });
    c.pageview({
      ip: "203.0.113.7",
      web: { url: "https://shop.example/pricing?utm_source=newsletter", referrer: "https://news.example/", language: "en-CA" },
      props: { variant: "B" },
    });
    await c.flush();
    expect(calls[0]!.events).toEqual([
      {
        name: "$pv",
        ip: "203.0.113.7",
        web: { url: "https://shop.example/pricing?utm_source=newsletter", referrer: "https://news.example/", language: "en-CA" },
        props: { variant: "B" },
        ts: expect.any(Number),
      },
    ]);
  });

  it("sends timings with the versioned millisecond wire format and keeps numeric tracks", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn });
    c.track("export_run", { value: 1240, ts: 1_800_000_000_001 });
    c.timing("request_duration", 350, { ts: 1_800_000_000_002, ok: true, props: { route: "/checkout" } });
    c.timing("request_duration", 0, { ts: 1_800_000_000_003 });
    await c.flush();
    expect(calls[0]!.events).toEqual([
      { name: "export_run", value: 1240, ts: 1_800_000_000_001 },
      { name: "request_duration", type: "timing", histogram: "v1", unit: "ms", value: 350, ts: 1_800_000_000_002, ok: true, props: { route: "/checkout" } },
      { name: "request_duration", type: "timing", histogram: "v1", unit: "ms", value: 0, ts: 1_800_000_000_003 },
    ]);
  });

  it("rejects invalid timing samples before queueing", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn });
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => c.timing("request_duration", bad)).toThrow(RangeError);
    }
    expect(() => c.timing("request_duration", "350" as unknown as number)).toThrow(RangeError);
    await c.flush();
    expect(calls).toHaveLength(0);
    // A disabled client is a true no-op, even for invalid samples.
    const off = createClient({ ...base, fetch: fn, disabled: true });
    expect(() => off.timing("request_duration", -1)).not.toThrow();
  });

  it("serializes explicit counter increments, defaulting to one and preserving zero", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn });
    c.increment("whois_inserted", 618, { ts: 1_800_000_000_001, props: { region: "eu" }, idempotencyKey: "whois-618" });
    c.increment("whois_inserted");
    c.increment("whois_inserted", 0);
    c.increment("credits_spent", 12.5);
    await c.flush();
    expect(calls[0]!.events).toEqual([
      { name: "whois_inserted", type: "counter", value: 618, ts: 1_800_000_000_001, props: { region: "eu" }, idempotencyKey: "whois-618" },
      { name: "whois_inserted", type: "counter", value: 1, ts: expect.any(Number) },
      { name: "whois_inserted", type: "counter", value: 0, ts: expect.any(Number) },
      { name: "credits_spent", type: "counter", value: 12.5, ts: expect.any(Number) },
    ]);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0.5, "618" as unknown as number]) {
      expect(() => c.increment("whois_inserted", bad)).toThrow(TypeError);
    }
    expect(() => c.increment("whois_inserted", -1)).toThrow(/nonnegative.*gauge/i);
    await c.flush();
    expect(calls).toHaveLength(1);
    // A disabled client is a true no-op, even for invalid amounts.
    const off = createClient({ ...base, fetch: fn, disabled: true });
    expect(() => off.increment("whois_inserted", Number.NaN)).not.toThrow();
    expect(() => off.increment("whois_inserted", -1)).not.toThrow();
  });

  it("serializes heartbeats as counted events with the freshness fields", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn });
    c.heartbeat("whois_worker", { expectedInterval: "5m", ts: 1_800_000_000_010, props: { role: "whois" }, idempotencyKey: "hb-1" });
    c.heartbeat("whois_worker", { expectedInterval: "5m" });
    c.heartbeat("whois_worker", { expectedIntervalMs: 300_000, graceMs: 60_000 });
    c.heartbeat("bare_worker");
    await c.flush();
    expect(calls[0]!.events).toEqual([
      { name: "whois_worker", ts: 1_800_000_000_010, props: { role: "whois" }, idempotencyKey: "hb-1", expectedIntervalMs: 300_000, graceMs: 0 },
      { name: "whois_worker", ts: expect.any(Number), expectedIntervalMs: 300_000, graceMs: 0 },
      { name: "whois_worker", ts: expect.any(Number), expectedIntervalMs: 300_000, graceMs: 60_000 },
      { name: "bare_worker", ts: expect.any(Number) },
    ]);
    expect(calls[0]!.events.some((e) => e.type !== undefined || e.value !== undefined)).toBe(false);
    for (const bad of [
      { expectedInterval: "soon" },
      { expectedInterval: 0 },
      { expectedInterval: "3651d" },
      { expectedInterval: "5m", expectedIntervalMs: 60_000 },
      { grace: "1m" },
    ]) {
      expect(() => c.heartbeat("whois_worker", bad)).toThrow(TypeError);
    }
    const off = createClient({ ...base, fetch: fn, disabled: true });
    expect(() => off.heartbeat("whois_worker", { expectedInterval: "soon" })).not.toThrow();
  });

  it("batches increments and heartbeats, and shutdown flushes what is queued", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn, flushAt: 2 });
    c.increment("whois_inserted", 2);
    c.heartbeat("whois_worker", { expectedInterval: "5m" });
    await c.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.events.map((e) => e.name)).toEqual(["whois_inserted", "whois_worker"]);
    c.result("whois_job", false, { reason: "timeout" });
    c.increment("whois_inserted");
    await c.shutdown();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.events).toMatchObject([
      { name: "whois_job", ok: false, reason: "timeout" },
      { name: "whois_inserted", type: "counter", value: 1 },
    ]);
  });

  it("keeps result for outcomes with a failure reason", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn });
    c.result("whois_lookup", false, { reason: "timeout", ts: 1_800_000_000_020 });
    c.result("whois_lookup", true, { ts: 1_800_000_000_021 });
    await c.flush();
    expect(calls[0]!.events).toEqual([
      { name: "whois_lookup", ts: 1_800_000_000_020, ok: false, reason: "timeout" },
      { name: "whois_lookup", ts: 1_800_000_000_021, ok: true },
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

  it("keeps a 429 batch and retries with the same idempotency key after Retry-After", async () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const { fn, calls } = fakeFetch([{ status: 429, headers: { "retry-after": "120" } }, 202]);
      const c = createClient({ ...base, fetch: fn, onError, maxAttempts: 3 });
      c.track("signup", { idempotencyKey: "signup-1" });
      await c.flush();
      expect(calls).toHaveLength(1);
      expect(onError).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(119_999);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(2);
      expect(calls[1]!.events).toEqual(calls[0]!.events);
      expect(calls[1]!.events[0]!.idempotencyKey).toBe("signup-1");
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("queues new events until Retry-After passes, even past flushAt", async () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const { fn, calls } = fakeFetch([{ status: 429, headers: { "retry-after": "60" } }]);
      const c = createClient({ ...base, fetch: fn, onError, flushAt: 5, flushIntervalMs: 1000, maxAttempts: 3 });
      for (let i = 0; i < 59; i++) {
        c.track("tick");
        await vi.advanceTimersByTimeAsync(1000);
      }
      // One refused send, then nothing although flushAt and flushIntervalMs passed many times.
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls).toHaveLength(2);
      expect(calls[1]!.events).toHaveLength(59);

      // Normal batching resumes after the accepted send.
      for (let i = 0; i < 5; i++) c.track("tick");
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(3);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds sends that were already waiting when the refusal arrived", async () => {
    vi.useFakeTimers();
    try {
      const sizes: number[] = [];
      const fn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        sizes.push(JSON.parse(String(init!.body)).events.length);
        await new Promise((resolve) => setTimeout(resolve, 100));
        return sizes.length === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "60" } }) : new Response("{}", { status: 202 });
      });
      const c = createClient({ ...base, fetch: fn as unknown as typeof fetch, flushAt: 2, flushIntervalMs: 1000 });
      c.track("a");
      c.track("b");
      await vi.advanceTimersByTimeAsync(10);
      // Queued while the first send is in flight: one by flushAt, one by the timer.
      c.track("c");
      c.track("d");
      c.track("e");
      await vi.advanceTimersByTimeAsync(59_000);
      expect(sizes).toEqual([2]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(sizes).toEqual([2, 5]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends at once on an explicit flush during a Retry-After wait", async () => {
    const { fn, calls } = fakeFetch([{ status: 429, headers: { "retry-after": "60" } }, 202]);
    const c = createClient({ ...base, fetch: fn });
    c.track("a");
    await c.flush();
    await c.flush();
    expect(calls).toHaveLength(2);
  });

  it("reports refused events with the refusal instead of dropping them silently", async () => {
    const onError = vi.fn();
    const { fn, calls } = fakeFetch([429, 429, 429]);
    const c = createClient({ ...base, fetch: fn, onError, maxAttempts: 3 });
    c.track("a");
    await c.flush();
    await c.flush();
    expect(onError).not.toHaveBeenCalled();
    await c.flush();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("429") }), 1);
    expect(calls).toHaveLength(3);
  });

  it("reports events still queued when shutdown finishes after a refusal", async () => {
    const onError = vi.fn();
    const { fn, calls } = fakeFetch([{ status: 429, headers: { "retry-after": "60" } }]);
    const c = createClient({ ...base, fetch: fn, onError, maxAttempts: 5 });
    c.track("a");
    await c.shutdown();
    expect(calls).toHaveLength(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("429") }), 1);
  });

  it("gives each event a generated idempotency key by default and keeps it on retry", async () => {
    const { fn, calls } = fakeFetch([503, 202]);
    const c = createClient({ endpoint: base.endpoint, key: base.key, flushIntervalMs: 0, fetch: fn });
    c.track("a");
    c.increment("b", 2);
    c.track("c", { idempotencyKey: "mine" });
    await c.flush();
    await c.flush();
    const [first, second] = calls.map((call) => call.events.map((e) => e.idempotencyKey));
    expect(first![0]).toMatch(/^oc-[0-9a-f]{24}-[0-9a-z]+$/);
    expect(new Set(first).size).toBe(3);
    expect(first![2]).toBe("mine");
    expect(second).toEqual(first);
    expect(calls[1]!.events).toEqual(calls[0]!.events);
  });

  it("backs off exponentially between automatic retries, up to a minute", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5); // no jitter
    try {
      const { fn, calls } = fakeFetch(Array(10).fill(503));
      const c = createClient({ ...base, fetch: fn, flushIntervalMs: 1000 });
      c.track("a");
      const at: number[] = [];
      for (let t = 0; t < 200_000; t += 100) {
        await vi.advanceTimersByTimeAsync(100);
        while (at.length < calls.length) at.push(t + 100);
      }
      const gaps = at.slice(1).map((t, i) => t - at[i]!);
      expect(gaps.slice(0, 8)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not send early when flushAt is reached during a backoff", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      const { fn, calls } = fakeFetch([503, 503]);
      const c = createClient({ ...base, fetch: fn, flushIntervalMs: 1000, flushAt: 2 });
      c.track("a");
      c.track("b");
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toHaveLength(2);
      c.track("c");
      c.track("d");
      await vi.advanceTimersByTimeAsync(1999);
      expect(calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(3);
      expect(calls[2]!.events).toHaveLength(4);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps retrying until maxRetryAge, then reports the events as dropped", async () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const { fn, calls } = fakeFetch(Array(100).fill(0));
      const c = createClient({ ...base, fetch: fn, onError, flushIntervalMs: 1000, maxRetryAge: "30s" });
      c.track("a");
      await vi.advanceTimersByTimeAsync(29_000);
      expect(onError).not.toHaveBeenCalled();
      expect(calls.length).toBeGreaterThan(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "network down" }), 1);
      const sent = calls.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(calls).toHaveLength(sent);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a maxRetryAge past the server's 24-hour idempotency window", () => {
    expect(() => createClient({ ...base, maxRetryAge: "25h" })).toThrow(/at most 24h/);
    expect(() => createClient({ ...base, maxRetryAge: 0 })).toThrow(/longer than zero/);
    expect(() => createClient({ ...base, maxRetryAge: "24h" })).not.toThrow();
  });

  describe("storage", () => {
    function memoryStorage(initial: string | null = null) {
      const box = { data: initial, saves: 0 };
      return { box, storage: { load: async () => box.data, save: async (d: string) => { box.data = d; box.saves++; } } };
    }

    it("saves undelivered events and sends them from the next client with the same keys", async () => {
      const { box, storage } = memoryStorage();
      const first = fakeFetch([503]);
      const a = createClient({ endpoint: base.endpoint, key: base.key, flushIntervalMs: 0, fetch: first.fn, storage, onError: vi.fn() });
      a.track("signup", { ts: 1_800_000_000_000 });
      await a.flush();
      expect(JSON.parse(box.data!).events).toHaveLength(1);

      const second = fakeFetch([202]);
      const b = createClient({ endpoint: base.endpoint, key: base.key, flushIntervalMs: 0, fetch: second.fn, storage });
      b.track("later");
      await b.flush();
      expect(second.calls[0]!.events.map((e) => e.name)).toEqual(["signup", "later"]);
      expect(second.calls[0]!.events[0]).toEqual(first.calls[0]!.events[0]);
      expect(JSON.parse(box.data!).events).toEqual([]);

      // Nothing left to clear: later sends do not write to storage again.
      const saves = box.saves;
      b.track("more");
      await b.flush();
      expect(box.saves).toBe(saves);
    });

    it("keeps events in storage at shutdown instead of reporting them dropped", async () => {
      const { box, storage } = memoryStorage();
      const onError = vi.fn();
      const { fn } = fakeFetch([0]);
      const c = createClient({ ...base, fetch: fn, storage, onError });
      c.track("a");
      await c.shutdown();
      expect(onError).not.toHaveBeenCalled();
      expect(JSON.parse(box.data!).events.map((q: { event: { name: string } }) => q.event.name)).toEqual(["a"]);
    });

    it("drops stored events older than maxRetryAge and ignores unreadable data", async () => {
      const now = Date.now();
      const old = { event: { name: "old", ts: now - 7_200_000 }, attempts: 1, queuedAt: now - 7_200_000 };
      const recent = { event: { name: "recent", ts: now - 60_000 }, attempts: 1, queuedAt: now - 60_000 };
      const { storage } = memoryStorage(JSON.stringify({ v: 1, events: [old, recent] }));
      const onError = vi.fn();
      const { fn, calls } = fakeFetch([202]);
      const c = createClient({ ...base, fetch: fn, storage, onError });
      await c.flush();
      expect(calls[0]!.events.map((e) => e.name)).toEqual(["recent"]);
      expect(onError).toHaveBeenCalledWith(expect.any(Error), 1);

      const broken = memoryStorage("not json");
      const d = createClient({ ...base, fetch: fakeFetch([]).fn, storage: broken.storage });
      await d.flush();
      expect(JSON.parse(broken.box.data!)).toEqual({ v: 1, events: [] });
    });

    it("reports a failing storage and keeps retrying from memory", async () => {
      const onError = vi.fn();
      const storage = { load: () => null, save: () => { throw new Error("disk full"); } };
      const { fn, calls } = fakeFetch([503, 202]);
      const c = createClient({ ...base, fetch: fn, storage, onError });
      c.track("a");
      await c.flush();
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "disk full" }), 0);
      await c.flush();
      expect(calls).toHaveLength(2);
      expect(calls[1]!.events.map((e) => e.name)).toEqual(["a"]);
    });

    it("reports undelivered events at shutdown when storage cannot save them", async () => {
      const onError = vi.fn();
      const storage = { load: () => null, save: () => { throw new Error("disk full"); } };
      const c = createClient({ ...base, fetch: fakeFetch([0]).fn, storage, onError });
      c.track("a");
      await c.shutdown();
      expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: "network down" }), 1);
    });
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

  it("assigns experiment variants deterministically and exposes once per user", async () => {
    const { fn, calls } = fakeFetch([]);
    const c = createClient({ ...base, fetch: fn });
    const variants = ["control", { key: "green", weight: 3 }];
    const v = c.experiment("pricing", variants, { distinctId: "user_1" });
    expect(c.experiment("pricing", variants, { distinctId: "user_1" })).toBe(v);
    expect(createClient({ ...base, fetch: fn }).experiment("pricing", variants, { distinctId: "user_1" })).toBe(v);
    c.experiment("pricing", variants, { distinctId: "user_2", expose: false });
    c.track("signup", { distinctId: "user_1", exp: { pricing: v } });
    await c.flush();
    expect(calls[0]!.events).toMatchObject([
      { name: "$exp", distinctId: "user_1", exp: { pricing: v } },
      { name: "signup", distinctId: "user_1", exp: { pricing: v } },
    ]);
    expect(parseBatch({ events: calls[0]!.events }, Date.now(), "live").ok).toBe(true);
    expect(() => c.experiment("pricing", variants, {} as never)).toThrow(/distinctId/);
    expect(() => c.experiment("pricing", ["a"], { distinctId: "u" })).toThrow(TypeError);
  });

  it("splits users by weight", () => {
    const counts = { a: 0, b: 0 };
    for (let i = 0; i < 20_000; i++) counts[pickVariant([{ key: "a", weight: 1 }, { key: "b", weight: 3 }], experimentBucket("exp", `user_${i}`)) as "a" | "b"]++;
    expect(counts.b / 20_000).toBeGreaterThan(0.73);
    expect(counts.b / 20_000).toBeLessThan(0.77);
    // Different experiments split the same users independently.
    let same = 0;
    for (let i = 0; i < 20_000; i++) if ((experimentBucket("x", `u${i}`) < 0.5) === (experimentBucket("y", `u${i}`) < 0.5)) same++;
    expect(same / 20_000).toBeGreaterThan(0.48);
    expect(same / 20_000).toBeLessThan(0.52);
  });
});
