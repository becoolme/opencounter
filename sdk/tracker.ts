/**
 * OpenCounter's lightweight browser page-view tracker for the built-in `$pv` event.
 *
 * It has no dependencies, does not use cookies, localStorage or any persistent visitor id, and
 * never reads form fields. The one exception is opt-in: on pages that call `experiment()`, the
 * variant chosen for each experiment is kept in localStorage (never an identifier) so a visitor
 * keeps seeing the same variant. Only the current location, the document referrer's origin, the
 * browser language, a coarse viewport width bucket and explicitly supplied props are sent.
 * Queries other than the five allowed UTMs, fragments, credentials and secrets are stripped
 * before transmission.
 *
 * The standalone script served at `/tracker.js` uses `autoInitTracker()`; npm users can import
 * `createPageviewTracker` from `opencounter/tracker`.
 */

/** A variant key, or a variant with a relative weight (whole number 1-1000, default 1). The first is the control. */
export type ExperimentVariantInput = string | { key: string; weight?: number };
export type PropValue = string | number | boolean | null;

export type PageviewProps = Record<string, PropValue>;

/** Safe page-view context sent to the server for normalization. */
export interface PageviewWeb {
  url?: string;
  referrer?: string;
  language?: string;
  viewportWidth?: number;
  route?: string;
  /** Ephemeral random token correlating this view with opt-in engagement updates. */
  engagementToken?: string;
}

export interface PageviewInput {
  path?: string;
  url?: string;
  route?: string;
  props?: PageviewProps;
  /** Send even when the canonical path matches the previous page view. */
  force?: boolean;
}

export interface PageviewInfo {
  /** Canonical path used for deduplication: pathname, or the hash route when hash mode is on. */
  path: string;
  /** Initial route (same as path), before a template is applied. */
  route: string;
  /** Safe URL without fragments, credentials or non-UTM queries. */
  url: string | null;
  referrer: string | null;
  language: string | null;
  viewportWidth: number | null;
  props: PageviewProps;
}

export type BeforeSendResult = string | { route?: string; props?: PageviewProps } | false | null | void;

export type BeforeSend = (page: PageviewInfo) => BeforeSendResult;

export interface EngagementOptions {
  /** Fraction of page views to measure, from 0 to 1. Default 1. */
  sampleRate?: number;
  /** Milliseconds between cumulative updates while visible, from 5,000 to 120,000. Default 30,000. */
  intervalMs?: number;
}

/** Independent opt-ins for interaction autocapture. Everything is off by default. */
export interface AutocaptureOptions {
  /** Clicks on links whose resolved origin is another site. */
  outboundLinks?: boolean;
  /** Clicks on download links, whether same-site or cross-site. */
  downloads?: boolean;
  /** Clicks on elements explicitly tagged with data-oc-event and optionally data-oc-label. */
  taggedElements?: boolean;
  /** Form submit events, which browsers emit only after native constraint validation passes. */
  formSubmissions?: boolean;
}

/** Options for an explicit browser event. */
export interface TrackEventOptions {
  /** Explicit event properties; never read from the DOM. */
  props?: PageviewProps;
  /** Attach the current sanitized page context. Default true. */
  context?: boolean;
}

export interface TrackerOptions {
  /** A bucket's revocable, write-only ingest key (`oc_<bucket>_<secret>`). Never an admin or read key. */
  key: string;
  /** Base URL of the OpenCounter deployment. Defaults to https://opencounter.app in npm and the script origin in the snippet. */
  endpoint?: string;
  /** Props added to every page view; explicit per-call props override them. */
  props?: PageviewProps;
  /** Path globs (for example `/account/*`) that are not counted. */
  exclude?: string | string[];
  /** Opt in to hash routing: `#/path` and `#!/path` become the canonical page path. */
  hash?: boolean;
  /** When true, only explicit `pageview()` calls are sent; automatic page and SPA tracking is off. */
  manual?: boolean;
  /** Start without collecting until `enable()` is called, for consent flows. */
  disabled?: boolean;
  /** Site origins allowed to send with this key, for example `https://shop.example`. */
  origins?: string[];
  /** Called before sending; return a path template string, `{ route, props }`, or false to drop. */
  beforeSend?: BeforeSend;
  /** Log diagnostics to the console. */
  debug?: boolean;
  /** Maximum tracker requests sent in any rolling minute. Default 60. */
  maxEventsPerMinute?: number;
  /**
   * Opt in to visible-time and scroll-depth measurement. Updates contain only an ephemeral
   * page-view token, cumulative visible milliseconds, maximum depth percent and a sequence number.
   */
  engagement?: boolean | EngagementOptions;
  /** Independent interaction autocapture opt-ins; omitted or false means no automatic capture. */
  autocapture?: boolean | AutocaptureOptions;
}

/** Narrow browser surface used by the tracker; tests can supply a fake one. */
export interface TrackerLocation {
  protocol: string;
  host: string;
  hostname?: string;
  origin?: string;
  pathname: string;
  search: string;
  hash: string;
  href?: string;
}

export interface TrackerScript {
  src?: string;
  getAttribute?(name: string): string | null;
  dataset?: Record<string, string | undefined>;
}

export interface TrackerHistory {
  pushState(...args: any[]): any;
  replaceState(...args: any[]): any;
}

export interface TrackerDocument {
  referrer?: string;
  documentElement?: {
    clientHeight?: number;
    scrollHeight?: number;
    scrollTop?: number;
    offsetHeight?: number;
    textContent?: unknown;
  } | null;
  body?: {
    clientHeight?: number;
    scrollHeight?: number;
    scrollTop?: number;
    offsetHeight?: number;
    textContent?: unknown;
  } | null;
  visibilityState?: string;
  prerendering?: boolean;
  currentScript?: TrackerScript | null;
  querySelector?(selector: string): TrackerScript | null;
  querySelectorAll?(selector: string): ArrayLike<TrackerScript>;
  scripts?: ArrayLike<TrackerScript>;
  getElementsByTagName?(name: string): ArrayLike<TrackerScript>;
  addEventListener?(type: string, listener: (event: any) => void, options?: unknown): void;
  removeEventListener?(type: string, listener: (event: any) => void, options?: unknown): void;
}

export interface TrackerNavigator {
  language?: string;
  languages?: readonly string[];
  sendBeacon?(url: string, data?: unknown): boolean;
  userAgent?: string;
}

