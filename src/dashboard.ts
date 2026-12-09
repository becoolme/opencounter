/**
 * The page served at `/dashboard`. It asks for the admin token, keeps it in the browser's
 * localStorage, and draws charts from the same JSON API that scripts use. Nothing on the
 * server knows about the page: every request it makes carries the token like any other client.
 */
import { NUMBER_FLOW_VERSION } from "./vendor/number-flow";

export function renderDashboard(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>opencounter dashboard</title>
<style>
:root{--bg:#fff;--panel:#fff;--fg:#1a1d21;--muted:#5f6670;--line:#e4e7eb;--soft:#f4f5f7;--accent:#2563eb;--ok:#15803d;--bad:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--panel:#14171c;--fg:#e6e8eb;--muted:#9aa1ab;--line:#262a31;--soft:#1b1f26;--accent:#60a5fa;--ok:#4ade80;--bad:#f87171}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--accent)}
button,select,input{font:inherit;color:inherit}
button{cursor:pointer}
header{display:flex;align-items:center;gap:12px;padding:12px 20px;border-bottom:1px solid var(--line)}
header .brand{font-weight:600;font-size:15px}
header .sp{flex:1}
header a{font-size:13px;color:var(--muted);text-decoration:none}
.btn{background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:5px 12px}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.login{max-width:380px;margin:12vh auto;padding:0 16px}
.login h1{font-size:20px;margin:0 0 6px}
.login p{color:var(--muted);margin:0 0 16px}
.login input{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--panel);margin-bottom:10px}
.err{color:var(--bad);min-height:20px;margin-top:8px}
.layout{display:grid;grid-template-columns:220px minmax(0,1fr);min-height:calc(100vh - 53px)}
aside{border-right:1px solid var(--line);padding:16px 12px}
aside h2{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:16px 8px 6px;font-weight:600}
aside h2:first-child{margin-top:0}
aside a{display:flex;justify-content:space-between;gap:8px;padding:5px 8px;border-radius:6px;color:var(--fg);text-decoration:none;overflow-wrap:anywhere}
aside a:hover{background:var(--soft)}
aside a.on{background:var(--soft);font-weight:600}
aside a small{color:var(--muted);font-weight:400}
aside .none{color:var(--muted);padding:5px 8px;font-size:13px}
main{padding:20px 24px 48px;min-width:0}
.title{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px;margin-bottom:4px}
.title h1{font-size:20px;margin:0;overflow-wrap:anywhere}
.kind{font-size:12px;color:var(--muted);border:1px solid var(--line);border-radius:99px;padding:0 8px}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 16px}
.chip{font:12px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--soft);border-radius:4px;padding:1px 6px}
.tag{margin-left:6px;font-size:11px;color:var(--muted);border:1px solid var(--line);border-radius:4px;padding:0 4px}
.controls{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:16px}
.controls label{display:flex;gap:6px;align-items:center;color:var(--muted);font-size:13px}
.controls select{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:4px 8px;max-width:240px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 16px 10px;min-width:0}
.card h3{margin:0;font-size:13px;font-weight:600;overflow-wrap:anywhere}
.card .big{font-size:24px;font-weight:600;margin:2px 0 0;font-variant-numeric:tabular-nums}
.card .sub{color:var(--muted);font-size:12px;margin-bottom:8px}
.section{font-size:13px;font-weight:600;color:var(--muted);margin:24px 0 0}
.card.pick{cursor:pointer}
.card.pick:hover{border-color:var(--accent)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:14px;margin-top:14px}
div.chart{width:100%;margin-top:8px}
svg.chart{display:block;overflow:visible}
svg.chart text{fill:var(--muted);font-size:11px;font-variant-numeric:tabular-nums}
svg.chart .gl{stroke:var(--line);stroke-width:1}
svg.chart .ln{fill:none;stroke:var(--accent);stroke-width:1.75;stroke-linejoin:round;stroke-linecap:round}
svg.chart .ar{fill:var(--accent);opacity:.1}
svg.chart .hv{fill:transparent}
svg.chart .hv:hover{fill:var(--fg);opacity:.06}
table{width:100%;border-collapse:collapse;margin-top:22px;font-size:13px}
th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
th{color:var(--muted);font-weight:500}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
tbody tr{cursor:pointer}
tbody tr:hover{background:var(--soft)}
tbody tr.on{background:var(--soft);font-weight:600}
.tablewrap{overflow-x:auto}
.empty{color:var(--muted);padding:40px 0}
.live{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);margin-left:auto}
.live::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--muted)}
.live.on::before{background:var(--ok);box-shadow:0 0 0 3px color-mix(in srgb,var(--ok) 25%,transparent)}
.note{color:var(--muted);font-size:12px;margin:-8px 0 14px}
details.ret{margin-top:28px;border-top:1px solid var(--line);padding-top:12px}
details.ret summary{cursor:pointer;font-size:13px;font-weight:600;color:var(--muted)}
.retform{max-width:640px}
.retform p{color:var(--muted);font-size:13px;margin:8px 0 0}
.retform table{margin-top:12px}
.retform tbody tr{cursor:default}
.retform tbody tr:hover{background:none}
.retform td{white-space:normal}
.retform select,.retform input{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:4px 8px}
.retform input{width:80px;margin-left:6px}
.retform .eff{color:var(--muted)}
.retform .row{display:flex;gap:10px;align-items:center;margin-top:12px}
.retform .msg{font-size:13px;color:var(--muted)}
.retform .msg.bad{color:var(--bad)}
@media (max-width:760px){.layout{grid-template-columns:1fr}aside{border-right:0;border-bottom:1px solid var(--line)}main{padding:16px}.grid{grid-template-columns:1fr}}
</style>
</head>
<body>
<header><span class="brand">opencounter</span><span class="sp"></span><a href="/">API docs</a><button class="btn" id="signout" hidden>Sign out</button></header>
<div id="app"></div>
<script nonce="${nonce}" src="/dashboard/number-flow.js?v=${NUMBER_FLOW_VERSION}"></script>
<script nonce="${nonce}">
"use strict";
const STORE = "opencounter.adminToken";
const PREFS = "opencounter.dashboard";
const MAX_EVENT_CHARTS = 12;
const RANGES = { "24h": "15m", "7d": "1h", "30d": "1d", "90d": "1d" };
const METRICS = { total: "Events", ok: "Succeeded", fail: "Failed", successRate: "Success rate", valueAvg: "Average value", valueSum: "Value sum" };
/** Gauges show their latest reading instead of a metric picked from the menu. */
const LABELS = Object.assign({ lastValue: "Latest value" }, METRICS);
const app = document.getElementById("app");
const signout = document.getElementById("signout");
let token = read(STORE);
let prefs = Object.assign({ range: "24h", metric: "total" }, safeJson(read(PREFS)));
if (!(prefs.range in RANGES)) prefs.range = "24h";
if (!(prefs.metric in METRICS)) prefs.metric = "total";
let side = null;
let view = null;
let loadSeq = 0;

