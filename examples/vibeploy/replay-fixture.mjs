// Sends a signed Vibeploy fixture to a running adapter. Usage:
//   VIBEPLOY_WEBHOOK_SECRET=… node examples/vibeploy/replay-fixture.mjs http://localhost:8787/ [fixture]
// Pass --twice to replay the same fixture twice and check that OpenCounter deduplicates it.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const twice = args.includes("--twice");
const positional = args.filter((arg) => !arg.startsWith("--"));
const url = positional[0];
const fixturePath = positional[1] ?? new URL("./fixtures/deployment-succeeded.json", import.meta.url);
const secret = process.env.VIBEPLOY_WEBHOOK_SECRET;
if (!url || !secret) {
  console.error("Usage: VIBEPLOY_WEBHOOK_SECRET=… node examples/vibeploy/replay-fixture.mjs <adapter-url> [fixture] [--twice]");
  process.exit(1);
}

const body = readFileSync(fixturePath, "utf8");
const event = JSON.parse(body);

async function send() {
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vibeploy-event": event.event,
      "x-vibeploy-delivery": String(event.deliveryId ?? ""),
      "x-vibeploy-signature-256": signature,
    },
    body,
  });
  console.log(response.status, await response.text());
  if (!response.ok) process.exitCode = 1;
}

await send();
if (twice) await send();