export interface TrackerWindow {
  location: TrackerLocation;
  history?: TrackerHistory;
  document?: TrackerDocument;
  navigator?: TrackerNavigator;
  innerWidth?: number;
  innerHeight?: number;
  scrollX?: number;
  scrollY?: number;
  pageYOffset?: number;
  performance?: { now(): number };
  fetch?: typeof fetch;
  console?: Pick<Console, "debug" | "warn" | "log">;
  addEventListener?(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
  opencounter?: unknown;
  [key: string]: unknown;
}

export interface TrackerEnvironment {
  window?: TrackerWindow;
  fetch?: typeof fetch;
}

export interface Tracker {
  readonly key: string;
  readonly endpoint: string;
  readonly enabled: boolean;
  readonly started: boolean;
  pageview(options?: PageviewInput): void;
  /** Send an ordinary custom event with explicit props and, by default, sanitized current page context. */
  track(name: string, options?: TrackEventOptions): void;
  /**
   * Returns this visitor's variant of an experiment (the first variant is the control) and sends
   * a `$exp` exposure at most once a day. After the first call on a page, that page's events carry
   * this browser's assignments (up to 5, most recently used first). Call it on every page whose
   * events should count as conversions.
   */
  experiment(key: string, variants: readonly ExperimentVariantInput[]): string;
  enable(): void;
  disable(): void;
  setProps(props: PageviewProps): void;
  setBeforeSend(beforeSend: BeforeSend | null): void;
  destroy(): void;
}

const DEFAULT_ENDPOINT = "https://opencounter.app";
const EXPERIMENT_STORAGE_KEY = "oc_exp";
// Kept in this file (not imported from ./experiment) so the standalone builds stay one module
// and esbuild can still drop the interaction code from the baseline script.
const EXPERIMENT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/;
const MAX_EXPERIMENTS_PER_EVENT = 5;
const experimentVariants = (key: string, variants: readonly ExperimentVariantInput[]): { key: string; weight: number }[] => {
  const list = Array.isArray(variants) ? variants.map((v) => (typeof v === "string" ? { key: v, weight: 1 } : { key: v?.key, weight: v?.weight ?? 1 })) : [];
  if (
    !EXPERIMENT_KEY_RE.test(key) ||
    list.length < 2 ||
    list.length > 5 ||
    list.some((v) => typeof v.key !== "string" || !EXPERIMENT_KEY_RE.test(v.key) || !Number.isInteger(v.weight) || v.weight < 1 || v.weight > 1000) ||
    new Set(list.map((v) => v.key)).size !== list.length
  ) {
    throw new TypeError("[opencounter] invalid experiment: check the key, 2-5 unique variant keys and whole-number weights 1-1000");
  }
  return list as { key: string; weight: number }[];
};
const pickVariant = (variants: { key: string; weight: number }[], point: number): string => {
  let edge = point * variants.reduce((sum, v) => sum + v.weight, 0);
  for (const v of variants) if ((edge -= v.weight) < 0) return v.key;
  return variants[variants.length - 1]!.key;
};
/** An assignment not used for this long is forgotten. */
const ASSIGNMENT_TTL_MS = 90 * 86_400_000;
const GLOBAL_STATE = "__opencounterTracker";
const MAX_PROPS = 25;
const MAX_PROP_STRING = 500;
const MAX_PATH = 300;
const MAX_URL = 2048;
const MAX_ROUTE = 300;
const MAX_LANGUAGE = 35;
const MAX_EXCLUDE = 100;
const MAX_ORIGINS = 20;
const MAX_EVENTS_PER_MINUTE = 60;
const RATE_WINDOW_MS = 60_000;
const ENGAGEMENT_INTERVAL_MS = 30_000;
const MIN_ENGAGEMENT_INTERVAL_MS = 5_000;
const MAX_ENGAGEMENT_INTERVAL_MS = 120_000;
/** Periodic updates stop after this many per view; the final update still flushes on exit. */
const MAX_ENGAGEMENT_PERIODIC_UPDATES = 20;
/** A measurement token never outlives one bounded page-view measurement window. */
const ENGAGEMENT_TOKEN_TTL_MS = 10 * 60 * 1000;
const UTM_PARAMS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;
const PROP_KEY_RE = /^[A-Za-z0-9_-]{1,50}$/;
const LANGUAGE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/;
const INGEST_KEY_RE = /^oc_[a-z0-9][a-z0-9-]{0,62}_[A-Za-z0-9_-]{1,200}$/;
const EVENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,99}$/;
const DOWNLOAD_FILE_RE = /\.(?:pdf|zip|gz|tgz|rar|7z|dmg|pkg|exe|msi|deb|rpm|iso|csv|tsv|xlsx?|docx?|pptx?|txt|md|json|xml|mp3|mp4|mov|avi|webm)$/i;
const MAX_LABEL = 100;
const ROUTE_RE = /^\/[^\s?#\\\u0000-\u001f\u007f]*$/;

// The standalone baseline is built with this constant false so interaction code is tree-shaken out.
// NPM builds leave it undefined and include the helper; tracker-interactions.js defines it true.
declare const OC_TRACKER_INTERACTIONS: boolean | undefined;
const TRACKER_INTERACTIONS = typeof OC_TRACKER_INTERACTIONS === "undefined" || OC_TRACKER_INTERACTIONS;
// Only web.js defines this true: every autocapture category is then on unless it is turned off.
declare const OC_TRACKER_AUTOCAPTURE: boolean | undefined;
const AUTOCAPTURE_DEFAULT = typeof OC_TRACKER_AUTOCAPTURE !== "undefined" && OC_TRACKER_AUTOCAPTURE;

function globalWindow(env?: TrackerEnvironment): TrackerWindow | undefined {
  if (env?.window) return env.window;
  const g = globalThis as unknown as { window?: TrackerWindow; document?: TrackerDocument };
  if (g.window) return g.window;
  if (g.document) {
    return {
      location: (globalThis as unknown as { location?: TrackerLocation }).location as TrackerLocation,
      document: g.document,
      history: (globalThis as unknown as { history?: TrackerHistory }).history,
      navigator: (globalThis as unknown as { navigator?: TrackerNavigator }).navigator,
      innerWidth: (globalThis as unknown as { innerWidth?: number }).innerWidth,
      fetch: (globalThis as unknown as { fetch?: typeof fetch }).fetch,
      addEventListener: (globalThis as unknown as { addEventListener?: TrackerWindow["addEventListener"] }).addEventListener,
      removeEventListener: (globalThis as unknown as { removeEventListener?: TrackerWindow["removeEventListener"] }).removeEventListener,
      console: typeof console === "undefined" ? undefined : console,
    };
  }
  return undefined;
}

interface NormalizedConfig {
  key: string;
  endpoint: string;
  props: PageviewProps;
  exclude: string[];
  hash: boolean;
  manual: boolean;
  disabled: boolean;
  origins: string[];
  beforeSend: BeforeSend | null;
  debug: boolean;
  maxEventsPerMinute: number;
  engagement: { enabled: boolean; sampleRate: number; intervalMs: number };
  autocapture?: Required<AutocaptureOptions>;
}

function cleanText(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Drops unpaired surrogates and keeps a cut from splitting a surrogate pair. */
function truncateText(raw: string, max: number): string {
  let clean = "";
  for (let i = 0; i < raw.length && clean.length < max; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (clean.length + 2 > max) break;
        clean += raw[i]! + raw[i + 1]!;
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    clean += raw[i]!;
  }
  return clean;
}

function normalizeEndpoint(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password || url.search || url.hash) return null;
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${path === "/" ? "" : path}`;
  } catch {
    return null;
  }
}

function normalizeOriginPattern(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase().replace(/\/+$/, "");
  if (!/^https?:\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/.test(value)) return null;
  return value;
}

function normalizeOriginList(raw: unknown): string[] {
  const list = typeof raw === "string" ? raw.split(/[\s,]+/) : Array.isArray(raw) ? raw : [];
  const out: string[] = [];
  for (const item of list.slice(0, MAX_ORIGINS)) {
    if (typeof item !== "string" || !item.trim()) continue;
    const origin = normalizeOriginPattern(item);
    // Keep an invalid configured entry as a non-matching value so a typo denies collection
    // instead of turning the allowlist into "allow every origin".
    if (origin) {
      if (!out.includes(origin)) out.push(origin);
    } else {
      const cleaned = item.trim().toLowerCase();
      if (!out.includes(cleaned)) out.push(cleaned);
    }
  }
  return out;
}

function normalizeExclude(raw: unknown): string[] {
  const list = typeof raw === "string" ? raw.split(/[\s,]+/) : Array.isArray(raw) ? raw : [];
  return list
    .filter((x): x is string => typeof x === "string")
    .map((x) => x.trim())
    .filter((x) => x.length > 0)
    .slice(0, MAX_EXCLUDE);
}

function sanitizeProps(raw: unknown, base?: PageviewProps): PageviewProps {
  // A null prototype keeps even `__proto__` as ordinary data instead of mutating the object.
  const out: PageviewProps = Object.create(null);
  const add = (input: unknown) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) return;
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (Object.keys(out).length >= MAX_PROPS) break;
      if (!PROP_KEY_RE.test(key)) continue;
      const clean =
        typeof value === "string" ? truncateText(value, MAX_PROP_STRING) :
        typeof value === "number" && Number.isFinite(value) ? value :
        typeof value === "boolean" || value === null ? value : undefined;
      if (clean !== undefined || value === null) out[key] = clean as string | number | boolean | null;
    }
  };
  add(base);
  add(raw);
  return out;
}

function normalizeLanguage(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const first = raw.split(",")[0]!.split(";")[0]!.trim().replace(/_/g, "-");
  if (!first || first.length > MAX_LANGUAGE || !LANGUAGE_RE.test(first)) return null;
  return first;
}

/** Coarse viewport bucket widths understood by the server's sm/md/lg/xl buckets. */
export function coarseViewportWidth(width: unknown): number | null {
  if (typeof width !== "number" || !Number.isFinite(width)) return null;
  const n = Math.round(width);
  if (n < 1 || n > 100_000) return null;
  if (n < 640) return 480;
  if (n < 1024) return 800;
  if (n < 1440) return 1280;
  return 1600;
}

function validPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > MAX_PATH || !ROUTE_RE.test(value)) return null;
  return value;
}

function validRoute(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > MAX_ROUTE || !ROUTE_RE.test(value)) return null;
  return value;
}

function globMatch(pattern: string, value: string): boolean {
  let re = "^";
  for (const ch of pattern) {
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  re += "$";
  try {
    return new RegExp(re).test(value);
  } catch {
    return false;
  }
}

function originAllowed(origins: string[], pageOrigin: string): boolean {
  if (origins.length === 0) return true;
  const normalized = pageOrigin.trim().toLowerCase().replace(/\/+$/, "");
  let page: URL;
  try {
    page = new URL(normalized);
    if (page.protocol !== "http:" && page.protocol !== "https:") return false;
  } catch {
    return false;
  }
  const pageHost = page.hostname.toLowerCase();
  const pagePort = page.port || (page.protocol === "https:" ? "443" : "80");
  for (const pattern of origins) {
    if (pattern === normalized) return true;
    const match = /^(https?):\/\/\*\.([^/:]+)(?::(\d{1,5}))?$/.exec(pattern);
    if (!match) continue;
    const protocol = `${match[1]}:`;
    if (page.protocol !== protocol) continue;
    const patternPort = match[3] ?? (protocol === "https:" ? "443" : "80");
    if (pagePort !== patternPort) continue;
    const base = match[2]!.toLowerCase();
    if (pageHost.endsWith(`.${base}`)) return true;
  }
  return false;
}

function hashRoute(hash: string): { path: string; query: string } | null {
  if (!hash || !(hash.startsWith("#/") || hash.startsWith("#!/"))) return null;
  let content = hash.slice(1);
  if (content.startsWith("!")) content = content.slice(1);
  const fragmentAt = content.indexOf("#");
  if (fragmentAt >= 0) content = content.slice(0, fragmentAt);
  const queryAt = content.indexOf("?");
  const pathRaw = queryAt >= 0 ? content.slice(0, queryAt) : content;
  const query = queryAt >= 0 ? content.slice(queryAt + 1) : "";
  const path = pathRaw.startsWith("/") ? pathRaw : `/${pathRaw}`;
  return { path: path || "/", query };
}

function allowedUtmPairs(search: string, hashQuery: string): [string, string][] {
  const found = new Map<string, string>();
  const read = (raw: string) => {
    if (!raw) return;
    const params = new URLSearchParams(raw.startsWith("?") ? raw.slice(1) : raw);
    for (const key of UTM_PARAMS) {
      const values = params.getAll(key);
      for (const value of values) {
        const cleaned = truncateText(cleanText(value), 100);
        if (cleaned) found.set(key, cleaned);
      }
    }
  };
  read(search);
  read(hashQuery);
  const out: [string, string][] = [];
  for (const key of UTM_PARAMS) {
    const value = found.get(key);
    if (value) out.push([key, value]);
  }
  return out;
}

function queryString(pairs: [string, string][]): string {
  return pairs.length ? "?" + pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&") : "";
}

function safeReferrer(raw: unknown, pageHost: string | null): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname) return null;
    if (pageHost && url.hostname.toLowerCase() === pageHost.toLowerCase()) return null;
    return `${url.protocol}//${url.host}/`;
  } catch {
    return null;
  }
}

