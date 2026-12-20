import { LIMITS, NAME_RE, PROP_KEY_RE } from "./validate";
import type { PropFilter, SqlLike } from "./store";

/**
 * Stats: numbers pinned above a bucket's chart. A metric stat is a label and a saved aggregation:
 * the events of one name, optionally only those whose properties match, optionally only successes
 * or failures. A formula stat combines other pinned stats of the same bucket by their stable ids.
 */

export const MAX_STATS = 24;
export const MAX_STAT_WHERE = 3;

export type StatStatus = "all" | "ok" | "fail";

/** The baseline a caller asks stats to compare with. `off` leaves responses as they were. */
export const STAT_COMPARISONS = ["off", "previous", "yesterday", "lastWeek", "weekAverage"] as const;
export type StatComparisonMode = (typeof STAT_COMPARISONS)[number];

/** Which movement a stat calls better; `neutral` reports the change without judging it. */
export const STAT_DIRECTIONS = ["higher", "lower", "neutral"] as const;
export type StatDirection = (typeof STAT_DIRECTIONS)[number];

/** A useful starting direction for a stat whose owner did not pick one. The dashboard form mirrors this in `inferStatDirection`. */
export function defaultStatDirection(metric: StatMetric, status: StatStatus): StatDirection {
  if (metric === "fail" || (metric === "total" && status === "fail")) return "lower";
  if (metric === "successRate" || metric === "ok" || (metric === "total" && status === "ok")) return "higher";
  return "neutral";
}

/** How a metric stat turns matching events into its number. Names and units match the Series API metrics. */
export const STAT_METRICS = ["total", "valueSum", "valueAvg", "lastValue", "successRate", "ok", "fail"] as const;
export type StatMetric = (typeof STAT_METRICS)[number];

/** The metric reported for a stat whose value comes from a formula rather than one event aggregate. */
export const FORMULA_METRIC = "formula" as const;
export type StatCardMetric = StatMetric | typeof FORMULA_METRIC;

/** Formula size bounds. The tree is parsed, never evaluated as code. */
export const MAX_FORMULA_LENGTH = 500;
export const MAX_FORMULA_NODES = 80;
export const MAX_FORMULA_DEPTH = 16;
export const MAX_FORMULA_INPUTS = 12;
export const MAX_STAT_UNIT = 20;

export interface StatQuery {
  name: string;
  where: PropFilter[];
  status: StatStatus;
  /** Optional only for callers from before metric existed; defaults to total. */
  metric?: StatMetric;
}

export interface StatMetricParts {
  total: number;
  ok: number;
  fail: number;
  valueSum: number;
  valueCount: number;
  lastValue: number | null;
}

export function sumStatMetricParts(list: StatMetricParts[]): StatMetricParts {
  const out: StatMetricParts = { total: 0, ok: 0, fail: 0, valueSum: 0, valueCount: 0, lastValue: null };
  for (const p of list) {
    out.total += p.total;
    out.ok += p.ok;
    out.fail += p.fail;
    out.valueSum += p.valueSum;
    out.valueCount += p.valueCount;
    if (p.lastValue !== null) out.lastValue = (out.lastValue ?? 0) + p.lastValue;
  }
  return out;
}

export function statMetricValue(metric: StatMetric, status: StatStatus, p: StatMetricParts): number | null {
  if (metric === "successRate") return p.ok + p.fail === 0 ? null : p.ok / (p.ok + p.fail);
  if (metric === "valueAvg") return p.valueCount ? p.valueSum / p.valueCount : null;
  if (metric === "valueSum") return p.valueSum;
  if (metric === "lastValue") return p.lastValue;
  if (metric === "ok") return p.ok;
  if (metric === "fail") return p.fail;
  return status === "ok" ? p.ok : status === "fail" ? p.fail : p.total;
}

export interface Stat {
  id: string;
  label: string;
  /** Null on a formula stat, which has no event selection of its own. */
  name: string | null;
  where: Record<string, PropFilter["value"]>;
  status: StatStatus;
  metric: StatCardMetric;
  /** The formula source with stat ids as inputs, or null on a metric stat. */
  formula: string | null;
  /** Distinct stat ids the formula references, in first-use order. */
  inputs: string[];
  /** Display unit the owner chose for a formula, such as `%`, `events/s` or `s`; no conversion is implied. */
  unit: string | null;
  direction: StatDirection;
  createdAt: string;
}