function read(k) { try { return localStorage.getItem(k); } catch { return null; } }
function write(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} }
function safeJson(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
function savePrefs() { write(PREFS, JSON.stringify({ range: prefs.range, metric: prefs.metric })); }

function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "text") e.textContent = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined) e.append(kid);
  return e;
}
const SVG = "http://www.w3.org/2000/svg";
function svg(tag, attrs) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
  return e;
}

class Unauthorized extends Error {}
async function api(path, method, data) {
  const init = { headers: { authorization: "Bearer " + token } };
  if (method) { init.method = method; init.body = JSON.stringify(data); init.headers["content-type"] = "application/json"; }
  const res = await fetch(path, init);
  if (res.status === 401) throw new Unauthorized();
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error((body && body.error && body.error.message) || "Request failed (" + res.status + ")");
  return body;
}

function tz() {
  const m = -new Date().getTimezoneOffset();
  const a = Math.abs(m);
  return (m < 0 ? "-" : "+") + String(Math.floor(a / 60)).padStart(2, "0") + ":" + String(a % 60).padStart(2, "0");
}

/** How one metric is written; shared by plain text and the animated numbers. */
function numOpts(v, metric) {
  if (metric === "successRate") return { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 };
  return Math.abs(v) >= 1e4 ? { notation: "compact", maximumFractionDigits: 1 } : { maximumFractionDigits: 1 };
}
function fmt(v, metric) {
  if (v === null || v === undefined) return "—";
  return new Intl.NumberFormat("en", numOpts(v, metric)).format(v);
}

/**
 * Numbers that roll to their new value when live counts arrive. Redraws rebuild the cards and the
 * table, so each number keeps one element per key and is moved into the new markup, then updated.
 */
