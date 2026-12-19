import type {
  TrackerDocument,
  TrackerEnvironment,
  TrackerHistory,
  TrackerLocation,
  TrackerNavigator,
  TrackerScript,
  TrackerWindow,
} from "../../sdk/tracker";

export interface OutgoingRequest {
  url: string;
  init: Record<string, unknown>;
  body: any;
}

export interface FixtureOptions {
  url?: string;
  referrer?: string;
  language?: string;
  innerWidth?: number;
  innerHeight?: number;
  scrollHeight?: number;
  scrollY?: number;
  sendBeacon?: boolean;
  visibilityState?: string;
  prerendering?: boolean;
  script?: { src?: string; attrs?: Record<string, string> } | null;
  fetchBehavior?: "ok" | "reject" | "throw";
  fetch?: (url: string, init: Record<string, unknown>) => unknown;
}

export interface BrowserFixture {
  win: TrackerWindow;
  env: TrackerEnvironment;
  location: TrackerLocation;
  history: TrackerHistory;
  document: TrackerDocument & Record<string, any>;
  navigator: TrackerNavigator;
  outgoing: OutgoingRequest[];
  beacons: { url: string; body: any }[];
  logs: unknown[][];
  clock: { now(): number; advance(ms: number): void };
  setScroll(y: number, height?: number): void;
  setUrl(raw: string): void;
  dispatch(target: "window" | "document", type: string, event?: unknown): void;
  listenerCount(target: "window" | "document", type: string): number;
  listenerOptions(target: "window" | "document", type: string): unknown[];
  pending: Promise<unknown>[];
}

export function scriptElement(spec: { src?: string; attrs?: Record<string, string> } | null): TrackerScript | null {
  if (!spec) return null;
  const attrs = { ...(spec.attrs ?? {}) };
  return {
    src: spec.src,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name]! : null;
    },
  };
}

export function browserFixture(options: FixtureOptions = {}): BrowserFixture {
  const start = new URL(options.url ?? "https://shop.example/pricing");
  const location: TrackerLocation = {
    protocol: start.protocol,
    host: start.host,
    hostname: start.hostname,
    origin: start.origin,
    pathname: start.pathname,
    search: start.search,
    hash: start.hash,
    href: start.href,
  };
  const setUrl = (raw: string) => {
    const next = new URL(raw, `${location.protocol}//${location.host}`);
    location.protocol = next.protocol;
    location.host = next.host;
    location.hostname = next.hostname;
    location.origin = next.origin;
    location.pathname = next.pathname;
    location.search = next.search;
    location.hash = next.hash;
    location.href = next.href;
  };
  const history: TrackerHistory = {
    pushState(_data: unknown, _title: string, url?: string | URL | null) {
      if (url !== undefined && url !== null) setUrl(String(url));
    },
    replaceState(_data: unknown, _title: string, url?: string | URL | null) {
      if (url !== undefined && url !== null) setUrl(String(url));
    },
  };
  const windowListeners = new Map<string, Set<(event: any) => void>>();
  const docListeners = new Map<string, Set<(event: any) => void>>();
  const windowListenerOptions = new Map<string, unknown[]>();
  const docListenerOptions = new Map<string, unknown[]>();
  const listen = (map: Map<string, Set<(event: any) => void>>, listenerOptions: Map<string, unknown[]>) => ({
    addEventListener(type: string, listener: (event: any) => void, options?: unknown) {
      let set = map.get(type);
      if (!set) map.set(type, (set = new Set()));
      set.add(listener);
      let opts = listenerOptions.get(type);
      if (!opts) listenerOptions.set(type, (opts = []));
      opts.push(options);
    },
    removeEventListener(type: string, listener: (event: any) => void) {
      map.get(type)?.delete(listener);
    },
  });
  const dispatch = (target: "window" | "document", type: string, event: unknown = {}) => {
    const map = target === "window" ? windowListeners : docListeners;
    for (const listener of [...(map.get(type) ?? [])]) listener(event);
  };
  const outgoing: OutgoingRequest[] = [];
  const beacons: { url: string; body: any }[] = [];
  const logs: unknown[][] = [];
  let clockNow = 0;
  const clock = {
    now: () => clockNow,
    advance(ms: number) {
      clockNow += ms;
    },
  };
  const pending: Promise<unknown>[] = [];
  const fetchImpl = (url: string, init: Record<string, unknown>) => {
    outgoing.push({ url, init, body: JSON.parse(String(init.body)) });
    if (options.fetchBehavior === "throw") throw new Error("blocked");
    if (options.fetchBehavior === "reject") {
      const rejected = Promise.reject(new Error("blocked"));
      pending.push(rejected.catch(() => undefined));
      return rejected;
    }
    const done = Promise.resolve({ ok: true });
    pending.push(done);
    return done;
  };
  const script = scriptElement(options.script === undefined ? null : options.script);
  const document = {
    referrer: options.referrer ?? "",
    documentElement: {
      clientHeight: options.innerHeight ?? 800,
      scrollHeight: options.scrollHeight ?? 2_000,
      scrollTop: options.scrollY ?? 0,
      offsetHeight: options.scrollHeight ?? 2_000,
    },
    body: {
      clientHeight: options.innerHeight ?? 800,
      scrollHeight: options.scrollHeight ?? 2_000,
      scrollTop: options.scrollY ?? 0,
      offsetHeight: options.scrollHeight ?? 2_000,
    },
    visibilityState: options.visibilityState ?? "visible",
    prerendering: options.prerendering ?? false,
    currentScript: script,
    querySelector: (selector: string) => (script && selector.includes("script") ? script : null),
    ...listen(docListeners, docListenerOptions),
  };
  const navigator: TrackerNavigator = {
    language: options.language ?? "en-CA",
    languages: [options.language ?? "en-CA", "en"],
    ...(options.sendBeacon
      ? {
          sendBeacon(url: string, data?: unknown) {
            beacons.push({ url, body: JSON.parse(String(data)) });
            return true;
          },
        }
      : {}),
  };
  const win: TrackerWindow = {
    location,
    history,
    document,
    navigator,
    innerWidth: options.innerWidth ?? 1366,
    innerHeight: options.innerHeight ?? 800,
    scrollY: options.scrollY ?? 0,
    performance: { now: () => clockNow },
    fetch: ((url: any, init?: any) => {
      if (options.fetch) return options.fetch(String(url), init as Record<string, unknown>);
      return fetchImpl(String(url), init as Record<string, unknown>);
    }) as typeof fetch,
    console: {
      debug: (...args: unknown[]) => logs.push(args),
      warn: (...args: unknown[]) => logs.push(args),
      log: (...args: unknown[]) => logs.push(args),
    },
    ...listen(windowListeners, windowListenerOptions),
  };
  return {
    win,
    env: { window: win },
    location,
    history,
    document: document as TrackerDocument & Record<string, any>,
    navigator,
    outgoing,
    beacons,
    logs,
    clock,
    setScroll(y: number, height?: number) {
      win.scrollY = y;
      document.documentElement.scrollTop = y;
      document.body.scrollTop = y;
      if (height !== undefined) {
        document.documentElement.scrollHeight = height;
        document.documentElement.offsetHeight = height;
        document.body.scrollHeight = height;
        document.body.offsetHeight = height;
      }
    },
    setUrl,
    dispatch,
    listenerCount(target: "window" | "document", type: string) {
      return (target === "window" ? windowListeners : docListeners).get(type)?.size ?? 0;
    },
    listenerOptions(target: "window" | "document", type: string) {
      return [...((target === "window" ? windowListenerOptions : docListenerOptions).get(type) ?? [])];
    },
    pending,
  };
}
