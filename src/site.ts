/**
 * What the public pages (landing and docs) share: the header, the footer, fonts, analytics and the base styles
 * of the design system. Page-specific styles stay with each page.
 */

export const REPO = "https://github.com/becoolme/opencounter";

export const LOGO = `<svg width="24" height="18" viewBox="0 0 30 22" aria-hidden="true"><g stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M4 19v-5M10 19v-8M16 19v-6M22 19v-11"/></g><path d="M28 19V3" stroke="#1FCB8E" stroke-width="2.8" stroke-linecap="round"/></svg>`;

export const FONTS = `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@300;400;500&amp;family=IBM+Plex+Mono:wght@400;500&amp;display=swap">`;

import { OG_PNG_VERSION } from "./og";

/** Share-card tags: the title and description shown where a link unfurls, with the 1200×630 image at /og.png, versioned by its hash. */
export function shareMeta(origin: string, path: string, title: string, description: string): string {
  const e = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const image = e(origin + "/og.png?v=" + OG_PNG_VERSION);
  return `<link rel="canonical" href="${e(origin + path)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="OpenCounter">
<meta property="og:url" content="${e(origin + path)}"><meta property="og:title" content="${e(title)}"><meta property="og:description" content="${e(description)}">
<meta property="og:image" content="${image}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="OpenCounter: realtime product metrics for your AI agent">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${e(title)}"><meta name="twitter:description" content="${e(description)}"><meta name="twitter:image" content="${image}">`;
}

export const ANALYTICS = `<script defer data-domain="opencounter.app" src="https://click.pageview.click/js/script.js"></script>`;

/** The site header. On the landing page the section links stay in-page; elsewhere they lead back to it. */
export function siteHeader(page: "/" | "/docs"): string {
  const home = page === "/" ? "" : "/";
  return `<header class="top"><div class="wrap nav">
<a class="brand" href="/" aria-label="OpenCounter home">${LOGO}<span>OpenCounter</span></a>
<span class="grow"></span>
<nav aria-label="Main"><a href="${home}#mcp">MCP</a><a href="${home}#self-host">Self-host</a><a href="/docs"${page === "/docs" ? ' aria-current="page"' : ""}>Docs</a><a href="/dashboard">Dashboard</a></nav>
</div></header>`;
}

export function siteFooter(): string {
  return `<footer class="band"><div class="wrap foot mono"><span>OpenCounter · MIT License</span><span><a href="${REPO}">GitHub</a><a href="/docs">Docs</a><a href="/dashboard">Dashboard</a></span></div></footer>`;
}

export const SITE_CSS = `
:root{--bg:#FAFAF8;--panel:#fff;--line:#E3E6E4;--line2:#EEF0EF;--field:#D5DAD7;--ink:#111614;--ink2:#3B4541;--ink3:#6E7873;--ink4:#9AA39F;--ink5:#B4BBB7;--green:#12A36E;--green2:#0E7A53;--mono:'IBM Plex Mono',ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--ink);font:400 15px/1.6 'IBM Plex Sans',system-ui,-apple-system,'Segoe UI',sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
a{color:var(--green2)}
code,pre,.mono{font-family:var(--mono)}
.muted{color:var(--ink4)}.muted2{color:var(--ink2)}.small{font-size:12px;color:var(--ink3)}
.wrap{max-width:1240px;margin:0 auto;padding-left:40px;padding-right:40px}
.grow{flex:1 1 auto}
.label{font-family:var(--mono);font-size:12.5px;color:var(--ink3)}
.panel{border:1px solid var(--line);border-radius:4px;background:var(--panel);overflow:hidden}
.btn{display:inline-flex;align-items:center;height:36px;padding:0 14px;border-radius:4px;border:1px solid var(--field);background:#fff;color:var(--ink);text-decoration:none;font-size:14px;font-weight:500;white-space:nowrap}
.btn.dark{background:var(--ink);border-color:var(--ink);color:#fff}
.btn.big{height:42px;padding:0 18px;font-size:15px}
.btn:hover{border-color:var(--ink3)}.btn.dark:hover{background:#2A322F}
.top{border-bottom:1px solid var(--line)}
.nav{height:60px;display:flex;align-items:center;gap:32px}
.brand{display:flex;align-items:center;gap:10px;color:var(--ink);text-decoration:none;font-weight:500}
.nav nav{display:flex;gap:24px;font-size:14px}
.nav nav a{color:var(--ink2);text-decoration:none}
.nav nav a:hover,.nav nav a[aria-current]{color:var(--ink)}
.band{border-top:1px solid var(--line);background:var(--bg)}
.band.white{background:#fff}
.foot{padding-top:28px;padding-bottom:28px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:16px;font-size:12.5px;color:var(--ink3)}
.foot span:last-child{display:flex;gap:24px}
.foot a{color:var(--ink3);text-decoration:none}.foot a:hover{color:var(--ink)}
@media (max-width:640px){
.wrap{padding-left:16px;padding-right:16px}
.nav{gap:12px}.nav nav{gap:14px;font-size:13.5px}
.foot{flex-direction:column}
}
@media (max-width:380px){
.nav nav{gap:11px;font-size:13px}.brand{gap:8px}
}
`;