let nums = new Map();
let numQueue = [];
function num(key, v, metric) {
  let n = nums.get(key);
  if (!n) {
    n = { wrap: el("span", { class: "num" }), flow: document.createElement("number-flow") };
    n.flow.locales = "en";
    nums.set(key, n);
  }
  if (v === null || v === undefined) n.wrap.replaceChildren("—");
  else {
    if (n.flow.parentNode !== n.wrap) n.wrap.replaceChildren(n.flow);
    numQueue.push([n.flow, v, metric]);
  }
  return n.wrap;
}
/** Sets the queued values once the elements are in the page, so the change can animate. */
function flushNums() {
  for (const [f, v, metric] of numQueue) {
    if (typeof f.update !== "function") { f.textContent = fmt(v, metric); continue; }
    f.format = numOpts(v, metric);
    f.update(v);
  }
  numQueue = [];
}

function niceMax(v, metric) {
  if (metric === "successRate") return 1;
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const f of [1, 2, 2.5, 5, 10]) if (f * p >= v) return Math.max(f * p, 1);
  return 10 * p;
}

function label(iso, daily, short) {
  const d = new Date(iso);
  const md = (d.getMonth() + 1) + "-" + String(d.getDate()).padStart(2, "0");
  const hm = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  return daily ? md : short ? hm : md + " " + hm;
}

/** A chart box that redraws at its real pixel width, so text and lines keep their size at any width. */
function chart(points, metric, daily, height) {
  const box = el("div", { class: "chart" });
  box.style.height = height + "px";
  let drawn = 0;
  const draw = () => {
    const w = Math.floor(box.clientWidth);
    if (!w || w === drawn) return;
    drawn = w;
    box.replaceChildren(plot(points, metric, daily, w, height));
  };
  if (typeof ResizeObserver === "function") new ResizeObserver(draw).observe(box);
  else requestAnimationFrame(draw);
  return box;
}

/** A line chart of one metric; gaps where a rate or average has no data. */
function plot(points, metric, daily, W, H) {
  const L = 40, B = 20, T = 6;
  const vals = points.map((p) => p[metric] ?? null);
  const top = niceMax(Math.max(0, ...vals.map((v) => v ?? 0)), metric);
  const n = points.length;
  const x = (i) => L + (n <= 1 ? (W - L) / 2 : (i * (W - L)) / (n - 1));
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const s = svg("svg", { width: W, height: H, viewBox: "0 0 " + W + " " + H, class: "chart", role: "img" });
  for (const f of [0, 0.5, 1]) {
    s.append(svg("line", { x1: L, x2: W, y1: y(top * f), y2: y(top * f), class: "gl" }));
    const t = svg("text", { x: L - 6, y: y(top * f) + 3, "text-anchor": "end" });
    t.textContent = fmt(top * f, metric);
    s.append(t);
  }
  // Within about a day the date adds nothing; show the time only, and fit one label per ~90px.
  const short = n > 1 && new Date(points[n - 1].start) - new Date(points[0].start) <= 36 * 3600e3;
  const ticks = Math.min(n, Math.max(2, Math.floor((W - L) / (short || daily ? 70 : 100)) + 1));
  for (let k = 0; k < ticks; k++) {
    const i = ticks === 1 ? 0 : Math.round((k * (n - 1)) / (ticks - 1));
    const t = svg("text", { x: x(i), y: H - 4, "text-anchor": k === 0 ? "start" : k === ticks - 1 ? "end" : "middle" });
    t.textContent = label(points[i].start, daily, short);
    s.append(t);
  }
  let seg = [];
  const flush = () => {
    if (!seg.length) return;
    const d = seg.map(([px, py], i) => (i ? "L" : "M") + px.toFixed(1) + " " + py.toFixed(1)).join("");
    if (seg.length > 1) s.append(svg("path", { class: "ar", d: d + "L" + seg[seg.length - 1][0].toFixed(1) + " " + (H - B) + "L" + seg[0][0].toFixed(1) + " " + (H - B) + "Z" }));
    s.append(svg("path", { class: "ln", d: seg.length > 1 ? d : d + "h0.01", "stroke-width": seg.length > 1 ? 1.75 : 4 }));
    seg = [];
  };
  vals.forEach((v, i) => { if (v === null) flush(); else seg.push([x(i), y(v)]); });
  flush();
  const step = n > 1 ? (W - L) / (n - 1) : W - L;
  points.forEach((p, i) => {
    const r = svg("rect", { class: "hv", x: x(i) - step / 2, y: T, width: step, height: H - T - B });
    const title = svg("title", {});
    title.textContent = label(p.start, daily) + "\\n" + fmt(vals[i], metric) + " " + LABELS[metric].toLowerCase() +
      " · " + p.total + (metric === "lastValue" ? " reports" : " events") + (p.ok + p.fail ? ", " + p.ok + " ok, " + p.fail + " failed" : "");
    r.append(title);
    s.append(r);
  });
  return s;
}

