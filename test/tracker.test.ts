import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { TRACKER_BYTES, TRACKER_GZIP_BYTES, TRACKER_INTERACTIONS_BYTES, TRACKER_INTERACTIONS_GZIP_BYTES, TRACKER_INTERACTIONS_JS, TRACKER_INTERACTIONS_VERSION, TRACKER_JS, TRACKER_VERSION, TRACKER_WEB_BYTES, TRACKER_WEB_GZIP_BYTES, TRACKER_WEB_JS, TRACKER_WEB_VERSION } from "../src/vendor/tracker";
import { parseBatch } from "../src/validate";
import { createPageviewTracker, type TrackerOptions } from "../sdk/tracker";
import { browserFixture } from "./fixtures/browser";

const KEY = `oc_shop_${"a".repeat(64)}`;
const ENDPOINT = "https://counter.example";

function tracker(fixture: ReturnType<typeof browserFixture>, options: Partial<TrackerOptions> = {}) {
  return createPageviewTracker({ key: KEY, endpoint: ENDPOINT, ...options }, fixture.env);
}

function bodies(fixture: ReturnType<typeof browserFixture>) {
  return fixture.outgoing.map((r) => r.body);
}

describe("browser tracker", () => {
  it("fixture: initial visible load sends a sanitized, server-valid payload", () => {
    const f = browserFixture({
      url: "https://shop.example/pricing/plan?utm_source=newsletter&utm_medium=email&gclid=click-secret&token=query-secret#access_token=private-link-fragment",
      referrer: "https://news.example/article?secret=ref-secret#ref-fragment",
      language: "en-CA",
      innerWidth: 1366,
    });
    f.document.body = { textContent: "form-secret-value" };
    expect(Object.defineProperty(f.win, "localStorage", { get: () => { throw new Error("localStorage must not be read"); } })).toBe(f.win);
    tracker(f, { props: { plan: "pro", variant: "B" } });

    expect(f.outgoing).toHaveLength(1);
    const request = f.outgoing[0]!;
    expect(request.url).toBe(`${ENDPOINT}/v1/events`);
    expect(request.init).toMatchObject({
      method: "POST",
      keepalive: true,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    expect((request.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(request.body).toEqual({
      name: "$pv",
      web: {
        url: "https://shop.example/pricing/plan?utm_source=newsletter&utm_medium=email",
        route: "/pricing/plan",
        referrer: "https://news.example/",
        language: "en-CA",
        viewportWidth: 1280,
      },
      props: { plan: "pro", variant: "B" },
    });
    expect(request.body).not.toHaveProperty("ip");
    const wire = JSON.stringify(request.body);
    for (const forbidden of ["click-secret", "query-secret", "private-link-fragment", "ref-secret", "ref-fragment", "#", "form-secret-value"]) {
      expect(wire).not.toContain(forbidden);
    }
    const parsed = parseBatch(request.body, Date.now(), "live", { browser: true });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.events[0]!.web).toMatchObject({
        host: "shop.example",
        path: "/pricing/plan",
        route: "/pricing/plan",
        referrerHost: "news.example",
        source: "newsletter",
        channel: "email",
        language: "en-CA",
        viewport: "lg",
      });
    }
  });

  it("fixture: SPA pushState, replaceState, popstate and back/forward with query-only dedupe", () => {
    const f = browserFixture({ url: "https://shop.example/" });
    tracker(f);
    expect(f.outgoing).toHaveLength(1);

    // Unchanged routes (including replaceState) are deduplicated.
    f.history.replaceState({}, "", "/");
    f.history.pushState({}, "", "/");
    expect(f.outgoing).toHaveLength(1);

    f.history.pushState({}, "", "/pricing?utm_source=lifecycle");
    expect(f.outgoing).toHaveLength(2);
    expect(f.outgoing[1]!.body.web).toMatchObject({ url: "https://shop.example/pricing?utm_source=lifecycle", route: "/pricing" });

    // Query-only changes keep the canonical path and are not counted again.
    f.history.replaceState({}, "", "/pricing?utm_source=lifecycle&utm_medium=email");
    f.history.pushState({}, "", "/pricing?page=2&gclid=secret");
    expect(f.outgoing).toHaveLength(2);

    f.history.pushState({}, "", "/checkout");
    expect(f.outgoing).toHaveLength(3);

    // Back and forward change the route and count each arrival.
    f.setUrl("/pricing");
    f.dispatch("window", "popstate");
    expect(f.outgoing).toHaveLength(4);
    expect(f.outgoing[3]!.body.web.route).toBe("/pricing");

    f.setUrl("/checkout");
    f.dispatch("window", "popstate");
    expect(f.outgoing).toHaveLength(5);
    expect(f.outgoing[4]!.body.web.route).toBe("/checkout");

    // SPA page views after the first do not keep reporting the landing referrer.
    expect(f.outgoing[4]!.body.web.referrer).toBeUndefined();
  });

  it("fixture: tab switches are not page loads, and hidden routes wait for visibility", () => {
    const f = browserFixture({ url: "https://shop.example/" });
    f.document.referrer = "https://news.example/";
    tracker(f);
    expect(f.outgoing).toHaveLength(1);
    expect(f.outgoing[0]!.body.web.referrer).toBe("https://news.example/");

    f.document.visibilityState = "hidden";
    f.dispatch("document", "visibilitychange");
    f.document.visibilityState = "visible";
    f.dispatch("document", "visibilitychange");
    expect(f.outgoing).toHaveLength(1);

    // A route change while hidden is sent once when the page becomes visible.
    f.document.visibilityState = "hidden";
    f.history.pushState({}, "", "/background-route");
    expect(f.outgoing).toHaveLength(1);
    f.document.visibilityState = "visible";
    f.dispatch("document", "visibilitychange");
    expect(f.outgoing).toHaveLength(2);
    expect(f.outgoing[1]!.body.web.route).toBe("/background-route");

    // Another tab switch on the same route stays deduplicated.
    f.document.visibilityState = "hidden";
    f.dispatch("document", "visibilitychange");
    f.document.visibilityState = "visible";
    f.dispatch("document", "visibilitychange");
    expect(f.outgoing).toHaveLength(2);
  });

  it("fixture: automatic triggers ignore a manual virtual page view", () => {
    const f = browserFixture({ url: "https://shop.example/pricing" });
    const t = tracker(f);
    expect(f.outgoing.map((r) => r.body.web.route)).toEqual(["/pricing"]);

    t.pageview({ path: "/virtual/step-2" });
    expect(f.outgoing.map((r) => r.body.web.route)).toEqual(["/pricing", "/virtual/step-2"]);

    // Tab switches after the virtual view are not page loads.
    f.document.visibilityState = "hidden";
    f.dispatch("document", "visibilitychange");
    f.document.visibilityState = "visible";
    f.dispatch("document", "visibilitychange");
    expect(f.outgoing).toHaveLength(2);

    // Unchanged-route bfcache restores are still deduplicated.
    f.dispatch("window", "pageshow", { persisted: true });
    expect(f.outgoing).toHaveLength(2);

    // Query-only replaceState keeps the same canonical path and sends nothing.
    f.history.replaceState({}, "", "/pricing?utm_source=newsletter");
    expect(f.outgoing).toHaveLength(2);

    // A real navigation after the virtual view still counts once.
    f.history.pushState({}, "", "/about");
    expect(f.outgoing.map((r) => r.body.web.route)).toEqual(["/pricing", "/virtual/step-2", "/about"]);

    // Returning to the page the visitor was on before the virtual view counts again.
    f.setUrl("/pricing");
    f.dispatch("window", "popstate");
    expect(f.outgoing.map((r) => r.body.web.route)).toEqual([
      "/pricing",
      "/virtual/step-2",
      "/about",
      "/pricing",
    ]);
  });

  it("waits for a hidden initial load and prerender activation", () => {
    const hidden = browserFixture({ url: "https://shop.example/hidden", visibilityState: "hidden" });
    tracker(hidden);
    expect(hidden.outgoing).toHaveLength(0);
    hidden.document.visibilityState = "visible";
    hidden.dispatch("document", "visibilitychange");
    expect(hidden.outgoing).toHaveLength(1);

    const prerendered = browserFixture({ url: "https://shop.example/next", prerendering: true });
    tracker(prerendered);
    expect(prerendered.outgoing).toHaveLength(0);
    prerendered.document.prerendering = false;
    prerendered.dispatch("document", "prerenderingchange");
    prerendered.dispatch("document", "visibilitychange");
    expect(prerendered.outgoing).toHaveLength(1);

    // bfcache restore of the unchanged route (pageshow persisted) is deduplicated.
    prerendered.dispatch("window", "pageshow", { persisted: true });
    expect(prerendered.outgoing).toHaveLength(1);

    // A manual view of the same address still counts as having seen that location.
    const manual = browserFixture({ url: "https://shop.example/hidden", visibilityState: "hidden" });
    const manualTracker = tracker(manual);
    manualTracker.pageview({ path: "/hidden" });
    expect(manual.outgoing).toHaveLength(1);
    manual.document.visibilityState = "visible";
    manual.dispatch("document", "visibilitychange");
    expect(manual.outgoing).toHaveLength(1);
  });

  it("fixture: hash routing is opt-in and fragments never leave the page", () => {
    const off = browserFixture({ url: "https://shop.example/#/products/1?utm_source=news#secret-token" });
    tracker(off);
    expect(off.outgoing).toHaveLength(1);
    expect(off.outgoing[0]!.body.web).toMatchObject({ url: "https://shop.example/", route: "/" });
    off.history.pushState({}, "", "#/products/2");
    off.dispatch("window", "hashchange");
    expect(off.outgoing).toHaveLength(1);

    const on = browserFixture({
      url: "https://shop.example/#/products/1?utm_source=news&token=query-secret#private-link-fragment",
    });
    tracker(on, { hash: true });
    expect(on.outgoing).toHaveLength(1);
    expect(on.outgoing[0]!.body.web).toMatchObject({
      url: "https://shop.example/products/1?utm_source=news",
      route: "/products/1",
    });
    const wire = JSON.stringify(on.outgoing[0]!.body);
    for (const forbidden of ["private-link-fragment", "query-secret", "#"]) expect(wire).not.toContain(forbidden);

    on.history.pushState({}, "", "#/products/2?utm_source=news#another-private");
    expect(on.outgoing).toHaveLength(2);
    expect(on.outgoing[1]!.body.web).toMatchObject({ url: "https://shop.example/products/2?utm_source=news", route: "/products/2" });

    // A private-link fragment on an ordinary path is stripped even with hash routing on.
    const privateLink = browserFixture({ url: "https://shop.example/reset?token=query-secret#access_token=private-link-fragment" });
    tracker(privateLink, { hash: true });
    expect(privateLink.outgoing).toHaveLength(1);
    expect(privateLink.outgoing[0]!.body.web.url).toBe("https://shop.example/reset");
    expect(JSON.stringify(privateLink.outgoing[0]!.body)).not.toContain("private-link-fragment");
  });

  it("supports route exclusions and the before-send path template", () => {
    const excluded = browserFixture({ url: "https://shop.example/account/profile" });
    tracker(excluded, { exclude: "/account/*, /health" });
    expect(excluded.outgoing).toHaveLength(0);
    excluded.history.pushState({}, "", "/health");
    expect(excluded.outgoing).toHaveLength(0);
    excluded.history.pushState({}, "", "/pricing");
    expect(excluded.outgoing).toHaveLength(1);
    excluded.history.pushState({}, "", "/account/billing");
    expect(excluded.outgoing).toHaveLength(1);
    excluded.history.pushState({}, "", "/pricing");
    expect(excluded.outgoing).toHaveLength(2);

    const templated = browserFixture({ url: "https://shop.example/products/42?utm_source=ad" });
    tracker(templated, {
      beforeSend: (page) => {
        if (page.path === "/products/42" && page.url?.includes("products/42")) return "/products/:id";
        if (page.path === "/object") return { route: "/object/:id", props: { section: "object" } };
        if (page.path === "/drop") return false;
        return undefined;
      },
    });
    expect(templated.outgoing).toHaveLength(1);
    expect(JSON.stringify(templated.outgoing)).not.toContain("/products/42");
    expect(templated.outgoing[0]!.body.web).toMatchObject({
      url: "https://shop.example/products/:id?utm_source=ad",
      route: "/products/:id",
    });
    templated.history.pushState({}, "", "/object");
    expect(templated.outgoing).toHaveLength(2);
    expect(templated.outgoing[1]!.body).toMatchObject({ web: { route: "/object/:id" }, props: { section: "object" } });
    templated.history.pushState({}, "", "/drop");
    expect(templated.outgoing).toHaveLength(2);

    // Hook failures and invalid templates never break navigation or leak an invalid route.
    const broken = browserFixture({ url: "https://shop.example/start" });
    tracker(broken, {
      beforeSend: (page) => {
        if (page.path === "/throw") throw new Error("boom");
        if (page.path === "/bad") return "javascript:alert(1)";
        return undefined;
      },
    });
    broken.history.pushState({}, "", "/throw");
    broken.history.pushState({}, "", "/bad");
    expect(broken.outgoing.map((r) => r.body.web.route)).toEqual(["/start"]);
    expect(JSON.stringify(broken.outgoing)).not.toContain("javascript");
  });

  it("shortens UTM values without splitting an emoji", () => {
    const emoji = "🎉";
    const cases: [string, string, string][] = [
      ["under the limit", "a".repeat(97) + emoji, "a".repeat(97) + emoji],
      ["exactly at the limit", "a".repeat(98) + emoji, "a".repeat(98) + emoji],
      ["cut through an emoji", "a".repeat(99) + emoji, "a".repeat(99)],
      ["after the limit", "a".repeat(100) + emoji, "a".repeat(100)],
    ];
    for (const [label, raw, expected] of cases) {
      const f = browserFixture({ url: "https://shop.example/" });
      f.location.search = `?utm_campaign=${raw}`;
      tracker(f);
      expect(f.outgoing, label).toHaveLength(1);
      const body = f.outgoing[0]!.body;
      expect(body.web.url, label).toBe(`https://shop.example/?utm_campaign=${encodeURIComponent(expected)}`);
      const parsed = parseBatch(body, Date.now(), "live", { browser: true });
      expect(parsed.ok, label).toBe(true);
      if (parsed.ok) expect(parsed.events[0]!.web?.utmCampaign, label).toBe(expected);
    }
  });

  it("compares the encoded path after a beforeSend template and omits an oversized URL", () => {
    const original = "/products/private-42?utm_source=ad";
    const route = "/" + "产".repeat(40);
    const f = browserFixture({ url: `https://shop.example${original}` });
    tracker(f, { beforeSend: (page) => (page.path.startsWith("/products/") ? route : undefined) });
    expect(f.outgoing).toHaveLength(1);
    const body = f.outgoing[0]!.body;
    expect(body.web.route).toBe(route);
    expect(body.web.url).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("private-42");
    expect(JSON.stringify(body)).not.toContain("utm_source");
    const parsed = parseBatch(body, Date.now(), "live", { browser: true });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.events[0]!.web).toMatchObject({ host: null, path: null, route, source: "Unknown", channel: "Unknown" });
    }

    // A template whose encoded path still fits is sent in both the URL and route.
    const fittingRoute = "/" + "产".repeat(33);
    const fits = browserFixture({ url: "https://shop.example/products/7?utm_source=ad" });
    tracker(fits, { beforeSend: () => fittingRoute });
    expect(fits.outgoing).toHaveLength(1);
    const expectedUrl = new URL("https://shop.example/");
    expectedUrl.pathname = fittingRoute;
    expect(fits.outgoing[0]!.body.web).toEqual({
      url: `${expectedUrl.href}?utm_source=ad`,
      route: fittingRoute,
      language: "en-CA",
      viewportWidth: 1280,
    });
    const fitsParsed = parseBatch(fits.outgoing[0]!.body, Date.now(), "live", { browser: true });
    expect(fitsParsed.ok).toBe(true);
  });

  it("bounds prop strings without splitting emoji or keeping lone surrogates", () => {
    const f = browserFixture({ url: "https://shop.example/" });
    tracker(f, { props: { note: "x".repeat(499) + "🎉", high: "a\ud83cb", low: "c\udc00d" } });
    expect(f.outgoing).toHaveLength(1);
    expect(f.outgoing[0]!.body.props).toEqual({ note: "x".repeat(499), high: "ab", low: "cd" });
    const parsed = parseBatch(f.outgoing[0]!.body, Date.now(), "live", { browser: true });
    expect(parsed.ok).toBe(true);
  });

  it("fixture: opt-out before consent, disable/enable and manual page views", () => {
    const f = browserFixture({ url: "https://shop.example/landing" });
    const t = tracker(f, { disabled: true });
    expect(f.outgoing).toHaveLength(0);
    f.history.pushState({}, "", "/still-off");
    expect(f.outgoing).toHaveLength(0);

    t.enable();
    expect(f.outgoing).toHaveLength(1);
    expect(f.outgoing[0]!.body.web.route).toBe("/still-off");
    // Enabling twice does not duplicate the current view.
    t.enable();
    expect(f.outgoing).toHaveLength(1);

    t.disable();
    f.history.pushState({}, "", "/off-again");
    expect(f.outgoing).toHaveLength(1);
    f.history.pushState({}, "", "/also-off");
    t.enable();
    expect(f.outgoing).toHaveLength(2);
    expect(f.outgoing[1]!.body.web.route).toBe("/also-off");

    const manual = browserFixture({ url: "https://shop.example/custom" });
    const m = tracker(manual, { manual: true, props: { surface: "app" } });
    expect(manual.outgoing).toHaveLength(0);
    manual.history.pushState({}, "", "/ignored");
    expect(manual.outgoing).toHaveLength(0);
    m.pageview({ props: { surface: "custom", plan: "pro" } });
    expect(manual.outgoing).toHaveLength(1);
    expect(manual.outgoing[0]!.body.props).toEqual({ surface: "custom", plan: "pro" });
    m.pageview();
    expect(manual.outgoing).toHaveLength(1);
    m.pageview({ path: "/manually-named", route: "/manually/:id", force: true });
    expect(manual.outgoing).toHaveLength(2);
    expect(manual.outgoing[1]!.body.web).toMatchObject({ url: "https://shop.example/manually/:id", route: "/manually/:id" });
  });

  it("fixture: disable and destroy restore original history methods without an outer wrapper", () => {
    const f = browserFixture({ url: "https://shop.example/start" });
    const originalPush = f.history.pushState;
    const originalReplace = f.history.replaceState;
    const t = tracker(f);
    expect(f.outgoing).toHaveLength(1);
    expect(f.history.pushState).not.toBe(originalPush);
    expect(f.history.replaceState).not.toBe(originalReplace);

    t.disable();
    expect(f.history.pushState).toBe(originalPush);
    expect(f.history.replaceState).toBe(originalReplace);
    f.history.pushState({}, "", "/after-disable-push");
    f.history.replaceState({}, "", "/after-disable-replace");
    expect(f.location.pathname).toBe("/after-disable-replace");
    expect(f.outgoing).toHaveLength(1);

    t.enable();
    expect(f.outgoing).toHaveLength(2);
    expect(f.outgoing[1]!.body.web.route).toBe("/after-disable-replace");
    expect(f.history.pushState).not.toBe(originalPush);
    expect(f.history.replaceState).not.toBe(originalReplace);
    f.history.pushState({}, "", "/enabled-push");
    f.history.replaceState({}, "", "/enabled-replace");
    expect(f.outgoing).toHaveLength(4);
    expect(f.outgoing[2]!.body.web.route).toBe("/enabled-push");
    expect(f.outgoing[3]!.body.web.route).toBe("/enabled-replace");

    t.destroy();
    expect(f.history.pushState).toBe(originalPush);
    expect(f.history.replaceState).toBe(originalReplace);
    f.history.pushState({}, "", "/after-destroy-push");
    f.history.replaceState({}, "", "/after-destroy-replace");
    expect(f.location.pathname).toBe("/after-destroy-replace");
    expect(f.outgoing).toHaveLength(4);
  });

  it("fixture: disable then enable with an outer history wrapper keeps navigation working and counts once", () => {
    const f = browserFixture({ url: "https://shop.example/start" });
    const t = tracker(f);
    expect(f.outgoing).toHaveLength(1);
    const innerPush = f.history.pushState;
    const innerReplace = f.history.replaceState;
    const outerPush = function (this: unknown, ...args: any[]) {
      return innerPush.apply(this, args);
    };
    const outerReplace = function (this: unknown, ...args: any[]) {
      return innerReplace.apply(this, args);
    };
    f.history.pushState = outerPush;
    f.history.replaceState = outerReplace;

    t.disable();
    expect(() => f.history.pushState({}, "", "/disabled-push")).not.toThrow();
    expect(() => f.history.replaceState({}, "", "/disabled-replace")).not.toThrow();
    expect(f.location.pathname).toBe("/disabled-replace");
    expect(f.outgoing).toHaveLength(1);
    expect(f.history.pushState).toBe(outerPush);
    expect(f.history.replaceState).toBe(outerReplace);

    t.enable();
    expect(f.outgoing).toHaveLength(2);
    expect(f.outgoing[1]!.body.web.route).toBe("/disabled-replace");
    expect(() => f.history.pushState({}, "", "/enabled-push")).not.toThrow();
    expect(f.location.pathname).toBe("/enabled-push");
    expect(f.outgoing).toHaveLength(3);
    expect(f.outgoing[2]!.body.web.route).toBe("/enabled-push");
    expect(() => f.history.replaceState({}, "", "/enabled-replace")).not.toThrow();
    expect(f.location.pathname).toBe("/enabled-replace");
    expect(f.outgoing).toHaveLength(4);
    expect(f.outgoing[3]!.body.web.route).toBe("/enabled-replace");

    t.disable();
    expect(f.history.pushState).toBe(outerPush);
    expect(f.history.replaceState).toBe(outerReplace);
  });

  it("fixture: destroy with an outer history wrapper leaves it callable and stops reporting", () => {
    const f = browserFixture({ url: "https://shop.example/start" });
    const t = tracker(f);
    expect(f.outgoing).toHaveLength(1);
    const innerPush = f.history.pushState;
    const innerReplace = f.history.replaceState;
    const outerPush = function (this: unknown, ...args: any[]) {
      return innerPush.apply(this, args);
    };
    const outerReplace = function (this: unknown, ...args: any[]) {
      return innerReplace.apply(this, args);
    };
    f.history.pushState = outerPush;
    f.history.replaceState = outerReplace;

    t.destroy();
    expect(() => f.history.pushState({}, "", "/after-destroy-push")).not.toThrow();
    expect(f.location.pathname).toBe("/after-destroy-push");
    expect(() => f.history.replaceState({}, "", "/after-destroy-replace")).not.toThrow();
    expect(f.location.pathname).toBe("/after-destroy-replace");
    expect(f.outgoing).toHaveLength(1);
    expect(f.history.pushState).toBe(outerPush);
    expect(f.history.replaceState).toBe(outerReplace);
  });

  it("fixture: repeated disable and enable calls with an outer wrapper do not accumulate active wrappers", () => {
    const f = browserFixture({ url: "https://shop.example/start" });
    const t = tracker(f);
    expect(f.outgoing).toHaveLength(1);
    const innerPush = f.history.pushState;
    const innerReplace = f.history.replaceState;
    f.history.pushState = function (this: unknown, ...args: any[]) {
      return innerPush.apply(this, args);
    };
    f.history.replaceState = function (this: unknown, ...args: any[]) {
      return innerReplace.apply(this, args);
    };

    for (let i = 0; i < 5; i++) {
      t.disable();
      t.enable();
      expect(f.outgoing).toHaveLength(1);
    }
    f.history.pushState({}, "", "/cycle-push");
    expect(f.outgoing).toHaveLength(2);
    expect(f.outgoing[1]!.body.web.route).toBe("/cycle-push");
    f.history.replaceState({}, "", "/cycle-replace");
    expect(f.outgoing).toHaveLength(3);
    expect(f.outgoing[2]!.body.web.route).toBe("/cycle-replace");

    t.disable();
    expect(() => f.history.pushState({}, "", "/final-push")).not.toThrow();
    expect(f.location.pathname).toBe("/final-push");
    expect(f.outgoing).toHaveLength(3);

    const plain = browserFixture({ url: "https://shop.example/start" });
    const originalPush = plain.history.pushState;
    const originalReplace = plain.history.replaceState;
    const plainTracker = tracker(plain);
    expect(plain.outgoing).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      plainTracker.disable();
      plainTracker.enable();
    }
    plain.history.pushState({}, "", "/plain-push");
    expect(plain.outgoing).toHaveLength(2);
    plain.history.replaceState({}, "", "/plain-replace");
    expect(plain.outgoing).toHaveLength(3);
    plainTracker.disable();
    expect(plain.history.pushState).toBe(originalPush);
    expect(plain.history.replaceState).toBe(originalReplace);
  });

  it("fixture: reuses its history wrapper when an outer wrapper is removed before re-enabling", () => {
    const f = browserFixture({ url: "https://shop.example/start" });
    const originalPush = f.history.pushState;
    const originalReplace = f.history.replaceState;
    const t = tracker(f);
    expect(f.outgoing).toHaveLength(1);
    const innerPush = f.history.pushState;
    const innerReplace = f.history.replaceState;
    f.history.pushState = function (this: unknown, ...args: any[]) {
      return innerPush.apply(this, args);
    };
    f.history.replaceState = function (this: unknown, ...args: any[]) {
      return innerReplace.apply(this, args);
    };

    t.disable();
    f.history.pushState = innerPush;
    f.history.replaceState = innerReplace;
    t.enable();
    expect(f.history.pushState).toBe(innerPush);
    expect(f.history.replaceState).toBe(innerReplace);
    f.history.pushState({}, "", "/reused-push");
    f.history.replaceState({}, "", "/reused-replace");
    expect(f.outgoing).toHaveLength(3);
    expect(f.outgoing[1]!.body.web.route).toBe("/reused-push");
    expect(f.outgoing[2]!.body.web.route).toBe("/reused-replace");

    t.disable();
    expect(f.history.pushState).toBe(originalPush);
    expect(f.history.replaceState).toBe(originalReplace);
  });

  it("standalone script keeps navigation working through disable, enable and destroy with an outer wrapper", () => {
    const f = browserFixture({
      url: "https://shop.example/start",
      script: { src: "https://counter.example/tracker.js", attrs: { "data-key": KEY, "data-endpoint": ENDPOINT } },
    });
    const sandbox: Record<string, unknown> = { window: f.win, URL, URLSearchParams, Blob, console: f.win.console };
    vm.runInNewContext(TRACKER_JS, sandbox);
    expect(f.outgoing).toHaveLength(1);
    const api = f.win.opencounter as { enable(): void; disable(): void; destroy(): void };
    const innerPush = f.history.pushState;
    const innerReplace = f.history.replaceState;
    f.history.pushState = function (this: unknown, ...args: any[]) {
      return innerPush.apply(this, args);
    };
    f.history.replaceState = function (this: unknown, ...args: any[]) {
      return innerReplace.apply(this, args);
    };

    api.disable();
    expect(() => f.history.pushState({}, "", "/disabled-push")).not.toThrow();
    expect(() => f.history.replaceState({}, "", "/disabled-replace")).not.toThrow();
    expect(f.location.pathname).toBe("/disabled-replace");
    expect(f.outgoing).toHaveLength(1);

    api.enable();
    expect(f.outgoing).toHaveLength(2);
    expect(f.outgoing[1]!.body.web.route).toBe("/disabled-replace");
    expect(() => f.history.pushState({}, "", "/enabled-push")).not.toThrow();
    expect(() => f.history.replaceState({}, "", "/enabled-replace")).not.toThrow();
    expect(f.location.pathname).toBe("/enabled-replace");
    expect(f.outgoing).toHaveLength(4);
    expect(f.outgoing[2]!.body.web.route).toBe("/enabled-push");
    expect(f.outgoing[3]!.body.web.route).toBe("/enabled-replace");

    api.destroy();
    expect(() => f.history.pushState({}, "", "/after-destroy-push")).not.toThrow();
    expect(() => f.history.replaceState({}, "", "/after-destroy-replace")).not.toThrow();
    expect(f.location.pathname).toBe("/after-destroy-replace");
    expect(f.outgoing).toHaveLength(4);
  });

  it("fixture: duplicate script initialization counts one initial view and wraps history once", () => {
    const f = browserFixture({
      url: "https://shop.example/?utm_source=news#private",
      script: {
        src: "https://counter.example/tracker.js",
        attrs: { "data-key": KEY, "data-endpoint": ENDPOINT, "data-props": JSON.stringify({ plan: "free" }) },
      },
      referrer: "https://news.example/",
    });
    const sandbox: Record<string, unknown> = {
      window: f.win,
      URL,
      URLSearchParams,
      Blob,
      console: f.win.console,
    };
    vm.runInNewContext(TRACKER_JS, sandbox);
    vm.runInNewContext(TRACKER_JS, sandbox);
    expect(f.outgoing).toHaveLength(1);
    expect(f.outgoing[0]!.body).toMatchObject({
      name: "$pv",
      web: { url: "https://shop.example/?utm_source=news", route: "/", referrer: "https://news.example/" },
      props: { plan: "free" },
    });
    f.history.pushState({}, "", "/next");
    expect(f.outgoing).toHaveLength(2);
    expect(f.outgoing[1]!.body.web.route).toBe("/next");
  });

  it("reads engagement opt-in, sample rate and interval from script attributes", () => {
    const f = browserFixture({
      url: "https://shop.example/engaged",
      script: {
        src: "https://counter.example/tracker.js",
        attrs: {
          "data-key": KEY,
          "data-endpoint": ENDPOINT,
          "data-engagement": "",
          "data-engagement-sample-rate": "1",
          "data-engagement-interval": "60000",
        },
      },
    });
    const sandbox: Record<string, unknown> = { window: f.win, URL, URLSearchParams, Blob, console: f.win.console };
    vm.runInNewContext(TRACKER_JS, sandbox);
    expect(f.outgoing).toHaveLength(1);
    expect(f.outgoing[0]!.body.web.engagementToken).toMatch(/^pv_[0-9a-f]{32}$/);

    const unsampled = browserFixture({
      url: "https://shop.example/unsampled",
      script: {
        src: "https://counter.example/tracker.js",
        attrs: { "data-key": KEY, "data-endpoint": ENDPOINT, "data-engagement-sample-rate": "0" },
      },
    });
    vm.runInNewContext(TRACKER_JS, { window: unsampled.win, URL, URLSearchParams, Blob, console: unsampled.win.console });
    expect(unsampled.outgoing).toHaveLength(1);
    expect(unsampled.outgoing[0]!.body.web.engagementToken).toBeUndefined();
  });

  it("finds its script tag from document.scripts and dataset attributes", () => {
    const f = browserFixture({ url: "https://shop.example/from-scripts?token=secret#private", script: null });
    f.document.currentScript = null;
    f.document.querySelector = () => null;
    f.document.scripts = [
      { src: "https://counter.example/tracker.js", dataset: { key: KEY, endpoint: ENDPOINT, hash: "false" } },
    ];
    const sandbox: Record<string, unknown> = { window: f.win, URL, URLSearchParams, Blob, console: f.win.console };
    vm.runInNewContext(TRACKER_JS, sandbox);
    expect(f.outgoing).toHaveLength(1);
    expect(f.outgoing[0]!.body.web.url).toBe("https://shop.example/from-scripts");
    expect(JSON.stringify(f.outgoing[0]!.body)).not.toContain("secret");
  });

  it("supports a pre-load queue for consent and beforeSend configuration", () => {
    const f = browserFixture({
      url: "https://shop.example/products/7#private",
      script: { src: "https://counter.example/tracker.js", attrs: { "data-key": KEY } },
    });
    const q: unknown[][] = [];
    const queue = (...args: unknown[]) => {
      q.push(args);
    };
    (queue as unknown as { q: unknown[][] }).q = q;
    f.win.opencounter = queue as unknown;
    queue("init", { disabled: true, beforeSend: () => "/products/:id" });
    queue("enable");
    queue("pageview", { force: true });
    queue("disable");
    const sandbox: Record<string, unknown> = { window: f.win, URL, URLSearchParams, Blob, console: f.win.console };
    vm.runInNewContext(TRACKER_JS, sandbox);
    expect(f.outgoing).toHaveLength(0);
    const api = f.win.opencounter as { enable(): void; pageview(options?: unknown): void; disable(): void };
    api.enable();
    expect(f.outgoing).toHaveLength(1);
    expect(f.outgoing[0]!.body.web).toMatchObject({ url: "https://shop.example/products/:id", route: "/products/:id" });
    expect(f.outgoing[0]!.url).toBe(`${ENDPOINT}/v1/events`);
  });

  it("fixture: untrusted origins collect nothing; configured origins allow the site", () => {
    const configured = { origins: ["https://shop.example", "https://*.shop.example"] };
    const evil = browserFixture({ url: "https://evil.example/page" });
    tracker(evil, configured);
    expect(evil.outgoing).toHaveLength(0);

    const lookalike = browserFixture({ url: "https://shop.example.evil.com/page" });
    tracker(lookalike, configured);
    expect(lookalike.outgoing).toHaveLength(0);

    const allowed = browserFixture({ url: "https://www.shop.example/page" });
    tracker(allowed, configured);
    expect(allowed.outgoing).toHaveLength(1);

    // A malformed configured origin denies collection instead of allowing every origin.
    const typo = browserFixture({ url: "https://shop.example/page" });
    tracker(typo, { origins: ["https://shop.example/path"] });
    expect(typo.outgoing).toHaveLength(0);

    // A malformed endpoint must not silently fall back to the hosted service.
    const badEndpoint = browserFixture({ url: "https://shop.example/page" });
    tracker(badEndpoint, { endpoint: "javascript:alert(1)" }).enable();
    expect(badEndpoint.outgoing).toHaveLength(0);
  });

  it("reuses npm initialization until destroyed", () => {
    const f = browserFixture({ url: "https://shop.example/a" });
    const first = tracker(f);
    expect(tracker(f)).toBe(first);
    expect(f.outgoing).toHaveLength(1);
    first.destroy();
    expect(tracker(f)).not.toBe(first);
    expect(f.outgoing).toHaveLength(2);
  });

  it("isolates a blocked endpoint from navigation", async () => {
    for (const behavior of ["throw", "reject"] as const) {
      const f = browserFixture({ url: "https://shop.example/start", fetchBehavior: behavior });
      const state = tracker(f);
      expect(state.enabled).toBe(true);
      expect(() => f.history.pushState({}, "", "/after-blocked")).not.toThrow();
      expect(f.location.pathname).toBe("/after-blocked");
      f.setUrl("/via-pop");
      expect(() => f.dispatch("window", "popstate")).not.toThrow();
      expect(f.location.pathname).toBe("/via-pop");
      await Promise.all(f.pending);
      expect(f.outgoing.map((r) => r.body.web.route)).toEqual(["/start", "/after-blocked", "/via-pop"]);
    }
  });

  it("reports refused and failed sends instead of dropping events silently", async () => {
    const rejected = browserFixture({
      url: "https://shop.example/start",
      fetch: async () => ({
        ok: false,
        status: 429,
        headers: { get: (name: string) => (name === "retry-after" ? "60" : null) },
      }),
    });
    tracker(rejected);
    await Promise.resolve();
    expect(rejected.logs).toContainEqual(["[opencounter]", "send refused", 429, "60"]);

    const failed = browserFixture({
      url: "https://shop.example/start",
      fetch: async () => {
        throw new Error("offline");
      },
    });
    tracker(failed);
    await Promise.resolve();
    expect(failed.logs.some((entry) => entry[0] === "[opencounter]" && entry[1] === "send failed")).toBe(true);

    const warned = browserFixture({
      url: "https://shop.example/start",
      fetch: async () => ({ ok: false, status: 503, headers: { get: () => null } }),
    });
    tracker(warned);
    await Promise.resolve();
    expect(warned.logs).toContainEqual(["[opencounter]", "send refused", 503, null]);

    // Other warnings stay behind debug.
    const invalid = browserFixture({ url: "https://shop.example/start" });
    tracker(invalid, { key: "" });
    expect(invalid.logs).toEqual([]);

    const healthy = browserFixture({
      url: "https://shop.example/start",
      fetch: async () => ({ ok: true, status: 202, headers: { get: () => null } }),
    });
    tracker(healthy);
    await Promise.resolve();
    expect(healthy.logs).toEqual([]);
  });

  it("rejects admin and read keys and bounds props and event rate", () => {
    for (const bad of ["", "admin-token", `ocr_shop_${"a".repeat(64)}`, `ocp_shop_${"a".repeat(64)}`, `ocg_${"a".repeat(64)}`]) {
      const f = browserFixture({ url: "https://shop.example/" });
      tracker(f, { key: bad });
      f.history.pushState({}, "", "/next");
      expect(f.outgoing).toHaveLength(0);
    }

    const f = browserFixture({ url: "https://shop.example/a" });
    const many: Record<string, unknown> = { "bad key": "x", nested: { secret: "no" } };
    for (let i = 0; i < 30; i++) many[`k${i}`] = i === 0 ? "x".repeat(800) : i;
    tracker(f, { props: many as any, maxEventsPerMinute: 2 });
    expect(f.outgoing).toHaveLength(1);
    const props = f.outgoing[0]!.body.props as Record<string, unknown>;
    expect(Object.keys(props)).toHaveLength(25);
    expect(props).not.toHaveProperty("bad key");
    expect(props).not.toHaveProperty("nested");
    expect(String(props.k0)).toHaveLength(500);
    const parsed = parseBatch(f.outgoing[0]!.body, Date.now(), "live", { browser: true });
    expect(parsed.ok).toBe(true);

    f.history.pushState({}, "", "/b");
    f.history.pushState({}, "", "/c");
    expect(f.outgoing).toHaveLength(2);
  });

  it("measures only visible time across hidden time and flushes once on route change", () => {
    const f = browserFixture({ url: "https://shop.example/start", scrollHeight: 800, innerHeight: 800 });
    tracker(f, { engagement: { intervalMs: 60_000 } });
    expect(f.outgoing).toHaveLength(1);
    const token = f.outgoing[0]!.body.web.engagementToken as string;
    expect(token).toMatch(/^pv_[0-9a-f]{32}$/);

    f.clock.advance(10_000);
    f.document.visibilityState = "hidden";
    f.dispatch("document", "visibilitychange");
    f.clock.advance(60_000);
    f.document.visibilityState = "visible";
    f.dispatch("document", "visibilitychange");
    f.clock.advance(5_000);
    f.history.pushState({}, "", "/next");

    const updates = f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/engagement`);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.body).toMatchObject({
      token,
      path: "/start",
      seq: 1,
      visibleMs: 15_000,
      final: true,
    });
    expect(updates[0]!.body.visibleMs).not.toBe(75_000);
    expect(updates[0]!.body).not.toHaveProperty("ts");
    expect(updates[0]!.body).not.toHaveProperty("startedAt");
    expect(f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/events`)).toHaveLength(2);
    expect(f.outgoing[2]!.body.web.engagementToken).toMatch(/^pv_[0-9a-f]{32}$/);
    expect(f.outgoing[2]!.body.web.engagementToken).not.toBe(token);
  });

  it("finishes the old measurement when an SPA route changes while hidden", () => {
    const f = browserFixture({ url: "https://shop.example/start-hidden", scrollHeight: 800, innerHeight: 800 });
    tracker(f, { engagement: { intervalMs: 60_000 } });
    const firstToken = f.outgoing[0]!.body.web.engagementToken as string;

    f.clock.advance(10_000);
    f.document.visibilityState = "hidden";
    f.dispatch("document", "visibilitychange");
    f.clock.advance(60_000);
    f.history.pushState({}, "", "/background-route");

    let updates = f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/engagement`);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.body).toMatchObject({ token: firstToken, path: "/start-hidden", visibleMs: 10_000, final: true });
    expect(f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/events`)).toHaveLength(1);

    f.document.visibilityState = "visible";
    f.dispatch("document", "visibilitychange");
    const events = f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/events`);
    expect(events).toHaveLength(2);
    const secondToken = events[1]!.body.web.engagementToken as string;
    expect(secondToken).toMatch(/^pv_[0-9a-f]{32}$/);
    expect(secondToken).not.toBe(firstToken);

    f.clock.advance(5_000);
    f.history.pushState({}, "", "/after-background");
    updates = f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/engagement`);
    expect(updates).toHaveLength(2);
    expect(updates[1]!.body).toMatchObject({ token: secondToken, path: "/background-route", visibleMs: 5_000, final: true });
  });

  it("sends bounded cumulative periodic updates with sequence numbers", () => {
    vi.useFakeTimers();
    try {
      const f = browserFixture({ url: "https://shop.example/periodic", scrollHeight: 800, innerHeight: 800 });
      tracker(f, { engagement: { intervalMs: 5_000 } });
      for (let i = 0; i < 20; i++) {
        f.clock.advance(5_000);
        vi.advanceTimersByTime(5_000);
      }
      const updates = () => f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/engagement`);
      expect(updates()).toHaveLength(20);
      expect(updates()[0]!.body).toMatchObject({ seq: 1, visibleMs: 5_000, final: false });
      expect(updates()[19]!.body).toMatchObject({ seq: 20, visibleMs: 100_000, final: false });

      f.clock.advance(5_000);
      vi.advanceTimersByTime(5_000);
      expect(updates()).toHaveLength(20);
      f.history.pushState({}, "", "/next");
      expect(updates()).toHaveLength(21);
      expect(updates()[20]!.body).toMatchObject({ seq: 21, visibleMs: 105_000, final: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps maximum scroll depth through upward scrolls, resize and dynamic content", () => {
    const f = browserFixture({ url: "https://shop.example/long", innerHeight: 800, scrollHeight: 4_000, scrollY: 0 });
    tracker(f, { engagement: { intervalMs: 60_000 } });
    f.setScroll(2_400);
    f.dispatch("window", "scroll");
    f.setScroll(400);
    f.dispatch("window", "scroll");
    f.history.pushState({}, "", "/next");
    const first = f.outgoing.find((r) => r.url === `${ENDPOINT}/v1/engagement`);
    expect(first?.body.maxDepth).toBe(80);

    const short = browserFixture({ url: "https://shop.example/short", innerHeight: 800, scrollHeight: 700, scrollY: 0 });
    tracker(short, { engagement: { intervalMs: 60_000 } });
    short.history.pushState({}, "", "/next");
    expect(short.outgoing.find((r) => r.url === `${ENDPOINT}/v1/engagement`)?.body.maxDepth).toBe(100);

    const dynamic = browserFixture({ url: "https://shop.example/dynamic", innerHeight: 800, scrollHeight: 4_000, scrollY: 400 });
    tracker(dynamic, { engagement: { intervalMs: 60_000 } });
    dynamic.setScroll(400, 2_000);
    dynamic.win.innerHeight = 1_600;
    dynamic.dispatch("window", "resize");
    dynamic.history.pushState({}, "", "/next");
    expect(dynamic.outgoing.find((r) => r.url === `${ENDPOINT}/v1/engagement`)?.body.maxDepth).toBe(100);
  });

  it("ends a measurement when its ephemeral token reaches the ten-minute lifetime", () => {
    vi.useFakeTimers();
    try {
      const f = browserFixture({ url: "https://shop.example/long-read", scrollHeight: 800, innerHeight: 800 });
      tracker(f, { engagement: { intervalMs: 120_000 } });
      expect(f.outgoing).toHaveLength(1);
      vi.advanceTimersByTime(10 * 60 * 1000);
      const finals = f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/engagement` && r.body.final === true);
      expect(finals).toHaveLength(1);
      expect(finals[0]!.body.seq).toBeGreaterThan(0);
      const sentAtExpiry = f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/engagement`).length;
      // No second measurement starts while the unchanged route remains open.
      vi.advanceTimersByTime(10 * 60 * 1000);
      expect(f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/engagement`)).toHaveLength(sentAtExpiry);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes engagement by beacon on pagehide without exposing anything but the keyed URL", () => {
    const f = browserFixture({ url: "https://shop.example/mobile", sendBeacon: true, scrollHeight: 800, innerHeight: 800 });
    tracker(f, { engagement: { intervalMs: 60_000 } });
    const token = f.outgoing[0]!.body.web.engagementToken as string;
    f.clock.advance(3_000);
    f.dispatch("window", "pagehide");
    expect(f.beacons).toHaveLength(1);
    expect(f.beacons[0]!.url).toBe(`${ENDPOINT}/v1/engagement?key=${encodeURIComponent(KEY)}`);
    expect(f.beacons[0]!.body).toMatchObject({ token, visibleMs: 3_000, final: true });
    expect(f.beacons[0]!.body).not.toHaveProperty("key");
    expect(f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/engagement`)).toHaveLength(0);
  });

  it("attaches measurement listeners only while a measurement is active", () => {
    vi.useFakeTimers();
    try {
      const plain = browserFixture({ url: "https://shop.example/plain-listeners" });
      const plainState = tracker(plain);
      expect(plain.listenerCount("window", "scroll")).toBe(0);
      expect(plain.listenerCount("window", "pagehide")).toBe(0);
      expect(plain.listenerCount("document", "visibilitychange")).toBe(1);
      plainState.destroy();
      expect(plain.listenerCount("document", "visibilitychange")).toBe(0);

      const unsampled = browserFixture({ url: "https://shop.example/unsampled-listeners" });
      tracker(unsampled, { engagement: { sampleRate: 0 } });
      expect(unsampled.listenerCount("window", "scroll")).toBe(0);
      expect(unsampled.listenerCount("window", "pagehide")).toBe(0);

      const f = browserFixture({ url: "https://shop.example/measured-listeners" });
      const measuredState = tracker(f, { engagement: { intervalMs: 120_000 } });
      expect(f.listenerCount("window", "scroll")).toBe(1);
      expect(f.listenerCount("window", "pagehide")).toBe(1);
      vi.advanceTimersByTime(10 * 60 * 1000);
      expect(f.listenerCount("window", "scroll")).toBe(0);
      expect(f.listenerCount("window", "pagehide")).toBe(0);
      expect(f.listenerCount("document", "visibilitychange")).toBe(1);
      measuredState.destroy();
      expect(f.listenerCount("document", "visibilitychange")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps manual-mode visibility measurement scoped to active measurement", () => {
    const f = browserFixture({ url: "https://shop.example/manual-measured" });
    const state = tracker(f, { manual: true, engagement: { intervalMs: 60_000 } });
    expect(f.listenerCount("document", "visibilitychange")).toBe(0);
    state.pageview();
    expect(f.listenerCount("document", "visibilitychange")).toBe(1);
    expect(f.listenerCount("window", "scroll")).toBe(1);
    state.pageview({ force: true });
    expect(f.listenerCount("document", "visibilitychange")).toBe(1);
    expect(f.listenerCount("window", "scroll")).toBe(1);
    state.destroy();
    expect(f.listenerCount("document", "visibilitychange")).toBe(0);
    expect(f.listenerCount("window", "scroll")).toBe(0);
  });

  it("does not start document engagement measurement outside a browser document", () => {
    vi.useFakeTimers();
    try {
      const outgoing: { url: string; init: Record<string, unknown>; body: any }[] = [];
      const state = createPageviewTracker(
        { key: KEY, endpoint: ENDPOINT, manual: true, engagement: { intervalMs: 5_000 } },
        {
          fetch(url, init) {
            outgoing.push({ url: String(url), init: init as Record<string, unknown>, body: JSON.parse(String(init?.body)) });
            return Promise.resolve({ ok: true }) as never;
          },
        },
      );
      state.pageview({ url: "https://shop.example/server-rendered" });
      expect(outgoing).toHaveLength(1);
      expect(outgoing[0]!.body.web.engagementToken).toBeUndefined();
      vi.advanceTimersByTime(10 * 60 * 1000);
      expect(outgoing.filter((r) => r.url === `${ENDPOINT}/v1/engagement`)).toHaveLength(0);
      state.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not instrument a page view with no reportable canonical path", () => {
    const longPath = `/${"a".repeat(301)}`;
    const f = browserFixture({ url: `https://shop.example${longPath}` });
    tracker(f, { engagement: { intervalMs: 60_000 } });
    expect(f.outgoing).toHaveLength(1);
    expect(f.outgoing[0]!.body.web.engagementToken).toBeUndefined();
    expect(f.outgoing[0]!.body.web.route).toBeUndefined();
    f.history.pushState({}, "", "/next");
    expect(f.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/engagement`)).toHaveLength(0);
  });

  it("leaves page views unmeasured when engagement is off, unsampled or consent-disabled", () => {
    for (const options of [{}, { engagement: { sampleRate: 0, intervalMs: 60_000 } }] as Partial<TrackerOptions>[]) {
      const f = browserFixture({ url: "https://shop.example/plain" });
      tracker(f, options);
      f.history.pushState({}, "", "/next");
      expect(f.outgoing.every((r) => r.url === `${ENDPOINT}/v1/events`)).toBe(true);
      expect(f.outgoing.length).toBeGreaterThan(0);
      for (const request of f.outgoing) expect(request.body.web.engagementToken).toBeUndefined();
    }

    const withdrawn = browserFixture({ url: "https://shop.example/consent" });
    const state = tracker(withdrawn, { engagement: { intervalMs: 60_000 } });
    expect(withdrawn.outgoing[0]!.body.web.engagementToken).toBeDefined();
    state.disable();
    withdrawn.history.pushState({}, "", "/after-consent-withdrawn");
    expect(withdrawn.outgoing.filter((r) => r.url === `${ENDPOINT}/v1/engagement`)).toHaveLength(0);
  });


  interface FakeElement {
    tag: string;
    tagName: string;
    attrs: Record<string, string>;
    parent: FakeElement | null;
    getAttribute(name: string): string | null;
    closest(selector: string): FakeElement | null;
    checkValidity?(): boolean;
  }

  function fakeElement(tag: string, attrs: Record<string, string> = {}, parent: FakeElement | null = null): FakeElement {
    const element: FakeElement = {
      tag,
      tagName: tag.toUpperCase(),
      attrs,
      parent,
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name]! : null;
      },
      closest(selector) {
        let current: FakeElement | null = element;
        while (current) {
          const matched =
            selector === "[data-oc-event]"
              ? Object.prototype.hasOwnProperty.call(current.attrs, "data-oc-event")
              : selector === "a[href]"
                ? current.tag === "a" && Object.prototype.hasOwnProperty.call(current.attrs, "href")
                : selector === "form"
                  ? current.tag === "form"
                  : selector === "button,input"
                    ? current.tag === "button" || current.tag === "input"
                    : false;
          if (matched) return current;
          current = current.parent;
        }
        return null;
      },
    };
    return element;
  }

  it("tracks explicit custom events with sanitized page context and validates them server-side", () => {
    const f = browserFixture({
      url: "https://shop.example/products/private-42?utm_source=newsletter&token=query-secret#fragment-secret",
      referrer: "https://news.example/article?ref=secret",
    });
    const t = tracker(f, { props: { "global ignored": "not-a-valid-key" }, beforeSend: (page) => (page.path.startsWith("/products/") ? "/products/:id" : undefined) });
    expect(f.outgoing).toHaveLength(1);

    t.track("signup_completed", { props: { plan: "free", retries: 2, verified: true, nested: { secret: "dropped" } as never, "bad key": "x" } });
    expect(f.outgoing).toHaveLength(2);
    const body = f.outgoing[1]!.body;
    expect(body).toEqual({
      name: "signup_completed",
      props: { plan: "free", retries: 2, verified: true },
      web: {
        url: "https://shop.example/products/:id?utm_source=newsletter",
        route: "/products/:id",
        language: "en-CA",
        viewportWidth: 1280,
      },
    });
    const wire = JSON.stringify(body);
    for (const forbidden of ["private-42", "query-secret", "fragment-secret", "ref=secret", "nested", "bad key", "global ignored"]) {
      expect(wire).not.toContain(forbidden);
    }
    const parsed = parseBatch(body, Date.now(), "live", { browser: true });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.events[0]).toMatchObject({ name: "signup_completed", web: { path: "/products/:id", route: "/products/:id", source: "newsletter" } });
    }

    t.track("server_side_event", { context: false });
    expect(f.outgoing[2]!.body).toEqual({ name: "server_side_event" });
    t.track("proto_key", { props: JSON.parse('{"__proto__":"safe"}') });
    expect(Object.prototype.hasOwnProperty.call(f.outgoing[3]!.body.props, "__proto__")).toBe(true);
    expect(f.outgoing[3]!.body.props.__proto__).toBe("safe");
    for (const invalid of ["$pv", "has space", "", "évent", 123, null]) {
      const before = f.outgoing.length;
      t.track(invalid as string);
      expect(f.outgoing).toHaveLength(before);
    }
  });

  it("keeps sanitized landing-referrer attribution when a manual conversion is the first hit", () => {
    const f = browserFixture({ url: "https://shop.example/offer?utm_source=newsletter", referrer: "https://news.example/article?secret=query" });
    const t = tracker(f, { manual: true });
    t.track("signup_completed");
    expect(f.outgoing).toHaveLength(1);
    expect(f.outgoing[0]!.body.web).toMatchObject({
      url: "https://shop.example/offer?utm_source=newsletter",
      route: "/offer",
      referrer: "https://news.example/",
    });
    expect(JSON.stringify(f.outgoing[0]!.body)).not.toContain("secret=query");
  });

  it("honors beforeSend drops, exclusions, consent and rate limits for custom events", () => {
    const dropped = browserFixture({ url: "https://shop.example/private" });
    const dropper = tracker(dropped, { beforeSend: () => false });
    dropper.track("signup_completed");
    expect(dropped.outgoing).toHaveLength(0);

    const excluded = browserFixture({ url: "https://shop.example/admin/settings" });
    const excludedTracker = tracker(excluded, { exclude: ["/admin/*"] });
    excludedTracker.track("signup_completed");
    expect(excluded.outgoing).toHaveLength(0);

    const limited = browserFixture({ url: "https://shop.example/" });
    const limiter = tracker(limited, { maxEventsPerMinute: 2 });
    expect(limited.outgoing).toHaveLength(1);
    limiter.track("one");
    limiter.track("two");
    expect(limited.outgoing.map((r) => r.body.name)).toEqual(["$pv", "one"]);

    const consent = browserFixture({ url: "https://shop.example/" });
    const state = tracker(consent, { disabled: true });
    state.track("off");
    state.enable();
    state.track("on");
    expect(consent.outgoing.map((r) => r.body.name)).toEqual(["$pv", "on"]);
    state.disable();
    state.track("off-again");
    expect(consent.outgoing).toHaveLength(2);
  });

  it("captures nothing automatically unless an interaction category is explicitly enabled", () => {
    const f = browserFixture({ url: "https://shop.example/" });
    tracker(f);
    const anchor = fakeElement("a", { href: "https://external.example/file.pdf?download=secret#fragment" });
    const tagged = fakeElement("button", { "data-oc-event": "cta_click", "data-oc-label": "Hero" });
    const form = fakeElement("form", { action: "https://external.example/signup?secret=query" });
    f.dispatch("document", "click", { target: anchor });
    f.dispatch("document", "click", { target: tagged });
    f.dispatch("document", "submit", { target: form });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv"]);
    expect(f.listenerCount("document", "click")).toBe(0);
    expect(f.listenerCount("document", "submit")).toBe(0);
  });

  it("captures outbound links without query, fragment, credentials or link text", () => {
    const f = browserFixture({ url: "https://shop.example/start" });
    tracker(f, { autocapture: { outboundLinks: true } });
    const external = fakeElement("a", { href: "https://user:pass@external.example:8443/docs/page?token=query-secret#fragment-secret", "data-oc-label": "  Docs   launch  " });
    const same = fakeElement("a", { href: "/internal?token=secret" });
    const mail = fakeElement("a", { href: "mailto:person@example.com" });
    f.dispatch("document", "click", { target: external });
    f.dispatch("document", "click", { target: same });
    f.dispatch("document", "click", { target: mail });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "outbound_link_click"]);
    expect(f.outgoing[1]!.body.props).toEqual({ destination_host: "external.example:8443", destination_path: "/docs/page", label: "Docs launch" });
    expect(f.outgoing[1]!.body.web.route).toBe("/start");
    const wire = JSON.stringify(f.outgoing[1]!.body);
    for (const forbidden of ["query-secret", "fragment-secret", "user:pass", "link text"]) expect(wire).not.toContain(forbidden);
    const parsed = parseBatch(f.outgoing[1]!.body, Date.now(), "live", { browser: true });
    expect(parsed.ok).toBe(true);
  });

  it("resolves text-node click targets to their parent element", () => {
    const f = browserFixture({ url: "https://shop.example/start" });
    tracker(f, { autocapture: { outboundLinks: true } });
    const anchor = fakeElement("a", { href: "https://external.example/docs" });
    const text = { nodeType: 3, parentNode: anchor };
    f.dispatch("document", "click", { target: text });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "outbound_link_click"]);
    expect(f.outgoing[1]!.body.props).toEqual({ destination_host: "external.example", destination_path: "/docs" });
  });

  it("lets an explicitly tagged click represent the action instead of duplicating generic link capture", () => {
    const f = browserFixture({ url: "https://shop.example/start" });
    tracker(f, { autocapture: { outboundLinks: true, downloads: true, taggedElements: true } });
    const taggedOutbound = fakeElement("a", { href: "https://external.example/docs", "data-oc-event": "docs_click" });
    const taggedDownload = fakeElement("a", { href: "/assets/report.pdf", "data-oc-event": "pricing_download" });
    f.dispatch("document", "click", { target: taggedOutbound });
    f.dispatch("document", "click", { target: taggedDownload });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "docs_click", "pricing_download"]);
  });

  it("captures downloads independently, including same-site and download-attribute links", () => {
    const f = browserFixture({ url: "https://shop.example/start" });
    tracker(f, { autocapture: { downloads: true } });
    const sameSite = fakeElement("a", { href: "/assets/report.pdf?token=query-secret" });
    const explicit = fakeElement("a", { href: "https://cdn.example/archive?token=query-secret", download: "" });
    const ordinary = fakeElement("a", { href: "https://external.example/page" });
    f.dispatch("document", "click", { target: sameSite });
    f.dispatch("document", "click", { target: explicit });
    f.dispatch("document", "click", { target: ordinary });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "file_download", "file_download"]);
    expect(f.outgoing[1]!.body.props).toEqual({ destination_host: "shop.example", destination_path: "/assets/report.pdf" });
    expect(f.outgoing[2]!.body.props).toEqual({ destination_host: "cdn.example", destination_path: "/archive" });
    expect(JSON.stringify(f.outgoing.slice(1))).not.toContain("query-secret");
  });

  it("captures explicitly tagged elements only from data attributes and never inner text", () => {
    const f = browserFixture({ url: "https://shop.example/start" });
    tracker(f, { autocapture: { taggedElements: true } });
    const button = fakeElement("button", { "data-oc-event": "cta_click", "data-oc-label": "Upgrade\u0000 now" });
    (button as any).textContent = "sensitive visible text";
    const child = fakeElement("span", {}, button);
    const invalid = fakeElement("button", { "data-oc-event": "not valid" });
    f.dispatch("document", "click", { target: child });
    f.dispatch("document", "click", { target: invalid });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "cta_click"]);
    expect(f.outgoing[1]!.body.props).toEqual({ label: "Upgrade now" });
    expect(JSON.stringify(f.outgoing[1]!.body)).not.toContain("sensitive visible text");
  });

  it("captures successful form submissions with only destination metadata and no field values", () => {
    const f = browserFixture({ url: "https://shop.example/signup" });
    tracker(f, { autocapture: { formSubmissions: true } });
    const form = fakeElement("form", { action: "https://shop.example/api/signup?token=query-secret#fragment", "data-oc-label": "Signup" });
    fakeElement("input", { name: "email", value: "person@example.com" }, form);
    fakeElement("input", { name: "password", value: "password-secret" }, form);
    f.dispatch("document", "submit", { target: form });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "form_submission"]);
    expect(f.outgoing[1]!.body.props).toEqual({ destination_host: "shop.example", destination_path: "/api/signup", label: "Signup" });
    const wire = JSON.stringify(f.outgoing[1]!.body);
    for (const forbidden of ["person@example.com", "password-secret", "query-secret", "fragment"]) expect(wire).not.toContain(forbidden);
  });

  it("does not duplicate a tagged submit control when form capture is also enabled", () => {
    const f = browserFixture({ url: "https://shop.example/signup" });
    tracker(f, { autocapture: { taggedElements: true, formSubmissions: true } });
    const form = fakeElement("form", { action: "/signup" });
    const button = fakeElement("button", { "data-oc-event": "signup_click", type: "submit" }, form);
    const implicit = fakeElement("button", { "data-oc-event": "implicit_submit_click" }, form);
    const taggedForm = fakeElement("form", { action: "/tagged", "data-oc-event": "tagged_form_click" });
    const taggedFormButton = fakeElement("button", { type: "submit" }, taggedForm);
    f.dispatch("document", "click", { target: button });
    f.dispatch("document", "click", { target: implicit });
    f.dispatch("document", "click", { target: taggedFormButton });
    f.dispatch("document", "submit", { target: form });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "form_submission"]);
  });

  it("still captures tagged non-submit controls inside forms", () => {
    const f = browserFixture({ url: "https://shop.example/signup" });
    tracker(f, { autocapture: { taggedElements: true, formSubmissions: true } });
    const form = fakeElement("form", { action: "/signup" });
    const button = fakeElement("button", { "data-oc-event": "preview_click", type: "button" }, form);
    const input = fakeElement("input", { "data-oc-event": "input_button_click", type: "button" }, form);
    const text = fakeElement("input", { "data-oc-event": "text_input_click", type: "text" }, form);
    f.dispatch("document", "click", { target: button });
    f.dispatch("document", "click", { target: input });
    f.dispatch("document", "click", { target: text });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "preview_click", "input_button_click", "text_input_click"]);
  });

  it("does not autocapture a form whose native validation reports failure", () => {
    const f = browserFixture({ url: "https://shop.example/signup" });
    tracker(f, { autocapture: { formSubmissions: true } });
    const invalid = fakeElement("form", { action: "/signup" });
    invalid.checkValidity = () => false;
    const valid = fakeElement("form", { action: "/signup" });
    valid.checkValidity = () => true;
    const outsideForm = fakeElement("button", { type: "submit" });
    f.dispatch("document", "submit", { target: outsideForm });
    f.dispatch("document", "submit", { target: invalid });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv"]);
    f.dispatch("document", "submit", { target: valid, defaultPrevented: true });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv"]);
    f.dispatch("document", "submit", { target: valid });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "form_submission"]);
    const unvalidated = fakeElement("form", { action: "/signup", novalidate: "" });
    unvalidated.checkValidity = () => false;
    f.dispatch("document", "submit", { target: unvalidated });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "form_submission", "form_submission"]);
  });

  it("autocaptures interactions in manual pageview mode and detaches listeners with consent", () => {
    const f = browserFixture({ url: "https://shop.example/start" });
    const t = tracker(f, { manual: true, autocapture: { outboundLinks: true, formSubmissions: true } });
    expect(f.outgoing).toHaveLength(0);
    expect(f.listenerCount("document", "click")).toBe(1);
    expect(f.listenerCount("document", "submit")).toBe(1);
    expect(f.listenerOptions("document", "click").at(-1)).toEqual({ passive: true });
    expect(f.listenerOptions("document", "submit").at(-1)).toEqual({ passive: true });
    const anchor = fakeElement("a", { href: "https://external.example/" });
    f.dispatch("document", "click", { target: anchor });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["outbound_link_click"]);

    t.disable();
    expect(f.listenerCount("document", "click")).toBe(0);
    expect(f.listenerCount("document", "submit")).toBe(0);
    f.dispatch("document", "click", { target: anchor });
    expect(f.outgoing).toHaveLength(1);
    t.enable();
    expect(f.listenerCount("document", "click")).toBe(1);
    f.dispatch("document", "click", { target: anchor });
    expect(f.outgoing).toHaveLength(2);
    t.destroy();
    expect(f.listenerCount("document", "click")).toBe(0);
  });

  it("keeps autocapture and queued custom events out of the baseline standalone script", () => {
    const f = browserFixture({
      url: "https://shop.example/start",
      script: {
        src: "https://counter.example/tracker.js",
        attrs: { "data-key": KEY, "data-endpoint": ENDPOINT, "data-autocapture": "" },
      },
    });
    const q: unknown[][] = [];
    const queue = (...args: unknown[]) => q.push(args);
    (queue as unknown as { q: unknown[][] }).q = q;
    f.win.opencounter = queue as unknown;
    queue("track", "signup_completed", { props: { plan: "free" } });
    vm.runInNewContext(TRACKER_JS, { window: f.win, URL, URLSearchParams, Blob, console: f.win.console });
    expect(f.outgoing).toHaveLength(1);
    expect(f.listenerCount("document", "click")).toBe(0);
    expect(f.listenerCount("document", "submit")).toBe(0);
    const anchor = fakeElement("a", { href: "https://external.example/" });
    f.dispatch("document", "click", { target: anchor });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv"]);
  });

  it("reads interaction opt-ins and queued custom events in the interaction standalone script", () => {
    const f = browserFixture({
      url: "https://shop.example/start",
      script: {
        src: "https://counter.example/tracker-interactions.js",
        attrs: {
          "data-key": KEY,
          "data-endpoint": ENDPOINT,
          "data-autocapture-outbound-links": "",
          "data-autocapture-form-submissions": "true",
        },
      },
    });
    const q: unknown[][] = [];
    const queue = (...args: unknown[]) => q.push(args);
    (queue as unknown as { q: unknown[][] }).q = q;
    f.win.opencounter = queue as unknown;
    queue("track", "signup_completed", { props: { plan: "free" } });
    vm.runInNewContext(TRACKER_INTERACTIONS_JS, { window: f.win, URL, URLSearchParams, Blob, console: f.win.console });
    expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "signup_completed"]);
    expect(f.outgoing[1]!.body.props).toEqual({ plan: "free" });
    expect(f.outgoing[1]!.body.web.route).toBe("/start");
    expect(f.listenerCount("document", "click")).toBe(1);
    expect(f.listenerCount("document", "submit")).toBe(1);
    const anchor = fakeElement("a", { href: "https://external.example/out?token=secret#frag" });
    f.dispatch("document", "click", { target: anchor });
    expect(f.outgoing[2]!.body).toMatchObject({ name: "outbound_link_click", props: { destination_host: "external.example", destination_path: "/out" } });
    expect(JSON.stringify(f.outgoing[2]!.body)).not.toContain("secret");
  });

  describe("web.js", () => {
    const load = (attrs: Record<string, string> = {}) => {
      const f = browserFixture({
        url: "https://shop.example/start",
        script: { src: "https://counter.example/web.js", attrs: { "data-key": KEY, "data-endpoint": ENDPOINT, ...attrs } },
      });
      vm.runInNewContext(TRACKER_WEB_JS, { window: f.win, URL, URLSearchParams, Blob, console: f.win.console });
      return f;
    };

    it("captures page views, route changes and interactions with no extra attributes", () => {
      const f = load();
      f.win.history!.pushState({}, "", "/next");
      f.dispatch("document", "click", { target: fakeElement("a", { href: "https://external.example/out" }) });
      expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv", "$pv", "outbound_link_click"]);
      expect(f.outgoing[1]!.body.web.route).toBe("/next");
      expect(f.listenerCount("document", "submit")).toBe(1);
    });

    it("turns every interaction off with data-autocapture=false", () => {
      const f = load({ "data-autocapture": "false" });
      expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv"]);
      expect(f.listenerCount("document", "click")).toBe(0);
      expect(f.listenerCount("document", "submit")).toBe(0);
    });

    it("turns one category off and leaves the others on", () => {
      const f = load({ "data-autocapture-outbound-links": "false" });
      f.dispatch("document", "click", { target: fakeElement("a", { href: "https://external.example/out" }) });
      expect(f.outgoing.map((r) => r.body.name)).toEqual(["$pv"]);
      expect(f.listenerCount("document", "submit")).toBe(1);
    });
  });

  it("ships a small standalone script with version metadata", () => {
    expect(TRACKER_VERSION).toMatch(/^[0-9.]+-[0-9a-f]+|^[0-9.]+\+[0-9a-f]+$/);
    expect(TRACKER_BYTES).toBe(Buffer.byteLength(TRACKER_JS));
    expect(TRACKER_BYTES).toBeLessThan(22_000);
    expect(TRACKER_GZIP_BYTES).toBeLessThan(8_500);
    expect(TRACKER_INTERACTIONS_VERSION).toMatch(/^[0-9.]+-[0-9a-f]+|^[0-9.]+\+[0-9a-f]+$/);
    expect(TRACKER_INTERACTIONS_BYTES).toBe(Buffer.byteLength(TRACKER_INTERACTIONS_JS));
    expect(TRACKER_INTERACTIONS_GZIP_BYTES).toBeLessThan(10_000);
    expect(TRACKER_WEB_BYTES).toBe(Buffer.byteLength(TRACKER_WEB_JS));
    expect(TRACKER_WEB_GZIP_BYTES).toBeLessThan(10_000);
    expect(TRACKER_WEB_VERSION).not.toBe(TRACKER_INTERACTIONS_VERSION);
    for (const js of [TRACKER_JS, TRACKER_INTERACTIONS_JS, TRACKER_WEB_JS]) {
      // The only storage use is experiment(); the tests above check page views never touch it.
      expect(js.split("localStorage")).toHaveLength(2);
      expect(js).not.toContain("document.cookie");
    }
    // The baseline build must keep dropping the interaction code at bundle time.
    expect(TRACKER_JS).not.toContain("outbound_link_click");
    expect(TRACKER_INTERACTIONS_JS).toContain("outbound_link_click");
  });

  describe("experiments", () => {
    const memoryStorage = () => {
      const data = new Map<string, string>();
      return {
        data,
        getItem: vi.fn((k: string) => data.get(k) ?? null),
        setItem: vi.fn((k: string, v: string) => void data.set(k, v)),
      };
    };

    it("assigns a sticky variant, exposes once a day and tags later events", () => {
      const f = browserFixture();
      const storage = memoryStorage();
      f.win.localStorage = storage;
      const t = tracker(f);
      expect(storage.getItem).not.toHaveBeenCalled();
      const variant = t.experiment("pricing", ["control", { key: "green", weight: 3 }]);
      expect(["control", "green"]).toContain(variant);
      expect(t.experiment("pricing", ["control", { key: "green", weight: 3 }])).toBe(variant);
      const exposures = bodies(f).filter((b) => b.name === "$exp");
      expect(exposures).toEqual([{ name: "$exp", exp: { pricing: variant } }]);
      expect(parseBatch(exposures[0], Date.now(), "live", { browser: true }).ok).toBe(true);
      t.pageview({ path: "/checkout" });
      expect(bodies(f).at(-1)).toMatchObject({ name: "$pv", exp: { pricing: variant } });
      expect(JSON.parse(storage.data.get("oc_exp")!)).toMatchObject({ pricing: { v: variant } });

      // A later page load keeps the variant and does not expose again the same day.
      const g = browserFixture();
      g.win.localStorage = storage;
      const t2 = tracker(g);
      t2.pageview({ path: "/plain" });
      expect(bodies(g).at(-1)).not.toHaveProperty("exp");
      expect(t2.experiment("pricing", ["control", { key: "green", weight: 3 }])).toBe(variant);
      expect(bodies(g).filter((b) => b.name === "$exp")).toEqual([]);
    });

    it("rejects invalid definitions and survives blocked storage", () => {
      const f = browserFixture();
      Object.defineProperty(f.win, "localStorage", { get: () => { throw new Error("blocked"); } });
      const t = tracker(f);
      expect(() => t.experiment("pricing", ["only"])).toThrow(TypeError);
      expect(() => t.experiment("pricing", ["a", "a"])).toThrow(TypeError);
      expect(() => t.experiment("bad key", ["a", "b"])).toThrow(TypeError);
      expect(() => t.experiment("pricing", ["a", { key: "b", weight: 0 }])).toThrow(TypeError);
      const v = t.experiment("pricing", ["a", "b"]);
      expect(t.experiment("pricing", ["a", "b"])).toBe(v);
      expect(bodies(f).filter((b) => b.name === "$exp")).toHaveLength(1);
    });

    it("stores and sends nothing before consent", () => {
      const f = browserFixture();
      const storage = memoryStorage();
      f.win.localStorage = storage;
      const t = tracker(f, { disabled: true });
      const variant = t.experiment("pricing", ["a", "b"]);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(f.outgoing).toHaveLength(0);
      // Consent stores the choice made on this page and sends its exposure.
      t.enable();
      expect(bodies(f).filter((b) => b.name === "$exp")).toEqual([{ name: "$exp", exp: { pricing: variant } }]);
      expect(JSON.parse(storage.data.get("oc_exp")!)).toMatchObject({ pricing: { v: variant } });
    });

    it("waits to expose until the page is shown", () => {
      const f = browserFixture({ visibilityState: "hidden" });
      f.win.localStorage = memoryStorage();
      const t = tracker(f);
      const variant = t.experiment("pricing", ["a", "b"]);
      expect(bodies(f).filter((b) => b.name === "$exp")).toEqual([]);
      f.document.visibilityState = "visible";
      f.dispatch("document", "visibilitychange");
      expect(bodies(f).filter((b) => b.name === "$exp")).toEqual([{ name: "$exp", exp: { pricing: variant } }]);
      f.document.visibilityState = "hidden";
      f.dispatch("document", "visibilitychange");
      f.document.visibilityState = "visible";
      f.dispatch("document", "visibilitychange");
      expect(bodies(f).filter((b) => b.name === "$exp")).toHaveLength(1);
    });
  });
});
