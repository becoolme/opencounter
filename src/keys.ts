/**
 * Ingest keys look like `oc_<bucket>_<64 hex chars>`. The bucket is part of the key so the
 * worker can route an event without a lookup; the bucket's Durable Object keeps only a hash
 * of the current key and compares against it.
 */
const KEY_RE = /^oc_([a-z0-9][a-z0-9-]{0,62})_([0-9a-f]{64})$/;

export function generateIngestKey(bucket: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `oc_${bucket}_${toHex(bytes)}`;
}

export function parseIngestKey(key: string): { bucket: string } | null {
  const match = KEY_RE.exec(key);
  return match ? { bucket: match[1]! } : null;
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
