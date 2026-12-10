import { escapeHtml as esc } from "./embed";

/**
 * The page at `/`: what OpenCounter is for, with examples that use this Worker's own URL.
 * Static HTML and CSS, no script. The charts are drawn from fixed sample data.
 */

const REPO = "https://github.com/becoolme/opencounter";

export const LOGO = `<svg width="24" height="18" viewBox="0 0 30 22" aria-hidden="true"><g stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M4 19v-5M10 19v-8M16 19v-6M22 19v-11"/></g><path d="M28 19V3" stroke="#1FCB8E" stroke-width="2.8" stroke-linecap="round"/></svg>`;

/** Repeatable noise in [0, 1). */
const noise = (i: number) => {
  const n = Math.sin(i * 12.9898 + 3.3) * 43758.5453;
  return n - Math.floor(n);
};
/** A day's traffic shape: quiet at night, busy in the afternoon. */
const day = (i: number) => 0.16 + 0.84 * Math.pow(0.5 - 0.5 * Math.cos(((i - 6) / 48) * Math.PI * 2), 1.5);

interface Bar {
  ok: number;
  fail: number;
  spike?: boolean;
}

function bars(list: Bar[], fill: string): string {
  return `<div class="bars">${list
    .map((b) => {
      const fail = b.fail ? `<i class="f${b.spike ? " spike" : ""}" style="height:${b.fail}px"></i>` : "";
      return `<span>${fail}<i style="height:${b.ok}px;background:${fill}${b.fail ? ";border-radius:0" : ""}"></i></span>`;
    })
    .join("")}</div>`;
}

function line(points: string, color: string, area: string, end: number, avg?: number): string {
  const avgLine =
    avg === undefined
      ? ""
      : `<line x1="0" x2="480" y1="${avg.toFixed(1)}" y2="${avg.toFixed(1)}" stroke="#9AA39F" stroke-width="1" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>`;
  return `<svg viewBox="0 0 480 52" preserveAspectRatio="none" aria-hidden="true"><polygon points="0,52 ${points} 480,52" fill="${area}"/>${avgLine}<polyline points="${points}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg><span class="end" style="top:${((end / 52) * 100).toFixed(1)}%;background:${color}"></span>`;
}

const REASONS = [
  { name: "invalid_csv", pct: 48, fill: "#E5533D" },
  { name: "timeout", pct: 27, fill: "#EE8A78" },
  { name: "too_large", pct: 15, fill: "#F4B5A9" },
  { name: "other", pct: 10, fill: "#F8D6CF" },
];

