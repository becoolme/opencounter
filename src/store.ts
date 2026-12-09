import type { EventType, NormalizedEvent, PropValue } from "./validate";

export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** Counts are stored per 5-minute slot, the smallest interval a series can use. */
export const SLOT = 300_000;

/** Series intervals and their length in ms. `hour` and `day` are accepted as aliases. */
export const INTERVALS = { "5m": SLOT, "15m": 3 * SLOT, "30m": 6 * SLOT, "1h": HOUR, "1d": DAY } as const;
export type Interval = keyof typeof INTERVALS;

export function parseInterval(raw: string): Interval | null {
  const v = raw === "hour" ? "1h" : raw === "day" ? "1d" : raw;
  return v in INTERVALS ? (v as Interval) : null;
}

/** The slice of Durable Object `ctx.storage.sql` the store uses, so tests can run it on node:sqlite. */
export interface SqlLike {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}
export type Transaction = <T>(fn: () => T) => T;

export interface Counts {
  total: number;
  ok: number;
  fail: number;
  /** ok / (ok + fail); null when no event in the range carried `ok`. */
  successRate: number | null;
  valueSum: number;
  /** Events that carried a `value`. */
  valueCount: number;
  /** Average of `value` over the events that carried one. */
  valueAvg: number | null;
  /**
   * Gauges only: the latest reading at or before the end of the range or point, so a chart
   * carries a reading forward until the next one. Null for counters and before the first reading.
   */
  lastValue: number | null;
}

export interface NameSummary extends Counts {
  name: string;
  type: EventType;
  lastSeen: string;
}

export interface SeriesPoint extends Counts {
  start: string;
}

export interface SeriesResult {
  /** The event's type; `counter` when the series covers every event name. */
  type: EventType;
  interval: Interval;
  from: string;
  to: string;
  points: SeriesPoint[];
  summary: Counts;
}

export interface BreakdownRow {
  key: string | number | null;
  total: number;
  ok: number;
  fail: number;
  successRate: number | null;
}

export interface StoredEvent {
  id: number;
  ts: string;
  receivedAt: string;
  name: string;
  ok: boolean | null;
  reason: string | null;
  value: number | null;
  distinctId: string | null;
  props: Record<string, PropValue> | null;
}

export interface ApiKey {
  id: string;
  label: string | null;
  /** The start of the key, to tell keys apart. */
  prefix: string;
  /** Sites allowed to embed charts with this key; null allows any. */
  origins: string[] | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface CountRow {
  total: number | null;
  ok: number | null;
  fail: number | null;
  value_sum: number | null;
  value_count: number | null;
}

/** Columns and tables added after the first release, applied to every bucket when it is opened. */
const MIGRATIONS = [
  // The latest `value` per slot and when it was reported, which is what a gauge shows.
  `ALTER TABLE rollups ADD COLUMN value_last REAL`,
  `ALTER TABLE rollups ADD COLUMN value_last_ts INTEGER`,
  // Event names that were reported as gauges.
  `CREATE TABLE IF NOT EXISTS event_types (name TEXT PRIMARY KEY, type TEXT NOT NULL) WITHOUT ROWID`,
];

// Added after the first release, so it is also created for buckets that already exist.
const API_KEYS_TABLE = `CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    label TEXT,
    origins TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  )`;

const SCHEMA = [
  API_KEYS_TABLE,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  // Raw events, kept for the retention period.
  `CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    name TEXT NOT NULL,
    ok INTEGER,
    reason TEXT,
    value REAL,
    distinct_id TEXT,
    props TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS events_name_ts ON events (name, ts)`,
  `CREATE INDEX IF NOT EXISTS events_ts ON events (ts)`,
  // Counts per event name and 5-minute slot, kept forever. `slot` is the slot start in ms (UTC).
  `CREATE TABLE IF NOT EXISTS rollups (
    name TEXT NOT NULL,
    slot INTEGER NOT NULL,
    total INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    fail INTEGER NOT NULL,
    value_sum REAL NOT NULL,
    value_count INTEGER NOT NULL,
    PRIMARY KEY (name, slot)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS rollups_slot ON rollups (slot)`,
  // Counts per (event name, slot, reason).
  `CREATE TABLE IF NOT EXISTS reason_rollups (
    name TEXT NOT NULL,
    slot INTEGER NOT NULL,
    reason TEXT NOT NULL,
    total INTEGER NOT NULL,
    PRIMARY KEY (name, slot, reason)
  ) WITHOUT ROWID`,
];

const COUNT_COLUMNS =
  "SUM(total) AS total, SUM(ok) AS ok, SUM(fail) AS fail, SUM(value_sum) AS value_sum, SUM(value_count) AS value_count";

export function floorTo(t: number, size: number): number {
  return Math.floor(t / size) * size;
}

function iso(t: number): string {
  return new Date(t).toISOString();
}

export interface ApiKeyRow {
  id: string;
  prefix: string;
  label: string | null;
  origins: string | null;
  created_at: number;
  last_used_at: number | null;
}

export function apiKey(row: ApiKeyRow): ApiKey {
  return {
    id: row.id,
    label: row.label,
    prefix: row.prefix,
    origins: row.origins ? (JSON.parse(row.origins) as string[]) : null,
    createdAt: iso(Number(row.created_at)),
    lastUsedAt: row.last_used_at === null ? null : iso(Number(row.last_used_at)),
  };
}

export function rate(ok: number, fail: number): number | null {
  return ok + fail === 0 ? null : ok / (ok + fail);
}

export function counts(row: CountRow, lastValue: number | null = null): Counts {
  const total = Number(row.total ?? 0);
  const ok = Number(row.ok ?? 0);
  const fail = Number(row.fail ?? 0);
  const valueSum = Number(row.value_sum ?? 0);
  const valueCount = Number(row.value_count ?? 0);
  return { total, ok, fail, successRate: rate(ok, fail), valueSum, valueCount, valueAvg: valueCount ? valueSum / valueCount : null, lastValue };
}

/**
 * The storage of one bucket. Tables are created only when the bucket is created, so a request
 * for an unknown bucket reads nothing and writes nothing.
 */
export class Store {
  private ready = false;