function browsersOrigin(loc: TrackerLocation | undefined): string | null {
  if (!loc) return null;
  if (typeof loc.origin === "string" && loc.origin && loc.origin !== "null") return loc.origin;
  if (typeof loc.protocol === "string" && typeof loc.host === "string" && loc.host) return `${loc.protocol}//${loc.host}`;
  if (typeof loc.href === "string" && loc.href) {
    try {
      return new URL(loc.href).origin;
    } catch {
      return null;
    }
  }
  return null;
}

function locationSnapshot(loc: TrackerLocation | undefined): {
  protocol: string;
  host: string;
  hostname: string | null;
  origin: string | null;
  pathname: string;
  search: string;
  hash: string;
} | null {
  if (!loc) return null;
  let parsed: URL | null = null;
  try {
    const origin = browsersOrigin(loc);
    parsed = origin ? new URL(origin) : loc.href ? new URL(loc.href) : null;
  } catch {
    parsed = null;
  }
  let href: URL | null = null;
  try {
    href = typeof loc.href === "string" && loc.href ? new URL(loc.href) : null;
  } catch {
    href = null;
  }
  const protocol = (typeof loc.protocol === "string" && loc.protocol) || parsed?.protocol || href?.protocol || "";
  const host = (typeof loc.host === "string" && loc.host) || parsed?.host || href?.host || "";
  let origin: string | null = null;
  if (typeof loc.origin === "string" && loc.origin && loc.origin !== "null") origin = loc.origin;
  else if (protocol && host) origin = `${protocol}//${host}`;
  else if (href) origin = href.origin;
  return {
    protocol,
    host,
    hostname:
      (typeof loc.hostname === "string" && loc.hostname) ||
      parsed?.hostname ||
      href?.hostname ||
      null,
    origin,
    pathname: typeof loc.pathname === "string" && loc.pathname ? loc.pathname : href?.pathname || "/",
    search: typeof loc.search === "string" ? loc.search : href?.search || "",
    hash: typeof loc.hash === "string" ? loc.hash : href?.hash || "",
  };
}

function parseBoolean(value: string | null, hasAttribute: boolean): boolean | undefined {
  if (value === null) return hasAttribute ? true : undefined;
  const v = value.trim().toLowerCase();
  if (v === "" || v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return undefined;
}

function scriptAttr(script: TrackerScript | null | undefined, name: string): string | null {
  if (!script) return null;
  if (typeof script.getAttribute === "function") {
    try {
      const value = script.getAttribute(name);
      if (value !== null && value !== undefined) return value;
    } catch {
      // fall through to dataset
    }
  }
  const dataset = script.dataset;
  if (dataset && name.startsWith("data-")) {
    const key = name.slice(5).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    const value = dataset[key];
    if (value !== undefined && value !== null) return String(value);
  }
  return null;
}

function normalizeEngagement(raw: TrackerOptions["engagement"]): NormalizedConfig["engagement"] {
  if (raw === undefined || raw === null || raw === false) return { enabled: false, sampleRate: 1, intervalMs: ENGAGEMENT_INTERVAL_MS };
  const options = raw === true ? {} : raw;
  const sampleRate = typeof options.sampleRate === "number" && Number.isFinite(options.sampleRate) ? Math.min(1, Math.max(0, options.sampleRate)) : 1;
  const interval = Number(options.intervalMs);
  return {
    enabled: true,
    sampleRate,
    intervalMs:
      Number.isInteger(interval) && interval >= MIN_ENGAGEMENT_INTERVAL_MS && interval <= MAX_ENGAGEMENT_INTERVAL_MS
        ? interval
        : ENGAGEMENT_INTERVAL_MS,
  };
}

function normalizeAutocapture(raw: TrackerOptions["autocapture"]): NormalizedConfig["autocapture"] {
  const options = raw && typeof raw === "object" ? raw : {};
  const on = (value: boolean | undefined) => (typeof raw === "boolean" ? raw : AUTOCAPTURE_DEFAULT ? value !== false : value === true);
  return {
    outboundLinks: on(options.outboundLinks),
    downloads: on(options.downloads),
    taggedElements: on(options.taggedElements),
    formSubmissions: on(options.formSubmissions),
  };
}

function normalizeOptions(input: TrackerConfigInput): NormalizedConfig {
  const key = typeof input.key === "string" ? input.key.trim() : "";
  const endpoint = input.endpoint === undefined ? DEFAULT_ENDPOINT : (normalizeEndpoint(input.endpoint) ?? "");
  const max = Number(input.maxEventsPerMinute);
  return {
    key,
    endpoint,
    props: sanitizeProps(input.props),
    exclude: normalizeExclude(input.exclude),
    hash: input.hash === true,
    manual: input.manual === true,
    disabled: input.disabled === true || input.requireConsent === true,
    origins: normalizeOriginList(input.origins),
    beforeSend: typeof input.beforeSend === "function" ? input.beforeSend : null,
    debug: input.debug === true,
    maxEventsPerMinute: Number.isInteger(max) && max > 0 && max <= 10_000 ? max : MAX_EVENTS_PER_MINUTE,
    engagement: normalizeEngagement(input.engagement),
    ...(TRACKER_INTERACTIONS ? { autocapture: normalizeAutocapture(input.autocapture) } : {}),
  };
}

type TrackerConfigInput = Partial<TrackerOptions> & { requireConsent?: boolean };

function configFromScript(script: TrackerScript | null, baseHref = DEFAULT_ENDPOINT + "/"): TrackerConfigInput {
  const out: TrackerConfigInput = {};
  const key = scriptAttr(script, "data-key");
  if (key !== null) out.key = key.trim();
  const endpoint = scriptAttr(script, "data-endpoint");
  if (endpoint !== null && endpoint.trim()) out.endpoint = endpoint.trim();
  else if (script && typeof (script.src || scriptAttr(script, "src")) === "string" && (script.src || scriptAttr(script, "src"))) {
    try {
      const url = new URL((script.src || scriptAttr(script, "src"))!, baseHref);
      if (url.protocol === "https:" || url.protocol === "http:") out.endpoint = url.origin;
    } catch {
      // leave the default endpoint
    }
  }
  const exclude = scriptAttr(script, "data-exclude");
  if (exclude !== null) out.exclude = exclude;
  const hash = scriptAttr(script, "data-hash");
  if (hash !== null || (script && hasAttr(script, "data-hash"))) {
    const parsed = parseBoolean(hash, true);
    if (parsed !== undefined) out.hash = parsed;
  }
  const manual = scriptAttr(script, "data-manual");
  if (manual !== null || (script && hasAttr(script, "data-manual"))) {
    const parsed = parseBoolean(manual, true);
    if (parsed !== undefined) out.manual = parsed;
  }
  const disabled = scriptAttr(script, "data-disabled");
  const requireConsent = scriptAttr(script, "data-require-consent");
  if (disabled !== null || (script && hasAttr(script, "data-disabled"))) {
    const parsed = parseBoolean(disabled, true);
    if (parsed !== undefined) out.disabled = parsed;
  }
  if (requireConsent !== null || (script && hasAttr(script, "data-require-consent"))) {
    const parsed = parseBoolean(requireConsent, true);
    if (parsed !== undefined) out.requireConsent = parsed;
  }
  const origins = scriptAttr(script, "data-origins");
  if (origins !== null) out.origins = normalizeOriginList(origins);
  const debug = scriptAttr(script, "data-debug");
  if (debug !== null || (script && hasAttr(script, "data-debug"))) {
    const parsed = parseBoolean(debug, true);
    if (parsed !== undefined) out.debug = parsed;
  }
  const props = scriptAttr(script, "data-props");
  if (props !== null && props.trim()) {
    try {
      const parsed: unknown = JSON.parse(props);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) out.props = parsed as PageviewProps;
    } catch {
      // ignore malformed data-props
    }
  }
  const max = scriptAttr(script, "data-max-events-per-minute");
  if (max !== null && /^\d+$/.test(max.trim())) out.maxEventsPerMinute = Number(max.trim());
  const engagement = scriptAttr(script, "data-engagement");
  if (engagement !== null || (script && hasAttr(script, "data-engagement"))) {
    const parsed = parseBoolean(engagement, true);
    if (parsed !== undefined) out.engagement = parsed;
  }
  const sampleRate = scriptAttr(script, "data-engagement-sample-rate");
  const interval = scriptAttr(script, "data-engagement-interval");
  if ((sampleRate !== null || interval !== null) && out.engagement !== false) {
    const options: EngagementOptions = {};
    if (sampleRate !== null && Number.isFinite(Number(sampleRate))) options.sampleRate = Number(sampleRate);
    if (interval !== null && /^\d+$/.test(interval.trim())) options.intervalMs = Number(interval.trim());
    out.engagement = { ...(typeof out.engagement === "object" ? out.engagement : {}), ...options };
  }
  if (TRACKER_INTERACTIONS) {
    const capture = scriptAttr(script, "data-autocapture");
    if (capture !== null || (script && hasAttr(script, "data-autocapture"))) {
      const parsed = parseBoolean(capture, true);
      if (parsed !== undefined) out.autocapture = parsed;
    }
    const all = out.autocapture;
    const captureOptions: AutocaptureOptions = typeof all === "boolean"
      ? { outboundLinks: all, downloads: all, taggedElements: all, formSubmissions: all }
      : { ...all };
    let captureParts = false;
    for (const [attribute, key] of [
      ["data-autocapture-outbound-links", "outboundLinks"],
      ["data-autocapture-downloads", "downloads"],
      ["data-autocapture-tagged-elements", "taggedElements"],
      ["data-autocapture-form-submissions", "formSubmissions"],
    ] as const) {
      const raw = scriptAttr(script, attribute);
      if (raw !== null || (script && hasAttr(script, attribute))) {
        const parsed = parseBoolean(raw, true);
        if (parsed !== undefined) {
          captureOptions[key] = parsed;
          captureParts = true;
        }
      }
    }
    if (captureParts) out.autocapture = captureOptions;
  }
  return out;
}

