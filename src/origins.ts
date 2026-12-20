/** Site origins allowed to use a browser key, e.g. `https://example.com` or `https://*.example.com`. */
export const ORIGIN_RE = /^https?:\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/;

export function normalizeOrigin(raw: string): string {
  return raw.trim().toLowerCase().replace(/\/+$/, "");
}

/** A key's allowed origins, normalized and without repeats; null when it takes any, or an `error` for a bad list. */
export function parseOrigins(raw: unknown): { origins: string[] | null } | { error: string } {
  if (raw === undefined || raw === null) return { origins: null };
  if (!Array.isArray(raw) || raw.length > 10) return { error: "origins must be a list of at most 10 origins" };
  const origins = raw.map((o) => (typeof o === "string" ? normalizeOrigin(o) : ""));
  for (const o of origins) {
    if (!ORIGIN_RE.test(o)) return { error: `"${o}" is not an origin like https://example.com or https://*.example.com` };
  }
  return { origins: origins.length ? [...new Set(origins)] : null };
}

function effectivePort(protocol: string, port: string): string {
  if (port) return port;
  return protocol === "https:" ? "443" : "80";
}

function parseOrigin(value: string): { protocol: string; hostname: string; port: string } | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return { protocol: url.protocol, hostname: url.hostname.toLowerCase(), port: effectivePort(url.protocol, url.port) };
  } catch {
    return null;
  }
}

/**
 * Whether a browser request's Origin header may use a key configured with origins. A key with no
 * configured origins allows every origin; a restricted key requires a matching Origin. Wildcard origins match subdomains, not the apex.
 */
export function originAllowed(origins: readonly string[] | null | undefined, origin: string | null | undefined): boolean {
  if (!origins || origins.length === 0) return true;
  const raw = typeof origin === "string" ? origin.trim() : "";
  if (!raw || !ORIGIN_RE.test(raw.toLowerCase())) return false;
  const normalized = normalizeOrigin(raw);
  const afterScheme = normalized.indexOf("://");
  if (afterScheme < 0 || /[\s/?#]/.test(normalized.slice(afterScheme + 3))) return false;
  const page = parseOrigin(normalized);
  if (!page) return false;
  for (const rawPattern of origins) {
    const pattern = normalizeOrigin(rawPattern);
    if (!pattern.includes("*")) {
      const exact = parseOrigin(pattern);
      if (exact && page.protocol === exact.protocol && page.hostname === exact.hostname && page.port === exact.port) return true;
      continue;
    }
    const match = /^(https?):\/\/\*\.([^/:]+)(?::(\d{1,5}))?$/.exec(pattern);
    if (!match) continue;
    const protocol = `${match[1]}:`;
    const base = match[2]!.toLowerCase();
    const port = effectivePort(protocol, match[3] ?? "");
    if (page.protocol !== protocol || page.port !== port) continue;
    if (page.hostname.endsWith(`.${base}`)) return true;
  }
  return false;
}
