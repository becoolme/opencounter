/**
 * Web analytics attributes carried by the built-in `$pv` event or an ordinary interaction event.
 * Everything here is derived before storage: raw URLs, referrers, IP addresses and user agents are
 * never returned or stored. The output is small, flat and bounded so reports can group by it directly.
 */

export const WEB_LIMITS = {
  maxUrlLength: 2048,
  maxHostLength: 253,
  maxPathLength: 300,
  maxRouteLength: 300,
  maxUtmLength: 100,
  maxLanguageHeaderLength: 200,
  maxLanguageLength: 35,
  maxUserAgentLength: 1024,
  maxRegionLength: 64,
  maxCityLength: 100,
  maxViewportWidth: 100_000,
} as const;

export type ViewportBucket = "sm" | "md" | "lg" | "xl";
export type DeviceClass = "desktop" | "mobile" | "tablet" | "bot";

/** Normalized web dimensions stored with a `$pv` event, separate from its user `props`. */
export interface WebContext {
  /** Lowercase hostname, without userinfo or port. */
  host: string | null;
  /** Case-sensitive pathname, without query or fragment. */
  path: string | null;
  /** Configured canonical route when given, otherwise the pathname. */
  route: string | null;
  /** Normalized host of an external referrer; null for internal navigation or no referrer. */
  referrerHost: string | null;
  /** Attribution source: campaign source, external referrer host, `direct` or `Unknown`. */
  source: string;
  /** Attribution channel: campaign medium, `referral`, `direct` or `Unknown`. */
  channel: string;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
  language: string | null;
  viewport: ViewportBucket | null;
  browser: string | null;
  os: string | null;
  device: DeviceClass | null;
  /** True for crawler/automation user agents; null when no user agent was available. */
  bot: boolean | null;
  /** ISO 3166-1 alpha-2 country code from trusted edge context or a server-supplied visitor. */
  country: string | null;
  region: string | null;
  /** City name; absent on events stored before it was recorded, like the two versions below. */
  city?: string | null;
  /** Browser family with its major version, such as `Chrome 126`; the bare family when the version is unknown. */
  browserVersion?: string | null;
  /** Operating system with its version, such as `iOS 17.5`; the bare family when browsers hide the version. */
  osVersion?: string | null;
  /**
   * Random ephemeral correlation token for opt-in engagement measurement. It is present only
   * when the browser tracker samples this view, never identifies a visitor, and is omitted for
   * page views written before engagement measurement existed.
   */
  engagementToken?: string | null;
}

/** Request context used while normalizing a `$pv`. Browser request headers are trusted edge context. */
export interface WebNormalizeOptions {
  /** True when the request carries an Origin and its own address can stand in for a visitor. */
  browser?: boolean;
  /** Request user agent for a browser request; never taken from a server request. */
  userAgent?: string | null;
  /** Edge country for a browser request. */
  country?: string | null;
  /** Edge region for a browser request. */
  region?: string | null;
  /** Edge city for a browser request. */
  city?: string | null;
}

const WEB_KEYS = new Set(["url", "referrer", "language", "viewportWidth", "route", "userAgent", "country", "region", "city", "engagementToken"]);

/** Ephemeral page-view tokens are URL-safe random strings, never visitor or session identifiers. */
export const ENGAGEMENT_TOKEN_RE = /^[A-Za-z0-9_-]{16,100}$/;

const UTM_FIELDS = [
  ["utm_source", "utmSource"],
  ["utm_medium", "utmMedium"],
  ["utm_campaign", "utmCampaign"],
  ["utm_content", "utmContent"],
  ["utm_term", "utmTerm"],
] as const;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cleanText(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

interface ParsedUrl {
  host: string;
  path: string;
  params: URLSearchParams;
}

function parseHttpUrl(raw: string): ParsedUrl | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.length > WEB_LIMITS.maxHostLength) return null;
  const path = url.pathname || "/";
  return { host, path, params: url.searchParams };
}

export function parseCountryCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code) || code === "XX" || code === "T1") return null;
  return code;
}

function cleanPlace(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  const place = cleanText(raw);
  if (!place || place.length > max || /[\u0000-\u001f\u007f<>]/.test(place)) return null;
  return place;
}

export function cleanRegion(raw: unknown): string | null {
  return cleanPlace(raw, WEB_LIMITS.maxRegionLength);
}

export function cleanCity(raw: unknown): string | null {
  return cleanPlace(raw, WEB_LIMITS.maxCityLength);
}