function card(key, title, series, metric, daily, height, gauge) {
  const sum = series.summary;
  const parts = [sum.total + " events"];
  if (gauge || series.type === "gauge") {
    metric = "lastValue";
    parts[0] = "Latest value · " + sum.total + (sum.total === 1 ? " report" : " reports") + " in range";
  } else {
    if (sum.ok + sum.fail) parts.push(fmt(sum.successRate, "successRate") + " ok");
    if (sum.valueCount) parts.push("avg value " + fmt(sum.valueAvg, "valueAvg"));
  }
  return el("div", { class: "card" },
    el("h3", { text: title }),
    el("div", { class: "big" }, num(key, sum[metric], metric)),
    el("div", { class: "sub", text: parts.join(" · ") }),
    chart(series.points, metric, daily, height || 140));
}

function showLogin(message) {
  stopLive();
  signout.hidden = true;
  const input = el("input", { type: "password", placeholder: "Admin token", autocomplete: "current-password", required: true });
  const err = el("div", { class: "err", text: message || "" });
  const form = el("form", { onsubmit: async (e) => {
    e.preventDefault();
    token = input.value.trim();
    if (!token) return;
    err.textContent = "";
    try {
      await api("/v1/projects");
      write(STORE, token);
      start();
    } catch (x) {
      token = null;
      err.textContent = x instanceof Unauthorized ? "That token was not accepted." : x.message;
    }
  } }, input, el("button", { class: "btn primary", type: "submit", text: "Open dashboard" }), err);
  app.replaceChildren(el("div", { class: "login" },
    el("h1", { text: "Dashboard" }),
    el("p", { text: "Enter the admin token. It is kept in this browser only, and sent to this server with each request." }),
    form));
  input.focus();
}

function fail(x) {
  if (x instanceof Unauthorized) { write(STORE, null); token = null; showLogin("The saved token is no longer accepted."); return true; }
  return false;
}

async function start() {
  signout.hidden = false;
  try {
    const [p, b] = await Promise.all([api("/v1/projects"), api("/v1/buckets")]);
    side = { projects: p.projects, buckets: b.buckets };
  } catch (x) {
    if (!fail(x)) app.replaceChildren(el("p", { class: "err", text: x.message }));
    return;
  }
  route();
}

function parseHash() {
  if (location.hash === "#settings") return { kind: "settings", name: "retention" };
  const m = /^#(p|b)\\/(.+)$/.exec(location.hash);
  if (m) return { kind: m[1] === "p" ? "project" : "bucket", name: decodeURIComponent(m[2]) };
  if (side.projects.length) return { kind: "project", name: side.projects[0].name };
  if (side.buckets.length) return { kind: "bucket", name: side.buckets[0].name };
  return null;
}

function route() {
  if (!token || !side) return;
  const target = parseHash();
  if (!view || !target || view.kind !== target.kind || view.name !== target.name) {
    view = target ? { ...target, event: "" } : null;
  }
  const link = (kind, name, extra) => el("a", {
    href: "#" + kind[0] + "/" + encodeURIComponent(name),
    class: view && view.kind === kind && view.name === name ? "on" : null,
  }, el("span", { text: name }), extra);
  const aside = el("aside", {},
    el("h2", { text: "Projects" }),
    side.projects.length ? side.projects.map((p) => link("project", p.name, el("small", { text: String(p.buckets.length) })))
      : el("div", { class: "none", text: "No projects yet" }),
    el("h2", { text: "Buckets" }),
    side.buckets.length ? side.buckets.map((b) => link("bucket", b.name)) : el("div", { class: "none", text: "No buckets yet" }),
    el("h2", { text: "Settings" }),
    el("a", { href: "#settings", class: view && view.kind === "settings" ? "on" : null }, el("span", { text: "Data retention" })));
  const main = el("main", {});
  app.replaceChildren(el("div", { class: "layout" }, aside, main));
  if (!view) { main.append(el("p", { class: "empty", text: "Create a bucket to see its counts here." })); return; }
  if (view.kind === "settings") {
    stopLive();
    loadSeq++;
    main.append(el("div", { class: "title" }, el("h1", { text: "Data retention" })),
      retentionForm("/v1/settings/retention", "global"));
    return;
  }
  load(main);
}

