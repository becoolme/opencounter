// Draws the 1200×630 share image (Open Graph and Twitter cards) and writes src/og.ts.
// The card is laid out in HTML with the site's fonts and captured by headless Chrome, so it
// needs Google Chrome and a network connection for the fonts.
// Run after changing the logo, the pitch or the colors: node scripts/gen-og.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const INK = "#111614";
const GREEN = "#12A36E";
const MARK = "#1FCB8E";

const logo = `<svg width="44" height="44" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#fff" stroke="#E3E6E4"/><g stroke="${INK}" stroke-width="3" stroke-linecap="round"><path d="M5.5 25.5v-4M11.5 25.5v-9M16.5 25.5v-6M21.5 25.5v-12"/></g><path d="M26.5 25.5v-19" stroke="${MARK}" stroke-width="3" stroke-linecap="round"/></svg>`;

// Two weeks of page views and visitors for the card on the right: made-up, rising numbers.
const pv = [210, 236, 228, 262, 251, 290, 312, 298, 336, 351, 342, 384, 402, 431];
const uv = [88, 95, 92, 104, 99, 113, 121, 117, 128, 134, 131, 142, 149, 158];
const W = 388, H = 150, top = Math.max(...pv) * 1.08;
const pts = (a) => a.map((v, i) => `${((i / (a.length - 1)) * W).toFixed(1)},${(H - (v / top) * H).toFixed(1)}`).join(" ");
const chart = `<svg width="${W}" height="${H + 8}" viewBox="-4 -4 ${W + 8} ${H + 8}">
<polygon points="0,${H} ${pts(pv)} ${W},${H}" fill="${GREEN}" opacity=".09"/>
<polyline points="${pts(pv)}" fill="none" stroke="${GREEN}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>
<polyline points="${pts(uv)}" fill="none" stroke="#7C5CE0" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>
<circle cx="${W}" cy="${(H - (pv.at(-1) / top) * H).toFixed(1)}" r="5" fill="${GREEN}" stroke="#fff" stroke-width="2"/>
<circle cx="${W}" cy="${(H - (uv.at(-1) / top) * H).toFixed(1)}" r="5" fill="#7C5CE0" stroke="#fff" stroke-width="2"/></svg>`;

const html = `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600&display=block" rel="stylesheet">
<style>
*{box-sizing:border-box}html,body{margin:0;width:1200px;height:630px;overflow:hidden}
body{background:#FAFAF8;color:${INK};font-family:'IBM Plex Sans',sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased;
  background-image:linear-gradient(#EEF0EF 1px,transparent 1px),linear-gradient(90deg,#EEF0EF 1px,transparent 1px);background-size:40px 40px;background-position:-1px -1px}
.page{position:absolute;inset:0;padding:64px 72px;display:flex;flex-direction:column}
.brand{display:flex;align-items:center;gap:16px;font-size:30px;font-weight:500;letter-spacing:-.01em}
.row{flex:1;display:flex;align-items:center;justify-content:space-between;gap:48px}
h1{margin:0;font-size:62px;line-height:1.08;font-weight:500;letter-spacing:-.025em;max-width:600px}
h1 span{display:block;margin-top:22px;font-size:32px;line-height:1.2;letter-spacing:-.01em;color:${GREEN}}
.card{width:452px;background:#fff;border:1px solid #E3E6E4;border-radius:10px;padding:26px 32px 28px;box-shadow:0 12px 40px rgba(17,22,20,.07)}
.l{font-size:17px;color:#6E7873}
.nums{display:flex;align-items:baseline;gap:30px;margin:6px 0 18px}
.n{font-size:46px;font-weight:500;letter-spacing:-.02em}
.k{display:inline-flex;align-items:center;gap:8px;font:500 16px 'IBM Plex Mono',monospace;color:#6E7873;margin-left:10px}
.k i{display:inline-block;width:14px;height:3px;border-radius:2px}
.foot{display:flex;justify-content:space-between;font:400 21px 'IBM Plex Mono',monospace;color:#6E7873}
.foot b{font-weight:500;color:${INK}}
</style></head><body><div class="page">
<div class="brand">${logo}OpenCounter</div>
<div class="row">
<h1>Realtime product<br>metrics for your<br>AI agent.<span>Iterate on usage, not guesses.</span></h1>
<div class="card">
<div class="l">Page views · Visitors, last 14 days</div>
<div class="nums"><span class="n">4,333<span class="k"><i style="background:${GREEN}"></i>PV</span></span><span class="n">1,771<span class="k"><i style="background:#7C5CE0"></i>UV</span></span></div>
${chart}
</div>
</div>
<div class="foot"><span>Open source · MIT · Cloudflare Workers · MCP</span><b>opencounter.app</b></div>
</div></body></html>`;

const dir = mkdtempSync(join(tmpdir(), "og-"));
try {
  writeFileSync(join(dir, "og.html"), html);
  execFileSync(CHROME, [
    "--headless", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
    "--window-size=1200,630", "--virtual-time-budget=8000",
    `--screenshot=${join(dir, "og.png")}`, `file://${join(dir, "og.html")}`,
  ], { stdio: "ignore" });
  const png = readFileSync(join(dir, "og.png"));
  writeFileSync(
    new URL("../src/og.ts", import.meta.url),
    `// Generated by scripts/gen-og.mjs. Do not edit by hand.\n` +
      `// Part of the image URL, so a new image is a new URL to caches and link previews.\n` +
      `export const OG_PNG_VERSION = ${JSON.stringify(createHash("sha256").update(png).digest("hex").slice(0, 10))};\n` +
      `export const OG_PNG_BASE64 = ${JSON.stringify(png.toString("base64"))};\n`,
  );
  // OG_PREVIEW=/path/og.png also saves the image itself, to look at.
  if (process.env.OG_PREVIEW) writeFileSync(process.env.OG_PREVIEW, png);
  console.log(`og.png ${png.length} bytes`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