function normalizeLanguage(raw: string): { value: string | null } | { error: string } {
  const first = raw.split(",")[0]!.split(";")[0]!.trim().replace(/_/g, "-");
  if (!first || first === "*") return { value: null };
  if (first.length > WEB_LIMITS.maxLanguageLength || !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test(first)) {
    return { error: "web.language must be a language tag such as en-CA" };
  }
  return {
    value: first
      .split("-")
      .map((part, i) => (i === 0 ? part.toLowerCase() : /^[A-Za-z]{2}$/.test(part) ? part.toUpperCase() : part.toLowerCase()))
      .join("-"),
  };
}

export function viewportBucket(width: number): ViewportBucket {
  if (width < 640) return "sm";
  if (width < 1024) return "md";
  if (width < 1440) return "lg";
  return "xl";
}

const BOT_RE =
  /(?:googlebot|bingbot|yandexbot|duckduckbot|baiduspider|applebot|facebookexternalhit|twitterbot|linkedinbot|slackbot|discordbot|telegrambot|whatsapp|pinterestbot|redditbot|ahrefsbot|semrushbot|mj12bot|dotbot|petalbot|bytespider|gptbot|ccbot|\bbot\b)[/;\s)]?|crawler|spider|crawling|slurp|bingpreview|embedly|headless|phantomjs|lighthouse|curl\/|wget\/|python-requests|httpclient|go-http-client|okhttp|node-fetch|axios\//i;

/** True when a user agent belongs to a crawler, preview fetcher, headless browser or HTTP library. */
export function isBotUserAgent(raw: string | null | undefined): boolean {
  const ua = typeof raw === "string" ? raw.slice(0, WEB_LIMITS.maxUserAgentLength).trim() : "";
  return ua !== "" && BOT_RE.test(ua);
}

interface UaInfo {
  browser: string | null;
  os: string | null;
  browserVersion: string | null;
  osVersion: string | null;
  device: DeviceClass | null;
  bot: boolean | null;
}

const BROWSER_VERSION: Record<string, RegExp> = {
  Edge: /Edg(?:e|A|iOS)?\/(\d{1,4})/i,
  Opera: /OPR\/(\d{1,4})/i,
  Firefox: /(?:Firefox|FxiOS)\/(\d{1,4})/i,
  Chrome: /(?:Chrome|CriOS|Chromium)\/(\d{1,4})/i,
  Safari: /Version\/(\d{1,4})/i,
  IE: /(?:MSIE |Trident\/.*rv:)(\d{1,4})/i,
};

/** Windows 11 reports the same NT version as Windows 10, so the two cannot be told apart. */
const WINDOWS_VERSIONS: Record<string, string> = {
  "5.1": "XP", "5.2": "XP", "6.0": "Vista", "6.1": "7", "6.2": "8", "6.3": "8.1", "10.0": "10/11",
};

/**
 * The operating system version a user agent states, or null when it states none or a placeholder:
 * browsers freeze macOS at 10.15.7 (10.15 in Firefox), and Chrome on Android sends "Android 10; K"
 * on every device.
 */
function parseOsVersion(ua: string, os: string, browser: string | null): string | null {
  if (os === "Windows") return WINDOWS_VERSIONS[/Windows NT (\d+\.\d+)/i.exec(ua)?.[1] ?? ""] ?? null;
  if (os === "iOS") {
    // Safari 26 and later freeze the system version at 18.x; there, Safari's own version is the system's.
    const safari = browser === "Safari" ? /Version\/(\d{1,3})(?:\.(\d{1,3}))?/i.exec(ua) : null;
    const m = safari && Number(safari[1]) >= 26 ? safari : /OS (\d{1,3})(?:_(\d{1,3}))?/i.exec(ua);
    return m ? `${m[1]}.${m[2] ?? "0"}` : null;
  }
  if (os === "Android") {
    if (/Android 10; K\)/i.test(ua)) return null;
    return /Android (\d{1,3})/i.exec(ua)?.[1] ?? null;
  }
  if (os === "macOS") {
    const m = /Mac OS X (\d{1,3})[._](\d{1,3})/i.exec(ua);
    if (!m || (m[1] === "10" && Number(m[2]) >= 15)) return null;
    return m[1] === "10" ? `10.${m[2]}` : m[1]!;
  }
  return null;
}