const STEP_MS = { "15m": 900000, "1h": 3600000, "1d": 86400000 };

const TIER_ROWS = [
  ["raw", "Raw events", "Each event as sent, for the recent-events list."],
  ["5m", "5-minute counts", "Charts at 15-minute detail."],
  ["1h", "Hourly counts", "Charts at hourly detail."],
  ["1d", "Daily counts", "Charts at daily detail."],
];
const TIER_NAMES = { "5m": "5-minute", "1h": "hourly", "1d": "daily" };
function days(v) { return v === null ? "forever" : v === 0 ? "not kept" : v + (v === 1 ? " day" : " days"); }

/**
 * Edits one level of retention settings. A tier left on "Inherit" takes the value from the level
 * above (built-in default, then global, then project, then bucket).
 */
function retentionForm(url, level) {
  const box = el("div", { class: "retform" }, el("p", { text: "Loading…" }));
  const above = { global: "built-in default", project: "global setting", bucket: "projects or global setting" }[level];
  const show = (data) => {
    const inputs = {};
    const rows = TIER_ROWS.map(([tier, name, hint]) => {
      const saved = data.retention[tier];
      const mode = saved === undefined ? "inherit" : saved === null ? "forever" : "days";
      const n = el("input", { type: "number", min: tier === "raw" ? "0" : "1", max: "3650", step: "1", value: mode === "days" ? String(saved) : String(data.inherited[tier] ?? 365), hidden: mode !== "days" });
      const sel = el("select", { onchange: () => { n.hidden = sel.value !== "days"; } },
        el("option", { value: "inherit", selected: mode === "inherit", text: "Inherit (" + days(data.inherited[tier]) + ")" }),
        el("option", { value: "days", selected: mode === "days", text: "Days" }),
        el("option", { value: "forever", selected: mode === "forever", text: "Forever" }));
      inputs[tier] = { sel, n };
      return el("tr", {},
        el("td", {}, el("div", { text: name }), el("div", { class: "eff", text: hint })),
        el("td", {}, sel, n),
        el("td", { class: "eff", text: days(data.effective[tier]) }));
    });
    const msg = el("span", { class: "msg" });
    const save = el("button", { class: "btn primary", type: "submit", text: "Save" });
    const form = el("form", { onsubmit: async (e) => {
      e.preventDefault();
      const body = {};
      for (const [tier, { sel, n }] of Object.entries(inputs)) {
        if (sel.value === "forever") body[tier] = null;
        else if (sel.value === "days") body[tier] = Number(n.value);
      }
      save.disabled = true;
      msg.className = "msg";
      msg.textContent = "Saving…";
      try {
        show(await api(url, "PUT", body));
      } catch (x) {
        if (fail(x)) return;
        save.disabled = false;
        msg.className = "msg bad";
        msg.textContent = x.message;
      }
    } },
      el("div", { class: "tablewrap" }, el("table", {},
        el("thead", {}, el("tr", {}, el("th", { text: "Data" }), el("th", { text: "Keep" }), el("th", { text: "In effect" }))),
        el("tbody", {}, rows))),
      el("div", { class: "row" }, save, msg));
    const notes = [
      el("p", { text: "Inherit takes the " + above + ". A coarser tier is never kept shorter than a finer one; charts of older ranges use the finest tier still kept." }),
    ];
    if (level === "bucket" && data.projects && data.projects.length > 1) {
      notes.push(el("p", { text: "This bucket is in " + data.projects.length + " projects (" + data.projects.join(", ") + "); it inherits the longest setting of each tier." }));
    }
    box.replaceChildren(...notes, form);
  };
  api(url).then(show, (x) => { if (!fail(x)) box.replaceChildren(el("p", { class: "err", text: x.message })); });
  return box;
}