function figureRows(): string {
  const views = Array.from({ length: 48 }, (_, i) => ({ ok: Math.round(6 + 38 * day(i) * (0.9 + 0.2 * noise(i))), fail: 0 }));
  const runs = Array.from({ length: 48 }, (_, i) => {
    const spike = i === 30 || i === 31;
    return {
      ok: Math.round(5 + 28 * day(i) * (0.9 + 0.2 * noise(i + 9))),
      fail: spike ? 12 : noise(i + 50) > 0.86 ? 3 : 0,
      spike,
    };
  });

  let v = 12650;
  const gauge = Array.from({ length: 24 }, (_, i) => (v += Math.round(3 + 15 * day(i * 2) * (0.8 + 0.4 * noise(i + 20)))));
  const gMin = gauge[0]! - 30;
  const gMax = gauge[gauge.length - 1]! + 10;
  const gy = (x: number) => 50 - ((x - gMin) / (gMax - gMin)) * 44;
  const gaugeLine = gauge.flatMap((x, i) => [`${i * 20},${gy(x).toFixed(1)}`, `${(i + 1) * 20},${gy(x).toFixed(1)}`]).join(" ");

  const raw = Array.from({ length: 32 }, (_, i) => 42 + 4.5 * Math.sin(i / 3.1 + 0.6) + 4 * (noise(i + 80) - 0.5));
  const vals = raw.map((x, i) => (x + (raw[i - 1] ?? x) + (raw[i + 1] ?? x)) / 3);
  const vy = (x: number) => 48 - ((x - 34) / 16) * 42;
  const valueLine = vals.map((x, i) => `${((i / 31) * 480).toFixed(1)},${vy(x).toFixed(1)}`).join(" ");

  const segments = `<div class="seg"><div class="segbar">${REASONS.map(
    (r) => `<i style="width:${r.pct}%;background:${r.fill}"></i>`,
  ).join("")}</div><div class="seglegend">${REASONS.map(
    (r) => `<span><i style="background:${r.fill}"></i>${r.name}<em>${r.pct}%</em></span>`,
  ).join("")}</div></div>`;

  const rows = [
    { fn: "track", name: "editor_opened", args: ', { props: { plan: "pro" } }', kind: "feature used", chart: bars(views, "#8FD3B5"), stat: "1,214", label: "times today" },
    { fn: "success", name: "export_run", args: ", { value: 1240 }", kind: "ok · fail", chart: bars(runs, "#12A36E"), stat: "97.4%", label: "success rate" },
    {
      fn: "gauge",
      name: "active_users",
      args: ", 12873",
      kind: "gauge, latest value",
      chart: line(gaugeLine, "#5B7BE0", "rgba(91,123,224,0.10)", gy(gauge[gauge.length - 1]!)),
      stat: "12,873",
      label: "latest",
    },
    {
      fn: "track",
      name: "checkout",
      args: ", { value: 42.1 }",
      kind: "count + amount",
      chart: line(valueLine, "#C98E1C", "rgba(201,142,28,0.10)", vy(vals[vals.length - 1]!), vy(42.1)),
      stat: "42.10",
      label: "average value",
    },
    { fn: "failure", name: "import_csv", args: ', "invalid_csv"', kind: "failure reasons", chart: segments, stat: "48%", label: "invalid_csv", noBase: true },
  ];

  return rows
    .map(
      (r, i) => `<div class="figrow">
<div class="code"><span class="ln">${i + 1}</span><span><span class="m">counter.</span>${r.fn}<span class="m">(</span><span class="s">"${r.name}"</span><span class="m">${esc(r.args)})</span></span></div>
<div class="plot"><div class="who"><span class="mono">${r.name}</span><span class="small">${r.kind}</span></div><div class="chart${r.noBase ? "" : " base"}">${r.chart}</div><div class="stat"><span>${r.stat}</span><span class="small">${r.label}</span></div></div>
</div>`,
    )
    .join("");
}

const AGENT_ROWS = [
  { name: "import_csv", fail: "18.8%", hot: true, reason: "invalid_csv", share: "48%" },
  { name: "checkout", fail: "6.1%", reason: "card_declined", share: "44%" },
  { name: "export_run", fail: "2.6%", reason: "timeout", share: "61%" },
];

const LOOP = [
  { title: "Instrument", body: "One line per feature: count a use, mark an outcome ok or failed with a reason, attach a value.", spec: "≈1.1 KB client" },
  { title: "Collect", body: "Your Worker stores events per bucket, rolls them up and pushes each new count to open dashboards in real time.", spec: "POST /v1/events · ws" },
  { title: "Ask", body: "Your agent queries the numbers over MCP: what is used, what fails and why.", spec: "/mcp" },
  { title: "Change", body: "It proposes or writes the fix, grounded in counts rather than a hunch.", spec: "your repo" },
  { title: "Check", body: "After release it compares the same metric with the period before, then the loop starts again.", spec: "compare_ranges ↺" },
];

const TOOLS = [
  { name: "list_events", body: "Every event in the range, with its type, counts and when it was last seen.", ex: 'range: "7d"' },
  { name: "query_series", body: "Counts, success rate, sums, averages or gauge readings over time, at 5m to 1d.", ex: 'range: "30d", interval: "1d"' },
  { name: "success_rate", body: "Ok and fail counts and the rate for each event, most failures first.", ex: 'range: "7d"' },
  { name: "breakdown", body: "Split an event by failure reason or by a property you sent, such as plan.", ex: 'by: "prop:plan"' },
  { name: "compare_ranges", body: "The last range against the one before it, to check whether a release moved a number.", ex: 'range: "7d"' },
];

