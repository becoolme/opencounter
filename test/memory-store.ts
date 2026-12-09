import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Store, type SqlLike } from "../src/store";

/** In-memory node:sqlite behind the slice of Durable Object SQL storage the code uses. */
export function memorySql(db = new DatabaseSync(":memory:")): SqlLike {
  return {
    exec<T>(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as SQLInputValue[]));
      return { toArray: () => rows as T[] };
    },
  };
}

/** A Store on in-memory node:sqlite, standing in for a Durable Object's SQLite storage. */
export function memoryStore(): Store {
  const db = new DatabaseSync(":memory:");
  const sql = memorySql(db);
  const transaction = <T>(fn: () => T): T => {
    db.exec("BEGIN");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  return new Store(sql, transaction);
}