  constructor(
    private readonly sql: SqlLike,
    private readonly transaction: Transaction,
  ) {}

  isReady(): boolean {
    if (!this.ready) {
      this.ready =
        this.sql.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'meta'`).toArray().length > 0;
      if (this.ready) {
        this.sql.exec(API_KEYS_TABLE);
        this.transaction(() => this.migrate());
      }
    }
    return this.ready;
  }

  /** Call after the storage was wiped. */
  forget(): void {
    this.ready = false;
  }

  /** Creates the tables and stores the key hash. False when the bucket already exists. */
  initialize(keyHash: string, now: number): boolean {
    return this.transaction(() => {
      for (const statement of SCHEMA) this.sql.exec(statement);
      this.migrate();
      this.ready = true;
      if (this.getMeta("key_hash") !== null) return false;
      this.setMeta("key_hash", keyHash);
      this.setMeta("created_at", String(now));
      return true;
    });
  }

  /**
   * Brings a bucket's tables up to date; `meta.schema` counts the migrations applied. Call it
   * inside a transaction.
   */
  private migrate(): void {
    const done = Number(this.getMeta("schema") ?? 0);
    if (done >= MIGRATIONS.length) return;
    for (const statement of MIGRATIONS.slice(done)) this.sql.exec(statement);
    this.setMeta("schema", String(MIGRATIONS.length));
  }

  /** Event names reported as gauges. */
  gauges(): Set<string> {
    return new Set(
      this.sql.exec<{ name: string }>(`SELECT name FROM event_types WHERE type = 'gauge'`).toArray().map((r) => r.name),
    );
  }

  typeOf(name: string): EventType {
    return this.sql.exec(`SELECT 1 AS x FROM event_types WHERE name = ? AND type = 'gauge'`, name).toArray().length
      ? "gauge"
      : "counter";
  }

  /** The latest reading of an event before `before`, from the 5-minute counts. */
  private latestBefore(name: string, before: number): number | null {
    const row = this.sql
      .exec<{ value_last: number | null }>(
        `SELECT value_last FROM rollups WHERE name = ? AND slot < ? AND value_last_ts IS NOT NULL ORDER BY slot DESC LIMIT 1`,
        name,
        before,
      )
      .toArray()[0];
    return row && row.value_last !== null ? Number(row.value_last) : null;
  }

  getMeta(key: string): string | null {
    const row = this.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, key).toArray()[0];
    return row ? row.v : null;
  }

  setMeta(key: string, value: string): void {
    this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, key, value);
  }

  createApiKey(k: { id: string; hash: string; prefix: string; label: string | null; origins: string[] | null; now: number }): ApiKey {
    this.sql.exec(
      `INSERT INTO api_keys (id, hash, prefix, label, origins, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      k.id,
      k.hash,
      k.prefix,
      k.label,
      k.origins ? JSON.stringify(k.origins) : null,
      k.now,
    );
    return { id: k.id, label: k.label, prefix: k.prefix, origins: k.origins, createdAt: iso(k.now), lastUsedAt: null };
  }

  countApiKeys(): number {
    return Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM api_keys`).toArray()[0]?.n ?? 0);
  }

  listApiKeys(): ApiKey[] {
    return this.sql
      .exec<ApiKeyRow>(`SELECT id, prefix, label, origins, created_at, last_used_at FROM api_keys ORDER BY created_at, id`)
      .toArray()
      .map(apiKey);
  }

  deleteApiKey(id: string): boolean {
    const found = this.sql.exec(`SELECT 1 AS x FROM api_keys WHERE id = ?`, id).toArray().length > 0;
    if (found) this.sql.exec(`DELETE FROM api_keys WHERE id = ?`, id);
    return found;
  }

  /** Looks a key up by its hash and records the use, at most once a minute per key. */
  useApiKey(hash: string, now: number): ApiKey | null {
    const row = this.sql
      .exec<ApiKeyRow>(`SELECT id, prefix, label, origins, created_at, last_used_at FROM api_keys WHERE hash = ?`, hash)
      .toArray()[0];
    if (!row) return null;
    if (row.last_used_at === null || now - Number(row.last_used_at) > 60_000) {
      this.sql.exec(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`, now, row.id);
    }
    return apiKey(row);
  }

