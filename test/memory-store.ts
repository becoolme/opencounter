import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { RegistryStore } from "../src/projects";
import { MAX_BOUND_PARAMS, Store, type SqlLike, type Transaction } from "../src/store";

/**
 * In-memory node:sqlite behind the slice of Durable Object SQL storage the code uses. Like a
 * Durable Object, and unlike node:sqlite itself, it refuses a query with too many bound parameters.
 */
export function memorySql(db = new DatabaseSync(":memory:")): SqlLike {
  return {
    exec<T>(query: string, ...bindings: unknown[]) {
      if (bindings.length > MAX_BOUND_PARAMS) throw new Error(`too many SQL variables: ${bindings.length} bound, at most ${MAX_BOUND_PARAMS}`);
      const rows = db.prepare(query).all(...(bindings as SQLInputValue[]));
      return { toArray: () => rows as T[], [Symbol.iterator]: () => (rows as T[])[Symbol.iterator]() };
    },
  };
}

export function memoryTransaction(db: DatabaseSync): Transaction {
  return <T>(fn: () => T): T => {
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
}

/** A Store on in-memory node:sqlite, standing in for a Durable Object's SQLite storage. */
export function memoryStore(): Store {
  const db = new DatabaseSync(":memory:");
  return new Store(memorySql(db), memoryTransaction(db));
}

/** A RegistryStore on in-memory node:sqlite, with the same transaction discipline as the Durable Object. */
export function memoryRegistryStore(): RegistryStore {
  const db = new DatabaseSync(":memory:");
  return new RegistryStore(memorySql(db), memoryTransaction(db));
}