/** Adds (sign 1) or removes (sign -1) counts and works the rates out again. */
function mix(p, it, sign) {
  p.total += sign * it.total; p.ok += sign * it.ok; p.fail += sign * it.fail;
  p.valueSum += sign * it.valueSum; p.valueCount += sign * it.valueCount;
  p.successRate = p.ok + p.fail ? p.ok / (p.ok + p.fail) : null;
  p.valueAvg = p.valueCount ? p.valueSum / p.valueCount : null;
}
function emptyPoint(t) {
  return { start: new Date(t).toISOString(), total: 0, ok: 0, fail: 0, successRate: null, valueSum: 0, valueCount: 0, valueAvg: null };
}
/** Puts a pushed 5-minute count into its point, sliding the window forward when time has moved on. */
function addToSeries(series, it, step) {
  const pts = series.points;
  if (!pts.length || it.slot < Date.parse(pts[0].start)) return;
  let last = Date.parse(pts[pts.length - 1].start);
  while (it.slot >= last + step) {
    last += step;
    pts.push(emptyPoint(last));
    mix(series.summary, pts.shift(), -1);
  }
  const i = Math.floor((it.slot - Date.parse(pts[0].start)) / step);
  if (i < 0 || i >= pts.length) return;
  mix(pts[i], it, 1);
  mix(series.summary, it, 1);
}

let live = null;
function stopLive() {
  if (!live) return;
  live.closed = true;
  clearInterval(live.ping);
  for (const s of live.sockets) { s.onclose = null; try { s.close(1000); } catch {} }
  live = null;
}
/** One WebSocket per bucket. Any drop closes them all and reconnects with a fresh ticket. */
function startLive(buckets, onItems, onStatus, onResync) {
  stopLive();
  // The handlers are swapped by a reload that keeps the sockets open.
  const L = { closed: false, sockets: [], retry: 0, waiting: false, ping: null, key: buckets.join(","), state: "connecting", onItems, onStatus, onResync };
  live = L;
  const retry = () => {
    if (L.closed || L.waiting) return;
    L.waiting = true;
    L.setStatus("reconnecting");
    for (const s of L.sockets) { s.onclose = null; try { s.close(); } catch {} }
    L.sockets = [];
    setTimeout(() => { L.waiting = false; connect(true); }, Math.min(30000, 1000 * 2 ** L.retry++));
  };
  const connect = async (again) => {
    if (L.closed) return;
    let ticket;
    try {
      const res = await fetch("/v1/live/tickets", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ buckets }) });
      if (res.status === 401) { stopLive(); fail(new Unauthorized()); return; }
      if (!res.ok) throw new Error("ticket");
      ticket = (await res.json()).ticket;
    } catch { retry(); return; }
    if (L.closed) return;
    const proto = location.protocol === "https:" ? "wss://" : "ws://";
    let ready = 0;
    L.sockets = buckets.map((b) => {
      const s = new WebSocket(proto + location.host + "/v1/buckets/" + encodeURIComponent(b) + "/live?ticket=" + encodeURIComponent(ticket));
      s.onmessage = (e) => {
        if (L.closed || e.data === "pong") return;
        const m = safeJson(e.data);
        if (m.type === "ready" && ++ready === buckets.length) {
          L.retry = 0;
          L.setStatus("live");
          if (again) L.onResync();
        } else if (m.type === "events") L.onItems(b, m.items || []);
      };
      s.onclose = () => retry();
      return s;
    });
  };
  L.ping = setInterval(() => { for (const s of L.sockets) if (s.readyState === 1) s.send("ping"); }, 30000);
  L.setStatus = (st) => { L.state = st; L.onStatus(st); };
  L.setStatus("connecting");
  connect(false);
}

/**
 * Loads and draws the current view. A quiet load redraws in place; with keepLive it also keeps
 * the open sockets, for a refresh that live events asked for.
 */
