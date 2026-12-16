/**
 * Keys carry their bucket so the worker can route a request without a lookup; the bucket's
 * Durable Object keeps only hashes and compares against them.
 *
 * - Ingest keys, `oc_<bucket>_<64 hex>`: up to 20 per bucket, each named and revocable, write only.
 * - API keys, `ocr_<bucket>_<64 hex>`: any number per bucket, read only (charts and counts).
 * - Project keys, `ocp_<project>_<64 hex>`: like API keys, for every bucket of a project.
 * - All-scope keys, `ocg_<64 hex>`: every bucket and project, today's and later ones. Kept in the registry.
 *
 * API, project and all-scope keys each read only, or also manage; the access is stored with the hash.
 * (`oca_` is taken by OAuth access tokens.)
 */
const INGEST_RE = /^oc_([a-z0-9][a-z0-9-]{0,62})_([0-9a-f]{64})$/;
const API_RE = /^ocr_([a-z0-9][a-z0-9-]{0,62})_([0-9a-f]{64})$/;
const PROJECT_RE = /^ocp_([a-z0-9][a-z0-9-]{0,62})_([0-9a-f]{64})$/;
const ALL_RE = /^ocg_[0-9a-f]{64}$/;

export function generateIngestKey(bucket: string): string {
  return `oc_${bucket}_${randomHex(32)}`;
}

export function parseIngestKey(key: string): { bucket: string } | null {
  const match = INGEST_RE.exec(key);
  return match ? { bucket: match[1]! } : null;
}

export function generateApiKey(bucket: string): string {
  return `ocr_${bucket}_${randomHex(32)}`;
}

export function parseApiKey(key: string): { bucket: string } | null {
  const match = API_RE.exec(key);
  return match ? { bucket: match[1]! } : null;
}

export function generateProjectKey(project: string): string {
  return `ocp_${project}_${randomHex(32)}`;
}

export function parseProjectKey(key: string): { project: string } | null {
  const match = PROJECT_RE.exec(key);
  return match ? { project: match[1]! } : null;
}

export function generateAllKey(): string {
  return `ocg_${randomHex(32)}`;
}

export function isAllKey(key: string): boolean {
  return ALL_RE.test(key);
}

/** The start of a key, kept to tell keys apart: everything up to the secret, then 6 of its characters. */
export function keyPrefix(key: string): string {
  return key.slice(0, key.lastIndexOf("_") + 7);
}

export function randomHex(bytes: number): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

/** Compares two strings in time that does not depend on where they differ. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}