  /** Adds events to the 5-minute counts, and to the raw table when `keepRaw` is set. */
  insert(events: NormalizedEvent[], receivedAt: number, keepRaw: boolean): void {
    // Aggregate the batch first so each (name, slot) is written once.
    const rollups = new Map<
      string,
      { name: string; slot: number; last: number | null; lastTs: number | null } & Record<keyof CountRow, number>
    >();
    const gauges = new Set<string>();
    const reasons = new Map<string, { name: string; slot: number; reason: string; total: number }>();
    for (const e of events) {
      const slot = floorTo(e.ts, SLOT);
      const key = `${slot}\u0000${e.name}`;
      let r = rollups.get(key);
      if (!r) {
        r = { name: e.name, slot, total: 0, ok: 0, fail: 0, value_sum: 0, value_count: 0, last: null, lastTs: null };
        rollups.set(key, r);
      }
      r.total += 1;
      if (e.ok === true) r.ok += 1;
      if (e.ok === false) r.fail += 1;
      if (e.value !== null) {
        r.value_sum += e.value;
        r.value_count += 1;
        // Later in the batch wins a tie, as it would across batches.
        if (r.lastTs === null || e.ts >= r.lastTs) {
          r.last = e.value;
          r.lastTs = e.ts;
        }
      }
      if (e.type === "gauge") gauges.add(e.name);
      if (e.reason !== null) {
        const rk = `${key}\u0000${e.reason}`;
        const rr = reasons.get(rk);
        if (rr) rr.total += 1;
        else reasons.set(rk, { name: e.name, slot, reason: e.reason, total: 1 });
      }
    }

    this.transaction(() => {
      if (keepRaw) {
        for (const e of events) {
          this.sql.exec(
            `INSERT INTO events (ts, received_at, name, ok, reason, value, distinct_id, props) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            e.ts,
            receivedAt,
            e.name,
            e.ok === null ? null : e.ok ? 1 : 0,
            e.reason,
            e.value,
            e.distinctId,
            e.props ? JSON.stringify(e.props) : null,
          );
        }
      }
      for (const name of gauges) {
        this.sql.exec(`INSERT INTO event_types (name, type) VALUES (?, 'gauge') ON CONFLICT (name) DO NOTHING`, name);
      }
      for (const r of rollups.values()) {
        this.sql.exec(
          `INSERT INTO rollups (name, slot, total, ok, fail, value_sum, value_count, value_last, value_last_ts)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (name, slot) DO UPDATE SET
             total = total + excluded.total,
             ok = ok + excluded.ok,
             fail = fail + excluded.fail,
             value_sum = value_sum + excluded.value_sum,
             value_count = value_count + excluded.value_count,
             value_last = CASE WHEN excluded.value_last_ts >= COALESCE(value_last_ts, excluded.value_last_ts)
               THEN excluded.value_last ELSE value_last END,
             value_last_ts = MAX(COALESCE(value_last_ts, excluded.value_last_ts), COALESCE(excluded.value_last_ts, value_last_ts))`,
          r.name,
          r.slot,
          r.total,
          r.ok,
          r.fail,
          r.value_sum,
          r.value_count,
          r.last,
          r.lastTs,
        );
      }
      for (const r of reasons.values()) {
        this.sql.exec(
          `INSERT INTO reason_rollups (name, slot, reason, total) VALUES (?, ?, ?, ?)
           ON CONFLICT (name, slot, reason) DO UPDATE SET total = total + excluded.total`,
          r.name,
          r.slot,
          r.reason,
          r.total,
        );
      }
    });
  }

  lastSeen(): string | null {
    const row = this.sql.exec<{ slot: number | null }>(`SELECT MAX(slot) AS slot FROM rollups`).toArray()[0];
    return row && row.slot !== null ? iso(Number(row.slot)) : null;
  }

  /** Event names seen in [from, to), most frequent first. */
  names(q: { from: number; to: number; limit: number }): NameSummary[] {
    const rows = this.sql
      .exec<CountRow & { name: string; last_seen: number }>(
        `SELECT name, ${COUNT_COLUMNS}, MAX(slot) AS last_seen FROM rollups
         WHERE slot >= ? AND slot < ? GROUP BY name ORDER BY total DESC, name LIMIT ?`,
        floorTo(q.from, SLOT),
        q.to,
        q.limit,
      )
      .toArray();
    const gauges = this.gauges();
    return rows.map((row) => {
      const gauge = gauges.has(row.name);
      return {
        name: row.name,
        type: gauge ? "gauge" : "counter",
        ...counts(row, gauge ? this.latestBefore(row.name, q.to) : null),
        lastSeen: iso(Number(row.last_seen)),
      };
    });
  }

  /**
   * Counts per interval over [from, to), with empty buckets filled in. Hours and days start at
   * the boundary in the given UTC offset, a multiple of 5 minutes.
   */
  series(q: { name: string | null; from: number; to: number; interval: Interval; offsetMinutes: number }): SeriesResult {
    const where = ["slot >= ?", "slot < ?"];
    const bindings: unknown[] = [floorTo(q.from, SLOT), q.to];
    if (q.name) {
      where.push("name = ?");
      bindings.push(q.name);
    }
    const gauge = q.name !== null && this.typeOf(q.name) === "gauge";
    const rows = this.sql
      .exec<CountRow & { slot: number; value_last: number | null; value_last_ts: number | null }>(
        `SELECT slot, ${COUNT_COLUMNS}, ${gauge ? "MAX(value_last) AS value_last, MAX(value_last_ts) AS value_last_ts" : "NULL AS value_last, NULL AS value_last_ts"}
         FROM rollups WHERE ${where.join(" AND ")} GROUP BY slot ORDER BY slot`,
        ...bindings,
      )
      .toArray();

    const size = INTERVALS[q.interval];
    const offset = q.offsetMinutes * 60_000;
    const bucketOf = (t: number) => floorTo(t + offset, size) - offset;

    const raw = new Map<number, Record<keyof CountRow, number> & { last: number | null }>();
    for (let t = bucketOf(q.from); t < q.to; t += size) {
      raw.set(t, { total: 0, ok: 0, fail: 0, value_sum: 0, value_count: 0, last: null });
    }
    const sum = { total: 0, ok: 0, fail: 0, value_sum: 0, value_count: 0 };
    for (const row of rows) {
      const point = raw.get(bucketOf(Number(row.slot)));
      if (!point) continue;
      for (const k of Object.keys(sum) as (keyof typeof sum)[]) {
        const v = Number(row[k] ?? 0);
        point[k] += v;
        sum[k] += v;
      }
      // Rows come in slot order, so the last slot with a reading wins.
      if (row.value_last_ts !== null && row.value_last !== null) point.last = Number(row.value_last);
    }

    // A gauge keeps its reading until the next one, starting from the one before the range.
    let carried = gauge ? this.latestBefore(q.name!, floorTo(q.from, SLOT)) : null;
    for (const point of raw.values()) {
      if (point.last !== null) carried = point.last;
      point.last = carried;
    }

    return {
      type: gauge ? "gauge" : "counter",
      interval: q.interval,
      from: iso(q.from),
      to: iso(q.to),
      points: [...raw.entries()].map(([t, c]) => ({ start: iso(t), ...counts(c, c.last) })),
      summary: counts(sum, carried),
    };
  }

  /** Failure reasons (any event with a `reason`) for one event name, from the 5-minute counts. */
  reasons(q: { name: string; from: number; to: number; limit: number }): BreakdownRow[] {
    return this.sql
      .exec<{ reason: string; total: number }>(
        `SELECT reason, SUM(total) AS total FROM reason_rollups
         WHERE name = ? AND slot >= ? AND slot < ? GROUP BY reason ORDER BY total DESC, reason LIMIT ?`,
        q.name,
        floorTo(q.from, SLOT),
        q.to,
        q.limit,
      )
      .toArray()
      .map((row) => ({ key: row.reason, total: Number(row.total), ok: 0, fail: 0, successRate: null }));
  }

  /** Counts grouped by one property, from raw events, so only within the retention period. */
  byProp(q: { name: string; key: string; from: number; to: number; limit: number }): BreakdownRow[] {
    return this.sql
      .exec<{ v: string | number | null; total: number; ok: number | null; fail: number | null }>(
        `SELECT json_extract(props, ?) AS v, COUNT(*) AS total, SUM(ok = 1) AS ok, SUM(ok = 0) AS fail
         FROM events WHERE name = ? AND ts >= ? AND ts < ? GROUP BY v ORDER BY total DESC LIMIT ?`,
        `$."${q.key}"`,
        q.name,
        q.from,
        q.to,
        q.limit,
      )
      .toArray()
      .map((row) => {
        const ok = Number(row.ok ?? 0);
        const fail = Number(row.fail ?? 0);
        return { key: row.v, total: Number(row.total), ok, fail, successRate: rate(ok, fail) };
      });
  }

  /** Newest raw events first. Pass the last `ts` you saw as `before` to page. */
  recent(q: { name: string | null; before: number | null; limit: number }): StoredEvent[] {
    const where: string[] = [];
    const bindings: unknown[] = [];
    if (q.name) {
      where.push("name = ?");
      bindings.push(q.name);
    }
    if (q.before !== null) {
      where.push("ts < ?");
      bindings.push(q.before);
    }
    const rows = this.sql
      .exec<{
        id: number;
        ts: number;
        received_at: number;
        name: string;
        ok: number | null;
        reason: string | null;
        value: number | null;
        distinct_id: string | null;
        props: string | null;
      }>(
        `SELECT id, ts, received_at, name, ok, reason, value, distinct_id, props FROM events
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ts DESC, id DESC LIMIT ?`,
        ...bindings,
        q.limit,
      )
      .toArray();
    return rows.map((r) => ({
      id: Number(r.id),
      ts: iso(Number(r.ts)),
      receivedAt: iso(Number(r.received_at)),
      name: r.name,
      ok: r.ok === null ? null : r.ok === 1,
      reason: r.reason,
      value: r.value,
      distinctId: r.distinct_id,
      props: r.props ? (JSON.parse(r.props) as Record<string, PropValue>) : null,
    }));
  }

  /** Deletes up to `limit` raw events older than `cutoff`. Returns how many were deleted. */
  purgeRaw(cutoff: number, limit: number): number {
    const row = this.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM (SELECT id FROM events WHERE ts < ? LIMIT ?)`, cutoff, limit)
      .toArray()[0];
    const n = Number(row?.n ?? 0);
    if (n > 0) {
      this.sql.exec(`DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ts < ? LIMIT ?)`, cutoff, limit);
    }
    return n;
  }

  hasRawEvents(): boolean {
    return this.sql.exec(`SELECT 1 AS x FROM events LIMIT 1`).toArray().length > 0;
  }
}