const FEATURES = [
  { tag: "track", title: "Feature use", body: "Count each time a feature is opened or an action is taken, with properties such as plan or platform." },
  { tag: "ok / fail / reason", title: "Success and failure", body: "Mark an event ok or failed with a reason. Success rate and top reasons come from the counts, over any range." },
  { tag: "type: gauge", title: "Gauges", body: "Readings like active users or queue depth keep the latest value per interval instead of adding up." },
  { tag: "value", title: "Durations and amounts", body: "Attach a number to any event and read its sum and average next to the count." },
  { tag: "buckets", title: "One bucket per app", body: "Separate apps and environments, each with its own ingest key and storage. Group them into projects." },
  { tag: "by=prop:plan", title: "Breakdowns", body: "Split counts by failure reason or by any property you sent, such as plan or format." },
  { tag: "websocket", title: "Realtime", body: "New counts reach the dashboard over a WebSocket seconds after they happen, without polling, so you can watch a release land." },
  { tag: "/embed", title: "Embeddable charts", body: "Read-only keys render a chart in an iframe, limited to the sites you allow." },
];

/** Position on a log scale from 1 day to 1000 days, leaving the last tenth for "forever". */
const logX = (d: number) => `${((Math.log10(d) / 3) * 90).toFixed(1)}%`;

const TIERS = [
  { name: "raw", use: "each event as sent", keep: "30 days", pct: logX(30), fill: "#B8DCCB" },
  { name: "5m", use: "short ranges in detail", keep: "30 days", pct: logX(30), fill: "#7CC4A4" },
  { name: "1h", use: "weeks and months", keep: "400 days", pct: logX(400), fill: "#3DAE84" },
  { name: "1d", use: "anything longer", keep: "forever", pct: "100%", fill: "#12A36E" },
];

const TICKS = [
  { label: "1d", x: "0%", shift: "0" },
  { label: "7d", x: logX(7), shift: "-50%" },
  { label: "30d", x: logX(30), shift: "-50%" },
  { label: "90d", x: logX(90), shift: "-50%" },
  { label: "400d", x: logX(400), shift: "-50%" },
  { label: "∞", x: "100%", shift: "-100%" },
];