function parseUserAgent(raw: string | null | undefined): UaInfo {
  const ua = typeof raw === "string" ? raw.slice(0, WEB_LIMITS.maxUserAgentLength).trim() : "";
  if (!ua) return { browser: null, os: null, browserVersion: null, osVersion: null, device: null, bot: null };
  const isBot = BOT_RE.test(ua);
  if (isBot) return { browser: null, os: null, browserVersion: null, osVersion: null, device: "bot", bot: true };

  let os: string | null = null;
  if (/Windows NT/i.test(ua)) os = "Windows";
  else if (/iPhone|iPad|iPod/i.test(ua)) os = "iOS";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/CrOS/i.test(ua)) os = "ChromeOS";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/Linux/i.test(ua)) os = "Linux";

  let browser: string | null = null;
  if (/Edg(?:e|A|iOS)?\//i.test(ua)) browser = "Edge";
  else if (/OPR\/|Opera\//i.test(ua)) browser = "Opera";
  else if (/Firefox\/|FxiOS\//i.test(ua)) browser = "Firefox";
  else if (/Chrome\/|CriOS\/|Chromium\//i.test(ua)) browser = "Chrome";
  else if (/Version\/[\d.]+.*Safari\/|Safari\//i.test(ua)) browser = "Safari";
  else if (/MSIE |Trident\//i.test(ua)) browser = "IE";

  let device: DeviceClass | null = null;
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) device = "tablet";
  else if (/Mobi|iPhone|iPod|Windows Phone/i.test(ua)) device = "mobile";
  else if (browser !== null || os !== null) device = "desktop";

  // The family is part of the value, so a version reads on its own in a breakdown or a filter.
  const withVersion = (family: string, version: string | null) => (version === null ? family : `${family} ${version}`);
  return {
    browser,
    os,
    browserVersion: browser === null ? null : withVersion(browser, BROWSER_VERSION[browser]?.exec(ua)?.[1] ?? null),
    osVersion: os === null ? null : withVersion(os, parseOsVersion(ua, os, browser)),
    device,
    bot: false,
  };
}

function readString(input: Record<string, unknown>, key: string, max: number): { value: string | null } | { error: string } {
  const v = input[key];
  if (v === undefined || v === null) return { value: null };
  if (typeof v !== "string") return { error: `web.${key} must be a string` };
  if (v.length > max) return { error: `web.${key} is longer than ${max} characters` };
  return { value: v };
}

/**
 * Validates a `$pv` web context and returns only normalized, bounded dimensions, or an error
 * message that never repeats the submitted value. Malformed URLs are treated as unavailable.
 */
export function normalizeWeb(raw: unknown, options: WebNormalizeOptions = {}): WebContext | string {
  let input: Record<string, unknown> = {};
  if (raw !== undefined && raw !== null) {
    if (!isObject(raw)) return "web must be an object";
    for (const key of Object.keys(raw)) {
      if (!WEB_KEYS.has(key)) return "web has an unknown field";
    }
    input = raw;
  }

  const urlRaw = readString(input, "url", WEB_LIMITS.maxUrlLength);
  if ("error" in urlRaw) return urlRaw.error;
  const referrerRaw = readString(input, "referrer", WEB_LIMITS.maxUrlLength);
  if ("error" in referrerRaw) return referrerRaw.error;
  const languageRaw = readString(input, "language", WEB_LIMITS.maxLanguageHeaderLength);
  if ("error" in languageRaw) return languageRaw.error;
  const routeRaw = readString(input, "route", WEB_LIMITS.maxRouteLength);
  if ("error" in routeRaw) return routeRaw.error;
  const userAgentRaw = readString(input, "userAgent", WEB_LIMITS.maxUserAgentLength);
  if ("error" in userAgentRaw) return userAgentRaw.error;
  const countryRaw = readString(input, "country", 16);
  if ("error" in countryRaw) return countryRaw.error;
  const regionRaw = readString(input, "region", WEB_LIMITS.maxRegionLength);
  if ("error" in regionRaw) return regionRaw.error;
  const cityRaw = readString(input, "city", WEB_LIMITS.maxCityLength);
  if ("error" in cityRaw) return cityRaw.error;
  const tokenRaw = readString(input, "engagementToken", 100);
  if ("error" in tokenRaw) return tokenRaw.error;
  let engagementToken: string | null = null;
  if (tokenRaw.value !== null) {
    if (!ENGAGEMENT_TOKEN_RE.test(tokenRaw.value)) return "web.engagementToken must be 16-100 letters, digits, _ or -";
    engagementToken = tokenRaw.value;
  }

  let viewport: ViewportBucket | null = null;
  const viewportRaw = input.viewportWidth;
  if (viewportRaw !== undefined && viewportRaw !== null) {
    if (
      typeof viewportRaw !== "number" ||
      !Number.isInteger(viewportRaw) ||
      viewportRaw < 1 ||
      viewportRaw > WEB_LIMITS.maxViewportWidth
    ) {
      return `web.viewportWidth must be an integer from 1 to ${WEB_LIMITS.maxViewportWidth}`;
    }
    viewport = viewportBucket(viewportRaw);
  }

  let route: string | null = null;
  if (routeRaw.value !== null) {
    const candidate = routeRaw.value.trim();
    if (candidate) {
      if (candidate.length > WEB_LIMITS.maxRouteLength || !/^\/[^\s?#\\\u0000-\u001f\u007f]*$/.test(candidate)) {
        return "web.route must be a path starting with / without a query, fragment or whitespace";
      }
      route = candidate;
    }
  }

  let language: string | null = null;
  if (languageRaw.value !== null) {
    const normalized = normalizeLanguage(languageRaw.value);
    if ("error" in normalized) return normalized.error;
    language = normalized.value;
  }

  let country: string | null = null;
  if (countryRaw.value !== null && countryRaw.value.trim()) {
    const code = countryRaw.value.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) return "web.country must be a 2-letter country code";
    country = code === "XX" || code === "T1" ? null : code;
  }

  let region: string | null = null;
  if (regionRaw.value !== null && regionRaw.value.trim()) {
    const cleaned = cleanRegion(regionRaw.value);
    if (cleaned === null) return `web.region must be 1-${WEB_LIMITS.maxRegionLength} printable characters`;
    region = cleaned;
  }

  let city: string | null = null;
  if (cityRaw.value !== null && cityRaw.value.trim()) {
    const cleaned = cleanCity(cityRaw.value);
    if (cleaned === null) return `web.city must be 1-${WEB_LIMITS.maxCityLength} printable characters`;
    city = cleaned;
  }

  let page: ParsedUrl | null = null;
  if (urlRaw.value !== null && urlRaw.value.trim()) {
    page = parseHttpUrl(urlRaw.value.trim());
    if (page && page.path.length > WEB_LIMITS.maxPathLength) {
      return `web.url path is longer than ${WEB_LIMITS.maxPathLength} characters`;
    }
  }

  let referrerHost: string | null = null;
  let referrerUnavailable = false;
  if (referrerRaw.value !== null && referrerRaw.value.trim()) {
    const ref = parseHttpUrl(referrerRaw.value.trim());
    if (ref) referrerHost = ref.host;
    else referrerUnavailable = true;
  }

  const utms: Record<(typeof UTM_FIELDS)[number][1], string | null> = {
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    utmTerm: null,
  };
  if (page) {
    for (const [param, field] of UTM_FIELDS) {
      const rawValue = page.params.get(param);
      if (rawValue === null) continue;
      const value = cleanText(rawValue);
      if (!value) continue;
      if (value.length > WEB_LIMITS.maxUtmLength) {
        return `web url ${param} is longer than ${WEB_LIMITS.maxUtmLength} characters`;
      }
      utms[field] = value;
    }
  }

  // Request/edge UA and geography are only used for browser requests. A server request's own
  // headers belong to the server, so server clients send the original visitor's context instead.
  let uaSource: string | null;
  let finalCountry: string | null;
  let finalRegion: string | null;
  let finalCity: string | null;
  if (options.browser) {
    uaSource = typeof options.userAgent === "string" ? options.userAgent : null;
    finalCountry = parseCountryCode(options.country);
    finalRegion = cleanRegion(options.region);
    finalCity = cleanCity(options.city);
  } else {
    uaSource = userAgentRaw.value;
    finalCountry = country;
    finalRegion = region;
    finalCity = city;
  }
  const ua = parseUserAgent(uaSource);

  const hasUtm = Object.values(utms).some((v) => v !== null);
  let externalReferrer: string | null = null;
  let source = "Unknown";
  let channel = "Unknown";
  if (page) {
    if (hasUtm) {
      // Campaign precedence over referral.
      source = utms.utmSource ?? "Unknown";
      channel = utms.utmMedium ?? "Unknown";
      if (referrerHost !== null && referrerHost !== page.host) externalReferrer = referrerHost;
    } else if (referrerUnavailable) {
      source = "Unknown";
      channel = "Unknown";
    } else if (referrerHost === null || referrerHost === page.host) {
      // No referrer, or internal navigation within the same hostname: direct.
      source = "direct";
      channel = "direct";
    } else {
      externalReferrer = referrerHost;
      source = referrerHost;
      channel = "referral";
    }
  }

  return {
    host: page?.host ?? null,
    path: page?.path ?? null,
    route: route ?? page?.path ?? null,
    referrerHost: externalReferrer,
    source,
    channel,
    ...utms,
    language,
    viewport,
    browser: ua.browser,
    os: ua.os,
    device: ua.device,
    bot: ua.bot,
    country: finalCountry,
    region: finalRegion,
    city: finalCity,
    browserVersion: ua.browserVersion,
    osVersion: ua.osVersion,
    ...(engagementToken !== null ? { engagementToken } : {}),
  };
}