function hasAttr(script: TrackerScript, name: string): boolean {
  const value = scriptAttr(script, name);
  return value !== null;
}

function normalizedOptionsFromQueueEntry(raw: unknown): TrackerConfigInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const out: TrackerConfigInput = {};
  if (typeof o.key === "string") out.key = o.key;
  if (typeof o.endpoint === "string") out.endpoint = o.endpoint;
  if (o.props !== undefined) out.props = o.props as PageviewProps;
  if (o.exclude !== undefined) out.exclude = o.exclude as string | string[];
  if (typeof o.hash === "boolean") out.hash = o.hash;
  if (typeof o.manual === "boolean") out.manual = o.manual;
  if (typeof o.disabled === "boolean") out.disabled = o.disabled;
  if (typeof o.requireConsent === "boolean") out.requireConsent = o.requireConsent;
  if (o.origins !== undefined) out.origins = normalizeOriginList(o.origins);
  if (typeof o.beforeSend === "function") out.beforeSend = o.beforeSend as BeforeSend;
  if (typeof o.debug === "boolean") out.debug = o.debug;
  if (typeof o.maxEventsPerMinute === "number") out.maxEventsPerMinute = o.maxEventsPerMinute;
  if (typeof o.engagement === "boolean" || (o.engagement && typeof o.engagement === "object")) {
    out.engagement = o.engagement as boolean | EngagementOptions;
  }
  if (TRACKER_INTERACTIONS && (typeof o.autocapture === "boolean" || (o.autocapture && typeof o.autocapture === "object"))) {
    out.autocapture = o.autocapture as boolean | AutocaptureOptions;
  }
  return out;
}