export function renderLanding(origin: string): string {
  const o = esc(origin);
  const claudeCmd = `claude mcp add --transport http opencounter \\\n  ${o}/mcp \\\n  --header "authorization: Bearer $READ_KEY"`;
  const mcpJson = `{\n  "mcpServers": {\n    "opencounter": {\n      "url": "${o}/mcp",\n      "headers": { "authorization": "Bearer YOUR_READ_KEY" }\n    }\n  }\n}`;
  const steps = [
    { title: "Deploy the Worker", code: `git clone ${REPO}\ncd opencounter && pnpm install\npnpm wrangler secret put ADMIN_TOKEN\npnpm deploy` },
    {
      title: "Create a bucket and a read key",
      code: `curl -X PUT ${o}/v1/buckets/myapp \\\n  -H "authorization: Bearer $ADMIN_TOKEN"\ncurl -X POST ${o}/v1/buckets/myapp/keys \\\n  -H "authorization: Bearer $ADMIN_TOKEN"`,
    },
    { title: "Connect your agent", code: claudeCmd },
  ];

  const head = (n: string, label: string, title: string, body?: string) =>
    `<div class="head"><span class="label">${n} / ${label}</span><div><h2>${title}</h2>${body ? `<p>${body}</p>` : ""}</div></div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenCounter · realtime product metrics for your AI agent</title>
<meta name="description" content="Open-source, MIT-licensed event counter on Cloudflare Workers. Track feature use, success and failure in real time; your coding agent reads the numbers over MCP.">
<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@300;400;500&amp;family=IBM+Plex+Mono:wght@400;500&amp;display=swap">
<style>${CSS}</style>
<script defer data-domain="opencounter.app" src="https://click.pageview.click/js/script.js"></script>
</head>
<body>
<header class="top"><div class="wrap nav">
<a class="brand" href="/" aria-label="OpenCounter home">${LOGO}<span>OpenCounter</span></a>
<nav aria-label="Main"><a href="#loop">How it works</a><a href="#mcp">MCP</a><a href="#features">Metrics</a><a href="#retention">Retention</a><a href="#self-host">Self-host</a><a class="keep" href="/docs">Docs</a><a class="keep" href="/dashboard">Dashboard</a></nav>
<span class="grow"></span>
<a class="mono gh" href="${REPO}">github.com/becoolme/opencounter</a>
<a class="btn dark" href="#self-host">Deploy</a>
</div></header>

<main>
<section class="wrap hero">
<div class="pitch">
<span class="label">Open source · MIT · Cloudflare Workers · Realtime · MCP</span>
<h1>Realtime product metrics <br>for your AI agent. <br><span>Iterate on usage, not guesses.</span></h1>
<p>See how each feature is used as it happens. Your agent reads the numbers over MCP and decides what to fix next.</p>
<div class="cta"><a class="btn dark big" href="#self-host">Deploy your own</a><a class="btn big" href="#mcp">Connect your agent</a><code class="pill"><span>$</span>git clone github.com/becoolme/opencounter</code></div>
</div>
<aside class="session" aria-label="An agent querying OpenCounter over MCP">
<div class="bar mono"><span>agent session</span><span>mcp · opencounter</span></div>
<div class="ask"><span class="mono muted">›</span><span>Which feature should we fix first this week?</span></div>
<div class="calls mono"><span><b>●</b> success_rate<em>(range: "7d")</em></span><span><b>●</b> breakdown<em>(name: "import_csv", by: "reason")</em></span></div>
<div class="tbl mono"><div class="tr th"><span>event</span><span>fail</span><span>top reason</span></div>${AGENT_ROWS.map(
    (g) => `<div class="tr"><span>${g.name}</span><span class="${g.hot ? "hot" : ""}">${g.fail}</span><span>${g.reason} <em>${g.share}</em></span></div>`,
  ).join("")}</div>
<p class="answer">import_csv fails on almost 1 in 5 runs, and about half of those are <code>invalid_csv</code>. Start there: I'll make the importer skip and report bad rows instead of failing the whole file, then compare next week's rate.</p>
<div class="bar foot mono"><span>read-only key</span><span>data stays in your account</span></div>
</aside>
</section>

<section class="wrap fig" aria-label="Figure 1: one line of code per feature and the chart it produces">
<div class="panel">
<div class="figrow figtop mono"><span class="code">app.ts</span><span class="plot"><span class="live"><i></i><b>live</b>metrics · last 24 h</span><span class="cap">fig. 1 — one line per feature, readable by people and agents</span></span></div>
${figureRows()}
<div class="figrow figfoot mono"><span class="code">client: ≈1.1 KB gzipped · batched, retried</span><span class="plot"><span class="axis"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>now</span></span></span></div>
</div>
</section>

<section id="loop" class="band white"><div class="wrap sect">
${head("01", "The loop", "Measure a feature, let the agent read the result, ship the next change.")}
<ol class="loop">${LOOP.map(
    (s, i) => `<li><span class="mono n"><span>${String(i + 1).padStart(2, "0")}</span><span>${i < LOOP.length - 1 ? "→" : ""}</span></span><strong>${s.title}</strong><span>${s.body}</span><code>${s.spec}</code></li>`,
  ).join("")}</ol>
</div></section>

<section id="mcp" class="wrap sect">
${head("02", "MCP", "Your agent queries the metrics itself.", "The same Worker serves an MCP endpoint at <code>/mcp</code>. Give your coding agent a read-only key and it can look up counts, success rates and breakdowns while it works, instead of you pasting screenshots into the chat.")}
<div class="mcpgrid">
<div class="panel tools"><div class="tr th mono"><span>tool</span><span>what the agent gets</span><span>example</span></div>${TOOLS.map(
    (t) => `<div class="tr"><span class="mono name">${t.name}</span><span>${t.body}</span><span class="mono ex">${esc(t.ex)}</span></div>`,
  ).join("")}</div>
<div class="clients">
<div class="panel"><div class="ph"><strong>Claude Code</strong><span class="mono">one command</span></div><pre>${claudeCmd}</pre></div>
<div class="panel"><div class="ph"><strong>Cursor and other clients</strong><span class="mono">mcp.json</span></div><pre>${mcpJson}</pre></div>
</div>
</div>
</section>

<section id="features" class="band white"><div class="wrap sect">
${head("03", "What it records", "Signals about each feature, not just page views.")}
<div class="features">${FEATURES.map(
    (f, i) => `<div><span class="mono n"><span>${String(i + 1).padStart(2, "0")}</span><b>${f.tag}</b></span><strong>${f.title}</strong><span>${f.body}</span></div>`,
  ).join("")}</div>
</div></section>

<section id="retention" class="band"><div class="wrap sect">
${head("04", "Retention", "Enough history to tell whether a change worked.", "Every event is stored at full detail and rolled up into 5-minute, hourly and daily counts, so an agent can compare this week with last quarter. Set the limits globally, then override them per project or per bucket.")}
<div class="panel tiers">
<div class="tr th mono"><span>tier</span><span>used for</span><span>default</span><div class="ticks">${TICKS.map(
    (k) => `<span style="left:${k.x};transform:translateX(${k.shift})">${k.label}</span>`,
  ).join("")}</div></div>
${TIERS.map(
    (t) => `<div class="tr"><span class="mono">${t.name}</span><span class="muted2">${t.use}</span><span class="mono">${t.keep}</span><div class="track"><i style="width:${t.pct};background:${t.fill}"></i></div></div>`,
  ).join("")}
</div>
</div></section>

<section id="self-host" class="band white"><div class="wrap sect">
${head("05", "Self-host", "Yours to run. MIT licensed.", "The whole service, MCP endpoint included, is one Worker in your own Cloudflare account. Your users' events and your agent's queries never pass through anyone else's servers.")}
<div class="steps">${steps
    .map((s, i) => `<div class="panel"><div class="ph"><span class="mono n">${String(i + 1).padStart(2, "0")}</span><strong>${s.title}</strong></div><pre>${s.code}</pre></div>`)
    .join("")}</div>
</div></section>
</main>

<footer class="band"><div class="wrap foot mono"><span>OpenCounter · MIT License</span><span><a href="${REPO}">GitHub</a><a href="/docs">Docs</a><a href="/dashboard">Dashboard</a></span></div></footer>
</body>
</html>`;
}

