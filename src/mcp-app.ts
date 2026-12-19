/**
 * The chart view MCP clients show next to a tool result (MCP Apps, `ui://` resources).
 *
 * A client that supports MCP Apps reads this HTML once, renders it in a sandboxed frame and posts
 * each tool result to it over the MCP Apps postMessage protocol (`ui/initialize`, then
 * `ui/notifications/tool-result`). The view draws from `structuredContent` alone and makes no
 * network requests. Clients without MCP Apps ignore it and use the JSON text as before.
 *
 * The script is inline and must not contain backticks or template placeholders.
 */
export const CHART_URI = "ui://opencounter/chart.html";
export const MCP_APP_MIME = "text/html;profile=mcp-app";

export const CHART_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenCounter</title>
<style>
:root{--bg:#FFFFFF;--line:#E3E6E4;--grid:#EEF0EF;--ink:#111614;--ink2:#3B4541;--muted:#6E7873;--ok:#12A36E;--fail:#E5533D;--other:#C9D0CC;--gauge:#5B7BE0;--track:#F0F2F1;--up:#0E7A53;--down:#B23A28;color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#161A19;--line:#2B3230;--grid:#1F2423;--ink:#E6EAE8;--ink2:#C3CAC7;--muted:#8E9894;--ok:#2FBF86;--fail:#F06A55;--other:#47504C;--gauge:#7D97EC;--track:#232A27;--up:#4FD39E;--down:#F28B7A;color-scheme:dark}}
:root[data-theme=dark]{--bg:#161A19;--line:#2B3230;--grid:#1F2423;--ink:#E6EAE8;--ink2:#C3CAC7;--muted:#8E9894;--ok:#2FBF86;--fail:#F06A55;--other:#47504C;--gauge:#7D97EC;--track:#232A27;--up:#4FD39E;--down:#F28B7A;color-scheme:dark}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--ink);font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
#app{padding:14px 16px 12px}
.head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:10px}
.title{font-weight:600;font-size:14px;overflow-wrap:anywhere}.sub{color:var(--muted);font-size:12px;white-space:nowrap}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;margin-bottom:12px}
.kpi{border:1px solid var(--line);border-radius:6px;padding:8px 10px}.kpi .l{color:var(--muted);font-size:11.5px}.kpi .v{font-size:18px;font-weight:600;margin-top:2px}.kpi .d{font-size:11.5px;margin-top:2px;color:var(--muted)}
.d.up{color:var(--up)}.d.down{color:var(--down)}
.legend{display:flex;gap:14px;color:var(--ink2);font-size:12px;margin:0 0 6px}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;vertical-align:-1px}
.plot{position:relative}svg{display:block;width:100%;overflow:visible}
.axis{fill:var(--muted);font-size:10.5px}.gl{stroke:var(--grid);stroke-width:1}.base{stroke:var(--line);stroke-width:1}
.tip{position:absolute;pointer-events:none;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:6px 8px;font-size:12px;box-shadow:0 4px 14px rgba(0,0,0,.12);white-space:nowrap;display:none;z-index:2}
.tip b{font-weight:600}.tip .r{display:flex;justify-content:space-between;gap:14px;color:var(--ink2)}
table{width:100%;border-collapse:collapse}td{padding:5px 0;border-top:1px solid var(--grid);vertical-align:middle}tr:first-child td{border-top:0}
td.n{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;padding-right:10px;max-width:40%;overflow-wrap:anywhere}td.v{text-align:right;padding-left:10px;white-space:nowrap;color:var(--ink2)}td.b{width:45%}
.bar{display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--track);gap:2px}.bar span{display:block;height:100%}
.empty{color:var(--muted);padding:18px 0;text-align:center}
.foot{color:var(--muted);font-size:11.5px;margin-top:8px}
</style></head><body><div id="app"><div class="empty">Waiting for data…</div></div>
<script>
(function () {
  var app = document.getElementById("app");
  var nextId = 1, pending = {};
  function post(msg) { window.parent.postMessage(msg, "*"); }
  function request(method, params) {
    var id = nextId++;
    post({ jsonrpc: "2.0", id: id, method: method, params: params });
    return new Promise(function (resolve) { pending[id] = resolve; });
  }
  function notify(method, params) { post({ jsonrpc: "2.0", method: method, params: params || {} }); }
  function setTheme(ctx) {
    if (ctx && (ctx.theme === "light" || ctx.theme === "dark")) document.documentElement.setAttribute("data-theme", ctx.theme);
  }
  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id !== undefined && pending[m.id]) { var f = pending[m.id]; delete pending[m.id]; f(m.result || {}); return; }
    if (m.method === "ui/notifications/tool-result") render(m.params);
    else if (m.method === "ui/notifications/host-context-changed") setTheme(m.params);
    else if (m.method === "ui/resource-teardown" && m.id !== undefined) post({ jsonrpc: "2.0", id: m.id, result: {} });
  });
  request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "OpenCounter chart", version: "1.0.0" }, appCapabilities: {} })
    .then(function (r) { setTheme(r.hostContext); notify("ui/notifications/initialized"); });
  // ChatGPT exposes the result on window.openai as well.
  if (window.openai && window.openai.toolOutput) render({ structuredContent: window.openai.toolOutput });

  var lastH = 0;
  function reportSize() {
    var h = Math.ceil(document.documentElement.getBoundingClientRect().height);
    if (h !== lastH) { lastH = h; notify("ui/notifications/size-changed", { height: h }); }
  }
  if (window.ResizeObserver) new ResizeObserver(reportSize).observe(document.documentElement);

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    for (var k in attrs || {}) { if (k === "text") n.textContent = attrs[k]; else n.setAttribute(k, attrs[k]); }
    (kids || []).forEach(function (c) { if (c) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return n;
  }
  function svgEl(tag, attrs) {
    var n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (var k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }
  function num(v) {
    if (v === null || v === undefined) return "–";
    var a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(a >= 1e10 ? 0 : 1) + "B";
    if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + "M";
    if (a >= 1e4) return (v / 1e3).toFixed(a >= 1e5 ? 0 : 1) + "k";
    if (Number.isInteger(v)) return v.toLocaleString("en-US");
    return (Math.round(v * 100) / 100).toLocaleString("en-US");
  }
  function pct(v) { return v === null || v === undefined ? "–" : (Math.round(v * 1000) / 10) + "%"; }
  function pct100(v) { return v === null || v === undefined ? "–" : (Math.round(v * 10) / 10) + "%"; }
  function durationMs(v) {
    if (v === null || v === undefined) return "–";
    if (v < 1000) return Math.round(v) + " ms";
    var seconds = v / 1000;
    if (seconds < 60) return (Math.round(seconds * 10) / 10) + " s";
    var minutes = seconds / 60;
    if (minutes < 60) return (Math.round(minutes * 10) / 10) + " min";
    return (Math.round(minutes / 6) / 10) + " h";
  }
  function when(iso, daily) {
    var d = new Date(iso);
    var mo = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()];
    if (daily) return mo + " " + d.getDate();
    return mo + " " + d.getDate() + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }
  function span(from, to) { return from && to ? when(from, true) + " – " + when(to, true) : ""; }
  function head(title, sub) { return el("div", { class: "head" }, [el("div", { class: "title", text: title }), el("div", { class: "sub", text: sub || "" })]); }
  function kpi(label, value, d, cls) {
    return el("div", { class: "kpi" }, [el("div", { class: "l", text: label }), el("div", { class: "v", text: value }), d ? el("div", { class: "d " + (cls || ""), text: d }) : null]);
  }

  function render(result) {
    var s = result && result.structuredContent;
    app.textContent = "";
    if (!s || typeof s !== "object") { app.appendChild(el("div", { class: "empty", text: "No chart for this result." })); return; }
    if (Array.isArray(s.points) && s.summary) series(s);
    else if (s.current && s.previous && s.change) compare(s);
    else if (s.measurement && s.dimension === "path" && Array.isArray(s.series) && Array.isArray(s.rows) && s.summary) engagement(s);
    else if (s.goal && s.summary && typeof s.summary.conversions === "number" && Array.isArray(s.rows)) conversion(s);
    else if (Array.isArray(s.series) && Array.isArray(s.rows) && s.summary) rows(
      "Web report" + (s.dimensions && s.dimensions.length ? " by " + s.dimensions.join(", ") : ""),
      span(s.from, s.to),
      (s.rows.length ? s.rows.map(function (r) {
        return { label: Object.keys(r.dimensions || {}).map(function (k) { return r.dimensions[k]; }).join(" · "), total: typeof r.pageviews === "number" ? r.pageviews : (r.visitors || 0), ok: 0, fail: 0, rate: null, uniques: r.visitors };
      }) : [{ label: "All page views", total: typeof s.summary.pageviews === "number" ? s.summary.pageviews : (s.summary.visitors || 0), ok: 0, fail: 0, rate: null, uniques: s.summary.visitors }]),
      "count"
    );
    else if (Array.isArray(s.rows)) rows("Breakdown of " + s.name + " by " + s.by, span(s.from, s.to), s.rows.map(function (r) {
      return { label: r.key === null ? "(none)" : String(r.key), total: r.total, ok: r.ok, fail: r.fail, rate: r.successRate, uniques: r.uniques };
    }), s.by === "reason" ? "count" : "split");
    else if (Array.isArray(s.events)) rows("Success rate by event", span(s.from, s.to), s.events.map(function (r) {
      return { label: r.name, total: r.total, ok: r.ok, fail: r.fail, rate: r.successRate };
    }), "split");
    else if (Array.isArray(s.names)) rows("Events", span(s.from, s.to), s.names.map(function (r) {
      return { label: r.name, total: r.total, ok: r.ok, fail: r.fail, rate: r.successRate };
    }), "count");
    else app.appendChild(el("div", { class: "empty", text: "No chart for this result." }));
    reportSize();
  }

  function series(s) {
    var gauge = s.type === "gauge";
    var pts = s.points, sum = s.summary, daily = s.interval === "1d";
    var tagged = !gauge && pts.some(function (p) { return p.ok + p.fail > 0; });
    app.appendChild(head(gauge ? "Latest value" : "Total over time", span(s.from, s.to) + " · " + s.interval));
    var k = el("div", { class: "kpis" });
    if (gauge) { k.appendChild(kpi("Latest", num(sum.lastValue))); k.appendChild(kpi("Average", num(sum.valueAvg))); k.appendChild(kpi("Readings", num(sum.total))); }
    else {
      k.appendChild(kpi("Total", num(sum.total)));
      if (sum.successRate !== null) { k.appendChild(kpi("Success rate", pct(sum.successRate))); k.appendChild(kpi("Failed", num(sum.fail))); }
      if (sum.valueAvg !== null) k.appendChild(kpi("Avg value", num(sum.valueAvg)));
    }
    app.appendChild(k);
    if (!pts.length) { app.appendChild(el("div", { class: "empty", text: "No points in this range." })); return; }
    if (tagged) app.appendChild(el("div", { class: "legend" }, [
      el("span", {}, [el("i", { style: "background:var(--ok)" }), "Succeeded"]),
      el("span", {}, [el("i", { style: "background:var(--fail)" }), "Failed"]),
      el("span", {}, [el("i", { style: "background:var(--other)" }), "Untagged"])
    ]));
    var plot = el("div", { class: "plot" }), tip = el("div", { class: "tip" });
    plot.appendChild(tip);
    app.appendChild(plot);
    var W = Math.max(280, plot.clientWidth || app.clientWidth - 32), H = 180, L = 40, R = 6, T = 8, B = 22;
    var vals = pts.map(function (p) { return gauge ? p.lastValue : p.total; });
    var max = 0, min = 0;
    vals.forEach(function (v) { if (v !== null && v > max) max = v; if (gauge && v !== null && v < min) min = v; });
    if (max === min) max = min + 1;
    var stp = niceStep((max - min) / 4, !gauge), nice = min + stp * Math.ceil((max - min) / stp), lines = Math.round((nice - min) / stp);
    var y = function (v) { return T + (H - T - B) * (1 - (v - min) / (nice - min)); };
    var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, height: H, role: "img", "aria-label": (gauge ? "Latest value" : "Total") + " over time" });
    for (var g = 0; g <= lines; g++) {
      var gv = min + stp * g, gy = y(gv);
      svg.appendChild(svgEl("line", { x1: L, x2: W - R, y1: gy, y2: gy, class: g === 0 ? "base" : "gl" }));
      var t = svgEl("text", { x: L - 6, y: gy + 3.5, "text-anchor": "end", class: "axis" }); t.textContent = num(gv); svg.appendChild(t);
    }
    var n = pts.length, step = (W - L - R) / n, bw = Math.max(1, Math.min(18, step - 2));
    var x = function (i) { return L + step * i + step / 2; };
    if (gauge) {
      var d = "", started = false;
      pts.forEach(function (p, i) { if (p.lastValue === null) { started = false; return; } d += (started ? "L" : "M") + x(i).toFixed(1) + " " + y(p.lastValue).toFixed(1); started = true; });
      svg.appendChild(svgEl("path", { d: d, fill: "none", stroke: "var(--gauge)", "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    } else {
      pts.forEach(function (p, i) {
        var segs = tagged ? [[p.ok, "var(--ok)"], [p.fail, "var(--fail)"], [p.total - p.ok - p.fail, "var(--other)"]] : [[p.total, "var(--gauge)"]];
        var base = y(0), live = segs.filter(function (sg) { return sg[0] > 0; });
        live.forEach(function (sg, j) {
          var h = (H - T - B) * sg[0] / (nice - min);
          var gap = j < live.length - 1 && h > 3 ? 1 : 0;
          var yTop = base - h;
          var r = j === live.length - 1 ? Math.min(2, bw / 2, h) : 0;
          svg.appendChild(svgEl("path", { d: barPath(x(i) - bw / 2, yTop, bw, h - gap, r), fill: sg[1] }));
          base = yTop;
        });
      });
    }
    var tick = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((W - L) / 90))));
    for (var i = 0; i < n; i += tick) {
      var tx = svgEl("text", { x: x(i), y: H - 6, "text-anchor": "middle", class: "axis" }); tx.textContent = when(pts[i].start, daily); svg.appendChild(tx);
    }
    var cross = svgEl("line", { y1: T, y2: H - B, stroke: "var(--muted)", "stroke-dasharray": "2 3", visibility: "hidden" });
    svg.appendChild(cross);
    var hit = svgEl("rect", { x: L, y: 0, width: W - L - R, height: H, fill: "transparent" });
    svg.appendChild(hit);
    plot.appendChild(svg);
    function show(ev) {
      var box = svg.getBoundingClientRect(), sx = (ev.clientX - box.left) * W / box.width;
      var i = Math.max(0, Math.min(n - 1, Math.floor((sx - L) / step))), p = pts[i];
      cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
      tip.textContent = "";
      tip.appendChild(el("b", { text: when(p.start, daily) }));
      var lines = gauge ? [["Latest", num(p.lastValue)], ["Average", num(p.valueAvg)]] : [["Total", num(p.total)]];
      if (!gauge && p.ok + p.fail > 0) { lines.push(["Succeeded", num(p.ok)]); lines.push(["Failed", num(p.fail)]); lines.push(["Success rate", pct(p.successRate)]); }
      if (!gauge && p.valueAvg !== null) lines.push(["Avg value", num(p.valueAvg)]);
      lines.forEach(function (l) { tip.appendChild(el("div", { class: "r" }, [el("span", { text: l[0] }), el("span", { text: l[1] })])); });
      tip.style.display = "block";
      var px = x(i) * box.width / W, left = px + 12;
      if (left + tip.offsetWidth > box.width) left = px - tip.offsetWidth - 12;
      tip.style.left = Math.max(0, left) + "px"; tip.style.top = "8px";
    }
    function hide() { tip.style.display = "none"; cross.setAttribute("visibility", "hidden"); }
    hit.addEventListener("pointermove", show); hit.addEventListener("pointerleave", hide);
  }

  function barPath(x, y, w, h, r) {
    if (h <= 0) return "";
    return "M" + x + " " + (y + h) + "V" + (y + r) + "Q" + x + " " + y + " " + (x + r) + " " + y + "H" + (x + w - r) + "Q" + (x + w) + " " + y + " " + (x + w) + " " + (y + r) + "V" + (y + h) + "Z";
  }
  // A round grid step near v; counts never get a fractional step.
  function niceStep(v, whole) {
    var e = Math.pow(10, Math.floor(Math.log10(v))), f = v / e;
    var s = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * e;
    return whole ? Math.max(1, s) : s;
  }

  function compare(s) {
    app.appendChild(head(s.name ? "Compare " + s.name : "Compare all events", "Last range vs. the one before"));
    var a = s.current, b = s.previous, c = s.change, k = el("div", { class: "kpis" });
    var dt = c.totalPct === null ? ["was " + num(b.total), ""] : [(c.totalPct > 0 ? "+" : "") + pct(c.totalPct) + " (was " + num(b.total) + ")", c.totalPct === 0 ? "" : c.totalPct > 0 ? "up" : "down"];
    k.appendChild(kpi("Total", num(a.total), dt[0], dt[1]));
    if (a.successRate !== null || b.successRate !== null) {
      var sr = c.successRate;
      k.appendChild(kpi("Success rate", pct(a.successRate), sr === null ? "was " + pct(b.successRate) : (sr > 0 ? "+" : "") + (Math.round(sr * 1000) / 10) + " pts (was " + pct(b.successRate) + ")", sr === null || sr === 0 ? "" : sr > 0 ? "up" : "down"));
      k.appendChild(kpi("Failed", num(a.fail), (c.fail > 0 ? "+" : "") + num(c.fail) + " (was " + num(b.fail) + ")", c.fail === 0 ? "" : c.fail < 0 ? "up" : "down"));
    }
    if (a.valueAvg !== null || b.valueAvg !== null) k.appendChild(kpi("Avg value", num(a.valueAvg), "was " + num(b.valueAvg)));
    app.appendChild(k);
    app.appendChild(el("div", { class: "foot", text: "Now " + span(a.from, a.to) + " · before " + span(b.from, b.to) }));
  }

  function engagement(s) {
    var sum = s.summary;
    app.appendChild(head("Engagement by path", span(s.from, s.to)));
    var k = el("div", { class: "kpis" });
    k.appendChild(kpi("Page views", num(sum.pageviews)));
    k.appendChild(kpi("Measured", num(sum.measuredViews), pct100(sum.measuredCoverage) + " of page views"));
    k.appendChild(kpi("Avg visible", durationMs(sum.averageVisibleMs)));
    k.appendChild(kpi("Avg max depth", pct100(sum.averageMaxDepth)));
    app.appendChild(k);
    rows("", "", s.rows.map(function (r) {
      return {
        label: r.path,
        total: r.pageviews,
        ok: 0,
        fail: 0,
        rate: null,
        text: num(r.pageviews) + " PV · " + num(r.measuredViews) + " measured · " + durationMs(r.averageVisibleMs) + " visible · " + pct100(r.averageMaxDepth) + " depth"
      };
    }), "count", true);
  }

  function conversion(s) {
    var sum = s.summary, goal = s.goal || {};
    app.appendChild(head("Conversion goal: " + (goal.name || goal.id || "goal"), span(s.from, s.to)));
    var k = el("div", { class: "kpis" });
    k.appendChild(kpi("Conversions", num(sum.conversions)));
    k.appendChild(kpi("Converted visitors", num(sum.converted_visitors)));
    k.appendChild(kpi("Converted visits", num(sum.converted_visits)));
    k.appendChild(kpi("Visit conversion", pct(sum.visit_conversion_rate), num(sum.visit_conversion_rate_numerator) + " / " + num(sum.visit_conversion_rate_denominator) + " finalized visits"));
    app.appendChild(k);
    rows("", "", s.rows.map(function (r) {
      var label = Object.keys(r.dimensions || {}).map(function (key) { return r.dimensions[key]; }).join(" · ") || "All conversions";
      return {
        label: label,
        total: typeof r.conversions === "number" ? r.conversions : 0,
        ok: 0,
        fail: 0,
        rate: null,
        text: num(r.conversions) + " conversions · " + num(r.converted_visits) + "/" + num(r.visits) + " visits · " + pct(r.visit_conversion_rate) + " visit conversion"
      };
    }), "count", true);
    var boundary = [];
    if (sum.orphaned_conversions) boundary.push(num(sum.orphaned_conversions) + " without visit evidence");
    if (sum.cross_boundary_conversions) boundary.push(num(sum.cross_boundary_conversions) + " crossing the start boundary");
    if (sum.unfinalized_visit_conversions) boundary.push(num(sum.unfinalized_visit_conversions) + " in unfinalized visits");
    if (boundary.length) app.appendChild(el("div", { class: "foot", text: "Boundary detail: " + boundary.join(" · ") }));
  }

  function rows(title, sub, list, mode, skipHead) {
    if (!skipHead) app.appendChild(head(title, sub));
    if (!list.length) { app.appendChild(el("div", { class: "empty", text: "Nothing in this range." })); return; }
    var max = 0;
    list.forEach(function (r) { if (r.total > max) max = r.total; });
    var shown = list.slice(0, 25), tb = el("tbody");
    var split = mode === "split" || list.some(function (r) { return r.ok + r.fail > 0; });
    shown.forEach(function (r) {
      var bar = el("div", { class: "bar", title: r.label });
      if (split && r.ok + r.fail > 0 && mode === "split") {
        bar.appendChild(el("span", { style: "flex:" + r.ok + ";background:var(--ok)" }));
        if (r.fail) bar.appendChild(el("span", { style: "flex:" + r.fail + ";background:var(--fail)" }));
      } else {
        bar.style.background = "transparent";
        bar.appendChild(el("span", { style: "width:" + Math.max(1, r.total / (max || 1) * 100) + "%;background:var(--gauge);border-radius:4px" }));
      }
      var value = r.text !== undefined ? r.text : mode === "split" ? pct(r.rate) + " · " + num(r.fail) + " failed" : num(r.total) + (r.rate !== null && r.rate !== undefined ? " · " + pct(r.rate) : "");
      if (typeof r.uniques === "number") value += " · " + num(r.uniques) + " visitors";
      tb.appendChild(el("tr", {}, [el("td", { class: "n", text: r.label }), el("td", { class: "b" }, [bar]), el("td", { class: "v", text: value })]));
    });
    if (mode === "split") app.appendChild(el("div", { class: "legend" }, [
      el("span", {}, [el("i", { style: "background:var(--ok)" }), "Succeeded"]),
      el("span", {}, [el("i", { style: "background:var(--fail)" }), "Failed"])
    ]));
    app.appendChild(el("table", {}, [tb]));
    if (list.length > shown.length) app.appendChild(el("div", { class: "foot", text: (list.length - shown.length) + " more not shown" }));
  }
})();
</script></body></html>`;