function createTrackerFromConfig(config: NormalizedConfig, env: TrackerEnvironment, win: TrackerWindow | undefined): Tracker {
  const globals = globalThis as unknown as {
    document?: TrackerDocument;
    location?: TrackerLocation;
    history?: TrackerHistory;
    navigator?: TrackerNavigator;
    innerWidth?: number;
  };
  const doc = env.window?.document ?? win?.document ?? globals.document;
  const loc = env.window?.location ?? win?.location ?? globals.location;
  const history = env.window?.history ?? win?.history ?? globals.history;
  const nav = env.window?.navigator ?? win?.navigator ?? globals.navigator;
  const viewportWidthInput = env.window?.innerWidth ?? win?.innerWidth ?? globals.innerWidth;
  const consoleImpl = win?.console ?? (typeof console === "undefined" ? undefined : console);
  const keyValid = INGEST_KEY_RE.test(config.key);
  const endpointValid = /^https?:\/\/[^/]/.test(config.endpoint);
  let enabled = !config.disabled && keyValid && endpointValid;
  let started = false;
  let attached = false;
  let beforeSend = config.beforeSend;
  let props = { ...config.props };
  // `lastPath` deduplicates sends across automatic and manual page views, including virtual
  // paths. `lastLocationPath` tracks the address-bar path observed by automatic triggers, so a
  // manual virtual view does not make the unchanged location look like a new page.
  let lastPath: string | null = null;
  let lastLocationPath: string | null = null;
  let sentAny = false;
  const sentAt: number[] = [];
  // Experiment assignments: variant, UTC day of the last exposure sent, and when last used.
  type Assignment = { v: string; d: number; t: number };
  let assignments: Record<string, Assignment> | null = null;
  const storage = (): { getItem(k: string): string | null; setItem(k: string, v: string): void } | null => {
    try {
      return (win?.localStorage as never) ?? null;
    } catch {
      return null;
    }
  };
  const loadAssignments = (): Record<string, Assignment> => {
    if (assignments) return assignments;
    assignments = {};
    try {
      const raw = JSON.parse(storage()?.getItem(EXPERIMENT_STORAGE_KEY) ?? "{}") as Record<string, Assignment>;
      const cutoff = Date.now() - ASSIGNMENT_TTL_MS;
      for (const [key, a] of Object.entries(raw ?? {})) {
        if (EXPERIMENT_KEY_RE.test(key) && a && typeof a.v === "string" && EXPERIMENT_KEY_RE.test(a.v) && a.t > cutoff) {
          assignments[key] = { v: a.v, d: Number(a.d) || 0, t: a.t };
        }
      }
    } catch {
      // unreadable storage starts empty
    }
    return assignments;
  };
  // Storage is only touched once this page has called experiment(); plain page views never read it.
  const activeExp = (): Record<string, string> | null => {
    if (!assignments) return null;
    const list = Object.entries(assignments)
      .sort((a, b) => b[1].t - a[1].t)
      .slice(0, MAX_EXPERIMENTS_PER_EVENT);
    return list.length ? Object.fromEntries(list.map(([key, a]) => [key, a.v])) : null;
  };

  const print = (level: "debug" | "warn", parts: unknown[]) => {
    try {
      consoleImpl?.[level]("[opencounter]", ...parts);
    } catch {
      // logging must never break the page
    }
  };
  const log = (...parts: unknown[]) => {
    if (config.debug) print("debug", parts);
  };
  const warn = (...parts: unknown[]) => {
    if (config.debug) print("warn", parts);
  };
  /** Reports lost events, with or without debug. */
  const reportSend = (...parts: unknown[]) => print("warn", parts);
  if (!keyValid) {
    warn("not starting: expected a bucket ingest key");
    enabled = false;
  } else if (!endpointValid) {
    warn("not starting: endpoint must be an http(s) URL");
    enabled = false;
  }

  const isVisible = (): boolean => {
    if (doc?.prerendering === true) return false;
    return doc?.visibilityState !== "hidden";
  };

  const send = (payload: Record<string, unknown>, endpointPath = "/v1/events", beacon = false): boolean => {
    if (!enabled) return false;
    if (endpointPath === "/v1/events" && payload.exp === undefined) {
      const exp = activeExp();
      if (exp) payload = { ...payload, exp };
    }
    const body = JSON.stringify(payload);
    // Keep every request bounded; the server caps batches at 256 KB, props keep this far smaller.
    if (body.length > 32 * 1024) {
      log("dropping oversized payload");
      return false;
    }
    const now = Date.now();
    while (sentAt.length && now - sentAt[0]! >= RATE_WINDOW_MS) sentAt.shift();
    if (sentAt.length >= config.maxEventsPerMinute) {
      log("rate limit reached; dropping payload");
      return false;
    }
    sentAt.push(now);
    const url = `${config.endpoint}${endpointPath}`;
    log("send", payload);
    try {
      if (beacon && typeof nav?.sendBeacon === "function") {
        const beaconUrl = `${url}?key=${encodeURIComponent(config.key)}`;
        if (nav.sendBeacon(beaconUrl, body)) return true;
      }
    } catch {
      // Fall back to keepalive fetch below.
    }
    const fetchFn = env.fetch ?? win?.fetch ?? (globalThis as unknown as { fetch?: typeof fetch }).fetch;
    try {
      if (typeof fetchFn === "function") {
        // Browser fetch options (Workers' RequestInit type omits some browser-only members).
        const init = {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${config.key}` },
          body,
          credentials: "omit",
          cache: "no-store",
          keepalive: true,
          redirect: "error",
          mode: "cors",
          referrerPolicy: "no-referrer",
        } as unknown as RequestInit;
        // Promise.resolve also covers fetch replacements that return a thenable or nothing.
        Promise.resolve(fetchFn(url, init) as Promise<{ ok: boolean; status: number; headers?: { get(name: string): string | null } } | undefined>).then(
          (res) => {
            if (res?.ok === false) reportSend("send refused", res.status, res.headers?.get("retry-after"));
          },
          (err) => reportSend("send failed", err),
        );
        return true;
      }
    } catch (err) {
      reportSend("send failed", err);
    }
    return false;
  };

  interface ActiveEngagement {
    token: string;
    /** Canonical report path, after route templates. */
    path: string;
    /** Untemplated page path used for navigation/deduplication. */
    sourcePath: string;
    visibleMs: number;
    visibleSince: number | null;
    maxDepth: number;
    seq: number;
    periodicSent: number;
    expiresAt: number;
    timer: ReturnType<typeof setTimeout> | null;
    expiryTimer: ReturnType<typeof setTimeout> | null;
  }

  let engagement: ActiveEngagement | null = null;
  const monotonicNow = () => {
    const performanceNow = env.window?.performance ?? win?.performance ?? (globalThis as unknown as { performance?: { now(): number } }).performance;
    try {
      const value = performanceNow?.now();
      return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  };

  const scrollDepth = (): number => {
    const el = doc?.documentElement ?? null;
    const body = doc?.body ?? null;
    const viewport = win?.innerHeight ?? el?.clientHeight ?? body?.clientHeight ?? 0;
    const height = Math.max(
      el?.scrollHeight ?? 0,
      body?.scrollHeight ?? 0,
      el?.offsetHeight ?? 0,
      body?.offsetHeight ?? 0,
      el?.clientHeight ?? 0,
      body?.clientHeight ?? 0,
    );
    if (!Number.isFinite(height) || height <= 0 || height <= viewport) return 100;
    const top = win?.scrollY ?? win?.pageYOffset ?? el?.scrollTop ?? body?.scrollTop ?? 0;
    const depth = ((top + viewport) / height) * 100;
    return Math.max(0, Math.min(100, Math.round(depth * 10) / 10));
  };

  const clearEngagementTimer = (state: ActiveEngagement) => {
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = null;
  };

  const clearEngagementExpiry = (state: ActiveEngagement) => {
    if (state.expiryTimer !== null) clearTimeout(state.expiryTimer);
    state.expiryTimer = null;
  };

  const syncEngagementVisible = (state: ActiveEngagement) => {
    if (state.visibleSince === null) return;
    const now = monotonicNow();
    state.visibleMs += Math.max(0, now - state.visibleSince);
    state.visibleSince = now;
  };

  const sendEngagement = (state: ActiveEngagement, final: boolean): void => {
    syncEngagementVisible(state);
    state.maxDepth = Math.max(state.maxDepth, scrollDepth());
    state.seq += 1;
    send(
      {
        token: state.token,
        path: state.path,
        seq: state.seq,
        visibleMs: Math.min(ENGAGEMENT_TOKEN_TTL_MS, Math.round(state.visibleMs)),
        maxDepth: state.maxDepth,
        final,
      },
      "/v1/engagement",
      final,
    );
  };

  const scheduleEngagement = (state: ActiveEngagement) => {
    clearEngagementTimer(state);
    if (engagement !== state || !isVisible() || state.periodicSent >= MAX_ENGAGEMENT_PERIODIC_UPDATES) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (engagement !== state || !isVisible()) return;
      state.periodicSent += 1;
      sendEngagement(state, false);
      scheduleEngagement(state);
    }, config.engagement.intervalMs);
  };

  const pauseEngagement = () => {
    if (!engagement) return;
    syncEngagementVisible(engagement);
    engagement.visibleSince = null;
    clearEngagementTimer(engagement);
  };

  const resumeEngagement = () => {
    if (!engagement || engagement.visibleSince !== null) return;
    engagement.visibleSince = monotonicNow();
    scheduleEngagement(engagement);
  };

  const finishEngagement = () => {
    const state = engagement;
    if (!state) return;
    engagement = null;
    clearEngagementTimer(state);
    clearEngagementExpiry(state);
    // A final cumulative update is the measurement end. It is best-effort: offline or fatal
    // navigation loss leaves earlier periodic updates, explicitly partial on the server.
    sendEngagement(state, true);
    detachMeasurement();
    if (!attached) detachVisibility();
  };

  const cancelEngagement = () => {
    if (!engagement) return;
    clearEngagementTimer(engagement);
    clearEngagementExpiry(engagement);
    engagement = null;
    detachMeasurement();
    if (!attached) detachVisibility();
  };

  const randomToken = (): string => {
    const cryptoImpl =
      (win as unknown as { crypto?: { getRandomValues?: (values: Uint8Array) => Uint8Array } } | undefined)?.crypto ??
      (globalThis as unknown as { crypto?: { getRandomValues?: (values: Uint8Array) => Uint8Array } }).crypto;
    try {
      if (typeof cryptoImpl?.getRandomValues === "function") {
        const bytes = new Uint8Array(16);
        cryptoImpl.getRandomValues(bytes);
        return `pv_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
      }
    } catch {
      // Randomness below is ephemeral correlation only, not a security credential.
    }
    return `pv_${Array.from({ length: 4 }, () => Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0")).join("")}`;
  };

  const beginEngagement = (page: PageviewInfo, sourcePath: string, token: string) => {
    finishEngagement();
    const state: ActiveEngagement = {
      token,
      path: page.route,
      sourcePath,
      visibleMs: 0,
      visibleSince: isVisible() ? monotonicNow() : null,
      maxDepth: scrollDepth(),
      seq: 0,
      periodicSent: 0,
      expiresAt: Date.now() + ENGAGEMENT_TOKEN_TTL_MS,
      timer: null,
      expiryTimer: null,
    };
    engagement = state;
    state.expiryTimer = setTimeout(() => {
      if (engagement !== state) return;
      state.expiryTimer = null;
      // The token reaches its short lifetime even when the route itself is still open.
      finishEngagement();
    }, Math.max(0, state.expiresAt - Date.now()));
    attachVisibility();
    attachMeasurement();
    if (state.visibleSince !== null) scheduleEngagement(state);
  };

  const contextFromLocation = ():
    | { path: string; url: string | null; route: string; host: string | null }
    | null => {
    const snap = locationSnapshot(loc);
    if (!snap) return null;
    let path = snap.pathname || "/";
    let hashQuery = "";
    if (config.hash && snap.hash) {
      const parsed = hashRoute(snap.hash);
      if (parsed) {
        path = parsed.path;
        hashQuery = parsed.query;
      }
    }
    path = path || "/";
    let url: string | null = null;
    if (snap.origin && /^https?:$/.test(snap.protocol) && !/[\s\u0000-\u001f\u007f?#]/.test(path) && path.length <= MAX_PATH) {
      const qs = queryString(allowedUtmPairs(snap.search, hashQuery));
      const candidate = `${snap.origin}${path}${qs}`;
      if (candidate.length <= MAX_URL) url = candidate;
    }
    return { path, url, route: path, host: snap.hostname };
  };

  const hashInputUrl = (raw: string): { path: string; url: string; host: string | null } | null => {
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      const path = parsed.pathname || "/";
      if (/[\s?#\\\u0000-\u001f\u007f]/.test(path) || path.length > MAX_PATH) return null;
      const qs = queryString(allowedUtmPairs(parsed.search, ""));
      const safeUrl = `${parsed.protocol}//${parsed.host}${path}${qs}`;
      if (safeUrl.length > MAX_URL) return null;
      return { path, url: safeUrl, host: parsed.hostname || null };
    } catch {
      return null;
    }
  };

  const makePageview = (options: PageviewInput, fromLocation: boolean): boolean => {
    const ctx = contextFromLocation();
    let path: string;
    let url: string | null;
    let host: string | null;
    if (!fromLocation && typeof options.url === "string" && options.url.trim()) {
      const parsed = hashInputUrl(options.url);
      if (!parsed) {
        log("ignoring invalid page view url");
        return false;
      }
      path = parsed.path;
      url = parsed.url;
      host = parsed.host;
    } else {
      if (!ctx) return false;
      path = ctx.path;
      url = ctx.url;
      host = ctx.host;
      if (!fromLocation && typeof options.path === "string") {
        const custom = validPath(options.path);
        if (custom) {
          path = custom;
          if (ctx.url && host) {
            const snap = locationSnapshot(loc);
            const origin = snap?.origin;
            if (origin) {
              const candidate = `${origin}${path}${snap ? queryString(allowedUtmPairs(snap.search, "")) : ""}`;
              url = candidate.length <= MAX_URL ? candidate : null;
            }
          }
        } else {
          log("ignoring invalid page view path");
        }
      }
    }
    const pageOrigin = locationSnapshot(loc)?.origin ?? browsersOrigin(loc);
    if (!config.origins.length || (pageOrigin && originAllowed(config.origins, pageOrigin))) {
      // allowed by configured site origins
    } else {
      log("origin is not configured for this tracker");
      return false;
    }
    const pathFromLocation = ctx?.path === path;
    // Leaving a measured route ends its measurement even when the destination is excluded or
    // dropped by beforeSend. Manual forced views are new page-view tokens for the same path.
    if ((lastPath !== null && path !== lastPath) || options.force === true) finishEngagement();
    const pathname = locationSnapshot(loc)?.pathname;
    if (config.exclude.some((pattern) => globMatch(pattern, path) || (pathname && globMatch(pattern, pathname)))) {
      lastPath = path;
      if (pathFromLocation) lastLocationPath = path;
      log("excluded path", path);
      return false;
    }
    const dedupePath = fromLocation ? lastLocationPath : lastPath;
    if (pathFromLocation) lastLocationPath = path;
    if (!options.force && path === dedupePath) {
      log("unchanged route", path);
      return false;
    }
    lastPath = path;

    let referrer = !sentAny && doc ? safeReferrer(doc.referrer, host) : null;
    if (!fromLocation && options.url && options.url.trim()) {
      // Manual explicit URL uses the current document referrer only when it is external to that URL.
      if (doc && sentAny === false) referrer = safeReferrer(doc.referrer, host);
    }
    const language = normalizeLanguage(nav?.languages?.[0] ?? nav?.language);
    const viewportWidth = coarseViewportWidth(viewportWidthInput);
    let route = path;
    const routeOption = !fromLocation ? validRoute(options.route) : null;
    if (routeOption) route = routeOption;

    const page: PageviewInfo = {
      path,
      route,
      url,
      referrer,
      language,
      viewportWidth,
      props: sanitizeProps(options.props, props),
    };

    if (beforeSend) {
      try {
        const result = beforeSend({ ...page, props: { ...page.props } });
        if (result === false || result === null) {
          log("dropped by beforeSend", path);
          return false;
        }
        if (typeof result === "string") {
          const template = validRoute(result);
          if (template) page.route = template;
          else return false;
        } else if (result && typeof result === "object") {
          if (result.route !== undefined) {
            const template = validRoute(result.route);
            if (template) page.route = template;
            else if (result.route !== null) return false;
          }
          if (result.props !== undefined) page.props = sanitizeProps(result.props, page.props);
        }
      } catch (err) {
        warn("beforeSend failed", err);
        return false;
      }
    }
    // A path template must also replace identifiers in the transmitted URL. If that makes
    // the encoded path (or URL) too long, keep the route and omit the URL instead of falling
    // back to the original path, which the template may have been hiding identifiers in.
    if (page.url && page.route !== path) {
      const safe = new URL(page.url);
      safe.pathname = page.route;
      const rewritten = safe.href;
      page.url = safe.pathname.length <= MAX_PATH && rewritten.length <= MAX_URL ? rewritten : null;
    }
    if (page.route.length > MAX_ROUTE || !ROUTE_RE.test(page.route)) {
      // A path too long for the web contract stays a page-view identity but is not sent as route.
      page.route = "";
      page.url = null;
    }
    const engagementToken = config.engagement.enabled && doc !== undefined && page.route !== "" && Math.random() < config.engagement.sampleRate ? randomToken() : null;
    const web: PageviewWeb = {};
    if (page.url) web.url = page.url;
    if (page.route) web.route = page.route;
    if (page.referrer) web.referrer = page.referrer;
    if (page.language) web.language = page.language;
    if (page.viewportWidth !== null) web.viewportWidth = page.viewportWidth;
    if (engagementToken !== null) web.engagementToken = engagementToken;
    const payload: Record<string, unknown> = { name: "$pv", web };
    const cleanProps = sanitizeProps(page.props);
    if (Object.keys(cleanProps).length) payload.props = cleanProps;
    if (!send(payload)) return false;
    sentAny = true;
    if (engagementToken !== null) beginEngagement(page, path, engagementToken);
    return true;
  };

  let interactions: {
    attach(): void;
    detach(): void;
    track(name: string, rawProps?: PageviewProps, context?: boolean): boolean;
  } | null = null;
  if (TRACKER_INTERACTIONS) {
    const capture = config.autocapture ?? { outboundLinks: false, downloads: false, taggedElements: false, formSubmissions: false };
    const createInteractions = () => {
      const interactionContext = (): { web: PageviewWeb; path: string } | null => {
        const ctx = contextFromLocation();
        if (!ctx) return null;
        const snap = locationSnapshot(loc);
        const pageOrigin = snap?.origin ?? browsersOrigin(loc);
        if (config.origins.length && (!pageOrigin || !originAllowed(config.origins, pageOrigin))) return null;
        const pathname = snap?.pathname;
        if (config.exclude.some((pattern) => globMatch(pattern, ctx.path) || (pathname && globMatch(pattern, pathname)))) return null;

        const page: PageviewInfo = {
          path: ctx.path,
          route: ctx.path,
          url: ctx.url,
          // A conversion can be the first observable hit in manual mode (or after its page view was
          // rate-limited). Preserve the same sanitized landing-referrer attribution a page view would have.
          referrer: !sentAny && doc ? safeReferrer(doc.referrer, ctx.host) : null,
          language: normalizeLanguage(nav?.languages?.[0] ?? nav?.language),
          viewportWidth: coarseViewportWidth(viewportWidthInput),
          props: { ...props },
        };
        if (beforeSend) {
          try {
            const result = beforeSend({ ...page, props: { ...page.props } });
            if (result === false || result === null) return null;
            if (typeof result === "string") {
              const template = validRoute(result);
              if (!template) return null;
              page.route = template;
            } else if (result && typeof result === "object" && result.route !== undefined) {
              const template = validRoute(result.route);
              if (template) page.route = template;
              else if (result.route !== null) return null;
            }
          } catch (err) {
            warn("beforeSend failed", err);
            return null;
          }
        }
        if (page.url && page.route !== page.path) {
          try {
            const safe = new URL(page.url);
            safe.pathname = page.route;
            const rewritten = safe.href;
            page.url = safe.pathname.length <= MAX_PATH && rewritten.length <= MAX_URL ? rewritten : null;
          } catch {
            page.url = null;
          }
        }
        if (page.route.length > MAX_ROUTE || !ROUTE_RE.test(page.route)) {
          page.route = "";
          page.url = null;
        }
        const web: PageviewWeb = {};
        if (page.url) web.url = page.url;
        if (page.route) web.route = page.route;
        if (page.referrer) web.referrer = page.referrer;
        if (page.language) web.language = page.language;
        if (page.viewportWidth !== null) web.viewportWidth = page.viewportWidth;
        return { web, path: page.route || page.path };
      };

      const sendInteraction = (name: string, rawProps?: PageviewProps, context = true): boolean => {
        if (!enabled || typeof name !== "string" || !EVENT_NAME_RE.test(name)) return false;
        const base = interactionContext();
        if (!base) return false;
        const payload: Record<string, unknown> = { name };
        const cleanProps = sanitizeProps(rawProps);
        if (Object.keys(cleanProps).length) payload.props = cleanProps;
        if (context && Object.keys(base.web).length) payload.web = base.web;
        return send(payload);
      };

      interface ElementLike {
        getAttribute?(name: string): string | null;
        closest?(selector: string): unknown;
      }

      const elementLike = (value: unknown): ElementLike | null => {
        if (!value || typeof value !== "object") return null;
        const element = value as ElementLike;
        return typeof element.getAttribute === "function" || typeof element.closest === "function" ? element : null;
      };

      const closestElement = (value: unknown, selector: string): ElementLike | null => {
        let current = value;
        for (let depth = 0; current && typeof current === "object" && depth < 50; depth++) {
          const element = elementLike(current);
          if (element && typeof element.closest === "function") return elementLike(element.closest(selector));
          const parent = (current as { parentElement?: unknown; parentNode?: unknown }).parentElement ?? (current as { parentNode?: unknown }).parentNode;
          if (!parent || parent === current) return null;
          current = parent;
        }
        return null;
      };

      const attribute = (element: ElementLike | null, name: string): string | null => {
        if (!element || typeof element.getAttribute !== "function") return null;
        const value = element.getAttribute(name);
        return typeof value === "string" ? value : null;
      };

      const addLabel = (out: PageviewProps, element: ElementLike | null): PageviewProps => {
        const label = attribute(element, "data-oc-label");
        if (label) {
          const cleaned = truncateText(cleanText(label), MAX_LABEL);
          if (cleaned) out.label = cleaned;
        }
        return out;
      };

      const destinationProps = (raw: string | null): PageviewProps | null => {
        if (raw === null) return {};
        try {
          const snap = locationSnapshot(loc);
          const base = snap?.origin ? `${snap.origin}${snap.pathname || "/"}` : undefined;
          const parsed = new URL(raw.trim(), base);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
          const path = parsed.pathname || "/";
          if (path.length > MAX_PATH || !ROUTE_RE.test(path)) return null;
          const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
          if (!hostname || hostname.length > 253) return null;
          const port = parsed.port ? `:${parsed.port}` : "";
          return { destination_host: `${hostname}${port}`, destination_path: path };
        } catch {
          return null;
        }
      };

      const resolvedUrl = (raw: string): URL | null => {
        try {
          const snap = locationSnapshot(loc);
          const base = snap?.origin ? `${snap.origin}${snap.pathname || "/"}` : undefined;
          const parsed = new URL(raw.trim(), base);
          return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
        } catch {
          return null;
        }
      };

      const onClick = (event: { target?: unknown }) => {
        if (!enabled || (!capture.outboundLinks && !capture.downloads && !capture.taggedElements)) return;
        try {
          const tagged = closestElement(event.target, "[data-oc-event]");
          if (tagged && capture.taggedElements) {
            // A tagged submit control inside a form is represented by the validated form submission,
            // not by a second click event for the same action. Non-submit controls inside forms still
            // count as the tagged elements they explicitly declare themselves to be.
            const control = closestElement(event.target, "button,input");
            const controlTagValue = (control as { tagName?: unknown; tag?: unknown } | null)?.tagName ?? (control as { tag?: unknown } | null)?.tag;
            const controlTag = typeof controlTagValue === "string" ? controlTagValue.toLowerCase() : "";
            const controlType = (attribute(control, "type") ?? "").toLowerCase();
            const submits =
              controlTag === "button" ? controlType !== "button" && controlType !== "reset" :
              controlTag === "input" ? controlType === "submit" || controlType === "image" : false;
            if (!(capture.formSubmissions && control && submits && closestElement(control, "form"))) {
              const name = attribute(tagged, "data-oc-event");
              if (name && EVENT_NAME_RE.test(name)) sendInteraction(name, addLabel({}, tagged));
            }
            return;
          }
          const anchor = closestElement(event.target, "a[href]");
          const href = attribute(anchor, "href");
          if (!anchor || !href) return;
          const url = resolvedUrl(href);
          if (!url) return;
          const download = attribute(anchor, "download");
          if (capture.downloads && (download !== null || DOWNLOAD_FILE_RE.test(url.pathname))) {
            sendInteraction("file_download", addLabel(destinationProps(href) ?? {}, anchor));
            return;
          }
          if (!capture.outboundLinks) return;
          const snap = locationSnapshot(loc);
          const pageOrigin = snap?.origin ?? browsersOrigin(loc);
          if (!pageOrigin) return;
          try {
            if (new URL(pageOrigin).origin !== url.origin) {
              sendInteraction("outbound_link_click", addLabel(destinationProps(href) ?? {}, anchor));
            }
          } catch {
            // A malformed page origin denies comparison rather than blocking the click.
          }
        } catch {
          // Event delegation must never affect navigation.
        }
      };

      const onSubmit = (event: { target?: unknown; defaultPrevented?: boolean }) => {
        if (!enabled || !capture.formSubmissions || event.defaultPrevented === true) return;
        try {
          const form = closestElement(event.target, "form");
          if (!form) return;
          const validity = form as { checkValidity?: () => boolean };
          if (attribute(form, "novalidate") === null && typeof validity.checkValidity === "function" && !validity.checkValidity()) return;
          const action = attribute(form, "action");
          const props = action !== null ? (destinationProps(action) ?? {}) : {};
          // The browser fires submit only after native constraint validation succeeds. The handler is
          // passive and asynchronous; it never blocks or delays the submission itself.
          sendInteraction("form_submission", addLabel(props, form));
        } catch {
          // ignore
        }
      };

      let interactionsAttached = false;
      const attachInteractions = () => {
        if (interactionsAttached) return;
        interactionsAttached = true;
        try {
          if (capture.outboundLinks || capture.downloads || capture.taggedElements) {
            doc?.addEventListener?.("click", onClick, { passive: true });
          }
          if (capture.formSubmissions) doc?.addEventListener?.("submit", onSubmit, { passive: true });
        } catch {
          // ignore
        }
      };

      const detachInteractions = () => {
        if (!interactionsAttached) return;
        interactionsAttached = false;
        try {
          doc?.removeEventListener?.("click", onClick);
          doc?.removeEventListener?.("submit", onSubmit);
        } catch {
          // ignore
        }
      };


      return { attach: attachInteractions, detach: detachInteractions, track: sendInteraction };
    };
    interactions = createInteractions();
  }

  // Experiments this page asked for whose exposure is not sent yet: before consent, or while the
  // page is prerendered or hidden, so a page nobody saw never counts as a unit.
  const pendingExposures = new Set<string>();
  let exposureListening = false;
  const onExposureVisibility = () => flushExposures();
  const listenForExposures = (on: boolean) => {
    if (on === exposureListening) return;
    exposureListening = on;
    try {
      for (const type of ["visibilitychange", "prerenderingchange"]) {
        if (on) doc?.addEventListener?.(type, onExposureVisibility);
        else doc?.removeEventListener?.(type, onExposureVisibility);
      }
    } catch {
      // ignore
    }
  };
  const flushExposures = () => {
    if (!enabled || !assignments) return;
    if (isVisible() && pendingExposures.size) {
      const day = Math.floor(Date.now() / 86_400_000);
      for (const key of pendingExposures) {
        const a = assignments[key];
        if (a && a.d !== day && send({ name: "$exp", exp: { [key]: a.v } })) a.d = day;
      }
      pendingExposures.clear();
    }
    try {
      storage()?.setItem(EXPERIMENT_STORAGE_KEY, JSON.stringify(assignments));
    } catch {
      // storage may be full or blocked; the variant still holds for this page
    }
    listenForExposures(pendingExposures.size > 0);
  };

  const maybeTrackCurrent = (fromLocation = true) => {
    if (!enabled) return;
    try {
      if (fromLocation) {
        // A hidden SPA navigation still ends the old measurement immediately; the destination's
        // own page view is delayed until it becomes visible, as before.
        const currentPath = contextFromLocation()?.path;
        if (currentPath && engagement && currentPath !== engagement.sourcePath) finishEngagement();
        if (!isVisible()) return;
      }
      makePageview({}, fromLocation);
    } catch (err) {
      warn("page view failed", err);
    }
  };

  // History wrappers and listeners, installed only while collection is enabled.
  interface HistoryWrapper {
    original: TrackerHistory["pushState"];
    wrapper: TrackerHistory["pushState"];
    active: boolean;
  }
  let pushWrapper: HistoryWrapper | null = null;
  let replaceWrapper: HistoryWrapper | null = null;
  const onNavigate = () => {
    if (!enabled) return;
    try {
      maybeTrackCurrent(true);
    } catch {
      // never let analytics break navigation
    }
  };
  const onVisibility = () => {
    if (!enabled) return;
    try {
      if (isVisible()) {
        resumeEngagement();
        if (!config.manual) maybeTrackCurrent(true);
      } else {
        pauseEngagement();
      }
    } catch {
      // ignore
    }
  };
  const onPageShow = (event: { persisted?: boolean } | undefined) => {
    if (!enabled || !event || !event.persisted) return;
    try {
      maybeTrackCurrent(true);
    } catch {
      // ignore
    }
  };
  const onHashChange = () => onNavigate();
  const onPageHide = () => {
    if (!enabled) return;
    try {
      finishEngagement();
    } catch {
      // best-effort measurement must never interrupt unloading
    }
  };
  const onScrollOrResize = () => {
    if (!engagement) return;
    try {
      engagement.maxDepth = Math.max(engagement.maxDepth, scrollDepth());
    } catch {
      // ignore
    }
  };

  let visibilityAttached = false;
  const attachVisibility = () => {
    if (visibilityAttached) return;
    visibilityAttached = true;
    try {
      doc?.addEventListener?.("visibilitychange", onVisibility);
      doc?.addEventListener?.("prerenderingchange", onVisibility);
    } catch {
      // ignore
    }
  };

  const detachVisibility = () => {
    if (!visibilityAttached) return;
    visibilityAttached = false;
    try {
      doc?.removeEventListener?.("visibilitychange", onVisibility);
      doc?.removeEventListener?.("prerenderingchange", onVisibility);
    } catch {
      // ignore
    }
  };

  let measurementAttached = false;
  const attachMeasurement = () => {
    if (measurementAttached) return;
    measurementAttached = true;
    try {
      win?.addEventListener?.("pagehide", onPageHide);
      win?.addEventListener?.("scroll", onScrollOrResize);
      win?.addEventListener?.("resize", onScrollOrResize);
    } catch {
      // ignore
    }
  };

  const detachMeasurement = () => {
    if (!measurementAttached) return;
    measurementAttached = false;
    try {
      win?.removeEventListener?.("pagehide", onPageHide);
      win?.removeEventListener?.("scroll", onScrollOrResize);
      win?.removeEventListener?.("resize", onScrollOrResize);
    } catch {
      // ignore
    }
  };

  const wrapHistory = (
    method: "pushState" | "replaceState",
    current: TrackerHistory["pushState"],
    existing: HistoryWrapper | null,
  ): HistoryWrapper => {
    if (existing && current === existing.wrapper) {
      existing.active = true;
      return existing;
    }
    if (existing) existing.active = false;
    const record: HistoryWrapper = { original: current, wrapper: current, active: false };
    // Keep the original in this closure: another script may wrap our wrapper and leave it
    // in the chain, so it must never depend on shared state that is later cleared.
    const wrapper = function (this: unknown, ...args: any[]) {
      const result = current.apply(history, args);
      if (record.active) onNavigate();
      return result;
    };
    record.wrapper = wrapper;
    history![method] = wrapper;
    record.active = true;
    return record;
  };

  const attach = () => {
    if (attached) return;
    attached = true;
    if (history) {
      try {
        if (typeof history.pushState === "function") {
          pushWrapper = wrapHistory("pushState", history.pushState, pushWrapper);
        }
      } catch {
        // Frozen history is rare; tracking still works for initial views.
      }
      try {
        if (typeof history.replaceState === "function") {
          replaceWrapper = wrapHistory("replaceState", history.replaceState, replaceWrapper);
        }
      } catch {
        // Frozen history is rare; tracking still works for initial views.
      }
    }
    try {
      win?.addEventListener?.("popstate", onNavigate);
      if (config.hash) win?.addEventListener?.("hashchange", onHashChange);
      win?.addEventListener?.("pageshow", onPageShow);
    } catch {
      // ignore
    }
    attachVisibility();
    interactions?.attach();
  };

  const detach = () => {
    if (!attached) {
      interactions?.detach();
      detachMeasurement();
      detachVisibility();
      return;
    }
    attached = false;
    const push = pushWrapper;
    const replace = replaceWrapper;
    // A wrapper that is no longer outermost cannot be removed, so it stays as a pass-through.
    if (push) push.active = false;
    if (replace) replace.active = false;
    if (history) {
      try {
        if (push && history.pushState === push.wrapper) history.pushState = push.original;
      } catch {
        // ignore
      }
      try {
        if (replace && history.replaceState === replace.wrapper) history.replaceState = replace.original;
      } catch {
        // ignore
      }
    }
    try {
      win?.removeEventListener?.("popstate", onNavigate);
      if (config.hash) win?.removeEventListener?.("hashchange", onHashChange);
      win?.removeEventListener?.("pageshow", onPageShow);
    } catch {
      // ignore
    }
    interactions?.detach();
    detachMeasurement();
    detachVisibility();
  };

  const startAuto = () => {
    if (started || config.manual || !enabled) return;
    started = true;
    attach();
    maybeTrackCurrent(true);
  };

  const tracker: Tracker = {
    get key() {
      return config.key;
    },
    get endpoint() {
      return config.endpoint;
    },
    get enabled() {
      return enabled;
    },
    get started() {
      return started;
    },
    pageview(options: PageviewInput = {}) {
      if (!enabled) return;
      try {
        makePageview(options ?? {}, false);
      } catch (err) {
        warn("page view failed", err);
      }
    },
    track(name: string, options: TrackEventOptions = {}) {
      if (!enabled) return;
      try {
        interactions?.track(name, options.props, options.context !== false);
      } catch (err) {
        warn("event failed", err);
      }
    },
    experiment(key: string, variants: readonly ExperimentVariantInput[]): string {
      const list = experimentVariants(key, variants);
      const all = loadAssignments();
      const now = Date.now();
      const kept = all[key];
      const variant = kept && list.some((v) => v.key === kept.v) ? kept.v : pickVariant(list, Math.random());
      const exposed = kept?.v === variant ? kept.d : 0;
      // Before consent nothing is stored or sent; enable() stores the choice and sends the exposure.
      all[key] = { v: variant, d: exposed, t: now };
      pendingExposures.add(key);
      flushExposures();
      return variant;
    },
    enable() {
      if (!keyValid || !endpointValid) return;
      enabled = true;
      flushExposures();
      interactions?.attach();
      if (config.manual) return;
      if (!started) startAuto();
      else if (!attached) {
        attach();
        maybeTrackCurrent(true);
      }
    },
    disable() {
      enabled = false;
      // Withdrawing consent discards the unsent tail instead of sending one more update.
      cancelEngagement();
      detach();
    },
    setProps(next: PageviewProps) {
      props = sanitizeProps(next, props);
    },
    setBeforeSend(next: BeforeSend | null) {
      beforeSend = typeof next === "function" ? next : null;
    },
    destroy() {
      enabled = false;
      cancelEngagement();
      detach();
      pendingExposures.clear();
      listenForExposures(false);
    },
  };
  if (enabled) interactions?.attach();
  return tracker;
}

const instances = new WeakMap<TrackerWindow, Map<string, Tracker>>();

/** Creates a page-view tracker. Starts automatically unless `manual` or `disabled` is set. */
export function createPageviewTracker(options: TrackerOptions, env?: TrackerEnvironment): Tracker {
  const config = normalizeOptions(options);
  const win = globalWindow(env);
  const id = JSON.stringify([config.endpoint, config.key]);
  const registered = win ? instances.get(win) ?? new Map<string, Tracker>() : null;
  const previous = registered?.get(id);
  if (previous) return previous;
  const tracker = createTrackerFromConfig(config, env ?? {}, win);
  if (win && registered) {
    instances.set(win, registered);
    registered.set(id, tracker);
    const destroy = tracker.destroy;
    tracker.destroy = () => {
      if (registered.get(id) === tracker) registered.delete(id);
      destroy();
    };
  }
  if (!config.manual && config.disabled === false) {
    // Force the same start path as a queued enable without exposing internals.
    if (tracker.enabled) tracker.enable();
  }
  return tracker;
}

/** Alias for `createPageviewTracker`. */
export const createTracker = createPageviewTracker;

function findScript(doc: TrackerDocument | undefined): TrackerScript | null {
  if (!doc) return null;
  const current = doc.currentScript ?? null;
  if (current) return current;
  try {
    const withKey = doc.querySelector?.("script[data-key]");
    if (withKey) return withKey;
    const list = doc.querySelectorAll?.("script");
    if (list) {
      for (let i = list.length - 1; i >= 0; i--) {
        const el = list[i];
        if (!el) continue;
        if (scriptAttr(el, "data-key") === null) continue;
        const src = el.src || scriptAttr(el, "src") || "";
        if (!src || src.includes("tracker")) return el;
      }
    }
    const frm = doc.querySelector?.("script[src*='tracker']");
    if (frm) return frm;
    const scripts = doc.scripts ?? doc.getElementsByTagName?.("script");
    if (scripts) {
      for (let i = scripts.length - 1; i >= 0; i--) {
        const el = scripts[i];
        if (el && scriptAttr(el, "data-key") !== null) return el;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function readQueue(win: TrackerWindow | undefined): unknown[][] {
  if (!win) return [];
  const existing = win.opencounter;
  const calls: unknown[][] = [];
  const take = (q: unknown) => {
    if (!q || typeof (q as ArrayLike<unknown>).length !== "number") return;
    for (let i = 0; i < (q as ArrayLike<unknown>).length; i++) {
      const entry = (q as ArrayLike<unknown>)[i];
      if (Array.isArray(entry)) calls.push(entry);
      else if (entry && typeof entry === "object" && typeof (entry as ArrayLike<unknown>).length === "number") {
        calls.push(Array.prototype.slice.call(entry));
      }
    }
  };
  if (typeof existing === "function" || (existing && typeof existing === "object")) {
    take((existing as { q?: unknown }).q);
    if (Array.isArray(existing)) take(existing);
  }
  return calls;
}

/**
 * Initializes the standalone tracker from its `<script data-key=…>` tag and any queued
 * `window.opencounter(...)` calls. Calling it again does nothing, so a duplicated script tag
 * cannot double-count the initial page or attach duplicate listeners.
 */
export function autoInitTracker(env?: TrackerEnvironment): Tracker | null {
  const win = globalWindow(env);
  if (!win) return null;
  if (win[GLOBAL_STATE]) return win[GLOBAL_STATE] as Tracker;
  const globals = globalThis as unknown as { document?: TrackerDocument };
  const doc = env?.window?.document ?? win.document ?? globals.document;
  const script = findScript(doc);
  const queue = readQueue(win);

  const baseHref = win.location?.href || browsersOrigin(win.location) || DEFAULT_ENDPOINT + "/";
  let options: TrackerConfigInput = {
    ...configFromScript(script, baseHref),
  };
  for (const call of queue) {
    if (call[0] === "init") {
      const extra = normalizedOptionsFromQueueEntry(call[1]);
      if (extra) options = { ...options, ...extra };
    }
  }
  // Apply enable/disable calls queued before the script runs before any initial page view.
  let disabled = options.disabled === true || options.requireConsent === true;
  let firstAllowed = disabled ? queue.length : 0;
  for (const [i, call] of queue.entries()) {
    if (call[0] === "enable" && disabled) {
      disabled = false;
      firstAllowed = i + 1;
    } else if (call[0] === "disable") {
      disabled = true;
      firstAllowed = queue.length;
    }
  }
  options = { ...options, disabled, requireConsent: disabled };

  const envWithWindow: TrackerEnvironment = env ? { ...env, window: env.window ?? win } : { window: win };
  const config = normalizeOptions(options);
  const tracker = createTrackerFromConfig(config, envWithWindow, win);

  // Replace any pre-init queue function with the controller before running queued calls.
  win.opencounter = tracker;
  win[GLOBAL_STATE] = tracker;

  for (const [i, call] of queue.entries()) {
    const command = call[0];
    try {
      if (command === "pageview" && i >= firstAllowed) tracker.pageview((call[1] as PageviewInput) ?? {});
      else if (TRACKER_INTERACTIONS && command === "track" && i >= firstAllowed) {
        // The load page view is the visit's first hit. Run it before a queued interaction so
        // that conversion joins the visit instead of becoming an orphan.
        if (!config.manual && tracker.enabled && !tracker.started) tracker.enable();
        tracker.track(typeof call[1] === "string" ? call[1] : "", (call[2] as TrackEventOptions) ?? {});
      }
      else if (command === "setProps" || command === "props") tracker.setProps((call[1] as PageviewProps) ?? {});
      else if (command === "setBeforeSend") tracker.setBeforeSend((call[1] as BeforeSend) ?? null);
    } catch {
      // queued calls must not break page startup
    }
  }
  if (!config.manual && tracker.enabled && !tracker.started) tracker.enable();
  return tracker;
}
