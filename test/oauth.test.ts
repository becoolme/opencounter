import { describe, expect, it } from "vitest";
import { base64url, oauthSecret, verifyAccessToken } from "../src/oauth";

/** Signs a token body exactly as the authorization server does, for grants written before generations existed. */
async function sealAccess(secret: string, body: object): Promise<string> {
  const payload = base64url(new TextEncoder().encode(JSON.stringify(body)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`oauth-access:${payload}`)));
  let hex = "";
  for (const b of sig) hex += b.toString(16).padStart(2, "0");
  return `oca_${payload}.${hex}`;
}

describe("OAuth grants", () => {
  it("rejects specific-resource tokens written before generations existed", async () => {
    const secret = await oauthSecret("admin-token");
    const now = Date.now();
    const e = now + 60_000;
    const verify = (body: object) => sealAccess(secret, body).then((token) => verifyAccessToken(secret, token, now));

    await expect(verify({ kind: "bucket", name: "shop", g: 1, c: "client", e })).resolves.toMatchObject({ kind: "bucket", name: "shop", g: 1 });
    await expect(verify({ kind: "all", name: "*", c: "client", e })).resolves.toMatchObject({ kind: "all" });
    await expect(verify({ kind: "bucket", name: "shop", c: "client", e })).resolves.toBeNull();
    await expect(verify({ kind: "project", name: "shop", c: "client", e })).resolves.toBeNull();
    await expect(verify({ kind: "multi", name: "*", pj: ["shop"], bk: ["web"], c: "client", e })).resolves.toBeNull();
    await expect(verify({ kind: "multi", name: "*", pj: [], bk: [], c: "client", e })).resolves.toBeNull();
  });
});