async function load(main, quiet, keepLive) {
  const seq = ++loadSeq;
  const v = view;
  const base = v.kind === "project" ? "/v1/projects/" : "/v1/buckets/";
  const root = base + encodeURIComponent(v.name);
  const meta = v.kind === "project" ? side.projects.find((p) => p.name === v.name) : null;
  if (!quiet) { stopLive(); nums = new Map(); main.replaceChildren(el("p", { class: "empty", text: "Loading…" })); }
  const q = new URLSearchParams({ range: prefs.range, interval: RANGES[prefs.range], tz: tz() });
  if (v.event) q.set("name", v.event);
  if (v.kind === "project") q.set("by", "bucket");
  const nq = new URLSearchParams({ range: prefs.range, limit: "200" });
  let series, names, perEvent = [];
  try {
    [series, names] = await Promise.all([api(root + "/series?" + q), api(root + "/names?" + nq)]);
    // With every event selected, also chart the busiest events one by one.
    if (!v.event && names.names.length > 1) {
      const top = names.names.slice(0, MAX_EVENT_CHARTS);
      const each = await Promise.all(top.map((n) => {
        const eq = new URLSearchParams(q);
        eq.set("name", n.name);
        eq.delete("by");
        return api(root + "/series?" + eq);
      }));
      perEvent = top.map((n, i) => ({ name: n.name, series: each[i] }));
    }
  } catch (x) {
    if (seq !== loadSeq) return;
    if (!fail(x)) main.replaceChildren(el("p", { class: "err", text: x.message }));
    return;
  }
  if (seq !== loadSeq) return;
  const d = { series, names: names.names, perEvent };
  // Older ranges may come back coarser than asked when finer counts are no longer kept.
  const daily = series.interval === "1d";
  const step = STEP_MS[series.interval] || STEP_MS[RANGES[prefs.range]];

  const select = (value, options, onchange) => el("select", { onchange: (e) => onchange(e.target.value) },
    Object.entries(options).map(([k, text]) => el("option", { value: k, selected: k === value, text })));
  const events = { "": "All events" };
  for (const n of d.names) events[n.name] = n.name;
  if (v.event && !(v.event in events)) events[v.event] = v.event;
  const ranges = { "24h": "Last 24 hours", "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days" };
  const status = el("span", { class: "live", text: "Connecting…" });

  const header = [
    el("div", { class: "title" }, el("h1", { text: v.name }), el("span", { class: "kind", text: v.kind })),
    meta ? el("div", { class: "chips" }, meta.buckets.length ? meta.buckets.map((b) => el("a", { class: "chip", href: "#b/" + encodeURIComponent(b), text: b })) : el("span", { class: "sub", text: "This project has no buckets." })) : el("div", { class: "chips" }),
    el("div", { class: "controls" },
      el("label", {}, "Event", select(v.event, events, (val) => { v.event = val; load(main); })),
      d.series.type === "gauge"
        ? el("label", { title: "A gauge shows its latest value" }, "Metric", el("select", { disabled: true }, el("option", { text: LABELS.lastValue })))
        : el("label", {}, "Metric", select(prefs.metric, METRICS, (val) => { prefs.metric = val; savePrefs(); load(main); })),
      el("label", {}, "Range", select(prefs.range, ranges, (val) => { prefs.range = val; savePrefs(); load(main); })),
      status),
  ];
  if (series.interval !== RANGES[prefs.range]) {
    header.push(el("p", { class: "note", text: "Shown in " + TIER_NAMES[series.resolution] + " points: finer counts for this range are no longer kept." }));
  }
  const box = el("div", {});
  // Kept on the view so a live refresh does not close the form or drop edits in progress.
  const ret = v.ret || (v.ret = el("details", { class: "ret", ontoggle: () => {
    if (ret.open && ret.children.length === 1) ret.append(retentionForm(root + "/retention", v.kind));
  } }, el("summary", { text: "Data retention" })));

  const render = () => {
    const what = v.event || "All events";
    const body = [card("main", v.kind === "project" ? what + " · all buckets" : what, d.series, prefs.metric, daily, 220)];
    const gauge = d.series.type === "gauge";
    if (d.perEvent.length) {
      const more = d.names.length - d.perEvent.length;
      body.push(el("h2", { class: "section", text: "By event" + (more > 0 ? " · top " + d.perEvent.length + " of " + d.names.length : "") }));
      body.push(el("div", { class: "grid" }, d.perEvent.map((e) => {
        const c = card("ev:" + e.name, e.name, e.series, prefs.metric, daily);
        c.classList.add("pick");
        c.title = "Show only " + e.name;
        c.addEventListener("click", () => { v.event = e.name; load(main); });
        return c;
      })));
    }
    if (d.series.byBucket && d.series.byBucket.length > 1) {
      body.push(el("h2", { class: "section", text: "By bucket" + (v.event ? " · " + v.event : "") }));
      body.push(el("div", { class: "grid" }, d.series.byBucket.map((b) => card("bk:" + b.bucket, b.bucket, b, prefs.metric, daily, 140, gauge))));
    }
    // A gauge has one number that matters, its latest reading; counts of its reports would mislead.
    const anyGauge = d.names.some((n) => n.type === "gauge");
    const rows = d.names.map((n) => {
      const g = n.type === "gauge";
      const cell = (k, value, metric) => el("td", { class: "n" }, g ? "—" : num("r:" + n.name + ":" + k, value, metric));
      return el("tr", { class: n.name === v.event ? "on" : null, onclick: () => { v.event = n.name === v.event ? "" : n.name; load(main); } },
        el("td", {}, n.name, g ? el("span", { class: "tag", text: "gauge", title: "Shows its latest value" }) : null),
        anyGauge ? el("td", { class: "n" }, g ? num("r:" + n.name + ":last", n.lastValue, "lastValue") : "—") : null,
        cell("total", n.total, "total"),
        cell("ok", n.ok, "ok"),
        cell("fail", n.fail, "fail"),
        cell("rate", n.successRate, "successRate"),
        cell("avg", n.valueCount ? n.valueAvg : null, "valueAvg"),
        el("td", { text: new Date(n.lastSeen).toLocaleString() }));
    });
    const heads = ["Event", ...(anyGauge ? ["Latest"] : []), "Total", "OK", "Failed", "Success", "Avg value", "Last seen"];
    body.push(rows.length
      ? el("div", { class: "tablewrap" }, el("table", {},
          el("thead", {}, el("tr", {}, heads.map((h, i) => el("th", { class: i && i < heads.length - 1 ? "n" : null, text: h })))),
          el("tbody", {}, rows)))
      : el("p", { class: "empty", text: "No events in this range." }));
    box.replaceChildren(...body);
    if (box.isConnected) flushNums();
  };
  render();
  main.replaceChildren(...header, box, ret);
  flushNums();

  // Live: counts pushed by each bucket go into the data above and the charts redraw.
  let frame = 0;
  let refresh = 0;
  const isGauge = (it) => it.type === "gauge" || d.names.some((n) => n.name === it.name && n.type === "gauge");
  const onItems = (bucket, items) => {
    if (seq !== loadSeq) return;
    for (const it of items) {
      // A project adds its buckets' latest readings up, which a push from one bucket cannot redo
      // on its own; fetch again, and the numbers roll to the new values.
      if (isGauge(it)) {
        if (!refresh) refresh = setTimeout(() => { if (seq === loadSeq) load(main, true, true); }, 250);
        continue;
      }
      if (!v.event || v.event === it.name) {
        addToSeries(d.series, it, step);
        const bb = d.series.byBucket && d.series.byBucket.find((x) => x.bucket === bucket);
        if (bb) addToSeries(bb, it, step);
      }
      const pe = d.perEvent.find((e) => e.name === it.name);
      if (pe) addToSeries(pe.series, it, step);
      let row = d.names.find((n) => n.name === it.name);
      if (!row) { row = Object.assign({ name: it.name, lastSeen: new Date(it.last).toISOString() }, emptyPoint(0)); delete row.start; d.names.push(row); }
      mix(row, it, 1);
      if (it.last > Date.parse(row.lastSeen)) row.lastSeen = new Date(it.last).toISOString();
    }
    d.names.sort((a, b) => b.total - a.total);
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (seq === loadSeq) render(); });
  };
  const onStatus = (st) => {
    status.className = st === "live" ? "live on" : "live";
    status.textContent = st === "live" ? "Live" : st === "reconnecting" ? "Reconnecting…" : "Connecting…";
    status.title = st === "live" ? "New events appear as they arrive" : "";
  };
  const known = new Set(side.buckets.map((b) => b.name));
  const buckets = (meta ? meta.buckets : [v.name]).filter((b) => known.has(b));
  const onResync = () => load(main, true);
  if (!buckets.length) status.remove();
  else if (keepLive && live && live.key === buckets.join(",")) {
    Object.assign(live, { onItems, onStatus, onResync });
    onStatus(live.state);
  } else startLive(buckets, onItems, onStatus, onResync);
}

signout.addEventListener("click", () => { stopLive(); write(STORE, null); token = null; side = null; view = null; showLogin(""); });
addEventListener("hashchange", route);
if (token) start(); else showLogin("");
</script>
</body>
</html>`;
}
