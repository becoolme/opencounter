import { DAY, INTERVALS, type Interval, type SeriesResult } from "./store";

/**
 * What an embedded chart plots for each point. `total` is the sum of increments and `submissionCount`
 * the unweighted accepted-entry count; `lastValue` is the default for a gauge and `submissionCount` for all events.
 */
export const METRICS = ["total", "submissionCount", "ok", "fail", "successRate", "valueAvg", "valueSum", "lastValue"] as const;
export type Metric = (typeof METRICS)[number];

export interface EmbedOptions {
  series: SeriesResult;
  name: string | null;
  /** Null picks `lastValue` for a gauge and `total` otherwise. */
  metric: Metric | null;
  type: "line" | "bar";
  theme: "auto" | "light" | "dark";
  transparent: boolean;
  title: string | null;
  /** 6 hex digits, no `#`. */
  color: string | null;
  /** Seconds between reloads; 0 turns reloading off. */
  refresh: number;
  showSummary: boolean;
  offsetMinutes: number;
  rangeLabel: string;
}

const METRIC_LABEL: Record<Metric, string> = {
  total: "total",
  submissionCount: "events",
  ok: "succeeded",
  fail: "failed",
  successRate: "success rate",
  valueAvg: "average value",
  valueSum: "value sum",
  lastValue: "latest value",
};

const INTERVAL_LABEL: Record<Interval, string> = { "5m": "5 min", "15m": "15 min", "30m": "30 min", "1h": "hourly", "1d": "daily" };

/** The value a point shows for a metric; null leaves a gap (no events with `ok` or `value`). */
function pick(c: SeriesResult["summary"], metric: Metric): number | null {
  if (metric === "successRate") return c.successRate === null ? null : c.successRate * 100;
  if (metric === "submissionCount") return typeof c.submissionCount === "number" && Number.isFinite(c.submissionCount) ? c.submissionCount : null;
  return c[metric];
}

function format(v: number | null, metric: Metric): string {
  if (v === null) return "–";
  if (metric === "successRate") return `${v >= 99.95 || v === 0 ? v.toFixed(0) : v.toFixed(1)}%`;
  if (Math.abs(v) >= 1000) return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(v);
  return Number.isInteger(v) ? String(v) : v.toFixed(v < 10 ? 2 : 1);
}

/** A round number at or above `v`, so axis ticks land on readable values. */
function niceMax(v: number, integer: boolean): number {
  if (!(v > 0)) return integer ? 4 : 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (v <= m * mag) return integer ? Math.max(4, Math.ceil(m * mag)) : m * mag;
  }
  return 10 * mag;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Local wall-clock parts in the chart's UTC offset. */
