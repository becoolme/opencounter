import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  ensureMarkIdempotency,
  MARKS_SCHEMA,
  MarkStore,
  MAX_MARKS,
  parseMark,
  type MarkInput,
} from "../src/marks";
import { RegistryStore } from "../src/projects";
import { Store } from "../src/store";
import { memorySql, memoryTransaction } from "./memory-store";

const T0 = Date.UTC(2026, 11, 9, 0, 0, 0);

function input(extra: Partial<MarkInput> = {}): MarkInput {
  return { at: T0, title: "Deploy", note: null, name: null, url: null, idempotencyKey: null, ...extra };
}

function markDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  const sql = memorySql(db);
  for (const statement of MARKS_SCHEMA) sql.exec(statement);
  ensureMarkIdempotency(sql);
  return db;
}

describe("marks idempotency", () => {
  it("returns the existing mark for an identical key and refuses a changed payload", () => {
    const db = markDb();
    const store = new MarkStore(memorySql(db));
    const first = store.add("", "mk_1", input({ title: "Deploy v2", idempotencyKey: "deploy:1" }), T0 + 1);
    expect(first).toMatchObject({ duplicate: false, mark: { id: "mk_1", idempotencyKey: "deploy:1" } });

    const again = store.add("", "mk_2", input({ title: "Deploy v2", idempotencyKey: "deploy:1" }), T0 + 2);
    expect(again).toMatchObject({ duplicate: true, mark: { id: "mk_1", createdAt: new Date(T0 + 1).toISOString() } });
    expect(store.list("", { from: 0, to: T0 + 10, name: null, limit: 10 })).toHaveLength(1);

    expect(store.add("", "mk_3", input({ title: "Deploy v3", idempotencyKey: "deploy:1" }), T0 + 3)).toBe("conflict");
    expect(store.list("", { from: 0, to: T0 + 10, name: null, limit: 10 })).toHaveLength(1);

    // The same key in another bucket or project scope is independent.
    const otherScope = store.add("shop", "mk_4", input({ title: "Deploy v2", idempotencyKey: "deploy:1" }), T0 + 4);
    expect(otherScope).toMatchObject({ duplicate: false, mark: { id: "mk_4" } });
  });

  it("ignores a defaulted time when replaying a keyed mark but rejects an explicit different time", () => {
    const db = markDb();
    const store = new MarkStore(memorySql(db));
    const first = parseMark({ title: "Keyed release", idempotencyKey: "deploy:default-time" }, T0);
    expect(typeof first).not.toBe("string");
    if (typeof first === "string") return;
    expect(first.atExplicit).toBe(false);
    expect(store.add("", "mk_1", first, T0)).toMatchObject({ duplicate: false, mark: { at: new Date(T0).toISOString() } });

    const retry = parseMark({ title: "Keyed release", idempotencyKey: "deploy:default-time" }, T0 + 5_000);
    if (typeof retry === "string") return;
    expect(store.add("", "mk_2", retry, T0 + 5_000)).toMatchObject({
      duplicate: true,
      mark: { id: "mk_1", at: new Date(T0).toISOString() },
    });

    const explicitOther = parseMark(
      { title: "Keyed release", idempotencyKey: "deploy:default-time", at: new Date(T0 + 6_000).toISOString() },
      T0 + 6_000,
    );
    if (typeof explicitOther === "string") return;
    expect(store.add("", "mk_3", explicitOther, T0 + 6_000)).toBe("conflict");
  });

  it("keeps unkeyed manual marks repeatable", () => {
    const db = markDb();
    const store = new MarkStore(memorySql(db));
    const a = store.add("", "mk_1", input({ title: "Manual note" }), T0);
    const b = store.add("", "mk_2", input({ title: "Manual note" }), T0 + 1);
    expect(a).toMatchObject({ duplicate: false, mark: { id: "mk_1", idempotencyKey: null } });
    expect(b).toMatchObject({ duplicate: false, mark: { id: "mk_2" } });
    expect(store.list("", { from: 0, to: T0 + 10, name: null, limit: 10 }).map((m) => m.id).sort()).toEqual(["mk_1", "mk_2"]);
  });

  it("returns duplicates even when a full scope refuses new marks", () => {
    const db = markDb();
    const sql = memorySql(db);
    const store = new MarkStore(sql);
    const existing = store.add("full", "mk_first", input({ title: "First", idempotencyKey: "key-first" }), T0);
    expect(existing).toMatchObject({ duplicate: false });
    sql.exec(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO marks (id, scope, ts, title, note, name, url, idempotency_key, created_at)
       SELECT 'mk_' || i, 'full', ?, 'Seeded', NULL, NULL, NULL, NULL, ? FROM n`,
      MAX_MARKS - 1,
      T0,
      T0,
    );
    expect(store.add("full", "mk_duplicate", input({ title: "First", idempotencyKey: "key-first" }), T0 + 2)).toMatchObject({
      duplicate: true,
      mark: { id: "mk_first" },
    });
    expect(store.add("full", "mk_new", input({ title: "Late", idempotencyKey: "key-late" }), T0 + 2)).toBe("full");
  });

  it("migrates an older bucket marks table when the bucket opens", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    sql.exec(`CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY)`);
    sql.exec(`INSERT INTO meta (k, v) VALUES ('schema', '9999')`);
    sql.exec(
      `CREATE TABLE marks (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, ts INTEGER NOT NULL, title TEXT NOT NULL,
        note TEXT, name TEXT, url TEXT, created_at INTEGER NOT NULL
      )`,
    );
    sql.exec(`CREATE INDEX marks_scope_ts ON marks (scope, ts)`);
    sql.exec(
      `INSERT INTO marks (id, scope, ts, title, note, name, url, created_at) VALUES ('mk_old', '', ?, 'Old bucket mark', NULL, NULL, NULL, ?)`,
      T0,
      T0,
    );
    const store = new Store(sql, memoryTransaction(db));
    expect(store.isReady()).toBe(true);
    const marks = new MarkStore(sql);
    expect(marks.list("", { from: 0, to: T0 + 1, name: null, limit: 10 })).toEqual([
      {
        id: "mk_old",
        at: new Date(T0).toISOString(),
        title: "Old bucket mark",
        note: null,
        name: null,
        url: null,
        idempotencyKey: null,
        createdAt: new Date(T0).toISOString(),
      },
    ]);
    const added = marks.add("", "mk_new", input({ title: "New", idempotencyKey: "deploy:1" }), T0 + 1);
    expect(added).toMatchObject({ duplicate: false, mark: { idempotencyKey: "deploy:1" } });
  });

  it("migrates an older registry marks table without losing marks", () => {
    const db = new DatabaseSync(":memory:");
    const sql = memorySql(db);
    sql.exec(
      `CREATE TABLE marks (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, ts INTEGER NOT NULL, title TEXT NOT NULL,
        note TEXT, name TEXT, url TEXT, created_at INTEGER NOT NULL
      )`,
    );
    sql.exec(`CREATE INDEX marks_scope_ts ON marks (scope, ts)`);
    sql.exec(
      `INSERT INTO marks (id, scope, ts, title, note, name, url, created_at) VALUES ('mk_old', 'shop', ?, 'Old mark', NULL, NULL, NULL, ?)`,
      T0,
      T0,
    );
    new RegistryStore(sql, memoryTransaction(db));
    const store = new MarkStore(sql);
    expect(store.list("shop", { from: 0, to: T0 + 1, name: null, limit: 10 })).toEqual([
      {
        id: "mk_old",
        at: new Date(T0).toISOString(),
        title: "Old mark",
        note: null,
        name: null,
        url: null,
        idempotencyKey: null,
        createdAt: new Date(T0).toISOString(),
      },
    ]);
    const added = store.add("shop", "mk_new", input({ title: "New", idempotencyKey: "deploy:1" }), T0 + 1);
    expect(added).toMatchObject({ duplicate: false, mark: { idempotencyKey: "deploy:1" } });
    expect(store.add("shop", "mk_replay", input({ title: "New", idempotencyKey: "deploy:1" }), T0 + 2)).toMatchObject({
      duplicate: true,
      mark: { id: "mk_new" },
    });
  });
});

describe("parseMark", () => {
  it("accepts a bounded visible idempotency key and defaults it to null", () => {
    const base = { title: "Deploy" };
    expect(parseMark(base, T0)).toMatchObject({ idempotencyKey: null });
    expect(parseMark({ ...base, idempotencyKey: "vibeploy:project:shop:dep-1" }, T0)).toMatchObject({
      idempotencyKey: "vibeploy:project:shop:dep-1",
    });
    expect(parseMark({ ...base, idempotencyKey: "x".repeat(200) }, T0)).toMatchObject({ idempotencyKey: "x".repeat(200) });
  });

  it("refuses malformed idempotency keys", () => {
    for (const bad of ["", "has space", "line\nbreak", "\t", "x".repeat(201), 42, {}, []]) {
      expect(parseMark({ title: "Deploy", idempotencyKey: bad }, T0), JSON.stringify(bad)).toBe(
        "idempotencyKey must be 1 to 200 visible ASCII characters without spaces",
      );
    }
  });
});
