import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { StatStore, evaluateFormula, formulaProblem, parseFormula, parseStat, statProblem, statUsesRaw, type Stat } from "../src/stats";
import { Store } from "../src/store";
import { memorySql, memoryTransaction } from "./memory-store";

const T0 = Date.UTC(2026, 11, 9, 0, 0, 0);

describe("parseStat", () => {
  it("defaults metric to total and validates the selector", () => {
    expect(parseStat({ label: "All", name: "fetch" }, false)).toEqual({
      label: "All",
      name: "fetch",
      where: [],
      status: "all",
      metric: "total",
      direction: "neutral",
    });
    expect(parseStat({ label: "Avg", name: "fetch", metric: "valueAvg" }, false)).toMatchObject({ metric: "valueAvg", status: "all" });
    expect(parseStat({ label: "x", name: "fetch", metric: "median" }, false)).toContain("metric must be one of");
    expect(parseStat({ metric: "sum" }, true)).toContain("metric must be one of");
    expect(parseStat({ metric: "valueAvg" }, true)).toEqual({ metric: "valueAvg" });
  });

  it("rejects incompatible metric and status combinations", () => {
    for (const metric of ["valueSum", "valueAvg", "lastValue", "successRate", "ok", "fail"]) {
      expect(parseStat({ label: "x", name: "fetch", metric, status: "ok" }, false), metric).toBe(`metric "${metric}" needs status "all"`);
    }
    expect(parseStat({ metric: "successRate", status: "fail" }, true)).toBe('metric "successRate" needs status "all"');
    expect(parseStat({ metric: "valueAvg", status: "all" }, true)).toEqual({ metric: "valueAvg", status: "all" });
    expect(statProblem("lastValue", "all", false)).toBe('metric "lastValue" is only for gauge events');
    expect(statProblem("lastValue", "all", true)).toBeNull();
    expect(statProblem("fail", "fail", true)).toBe('metric "fail" needs status "all"');
  });

  it("validates direction and infers it from the metric and outcome", () => {
    expect(parseStat({ label: "x", name: "fetch", direction: "sideways" }, false)).toContain("direction must be one of");
    expect(parseStat({ direction: "sideways" }, true)).toContain("direction must be one of");
    expect(parseStat({ direction: "lower" }, true)).toEqual({ direction: "lower" });
    // Inferred: failures better falling, successes better rising, everything else neutral.
    expect(parseStat({ label: "x", name: "fetch", status: "fail" }, false)).toMatchObject({ direction: "lower" });
    expect(parseStat({ label: "x", name: "fetch", metric: "fail" }, false)).toMatchObject({ direction: "lower" });
    expect(parseStat({ label: "x", name: "fetch", status: "ok" }, false)).toMatchObject({ direction: "higher" });
    expect(parseStat({ label: "x", name: "fetch", metric: "successRate" }, false)).toMatchObject({ direction: "higher" });
    expect(parseStat({ label: "x", name: "fetch", metric: "ok" }, false)).toMatchObject({ direction: "higher" });
    expect(parseStat({ label: "x", name: "fetch", metric: "valueAvg" }, false)).toMatchObject({ direction: "neutral" });
    // An explicit direction wins over the inference.
    expect(parseStat({ label: "x", name: "fetch", metric: "successRate", direction: "neutral" }, false)).toMatchObject({ direction: "neutral" });
  });
});