export interface StatInput {
  label: string;
  /** Required on a metric stat; absent on a formula stat. */
  name?: string;
  where?: PropFilter[];
  status?: StatStatus;
  /** Defaults to total for callers from before metric existed. */
  metric?: StatMetric;
  /** Defaults to a direction inferred from the metric and outcome, or neutral for a formula. */
  direction?: StatDirection;
  /** Present on a formula stat. */
  formula?: string;
  /** Display unit of a formula stat; null clears it. */
  unit?: string | null;
}

export const STATS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS stats (
    id TEXT PRIMARY KEY,
    position INTEGER NOT NULL,
    label TEXT NOT NULL,
    name TEXT NOT NULL,
    filter TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
];

/** Added after the first stats release; existing rows keep their increment-total metric (`total`). */
export const STATS_MIGRATIONS = [`ALTER TABLE stats ADD COLUMN metric TEXT NOT NULL DEFAULT 'total'`];

/**
 * The direction column, added after stats first shipped. Like the marks idempotency key this is
 * ensured outside the counted migrations: those are ordered, and a migration added in the middle
 * of them would never run on buckets that already passed its position.
 */
export function ensureStatDirection(sql: SqlLike): void {
  const exists = sql.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'stats'`).toArray().length > 0;
  if (!exists) return;
  const hasColumn = sql.exec<{ name: string }>(`PRAGMA table_info(stats)`).toArray().some((c) => c.name === "direction");
  if (hasColumn) return;
  sql.exec(`ALTER TABLE stats ADD COLUMN direction TEXT NOT NULL DEFAULT 'neutral'`);
  sql.exec(`UPDATE stats SET direction = CASE
    WHEN metric = 'fail' OR (metric = 'total' AND status = 'fail') THEN 'lower'
    WHEN metric IN ('successRate', 'ok') OR (metric = 'total' AND status = 'ok') THEN 'higher'
    ELSE 'neutral'
  END`);
}

/** Formula source and display units, added after metric stats first shipped. Nullable columns keep old rows unchanged. */
export function ensureStatFormula(sql: SqlLike): void {
  const exists = sql.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'stats'`).toArray().length > 0;
  if (!exists) return;
  const columns = sql.exec<{ name: string }>(`PRAGMA table_info(stats)`).toArray().map((c) => c.name);
  if (!columns.includes("formula")) sql.exec(`ALTER TABLE stats ADD COLUMN formula TEXT`);
  if (!columns.includes("unit")) sql.exec(`ALTER TABLE stats ADD COLUMN unit TEXT`);
}

interface StatRow {
  id: string;
  label: string;
  name: string;
  filter: string;
  status: string;
  metric: string | null;
  direction: string | null;
  formula?: string | null;
  unit?: string | null;
  created_at: number;
}

function stat(r: StatRow): Stat {
  const where = JSON.parse(r.filter) as PropFilter[];
  const formula = typeof r.formula === "string" && r.formula.trim() ? r.formula.trim() : null;
  const metric: StatCardMetric = formula
    ? FORMULA_METRIC
    : STAT_METRICS.includes(r.metric as StatMetric)
      ? (r.metric as StatMetric)
      : "total";
  const status = r.status as StatStatus;
  const parsed = formula ? parseFormula(formula) : null;
  return {
    id: r.id,
    label: r.label,
    name: formula ? null : r.name,
    where: Object.fromEntries(where.map((w) => [w.key, w.value])),
    status,
    metric,
    formula,
    inputs: formula && parsed && typeof parsed !== "string" ? formulaInputs(parsed) : [],
    unit: formula && typeof r.unit === "string" && r.unit ? r.unit : null,
    direction: STAT_DIRECTIONS.includes(r.direction as StatDirection)
      ? (r.direction as StatDirection)
      : formula
        ? "neutral"
        : defaultStatDirection(metric as StatMetric, status),
    createdAt: new Date(Number(r.created_at)).toISOString(),
  };
}