const CSS = `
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
.nav nav a,.gh{color:var(--ink2);text-decoration:none}
.nav nav a:hover,.gh:hover{color:var(--ink)}
.gh{font-size:13px}
.hero{display:grid;grid-template-columns:minmax(0,1fr) 440px;gap:64px;align-items:start;padding-top:72px;padding-bottom:48px}
.pitch{display:flex;flex-direction:column;gap:24px}
h1{margin:0;font-weight:300;font-size:52px;line-height:1.12;letter-spacing:-.025em}
h1 span{color:var(--ink3)}
.pitch p{margin:0;max-width:520px;font-size:17px;color:var(--ink2)}
.cta{display:flex;flex-wrap:wrap;gap:12px;align-items:center}
.pill{display:inline-flex;align-items:center;gap:10px;height:42px;padding:0 14px;border-radius:4px;border:1px dashed var(--field);font-size:13px;color:var(--ink2)}
.pill span{color:var(--ink4)}
.session{border:1px solid var(--line);border-radius:4px;background:#fff;font-size:13.5px}
.session .bar{display:flex;justify-content:space-between;padding:12px 18px;border-bottom:1px solid var(--line);font-size:12px;color:var(--ink3)}
.session .bar.foot{border-bottom:0;border-top:1px solid var(--line);padding:9px 18px;font-size:11.5px;color:var(--ink4)}
.ask{display:flex;gap:10px;padding:16px 18px;border-bottom:1px solid var(--line2)}
.calls{display:flex;flex-direction:column;gap:4px;padding:14px 18px 4px;font-size:12px;color:var(--ink3)}
.calls b{color:var(--green2);font-weight:400;margin-right:6px}.calls em{font-style:normal;color:var(--ink4)}
.tbl{margin:8px 18px 14px;border:1px solid var(--line2);border-radius:4px;font-size:12px}
.tbl .tr{display:grid;grid-template-columns:minmax(0,1fr) 52px 150px;gap:10px;padding:7px 12px;border-top:1px solid var(--line2)}
.tbl .tr:first-child{border-top:0}
.tbl .th{font-size:11px;color:var(--ink4)}
.tbl .tr span:nth-child(2){text-align:right}
.tbl .tr span:nth-child(3){color:var(--ink2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tbl em{font-style:normal;color:var(--ink4)}
.tbl .hot{color:#C2412D}
.answer{margin:0;padding:0 18px 16px;color:var(--ink2);line-height:1.55}
.answer code{font-size:12.5px;color:var(--ink)}
.fig{padding-bottom:96px}
.figrow{display:grid;grid-template-columns:440px minmax(0,1fr);border-top:1px solid var(--line2)}
.figrow>.code{display:flex;align-items:center;gap:14px;padding:0 18px;background:#F7F8F7;border-right:1px solid var(--line);font-family:var(--mono);font-size:13px;white-space:nowrap;overflow:hidden}
.figrow .ln{width:14px;text-align:right;color:var(--ink5)}
.figrow .m{color:var(--ink3)}.figrow .s{color:var(--green2)}
.figtop{border-top:0;border-bottom:1px solid var(--line);font-size:12px;color:var(--ink3)}
.figtop+.figrow{border-top:0}
.figtop .code,.figfoot .code{background:none;padding:10px 18px;font-size:12px}
.figtop .plot{display:flex;justify-content:space-between;padding:10px 18px;gap:16px}
.live{display:inline-flex;align-items:center;gap:8px}
.live i{width:6px;height:6px;border-radius:50%;background:var(--green);box-shadow:0 0 0 3px rgba(18,163,110,.18)}
.live b{font-weight:400;color:var(--green2)}
.figfoot{border-top:1px solid var(--line);font-size:11.5px;color:var(--ink4)}
.figfoot .code{color:var(--ink4);font-size:11.5px;padding:8px 18px}
.figfoot .plot{padding:8px 148px 8px 208px}
.axis{display:flex;justify-content:space-between}
.plot{display:grid;grid-template-columns:170px minmax(0,1fr) 110px;gap:20px;align-items:end;padding:14px 18px 12px}
.figtop .plot,.figfoot .plot{display:block}
.figtop .plot{display:flex}
.who{display:flex;flex-direction:column;gap:2px;align-self:center}
.who .mono{font-size:13px}
.chart{height:52px;position:relative}
.chart.base::after{content:"";position:absolute;left:0;right:0;bottom:0;border-top:1px solid var(--line)}
.chart svg{position:absolute;inset:0;width:100%;height:100%}
.end{position:absolute;left:100%;width:7px;height:7px;border-radius:50%;box-shadow:0 0 0 2px #fff;transform:translate(-50%,-50%)}
.bars{position:absolute;inset:0 0 1px;display:flex;align-items:flex-end;gap:3px}
.bars span{flex:1 1 0;display:flex;flex-direction:column;justify-content:flex-end;gap:2px;height:100%}
.bars i{display:block;border-radius:2px 2px 0 0}
.bars i.f{background:#F0A091}.bars i.f.spike{background:#E5533D}
.seg{position:absolute;left:0;right:0;bottom:0;display:flex;flex-direction:column;gap:8px}
.segbar{display:flex;height:12px;gap:2px}
.segbar i{display:block}.segbar i:first-child{border-radius:2px 0 0 2px}.segbar i:last-child{border-radius:0 2px 2px 0}
.seglegend{display:flex;flex-wrap:wrap;gap:4px 14px;font-family:var(--mono);font-size:11px;color:var(--ink2);white-space:nowrap}
.seglegend span{display:inline-flex;align-items:center;gap:6px}
.seglegend i{width:8px;height:8px;border-radius:2px}
.seglegend em{font-style:normal;color:var(--ink4)}
.stat{display:flex;flex-direction:column;align-items:flex-end;align-self:center}
.stat>span:first-child{font-weight:300;font-size:24px;letter-spacing:-.01em;line-height:1.2}
.band{border-top:1px solid var(--line);background:var(--bg)}
.band.white{background:#fff}
#loop{border-bottom:1px solid var(--line)}
#loop+#mcp{padding-top:88px}
.sect{padding-top:88px;padding-bottom:88px;display:flex;flex-direction:column;gap:32px}
#loop .sect{padding-top:64px;padding-bottom:64px}
.head{display:grid;grid-template-columns:300px minmax(0,1fr);gap:64px;align-items:baseline}
h2{margin:0;font-weight:300;font-size:34px;line-height:1.2;letter-spacing:-.02em;max-width:720px}
.head p{margin:12px 0 0;color:var(--ink2);max-width:640px}
.head p code{font-size:13.5px;color:var(--ink)}
.loop{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));border:1px solid var(--line);border-radius:4px}
.loop li{padding:20px 18px 22px;border-left:1px solid var(--line);display:flex;flex-direction:column;gap:10px}
.loop li:first-child{border-left:0}
.loop .n{display:flex;justify-content:space-between;font-size:12px;color:var(--ink4)}
.loop strong{font-weight:500}
.loop li>span:not(.n){font-size:13.5px;color:var(--ink2);line-height:1.55}
.loop code{margin-top:auto;align-self:flex-start;font-size:12px;color:var(--green2);background:#EEF6F2;padding:2px 6px;border-radius:2px}
.mcpgrid{display:grid;grid-template-columns:minmax(0,1fr) 440px;gap:24px;align-items:start}
.tools .tr{display:grid;grid-template-columns:150px minmax(0,1fr) 220px;gap:20px;align-items:baseline;padding:13px 20px;border-top:1px solid var(--line2);font-size:14px;color:var(--ink2);line-height:1.5}
.tools .th{border-top:0;border-bottom:1px solid var(--line);padding:10px 20px;font-size:12px;color:var(--ink3)}
.tools .th+.tr{border-top:0}
.tools .name{font-size:13px;color:var(--green2)}
.tools .ex{font-size:12px;color:var(--ink3)}
.clients,.steps{display:flex;flex-direction:column;gap:16px}
.ph{display:flex;justify-content:space-between;align-items:baseline;gap:12px;padding:12px 18px;border-bottom:1px solid var(--line)}
.ph strong{font-weight:500}
.ph .mono{font-size:12px;color:var(--ink4)}
pre{margin:0;padding:14px 18px;background:var(--ink);color:#DCE3DF;font-size:12px;line-height:1.7;white-space:pre;overflow-x:auto;-webkit-overflow-scrolling:touch}
.features{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-top:1px solid var(--line);border-left:1px solid var(--line)}
.features>div{padding:22px 20px 26px;border-right:1px solid var(--line);border-bottom:1px solid var(--line);display:flex;flex-direction:column;gap:10px}
.features .n{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--ink4)}
.features .n b{font-weight:400;color:var(--green2)}
.features strong{font-weight:500;font-size:15.5px}
.features>div>span:last-child{font-size:13.5px;color:var(--ink2);line-height:1.55}
.tiers{background:transparent}
.tiers .tr{display:grid;grid-template-columns:160px 220px 110px minmax(0,1fr);gap:24px;align-items:center;padding:14px 20px;border-top:1px solid var(--line2);font-size:14px}
.tiers .th{border-top:0;border-bottom:1px solid var(--line);padding:10px 20px;font-size:12px;color:var(--ink3)}
.tiers .th+.tr{border-top:0}
.ticks{position:relative;height:16px}
.ticks span{position:absolute;white-space:nowrap}
.track{position:relative;height:10px;background:repeating-linear-gradient(90deg,var(--line2) 0 1px,transparent 1px 100%)}
.track i{position:absolute;left:0;top:0;bottom:0}
.steps{flex-direction:row}
.steps .panel{flex:1 1 0;display:flex;flex-direction:column}
.steps pre{flex:1 1 auto;font-size:12.5px;padding:16px 18px}
.steps .ph{justify-content:flex-start}
.foot{padding-top:28px;padding-bottom:28px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:16px;font-size:12.5px;color:var(--ink3)}
.foot span:last-child{display:flex;gap:24px}
.foot a{color:var(--ink3);text-decoration:none}.foot a:hover{color:var(--ink)}
@media (max-width:1100px){
.nav nav{order:2;gap:18px}.nav nav a:not(.keep){display:none}
.nav .grow{order:1}.nav .gh{order:3}.nav>.btn{order:4}
.steps .panel{flex:none}
.hero,.mcpgrid{grid-template-columns:minmax(0,1fr)}
.head{grid-template-columns:minmax(0,1fr);gap:8px}
.figrow{grid-template-columns:minmax(0,1fr)}
.figrow>.code{border-right:0;border-bottom:1px solid var(--line2);padding:8px 18px}
.figtop .code,.figfoot .code{border-bottom:1px solid var(--line)}
.figfoot .plot{padding:8px 148px 8px 208px}
.loop{grid-template-columns:repeat(2,minmax(0,1fr))}
.loop li{border-left:0;border-top:1px solid var(--line)}
.loop li:nth-child(even){border-left:1px solid var(--line)}
.loop li:nth-child(-n+2){border-top:0}
.features{grid-template-columns:repeat(2,minmax(0,1fr))}
.steps{flex-direction:column}
}
@media (max-width:640px){
.wrap{padding-left:16px;padding-right:16px}
.gh{display:none}
.hero{padding-top:40px;gap:40px}
h1{font-size:36px}
h2{font-size:26px}
.sect{padding-top:56px;padding-bottom:56px}
.plot{grid-template-columns:minmax(0,1fr) 90px;gap:12px}
.who{grid-column:1/-1}
.figtop .cap{display:none}
.figfoot .plot{padding:8px 120px 8px 18px}
.loop,.features{grid-template-columns:minmax(0,1fr)}
.loop li,.loop li:nth-child(even){border-left:0;border-top:1px solid var(--line)}
.loop li:first-child{border-top:0}
.tools .tr{grid-template-columns:minmax(0,1fr)}
.tools .ex{display:none}
.tools .th span:nth-child(3){display:none}
.tiers .tr{grid-template-columns:60px minmax(0,1fr) 72px;gap:12px}
.tiers .tr>:nth-child(2){display:none}
.tiers .tr>:nth-child(4){grid-column:1/-1}
.tiers .th>:nth-child(2){display:none}
.nav{gap:14px}.nav nav{gap:14px}.nav>.btn{display:none}
h1 br{display:none}h1 span{display:block;margin-top:6px}
h1{font-size:34px}
.pitch p{font-size:16px}
.cta .btn.big{flex:1 1 140px;justify-content:center}
.pill{width:100%;overflow-x:auto;white-space:nowrap;font-size:12px;scrollbar-width:none}
.session{font-size:13px}
.tbl{margin:8px 12px 14px;font-size:11.5px}
.tbl .tr{grid-template-columns:minmax(0,1fr) 34px minmax(0,1.3fr);gap:8px;padding:7px 10px}
.tbl .tr span:nth-child(3){white-space:normal;overflow:visible}
.ask,.answer{padding-left:14px;padding-right:14px}
.calls{padding-left:14px;padding-right:14px}
.figrow>.code{white-space:normal;overflow-wrap:anywhere;align-items:flex-start;line-height:1.5}
.loop .n span:last-child{display:none}
.tools .th{display:none}
.tools .th+.tr{border-top:0}
.tools .tr{gap:4px;padding:12px 16px}
.steps pre{font-size:12px}
.ph{padding:12px 14px}
pre{padding:14px}
.foot{flex-direction:column}
}
`;