describe("StatStore", () => {
  it("stores, edits and reorders metric selections while keeping ids and other fields", () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), memoryTransaction(db));
    store.initialize("hash", T0);
    const stats = new StatStore(memorySql(db));
    const first = stats.add("st_first", { label: "All", name: "fetch", where: [], status: "all", metric: "total" }, T0)!;
    expect(first.metric).toBe("total");
    const second = stats.add("st_second", { label: "Avg", name: "fetch", where: [{ key: "plan", value: "pro" }], status: "all", metric: "valueAvg" }, T0 + 1)!;
    expect(second.metric).toBe("valueAvg");

    // Directions are stored and edited like the other fields, and inferred when omitted.
    expect(first.direction).toBe("neutral");
    const directed = stats.add("st_dir", { label: "Queue", name: "queue", where: [], status: "all", metric: "total", direction: "lower" }, T0 + 2)!;
    expect(directed.direction).toBe("lower");
    expect(stats.update("st_dir", { label: "Queue depth" })!.direction).toBe("lower");
    expect(stats.update("st_dir", { direction: "higher" })!.direction).toBe("higher");
    stats.delete("st_dir");

    // Editing only the label keeps metric, filters and status; editing metric keeps the rest.
    expect(stats.update("st_second", { label: "Average fetch" })!.metric).toBe("valueAvg");
    const edited = stats.update("st_second", { metric: "valueSum" })!;
    expect(edited).toMatchObject({ id: "st_second", label: "Average fetch", name: "fetch", status: "all", metric: "valueSum" });
    expect(edited.where).toEqual({ plan: "pro" });
    expect(stats.reorder(["st_second"])).toBe(true);
    expect(stats.list().map((s) => [s.id, s.metric])).toEqual([["st_second", "valueSum"], ["st_first", "total"]]);
  });

  it("loads pre-migration stats rows as total and brings the table up to date", () => {
    const db = new DatabaseSync(":memory:");
    const transaction = memoryTransaction(db);
    const sql = memorySql(db);
    const store = new Store(sql, transaction);
    expect(store.initialize("hash", T0)).toBe(true);
    // Put the stats table back the way releases before metric stored it, behind by one migration.
    db.exec(`DROP TABLE stats`);
    db.exec(`ALTER TABLE events DROP COLUMN increment`);
    db.exec(`CREATE TABLE stats (
      id TEXT PRIMARY KEY,
      position INTEGER NOT NULL,
      label TEXT NOT NULL,
      name TEXT NOT NULL,
      filter TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    db.prepare(`INSERT INTO stats VALUES (?, ?, ?, ?, ?, ?, ?)`).run("st_old", 0, "Old count", "fetch", JSON.stringify([{ key: "plan", value: "pro" }]), "fail", T0);
    db.prepare(`INSERT INTO stats VALUES (?, ?, ?, ?, ?, ?, ?)`).run("st_next", 1, "Old second", "fetch", "[]", "all", T0 + 1);
    const schema = Number((db.prepare(`SELECT v FROM meta WHERE k = 'schema'`).get() as { v: string }).v);
    db.exec(`ALTER TABLE events DROP COLUMN web`);
    db.exec(`DROP INDEX idempotency_keys_name; ALTER TABLE idempotency_keys DROP COLUMN name`);
    db.prepare(`UPDATE meta SET v = ? WHERE k = 'schema'`).run(String(schema - 20));

    const upgraded = new Store(sql, transaction);
    expect(upgraded.isReady()).toBe(true);
    const stats = new StatStore(sql);
    // Rows from before either column load as total, with the direction their outcome implies.
    expect(stats.list().map((s) => [s.id, s.label, s.status, s.metric, s.direction])).toEqual([
      ["st_old", "Old count", "fail", "total", "lower"],
      ["st_next", "Old second", "all", "total", "neutral"],
    ]);
    // Existing rows have no formula or unit; the nullable columns are present after the upgrade.
    expect(stats.list().every((s) => s.formula === null && s.unit === null && s.inputs.length === 0)).toBe(true);
    // Editing and adding work with the new columns after the upgrade.
    expect(stats.update("st_old", { metric: "successRate", status: "all" })).toMatchObject({ id: "st_old", metric: "successRate", status: "all" });
    expect(stats.add("st_new", { label: "New", name: "users", where: [], status: "all", metric: "lastValue" }, T0 + 2)).toMatchObject({
      id: "st_new",
      metric: "lastValue",
    });
    expect(stats.add("st_derivedold", { label: "Derived", formula: "st_new / seconds", unit: "events/s" }, T0 + 3)).toMatchObject({
      metric: "formula",
      inputs: ["st_new"],
      unit: "events/s",
    });
  });

  it("backfills direction for stats stored before it existed, by metric and outcome", () => {
    const db = new DatabaseSync(":memory:");
    const transaction = memoryTransaction(db);
    const sql = memorySql(db);
    new Store(sql, transaction).initialize("hash", T0);
    // The state of a bucket written after metric but before direction: drop only direction.
    db.exec(`ALTER TABLE stats DROP COLUMN direction`);
    const add = (id: string, metric: string, status = "all") =>
      db.prepare(`INSERT INTO stats (id, position, label, name, filter, status, metric, created_at) VALUES (?, 0, ?, 'fetch', '[]', ?, ?, ?)`).run(id, id, status, metric, T0);
    add("st_rate", "successRate");
    add("st_ok", "ok");
    add("st_failm", "fail");
    add("st_avg", "valueAvg");
    add("st_totalok", "total", "ok");
    add("st_totalfail", "total", "fail");
    add("st_totalall", "total", "all");

    const upgraded = new Store(sql, transaction);
    expect(upgraded.isReady()).toBe(true);
    const stats = new StatStore(sql);
    expect(Object.fromEntries(stats.list().map((s) => [s.id, s.direction]))).toEqual({
      st_rate: "higher",
      st_ok: "higher",
      st_failm: "lower",
      st_avg: "neutral",
      st_totalok: "higher",
      st_totalfail: "lower",
      st_totalall: "neutral",
    });
    // Ensuring again changes nothing, and an explicit direction survives.
    stats.update("st_rate", { direction: "neutral" });
    expect(new Store(sql, transaction).isReady()).toBe(true);
    expect(new StatStore(sql).list().find((s) => s.id === "st_rate")!.direction).toBe("neutral");
  });
});


describe("formula stats", () => {
  it("parses precedence, parentheses, constants, unary signs and seconds without eval", () => {
    const plain = parseFormula("2 + 3 * 4");
    const grouped = parseFormula("(2 + 3) * 4");
    const signed = parseFormula("-2 * (3 + -1)");
    const timed = parseFormula("10 / seconds");
    expect(typeof plain).not.toBe("string");
    expect(typeof grouped).not.toBe("string");
    expect(typeof signed).not.toBe("string");
    expect(typeof timed).not.toBe("string");
    if (typeof plain === "string" || typeof grouped === "string" || typeof signed === "string" || typeof timed === "string") return;
    const none = () => ({ found: false, value: null });
    expect(evaluateFormula(plain, none, 60)).toMatchObject({ value: 14, unavailable: null });
    expect(evaluateFormula(grouped, none, 60)).toMatchObject({ value: 20, unavailable: null });
    expect(evaluateFormula(signed, none, 60)).toMatchObject({ value: -4, unavailable: null });
    expect(evaluateFormula(timed, none, 60).value).toBeCloseTo(10 / 60);
  });

  it("preserves real zero and distinguishes division, missing and unavailable inputs", () => {
    const zero = parseFormula("st_empty / seconds");
    const ratio = parseFormula("st_empty / st_zero");
    const missing = parseFormula("st_missing + 1");
    const unavailable = parseFormula("st_null + 1");
    for (const ast of [zero, ratio, missing, unavailable]) expect(typeof ast).not.toBe("string");
    if (typeof zero === "string" || typeof ratio === "string" || typeof missing === "string" || typeof unavailable === "string") return;
    const values = new Map([
      ["st_empty", { found: true, value: 0 }],
      ["st_zero", { found: true, value: 0 }],
      ["st_null", { found: true, value: null }],
    ]);
    const resolve = (id: string) => values.get(id) ?? { found: false, value: null };
    expect(evaluateFormula(zero, resolve, 10)).toMatchObject({ value: 0, unavailable: null });
    expect(evaluateFormula(ratio, resolve, 10)).toMatchObject({ value: null, unavailable: "division_by_zero" });
    expect(evaluateFormula(missing, resolve, 10)).toMatchObject({ value: null, unavailable: "missing_input", input: "st_missing" });
    expect(evaluateFormula(unavailable, resolve, 10)).toMatchObject({ value: null, unavailable: "input_unavailable", input: "st_null" });
  });

  it("validates formula bodies and stores their source, inputs and display unit", () => {
    expect(parseStat({ label: "Derived", formula: "100 * st_ok / st_all", unit: "%" }, false)).toEqual({
      label: "Derived",
      formula: "100 * st_ok / st_all",
      unit: "%",
      direction: "neutral",
    });
    expect(parseStat({ label: "x", formula: "1 +", }, false)).toContain("formula");
    expect(parseStat({ label: "x", formula: "st_a", name: "event" }, false)).toContain("does not take name");
    expect(parseStat({ label: "x", formula: "1" }, false)).toEqual(expect.objectContaining({ formula: "1" }));
    expect(parseStat({ label: "x", name: "event", unit: "%" }, false)).toBe("unit is only for formula stats");
    expect(parseStat({ label: "x", formula: "st_a", unit: "bad\u007f" }, false)).toContain("printable characters");
    expect(parseStat({ label: "x", formula: "1".repeat(501) }, false)).toContain("at most 500 characters");
    expect(parseFormula("1e400")).toBe("formula numbers must be finite");
    expect(parseFormula("st_a;globalThis")).toContain("unexpected character");
    expect(parseFormula(Array.from({ length: 20 }, () => "1").join("+"))).toContain("at most 16 levels");

    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), memoryTransaction(db));
    store.initialize("hash", T0);
    const stats = new StatStore(memorySql(db));
    const input = stats.add("st_input", { label: "Input", name: "fetch", where: [], status: "all", metric: "total" }, T0)!;
    const derived = stats.add("st_derived", { label: "Derived", formula: `${input.id} / seconds`, unit: "events/s" }, T0 + 1)!;
    expect(derived).toMatchObject({ metric: "formula", name: null, formula: `${input.id} / seconds`, inputs: [input.id], unit: "events/s", direction: "neutral" });
    expect(stats.update(derived.id, { unit: null })).toMatchObject({ unit: null, formula: derived.formula });
  });

  it("rejects missing inputs and direct or indirect cycles when a formula is saved", () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(memorySql(db), memoryTransaction(db));
    store.initialize("hash", T0);
    const stats = new StatStore(memorySql(db));
    const input = stats.add("st_input", { label: "Input", name: "fetch", where: [], status: "all" }, T0)!;
    expect(formulaProblem(`${input.id} + 1`, stats.list(), "st_new")).toBeNull();
    expect(formulaProblem("st_elsewhere + 1", stats.list(), "st_new")).toBe('input "st_elsewhere" is not a stat in this bucket');
    expect(formulaProblem("1 + 2", stats.list(), "st_new")).toBe("formula must reference at least one pinned stat");

    const first = stats.add("st_firstf", { label: "First", formula: `${input.id} + 1` }, T0 + 1)!;
    const second = stats.add("st_secondf", { label: "Second", formula: `${first.id} + 1` }, T0 + 2)!;
    expect(formulaProblem(`${second.id} + 1`, stats.list(), first.id)).toBe("formula inputs must not form a cycle");
    expect(formulaProblem(`${first.id} + 1`, stats.list(), first.id)).toBe("formula inputs must not form a cycle");
  });

  it("finds filtered inputs through nested formulas, cycles and dense graphs in one walk", () => {
    const byId = new Map<string, Stat>();
    let reads = 0;
    const add = (id: string, inputs: string[] | null, where = {}) =>
      byId.set(id, { id, where, formula: inputs && inputs.join(" + "), get inputs() { reads++; return inputs ?? []; } } as unknown as Stat);
    const uses = (id: string) => statUsesRaw(byId.get(id)!, byId);
    add("st_all", null);
    add("st_pro", null, { plan: "pro" });
    add("st_sum", ["st_all", "st_gone"]);
    add("st_pct", ["st_sum", "st_pro"]);
    add("st_nested", ["st_sum", "st_pct"]);
    // Saved formulas cannot form a cycle; one still ends, and finds its raw input from either side.
    add("st_x", ["st_y", "st_pro"]);
    add("st_y", ["st_x"]);
    expect(["st_all", "st_pro", "st_sum", "st_pct", "st_nested", "st_x", "st_y"].map(uses)).toEqual([false, true, false, true, true, true, true]);

    const ids = ["st_all"];
    for (let i = 1; i < 24; i++) {
      add("st_" + i, ids.slice(-12));
      ids.push("st_" + i);
    }
    reads = 0;
    expect(uses("st_23")).toBe(false);
    expect(reads).toBe(23);
  });
});