/** The event query of a metric stat. Formula stats have none; their inputs' queries are evaluated instead. */
export function statQuery(s: Stat): StatQuery {
  if (s.formula || !s.name) throw new Error("formula stats have no event query");
  return { name: s.name, where: Object.entries(s.where).map(([key, value]) => ({ key, value })), status: s.status, metric: s.metric as StatMetric };
}

export class StatStore {
  constructor(private readonly sql: SqlLike) {}

  list(): Stat[] {
    return this.sql
      .exec<StatRow>(`SELECT id, label, name, filter, status, metric, direction, formula, unit, created_at FROM stats ORDER BY position, created_at, id`)
      .toArray()
      .map(stat);
  }

  /** Null when there are already `MAX_STATS`. New stats go last. */
  add(id: string, s: StatInput, now: number): Stat | null {
    const row = this.sql.exec<{ n: number; p: number | null }>(`SELECT COUNT(*) AS n, MAX(position) AS p FROM stats`).toArray()[0];
    if (Number(row?.n ?? 0) >= MAX_STATS) return null;
    const position = row?.p === null || row?.p === undefined ? 0 : Number(row.p) + 1;
    const formula = typeof s.formula === "string" ? s.formula.trim() : null;
    const metric = formula ? FORMULA_METRIC : (s.metric ?? "total");
    const status = formula ? "all" : (s.status ?? "all");
    this.sql.exec(
      `INSERT INTO stats (id, position, label, name, filter, status, metric, direction, formula, unit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      position,
      s.label,
      formula ? "" : (s.name ?? ""),
      JSON.stringify(formula ? [] : (s.where ?? [])),
      status,
      metric,
      s.direction ?? (formula ? "neutral" : defaultStatDirection(metric as StatMetric, status)),
      formula,
      formula ? (s.unit ?? null) : null,
      now,
    );
    return this.list().find((x) => x.id === id)!;
  }

  /** Null when there is no such stat. */
  update(id: string, s: Partial<StatInput>): Stat | null {
    const current = this.list().find((x) => x.id === id);
    if (!current) return null;
    if (current.formula) {
      const formula = s.formula ?? current.formula;
      const unit = s.unit !== undefined ? s.unit : current.unit;
      this.sql.exec(
        `UPDATE stats SET label = ?, name = '', filter = '[]', status = 'all', metric = ?, direction = ?, formula = ?, unit = ? WHERE id = ?`,
        s.label ?? current.label,
        FORMULA_METRIC,
        s.direction ?? current.direction,
        formula,
        unit ?? null,
        id,
      );
      return this.list().find((x) => x.id === id)!;
    }
    const next = { ...statQuery(current), label: current.label, ...s };
    this.sql.exec(
      `UPDATE stats SET label = ?, name = ?, filter = ?, status = ?, metric = ?, direction = ?, formula = NULL, unit = NULL WHERE id = ?`,
      next.label,
      next.name,
      JSON.stringify(next.where),
      next.status,
      next.metric ?? current.metric,
      s.direction ?? current.direction,
      id,
    );
    return this.list().find((x) => x.id === id)!;
  }

  /** Puts the stats in the given order; ids not named keep their order after the named ones. False when an id is unknown. */
  reorder(ids: string[]): boolean {
    const current = this.list().map((s) => s.id);
    if (ids.some((id) => !current.includes(id))) return false;
    const order = [...new Set(ids), ...current.filter((id) => !ids.includes(id))];
    order.forEach((id, i) => this.sql.exec(`UPDATE stats SET position = ? WHERE id = ?`, i, id));
    return true;
  }

  delete(id: string): boolean {
    const found = this.sql.exec(`SELECT 1 AS x FROM stats WHERE id = ?`, id).toArray().length > 0;
    if (found) this.sql.exec(`DELETE FROM stats WHERE id = ?`, id);
    return found;
  }
}

const STATUSES: StatStatus[] = ["all", "ok", "fail"];

/** Why a metric and status cannot be combined, or null when they can. Outcome metrics select their own outcome. */
export function statStatusProblem(metric: StatMetric, status: StatStatus): string | null {
  return metric !== "total" && status !== "all" ? `metric "${metric}" needs status "all"` : null;
}

/** Why a stat cannot be saved as given, or null when it can. Only gauges have a latest reading. */
export function statProblem(metric: StatMetric, status: StatStatus, gauge: boolean): string | null {
  const problem = statStatusProblem(metric, status);
  if (problem) return problem;
  return metric === "lastValue" && !gauge ? 'metric "lastValue" is only for gauge events' : null;
}

/** Property filters from a JSON object, or an error message. */
export function parseWhere(obj: unknown, field = "where"): PropFilter[] | string {
  if (obj === undefined || obj === null) return [];
  if (typeof obj !== "object" || Array.isArray(obj)) return `${field} must be a JSON object of property values`;
  const entries = Object.entries(obj as Record<string, unknown>);
  if (entries.length > MAX_STAT_WHERE) return `${field} takes at most ${MAX_STAT_WHERE} properties`;
  const out: PropFilter[] = [];
  for (const [key, value] of entries) {
    if (!PROP_KEY_RE.test(key)) return `${field} key "${key}" must be 1-50 letters, digits, _ or -`;
    const ok =
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && value.length <= LIMITS.maxPropStringLength);
    if (!ok) return `${field}.${key} must be a string, number, boolean or null`;
    out.push({ key, value: value as PropFilter["value"] });
  }
  return out;
}

export type FormulaNode =
  | { type: "number"; value: number }
  | { type: "input"; id: string }
  | { type: "seconds" }
  | { type: "unary"; op: "+" | "-"; expr: FormulaNode }
  | { type: "binary"; op: "+" | "-" | "*" | "/"; left: FormulaNode; right: FormulaNode };

function formulaShape(node: FormulaNode): { nodes: number; depth: number; inputs: string[] } {
  if (node.type === "number" || node.type === "seconds") return { nodes: 1, depth: 1, inputs: [] };
  if (node.type === "input") return { nodes: 1, depth: 1, inputs: [node.id] };
  if (node.type === "unary") {
    const inner = formulaShape(node.expr);
    return { nodes: inner.nodes + 1, depth: inner.depth + 1, inputs: inner.inputs };
  }
  const left = formulaShape(node.left);
  const right = formulaShape(node.right);
  return { nodes: left.nodes + right.nodes + 1, depth: Math.max(left.depth, right.depth) + 1, inputs: [...left.inputs, ...right.inputs] };
}

/**
 * Parses a bounded arithmetic expression. Inputs are identifiers (the pinned stat ids), `seconds`
 * is the range or trend-point duration in seconds, and numbers are finite decimal constants.
 */
export function parseFormula(source: string): FormulaNode | string {
  const text = source.trim();
  if (!text) return "formula is required";
  if (text.length > MAX_FORMULA_LENGTH) return `formula must be at most ${MAX_FORMULA_LENGTH} characters`;
  let pos = 0;
  const atEnd = () => pos >= text.length;
  const skip = () => {
    while (pos < text.length && /\s/.test(text[pos]!)) pos++;
  };
  const unexpected = (what: string) => {
    skip();
    return atEnd() ? `formula ends unexpectedly; expected ${what}` : `formula expected ${what} at position ${pos + 1}`;
  };

  function expression(): FormulaNode | string {
    let left = term();
    if (typeof left === "string") return left;
    for (;;) {
      skip();
      if (text[pos] !== "+" && text[pos] !== "-") return left;
      const op = text[pos]! as "+" | "-";
      pos++;
      const right = term();
      if (typeof right === "string") return right;
      left = { type: "binary", op, left, right };
    }
  }

  function term(): FormulaNode | string {
    let left = factor();
    if (typeof left === "string") return left;
    for (;;) {
      skip();
      if (text[pos] !== "*" && text[pos] !== "/") return left;
      const op = text[pos]! as "*" | "/";
      pos++;
      const right = factor();
      if (typeof right === "string") return right;
      left = { type: "binary", op, left, right };
    }
  }

  function factor(): FormulaNode | string {
    skip();
    if (text[pos] === "+" || text[pos] === "-") {
      const op = text[pos]! as "+" | "-";
      pos++;
      const inner = factor();
      if (typeof inner === "string") return inner;
      return { type: "unary", op, expr: inner };
    }
    return primary();
  }

  function primary(): FormulaNode | string {
    skip();
    if (atEnd()) return unexpected("a number, stat input or parenthesis");
    const rest = text.slice(pos);
    const number = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest)?.[0];
    if (number) {
      pos += number.length;
      const value = Number(number);
      if (!Number.isFinite(value)) return "formula numbers must be finite";
      return { type: "number", value };
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest)?.[0];
    if (ident) {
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
    return `formula expected a number, stat input or parenthesis at position ${pos + 1}`;
  }

  const parsed = expression();
  if (typeof parsed === "string") return parsed;
  skip();
  if (!atEnd()) return `formula has an unexpected character "${text[pos]}" at position ${pos + 1}`;
  const shape = formulaShape(parsed);
  if (shape.nodes > MAX_FORMULA_NODES) return `formula must have at most ${MAX_FORMULA_NODES} numbers, inputs and operations`;
  if (shape.depth > MAX_FORMULA_DEPTH) return `formula must nest at most ${MAX_FORMULA_DEPTH} levels`;
  if (new Set(shape.inputs).size > MAX_FORMULA_INPUTS) return `formula must use at most ${MAX_FORMULA_INPUTS} stat inputs`;
  return parsed;
}

/** Distinct inputs of a parsed formula, in first-use order. */
export function formulaInputs(node: FormulaNode): string[] {
  return [...new Set(formulaShape(node).inputs)];
}

/** Why a formula cannot produce a number in this range or point. */
export const FORMULA_UNAVAILABLE = [
  "missing_input",
  "input_unavailable",
  "division_by_zero",
  "invalid_formula",
  "cycle",
  "non_finite",
  "raw_scan_limit_exceeded",
  "raw_scan_budget_exceeded",
] as const;
export type FormulaUnavailable = (typeof FORMULA_UNAVAILABLE)[number];

export interface FormulaResolution {
  /** False when the referenced stat no longer exists. */
  found: boolean;
  value: number | null;
  unavailable?: FormulaUnavailable | null;
}

export interface FormulaResult {
  value: number | null;
  unavailable: FormulaUnavailable | null;
  /** The input behind `missing_input` or `input_unavailable`, when there is one. */
  input?: string;
}

/** Evaluates a parsed formula with the given input lookup. No dynamic code execution is involved. */
export function evaluateFormula(node: FormulaNode, resolve: (id: string) => FormulaResolution, seconds: number): FormulaResult {
  type Out = { ok: true; value: number } | { ok: false; unavailable: FormulaUnavailable; input?: string };
  const bad = (unavailable: FormulaUnavailable, input?: string): Out => ({ ok: false, unavailable, ...(input ? { input } : {}) });
  const walk = (n: FormulaNode): Out => {
    if (n.type === "number") return { ok: true, value: n.value };
    if (n.type === "seconds") return { ok: true, value: seconds };
    if (n.type === "input") {
      const input = resolve(n.id);
      if (!input.found) return bad("missing_input", n.id);
      if (input.unavailable === "raw_scan_limit_exceeded" || input.unavailable === "raw_scan_budget_exceeded") return bad(input.unavailable, n.id);
      if (input.unavailable || input.value === null || !Number.isFinite(input.value)) return bad("input_unavailable", n.id);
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
  return out.ok ? { value: out.value, unavailable: null } : { value: null, unavailable: out.unavailable, ...(out.input ? { input: out.input } : {}) };
}

/**
 * Whether a stat counts raw events: it has property filters, or is a formula with such a stat among
 * its transitive inputs. `seen` is shared by the whole walk, so each stat is visited once.
 */
export function statUsesRaw(s: Stat, byId: Map<string, Stat>, seen = new Set<string>()): boolean {
  if (!s.formula) return Object.keys(s.where).length > 0;
  if (seen.has(s.id)) return false;
  seen.add(s.id);
  return s.inputs.some((id) => {
    const input = byId.get(id);
    return input ? statUsesRaw(input, byId, seen) : false;
  });
}

/**
 * Why a formula cannot be saved against the stats of its bucket, or null when it can. References
 * must name existing stats of the same bucket and the graph they form must be acyclic.
 */
export function formulaProblem(source: string, stats: Stat[], selfId: string): string | null {
  const parsed = parseFormula(source);
  if (typeof parsed === "string") return parsed;
  const refs = formulaInputs(parsed);
  if (!refs.length) return "formula must reference at least one pinned stat";
  if (refs.includes(selfId)) return "formula inputs must not form a cycle";
  const byId = new Map(stats.map((s) => [s.id, s]));
  for (const ref of refs) {
    if (!byId.has(ref)) return `input "${ref}" is not a stat in this bucket`;
  }
  const expressions = new Map<string, FormulaNode>();
  for (const s of stats) {
    if (!s.formula || s.id === selfId) continue;
    const existing = parseFormula(s.formula);
    if (typeof existing !== "string") expressions.set(s.id, existing);
  }
  expressions.set(selfId, parsed);
  const visiting = new Set<string>();
  const done = new Set<string>();
  const cyclic = (id: string): boolean => {
    if (done.has(id)) return false;
    if (visiting.has(id)) return true;
    visiting.add(id);
    const expression = expressions.get(id);
    if (expression) {
      for (const ref of formulaInputs(expression)) {
        if (ref === id || (expressions.has(ref) && cyclic(ref))) return true;
      }
    }
    visiting.delete(id);
    done.add(id);
    return false;
  };
  return cyclic(selfId) ? "formula inputs must not form a cycle" : null;
}

function parseUnit(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const unit = raw.trim();
  if (!unit) return null;
  // A display unit is short printable text; no conversion is attached to it.
  return unit.length <= MAX_STAT_UNIT && !/[\u0000-\u001f\u007f-\u009f]/.test(unit) ? unit : undefined;
}

/**
 * A stat from a request body, or an error message. With `partial`, only the fields given are
 * checked and returned, for an update.
 */
export function parseStat(body: Record<string, unknown>, partial: boolean): Partial<StatInput> | string {
  const out: Partial<StatInput> = {};
  if (!partial || body.label !== undefined) {
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label || label.length > 60) return "label must be 1 to 60 characters";
    out.label = label;
  }

  const unit = parseUnit(body.unit);
  if (body.unit !== undefined && unit === undefined) return `unit must be at most ${MAX_STAT_UNIT} printable characters`;

  if (body.formula !== undefined) {
    for (const field of ["name", "where", "status", "metric"]) {
      if (body[field] !== undefined) return `a formula stat does not take ${field}`;
    }
    if (typeof body.formula !== "string") return "formula must be a string";
    const formula = body.formula.trim();
    const parsed = parseFormula(formula);
    if (typeof parsed === "string") return parsed;
    out.formula = formula;
    if (unit !== undefined) out.unit = unit;
    if (!partial || body.direction !== undefined) {
      const direction = body.direction ?? "neutral";
      if (!STAT_DIRECTIONS.includes(direction as StatDirection)) return `direction must be one of ${STAT_DIRECTIONS.join(", ")}`;
      out.direction = direction as StatDirection;
    }
    return out;
  }

  if (!partial && body.unit !== undefined) return "unit is only for formula stats";
  if (partial && body.unit !== undefined) out.unit = unit ?? null;

  if (!partial || body.name !== undefined) {
    if (typeof body.name !== "string" || !NAME_RE.test(body.name)) return "name must be a valid event name";
    out.name = body.name;
  }
  if (!partial || body.where !== undefined) {
    const where = parseWhere(body.where);
    if (typeof where === "string") return where;
    out.where = where;
  }
  if (!partial || body.status !== undefined) {
    const status = body.status ?? "all";
    if (!STATUSES.includes(status as StatStatus)) return 'status must be "all", "ok" or "fail"';
    out.status = status as StatStatus;
  }
  if (!partial || body.metric !== undefined) {
    const metric = body.metric ?? "total";
    if (!STAT_METRICS.includes(metric as StatMetric)) return `metric must be one of ${STAT_METRICS.join(", ")}`;
    out.metric = metric as StatMetric;
  }
  if (!partial || body.direction !== undefined) {
    const direction = body.direction ?? defaultStatDirection((out.metric ?? "total") as StatMetric, (out.status ?? "all") as StatStatus);
    if (!STAT_DIRECTIONS.includes(direction as StatDirection)) return `direction must be one of ${STAT_DIRECTIONS.join(", ")}`;
    out.direction = direction as StatDirection;
  }
  if (out.metric !== undefined && out.status !== undefined) {
    const problem = statStatusProblem(out.metric, out.status);
    if (problem) return problem;
  }
  return out;
}
