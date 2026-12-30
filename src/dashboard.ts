/**
 * The page served at `/dashboard`. It asks for the admin token, keeps it in the browser's
 * localStorage, and draws charts from the same JSON API that scripts use. Nothing on the
 * server knows about the page: every request it makes carries the token like any other client.
 *
 * With a `PublicView` it is a public project's page at `/p/:project`: read-only, without a token,
 * and refreshed by polling instead of live sockets.
 *
 * With a `DashboardSession` the server has already signed the person in with a cookie: the page
 * asks for no token, and sends none.
 */
import { HISTOGRAM_BOUNDARIES } from "./histogram";
import { LOGO, REPO } from "./site";
import { NUMBER_FLOW_VERSION } from "./vendor/number-flow";

/** A public project's page, or `missing` when the project does not exist or is not public. */
export type PublicView = { project: string; buckets: string[]; ranges?: string[]; live?: boolean; share?: string } | { missing: true; share?: boolean };

/**
 * A person signed in by the server with a cookie, for a front end that signs people in itself.
 * `limit` is how many events a month the account includes; the page warns at 80% and over it,
 * and the account menu shows this month's events against it (against ∞ when there is none).
 */
export interface DashboardSession {
  who: string;
  signIn: string;
  signOut: string;
  limit?: number;
  /** An https URL of the person's picture; without one the menu shows their initial. */
  avatar?: string;
  /** Under the name in the account menu, e.g. "Google account"; "Signed in" without one. */
  via?: string;
  /** Extra same-site links in the account menu, above Sign out. */
  links?: { label: string; href: string }[];
}

export const STATS_ORDER_SCRIPT = `
function normalizeStatsSortMode(mode) {
  return mode === "name-asc" || mode === "name-desc" || mode === "value-asc" || mode === "value-desc" ? mode : "manual";
}
function statsSortStorageKey(project) {
  return "opencounter.statsOrder." + project;
}
function orderStatCards(cards, mode) {
  const sort = mode === "name-asc" || mode === "name-desc" || mode === "value-asc" || mode === "value-desc" ? mode : "manual";
  const indexed = cards.map((card, index) => ({ card, index }));
  if (sort === "manual") return indexed.map(({ card }) => card);
  const desc = sort.endsWith("-desc");
  const byName = sort.startsWith("name");
  const nameOrder = (a, b) => {
    const folded = a.label.localeCompare(b.label, undefined, { sensitivity: "base", numeric: true });
    return folded || a.label.localeCompare(b.label);
  };
  const number = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  indexed.sort((x, y) => {
    const a = x.card, b = y.card;
    let c = 0;
    if (byName) {
      c = nameOrder(a, b);
      if (desc) c = -c;
    } else {
      const av = number(a.value), bv = number(b.value);
      if (av === null && bv !== null) return 1;
      if (av !== null && bv === null) return -1;
      if (av !== null && bv !== null) {
        c = av === bv ? 0 : av < bv ? -1 : 1;
        if (desc) c = -c;
      }
      if (!c) c = nameOrder(a, b);
    }
    return c || x.index - y.index;
  });
  return indexed.map(({ card }) => card);
}
`;

/**
 * Stat comparisons, as plain functions the tests can run without a DOM. `statDelta` mirrors the
 * server's comparison math so a tile can redraw from a live-updated value without fetching again.
 */
export const STATS_COMPARE_SCRIPT = `
function normalizeStatsCompare(mode) {
  return mode === "previous" || mode === "yesterday" || mode === "lastWeek" || mode === "weekAverage" ? mode : "off";
}
function statsCompareStorageKey(project) {
  return "opencounter.statsCompare." + project;
}
/** The server's starting direction for a stat whose owner did not pick one; keep in sync with it. */
function inferStatDirection(metric, status) {
  return metric === "fail" || (metric === "total" && status === "fail") ? "lower"
    : metric === "successRate" || metric === "ok" || (metric === "total" && status === "ok") ? "higher" : "neutral";
}
var STAT_COMPARE_VS = {
  previous: "the previous period",
  yesterday: "the same time yesterday",
  lastWeek: "the same time last week",
  weekAverage: "the average of the previous seven days",
};
/**
 * What a stat tile shows under its value: the signed difference with the baseline, and for counts
 * and sums the relative change behind it. Rates move in percentage points and never show a
 * relative percentage, because one ratio divided by another reads as something it is not.
 */
function statDelta(value, comparison, metric, direction) {
  if (!comparison) return null;
  var vs = STAT_COMPARE_VS[comparison.mode] || "the baseline";
  if (comparison.scanError) {
    return { cls: "none", text: "— scan limit; use shorter range", title: comparison.scanError.message };
  }
  if (value === null || value === undefined) {
    return { cls: "none", text: "— no data", title: "Nothing is counted in the current range, so there is nothing to compare with " + vs + "." };
  }
  if (comparison.baseline === null || comparison.baseline === undefined) {
    if (comparison.incomplete) {
      return { cls: "none", text: "— partial history", title: "Part of the comparison with " + vs + " is older than the kept history, so no baseline is shown rather than a misleading one." };
    }
    return { cls: "none", text: "— no baseline", title: "Nothing was counted in " + vs + " to compare with yet." };
  }
  var rate = metric === "successRate";
  var formula = metric === "formula";
  var compact = function (v) {
    // Formatters are costly enough to be worth keeping rather than rebuilding for every tile.
    compact.full = compact.full || new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
    compact.short = compact.short || new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
    if (formula && v && Math.abs(v) < 1) {
      compact.small = compact.small || new Intl.NumberFormat("en", { maximumSignificantDigits: 3 });
      return compact.small.format(v);
    }
    return (Math.abs(v) >= 1e4 ? compact.short : compact.full).format(v);
  };
  var plain = function (v) {
    return rate ? (v * 100).toFixed(1) + "%" : compact(v);
  };
  var signedFixed = function (v, digits) {
    return (v > 0 ? "+" : v < 0 ? "−" : "±") + Math.abs(v).toFixed(digits);
  };
  var diff = value - comparison.baseline;
  // Formula results carry rounding noise (0.1 + 0.2 against 0.3), which is not a movement.
  if (formula && Math.abs(diff) < 1e-9 * Math.max(Math.abs(value), Math.abs(comparison.baseline))) diff = 0;
  var diffText = rate ? signedFixed(diff * 100, 1) + " pp" : (diff > 0 ? "+" : diff < 0 ? "−" : "±") + compact(Math.abs(diff));
  var relText = "";
  if (!rate && comparison.baseline !== 0) relText = " (" + signedFixed((diff / Math.abs(comparison.baseline)) * 100, 1) + "%)";
  var favorable = null;
  if (diff !== 0 && direction !== "neutral") favorable = diff > 0 === (direction === "higher");
  var cls = diff === 0 || direction === "neutral" ? "flat" : favorable ? "good" : "worse";
  var arrow = diff > 0 ? "▲" : diff < 0 ? "▼" : "•";
  var judge = favorable === null ? "" : favorable ? " That is the direction this stat calls better." : " That is against the direction this stat calls better.";
  var title = "Now " + plain(value) + " against " + plain(comparison.baseline) + " in " + vs + "." + judge;
  return { cls, text: arrow + " " + diffText + relText + " vs " + plain(comparison.baseline), title };
}
`;

/**
 * Formula stats in the browser: the same bounded arithmetic grammar as the server, as plain
 * functions the tests can run without a DOM. The server still validates everything authoritative;
 * this powers the editor preview and live updates without executing formula text as code.
 */
export const STATS_FORMULA_SCRIPT = `
function parseStatFormula(source) {
  const text = String(source || "").trim();
  if (!text) return "formula is required";
  if (text.length > 500) return "formula must be at most 500 characters";
  let pos = 0;
  const atEnd = () => pos >= text.length;
  const skip = () => { while (pos < text.length && /\\s/.test(text[pos])) pos++; };
  const unexpected = (what) => {
    skip();
    return atEnd() ? "formula ends unexpectedly; expected " + what : "formula expected " + what + " at position " + (pos + 1);
  };
  function expression() {
    let left = term();
    if (typeof left === "string") return left;
    for (;;) {
      skip();
      if (text[pos] !== "+" && text[pos] !== "-") return left;
      const op = text[pos];
      pos++;
      const right = term();
      if (typeof right === "string") return right;
      left = { type: "binary", op, left, right };
    }
  }
  function term() {
    let left = factor();
    if (typeof left === "string") return left;
    for (;;) {
      skip();
      if (text[pos] !== "*" && text[pos] !== "/") return left;
      const op = text[pos];
      pos++;
      const right = factor();
      if (typeof right === "string") return right;
      left = { type: "binary", op, left, right };
    }
  }
  function factor() {
    skip();
    if (text[pos] === "+" || text[pos] === "-") {
      const op = text[pos];
      pos++;
      const inner = factor();
      if (typeof inner === "string") return inner;
      return { type: "unary", op, expr: inner };
    }
    return primary();
  }
  function primary() {
    skip();
    if (atEnd()) return unexpected("a number, stat input or parenthesis");
    const rest = text.slice(pos);
    const numMatch = /^(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?/.exec(rest);
    if (numMatch) {
      pos += numMatch[0].length;
      const value = Number(numMatch[0]);
      if (!Number.isFinite(value)) return "formula numbers must be finite";
      return { type: "number", value };
    }
    const identMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (identMatch) {
      const ident = identMatch[0];
      pos += ident.length;
      return ident === "seconds" ? { type: "seconds" } : { type: "input", id: ident };
    }
    if (text[pos] === "(") {
      pos++;
      const inner = expression();
      if (typeof inner === "string") return inner;
      skip();
      if (text[pos] !== ")") return unexpected('")"');
      pos++;
      return inner;
    }
    return "formula expected a number, stat input or parenthesis at position " + (pos + 1);
  }
  const parsed = expression();
  if (typeof parsed === "string") return parsed;
  skip();
  if (!atEnd()) return "formula has an unexpected character \\"" + text[pos] + "\\" at position " + (pos + 1);
  const shape = formulaShape(parsed);
  if (shape.nodes > 80) return "formula must have at most 80 numbers, inputs and operations";
  if (shape.depth > 16) return "formula must nest at most 16 levels";
  if (new Set(shape.inputs).size > 12) return "formula must use at most 12 stat inputs";
  return parsed;
}
function formulaShape(node) {
  if (node.type === "number" || node.type === "seconds") return { nodes: 1, depth: 1, inputs: [] };
  if (node.type === "input") return { nodes: 1, depth: 1, inputs: [node.id] };
  if (node.type === "unary") {
    const inner = formulaShape(node.expr);
    return { nodes: inner.nodes + 1, depth: inner.depth + 1, inputs: inner.inputs };
  }
  const left = formulaShape(node.left);
  const right = formulaShape(node.right);
  return { nodes: left.nodes + right.nodes + 1, depth: Math.max(left.depth, right.depth) + 1, inputs: left.inputs.concat(right.inputs) };
}
function statFormulaInputs(node) {
  return Array.from(new Set(formulaShape(node).inputs));
}
function evalStatFormula(node, resolve, seconds) {
  const bad = (unavailable, input) => ({ ok: false, unavailable, input });
  const walk = (n) => {
    if (n.type === "number") return { ok: true, value: n.value };
    if (n.type === "seconds") return { ok: true, value: seconds };
    if (n.type === "input") {
      const input = resolve(n.id);
      if (!input.found) return bad("missing_input", n.id);
      if (input.unavailable === "raw_scan_limit_exceeded" || input.unavailable === "raw_scan_budget_exceeded") return bad(input.unavailable, n.id);
      if (input.unavailable || input.value === null || input.value === undefined || !Number.isFinite(input.value)) return bad("input_unavailable", n.id);
      return { ok: true, value: input.value };
    }
    if (n.type === "unary") {
      const inner = walk(n.expr);
      if (!inner.ok) return inner;
      const value = n.op === "-" ? -inner.value : inner.value;
      return Number.isFinite(value) ? { ok: true, value } : bad("non_finite");
    }
    const left = walk(n.left);
    if (!left.ok) return left;
    const right = walk(n.right);
    if (!right.ok) return right;
    if (n.op === "/" && right.value === 0) return bad("division_by_zero");
    const value = n.op === "+" ? left.value + right.value : n.op === "-" ? left.value - right.value : n.op === "*" ? left.value * right.value : left.value / right.value;
    return Number.isFinite(value) ? { ok: true, value } : bad("non_finite");
  };
  const out = walk(node);
  return out.ok ? { value: out.value, unavailable: null } : { value: null, unavailable: out.unavailable, input: out.input };
}
/**
 * Whether a metric stat is a count over only part of the range, because raw events do not reach back
 * over all of it. Formulas do not use such a headline; a latest reading stands for itself.
 */
function statInputPartial(st) {
  return !st.formula && !!st.since && st.metric !== "lastValue";
}
/**
 * Evaluates source against the stats currently on screen of one bucket. A null point means the
 * headline; a number means that aligned trend point. Nested formulas are followed with a cycle
 * guard. The result uses the server's unavailable kinds, so zero stays a real zero.
 */
function evaluateStatFormula(source, stats, bucket, selfId, seconds, point) {
  const ast = parseStatFormula(source);
  if (typeof ast === "string") return { error: ast, value: null, unavailable: "invalid_formula" };
  const refs = statFormulaInputs(ast);
  if (!refs.length) return { error: "formula must reference at least one pinned stat", value: null, unavailable: "invalid_formula" };
  const byId = new Map();
  for (const st of stats) if ((st.bucket || "") === bucket) byId.set(st.id, st);
  const memo = new Map();
  const inputState = (id, stack) => {
    const st = byId.get(id);
    if (!st) return { found: false, value: null };
    if (!st.formula) {
      return point === null || point === undefined
        ? { found: true, value: st.value === undefined ? null : st.value, unavailable: st.unavailable ?? (statInputPartial(st) ? "input_unavailable" : null) }
        : {
            found: true,
            value: st.trend && point < st.trend.length ? st.trend[point] : null,
            unavailable: st.pointUnavailable && point < st.pointUnavailable.length ? st.pointUnavailable[point] : (st.unavailable ?? null),
          };
    }
    if (id === selfId || stack.includes(id)) return { found: true, value: null, unavailable: "cycle" };
    const key = id + ":" + (point === null || point === undefined ? "h" : point);
    if (memo.has(key)) return memo.get(key);
    const nested = parseStatFormula(st.formula);
    if (typeof nested === "string") return { found: true, value: null, unavailable: "invalid_formula" };
    const out = evalStatFormula(nested, (input) => inputState(input, stack.concat(id)), seconds);
    const state = { found: true, value: out.value, unavailable: out.unavailable };
    memo.set(key, state);
    return state;
  };
  const reachesSelf = (id, seen) => {
    if (id === selfId) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    const st = byId.get(id);
    if (!st || !st.formula) return false;
    const nested = parseStatFormula(st.formula);
    if (typeof nested === "string") return false;
    return statFormulaInputs(nested).some((input) => reachesSelf(input, seen));
  };
  const walked = new Set();
  if (refs.includes(selfId) || refs.some((ref) => reachesSelf(ref, walked))) return { error: "formula inputs must not form a cycle", value: null, unavailable: "cycle", input: selfId };
  for (const ref of refs) if (!byId.has(ref)) return { error: "input \\"" + ref + "\\" is not a stat in this bucket", value: null, unavailable: "missing_input", input: ref };
  const out = evalStatFormula(ast, (input) => inputState(input, []), seconds);
  return { value: out.value, unavailable: out.unavailable, input: out.input, refs };
}
/**
 * What a live push of the event name means for a stat: touched when it or a transitive input counts
 * that event, exact when every transitive input is an unfiltered additive metric the push has already
 * updated. Each formula is walked once per states map; one on a cycle never has a value to move.
 */
function liveFormulaState(st, stats, name, states) {
  if (!st.formula) return { exact: !Object.keys(st.where).length && ["total", "ok", "fail", "valueSum"].includes(st.metric || "total"), touched: st.name === name };
  if (states.has(st.id)) return states.get(st.id);
  states.set(st.id, { exact: false, touched: false });
  const ast = parseStatFormula(st.formula);
  if (typeof ast === "string") return states.get(st.id);
  const out = { exact: true, touched: false };
  for (const id of statFormulaInputs(ast)) {
    const input = stats.find((x) => x.id === id && (x.bucket || "") === (st.bucket || ""));
    const state = input ? liveFormulaState(input, stats, name, states) : { exact: false, touched: false };
    out.exact = out.exact && state.exact;
    out.touched = out.touched || state.touched;
  }
  states.set(st.id, out);
  return out;
}
/**
 * Re-evaluates the formula cards of one bucket that use the pushed event, after their exactly-known
 * inputs moved. Formulas over other events are left alone. More complex inputs ask the caller for
 * one server refresh instead of guessing a ratio, average or gauge.
 */
function updateLiveFormulaStats(stats, name, bucket, project, seconds, pointSeconds) {
  let moved = false, refreshNeeded = false;
  const states = new Map();
  for (const st of stats) {
    if (!st.formula || (project && st.bucket !== bucket)) continue;
    const live = liveFormulaState(st, stats, name, states);
    if (!live.touched) continue;
    if (!live.exact) { refreshNeeded = true; continue; }
    const at = (point) => evaluateStatFormula(st.formula, stats, st.bucket || "", st.id, point === null ? seconds : pointSeconds(st, point), point);
    const headline = at(null);
    st.value = headline.value;
    st.unavailable = headline.unavailable;
    if (headline.input) st.unavailableInput = headline.input; else delete st.unavailableInput;
    if (st.trend && st.trend.length) {
      const point = st.trend.length - 1;
      const atPoint = at(point);
      st.trend[point] = atPoint.value;
      if (st.pointUnavailable) st.pointUnavailable[point] = atPoint.unavailable;
    }
    moved = true;
  }
  return { moved, refreshNeeded };
}
`;

export function renderDashboard(nonce: string, pub: PublicView | null = null, session: DashboardSession | null = null): string {
  const title = pub && "project" in pub ? `${pub.project} · OpenCounter` : "OpenCounter dashboard";
  // Project and bucket names are lowercase letters, digits and dashes; escape "<" all the same.
  const pubJson = JSON.stringify(pub).replace(/</g, "\\u003c");
  const sessionJson = JSON.stringify(pub ? null : session).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@300;400;500&amp;family=IBM+Plex+Mono:wght@400;500&amp;display=swap">
<style>
:root{--bg:#FAFAF8;--panel:#fff;--line:#E3E6E4;--line2:#EEF0EF;--field:#D5DAD7;--ink:#111614;--ink2:#3B4541;--muted:#6E7873;--faint:#9AA39F;--faint2:#B4BBB7;--green:#12A36E;--green-ink:#0E7A53;--green-soft:#B8DCCB;--fail:#E5533D;--fail-soft:#F0A091;--fail-ink:#B23A28;--gauge:#5B7BE0;--uv:#7C5CE0;--mark:#C98E1C;--none:#DCE2DF;--sel:#F1F7F4;--track:#F0F2F1;--chip:#EEF6F2;--warn-bg:#FDF3F1;--warn-line:#F3C9C1;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#0F1211;--panel:#161A19;--line:#262C2A;--line2:#1F2423;--field:#343B38;--ink:#E6EAE8;--ink2:#C3CAC7;--muted:#8E9894;--faint:#6C7672;--faint2:#56605C;--green:#2FBF86;--green-ink:#4FD39E;--green-soft:#2A5544;--fail:#F06A55;--fail-soft:#8A4337;--fail-ink:#F28B7A;--gauge:#7D97EC;--uv:#9D86F0;--mark:#E0A93E;--none:#39413E;--sel:#17231E;--track:#232A27;--chip:#183128;--warn-bg:#2A1916;--warn-line:#5A2E26;color-scheme:dark}}
*{box-sizing:border-box}
/* Live redraws replace the elements the browser anchors the scroll position to, and its correction then moves the page. */
html{overflow-anchor:none}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 "IBM Plex Sans",system-ui,-apple-system,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
a{color:var(--green-ink)}
button,select,input,textarea{font:inherit;color:inherit}
/* A native select paints its own grey in the dark, too light for the muted text it would inherit from a panel header. */
@media (prefers-color-scheme:dark){select{color:var(--ink)}}
button{cursor:pointer}
.mono{font-family:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace}
.muted{color:var(--muted)}
.top{border-bottom:1px solid var(--line);background:var(--panel)}
.top .in{max-width:1376px;margin:0 auto;padding:0 32px;min-height:56px;display:flex;flex-wrap:wrap;align-items:center;gap:8px 20px}
.brand{display:flex;align-items:center;gap:10px;color:var(--ink);text-decoration:none;font-weight:500}
#bar{display:flex;flex:1 1 auto;flex-wrap:wrap;align-items:center;gap:8px 20px;align-self:stretch}
.slash{color:var(--faint2)}
.scope{min-width:150px;max-width:240px}
.scope .dd-btn{font-family:"IBM Plex Mono",monospace;font-size:13px}
.dd{position:relative;display:inline-flex}
.dd-btn{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;height:32px;padding:0 8px 0 10px;border:1px solid var(--line);border-radius:4px;background:var(--panel);color:var(--ink);text-align:left;cursor:pointer}
.dd-btn:hover:not(:disabled){border-color:var(--field)}
.dd-btn:disabled{color:var(--muted);cursor:default}
.dd-btn .t{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-btn svg{flex:none;color:var(--faint);transition:transform .12s}
.dd.open .dd-btn{border-color:var(--ink2)}
.dd.open .dd-btn svg{transform:rotate(180deg)}
.dd-menu{position:absolute;z-index:40;top:calc(100% + 4px);left:0;min-width:100%;max-height:min(320px,60vh);overflow-y:auto;padding:4px;border:1px solid var(--line);border-radius:4px;background:var(--panel);box-shadow:0 8px 24px rgba(0,0,0,.12)}
.dd-menu.end{left:auto;right:0}
.cmenu{position:fixed;z-index:60;min-width:180px;padding:4px;border:1px solid var(--line);border-radius:4px;background:var(--panel);box-shadow:0 8px 24px rgba(0,0,0,.12)}
.cmenu .dd-g{text-transform:none;letter-spacing:0;font-family:"IBM Plex Mono",monospace;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-g{padding:8px 8px 4px;color:var(--faint);font-size:11px;letter-spacing:.04em;text-transform:uppercase}
.dd-o{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;min-height:32px;padding:0 8px;border:0;border-radius:3px;background:none;color:var(--ink2);text-align:left;white-space:nowrap;cursor:pointer}
.dd-o:hover,.dd-o.act{background:var(--track);color:var(--ink)}
.dd-o[aria-selected=true]{color:var(--ink);font-weight:500}
.dd-o[aria-selected=true]::after{content:"";width:6px;height:6px;border-radius:50%;background:var(--green)}
.tabs{display:flex;align-self:stretch;gap:4px}
.tabs a{display:flex;align-items:center;padding:0 10px;color:var(--muted);text-decoration:none}
.tabs a[aria-current]{color:var(--ink);font-weight:500;box-shadow:inset 0 -2px 0 var(--ink)}
.sp{flex:1 1 auto}
.seg{display:flex;border:1px solid var(--line);border-radius:4px;overflow:hidden}
.seg button{height:32px;min-width:48px;padding:0 10px;border:0;border-left:1px solid var(--line);background:var(--panel);color:var(--muted);font-family:"IBM Plex Mono",monospace;font-size:12.5px}
.seg button:first-child{border-left:0}
.seg button[aria-pressed=true]{background:var(--ink);color:var(--bg)}
.navlink{color:var(--muted);text-decoration:none;font-size:13px}
.btn{height:32px;padding:0 14px;border:1px solid var(--field);border-radius:4px;background:var(--panel);font-weight:500}
.btn.primary{background:var(--ink);border-color:var(--ink);color:var(--bg)}
.btn.small{height:26px;padding:0 10px;font-size:12.5px;font-weight:400}
.btn.danger{color:var(--fail-ink);border-color:var(--warn-line)}
.btn.danger:hover{background:var(--warn-bg);border-color:var(--fail-ink)}
.btn:disabled{opacity:.5;cursor:default}
a.btn{display:inline-flex;align-items:center;justify-content:center;color:var(--ink);text-decoration:none}
dialog.dlg{width:min(440px,calc(100vw - 32px));padding:0;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--ink);box-shadow:0 12px 40px rgba(0,0,0,.18)}
dialog.dlg::backdrop{background:rgba(10,14,12,.38)}
dialog.dlg form{display:flex;flex-direction:column;gap:14px;padding:20px}
dialog.dlg h2{margin:0;font-size:15px;font-weight:600}
dialog.dlg p{margin:0;color:var(--ink2);line-height:1.5}
dialog.dlg .acts{display:flex;justify-content:flex-end;gap:8px;margin-top:4px}
dialog.dlg .ranges{display:flex;flex-wrap:wrap;gap:6px 14px}
dialog.dlg .ranges input{accent-color:var(--ink)}
dialog.dlg .ranges label{display:inline-flex;align-items:center;gap:6px;font-family:"IBM Plex Mono",monospace;font-size:12.5px}
dialog.dlg label.check{display:flex;align-items:center;gap:8px;font-size:13px}
dialog.dlg label.check input{accent-color:var(--ink);margin:0}
dialog.dlg .msg.bad{color:var(--fail-ink)}
dialog.dlg.wide{width:min(560px,calc(100vw - 32px))}
dialog.sheet{position:fixed;inset:0 0 0 auto;margin:0;width:min(520px,100vw);max-width:100vw;height:100dvh;max-height:100dvh;padding:0;border:0;border-left:1px solid var(--line);background:var(--panel);color:var(--ink);box-shadow:-12px 0 40px rgba(0,0,0,.18);overflow-y:auto;overscroll-behavior:contain}
dialog.sheet.wide{width:min(760px,100vw)}
dialog.sheet[open]{animation:sheet-in .18s ease-out}
@keyframes sheet-in{from{transform:translateX(32px);opacity:0}}
@media (prefers-reduced-motion:reduce){dialog.sheet[open]{animation:none}}
dialog.sheet::backdrop{background:rgba(10,14,12,.38)}
html:has(dialog.sheet[open]){overflow:hidden}
.sheet-h{position:sticky;top:0;z-index:2;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px;border-bottom:1px solid var(--line);background:var(--panel)}
.sheet-h h2{margin:0;font-size:15px;font-weight:600}
.sheet-x{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:1px solid transparent;border-radius:4px;background:none;color:var(--muted);font-size:20px;line-height:1;cursor:pointer}
.sheet-x:hover,.sheet-x:focus-visible{border-color:var(--line);color:var(--ink)}
dialog.sheet .mform{border-top:0;background:var(--panel);padding:16px 18px 20px}
dialog.dlg .lbl{font-size:12px;color:var(--ink2);margin-bottom:-6px}
dialog.dlg input[type=text],dialog.dlg select{width:100%;height:34px;padding:0 10px;border:1px solid var(--field);border-radius:4px;background:var(--panel);color:var(--ink);font:inherit}
dialog.dlg .links{display:flex;flex-direction:column;border:1px solid var(--line);border-radius:4px;max-height:50vh;overflow:auto}
dialog.dlg .link{display:flex;align-items:center;gap:10px;padding:10px 12px;border-top:1px solid var(--line)}
dialog.dlg .link:first-child{border-top:0}
dialog.dlg .link .w{flex:1;min-width:0}
dialog.dlg .link .t{font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
dialog.dlg .link .d{font-family:"IBM Plex Mono",monospace;font-size:11.5px;color:var(--muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
dialog.dlg .links .empty{padding:14px 12px;color:var(--muted);font-size:13px}
main{max-width:1376px;margin:0 auto;padding:24px 32px 48px;display:flex;flex-direction:column;gap:20px}
.login{max-width:380px;margin:12vh auto;padding:0 16px}
.login h1{font-size:22px;font-weight:400;margin:0 0 6px;letter-spacing:-.01em}
.login p{color:var(--muted);margin:0 0 16px}
.login input{width:100%;height:36px;padding:0 10px;border:1px solid var(--field);border-radius:4px;background:var(--panel);margin-bottom:10px}
.err{color:var(--fail-ink);min-height:20px;margin-top:8px}
.quota{max-width:1376px;margin:16px auto 0;padding:10px 14px;border:1px solid var(--warn-line);border-radius:4px;background:var(--warn-bg);color:var(--ink2)}
.quota[hidden]{display:none}
.acct{position:relative;display:inline-flex}
.avbtn{display:flex;padding:0;border:0;border-radius:50%;background:none;cursor:pointer}
.avbtn:focus-visible{outline:2px solid var(--ink2);outline-offset:2px}
.acct.open .avbtn .av{box-shadow:0 0 0 2px var(--field)}
.av{display:inline-flex;align-items:center;justify-content:center;flex:none;border-radius:50%;overflow:hidden;background:var(--track);color:var(--ink2);font-weight:600;line-height:1;box-shadow:inset 0 0 0 1px var(--line);user-select:none}
.av img{width:100%;height:100%;object-fit:cover}
.av svg{width:62%;height:62%;color:var(--faint)}
.acct-menu{min-width:300px;max-height:none;padding:0}
.acct-id{display:flex;gap:10px;align-items:center;padding:12px}
.acct-txt{display:flex;flex-direction:column;min-width:0}
.acct-txt b{font-weight:500;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.acct-txt small{color:var(--muted);font-size:12px}
.acct-use{padding:10px 12px 12px;border-top:1px solid var(--line2)}
.acct-use[hidden]{display:none}
.acct-use .row{display:flex;justify-content:space-between;align-items:baseline;gap:16px;color:var(--muted);font-size:12.5px;white-space:nowrap}
.acct-use .row b{color:var(--ink);font-weight:500;font-family:"IBM Plex Mono",monospace;font-size:12.5px;white-space:nowrap}
.acct-use .bar{height:4px;margin-top:8px;border-radius:2px;background:var(--track);overflow:hidden}
.acct-use .bar i{display:block;height:100%;background:var(--green)}
.acct-use .bar.warn i{background:var(--fail)}
.acct-out{padding:4px;border-top:1px solid var(--line2)}
a.dd-o{text-decoration:none}
@media (max-width:1440px){.quota{margin:16px 32px 0}}@media (max-width:760px){.quota{margin:16px 16px 0}}
.empty{color:var(--muted);padding:24px 18px;margin:0}
.meta{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{display:inline-flex;align-items:center;gap:10px;height:30px;padding:0 10px;border:1px solid var(--line);border-radius:4px;background:var(--panel);font-family:"IBM Plex Mono",monospace;font-size:12.5px;color:var(--ink);text-decoration:none}
.chip:hover{border-color:var(--faint2)}
button.chip{cursor:pointer}
.chip[aria-pressed=true]{border-color:var(--ink2);background:var(--track)}
.chip.danger{color:var(--fail-ink);border-color:var(--warn-line)}
.chip.danger:hover{background:var(--warn-bg);border-color:var(--fail-ink)}
.chip.add{color:var(--muted);border-style:dashed}
.cform{max-width:560px}
.cform .lede{margin:0 0 4px}.cform .mform{border-top:0;background:var(--panel)}.cform .fresh{border-top:0}
.metatext{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--muted)}
.note{color:var(--muted);font-size:12.5px;margin:-8px 0 0}
.panel{border:1px solid var(--line);border-radius:4px;background:var(--panel);min-width:0}
.phead{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px 20px;padding:12px 18px;border-bottom:1px solid var(--line)}
.phead .t{font-weight:500}
.phead .s{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--muted)}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr)) 340px}
.kpi{padding:16px 20px 18px;border-left:1px solid var(--line);display:flex;flex-direction:column;gap:4px;min-width:0}
.kpi:first-child{border-left:0}
.kpi .l{font-size:12.5px;color:var(--muted)}
.kpi .v{font-weight:300;font-size:32px;line-height:1.15;letter-spacing:-.02em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kpi .v.word{font-family:"IBM Plex Mono",monospace;font-size:20px;line-height:1.85;letter-spacing:0}
.kpi .v.bad{color:var(--fail-ink)}
.kpi .kt{margin-top:auto;padding-top:10px}
.kpi .spark{height:28px}
.kpi .d{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--muted)}
.d.good{color:var(--green-ink)}
.d.bad{color:var(--fail-ink)}
.kpi.live{gap:8px;padding-bottom:14px}
.kpi.live .l{display:flex;justify-content:space-between;gap:8px}
.state{display:inline-flex;align-items:center;gap:8px}
.state::before{content:"";width:6px;height:6px;border-radius:99px;background:var(--faint2)}
.state.on::before{background:var(--green);box-shadow:0 0 0 3px color-mix(in srgb,var(--green) 22%,transparent)}
.pulse{flex:1 1 auto;min-height:44px;display:flex;align-items:flex-end;gap:2px;border-bottom:1px solid var(--line)}
.pulse span{flex:1 1 0;background:var(--green);border-radius:1px 1px 0 0;min-height:0}
.pulse span.z{background:var(--line2);height:2px}
.paxis{display:flex;justify-content:space-between;font-family:"IBM Plex Mono",monospace;font-size:11px;color:var(--faint)}
.cols{display:grid;grid-template-columns:minmax(0,1fr) 380px;gap:20px;align-items:start}
.stack{display:flex;flex-direction:column;gap:20px;min-width:0}
.ctitle{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.ctitle .n{font-family:"IBM Plex Mono",monospace;font-weight:500;overflow-wrap:anywhere}
.ctitle .s{font-size:12.5px;color:var(--muted)}
.linkbtn{border:0;background:none;padding:0;color:var(--muted);font-size:12.5px;text-decoration:underline;text-underline-offset:2px}
.legend{display:flex;flex-wrap:wrap;align-items:center;gap:8px 18px;font-size:12.5px}
.legend .i{display:inline-flex;align-items:center;gap:8px}
.legend .sw{width:10px;height:10px;display:inline-block}
.legend .sw.mk{width:2px;height:12px;background:repeating-linear-gradient(var(--mark) 0 3px,transparent 3px 5px)}
.legend .dd-btn{height:28px;font-size:12.5px}
.tt{position:fixed;z-index:50;left:0;top:0;min-width:150px;max-width:min(300px,calc(100vw - 24px));padding:9px 11px;border:1px solid var(--line);border-radius:4px;background:var(--panel);color:var(--ink);box-shadow:0 6px 20px rgba(0,0,0,.12);font-size:12.5px;line-height:1.45;pointer-events:none;opacity:0;transition:opacity .08s}
.tt.on{opacity:1}
.tt .h{color:var(--muted);font:11.5px "IBM Plex Mono",monospace;margin-bottom:5px}
.tt .r{display:flex;align-items:center;gap:8px}
.tt .r i{flex:none;width:8px;height:8px;border-radius:2px}
.tt .r span{flex:1 1 auto;color:var(--ink2)}
.tt .r b{font:500 12px "IBM Plex Mono",monospace;font-variant-numeric:tabular-nums}
.tt .note{color:var(--ink2);white-space:pre-wrap}
.ev{display:grid;grid-template-columns:minmax(0,1.5fr) 72px 96px 160px minmax(0,1fr) 76px;gap:16px;align-items:center;width:100%;min-height:44px;padding:0 18px;border:0;border-top:1px solid var(--line2);background:var(--panel);text-align:left}
.ev.head{min-height:0;padding:10px 18px;border-top:0;border-bottom:1px solid var(--line);font-size:12px;color:var(--muted)}
.ev.head+.ev{border-top:0}
button.ev:hover{background:var(--sel)}
.ev[aria-pressed=true],.ev[aria-expanded=true]{background:var(--sel);box-shadow:inset 2px 0 0 var(--green)}
.ev .name .fx{margin-left:8px;font-size:11px;color:var(--green-ink,var(--green))}
.uvt .ev{grid-template-columns:minmax(0,1.5fr) 72px 96px 80px 160px minmax(0,1fr) 76px}
.drill .dchart{display:inline-flex;margin-left:12px}
.ev .name{display:flex;align-items:center;min-width:0;font-family:"IBM Plex Mono",monospace;font-size:13px}
.ev .name .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ev .name .mixed{flex:none;margin-left:8px;padding:1px 5px;border:1px solid var(--warn-line);border-radius:3px;background:var(--warn-bg);color:var(--fail-ink);font-size:11px;font-weight:500;cursor:help}
.ev .type{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--faint)}
.ev .type.g{color:var(--gauge)}
.ev .type.t{color:var(--uv)}
.ev .r{text-align:right;font-family:"IBM Plex Mono",monospace;font-size:13px}
.ev .seen{text-align:right;font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--muted)}
.ev .seen.stale{color:var(--fail-ink);font-weight:500}
.num.stale{color:var(--muted)}
.meter{display:flex;align-items:center;gap:10px}
.meter .bar{flex:1 1 auto;height:4px;background:var(--track);position:relative}
.meter .bar.f{background:var(--fail-soft)}
.meter .bar i{position:absolute;left:0;top:0;bottom:0;background:var(--green)}
.meter .p{flex:0 0 48px;text-align:right;font-family:"IBM Plex Mono",monospace;font-size:12.5px}
.meter .p.bad{color:var(--fail-ink)}
.spark{position:relative;height:24px;display:block}
.spark svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.spark .dot{position:absolute;right:-3px;width:6px;height:6px;margin-top:-3px;border-radius:99px;box-shadow:0 0 0 2px var(--panel)}
.dash{color:var(--faint)}
.drill{padding:4px 18px 12px 18px;border-top:1px solid var(--line2);background:var(--sel);box-shadow:inset 2px 0 0 var(--green)}
.drill .dh{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px;padding:8px 0}
.drill .dtools{display:inline-flex;gap:14px;align-items:center}
.drill .crumbs{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;font-family:"IBM Plex Mono",monospace;font-size:12.5px;min-width:0}
.drill .crumbs .linkbtn{font-family:inherit;font-size:inherit;color:var(--ink);overflow-wrap:anywhere;text-align:left}
.drill .crumbs .linkbtn:disabled{text-decoration:none;cursor:default}
.drill .by{display:inline-flex;align-items:center;gap:8px;font-size:12.5px}
.drill .dd-btn{height:28px;font-family:"IBM Plex Mono",monospace;font-size:12.5px}
.drows{border:1px solid var(--line);border-radius:4px;background:var(--panel)}
.drow{display:grid;grid-template-columns:minmax(0,1fr) 64px 48px 64px;gap:12px;align-items:center;width:100%;min-height:40px;padding:6px 14px;border:0;border-top:1px solid var(--line2);background:none;color:var(--ink);text-align:left;font:inherit}
.drows.v .drow{grid-template-columns:minmax(0,1fr) 64px 64px 48px 64px}
.drow.h{min-height:0;padding:8px 14px;border-top:0;border-bottom:1px solid var(--line);font-size:12px;color:var(--muted)}
.drow.h+.drow{border-top:0}
.drow.go{cursor:pointer}
.drow.go:hover{background:var(--sel)}
.drow.go:hover .kl>span{text-decoration:underline}
.drow .kl{display:flex;align-items:baseline;gap:10px;min-width:0}
.drow .kl>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.drow .k{display:flex;flex-direction:column;gap:5px;min-width:0;font-family:"IBM Plex Mono",monospace;font-size:13px}
.drow .k>span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.drow .track{height:3px;background:var(--track);position:relative}
.drow .track i{position:absolute;left:0;top:0;bottom:0;background:var(--green)}
.drow .c{text-align:right;font-family:"IBM Plex Mono",monospace;font-size:12.5px}
.drow .c.m{color:var(--muted)}
.drow .c.bad{color:var(--fail-ink)}
.dnote{margin:8px 0 0;font-size:12px;color:var(--muted)}
.dnote.err{color:var(--fail-ink)}
.rrow{display:grid;grid-template-columns:minmax(0,1fr) 56px 44px;gap:12px;align-items:center;padding:10px 18px;border-top:1px solid var(--line2)}
.rrow:first-of-type{border-top:0}
.rrow .k{display:flex;flex-direction:column;gap:6px;min-width:0;font-family:"IBM Plex Mono",monospace;font-size:13px}
.rrow .k span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rrow .track{height:3px;background:var(--track);position:relative}
.rrow .track i{position:absolute;left:0;top:0;bottom:0;background:var(--fail)}
.rrow .c{text-align:right;font-family:"IBM Plex Mono",monospace;font-size:12.5px}
.rrow .c.m{color:var(--muted)}
.recent{padding:6px 0 8px;font-family:"IBM Plex Mono",monospace;font-size:12px;line-height:1.5}
.rc{display:grid;grid-template-columns:64px minmax(0,1fr) auto;gap:10px;padding:6px 18px}
.rc .t{color:var(--faint)}
.rc .w{display:flex;flex-direction:column;min-width:0}
.rc .w span+span{color:var(--faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rc .o{text-align:right;color:var(--muted)}
.rc .o.ok{color:var(--green-ink)}
.rc .o.bad{color:var(--fail-ink)}
.insp-controls{display:flex;gap:8px;align-items:center;padding:10px 18px;border-top:1px solid var(--line2)}
.insp-controls input{flex:1 1 60px;min-width:0;height:30px;padding:5px 8px;border:1px solid var(--field);border-radius:4px;background:var(--panel);font-size:12.5px;color:var(--ink)}
.insp-controls select{flex:0 1 112px;min-width:0;height:30px;padding:4px 6px;border:1px solid var(--field);border-radius:4px;background:var(--panel);font-size:12.5px;color:var(--ink)}
.insp-note{padding:0 18px 10px;color:var(--muted);font-size:12px}
.insp-list{height:340px;overflow-y:auto;overflow-anchor:none;border-top:1px solid var(--line2);font-family:"IBM Plex Mono",monospace;font-size:12px;line-height:1.45}
.insp-about{border-top:1px solid var(--line2);padding:8px 18px;color:var(--muted);font-size:12px}
.insp-about summary{cursor:pointer;color:var(--faint)}
.insp-about p{margin:6px 0 2px}
.ix{border-top:1px solid var(--line2)}
.ix:first-child{border-top:0}
.ix summary{display:flex;align-items:center;gap:8px;min-width:0;height:30px;padding:0 18px;cursor:pointer;list-style:none}
.ix summary::-webkit-details-marker{display:none}
.ix summary:hover,.ix[open] summary{background:var(--sel)}
.ix summary:focus-visible{outline:2px solid var(--green);outline-offset:-2px}
.ix .xt{flex:none;color:var(--faint)}
.ix .xn{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ix .xr{flex:0 1 auto;min-width:40px;color:var(--faint);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ix .xv{flex:none;max-width:40%;margin-left:auto;color:var(--ink2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.xtag{flex:none;padding:1px 5px;border-radius:3px;background:var(--track);color:var(--muted);font-size:10.5px}
.xtag.bad{background:var(--warn-bg);color:var(--fail-ink)}
.xtag.late{background:var(--warn-bg);color:var(--mark)}
.ix dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 12px;margin:0;padding:6px 18px 10px;background:var(--sel);font-size:11.5px}
.ix dt{color:var(--faint)}
.ix dd{margin:0;color:var(--ink2);overflow-wrap:anywhere}
.ix pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}
.mrow{display:grid;grid-template-columns:76px minmax(0,1fr) auto;gap:10px;align-items:start;padding:10px 18px;border-top:1px solid var(--line2)}
.mrow:first-child{border-top:0}
.mrow .t{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--faint);padding-top:1px}
.mrow .w{min-width:0;display:flex;flex-direction:column;gap:2px}
.mrow .ti{overflow-wrap:anywhere}
.mrow .ti::before{content:"";display:inline-block;width:7px;height:7px;margin-right:8px;background:var(--mark);vertical-align:1px}
.mrow .nt{color:var(--muted);font-size:12.5px;white-space:pre-wrap;overflow-wrap:anywhere}
.mrow .sc{font-family:"IBM Plex Mono",monospace;font-size:11.5px;color:var(--faint)}
.mrow .x{border:0;background:none;color:var(--fail-ink);font-size:12px;padding:0}
.mrow .x:hover,.krow .x:hover{text-decoration:underline}
.mrow .x:hover{color:var(--fail-ink)}
.mform{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;padding:14px 18px;border-top:1px solid var(--line);background:var(--bg)}
.mform[hidden]{display:none}
.mform label[hidden]{display:none}
.mform label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--muted)}
.mform input,.mform textarea{width:100%;padding:6px 8px;border:1px solid var(--field);border-radius:4px;background:var(--panel);font-size:13px;color:var(--ink)}
.mform textarea{min-height:56px;resize:vertical}
.mform .two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.mform .chk{flex-direction:row;align-items:center;gap:8px;color:var(--ink2);font-size:12.5px}
.mform .chk input{width:auto}
.mform .row{display:flex;gap:10px;align-items:center}
.mform select{padding:6px 8px;border:1px solid var(--field);border-radius:4px;background:var(--panel);font-size:13px;color:var(--ink)}
.mform .reach{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--field);border-radius:4px;background:var(--panel)}
.mform .reach small{color:var(--faint);font-size:11.5px}
.mform .tree{display:flex;flex-direction:column;gap:10px;max-height:320px;overflow:auto;padding-top:8px;border-top:1px solid var(--line2)}
.mform .tree.off{opacity:.45}
.mform .tree .tb{display:flex;flex-wrap:wrap;gap:4px 16px;padding:4px 0 0 22px}
.mform .tree .tb .chk span{font-family:"IBM Plex Mono",monospace;font-size:12px}
.mform .wh{display:grid;grid-template-columns:1fr 1fr;gap:6px 10px}
.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(max(170px,20%),1fr));overflow:hidden}
.stats[hidden]{display:none}
.statp .mform{border-top:0}
.statp .stats:not([hidden])+.mform{border-top:1px solid var(--line)}
.mform .sfields{display:grid;gap:12px}
.mform .fl{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--muted);min-width:0}
.mform .fl>.msg{font-size:12.5px}
.mform .dd.sel{display:flex;width:100%;font-size:13px}
.mform .dd.sel .dd-btn{border-color:var(--field)}
.mform .whr{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;gap:10px;align-items:center}
.mform .fl .wh{display:flex;flex-direction:column;gap:6px}
.mform .fl .linkbtn{align-self:flex-start;font-size:12.5px}
.mform textarea.fformula{font-family:"IBM Plex Mono",monospace;font-size:12.5px;line-height:1.5}
.mform .ftools{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.mform .ftools .dd.sel{width:auto;min-width:190px}
.mform .ftools .dd-btn{font-size:12.5px}
.mform .fpreview{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--muted)}
.mform .fpreview.bad{color:var(--fail-ink)}
.st .q b{font-weight:500;color:var(--muted)}
.st{display:flex;flex-direction:column;gap:2px;padding:12px 18px 14px;border:0;border-right:1px solid var(--line2);border-bottom:1px solid var(--line2);margin:0 -1px -1px 0;background:none;text-align:left;color:var(--ink);font:inherit;min-width:0;cursor:pointer}
.st:hover{background:var(--sel)}
.st[aria-pressed=true]{background:var(--sel);box-shadow:inset 0 -2px 0 var(--green)}
.st .l{font-size:12.5px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.st .v{font-weight:300;font-size:26px;line-height:1.2;letter-spacing:-.02em}
.st .v .u{margin-left:4px;color:var(--muted);font-family:"IBM Plex Mono",monospace;font-size:12px;letter-spacing:0}
.st .v.bad{color:var(--fail-ink)}
.st .v.good{color:var(--green-ink)}
.st .q .gq{color:var(--gauge)}
.st .pvuv{display:flex;flex-wrap:wrap;align-items:baseline}.st .pvuv>span{white-space:nowrap}.st .pvuv .sep{color:var(--faint);margin:0 .25em}
.st .q .key{display:inline-block;width:8px;height:2px;border-radius:1px;margin-right:5px;vertical-align:middle}.st .q .key.pv{background:var(--green)}.st .q .key.uv{background:var(--uv)}
.st .spark{height:28px;margin:4px 3px 4px 0}
.st .cmp{font-family:"IBM Plex Mono",monospace;font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.st .cmp.good{color:var(--green-ink)}
.st .cmp.worse{color:var(--fail-ink)}
.st .cmp.flat,.st .cmp.none{color:var(--faint)}
.st .q{font-family:"IBM Plex Mono",monospace;font-size:11.5px;color:var(--faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.statp .phead .acts2{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:flex-end}
.statp .phead .acts2 .ssort{min-width:150px}
.statp .phead .acts2 .ssort .dd-btn{height:26px;font-size:12.5px}

.chartone{border-top:1px solid var(--line)}
.chartone:first-of-type{border-top:0}
.chhead{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 14px;padding:10px 18px 0}
.chhead .t{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chhead .acts2{display:flex;gap:10px;align-items:center}
.chwrap{padding:4px 8px 0}
.chsvg{display:block;width:100%;height:260px}
.chaxis{font:10px "IBM Plex Mono",monospace;fill:var(--faint)}
.chgrid{stroke:var(--line2);stroke-width:1}
.chzero{stroke:var(--line);stroke-width:1}
.chmark{stroke:var(--mark);stroke-width:1.5;stroke-dasharray:3 4}
.chhit{fill:transparent;cursor:crosshair}
.chlegend{display:flex;flex-wrap:wrap;gap:6px 14px;padding:6px 18px 12px;font-size:12.5px}
.chlegend button{display:inline-flex;align-items:center;gap:7px;border:0;background:none;padding:2px 0;color:var(--ink2)}
.chlegend button[aria-pressed=false]{color:var(--faint);text-decoration:line-through}
.chlegend .sw{width:10px;height:10px;flex:none}
.chlegend .tr{color:var(--mark);font-size:11px;text-decoration:none}
.chmeta{padding:0 18px 12px;color:var(--muted);font-size:12px}
.chmeta span+span::before{content:" · "}
.chform{container-type:inline-size}
.chform .cser{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:10px 8px;align-items:end;padding:10px;border:1px solid var(--line);border-radius:4px;background:var(--panel)}
.chform .cser+.cser{margin-top:8px}
.chform input[type=text],.chform input[type=number],.chform select{height:32px;padding:4px 7px}
.chform .cser .w2{grid-column:span 2}
.chform .x{justify-self:end;height:32px}
.chform .hint{grid-column:1/-1;margin-top:-2px;color:var(--faint);font-size:11.5px}
@container (max-width:620px){.chform .cser{grid-template-columns:repeat(2,minmax(0,1fr))}.chform .x{grid-column:2}.chform .cser .w2.wh1{grid-column:auto}}
@media (max-width:760px){.chsvg{height:220px}.chlegend{gap:5px 10px;font-size:12px}}

.active-pages{border-top:1px solid var(--line);padding:12px 18px 14px;background:var(--sel)}
.active-pages[hidden]{display:none}
.active-pages .ah{display:grid;grid-template-columns:minmax(0,1fr) 64px;gap:12px;padding-bottom:6px;font-family:"IBM Plex Mono",monospace;font-size:11.5px;color:var(--muted)}
.active-pages .ar{display:grid;grid-template-columns:minmax(0,1fr) 64px;gap:12px;align-items:center;padding:6px 0;border-top:1px solid var(--line2);font-family:"IBM Plex Mono",monospace;font-size:12.5px}
.active-pages .ar span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.active-pages .ar .c{text-align:right;font-variant-numeric:tabular-nums}
.active-pages .ar.ou{color:var(--muted)}
.active-pages .msg{padding:6px 0}
.msg{font-size:12.5px;color:var(--muted)}
.msg.bad{color:var(--fail-ink)}
.brow{display:grid;grid-template-columns:minmax(0,1fr) 72px 56px 80px;gap:12px;align-items:center;padding:10px 18px;border-top:1px solid var(--line2);font-family:"IBM Plex Mono",monospace;font-size:12.5px}
.brow:first-of-type{border-top:0}
.brow a{color:var(--ink);text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.brow a:hover{text-decoration:underline}
.brow .r{text-align:right}
.brow>span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* Web analytics */
/* Three tiles, then the four about visits, on one grid so both rows fill the panel. */
.kpis.webkpis{grid-template-columns:repeat(12,minmax(0,1fr))}
.kpis.webkpis .kpi{grid-column:span 3;border-left:1px solid var(--line);border-top:1px solid var(--line)}
.kpis.webkpis .kpi:first-child{border-left:0;border-top:0}
@media (min-width:901px){.kpis.webkpis .kpi:nth-child(-n+3){grid-column:span 4;border-top:0}.kpis.webkpis .kpi:nth-child(4){border-left:0}}
.webchart .wstart{margin:0 18px 14px}
.webmeta.winstall{padding-top:14px}
.winstall select{max-width:min(420px,100%)}
.webhead .phead{border-bottom:0;padding-bottom:8px}
.webmeta{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:0 18px 14px;color:var(--muted);font-size:12.5px}
.webmeta .chip{height:26px;font-size:12px}
.webmeta .x{color:var(--faint);font-weight:500}
.webnote{margin:0;padding:12px 18px;border-top:1px solid var(--line2);font-size:12.5px;color:var(--muted)}
.webnote.partial{border-top:1px solid var(--warn-line);background:var(--warn-bg);color:var(--ink2)}
.webnote.err{color:var(--fail-ink)}
.webchart{padding:4px 8px 0}
.weblegend{display:flex;flex-wrap:wrap;gap:6px 16px;padding:6px 18px 12px;color:var(--ink2);font-size:12.5px}
.weblegend .i{display:inline-flex;align-items:center;gap:7px}
.weblegend .sw{width:10px;height:10px;flex:none}
.webgroups{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}
.webcol{display:flex;flex-direction:column;gap:20px;min-width:0}
.webcol>:last-child{flex:1 0 auto}
.wcat .phead{padding-top:10px;padding-bottom:10px}
.wcat .dd-btn{height:28px;min-width:132px;font-size:12.5px}
.wrows{padding:4px 0 6px}
.wrow{display:grid;grid-template-columns:minmax(0,1fr) 64px 64px 48px;gap:12px;align-items:center;width:100%;min-height:38px;padding:6px 14px;border:0;border-top:1px solid var(--line2);background:none;color:var(--ink);text-align:left;font:inherit}
.wrow.h{min-height:0;padding:8px 14px;border-top:0;border-bottom:1px solid var(--line);color:var(--muted);font-size:12px}
.wrow.h+.wrow{border-top:0}
button.wrow:hover{background:var(--sel)}
button.wrow[aria-pressed=true]{background:var(--sel);box-shadow:inset 2px 0 0 var(--green)}
.wrow .k{display:flex;flex-direction:column;gap:5px;min-width:0;font-family:"IBM Plex Mono",monospace;font-size:13px}
.wrow .k>span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wrow .track{height:3px;background:var(--track);position:relative}
.wrow .track i{position:absolute;left:0;top:0;bottom:0;background:var(--green)}
.wrow .c{text-align:right;font-family:"IBM Plex Mono",monospace;font-size:12.5px}
.wrow .c.m{color:var(--muted)}
.wfoot{margin:0;padding:8px 14px 10px;color:var(--muted);font-size:12px}
.xrow.on{background:var(--bg)}
.xpick{padding:0;border:0;background:none;color:var(--ink);font:inherit;font-weight:500;text-align:left;cursor:pointer}
.xpick:hover{text-decoration:underline}
.astate.draft{background:var(--track);color:var(--muted)}
.astate.running{background:var(--green-bg, var(--track));color:var(--green-ink)}
.astate.stopped{background:var(--track);color:var(--ink2)}
.xunits{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));border-top:1px solid var(--line2)}
.xunits .kpi{border-left:1px solid var(--line2)}
.xunits .kpi:first-child{border-left:0}
.xunits .kpi .v{font-size:26px}
.xunits .kpi .s{font-size:12px;color:var(--muted)}
.xgoal{border-top:1px solid var(--line);padding-top:12px}
.xgh{display:flex;align-items:center;gap:8px;padding:0 14px 8px;font-size:13.5px}
.xprog{display:grid;grid-template-columns:auto minmax(80px,1fr) auto;gap:10px;align-items:center;padding:0 14px 10px;color:var(--muted);font-size:12.5px}
.xprog .track{height:4px;background:var(--track);position:relative}
.xprog .track i{position:absolute;left:0;top:0;bottom:0;background:var(--green)}
.xtable .wrow{grid-template-columns:minmax(0,1fr) 72px 64px 64px 64px minmax(90px,160px) 52px 128px}
.xtable.xextra{border-top:1px solid var(--line2);margin-top:6px}
.xtable.xextra .wrow{grid-template-columns:var(--xcols)}
.ci{position:relative;display:block;height:10px}
.cib{display:flex;flex-direction:column;gap:2px;min-width:0}
.cib small{font-family:"IBM Plex Mono",monospace;font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wrow .k .xsub{display:none;font-size:11.5px;color:var(--muted);white-space:normal}
.wrow .k .xsub .astate{margin-right:4px}
.wrow .c.up{color:var(--green-ink)}
.wrow .c.down{color:var(--fail-ink)}
.ci b{position:absolute;left:50%;top:0;bottom:0;width:1px;background:var(--line)}
.ci i{position:absolute;top:3px;height:4px;border-radius:2px;background:var(--muted)}
.ci i.up{background:var(--green)}
.ci i.down{background:var(--fail)}
.apreview.xcode{margin:0 18px 14px;white-space:pre-wrap;word-break:break-word}
.xhow{border-top:1px solid var(--line2);padding:8px 14px 0}
.xhow summary{cursor:pointer;color:var(--muted);font-size:12.5px;padding-bottom:8px}
.xhow .apreview.xcode{margin:0 0 14px}
.xg{display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--muted)}
.xgoals{display:flex;flex-wrap:wrap;gap:4px 14px}
.dnote{margin:0;color:var(--muted);font-size:12px}
@media (max-width:860px){.wrow .k .xsub{display:block}.xtable .wrow{grid-template-columns:minmax(0,1fr) 60px 56px 60px 56px 48px;}.xtable .wrow>:nth-child(6),.xtable .wrow>:nth-child(8){display:none}.xtable.xextra.xval .wrow{grid-template-columns:minmax(0,1fr) 72px 64px 72px 56px 48px}.xtable.xextra .wrow.h{font-size:11.5px}}
@media (max-width:560px){.xtable .wrow{grid-template-columns:minmax(0,1fr) 64px 60px 52px}.xtable .wrow>:nth-child(2),.xtable .wrow>:nth-child(3){display:none}.xtable.xextra .wrow,.xtable.xextra.xval .wrow{grid-template-columns:minmax(0,1fr) 72px 60px}.xtable.xextra .wrow>:nth-child(n+4){display:none}.xtable.xextra .wrow>:nth-child(2),.xtable.xextra .wrow>:nth-child(3){display:block}.xtable.xextra.xval .wrow>:nth-child(3){display:none}.xtable.xextra.xval .wrow>:nth-child(4){display:block}}
.wempty{padding:18px;margin:0;color:var(--muted);font-size:12.5px}
.werror{padding:18px;margin:0;color:var(--fail-ink);font-size:12.5px}
.wactions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
@media (max-width:900px){.webgroups{grid-template-columns:1fr}.kpis.webkpis{grid-template-columns:repeat(2,minmax(0,1fr))}.kpis.webkpis .kpi{grid-column:auto}.kpis.webkpis .kpi:first-child{grid-column:1/-1}.kpis.webkpis .kpi:nth-child(even){border-left:0}}
@media (max-width:760px){.wrow{grid-template-columns:minmax(0,1fr) 56px 56px 40px;gap:8px;padding-left:10px;padding-right:10px}.wrow.h{padding-left:10px;padding-right:10px}}
@media (min-width:1181px){.kpis.nolive{grid-template-columns:repeat(4,minmax(0,1fr))}.kpis.five{grid-template-columns:repeat(5,minmax(0,1fr)) 300px}.kpis.five.nolive{grid-template-columns:repeat(5,minmax(0,1fr))}}
.pubname{font-family:"IBM Plex Mono",monospace;font-size:13px;color:var(--ink)}
.vs-s{display:none}
@media (max-width:760px){.kpis.webkpis .kpi .d{white-space:normal;overflow:visible;text-overflow:clip}}
@media (max-width:760px){.drill{padding:4px 16px 12px}.drow{grid-template-columns:minmax(0,1fr) 52px 40px 56px;gap:8px;padding:6px 10px}.drow.h{padding:8px 10px}.drows.v .drow{grid-template-columns:minmax(0,1fr) 48px 48px 36px 52px}.vs-l{display:none}.vs-s{display:inline}.kpi .d{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.ctitle .s{display:none}.phead .legend{display:contents}.phead .ctitle{order:-2;flex:1 1 55%}.phead:has(.legend){justify-content:flex-start;column-gap:16px}.phead .legend>:last-child{order:-1;margin-left:auto}.phead .legend .i{font-size:12.5px}#bar.pub{gap:10px}#bar.pub .seg{flex:1 1 100%;margin-left:0}}
.pubtag{font-family:"IBM Plex Mono",monospace;font-size:11px;color:var(--muted);border:1px solid var(--line);border-radius:4px;padding:2px 6px}
.share{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.krow{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr) 72px 96px 96px 56px;gap:12px;align-items:center;padding:10px 18px;border-top:1px solid var(--line2);font-size:13px}
.krow.h{border-top:0;font-size:11.5px;color:var(--faint);font-family:"IBM Plex Mono",monospace;text-transform:lowercase}
.krow .lb{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.krow .px,.krow .d{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.krow .or{display:block;font-family:"IBM Plex Mono",monospace;font-size:11.5px;color:var(--faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.krow .x{border:0;background:none;color:var(--fail-ink);font-size:12px;padding:0;text-align:right}
.krow .x:hover{color:var(--fail-ink)}
.acc{justify-self:start;font-family:"IBM Plex Mono",monospace;font-size:11px;color:var(--muted);border:1px solid var(--line);border-radius:4px;padding:1px 6px}
.acc.m{color:var(--ink);border-color:var(--ink2)}
.krow.ik{grid-template-columns:minmax(0,1.2fr) minmax(0,1fr) 96px 96px 56px}
.krow .full{grid-column:1/-1;display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.krow .full code{flex:1 1 280px;min-width:0;font-family:"IBM Plex Mono",monospace;font-size:12px;word-break:break-all;color:var(--ink2)}
.kpick{display:flex;gap:8px;align-items:center;min-width:0}.kpick select{min-width:0}.kpick .btn{flex:none}
.knote{padding:12px 18px;font-size:12.5px;color:var(--muted);border-top:1px solid var(--line2)}
.arow{display:grid;grid-template-columns:minmax(0,1.5fr) 108px minmax(0,1fr) auto;gap:12px;align-items:center;padding:10px 18px;border-top:1px solid var(--line2)}
.arow:first-child{border-top:0}
.arow .an{min-width:0;display:flex;flex-direction:column;gap:2px}
.arow .an b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.arow .an span,.arow .ad{font-family:"IBM Plex Mono",monospace;font-size:11.5px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.arow .ad{display:flex;flex-direction:column;gap:2px}
.astate{justify-self:start;font-family:"IBM Plex Mono",monospace;font-size:11px;border:1px solid var(--line);border-radius:4px;padding:1px 6px;color:var(--muted)}
.astate.firing{color:var(--fail-ink);border-color:var(--warn-line);background:var(--warn-bg)}
.astate.pending{color:var(--mark);border-color:var(--mark)}
.astate.recovered{color:var(--green-ink);border-color:var(--green-soft)}
.arow .aacts{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end}
.apreview{margin:0;padding:10px 12px;border:1px solid var(--line);border-radius:4px;background:var(--panel);font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--ink2);white-space:pre-wrap}
.atrans{padding:10px 18px;border-top:1px solid var(--line2);font-family:"IBM Plex Mono",monospace;font-size:11.5px;display:flex;flex-direction:column;gap:5px}
.atrans .ah{color:var(--muted)}
@media (max-width:900px){.arow{grid-template-columns:minmax(0,1fr) auto}.arow .ad{grid-column:1/-1}.arow .aacts{grid-column:1/-1;justify-content:flex-start}}
.fresh{display:grid;gap:8px;padding:14px 18px;border-top:1px solid var(--line);background:var(--sel)}
.fresh[hidden]{display:none}
.fresh code{font-family:"IBM Plex Mono",monospace;font-size:12.5px;word-break:break-all;color:var(--ink)}
@media (max-width:760px){.krow{grid-template-columns:minmax(0,1fr) 64px 48px}.krow.ik{grid-template-columns:minmax(0,1fr) 48px}.krow.h,.krow .px,.krow .d{display:none}}
.share a{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--ink)}
/* Retention */
.rt{display:grid;grid-template-columns:300px minmax(0,1fr);gap:28px;align-items:start}
.rt aside{display:flex;flex-direction:column;gap:20px;position:sticky;top:20px}
.crumb{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--faint)}
.rt h1,.kp h1{font-size:24px;font-weight:400;letter-spacing:-.01em;margin:4px 0 6px}
.lede{color:var(--muted);margin:0;font-size:13.5px}
.cap{font-family:"IBM Plex Mono",monospace;font-size:11px;color:var(--faint);text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px}
.tree{border:1px solid var(--line);border-radius:4px;background:var(--panel);overflow:hidden}
.tree a{display:flex;align-items:center;gap:6px;padding:9px 14px;border-top:1px solid var(--line2);color:var(--ink);text-decoration:none}
.tree a:first-child{border-top:0}
.tree a:hover{background:var(--sel)}
.tree a[aria-current]{background:var(--sel);box-shadow:inset 2px 0 0 var(--green);font-weight:500}
.tree .br{font-family:"IBM Plex Mono",monospace;color:var(--faint2);white-space:pre}
.tree .nm{font-family:"IBM Plex Mono",monospace;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tree .kd{margin-left:auto;font-size:11.5px;color:var(--faint);font-weight:400}
.lg{display:flex;flex-direction:column;gap:6px;font-size:12.5px;color:var(--muted)}
.lg span{display:inline-flex;align-items:center;gap:8px}
.lg i{width:14px;height:6px;display:inline-block}
.tier{display:grid;grid-template-columns:130px minmax(0,1fr) 220px 96px;gap:20px;align-items:center;padding:14px 18px;border-top:1px solid var(--line2)}
.tier.head{padding:10px 18px;border-top:0;border-bottom:1px solid var(--line);font-size:12px;color:var(--muted)}
.tier.head+.tier{border-top:0}
.tier .nm{display:flex;flex-direction:column}
.tier .nm b{font-family:"IBM Plex Mono",monospace;font-weight:500}
.tier .nm span{font-size:12px;color:var(--muted)}
.scale{position:relative;height:14px;font-family:"IBM Plex Mono",monospace;font-size:11px;color:var(--faint)}
.scale span{position:absolute;top:0;line-height:14px;white-space:nowrap}
.hz{position:relative;height:28px}
.hz .g{position:absolute;top:0;bottom:0;width:1px;background:var(--line2)}
.hz .b{position:absolute;left:0;top:9px;height:10px;border-radius:0 2px 2px 0}
.hz .gh{position:absolute;left:0;top:7px;height:14px;border:1px dashed var(--faint2);border-left:0;border-radius:0 2px 2px 0}
.hz .bl{position:absolute;top:-6px;transform:translateX(6px);font-family:"IBM Plex Mono",monospace;font-size:11px;color:var(--ink2);white-space:nowrap}
.hz .ghl{position:absolute;bottom:-8px;transform:translateX(6px);font-family:"IBM Plex Mono",monospace;font-size:10.5px;color:var(--faint);white-space:nowrap}
.keep{display:flex;align-items:center;gap:10px}
.field{display:flex;align-items:center;height:32px;border:1px solid var(--line);border-radius:4px;background:var(--bg);padding:0 8px;gap:4px;width:96px}
.field.set{border-color:var(--green);background:var(--panel)}
.field.off{opacity:.45}
.field input{width:100%;border:0;background:none;outline:none;font-family:"IBM Plex Mono",monospace;font-size:13px;text-align:right;padding:0}
.field span{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--faint)}
.cb{display:inline-flex;align-items:center;gap:8px;border:0;background:none;padding:0;font-size:12.5px;color:var(--ink2)}
.cb i{width:14px;height:14px;border:1px solid var(--faint2);border-radius:3px;display:inline-flex;align-items:center;justify-content:center;background:var(--panel)}
.cb[aria-checked=true] i{background:var(--ink);border-color:var(--ink)}
.cb[aria-checked=true] i::after{content:"";width:7px;height:4px;border-left:2px solid var(--bg);border-bottom:2px solid var(--bg);transform:rotate(-45deg) translate(1px,-1px)}
.src{justify-self:start;font-family:"IBM Plex Mono",monospace;font-size:11.5px;color:var(--faint);padding:2px 6px;border-radius:3px}
.src.here{background:var(--chip);color:var(--green-ink)}
.tfoot{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;padding:12px 18px;border-top:1px solid var(--line)}
.tfoot .c{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--muted)}
.tfoot .row{display:flex;align-items:center;gap:10px}
.two-up{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:20px}
pre.policy{margin:0;padding:14px 18px;font:12.5px/1.8 "IBM Plex Mono",monospace;overflow-x:auto}
pre.policy .k{color:var(--green-ink)}
pre.policy .c{color:var(--faint)}
.rg{display:grid;grid-template-columns:72px minmax(0,1fr) auto;gap:12px;align-items:center;padding:9px 18px;border-top:1px solid var(--line2);font-family:"IBM Plex Mono",monospace;font-size:12.5px}
.rg:first-of-type{border-top:0}
.rg .tr{display:inline-flex;align-items:center;gap:8px}
.rg .tr i{width:8px;height:8px;display:inline-block}
.rg .pt{color:var(--muted)}
.warn{display:flex;gap:12px;padding:14px 18px;border:1px solid var(--warn-line);border-radius:4px;background:var(--warn-bg)}
.warn i{flex:0 0 3px;background:var(--fail)}
.warn div{display:flex;flex-direction:column;gap:2px;font-size:13px;color:var(--ink2)}
.warn b{font-weight:500;color:var(--fail-ink)}
.rt .msg{margin:0}
@media (max-width:1180px){.kpis:not(.webkpis){grid-template-columns:repeat(2,minmax(0,1fr))}.kpis:not(.webkpis) .kpi:nth-child(odd){border-left:0}.kpis.five:not(.webkpis) .kpi:nth-child(5){grid-column:1/-1}.kpis:not(.webkpis) .kpi:nth-child(n+3){border-top:1px solid var(--line)}.kpi.live{grid-column:1/-1;border-left:0}.cols{grid-template-columns:1fr}}
@media (max-width:900px){.rt{grid-template-columns:minmax(0,1fr)}.rt aside{position:static}.two-up{grid-template-columns:1fr}.tier{grid-template-columns:110px minmax(0,1fr);row-gap:10px}.tier.head{display:none}.tier .keep{grid-column:1/-1}.field{flex:0 0 96px}}
.acts{display:flex;align-items:center;gap:20px}
body{min-height:100vh;display:flex;flex-direction:column}#app{flex:1 0 auto}
.sfoot{border-top:1px solid var(--line)}
.sfoot .in{max-width:1376px;margin:0 auto;padding:24px 32px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px 24px;font-size:12.5px;color:var(--muted)}
.sfoot .in>span:last-child{display:flex;gap:24px}
.sfoot a{color:var(--muted);text-decoration:none}.sfoot a:hover{color:var(--ink)}
@media (max-width:760px){.sfoot .in{padding:20px 16px}}
@media (max-width:900px){.top .in{position:relative;padding-top:0;padding-bottom:10px;gap:0}.top .brand{height:52px}#bar{flex-basis:100%;min-width:0;gap:10px 12px;align-self:auto}#bar:empty{display:none}.slash,#bar>.sp{display:none}.scope{order:1;flex:1 1 100%;max-width:none}.scope .dd-btn{height:36px}.scope .dd-menu{max-width:100%}.scope .dd-o{white-space:normal;overflow-wrap:anywhere}.dd-o{min-height:40px}.tabs{order:2;flex:0 1 auto;min-width:0;min-height:36px;max-width:100%;overflow-x:auto;scrollbar-width:none}.tabs::-webkit-scrollbar{display:none}.tabs a:focus-visible{outline-offset:-2px}.seg{order:3;flex:1 1 180px;margin-left:auto}.seg button{flex:1 1 0;min-width:0;height:34px}.acts{position:absolute;top:0;right:32px;height:52px;gap:16px}.acts .btn{padding:0 10px}}
@media (max-width:760px){.top .in,main{padding-left:16px;padding-right:16px}.tabs a{padding:0 7px}.acts{right:16px}main{padding-top:16px;gap:16px}.kpi{padding:14px 16px}.phead{padding:12px 16px}.plotbox{padding:12px 10px 6px}.rt h1{font-size:22px}.tier{padding:14px 16px}.mform .two{grid-template-columns:minmax(0,1fr)}.ev,.uvt .ev{grid-template-columns:minmax(0,1fr) 80px 110px}.ev .type,.ev .spark,.ev .seen,.ev .uv,.ev .h-type,.ev .h-trend,.ev .h-seen,.ev .h-uv{display:none}.kpi .v{font-size:26px}}
</style>
</head>
<body>
<header class="top"><div class="in"><a class="brand" href="${pub ? "/" : "/dashboard"}" title="${pub ? "OpenCounter" : "Dashboard home"}">${LOGO}<span>OpenCounter</span></a><div id="bar"></div></div></header>
<div id="quota" class="quota" role="status" hidden></div>
<div id="app"></div>
<footer class="sfoot"><div class="in mono"><span>OpenCounter · MIT License</span><span><a href="/">Website</a><a href="/docs">Docs</a><a href="${REPO}">GitHub</a></span></div></footer>
<script nonce="${nonce}" src="/dashboard/number-flow.js?v=${NUMBER_FLOW_VERSION}"></script>
<script nonce="${nonce}">
"use strict";
const STORE = "opencounter.adminToken";
/** Set on a public project's page: { project, buckets }, or { missing: true }. */
const PUB = ${pubJson};
/** Set when the server signed the person in with a cookie: { who, signIn, signOut, limit, avatar }. */
const SESSION = ${sessionJson};
/** A share link whose owner turned its live view on: live counts and the latest events, like the owner's own view. */
const LIVE_SHARE = !!(PUB && PUB.share && PUB.live);
/** Histogram bin lower edges, matching the server's v1 boundaries for live percentile updates. */
const TIMING_BOUNDS = ${JSON.stringify(HISTOGRAM_BOUNDARIES)};
/** A public page, or a share link without live view: it polls instead of holding live sockets. */
const POLLS = !!PUB && !LIVE_SHARE;
/** How often a public page fetches again; it has no live sockets. */
const PUBLIC_POLL_MS = 30000;
/** At most how often live pushes fetch again: a gauge's series, stats with property filters, recent events. */
const GAUGE_MS = 5000;
const STATS_MS = 30000;
const RECENT_MS = 5000;
/** How often an open dashboard refreshes rolling active visitors, only while the tab is visible. */
const ACTIVE_POLL_MS = 20000;
let activeTimer = 0;
let pollTimer = 0;
/** How long a hidden tab keeps its live sockets, so a quick switch away and back costs nothing. */
const HIDDEN_CLOSE_MS = 60000;
const PREFS = "opencounter.dashboard";
${STATS_ORDER_SCRIPT}
${STATS_COMPARE_SCRIPT}
${STATS_FORMULA_SCRIPT}
const RANGES = { "1h": "5m", "24h": "15m", "7d": "1h", "30d": "1d", "90d": "1d" };
const RANGE_DAYS = { "1h": 1 / 24, "24h": 1, "7d": 7, "30d": 30, "90d": 90 };
const RANGE_NAMES = { "1h": "last hour", "24h": "last 24 hours", "7d": "last 7 days", "30d": "last 30 days", "90d": "last 90 days" };
/** What the main chart shows. Outcomes stacks ok, no status and failed; the others are lines. */
const app = document.getElementById("app");
const bar = document.getElementById("bar");
// With a session the cookie does the signing in; token only marks the page as signed in.
let token = PUB ? null : SESSION ? "session" : read(STORE);
let prefs = Object.assign({ range: "24h" }, safeJson(read(PREFS)));
if (!(prefs.range in RANGES)) prefs.range = "24h";
// A public page offers only the ranges its owner shares, and opens on 24h or the shortest of them.
const SHOWN_RANGES = PUB && PUB.ranges ? Object.keys(RANGES).filter((r) => PUB.ranges.includes(r)) : Object.keys(RANGES);
if (!SHOWN_RANGES.includes(prefs.range)) prefs.range = SHOWN_RANGES.includes("24h") ? "24h" : SHOWN_RANGES[0];
let side = null;
let view = null;
let mainEl = null;
let loadSeq = 0;
let overviewSections = null;
/** How often an open overview moves its time window and ages its "last seen" times. */
const CLOCK_MS = 20000;
let clockTimer = 0;
// Live pushes redraw the page many times a second. A redraw between pressing a button and letting
// go swaps the button out, and the browser then drops the click, so redraws wait for the release.
let pressing = false;
let afterRelease = [];
const whenReleased = (fn) => { if (pressing) afterRelease.push(fn); else fn(); };
document.addEventListener("pointerdown", (e) => { if (e.isPrimary) pressing = true; }, true);
for (const type of ["pointerup", "pointercancel"]) document.addEventListener(type, (e) => {
  if (!e.isPrimary || !pressing) return;
  pressing = false;
  // The click follows pointerup in the same task; redraw once it has been delivered.
  setTimeout(() => { const fns = afterRelease; afterRelease = []; for (const fn of fns) fn(); });
}, true);

// The events list sorts itself by count, so a live redraw can move a row just as someone reaches for
// it. While a mouse is over the list, or a right-click menu is open, redraws leave the list alone and
// the last one runs after. Touch does not hover: a finger's last position must not hold the list.
let overList = false;
let afterList = null;
let listTimer = 0;
/** The events list on screen: the view it was drawn for, and the page around it. */
let listShown = null;
const listHeld = () => overList || !!ctxClose;
const whenListFree = (fn) => { afterList = fn; };
/** Runs the waiting redraw soon; the pause lets a pointer that a closed menu uncovers report itself. */
function settleList() {
  clearTimeout(listTimer);
  listTimer = setTimeout(() => {
    if (listHeld() || !afterList) return;
    const fn = afterList;
    afterList = null;
    fn();
  }, 150);
}
function trackList(over) {
  if (over === overList) return;
  overList = over;
  if (!over) settleList();
}
for (const type of ["pointerover", "pointermove"]) document.addEventListener(type, (e) => {
  trackList(e.pointerType !== "touch" && !!e.target.closest && !!e.target.closest(".evlist"));
}, { capture: true, passive: true });
// Out of the window altogether.
document.addEventListener("pointerout", (e) => { if (!e.relatedTarget) trackList(false); }, true);
document.addEventListener("visibilitychange", () => { if (document.hidden) trackList(false); });

// A hidden tab fetches nothing. A fetch that comes due meanwhile is skipped and the view is marked
// stale; after HIDDEN_CLOSE_MS the live sockets close too. Back on screen, a stale view loads once.
let staleSeq = -1;
let hideTimer = 0;
/** True, and the current view marked stale, when the tab is hidden and a fetch should wait. */
function holdWhileHidden() {
  if (!document.hidden) return false;
  staleSeq = loadSeq;
  return true;
}
document.addEventListener("visibilitychange", () => {
  clearTimeout(hideTimer);
  if (document.hidden) {
    hideTimer = setTimeout(() => { if (document.hidden && live) { stopLive(); staleSeq = loadSeq; drawPulse(); } }, HIDDEN_CLOSE_MS);
    return;
  }
  if (staleSeq === loadSeq && mainEl && mainEl.isConnected) {
    staleSeq = -1;
    load(mainEl, true, true, true);
    if (openDrill && openDrill.el.refresh) openDrill.el.refresh();
  }
});

function read(k) { try { return localStorage.getItem(k); } catch { return null; } }
function write(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} }
function safeJson(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
function savePrefs() { write(PREFS, JSON.stringify({ range: prefs.range })); }

/**
 * An in-page dialog in place of the browser's alert and confirm. Resolves with true for the
 * confirm button and false for cancel, Esc or a click outside. body adds elements under the
 * message; check(), when given, returns an error to show instead of closing.
 */
function dialog({ title, message, body = [], ok = "OK", cancel = "Cancel", danger = false, check = null, wide = false }) {
  return new Promise((resolve) => {
    const err = el("span", { class: "msg bad", hidden: true });
    const okBtn = el("button", { class: "btn small " + (danger ? "danger" : "primary"), type: "submit", text: ok });
    const kids = [title ? el("h2", { text: title }) : null, message ? el("p", { text: message }) : null, ...body, err,
      el("div", { class: "acts" }, cancel ? el("button", { class: "btn small", type: "button", text: cancel, onclick: () => d.close("") }) : null, okBtn)];
    const d = el("dialog", { class: "dlg" + (wide ? " wide" : ""), "aria-label": title || message || ok },
      el("form", { method: "dialog", onsubmit: (e) => {
        e.preventDefault();
        const problem = check ? check() : null;
        if (problem) { err.textContent = problem; err.hidden = false; return; }
        d.close("ok");
      } }, ...kids));
    d.addEventListener("click", (e) => { if (e.target === d) d.close(""); });
    d.addEventListener("close", () => { d.remove(); resolve(d.returnValue === "ok"); });
    document.body.append(d);
    d.showModal();
    okBtn.focus();
  });
}
/** Asks before an action; resolves true when confirmed. */
function ask(message, ok, danger = true) { return dialog({ message, ok, danger }); }
/** Shows a message with one button, for errors. */
function notice(message) { return dialog({ title: "Something went wrong", message, cancel: null }); }
/**
 * Moving an open modal dialog (a refresh re-inserts the panels) drops it out of the top layer: it stays
 * open but without its backdrop. Show those sheets as modal again once they are back in the page.
 */
function keepSheetsModal(root) {
  if (!root || !root.isConnected || typeof root.querySelectorAll !== "function") return;
  for (const d of root.querySelectorAll("dialog.sheet[open]")) {
    if (d.matches(":modal")) continue;
    d.close();
    d.showModal();
  }
}

/**
 * Note the focused field inside these sections and its selection; the returned function puts both
 * back after the sections were moved, which drops focus.
 */
function keptFocus(uis) {
  const at = document.activeElement;
  if (!at || !uis.some((ui) => ui && typeof ui.panel.contains === "function" && ui.panel.contains(at))) return () => {};
  let sel = null;
  try { if (typeof at.selectionStart === "number") sel = [at.selectionStart, at.selectionEnd]; } catch {}
  return () => {
    if (!at.isConnected || document.activeElement === at) return;
    try { at.focus({ preventScroll: true }); if (sel) at.setSelectionRange(sel[0], sel[1]); } catch {}
  };
}

/**
 * A panel's add/edit form in a sheet that slides in from the right over the dimmed page, so an open
 * form can't go unnoticed below the fold. It lives inside the panel, so it goes away with it.
 * Escape, the close button and a click on the dimmed page all go through onClose.
 */
function sideSheet(form, onClose, wide = false) {
  const title = el("h2", {});
  const d = el("dialog", { class: "sheet" + (wide ? " wide" : "") },
    el("div", { class: "sheet-h" }, title, el("button", { type: "button", class: "sheet-x", "aria-label": "Close", title: "Close", text: "\\u00d7", onclick: () => onClose() })),
    form);
  d.addEventListener("cancel", (e) => { e.preventDefault(); onClose(); });
  d.addEventListener("click", (e) => { if (e.target === d) onClose(); });
  form.hidden = false;
  return {
    node: d,
    open(text) {
      title.textContent = text;
      d.setAttribute("aria-label", text);
      if (!d.open && d.isConnected) d.showModal();
    },
    close() { if (d.open) d.close(); },
    isOpen: () => d.open,
  };
}

function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "text") e.textContent = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) e.append(kid);
  return e;
}
/**
 * Our own dropdown, in place of the system select. groups: [{ label?, items: [{ value, text }] }].
 * Keyboard: arrows move, Enter or Space picks, Escape closes, typing a letter jumps.
 * The returned node's setValue shows another pick without calling onChange.
 */
function dropdown({ cls, label, value, groups, onChange, disabled, title, align }) {
  const items = groups.flatMap((g) => g.items);
  let cur = items.find((it) => it.value === value) || items[0];
  const chev = svg("svg", { width: 10, height: 10, viewBox: "0 0 10 10", "aria-hidden": "true" });
  chev.append(svg("path", { d: "M2 3.5l3 3 3-3", fill: "none", stroke: "currentColor", "stroke-width": "1.4", "stroke-linecap": "round", "stroke-linejoin": "round" }));
  const btn = el("button", { type: "button", class: "dd-btn", "aria-haspopup": "listbox", "aria-expanded": "false", "aria-label": label, title, disabled: !!disabled },
    el("span", { class: "t", text: cur ? cur.text : "" }), chev);
  const box = el("span", { class: "dd" + (cls ? " " + cls : "") }, btn);
  let menu = null, opts = [], act = -1;
  const mark = (i) => { opts.forEach((o, k) => o.classList.toggle("act", k === i)); act = i; if (opts[i]) opts[i].scrollIntoView({ block: "nearest" }); };
  const close = (focus) => {
    if (!menu) return;
    menu.remove(); menu = null; opts = [];
    box.classList.remove("open"); btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    if (focus) btn.focus();
  };
  const pick = (it) => { close(true); if (it.value !== value) onChange(it.value); };
  const outside = (e) => { if (!box.contains(e.target)) close(false); };
  const open = () => {
    if (menu || disabled) return;
    menu = el("div", { class: "dd-menu" + (align === "end" ? " end" : ""), role: "listbox", "aria-label": label },
      groups.map((g) => [g.label ? el("div", { class: "dd-g", role: "presentation", text: g.label }) : null,
        g.items.map((it) => {
          const o = el("button", { type: "button", class: "dd-o", role: "option", tabindex: "-1", "aria-selected": String(it.value === value), text: it.text,
            onclick: () => pick(it), onpointermove: () => mark(opts.indexOf(o)) });
          opts.push(o);
          return o;
        })]));
    box.append(menu);
    box.classList.add("open"); btn.setAttribute("aria-expanded", "true");
    // Open upward when there is no room below.
    const r = menu.getBoundingClientRect();
    if (r.bottom > innerHeight - 8 && box.getBoundingClientRect().top > r.height + 12) { menu.style.top = "auto"; menu.style.bottom = "calc(100% + 4px)"; }
    if (r.right > innerWidth - 8) menu.classList.add("end");
    mark(Math.max(0, items.indexOf(cur)));
    document.addEventListener("pointerdown", outside, true);
  };
  btn.addEventListener("click", () => (menu ? close(true) : open()));
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && menu) { e.preventDefault(); close(true); return; }
    if (e.key === "Tab") { close(false); return; }
    if (!menu) { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); open(); } return; }
    if (e.key === "ArrowDown") { e.preventDefault(); mark(Math.min(opts.length - 1, act + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); mark(Math.max(0, act - 1)); }
    else if (e.key === "Home") { e.preventDefault(); mark(0); }
    else if (e.key === "End") { e.preventDefault(); mark(opts.length - 1); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (items[act]) pick(items[act]); }
    else if (e.key.length === 1) {
      const k = e.key.toLowerCase();
      const n = items.findIndex((it, i) => i > act && it.text.toLowerCase().startsWith(k));
      const m = n >= 0 ? n : items.findIndex((it) => it.text.toLowerCase().startsWith(k));
      if (m >= 0) mark(m);
    }
  });
  box.setValue = (next) => {
    close(false);
    value = next;
    cur = items.find((it) => it.value === value) || items[0];
    btn.firstChild.textContent = cur ? cur.text : "";
  };
  return box;
}
/**
 * A right-click menu on node. items() returns [{ text, onClick }], or nothing to leave the
 * browser's own menu. heading() names what the menu acts on. The context-menu key and
 * Shift+F10 open it too, under the node; arrows move, Enter picks, Escape closes.
 */
let ctxClose = null;
function onCtx(node, heading, items) {
  node.addEventListener("contextmenu", (e) => {
    const list = items();
    if (!list || !list.length) return;
    e.preventDefault();
    e.stopPropagation();
    if (ctxClose) ctxClose(false);
    const opts = [];
    const close = (focus) => {
      menu.remove(); ctxClose = null; settleList();
      document.removeEventListener("pointerdown", outside, true);
      removeEventListener("scroll", gone, true); removeEventListener("blur", gone); removeEventListener("resize", gone);
      if (focus && node.isConnected) node.focus();
    };
    const outside = (ev) => { if (!menu.contains(ev.target)) close(false); };
    const gone = () => close(false);
    const menu = el("div", { class: "cmenu", role: "menu", "aria-label": heading },
      el("div", { class: "dd-g", role: "presentation", text: heading }),
      list.map((it) => {
        const o = el("button", { type: "button", class: "dd-o", role: "menuitem", tabindex: "-1", text: it.text,
          onclick: () => { close(false); it.onClick(); }, onpointermove: () => o.focus() });
        opts.push(o);
        return o;
      }));
    menu.addEventListener("keydown", (ev) => {
      const i = opts.indexOf(document.activeElement);
      if (ev.key === "Escape" || ev.key === "Tab") { ev.preventDefault(); close(true); }
      else if (ev.key === "ArrowDown") { ev.preventDefault(); opts[Math.min(opts.length - 1, i + 1)].focus(); }
      else if (ev.key === "ArrowUp") { ev.preventDefault(); opts[Math.max(0, i - 1)].focus(); }
    });
    document.body.append(menu);
    // From the keyboard there is no pointer position: open under the node.
    let x = e.clientX, y = e.clientY;
    if (!x && !y) { const r = node.getBoundingClientRect(); x = r.left + 12; y = r.bottom; }
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + "px";
    menu.style.top = Math.max(8, y + r.height > innerHeight - 8 ? y - r.height : y) + "px";
    opts[0].focus();
    ctxClose = close;
    document.addEventListener("pointerdown", outside, true);
    addEventListener("scroll", gone, true); addEventListener("blur", gone); addEventListener("resize", gone);
  });
}
const SVG = "http://www.w3.org/2000/svg";
function svg(tag, attrs, text) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}
/**
 * A hover card for a chart mark: a heading, then rows of [color, label, value], or note lines.
 * One card is shared by every chart; it follows the pointer and also opens on tap.
 */
function tip(node, data) {
  node.__tip = data;
  node.setAttribute("aria-label", [data.head, ...(data.rows || []).map((r) => r[1] + " " + r[2]), ...(data.notes || [])].join(", "));
  return node;
}
let ttBox = null;
let ttOn = null;
function ttHide() {
  if (ttOn) ttOn.classList.remove("on");
  ttOn = null;
  if (ttBox) ttBox.classList.remove("on");
}
function ttShow(node, x, y) {
  if (!ttBox) { ttBox = el("div", { class: "tt", role: "tooltip" }); document.body.append(ttBox); }
  if (ttOn !== node) {
    if (ttOn) ttOn.classList.remove("on");
    ttOn = node;
    node.classList.add("on");
    const d = node.__tip;
    ttBox.replaceChildren(el("div", { class: "h", text: d.head }),
      ...(d.rows || []).map(([c, k, v]) => { const sw = el("i", {}); if (c) sw.style.background = c; else sw.style.visibility = "hidden"; return el("div", { class: "r" }, sw, el("span", { text: k }), el("b", { text: v })); }),
      ...(d.notes || []).map((t) => el("div", { class: "note", text: t })));
    ttBox.classList.add("on");
  }
  const w = ttBox.offsetWidth, h = ttBox.offsetHeight, pad = 12;
  let left = x + 14, top = y - h - 12;
  if (left + w > innerWidth - pad) left = x - w - 14;
  if (left < pad) left = Math.max(pad, Math.min(innerWidth - w - pad, x - w / 2));
  if (top < pad) top = y + 18;
  ttBox.style.transform = "translate(" + Math.round(left) + "px," + Math.round(top) + "px)";
}
function tipTarget(t) { while (t && t !== document) { if (t.__tip) return t; t = t.parentNode; } return null; }
document.addEventListener("pointermove", (e) => { const t = tipTarget(e.target); if (t) ttShow(t, e.clientX, e.clientY); else if (ttOn) ttHide(); });
document.addEventListener("pointerdown", (e) => { const t = tipTarget(e.target); if (t) ttShow(t, e.clientX, e.clientY); else ttHide(); });
document.addEventListener("pointerleave", ttHide);
document.addEventListener("click", (e) => { if (!tipTarget(e.target)) ttHide(); });
addEventListener("scroll", () => { if (ttOn && matchMedia("(hover:hover)").matches) ttHide(); }, { passive: true });

class Unauthorized extends Error {}
/**
 * Set while a project is shown with only some of its buckets picked: { root, buckets }. Reads
 * under the project then ask for those buckets only.
 */
let narrow = null;
async function api(path, method, data, options) {
  if (!method && narrow && path.startsWith(narrow.root + "/")) path += (path.includes("?") ? "&" : "?") + "buckets=" + narrow.buckets;
  const auth = PUB && PUB.share ? PUB.share : token && !SESSION ? token : null;
  const init = { headers: auth ? { authorization: "Bearer " + auth } : {}, signal: options && options.signal };
  if (method) {
    init.method = method;
    if (data !== undefined) { init.body = JSON.stringify(data); init.headers["content-type"] = "application/json"; }
  }
  const res = await fetch(path, init);
  if (res.status === 401) throw new Unauthorized();
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error((body && body.error && body.error.message) || "Request failed (" + res.status + ")");
    err.status = res.status;
    if (body && body.error && body.error.code) err.code = body.error.code;
    throw err;
  }
  return body;
}
/**
 * Splits one event by its properties, from raw events, in a panel that opens under its row: pick a property, click a value to
 * keep only events with it, then split again by another property, up to MAX_DRILL levels. The
 * path survives reloads of the same event, so a new range keeps where you were.
 */
const MAX_DRILL = 3;
let drill = { event: "", path: [], key: "" };
/** The breakdown open under one row of the events table: kept across redraws and quiet reloads. */
let openDrill = null;
function drillPanel(root, event, origTools) {
  if (drill.event !== event) drill = { event, path: [], key: "" };
  let tools = origTools;
  const box = el("div", { class: "drill", "aria-label": "Break down " + event });
  let seq = 0;
  const label = (x) => x === null ? "(not set)" : String(x);
  // quiet: a live refresh, which keeps what is on screen until the new numbers arrive.
  const go = async (quiet) => {
    const my = ++seq;
    const where = {};
    for (const p of drill.path) where[p.key] = p.value;
    const base = { name: event, range: prefs.range };
    if (drill.path.length) base.where = JSON.stringify(where);
    // Right-click a crumb to add the count up to it to the stats.
    const crumbMenu = (node, path) => onCtx(node, whereText(event, path), () => pinStat ? [{ text: "Add to stats", onClick: () => pinStat({ name: event, where: path }) }] : null);
    const first = el("button", { type: "button", class: "linkbtn", text: event, disabled: !drill.path.length, onclick: () => { drill.path = []; go(); } });
    crumbMenu(first, []);
    const crumbs = el("div", { class: "crumbs" }, first,
      drill.path.map((p, i) => {
        const b = el("button", { type: "button", class: "linkbtn", text: p.key + " = " + label(p.value), disabled: i === drill.path.length - 1,
          onclick: () => { drill.key = drill.path[i + 1].key; drill.path = drill.path.slice(0, i + 1); go(); } });
        crumbMenu(b, drill.path.slice(0, i + 1).map((q) => ({ key: q.key, value: q.value })));
        return [el("span", { class: "muted", text: "›" }), b];
      }));
    if (!quiet) box.replaceChildren(el("div", { class: "dh" }, crumbs, tools), el("p", { class: "dnote", text: "Loading properties…" }));
    let keys, settings;
    try {
      [keys, settings] = await Promise.all([
        api(root + "/props?" + new URLSearchParams(base)),
        api(root + "/property-rollups?" + new URLSearchParams({ name: event })).catch(soft),
      ]);
    } catch (x) { if (my === seq && !quiet) box.replaceChildren(el("p", { class: "dnote err", text: x.message })); soft(x); return; }
    if (my !== seq) return;
    // The mouse reached the list while this was on its way: try again once it has left.
    if (quiet && listHeld()) { box.refresh(); return; }
    const used = new Set(drill.path.map((p) => p.key));
    const known = new Map(keys.keys.map((k) => [k.key, k]));
    for (const p of settings?.events?.[0]?.properties ?? []) if (!known.has(p.key)) known.set(p.key, { key: p.key, total: 0 });
    const free = [...known.values()].filter((k) => !used.has(k.key));
    const since = Date.parse(keys.rawFrom), from = Date.parse(keys.from), to = Date.parse(keys.to);
    const note = since >= to ? "Raw events are not kept here, so properties cannot be split."
      : "From raw events" + (since > from + 6e4 ? ", since " + stamp(since) : "") + ".";
    if (!free.length) {
      box.replaceChildren(el("div", { class: "dh" }, crumbs, tools), el("p", { class: "dnote", text: since >= to ? note
        : drill.path.length ? "No other properties on these events." : "No properties on " + event + " in this range. Send props with the event to split it here." }));
      return;
    }
    if (!free.some((k) => k.key === drill.key)) drill.key = free[0].key;
    const pick = dropdown({ label: "Property", value: drill.key, align: "start",
      groups: [{ items: free.map((k) => ({ value: k.key, text: k.key })) }], onChange: (val) => { drill.key = val; go(); } });
    const head = el("div", { class: "dh" }, crumbs, el("span", { class: "by" }, el("span", { class: "muted", text: "by" }), pick, tools));
    if (!quiet) box.replaceChildren(head, el("p", { class: "dnote", text: "Loading…" }));
    let br;
    try { br = await api(root + "/breakdown?" + new URLSearchParams(Object.assign({ by: "prop:" + drill.key, limit: "20" }, base))); } catch (x) { if (my === seq && !quiet) box.replaceChildren(head, el("p", { class: "dnote err", text: x.message })); soft(x); return; }
    if (my !== seq) return;
    if (quiet && listHeld()) { box.refresh(); return; }
    const total = br.rows.reduce((a, r) => a + r.total, 0);
    const rollupSince = br.rollupFrom ? Date.parse(br.rollupFrom) : null;
    const dataNote = br.source === "rollup"
      ? "From property rollups" + (rollupSince !== null ? ", recorded since " + stamp(rollupSince) : "") + ". Visitors are not counted in property rollups."
      : br.source === "mixed"
        ? "From property rollups, with raw events filling partial slots at the edges. Visitors are not counted in property rollups."
        : note;
    const deeper = drill.path.length < MAX_DRILL && free.length > 1;
    // Visitors per value, when the bucket records who sent raw events.
    const vis = br.uniquesFrom ? Date.parse(br.uniquesFrom) : null;
    const rows = br.rows.map((r) => {
      const share = total ? r.total / total : 0;
      const fill = el("i", {});
      fill.style.width = (share * 100).toFixed(1) + "%";
      const rated = r.ok + r.fail > 0;
      const attrs = { class: "drow" + (deeper ? " go" : "") };
      const narrow = () => { drill.path = drill.path.concat([{ key: drill.key, value: r.key }]); drill.key = ""; go(); };
      if (deeper) Object.assign(attrs, { role: "button", tabindex: "0", title: "Keep only " + drill.key + " = " + label(r.key) + " and split further",
        onclick: narrow, onkeydown: (e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); narrow(); } } });
      const where = drill.path.map((p) => ({ key: p.key, value: p.value })).concat([{ key: drill.key, value: r.key }]);
      const node = el("div", attrs,
        el("span", { class: "k" }, el("span", { class: "kl" }, el("span", { class: r.key === null ? "muted" : "", text: label(r.key) })), el("span", { class: "track" }, fill)),
        el("span", { class: "c", text: fmt(r.total, "total") }),
        vis === null ? null : el("span", { class: "c", text: r.uniques === null || r.uniques === undefined ? "—" : fmt(r.uniques, "uniques") }),
        el("span", { class: "c m", text: Math.round(share * 100) + "%" }),
        el("span", { class: "c" + (rated && r.successRate < 0.95 ? " bad" : "") + (rated ? "" : " m"), text: rated ? fmt(r.successRate, "successRate") : "—" }));
      onCtx(node, whereText(event, where), () => pinStat ? [{ text: "Add to stats", onClick: () => pinStat({ name: event, where }) }] : null);
      return node;
    });
    box.replaceChildren(head,
      rows.length ? el("div", { class: "drows" + (vis === null ? "" : " v") }, el("div", { class: "drow h" }, el("span", { text: drill.key }), el("span", { class: "c", text: "Total" }),
        vis === null ? null : el("span", { class: "c", text: "Visitors", title: "A distinctId counts once in the range; an anonymous visitor once per UTC day" }),
        el("span", { class: "c", text: "Share" }), el("span", { class: "c", text: "Success" })), rows)
        : el("p", { class: "dnote", text: "No events in this range." }),
      el("p", { class: "dnote", text: dataNote + (vis !== null && vis > Math.max(from, since) + 6e4 ? " Visitors counted since " + stamp(vis) + "." : "") + (br.rows.length >= 20 ? " Top 20 values." : "") }));
  };
  go();
  // New events of this name: fetch the breakdown again, at most every 3 s, and not while its
  // property menu is open, a mouse is over the list or a pointer is pressed on it.
  let last = 0, timer = 0;
  box.refresh = () => {
    if (timer) return;
    timer = setTimeout(function again() {
      if (!box.isConnected) { timer = 0; return; }
      if (holdWhileHidden()) { timer = 0; return; }
      if (listHeld() || box.querySelector('[aria-expanded="true"]')) { timer = setTimeout(again, 1000); return; }
      timer = 0;
      last = Date.now();
      whenReleased(() => go(true));
    }, Math.max(0, last + 3000 - Date.now()));
  };
  return box;
}

/** For the side panels: a failed request leaves its panel empty, but a lost token still signs out. */
function soft(x) { if (x instanceof Unauthorized) throw x; return null; }

function tz() {
  const m = -new Date().getTimezoneOffset();
  const a = Math.abs(m);
  return (m < 0 ? "-" : "+") + String(Math.floor(a / 60)).padStart(2, "0") + ":" + String(a % 60).padStart(2, "0");
}
function isoT(t) { return new Date(t).toISOString(); }
function two(n) { return String(n).padStart(2, "0"); }
function hms(t) { const d = new Date(t); return two(d.getHours()) + ":" + two(d.getMinutes()) + ":" + two(d.getSeconds()); }
function stamp(t) { const d = new Date(t); return two(d.getMonth() + 1) + "-" + two(d.getDate()) + " " + two(d.getHours()) + ":" + two(d.getMinutes()); }
function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return Math.floor(s) + "s ago";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

/** How one metric is written; shared by plain text and the animated numbers. */
function numOpts(v, metric) {
  if (metric === "successRate") return { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 };
  // Formulas often give small rates (completions per second), which one decimal would write as zero.
  if (metric === "formula" && v && Math.abs(v) < 1) return { maximumSignificantDigits: 3 };
  return Math.abs(v) >= 1e4 ? { notation: "compact", maximumFractionDigits: 1 } : { maximumFractionDigits: 1 };
}
function fmt(v, metric) {
  if (v === null || v === undefined) return "—";
  return new Intl.NumberFormat("en", numOpts(v, metric)).format(v);
}

/**
 * Numbers that roll to their new value when live counts arrive. Redraws rebuild the panels, so
 * each number keeps one element per key and is moved into the new markup, then updated.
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
function monitorStateOf(n, now) {
  if (!n || n.expectedIntervalMs === null || n.expectedIntervalMs === undefined) return "unmonitored";
  if (!n.lastSeenAt) return "never_seen";
  const deadline = n.staleAt ? Date.parse(n.staleAt) : Date.parse(n.lastSeenAt) + n.expectedIntervalMs + (n.graceMs || 0);
  return (now || Date.now()) >= deadline ? "stale" : "fresh";
}
function monitorNum(key, n, metric) {
  if (monitorStateOf(n) === "never_seen") return el("span", { class: "dash", text: "—" });
  const value = num(key, n.lastValue, metric);
  value.classList.toggle("stale", monitorStateOf(n) === "stale");
  return value;
}
function bumpSeen(row, ts) {
  const at = new Date(ts).toISOString();
  if (!row.lastSeen || ts > Date.parse(row.lastSeen)) row.lastSeen = at;
  if (!row.lastSeenAt || ts > Date.parse(row.lastSeenAt)) {
    row.lastSeenAt = at;
    if (row.expectedIntervalMs !== null && row.expectedIntervalMs !== undefined) {
      const staleAt = ts + row.expectedIntervalMs + (row.graceMs || 0);
      row.staleAt = new Date(staleAt).toISOString();
      row.state = Date.now() >= staleAt ? "stale" : "fresh";
    }
  }
}
function monitorAge(n) {
  const t = Date.parse(n.lastSeenAt);
  return el("span", { class: "mon-age", "data-t": String(t), text: ago(t) });
}
function durationText(ms) {
  for (const [unit, size] of [["d", 86400000], ["h", 3600000], ["m", 60000], ["s", 1000]]) if (ms % size === 0) return Math.round(ms / size) + unit;
  return ms + "ms";
}
function durationValue(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  if (/^[0-9]+$/.test(raw)) {
    const n = Number(raw);
    return Number.isSafeInteger(n) && n <= 3650 * 86400000 ? n : null;
  }
  if (!/^\\s*[0-9]+(?:\\.[0-9]+)?(?:ms|s|m|h|d)(?:\\s*[0-9]+(?:\\.[0-9]+)?(?:ms|s|m|h|d))*\\s*$/i.test(raw)) return null;
  const units = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  let ms = 0;
  for (const part of raw.matchAll(/([0-9]+(?:\\.[0-9]+)?)(ms|s|m|h|d)/gi)) ms += Number(part[1]) * units[part[2].toLowerCase()];
  if (Math.abs(ms - Math.round(ms)) > 1e-6) return null;
  ms = Math.round(ms);
  return ms <= 3650 * 86400000 ? ms : null;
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


const STEP_MS = { "5m": 300000, "15m": 900000, "1h": 3600000, "1d": 86400000 };

/**
 * A small line of one value; it stretches to its box. It runs from the first known value at the left
 * edge to the last at the right, where the dot is: points missing at either end of the range take no
 * width, so two lines need not share a time scale. A relative line spans its own lowest to highest
 * value, for numbers such as a success rate that move little against zero. Any other line has zero
 * in its span, at the bottom unless a value is negative.
 */
function spark(points, key, color, relative) {
  const all = points.map((p) => p[key] ?? null);
  const known = (v) => v !== null;
  const real = all.filter(known);
  if (real.length < 2) return el("span", { class: "spark" });
  const vals = all.slice(all.findIndex(known), all.findLastIndex(known) + 1);
  const low = relative ? Math.min(...real) : Math.min(...real, 0);
  const span = Math.max(...real, 0) - low;
  const n = vals.length;
  // A relative line that never moves sits in the middle rather than on the floor.
  const y = (v) => relative && !span ? 12 : 22 - (20 * (v - low)) / (span || 1);
  // A null point has no value (missing data), so it breaks the line rather than reading as zero.
  const segments = [];
  let seg = [];
  vals.forEach((v, i) => {
    if (v === null) { if (seg.length) { segments.push(seg); seg = []; } return; }
    seg.push([(i / (n - 1)) * 120, y(v)]);
  });
  if (seg.length) segments.push(seg);
  const s = svg("svg", { viewBox: "0 0 120 24", preserveAspectRatio: "none", "aria-hidden": "true" });
  let last = null;
  for (const seg of segments) {
    last = seg[seg.length - 1];
    if (seg.length < 2) {
      s.append(svg("circle", { cx: seg[0][0].toFixed(1), cy: seg[0][1].toFixed(1), r: "1.5", fill: color }));
      continue;
    }
    const line = seg.map((p) => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
    s.append(svg("polygon", { points: line + " " + seg[seg.length - 1][0].toFixed(1) + ",24 " + seg[0][0].toFixed(1) + ",24", fill: color, opacity: "0.1" }));
    s.append(svg("polyline", { points: line, fill: "none", stroke: color, "stroke-width": "1.5", "stroke-linejoin": "round", "stroke-linecap": "round", "vector-effect": "non-scaling-stroke" }));
  }
  const dot = el("span", { class: "dot" });
  dot.style.background = color;
  if (last) dot.style.top = ((last[1] / 24) * 100).toFixed(1) + "%";
  return el("span", { class: "spark" }, s, dot);
}

/**
 * Page views (green) and visitors (violet) per day on one scale from zero, so the gap between the
 * lines is the views per visitor. Days before visitors were counted have no visitor point.
 */
function spark2(days) {
  const n = days.length;
  const top = Math.max(1, ...days.map((p) => p.total), ...days.map((p) => p.uniques ?? 0));
  const s = svg("svg", { viewBox: "0 0 120 24", preserveAspectRatio: "none", "aria-hidden": "true" });
  const box = el("span", { class: "spark" }, s);
  for (const [key, color] of [["total", "var(--green)"], ["uniques", "var(--uv)"]]) {
    const pts = [];
    days.forEach((p, i) => { if (p[key] !== null && p[key] !== undefined) pts.push([(i / (n - 1)) * 120, 22 - (20 * p[key]) / top]); });
    if (pts.length < 2) continue;
    const line = pts.map((q) => q[0].toFixed(1) + "," + q[1].toFixed(1)).join(" ");
    if (key === "total") s.append(svg("polygon", { points: line + " " + pts[pts.length - 1][0].toFixed(1) + ",24 " + pts[0][0].toFixed(1) + ",24", fill: color, opacity: "0.1" }));
    s.append(svg("polyline", { points: line, fill: "none", stroke: color, "stroke-width": "1.5", "stroke-linejoin": "round", "stroke-linecap": "round", "vector-effect": "non-scaling-stroke" }));
    const dot = el("span", { class: "dot" });
    dot.style.background = color;
    dot.style.top = ((pts[pts.length - 1][1] / 24) * 100).toFixed(1) + "%";
    box.append(dot);
  }
  return box;
}

/** Login, and everything after it. */
function showLogin(message) {
  cancelWebAnalytics();
  stopLive();
  side = null;
  view = null;
  renderBar();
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
  if (PUB && x instanceof Unauthorized) { clearTimeout(pollTimer); clearInterval(clockTimer); clearInterval(activeTimer); notPublic(); return true; }
  if (x instanceof Unauthorized && SESSION) { location.assign(SESSION.signIn); return true; }
  if (x instanceof Unauthorized) { write(STORE, null); token = null; showLogin("The saved token is no longer accepted."); return true; }
  return false;
}

/** A public project's page. */
function startPublic() {
  if (PUB.missing) { notPublic(); return; }
  side = { projects: [{ name: PUB.project, buckets: PUB.buckets, public: true }], buckets: PUB.buckets.map((name) => ({ name })) };
  route();
}
function notPublic() {
  side = null;
  bar.replaceChildren(el("span", { class: "sp" }), el("span", { class: "acts" }, el("a", { class: "navlink", href: "/docs", text: "Docs" })));
  app.replaceChildren(el("div", { class: "login" },
    el("h1", { text: "Not available" }),
    el("p", { text: PUB && PUB.share ? "This share link does not exist or was revoked." : "This dashboard does not exist or is not public." })));
}

async function start() {
  try {
    const [p, b] = await Promise.all([api("/v1/projects"), api("/v1/buckets")]);
    side = { projects: p.projects, buckets: b.buckets };
    checkQuota();
  } catch (x) {
    if (!fail(x)) app.replaceChildren(el("main", {}, el("p", { class: "err", text: x.message })));
    return;
  }
  route();
}

/** The project a bucket belongs to; every bucket is in exactly one. */
function projectOf(bucket) { return side.projects.find((p) => p.buckets.includes(bucket)) || null; }

/**
 * #p/name, with /retention, /web, /alerts or /experiments, and ?b=a,b to show only some of the project's buckets;
 * the web view also carries its non-secret range, breakdown and filter state in the hash.
 * #retention for the global level; #keys for keys, which belong to no project; #new and #new/project to create a project or a
 * bucket. The older #b/name opens the bucket's project with that bucket picked.
 */
function parseHash() {
  if (PUB) return { kind: "project", name: PUB.project, tab: "overview", sel: [] };
  const [h, qs] = location.hash.split("?");
  const params = new URLSearchParams(qs || "");
  const webState = (tab) => tab === "web" ? {
    wr: RANGES[params.get("wr")] ? params.get("wr") : prefs.range,
    wf: parseWebFilterParam(params.get("wf")),
    wd: parseWebDimParam(params.get("wd")),
  } : {};
  if (h === "#retention" || h === "#settings") return { kind: "global", name: "", tab: "retention", sel: [] };
  if (h === "#keys") return { kind: "global", name: "", tab: "keys", sel: [] };
  const n = /^#new(?:[/]([^/]+))?$/.exec(h);
  if (n) {
    const p = n[1] && side.projects.find((x) => x.name === decodeURIComponent(n[1]));
    return { kind: "new", name: p ? p.name : "", tab: "overview", sel: [] };
  }
  // Keys are not tied to a project; older project and bucket key links open the one keys page.
  if (/^#(p|b)[/][^/]+[/]keys$/.test(h)) return { kind: "global", name: "", tab: "keys", sel: [] };
  const m = /^#(p|b)[/]([^/]+)(?:[/](retention|keys|alerts|web|experiments))?$/.exec(h);
  if (m) {
    const name = decodeURIComponent(m[2]);
    const tab = m[3] || "overview";
    if (m[1] === "b") {
      const p = projectOf(name);
      if (p) return Object.assign({ kind: "project", name: p.name, tab, sel: p.buckets.length > 1 ? [name] : [], moved: true }, webState(tab));
    } else {
      const p = side.projects.find((x) => x.name === name);
      if (p) {
        const want = params.get("b");
        const sel = want ? p.buckets.filter((b) => want.split(",").includes(b)) : [];
        return Object.assign({ kind: "project", name, tab, sel: sel.length === p.buckets.length ? [] : sel }, webState(tab));
      }
    }
  }
  if (side.projects.length) return { kind: "project", name: side.projects[0].name, tab: "overview", sel: [] };
  return null;
}
function hashOf(kind, name, tab, sel, web) {
  if (kind === "global") return tab === "overview" ? "#" : "#" + tab;
  if (kind === "new") return name ? "#new/" + encodeURIComponent(name) : "#new";
  const base = "#p/" + encodeURIComponent(name) + (tab === "overview" ? "" : "/" + tab);
  const params = new URLSearchParams();
  if (sel && sel.length) params.set("b", sel.join(","));
  if (tab === "web" && web) {
    params.set("wr", web.wr && RANGES[web.wr] ? web.wr : prefs.range);
    const filters = orderedWebFilters(web.wf);
    if (Object.keys(filters).length) params.set("wf", JSON.stringify(filters));
    params.set("wd", JSON.stringify(normalizeWebDims(web.wd)));
  }
  const query = params.toString();
  return base + (query ? "?" + query : "");
}
/** The view of one bucket: its project, with only that bucket picked. */
function bucketHash(bucket, tab) {
  const p = projectOf(bucket);
  return p ? hashOf("project", p.name, tab || "overview", p.buckets.length > 1 ? [bucket] : []) : "#";
}
/** The buckets a project view shows: the picked ones, or all of them. */
function shownBuckets(v) {
  const p = v && v.kind === "project" ? side.projects.find((x) => x.name === v.name) : null;
  return p ? (v.sel.length ? v.sel : p.buckets) : [];
}

function renderBar() {
  bar.classList.toggle("pub", !!PUB);
  if (PUB && side) {
    bar.replaceChildren(el("span", { class: "slash", "aria-hidden": "true", text: "/" }), el("span", { class: "pubname", text: PUB.project }),
      el("span", { class: "pubtag", text: PUB.share ? "shared" : "public" }), el("span", { class: "sp" }), rangeSeg(),
      el("span", { class: "acts" }, el("a", { class: "navlink", href: "/docs", text: "Docs" })));
    return;
  }
  if (!token || !side) { bar.replaceChildren(el("span", { class: "sp" }), el("span", { class: "acts" }, el("a", { class: "navlink", href: "/docs", text: "Docs" }))); return; }
  const v = view;
  const making = v && v.kind === "new";
  const tab = v && !making ? v.tab : "overview";
  const cur = v && (v.kind === "project" || making && v.name) ? "p/" + v.name : making ? "+new" : "";
  const groups = [];
  if (tab === "retention" || tab === "keys") groups.push({ items: [{ value: "", text: "global" }] });
  if (side.projects.length) groups.push({ label: "Projects", items: side.projects.map((p) => ({ value: "p/" + p.name, text: p.name })) });
  groups.push({ items: [{ value: "+new", text: "+ New project" }] });
  const scope = dropdown({ cls: "scope", label: "Project", value: cur, groups, onChange: (val) => {
    if (val === "+new") { location.hash = "#new"; return; }
    if (!val) { location.hash = "#" + tab; return; }
    location.hash = hashOf("project", val.slice(2), tab);
  } });
  const target = (t) => {
    if (t === "keys") return "#keys";
    if (v && (v.kind === "project" || making && v.name)) {
      const web = t === "web" ? webHashState(v, {}) : undefined;
      return hashOf("project", v.name, t, v.sel, web);
    }
    if (t !== "overview") return "#" + t;
    return side.projects.length ? hashOf("project", side.projects[0].name, t) : "#";
  };
  const tabs = el("nav", { class: "tabs", "aria-label": "Dashboard" },
    el("a", { href: target("overview"), "aria-current": !making && tab === "overview" ? "page" : null, text: "Overview" }),
    el("a", { href: target("web"), "aria-current": !making && tab === "web" ? "page" : null, text: "Web" }),
    el("a", { href: target("experiments"), "aria-current": !making && tab === "experiments" ? "page" : null, text: "Experiments" }),
    el("a", { href: target("alerts"), "aria-current": !making && tab === "alerts" ? "page" : null, text: "Alerts" }),
    el("a", { href: target("retention"), "aria-current": !making && tab === "retention" ? "page" : null, text: "Retention" }),
    el("a", { href: target("keys"), "aria-current": !making && tab === "keys" ? "page" : null, text: "Keys" }),
    el("a", { href: "/docs", text: "Docs" }));
  const kids = [el("span", { class: "slash", "aria-hidden": "true", text: "/" })];
  // Keys belong to no project, so the keys page has no project picker.
  if (tab !== "keys") kids.push(scope);
  // Without projects there are no tabs, so Docs stands on its own.
  kids.push(side.projects.length ? tabs : el("nav", { class: "tabs", "aria-label": "Dashboard" }, el("a", { href: "/docs", text: "Docs" })));
  kids.push(el("span", { class: "sp" }));
  if (v && v.kind === "project" && (tab === "overview" || tab === "web")) kids.push(rangeSeg());
  kids.push(el("span", { class: "acts" }, accountMenu()));
  bar.replaceChildren(...kids);
  // On a phone the tabs scroll sideways: bring the current one into view.
  const on = tabs.querySelector("[aria-current]");
  if (on && tabs.scrollWidth > tabs.clientWidth) {
    const t = tabs.getBoundingClientRect(), a = on.getBoundingClientRect();
    tabs.scrollLeft += a.left - t.left - (t.width - a.width) / 2;
  }
}

/** The signed-in person's picture; without one, their initial, or an outline when there is no email. */
function avatar(size) {
  const who = SESSION ? SESSION.who : "";
  const box = el("span", { class: "av", "aria-hidden": "true", style: "width:" + size + "px;height:" + size + "px;font-size:" + Math.round(size * 0.42) + "px" });
  const fallback = () => {
    box.replaceChildren();
    const ch = who && who.trim()[0];
    if (ch) { box.textContent = ch.toUpperCase(); return; }
    const icon = svg("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
    icon.append(svg("circle", { cx: 12, cy: 8.5, r: 4, fill: "currentColor" }), svg("path", { d: "M4 21c0-4.4 3.6-7.5 8-7.5s8 3.1 8 7.5", fill: "currentColor" }));
    box.append(icon);
  };
  if (SESSION && SESSION.avatar) box.append(el("img", { src: SESSION.avatar, alt: "", referrerpolicy: "no-referrer", onerror: fallback }));
  else fallback();
  return box;
}

/** This month's stored events, from GET /v1/usage; throws for a key that may not read it. */
let usageSeen = null;
async function monthEvents() {
  usageSeen = (await api("/v1/usage")).events;
  return usageSeen;
}

/**
 * The avatar in the top bar, and the menu it opens: who is signed in, this month's events against
 * the monthly limit (∞ when the install sets none), and Sign out.
 */
function accountMenu() {
  const who = SESSION ? SESSION.who : "";
  const btn = el("button", { type: "button", class: "avbtn", "aria-haspopup": "menu", "aria-expanded": "false", "aria-label": who ? "Account, " + who : "Account", title: who || "Account" }, avatar(28));
  const box = el("span", { class: "acct" }, btn);
  let menu = null;
  const close = (focus) => {
    if (!menu) return;
    menu.remove(); menu = null;
    box.classList.remove("open"); btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    if (focus) btn.focus();
  };
  const outside = (e) => { if (!box.contains(e.target)) close(false); };
  const open = () => {
    const count = el("b");
    const fill = el("i", { style: "width:0" });
    const meter = el("div", { class: "bar" }, fill);
    const limit = SESSION && SESSION.limit ? SESSION.limit : 0;
    const use = el("div", { class: "acct-use" }, el("div", { class: "row" }, el("span", { text: "Events this month" }), count), limit ? meter : null);
    const out = el("button", { type: "button", class: "dd-o", role: "menuitem", text: "Sign out", onclick: () => { close(false); signOut(); } });
    menu = el("div", { class: "dd-menu end acct-menu", role: "menu", "aria-label": "Account" },
      el("div", { class: "acct-id" }, avatar(36), el("div", { class: "acct-txt" },
        el("b", { title: who || null, text: who || "Signed in" }),
        el("small", { text: SESSION ? SESSION.via || "Signed in" : "With an API token" }))),
      use,
      SESSION && SESSION.links && SESSION.links.length
        ? el("div", { class: "acct-out" }, ...SESSION.links.map((l) => el("a", { class: "dd-o", role: "menuitem", href: l.href, text: l.label })))
        : null,
      el("div", { class: "acct-out" }, out));
    box.append(menu);
    box.classList.add("open"); btn.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", outside, true);
    out.focus();
    const show = (n) => {
      count.textContent = n.toLocaleString() + " / " + (limit ? limit.toLocaleString() : "∞");
      if (limit) { fill.style.width = Math.min(100, (n / limit) * 100) + "%"; meter.classList.toggle("warn", n >= limit * 0.8); }
    };
    // Show the last count at once, then fetch it again: each opening reads the current month.
    if (usageSeen === null) count.textContent = "…"; else show(usageSeen);
    monthEvents().then(show, () => { if (usageSeen === null) use.hidden = true; });
  };
  btn.addEventListener("click", () => (menu ? close(true) : open()));
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && menu) { e.preventDefault(); close(true); }
    else if (e.key === "Tab") close(false);
    else if (!menu && e.key === "ArrowDown") { e.preventDefault(); open(); }
  });
  return box;
}

async function signOut() {
  stopLive();
  if (SESSION) {
    await fetch(SESSION.signOut, { method: "POST" }).catch(() => null);
    location.assign("/");
    return;
  }
  write(STORE, null);
  token = null;
  showLogin("");
}

/** With a monthly limit, says when this month's events reach 80% of it, and when they pass it. */
async function checkQuota() {
  if (!SESSION || !SESSION.limit) return;
  const box = document.getElementById("quota");
  let used;
  try { used = await monthEvents(); } catch { return; }
  const limit = SESSION.limit;
  const pct = Math.floor((used / limit) * 100);
  box.hidden = used < limit * 0.8;
  box.textContent = used >= limit
    ? "This month " + used.toLocaleString() + " events were stored, over the " + limit.toLocaleString() + " included. Events are still accepted."
    : "This month " + used.toLocaleString() + " of " + limit.toLocaleString() + " included events are used (" + pct + "%).";
}

function rangeSeg() {
  return el("div", { class: "seg", role: "group", "aria-label": "Time range" }, SHOWN_RANGES.map((r) =>
    el("button", { type: "button", "aria-pressed": String(r === prefs.range), text: r, onclick: () => {
      if (r === prefs.range) return;
      prefs.range = r;
      savePrefs();
      if (view && view.kind === "project" && view.tab === "web") {
        location.hash = hashOf("project", view.name, "web", view.sel, webHashState(view, { wr: r }));
        return;
      }
      renderBar();
      if (mainEl) load(mainEl);
    } })));
}

/**
 * The buckets of the project on screen, as chips: all of them by default; a click on one shows
 * only it, further clicks add or remove buckets. The last chip makes a new bucket in the project.
 */
function bucketChips(v) {
  const p = side.projects.find((x) => x.name === v.name);
  if (!p) return el("div", { class: "chips" });
  if (PUB) return el("div", { class: "chips", role: "group", "aria-label": "Buckets" }, p.buckets.map((b) => el("span", { class: "chip", style: "cursor:default" }, el("span", { text: b }))));
  const go = (sel) => { location.hash = hashOf("project", p.name, v.tab, sel.length === p.buckets.length ? [] : sel, v.tab === "web" ? webHashState(v, {}) : undefined); };
  const toggle = (b) => {
    if (!v.sel.length) return go([b]);
    const sel = v.sel.includes(b) ? v.sel.filter((x) => x !== b) : p.buckets.filter((x) => x === b || v.sel.includes(x));
    go(sel);
  };
  const chips = p.buckets.length > 1 ? [el("button", { type: "button", class: "chip", "aria-pressed": String(!v.sel.length), title: "Show every bucket of " + p.name, text: "All buckets", onclick: () => go([]) })] : [];
  for (const b of p.buckets) {
    chips.push(el("button", { type: "button", class: "chip", "aria-pressed": String(v.sel.includes(b) || p.buckets.length === 1),
      title: p.buckets.length === 1 ? b : v.sel.includes(b) ? (v.sel.length > 1 ? "Stop showing " + b : "Show every bucket") : v.sel.length ? "Show " + b + " too" : "Show only " + b,
      onclick: () => { if (p.buckets.length > 1) toggle(b); } }, el("span", { text: b })));
  }
  chips.push(el("a", { class: "chip add", href: hashOf("new", p.name), title: "Create a bucket in " + p.name, text: "+ New bucket" }));
  return el("div", { class: "chips", role: "group", "aria-label": "Buckets" }, chips);
}

function route() {
  if ((!token && !PUB) || !side) return;
  const target = parseHash();
  if (target && target.tab === "web" && target.wr && RANGES[target.wr]) prefs.range = target.wr;
  if (target && target.moved) {
    delete target.moved;
    history.replaceState(null, "", hashOf(target.kind, target.name, target.tab, target.sel, target.tab === "web" ? webHashState(target, {}) : undefined));
  }
  // Only a card's breakdown changed: the web page on screen updates that card and keeps the rest.
  if (webShowDims && webPageKey(view) === webPageKey(target) && webShowDims(target.wd)) {
    const tab = bar.querySelector('.tabs a[aria-current="page"]');
    if (tab) tab.setAttribute("href", hashOf("project", view.name, "web", view.sel, webHashState(view, {})));
    return;
  }
  // A new pick of buckets in the same project keeps the event being charted.
  const event = view && target && view.kind === target.kind && view.name === target.name ? view.event : "";
  if (!view || !target || view.kind !== target.kind || view.name !== target.name || view.sel.join() !== target.sel.join() || webStateKey(view) !== webStateKey(target)) view = target ? Object.assign({ event }, target) : null;
  else view.tab = target.tab;
  narrow = null;
  overviewSections = null;
  renderBar();
  mainEl = el("main", {});
  app.replaceChildren(mainEl);
  if (!view || view.kind === "new") {
    cancelWebAnalytics();
    stopLive();
    clearInterval(activeTimer);
    loadSeq++;
    mainEl.append(createPanel(view ? view.name : ""));
    return;
  }
  if (view.tab !== "overview") {
    stopLive();
    clearInterval(activeTimer);
    loadSeq++;
    if (view.kind === "project") mainEl.append(el("div", { class: "meta" }, bucketChips(view)));
    if (view.tab === "web") {
      mainEl.append(webAnalyticsPage(view));
      return;
    }
    cancelWebAnalytics();
    const page = el("div", {});
    mainEl.append(page);
    (view.tab === "retention" ? retentionPage : view.tab === "alerts" ? (p) => alertsPage(view, p) : view.tab === "experiments" ? (p) => experimentsPage(view, p) : keysPage)(page);
    return;
  }
  cancelWebAnalytics();
  load(mainEl);
}

/* ---------------- Create ---------------- */

/**
 * Makes a project with its first bucket, or, given a project, another bucket in it, and shows the
 * new bucket's ingest key once.
 */
function createPanel(project) {
  const known = side.projects.find((p) => p.name === project);
  const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
  const pName = known ? null : el("input", { name: "project", required: true, maxlength: "63", autocomplete: "off", spellcheck: "false", placeholder: "my-app", value: project || "" });
  const bName = el("input", { name: "bucket", required: true, maxlength: "63", autocomplete: "off", spellcheck: "false", placeholder: known ? known.name + "-api" : "web" });
  const msg = el("span", { class: "msg" });
  const go = el("button", { class: "btn small", type: "submit", text: known ? "Create bucket" : "Create project" });
  const out = el("div", { class: "fresh", hidden: true });
  const form = el("form", { class: "mform", onsubmit: async (e) => {
    e.preventDefault();
    const p = known ? known.name : pName.value.trim();
    const b = bName.value.trim();
    for (const [what, n] of [["Project", p], ["Bucket", b]]) {
      if (!NAME.test(n)) { msg.className = "msg bad"; msg.textContent = what + " names use 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit."; return; }
    }
    if (!known && side.projects.some((x) => x.name === p)) { msg.className = "msg bad"; msg.textContent = "There is a project " + p + " already; open it and add the bucket there."; return; }
    if (side.buckets.some((x) => x.name === b)) { msg.className = "msg bad"; msg.textContent = "There is a bucket " + b + " already."; return; }
    go.disabled = true;
    msg.className = "msg";
    msg.textContent = "Creating…";
    try {
      const made = await api("/v1/buckets/" + encodeURIComponent(b) + "?project=" + encodeURIComponent(p), "PUT");
      const [pr, bu] = await Promise.all([api("/v1/projects"), api("/v1/buckets")]);
      side = { projects: pr.projects, buckets: bu.buckets };
      renderBar();
      form.hidden = true;
      const copy = el("button", { class: "btn small", type: "button", text: "Copy", onclick: async () => {
        try { await navigator.clipboard.writeText(made.ingestKey); copy.textContent = "Copied"; } catch (x) { copy.textContent = "Select and copy"; }
      } });
      out.replaceChildren(
        el("span", { class: "msg", text: "Bucket " + made.bucket + " is ready in project " + made.project + ". Send events to it with this ingest key; copy it now, it is not shown again." }),
        el("code", { text: made.ingestKey }),
        el("div", { style: "display:flex;gap:10px;flex-wrap:wrap" }, copy,
          el("a", { class: "btn small", href: hashOf("project", made.project, "overview"), text: "Open " + made.project }),
          el("a", { class: "btn small", href: bucketHash(made.bucket), text: "Open " + made.bucket }),
          el("a", { class: "navlink", href: "/docs", text: "How to send events" })));
      out.hidden = false;
    } catch (x) {
      go.disabled = false;
      if (fail(x)) return;
      msg.className = "msg bad";
      msg.textContent = x.message;
    }
  } },
    pName ? el("label", {}, "Project name", pName) : null,
    el("label", {}, known ? "Bucket name" : "First bucket", bName),
    el("div", { style: "display:flex;gap:10px;align-items:center" }, go,
      side.projects.length ? el("a", { class: "navlink", href: known ? hashOf("project", known.name, "overview") : hashOf("project", side.projects[0].name, "overview"), text: "Cancel" }) : null, msg));
  const lede = known
    ? "A bucket holds the events of one app or site in " + known.name + ". It gets its own ingest key; the project's view adds it to the others."
    : side.projects.length
      ? "A project groups the buckets of one product. Every bucket is in one project; start it with its first bucket, and add more from the project's view."
      : "Start with a project and its first bucket. A bucket holds the events of one app or site and gets its own ingest key.";
  return el("div", { class: "stack cform" },
    el("div", {}, el("div", { class: "crumb", text: known ? "Projects / " + known.name + " / New bucket" : "Projects / New" }),
      el("h1", { text: known ? "New bucket" : side.projects.length ? "New project" : "Create your first project" }),
      el("p", { class: "lede", text: lede })),
    el("section", { class: "panel" }, form, out));
}

/* ---------------- Keys ---------------- */

/**
 * One list of keys for everything. Each key reaches all projects, or the projects and buckets
 * picked for it; "all buckets" of a project covers buckets added to it later. A new key's secret
 * is shown once, right after it is made.
 */
function keysPage(main) {
  const url = "/v1/keys";
  const seq = loadSeq;
  const list = el("div", {}, el("p", { class: "empty", style: "padding:12px 18px", text: "Loading…" }));
  const fresh = el("div", { class: "fresh", hidden: true });
  const count = el("span", { class: "s", text: "" });

  const label = el("input", { type: "text", maxlength: "100", placeholder: "Status page, deploy bot… (optional)" });
  const access = el("select", { "aria-label": "Access" },
    el("option", { value: "read", text: "read: charts and counts" }),
    el("option", { value: "manage", text: "manage: also change settings" }));
  const origins = el("textarea", { placeholder: "https://example.com, one per line (optional)" });
  const originsRow = el("label", {}, "Embed on these origins (read keys only)", origins);
  access.addEventListener("change", () => { originsRow.hidden = access.value === "manage"; });

  // What the key reaches: all projects, or per project all its buckets or only some of them.
  const cb = (attrs) => el("input", Object.assign({ type: "checkbox" }, attrs));
  const allBox = cb({ "data-all": "1" });
  const groups = [];
  const inProject = new Set(side.projects.flatMap((p) => p.buckets));
  const loose = side.buckets.map((b) => b.name).filter((b) => !inProject.has(b));
  const bucketBox = (name) => el("label", { class: "chk" }, cb({ "data-bucket": name }), el("span", { text: name }));
  for (const p of side.projects) {
    const whole = cb({ "data-project": p.name });
    const kids = p.buckets.map(bucketBox);
    groups.push({ whole, kids });
  }
  const tree = el("div", { class: "tree" },
    side.projects.map((p, i) => el("div", { class: "tp" },
      el("label", { class: "chk tph" }, groups[i].whole, el("b", { text: p.name }), el("small", { text: "all buckets, including later ones" })),
      groups[i].kids.length ? el("div", { class: "tb" }, groups[i].kids) : el("span", { class: "msg", text: "No buckets yet." }))),
    loose.length ? el("div", { class: "tp" }, el("div", { class: "tph msg", text: "Buckets in no project" }), el("div", { class: "tb" }, loose.map(bucketBox))) : null,
    !side.projects.length && !loose.length ? el("span", { class: "msg", text: "No projects or buckets yet." }) : null);
  const sync = () => {
    tree.classList.toggle("off", allBox.checked);
    for (const i of tree.querySelectorAll("input")) i.disabled = allBox.checked;
    if (allBox.checked) return;
    for (const g of groups) for (const k of g.kids) {
      const i = k.querySelector("input");
      i.disabled = g.whole.checked;
      if (g.whole.checked) i.checked = true;
    }
  };
  tree.addEventListener("change", (e) => {
    const t = e.target;
    // Unticking "all buckets" also clears the buckets it had ticked.
    if (t.dataset.project && !t.checked) for (const g of groups) if (g.whole === t) for (const k of g.kids) k.querySelector("input").checked = false;
    sync();
  });
  allBox.addEventListener("change", sync);
  const scopeRow = el("div", { class: "fl" }, "Reaches",
    el("div", { class: "reach" },
      el("label", { class: "chk tall" }, allBox, el("b", { text: "All projects" }), el("small", { text: "every project and bucket, including ones made later" })),
      tree));
  const reachText = (k) => {
    if (!k.scope) return "all projects";
    const parts = k.scope.projects.map((p) => p + " (all buckets)").concat(k.scope.buckets);
    return parts.join(", ");
  };

  const msg = el("span", { class: "msg" });
  const add = el("button", { class: "btn primary small", type: "submit", text: "Create key" });
  const reset = () => {
    label.value = "";
    origins.value = "";
    access.value = "read";
    originsRow.hidden = false;
    allBox.checked = false;
    for (const i of tree.querySelectorAll("input")) i.checked = false;
    sync();
  };
  const form = el("form", { class: "mform", hidden: true, onsubmit: async (e) => {
    e.preventDefault();
    const body = { access: access.value };
    if (label.value.trim()) body.label = label.value.trim();
    const os = origins.value.split(/[\\s,]+/).filter(Boolean);
    if (access.value === "read" && os.length) body.origins = os;
    if (!allBox.checked) {
      body.projects = groups.filter((g) => g.whole.checked).map((g) => g.whole.dataset.project);
      const covered = new Set(groups.filter((g) => g.whole.checked).flatMap((g) => g.kids.map((k) => k.querySelector("input").dataset.bucket)));
      body.buckets = [...new Set([...tree.querySelectorAll("input[data-bucket]:checked")].map((i) => i.dataset.bucket).filter((b) => !covered.has(b)))];
      if (!body.projects.length && !body.buckets.length) { msg.className = "msg bad"; msg.textContent = "Pick all projects, or at least one project or bucket."; return; }
    }
    if (access.value === "manage" && !(await ask("A manage key can change " + reachText({ scope: allBox.checked ? null : body }) + ". Create it?", "Create manage key"))) return;
    add.disabled = true;
    msg.className = "msg";
    msg.textContent = "Creating…";
    try {
      const made = await api(url, "POST", body);
      form.hidden = true;
      toggle.hidden = false;
      add.disabled = false;
      msg.textContent = "";
      reset();
      const code = el("code", { text: made.key });
      const copy = el("button", { class: "btn small", type: "button", text: "Copy", onclick: async () => {
        try { await navigator.clipboard.writeText(made.key); copy.textContent = "Copied"; } catch (x) { copy.textContent = "Select and copy"; }
      } });
      fresh.replaceChildren(
        el("span", { class: "msg", text: "New " + made.access + " key" + (made.label ? " “" + made.label + "”" : "") + ". Copy it now; it is not shown again." }),
        code,
        el("div", { class: "row", style: "display:flex;gap:10px" }, copy, el("button", { class: "btn small", type: "button", text: "Done", onclick: () => { fresh.hidden = true; fresh.replaceChildren(); } })));
      fresh.hidden = false;
      reload();
    } catch (x) {
      if (fail(x)) return;
      add.disabled = false;
      msg.className = "msg bad";
      msg.textContent = x.message;
    }
  } },
    el("div", { class: "two" }, el("label", {}, "Label", label), el("label", {}, "Access", access)),
    scopeRow,
    originsRow,
    el("div", { class: "row" }, add, el("button", { class: "btn small", type: "button", text: "Cancel", onclick: () => { form.hidden = true; toggle.hidden = false; } }), msg));
  const toggle = el("button", { class: "btn small", type: "button", text: "New key", onclick: () => { form.hidden = false; toggle.hidden = true; label.focus(); } });

  const day = (iso) => iso ? stamp(Date.parse(iso)) : "never";
  const draw = (keys) => {
    count.textContent = String(keys.length);
    if (!keys.length) { list.replaceChildren(el("p", { class: "empty", style: "padding:12px 18px", text: "No keys yet." })); return; }
    list.replaceChildren(
      el("div", { class: "krow h" }, el("span", { text: "label" }), el("span", { text: "prefix" }), el("span", { text: "access" }), el("span", { text: "created" }), el("span", { text: "last used" }), el("span", {})),
      ...keys.map((k) => {
        const del = el("button", { class: "x", type: "button", text: "Revoke", "aria-label": "Revoke key " + (k.label || k.prefix), onclick: async () => {
          if (!(await ask("Revoke " + (k.label ? "“" + k.label + "”" : "this key") + "? Anything using it stops working.", "Revoke"))) return;
          del.disabled = true;
          try { await api(url + "/" + encodeURIComponent(k.id), "DELETE"); reload(); } catch (x) { if (!fail(x)) { del.disabled = false; notice(x.message); } }
        } });
        return el("div", { class: "krow" },
          el("span", { class: "lb" }, k.label || el("span", { class: "msg", text: "no label" }),
            el("span", { class: "or", title: reachText(k), text: reachText(k) }),
            k.origins && k.origins.length ? el("span", { class: "or", text: "embeds on " + k.origins.join(" ") }) : null),
          el("span", { class: "px", text: k.prefix + "…" }),
          el("span", { class: "acc" + (k.access === "manage" ? " m" : ""), text: k.access }),
          el("span", { class: "d", text: day(k.createdAt) }),
          el("span", { class: "d", text: day(k.lastUsedAt) }),
          del);
      }));
  };
  const reload = async () => {
    try {
      const data = await api(url);
      if (seq === loadSeq) draw(data.keys);
    } catch (x) {
      if (!fail(x) && seq === loadSeq) list.replaceChildren(el("p", { class: "empty err", style: "padding:12px 18px", text: x.message }));
    }
  };
  reload();
  main.replaceChildren(el("div", { class: "stack kp" },
    el("div", { style: "max-width:720px" }, el("div", { class: "crumb", text: "Settings / Keys" }), el("h1", { text: "API keys" }),
      el("p", { class: "lede", text: "Pick what each key reaches: all projects, or some projects and buckets. All projects and a project's all buckets also cover the ones made later. Read keys chart and count, and can embed charts on the origins you list; manage keys can also change stats, marks and retention and delete event data." })),
    el("section", { class: "panel", "aria-label": "API keys" },
      el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "Keys" }), count), toggle),
      fresh, list, form,
      el("p", { class: "knote", text: "Send a key as a Bearer token to the REST API or the MCP server at /mcp. The secret is stored hashed; revoking a key takes effect at once." })),
    ingestPanel()));
}

/**
 * A bucket's ingest keys: up to 20, each named. Server keys are shown once when made and stored
 * hashed; browser keys are public in the page source, so they stay readable here. Apps and scripts
 * each get their own key, so one can be revoked without stopping the others.
 */
function ingestPanel() {
  const seq = loadSeq;
  const projectOf = new Map(side.projects.flatMap((p) => p.buckets.map((b) => [b, p.name])));
  const names = side.buckets.map((b) => b.name).sort((a, b) => (projectOf.get(a) || "").localeCompare(projectOf.get(b) || "") || a.localeCompare(b));
  const panel = (...kids) => el("section", { class: "panel", "aria-label": "Ingest keys" }, ...kids);
  const head = (...right) => el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "Ingest keys" }), count), ...right);
  const count = el("span", { class: "s", text: "" });
  const note = el("p", { class: "knote", text: "Apps send events and add marks with an ingest key (oc_…). Give each app or script its own key, so a lost or leaked one can be revoked without stopping the others. Revoking a key takes effect at once. Adding origins makes a browser key: it is public in the page source, so it stays visible here, and it takes page views only unless interaction events are allowed. Any other key is shown once when it is made and stored hashed. The Web tab of a project makes the script tag for a site." });
  if (!names.length) return panel(head(), el("p", { class: "empty", style: "padding:12px 18px", text: "No buckets yet." }), note);

  const pick = el("select", { "aria-label": "Bucket" }, names.map((n) => el("option", { value: n, text: projectOf.has(n) ? projectOf.get(n) + " / " + n : n })));
  pick.value = names[0];
  const url = () => "/v1/buckets/" + encodeURIComponent(pick.value) + "/ingest-keys";
  const list = el("div", {}, el("p", { class: "empty", style: "padding:12px 18px", text: "Loading…" }));
  const fresh = el("div", { class: "fresh", hidden: true });
  const msg = el("span", { class: "msg" });
  const label = el("input", { type: "text", maxlength: "100", placeholder: "web, server, deploy script… (optional)" });
  const origins = el("textarea", { placeholder: "https://example.com, one per line (optional, for browser keys)" });
  const interactions = el("input", { type: "checkbox" });
  const add = el("button", { class: "btn primary small", type: "submit", text: "Create ingest key" });
  const form = el("form", { class: "mform", hidden: true, onsubmit: async (e) => {
    e.preventDefault();
    add.disabled = true;
    msg.className = "msg";
    msg.textContent = "Creating…";
    try {
      const body = {};
      if (label.value.trim()) body.label = label.value.trim();
      const os = origins.value.split(/[\\s,]+/).filter(Boolean);
      if (os.length) body.origins = os;
      if (interactions.checked) body.interactions = true;
      const made = await api(url(), "POST", body);
      form.hidden = true;
      toggle.hidden = false;
      label.value = "";
      origins.value = "";
      interactions.checked = false;
      msg.textContent = "";
      const copy = el("button", { class: "btn small", type: "button", text: "Copy", onclick: async () => {
        try { await navigator.clipboard.writeText(made.ingestKey); copy.textContent = "Copied"; } catch (x) { copy.textContent = "Select and copy"; }
      } });
      fresh.replaceChildren(
        el("span", { class: "msg", text: "New ingest key for " + made.bucket + (made.label ? " “" + made.label + "”" : "") + ". The bucket's other keys keep working. " + (made.origins ? "It stays visible in the list below." : "Copy it now; it is not shown again.") }),
        el("code", { text: made.ingestKey }),
        el("div", { class: "row", style: "display:flex;gap:10px" }, copy, el("button", { class: "btn small", type: "button", text: "Done", onclick: () => { fresh.hidden = true; fresh.replaceChildren(); } })));
      fresh.hidden = false;
      reload();
    } catch (x) {
      if (fail(x)) return;
      msg.className = "msg bad";
      msg.textContent = x.message;
    }
    add.disabled = false;
  } },
    el("label", {}, "Label", label),
    el("label", {}, "Allowed browser origins (optional)", origins),
    el("label", { class: "chk", title: "Ordinary interaction events require at least one allowed browser origin" }, interactions, el("span", { text: "Allow ordinary interaction events (requires origins)" })),
    el("div", { class: "row" }, add, el("button", { class: "btn small", type: "button", text: "Cancel", onclick: () => { form.hidden = true; toggle.hidden = false; } }), msg));
  const toggle = el("button", { class: "btn small", type: "button", text: "New ingest key", onclick: () => { form.hidden = false; toggle.hidden = true; label.focus(); } });

  const day = (iso) => iso ? stamp(Date.parse(iso)) : "never";
  const draw = (keys) => {
    count.textContent = String(keys.length);
    if (!keys.length) { list.replaceChildren(el("p", { class: "empty", style: "padding:12px 18px", text: "No ingest keys: this bucket accepts no events until you make one." })); return; }
    list.replaceChildren(
      el("div", { class: "krow ik h" }, el("span", { text: "label" }), el("span", { text: "prefix" }), el("span", { text: "created" }), el("span", { text: "last used" }), el("span", {})),
      ...keys.map((k) => {
        const name = k.label ? "“" + k.label + "”" : "this key";
        const del = el("button", { class: "x", type: "button", text: "Revoke", "aria-label": "Revoke ingest key " + (k.label || k.prefix), onclick: async () => {
          const last = keys.length === 1 ? " It is the bucket's only ingest key, so the bucket will accept no events." : "";
          if (!(await ask("Revoke " + name + "? Apps and scripts that send events with it stop at once." + last, "Revoke"))) return;
          del.disabled = true;
          try { await api(url() + "/" + encodeURIComponent(k.id), "DELETE"); reload(); } catch (x) { if (!fail(x)) { del.disabled = false; notice(x.message); } }
        } });
        const keyKind = k.origins ? (k.interactions ? "browser key · interactions" : "browser key · pageviews only") : "unrestricted key";
        return el("div", { class: "krow ik" },
          el("span", { class: "lb" }, k.label || el("span", { class: "msg", text: k.id === "ing_first" ? "made with the bucket" : "no label" }), el("span", { class: "or", text: keyKind })),
          el("span", { class: "px", text: k.prefix + "…" }),
          el("span", { class: "d", text: day(k.createdAt) }),
          el("span", { class: "d", text: day(k.lastUsedAt) }),
          del,
          k.ingestKey ? el("div", { class: "full" }, el("code", { text: k.ingestKey }), copyButton("Copy key", k.ingestKey), copyButton("Copy script", webSnippet(k)))
            : k.origins ? el("div", { class: "full" }, el("span", { class: "msg", text: "Made before browser keys were kept readable, so only its start is known." })) : null);
      }));
  };
  const reload = async () => {
    const asked = pick.value;
    try {
      const data = await api(url());
      if (seq === loadSeq && asked === pick.value) draw(data.keys);
    } catch (x) {
      if (!fail(x) && seq === loadSeq && asked === pick.value) list.replaceChildren(el("p", { class: "empty err", style: "padding:12px 18px", text: x.message }));
    }
  };
  pick.addEventListener("change", () => {
    fresh.hidden = true;
    fresh.replaceChildren();
    list.replaceChildren(el("p", { class: "empty", style: "padding:12px 18px", text: "Loading…" }));
    reload();
  });
  reload();
  return panel(head(el("div", { class: "acts2 kpick" }, pick, toggle)), fresh, list, form, note);
}

/* ---------------- Retention ---------------- */

const TIERS = ["raw", "5m", "1h", "1d"];
const TIER_WHAT = { raw: "events + props", "5m": "5-minute counts", "1h": "hourly counts", "1d": "daily counts" };
const TIER_FILL = { raw: "#B8DCCB", "5m": "#7CC4A4", "1h": "#3DAE84", "1d": "#12A36E" };
const SCALE = [[1, "1d"], [7, "7d"], [30, "30d"], [90, "90d"], [365, "1y"], [730, "2y"], [null, "∞"]];
/** Position on the horizon scale, in percent: logarithmic up to 1000 days, forever at the end. */
function logX(d) { if (d === null) return 100; if (d <= 0) return 0; return Math.max(2, Math.min(90, (Math.log10(d) / 3) * 90)); }
function dd(d) { return d === null ? "forever" : d === 0 ? "not kept" : d + "d"; }

/**
 * The level retention is edited on: a bucket when exactly one is picked in its project, else the
 * project, or the global defaults.
 */
function retentionLevel(v) {
  if (v.kind !== "project") return { kind: "global", name: "" };
  if (v.sel.length === 1) return { kind: "bucket", name: v.sel[0] };
  return { kind: "project", name: v.name };
}

function scopeTree() {
  const v = retentionLevel(view);
  const item = (kind, name, href, branch, kd) => el("a", {
    href,
    "aria-current": v.kind === kind && (kind === "global" || v.name === name) ? "page" : null,
  }, branch ? el("span", { class: "br", text: branch }) : null, el("span", { class: "nm", text: name || "global" }), el("span", { class: "kd", text: kd }));
  const rows = [item("global", "", "#retention", "", "defaults")];
  for (const p of side.projects) {
    rows.push(item("project", p.name, hashOf("project", p.name, "retention"), "└─ ", "project"));
    for (const b of p.buckets) rows.push(item("bucket", b, hashOf("project", p.name, "retention", [b]), "   └─ ", "bucket"));
  }
  return el("nav", { "aria-label": "Scope" }, el("div", { class: "cap", text: "scope" }), el("div", { class: "tree" }, rows));
}

/**
 * Edits one level of retention settings. An empty tier takes its value from the level above
 * (built-in default, then global, then project, then bucket).
 */
function retentionPage(main) {
  const v = retentionLevel(view);
  const url = v.kind === "global" ? "/v1/settings/retention" : (v.kind === "project" ? "/v1/projects/" : "/v1/buckets/") + encodeURIComponent(v.name) + "/retention";
  const aside = el("aside", {},
    el("div", {}, el("div", { class: "crumb", text: "Settings / Retention" }), el("h1", { text: "Data retention" }),
      el("p", { class: "lede", text: "Each level inherits from the one above it. Override one tier; leave the rest empty." })),
    scopeTree(),
    el("div", {}, el("div", { class: "cap", text: "legend" }), el("div", { class: "lg" },
      el("span", {}, el("i", { style: "background:var(--green)" }), "set on this level"),
      el("span", {}, el("i", { style: "background:var(--green-soft)" }), "inherited"),
      el("span", {}, el("i", { style: "border:1px dashed var(--faint2);height:8px" }), "the value above"))));
  const right = el("div", { class: "stack" }, el("div", { class: "panel" }, el("p", { class: "empty", text: "Loading…" })));
  main.replaceChildren(el("div", { class: "rt" }, aside, right));
  const seq = loadSeq;
  const parentName = v.kind === "project" ? "global" : "parent";

  const show = (data) => {
    if (seq !== loadSeq) return;
    const saved = data.retention || {};
    const above = data.inherited;
    const eff = data.effective;
    const from = v.kind === "bucket" && data.project ? data.project : "global";
    const state = {};
    for (const t of TIERS) state[t] = { forever: saved[t] === null, days: typeof saved[t] === "number" ? String(saved[t]) : "", dirty: false };
    const setHere = (t) => state[t].forever || state[t].days !== "";
    const value = (t) => {
      if (!state[t].dirty) return eff[t];
      if (state[t].forever) return null;
      const n = Number(state[t].days);
      return state[t].days !== "" && Number.isFinite(n) ? n : above[t];
    };
    const msg = el("span", { class: "msg" });
    const save = el("button", { class: "btn primary", type: "submit", text: "Save" });
    const clear = el("button", { class: "btn", type: "button", text: "Clear overrides", onclick: () => {
      for (const t of TIERS) state[t] = { forever: false, days: "", dirty: true };
      drawRows();
      msg.className = "msg";
      msg.textContent = "Every tier will inherit. Save to apply.";
    } });
    const body = el("div", {});
    const drawRows = () => {
      body.replaceChildren(...TIERS.map((t) => {
        const st = state[t];
        const hz = el("div", { class: "hz" });
        const field = el("label", { class: "field" });
        const input = el("input", { type: "text", inputmode: "numeric", "aria-label": "Days to keep " + t, value: st.days,
          placeholder: st.forever ? "—" : above[t] === null ? "∞" : String(above[t] ?? ""), disabled: st.forever || null });
        field.append(input, el("span", { text: "d" }));
        const cb = el("button", { type: "button", class: "cb", role: "checkbox", "aria-checked": String(st.forever) }, el("i", { "aria-hidden": "true" }), "forever");
        const src = el("span", { class: "src" });
        const paint = () => {
          const here = setHere(t);
          const val = value(t);
          field.className = "field" + (here ? " set" : "") + (st.forever ? " off" : "");
          src.className = "src" + (here ? " here" : "");
          src.textContent = here ? "set here" : v.kind === "global" ? "built-in" : "↑ " + from;
          const kids = SCALE.slice(1, -1).map(([d]) => { const g = el("span", { class: "g" }); g.style.left = logX(d) + "%"; return g; });
          const showGhost = here && v.kind !== "global" && above[t] !== val && above[t] !== undefined;
          if (showGhost) {
            const gh = el("div", { class: "gh" });
            gh.style.width = logX(above[t]) + "%";
            const gl = el("span", { class: "ghl", text: (v.kind === "bucket" ? from : parentName) + ": " + dd(above[t]) });
            gl.style.left = Math.min(80, logX(above[t])) + "%";
            kids.push(gh, gl);
          }
          const b = el("div", { class: "b" });
          b.style.width = logX(val) + "%";
          b.style.background = here || v.kind === "global" ? TIER_FILL[t] : "var(--green-soft)";
          kids.push(b);
          const bl = el("span", { class: "bl", text: dd(val) });
          bl.style.left = Math.min(84, logX(val)) + "%";
          if (val === null) { bl.style.left = "auto"; bl.style.right = "0"; bl.style.transform = "none"; }
          kids.push(bl);
          hz.replaceChildren(...kids);
        };
        input.addEventListener("input", () => { st.days = input.value.trim(); st.dirty = true; paint(); });
        cb.addEventListener("click", () => { st.forever = !st.forever; st.dirty = true; drawRows(); });
        paint();
        return el("div", { class: "tier" },
          el("div", { class: "nm" }, el("b", { text: t }), el("span", { text: TIER_WHAT[t] })),
          hz,
          el("div", { class: "keep" }, field, cb),
          src);
      }));
    };
    drawRows();
    const scale = el("div", { class: "scale" }, SCALE.map(([d, l], i) => {
      const s = el("span", { text: l });
      s.style.left = (d === 1 ? 0 : logX(d)) + "%";
      s.style.transform = i === 0 ? "none" : i === SCALE.length - 1 ? "translateX(-100%)" : "translateX(-50%)";
      return s;
    }));
    const path = v.kind === "global" ? "global" : v.kind + " " + v.name;
    const form = el("form", { class: "panel", onsubmit: async (e) => {
      e.preventDefault();
      const out = {};
      for (const t of TIERS) {
        if (state[t].forever) out[t] = null;
        else if (state[t].days !== "") {
          const n = Number(state[t].days);
          if (!Number.isInteger(n)) { msg.className = "msg bad"; msg.textContent = t + ": enter whole days, or leave it empty to inherit."; return; }
          out[t] = n;
        }
      }
      save.disabled = true;
      msg.className = "msg";
      msg.textContent = "Saving…";
      try {
        show(await api(url, "PUT", out));
      } catch (x) {
        if (fail(x)) return;
        save.disabled = false;
        msg.className = "msg bad";
        msg.textContent = x.message;
      }
    } },
      el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "Tiers" }), el("span", { class: "s", text: path })),
        el("span", { class: "s", text: "Horizon on a log scale, from now on the left." })),
      el("div", { class: "tier head" }, el("span", { text: "Tier" }), scale, el("span", { text: "Keep for" }), el("span", { text: "Source" })),
      body,
      el("div", { class: "tfoot" }, el("span", { class: "c", text: "raw ≤ 5m ≤ 1h ≤ 1d. Empty fields inherit." }),
        el("div", { class: "row" }, msg, v.kind === "global" ? null : clear, save)));

    const pad = (s, n) => s + " ".repeat(Math.max(1, n - s.length));
    const policy = el("pre", { class: "policy" },
      el("span", { class: "c", text: "# " + (v.kind === "global" ? "defaults for every bucket" : path) + "\\n" }),
      TIERS.map((t) => [
        el("span", { class: "k", text: pad(t, 5) + "= " }),
        pad(dd(eff[t]), 10),
        el("span", { class: "c", text: "# " + (typeof saved[t] === "number" || saved[t] === null ? "set here" : v.kind === "global" ? "built-in" : "from " + from) + "\\n" }),
      ]));
    const ORDER = ["5m", "1h", "1d"];
    const ASK = { "1h": "5m", "24h": "5m", "7d": "1h", "30d": "1d", "90d": "1d" };
    const TIER_MS = { "5m": 300000, "1h": 3600000, "1d": 86400000 };
    const ranges = Object.keys(RANGES).map((r) => {
      let t = ASK[r];
      while (t !== "1d" && eff[t] !== null && eff[t] < RANGE_DAYS[r]) t = ORDER[ORDER.indexOf(t) + 1];
      const sw = el("i", {});
      sw.style.background = TIER_FILL[t];
      return el("div", { class: "rg" }, el("span", { text: r }), el("span", { class: "tr" }, sw, t + " · " + TIER_WHAT[t]), el("span", { class: "pt", text: Math.round((RANGE_DAYS[r] * 864e5) / Math.max(STEP_MS[RANGES[r]], TIER_MS[t])) + " pts" }));
    });
    const notes = [];
    if (view.kind === "project" && v.kind === "project") {
      notes.push(el("p", { class: "note", style: "margin:0", text: "Pick a single bucket above, or in the tree, to give it settings of its own." }));
    }
    right.replaceChildren(form, ...notes,
      el("div", { class: "two-up" },
        el("section", { class: "panel", "aria-label": "Effective policy" }, el("div", { class: "phead" }, el("span", { class: "t", text: "Effective policy" }), el("span", { class: "s", text: "resolved" })), policy),
        el("section", { class: "panel", "aria-label": "Chart ranges" }, el("div", { class: "phead" }, el("span", { class: "t", text: "Chart range → tier read" }), el("span", { class: "s", text: "finest tier still kept" })), ranges)),
      el("div", { class: "warn", role: "note" }, el("i", {}), el("div", {}, el("b", { text: "Shortening is permanent." }),
        el("span", { text: "Saving a shorter limit deletes data older than it on the next sweep. Deleted data can't be restored." }))));
  };
  api(url).then(show, (x) => { if (!fail(x)) right.replaceChildren(el("div", { class: "panel" }, el("p", { class: "err empty", text: x.message }))); });
}

/* ---------------- Live ---------------- */

function emptyTiming(meta) {
  return { count: 0, sum: 0, mean: null, p50: null, p95: null, p99: null, unit: (meta && meta.unit) || "ms", histogram: (meta && meta.histogram) || "v1", approximate: false, incompatible: false, bins: {} };
}
function binPercentile(bins, count, p) {
  if (!(count > 0)) return null;
  const target = Math.ceil(p * count);
  let cumulative = 0;
  for (const key of Object.keys(bins || {}).sort((a, b) => Number(a) - Number(b))) {
    const bin = Number(key);
    if (!Number.isInteger(bin) || bin < 0 || bin >= TIMING_BOUNDS.length) continue;
    const n = Number(bins[key]);
    if (!(n > 0)) continue;
    cumulative += n;
    if (cumulative >= target) return TIMING_BOUNDS[bin];
  }
  return null;
}
function refreshTiming(t) {
  t.mean = t.count > 0 && t.sum !== null ? t.sum / t.count : null;
  const usable = !t.incompatible && t.histogram === "v1" && t.unit === "ms" && t.count > 0;
  t.p50 = usable ? binPercentile(t.bins, t.count, 0.5) : null;
  t.p95 = usable ? binPercentile(t.bins, t.count, 0.95) : null;
  t.p99 = usable ? binPercentile(t.bins, t.count, 0.99) : null;
  t.approximate = usable;
}
/** Combines the submission-count coverage of the points currently in a series into its summary. */
function refreshSubmissionSummary(series) {
  if (!series || !series.summary || !series.points) return;
  if (!("submissionCount" in series.summary) && !series.points.some((p) => p && "submissionCount" in p)) return;
  let count = 0, partial = false, unavailable = false, complete = false;
  for (const p of series.points) {
    const coverage = p.coverage || "complete";
    if (coverage === "partial") partial = true;
    else if (coverage === "unavailable") unavailable = true;
    else complete = true;
    if (typeof p.submissionCount === "number" && Number.isFinite(p.submissionCount)) count += p.submissionCount;
  }
  const coverage = partial || (unavailable && complete) ? "partial" : unavailable ? "unavailable" : "complete";
  series.summary.submissionCount = coverage === "unavailable" ? null : count;
  if (coverage === "complete") delete series.summary.coverage;
  else series.summary.coverage = coverage;
}

/** Adds (sign 1) or removes (sign -1) counts and works the rates out again. */
function mix(p, it, sign) {
  p.total += sign * it.total; p.ok += sign * it.ok; p.fail += sign * it.fail;
  p.valueSum += sign * it.valueSum; p.valueCount += sign * it.valueCount;
  if ("submissionCount" in p && typeof it.submissionCount === "number" && Number.isFinite(it.submissionCount)) {
    if (sign > 0 && p.coverage === "unavailable") {
      // A live write in a legacy slot records only the new submissions: the slot is now partly known.
      p.submissionCount = it.submissionCount;
      p.coverage = "partial";
    } else if (typeof p.submissionCount === "number" && Number.isFinite(p.submissionCount)) {
      p.submissionCount += sign * it.submissionCount;
    }
  }
  p.successRate = p.ok + p.fail ? p.ok / (p.ok + p.fail) : null;
  p.valueAvg = p.valueCount ? p.valueSum / p.valueCount : null;
  if (it.timing && p.timing) {
    const dst = p.timing, src = it.timing;
    dst.count += sign * src.count;
    if (src.sum !== null) dst.sum = (dst.sum === null ? 0 : dst.sum) + sign * src.sum;
    if (sign < 0 && dst.count === 0) dst.sum = 0;
    for (const [k, n] of Object.entries(src.bins || {})) {
      const next = (dst.bins[k] || 0) + sign * Number(n);
      if (next > 0) dst.bins[k] = next; else delete dst.bins[k];
    }
    refreshTiming(dst);
  }
}
function emptyPoint(t, timing, trackSubmissions) {
  const p = { start: new Date(t).toISOString(), total: 0, ok: 0, fail: 0, successRate: null, valueSum: 0, valueCount: 0, valueAvg: null };
  if (trackSubmissions) p.submissionCount = 0;
  if (timing) p.timing = emptyTiming(timing);
  return p;
}
/**
 * Slides the window forward so its last point is the one that holds time t, dropping points off
 * the front. Returns how many points were added.
 */
function slideTo(series, t, step) {
  const pts = series.points;
  if (!pts.length) return 0;
  let last = Date.parse(pts[pts.length - 1].start);
  let added = 0;
  while (t >= last + step) {
    last += step;
    pts.push(emptyPoint(last, series.type === "timing" ? series.summary.timing : null, !!series.summary && "submissionCount" in series.summary));
    mix(series.summary, pts.shift(), -1);
    added++;
  }
  if (added) refreshSubmissionSummary(series);
  return added;
}
/** Puts a pushed 5-minute count into its point, sliding the window forward when time has moved on. Returns how many points were added. */
function addToSeries(series, it, step) {
  const pts = series.points;
  if (!pts.length || it.slot < Date.parse(pts[0].start)) return 0;
  const added = slideTo(series, it.slot, step);
  const i = Math.floor((it.slot - Date.parse(pts[0].start)) / step);
  if (i < 0 || i >= pts.length) return added;
  mix(pts[i], it, 1);
  mix(series.summary, it, 1);
  refreshSubmissionSummary(series);
  return added;
}

/** The last minute of pushed events in 2-second bins, for the live panel. */
const PULSE_BINS = 30;
let pulse = new Array(PULSE_BINS).fill(0);
function drawPulse() {
  const box = document.getElementById("pulse");
  if (!box) return;
  const max = Math.max(1, ...pulse);
  if (ttOn && box.contains(ttOn)) ttHide();
  box.replaceChildren(...pulse.map((n, i) => {
    const s = el("span", { class: n ? null : "z" });
    if (n) s.style.height = Math.max(3, (n / max) * 44) + "px";
    const ago = (PULSE_BINS - 1 - i) * 2;
    tip(s, { head: ago ? ago + 2 + "–" + ago + " s ago" : "last 2 s", rows: [["var(--green)", "Events", String(n)]] });
    return s;
  }));
  const rate = document.getElementById("pulse-rate");
  if (rate) {
    // The same rolling number as the tiles; it animates once it is in the page.
    if (live) rate.replaceChildren(num("pulse:rate", pulse.reduce((a, b) => a + b, 0), "total"), " /min");
    else rate.replaceChildren();
    if (rate.isConnected) flushNums();
  }
  const st = document.getElementById("pulse-state");
  if (st) {
    const s = live ? live.state : "off";
    st.className = "state" + (s === "live" ? " on" : "");
    st.textContent = s === "live" ? "Live · last 60 s" : s === "reconnecting" ? "Reconnecting…" : s === "connecting" ? "Connecting…" : "Not live";
  }
}

let live = null;
function stopLive() {
  if (!live) return;
  live.closed = true;
  clearInterval(live.ping);
  clearInterval(live.tick);
  for (const s of live.sockets) { s.onclose = null; try { s.close(1000); } catch {} }
  live = null;
}
/** One WebSocket per bucket. Any drop closes them all and reconnects with a fresh ticket. */
function startLive(buckets, onItems, onStatus, onResync) {
  stopLive();
  pulse = new Array(PULSE_BINS).fill(0);
  // The handlers are swapped by a reload that keeps the sockets open.
  const L = { closed: false, sockets: [], retry: 0, waiting: false, ping: null, tick: null, key: buckets.join(","), state: "connecting", onItems, onStatus, onResync };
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
    // Reconnecting can wait until the tab is on screen; the view loads again then.
    if (again && holdWhileHidden()) { stopLive(); drawPulse(); return; }
    let ticket;
    try {
      const auth = LIVE_SHARE ? PUB.share : SESSION ? null : token;
      const res = await fetch("/v1/live/tickets", { method: "POST", headers: auth ? { authorization: "Bearer " + auth, "content-type": "application/json" } : { "content-type": "application/json" }, body: JSON.stringify({ buckets }) });
      if (res.status === 401) { stopLive(); fail(new Unauthorized()); return; }
      // The owner turned this link's live view off: load the page again without it.
      if (LIVE_SHARE && res.status === 403) { stopLive(); location.reload(); return; }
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
        } else if (m.type === "events") L.onItems(b, m.items || [], m);
      };
      s.onclose = () => retry();
      return s;
    });
  };
  L.ping = setInterval(() => { for (const s of L.sockets) if (s.readyState === 1) s.send("ping"); }, 30000);
  L.tick = setInterval(() => { pulse.shift(); pulse.push(0); drawPulse(); }, 2000);
  L.setStatus = (st) => { L.state = st; L.onStatus(st); };
  L.setStatus("connecting");
  connect(false);
}

/* ---------------- Overview ---------------- */

async function fetchRecent(buckets, name) {
  const q = new URLSearchParams({ limit: "8" });
  if (name) q.set("name", name);
  const lists = await Promise.all(buckets.map((b) =>
    api("/v1/buckets/" + encodeURIComponent(b) + "/events?" + q).then((r) => r.events.map((e) => Object.assign({ bucket: b }, e)), soft)));
  return lists.flatMap((l) => l || []).sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)).slice(0, 8);
}

/** Adds up buckets' rolling active summaries; coverage is complete only when every bucket is. */
function mergeActive(list) {
  if (!list.length) return null;
  const first = list[0];
  return {
    asOf: first.asOf,
    windowSeconds: first.windowSeconds,
    activeVisitors: list.reduce((n, a) => n + a.activeVisitors, 0),
    pageviews: list.reduce((n, a) => n + a.pageviews, 0),
    coverage: {
      from: list.map((a) => a.coverage.from).sort().at(-1),
      to: first.coverage.to,
      complete: list.every((a) => a.coverage.complete),
    },
  };
}

/** Adds up buckets' latest-page rows, keeping the top 8 paths and folding the rest into Other. */
function mergeActivePages(list) {
  if (!list.length) return null;
  const paths = new Map();
  let other = 0, unknown = 0;
  for (const a of list) {
    const p = a.pages || { rows: [], otherVisitors: 0, unknownVisitors: 0 };
    other += p.otherVisitors;
    unknown += p.unknownVisitors;
    for (const r of p.rows) paths.set(r.path, (paths.get(r.path) || 0) + r.visitors);
  }
  const sorted = [...paths].map(([path, visitors]) => ({ path, visitors }))
    .sort((a, b) => b.visitors - a.visitors || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const r of sorted.slice(8)) other += r.visitors;
  return { rows: sorted.slice(0, 8), otherVisitors: other, unknownVisitors: unknown };
}

/* ---------------- Web analytics ---------------- */

const WEB_FILTER_MAX = 5;
const WEB_FILTER_VALUE_MAX = 500;
const WEB_TABLE_LIMIT = 100;
const WEB_TABLE_SHOWN = 10;
const WEB_GROUPS = [
  { id: "pages", title: "Pages", dimensions: [
    { name: "route", label: "Pages" },
    { name: "pathname", label: "Paths" },
    { name: "hostname", label: "Hostnames" },
  ] },
  { id: "sources", title: "Sources", dimensions: [
    { name: "source", label: "Sources" },
    { name: "referrer", label: "Referrers" },
    { name: "channel", label: "Channels" },
  ] },
  { id: "campaigns", title: "Campaigns", dimensions: [
    { name: "utm_campaign", label: "Campaign" },
    { name: "utm_source", label: "UTM source" },
    { name: "utm_medium", label: "UTM medium" },
    { name: "utm_content", label: "UTM content" },
    { name: "utm_term", label: "UTM term" },
  ] },
  { id: "locations", title: "Locations", dimensions: [
    { name: "country", label: "Countries" },
    { name: "region", label: "Regions" },
    { name: "city", label: "Cities" },
  ] },
  { id: "devices", title: "Devices", dimensions: [
    { name: "device", label: "Devices" },
    { name: "browser", label: "Browsers" },
    { name: "browser_version", label: "Browser versions" },
    { name: "os", label: "Operating systems" },
    { name: "os_version", label: "OS versions" },
    { name: "language", label: "Languages" },
    { name: "viewport", label: "Viewports" },
  ] },
];
const WEB_DIMENSIONS = new Map(WEB_GROUPS.flatMap((group) => group.dimensions.map((dimension) => [dimension.name, dimension])));
const WEB_DEFAULT_DIMS = Object.fromEntries(WEB_GROUPS.map((group) => [group.id, group.dimensions[0].name]));

/** Only built-in aggregate dimensions go into a shareable filter state; never raw URLs or visitor data. */
function normalizeWebFilters(input) {
  const out = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const [key, value] of Object.entries(input)) {
    if (!WEB_DIMENSIONS.has(key) || typeof value !== "string" || !value || value.length > WEB_FILTER_VALUE_MAX) continue;
    if (Object.keys(out).length >= WEB_FILTER_MAX) break;
    out[key] = value;
  }
  return out;
}
function orderedWebFilters(input) {
  const filters = normalizeWebFilters(input);
  return Object.fromEntries(Object.keys(filters).sort().map((key) => [key, filters[key]]));
}
function parseWebFilterParam(raw) {
  if (!raw) return {};
  try { return orderedWebFilters(JSON.parse(raw)); } catch { return {}; }
}
function normalizeWebDims(input) {
  const out = {};
  const given = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  for (const group of WEB_GROUPS) {
    const wanted = given[group.id];
    out[group.id] = group.dimensions.some((dimension) => dimension.name === wanted) ? wanted : WEB_DEFAULT_DIMS[group.id];
  }
  return out;
}
function parseWebDimParam(raw) {
  if (!raw) return normalizeWebDims(null);
  try { return normalizeWebDims(JSON.parse(raw)); } catch { return normalizeWebDims(null); }
}
function webStateKey(v) {
  if (!v || v.tab !== "web") return "";
  return JSON.stringify([v.wr || "", orderedWebFilters(v.wf), normalizeWebDims(v.wd)]);
}
/** What the whole web page depends on. The breakdowns are left out: each belongs to one card. */
function webPageKey(v) {
  if (!v || v.kind !== "project" || v.tab !== "web") return "";
  return JSON.stringify([v.name, v.sel, v.wr || "", orderedWebFilters(v.wf)]);
}
function webHashState(v, changes) {
  const current = {
    wr: v.wr && RANGES[v.wr] ? v.wr : prefs.range,
    wf: orderedWebFilters(v.wf),
    wd: normalizeWebDims(v.wd),
  };
  return Object.assign(current, changes || {});
}

/** CSV cells are always quoted; a formula-looking first character is neutralized with an apostrophe. */
function csvCell(value) {
  let s = value === null || value === undefined ? "" : String(value);
  let i = 0;
  while (i < s.length && s.charCodeAt(i) <= 32) i++;
  const plainNumber = /^[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(s);
  if (i < s.length && "=+-@".indexOf(s[i]) >= 0 && !plainNumber) s = "'" + s;
  return '"' + s.split('"').join('""') + '"';
}

/** One CSV document for the filtered aggregate report: metadata, totals, series and ranked breakdowns. */
function webReportCsv(input) {
  const report = input.report;
  const coverage = report && report.coverage ? report.coverage : {};
  const archive = coverage.archive || {};
  const lines = [];
  const row = (...cells) => lines.push(cells.map(csvCell).join(","));
  const bool = (v) => v ? "true" : "false";
  const metricRow = (metric, current, previous, note) => {
    const before = previous === null || previous === undefined ? null : Number(previous);
    const now = current === null || current === undefined ? null : Number(current);
    const change = before ? (now - before) / before * 100 : null;
    row(metric, now === null ? "" : now, before === null ? "" : before, change === null ? "" : change.toFixed(2), note || "");
  };

  row("key", "value");
  row("report", "OpenCounter web analytics");
  row("project", input.project || "");
  row("buckets", (input.buckets || []).join(","));
  row("range", input.range || "");
  row("filters", JSON.stringify(input.filters || {}));
  row("breakdown_dimensions", JSON.stringify(input.dimensions || {}));
  row("from", report ? report.from : "");
  row("to", report ? report.to : "");
  row("interval", report ? report.interval : "");
  row("timezone", report ? report.timezone : "");
  row("timezone_requested", input.timezone || "");
  row("offset_minutes", report ? report.offsetMinutes : "");
  row("resolution", report ? report.resolution : "");
  row("coverage_complete", coverage.complete === undefined ? "" : bool(coverage.complete));
  row("coverage_start", coverage.start || "");
  row("coverage_raw_from", coverage.rawFrom || "");
  row("coverage_raw_gap", coverage.rawGap ? JSON.stringify(coverage.rawGap) : "");
  row("coverage_sources", (coverage.sources || []).join("+"));
  row("coverage_archive_used", archive.used === undefined ? "" : bool(archive.used));
  row("coverage_archive_objects", archive.objects === undefined ? "" : archive.objects);
  row("coverage_per_bucket", coverage.perBucket ? JSON.stringify(coverage.perBucket) : "");
  const previousCoverage = input.previous && input.previous.coverage ? input.previous.coverage : {};
  const previousArchive = previousCoverage.archive || {};
  row("previous_coverage_complete", previousCoverage.complete === undefined ? "" : bool(previousCoverage.complete));
  row("previous_coverage_start", previousCoverage.start || "");
  row("previous_coverage_raw_from", previousCoverage.rawFrom || "");
  row("previous_coverage_raw_gap", previousCoverage.rawGap ? JSON.stringify(previousCoverage.rawGap) : "");
  row("previous_coverage_sources", (previousCoverage.sources || []).join("+"));
  row("previous_coverage_archive_used", previousArchive.used === undefined ? "" : bool(previousArchive.used));
  const active = input.active || null;
  const activeCoverage = active && active.coverage ? active.coverage : {};
  row("active_as_of", active ? active.asOf || "" : "");
  row("active_window_seconds", active ? (active.windowSeconds === undefined ? "" : active.windowSeconds) : "");
  row("active_coverage_from", activeCoverage.from || "");
  row("active_coverage_to", activeCoverage.to || "");
  row("active_coverage_complete", activeCoverage.complete === undefined ? "" : bool(activeCoverage.complete));
  row("visitor_anonymous_model", report && report.visitorModel ? report.visitorModel.anonymous : "");
  row("visitor_cross_bucket_model", report && report.visitorModel ? report.visitorModel.crossBucket : "");
  const errors = (input.groups || []).filter((group) => group.error).map((group) => group.title + ": " + group.error.message);
  row("export_errors", errors.join("; "));
  lines.push("");

  row("summary");
  row("metric", "current", "previous", "change_percent", "note");
  const summary = report && report.summary ? report.summary : {};
  const previous = input.previous && input.previous.summary ? input.previous.summary : {};
  metricRow("pageviews", summary.pageviews || 0, previous.pageviews, input.previous ? "" : "previous comparison unavailable");
  metricRow("visitors", summary.visitors || 0, previous.visitors, input.previous ? "" : "previous comparison unavailable");
  const partialVisits = (side) => !!(side && side.coverage && side.coverage.visits && side.coverage.visits.complete === false);
  const visitNote = !("visits" in summary) ? "unavailable" : [
    "finalized visits",
    partialVisits(report) ? "partial visit history" : "",
    !("visits" in previous) ? "previous comparison unavailable" : partialVisits(input.previous) ? "partial previous visit history" : "",
  ].filter(Boolean).join("; ");
  for (const metric of ["visits", "views_per_visit", "visit_duration", "bounce_rate"]) {
    metricRow(metric === "visit_duration" ? "visit_duration_seconds" : metric, summary[metric], previous[metric], visitNote);
  }
  const activeNote = active ? "separate rolling five-minute scope; report filters not applied" + (activeCoverage.complete === false ? "; partial coverage" : "") : "unavailable";
  metricRow("active_visitors_rolling_5m", active ? active.activeVisitors : null, null, activeNote);
  metricRow("active_pageviews_rolling_5m", active ? active.pageviews : null, null, activeNote);
  lines.push("");

  row("series");
  row("start", "pageviews", "visitors");
  for (const point of (report && report.series) || []) row(point.start, point.pageviews || 0, point.visitors || 0);
  lines.push("");

  row("breakdowns");
  row("group", "dimension", "rank", "value", "pageviews", "visitors", "total_rows", "truncated");
  for (const group of input.groups || []) {
    if (!group.report) continue;
    const paging = group.report.paging || {};
    const rows = group.report.rows || [];
    rows.forEach((reportRow, index) => {
      const value = reportRow.dimensions ? reportRow.dimensions[group.dimension] : "";
      row(group.title, group.dimension, index + 1, value === null || value === undefined ? "Unknown" : value,
        reportRow.pageviews || 0, reportRow.visitors || 0, paging.totalRows === undefined ? "" : paging.totalRows,
        group.report.truncated && group.report.truncated.rows ? "true" : "false");
    });
  }
  return String.fromCharCode(65279) + lines.join("\\r\\n") + "\\r\\n";
}

/** A visit length as people read it: 42s, 3m 05s, 1h 02m. */
function visitTime(seconds) {
  const s = Math.round(seconds);
  const two = (n) => String(n).padStart(2, "0");
  return s < 60 ? s + "s" : s < 3600 ? Math.floor(s / 60) + "m " + two(s % 60) + "s" : Math.floor(s / 3600) + "h " + two(Math.floor(s % 3600 / 60)) + "m";
}

/** The script tag for a browser key. A key that takes only page views must not be sent interactions. */
function webSnippet(key) {
  return "<" + 'script defer src="' + location.origin + '/web.js" data-key="' + key.ingestKey + '" data-origins="' + key.origins.join(",") + '"' +
    (key.interactions ? "" : ' data-autocapture="false"') + "></" + "script>";
}

function copyButton(label, text) {
  const button = el("button", { class: "btn small", type: "button", text: label, onclick: async () => {
    try { await navigator.clipboard.writeText(text); button.textContent = "Copied"; } catch (x) { button.textContent = "Select and copy"; }
  } });
  return button;
}

/**
 * Makes the script tag that starts web analytics on a site: pick the bucket and one of its browser
 * keys, or make a key for the site. Keys are read only once the panel is opened.
 */
function webInstallPanel(buckets, alive) {
  let bucket = buckets[0];
  let keys = null;
  let error = null;
  let chosen = "";
  let adding = false;
  let seq = 0;
  const url = () => "/v1/buckets/" + encodeURIComponent(bucket) + "/ingest-keys";
  const body = el("div", {});
  const pick = el("select", { "aria-label": "Bucket for the script", onchange: () => { bucket = pick.value; chosen = ""; adding = false; read(); } },
    buckets.map((name) => el("option", { value: name, text: name })));
  pick.value = bucket;
  const origins = el("textarea", { required: true, placeholder: "https://example.com, one per line" });
  const msg = el("span", { class: "msg" });
  const make = el("button", { class: "btn primary small", type: "submit", text: "Create key and script" });
  const cancel = el("button", { class: "btn small", type: "button", text: "Cancel", onclick: () => { adding = false; draw(); } });
  const form = el("form", { class: "mform", onsubmit: async (event) => {
    event.preventDefault();
    const list = origins.value.split(/[\\s,]+/).filter(Boolean);
    if (!list.length) { msg.className = "msg bad"; msg.textContent = "Enter the site's address, such as https://example.com."; return; }
    const target = bucket;
    make.disabled = true;
    msg.className = "msg";
    msg.textContent = "Creating…";
    try {
      const made = await api(url(), "POST", { label: "web analytics", origins: list, interactions: true });
      if (!alive()) return;
      msg.textContent = "";
      origins.value = "";
      if (target === bucket) { chosen = made.id; adding = false; await read(); }
    } catch (x) {
      if (!alive() || fail(x)) return;
      msg.className = "msg bad";
      msg.textContent = x.message;
    } finally {
      make.disabled = false;
    }
  } },
    el("label", {}, "Site addresses", origins),
    el("p", { class: "msg", text: "Makes a browser key that only these sites can use. It can send page views and interactions, and cannot read anything." }),
    el("div", { class: "row" }, make, cancel, msg));
  const node = el("section", { class: "panel", hidden: true, "aria-label": "Install script" },
    el("div", { class: "phead" },
      el("span", { class: "ctitle" }, el("span", { class: "t", text: "Install script" }), el("span", { class: "s", text: "page views, route changes and interactions, sent automatically" })),
      buckets.length > 1 ? el("label", { class: "s" }, "Bucket ", pick) : null),
    body);

  function draw() {
    if (error) {
      const restricted = error.status === 401 || error.status === 403;
      body.replaceChildren(el("p", { class: restricted ? "wempty" : "werror", text: restricted ? "This access level cannot read the ingest keys of " + bucket + ". Ask someone who manages the bucket for the script." : error.message }));
      return;
    }
    if (!keys) { body.replaceChildren(el("p", { class: "wempty", text: "Loading browser keys…" })); return; }
    const ready = keys.filter((key) => key.origins && key.ingestKey);
    const hidden = keys.filter((key) => key.origins && !key.ingestKey).length;
    const key = ready.find((one) => one.id === chosen) || ready.find((one) => one.interactions) || ready[0];
    const pieces = [];
    if (key) {
      const select = el("select", { "aria-label": "Browser key", onchange: () => { chosen = select.value; draw(); } },
        ready.map((one) => el("option", { value: one.id, text: (one.label || "no label") + " · " + one.origins.join(", ") })));
      select.value = key.id;
      const text = webSnippet(key);
      pieces.push(
        el("div", { class: "webmeta winstall" }, el("label", {}, "Browser key ", select),
          el("button", { class: "btn small", type: "button", text: "New key", onclick: () => { adding = true; draw(); origins.focus(); } })),
        el("div", { class: "fresh" }, el("code", { text }), el("div", { class: "row" }, copyButton("Copy script", text))),
        el("p", { class: "webnote", text: "Paste it into the head of every page. " + (key.interactions
          ? "It counts page views, single-page route changes, outbound links, downloads, form submissions and elements with data-oc-event."
          : "This key takes page views only, so interactions are off. Make a new key to count them too.") + " Browsers keep the script for 12 hours." }));
    }
    if (hidden) pieces.push(el("p", { class: "webnote", text: hidden + (hidden === 1 ? " earlier browser key was" : " earlier browser keys were") + " stored only as a hash and cannot be shown. Sites that use " + (hidden === 1 ? "it" : "them") + " keep working; make a new key to get a script here." }));
    if (adding || !key) { cancel.hidden = !key; pieces.push(form); }
    body.replaceChildren(...pieces);
  }
  const read = async () => {
    const my = ++seq;
    keys = null;
    error = null;
    draw();
    try {
      const data = await api(url());
      if (!alive() || my !== seq) return;
      keys = data.keys;
    } catch (x) {
      if (!alive() || my !== seq) return;
      if (fail(x)) return;
      error = x;
    }
    draw();
  };
  return { node, open: () => { node.hidden = false; if (!keys) read(); }, close: () => { node.hidden = true; } };
}

function downloadWebCsv(filename, text) {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Runs report jobs through a small concurrency window; each job handles and records its own failure. */
async function runLimited(items, concurrency, worker) {
  let next = 0;
  const one = async () => {
    while (next < items.length) {
      const index = next++;
      await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, one));
}

let webReportSeq = 0;
let webAbort = null;
let webActiveTimer = 0;
/** Shows other breakdowns on the web page on screen; null without one, false when the page must be rebuilt. */
let webShowDims = null;
function cancelWebAnalytics() {
  webReportSeq++;
  webShowDims = null;
  if (webAbort) webAbort.abort();
  webAbort = null;
  if (webActiveTimer) clearInterval(webActiveTimer);
  webActiveTimer = 0;
}

/** Points on the web traffic chart: twelve of 5 minutes, 24 hours, or one per day of the range. */
const WEB_POINTS = { "1h": ["5m", 12], "24h": ["1h", 24], "7d": ["1d", 7], "30d": ["1d", 30], "90d": ["1d", 90] };
/**
 * The window a range covers on the web page. Points start on the viewer's clock, so the window
 * starts at a point too: a rolling one would cut its first point short and show one point more.
 * The previous window is the same stretch one range earlier, as far into its last point as this one.
 */
function webWindow(range, now) {
  const [interval, count] = WEB_POINTS[range];
  const start = new Date(now - 1);
  const before = new Date(now);
  if (interval === "1d") {
    // Calendar days, not 24-hour steps: a clock change makes one day longer or shorter.
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - (count - 1));
    before.setDate(before.getDate() - count);
    const previousStart = new Date(start);
    previousStart.setDate(previousStart.getDate() - count);
    return { interval, from: start.getTime(), to: now, previousFrom: previousStart.getTime(), previousTo: before.getTime() };
  }
  const step = interval === "1h" ? 36e5 : 3e5;
  // Some zones are 30 or 45 minutes off UTC, so hours start on the local clock.
  const offset = start.getTimezoneOffset() * 6e4;
  const from = Math.floor((now - 1 - offset) / step) * step + offset - (count - 1) * step;
  return { interval, from, to: now, previousFrom: from - count * step, previousTo: now - count * step };
}

/**
 * The project Web Analytics tab. It reads only the aggregate web-report API, keeps its filters in
 * the hash for sharing and back/forward navigation, and abandons both queued and in-flight work
 * whenever the view changes so one bucket's numbers cannot appear in another's.
 */
function webAnalyticsPage(v) {
  cancelWebAnalytics();
  const my = ++webReportSeq;
  const controller = new AbortController();
  webAbort = controller;
  const alive = () => my === webReportSeq && !controller.signal.aborted;
  const known = new Set(side.buckets.map((b) => b.name));
  const buckets = shownBuckets(v).filter((b) => known.has(b));
  const single = buckets.length === 1;
  const root = single ? "/v1/buckets/" + encodeURIComponent(buckets[0]) : "/v1/projects/" + encodeURIComponent(v.name);
  const filters = orderedWebFilters(v.wf);
  const dims = normalizeWebDims(v.wd);
  const range = v.wr && RANGES[v.wr] ? v.wr : prefs.range;
  const { interval, from, to, previousFrom, previousTo } = webWindow(range, Date.now());
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const groups = WEB_GROUPS.map((group) => Object.assign({}, group, { dimension: dims[group.id], report: null, error: null, request: null }));
  controller.signal.addEventListener("abort", () => { for (const group of groups) if (group.request) group.request.abort(); });
  const state = {
    report: null,
    reportError: null,
    previous: null,
    previousError: null,
    active: null,
    activeError: null,
    done: 0,
    total: 0,
  };
  const box = el("div", { class: "stack" });

  if (!buckets.length) {
    box.replaceChildren(el("section", { class: "panel" }, el("p", { class: "empty", text: "No buckets in this project are available." })));
    return box;
  }

  const go = (changes) => { location.hash = hashOf("project", v.name, "web", v.sel, webHashState(v, changes)); };
  const toggleFilter = (dimension, value) => {
    const next = Object.assign({}, filters);
    if (next[dimension] === value) delete next[dimension];
    else {
      if (!Object.prototype.hasOwnProperty.call(next, dimension) && Object.keys(next).length >= WEB_FILTER_MAX) {
        notice("At most " + WEB_FILTER_MAX + " web analytics filters can be active. Remove one first.");
        return;
      }
      next[dimension] = value;
    }
    go({ wf: orderedWebFilters(next) });
  };
  const changeDimension = (group, dimension) => {
    if (dims[group] === dimension) return;
    go({ wd: Object.assign({}, dims, { [group]: dimension }) });
  };

  const reportPath = (dimension, reportFrom, reportTo, metrics = "pageviews,visitors") => {
    const q = new URLSearchParams({
      from: String(reportFrom),
      to: String(reportTo),
      interval,
      metrics,
      tz: zone,
      limit: String(WEB_TABLE_LIMIT),
    });
    if (dimension) q.set("by", dimension);
    if (Object.keys(filters).length) q.set("filters", JSON.stringify(filters));
    if (!single && v.sel.length) q.set("buckets", v.sel.join(","));
    return root + "/web/report?" + q;
  };

  // Every section is built once and updated in place when its own data arrives. Rebuilding the page
  // would drop keyboard focus and close an open menu on every poll.
  const entries = Object.entries(filters);
  const exportButton = el("button", { type: "button", class: "btn small", disabled: true, onclick: () => {
    const csv = webReportCsv({ project: v.name, buckets, range, timezone: zone, filters, dimensions: dims, report: state.report, previous: state.previous, active: state.active, groups });
    downloadWebCsv("opencounter-web-" + v.name + "-" + range + ".csv", csv);
  } });
  const install = webInstallPanel(buckets, alive);
  const installButton = el("button", { type: "button", class: "btn small", "aria-expanded": "false", text: "Install script", onclick: () => showInstall(install.node.hidden) });
  const showInstall = (open) => {
    if (open) install.open(); else install.close();
    installButton.setAttribute("aria-expanded", String(open));
  };
  const clearButton = entries.length ? el("button", { type: "button", class: "chip danger", title: "Remove every web analytics filter", onclick: () => go({ wf: {} }) },
    el("span", { text: "clear all" }), el("span", { class: "x", "aria-hidden": "true", text: "×" })) : null;
  const filterNodes = entries.length ? entries.map(([dimension, value]) => el("button", { type: "button", class: "chip", "aria-pressed": "true",
      title: "Remove filter " + dimension + " = " + value,
      onclick: () => toggleFilter(dimension, value) },
      el("span", { text: dimension + ": " + value }), el("span", { class: "x", "aria-hidden": "true", text: "×" })))
    : [el("span", { text: "Click a ranked row to filter every report. Only aggregates are shown; raw visitor, full URL and user-agent data never leave the API." })];
  const partialNote = el("p", { class: "webnote partial", hidden: true });
  const head = el("section", { class: "panel webhead", "aria-label": "Web analytics" },
    el("div", { class: "phead" },
      el("span", { class: "ctitle" }, el("span", { class: "t", text: "Web analytics" }), el("span", { class: "s", text: RANGE_NAMES[range] + " · " + zone })),
      el("span", { class: "wactions" }, clearButton, installButton, exportButton)),
    el("div", { class: "webmeta" }, filterNodes),
    partialNote);
  const drawHead = () => {
    const ready = state.done >= state.total && !!state.report && groups.every((group) => group.report || group.error);
    const failed = !!state.reportError;
    exportButton.disabled = !ready;
    exportButton.title = ready ? "Download the filtered aggregate report as CSV" : failed ? "The report did not finish, so there is no CSV to export" : "Wait for every report to finish";
    exportButton.textContent = ready ? "Export CSV" : failed ? "Unavailable" : "Preparing…";
    const partialCoverage = [
      state.report && state.report.coverage && !state.report.coverage.complete ? ["current range", state.report.coverage] : null,
      state.previous && state.previous.coverage && !state.previous.coverage.complete ? ["previous comparison", state.previous.coverage] : null,
    ].filter(Boolean);
    partialNote.hidden = !partialCoverage.length;
    if (partialCoverage.length) {
      const part = partialCoverage.map(([label, coverage]) => {
        const gap = coverage.rawGap ? " Raw retention gap: " + coverage.rawGap.from + " to " + coverage.rawGap.to + "." : "";
        return label + ": coverage evidence starts at " + coverage.start + ", while raw events are complete from " + coverage.rawFrom + "." + gap;
      }).join(" ");
      const archive = partialCoverage.some(([, coverage]) => coverage.archive && coverage.archive.used) ? " The archive is helping fill older data." : " No archive data is part of this report.";
      partialNote.textContent = "Partial history: " + part + archive;
    }
  };

  const kpi = (label, title) => {
    const value = el("span", { class: "v", text: "…" });
    const detail = el("span", { class: "d" });
    const set = (text, note, tone) => { value.textContent = text; detail.textContent = note; detail.className = "d" + (tone ? " " + tone : ""); };
    return { node: el("div", { class: "kpi", title }, el("span", { class: "l", text: label }), value, detail), set };
  };
  const activeTile = kpi("Active visitors · rolling 5 minutes");
  const visitorsTile = kpi("Visitors · " + RANGE_NAMES[range]);
  const pageviewsTile = kpi("Pageviews · " + RANGE_NAMES[range]);
  const sessionTiles = [
    { metric: "visits", text: (v) => fmt(v, "total"),
      tile: kpi("Visits", "Finalized visits in this range. A visit starts on a page view, ends after 30 minutes idle, and is attributed to its start time.") },
    { metric: "views_per_visit", text: (v) => fmt(v, "formula"),
      tile: kpi("Views per visit", "Page views of finalized visits divided by those visits.") },
    { metric: "visit_duration", text: visitTime,
      tile: kpi("Visit duration", "Mean time from a visit's first page view to its last page view or interaction. A visit with one page view and no interaction counts as 0 seconds.") },
    { metric: "bounce_rate", text: (v) => fmt(v, "successRate"),
      tile: kpi("Bounce rate", "Share of finalized visits with one page view and no interaction.") },
  ];
  const drawActive = () => {
    const scope = "rolling 5-minute scope · report filters not applied · ";
    const detail = state.active
      ? scope + fmt(state.active.pageviews, "total") + (state.active.pageviews === 1 ? " pageview" : " pageviews") + (state.active.coverage && !state.active.coverage.complete ? " · partial coverage" : "")
      : scope + (state.activeError ? "unavailable" : "loading…");
    activeTile.set(state.active ? fmt(state.active.activeVisitors, "total") : state.activeError ? "—" : "…", detail, "");
  };
  const drawTotals = () => {
    const delta = (metric) => {
      if (state.previousError) return { text: "comparison unavailable", tone: "" };
      if (!state.previous) return { text: "comparing…", tone: "" };
      if (state.previous.coverage && !state.previous.coverage.complete) return { text: "comparison partial · incomplete previous history", tone: "" };
      const now = state.report && state.report.summary ? state.report.summary[metric] || 0 : 0;
      const before = state.previous.summary ? state.previous.summary[metric] || 0 : 0;
      if (!before) return { text: now ? "new · none in previous " + range : "unchanged · none in previous " + range, tone: "" };
      const c = (now - before) / before;
      return { text: pct(now, before, "vs previous " + range), tone: c > 0 ? "good" : c < 0 ? "bad" : "" };
    };
    const summary = state.report && state.report.summary ? state.report.summary : null;
    for (const [tile, metric] of [[visitorsTile, "visitors"], [pageviewsTile, "pageviews"]]) {
      const change = summary ? delta(metric) : { text: "loading…", tone: "" };
      tile.set(summary ? fmt(summary[metric], "total") : "…", change.text, change.tone);
    }
    const partial = (report) => !!(report.coverage && (report.coverage.complete === false || (report.coverage.visits && report.coverage.visits.complete === false)));
    const visitDelta = (metric, now) => {
      if (partial(state.report)) return { text: "partial visit history", tone: "" };
      if (state.previousError) return { text: "comparison unavailable", tone: "" };
      if (!state.previous) return { text: "comparing…", tone: "" };
      const past = state.previous.summary || {};
      if (!("visits" in past)) return { text: "comparison unavailable", tone: "" };
      if (partial(state.previous)) return { text: "comparison partial · incomplete previous history", tone: "" };
      const before = past[metric];
      if (!past.visits || before === null || before === undefined) return { text: "new · none in previous " + range, tone: "" };
      // More bounces is the worse direction, and a rate moves in percentage points.
      const better = metric === "bounce_rate" ? before - now : now - before;
      const vs = "vs previous " + range;
      const text = metric === "bounce_rate" ? signed((now - before) * 100, 1, " pp ") + vs : before ? pct(now, before, vs) : now ? "was 0 in previous " + range : "unchanged " + vs;
      return { text, tone: better > 0 ? "good" : better < 0 ? "bad" : "" };
    };
    for (const { tile, metric, text } of sessionTiles) {
      if (!summary) { tile.set("…", "loading…", ""); continue; }
      if (!("visits" in summary)) { tile.set("—", "too many visits to read in this range", ""); continue; }
      const value = summary[metric];
      if (!summary.visits || value === null || value === undefined) { tile.set(metric === "visits" ? "0" : "—", "no finished visits", ""); continue; }
      const change = visitDelta(metric, value);
      tile.set(text(value), change.text, change.tone);
    }
  };

  const chartPanel = el("section", { class: "panel", "aria-label": "Web traffic over time" });
  let chartWidth = 0;
  const drawChart = () => {
    chartWidth = chartPanel.clientWidth;
    const summary = state.report && state.report.summary ? state.report.summary : null;
    const chartHost = el("div", { class: "webchart chwrap" });
    let chartNote = null;
    let plot = null;
    if (!state.report) chartHost.append(el("p", { class: "wempty", text: "Loading traffic…" }));
    else if (!summary || !summary.pageviews) {
      chartHost.append(el("p", { class: "wempty", text: entries.length ? "No page views match these filters in this range." : "No page views in this range. Add the script to your site, or send $pv events, to use this view." }));
      if (!entries.length) chartHost.append(el("button", { type: "button", class: "btn small wstart", text: "Get the script", onclick: () => { showInstall(true); install.node.scrollIntoView({ block: "nearest" }); } }));
      chartNote = el("p", { class: "wfoot", text: "The event dashboard remains available on the Overview tab for non-web events." });
    } else {
      plot = {
        kind: "line",
        title: "Page views and visitors",
        data: {
          from: state.report.from,
          to: state.report.to,
          interval: state.report.interval,
          series: [
            { key: "pageviews", label: "Page views", metric: "total", unit: "count", axis: "left", color: "12A36E", points: state.report.series.map((point) => ({ start: point.start, value: point.pageviews || 0 })) },
            { key: "visitors", label: "Visitors", metric: "total", unit: "count", axis: "left", color: "7C5CE0", points: state.report.series.map((point) => ({ start: point.start, value: point.visitors || 0 })) },
          ],
        },
      };
    }
    chartPanel.replaceChildren(...[
      el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "Traffic" }), el("span", { class: "s", text: state.report ? state.report.interval + " points · filtered aggregate" : interval + " points" }))),
      chartHost,
      state.report && summary && summary.pageviews ? el("div", { class: "weblegend" },
        el("span", { class: "i" }, el("i", { class: "sw", style: "background:#12A36E" }), el("span", { text: "Page views" })),
        el("span", { class: "i" }, el("i", { class: "sw", style: "background:#7C5CE0" }), el("span", { text: "Visitors" }))) : null,
      chartNote].filter(Boolean));
    // Drawn last: the plot takes its width from the host, so the host must already be in the panel.
    if (plot) drawSavedChart(chartHost, plot, new Set(), []);
  };
  // The first draw can come before the panel is on the page, when it has no width yet.
  new ResizeObserver(() => {
    if (chartPanel.clientWidth && chartPanel.clientWidth !== chartWidth) drawChart();
  }).observe(chartPanel);

  /**
   * Bucket-scoped conversion goals inside the project-level traffic view. The traffic reports stay
   * project aggregates; goals deliberately name one bucket because their definitions and raw-visit
   * evidence live there. The panel reads only aggregate goal/report endpoints and applies the
   * subset of traffic filters that conversion reports support.
   */
  const conversionSection = (() => {
    const supportedFilters = new Set(["hostname", "host", "source", "channel", "referrer", "referrer_host", "referrerHost", "utm_source", "utmSource", "utm_medium", "utmMedium", "utm_campaign", "utmCampaign", "campaign", "utm_content", "utmContent", "utm_term", "utmTerm", "country", "region", "city", "browser", "browser_version", "browserVersion", "os", "os_version", "osVersion", "device", "language", "viewport", "viewport_band", "entry_path", "entryPath", "entry_page", "landing_path", "entry", "exit_path", "exitPath", "exit_page", "exit"]);
    const state = { bucket: buckets[0], goals: null, goalsError: null, goal: null, report: null, reportError: null, dimension: "source", editing: null };
    let seq = 0;
    let formOpen = false;

    const bucketSelect = el("select", { "aria-label": "Conversion goal bucket", onchange: () => {
      state.bucket = bucketSelect.value;
      state.goal = null;
      state.editing = null;
      formOpen = false;
      readGoals();
    } }, buckets.map((bucket) => el("option", { value: bucket, text: bucket })));
    bucketSelect.value = state.bucket;
    const picker = buckets.length > 1 ? el("label", { class: "s" }, "Bucket ", bucketSelect) : null;

    const nameInput = el("input", { type: "text", maxlength: "100", required: true, placeholder: "Signup completed" });
    const kindInput = el("select", { "aria-label": "Match by" },
      el("option", { value: "event", text: "custom event" }),
      el("option", { value: "route", text: "canonical route" }));
    const matcherInput = el("input", { type: "text", maxlength: "300", required: true, placeholder: "signup_completed or /checkout/complete" });
    const propsInput = el("input", { type: "text", maxlength: "500", placeholder: '{"plan":"free"} (optional exact props)' });
    const formMsg = el("span", { class: "msg" });
    const saveButton = el("button", { class: "btn primary small", type: "submit", text: "Create goal" });
    const deleteButton = el("button", { class: "btn small danger", type: "button", text: "Delete", hidden: true });
    const cancelButton = el("button", { class: "btn small", type: "button", text: "Cancel", onclick: () => { formOpen = false; draw(); } });
    const toggleButton = el("button", { class: "btn small", type: "button", text: "New goal", onclick: () => openForm(null) });

    const openForm = (goal) => {
      state.editing = goal;
      formOpen = true;
      nameInput.value = goal ? goal.name : "";
      kindInput.value = goal && goal.type === "route" ? "route" : "event";
      matcherInput.value = goal ? (goal.type === "route" ? goal.route : goal.event) || "" : "";
      propsInput.value = goal && goal.props && Object.keys(goal.props).length ? JSON.stringify(goal.props) : "";
      saveButton.textContent = goal ? "Save goal" : "Create goal";
      deleteButton.hidden = !goal;
      formMsg.textContent = "";
      formMsg.className = "msg";
      draw();
      nameInput.focus();
    };

    const readGoals = async () => {
      const my = ++seq;
      state.goals = null;
      state.goalsError = null;
      state.report = null;
      state.reportError = null;
      draw();
      try {
        const body = await api("/v1/buckets/" + encodeURIComponent(state.bucket) + "/web/goals", undefined, undefined, { signal: controller.signal });
        if (!alive() || my !== seq) return;
        state.goals = Array.isArray(body.goals) ? body.goals : [];
        if (!state.goal || !state.goals.some((goal) => goal.id === state.goal.id)) state.goal = state.goals[0] || null;
        draw();
        if (state.goal) readReport();
      } catch (x) {
        if (!alive() || my !== seq) return;
        if (x instanceof Unauthorized) { fail(x); return; }
        state.goalsError = x;
        draw();
      }
    };

    const readReport = async () => {
      if (!state.goal) return;
      const my = ++seq;
      const goalId = state.goal.id;
      state.report = null;
      state.reportError = null;
      draw();
      const q = new URLSearchParams({
        id: goalId,
        from: String(from),
        to: String(to),
        interval,
        metrics: "conversions,converted_visitors,converted_visits,visit_conversion_rate,orphaned_conversions,cross_boundary_conversions,unfinalized_visit_conversions",
        by: state.dimension,
        limit: "10",
      });
      const usableFilters = Object.fromEntries(Object.entries(filters).filter(([dimension]) => supportedFilters.has(dimension)));
      if (Object.keys(usableFilters).length) q.set("filters", JSON.stringify(usableFilters));
      try {
        const body = await api("/v1/buckets/" + encodeURIComponent(state.bucket) + "/web/goals/report?" + q, undefined, undefined, { signal: controller.signal });
        if (!alive() || my !== seq) return;
        state.report = body;
        state.reportError = null;
        draw();
      } catch (x) {
        if (!alive() || my !== seq) return;
        if (x instanceof Unauthorized) { fail(x); return; }
        state.reportError = x;
        draw();
      }
    };

    const form = el("form", { class: "mform", onsubmit: async (event) => {
      event.preventDefault();
      let props;
      if (propsInput.value.trim()) {
        try {
          props = JSON.parse(propsInput.value);
        } catch {
          formMsg.className = "msg bad";
          formMsg.textContent = "Props filters must be a JSON object.";
          return;
        }
        if (!props || typeof props !== "object" || Array.isArray(props)) {
          formMsg.className = "msg bad";
          formMsg.textContent = "Props filters must be a JSON object.";
          return;
        }
      }
      const body = { name: nameInput.value.trim() };
      body[kindInput.value] = matcherInput.value.trim();
      if (props !== undefined) body.props = props;
      saveButton.disabled = true;
      formMsg.className = "msg";
      formMsg.textContent = "Saving…";
      try {
        const saved = await api("/v1/buckets/" + encodeURIComponent(state.bucket) + "/web/goals" + (state.editing ? "/" + encodeURIComponent(state.editing.id) : ""), state.editing ? "PATCH" : "POST", body);
        state.goal = saved.goal;
        formOpen = false;
        saveButton.disabled = false;
        readGoals();
      } catch (x) {
        if (fail(x)) return;
        saveButton.disabled = false;
        formMsg.className = "msg bad";
        formMsg.textContent = x.message;
      }
    } },
      el("div", { class: "two" }, el("label", {}, "Goal name", nameInput), el("label", {}, "Match by", kindInput)),
      el("label", {}, "Event or canonical route", matcherInput),
      el("label", {}, "Exact props filters", propsInput),
      el("div", { class: "row" }, saveButton, deleteButton, cancelButton, formMsg));

    deleteButton.addEventListener("click", async () => {
      if (!state.editing) return;
      if (!(await ask("Delete the conversion goal “" + state.editing.name + "”? Stored events and visits are unaffected.", "Delete"))) return;
      deleteButton.disabled = true;
      try {
        await api("/v1/buckets/" + encodeURIComponent(state.bucket) + "/web/goals/" + encodeURIComponent(state.editing.id), "DELETE");
        state.goal = null;
        formOpen = false;
        deleteButton.disabled = false;
        readGoals();
      } catch (x) {
        if (!fail(x)) {
          deleteButton.disabled = false;
          formMsg.className = "msg bad";
          formMsg.textContent = x.message;
        }
      }
    });

    const rateText = (value) => value === null || value === undefined ? "—" : (value * 100).toFixed(1) + "%";
    const dimensionOptions = ["source", "utm_campaign", "channel", "referrer", "entry_path", "device", "country", "browser"];
    const goalSelectId = "conversion-goal-select";
    const content = el("div", {});
    const section = el("section", { class: "panel", "aria-label": "Conversion goals" },
      el("div", { class: "phead" },
        el("span", { class: "ctitle" }, el("span", { class: "t", text: "Conversions" }), el("span", { class: "s", text: "goal-scoped · finalized visit rates" })),
        el("span", { class: "wactions" }, picker, toggleButton)),
      content);

    function draw() {
      const pieces = [];
      if (state.goalsError) {
        pieces.push(el("p", { class: state.goalsError.status === 401 || state.goalsError.status === 403 ? "wempty" : "werror", text: state.goalsError.status === 401 || state.goalsError.status === 403 ? "Restricted: this access level cannot read conversion goals for " + state.bucket + "." : state.goalsError.message }));
      } else if (!state.goals) {
        pieces.push(el("p", { class: "wempty", text: "Loading conversion goals…" }));
      } else if (!state.goals.length) {
        pieces.push(el("p", { class: "wempty", text: "No conversion goals in " + state.bucket + " yet. Define one from a custom event or canonical route; stored events and visits are not rewritten." }));
      } else {
        const goalSelect = el("select", { id: goalSelectId, "aria-label": "Conversion goal", onchange: () => {
          state.goal = state.goals.find((goal) => goal.id === goalSelect.value) || null;
          readReport();
        } }, state.goals.map((goal) => el("option", { value: goal.id, text: goal.name })));
        goalSelect.value = state.goal ? state.goal.id : goalSelect.value;
        const dimensionSelect = el("select", { "aria-label": "Conversion breakdown", onchange: () => {
          state.dimension = dimensionSelect.value;
          readReport();
        } }, dimensionOptions.map((dimension) => el("option", { value: dimension, text: dimension.replace(/_/g, " ") })));
        dimensionSelect.value = state.dimension;
        const edit = state.goal ? el("button", { type: "button", class: "btn small", text: "Edit", onclick: () => openForm(state.goal) }) : null;
        pieces.push(el("div", { class: "webmeta" },
          el("label", {}, "Goal ", goalSelect),
          el("label", {}, "Breakdown ", dimensionSelect),
          edit));
        const unsupported = Object.keys(filters).filter((dimension) => !supportedFilters.has(dimension));
        if (unsupported.length) pieces.push(el("p", { class: "wfoot", text: "Conversion reports cannot break down or filter by " + unsupported.join(", ") + "; those traffic filters are not applied here." }));
        if (state.reportError) pieces.push(el("p", { class: "werror", text: state.reportError.message }));
        else if (!state.report) pieces.push(el("p", { class: "wempty", text: "Loading conversion report…" }));
        else {
          const summary = state.report.summary || {};
          const numerator = summary.visit_conversion_rate_numerator || 0;
          const denominator = summary.visit_conversion_rate_denominator || 0;
          pieces.push(el("div", { class: "webmeta" },
            el("span", { text: fmt(summary.conversions || 0, "total") + " conversions" }),
            el("span", { text: fmt(summary.converted_visitors || 0, "total") + " converting visitors" }),
            el("span", { text: fmt(summary.converted_visits || 0, "total") + " converted visits" }),
            el("span", { text: rateText(summary.visit_conversion_rate) + " visit conversion" }),
            el("span", { class: "s", text: numerator + " / " + denominator + " finalized visits" })));
          const special = [];
          if (summary.orphaned_conversions) special.push(summary.orphaned_conversions + " without visit evidence");
          if (summary.cross_boundary_conversions) special.push(summary.cross_boundary_conversions + " in visits that started before the window");
          if (summary.unfinalized_visit_conversions) special.push(summary.unfinalized_visit_conversions + " in still-open visits");
          if (special.length) pieces.push(el("p", { class: "wfoot", text: "Boundary detail: " + special.join("; ") + ". These count as conversion events and converting visitors, not as numerator converted visits." }));
          if (state.report.coverage && (!state.report.coverage.complete || (state.report.coverage.visits && !state.report.coverage.visits.complete))) {
            pieces.push(el("p", { class: "webnote partial", text: "Partial conversion history: raw-event or visit evidence does not cover the whole range. The report is raw-only and does not silently substitute archive rows." }));
          }
          const rows = state.report.rows || [];
          if (!rows.length) pieces.push(el("p", { class: "wempty", text: "No conversion-report rows match this range and filter scope." }));
          else pieces.push(el("div", { class: "wrows" },
            el("div", { class: "wrow h" }, el("span", { text: state.dimension.replace(/_/g, " ") }), el("span", { class: "c", text: "Conversions" }), el("span", { class: "c", text: "Visits" }), el("span", { class: "c", text: "Rate" })),
            rows.map((row) => {
              const value = row.dimensions ? row.dimensions[state.dimension] : null;
              return el("div", { class: "wrow" },
                el("span", { class: "k", text: value === null || value === undefined || value === "Unknown" ? "Unknown" : String(value) }),
                el("span", { class: "c", text: fmt(row.conversions || 0, "total") }),
                el("span", { class: "c", text: fmt(row.converted_visits || 0, "total") + "/" + fmt(row.visits || 0, "total") }),
                el("span", { class: "c m", text: rateText(row.visit_conversion_rate) }));
            })));
        }
      }
      if (formOpen) pieces.push(form);
      else pieces.push(el("p", { class: "wfoot", text: "Goals are bucket-scoped because their events, exact prop filters and visit evidence are bucket-scoped. Public projects and share links do not expose conversion reports." }));
      content.replaceChildren(...pieces);
    }

    draw();
    return { node: section, readGoals };
  })();

  const groupPanel = (group) => {
    const picker = dropdown({ cls: "wdim", label: group.title + " dimension", value: group.dimension,
      groups: [{ items: group.dimensions.map((dimension) => ({ value: dimension.name, text: dimension.label })) }],
      onChange: (dimension) => changeDimension(group.id, dimension) });
    const content = el("div", {});
    const section = el("section", { class: "panel wcat", "aria-label": group.title },
      el("div", { class: "phead" }, el("span", { class: "t", text: group.title }), picker), content);
    const drawGroup = () => {
      const label = (WEB_DIMENSIONS.get(group.dimension) || { label: group.dimension }).label;
      const loading = !group.error && !group.report;
      // While another breakdown loads the card keeps its height, so the page under it does not jump.
      content.style.minHeight = loading && content.offsetHeight ? content.offsetHeight + "px" : "";
      section.setAttribute("aria-busy", String(loading));
      let body;
      if (group.error) body = el("p", { class: "werror", text: group.error.message });
      else if (!group.report) body = el("p", { class: "wempty", text: "Loading…" });
      else {
        const allRows = group.report.rows || [];
        const rows = allRows.slice(0, WEB_TABLE_SHOWN);
        const total = group.report.summary ? group.report.summary.pageviews || 0 : 0;
        if (!rows.length) body = el("p", { class: "wempty", text: entries.length ? "No values match these filters." : "No values in this range." });
        else {
          body = el("div", { class: "wrows" },
            el("div", { class: "wrow h" }, el("span", { text: label }), el("span", { class: "c", text: "Views" }), el("span", { class: "c", text: "Visitors" }), el("span", { class: "c", text: "Share" })),
            rows.map((reportRow) => {
              const rawValue = reportRow.dimensions ? reportRow.dimensions[group.dimension] : null;
              const value = rawValue === null || rawValue === undefined ? "Unknown" : String(rawValue);
              const selected = filters[group.dimension] === value;
              const share = total ? (reportRow.pageviews || 0) / total : 0;
              const fill = el("i", {});
              fill.style.width = (Math.min(1, share) * 100).toFixed(1) + "%";
              return el("button", { type: "button", class: "wrow", "aria-pressed": String(selected),
                title: (selected ? "Remove filter " : "Filter to ") + group.dimension + " = " + value,
                onclick: () => toggleFilter(group.dimension, value) },
                el("span", { class: "k" }, el("span", { class: value === "Unknown" ? "muted" : "", text: value }), el("span", { class: "track" }, fill)),
                el("span", { class: "c", text: fmt(reportRow.pageviews, "total") }),
                el("span", { class: "c", text: fmt(reportRow.visitors, "total") }),
                el("span", { class: "c m", text: Math.round(share * 100) + "%" }));
            }));
        }
      }
      let foot = null;
      if (group.report && group.report.rows && group.report.rows.length) {
        const paging = group.report.paging || {};
        const shown = Math.min(group.report.rows.length, WEB_TABLE_SHOWN);
        const pieces = [];
        if ((paging.totalRows || 0) > shown) pieces.push("Top " + shown + " shown of " + paging.totalRows + " values");
        if (group.report.rows.length > shown) pieces.push("CSV includes the first " + group.report.rows.length);
        if (group.report.truncated && group.report.truncated.rows) pieces.push("more rows are available through the API cursor");
        if (pieces.length) foot = el("p", { class: "wfoot", text: pieces.join("; ") + "." });
      }
      content.replaceChildren(...[body, foot].filter(Boolean));
    };
    return { node: section, draw: drawGroup, picker };
  };

  const panels = groups.map(groupPanel);
  const drawError = () => {
    const restricted = state.reportError instanceof Unauthorized || state.reportError.status === 401 || state.reportError.status === 403;
    box.replaceChildren(head,
      el("section", { class: "panel", "aria-label": restricted ? "Restricted web analytics" : "Web analytics error" },
        el("p", { class: restricted ? "wempty" : "werror", text: restricted
          ? "Restricted: this access level cannot read the web analytics report for the selected scope. Public projects and share links do not expose it; read-only keys use retained raw events only."
          : state.reportError.message })));
  };

  const startActiveTimer = () => {
    if (!alive() || webActiveTimer || state.reportError) return;
    const activeTimer = setInterval(() => {
      if (!alive()) {
        clearInterval(activeTimer);
        if (webActiveTimer === activeTimer) webActiveTimer = 0;
        return;
      }
      if (!document.hidden) readActive(false);
    }, ACTIVE_POLL_MS);
    webActiveTimer = activeTimer;
  };
  const finishJob = () => {
    state.done++;
    if (!alive()) return;
    drawHead();
    if (state.done >= state.total) startActiveTimer();
  };
  /** Page views and visitors with the visit metrics, or without them where reading the visits too would pass the report's cost limit. */
  const readTotals = async (reportFrom, reportTo) => {
    const read = (metrics) => api(reportPath(null, reportFrom, reportTo, metrics), undefined, undefined, { signal: controller.signal });
    try {
      return await read("pageviews,visitors,visits,views_per_visit,visit_duration,bounce_rate");
    } catch (x) {
      if (x.code !== "report_cost_exceeded") throw x;
      return read("pageviews,visitors");
    }
  };
  const totalsJob = (reportFrom, reportTo, assign, redraw) => async () => {
    try {
      const report = await readTotals(reportFrom, reportTo);
      if (!alive()) return;
      assign(report, null);
      redraw();
    } catch (x) {
      if (!alive()) return;
      if (x instanceof Unauthorized) fail(x);
      assign(null, x);
      redraw();
    } finally {
      finishJob();
    }
  };
  /** Reads one card's breakdown. A newer pick aborts this read, and a late answer to it is dropped. */
  const readGroup = async (i) => {
    const group = groups[i];
    if (group.request) group.request.abort();
    const request = group.request = new AbortController();
    const current = () => alive() && group.request === request;
    try {
      const report = await api(reportPath(group.dimension, from, to), undefined, undefined, { signal: request.signal });
      if (!current()) return;
      group.report = report;
    } catch (x) {
      if (!current()) return;
      if (x instanceof Unauthorized) fail(x);
      group.error = x;
    }
    panels[i].draw();
    drawHead();
  };
  let activeBusy = false;
  const readActive = async (countsTowardLoad) => {
    if (activeBusy) return;
    activeBusy = true;
    try {
      const parts = [];
      for (const bucket of buckets) {
        if (controller.signal.aborted) return;
        parts.push(await api("/v1/buckets/" + encodeURIComponent(bucket) + "/active?window=5m", undefined, undefined, { signal: controller.signal }));
      }
      if (!alive()) return;
      state.active = mergeActive(parts);
      state.activeError = null;
      drawActive();
    } catch (x) {
      if (!alive()) return;
      if (x instanceof Unauthorized) fail(x);
      state.active = null;
      state.activeError = x;
      drawActive();
    } finally {
      activeBusy = false;
      if (countsTowardLoad) finishJob();
    }
  };
  const jobs = [
    () => readActive(true),
    totalsJob(from, to, (report, error) => { state.report = report; state.reportError = error; },
      () => { if (state.reportError) drawError(); else { drawTotals(); drawChart(); } }),
    totalsJob(previousFrom, previousTo, (report, error) => { state.previous = report; state.previousError = error; }, drawTotals),
    // A card whose breakdown was changed before its turn has already been asked for.
    ...groups.map((group, i) => async () => { if (!group.request) await readGroup(i); finishJob(); }),
  ];
  state.total = jobs.length;
  webShowDims = (wanted) => {
    if (state.reportError) return false;
    const next = normalizeWebDims(wanted);
    v.wd = next;
    groups.forEach((group, i) => {
      if (group.dimension === next[group.id]) return;
      group.dimension = dims[group.id] = next[group.id];
      group.report = null;
      group.error = null;
      panels[i].picker.setValue(group.dimension);
      panels[i].draw();
      readGroup(i);
    });
    drawHead();
    return true;
  };
  // Two independent columns, so a short card is followed by the next one instead of a gap, and the
  // last card of each column reaches down to a common edge. The document order follows the columns;
  // one narrow column goes back to the order of the groups.
  const groupsBox = el("div", { class: "webgroups" });
  const oneColumn = matchMedia("(max-width:900px)");
  const placeGroups = () => groupsBox.replaceChildren(...(oneColumn.matches ? panels.map((panel) => panel.node)
    : [0, 1].map((column) => el("div", { class: "webcol" }, panels.filter((panel, i) => i % 2 === column).map((panel) => panel.node)))));
  oneColumn.addEventListener("change", placeGroups, { signal: controller.signal });
  placeGroups();
  drawHead();
  drawActive();
  drawTotals();
  drawChart();
  for (const panel of panels) panel.draw();
  box.replaceChildren(
    head,
    install.node,
    el("section", { class: "panel kpis webkpis", "aria-label": "Web analytics summary" }, activeTile.node, visitorsTile.node, pageviewsTile.node, sessionTiles.map(({ tile }) => tile.node)),
    chartPanel,
    ...(buckets.length ? [conversionSection.node] : []),
    groupsBox);
  runLimited(jobs, 3, (job) => job());
  if (buckets.length) conversionSection.readGoals();
  return box;
}

/* ---------------- Live Inspector ---------------- */

const INSPECTOR_ROWS = 100;
/** UTC, with the date visible: inspector rows explain late data as much as current data. */
function utcFull(t) {
  if (t === null || t === undefined || !Number.isFinite(t)) return "—";
  return new Date(t).toISOString().replace("T", " ").replace(".000Z", "Z");
}
function timeValue(v) { return typeof v === "number" ? v : Date.parse(v); }
/** Exact numbers matter when reconciling a submission with a contribution; do not round them like chart tiles. */
function exactNum(v) { return v === null || v === undefined ? "—" : String(v); }

/**
 * The manager-only inspector. Initial rows come from the same recent raw events the REST API
 * reads; after that the manager sockets carry detailed rows with each live push. Rows are kept in
 * this page only, capped, and deduplicated by raw id so reconnecting does not repeat them.
 */
function liveInspector(buckets, seq) {
  const rows = [];
  const keys = new Set();
  const pending = [];
  let rowSeq = 0;
  let paused = false;
  let refreshing = false;
  let droppedEvents = 0;
  let droppedRejections = 0;

  const nameInput = el("input", { type: "search", placeholder: "Filter event name", "aria-label": "Filter by event name", autocomplete: "off", spellcheck: "false" });
  const statusInput = el("select", { "aria-label": "Filter by status" },
    el("option", { value: "all", text: "All statuses" }),
    el("option", { value: "ok", text: "Succeeded" }),
    el("option", { value: "fail", text: "Failed" }),
    el("option", { value: "none", text: "No status" }),
    el("option", { value: "rejected", text: "Rejected" }));
  const pauseBtn = el("button", { class: "btn small", type: "button", text: "Pause", "aria-pressed": "false" });
  const note = el("div", { class: "insp-note", text: "Loading inspection rows…" });
  const dropped = el("div", { class: "insp-note", hidden: true });
  const aboutText = el("p");
  const about = el("details", { class: "insp-about", hidden: true }, el("summary", { text: "Newest " + INSPECTOR_ROWS + " rows · about these rows" }), aboutText);
  const list = el("div", { class: "insp-list" });

  const keyOf = (r) => {
    if (r.kind === "rejected") return "rj:" + r.bucket + ":" + r.id + ":" + r.receivedAt;
    if (r.id !== null) return "ac:" + r.bucket + ":" + r.id;
    // A live-only row has no raw id (raw retention is off, or this late event is outside it).
    // There is no stored copy to deduplicate it against, so keep every one, even identical twins.
    return "ac:" + r.bucket + ":live:" + rowSeq++;
  };
  const acceptedRow = (bucket, e) => {
    const type = e.type === "gauge" || e.type === "counter" || e.type === "timing" ? e.type : null;
    const c = e.contribution || {};
    return {
      kind: "accepted",
      bucket,
      id: typeof e.id === "number" ? e.id : null,
      eventAt: timeValue(e.eventAt),
      receivedAt: timeValue(e.receivedAt),
      name: String(e.name || ""),
      type,
      status: e.status || (e.payload && e.payload.ok === true ? "ok" : e.payload && e.payload.ok === false ? "fail" : "none"),
      value: typeof e.value === "number" ? e.value : null,
      contribution: Object.assign({}, c, { slot: timeValue(c.slot) }),
      payload: e.payload || {},
    };
  };
  const rejectionRow = (bucket, r) => ({
    kind: "rejected",
    bucket,
    id: String(r.id || ""),
    batch: String(r.batch || ""),
    index: typeof r.index === "number" ? r.index : -1,
    code: String(r.code || "invalid_event"),
    receivedAt: timeValue(r.receivedAt),
    eventAt: 0,
  });

  const shown = () => {
    const term = nameInput.value.trim();
    const status = statusInput.value;
    return rows.filter((r) => {
      if (term && (r.kind !== "accepted" || !r.name.includes(term))) return false;
      if (status === "all") return true;
      if (status === "rejected") return r.kind === "rejected";
      return r.kind === "accepted" && r.status === status;
    });
  };
  const contributionText = (r) => {
    const c = r.contribution || {};
    const gauge = r.type === "gauge";
    const total = typeof c.total === "number" ? c.total : 1;
    const parts = [total === 1 ? (gauge ? "+1 report" : "+1 event") : (total < 0 ? "" : "+") + exactNum(total) + " total"];
    if (c.ok) parts.push("+1 ok");
    if (c.fail) parts.push("+1 failure");
    if (c.valueCount) parts.push((c.valueSum < 0 ? "" : "+") + exactNum(c.valueSum) + " value sum");
    if (gauge) parts.push("reading " + exactNum(c.gaugeReading) + " (latest wins)");
    if (c.timing) parts.push("timing bin ≥ " + exactNum(c.timing.edge) + " ms");
    return parts.join(" · ");
  };
  const payloadText = (r) => {
    // fromEntries keeps even a valid property literally named "__proto__" as data.
    const clean = Object.fromEntries(Object.entries(r.payload || {}).filter(([, v]) => v !== null && v !== undefined));
    return Object.keys(clean).length ? JSON.stringify(clean, null, 2) : null;
  };
  /** One line per row, with only what is unusual tagged; everything else is in the part that opens. */
  const rowEl = (r) => {
    const fact = (label, value) => value === null ? null : [el("dt", { text: label }), el("dd", {}, value)];
    const where = buckets.length > 1 ? el("span", { class: "xr", title: r.bucket, text: r.bucket }) : null;
    const time = el("span", { class: "xt", text: hms(r.receivedAt) });
    if (r.kind === "rejected") {
      const duplicate = r.code === "deduplicated";
      return el("details", { class: "ix" },
        el("summary", {}, time,
          el("span", { class: "xn", title: r.code, text: duplicate ? "duplicate input" : r.code }),
          el("span", { class: "xtag" + (duplicate ? "" : " bad"), text: duplicate ? "deduplicated" : "rejected" }),
          where),
        el("dl", {},
          fact("received", utcFull(r.receivedAt)),
          fact("batch", r.batch + " · " + (r.index < 0 ? "whole batch" : "index " + r.index)),
          fact("code", r.code),
          fact("added", duplicate ? "nothing: an identical keyed event was already stored" : "nothing: not stored, and the input itself is not kept")));
    }
    const late = r.receivedAt - r.eventAt > 300000;
    const payload = payloadText(r);
    return el("details", { class: "ix" },
      el("summary", {}, time,
        el("span", { class: "xn", title: r.name, text: r.name }),
        r.status === "fail" ? el("span", { class: "xtag bad", text: "failed" }) : null,
        late ? el("span", { class: "xtag late", title: "The event time is more than five minutes before its receipt time", text: "late" }) : null,
        where,
        r.value === null ? null : el("span", { class: "xv", title: exactNum(r.value), text: exactNum(r.value) })),
      el("dl", {},
        fact("event", utcFull(r.eventAt)),
        fact("received", utcFull(r.receivedAt)),
        fact("type", r.type || "unknown (stored before event types were kept)"),
        fact("status", r.status === "ok" ? "succeeded" : r.status === "fail" ? "failed" : "no status"),
        fact("value", r.value === null ? null : exactNum(r.value)),
        fact("added", contributionText(r)),
        fact("slot", utcFull((r.contribution || {}).slot)),
        fact("payload", payload === null ? null : el("pre", { text: payload }))));
  };
  const drawDropped = () => {
    dropped.hidden = !droppedEvents && !droppedRejections;
    dropped.textContent = dropped.hidden ? "" : "Live detail cap reached: " + droppedEvents + " accepted and " + droppedRejections + " rejected rows were omitted. Some rows may be unavailable.";
  };
  /**
   * Rows keep their elements between draws, so an open row stays open and keeps the focus. When the
   * reader has scrolled down or opened a row, new rows at the top do not move what they are reading.
   */
  const syncList = (wanted) => {
    const keep = new Set(wanted);
    const old = [...list.children];
    const top = list.scrollTop || 0;
    const anchor = top > 0 || old.some((n) => n.open)
      ? old.find((n) => keep.has(n) && n.offsetTop - list.offsetTop + n.offsetHeight > top)
      : null;
    const from = anchor ? anchor.offsetTop : 0;
    for (const n of old) if (!keep.has(n)) n.remove();
    wanted.forEach((n, i) => { if (list.children[i] !== n) list.insertBefore(n, list.children[i] || null); });
    if (anchor) list.scrollTop = top + anchor.offsetTop - from;
  };
  const draw = () => {
    const matching = shown();
    syncList(matching.length
      ? matching.map((r) => r.node || (r.node = rowEl(r)))
      : [el("p", { class: "empty", style: "padding:12px 18px", text: rows.length ? "No rows match these filters." : "No inspection rows yet." })]);
    drawDropped();
  };
  const addRows = (incoming) => {
    let added = 0;
    for (const r of incoming) {
      const key = keyOf(r);
      if (keys.has(key)) continue;
      keys.add(key);
      r.key = key;
      rows.push(r);
      added++;
    }
    if (!added) return 0;
    rows.sort((a, b) => b.receivedAt - a.receivedAt || (b.eventAt || 0) - (a.eventAt || 0) || ((typeof b.id === "number" ? b.id : 0) - (typeof a.id === "number" ? a.id : 0)) || String(b.id).localeCompare(String(a.id)));
    while (rows.length > INSPECTOR_ROWS) keys.delete(rows.pop().key);
    draw();
    return added;
  };
  const drawMeta = (parts) => {
    note.hidden = parts.length > 0;
    if (!parts.length) {
      note.textContent = "Inspector unavailable: no bucket answered. It retries with the next refresh.";
      return;
    }
    const hs = parts.map((p) => p.history || {});
    const noRaw = hs.some((h) => h.rawAvailable === false);
    const bounded = hs.filter((h) => typeof h.rawRetentionDays === "number" && h.rawRetentionDays > 0);
    const unbounded = hs.some((h) => h.rawUnbounded === true);
    const dayCounts = [...new Set(bounded.map((h) => h.rawRetentionDays))].sort((a, b) => a - b);
    const raw = noRaw
      ? "Some buckets do not keep raw events; their accepted rows appear only while live."
      : unbounded
        ? "Accepted history comes from raw events kept without a time limit."
        : dayCounts.length > 1
          ? "Accepted history comes from raw events, kept " + dayCounts[0] + " to " + dayCounts[dayCounts.length - 1] + " days depending on the bucket."
          : dayCounts.length
            ? "Accepted history comes from raw events, kept about " + dayCounts[0] + " days."
            : "Accepted history comes from raw events.";
    const since = Math.min(...hs.map((h) => timeValue(h.diagnosticsSince)).filter(Number.isFinite));
    const ttl = Math.round(((hs[0] && hs[0].diagnosticsTtlMs) || 900000) / 60000);
    const cap = (hs[0] && hs[0].diagnosticsMaxEntries) || 100;
    about.hidden = false;
    aboutText.textContent = raw + " Rejection diagnostics are in memory only, up to " + cap + " entries for at most " + ttl + " minutes" + (Number.isFinite(since) ? ", available since " + utcFull(since) : "") + "; older, evicted or pre-restart diagnostics are unavailable. “Added” is what each row contributed, not the current aggregate.";
  };
  const holdRows = (incoming) => {
    pending.push(...incoming);
    while (pending.length > INSPECTOR_ROWS) { if (pending.shift().kind === "rejected") droppedRejections++; else droppedEvents++; }
  };
  let refreshAgain = false;
  const refresh = async () => {
    if (paused) return;
    if (refreshing) { refreshAgain = true; return; }
    refreshing = true;
    try {
      do {
        refreshAgain = false;
        try {
          const q = new URLSearchParams({ limit: String(INSPECTOR_ROWS) });
          const parts = (await Promise.all(buckets.map((b) =>
            api("/v1/buckets/" + encodeURIComponent(b) + "/inspect?" + q).then((r) => Object.assign({ bucket: b }, r), soft)))).filter(Boolean);
          if (seq !== loadSeq) break;
          const incoming = [];
          for (const p of parts) {
            for (const e of p.events || []) incoming.push(acceptedRow(p.bucket, e));
            for (const r of p.rejections || []) incoming.push(rejectionRow(p.bucket, r));
          }
          // A refresh already in flight when Pause was pressed must not move the rows either.
          if (paused) holdRows(incoming); else addRows(incoming);
          drawMeta(parts);
          draw();
        } catch (x) {
          fail(x);
        }
      } while (refreshAgain && !paused && seq === loadSeq);
    } finally {
      refreshing = false;
    }
  };
  pauseBtn.addEventListener("click", () => {
    paused = !paused;
    pauseBtn.textContent = paused ? "Resume" : "Pause";
    pauseBtn.setAttribute("aria-pressed", String(paused));
    if (!paused) {
      const held = pending.splice(0);
      addRows(held);
      refresh();
    }
    draw();
  });
  nameInput.addEventListener("input", draw);
  statusInput.addEventListener("change", draw);

  const panel = el("section", { class: "panel", "aria-label": "Live Inspector" },
    el("div", { class: "phead" }, el("span", { class: "t", text: "Live Inspector" })),
    el("div", { class: "insp-controls" }, pauseBtn, nameInput, statusInput),
    note,
    dropped,
    list,
    about);

  const saw = (bucket, push) => {
    if (seq !== loadSeq) return;
    droppedEvents += push.droppedEvents || 0;
    droppedRejections += push.droppedRejections || 0;
    const incoming = [];
    for (const e of push.events || []) incoming.push(acceptedRow(bucket, e));
    for (const r of push.rejections || []) incoming.push(rejectionRow(bucket, r));
    if (paused) holdRows(incoming);
    else addRows(incoming);
    draw();
  };

  /**
   * Every redraw of the page takes the panel out and puts it back, which resets its scroll position
   * and drops the focus. Call before; the function it returns restores both after.
   */
  const hold = () => {
    const top = list.scrollTop;
    const focused = document.activeElement && panel.contains(document.activeElement) ? document.activeElement : null;
    const caret = focused === nameInput ? [nameInput.selectionStart, nameInput.selectionEnd] : null;
    return () => {
      list.scrollTop = top;
      if (!focused || !focused.isConnected || document.activeElement === focused) return;
      focused.focus({ preventScroll: true });
      if (caret) nameInput.setSelectionRange(caret[0], caret[1]);
    };
  };

  refresh();
  return { panel, saw, refresh, hold };
}

function change(a, b) { return b ? (a - b) / b : null; }
function signed(v, digits, unit) { return (v > 0 ? "+" : v < 0 ? "−" : "±") + Math.abs(v).toFixed(digits) + unit; }
/** A change against the previous period; past ten times it says the old number instead. */
function pct(a, b, vs) {
  const c = change(a, b);
  if (c === null) return null;
  return Math.abs(c) >= 10 ? "was " + fmt(b, "total") + " " + vs.replace("vs ", "in ") : signed(c * 100, 1, "% ") + vs;
}

const LIMIT_WARN_RATIO = 0.8;
/** Dashboard warnings for buckets approaching their event-name or per-event failure-reason limit. */
function limitWarnings(limits, reasons) {
  const out = [];
  if (limits && limits.eventNames) {
    const { used, limit, bucket } = limits.eventNames;
    if (limit > 0 && used >= limit * LIMIT_WARN_RATIO) {
      const over = used >= limit;
      out.push({
        title: over ? "Event name limit reached" : "Event name limit",
        text: (bucket ? "Bucket " + bucket + " holds " : "This bucket holds ") + used.toLocaleString() + " of " + limit.toLocaleString() + " event names." +
          (over ? " Existing names still work; new names are rejected." : "") + " Move variable parts into props or delete unused event names.",
      });
    }
  }
  if (limits && limits.reasons && reasons && typeof reasons.used === "number") {
    const limit = limits.reasons.limit;
    const used = reasons.used;
    if (limit > 0 && used >= limit * LIMIT_WARN_RATIO) {
      out.push({
        title: used >= limit ? "Failure reason limit reached" : "Failure reason limit",
        text: "Event " + reasons.name + " has " + used.toLocaleString() + " of " + limit.toLocaleString() + " failure reasons. New reasons are counted as other.",
      });
    }
  }
  return out;
}

/**
 * Loads and draws the current view. A quiet load redraws in place; with keepLive it also keeps
 * the open sockets, for a refresh that live events asked for.
 */
async function load(main, quiet, keepLive, preserveForms) {
  clearInterval(activeTimer);
  clearInterval(clockTimer);
  const seq = ++loadSeq;
  if (!preserveForms) overviewSections = null;
  const v = view;
  const meta = side.projects.find((p) => p.name === v.name) || null;
  const known = new Set(side.buckets.map((b) => b.name));
  const buckets = shownBuckets(v).filter((b) => known.has(b));
  // One bucket on screen reads it directly, with everything a bucket offers; several read the
  // project, narrowed to the picked buckets when not all of them are.
  const single = buckets.length === 1 && !PUB;
  const root = single ? "/v1/buckets/" + encodeURIComponent(buckets[0]) : "/v1/projects/" + encodeURIComponent(v.name);
  const sectionKey = JSON.stringify([v.kind, v.name, v.sel, v.event || "", prefs.range, root, buckets]);
  narrow = !single && v.sel.length ? { root, buckets: v.sel.join(",") } : null;
  if (!quiet) { stopLive(); nums = new Map(); main.replaceChildren(el("div", { class: "panel" }, el("p", { class: "empty", text: "Loading…" }))); }
  const interval = RANGES[prefs.range];
  const span = RANGE_DAYS[prefs.range] * 864e5;
  const now = Date.now();
  // The whole page in one request: see GET …/overview. Submission counts keep the all-events
  // numbers unweighted when explicit counter increments are mixed in.
  const q = new URLSearchParams({ range: prefs.range, interval, tz: tz(), include: "submissionCount" });
  if (v.event) q.set("name", v.event);
  // Stats compare in the dashboard's own time zone, so "yesterday" means the viewer's yesterday.
  // Public and share pages read nothing outside their range, and their baselines would.
  const cmp = PUB ? "off" : normalizeStatsCompare(read(statsCompareStorageKey(v.name)));
  if (cmp !== "off") {
    q.set("compare", cmp);
    q.set("timeZone", Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  }
  // Session metrics ride beside the overview when the bounded web report can answer this same view.
  // Cost-limited or otherwise unavailable reports simply leave those tiles out.
  const visitQuery = new URLSearchParams({ range: prefs.range, interval, tz: tz(), metrics: "visits,views_per_visit,visit_duration,bounce_rate" });
  if (narrow) visitQuery.set("buckets", narrow.buckets);
  const visitReportPromise = PUB ? Promise.resolve(null) : api(root + "/web/report?" + visitQuery).catch(() => null);
  let o;
  try {
    o = await api(root + "/overview?" + q);
  } catch (x) {
    if (seq !== loadSeq) return;
    if (!fail(x)) main.replaceChildren(el("div", { class: "panel" }, el("p", { class: "err empty", text: x.message })));
    return;
  }
  const visitReport = await visitReportPromise;
  const { series, prev, perEvent, reasons, marks, stats } = o;
  const limits = o.limits || null;
  const names = { names: o.names };
  const recent = o.recent || [];
  // Rolling active visitors: global to the view, independent of the chart range, refreshed while visible.
  let activeData = o.active || null;
  let activePages = null;
  let activeOpen = false;
  let activeSeq = 0;
  let statsUi = null;
  const refreshActive = async () => {
    if (PUB || document.hidden || !buckets.length) return;
    const my = ++activeSeq;
    try {
      const parts = await Promise.all(buckets.map((b) => api("/v1/buckets/" + encodeURIComponent(b) + "/active?window=5m")));
      if (my !== activeSeq || seq !== loadSeq) return;
      activeData = mergeActive(parts);
      activePages = mergeActivePages(parts);
      if (statsUi) statsUi.draw();
    } catch (x) {
      if (seq === loadSeq) fail(x);
    }
  };
  const activeControl = {
    get data() { return showsActive(d.names, o.pv, activeData) ? activeData : null; },
    get pages() { return activePages; },
    get open() { return activeOpen; },
    toggle() {
      if (PUB || !activeControl.data) return;
      activeOpen = !activeOpen;
      if (activeOpen && !activePages) refreshActive();
      if (statsUi) statsUi.draw();
    },
  };
  // A range of a day or less comes with its own visitors, counted from its raw events, since the
  // daily counts would cover the whole UTC day instead.
  const exact = o.uvRange || null;
  const uvError = o.uvRangeError || null;
  const dailyNames = new Map(o.uvNames.map((n) => [n.name, n.uniques]));
  const uvNames = exact ? new Map([...o.names.map((n) => [n.name, 0]), ...exact.names.map((n) => [n.name, n.uniques])]) : uvError ? new Map() : dailyNames;
  // Unique visitors are counted per UTC day: the last uvDays whole UTC days, today included.
  const uvDays = Math.max(1, Math.round(RANGE_DAYS[prefs.range]));
  if (seq !== loadSeq) return;
  const d = { series, prev, names: names.names, perEvent, reasons, marks, recent, updated: Date.now() };
  const uvColumn = [...dailyNames.values(), ...(exact ? exact.names.map((n) => n.uniques) : [])].some((n) => n);
  // Older ranges may come back coarser than asked when finer counts are no longer kept.
  const step = STEP_MS[series.interval] || STEP_MS[interval];
  const gauge = series.type === "gauge";
  const timing = series.type === "timing";
  // Showing one event fetches again, but keeps the page on screen until the new numbers are in.
  const focus = (name) => { v.event = name === v.event ? "" : name; load(main, true, true); };
  // A row of the events table opens its breakdown right under it; nothing else is redrawn.
  const canDrill = (n) => !PUB && n.type !== "gauge";

  // Before the breakdown below is built, so its pin button opens this bucket's form.
  // Gauges show their latest reading as cards next to the stats; a click charts the gauge.
  const gaugeCards = () => {
    const sparkOf = new Map(d.perEvent.map((e) => [e.name, e.series]));
    return d.names.filter((n) => n.type === "gauge").map((n) => Object.assign({}, n, { points: sparkOf.get(n.name)?.points || null, charted: v.event === n.name }));
  };
  // The built-in $pv event: page views and their unique visitors, side by side in one card.
  const pvCard = () => {
    const n = d.names.find((x) => x.name === "$pv" && x.type !== "gauge");
    if (!n) return null;
    const s = d.perEvent.find((e) => e.name === "$pv");
    // Two lines per UTC day, page views and visitors, over the range's days or at least a week.
    const days = o.pv && o.pv.type !== "gauge" ? o.pv.points.slice(PUB ? 0 : -Math.max(uvDays, 7)) : null;
    return {
      pv: n.total,
      uv: uvNames.has("$pv") ? uvNames.get("$pv") : null,
      uvError: uvError ? uvError.message : null,
      daily: !exact,
      points: s ? s.series.points : null,
      days,
      charted: v.event === "$pv",
      visits: visitReport && visitReport.coverage && visitReport.coverage.visits && visitReport.coverage.visits.complete ? visitReport.summary : null,
    };
  };
  const readOnly = PUB || !stats;
  const statsArgs = {
    root,
    data: stats || { stats: [] },
    eventNames: () => d.names.map((n) => n.name),
    current: () => seq === loadSeq,
    multi: single ? null : buckets,
    readOnly,
    gauges: gaugeCards,
    chart: focus,
    pageViews: pvCard,
    active: activeControl,
  };
  const previousSections = preserveForms && overviewSections && overviewSections.key === sectionKey ? overviewSections : null;
  const withStats = !readOnly || (stats && stats.stats.length) || gaugeCards().length || pvCard() || !!activeControl.data;
  if (withStats && previousSections && previousSections.statsUi) {
    statsUi = previousSections.statsUi;
    statsUi.rebind(statsArgs);
  } else {
    statsUi = withStats
      ? statsSection(statsArgs.root, statsArgs.data, statsArgs.eventNames, statsArgs.current, statsArgs.multi, statsArgs.readOnly, statsArgs.gauges, statsArgs.chart, statsArgs.pageViews, statsArgs.active)
      : null;
  }
  pinStat = statsUi && !readOnly ? statsUi.pin : null;
  // Manager-only: public pages and share links keep the small Recent panel instead.
  const inspectorUi = !PUB && Array.isArray(o.recent) && buckets.length ? liveInspector(buckets, seq) : null;
  const chartArgs = { root, eventNames: () => d.names.map((n) => n.name), current: () => seq === loadSeq, initiallyReadOnly: readOnly, marks: d.marks };
  let chartsUi = null;
  if (single && !PUB && previousSections && previousSections.chartsUi) {
    chartsUi = previousSections.chartsUi;
    chartsUi.rebind(chartArgs);
    chartsUi.refresh(true);
  } else {
    chartsUi = single && !PUB ? chartsSection(chartArgs.root, chartArgs.eventNames, chartArgs.current, chartArgs.initiallyReadOnly, chartArgs.marks) : null;
  }
  overviewSections = { key: sectionKey, statsUi, chartsUi };
  const rowEls = new Map();
  const chartBtn = (name) => el("button", { type: "button", class: "linkbtn", text: v.event === name ? "show all events" : "show only this event", onclick: () => focus(name) });
  const openPanel = (name) => {
    const slot = el("span", { class: "dchart" }, chartBtn(name));
    openDrill = { root, range: prefs.range, name, slot, el: drillPanel(root, name, slot) };
  };
  if (openDrill) {
    const row = d.names.find((n) => n.name === openDrill.name);
    if (!row || !canDrill(row) || openDrill.root !== root) openDrill = null;
    // Another range: the same breakdown again, for the new range.
    else if (openDrill.range !== prefs.range) openPanel(openDrill.name);
    else openDrill.slot.replaceChildren(chartBtn(openDrill.name));
  }
  const placeDrill = () => {
    for (const [name, r] of rowEls) {
      if (!r.hasAttribute("aria-expanded")) continue;
      const open = !!openDrill && openDrill.name === name;
      r.setAttribute("aria-expanded", String(open));
      r.title = open ? "Hide the breakdown" : "Break " + name + " down by property";
    }
    const r = openDrill && rowEls.get(openDrill.name);
    if (r) r.after(openDrill.el);
  };
  const toggleDrill = (name) => {
    const was = openDrill && openDrill.name;
    if (openDrill) openDrill.el.remove();
    openDrill = null;
    if (was !== name) openPanel(name);
    placeDrill();
  };

  const monitorPicker = (value, choices) => {
    const select = el("select");
    const custom = el("input", { type: "text", placeholder: "5m, 90s or 300000", hidden: true });
    const preset = choices.some(([v]) => String(v) === String(value));
    for (const [v, text] of choices) select.append(el("option", { value: String(v), text }));
    select.append(el("option", { value: "custom", text: "Custom…" }));
    select.value = preset ? String(value) : "custom";
    custom.value = preset ? "" : durationText(Number(value));
    custom.hidden = preset;
    select.addEventListener("change", () => {
      custom.hidden = select.value !== "custom";
      if (!custom.hidden) custom.focus();
    });
    return {
      nodes: [select, custom],
      valid: () => select.value !== "custom" || durationValue(custom.value) !== null,
      value: () => select.value === "custom" ? durationValue(custom.value) : select.value === "" ? null : Number(select.value),
    };
  };
  const editMonitor = async (n) => {
    const interval = monitorPicker(n.expectedIntervalMs || "", [["", "Off"], [60_000, "1m"], [300_000, "5m"], [900_000, "15m"], [1_800_000, "30m"], [3_600_000, "1h"], [21_600_000, "6h"], [86_400_000, "1d"]]);
    const grace = monitorPicker(n.graceMs ?? 0, [[0, "none"], [60_000, "1m"], [300_000, "5m"], [900_000, "15m"], [3_600_000, "1h"]]);
    const go = await dialog({
      title: "Freshness monitor · " + n.name,
      message: "Mark the reading stale when no newer sample arrives within the expected interval plus grace. Off clears the monitor; the newest sample time is still kept.",
      body: [el("div", { class: "lbl", text: "Expected interval" }), ...interval.nodes, el("div", { class: "lbl", text: "Grace" }), ...grace.nodes],
      ok: n.expectedIntervalMs ? "Save" : "Start monitoring",
      check: () => {
        if (!interval.valid() || !grace.valid()) return "Use a duration such as 90s, 5m or 1h; bare numbers are milliseconds.";
        const expected = interval.value();
        return expected !== null && expected <= 0 ? "Expected interval must be longer than zero." : null;
      },
    });
    if (!go) return;
    const q = "?name=" + encodeURIComponent(n.name);
    try {
      const expected = interval.value();
      if (expected === null) {
        if (n.expectedIntervalMs) await api(root + "/monitoring" + q, "DELETE");
        Object.assign(n, { expectedIntervalMs: null, graceMs: null, staleAt: null, state: "unmonitored" });
      } else {
        const monitor = await api(root + "/monitoring" + q, "PUT", { type: n.type === "timing" ? undefined : n.type, expectedIntervalMs: expected, graceMs: grace.value() });
        Object.assign(n, monitor);
      }
      // A quiet reload while the dialog was open leaves this view behind: read the change back.
      if (seq === loadSeq) render(true); else load(main, true, true);
    } catch (x) {
      if (!fail(x)) notice(x.message);
    }
  };
  // Deletes one exact event name in one of the buckets on screen. Several buckets can hold the
  // same name, so the confirmation makes the person pick (or shows) the exact bucket it acts on.
  const removeEventData = async (name) => {
    if (!buckets.length) return;
    const select = buckets.length > 1
      ? el("select", { "aria-label": "Bucket" }, buckets.map((b) => el("option", { value: b, text: b })))
      : null;
    const go = await dialog({
      title: "Delete event data?",
      message: "This removes one exact event name's readings, aggregates, cached gauge value and type in one bucket, and hides its archived readings up to the deletion. Other events and buckets, and usage already counted, are not changed.",
      body: [
        el("div", { class: "lbl", text: "Project" }),
        el("p", { class: "mono", text: v.name }),
        el("div", { class: "lbl", text: "Bucket" }),
        select || el("p", { class: "mono", text: buckets[0] }),
        el("div", { class: "lbl", text: "Event" }),
        el("p", { class: "mono", text: name }),
        el("p", { class: "note", text: "Copies already inside immutable archive objects are not rewritten or erased. Archive reads hide this event up to the deletion; data ingested under the same name afterwards starts fresh." }),
      ],
      ok: "Delete event data",
      danger: true,
    });
    if (!go) return;
    const bucket = select ? select.value : buckets[0];
    try {
      await api("/v1/buckets/" + encodeURIComponent(bucket) + "/events?name=" + encodeURIComponent(name), "DELETE");
      if (openDrill && openDrill.name === name) { openDrill.el.remove(); openDrill = null; }
      if (v.event === name) v.event = "";
      load(main, true, true);
    } catch (x) { if (!fail(x)) notice(x.message); }
  };

  const updated = el("span", { class: "metatext" });
  const setUpdated = () => { updated.textContent = RANGE_NAMES[prefs.range] + " · " + series.interval + " points · updated " + hms(d.updated); };
  setUpdated();
  const top = el("div", { class: "meta" },
    bucketChips(v),
    v.event ? el("button", { type: "button", class: "chip", "aria-pressed": "true", title: "Show all events", onclick: () => focus(v.event) }, el("span", { text: "event: " + v.event }), el("span", { class: "x", "aria-hidden": "true", text: "×" })) : null,
    v.event && !PUB ? el("button", { type: "button", class: "chip danger", title: "Delete the readings of " + v.event + " in one bucket", onclick: () => removeEventData(v.event), text: "delete data" }) : null,
    el("div", { class: "share" }, meta && !PUB ? shareControl(meta) : null, updated));
  const head = [top];
  if (series.interval !== interval) {
    head.push(el("p", { class: "note", text: "Shown in " + series.interval + " points: finer counts for this range are no longer kept." }));
  }
  if (uvError) {
    head.push(el("div", { class: "warn", role: "note" }, el("i", {}), el("div", {}, el("b", { text: "Range visitors unavailable" }), el("span", { text: uvError.message }))));
  }
  if (!PUB) {
    for (const w of limitWarnings(limits, d.reasons)) {
      head.push(el("div", { class: "warn", role: "note" }, el("i", {}), el("div", {}, el("b", { text: w.title }), el("span", { text: w.text }))));
    }
  }

  /* Panels that keep their own state across live redraws. */
  const reasonLabel = (r) => r.key === null ? "(no reason)" : r.other ? "other (grouped)" : String(r.key);
  const reasonsPanel = el("section", { class: "panel", "aria-label": "Failure reasons" },
    el("div", { class: "phead" }, el("span", { class: "t", text: "Failure reasons" }), el("span", { class: "s", text: d.reasons ? d.reasons.name : "by=reason" })),
    d.reasons && d.reasons.rows.length ? d.reasons.rows.map((r) => {
      const share = d.reasons.fail ? r.total / d.reasons.fail : 0;
      const bar = el("i", {});
      bar.style.width = (Math.min(1, share) * 100).toFixed(1) + "%";
      return el("div", { class: "rrow" },
        el("span", { class: "k" }, el("span", { text: reasonLabel(r), title: r.other ? "All failure reasons past the limit" : null }), el("span", { class: "track" }, bar)),
        el("span", { class: "c", text: fmt(r.total, "total") }),
        el("span", { class: "c m", text: Math.round(share * 100) + "%" }));
    }) : el("p", { class: "empty", text: d.series.summary.fail ? "These failures came without a reason." : v.event ? "No failures for " + v.event + " in this range." : "No failures in this range." }));

  const recentBox = el("div", { class: "recent" });
  const drawRecent = () => {
    recentBox.replaceChildren(...(d.recent.length ? d.recent.map((e) => {
      const props = e.props ? Object.entries(e.props).map(([k, val]) => k + "=" + val).join(" ") : "";
      const o = e.ok === false ? "fail" + (e.reason ? " · " + e.reason : "") : e.ok === true ? "ok" : e.value !== null ? "= " + fmt(e.value, "valueAvg") : "";
      return el("div", { class: "rc" },
        el("span", { class: "t", text: hms(Date.parse(e.ts)) }),
        el("span", { class: "w" }, el("span", { text: e.name }), el("span", { text: [single ? null : e.bucket, props || null].filter(Boolean).join(" · ") || " " })),
        el("span", { class: "o" + (e.ok === false ? " bad" : e.ok === true ? " ok" : ""), text: o }));
    }) : [el("p", { class: "empty", style: "padding:12px 18px", text: "No raw events kept for this view." })]));
  };
  drawRecent();
  const recentPanel = el("section", { class: "panel", "aria-label": "Recent events" },
    el("div", { class: "phead" }, el("span", { class: "t", text: "Recent" })), recentBox);
  let recentTimer = 0;
  const refreshRecent = () => {
    // Managers see the inspector instead of this panel; fetching rows for it would be wasted work.
    if (inspectorUi) return;
    if (recentTimer) return;
    recentTimer = setTimeout(async () => {
      recentTimer = 0;
      if (holdWhileHidden()) return;
      try { const r = await fetchRecent(buckets, v.event); if (seq === loadSeq) { d.recent = r; drawRecent(); } } catch (x) { fail(x); }
    }, RECENT_MS);
  };

  const marksPanel = marksSection(v, root, d.marks, buckets, () => load(main, true, true));

  // force: something the viewer did, which shows at once even with the mouse over the events list.
  const render = (force) => {
    const sum = d.series.summary;
    const p = d.prev ? d.prev.summary : null;
    const vs = "vs previous " + prefs.range;
    const k = (label, value, delta, tone, cls, trend) => {
      const at = delta.endsWith(vs) ? delta.length - vs.length : -1;
      const d = at < 0 ? delta : [delta.slice(0, at), el("span", { class: "vs-l", text: vs }), el("span", { class: "vs-s", text: "vs prev." })];
      return el("div", { class: "kpi" },
        el("span", { class: "l", text: label }),
        el("span", { class: "v" + (cls ? " " + cls : "") }, value),
        el("span", { class: "d" + (tone ? " " + tone : "") }, d),
        // Pinned to the bottom, so the lines line up however long the text above them is.
        trend ? el("div", { class: "kt" }, trend) : null);
    };
    const pts = d.series.points;
    // Nothing to draw when every point is empty or zero.
    const line = (key, color, from, relative) => (from || pts).some((x) => x[key]) ? spark(from || pts, key, color || "var(--green)", relative) : null;
    const allEvents = !v.event;
    const countKey = allEvents ? "submissionCount" : "total";
    const countOf = (x) => (x ? x[countKey] : null);
    const countNode = (key, x) => {
      const n = num(key, countOf(x), "total");
      if (!allEvents) return n;
      if (x.coverage === "partial") {
        return el("span", { title: "Some historical rows do not record event counts; the true count may be higher." }, "≥ ", n);
      }
      if (x.coverage === "unavailable") return el("span", { title: "These historical rows do not record event counts.", text: "—" });
      return n;
    };
    let tiles;
    if (gauge) {
      const dv = p && sum.lastValue !== null && p.lastValue !== null ? sum.lastValue - p.lastValue : null;
      tiles = [
        k("Latest value", num("k:last", sum.lastValue, "lastValue"), dv === null ? " " : (dv >= 0 ? "+" : "−") + fmt(Math.abs(dv), "valueAvg") + " " + vs, "", "", line("lastValue", "var(--gauge)")),
        k("Reports", num("k:total", sum.total, "total"), (p && pct(sum.total, p.total, vs)) || " ", "", "", line("total", "var(--gauge)")),
        k("Average value", num("k:avg", sum.valueAvg, "valueAvg"), p && p.valueAvg !== null ? "was " + fmt(p.valueAvg, "valueAvg") : " ", "", "", line("valueAvg", "var(--gauge)")),
        k("Value sum", num("k:sum", sum.valueSum, "valueSum"), p ? "was " + fmt(p.valueSum, "valueSum") : " ", "", "", line("valueSum", "var(--gauge)")),
      ];
    } else if (timing) {
      const t = sum.timing || { count: sum.total, sum: sum.valueSum, mean: sum.valueAvg, p50: null, p95: null, p99: null, unit: "ms", histogram: "v1", approximate: false, incompatible: false, bins: {} };
      const tp = p && p.timing ? p.timing : null;
      const timingLine = (key) => {
        const rows = pts.map((x) => ({ [key]: x.timing ? x.timing[key] : null }));
        return rows.some((x) => x[key] !== null) ? spark(rows, key, "var(--gauge)") : null;
      };
      const unit = t.unit || "ms";
      const note = t.incompatible ? "incompatible histograms" : t.approximate ? "approx. bin lower edge" : "";
      const dist = (label, key) => k(label, t[key] === null || t[key] === undefined ? "—" : num("k:" + key, t[key], "valueAvg"), note, "", "", timingLine(key));
      tiles = [
        k("Samples", num("k:tcount", t.count, "total"), (tp ? pct(t.count, tp.count, vs) : null) || " ", "", "", timingLine("count")),
        k("Mean (" + unit + ")", t.mean === null ? "—" : num("k:tmean", t.mean, "valueAvg"), tp && tp.mean !== null ? "was " + fmt(tp.mean, "valueAvg") : " ", "", "", timingLine("mean")),
        dist("P50 (" + unit + ")", "p50"),
        dist("P95 (" + unit + ")", "p95"),
        dist("P99 (" + unit + ")", "p99"),
      ];
    } else {
      const countDelta = () => {
        if (!p) return " ";
        const current = countOf(sum);
        const previous = countOf(p);
        if (typeof current !== "number" || !Number.isFinite(current)) return "count unavailable in this range";
        if (typeof previous !== "number" || !Number.isFinite(previous)) return "previous count unavailable";
        const text = pct(current, previous, vs) || "none in previous " + prefs.range;
        return (allEvents && (sum.coverage === "partial" || p.coverage === "partial") ? "partial history; " : "") + text;
      };
      const cf = p ? change(sum.fail, p.fail) : null;
      const rated = sum.ok + sum.fail > 0;
      const dr = rated && p && p.successRate !== null ? (sum.successRate - p.successRate) * 100 : null;
      const top = d.reasons && d.reasons.rows[0];
      tiles = [
        k(allEvents ? "Events" : "Total", countNode("k:total", sum), countDelta(), "", "", line(countKey)),
        k("Success rate", rated ? num("k:rate", sum.successRate, "successRate") : "—", dr === null ? (rated ? " " : "no ok/fail reported") : signed(dr, 2, " pt ") + vs, dr === null || Math.abs(dr) < 0.005 ? "" : dr > 0 ? "good" : "bad", "", rated ? line("successRate", "", null, true) : null),
        k("Failures", num("k:fail", sum.fail, "fail"), cf === null ? (p && sum.fail ? "none in previous " + prefs.range : " ") : pct(sum.fail, p.fail, vs), cf === null || cf === 0 ? "" : cf > 0 ? "bad" : "good", sum.fail ? "bad" : "", sum.fail || (p && p.fail) ? line("fail", "var(--fail)") : null),
        k("Top failure reason", top ? reasonLabel(top) : "—", top ? "× " + fmt(top.total, "total") + " in " + d.reasons.name : sum.fail ? "no reasons sent" : "no failures in range", "", "word"),
      ];
    }
    const livePanel = el("div", { class: "kpi live" },
      el("span", { class: "l" }, el("span", { id: "pulse-state", class: "state" }), el("span", { id: "pulse-rate", class: "mono", style: "color:var(--ink)" })),
      el("div", { id: "pulse", class: "pulse", "aria-hidden": "true" }),
      el("span", { class: "paxis" }, el("span", { text: "−60 s" }), el("span", { text: "now" })));
    const five = tiles.length === 5 ? " five" : "";
    const kpis = POLLS ? el("section", { class: "panel kpis nolive" + five, "aria-label": "Summary" }, tiles)
      : el("section", { class: "panel kpis" + five, "aria-label": "Summary" }, tiles, livePanel);

    // Events table.
    const drawList = () => {
      const sparkOf = new Map(d.perEvent.map((e) => [e.name, e.series]));
      rowEls.clear();
      const rows = d.names.map((n) => {
        const g = n.type === "gauge";
        const tm = n.type === "timing";
        const rated = n.ok + n.fail > 0;
        const s = sparkOf.get(n.name);
        const meterFill = el("i", {});
        meterFill.style.width = rated ? (n.successRate * 100).toFixed(1) + "%" : "0";
        const drillable = canDrill(n);
        const open = drillable && !!openDrill && openDrill.name === n.name;
        const charted = n.name === v.event;
        const row = el("button", { type: "button", class: "ev", "aria-pressed": drillable ? null : String(charted), "aria-expanded": drillable ? String(open) : null,
          title: drillable ? (open ? "Hide the breakdown" : "Break " + n.name + " down by property") : charted ? "Show all events" : "Show only " + n.name,
          onclick: () => drillable ? toggleDrill(n.name) : focus(n.name) },
          el("span", { class: "name" }, el("span", { class: "nm", text: n.name }),
            n.mixed ? el("span", { class: "mixed", title: "Mixed kinds: this name receives both explicit counter increments and untyped measurements. Use the counter type for amounts or omit type for measurements, consistently.", text: "mixed" }) : null,
            limits && limits.reasons && n.reasonCount >= limits.reasons.limit * LIMIT_WARN_RATIO
              ? el("span", { class: "mixed", title: "Failure reasons: " + n.reasonCount + " of " + limits.reasons.limit + " distinct reasons used. New reasons are counted as other.", text: "reasons" }) : null,
            drillable && charted ? el("span", { class: "fx", text: "shown" }) : null),
          el("span", { class: "type" + (g ? " g" : tm ? " t" : ""), text: g ? "gauge" : tm ? "timing" : "counter" }),
          el("span", { class: "r", title: g ? "Latest value" : tm && n.timing ? "Samples · P50 " + fmt(n.timing.p50, "valueAvg") + " · P95 " + fmt(n.timing.p95, "valueAvg") + " · P99 " + fmt(n.timing.p99, "valueAvg") + " ms" : null }, g ? num("r:" + n.name + ":last", n.lastValue, "lastValue") : num("r:" + n.name + ":total", n.total, "total")),
          uvColumn ? el("span", { class: "r uv" }, g || !uvNames.has(n.name) || uvNames.get(n.name) === null ? el("span", { class: "dash", text: "—" }) : num("r:" + n.name + ":uv", uvNames.get(n.name), "total")) : null,
          g || !rated ? el("span", { class: "dash", text: "—" })
            : el("span", { class: "meter" }, el("span", { class: "bar" + (n.fail ? " f" : "") }, meterFill),
                el("span", { class: "p" + (n.successRate < 0.95 ? " bad" : "") }, num("r:" + n.name + ":rate", n.successRate, "successRate"))),
          s ? spark(s.points, g ? "lastValue" : "total", g ? "var(--gauge)" : n.fail && n.successRate < 0.95 ? "var(--fail)" : "var(--green)") : el("span", { class: "spark" }),
          (() => {
            const freshness = monitorStateOf(n);
            const seen = n.lastSeenAt || n.lastSeen;
            const t = seen ? Date.parse(seen) : NaN;
            return el("span", { class: "seen" + (freshness === "stale" ? " stale" : ""), "data-t": Number.isNaN(t) ? null : String(t),
              title: freshness === "stale" && n.staleAt ? "Overdue (stale) since " + stamp(Date.parse(n.staleAt)) : freshness === "never_seen" ? "No sample has arrived yet" : null,
              text: freshness === "never_seen" ? "never seen" : Number.isNaN(t) ? "—" : ago(t) });
          })());
        onCtx(row, n.name, () => {
          const items = pinStat && !g ? [{ text: "Add to stats", onClick: () => pinStat({ name: n.name, where: [] }) }] : [];
          if (!PUB && single) items.push({ text: n.expectedIntervalMs ? "Edit freshness monitor" : "Monitor freshness", onClick: () => editMonitor(n) });
          if (!PUB) items.push({ text: "Delete event data…", onClick: () => removeEventData(n.name) });
          return items.length ? items : null;
        });
        rowEls.set(n.name, row);
        return row;
      });
      return el("section", { class: "panel evlist" + (uvColumn ? " uvt" : ""), "aria-label": "Events" },
        el("div", { class: "ev head" }, el("span", { text: "Event" }), el("span", { class: "h-type", text: "Type" }), el("span", { style: "text-align:right", text: "Total" }),
          uvColumn ? el("span", { class: "h-uv", style: "text-align:right", title: "Unique visitors, " + (exact ? (RANGE_NAMES[prefs.range] || "in the range") : uvDays === 1 ? "today (UTC)" : "summed over the last " + uvDays + " UTC days"), text: "Visitors" }) : null,
          el("span", { text: "Success" }), el("span", { class: "h-trend", text: "Trend" }), el("span", { class: "h-seen", style: "text-align:right", text: "Last seen" })),
        rows.length ? rows : el("p", { class: "empty", text: "No events in this range." }));
    };
    const keepList = !force && listHeld() && !!listShown && listShown.key === sectionKey && listShown.el.isConnected;
    if (keepList) whenListFree(() => whenReleased(() => { if (seq === loadSeq) render(); }));
    else {
      afterList = null;
      listShown = { key: sectionKey, el: drawList(), box, side: null, statsUi, chartsUi };
      placeDrill();
    }
    const table = listShown.el;

    const right = POLLS ? [reasonsPanel, marksPanel] : [reasonsPanel, inspectorUi ? inspectorUi.panel : recentPanel, marksPanel];
    if (d.series.byBucket && d.series.byBucket.length > 1) {
      right.push(el("section", { class: "panel", "aria-label": "By bucket" },
        el("div", { class: "phead" }, el("span", { class: "t", text: "By bucket" }), el("span", { class: "s", text: v.event || "all events" })),
        d.series.byBucket.map((b) => el("div", { class: "brow" },
          PUB ? el("span", { text: b.bucket }) : el("a", { href: bucketHash(b.bucket), text: b.bucket }),
          el("span", { class: "r" }, gauge ? num("bk:" + b.bucket, b.summary.lastValue, "lastValue") : countNode("bk:" + b.bucket, b.summary)),
          el("span", { class: "r muted", text: gauge || !(b.summary.ok + b.summary.fail) ? "" : fmt(b.summary.successRate, "successRate") }),
          spark(b.points, gauge ? "lastValue" : countKey, gauge ? "var(--gauge)" : "var(--green)")))));
    }
    if (statsUi) statsUi.draw();
    const keep = keptFocus([statsUi, chartsUi]);
    const putBack = inspectorUi ? inspectorUi.hold() : null;
    if (keepList && box.contains(table)) {
      // Even moving the held list would drop its hover and tooltip, so redraw around it.
      box.firstElementChild.replaceWith(kpis);
      listShown.side.replaceChildren(...right.filter(Boolean));
    } else {
      const sideStack = listShown.side = el("div", { class: "stack" }, right);
      box.replaceChildren(kpis, el("div", { class: "cols" }, el("div", { class: "stack" }, chartsUi ? chartsUi.panel : null, statsUi ? statsUi.panel : null, table), sideStack));
    }
    if (putBack) putBack();
    keepSheetsModal(box);
    keep();
    drawPulse();
    if (box.isConnected) flushNums();
  };
  const focusBefore = preserveForms && document.activeElement && [statsUi, chartsUi].some((ui) => ui && typeof ui.panel.contains === "function" && ui.panel.contains(document.activeElement))
    ? document.activeElement
    : null;
  let selection = null;
  try {
    if (focusBefore && typeof focusBefore.selectionStart === "number" && typeof focusBefore.selectionEnd === "number") selection = [focusBefore.selectionStart, focusBefore.selectionEnd];
  } catch {}
  // An automatic reload keeps the page around a held list too: a new page could scroll, and slide the
  // list out from under the mouse.
  const samePage = preserveForms && listHeld() && listShown && listShown.key === sectionKey && listShown.box.parentNode === main
    && listShown.statsUi === statsUi && listShown.chartsUi === chartsUi;
  const box = samePage ? listShown.box : el("div", { class: "stack" });
  render(!preserveForms);
  if (samePage) {
    for (const old of [...main.children]) if (old !== box) old.remove();
    box.before(...head);
  } else main.replaceChildren(...head, box);
  keepSheetsModal(box);
  flushNums();
  drawPulse();
  if (focusBefore && focusBefore.isConnected) {
    try {
      focusBefore.focus({ preventScroll: true });
      if (selection) focusBefore.setSelectionRange(selection[0], selection[1]);
    } catch {}
  }

  // Live: counts pushed by each bucket go into the data above and the panels redraw.
  let frame = 0;
  // A gauge's latest reading is worked out by the server, and a project adds its buckets' readings
  // up, which a push from one bucket cannot redo: fetch that gauge's series again, at most every
  // GAUGE_MS, and the numbers roll to the new values.
  const gaugesDue = new Set();
  let gaugeTimer = 0, gaugeAt = 0;
  const refreshGauges = () => {
    if (gaugeTimer) return;
    gaugeTimer = setTimeout(async () => {
      gaugeTimer = 0;
      if (holdWhileHidden()) { gaugesDue.clear(); return; }
      gaugeAt = Date.now();
      const due = [...gaugesDue];
      gaugesDue.clear();
      await Promise.all(due.map(async (name) => {
        const gq = new URLSearchParams({ range: prefs.range, interval, tz: tz(), name });
        if (!single && v.event === name) gq.set("by", "bucket");
        const s = await api(root + "/series?" + gq).catch(soft);
        if (!s || seq !== loadSeq) return;
        const pe = d.perEvent.find((e) => e.name === name);
        if (pe) pe.series = s;
        else d.perEvent.push({ name, series: s });
        if (v.event === name) d.series = s;
        const row = d.names.find((n) => n.name === name);
        const freshness = { lastSeenAt: s.lastSeenAt, staleAt: s.staleAt, state: s.state, expectedIntervalMs: s.expectedIntervalMs, graceMs: s.graceMs };
        if (row) Object.assign(row, { lastValue: s.summary.lastValue }, freshness);
        else d.names.push(Object.assign({ name, type: "gauge", lastSeen: s.lastSeenAt || new Date().toISOString() }, freshness, s.summary));
      }));
      if (seq === loadSeq && !frame) frame = requestAnimationFrame(() => whenReleased(() => { frame = 0; if (seq === loadSeq) render(); }));
    }, Math.max(250, gaugeAt + GAUGE_MS - Date.now()));
  };
  const isGauge = (it) => it.type === "gauge" || d.names.some((n) => n.name === it.name && n.type === "gauge");
  const onItems = (bucket, items, push) => {
    if (seq !== loadSeq) return;
    if (inspectorUi) inspectorUi.saw(bucket, push || {});
    let slid = false;
    for (const it of items) {
      pulse[PULSE_BINS - 1] += typeof it.submissionCount === "number" ? it.submissionCount : 0;
      if (statsUi) statsUi.saw(it, bucket);
      if (isGauge(it)) {
        const row = d.names.find((n) => n.name === it.name);
        if (row) bumpSeen(row, it.last);
        gaugesDue.add(it.name);
        refreshGauges();
        continue;
      }
      if (!v.event || v.event === it.name) {
        if (addToSeries(d.series, it, step)) slid = true;
        const bb = d.series.byBucket && d.series.byBucket.find((x) => x.bucket === bucket);
        if (bb && addToSeries(bb, it, step)) slid = true;
      }
      if (openDrill && openDrill.name === it.name && openDrill.root === root) openDrill.el.refresh();
      const pe = d.perEvent.find((e) => e.name === it.name);
      if (pe && addToSeries(pe.series, it, step)) slid = true;
      let row = d.names.find((n) => n.name === it.name);
      if (!row) {
        row = Object.assign({ name: it.name, type: it.type === "timing" ? "timing" : "counter", mixed: false, kinds: [], lastSeen: new Date(it.last).toISOString(), lastSeenAt: new Date(it.last).toISOString(), staleAt: null, state: "unmonitored", expectedIntervalMs: null, graceMs: null }, emptyPoint(0));
        if (it.type === "timing" && it.timing) row.timing = emptyTiming(it.timing);
        delete row.start;
        d.names.push(row);
      }
      mix(row, it, 1);
      bumpSeen(row, it.last);
    }
    if (slid && statsUi) statsUi.refresh();
    if (chartsUi) chartsUi.saw(items);
    d.names.sort((a, b) => b.total - a.total);
    d.updated = Date.now();
    setUpdated();
    drawPulse();
    refreshRecent();
    if (!frame) frame = requestAnimationFrame(() => whenReleased(() => { frame = 0; if (seq === loadSeq) render(); }));
  };
  // The window keeps moving with the clock when no events arrive: a new point opens at the end
  // and the oldest drops off, and "last seen" ages. After a long gap, fetch again instead.
  clearInterval(clockTimer);
  let freshnessAt = Date.now();
  clockTimer = setInterval(() => {
    if (seq !== loadSeq) { clearInterval(clockTimer); return; }
    const t = Date.now();
    // A gauge's latest reading is worked out by the server, so it fetches again on a new point.
    if (gauge || d.perEvent.some((e) => e.series && e.series.type === "gauge")) {
      const n = d.series.points.length;
      if (n && t >= Date.parse(d.series.points[n - 1].start) + step) { if (!holdWhileHidden()) load(main, true, true, true); return; }
    } else {
      if (document.hidden) { holdWhileHidden(); return; }
      const added = slideTo(d.series, t, step);
      if (added > 1) { load(main, true, true, true); return; }
      for (const b of d.series.byBucket || []) slideTo(b, t, step);
      for (const e of d.perEvent) if (e.series) slideTo(e.series, t, step);
      if (added) {
        // The stats window moves with the chart: fetch their values, trends and baselines again.
        if (statsUi) statsUi.refresh();
        if (!frame) frame = requestAnimationFrame(() => whenReleased(() => { frame = 0; if (seq === loadSeq) render(); }));
        return;
      }
    }
    const freshnessChanged = d.names.some((n) => monitorStateOf(n, freshnessAt) !== monitorStateOf(n, t));
    freshnessAt = t;
    if (freshnessChanged) { render(); return; }
    // Only the ages change: update them in place so an open menu stays open.
    for (const s of box.querySelectorAll(".seen[data-t]")) s.textContent = ago(Number(s.dataset.t));
    for (const s of box.querySelectorAll(".mon-age[data-t]")) s.textContent = ago(Number(s.dataset.t));
  }, CLOCK_MS);
  let inspectorSynced = false;
  const onStatus = (st) => {
    drawPulse();
    // Close the small gap between the first inspection read and the sockets going live.
    if (st === "live" && inspectorUi && !inspectorSynced) {
      inspectorSynced = true;
      inspectorUi.refresh();
    }
  };
  const onResync = () => load(main, true, false, true);
  // Refresh the rolling active card every 20 s while the tab is visible. Public pages with polling
  // refresh through their overview; a live share reloads its overview quietly to age the window.
  clearInterval(activeTimer);
  if (!PUB) {
    activeTimer = setInterval(() => {
      if (seq !== loadSeq) { clearInterval(activeTimer); return; }
      if (!document.hidden) refreshActive();
    }, ACTIVE_POLL_MS);
  } else if (!POLLS) {
    activeTimer = setInterval(() => {
      if (seq !== loadSeq) { clearInterval(activeTimer); return; }
      if (!document.hidden) load(main, true, true, true);
    }, ACTIVE_POLL_MS);
  }
  if (LIVE_SHARE && !d.recent.length) refreshRecent();
  if (POLLS) {
    // No live sockets on a public page: fetch again now and then.
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => { if (seq === loadSeq && !holdWhileHidden()) load(main, true, false, true); }, PUBLIC_POLL_MS);
  } else if (!buckets.length) { stopLive(); drawPulse(); }
  else if (keepLive && live && live.key === buckets.join(",")) {
    Object.assign(live, { onItems, onStatus, onResync });
    // Kept sockets do not send another ready message, so close the redraw's inspection gap here.
    if (inspectorUi) inspectorUi.refresh();
    drawPulse();
  } else startLive(buckets, onItems, onStatus, onResync);
}

/* ---------------- Sharing ---------------- */

/** Makes a project's dashboard public at /p/:project, or private again. */
function shareControl(meta) {
  const box = el("span", { class: "share" });
  const all = Object.keys(RANGES);
  const shared = () => meta.publicRanges || all;
  const put = async (body) => {
    try {
      const p = await api("/v1/projects/" + encodeURIComponent(meta.name) + "/public", "PUT", body);
      meta.public = p.public;
      meta.publicRanges = p.publicRanges;
    } catch (x) { if (!fail(x)) notice(x.message); }
    draw();
  };
  const draw = () => {
    const links = el("button", { class: "btn small", type: "button", title: "Links that show some buckets and time ranges to whoever has them",
      text: "Share links", onclick: () => shareLinks(meta) });
    // Share links replace the public page; a project made public before keeps its page until it is closed.
    if (!meta.public) return box.replaceChildren(links);
    const url = location.origin + "/p/" + encodeURIComponent(meta.name);
    const close = el("button", { class: "btn small", type: "button", text: "Make private",
      title: "Close the public page; share links keep working", onclick: () => { close.disabled = true; put({ public: false }); } });
    const ranges = el("button", { class: "btn small", type: "button", title: "Change which time ranges the public page shows",
      text: shared().length === all.length ? "All ranges" : shared().join(" · "), onclick: async () => {
        const boxes = all.map((r) => el("input", { type: "checkbox", value: r, checked: shared().includes(r) }));
        const go = await dialog({
          title: "Shared time ranges",
          message: "The public page shows only these time ranges, and opens on 24h when it is shared, else the shortest one.",
          ok: "Save",
          body: [el("div", { class: "ranges", role: "group", "aria-label": "Shared time ranges" }, boxes.map((b) => el("label", {}, b, b.value)))],
          check: () => boxes.some((b) => b.checked) ? null : "Share at least one time range.",
        });
        if (go) { ranges.disabled = true; put({ public: true, ranges: boxes.filter((b) => b.checked).map((b) => b.value) }); }
      } });
    box.replaceChildren(el("a", { href: url, target: "_blank", rel: "noopener", title: "Public dashboard", text: url.replace(/^https?:[/][/]/, "") }), ranges, close, links);
  };
  draw();
  return box;
}

/** "All buckets" or the names, for a share link. */
function shareScope(s, meta) {
  const buckets = s.buckets ? s.buckets.join(", ") : meta.buckets.length > 1 ? "all buckets" : meta.buckets[0];
  const ranges = s.ranges.length === Object.keys(RANGES).length ? "all ranges" : s.ranges.join(" · ");
  return buckets + " · " + ranges + (s.live ? " · live events" : "");
}

/**
 * The project's share links: each shows some of its buckets and time ranges, read-only, to
 * whoever has the link, and is changed or revoked on its own.
 */
async function shareLinks(meta) {
  const root = "/v1/projects/" + encodeURIComponent(meta.name) + "/shares";
  const list = el("div", { class: "links" }, el("p", { class: "empty", text: "Loading…" }));
  const draw = (shares) => {
    if (!shares.length) { list.replaceChildren(el("p", { class: "empty", text: "No share links yet." })); return; }
    list.replaceChildren(...shares.map((sh) => {
      const link = location.origin + "/s/" + sh.token;
      const copy = el("button", { class: "btn small", type: "button", text: "Copy link", onclick: async () => {
        try { await navigator.clipboard.writeText(link); copy.textContent = "Copied"; } catch (x) { copy.textContent = "Select and copy"; }
      } });
      return el("div", { class: "link" },
        el("div", { class: "w" },
          el("div", { class: "t", text: sh.label || "Untitled link" }),
          el("div", { class: "d", text: shareScope(sh, meta) + (sh.lastUsedAt ? " · opened " + ago(Date.parse(sh.lastUsedAt)) : "") })),
        el("a", { class: "btn small", href: link, target: "_blank", rel: "noopener", text: "Open" }),
        copy,
        el("button", { class: "btn small", type: "button", text: "Edit", onclick: async () => {
          const change = await shareForm(meta, sh);
          if (change) save(() => api(root + "/" + sh.id, "PUT", change));
        } }),
        el("button", { class: "btn small danger", type: "button", text: "Revoke", onclick: async () => {
          if (await ask("Revoke " + (sh.label ? "\u201c" + sh.label + "\u201d" : "this link") + "? Anyone opening it afterwards sees nothing.", "Revoke")) save(() => api(root + "/" + sh.id, "DELETE"));
        } }));
    }));
  };
  const refresh = async () => {
    try { draw((await api(root)).shares); } catch (x) { if (!fail(x)) list.replaceChildren(el("p", { class: "empty", text: x.message })); }
  };
  const save = async (call) => {
    try { await call(); } catch (x) { if (!fail(x)) notice(x.message); }
    refresh();
  };
  const add = el("button", { class: "btn small primary", type: "button", text: "New link", onclick: async () => {
    const body = await shareForm(meta, null);
    if (body) save(() => api(root, "POST", body));
  } });
  refresh();
  await dialog({
    title: "Share links for " + meta.name,
    message: "Each link shows the counts, event names, failure reasons, marks and stats of the buckets and time ranges you pick, read-only, to anyone who has it. A link with live view on also shows events as they arrive, with their properties. Revoke one and it stops working.",
    body: [list, el("div", {}, add)],
    ok: "Done", cancel: null, wide: true,
  });
}

/** Asks for a share link's label, buckets and ranges; resolves with the body to send, or null. */
async function shareForm(meta, sh) {
  const allRanges = Object.keys(RANGES);
  const label = el("input", { type: "text", maxlength: "100", placeholder: "Who it is for, e.g. investors (optional)", value: sh && sh.label ? sh.label : "" });
  const bucketBoxes = meta.buckets.map((b) => el("input", { type: "checkbox", value: b, checked: !sh || !sh.buckets || sh.buckets.includes(b) }));
  const rangeBoxes = allRanges.map((r) => el("input", { type: "checkbox", value: r, checked: !sh || sh.ranges.includes(r) }));
  const group = (name, boxes) => el("div", { class: "ranges", role: "group", "aria-label": name }, boxes.map((b) => el("label", {}, b, b.value)));
  // Off unless chosen: events carry their properties, which can say more than the counts do.
  const live = el("input", { type: "checkbox", checked: !!(sh && sh.live) });
  const go = await dialog({
    title: sh ? "Edit share link" : "New share link",
    body: [el("div", { class: "lbl", text: "Label" }), label,
      el("div", { class: "lbl", text: "Buckets" }), group("Buckets", bucketBoxes),
      el("div", { class: "lbl", text: "Time ranges" }), group("Time ranges", rangeBoxes),
      el("div", { class: "lbl", text: "Live" }),
      el("label", { class: "check" }, live, el("span", { text: "Show events as they arrive, and the latest ones with their properties" }))],
    ok: sh ? "Save" : "Create link",
    check: () => !bucketBoxes.some((b) => b.checked) ? "Share at least one bucket." : !rangeBoxes.some((b) => b.checked) ? "Share at least one time range." : null,
  });
  if (!go) return null;
  const picked = bucketBoxes.filter((b) => b.checked).map((b) => b.value);
  return {
    label: label.value.trim() || null,
    // Every bucket is sent as null, so buckets added to the project later are shown too.
    buckets: picked.length === meta.buckets.length ? null : picked,
    ranges: rangeBoxes.filter((b) => b.checked).map((b) => b.value),
    live: live.checked,
  };
}

/* ---------------- Experiments ---------------- */

/**
 * A/B experiments of one bucket at a time: the list, one experiment's results against its control,
 * and the form that defines it. Results come from the aggregate results endpoint only; nothing here
 * reads raw events. The picked bucket and experiment ride in the hash as eb and x.
 */
function experimentsPage(v, main) {
  const enc = encodeURIComponent;
  const buckets = shownBuckets(v).filter((b) => side.buckets.some((x) => x.name === b));
  if (!buckets.length) {
    main.replaceChildren(el("div", { class: "panel" }, el("p", { class: "empty", text: "No buckets in this view." })));
    return;
  }
  const seq = loadSeq;
  const wanted = new URLSearchParams(location.hash.split("?")[1] || "");
  const state = {
    bucket: buckets.includes(wanted.get("eb")) ? wanted.get("eb") : buckets[0],
    list: null,
    listError: null,
    goals: [],
    picked: wanted.get("x"),
    results: null,
    resultsError: null,
    mde: 0.1,
    editing: null,
  };
  let listSeq = 0;
  let resultsSeq = 0;
  const root = () => "/v1/buckets/" + enc(state.bucket);
  const stale = () => seq !== loadSeq;
  const picked = () => state.list ? state.list.find((x) => x.id === state.picked) || null : null;
  const goalName = (id) => {
    const goal = state.goals.find((g) => g.id === id);
    return goal ? goal.name : id;
  };
  const pct = (value, digits = 1) => value === null || value === undefined ? "—" : (value * 100).toFixed(digits) + "%";
  const signed = (value, digits = 1) => value === null || value === undefined ? "—" : (value > 0 ? "+" : value < 0 ? "−" : "") + Math.abs(value * 100).toFixed(digits) + "%";
  const interval = (pair) => pair ? "[" + signed(pair[0]) + ", " + signed(pair[1]) + "]" : "";
  const pText = (p) => p === null || p === undefined ? "—" : p < 0.001 ? "<0.001" : p.toFixed(3);

  /** Keeps the picked bucket and experiment in the hash without a navigation. */
  const remember = () => {
    const [h, qs] = location.hash.split("?");
    const params = new URLSearchParams(qs || "");
    if (buckets.length > 1) params.set("eb", state.bucket); else params.delete("eb");
    if (state.picked) params.set("x", state.picked); else params.delete("x");
    const q = params.toString();
    try { history.replaceState(null, "", (h || "#") + (q ? "?" + q : "")); } catch {}
  };

  /* ---- the form ---- */
  const keyInput = el("input", { type: "text", maxlength: "50", required: true, placeholder: "pricing-layout", pattern: "[A-Za-z0-9](?:[A-Za-z0-9_]|-)*" });
  const nameInput = el("input", { type: "text", maxlength: "100", required: true, placeholder: "Pricing page layout" });
  const variantsInput = el("input", { type: "text", required: true, value: "control, treatment", placeholder: "control, green or control:1, green:3" });
  const syncPrimary = () => { for (const box of goalBoxes) box.disabled = box.value === primarySelect.value; };
  const primarySelect = el("select", { "aria-label": "Primary goal", onchange: () => syncPrimary() });
  const extraGoals = el("div", { class: "xgoals" });
  let goalBoxes = [];
  const goalsHelp = el("span", { class: "msg" });
  const formMsg = el("span", { class: "msg" });
  const lockNote = el("p", { class: "dnote", hidden: true, text: "Key and variants are locked once an experiment starts. Name and goals can still change; a goal added later counts from then on." });
  const saveBtn = el("button", { class: "btn primary small", type: "submit", text: "Create experiment" });
  const keyLabel = el("label", {}, "Key (used in code and events)", keyInput);
  const variantsLabel = el("label", {}, "Variants, control first (optional :weight)", variantsInput);

  /** "a, b:3" to the API's variant list; a string when the variant has no weight. */
  const parseVariants = (text) => text.split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    const at = part.lastIndexOf(":");
    if (at < 0) return part;
    const weight = Number(part.slice(at + 1).trim());
    return { key: part.slice(0, at).trim(), weight: Number.isFinite(weight) ? weight : NaN };
  });
  const variantsText = (variants) => {
    const same = variants.every((x) => x.weight === variants[0].weight);
    return variants.map((x) => same ? x.key : x.key + ":" + x.weight).join(", ");
  };

  const fillGoals = (chosen) => {
    primarySelect.replaceChildren(...state.goals.map((g) => el("option", { value: g.id, text: g.name })));
    if (chosen.length) primarySelect.value = chosen[0];
    goalBoxes = state.goals.map((g) => {
      const box = el("input", { type: "checkbox", value: g.id });
      box.checked = chosen.slice(1).includes(g.id);
      return box;
    });
    extraGoals.replaceChildren(...goalBoxes.map((box, i) => el("label", { class: "chk" }, box, state.goals[i].name)));
    syncPrimary();
    goalsHelp.textContent = state.goals.length ? "" : "This bucket has no conversion goals yet. Define one on the Web tab first: experiments measure goals.";
    goalsHelp.className = state.goals.length ? "msg" : "msg bad";
  };
  const chosenGoals = () => {
    const primary = primarySelect.value;
    const extra = goalBoxes.filter((box) => box.checked && box.value !== primary).map((box) => box.value);
    return primary ? [primary, ...extra] : [];
  };

  const form = el("form", { class: "mform", onsubmit: async (event) => {
    event.preventDefault();
    const editing = state.editing;
    const locked = editing && editing.status !== "draft";
    const body = { name: nameInput.value.trim(), goals: chosenGoals() };
    if (!locked) {
      body.key = keyInput.value.trim();
      body.variants = parseVariants(variantsInput.value);
      if (body.variants.length < 2) {
        formMsg.className = "msg bad";
        formMsg.textContent = "List at least two variants, separated by commas.";
        return;
      }
    }
    if (!body.goals.length) {
      formMsg.className = "msg bad";
      formMsg.textContent = "Pick a primary goal.";
      return;
    }
    saveBtn.disabled = true;
    formMsg.className = "msg";
    formMsg.textContent = "Saving…";
    try {
      const saved = await api(root() + "/web/experiments" + (editing ? "/" + enc(editing.id) : ""), editing ? "PATCH" : "POST", body);
      saveBtn.disabled = false;
      closeForm();
      state.picked = saved.experiment.id;
      readList();
    } catch (x) {
      saveBtn.disabled = false;
      if (fail(x)) return;
      formMsg.className = "msg bad";
      formMsg.textContent = x.message;
    }
  } },
    el("div", { class: "two" }, el("label", {}, "Name", nameInput), keyLabel),
    variantsLabel,
    el("label", {}, "Primary goal (decides the experiment)", primarySelect),
    el("div", { class: "xg" }, el("span", { class: "xgl", text: "Other goals to watch" }), extraGoals),
    goalsHelp,
    lockNote,
    el("div", { class: "row" }, saveBtn, el("button", { class: "btn small", type: "button", text: "Cancel", onclick: () => closeForm() }), formMsg));
  const sheet = sideSheet(form, () => closeForm());
  const openForm = (experiment) => {
    state.editing = experiment;
    const locked = experiment && experiment.status !== "draft";
    nameInput.value = experiment ? experiment.name : "";
    keyInput.value = experiment ? experiment.key : "";
    variantsInput.value = experiment ? variantsText(experiment.variants) : "control, treatment";
    keyInput.disabled = !!locked;
    variantsInput.disabled = !!locked;
    lockNote.hidden = !locked;
    fillGoals(experiment ? experiment.goals : state.goals.length ? [state.goals[0].id] : []);
    saveBtn.textContent = experiment ? "Save experiment" : "Create experiment";
    formMsg.className = "msg";
    formMsg.textContent = "";
    sheet.open(experiment ? "Edit experiment" : "New experiment");
    nameInput.focus();
  };
  const closeForm = () => {
    state.editing = null;
    sheet.close();
  };

  /* ---- reading ---- */
  const readList = async () => {
    const my = ++listSeq;
    state.list = null;
    state.listError = null;
    draw();
    try {
      const [body, goals] = await Promise.all([
        api(root() + "/web/experiments"),
        api(root() + "/web/goals").catch((x) => { soft(x); return { goals: [] }; }),
      ]);
      if (stale() || my !== listSeq) return;
      state.list = Array.isArray(body.experiments) ? body.experiments : [];
      state.goals = Array.isArray(goals.goals) ? goals.goals : [];
      if (!picked()) state.picked = state.list.length ? state.list[0].id : null;
      remember();
      draw();
      readResults();
    } catch (x) {
      if (stale() || my !== listSeq) return;
      if (fail(x)) return;
      state.listError = x;
      draw();
    }
  };
  const readResults = async () => {
    const experiment = picked();
    const my = ++resultsSeq;
    state.results = null;
    state.resultsError = null;
    drawDetail();
    if (!experiment || experiment.status === "draft") return;
    try {
      const body = await api(root() + "/web/experiments/" + enc(experiment.id) + "/results?mde=" + state.mde);
      if (stale() || my !== resultsSeq) return;
      state.results = body;
      drawDetail();
    } catch (x) {
      if (stale() || my !== resultsSeq) return;
      if (fail(x)) return;
      state.resultsError = x;
      drawDetail();
    }
  };

  /* ---- actions ---- */
  const act = async (experiment, method, body) => {
    try {
      await api(root() + "/web/experiments/" + enc(experiment.id), method, body);
      if (method === "DELETE") state.picked = null;
      readList();
    } catch (x) {
      if (!fail(x)) notice(x.message);
    }
  };
  const start = async (experiment) => {
    if (!(await ask("Start “" + experiment.name + "”? Counting begins now; events sent before this moment are not counted. Key and variants lock once it starts.", "Start", false))) return;
    act(experiment, "PATCH", { status: "running" });
  };
  const stop = async (experiment) => {
    if (!(await ask("Stop “" + experiment.name + "”? Counting ends now, the results stay, and a stopped experiment cannot be restarted.", "Stop"))) return;
    act(experiment, "PATCH", { status: "stopped" });
  };
  const remove = async (experiment) => {
    if (!(await ask("Delete “" + experiment.name + "” and its counts? Stored events are unaffected, but the results cannot be recovered.", "Delete"))) return;
    act(experiment, "DELETE");
  };

  /* ---- drawing ---- */
  const count = el("span", { class: "s", text: "" });
  const listBox = el("div", {});
  const detail = el("section", { class: "panel", "aria-label": "Experiment results", hidden: true });
  const addBtn = el("button", { class: "btn small", type: "button", text: "New experiment", onclick: () => openForm(null) });
  const bucketSelect = el("select", { "aria-label": "Experiment bucket", onchange: () => {
    state.bucket = bucketSelect.value;
    state.picked = null;
    readList();
  } }, buckets.map((b) => el("option", { value: b, text: b })));
  bucketSelect.value = state.bucket;
  const picker = buckets.length > 1 ? el("label", { class: "s" }, "Bucket ", bucketSelect) : null;

  const statusText = (x) => x.status === "running" ? "running" : x.status === "stopped" ? "stopped" : "draft";
  const when = (x) => x.status === "draft" ? "created " + stamp(Date.parse(x.createdAt))
    : x.status === "running" ? "since " + stamp(Date.parse(x.startedAt))
    : stamp(Date.parse(x.startedAt)) + " – " + stamp(Date.parse(x.endedAt));
  const row = (x) => el("div", { class: "arow xrow" + (x.id === state.picked ? " on" : "") },
    el("div", { class: "an" },
      el("button", { type: "button", class: "xpick", "aria-current": x.id === state.picked ? "true" : null, text: x.name, onclick: () => {
        state.picked = x.id;
        remember();
        draw();
        readResults();
      } }),
      el("span", { text: x.key + " · " + x.variants.map((variant) => variant.key).join(" / ") })),
    el("span", { class: "astate " + x.status, text: statusText(x) }),
    el("div", { class: "ad" }, el("span", { text: when(x) }), el("span", { text: goalName(x.goals[0]) + (x.goals.length > 1 ? " +" + (x.goals.length - 1) : "") })),
    el("div", { class: "aacts" }));

  function draw() {
    count.textContent = state.list ? String(state.list.length) : "";
    if (state.listError) {
      const restricted = state.listError.status === 401 || state.listError.status === 403;
      listBox.replaceChildren(el("p", { class: restricted ? "wempty" : "werror", text: restricted ? "Restricted: this access level cannot read experiments for " + state.bucket + "." : state.listError.message }));
    } else if (!state.list) {
      listBox.replaceChildren(el("p", { class: "wempty", text: "Loading experiments…" }));
    } else if (!state.list.length) {
      listBox.replaceChildren(el("p", { class: "wempty", text: "No experiments in " + state.bucket + " yet. Create one, add the assignment to your code, then start it." }));
    } else {
      listBox.replaceChildren(...state.list.map(row));
    }
    drawDetail();
  }

  /** How to assign this experiment's variants, for the SDK and the browser tracker. */
  const snippet = (x) => {
    const primary = state.goals.find((g) => g.id === x.goals[0]);
    const conversion = primary && primary.type === "route"
      ? "// " + JSON.stringify(primary.name) + " counts page views of " + primary.route + "; page views from tracker.js carry the assignment\\n"
      : "counter.track(" + JSON.stringify(primary && primary.event ? primary.event : "signup_completed") + ", { distinctId: user.id, exp: { " + JSON.stringify(x.key) + ": variant } });\\n";
    const variants = JSON.stringify(x.variants.map((variant) => variant.weight === x.variants[0].weight && x.variants.every((y) => y.weight === x.variants[0].weight) ? variant.key : { key: variant.key, weight: variant.weight }));
    return el("pre", { class: "apreview xcode", text:
      "// Server (opencounter SDK): the same user always gets the same variant\\n" +
      "const variant = counter.experiment(" + JSON.stringify(x.key) + ", " + variants + ", { distinctId: user.id });\\n" +
      conversion + "\\n" +
      "// Browser (tracker.js): call it on every page whose events should count\\n" +
      "const variant = window.opencounter.experiment(" + JSON.stringify(x.key) + ", " + variants + ");" });
  };

  /** A lift interval drawn against zero; scale is the largest absolute end shown in this goal. */
  const liftBar = (pair, scale) => {
    if (!pair) return el("span", { class: "ci" });
    const at = (value) => Math.max(0, Math.min(100, 50 + (value / scale) * 50));
    const lo = at(pair[0]);
    const hi = at(pair[1]);
    const tone = pair[0] > 0 ? " up" : pair[1] < 0 ? " down" : "";
    return el("span", { class: "cib", title: "95% interval of the lift: " + interval(pair) },
      el("span", { class: "ci" },
        el("b", {}),
        el("i", { class: tone.trim() || null, style: "left:" + lo.toFixed(2) + "%;width:" + Math.max(0.8, hi - lo).toFixed(2) + "%" })),
      el("small", { text: signed(pair[0]) + " to " + signed(pair[1]) }));
  };

  const verdict = (variant, enough) => {
    if (variant.pValue === null || variant.pValue === undefined) return { cls: "", text: "no data yet" };
    if (variant.pValue < 0.05) return { cls: variant.difference > 0 ? "running" : "firing", text: (variant.difference > 0 ? "better" : "worse") + (enough ? "" : " · early") };
    return { cls: "", text: enough ? "no clear difference" : "keep collecting" };
  };

  const goalBlock = (goal) => {
    const control = goal.variants.find((variant) => variant.control);
    const smallest = Math.min(...goal.variants.map((variant) => variant.units));
    const required = goal.requiredUnitsPerVariant;
    const enough = required !== null && smallest >= required;
    const scale = Math.max(0.05, ...goal.variants.flatMap((variant) => variant.liftInterval ? variant.liftInterval.map(Math.abs) : []));
    const progress = required === null
      ? el("p", { class: "wfoot", text: control && control.units > 0 ? "No conversions in the control yet, so the sample needed cannot be estimated." : "Waiting for the first units." })
      : el("div", { class: "xprog" },
        el("span", { text: smallest.toLocaleString() + " of " + required.toLocaleString() + " units per variant to detect a " + Math.round(state.mde * 100) + "% lift" }),
        el("span", { class: "track" }, el("i", { style: "width:" + Math.min(100, (smallest / required) * 100).toFixed(1) + "%" })),
        el("span", { class: "s", text: enough ? "sample reached" : Math.round(Math.min(100, (smallest / required) * 100)) + "%" }));
    return el("div", { class: "xgoal" },
      el("div", { class: "xgh" }, el("b", { text: goal.name || goal.goal }), goal.primary ? el("span", { class: "xtag", text: "primary" }) : null),
      progress,
      el("div", { class: "wrows xtable" },
        el("div", { class: "wrow h" },
          el("span", { text: "Variant" }), el("span", { class: "c", text: "Units" }), el("span", { class: "c", text: "Conv." }), el("span", { class: "c", text: "Rate" }),
          el("span", { class: "c", text: "Lift" }), el("span", { text: "95% interval" }), el("span", { class: "c", text: "p" }), el("span", { text: "" })),
        goal.variants.map((variant) => {
          const v2 = variant.control ? null : verdict(variant, enough);
          return el("div", { class: "wrow" },
            el("span", { class: "k" }, el("span", { text: variant.key + (variant.control && variant.key !== "control" ? " (control)" : "") }),
              v2 ? el("span", { class: "xsub" }, el("span", { class: "astate " + v2.cls, text: v2.text }), variant.liftInterval ? " " + signed(variant.liftInterval[0]) + " to " + signed(variant.liftInterval[1]) : "") : null),
            el("span", { class: "c", text: variant.units.toLocaleString() }),
            el("span", { class: "c", text: variant.conversions.toLocaleString() }),
            el("span", { class: "c", text: pct(variant.rate, 2) }),
            el("span", { class: "c", text: variant.control ? "" : signed(variant.lift) }),
            variant.control ? el("span", { class: "ci" }) : liftBar(variant.liftInterval, scale),
            el("span", { class: "c m", text: variant.control ? "" : pText(variant.pValue) }),
            v2 ? el("span", { class: "astate " + v2.cls, text: v2.text }) : el("span", {}));
        })),
      extraTable(goal));
  };

  const money = (value) => value === null || value === undefined ? "—" : value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const chance = (value) => value === null || value === undefined ? "—" : value > 0.999 ? "> 99.9%" : value < 0.001 ? "< 0.1%" : pct(value, 1);
  // Bayesian chance to beat and risk for every goal, and value per unit when the goal's events carry values.
  const extraTable = (goal) => {
    const columns = "minmax(0,1fr) 120px 80px" + (goal.hasValue ? " 96px 72px minmax(110px,170px) 52px" : "");
    const head = [el("span", { text: goal.hasValue ? "Variant · value per unit" : "Variant" }),
      el("span", { class: "c", text: "Chance to beat", title: "Bayesian chance that this variant's rate is higher than the control's" }),
      el("span", { class: "c", text: "Risk", title: "Expected loss: the rate given up on average by choosing this variant if it is in fact worse" })];
    if (goal.hasValue) head.push(el("span", { class: "c", text: "Per unit", title: "Value per unit: units that never converted count as 0" }), el("span", { class: "c", text: "Lift" }), el("span", { text: "95% interval" }), el("span", { class: "c", text: "p" }));
    const valueScale = Math.max(0.05, ...goal.variants.flatMap((variant) => variant.valueComparison && variant.valueComparison.liftInterval ? variant.valueComparison.liftInterval.map(Math.abs) : []));
    return el("div", { class: "wrows xtable xextra" + (goal.hasValue ? " xval" : ""), style: "--xcols:" + columns },
      el("div", { class: "wrow h" }, head),
      goal.variants.map((variant) => {
        const cells = [el("span", { class: "k" }, el("span", { text: variant.key + (variant.control && variant.key !== "control" ? " (control)" : "") })),
          el("span", { class: "c", text: variant.control ? "" : chance(variant.chanceToBeat) }),
          el("span", { class: "c m", text: variant.control || variant.expectedLoss === null || variant.expectedLoss === undefined ? "" : variant.expectedLoss < 0.0001 ? "<0.01%" : pct(variant.expectedLoss, 2) })];
        if (goal.hasValue) {
          const vc = variant.valueComparison;
          cells.push(el("span", { class: "c", text: money(variant.value ? variant.value.perUnit : null), title: variant.value ? "Total " + money(variant.value.total) : null }),
            el("span", { class: "c" + (vc && !variant.control && vc.pValue !== null && vc.pValue < 0.05 ? (vc.difference > 0 ? " up" : " down") : ""), text: variant.control || !vc ? "" : signed(vc.lift), title: vc && !variant.control && vc.pValue !== null && vc.pValue < 0.05 ? (vc.difference > 0 ? "Higher value per unit (p < 0.05)" : "Lower value per unit (p < 0.05)") : null }),
            variant.control || !vc ? el("span", { class: "ci" }) : liftBar(vc.liftInterval, valueScale),
            el("span", { class: "c m", text: variant.control || !vc ? "" : pText(vc.pValue) }));
        }
        return el("div", { class: "wrow" }, cells);
      }));
  };

  function drawDetail() {
    const x = picked();
    detail.hidden = !x;
    if (!x) { detail.replaceChildren(); return; }
    const acts = [];
    if (x.status === "draft") acts.push(el("button", { class: "btn primary small", type: "button", text: "Start", onclick: () => start(x) }));
    if (x.status === "running") acts.push(el("button", { class: "btn small", type: "button", text: "Stop", onclick: () => stop(x) }));
    acts.push(el("button", { class: "btn small", type: "button", text: "Edit", onclick: () => openForm(x) }));
    acts.push(el("button", { class: "btn small danger", type: "button", text: "Delete", onclick: () => remove(x) }));
    const weightSum = x.variants.reduce((sum, variant) => sum + variant.weight, 0);
    const pieces = [
      el("div", { class: "phead" },
        el("span", { class: "ctitle" }, el("span", { class: "t", text: x.name }), el("span", { class: "s", text: x.key + " · " + statusText(x) + " · " + when(x) })),
        el("span", { class: "wactions" }, ...acts)),
      el("div", { class: "webmeta" },
        el("span", { text: "Split " + x.variants.map((variant) => variant.key + " " + Math.round((variant.weight / weightSum) * 100) + "%").join(" · ") }),
        el("span", { class: "x", text: "·" }),
        el("span", { text: "Goals " + x.goals.map(goalName).join(", ") })),
    ];
    if (x.status === "draft") {
      pieces.push(el("p", { class: "webnote", text: "Nothing is counted while this is a draft. Add the assignment below to your code, deploy it, then start the experiment." }));
      pieces.push(snippet(x));
      detail.replaceChildren(...pieces);
      return;
    }
    const mdeSelect = el("select", { "aria-label": "Smallest lift to detect", onchange: () => {
      state.mde = Number(mdeSelect.value);
      readResults();
    } }, [0.02, 0.05, 0.1, 0.2, 0.5].map((value) => el("option", { value: String(value), text: Math.round(value * 100) + "% lift" })));
    mdeSelect.value = String(state.mde);
    pieces.push(el("div", { class: "webmeta" }, el("label", {}, "Plan the sample for a ", mdeSelect)));
    if (state.resultsError) pieces.push(el("p", { class: "werror", text: state.resultsError.message }));
    else if (!state.results) pieces.push(el("p", { class: "wempty", text: "Loading results…" }));
    else {
      const r = state.results;
      const total = r.units.reduce((sum, unit) => sum + unit.units, 0);
      if (r.sampleRatio && r.sampleRatio.mismatch) {
        pieces.push(el("p", { class: "webnote partial", text: "Sample ratio mismatch: the units per variant are far from the configured split (p " + pText(r.sampleRatio.pValue) + "). Assignment or tracking is likely broken, for example one variant failing to send events, so these results are unreliable until it is fixed." }));
      }
      pieces.push(el("div", { class: "xunits" }, r.units.map((unit) => el("div", { class: "kpi xkpi" },
        el("span", { class: "l", text: unit.key }),
        el("span", { class: "v", text: unit.units.toLocaleString() }),
        el("span", { class: "s", text: (total ? pct(unit.units / total) : "—") + " of units · planned " + Math.round((unit.weight / weightSum) * 100) + "%" })))));
      if (total && r.anonymousUnits && r.anonymousUnits / total >= 0.5) {
        pieces.push(el("p", { class: "webnote", text: pct(r.anonymousUnits / total) + " of units are anonymous visitors, counted once per UTC day and variant, so one person can be several units. Send a distinctId (signed-in users) for per-user results." }));
      }
      if (r.unitLimit && total >= r.unitLimit) {
        pieces.push(el("p", { class: "webnote partial", text: "This experiment reached its limit of " + r.unitLimit.toLocaleString() + " units: new units are no longer counted, while conversions of units already counted still are." }));
      }
      if (!total) pieces.push(el("p", { class: "webnote", text: "No units yet. Units appear once events carrying this experiment's assignment arrive (the $exp exposure or any event with exp)." }));
      for (const goal of r.goals) pieces.push(goalBlock(goal));
      pieces.push(el("p", { class: "wfoot", text: "Each variant is compared with the control by a two-sided two-proportion z-test. Lift is relative to the control's rate; the bar and the numbers under it are its 95% interval (Newcombe's score interval for the difference, divided by the control's rate) against zero. Chance to beat is the Bayesian probability that the variant's rate is higher, and risk is the rate you would lose on average by picking it if it is worse. When a goal's events carry a value, value per unit (units that never converted count as 0) is compared by Welch's t-test. Decide the sample before you start and read the result once it is reached: stopping as soon as p dips under 0.05 overstates wins. With several variants or goals, one of them crossing 0.05 by chance becomes likely, so treat the primary goal as the decision. Anonymous visitors count as a new unit each UTC day; send a distinctId for per-user results." }));
    }
    pieces.push(el("details", { class: "xhow" }, el("summary", { text: "How to assign variants in code" }), snippet(x)));
    detail.replaceChildren(...pieces);
  }

  main.replaceChildren(el("div", { class: "stack" },
    el("div", { style: "max-width:820px" },
      el("div", { class: "crumb", text: "Experiments" }),
      el("h1", { text: "Experiments" }),
      el("p", { class: "lede", text: "Compare variants of one change against your conversion goals. Define the experiment, assign variants in code with the SDK or the browser tracker, then start it; each bucket counts units and conversions per variant as events arrive and compares every variant with the control." })),
    el("section", { class: "panel", "aria-label": "Experiments" },
      el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "Experiments" }), count), el("span", { class: "wactions" }, picker, addBtn)),
      listBox, sheet.node),
    detail));
  readList();
}

/* ---------------- Alerts ---------------- */

function alertsPage(v, main) {
  const enc = encodeURIComponent;
  const buckets = shownBuckets(v).filter((b) => side.buckets.some((x) => x.name === b));
  if (!buckets.length) {
    main.replaceChildren(el("div", { class: "panel" }, el("p", { class: "empty", text: "No buckets in this view." })));
    return;
  }
  const seq = loadSeq;
  const wanted = new URLSearchParams((location.hash.split("?")[1] || "")).get("rule");
  let rows = [];
  let destinations = [];
  /* Until a destination list answers, email is treated as unavailable rather than as working. */
  let emailAvailable = false;
  /** Buckets whose destinations have loaded at least once, so the form shows all there are to choose from. */
  const destinationsLoaded = new Set();
  let editing = null;
  let editingDestination = null;
  let historyKey = "";
  let historyOpen = null;
  const count = el("span", { class: "s", text: "" });
  const rowsBox = el("div", {});
  const historyBox = el("section", { class: "panel", "aria-label": "Alert history", hidden: true });
  const msg = el("span", { class: "msg" });
  const previewBox = el("pre", { class: "apreview", hidden: true });
  const CONDITION_LABELS = {
    noData: "No data for the window",
    staleGauge: "Stale gauge (freshness monitor)",
    above: "Above threshold",
    below: "Below threshold",
    drop: "Percentage drop vs previous window",
    lowSuccessRate: "Low success rate",
  };

  const bucketSelect = el("select", { "aria-label": "Bucket" }, buckets.map((b) => el("option", { value: b, text: b })));
  const labelInput = el("input", { type: "text", maxlength: "80", required: true, placeholder: "Silent workers" });
  const eventInput = el("input", { type: "text", maxlength: "100", required: true, placeholder: "worker_heartbeat", list: "alert-event-names" });
  const namesList = el("datalist", { id: "alert-event-names" });
  const conditionSel = el("select", {}, Object.keys(CONDITION_LABELS).map((k) => el("option", { value: k, text: CONDITION_LABELS[k] })));
  const metricSel = el("select", {},
    el("option", { value: "total", text: "Total" }),
    el("option", { value: "valueSum", text: "Value sum" }),
    el("option", { value: "valueAvg", text: "Average value" }),
    el("option", { value: "lastValue", text: "Latest value (gauge)" }),
    el("option", { value: "successRate", text: "Success rate" }),
    el("option", { value: "ok", text: "Succeeded count" }),
    el("option", { value: "fail", text: "Failed count" }));
  const thresholdInput = el("input", { type: "number", step: "any", placeholder: "10" });
  const thresholdCaption = el("span", { text: "Threshold" });
  const windowInput = el("input", { type: "text", value: "15m", placeholder: "15m, 1h or 7d" });
  const minInput = el("input", { type: "number", min: "0", step: "1", value: "0" });
  const consecutiveInput = el("input", { type: "number", min: "1", step: "1", value: "1" });
  const cooldownInput = el("input", { type: "text", value: "5m", placeholder: "5m or 0m" });
  const filterInput = el("input", { type: "text", placeholder: '{"provider":"webshare"}' });
  const statusSel = el("select", {},
    el("option", { value: "all", text: "All events" }),
    el("option", { value: "ok", text: "Succeeded only" }),
    el("option", { value: "fail", text: "Failed only" }));

  /* Destinations are managed beside the rules: only redacted targets ever reach this page. */
  const destinationCount = el("span", { class: "s", text: "" });
  const destinationRowsBox = el("div", {});
  const dMsg = el("span", { class: "msg" });
  const dBucketSelect = el("select", { "aria-label": "Destination bucket" }, buckets.map((b) => el("option", { value: b, text: b })));
  const dEmailOption = el("option", { value: "email", text: "Email (not configured)", disabled: true });
  const dKindSel = el("select", {},
    el("option", { value: "webhook", text: "HTTPS webhook" }),
    el("option", { value: "telegram", text: "Telegram" }),
    el("option", { value: "slack", text: "Slack" }),
    dEmailOption);
  const dLabelInput = el("input", { type: "text", maxlength: "80", required: true, placeholder: "Operations" });
  const dUrlInput = el("input", { type: "url", placeholder: "https://hooks.example.com/opencounter" });
  const dSecretInput = el("input", { type: "password", autocomplete: "new-password", placeholder: "Signing secret" });
  const dTokenInput = el("input", { type: "password", autocomplete: "off", placeholder: "123456:…" });
  const dChatInput = el("input", { type: "text", placeholder: "-100… or @channel" });
  const dSlackInput = el("input", { type: "url", placeholder: "https://hooks.slack.com/services/…" });
  const dEmailInput = el("input", { type: "email", placeholder: "ops@example.com" });
  const dUrlLabel = el("label", {}, "Webhook URL", dUrlInput);
  const dSecretLabel = el("label", {}, "Signing secret", dSecretInput);
  const dTokenLabel = el("label", {}, "Bot token", dTokenInput);
  const dChatLabel = el("label", {}, "Chat or channel", dChatInput);
  const dSlackLabel = el("label", {}, "Slack webhook URL", dSlackInput);
  const dEmailLabel = el("label", {}, "Email recipient", dEmailInput);
  const destinationHelp = el("span", { class: "msg" });
  const syncDestinationFields = () => {
    if (!emailAvailable && !editingDestination && dKindSel.value === "email") dKindSel.value = "webhook";
    const kind = dKindSel.value;
    dUrlLabel.hidden = kind !== "webhook";
    dSecretLabel.hidden = kind !== "webhook";
    dTokenLabel.hidden = kind !== "telegram";
    dChatLabel.hidden = kind !== "telegram";
    dSlackLabel.hidden = kind !== "slack";
    dEmailLabel.hidden = kind !== "email";
    dEmailOption.disabled = !emailAvailable;
    dEmailOption.textContent = emailAvailable ? "Email" : "Email (not configured)";
    dEmailOption.title = emailAvailable ? "" : "Email needs the EMAIL binding and a valid ALERTS_EMAIL_FROM sender address.";
    destinationHelp.textContent = "Webhook endpoints must be public HTTPS and redirects are not followed. Slack and email content is escaped. Targets are shown here only redacted. " +
      (emailAvailable
        ? "Email uses the deployment's configured provider."
        : "Email is not configured: the deployment needs the EMAIL binding and a valid ALERTS_EMAIL_FROM sender address. Existing email destinations can still be edited or deleted.");
  };
  dKindSel.addEventListener("change", syncDestinationFields);
  const buildDestinationBody = () => {
    const label = dLabelInput.value.trim();
    if (!label) return "Give the destination a label.";
    const kind = dKindSel.value;
    if (kind === "webhook") {
      const url = dUrlInput.value.trim();
      if (!url && !editingDestination) return "Enter the HTTPS webhook URL.";
      const secret = dSecretInput.value;
      if (!secret && !editingDestination) return "Enter the webhook signing secret.";
      return { bucket: dBucketSelect.value, body: { kind, label, ...(url ? { url } : {}), ...(secret ? { secret } : {}) } };
    }
    if (kind === "telegram") {
      const botToken = dTokenInput.value.trim();
      const chatId = dChatInput.value.trim();
      if (!botToken && !editingDestination) return "Enter the Telegram bot token.";
      if (!chatId && !editingDestination) return "Enter the Telegram chat id or @channel username.";
      return { bucket: dBucketSelect.value, body: { kind, label, ...(chatId ? { chatId } : {}), ...(botToken ? { botToken } : {}) } };
    }
    if (kind === "slack") {
      const url = dSlackInput.value.trim();
      if (!url && !editingDestination) return "Enter the Slack incoming webhook URL.";
      return { bucket: dBucketSelect.value, body: { kind, label, ...(url ? { url } : {}) } };
    }
    if (!emailAvailable && !editingDestination) return "Email is not configured: the deployment needs the EMAIL binding and a valid ALERTS_EMAIL_FROM sender address.";
    const email = dEmailInput.value.trim();
    if (!email && !editingDestination) return "Enter the email recipient.";
    return { bucket: dBucketSelect.value, body: { kind, label, ...(email ? { email } : {}) } };
  };
  const closeDestinationForm = () => {
    editingDestination = null;
    destinationForm.hidden = true;
    addDestinationBtn.hidden = false;
    dMsg.className = "msg";
    dMsg.textContent = "";
  };
  const fillDestinationForm = (d) => {
    editingDestination = d && d.id ? d : null;
    dBucketSelect.value = d && d.bucket ? d.bucket : buckets[0];
    dBucketSelect.disabled = !!editingDestination;
    dKindSel.value = d && d.kind ? d.kind : "webhook";
    dKindSel.disabled = !!editingDestination;
    dLabelInput.value = d && d.label ? d.label : "";
    dUrlInput.value = "";
    dSecretInput.value = "";
    dTokenInput.value = "";
    dChatInput.value = "";
    dSlackInput.value = "";
    dEmailInput.value = "";
    syncDestinationFields();
    destinationForm.hidden = false;
    addDestinationBtn.hidden = true;
    saveDestinationBtn.textContent = editingDestination ? "Save destination" : "Add destination";
    dMsg.className = "msg";
    dMsg.textContent = editingDestination ? "Secrets and targets are never shown. Leave those fields empty to keep the current values." : "";
    dLabelInput.focus();
  };
  const saveDestinationBtn = el("button", { class: "btn primary small", type: "submit", text: "Add destination" });
  const destinationForm = el("form", { class: "mform", hidden: true, onsubmit: async (e) => {
    e.preventDefault();
    const built = buildDestinationBody();
    if (typeof built === "string") { dMsg.className = "msg bad"; dMsg.textContent = built; return; }
    saveDestinationBtn.disabled = true;
    dMsg.className = "msg";
    dMsg.textContent = "Saving…";
    try {
      if (editingDestination) await api("/v1/buckets/" + enc(editingDestination.bucket) + "/alerts/destinations/" + editingDestination.id, "PATCH", built.body);
      else await api("/v1/buckets/" + enc(built.bucket) + "/alerts/destinations", "POST", built.body);
      saveDestinationBtn.disabled = false;
      closeDestinationForm();
      await reload();
    } catch (x) {
      saveDestinationBtn.disabled = false;
      if (fail(x)) return;
      dMsg.className = "msg bad";
      dMsg.textContent = x.message;
    }
  } },
    el("div", { class: "two" }, el("label", {}, "Bucket", dBucketSelect), el("label", {}, "Kind", dKindSel)),
    el("label", {}, "Label", dLabelInput),
    el("div", { class: "two" }, dUrlLabel, dSecretLabel, dTokenLabel, dChatLabel, dSlackLabel, dEmailLabel),
    el("div", { class: "row" }, saveDestinationBtn, el("button", { class: "btn small", type: "button", text: "Cancel", onclick: closeDestinationForm }), dMsg),
    destinationHelp);

  const destinationRow = (d) => {
    const unconfiguredEmail = d.kind === "email" && !emailAvailable;
    const state = unconfiguredEmail ? "not configured" : d.status === "never_used" ? "not used" : d.status;
    const stateClass = unconfiguredEmail ? "" : d.status === "failing" ? "firing" : d.status === "ok" ? "healthy" : "";
    const detail = [
      d.kind + " · " + d.target,
      d.lastSuccessAt ? "last success " + stamp(Date.parse(d.lastSuccessAt)) : null,
      d.lastFailureAt ? "last failure " + stamp(Date.parse(d.lastFailureAt)) + (d.lastFailure ? " · " + d.lastFailure : "") : null,
    ].filter(Boolean).join(" · ");
    return el("div", { class: "arow" },
      el("div", { class: "an" }, el("b", { text: d.label }), el("span", { text: (buckets.length > 1 ? d.bucket + " · " : "") + detail })),
      el("span", { class: "astate " + stateClass, text: state }),
      el("div", { class: "ad" }, el("span", { text: d.lastDeliveryId ? "delivery " + d.lastDeliveryId : "no delivery yet" })),
      el("div", { class: "aacts" },
        el("button", { class: "btn small", type: "button", text: "Test", onclick: async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          try {
            const r = await api("/v1/buckets/" + enc(d.bucket) + "/alerts/destinations/" + d.id + "/test", "POST");
            await notice(r.ok ? "Test notification delivered (" + r.deliveryId + ")." : "Test delivery failed: " + (r.error || "unknown error") + ".");
            await reload();
          } catch (x) { if (!fail(x)) notice(x.message); }
          btn.disabled = false;
        } }),
        el("button", { class: "btn small", type: "button", text: "Edit", onclick: () => fillDestinationForm(d) }),
        el("button", { class: "btn small danger", type: "button", text: "Delete", onclick: async () => {
          if (!(await ask('Delete the destination "' + d.label + '" and remove it from every alert?', "Delete"))) return;
          try {
            await api("/v1/buckets/" + enc(d.bucket) + "/alerts/destinations/" + d.id, "DELETE");
            await reload();
          } catch (x) { if (!fail(x)) notice(x.message); }
        } })));
  };
  const addDestinationBtn = el("button", { class: "btn small", type: "button", text: "Add destination", onclick: () => fillDestinationForm(null) });

  const ruleDestBox = el("div", { class: "reach" });
  const currentRuleDestinations = () => [...ruleDestBox.querySelectorAll("input")].filter((x) => x.checked).map((x) => x.value);
  const renderRuleDestinations = (selected) => {
    const chosen = new Set(selected === undefined ? currentRuleDestinations() : selected || []);
    const list = destinations.filter((d) => d.bucket === bucketSelect.value);
    ruleDestBox.replaceChildren(...(list.length ? list.map((d) => {
      const input = el("input", { type: "checkbox", value: d.id });
      input.checked = chosen.has(d.id);
      const kind = d.kind === "email" && !emailAvailable ? "email (not configured)" : d.kind;
      return el("label", { class: "chk" }, input, el("span", { text: d.label + " · " + kind + " · " + d.target }));
    }) : [el("small", { text: "No destinations on this bucket yet. Add one below; without a selection the alert only records history." })]));
  };

  const fixedMetric = () => {
    const c = conditionSel.value;
    return c === "noData" ? "total" : c === "staleGauge" ? "lastValue" : c === "lowSuccessRate" ? "successRate" : null;
  };
  const syncFields = () => {
    const c = conditionSel.value;
    const fixed = fixedMetric();
    metricSel.disabled = !!fixed;
    if (fixed) metricSel.value = fixed;
    const noThreshold = c === "noData" || c === "staleGauge";
    thresholdInput.disabled = noThreshold;
    thresholdInput.parentNode.hidden = noThreshold;
    thresholdCaption.textContent = c === "lowSuccessRate" ? "Threshold (percent, 0–100; 20 means 20%)" : c === "drop" ? "Drop percent (above 0, up to 100)" : noThreshold ? "Threshold" : "Threshold value";
    filterInput.disabled = noThreshold;
    filterInput.parentNode.hidden = noThreshold;
    statusSel.parentNode.hidden = noThreshold || metricSel.value !== "total";
  };
  conditionSel.addEventListener("change", () => { syncFields(); previewBox.hidden = true; });
  metricSel.addEventListener("change", () => { syncFields(); previewBox.hidden = true; });
  conditionSel.value = "noData";
  bucketSelect.addEventListener("change", () => { loadNames(); if (!editing) renderRuleDestinations([]); });

  const fmtAlert = (r, value) => {
    if (value === null || value === undefined) return "—";
    if (r.condition === "lowSuccessRate") return fmt(value, "successRate");
    if (r.condition === "drop") return fmt(value, "total") + "%";
    if (r.condition === "noData" || r.condition === "staleGauge") return durationText(Math.max(0, Math.round(value)));
    return fmt(value, r.metric || "total");
  };
  const alertReason = (reason) =>
    reason === "raw_scan_limit_exceeded" || reason === "raw_scan_budget_exceeded" ? reason + "; use a shorter window" : reason;
  const ruleSummary = (r) => {
    let text = r.name + " · ";
    if (r.condition === "noData") text += "no data for " + durationText(r.windowMs);
    else if (r.condition === "staleGauge") text += "stale gauge";
    else {
      const cmp = r.condition === "above" ? "above " : r.condition === "below" ? "below " : r.condition === "drop" ? "drop at least " : "success below ";
      const threshold = r.condition === "lowSuccessRate" ? fmt(r.threshold, "successRate") : r.condition === "drop" ? fmt(r.threshold, "total") + "%" : fmt(r.threshold, r.metric);
      text += r.metric + " · " + cmp + threshold + " · " + durationText(r.windowMs);
      if (r.minSamples) text += " · " + r.minSamples + "+ samples";
      if (r.consecutiveViolations > 1) text += " · " + r.consecutiveViolations + " in a row";
      if (r.cooldownMs) text += " · cooldown " + durationText(r.cooldownMs);
      if (r.status !== "all") text += " · " + r.status + " only";
      if (Object.keys(r.where || {}).length) text += " · " + JSON.stringify(r.where);
    }
    return text;
  };

  const loadNames = async () => {
    try {
      const r = await api("/v1/buckets/" + enc(bucketSelect.value) + "/names?limit=100");
      namesList.replaceChildren(...r.names.map((n) => el("option", { value: n.name })));
    } catch (x) { soft(x); }
  };

  const buildBody = () => {
    const label = labelInput.value.trim();
    if (!label) return "Give the alert a label.";
    const name = eventInput.value.trim();
    if (!name) return "Enter the event name this alert watches.";
    const condition = conditionSel.value;
    const windowMs = durationValue(windowInput.value);
    if (windowMs === null || windowMs <= 0) return "Window must be a duration such as 15m, 1h or 7d.";
    const cdText = cooldownInput.value.trim();
    const cooldownMs = cdText === "" ? 0 : durationValue(cdText);
    if (cooldownMs === null) return "Cooldown must be a duration such as 5m, or 0m for none.";
    const minSamples = Number(minInput.value);
    if (!Number.isInteger(minSamples) || minSamples < 0) return "Minimum samples must be a whole number from 0 up.";
    const consecutiveViolations = Number(consecutiveInput.value);
    if (!Number.isInteger(consecutiveViolations) || consecutiveViolations < 1) return "Consecutive violations must be a whole number from 1 up.";
    const noThreshold = condition === "noData" || condition === "staleGauge";
    let threshold = null;
    if (!noThreshold) {
      if (thresholdInput.value.trim() === "") return "Enter a numeric threshold.";
      let raw = Number(thresholdInput.value);
      if (!Number.isFinite(raw)) return "Enter a numeric threshold.";
      if (condition === "lowSuccessRate") raw = raw / 100;
      threshold = raw;
    }
    let where = {};
    if (!noThreshold) {
      const text = filterInput.value.trim();
      if (text) {
        try {
          const parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return 'Filter must be a JSON object of property values such as {"plan":"pro"}.';
          where = parsed;
        } catch (x) { return 'Filter must be valid JSON such as {"plan":"pro"}, or empty for no property filter.'; }
      }
    }
    const metric = fixedMetric() || metricSel.value;
    const status = noThreshold || metric !== "total" ? "all" : statusSel.value;
    const destinationIds = currentRuleDestinations();
    // If the destination list has not loaded, keep existing selections rather than silently clearing them.
    if (editing && !destinationsLoaded.has(editing.bucket)) destinationIds.push(...(editing.destinationIds || []));
    return { bucket: bucketSelect.value, body: { label, name, metric, condition, threshold, windowMs, minSamples, consecutiveViolations, cooldownMs, where, status, destinationIds } };
  };

  const closeForm = () => {
    editing = null;
    form.hidden = true;
    addBtn.hidden = false;
    previewBox.hidden = true;
    msg.className = "msg";
    msg.textContent = "";
  };
  const fillForm = (r) => {
    editing = r && r.id ? r : null;
    bucketSelect.value = r.bucket || buckets[0];
    bucketSelect.disabled = !!editing;
    labelInput.value = r.label || "";
    eventInput.value = r.name || "";
    conditionSel.value = r.condition || "noData";
    metricSel.value = r.metric || "total";
    thresholdInput.value = r.threshold === null || r.threshold === undefined ? "" : String(r.condition === "lowSuccessRate" ? Math.round(r.threshold * 100000) / 1000 : r.threshold);
    windowInput.value = durationText(r.windowMs || 15 * 60000);
    minInput.value = String(r.minSamples === undefined ? 0 : r.minSamples);
    consecutiveInput.value = String(r.consecutiveViolations === undefined ? 1 : r.consecutiveViolations);
    cooldownInput.value = durationText(r.cooldownMs === undefined ? 5 * 60000 : r.cooldownMs);
    filterInput.value = r.where && Object.keys(r.where).length ? JSON.stringify(r.where) : "";
    statusSel.value = r.status || "all";
    renderRuleDestinations(r.destinationIds || []);
    syncFields();
    previewBox.hidden = true;
    msg.className = "msg";
    msg.textContent = "";
    form.hidden = false;
    addBtn.hidden = true;
    saveBtn.textContent = editing ? "Save alert" : "Add alert";
    loadNames();
    labelInput.focus();
  };
  const openNew = () => fillForm({ bucket: bucketSelect.value || buckets[0], condition: "noData", metric: "total", windowMs: 15 * 60000, minSamples: 0, consecutiveViolations: 1, cooldownMs: 5 * 60000, where: {}, status: "all" });
  const openEdit = (r) => {
    fillForm(r);
    form.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };

  const previewBtn = el("button", { class: "btn small", type: "button", text: "Preview", onclick: async () => {
    const built = buildBody();
    if (typeof built === "string") { msg.className = "msg bad"; msg.textContent = built; return; }
    previewBtn.disabled = true;
    msg.className = "msg";
    msg.textContent = "Checking…";
    try {
      const r = await api("/v1/buckets/" + enc(built.bucket) + "/alerts/preview", "POST", built.body);
      const e = r.evaluation;
      const word = e.outcome === "violation" ? "would violate" : e.outcome === "ok" ? "healthy" : "cannot decide";
      let line = "Preview: " + word + " · observed " + fmtAlert(r.rule, e.observedValue) + " · threshold " + fmtAlert(r.rule, e.threshold);
      if (e.sampleCount !== null && e.sampleCount !== undefined) line += " · samples " + e.sampleCount;
      if (e.reason) line += " · " + alertReason(e.reason);
      previewBox.textContent = line;
      previewBox.hidden = false;
      msg.textContent = "";
    } catch (x) {
      if (fail(x)) return;
      msg.className = "msg bad";
      msg.textContent = x.message;
    }
    previewBtn.disabled = false;
  } });

  const saveBtn = el("button", { class: "btn primary small", type: "submit", text: "Add alert" });
  const form = el("form", { class: "mform", hidden: true, onsubmit: async (e) => {
    e.preventDefault();
    const built = buildBody();
    if (typeof built === "string") { msg.className = "msg bad"; msg.textContent = built; return; }
    saveBtn.disabled = true;
    msg.className = "msg";
    msg.textContent = "Saving…";
    try {
      if (editing) await api("/v1/buckets/" + enc(editing.bucket) + "/alerts/" + editing.id, "PATCH", built.body);
      else await api("/v1/buckets/" + enc(built.bucket) + "/alerts", "POST", built.body);
      saveBtn.disabled = false;
      closeForm();
      await reload();
    } catch (x) {
      saveBtn.disabled = false;
      if (fail(x)) return;
      msg.className = "msg bad";
      msg.textContent = x.message;
    }
  } },
    el("label", {}, "Bucket", bucketSelect),
    el("div", { class: "two" }, el("label", {}, "Label", labelInput), el("label", {}, "Event", eventInput)),
    namesList,
    el("div", { class: "two" }, el("label", {}, "Condition", conditionSel), el("label", {}, "Metric", metricSel)),
    el("div", { class: "two" }, el("label", {}, thresholdCaption, thresholdInput), el("label", {}, "Window", windowInput)),
    el("div", { class: "two" }, el("label", {}, "Minimum samples", minInput), el("label", {}, "Consecutive violations", consecutiveInput)),
    el("div", { class: "two" }, el("label", {}, "Cooldown", cooldownInput), el("label", {}, "Outcome filter", statusSel)),
    el("label", {}, "Property filter (optional JSON object)", filterInput),
    el("div", { class: "fl" }, "Notify", ruleDestBox),
    previewBox,
    el("div", { class: "row" }, saveBtn, previewBtn, el("button", { class: "btn small", type: "button", text: "Cancel", onclick: closeForm }), msg),
    el("span", { class: "msg", text: "Condition noData watches silence for the event; staleGauge uses its freshness monitor. Thresholds use the metric's units, except lowSuccessRate and drop which take percentages. Property filters read raw events, so only as far back as raw events are kept." }));

  const showHistory = async (r) => {
    historyKey = r.bucket + ":" + r.id;
    historyOpen = r;
    historyBox.hidden = false;
    historyBox.replaceChildren(el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "History · " + r.label }), el("span", { class: "s", text: r.name })),
      el("button", { class: "btn small", type: "button", text: "Close", onclick: () => { historyBox.hidden = true; historyKey = ""; historyOpen = null; } })),
      el("p", { class: "empty", text: "Loading…" }));
    try {
      const [tr, inc] = await Promise.all([
        api("/v1/buckets/" + enc(r.bucket) + "/alerts/transitions?ruleId=" + enc(r.id) + "&limit=50"),
        api("/v1/buckets/" + enc(r.bucket) + "/alerts/incidents?ruleId=" + enc(r.id) + "&limit=20"),
      ]);
      if (seq !== loadSeq) return;
      const lines = [];
      if (inc.incidents.length) {
        lines.push(el("div", { class: "ah", text: "Incidents (newest first)" }));
        for (const i of inc.incidents) {
          lines.push(el("div", { text: (i.status === "firing" ? "open" : "recovered") + " · " + i.id + " · started " + stamp(Date.parse(i.startedAt)) + (i.recoveredAt ? " · recovered " + stamp(Date.parse(i.recoveredAt)) : "") }));
        }
      }
      lines.push(el("div", { class: "ah", text: "Transitions (newest first)" }));
      if (!tr.transitions.length) lines.push(el("div", { class: "msg", text: "No transitions yet." }));
      for (const t of tr.transitions) {
        lines.push(el("div", { text: stamp(Date.parse(t.timestamp)) + " · " + t.kind + (t.incidentId ? " · " + t.incidentId : "") + " · observed " + fmtAlert(t.rule, t.observedValue) + " · threshold " + fmtAlert(t.rule, t.threshold) + " · event " + t.eventId }));
      }
      historyBox.replaceChildren(
        el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "History · " + r.label }), el("span", { class: "s", text: r.name })),
          el("button", { class: "btn small", type: "button", text: "Close", onclick: () => { historyBox.hidden = true; historyKey = ""; historyOpen = null; } })),
        el("div", { class: "atrans" }, ...lines));
      historyBox.scrollIntoView({ block: "nearest", behavior: "smooth" });
    } catch (x) {
      if (seq !== loadSeq) return;
      if (fail(x)) return;
      historyBox.replaceChildren(el("p", { class: "empty err", text: x.message }));
    }
  };

  const alertRow = (r) => {
    const stateClass = r.paused ? "" : r.state;
    const summary = ruleSummary(r);
    const previous = r.lastEvaluatedAt ? "checked " + stamp(Date.parse(r.lastEvaluatedAt)) + (r.lastObservedValue !== null ? " · observed " + fmtAlert(r, r.lastObservedValue) : "") : "not checked yet";
    const row = el("div", { class: "arow" },
      el("div", { class: "an" }, el("b", { text: r.label }), el("span", { text: (buckets.length > 1 ? r.bucket + " · " : "") + summary })),
      el("span", { class: "astate " + stateClass, text: r.paused ? "paused" : r.state }),
      el("div", { class: "ad" }, el("span", { text: previous }), r.incidentId ? el("span", { text: "incident " + r.incidentId }) : null, r.lastError ? el("span", { text: "last note: " + alertReason(r.lastError) }) : null),
      el("div", { class: "aacts" },
        el("button", { class: "btn small", type: "button", text: "Edit", onclick: () => openEdit(r) }),
        el("button", { class: "btn small", type: "button", text: r.paused ? "Resume" : "Pause", onclick: async () => {
          try {
            await api("/v1/buckets/" + enc(r.bucket) + "/alerts/" + r.id + "/" + (r.paused ? "resume" : "pause"), "POST");
            await reload();
          } catch (x) { if (!fail(x)) notice(x.message); }
        } }),
        el("button", { class: "btn small", type: "button", text: "History", onclick: () => showHistory(r) }),
        el("button", { class: "btn small danger", type: "button", text: "Delete", onclick: async () => {
          if (!(await ask('Delete the alert "' + r.label + '" and its history?', "Delete"))) return;
          try {
            await api("/v1/buckets/" + enc(r.bucket) + "/alerts/" + r.id, "DELETE");
            if (historyOpen && historyOpen.id === r.id) { historyBox.hidden = true; historyKey = ""; historyOpen = null; }
            await reload();
          } catch (x) { if (!fail(x)) notice(x.message); }
        } })));
    return row;
  };

  const addBtn = el("button", { class: "btn small", type: "button", text: "Add alert", onclick: openNew });
  const reload = async () => {
    try {
      const [lists, destinationLists] = await Promise.all([
        Promise.all(buckets.map((b) =>
          api("/v1/buckets/" + enc(b) + "/alerts").then((r) => r.alerts.map((x) => Object.assign({}, x, { bucket: b })), (x) => { soft(x); return []; }))),
        Promise.all(buckets.map((b) =>
          api("/v1/buckets/" + enc(b) + "/alerts/destinations").then((r) => ({
            emailAvailable: r.emailAvailable === true,
            items: r.destinations.map((x) => Object.assign({}, x, { bucket: b })),
          }), (x) => { soft(x); return null; }))),
      ]);
      if (seq !== loadSeq) return;
      rows = lists.flat();
      // The open form only had a saved selection to show once its bucket's list is there.
      const firstList = editing && !destinationsLoaded.has(editing.bucket);
      // A list that fails to refresh keeps what was shown before, but availability does not
      // optimistically stay true: without a fresh answer the form must not offer email as working.
      emailAvailable = destinationLists.some((list) => list && list.emailAvailable);
      syncDestinationFields();
      destinations = destinationLists.flatMap((list, i) => list ? list.items : destinations.filter((d) => d.bucket === buckets[i]));
      destinationLists.forEach((list, i) => { if (list) destinationsLoaded.add(buckets[i]); });
      rows.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
      destinations.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
      count.textContent = String(rows.length);
      destinationCount.textContent = String(destinations.length);
      destinationRowsBox.replaceChildren(...(destinations.length ? destinations.map(destinationRow) : [el("p", { class: "empty", style: "padding:12px 18px", text: "No destinations yet. Add a webhook, Telegram, Slack or email destination, test it, then select it on alert rules." })]));
      rowsBox.replaceChildren(...(rows.length ? rows.map(alertRow) : [el("p", { class: "empty", style: "padding:12px 18px", text: "No alerts yet. Add one to watch for silence, stale gauges, thresholds, drops or low success rates." })]));
      if (!form.hidden) renderRuleDestinations(firstList ? editing.destinationIds : undefined);
      if (wanted && !historyKey && !historyOpen) {
        const hit = rows.find((r) => r.id === wanted);
        if (hit) showHistory(hit);
      }
    } catch (x) {
      if (seq !== loadSeq) return;
      if (!fail(x)) notice(x.message);
    }
  };

  main.replaceChildren(el("div", { class: "stack" },
    el("div", { style: "max-width:820px" },
      el("div", { class: "crumb", text: "Alerts" }),
      el("h1", { text: "Alerts" }),
      el("p", { class: "lede", text: "Watch an event for silence, stale gauge readings, values above or below a threshold, a percentage drop from the previous equal window, or a low success rate. Rules are evaluated by each bucket's alarm even when no new events arrive; each incident fires once and recovers once, and selected destinations receive signed webhooks, Telegram, Slack or email messages with retries." })),
    el("section", { class: "panel", "aria-label": "Alert destinations" },
      el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "Destinations" }), destinationCount), addDestinationBtn),
      destinationRowsBox, destinationForm),
    el("section", { class: "panel", "aria-label": "Alerts" },
      el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "Alert rules" }), count), addBtn),
      rowsBox, form),
    historyBox));
  syncFields();
  reload();
}

/* ---------------- Marks ---------------- */

/**
 * The marks of the range, newest first, and a form to add one. A mark notes what was done at a
 * point in time (a release, a config change) and shows on the chart as a dashed line.
 */
/** Set while a bucket's stats are on screen: opens the stat form with an event and filters filled in. */
let pinStat = null;

/** How a property value is typed into the stat form: strings as they are, other values as JSON. */
function propText(x) { return typeof x === "string" ? x : JSON.stringify(x); }
/** "event · key=value · …", naming what a stat would count. */
function whereText(name, where) { return [name].concat(where.map((w) => w.key + "=" + (w.value === null ? "(not set)" : propText(w.value)))).join(" · "); }


const CHART_COLORS = ["#12A36E", "#E5533D", "#5B7BE0", "#7C5CE0", "#C98E1C", "#168C8C", "#D66AA5", "#6E7873"];
const CHART_METRICS = [
  ["total", "Total"],
  ["ok", "Succeeded"],
  ["fail", "Failed"],
  ["successRate", "Success rate"],
  ["valueAvg", "Average value"],
  ["valueSum", "Value sum"],
  ["lastValue", "Latest value"],
];
const CHART_NAME_RE = /^(?:[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,99}|\$pv)$/;
const CHART_PROP_RE = /^[A-Za-z0-9_-]{1,50}$/;
const CHART_REFRESH_MS = 5000;

function chartUnit(metric) {
  if (metric === "total" || metric === "ok" || metric === "fail") return "events";
  if (metric === "successRate") return "rate";
  return metric;
}
function chartBaseColor(s, index) {
  return s.color ? "#" + s.color : CHART_COLORS[index % CHART_COLORS.length];
}
function shadeColor(hex, index) {
  if (!index) return hex;
  const n = parseInt(hex.slice(1), 16);
  const amount = [0, 34, 62, -28, -48][index % 5];
  const target = amount > 0 ? 255 : 0;
  const mix = Math.abs(amount) / 100;
  const part = (shift) => {
    const v = (n >> shift) & 255;
    return Math.round(v + (target - v) * mix).toString(16).padStart(2, "0");
  };
  return "#" + part(16) + part(8) + part(0);
}
function chartColor(s, index) {
  const g = /g(\d+)$/.exec(s.key || "");
  return shadeColor(chartBaseColor(s, index), g ? Number(g[1]) : 0);
}
function chartPointStep(data) {
  const pts = data.series[0] && data.series[0].points;
  if (pts && pts.length > 1) return Date.parse(pts[1].start) - Date.parse(pts[0].start);
  return { "5m": 300000, "15m": 900000, "30m": 1800000, "1h": 3600000, "1d": 86400000 }[data.interval] || 300000;
}
function chartTick(v, unit) {
  if (unit === "rate") return Math.round(v * 100) + "%";
  return fmt(v, "total");
}
function chartTime(t, span) {
  const d = new Date(t);
  return span <= 864e5 ? two(d.getHours()) + ":" + two(d.getMinutes()) : two(d.getMonth() + 1) + "-" + two(d.getDate());
}
function chartSeriesQuery(spec) {
  const parts = [spec.name, spec.metric];
  for (const [k, v] of Object.entries(spec.where || {})) parts.push(k + "=" + propText(v));
  if (spec.status !== "all") parts.push(spec.status);
  if (spec.groupBy) parts.push("by " + spec.groupBy + " top " + spec.topN);
  parts.push(spec.axis + " axis");
  return parts.join(" · ");
}

/** The smallest round whole number that is at least v: 1-6 or 8 times a power of ten. */
function wholeStep(v) {
  const base = Math.pow(10, Math.max(0, Math.floor(Math.log10(Math.max(1, v)))));
  return ([1, 2, 3, 4, 5, 6, 8].find((m) => m * base >= v) || 10) * base;
}

function drawSavedChart(host, ch, hidden, marks) {
  const data = ch.data;
  const all = data.series || [];
  const visible = all.filter((s) => !hidden.has(s.key));
  host.replaceChildren();
  if (!all.length) {
    host.append(el("p", { class: "empty", text: "No data in this range." }));
    return;
  }
  if (!visible.length) {
    host.append(el("p", { class: "empty", text: "All series are hidden." }));
    return;
  }
  const pts = all[0].points || [];
  const n = pts.length;
  if (!n) {
    host.append(el("p", { class: "empty", text: "No data in this range." }));
    return;
  }
  const width = Math.max(320, Math.floor(host.clientWidth || 720));
  const height = width < 520 ? 220 : 260;
  const hasLeft = visible.some((s) => s.axis === "left");
  const hasRight = visible.some((s) => s.axis === "right");
  const both = hasLeft && hasRight;
  const axisW = width < 460 ? 42 : 52;
  const ml = hasLeft ? axisW : 14;
  const mr = hasRight ? axisW : 14;
  const mt = 10;
  const mb = 30;
  const iw = Math.max(10, width - ml - mr);
  const ih = height - mt - mb;
  const times = pts.map((p) => Date.parse(p.start));
  const step = chartPointStep(data);
  const x = (i) => ml + ((i + 0.5) / n) * iw;
  const atTime = (t) => ml + ((t - times[0]) / (times[n - 1] + step - times[0])) * iw;

  const stacked = ch.kind === "bar";
  const axisValues = { left: [], right: [] };
  for (const s of visible) {
    for (const p of s.points) if (p.value !== null && p.value !== undefined) axisValues[s.axis].push(p.value);
  }
  if (stacked) {
    for (const axis of ["left", "right"]) {
      const rows = visible.filter((s) => s.axis === axis);
      for (let i = 0; i < n; i++) {
        let pos = 0, neg = 0;
        for (const s of rows) {
          const v = s.points[i] && s.points[i].value;
          if (v > 0) pos += v;
          else if (v < 0) neg += v;
        }
        if (pos) axisValues[axis].push(pos);
        if (neg) axisValues[axis].push(neg);
      }
    }
  }
  const domains = {};
  const units = {};
  for (const axis of ["left", "right"]) {
    const rows = visible.filter((s) => s.axis === axis);
    units[axis] = [...new Set(rows.map((s) => s.unit))];
    let lo = Math.min(0, ...axisValues[axis]);
    let hi = Math.max(0, ...axisValues[axis]);
    if (units[axis].length === 1 && units[axis][0] === "rate") { lo = 0; hi = 1; }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0; hi = 1; }
    // A count can only be whole, so its axis goes up from zero in three whole steps.
    const counts = units[axis].length === 1 && (units[axis][0] === "count" || units[axis][0] === "events") && lo === 0;
    if (lo === hi) { if (!counts) lo -= 1; hi += 1; }
    if (counts) hi = 3 * wholeStep(hi / 3);
    else {
      const pad = (hi - lo) * 0.06;
      hi += pad;
      if (lo < 0) lo -= pad;
    }
    domains[axis] = [lo, hi];
  }
  const y = (v, axis) => {
    const [lo, hi] = domains[axis];
    return mt + ((hi - v) / (hi - lo)) * ih;
  };
  const s = svg("svg", { class: "chsvg", width, height, viewBox: "0 0 " + width + " " + height, role: "img", "aria-label": ch.title });
  s.style.height = height + "px";

  const gridAxis = hasLeft ? "left" : "right";
  for (let k = 0; k <= 3; k++) {
    const [lo, hi] = domains[gridAxis];
    const v = lo + ((hi - lo) * k) / 3;
    const yy = y(v, gridAxis);
    s.append(svg("line", { class: k === 0 && lo === 0 ? "chzero" : "chgrid", x1: ml, x2: width - mr, y1: yy, y2: yy }));
    if (hasLeft) s.append(svg("text", { class: "chaxis", x: ml - 7, y: yy + 3, "text-anchor": "end" }, chartTick(v, units.left[0])));
    if (hasRight) {
      const [rlo, rhi] = domains.right;
      const rv = rlo + ((rhi - rlo) * k) / 3;
      s.append(svg("text", { class: "chaxis", x: width - mr + 7, y: y(rv, "right") + 3, "text-anchor": "start" }, chartTick(rv, units.right[0])));
    }
  }
  const span = Date.parse(data.to) - Date.parse(data.from);
  const labelAt = [0, Math.floor((n - 1) / 2), n - 1];
  labelAt.forEach((i, j) => {
    const anchor = j === 0 ? "start" : j === 1 ? "middle" : "end";
    const xx = j === 0 ? ml : j === 1 ? x(i) : width - mr;
    s.append(svg("text", { class: "chaxis", x: xx, y: height - 9, "text-anchor": anchor }, chartTime(times[i], span)));
  });
  if (hasLeft && units.left.length) s.append(svg("text", { class: "chaxis", x: ml, y: 8 }, units.left.join("/")));
  if (hasRight && units.right.length) s.append(svg("text", { class: "chaxis", x: width - mr, y: 8, "text-anchor": "end" }, units.right.join("/")));

  const drawn = visible;
  if (stacked) {
    const slotW = iw / n;
    const totalW = Math.min(22, slotW * 0.68);
    for (const axis of ["left", "right"]) {
      const rows = drawn.filter((sr) => sr.axis === axis);
      if (!rows.length) continue;
      const pos = Array(n).fill(0);
      const neg = Array(n).fill(0);
      const bw = both ? totalW * 0.45 : totalW;
      const shift = both ? (axis === "left" ? -totalW * 0.25 : totalW * 0.25) : 0;
      rows.forEach((sr, si) => {
        const color = chartColor(sr, all.indexOf(sr));
        for (let i = 0; i < n; i++) {
          const v = sr.points[i] && sr.points[i].value;
          if (v === null || v === undefined || v === 0) continue;
          const base = v > 0 ? pos[i] : neg[i];
          const next = base + v;
          if (v > 0) pos[i] = next; else neg[i] = next;
          const y0 = y(base, axis);
          const y1 = y(next, axis);
          s.append(svg("rect", { x: x(i) + shift - bw / 2, y: Math.min(y0, y1), width: bw, height: Math.max(1, Math.abs(y0 - y1)), fill: color, opacity: 0.84 }));
        }
      });
    }
  } else {
    drawn.forEach((sr) => {
      const color = chartColor(sr, all.indexOf(sr));
      let d = "";
      let open = false;
      sr.points.forEach((p, i) => {
        if (p.value === null || p.value === undefined) { open = false; return; }
        d += (open ? " L" : "M") + x(i).toFixed(2) + " " + y(p.value, sr.axis).toFixed(2);
        open = true;
      });
      if (d) s.append(svg("path", { d, fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    });
  }

  for (const m of marks || []) {
    const t = Date.parse(m.at);
    if (t < times[0] || t >= times[n - 1] + step) continue;
    s.append(svg("line", { class: "chmark", x1: atTime(t), x2: atTime(t), y1: mt, y2: mt + ih }));
  }

  for (let i = 0; i < n; i++) {
    const hit = svg("rect", { class: "chhit", x: ml + (i / n) * iw, y: mt, width: iw / n, height: ih });
    const rows = drawn.map((sr) => {
      const p = sr.points[i] || {};
      return [chartColor(sr, all.indexOf(sr)), sr.label, p.value === null || p.value === undefined ? "gap" : fmt(p.value, sr.metric)];
    });
    const end = times[i] + step;
    const here = (marks || []).filter((m) => {
      const t = Date.parse(m.at);
      return t >= times[i] && t < end;
    });
    const notes = [];
    for (const m of here) notes.push("Mark: " + m.title);
    if (drawn.some((sr) => sr.limitedFrom && Date.parse(sr.limitedFrom) > times[i])) notes.push("Before raw-event retention for a filtered series");
    tip(hit, { head: stamp(times[i]), rows, notes });
    s.append(hit);
  }
  host.append(s);
}

function chartsSection(root, eventNames, current, initiallyReadOnly, marks) {
  const panel = el("section", { class: "panel chartp", "aria-label": "Charts" });
  const sub = el("span", { class: "s" });
  const list = el("div", {});
  let configs = [];
  let charts = [];
  // Unknown until the configurations answer; a read key never sees an edit button first.
  let access = "read";
  let loadError = "";
  let editing = null;
  let formOpen = false;
  const redraws = new Set();
  const hiddenByChart = new Map();

  const readOnly = () => initiallyReadOnly || access === "read";
  const addBtn = el("button", { class: "btn small", type: "button", text: "Add chart", onclick: () => openForm(null) });
  const head = el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "Charts" }), sub), addBtn);

  const metricPick = (value, oninput) => {
    const pick = el("select", {}, CHART_METRICS.map(([v, text]) => el("option", { value: v, text })));
    pick.value = value;
    pick.addEventListener("input", () => oninput(pick.value));
    return pick;
  };
  const smallPick = (options, value, oninput) => {
    const pick = el("select", {}, options.map(([v, text]) => el("option", { value: v, text })));
    pick.value = value;
    pick.addEventListener("input", () => oninput(pick.value));
    return pick;
  };

  let rows = [];
  const rowsBox = el("div", {});
  const msg = el("span", { class: "msg" });
  const titleInput = el("input", { type: "text", maxlength: "80", required: true, placeholder: "Webshare overview" });
  const kindInput = smallPick([["line", "Lines"], ["bar", "Stacked bars"]], "line", () => {});
  const saveBtn = el("button", { class: "btn primary small", type: "submit", text: "Save chart" });
  const delBtn = el("button", { class: "btn small danger", type: "button", text: "Delete", onclick: async () => {
    if (!editing || !(await ask("Delete the chart “" + editing.title + "”?", "Delete"))) return;
    saveBtn.disabled = true;
    try {
      await api(root + "/charts/" + editing.id, "DELETE");
      closeForm();
      await refresh(true);
    } catch (x) {
      if (!fail(x)) { msg.className = "msg bad"; msg.textContent = x.message; }
    }
    saveBtn.disabled = false;
  } });

  const renderRows = () => {
    rowsBox.replaceChildren(...rows.map((r, i) => {
      const dlId = "ch-event-names";
      const name = el("input", { type: "text", list: dlId, value: r.name, placeholder: "event name", required: true });
      name.addEventListener("input", () => { r.name = name.value.trim(); });
      const label = el("input", { type: "text", value: r.label, maxlength: "80", placeholder: "label (optional)" });
      label.addEventListener("input", () => { r.label = label.value; });
      const color = el("input", { type: "text", value: r.color, maxlength: "7", placeholder: "color" });
      color.addEventListener("input", () => { r.color = color.value.trim(); });
      const group = el("input", { type: "text", value: r.groupBy, maxlength: "50", placeholder: "group prop" });
      group.addEventListener("input", () => { r.groupBy = group.value.trim(); });
      const topN = el("input", { type: "number", min: "1", max: "5", step: "1", value: String(r.topN) });
      topN.addEventListener("input", () => { r.topN = Number(topN.value); });
      const where = el("input", { type: "text", value: r.where, placeholder: '{"provider":"webshare"}' });
      where.addEventListener("input", () => { r.where = where.value.trim(); });
      const drop = el("button", { type: "button", class: "btn small x", text: "Remove", disabled: rows.length === 1, onclick: () => { rows.splice(i, 1); renderRows(); } });
      return el("div", { class: "cser" },
        el("label", { class: "w2" }, "Event", name),
        el("label", {}, "Metric", metricPick(r.metric, (v) => { r.metric = v; })),
        el("label", {}, "Outcome", smallPick([["all", "all"], ["ok", "ok"], ["fail", "fail"], ["none", "no status"]], r.status, (v) => { r.status = v; })),
        el("label", {}, "Label", label),
        el("label", {}, "Color", color),
        el("label", {}, "Axis", smallPick([["left", "left"], ["right", "right"]], r.axis, (v) => { r.axis = v; })),
        el("label", {}, "Group by", group),
        el("label", {}, "Top N", topN),
        el("label", { class: "w2 wh1" }, "Filters JSON", where),
        drop,
        el("span", { class: "hint", text: "Color is optional hex such as 12a36e. Filters are a JSON object of exact property values. Group by splits a series into its top property values." }));
    }));
  };

  const blankRow = () => ({ name: "", metric: "total", status: "all", label: "", color: "", axis: "left", groupBy: "", topN: 3, where: "" });
  const fillForm = (ch) => {
    titleInput.value = ch ? ch.title : "";
    kindInput.value = ch ? ch.kind : "line";
    rows = ch ? ch.series.map((sr) => ({
      name: sr.name,
      metric: sr.metric,
      status: sr.status,
      label: sr.label || "",
      color: sr.color || "",
      axis: sr.axis,
      groupBy: sr.groupBy || "",
      topN: sr.topN,
      where: Object.keys(sr.where || {}).length ? JSON.stringify(sr.where) : "",
    })) : [blankRow()];
    renderRows();
    msg.className = "msg";
    msg.textContent = "";
    delBtn.hidden = !ch;
  };
  const form = el("form", { class: "mform chform", hidden: true, onsubmit: (e) => {
    e.preventDefault();
    const out = [];
    for (const [i, r] of rows.entries()) {
      if (!CHART_NAME_RE.test(r.name)) { msg.className = "msg bad"; msg.textContent = "Series " + (i + 1) + " needs a valid event name."; return; }
      let filters = {};
      if (r.where) {
        try { filters = JSON.parse(r.where); } catch { msg.className = "msg bad"; msg.textContent = "Series " + (i + 1) + " filters must be valid JSON."; return; }
        if (!filters || typeof filters !== "object" || Array.isArray(filters) || Object.keys(filters).length > 3) {
          msg.className = "msg bad"; msg.textContent = "Series " + (i + 1) + " filters must be an object of at most 3 properties."; return;
        }
        for (const [k, v] of Object.entries(filters)) {
          const okType = v === null || typeof v === "boolean" || typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
          if (!CHART_PROP_RE.test(k) || !okType) { msg.className = "msg bad"; msg.textContent = "Series " + (i + 1) + " has an invalid property filter."; return; }
        }
      }
      const color = r.color.replace(/^#/, "").toLowerCase();
      if (color && !/^[0-9a-f]{6}$/.test(color)) { msg.className = "msg bad"; msg.textContent = "Series " + (i + 1) + " color must be 6 hex digits."; return; }
      if (r.groupBy && !CHART_PROP_RE.test(r.groupBy)) { msg.className = "msg bad"; msg.textContent = "Series " + (i + 1) + " group property is invalid."; return; }
      if (!Number.isInteger(r.topN) || r.topN < 1 || r.topN > 5) { msg.className = "msg bad"; msg.textContent = "Series " + (i + 1) + " top N must be 1 to 5."; return; }
      out.push({
        name: r.name,
        metric: r.metric,
        where: filters,
        status: r.status,
        label: r.label.trim() || null,
        color: color || null,
        axis: r.axis,
        groupBy: r.groupBy || null,
        topN: r.topN,
      });
    }
    if (!out.length || out.length > 8) { msg.className = "msg bad"; msg.textContent = "A chart needs 1 to 8 series."; return; }
    if (kindInput.value === "bar") {
      for (const axis of ["left", "right"]) {
        if (new Set(out.filter((r) => r.axis === axis).map((r) => chartUnit(r.metric))).size > 1) {
          msg.className = "msg bad"; msg.textContent = "Stacked bars on the " + axis + " axis must use compatible units. Move one series to the other axis."; return;
        }
      }
    }
    const body = { title: titleInput.value.trim(), kind: kindInput.value, series: out };
    if (!body.title) { msg.className = "msg bad"; msg.textContent = "Name the chart."; return; }
    saveBtn.disabled = true;
    msg.className = "msg";
    msg.textContent = "Saving…";
    api(editing ? root + "/charts/" + editing.id : root + "/charts", editing ? "PUT" : "POST", body).then(async () => {
      closeForm();
      await refresh(true);
    }).catch((x) => {
      if (!fail(x)) { msg.className = "msg bad"; msg.textContent = x.message; }
    }).finally(() => { saveBtn.disabled = false; });
  } },
    el("div", { class: "two" }, el("label", {}, "Chart name", titleInput), el("label", {}, "Draw as", kindInput)),
    rowsBox,
    el("div", {}, el("button", { type: "button", class: "linkbtn", text: "+ Add a series", disabled: false, onclick: () => { if (rows.length < 8) { rows.push(blankRow()); renderRows(); } } })),
    el("div", { class: "row" }, saveBtn, el("button", { class: "btn small", type: "button", text: "Cancel", onclick: closeForm }), delBtn, msg),
    el("span", { class: "msg", text: "All series share the range, timezone and resolution shown above. Filters and property groups use raw events, so older slots stay empty where raw events are no longer kept." }));
  const datalist = el("datalist", { id: "ch-event-names" });
  const sheet = sideSheet(form, () => closeForm(), true);

  function openForm(ch) {
    editing = ch;
    formOpen = true;
    fillForm(ch);
    datalist.replaceChildren(...eventNames().map((name) => el("option", { value: name })));
    sheet.open(ch ? "Edit chart" : "Add chart");
    addBtn.hidden = true;
    drawList();
    titleInput.focus();
  }
  function closeForm() {
    editing = null;
    formOpen = false;
    sheet.close();
    addBtn.hidden = readOnly();
    drawList();
  }

  const inspect = (ch) => {
    const items = ch.series.map((sr, i) => el("div", { class: "link" },
      el("div", { class: "w" }, el("span", { class: "t", text: (sr.label || sr.name) }), el("span", { class: "d", text: chartSeriesQuery(sr) }))));
    dialog({ title: ch.title, message: (ch.kind === "bar" ? "Stacked bars" : "Lines") + " · saved " + stamp(Date.parse(ch.updatedAt)), body: [el("div", { class: "links" }, items)], ok: "Close", cancel: null, wide: true });
  };

  const drawList = () => {
    redraws.clear();
    if (!current()) return;
    addBtn.hidden = readOnly() || formOpen;
    sub.textContent = configs.length ? configs.length + " saved" : "";
    panel.hidden = readOnly() && !configs.length && !loadError;
    const parts = [];
    if (loadError) parts.push(el("p", { class: "empty", text: loadError }));
    else if (!configs.length && !formOpen) parts.push(el("p", { class: "empty", style: "padding:14px 18px 16px", text: readOnly() ? "No saved charts here." : "Save a chart here: several metrics, filters and property breakdowns on one aligned timeline." }));
    for (const ch of charts) {
      const chartKey = ch.id || "title:" + ch.title;
      if (!hiddenByChart.has(chartKey)) hiddenByChart.set(chartKey, new Set());
      const hidden = hiddenByChart.get(chartKey);
      const plot = el("div", { class: "chwrap" });
      const legend = el("div", { class: "chlegend" });
      const meta = el("div", { class: "chmeta" });
      const entries = (ch.data.series || []).map((sr, i) => {
        const b = el("button", { type: "button", "aria-pressed": "true", title: "Show or hide " + sr.label, onclick: () => {
          if (hidden.has(sr.key)) hidden.delete(sr.key); else hidden.add(sr.key);
          b.setAttribute("aria-pressed", String(!hidden.has(sr.key)));
          draw();
        } }, el("i", { class: "sw", style: "background:" + chartColor(sr, i) }), el("span", { text: sr.label }), sr.truncated ? el("span", { class: "tr", text: "top N" }) : null);
        return b;
      });
      legend.replaceChildren(...entries);
      const notes = [];
      const limited = [...new Set((ch.data.series || []).map((sr) => sr.limitedFrom).filter(Boolean))];
      if (limited.length) notes.push("filtered series use raw events since " + stamp(Math.max(...limited.map(Date.parse))));
      if ((ch.data.series || []).some((sr) => sr.truncated)) notes.push("smaller property values are omitted");
      if (ch.data.capped) notes.push("only the first series are drawn");
      meta.replaceChildren(...notes.filter(Boolean).map((x) => el("span", { text: x })));
      const draw = () => {
        if (ch.data.error) {
          plot.replaceChildren(el("p", { class: "empty err", text: ch.data.error.message }));
          return;
        }
        drawSavedChart(plot, ch, hidden, marks);
        entries.forEach((b, i) => {
          const sr = ch.data.series[i];
          b.setAttribute("aria-pressed", String(sr && !hidden.has(sr.key)));
        });
      };
      redraws.add(draw);
      const edit = readOnly() ? null : el("button", { class: "linkbtn", type: "button", text: "Edit", onclick: () => openForm(ch) });
      const view = el("button", { class: "linkbtn", type: "button", text: "Inspect", onclick: () => inspect(ch) });
      parts.push(el("div", { class: "chartone" },
        el("div", { class: "chhead" }, el("span", { class: "t", text: ch.title }), el("span", { class: "acts2" }, view, edit)),
        plot, legend, meta));
      draw();
    }
    list.replaceChildren(...parts);
  };

  let busy = false;
  let again = false;
  let againFull = false;
  const refresh = async (full) => {
    if (busy) { again = true; againFull = againFull || full; return; }
    busy = true;
    loadError = "";
    try {
      if (full) {
        const r = await api(root + "/charts");
        if (!current()) return;
        configs = r.charts || [];
        access = r.access || access;
        const keep = new Set(configs.map((c) => c.id));
        for (const key of hiddenByChart.keys()) if (!keep.has(key)) hiddenByChart.delete(key);
      }
      if (!configs.length) {
        charts = [];
        drawList();
        return;
      }
      const q = new URLSearchParams({ range: prefs.range, interval: RANGES[prefs.range], tz: tz() });
      const r = await api(root + "/charts/data?" + q, "POST", { ids: configs.map((c) => c.id) });
      if (!current()) return;
      charts = r.charts || [];
      drawList();
    } catch (x) {
      soft(x);
      if (current()) {
        loadError = x.message;
        drawList();
      }
    } finally {
      busy = false;
      if (again) {
        const fullAgain = againFull;
        again = false;
        againFull = false;
        refresh(fullAgain);
      }
    }
  };

  let timer = 0;
  const saw = (items) => {
    if (timer || !configs.length) return;
    if (!items.some((it) => configs.some((c) => c.series.some((sr) => sr.name === it.name)))) return;
    timer = setTimeout(() => {
      timer = 0;
      if (current() && !holdWhileHidden()) refresh(false);
    }, CHART_REFRESH_MS);
  };

  panel.replaceChildren(head, list, sheet.node, datalist);
  drawList();
  refresh(true);
  const resize = new ResizeObserver(() => {
    if (!panel.isConnected) { resize.disconnect(); return; }
    for (const draw of redraws) draw();
  });
  resize.observe(panel);
  const rebind = (next) => {
    root = next.root;
    eventNames = next.eventNames;
    current = next.current;
    initiallyReadOnly = next.initiallyReadOnly;
    marks = next.marks;
  };
  return { panel, saw, refresh, rebind, formOpen: () => formOpen };
}

// The active endpoint answers 0 / 0 for a bucket that never sends page views, so "Active now" needs a
// sign of $pv first: in the range, in the overview's daily series (a week or more), or right now.
function showsActive(names, pv, active) {
  if (!active) return false;
  return names.some((n) => n.name === "$pv" && n.type !== "gauge")
    || !!(pv && pv.type !== "gauge" && pv.points.some((p) => p.total > 0))
    || active.pageviews > 0;
}

/**
 * Stats: counts pinned above the chart, each one event of one bucket, optionally filtered by
 * properties and by ok or fail, under a label the owner picks. Click a tile to edit, move or
 * delete it. With several buckets on screen (multi lists them) each tile names its bucket, and a
 * new stat is added to the bucket picked in the form.
 */
function statsSection(root, data, eventNames, current, multi, readOnly, gauges, chart, pageViews, active) {
  const project = !!multi;
  let list = data.stats;
  /** Where a stat lives: its own bucket. */
  const home = (b) => project ? "/v1/buckets/" + encodeURIComponent(b) : root;
  const same = (a, b) => !!a && !!b && a.id === b.id && (a.bucket || "") === (b.bucket || "");
  const METRIC_LABELS = { total: "total", ok: "succeeded", fail: "failed", successRate: "success rate", valueSum: "value sum", valueAvg: "average value", lastValue: "latest value" };
  const METRIC_OPTIONS = [
    { value: "total", text: "Total" },
    { value: "ok", text: "Succeeded count" },
    { value: "fail", text: "Failed count" },
    { value: "successRate", text: "Success rate" },
    { value: "valueSum", text: "Value sum" },
    { value: "valueAvg", text: "Average value" },
    { value: "lastValue", text: "Latest value (gauge)" },
  ];
  const grid = el("div", { class: "stats" });
  const activeDetails = el("div", { class: "active-pages", hidden: true });
  const sub = el("span", { class: "s" });
  let editing = null;
  const orderKey = statsSortStorageKey(view.name);
  let sortMode = normalizeStatsSortMode(read(orderKey));
  const cmpKey = statsCompareStorageKey(view.name);
  // Share and public pages never compare; the server would strip the parameter anyway.
  let cmpMode = PUB ? "off" : normalizeStatsCompare(read(cmpKey));
  /** The browser's own zone, so a baseline window lands on the viewer's yesterday, not the server's. */
  const zoneName = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const cmpParams = () => cmpMode === "off" ? {} : { compare: cmpMode, timeZone: zoneName() };

  /** Formula sources store stable ids; cards and the editor show the labels those ids currently have. */
  const formulaText = (st) => {
    if (!st.formula) return "";
    const labels = new Map();
    for (const x of list) if ((x.bucket || "") === (st.bucket || "")) labels.set(x.id, x.label);
    return st.formula.replace(/\\bst_[0-9a-f]+\\b/g, (id) => labels.has(id) ? "[" + labels.get(id) + "]" : id);
  };
  const inputName = (st, id) => {
    const input = list.find((x) => x.id === id && (x.bucket || "") === (st.bucket || ""));
    return input ? input.label : id || "input";
  };
  const unavailableText = (st) => {
    if (!st.unavailable) return null;
    if (st.unavailable === "raw_scan_limit_exceeded") return st.scanError?.message ?? "over the raw-event row limit; use a shorter range";
    if (st.unavailable === "raw_scan_budget_exceeded") return st.scanError?.message ?? "over this view's raw-event scan budget; use a shorter range";
    if (st.unavailable === "missing_input") return "missing input " + inputName(st, st.unavailableInput);
    if (st.unavailable === "input_unavailable") {
      const input = list.find((x) => x.id === st.unavailableInput && (x.bucket || "") === (st.bucket || ""));
      return inputName(st, st.unavailableInput) + (input && statInputPartial(input) ? " has only partial history" : " has no value");
    }
    if (st.unavailable === "division_by_zero") return "division by zero";
    if (st.unavailable === "cycle") return "formula cycle";
    if (st.unavailable === "non_finite") return "result is not finite";
    return "invalid formula";
  };
  const query = (st) => {
    if (st.formula) return "formula · " + formulaText(st);
    const metric = st.metric || "total";
    return (metric === "total" ? [] : [METRIC_LABELS[metric] || metric])
      .concat([st.name], Object.entries(st.where).map(([k, x]) => k + "=" + propText(x)), st.status === "all" || metric !== "total" ? [] : [st.status]).join(" · ");
  };
  const pvTile = () => {
    const p = pageViews ? pageViews() : null;
    if (!p) return null;
    // Daily page views and visitors as two lines, where there are at least two days to draw.
    const two = !!p.days && p.days.filter((x) => x.uniques !== null).length >= 2;
    return { label: "Page views · Visitors", value: p.pv, node: el("button", { type: "button", class: "st", "aria-pressed": String(p.charted),
      title: "$pv · page views and unique visitors" + (p.daily ? " (daily uniques summed, UTC)" : "") + (two ? " · lines: per UTC day, last " + p.days.length + " days" : "") + " · click to " + (p.charted ? "show all events" : "show only $pv"), onclick: () => chart("$pv") },
      el("span", { class: "l", text: "Page views · Visitors" }),
      // "/ uv" moves to a second line as one piece when both numbers do not fit.
      el("span", { class: "v pvuv" }, el("span", {}, num("pv:pv", p.pv, "total")), el("span", {}, el("span", { class: "sep", text: "/" }), p.uv === null ? "—" : num("pv:uv", p.uv, "total"))),
      two ? spark2(p.days) : p.points ? spark(p.points, "total", "var(--green)") : null,
      p.uvError ? el("span", { class: "cmp none", title: p.uvError, text: "uv: over the row limit; use a shorter range" }) : null,
      // Names the two numbers, and the line colors where both lines are drawn.
      el("span", { class: "q" }, two ? el("i", { class: "key pv" }) : null, "pv", " / ", two ? el("i", { class: "key uv" }) : null, "uv")) };
  };
  const activeTile = () => {
    const a = active && active.data;
    if (!a) return [];
    const secs = a.windowSeconds;
    const label = secs >= 3600 && secs % 3600 === 0 ? secs / 3600 + " h" : secs >= 60 && secs % 60 === 0 ? secs / 60 + " min" : secs + " s";
    const open = !PUB && active.open;
    return [el("button", { type: "button", class: "st", "aria-pressed": PUB ? null : String(open),
      title: "Distinct active visitors in the last " + label + (a.coverage.complete ? "" : " (coverage partial)") + (PUB ? "" : " · click to " + (open ? "hide" : "show") + " each visitor's latest page"),
      onclick: PUB ? null : () => active.toggle() },
      el("span", { class: "l", text: "Active now · last " + label }),
      el("span", { class: "v pvuv" }, el("span", {}, num("active:visitors", a.activeVisitors, "total")), el("span", {}, el("span", { class: "sep", text: "/" }), num("active:views", a.pageviews, "total"))),
      el("span", { class: "q", text: "active visitors / views" + (a.coverage.complete ? "" : " · coverage partial") }))];
  };
  const visitTiles = () => {
    const p = pageViews ? pageViews() : null;
    const visits = p && p.visits;
    if (!visits) return [];
    const tile = (key, label, value, metric, unit, detail, title) => ({
      label,
      value: typeof value === "number" ? value : null,
      node: el("div", { class: "st", title },
        el("span", { class: "l", text: label }),
        el("span", { class: "v" }, num("visit:" + key, value, metric), unit ? el("span", { class: "u", text: unit }) : null),
        el("span", { class: "q", text: detail })),
    });
    const out = [];
    if ("visits" in visits) {
      out.push(tile("visits", "Visits", visits.visits, "total", null, "finalized · start-attributed", "Finalized page-view visits in this range. A visit starts on a page view, ends after 30 minutes idle, and is attributed to its start time."));
    }
    if ("views_per_visit" in visits) {
      out.push(tile("vpv", "Pages / visit", visits.views_per_visit, "formula", null,
        fmt(visits.views_per_visit_numerator, "total") + " views / " + fmt(visits.views_per_visit_denominator, "total") + " visits",
        "Total page views of finalized visits divided by those visits; null when there are no visits."));
    }
    if ("visit_duration" in visits) {
      out.push(tile("duration", "Visit duration", visits.visit_duration, "formula", "s",
        fmt(visits.visit_duration_numerator, "total") + " s / " + fmt(visits.visit_duration_denominator, "total") + " visits",
        "Mean seconds from each finalized visit's first page view to its last qualifying activity; null when there are no visits."));
    }
    if ("bounce_rate" in visits) {
      out.push(tile("bounce", "Bounce rate", visits.bounce_rate, "successRate", null,
        fmt(visits.bounce_rate_numerator, "total") + " bounced / " + fmt(visits.bounce_rate_denominator, "total") + " visits",
        "Finalized visits with one page view and no qualifying interaction, divided by finalized visits; null when there are no visits."));
    }
    return out;
  };
  const drawActiveDetails = () => {
    const a = active && active.data;
    const show = !!(a && !PUB && active.open);
    activeDetails.hidden = !show;
    if (!show) { activeDetails.replaceChildren(); return; }
    const head = el("div", { class: "ah", "aria-hidden": "true" }, el("span", { text: "Latest page" }), el("span", { class: "c", style: "text-align:right", text: "Visitors" }));
    const p = active.pages;
    if (!p) { activeDetails.replaceChildren(head, el("p", { class: "msg", text: "Loading latest pages…" })); return; }
    const rows = p.rows.map((r) => el("div", { class: "ar" }, el("span", { text: r.path }), el("span", { class: "c", text: String(r.visitors) })));
    const rest = p.otherVisitors + p.unknownVisitors;
    if (rest) rows.push(el("div", { class: "ar ou" }, el("span", { text: "Other / Unknown" }), el("span", { class: "c", text: String(rest) })));
    if (!rows.length) rows.push(el("p", { class: "msg", text: "No active visitors in this window." }));
    else rows.push(el("p", { class: "msg", text: "Each active visitor's latest matching event, grouped by props.page. Anonymous visitors are a salted estimate; shared devices count as one." }));
    activeDetails.replaceChildren(head, ...rows);
  };
  const draw = () => {
    const tiles = activeTile().map(node => ({label:"Active now", value:active.data.activeVisitors, node}));
    const pv = pvTile();
    if (pv) tiles.push(pv);
    tiles.push(...visitTiles());
    for (const st of list) {
      const metric = st.metric || "total";
      const bad = metric === "fail" || (metric === "total" && st.status === "fail");
      const color = bad ? "var(--fail)" : metric === "lastValue" ? "var(--gauge)" : "var(--green)";
      const unavailable = unavailableText(st);
      const delta = unavailable ? null : statDelta(st.value, st.comparison, metric, st.direction || "neutral");
      tiles.push({label:st.label,value:st.value,node:el("button", { type: "button", class: "st", "aria-pressed": readOnly ? null : String(same(editing, st)),
        title: (project ? st.bucket + " · " : "") + query(st) + (st.formula ? " · " + st.formula : "") + (st.unit ? " · unit " + st.unit : "") + (unavailable ? " · unavailable: " + unavailable : "") + (st.since ? " · raw events since " + stamp(Date.parse(st.since)) : "") + (delta ? " · " + delta.title : "") + (readOnly ? "" : " · click to edit"),
        onclick: () => readOnly ? (project && !PUB ? (location.hash = bucketHash(st.bucket)) : null) : same(editing, st) ? close() : open(st) },
        el("span", { class: "l", text: st.label }),
        el("span", { class: "v" + (bad && st.value ? " bad" : "") }, num("st:" + (project ? st.bucket + ":" : "") + st.id, st.value, metric), st.unit ? el("span", { class: "u", text: st.unit }) : null),
        unavailable ? el("span", { class: "cmp none", title: "This stat is unavailable in the selected range: " + unavailable, text: "— " + unavailable }) : null,
        delta ? el("span", { class: "cmp " + delta.cls, title: delta.title, text: delta.text }) : null,
        st.trend ? spark(st.trend.map((v) => ({ value: v })), "value", color, metric === "successRate") : null,
        el("span", { class: "q" }, project ? [el("b", { text: st.bucket }), " · "] : null, query(st) + (st.since ? " · since " + stamp(Date.parse(st.since)) : ""))) });
    }
    for (const g of gauges()) {
        const state = monitorStateOf(g);
        tiles.push({ label:g.name, value:g.lastValue, node:el("button", { type: "button", class: "st" + (state === "stale" ? " stale" : ""), "aria-pressed": String(g.charted),
          title: g.name + " · " + (state === "never_seen" ? "no sample yet" : state === "stale" ? "stale latest reading" : "latest reading") + " · click to " + (g.charted ? "show all events" : "show only it"), onclick: () => chart(g.name) },
          el("span", { class: "l", text: g.name }),
          el("span", { class: "v" }, monitorNum("sg:" + g.name, g, "lastValue")),
          g.points ? spark(g.points, "lastValue", "var(--gauge)") : null,
          el("span", { class: "q" }, el("span", { class: "gq", text: "gauge" }), state === "never_seen" ? " · never seen" : state === "stale" ? [" · stale · last seen ", monitorAge(g)] : " · latest value")) });
    }
    grid.replaceChildren(...orderStatCards(tiles, sortMode).map((tile) => tile.node));
    const shown = grid.children.length;
    grid.hidden = !shown;
    sub.textContent = shown ? RANGE_NAMES[prefs.range] : "";
    hint.hidden = !!shown || sheet.isOpen();
    drawActiveDetails();
    if (panel.isConnected) flushNums();
  };
  let busy = false, again = false, againForce = false, timer = 0, lastAt = 0;
  /** Pushes received while one stats request is in flight; re-applied unless its snapshot includes them. */
  let inflight = null;
  const refresh = async (force) => {
    if (!force) {
      if (!list.length || !current()) return;
      if (holdWhileHidden()) return;
      if (busy) { again = true; return; }
      const wait = lastAt ? STATS_MS - (Date.now() - lastAt) : 0;
      if (wait > 0) {
        if (!timer) timer = setTimeout(() => { timer = 0; refresh(); }, wait);
        return;
      }
    }
    if (busy) { again = true; againForce = againForce || !!force; return; }
    if (timer) { clearTimeout(timer); timer = 0; }
    busy = true;
    lastAt = Date.now();
    // A mode switch while a fetch is in flight redraws with the new one, not the stale answer.
    const mode = cmpMode;
    const during = [];
    inflight = during;
    try {
      const r = await api(root + "/stats?" + new URLSearchParams({ range: prefs.range, ...cmpParams() }));
      if (current() && mode === cmpMode) {
        list = r.stats;
        // An event pushed during the fetch may be newer than the server's snapshot. Re-apply those
        // from at or after its cutoff; earlier ones are already in the answer.
        const to = Date.parse(r.to);
        for (const p of during) if (!Number.isFinite(to) || p.it.last >= to) applyPush(p.it, p.bucket);
        syncMove();
        draw();
      }
    } catch (x) { if (!fail(x)) soft(x); }
    if (inflight === during) inflight = null;
    busy = false;
    if (again) {
      const forced = againForce;
      again = false;
      againForce = false;
      refresh(forced);
    }
  };

  // The form, for a new stat or the one being edited. The event, each property and each value are
  // picked from what the bucket has seen in the range on screen.
  const label = el("input", { type: "text", maxlength: "60", required: true, placeholder: "Webshare failures", oninput: () => { autoLabel = !label.value.trim(); if (editing) syncMove(); } });
  let autoLabel = true, ev = "", filters = [], status = "all", metric = "total", direction = "neutral", propSeq = 0, bucket = multi ? multi[0] : "", kind = "metric";
  const formulaInput = el("textarea", { class: "fformula", maxlength: "500", spellcheck: "false", placeholder: "100 * st_successes / st_attempts", oninput: () => updatePreview() });
  const unitInput = el("input", { type: "text", maxlength: "20", placeholder: "%, events/s, s…", oninput: () => updatePreview() });
  const previewLine = el("span", { class: "fpreview", text: "Pick inputs to preview the range on screen." });
  const keyCache = new Map(), valCache = new Map();
  const fields = el("div", { class: "sfields" });
  const formNote = el("span", { class: "msg" });
  const rangeSeconds = () => Math.round((RANGE_DAYS[prefs.range] || 1) * 86400);
  const unitText = (value, unit) => fmt(value, "formula") + (unit ? unit === "%" ? "%" : " " + unit : "");
  const previewUnavailable = (r) => unavailableText({ unavailable: r.unavailable, unavailableInput: r.input, bucket });
  const updatePreview = () => {
    if (kind !== "formula") return;
    const source = formulaInput.value.trim();
    if (!source) {
      previewLine.className = "fpreview";
      previewLine.textContent = "Use +, -, *, /, parentheses, numbers, seconds, and stat ids inserted below.";
      return;
    }
    const r = evaluateStatFormula(source, list, bucket, editing ? editing.id : "", rangeSeconds(), null);
    if (r.error) {
      previewLine.className = "fpreview bad";
      previewLine.textContent = r.error;
      return;
    }
    if (r.unavailable) {
      previewLine.className = "fpreview";
      previewLine.textContent = "Preview unavailable in this range: " + previewUnavailable(r) + ". It can still be saved; zero inputs stay real zeroes.";
      return;
    }
    previewLine.className = "fpreview";
    previewLine.textContent = "Preview: " + unitText(r.value, unitInput.value.trim()) + " over the " + RANGE_NAMES[prefs.range] + ".";
  };
  const insertFormulaInput = (id) => {
    const text = formulaInput.value;
    const at = formulaInput.selectionStart === null || formulaInput.selectionStart === undefined ? text.length : formulaInput.selectionStart;
    const end = formulaInput.selectionEnd === null || formulaInput.selectionEnd === undefined ? at : formulaInput.selectionEnd;
    const before = text.slice(0, at), after = text.slice(end);
    const left = before && !/[\\s(+\\-*/]$/.test(before) ? " " : "";
    const right = after && !/^[\\s)+\\-*/]/.test(after) ? " " : "";
    formulaInput.value = before + left + id + right + after;
    const caret = (before + left + id + right).length;
    formulaInput.focus();
    formulaInput.setSelectionRange(caret, caret);
    updatePreview();
  };
  const MAX_FILTERS = 3;
  const autoText = () => (metric === "total" ? [] : [METRIC_LABELS[metric] || metric])
    .concat([ev], filters.filter((f) => f.key && f.has).map((f) => propText(f.value)), status === "all" || metric !== "total" ? [] : [status === "ok" ? "succeeded" : "failed"]).join(" · ").slice(0, 60);
  const syncLabel = () => { if (autoLabel) label.value = autoText(); };
  // Known properties of the event, and the values seen for one of them; cached while the form is open.
  const propKeys = (name) => {
    if (!keyCache.has(name)) keyCache.set(name, api(home(bucket) + "/props?" + new URLSearchParams({ name, range: prefs.range })).then((r) => r.keys.map((k) => k.key), (x) => { soft(x); return null; }));
    return keyCache.get(name);
  };
  const propVals = (name, key) => {
    const id = name + "\u0000" + key;
    if (!valCache.has(id)) valCache.set(id, api(home(bucket) + "/breakdown?" + new URLSearchParams({ name, by: "prop:" + key, range: prefs.range, limit: "50" })).then((r) => r.rows.map((x) => x.key), (x) => { soft(x); return null; }));
    return valCache.get(id);
  };
  const pickOne = (opts) => dropdown(Object.assign({ cls: "sel", align: "start" }, opts));
  const renderFields = async () => {
    const my = ++propSeq;
    const names = eventNames().slice();
    if (ev && !names.includes(ev)) names.unshift(ev);
    const isGauge = (name) => gauges().some((g) => g.name === name);
    const evPick = pickOne({ label: "Event", value: ev, groups: [{ items: [{ value: "", text: names.length ? "Pick an event" : "No events in this range" }].concat(names.map((n) => ({ value: n, text: n }))) }],
      onChange: (val) => {
        ev = val;
        filters = [];
        // Direction follows the metric and outcome only when one of them actually changes here;
        // picking another event keeps a direction the owner chose by hand.
        const before = metric + " " + status;
        if (metric === "lastValue" && !isGauge(val)) metric = "total";
        if (metric !== "total") status = "all";
        if (metric + " " + status !== before) direction = inferStatDirection(metric, status);
        syncLabel();
        renderFields();
      } });
    const metricPick = pickOne({ label: "Metric", value: metric,
      groups: [{ items: METRIC_OPTIONS.filter((o) => o.value !== "lastValue" || isGauge(ev) || metric === "lastValue") }],
      onChange: (val) => { metric = val; if (metric !== "total") status = "all"; direction = inferStatDirection(metric, status); syncLabel(); renderFields(); } });
    const statusPick = pickOne({ label: "Outcome", value: status, groups: [{ items: [{ value: "all", text: "All events" }, { value: "ok", text: "Succeeded only" }, { value: "fail", text: "Failed only" }] }],
      onChange: (val) => { status = val; direction = inferStatDirection(metric, status); syncLabel(); renderFields(); } });
    const top = el("div", { class: "two" }, el("div", { class: "fl" }, el("span", { text: "Event" }), evPick), el("div", { class: "fl" }, el("span", { text: "Metric" }), metricPick));
    const outcome = el("div", { class: "fl" }, el("span", { text: "Outcome" }), statusPick);
    const dirPick = pickOne({ label: "Better when", value: direction, title: "Which movement a comparison calls good news",
      groups: [{ items: [{ value: "higher", text: "Higher is better" }, { value: "lower", text: "Lower is better" }, { value: "neutral", text: "Neither, just watch it" }] }],
      onChange: (val) => { direction = val; } });
    const better = el("div", { class: "fl" }, el("span", { text: "Better when" }), dirPick);
    // With several buckets on screen, the stat goes to one of them; an existing stat stays where it is.
    const bucketRow = project ? el("div", { class: "fl" }, el("span", { text: "Bucket" }),
      pickOne({ label: "Bucket", value: bucket, disabled: !!editing, title: editing ? "A stat stays in its bucket" : null, groups: [{ items: multi.map((b) => ({ value: b, text: b })) }],
        onChange: (val) => { bucket = val; keyCache.clear(); valCache.clear(); filters = []; syncLabel(); renderFields(); } })) : null;
    const kindPick = pickOne({ label: "Kind", value: kind, disabled: !!editing, title: editing ? "A stat keeps its kind; create a new stat instead" : null,
      groups: [{ items: [{ value: "metric", text: "Event metric" }, { value: "formula", text: "Formula from stats" }] }],
      onChange: (val) => {
        if (editing) return;
        kind = val;
        if (kind === "formula") {
          if (autoLabel) label.value = "";
          autoLabel = false;
          direction = "neutral";
        } else {
          autoLabel = !label.value.trim();
          direction = inferStatDirection(metric, status);
        }
        renderFields();
      } });
    const kindRow = el("div", { class: "fl" }, el("span", { text: "Kind" }), kindPick);
    if (kind === "formula") {
      const candidates = list.filter((st) => (st.bucket || "") === bucket && (!editing || st.id !== editing.id));
      const inputPick = pickOne({ label: "Insert input", value: "", disabled: !candidates.length,
        title: "Insert a stat of this bucket by its stable id. The card keeps working when the label is renamed.",
        groups: [{ items: [{ value: "", text: candidates.length ? "Insert a stat…" : "No other stats in this bucket yet" }].concat(candidates.map((st) => ({
          value: st.id,
          text: st.label + " · " + (st.value === null || st.value === undefined ? "—" : fmt(st.value, st.metric)),
        }))) }],
        onChange: (val) => { if (val) insertFormulaInput(val); } });
      const formulaField = el("div", { class: "fl" }, el("span", { text: "Formula" }), formulaInput,
        el("div", { class: "ftools" }, inputPick, el("span", { class: "msg", text: "seconds is the range duration in seconds" })));
      const unitAndBetter = el("div", { class: "two" }, el("label", {}, "Unit (optional)", unitInput), better);
      const preview = el("div", { class: "fl" }, el("span", { text: "Preview" }), previewLine);
      fields.replaceChildren(...[bucketRow, kindRow, formulaField, unitAndBetter, preview].filter(Boolean));
      formNote.textContent = "Formulas combine stats of the same bucket only. The headline uses each input's aggregate over the selected range; trend points use the aligned input points and their own duration. Division by zero or a missing input shows — rather than pretending to be zero. Example estimated drain time: backlog * seconds / completed assumes no new arrivals.";
      updatePreview();
      return;
    }
    formNote.textContent = "The chosen metric over the range picked above. Ratios combine counts; a missing value shows —. Events, properties and values are those seen in that range. Filters on properties count raw events, so only as far back as raw events are kept.";
    const where = el("div", { class: "fl" }, el("span", { text: "Only where (optional)" }));
    fields.replaceChildren(...[bucketRow, kindRow, top, metric === "total" ? outcome : null, ev ? better : null, ev ? where : null].filter(Boolean));
    if (!ev) return;
    const known = await propKeys(ev);
    if (my !== propSeq) return;
    if (known === null) { where.append(el("span", { class: "msg bad", text: "Could not load this event's properties." })); return; }
    const rows = el("div", { class: "wh" });
    for (const [i, f] of filters.entries()) {
      const used = new Set(filters.filter((g, j) => j !== i && g.key).map((g) => g.key));
      const keysHere = known.filter((k) => !used.has(k));
      if (f.key && !keysHere.includes(f.key)) keysHere.unshift(f.key);
      const keyPick = pickOne({ label: "Property", value: f.key, groups: [{ items: [{ value: "", text: "Pick a property" }].concat(keysHere.map((k) => ({ value: k, text: k }))) }],
        onChange: (val) => { f.key = val; f.has = false; f.value = null; syncLabel(); renderFields(); } });
      let valPick = pickOne({ label: "Value", value: "", disabled: true, groups: [{ items: [{ value: "", text: f.key ? "Loading values…" : "Pick a property first" }] }], onChange: () => {} });
      const drop = el("button", { type: "button", class: "btn small", text: "Remove", "aria-label": "Remove this filter", onclick: () => { filters.splice(i, 1); syncLabel(); renderFields(); } });
      const row = el("div", { class: "whr" }, keyPick, valPick, drop);
      rows.append(row);
      if (!f.key) continue;
      propVals(ev, f.key).then((vals) => {
        if (my !== propSeq) return;
        const list = (vals || []).slice();
        if (f.has && !list.some((x) => JSON.stringify(x) === JSON.stringify(f.value))) list.unshift(f.value);
        const next = pickOne({ label: "Value", value: f.has ? JSON.stringify(f.value) : "", disabled: !list.length,
          groups: [{ items: [{ value: "", text: list.length ? "Pick a value" : vals === null ? "Could not load values" : "No values in this range" }].concat(list.map((x) => ({ value: JSON.stringify(x), text: propText(x) }))) }],
          onChange: (val) => { f.has = val !== ""; f.value = val === "" ? null : JSON.parse(val); syncLabel(); renderFields(); } });
        row.replaceChild(next, valPick);
        valPick = next;
      });
    }
    const add = el("button", { type: "button", class: "linkbtn", text: "+ Add a filter", disabled: filters.length >= MAX_FILTERS || filters.length >= known.length,
      onclick: () => { filters.push({ key: "", value: null, has: false }); renderFields(); } });
    where.append(...(filters.length ? [rows] : []), known.length ? add : el("span", { class: "msg", text: "No properties on this event in this range, so it can only be counted whole." }));
  };
  const msg = el("span", { class: "msg" });
  const save = el("button", { class: "btn primary small", type: "submit", text: "Add stat" });
  const moveL = el("button", { class: "btn small", type: "button", text: "Move left", "aria-label": "Move stat left", onclick: () => move(-1) });
  const moveR = el("button", { class: "btn small", type: "button", text: "Move right", "aria-label": "Move stat right", onclick: () => move(1) });
  const del = el("button", { class: "btn small danger", type: "button", text: "Delete", onclick: async () => {
    if (!editing || !(await ask("Delete the stat \u201c" + editing.label + "\u201d?", "Delete"))) return;
    await send(() => api(home(editing.bucket) + "/stats/" + editing.id, "DELETE"));
  } });
  const fill = (st) => {
    keyCache.clear(); valCache.clear();
    if (project) bucket = st.bucket && multi.includes(st.bucket) ? st.bucket : bucket && multi.includes(bucket) ? bucket : multi[0];
    kind = st.formula ? "formula" : "metric";
    formulaInput.value = st.formula || "";
    unitInput.value = st.unit || "";
    ev = st.name || "";
    filters = (st.where || []).map((w) => ({ key: w.key, value: w.value, has: true }));
    metric = st.metric && st.metric !== "formula" ? st.metric : "total";
    status = metric === "total" ? st.status || "all" : "all";
    direction = st.direction || (kind === "formula" ? "neutral" : inferStatDirection(metric, status));
    label.value = st.label || "";
    autoLabel = !st.id && kind === "metric" && (!label.value || label.value === autoText());
    syncLabel();
    renderFields();
  };
  const open = (st) => {
    editing = st && st.id ? st : null;
    fill(st && st.id ? Object.assign({}, st, { where: Object.entries(st.where).map(([key, value]) => ({ key, value })) }) : st || {});
    save.textContent = editing ? "Save" : "Add stat";
    syncMove();
    msg.className = "msg"; msg.textContent = "";
    sheet.open(editing ? "Edit stat" : "Add stat"); addBtn.hidden = true;
    draw();
    label.focus();
    label.select();
  };
  const close = () => { editing = null; syncMove(); sheet.close(); if (addBtn) addBtn.hidden = false; draw(); };
  const send = async (call) => {
    save.disabled = true;
    msg.className = "msg"; msg.textContent = "Saving…";
    try { await call(); close(); await refresh(true); }
    catch (x) { if (fail(x)) return; msg.className = "msg bad"; msg.textContent = x.message; }
    save.disabled = false;
  };
  // Stats are ordered within their bucket, so a move swaps places with the next stat of the same bucket.
  const group = () => list.filter((x) => (x.bucket || "") === (editing.bucket || ""));
  let ordering = false;
  const syncMove = () => {
    for (const b of [moveL, moveR, del]) b.hidden = !editing;
    del.disabled = ordering;
    if (!editing) return;
    const g = group();
    const i = g.findIndex((x) => same(x, editing));
    const manual = sortMode === "manual";
    const statLabel = label.value.trim() || editing.label;
    moveL.setAttribute("aria-label", "Move " + statLabel + " left");
    moveR.setAttribute("aria-label", "Move " + statLabel + " right");
    moveL.disabled = !manual || ordering || i < 0 || i <= 0;
    moveR.disabled = !manual || ordering || i < 0 || i >= g.length - 1;
    for (const b of [moveL, moveR]) {
      const why = manual ? ordering ? "Saving the custom order…" : "" : "Switch to Custom order to move stats";
      if (why) b.title = why; else b.removeAttribute("title");
    }
  };
  const move = (by) => {
    if (ordering || sortMode !== "manual") return;
    const g = group();
    const i = g.findIndex((x) => same(x, editing));
    if (i < 0) return;
    const j = i + by;
    if (j < 0 || j >= g.length) return;
    const a = list.indexOf(g[i]), b = list.indexOf(g[j]);
    [list[a], list[b]] = [list[b], list[a]];
    [g[i], g[j]] = [g[j], g[i]];
    ordering = true;
    syncMove();
    draw();
    const done = () => { ordering = false; syncMove(); };
    api(home(editing.bucket) + "/stats/order", "PUT", { ids: g.map((x) => x.id) }).then(() => {
      done();
      refresh(true);
    }, (x) => {
      done();
      if (!fail(x)) {
        msg.className = "msg bad";
        msg.textContent = x.message;
        refresh(true);
      }
    });
  };
  const form = el("form", { class: "mform", hidden: true, onsubmit: (e) => {
    e.preventDefault();
    let body;
    if (kind === "formula") {
      if (!formulaInput.value.trim()) { msg.className = "msg bad"; msg.textContent = "Write a formula."; return; }
      body = { label: label.value.trim(), direction };
      // Leave an unchanged broken expression out of a rename/unit edit, so its card remains editable.
      if (!editing || formulaInput.value.trim() !== editing.formula) body.formula = formulaInput.value.trim();
      const unit = unitInput.value.trim() || null;
      if (!editing || unit !== (editing.unit || null)) body.unit = unit;
    } else {
      if (!ev) { msg.className = "msg bad"; msg.textContent = "Pick an event."; return; }
      if (filters.some((f) => f.key && !f.has)) { msg.className = "msg bad"; msg.textContent = "Pick a value for each property, or remove the filter."; return; }
      const where = {};
      for (const f of filters) if (f.key) where[f.key] = f.value;
      body = { label: label.value.trim(), name: ev, where, status: metric === "total" ? status : "all", metric, direction };
    }
    send(() => editing ? api(home(editing.bucket) + "/stats/" + editing.id, "PATCH", body) : api(home(bucket) + "/stats", "POST", body));
  } },
    fields,
    el("label", {}, "Label", label),
    el("div", { class: "row" }, save, el("button", { class: "btn small", type: "button", text: "Cancel", onclick: close }), moveL, moveR, del, msg),
    formNote);
  const sheet = sideSheet(form, () => close());
  const addBtn = readOnly ? null : el("button", { class: "btn small", type: "button", text: "Add stat", onclick: () => open({}) });
  let sortPick = null;
  const makeSortPick = () => dropdown({ cls: "ssort", label: "Sort stats", value: sortMode, align: "end", title: "Sort the Stats cards. Value sorting puts missing readings last.",
    groups: [{ items: [
      { value: "manual", text: "Custom order" },
      { value: "name-asc", text: "Name A to Z" },
      { value: "name-desc", text: "Name Z to A" },
      { value: "value-asc", text: "Value low to high" },
      { value: "value-desc", text: "Value high to low" },
    ] }],
    onChange: (val) => {
      sortMode = normalizeStatsSortMode(val);
      write(orderKey, sortMode === "manual" ? null : sortMode);
      const next = makeSortPick();
      sortPick.replaceWith(next);
      sortPick = next;
      const btn = sortPick.querySelector("button");
      if (btn) btn.focus();
      syncMove();
      draw();
    } });
  sortPick = makeSortPick();
  let cmpPick = null;
  const makeCmpPick = () => dropdown({ cls: "ssort", label: "Compare stats", value: cmpMode, align: "end", title: "Compare each stat with an earlier baseline, in your time zone.",
    groups: [{ items: [
      { value: "off", text: "No comparison" },
      { value: "previous", text: "Previous period" },
      { value: "yesterday", text: "Same time yesterday" },
      { value: "lastWeek", text: "Same time last week" },
      { value: "weekAverage", text: "Average of last 7 days" },
    ] }],
    onChange: (val) => {
      cmpMode = normalizeStatsCompare(val);
      write(cmpKey, cmpMode === "off" ? null : cmpMode);
      const next = makeCmpPick();
      cmpPick.replaceWith(next);
      cmpPick = next;
      const btn = cmpPick.querySelector("button");
      if (btn) btn.focus();
      refresh(true);
    } });
  cmpPick = PUB ? null : makeCmpPick();
  const hint = el("p", { class: "empty", style: "padding:14px 18px 16px", text: readOnly ? "No stats here." : "Show numbers here: one event and a metric (count, outcome, value sum or average, latest gauge reading, success rate), filtered by properties and by ok or fail, or a formula of other stats, under your own label. Or right-click an event or one of its values below and choose “Add to stats”." });
  const panel = el("section", { class: "panel statp", "aria-label": "Stats" },
    el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "Stats" }), sub), el("span", { class: "acts2" }, cmpPick, sortPick, addBtn)),
    hint, grid, activeDetails, sheet.node);
  draw();

  // Live: a stat without property filters and with an additive metric adds the pushed counts up
  // right away. A formula whose transitive inputs are all such stats is re-evaluated from them;
  // filtered stats, ratios, averages and latest readings need the server to combine them, so they
  // are fetched again, at most every STATS_MS.
  let frame = 0;
  const applyPush = (it, bucket) => {
    let moved = false, refreshNeeded = false;
    for (const st of list) {
      if (st.name !== it.name || (project && st.bucket !== bucket)) continue;
      if (Object.keys(st.where).length) { refreshNeeded = true; continue; }
      const metric = st.metric || "total";
      let n;
      if (metric === "total") n = st.status === "ok" ? it.ok : st.status === "fail" ? it.fail : it.total;
      else if (metric === "ok") n = it.ok;
      else if (metric === "fail") n = it.fail;
      else if (metric === "valueSum") n = it.valueSum;
      else { refreshNeeded = true; continue; }
      if (!n) continue;
      st.value = (st.value ?? 0) + n;
      if (st.trend && st.trend.length) st.trend[st.trend.length - 1] = (st.trend[st.trend.length - 1] ?? 0) + n;
      moved = true;
    }
    const formulas = updateLiveFormulaStats(list, it.name, bucket, project, rangeSeconds(), (st) => (st.trendStep || 0) / 1000 || rangeSeconds() / st.trend.length);
    moved = moved || formulas.moved;
    refreshNeeded = refreshNeeded || formulas.refreshNeeded;
    return { moved, refreshNeeded };
  };
  const saw = (it, bucket) => {
    if (inflight) inflight.push({ it, bucket });
    const out = applyPush(it, bucket);
    if (out.moved && !frame) frame = requestAnimationFrame(() => { frame = 0; if (current()) draw(); });
    if (out.refreshNeeded && !timer) timer = setTimeout(() => { timer = 0; refresh(); }, STATS_MS);
  };
  const pin = ({ name, where }) => {
    open({ name, where, status: "all" });
    panel.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
  const rebind = (next) => {
    root = next.root;
    eventNames = next.eventNames;
    current = next.current;
    multi = next.multi;
    readOnly = next.readOnly;
    gauges = next.gauges;
    chart = next.chart;
    pageViews = next.pageViews;
    active = next.active;
    list = next.data.stats;
    propSeq++;
    syncMove();
    draw();
  };
  return { panel, saw, pin, draw, refresh, rebind, formOpen: () => sheet.isOpen() };
}

function marksSection(v, root, marks, buckets, reload) {
  const onProject = root.startsWith("/v1/projects/");
  const list = el("div", {});
  const rows = marks.slice().reverse().map((m) => {
    const t = Date.parse(m.at);
    const where = onProject ? (m.bucket ? "bucket " + m.bucket : "project") : (m.project ? "project " + m.project : "");
    const scope = [m.name ? "about " + m.name : "", where].filter(Boolean).join(" · ");
    const del = PUB ? null : el("button", { class: "x", type: "button", title: "Delete this mark", "aria-label": "Delete mark " + m.title, text: "Delete", onclick: async () => {
      if (!(await ask("Delete the mark \\u201c" + m.title + "\\u201d? This cannot be undone.", "Delete"))) return;
      const path = m.bucket ? "/v1/buckets/" + encodeURIComponent(m.bucket) + "/marks/" + m.id
        : m.project ? "/v1/projects/" + encodeURIComponent(m.project) + "/marks/" + m.id
        : root + "/marks/" + m.id;
      del.disabled = true;
      try { await api(path, "DELETE"); reload(); } catch (x) { if (!fail(x)) { del.disabled = false; notice(x.message); } }
    } });
    return el("div", { class: "mrow" },
      el("span", { class: "t", text: stamp(t) }),
      el("span", { class: "w" },
        m.url ? el("a", { class: "ti", href: m.url, target: "_blank", rel: "noopener noreferrer", text: m.title }) : el("span", { class: "ti", text: m.title }),
        m.note ? el("span", { class: "nt", text: m.note }) : null,
        scope ? el("span", { class: "sc", text: scope }) : null),
      del);
  });
  list.append(...(rows.length ? rows : [el("p", { class: "empty", style: "padding:12px 18px", text: PUB ? "No marks in this range." : "No marks in this range. Add one when you ship or change something; it shows on the chart." })]));
  if (PUB) {
    return el("section", { class: "panel", "aria-label": "Marks" },
      el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "Marks" }), el("span", { class: "s", text: String(marks.length) }))),
      list);
  }

  const title = el("input", { type: "text", maxlength: "200", required: true, placeholder: "Shipped the new onboarding" });
  const at = el("input", { type: "datetime-local", step: "60" });
  const note = el("textarea", { maxlength: "2000", placeholder: "What changed, and why (optional)" });
  const link = el("input", { type: "url", maxlength: "500", placeholder: "https://… (optional)" });
  const about = v.event ? el("input", { type: "checkbox" }) : null;
  // On a project a mark is pinned to the project, so every bucket shows it, or to one bucket.
  const pinTo = onProject ? el("select", { "aria-label": "Pin to" },
    el("option", { value: root, text: "the project, " + v.name }),
    buckets.map((b) => el("option", { value: "/v1/buckets/" + encodeURIComponent(b), text: "bucket " + b }))) : null;
  const msg = el("span", { class: "msg" });
  const add = el("button", { class: "btn primary small", type: "submit", text: "Add mark" });
  const form = el("form", { class: "mform", hidden: true, onsubmit: async (e) => {
    e.preventDefault();
    const body = { title: title.value.trim() };
    if (at.value) body.at = new Date(at.value).toISOString();
    if (note.value.trim()) body.note = note.value.trim();
    if (link.value.trim()) body.url = link.value.trim();
    if (about && about.checked) body.name = v.event;
    add.disabled = true;
    msg.className = "msg";
    msg.textContent = "Saving…";
    try {
      await api((pinTo ? pinTo.value : root) + "/marks", "POST", body);
      reload();
    } catch (x) {
      if (fail(x)) return;
      add.disabled = false;
      msg.className = "msg bad";
      msg.textContent = x.message;
    }
  } },
    el("label", {}, "Title", title),
    el("div", { class: "two" }, el("label", {}, "Time (empty: now)", at), el("label", {}, "Link", link)),
    el("label", {}, "Note", note),
    pinTo ? el("label", {}, "Pin to", pinTo) : null,
    about ? el("label", { class: "chk" }, about, "Only about " + v.event) : null,
    el("div", { class: "row" }, add, el("button", { class: "btn small", type: "button", text: "Cancel", onclick: () => { form.hidden = true; toggle.hidden = false; } }), msg),
    el("span", { class: "msg", text: onProject ? "A mark on the project shows with every bucket in it." : "Pinned to this bucket. Deploy scripts can add marks with the bucket's ingest key." }));
  const toggle = el("button", { class: "btn small", type: "button", text: "Add mark", onclick: () => { form.hidden = false; toggle.hidden = true; title.focus(); } });
  return el("section", { class: "panel", "aria-label": "Marks" },
    el("div", { class: "phead" }, el("span", { class: "ctitle" }, el("span", { class: "t", text: "Marks" }), el("span", { class: "s", text: String(marks.length) })), toggle),
    list, form);
}

addEventListener("hashchange", route);
// In the dashboard the logo goes to its first view without reloading; the footer links to the website.
if (!PUB) document.querySelector(".top .brand").addEventListener("click", (e) => {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !token || !side) return;
  e.preventDefault();
  if (location.hash) history.pushState(null, "", "/dashboard");
  route();
});
if (PUB) startPublic(); else if (token) start(); else showLogin("");
</script>
</body>
</html>`;
}
