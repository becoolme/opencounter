import { describe, expect, it } from "vitest";
import { eventFingerprint, eventFingerprintSet, LIMITS, parseBatch, parseIp, validationErrorCode } from "../src/validate";
import { WEB_LIMITS } from "../src/web";

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

describe("validationErrorCode", () => {
  it("maps validation messages to stable codes without attacker-controlled text", () => {
    expect(validationErrorCode('Unknown field "password"')).toBe("unknown_field");
    expect(validationErrorCode('name must look like "export_run"')).toBe("invalid_name");
    expect(validationErrorCode("ts is required when importing")).toBe("missing_ts");
    expect(validationErrorCode("props may have at most 25 keys")).toBe("too_many_props");
    expect(validationErrorCode('props.token must be a string, number, boolean or null')).toBe("invalid_prop_value");
    expect(validationErrorCode('event name "order_12345" would exceed the bucket limit of 1000 distinct event names; move the variable part into props or delete an unused event name')).toBe("event_name_limit");
    expect(validationErrorCode("something unforeseen")).toBe("invalid_event");
    for (const code of ["unknown_field", "invalid_name", "missing_ts", "too_many_props", "invalid_prop_value", "event_name_limit", "invalid_event"]) {
      expect(code).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });
});

describe("parseBatch", () => {
  it("accepts one event, an array, or an events wrapper", () => {
    for (const body of [{ name: "a" }, [{ name: "a" }], { events: [{ name: "a" }] }]) {
      const r = parseBatch(body, NOW);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.events).toEqual([
        { name: "a", ts: NOW, ok: null, reason: null, value: null, distinctId: null, props: null },
      ]);
    }
  });

  it("keeps every field it knows", () => {
    const r = parseBatch(
      { name: "export_run", ts: "2026-12-09T11:30:00Z", ok: false, reason: "timeout", value: 1.5, distinctId: "u1", props: { plan: "pro", n: 2, beta: true, x: null } },
      NOW,
    );
    expect(r).toEqual({
      ok: true,
      events: [{ name: "export_run", ts: NOW - 30 * 60_000, ok: false, reason: "timeout", value: 1.5, distinctId: "u1", props: { plan: "pro", n: 2, beta: true, x: null } }],
      ips: [null],
    });
  });

  it("normalizes freshness monitor durations and rejects invalid settings", () => {
    const r = parseBatch({ name: "pool", type: "gauge", value: 0, expectedInterval: "5m", grace: "1m" }, NOW);
    expect(r).toMatchObject({ ok: true, events: [{ expectedIntervalMs: 300_000, graceMs: 60_000 }] });
    expect(parseBatch({ name: "pool", expectedIntervalMs: "1h30m", graceMs: 0 }, NOW)).toMatchObject({
      ok: true,
      events: [{ expectedIntervalMs: 5_400_000, graceMs: 0 }],
    });
    for (const event of [
      { name: "pool", expectedInterval: "soon" },
      { name: "pool", expectedInterval: 0 },
      { name: "pool", expectedInterval: "3651d" },
      { name: "pool", expectedInterval: "5m", grace: -1 },
      { name: "pool", grace: "1m" },
      { name: "pool", expectedInterval: "5m", expectedIntervalMs: 300_001 },
    ]) {
      expect(parseBatch(event, NOW).ok, JSON.stringify(event)).toBe(false);
    }
  });

  it("keeps explicit types and marks gauges, which need a value", () => {
    expect(parseBatch({ name: "users", type: "gauge", value: 12873 }, NOW)).toEqual({
      ok: true,
      events: [{ name: "users", type: "gauge", ts: NOW, ok: null, reason: null, value: 12873, distinctId: null, props: null }],
      ips: [null],
    });
    const counter = parseBatch({ name: "a", type: "counter" }, NOW);
    expect(counter.ok && counter.events[0]).toMatchObject({ type: "counter" });
    expect(parseBatch({ name: "users", type: "gauge" }, NOW)).toMatchObject({ ok: false, errors: [{ message: "a gauge needs a value" }] });
    expect(parseBatch({ name: "a", type: "sum" }, NOW)).toMatchObject({ ok: false });
  });

  it("rejects the whole batch and says which events are wrong", () => {
    const r = parseBatch([{ name: "ok" }, { name: "has space" }, { name: "x", extra: 1 }, { name: "y", ok: "yes" }], NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.index)).toEqual([1, 2, 3]);
  });

  it("rejects times too far in the past or future", () => {
    expect(parseBatch({ name: "a", ts: NOW - LIMITS.maxPastMs - 1 }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", ts: NOW + LIMITS.maxFutureMs + 1 }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", ts: "yesterday" }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", ts: NOW - 86_400_000 }, NOW).ok).toBe(true);
  });

  it("limits props", () => {
    const many = Object.fromEntries(Array.from({ length: LIMITS.maxProps + 1 }, (_, i) => [`k${i}`, i]));
    expect(parseBatch({ name: "a", props: many }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", props: { "bad key": 1 } }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", props: { nested: { x: 1 } } }, NOW).ok).toBe(false);
    expect(parseBatch({ name: "a", props: { s: "x".repeat(LIMITS.maxPropStringLength + 1) } }, NOW).ok).toBe(false);
    const proto = parseBatch({ name: "a", props: JSON.parse('{"__proto__":"safe"}') }, NOW);
    expect(proto.ok).toBe(true);
    if (proto.ok) {
      expect(Object.prototype.hasOwnProperty.call(proto.events[0]!.props, "__proto__")).toBe(true);
      expect((proto.events[0]!.props as Record<string, unknown>).__proto__).toBe("safe");
    }
  });

  it("limits the magnitude of value on ingest, imports and explicit counters", () => {
    const message = `value must be between -${LIMITS.maxValue} and ${LIMITS.maxValue}`;
    for (const mode of ["live", "import"] as const) {
      for (const body of [
        { name: "a", value: LIMITS.maxValue + 1 },
        { name: "a", value: -(LIMITS.maxValue + 1) },
        { name: "a", type: "counter", value: 1e308 },
        { name: "a", type: "gauge", value: -1e308 },
        { name: "a", type: "timing", value: 1e308 },
      ]) {
        const r = parseBatch({ ...body, ts: NOW }, NOW, mode);
        expect(r, JSON.stringify(body)).toMatchObject({ ok: false, errors: [{ index: 0, message }] });
        expect(validationErrorCode(message)).toBe("invalid_value");
      }
      for (const type of [undefined, "counter", "gauge", "timing"] as const) {
        for (const value of [LIMITS.maxValue, -LIMITS.maxValue]) {
          if (type === "timing" && value < 0) continue;
          const body = { name: "a", value, ts: NOW, ...(type === undefined ? {} : { type }) };
          const ok = parseBatch(body, NOW, mode).ok;
          if (mode === "live" && type === "counter" && value < 0) expect(ok, `${mode} ${type} ${value}`).toBe(false);
          else expect(ok, `${mode} ${type} ${value}`).toBe(true);
        }
      }
    }
  });

  it("limits the batch size and refuses empty batches", () => {
    expect(parseBatch([], NOW).ok).toBe(false);
    expect(parseBatch(Array.from({ length: LIMITS.maxBatch + 1 }, () => ({ name: "a" })), NOW).ok).toBe(false);
    expect(parseBatch("nope", NOW).ok).toBe(false);
  });
  it("needs ts on imports and lets them reach back past 7 days", () => {
    const old = NOW - 90 * 86_400_000;
    expect(parseBatch({ name: "a", ts: old }, NOW)).toMatchObject({ ok: false, errors: [{ message: expect.stringContaining("/import") }] });
    expect(parseBatch({ name: "a", ts: old }, NOW, "import")).toMatchObject({ ok: true, events: [{ ts: old }] });
    expect(parseBatch({ name: "a" }, NOW, "import")).toMatchObject({ ok: false, errors: [{ message: "ts is required when importing" }] });
    expect(parseBatch({ name: "a", ts: NOW - 3651 * 86_400_000 }, NOW, "import")).toMatchObject({ ok: false });
    expect(parseBatch({ name: "a", ts: NOW + 3_600_000 }, NOW, "import")).toMatchObject({ ok: false, errors: [{ message: "ts is in the future" }] });
  });

  it("normalizes each $pv in a batch with its own web context", () => {
    const r = parseBatch(
      [
        { name: "$pv", ip: "203.0.113.7", web: { url: "https://Shop.Example/One", referrer: "https://News.Example/" } },
        { name: "$pv", ip: "203.0.113.8", web: { url: "https://Shop.Example/Two?utm_source=email", route: "/items/:id" } },
      ],
      NOW,
    );
    expect(r).toMatchObject({ ok: true, ips: ["203.0.113.7", "203.0.113.8"] });
    if (!r.ok) return;
    expect(r.events.map((e) => e.web)).toMatchObject([
      { path: "/One", source: "news.example", channel: "referral", referrerHost: "news.example" },
      { path: "/Two", route: "/items/:id", source: "email", channel: "Unknown", referrerHost: null },
    ]);
  });

  it("takes a visitor IP for $pv and keeps it out of the event", () => {
    const r = parseBatch([{ name: "$pv", ip: "203.0.113.7", props: { page: "home" } }, { name: "signup", ip: "2001:DB8::1" }], NOW);
    expect(r).toMatchObject({ ok: true, ips: ["203.0.113.7", "2001:db8::1"] });
    if (r.ok) for (const e of r.events) expect(e).not.toHaveProperty("ip");
    expect(parseBatch({ name: "$pv" }, NOW)).toMatchObject({ ok: false, errors: [{ message: expect.stringContaining("$pv needs ip") }] });
    // From a browser the IP comes from the request.
    expect(parseBatch({ name: "$pv" }, NOW, "live", { browser: true })).toMatchObject({ ok: true, ips: [null] });
    expect(parseBatch({ name: "$pv", ip: "localhost" }, NOW)).toMatchObject({ ok: false, errors: [{ message: "ip must be an IPv4 or IPv6 address" }] });
    expect(parseBatch({ name: "$pv", ip: "1.2.3.4", type: "gauge", value: 1 }, NOW)).toMatchObject({ ok: false, errors: [{ message: "$pv is a counter" }] });
    // $pv is the only name that may start with $.
    expect(parseBatch({ name: "$other" }, NOW)).toMatchObject({ ok: false });
  });


  it("accepts timing samples with the versioned millisecond wire format", () => {
    const plain = parseBatch({ name: "request_duration", type: "timing", value: 350 }, NOW);
    expect(plain).toEqual({
      ok: true,
      events: [
        {
          name: "request_duration",
          type: "timing",
          histogram: "v1",
          unit: "ms",
          ts: NOW,
          ok: null,
          reason: null,
          value: 350,
          distinctId: null,
          props: null,
        },
      ],
      ips: [null],
    });
    expect(parseBatch({ name: "d", type: "timing", value: 0, unit: "ms", histogram: "v1", ok: true }, NOW)).toMatchObject({
      ok: true,
      events: [{ name: "d", type: "timing", histogram: "v1", unit: "ms", value: 0, ok: true }],
    });
    // Numeric track events keep their counter semantics and no timing fields.
    const numeric = parseBatch({ name: "export_run", value: 1.5 }, NOW);
    expect(numeric.ok && numeric.events[0]).toMatchObject({ name: "export_run", value: 1.5 });
    if (numeric.ok) {
      expect(numeric.events[0]).not.toHaveProperty("type");
      expect(numeric.events[0]).not.toHaveProperty("unit");
      expect(numeric.events[0]).not.toHaveProperty("histogram");
    }
  });

  it("rejects negative explicit counter values on live ingest and suggests a gauge", () => {
    for (const body of [
      { name: "rows", type: "counter", value: -30 },
      { name: "rows", type: "counter", value: -0.5 },
      { name: "$pv", type: "counter", value: -1, ip: "203.0.113.7" },
    ]) {
      const r = parseBatch(body, NOW);
      expect(r.ok, JSON.stringify(body)).toBe(false);
      if (!r.ok) {
        expect(r.errors).toHaveLength(1);
        expect(r.errors[0]!.index).toBe(0);
        expect(r.errors[0]!.message).toMatch(/value.*nonnegative.*counter/i);
        expect(r.errors[0]!.message).toMatch(/gauge/i);
        expect(validationErrorCode(r.errors[0]!.message)).toBe("invalid_value");
      }
    }
    // Zero, fractions and omitted counter values work as before.
    expect(parseBatch({ name: "rows", type: "counter", value: 0 }, NOW)).toMatchObject({ ok: true, events: [{ type: "counter", value: 0 }] });
    expect(parseBatch({ name: "rows", type: "counter", value: 12.5 }, NOW)).toMatchObject({ ok: true, events: [{ type: "counter", value: 12.5 }] });
    expect(parseBatch({ name: "rows", type: "counter" }, NOW)).toMatchObject({ ok: true, events: [{ type: "counter", value: null }] });
    // Negative measurements on untyped events and negative gauge readings stay valid.
    expect(parseBatch({ name: "temperature", value: -12.5 }, NOW)).toMatchObject({ ok: true, events: [{ name: "temperature", value: -12.5 }] });
    expect(parseBatch({ name: "balance", type: "gauge", value: -40 }, NOW)).toMatchObject({ ok: true, events: [{ name: "balance", type: "gauge", value: -40 }] });
  });

  it("rejects a whole batch when one explicit counter is negative", () => {
    const r = parseBatch(
      [
        { name: "rows", type: "counter", value: 10 },
        { name: "rows", type: "counter", value: -30 },
        { name: "other" },
      ],
      NOW,
    );
    expect(r).toMatchObject({ ok: false, errors: [{ index: 1, message: expect.stringMatching(/value.*nonnegative.*gauge/i) }] });
    if (!r.ok) expect(r.errors).toHaveLength(1);
  });

  it("keeps historical negative explicit counter increments on import", () => {
    const old = NOW - 90 * 86_400_000;
    expect(parseBatch({ name: "rows", type: "counter", value: -30, ts: old }, NOW, "import")).toMatchObject({
      ok: true,
      events: [{ name: "rows", type: "counter", value: -30, ts: old }],
    });
    // Other validation still applies to imports.
    expect(parseBatch({ name: "rows", type: "counter", value: Number.NEGATIVE_INFINITY, ts: old }, NOW, "import").ok).toBe(false);
    expect(parseBatch({ name: "rows", type: "counter", value: -1 }, NOW, "import")).toMatchObject({ ok: false, errors: [{ message: "ts is required when importing" }] });
  });

  it("rejects invalid timing samples, units and versions", () => {
    for (const [body, message] of [
      [{ name: "d", type: "timing" }, "a timing needs a value in milliseconds"],
      [{ name: "d", type: "timing", value: -1 }, "a timing value must be a finite nonnegative number of milliseconds"],
      [{ name: "d", type: "timing", value: Number.NaN }, "value must be a finite number"],
      [{ name: "d", type: "timing", value: Number.POSITIVE_INFINITY }, "value must be a finite number"],
      [{ name: "d", type: "timing", value: 1, unit: "s" }, 'unit must be "ms"'],
      [{ name: "d", type: "timing", value: 1, histogram: "v2" }, 'histogram must be "v1"'],
      [{ name: "d", value: 1, unit: "ms" }, "unit is only for timing events"],
      [{ name: "d", type: "gauge", value: 1, histogram: "v1" }, "histogram is only for timing events"],
      [{ name: "$pv", type: "timing", value: 1, ip: "203.0.113.7" }, "$pv is a counter"],
    ] as const) {
      expect(parseBatch(body, NOW), JSON.stringify(body)).toMatchObject({ ok: false, errors: [{ index: 0, message }] });
    }
  });

  it("rejects mixed event types under one name, in a batch or across batches", () => {
    const mixed = parseBatch(
      [
        { name: "latency", type: "timing", value: 1 },
        { name: "latency", value: 2 },
        { name: "users", type: "gauge", value: 1 },
        { name: "users", type: "timing", value: 3 },
      ],
      NOW,
    );
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) {
      expect(mixed.errors.map((e) => e.index)).toEqual([1, 3]);
      expect(mixed.errors[0]!.message).toContain('already a timing');
    }
    expect(parseBatch([{ name: "latency", type: "timing", value: 1 }, { name: "latency", type: "timing", value: 2 }], NOW).ok).toBe(true);
  });

  it("accepts a bounded opaque idempotencyKey and marks server-assigned timestamps", () => {
    const keyed = parseBatch({ name: "a", idempotencyKey: "order-42", props: { b: 2, a: 1 } }, NOW);
    expect(keyed).toMatchObject({
      ok: true,
      events: [{ name: "a", ts: NOW, idempotencyKey: "order-42", props: { b: 2, a: 1 } }],
    });
    expect(keyed.ok && keyed.events[0]).not.toHaveProperty("ip");
    // The internal timestamp marker is not enumerable, and server-assigned times are ignored.
    if (keyed.ok) expect(Object.keys(keyed.events[0]!)).not.toContain("serverTs");
    const later = parseBatch({ name: "a", idempotencyKey: "order-42", props: { b: 2, a: 1 } }, NOW + 5000);
    expect(keyed.ok && later.ok && eventFingerprint(keyed.events[0]!)).toBe(later.ok && eventFingerprint(later.events[0]!));
    const explicit = parseBatch({ name: "a", ts: "2026-12-09T11:00:00Z", idempotencyKey: "order-43" }, NOW);
    const explicitLater = parseBatch({ name: "a", ts: "2026-12-09T12:00:00Z", idempotencyKey: "order-43" }, NOW);
    expect(explicit.ok && explicitLater.ok && eventFingerprint(explicit.events[0]!)).not.toBe(
      explicitLater.ok && eventFingerprint(explicitLater.events[0]!),
    );
    // Unkeyed events stay exactly as before, and null means no key.
    expect(parseBatch({ name: "a", idempotencyKey: null }, NOW)).toEqual({
      ok: true,
      events: [{ name: "a", ts: NOW, ok: null, reason: null, value: null, distinctId: null, props: null }],
      ips: [null],
    });
    expect(parseBatch({ name: "a", idempotencyKey: "" }, NOW)).toMatchObject({ ok: false, errors: [{ index: 0, message: expect.stringContaining("idempotencyKey") }] });
    expect(parseBatch({ name: "a", idempotencyKey: 7 }, NOW)).toMatchObject({ ok: false });
    expect(parseBatch({ name: "a", idempotencyKey: "k".repeat(LIMITS.maxIdempotencyKeyLength) }, NOW).ok).toBe(true);
    expect(parseBatch({ name: "a", idempotencyKey: "k".repeat(LIMITS.maxIdempotencyKeyLength + 1) }, NOW).ok).toBe(false);
    const pv = parseBatch({ name: "$pv", ip: "203.0.113.7", idempotencyKey: "pv-1" }, NOW);
    const pvOther = parseBatch({ name: "$pv", ip: "203.0.113.8", idempotencyKey: "pv-1" }, NOW);
    expect(pv.ok && pv.events[0]).not.toHaveProperty("ip");
    expect(pv.ok && pvOther.ok && eventFingerprint(pv.events[0]!)).not.toBe(pvOther.ok && eventFingerprint(pvOther.events[0]!));
  });

  it("leaves request-derived web audience and geography out of keyed browser content", () => {
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    const chrome =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    const body = {
      name: "$pv",
      idempotencyKey: "pv-network",
      web: { url: "https://shop.example/pricing", userAgent: "Googlebot/2.1", country: "US", region: "TX" },
    };
    const first = parseBatch(body, NOW, "live", { browser: true, userAgent: iphone, country: "de", region: "BE" });
    const retry = parseBatch(body, NOW + 1000, "live", { browser: true, userAgent: chrome, country: "FR", region: "IDF" });
    expect(first.ok && retry.ok).toBe(true);
    if (first.ok && retry.ok) {
      expect(first.events[0]!.web).toMatchObject({ browser: "Safari", os: "iOS", country: "DE", region: "BE" });
      expect(retry.events[0]!.web).toMatchObject({ browser: "Chrome", os: "Windows", country: "FR", region: "IDF" });
      expect(eventFingerprint(first.events[0]!)).toBe(eventFingerprint(retry.events[0]!));
      expect(Object.keys(first.events[0]!)).not.toContain("serverWebFields");
    }

    const serverFingerprint = (web: { userAgent: string; country: string; region: string }) => {
      const parsed = parseBatch(
        { name: "$pv", ip: "203.0.113.7", idempotencyKey: "pv-server", web: { url: "https://shop.example/pricing", ...web } },
        NOW,
      );
      if (!parsed.ok) throw new Error("server page view rejected");
      return eventFingerprint(parsed.events[0]!);
    };
    const base = { userAgent: iphone, country: "DE", region: "BE" };
    expect(serverFingerprint({ ...base, country: "FR" })).not.toBe(serverFingerprint(base));
    expect(serverFingerprint({ ...base, region: "IDF" })).not.toBe(serverFingerprint(base));
    expect(serverFingerprint({ ...base, userAgent: chrome })).not.toBe(serverFingerprint(base));
  });

  it("reads IPv4 and IPv6 addresses", () => {
    expect(parseIp("192.168.0.1")).toBe("192.168.0.1");
    expect(parseIp("256.1.1.1")).toBeNull();
    expect(parseIp("::1")).toBe("::1");
    expect(parseIp("FE80::1")).toBe("fe80::1");
    expect(parseIp("1.2.3")).toBeNull();
  });

  const webOf = (web: unknown, options: Parameters<typeof parseBatch>[3] = {}) => {
    const ip = options.browser ? undefined : "203.0.113.7";
    const r = parseBatch({ name: "$pv", ...(ip ? { ip } : {}), web }, NOW, "live", options);
    if (!r.ok) throw new Error(r.errors.map((e) => e.message).join("; "));
    return r.events[0]!.web!;
  };

  it("normalizes $pv web context and keeps only allowed UTMs", () => {
    const r = parseBatch(
      {
        name: "$pv",
        ip: "203.0.113.7",
        web: {
          url: "HTTPS://User:Pass@Shop.Example/Pricing/Plan?utm_source=newsletter&utm_medium=email&utm_campaign=launch&utm_content=hero&utm_term=plans&gclid=click123&token=secret#access_token=frag",
          referrer: "https://News.Example/article?fbclid=click456#part",
          language: "en-ca,en;q=0.9",
          viewportWidth: 1366,
          route: "/Pricing/Plan/:tier",
        },
        props: { variant: "B", page: "pricing", web: "user", host: "evil", source: "evil" },
      },
      NOW,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.events[0]!.web).toEqual({
      host: "shop.example",
      path: "/Pricing/Plan",
      route: "/Pricing/Plan/:tier",
      referrerHost: "news.example",
      source: "newsletter",
      channel: "email",
      utmSource: "newsletter",
      utmMedium: "email",
      utmCampaign: "launch",
      utmContent: "hero",
      utmTerm: "plans",
      language: "en-CA",
      viewport: "lg",
      browser: null,
      os: null,
      device: null,
      bot: null,
      country: null,
      region: null,
      city: null,
      browserVersion: null,
      osVersion: null,
    });
    // Built-in dimensions stay out of user props, and user props can use the same names.
    expect(r.events[0]!.props).toEqual({ variant: "B", page: "pricing", web: "user", host: "evil", source: "evil" });
    const serialized = JSON.stringify(r.events);
    for (const forbidden of ["User", "Pass", "secret", "frag", "click123", "click456", "gclid", "fbclid", "token", "News.Example", "newsletter&utm"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("applies campaign, referral, direct and internal navigation precedence", () => {
    expect(
      webOf({
        url: "https://shop.example/pricing?utm_source=newsletter&utm_medium=email",
        referrer: "https://news.example/",
      }),
    ).toMatchObject({ source: "newsletter", channel: "email", referrerHost: "news.example" });

    // Only campaign UTMs count, and an external referrer does not replace them.
    expect(webOf({ url: "https://shop.example/pricing?utm_campaign=launch", referrer: "https://news.example/" })).toMatchObject({
      source: "Unknown",
      channel: "Unknown",
      utmCampaign: "launch",
      referrerHost: "news.example",
    });

    // External referral, without taking UTMs from the referrer.
    expect(webOf({ url: "https://shop.example/pricing", referrer: "https://news.example/x?utm_source=ignored" })).toMatchObject({
      referrerHost: "news.example",
      source: "news.example",
      channel: "referral",
      utmSource: null,
    });

    // Internal navigation never counts as an external referral.
    expect(webOf({ url: "https://shop.example/pricing", referrer: "https://shop.example/home" })).toMatchObject({
      referrerHost: null,
      source: "direct",
      channel: "direct",
    });
    // Click IDs and other query parameters are dropped.
    expect(webOf({ url: "https://shop.example/pricing?gclid=x&fbclid=y&email=a%40b.test" })).toMatchObject({
      source: "direct",
      channel: "direct",
      utmSource: null,
    });
    expect(webOf({})).toMatchObject({ host: null, path: null, source: "Unknown", channel: "Unknown" });
  });

  it("treats malformed URLs as unavailable without keeping them", () => {
    for (const url of ["not a url", "javascript:alert(1)", "https://user:secret@[bad/path#token=secret"]) {
      const web = webOf({ url, viewportWidth: 800 });
      expect(web).toMatchObject({ host: null, path: null, route: null, source: "Unknown", channel: "Unknown", viewport: "md" });
      expect(JSON.stringify(web)).not.toContain("secret");
      expect(JSON.stringify(web)).not.toContain("javascript");
    }
    expect(webOf({ url: "https://shop.example/", referrer: "not a url?token=secret" })).toMatchObject({
      host: "shop.example",
      referrerHost: null,
      source: "Unknown",
      channel: "Unknown",
    });
  });

  it("derives audience from browser requests and trusts original visitor context from servers", () => {
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    const r = parseBatch(
      {
        name: "$pv",
        // Browser IP and audience overrides are ignored in favour of the request context.
        ip: "198.51.100.9",
        web: { url: "https://shop.example/pricing", userAgent: "Googlebot/2.1", country: "US", region: "TX" },
      },
      NOW,
      "live",
      { browser: true, userAgent: iphone, country: "ca", region: "ON" },
    );
    expect(r).toMatchObject({ ok: true, ips: [null] });
    if (r.ok) {
      expect(r.events[0]!.web).toMatchObject({
        browser: "Safari",
        os: "iOS",
        device: "mobile",
        bot: false,
        country: "CA",
        region: "ON",
      });
      expect(JSON.stringify(r.events[0])).not.toContain(iphone);
    }

    // A browser bot, desktop Chrome and missing geography.
    expect(webOf({}, { browser: true, userAgent: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" })).toMatchObject({
      browser: null,
      os: null,
      device: "bot",
      bot: true,
      country: null,
      region: null,
    });
    expect(
      webOf(
        {},
        {
          browser: true,
          userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0",
        },
      ),
    ).toMatchObject({ browser: "Edge", os: "Windows", device: "desktop", bot: false });

    // A server's own request UA and geography never reach the visitor. The event carries the
    // original visitor's context instead.
    const server = parseBatch(
      {
        name: "$pv",
        ip: "203.0.113.7",
        web: { url: "https://shop.example/", userAgent: iphone, country: "gb", region: "ENG" },
      },
      NOW,
      "live",
      { browser: false, userAgent: "Googlebot/2.1", country: "US", region: "CA" },
    );
    expect(server).toMatchObject({ ok: true, ips: ["203.0.113.7"] });
    if (server.ok) {
      expect(server.events[0]!.web).toMatchObject({ browser: "Safari", os: "iOS", device: "mobile", bot: false, country: "GB", region: "ENG" });
      expect(JSON.stringify(server)).not.toContain(iphone);
    }
    // Without original visitor context a server $pv attributes none of the server's own.
    expect(webOf({}, { browser: false, userAgent: "Googlebot/2.1", country: "US", region: "CA" })).toMatchObject({
      browser: null,
      os: null,
      device: null,
      bot: null,
      country: null,
      region: null,
      source: "Unknown",
      channel: "Unknown",
    });
  });

  it("reads browser and operating system versions, and never a placeholder version", () => {
    const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit";
    const cases: [string, string | null, string | null][] = [
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36", "Chrome 126", "Windows 10/11"],
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/125.0.0.0", "Edge 125", "Windows 10/11"],
      ["Mozilla/5.0 (Windows NT 6.1; Trident/7.0; rv:11.0) like Gecko", "IE 11", "Windows 7"],
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 OPR/112.0.0.0", "Opera 112", "Windows 10/11"],
      [`${mac}/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15`, "Safari 17", "macOS"],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:127.0) Gecko/20100101 Firefox/127.0", "Firefox 127", "macOS"],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_13_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1 Safari/605.1.15", "Safari 13", "macOS 10.13"],
      ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1", "Safari 17", "iOS 17.5"],
      ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1", "Safari 26", "iOS 26.1"],
      ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.35 Mobile/15E148 Safari/604.1", "Chrome 126", "iOS 17.4"],
      ["Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36", "Chrome 126", "Android"],
      ["Mozilla/5.0 (Android 14; Mobile; rv:127.0) Gecko/127.0 Firefox/127.0", "Firefox 127", "Android 14"],
      ["Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0", "Firefox 127", "Linux"],
      ["Googlebot/2.1", null, null],
      ["something else", null, null],
    ];
    for (const [userAgent, browserVersion, osVersion] of cases) {
      expect(webOf({ userAgent }), userAgent).toMatchObject({ browserVersion, osVersion });
    }
  });

  it("takes the city from the edge for browsers and from web.city for servers", () => {
    expect(webOf({ city: "  São Paulo " }).city).toBe("São Paulo");
    expect(webOf({}, { city: "Berlin" }).city).toBeNull();
    expect(webOf({ city: "Paris" }, { browser: true, city: "Berlin" }).city).toBe("Berlin");
    expect(webOf({}, { browser: true, city: "x".repeat(WEB_LIMITS.maxCityLength + 1) }).city).toBeNull();
  });

  it("keeps retry fingerprints of events accepted before city and versions existed", () => {
    const parse = (web: unknown, options: Parameters<typeof parseBatch>[3] = {}) => {
      const r = parseBatch({ name: "$pv", ts: NOW, idempotencyKey: "k", ...(options.browser ? {} : { ip: "203.0.113.7" }), web }, NOW, "live", options);
      if (!r.ok) throw new Error(r.errors.map((e) => e.message).join("; "));
      return r.events[0]!;
    };
    const userAgent = "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
    const added = /city|browserVersion|osVersion/;
    expect(eventFingerprint(parse({ url: "https://shop.example/", userAgent }))).not.toMatch(added);
    const browser = eventFingerprintSet(parse({ url: "https://shop.example/" }, { browser: true, userAgent, country: "DE", city: "Berlin" }));
    expect(browser.current).not.toMatch(added);
    expect(browser.legacy).toContain('"country":"DE"');
    expect(browser.legacy).not.toMatch(added);
    // A city a server names is its own content.
    expect(eventFingerprint(parse({ city: "Berlin" }))).not.toBe(eventFingerprint(parse({ city: "Paris" })));
  });

  it("buckets viewport widths and validates web fields", () => {
    expect([479, 640, 1023, 1024, 1440, 2000].map((w) => webOf({ viewportWidth: w }).viewport)).toEqual([
      "sm",
      "md",
      "md",
      "lg",
      "xl",
      "xl",
    ]);
    const interaction = parseBatch({ name: "signup", web: { url: "https://shop.example/products/1", route: "/products/:id" } }, NOW);
    expect(interaction).toMatchObject({ ok: true, events: [{ name: "signup", web: { path: "/products/1", route: "/products/:id" } }] });
    expect(parseBatch({ name: "signup", type: "counter", web: { url: "https://shop.example/" } }, NOW)).toMatchObject({ ok: true });
    expect(parseBatch({ name: "signup", type: "gauge", value: 1, web: { url: "https://shop.example/" } }, NOW)).toMatchObject({
      ok: false,
      errors: [{ message: "web is only allowed on ordinary events and $pv" }],
    });
    expect(parseBatch({ name: "signup", type: "timing", value: 1, web: { url: "https://shop.example/" } }, NOW)).toMatchObject({
      ok: false,
      errors: [{ message: "web is only allowed on ordinary events and $pv" }],
    });
    expect(parseBatch({ name: "signup", expectedIntervalMs: 60_000, web: { url: "https://shop.example/" } }, NOW)).toMatchObject({
      ok: false,
      errors: [{ message: "web is only allowed on ordinary events and $pv" }],
    });
    expect(parseBatch({ name: "signup", web: { engagementToken: `pv_${"a".repeat(32)}` } }, NOW)).toMatchObject({
      ok: false,
      errors: [{ message: "web.engagementToken is only allowed on $pv" }],
    });
    expect(parseBatch({ name: "signup", web: null }, NOW)).toMatchObject({ ok: true });
    expect(parseBatch({ name: "$pv", ip: "203.0.113.7", web: null }, NOW)).toMatchObject({ ok: true });
    expect(webOf({ route: "/products/:id" })).toMatchObject({ route: "/products/:id", path: null });
    const bad: [unknown, string][] = [
      ["web", "web must be an object"],
      [{ utm_source: "x" }, "web has an unknown field"],
      [{ url: 123 }, "web.url must be a string"],
      [{ url: "https://shop.example/" + "a".repeat(WEB_LIMITS.maxUrlLength) }, `web.url is longer than ${WEB_LIMITS.maxUrlLength} characters`],
      [{ url: "https://shop.example/" + "a".repeat(WEB_LIMITS.maxPathLength) }, `web.url path is longer than ${WEB_LIMITS.maxPathLength} characters`],
      [{ url: "https://shop.example/?utm_source=" + "x".repeat(WEB_LIMITS.maxUtmLength + 1) }, `web url utm_source is longer than ${WEB_LIMITS.maxUtmLength} characters`],
      [{ route: "pricing" }, "web.route must be a path starting with / without a query, fragment or whitespace"],
      [{ route: "/pricing?token=x" }, "web.route must be a path starting with / without a query, fragment or whitespace"],
      [{ language: "not a language" }, "web.language must be a language tag such as en-CA"],
      [{ viewportWidth: 0 }, "web.viewportWidth must be an integer from 1 to 100000"],
      [{ viewportWidth: 1.5 }, "web.viewportWidth must be an integer from 1 to 100000"],
      [{ country: "USA" }, "web.country must be a 2-letter country code"],
      [{ city: "x".repeat(WEB_LIMITS.maxCityLength + 1) }, `web.city is longer than ${WEB_LIMITS.maxCityLength} characters`],
      [{ city: "a<b" }, `web.city must be 1-${WEB_LIMITS.maxCityLength} printable characters`],
      [{ region: "x".repeat(WEB_LIMITS.maxRegionLength + 1) }, `web.region is longer than ${WEB_LIMITS.maxRegionLength} characters`],
    ];
    for (const [web, message] of bad) {
      expect(parseBatch({ name: "$pv", ip: "203.0.113.7", web }, NOW), JSON.stringify(web)).toMatchObject({
        ok: false,
        errors: [{ message }],
      });
    }
    // One bad event rejects the batch at its index and the error never repeats the input.
    const batch = parseBatch([{ name: "$pv", ip: "203.0.113.7" }, { name: "$pv", ip: "203.0.113.7", web: { url: `https://shop.example/?secret=${"x".repeat(WEB_LIMITS.maxUrlLength)}` } }], NOW);
    expect(batch).toMatchObject({ ok: false, errors: [{ index: 1, message: expect.stringContaining("web.url is longer") }] });
    expect(JSON.stringify(batch)).not.toContain("secret");
  });
});

it("passes only digests of keyed payloads to storage",async()=>{
  const {eventFingerprints}=await import("../src/validate");
  const parsed=parseBatch({name:"$pv",ip:"203.0.113.7",idempotencyKey:"pv"},Date.now());
  expect(parsed.ok && (await eventFingerprints(parsed.events))[0]?.current).toMatch(/^[0-9a-f]{64}$/);
});

describe("experiment assignments", () => {
  const errorOf = (body: unknown) => {
    const r = parseBatch(body, NOW);
    return r.ok ? null : r.errors[0]!.message;
  };

  it("keeps exp on ordinary events, $pv and the $exp exposure", () => {
    const r = parseBatch(
      [
        { name: "signup", exp: { cta: "green", hero: "b" } },
        { name: "$exp", exp: { cta: "green" } },
      ],
      NOW,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.events[0]!.exp).toEqual({ cta: "green", hero: "b" });
      expect(r.events[1]).toMatchObject({ name: "$exp", exp: { cta: "green" } });
    }
  });

  it("rejects malformed assignments with invalid_experiments", () => {
    for (const body of [
      { name: "a", exp: ["green"] },
      { name: "a", exp: { "bad key": "x" } },
      { name: "a", exp: { cta: 1 } },
      { name: "a", exp: { a: "1", b: "1", c: "1", d: "1", e: "1", f: "1" } },
      { name: "$exp" },
      { name: "$exp", exp: { a: "1", b: "2" } },
      { name: "$exp", exp: { a: "1" }, value: 2 },
    ]) {
      const message = errorOf(body);
      expect(message, JSON.stringify(body)).not.toBeNull();
      expect(validationErrorCode(message!), message!).toBe("invalid_experiments");
    }
    expect(errorOf({ name: "cpu", type: "gauge", value: 1, exp: { cta: "a" } })).toBe("exp is only allowed on ordinary events, $pv and $exp");
  });

  it("leaves fingerprints of events without exp unchanged and orders exp keys", () => {
    const parse = (body: unknown) => {
      const r = parseBatch(body, NOW);
      if (!r.ok) throw new Error("invalid");
      return eventFingerprint(r.events[0]!);
    };
    expect(parse({ name: "a", exp: { x: "1", y: "2" } })).toBe(parse({ name: "a", exp: { y: "2", x: "1" } }));
    expect(parse({ name: "a", exp: { x: "1" } })).not.toBe(parse({ name: "a" }));
    expect(parse({ name: "a", exp: {} })).toBe(parse({ name: "a" }));
  });
});

describe("experiment assignments when importing", () => {
  it("are refused, since experiments only count live events", () => {
    const ts = Date.UTC(2026, 0, 1);
    const result = parseBatch({ name: "signup", ts, exp: { cta: "green" } }, Date.UTC(2026, 5, 1), "import");
    expect(result).toMatchObject({ ok: false, errors: [{ message: expect.stringContaining("importing") }] });
    expect(validationErrorCode((result as { errors: { message: string }[] }).errors[0]!.message)).toBe("invalid_experiments");
    expect(parseBatch({ name: "signup", ts, exp: { cta: "green" } }, ts + 1000)).toMatchObject({ ok: true });
  });
});