function local(isoTime: string, offsetMinutes: number) {
  const d = new Date(Date.parse(isoTime) + offsetMinutes * 60_000);
  return {
    date: `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`,
    full: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`,
  };
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function offsetLabel(minutes: number): string {
  if (minutes === 0) return "UTC";
  const a = Math.abs(minutes);
  return `UTC${minutes < 0 ? "−" : "+"}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

export function renderEmbed(o: EmbedOptions): string {
  const { series } = o;
  const metric: Metric = o.metric ?? (series.type === "gauge" ? "lastValue" : o.name === null ? "submissionCount" : "total");
  const points = series.points;
  const n = points.length;
  const values = points.map((p) => pick(p, metric));
  const integer = metric === "total" || metric === "submissionCount" || metric === "ok" || metric === "fail";
  const top = metric === "successRate" ? 100 : niceMax(Math.max(0, ...values.map((v) => v ?? 0)), integer);
  const W = 1000;
  const H = 1000;
  const step = W / Math.max(n, 1);
  const y = (v: number) => H - (Math.max(0, v) / top) * H;

  let marks = "";
  if (o.type === "bar") {
    const gap = Math.min(step * 0.2, 6);
    values.forEach((v, i) => {
      if (v === null || v <= 0) return;
      marks += `<rect class="bar" x="${(i * step + gap / 2).toFixed(2)}" y="${y(v).toFixed(2)}" width="${Math.max(step - gap, 0.5).toFixed(2)}" height="${(H - y(v)).toFixed(2)}"/>`;
    });
  } else {
    // Gaps (null) split the line into segments.
    const segments: [number, number][][] = [];
    let current: [number, number][] = [];
    values.forEach((v, i) => {
      if (v === null) {
        if (current.length) segments.push(current);
        current = [];
      } else current.push([(i + 0.5) * step, y(v)]);
    });
    if (current.length) segments.push(current);
    for (const seg of segments) {
      const line = seg.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(2)} ${py.toFixed(2)}`).join("");
      const first = seg[0]!;
      const last = seg[seg.length - 1]!;
      if (seg.length > 1) marks += `<path class="area" d="${line}L${last[0].toFixed(2)} ${H}L${first[0].toFixed(2)} ${H}Z"/>`;
      marks += `<path class="line" d="${line}"/>`;
      if (seg.length === 1) marks += `<path class="line dot" d="M${first[0].toFixed(2)} ${first[1].toFixed(2)}h0.01"/>`;
    }
  }

  // Invisible full-height columns carry the hover text for each point.
  const columns = points
    .map((p, i) => {
      const notes: string[] = [];
      if (metric === "total" || metric === "successRate") notes.push(`total ${p.total}`);
      if (p.ok + p.fail) notes.push(`${p.ok} ok, ${p.fail} failed`);
      if (metric === "submissionCount" && p.coverage === "partial") notes.push("count is a lower bound: some historical rows do not record it");
      if (metric === "submissionCount" && p.coverage === "unavailable") notes.push("count unavailable: historical rows do not record it");
      const detail = notes.length ? ` · ${notes.join(", ")}` : "";
      const text = `${local(p.start, o.offsetMinutes).full}\n${format(values[i] ?? null, metric)} ${METRIC_LABEL[metric]}${detail}`;
      return `<rect class="col" x="${(i * step).toFixed(2)}" y="0" width="${step.toFixed(2)}" height="${H}"><title>${escapeHtml(text)}</title></rect>`;
    })
    .join("");

  const yLabels = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => `<span class="ylab" style="top:${((1 - f) * 100).toFixed(1)}%">${format(top * f, metric === "successRate" ? metric : "total")}</span>`)
    .join("");
  const grid = [0.25, 0.5, 0.75].map((f) => `<span class="grid" style="top:${((1 - f) * 100).toFixed(1)}%"></span>`).join("");

  const ticks = Math.min(n, 6);
  const daily = series.interval === "1d";
  const xLabels: string[] = [];
  let lastDate = "";
  for (let k = 0; k < ticks; k++) {
    const i = ticks === 1 ? 0 : Math.round((k * (n - 1)) / (ticks - 1));
    const t = local(points[i]!.start, o.offsetMinutes);
    const text = daily ? t.date : t.date !== lastDate && series.to.slice(0, 10) !== series.from.slice(0, 10) ? `${t.date} ${t.time}` : t.time;
    lastDate = t.date;
    const align = k === 0 ? "start" : k === ticks - 1 ? "end" : "mid";
    xLabels.push(`<span class="xlab ${align}" style="left:${(((i + 0.5) / n) * 100).toFixed(2)}%">${text}</span>`);
  }

  const headlineValue = format(pick(series.summary, metric === "valueSum" ? "valueSum" : metric), metric);
  const partialCount = metric === "submissionCount" && series.summary.coverage === "partial";
  const headline = (partialCount ? "≥ " : "") + headlineValue;
  const title = o.title ?? o.name ?? "All events";
  const coverageNote =
    metric === "submissionCount" && series.summary.coverage === "partial"
      ? " · partial history"
      : metric === "submissionCount" && series.summary.coverage === "unavailable"
        ? " · count unavailable"
        : "";
  const sub = `${METRIC_LABEL[metric]} · ${o.rangeLabel} · ${INTERVAL_LABEL[series.interval]} · ${offsetLabel(o.offsetMinutes)}${coverageNote}`;
  const accent = o.color ? `#${o.color}` : null;

  return page(
    escapeHtml(title),
    `${o.refresh ? `<meta http-equiv="refresh" content="${o.refresh}">` : ""}
<style>${css(o.theme, o.transparent, accent)}</style>`,
    `<main>
  ${o.showSummary ? `<header><div class="title">${escapeHtml(title)}</div><div class="headline">${headline}</div><div class="sub">${escapeHtml(sub)}</div></header>` : ""}
  <div class="plot">
    ${grid}${yLabels}
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(`${title}: ${headline} ${METRIC_LABEL[metric]}`)}">${marks}${columns}</svg>
  </div>
  <div class="xaxis">${xLabels.join("")}</div>
</main>`,
  );
}

export function renderEmbedError(message: string, theme: EmbedOptions["theme"] = "auto"): string {
  return page("Chart unavailable", `<style>${css(theme, false, null)}</style>`, `<main class="error"><p>${escapeHtml(message)}</p></main>`);
}

function page(title: string, head: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>${head}</head>
<body>${body}</body></html>`;
}

function css(theme: EmbedOptions["theme"], transparent: boolean, accent: string | null): string {
  const light = `--bg:#ffffff;--fg:#111827;--muted:#6b7280;--grid:#e5e7eb;--accent:${accent ?? "#2563eb"};`;
  const dark = `--bg:#0f1115;--fg:#f3f4f6;--muted:#9ca3af;--grid:#262a33;--accent:${accent ?? "#60a5fa"};`;
  const vars =
    theme === "light"
      ? `:root{${light}color-scheme:light}`
      : theme === "dark"
        ? `:root{${dark}color-scheme:dark}`
        : `:root{${light}color-scheme:light dark}@media (prefers-color-scheme:dark){:root{${dark}}}`;
  return `${vars}
*{box-sizing:border-box;margin:0}
html,body{height:100%}
body{background:${transparent ? "transparent" : "var(--bg)"};color:var(--fg);font:13px/1.35 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow:hidden}
main{height:100%;display:flex;flex-direction:column;padding:12px 14px 8px}
header{margin-bottom:10px}
.title{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.headline{font-size:26px;font-weight:650;letter-spacing:-.01em;font-variant-numeric:tabular-nums;margin-top:2px}
.sub{color:var(--muted);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.plot{position:relative;flex:1;min-height:40px;margin-left:38px;border-bottom:1px solid var(--grid)}
.plot svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.grid{position:absolute;left:0;right:0;border-top:1px dashed var(--grid)}
.ylab{position:absolute;right:100%;margin-right:6px;transform:translateY(-50%);color:var(--muted);font-size:10.5px;font-variant-numeric:tabular-nums;white-space:nowrap}
.xaxis{position:relative;height:18px;margin-left:38px}
.xlab{position:absolute;top:4px;color:var(--muted);font-size:10.5px;white-space:nowrap;transform:translateX(-50%)}
.xlab.start{transform:none;left:0!important}.xlab.end{transform:none;left:auto!important;right:0}
.line{fill:none;stroke:var(--accent);stroke-width:2;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}
.dot{stroke-width:5}
.area{fill:var(--accent);opacity:.12}
.bar{fill:var(--accent);opacity:.85}
.col{fill:var(--fg);opacity:0}.col:hover{opacity:.06}
.error{align-items:center;justify-content:center;color:var(--muted);text-align:center;padding:16px}`;
}

/**
 * The furthest a query time may be from the epoch: what a Date can hold, less room for the longest
 * `range` and for aligning to a day, so no time worked out from it is out of range either.
 */
export const MAX_QUERY_TIME = 8.64e15 - 500 * DAY;

/** `1h`, `6h`, `24h`, `7d`, `90d`, `30m`: a span ending now. */
export function parseRange(raw: string): number | null {
  const m = /^(\d{1,4})(m|h|d)$/.exec(raw);
  if (!m) return null;
  const ms = Number(m[1]) * { m: 60_000, h: 3_600_000, d: DAY }[m[2] as "m" | "h" | "d"];
  return ms > 0 && ms <= 400 * DAY ? ms : null;
}

/** The smallest interval that keeps a chart at or under 200 points. */
export function autoInterval(span: number): Interval {
  for (const [k, size] of Object.entries(INTERVALS) as [Interval, number][]) {
    if (span / size <= 200) return k;
  }
  return "1d";
}
