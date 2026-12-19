import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { StatStore, parseStat, statProblem } from "../src/stats";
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
    db.prepare(`UPDATE meta SET v = ? WHERE k = 'schema'`).run(String(schema - 15));

    const upgraded = new Store(sql, transaction);
    expect(upgraded.isReady()).toBe(true);
    const stats = new StatStore(sql);
    expect(stats.list().map((s) => [s.id, s.label, s.status, s.metric])).toEqual([
      ["st_old", "Old count", "fail", "total"],
      ["st_next", "Old second", "all", "total"],
    ]);
    // Editing and adding work with the new column after the upgrade.
    expect(stats.update("st_old", { metric: "successRate", status: "all" })).toMatchObject({ id: "st_old", metric: "successRate", status: "all" });
    expect(stats.add("st_new", { label: "New", name: "users", where: [], status: "all", metric: "lastValue" }, T0 + 2)).toMatchObject({
      id: "st_new",
      metric: "lastValue",
    });
  });
});
