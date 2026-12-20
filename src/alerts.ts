import { randomHex } from "./keys";
import { durationField, type MonitorStatus } from "./monitor";
import { parseWhere, type StatMetric, type StatQuery, type StatStatus } from "./stats";
import { RAW_EDGE_MS, rawScanErrorInfo, type PropFilter, type RawScanErrorInfo, type SqlLike, type Transaction } from "./store";
import { NAME_RE, type EventType, type PropValue } from "./validate";

/**
 * Alerts: rules stored beside a bucket's counts, evaluated by its Durable Object alarm even when
 * no traffic arrives. This module owns rule validation, evaluation, incident state and the
 * transition history. Delivery is intentionally separate: every transition carries the fields
 * of an `AlertDeliveryEvent`, and `evaluateDue` returns those events for a future delivery layer.
 */

export const ALERT_CONDITIONS = ["noData", "staleGauge", "above", "below", "drop", "lowSuccessRate"] as const;
export type AlertCondition = (typeof ALERT_CONDITIONS)[number];

export const ALERT_METRICS = ["total", "valueSum", "valueAvg", "lastValue", "successRate", "ok", "fail"] as const;
export type AlertMetric = (typeof ALERT_METRICS)[number];

export const ALERT_STATES = ["healthy", "pending", "firing", "recovered"] as const;
export type AlertState = (typeof ALERT_STATES)[number];

export const ALERT_TRANSITIONS = ["healthy", "pending", "firing", "recovered"] as const;
export type AlertTransitionKind = (typeof ALERT_TRANSITIONS)[number];

export const ALERT_INCIDENT_STATUSES = ["firing", "recovered"] as const;
export type AlertIncidentStatus = (typeof ALERT_INCIDENT_STATUSES)[number];

export const MAX_ALERTS = 50;
export const MAX_ALERT_TRANSITIONS = 5000;
export const MAX_ALERT_INCIDENTS = 2000;
/** A rule never evaluates more often than this, except no-data/stale-gauge deadlines can be exact. */
export const ALERT_MAX_CHECK_MS = 60_000;
export const ALERT_MIN_CHECK_MS = 1_000;
/** Bounded work per bucket alarm, so one alarm cannot evaluate every rule a bucket allows. */
export const ALERT_EVALUATION_BATCH = 20;
const ALERT_INITIAL_EVAL_MS = 1_000;

/** Tables added for alerts. Created when a bucket first opens after upgrading, without a schema bump. */
export const ALERTS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    name TEXT NOT NULL,
    metric TEXT NOT NULL,
    condition TEXT NOT NULL,
    threshold REAL,
    window_ms INTEGER NOT NULL,
    min_samples INTEGER NOT NULL,
    consecutive_violations INTEGER NOT NULL,
    cooldown_ms INTEGER NOT NULL,
    filter TEXT NOT NULL,
    outcome TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    consecutive INTEGER NOT NULL DEFAULT 0,
    incident_id TEXT,
    incident_started_at INTEGER,
    cooldown_until INTEGER,
    last_evaluated_at INTEGER,
    last_transition_at INTEGER,
    last_observed_value REAL,
    last_error TEXT,
    next_eval_at INTEGER,
    destination_ids TEXT NOT NULL DEFAULT '[]',
    silence_from INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS alerts_next_eval ON alerts (next_eval_at) WHERE paused = 0 AND next_eval_at IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS alert_transitions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    rule_id TEXT NOT NULL,
    incident_id TEXT,
    kind TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    rule_snapshot TEXT NOT NULL,
    observed_value REAL,
    threshold REAL,
    sample_count INTEGER,
    incident_started_at INTEGER,
    window_from INTEGER,
    window_to INTEGER,
    dashboard_link TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS alert_transitions_rule ON alert_transitions (rule_id, timestamp)`,
  `CREATE INDEX IF NOT EXISTS alert_transitions_incident ON alert_transitions (incident_id)`,
  `CREATE TABLE IF NOT EXISTS alert_incidents (
    id TEXT PRIMARY KEY,
    rule_id TEXT NOT NULL,
    rule_snapshot TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    recovered_at INTEGER,
    firing_event_id TEXT NOT NULL,
    recovery_event_id TEXT,
    observed_value REAL,
    threshold REAL,
    dashboard_link TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS alert_incidents_rule ON alert_incidents (rule_id, started_at)`,
  `CREATE TABLE IF NOT EXISTS alert_destinations (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    target TEXT NOT NULL,
    secret_enc TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_success_at INTEGER,
    last_failure_at INTEGER,
    last_failure TEXT,
    last_delivery_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS alert_deliveries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    delivery_id TEXT NOT NULL UNIQUE,
    event_id TEXT NOT NULL,
    destination_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    incident_id TEXT,
    event_json TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_attempt_at INTEGER,
    response_status INTEGER,
    error TEXT,
    UNIQUE (event_id, destination_id)
  )`,
  `CREATE INDEX IF NOT EXISTS alert_deliveries_due ON alert_deliveries (status, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS alert_deliveries_incident ON alert_deliveries (incident_id)`,
];

/**
 * Creates alert tables added after the first release and adds columns to deployments that already
 * had the first alert schema. Everything is additive: existing rules, incidents and transitions
 * keep their rows and meaning.
 */
export function ensureAlertSchema(sql: SqlLike): void {
  for (const statement of ALERTS_SCHEMA) sql.exec(statement);
  const columns = (table: string) => new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((c) => c.name));
  const rules = columns("alerts");
  if (rules.size && !rules.has("destination_ids")) sql.exec(`ALTER TABLE alerts ADD COLUMN destination_ids TEXT NOT NULL DEFAULT '[]'`);
  if (rules.size && !rules.has("silence_from")) {
    sql.exec(`ALTER TABLE alerts ADD COLUMN silence_from INTEGER`);
    sql.exec(`UPDATE alerts SET silence_from = created_at WHERE silence_from IS NULL`);
  }
  const transitions = columns("alert_transitions");
  if (transitions.size && !transitions.has("incident_started_at")) sql.exec(`ALTER TABLE alert_transitions ADD COLUMN incident_started_at INTEGER`);
  if (transitions.size && !transitions.has("window_from")) sql.exec(`ALTER TABLE alert_transitions ADD COLUMN window_from INTEGER`);
  if (transitions.size && !transitions.has("window_to")) sql.exec(`ALTER TABLE alert_transitions ADD COLUMN window_to INTEGER`);
}

export interface AlertRule {
  id: string;
  label: string;
  /** The event the rule watches. */
  name: string;
  metric: AlertMetric;
  condition: AlertCondition;
  /** Threshold in the metric's units; null for noData and staleGauge. */
  threshold: number | null;
  windowMs: number;
  minSamples: number;
  consecutiveViolations: number;
  cooldownMs: number;
  where: Record<string, PropValue>;
  /** Outcome filter; only "all" is allowed except for metric total. */
  status: StatStatus;
  /** Alert destination ids selected for firing and recovery notifications. */
  destinationIds: string[];
  paused: boolean;
  state: AlertState;
  /** Violations seen in the current streak. */
  consecutive: number;
  /** The open incident while firing; null otherwise. */
  incidentId: string | null;
  incidentStartedAt: string | null;
  cooldownUntil: string | null;
  lastEvaluatedAt: string | null;
  lastTransitionAt: string | null;
  lastObservedValue: number | null;
  /** A stable reason code when the last evaluation could not decide; null after a healthy or violating reading. */
  lastError: string | null;
  nextEvaluationAt: string | null;
  /** When noData silence is measured from, unless a later sample exists. */
  silenceFrom: string;
  createdAt: string;
  updatedAt: string;
}

export interface AlertRuleSnapshot {
  id: string;
  label: string;
  name: string;
  metric: AlertMetric;
  condition: AlertCondition;
  threshold: number | null;
  windowMs: number;
  minSamples: number;
  consecutiveViolations: number;
  cooldownMs: number;
  where: Record<string, PropValue>;
  status: StatStatus;
  destinationIds: string[];
  paused: boolean;
}

export interface AlertInput {
  label: string;
  name: string;
  metric: AlertMetric;
  condition: AlertCondition;
  threshold: number | null;
  windowMs: number;
  minSamples: number;
  consecutiveViolations: number;
  cooldownMs: number;
  where: Record<string, PropValue>;
  status: StatStatus;
  destinationIds: string[];
  paused: boolean;
}

export interface AlertEvaluation {
  outcome: "ok" | "violation" | "unavailable";
  violated: boolean | null;
  observedValue: number | null;
  threshold: number | null;
  sampleCount: number | null;
  /** Stable reason code when outcome is unavailable; null otherwise. */
  reason: string | null;
  scanError?: RawScanErrorInfo;
  from: string;
  to: string;
}

export interface AlertTransition {
  /** Stable identifier of this transition; also the delivery event ID. */
  eventId: string;
  /** When the transition happened, ISO 8601. */
  timestamp: string;
  kind: AlertTransitionKind;
  incidentId: string | null;
  ruleId: string;
  rule: AlertRuleSnapshot;
  observedValue: number | null;
  threshold: number | null;
  sampleCount: number | null;
  /** When the incident opened, ISO 8601. Null for non-incident transitions and rows written before it was stored. */
  incidentStartedAt: string | null;
  /** UTC evaluation window that produced the transition, ISO 8601. Null only in rows written before it was stored. */
  windowFrom: string | null;
  windowTo: string | null;
  /** Relative dashboard link to the rule and its history. */
  dashboardLink: string;
}

/** The internal contract a delivery implementation receives; delivery itself is not part of this module. */
export interface AlertDeliveryEvent {
  eventId: string;
  timestamp: string;
  rule: AlertRuleSnapshot;
  kind: AlertTransitionKind;
  incidentId: string | null;
  /** When the incident opened; null on rows queued before the field existed. */
  incidentStartedAt: string | null;
  observedValue: number | null;
  threshold: number | null;
  sampleCount: number | null;
  windowFrom: string | null;
  windowTo: string | null;
  dashboardLink: string;
}

export interface AlertIncident {
  id: string;
  ruleId: string;
  rule: AlertRuleSnapshot;
  status: AlertIncidentStatus;
  startedAt: string;
  recoveredAt: string | null;
  firingEventId: string;
  recoveryEventId: string | null;
  observedValue: number | null;
  threshold: number | null;
  dashboardLink: string;
}

export interface AlertTransitionQuery {
  ruleId?: string | null;
  incidentId?: string | null;
  kind?: AlertTransitionKind | null;
  from?: number | null;
  to?: number | null;
  limit: number;
}

export interface AlertIncidentQuery {
  ruleId?: string | null;
  status?: AlertIncidentStatus | null;
  limit: number;
}

/** What the evaluator may read from the bucket. */
export interface AlertMetricSource {
  monitoring(name: string, now?: number): MonitorStatus | null;
  typeOf(name: string): EventType;
  countStats(queries: StatQuery[], from: number, to: number): { value: number | null; samples?: number }[];
  /** From when raw events are complete under the current retention and earlier purges; 0 when always kept. */
  rawCompleteFrom(now: number): number;
  /** Exact-window counts for rollup-backed metrics; optional for simple test sources. */
  countStatsExact?(queries: StatQuery[], from: number, to: number, rawCompleteFrom?: number): { value: number | null; samples: number; complete: boolean; error?: RawScanErrorInfo }[];
  /** Length of one whole rollup slot covering `from`. */
  statSlotSize?(from: number): number;
  /** Whether one exact property filter is answered from write-time rows over this range. */
  propertyRollupCoversStat?(query: StatQuery, from: number, to: number, rawCompleteFrom?: number): boolean;
}

const INPUT_FIELDS = new Set([
  "label",
  "name",
  "metric",
  "condition",
  "threshold",
  "window",
  "windowMs",
  "minSamples",
  "consecutiveViolations",
  "cooldown",
  "cooldownMs",
  "where",
  "status",
  "destinationIds",
  "paused",
]);

const conditionMetric = (condition: AlertCondition): AlertMetric => {
  if (condition === "noData") return "total";
  if (condition === "staleGauge") return "lastValue";
  if (condition === "lowSuccessRate") return "successRate";
  return "total";
};

/** The public, secret-free view of a rule's configuration, as stored with transitions and incidents. */
export function alertRuleSnapshot(rule: Pick<AlertRule, "id" | keyof AlertInput>): AlertRuleSnapshot {
  return {
    id: rule.id,
    label: rule.label,
    name: rule.name,
    metric: rule.metric,
    condition: rule.condition,
    threshold: rule.threshold,
    windowMs: rule.windowMs,
    minSamples: rule.minSamples,
    consecutiveViolations: rule.consecutiveViolations,
    cooldownMs: rule.cooldownMs,
    where: { ...rule.where },
    status: rule.status,
    destinationIds: [...rule.destinationIds],
    paused: rule.paused,
  };
}

function sameWhere(a: Record<string, PropValue>, b: Record<string, PropValue>): boolean {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k]);
}

/** Whether an update changes how a rule is evaluated (not just its label, pause flag or timestamp). */
function definitionChanged(a: AlertInput, b: AlertInput): boolean {
  return (
    a.name !== b.name ||
    a.metric !== b.metric ||
    a.condition !== b.condition ||
    a.threshold !== b.threshold ||
    a.windowMs !== b.windowMs ||
    a.minSamples !== b.minSamples ||
    a.consecutiveViolations !== b.consecutiveViolations ||
    a.cooldownMs !== b.cooldownMs ||
    a.status !== b.status ||
    !sameWhere(a.where, b.where)
  );
}

/**
 * Reads a full rule body (existing null) or a partial update merged onto `existing`.
 * Returns a complete AlertInput or a human-readable error message.
 */
export function parseAlertInput(body: Record<string, unknown>, existing: AlertRule | null): AlertInput | string {
  for (const key of Object.keys(body)) {
    if (!INPUT_FIELDS.has(key)) return `Unknown field "${key}"`;
  }
  const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);

  let label: string;
  if (has("label") || !existing) {
    label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label || label.length > 80) return "label must be 1 to 80 characters";
  } else label = existing.label;

  let name: string;
  if (has("name") || !existing) {
    if (typeof body.name !== "string" || !NAME_RE.test(body.name)) return "name must be a valid event name";
    name = body.name;
  } else name = existing.name;

  const conditionRaw = has("condition") ? body.condition : existing?.condition;
  if (typeof conditionRaw !== "string" || !ALERT_CONDITIONS.includes(conditionRaw as AlertCondition)) {
    return `condition must be one of ${ALERT_CONDITIONS.join(", ")}`;
  }
  const condition = conditionRaw as AlertCondition;

  let metric: AlertMetric;
  const fixedMetric = condition === "noData" || condition === "staleGauge" || condition === "lowSuccessRate" ? conditionMetric(condition) : null;
  if (fixedMetric !== null) {
    if (has("metric") && body.metric !== fixedMetric) return `condition "${condition}" needs metric "${fixedMetric}"`;
    metric = fixedMetric;
  } else {
    const metricRaw = has("metric") ? body.metric : existing?.metric;
    if (metricRaw === undefined) metric = conditionMetric(condition);
    else if (typeof metricRaw !== "string" || !ALERT_METRICS.includes(metricRaw as AlertMetric)) {
      return `metric must be one of ${ALERT_METRICS.join(", ")}`;
    } else metric = metricRaw as AlertMetric;
  }

  let status: StatStatus;
  const statusRaw = has("status") ? body.status : existing?.status;
  if (condition === "noData" || condition === "staleGauge") {
    if (has("status") && body.status !== "all") return `status must be "all" for condition "${condition}"`;
    status = "all";
  } else {
    if (statusRaw === undefined) status = "all";
    else if (statusRaw !== "all" && statusRaw !== "ok" && statusRaw !== "fail") return 'status must be "all", "ok" or "fail"';
    else status = statusRaw;
  }
  if (metric !== "total" && status !== "all") return `metric "${metric}" needs status "all"`;

  let where: Record<string, PropValue>;
  if (condition === "noData" || condition === "staleGauge") {
    if (has("where")) {
      const parsed = parseWhere(body.where);
      if (typeof parsed === "string") return parsed;
      if (parsed.length) return `where is not supported for condition "${condition}"`;
    }
    where = {};
  } else {
    const whereRaw = has("where") ? body.where : existing ? existing.where : undefined;
    const parsed = parseWhere(whereRaw);
    if (typeof parsed === "string") return parsed;
    where = Object.fromEntries(parsed.map((w) => [w.key, w.value]));
  }

  let threshold: number | null;
  if (condition === "noData" || condition === "staleGauge") {
    if (has("threshold") && body.threshold !== null && body.threshold !== undefined) {
      return `threshold must be null for condition "${condition}"`;
    }
    threshold = null;
  } else {
    const raw = has("threshold") ? body.threshold : existing?.threshold;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return "threshold must be a finite number";
    if (condition === "lowSuccessRate" && (raw < 0 || raw > 1)) return "threshold for lowSuccessRate must be between 0 and 1";
    if (condition === "drop" && (raw <= 0 || raw > 100)) return "threshold for drop must be greater than 0 and at most 100 (percent)";
    threshold = raw;
  }

  const windowRaw = has("window") || has("windowMs") ? durationField(body, "window", "windowMs") : existing?.windowMs;
  if (typeof windowRaw === "string") return windowRaw;
  if (windowRaw === undefined) return "window is required";
  if (!Number.isSafeInteger(windowRaw) || windowRaw <= 0) return "window must be longer than zero";
  const windowMs = windowRaw;

  let minSamples: number;
  const minRaw = has("minSamples") ? body.minSamples : existing?.minSamples ?? 0;
  if (condition === "noData" || condition === "staleGauge") {
    if (has("minSamples") && body.minSamples !== 0) return `minSamples is not used for condition "${condition}"`;
    minSamples = 0;
  } else {
    if (typeof minRaw !== "number" || !Number.isInteger(minRaw) || minRaw < 0 || minRaw > 1_000_000_000) {
      return "minSamples must be a whole number from 0 to 1000000000";
    }
    minSamples = minRaw;
  }

  const consecutiveRaw = has("consecutiveViolations") ? body.consecutiveViolations : existing?.consecutiveViolations ?? 1;
  if (typeof consecutiveRaw !== "number" || !Number.isInteger(consecutiveRaw) || consecutiveRaw < 1 || consecutiveRaw > 100) {
    return "consecutiveViolations must be a whole number from 1 to 100";
  }
  const consecutiveViolations = consecutiveRaw;

  const cooldownRaw = has("cooldown") || has("cooldownMs") ? durationField(body, "cooldown", "cooldownMs") : existing?.cooldownMs ?? 0;
  if (typeof cooldownRaw === "string") return cooldownRaw;
  if (cooldownRaw === undefined) return "cooldown must be a duration";
  const cooldownMs = cooldownRaw;

  const destinationsRaw = has("destinationIds") ? body.destinationIds : existing?.destinationIds ?? [];
  if (!Array.isArray(destinationsRaw) || destinationsRaw.length > 10) return "destinationIds must be a list of at most 10 destination ids";
  const destinationIds: string[] = [];
  for (const id of destinationsRaw) {
    if (typeof id !== "string" || !/^[a-z0-9_]+$/.test(id)) return "destinationIds must contain destination ids";
    if (!destinationIds.includes(id)) destinationIds.push(id);
  }

  const pausedRaw = has("paused") ? body.paused : existing?.paused ?? false;
  if (typeof pausedRaw !== "boolean") return "paused must be true or false";

  return {
    label,
    name,
    metric,
    condition,
    threshold,
    windowMs,
    minSamples,
    consecutiveViolations,
    cooldownMs,
    where,
    status,
    destinationIds,
    paused: pausedRaw,
  };
}

function unavailable(reason: string, from: number, to: number, threshold: number | null = null, sampleCount: number | null = null): AlertEvaluation {
  return { outcome: "unavailable", violated: null, observedValue: null, threshold, sampleCount, reason, from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

function evaluationError(err: unknown, from: number, to: number, threshold: number | null): AlertEvaluation {
  const scan = rawScanErrorInfo(err);
  const evaluation = unavailable(scan?.code ?? "evaluation_failed", from, to, threshold, null);
  if (scan) evaluation.scanError = scan;
  return evaluation;
}

function whereFilters(where: Record<string, PropValue>): PropFilter[] {
  return Object.entries(where).map(([key, value]) => ({ key, value }));
}

/**
 * The start of a noData rule's current silence: the later of its stored baseline and the last
 * sample. Resetting the baseline on a rename, condition change or event deletion keeps an older
 * rule from firing at once for reasons unrelated to a newly silent event.
 */
function noDataBaseline(rule: AlertRule, source: AlertMetricSource, now: number): number {
  const monitor = source.monitoring(rule.name, now);
  const lastSeen = monitor?.lastSeenAt ? Date.parse(monitor.lastSeenAt) : NaN;
  const stored = Date.parse(rule.silenceFrom);
  const createdAt = Date.parse(rule.createdAt);
  const baseline = Number.isFinite(stored) ? stored : Number.isFinite(createdAt) ? createdAt : now;
  return Number.isFinite(lastSeen) && lastSeen > baseline ? lastSeen : baseline;
}

/**
 * Evaluates one rule's current reading against the bucket without changing any stored state.
 * Pure with respect to the rule and bucket: the same function powers alarms and previews.
 */
export function evaluateAlert(rule: AlertRule, source: AlertMetricSource, now: number): AlertEvaluation {
  const windowMs = rule.windowMs;
  const from = now - windowMs;
  // Event timestamps are whole milliseconds. Querying [from, now + 1) is the trailing window
  // through `now`; the public window itself ends at `now`, not at that exclusive query bound.
  const queryTo = now + 1;
  const to = now;

  if (rule.condition === "noData") {
    const baseline = noDataBaseline(rule, source, now);
    const age = now - baseline;
    const violated = now >= baseline + windowMs;
    return {
      outcome: violated ? "violation" : "ok",
      violated,
      observedValue: age,
      threshold: windowMs,
      sampleCount: null,
      reason: null,
      from: new Date(baseline).toISOString(),
      to: new Date(now).toISOString(),
    };
  }

  if (rule.condition === "staleGauge") {
    const monitor = source.monitoring(rule.name, now);
    if (!monitor || monitor.state === "never_seen") return unavailable("never_seen", from, to);
    if (monitor.state === "unmonitored") return unavailable("unmonitored", from, to);
    if (monitor.type !== "gauge") return unavailable("not_gauge", from, to);
    const lastSeen = monitor.lastSeenAt ? Date.parse(monitor.lastSeenAt) : NaN;
    const expected = monitor.expectedIntervalMs;
    if (!Number.isFinite(lastSeen) || expected === null) return unavailable("never_seen", from, to);
    const staleAfter = expected + (monitor.graceMs ?? 0);
    const age = now - lastSeen;
    const violated = monitor.state === "stale";
    return {
      outcome: violated ? "violation" : "ok",
      violated,
      observedValue: age,
      threshold: staleAfter,
      sampleCount: null,
      reason: null,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
    };
  }

  // A filtered rule can decide only from an exact window: raw edges plus whole property-rollup
  // slots when one is configured, or raw events alone. Otherwise missing history would read as zero.
  const completeFrom = source.rawCompleteFrom(now);
  const query: StatQuery = { name: rule.name, where: whereFilters(rule.where), status: rule.status, metric: rule.metric as StatMetric };
  type Reading = { value: number | null; samples?: number; error?: RawScanErrorInfo };
  const readExact = (start: number, end: number): Reading & { complete: boolean } => {
    if (source.countStatsExact) {
      const read = source.countStatsExact([query], start, end, completeFrom)[0];
      return read ?? { value: null, samples: 0, complete: false };
    }
    return { ...(source.countStats([query], start, end)[0] ?? { value: null, samples: 0 }), complete: true };
  };
  let currentFrom = from;
  let currentTo = to;
  let current: Reading | undefined;
  let previous: Reading | undefined;
  const currentExact = readExact(from, queryTo);
  const previousExact = rule.condition === "drop" ? readExact(from - windowMs, from) : null;
  if (currentExact.complete && (!previousExact || previousExact.complete)) {
    current = currentExact;
    previous = previousExact ?? undefined;
  } else if ((query.where.length === 0 || query.where.length === 1) && source.statSlotSize) {
    // Whole rollup slots cannot split the requested window: use equal, adjacent aligned windows
    // that end at the last completed slot boundary and report those bounds. For one exact property
    // filter the same windows can come from that property's rollup; exactness still proves coverage,
    // so an unconfigured filter never falls back to partial raw events.
    const oldest = rule.condition === "drop" ? from - windowMs : from;
    const slot = source.statSlotSize(oldest);
    const slots = Math.floor(windowMs / slot);
    if (slots < 1) return unavailable("window_too_short", from, to, rule.threshold, null);
    currentTo = Math.floor(now / slot) * slot;
    currentFrom = currentTo - slots * slot;
    const filteredCovered = query.where.length === 0 || source.propertyRollupCoversStat?.(query, currentFrom, currentTo, completeFrom) === true;
    const alignedCurrent = filteredCovered ? readExact(currentFrom, currentTo) : { value: null, samples: 0, complete: false };
    const alignedPrevious = filteredCovered && rule.condition === "drop" ? readExact(currentFrom - slots * slot, currentFrom) : null;
    if (!alignedCurrent.complete || (alignedPrevious && !alignedPrevious.complete)) {
      const scan = alignedCurrent.error ?? alignedPrevious?.error ?? currentExact.error ?? previousExact?.error;
      if (scan) {
        const evaluation = unavailable(scan.code, currentFrom, currentTo, rule.threshold, null);
        evaluation.scanError = scan;
        return evaluation;
      }
      return unavailable("incomplete_data", currentFrom, currentTo, rule.threshold, null);
    }
    current = alignedCurrent;
    previous = alignedPrevious ?? undefined;
  } else {
    const scan = currentExact.error ?? previousExact?.error;
    if (scan) {
      const evaluation = unavailable(scan.code, currentFrom, currentTo, rule.threshold, null);
      evaluation.scanError = scan;
      return evaluation;
    }
    return unavailable("incomplete_data", currentFrom, currentTo, rule.threshold, null);
  }
  const sampleCount = current?.samples ?? 0;
  if (!current || current.value === null) {
    const reason =
      rule.metric === "successRate"
        ? sampleCount < rule.minSamples ? "insufficient_samples" : "no_value"
        : sampleCount < rule.minSamples ? "insufficient_samples" : "no_value";
    return unavailable(reason, currentFrom, currentTo, rule.threshold, sampleCount);
  }
  if (sampleCount < rule.minSamples) return unavailable("insufficient_samples", currentFrom, currentTo, rule.threshold, sampleCount);

  const value = current.value;
  if (rule.condition === "drop") {
    const prevSamples = previous?.samples ?? 0;
    if (!previous || previous.value === null || prevSamples < rule.minSamples) {
      return unavailable("insufficient_samples", currentFrom, currentTo, rule.threshold, sampleCount);
    }
    if (previous.value <= 0) return unavailable("zero_baseline", currentFrom, currentTo, rule.threshold, sampleCount);
    const drop = ((previous.value - value) / previous.value) * 100;
    const violated = drop >= rule.threshold!;
    return {
      outcome: violated ? "violation" : "ok",
      violated,
      observedValue: drop,
      threshold: rule.threshold,
      sampleCount,
      reason: null,
      from: new Date(currentFrom).toISOString(),
      to: new Date(currentTo).toISOString(),
    };
  }

  let violated: boolean;
  if (rule.condition === "above") violated = value > rule.threshold!;
  else if (rule.condition === "below") violated = value < rule.threshold!;
  else violated = value < rule.threshold!; // lowSuccessRate
  return {
    outcome: violated ? "violation" : "ok",
    violated,
    observedValue: value,
    threshold: rule.threshold,
    sampleCount,
    reason: null,
    from: new Date(currentFrom).toISOString(),
    to: new Date(currentTo).toISOString(),
  };
}

export function alertDelivery(transition: AlertTransition): AlertDeliveryEvent {
  return {
    eventId: transition.eventId,
    timestamp: transition.timestamp,
    rule: transition.rule,
    kind: transition.kind,
    incidentId: transition.incidentId,
    incidentStartedAt: transition.incidentStartedAt,
    observedValue: transition.observedValue,
    threshold: transition.threshold,
    sampleCount: transition.sampleCount,
    windowFrom: transition.windowFrom,
    windowTo: transition.windowTo,
    dashboardLink: transition.dashboardLink,
  };
}

interface AlertRow {
  id: string;
  label: string;
  name: string;
  metric: string;
  condition: string;
  threshold: number | null;
  window_ms: number;
  min_samples: number;
  consecutive_violations: number;
  cooldown_ms: number;
  filter: string;
  outcome: string;
  paused: number;
  state: string;
  consecutive: number;
  incident_id: string | null;
  incident_started_at: number | null;
  cooldown_until: number | null;
  last_evaluated_at: number | null;
  last_transition_at: number | null;
  last_observed_value: number | null;
  last_error: string | null;
  next_eval_at: number | null;
  destination_ids: string | null;
  silence_from: number | null;
  created_at: number;
  updated_at: number;
}

interface TransitionRow {
  event_id: string;
  rule_id: string;
  incident_id: string | null;
  kind: string;
  timestamp: number;
  rule_snapshot: string;
  observed_value: number | null;
  threshold: number | null;
  sample_count: number | null;
  incident_started_at: number | null;
  window_from: number | null;
  window_to: number | null;
  dashboard_link: string;
}

interface IncidentRow {
  id: string;
  rule_id: string;
  rule_snapshot: string;
  status: string;
  started_at: number;
  recovered_at: number | null;
  firing_event_id: string;
  recovery_event_id: string | null;
  observed_value: number | null;
  threshold: number | null;
  dashboard_link: string;
}

const ALERT_COLUMNS =
  "id, label, name, metric, condition, threshold, window_ms, min_samples, consecutive_violations, cooldown_ms, filter, outcome, paused, state, consecutive, incident_id, incident_started_at, cooldown_until, last_evaluated_at, last_transition_at, last_observed_value, last_error, next_eval_at, destination_ids, silence_from, created_at, updated_at";

function iso(t: number): string {
  return new Date(t).toISOString();
}

function parseFilter(raw: string): Record<string, PropValue> {
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const out: Record<string, PropValue> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (val === null || typeof val === "string" || typeof val === "number" || typeof val === "boolean") out[k] = val;
      }
      return out;
    }
  } catch {
    // fall through
  }
  return {};
}

function parseIdList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toRule(row: AlertRow): AlertRule {
  const metric = ALERT_METRICS.includes(row.metric as AlertMetric) ? (row.metric as AlertMetric) : "total";
  const condition = ALERT_CONDITIONS.includes(row.condition as AlertCondition) ? (row.condition as AlertCondition) : "above";
  const state = ALERT_STATES.includes(row.state as AlertState) ? (row.state as AlertState) : "healthy";
  const status = row.outcome === "ok" || row.outcome === "fail" ? row.outcome : "all";
  return {
    id: row.id,
    label: row.label,
    name: row.name,
    metric,
    condition,
    threshold: row.threshold === null ? null : Number(row.threshold),
    windowMs: Number(row.window_ms),
    minSamples: Number(row.min_samples),
    consecutiveViolations: Number(row.consecutive_violations),
    cooldownMs: Number(row.cooldown_ms),
    where: parseFilter(row.filter),
    status,
    paused: Number(row.paused) === 1,
    state,
    consecutive: Number(row.consecutive),
    incidentId: row.incident_id,
    incidentStartedAt: row.incident_started_at === null ? null : iso(Number(row.incident_started_at)),
    cooldownUntil: row.cooldown_until === null ? null : iso(Number(row.cooldown_until)),
    lastEvaluatedAt: row.last_evaluated_at === null ? null : iso(Number(row.last_evaluated_at)),
    lastTransitionAt: row.last_transition_at === null ? null : iso(Number(row.last_transition_at)),
    lastObservedValue: row.last_observed_value === null ? null : Number(row.last_observed_value),
    lastError: row.last_error,
    nextEvaluationAt: row.next_eval_at === null ? null : iso(Number(row.next_eval_at)),
    destinationIds: parseIdList(row.destination_ids),
    silenceFrom: iso(row.silence_from === null || row.silence_from === undefined ? Number(row.created_at) : Number(row.silence_from)),
    createdAt: iso(Number(row.created_at)),
    updatedAt: iso(Number(row.updated_at)),
  };
}

function parseSnapshot(raw: string, fallback: { ruleId: string }): AlertRuleSnapshot {
  try {
    const v = JSON.parse(raw) as Partial<AlertRuleSnapshot>;
    if (v && typeof v === "object" && typeof v.name === "string") {
      return alertRuleSnapshot({
        id: typeof v.id === "string" ? v.id : fallback.ruleId,
        label: typeof v.label === "string" ? v.label : v.name,
        name: v.name,
        metric: ALERT_METRICS.includes(v.metric as AlertMetric) ? (v.metric as AlertMetric) : "total",
        condition: ALERT_CONDITIONS.includes(v.condition as AlertCondition) ? (v.condition as AlertCondition) : "above",
        threshold: typeof v.threshold === "number" ? v.threshold : null,
        windowMs: typeof v.windowMs === "number" ? v.windowMs : 60_000,
        minSamples: typeof v.minSamples === "number" ? v.minSamples : 0,
        consecutiveViolations: typeof v.consecutiveViolations === "number" ? v.consecutiveViolations : 1,
        cooldownMs: typeof v.cooldownMs === "number" ? v.cooldownMs : 0,
        where: v.where && typeof v.where === "object" && !Array.isArray(v.where) ? parseFilter(JSON.stringify(v.where)) : {},
        status: v.status === "ok" || v.status === "fail" ? v.status : "all",
        destinationIds: Array.isArray(v.destinationIds) ? v.destinationIds.filter((x): x is string => typeof x === "string").slice(0, 10) : [],
        paused: v.paused === true,
      });
    }
  } catch {
    // fall through
  }
  return {
    id: fallback.ruleId,
    label: fallback.ruleId,
    name: "",
    metric: "total",
    condition: "above",
    threshold: null,
    windowMs: 60_000,
    minSamples: 0,
    consecutiveViolations: 1,
    cooldownMs: 0,
    where: {},
    status: "all",
    destinationIds: [],
    paused: false,
  };
}

function toTransition(row: TransitionRow): AlertTransition {
  const kind = ALERT_TRANSITIONS.includes(row.kind as AlertTransitionKind) ? (row.kind as AlertTransitionKind) : "healthy";
  return {
    eventId: row.event_id,
    timestamp: iso(Number(row.timestamp)),
    kind,
    incidentId: row.incident_id,
    ruleId: row.rule_id,
    rule: parseSnapshot(row.rule_snapshot, { ruleId: row.rule_id }),
    observedValue: row.observed_value === null ? null : Number(row.observed_value),
    threshold: row.threshold === null ? null : Number(row.threshold),
    sampleCount: row.sample_count === null ? null : Number(row.sample_count),
    incidentStartedAt: row.incident_started_at === null ? null : iso(Number(row.incident_started_at)),
    windowFrom: row.window_from === null ? null : iso(Number(row.window_from)),
    windowTo: row.window_to === null ? null : iso(Number(row.window_to)),
    dashboardLink: row.dashboard_link,
  };
}

function toIncident(row: IncidentRow): AlertIncident {
  return {
    id: row.id,
    ruleId: row.rule_id,
    rule: parseSnapshot(row.rule_snapshot, { ruleId: row.rule_id }),
    status: row.status === "recovered" ? "recovered" : "firing",
    startedAt: iso(Number(row.started_at)),
    recoveredAt: row.recovered_at === null ? null : iso(Number(row.recovered_at)),
    firingEventId: row.firing_event_id,
    recoveryEventId: row.recovery_event_id,
    observedValue: row.observed_value === null ? null : Number(row.observed_value),
    threshold: row.threshold === null ? null : Number(row.threshold),
    dashboardLink: row.dashboard_link,
  };
}

/**
 * The next time a rule should be evaluated. No-data and stale-gauge rules follow their exact
 * deadlines while quiet; numeric windows and active incidents use a bounded cadence so recovery
 * and consecutive violations are seen even without new traffic.
 */
function nextEvaluationAt(rule: AlertRule, now: number, source: AlertMetricSource): number {
  if (rule.paused) return 0;
  const cadence = Math.max(ALERT_MIN_CHECK_MS, Math.min(rule.windowMs, ALERT_MAX_CHECK_MS));
  if (rule.condition === "noData") {
    if (rule.state === "pending" || rule.state === "firing") return now + cadence;
    const baseline = noDataBaseline(rule, source, now);
    const deadline = baseline + rule.windowMs;
    return deadline > now ? deadline : now + cadence;
  }
  if (rule.condition === "staleGauge") {
    if (rule.state === "pending" || rule.state === "firing") return now + cadence;
    const monitor = source.monitoring(rule.name, now);
    if (monitor && monitor.state === "fresh" && monitor.staleAt !== null) {
      const at = Date.parse(monitor.staleAt);
      if (at > now) return at;
    }
    return now + cadence;
  }
  return now + cadence;
}

function nextEvaluationAtFromInput(input: AlertInput, now: number): number {
  const cadence = Math.max(ALERT_MIN_CHECK_MS, Math.min(input.windowMs, ALERT_MAX_CHECK_MS));
  if (input.condition === "noData" || input.condition === "staleGauge") {
    // A prompt first check establishes the deadline from the stored baseline or freshness monitor;
    // the exact deadline follows from there.
    return now + ALERT_INITIAL_EVAL_MS;
  }
  return now + cadence;
}

export class AlertStore {
  constructor(
    private readonly sql: SqlLike,
    private readonly transaction: Transaction,
    private readonly metrics: AlertMetricSource,
    private readonly dashboardLink: (ruleId: string) => string = (ruleId) => `/dashboard#alerts?rule=${encodeURIComponent(ruleId)}`,
    /** Outbox hook invoked inside the transition's transaction by the bucket when delivery is configured. */
    private readonly onTransition: ((event: AlertDeliveryEvent) => void) | null = null,
  ) {}

  private missingDestinations(ids: string[]): string[] {
    if (!ids.length) return [];
    return ids.filter(
      (id) => this.sql.exec(`SELECT 1 AS x FROM alert_destinations WHERE id = ?`, id).toArray().length === 0,
    );
  }

  list(): AlertRule[] {
    return this.sql
      .exec<AlertRow>(`SELECT ${ALERT_COLUMNS} FROM alerts ORDER BY created_at, id`)
      .toArray()
      .map(toRule);
  }

  get(id: string): AlertRule | null {
    const row = this.sql.exec<AlertRow>(`SELECT ${ALERT_COLUMNS} FROM alerts WHERE id = ?`, id).toArray()[0];
    return row ? toRule(row) : null;
  }

  create(id: string, body: Record<string, unknown>, now: number): AlertRule | "full" | { error: string } {
    const parsed = parseAlertInput(body, null);
    if (typeof parsed === "string") return { error: parsed };
    const count = Number(this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM alerts`).toArray()[0]?.n ?? 0);
    if (count >= MAX_ALERTS) return "full";
    if (this.get(id)) return { error: "An alert with this id already exists" };
    const missing = this.missingDestinations(parsed.destinationIds);
    if (missing.length) return { error: `Unknown alert destination: ${missing.join(", ")}` };
    const next = parsed.paused ? null : nextEvaluationAtFromInput(parsed, now);
    this.sql.exec(
      `INSERT INTO alerts (id, label, name, metric, condition, threshold, window_ms, min_samples, consecutive_violations, cooldown_ms, filter, outcome, paused, state, consecutive, next_eval_at, destination_ids, silence_from, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'healthy', 0, ?, ?, ?, ?, ?)`,
      id,
      parsed.label,
      parsed.name,
      parsed.metric,
      parsed.condition,
      parsed.threshold,
      parsed.windowMs,
      parsed.minSamples,
      parsed.consecutiveViolations,
      parsed.cooldownMs,
      JSON.stringify(parsed.where),
      parsed.status,
      parsed.paused ? 1 : 0,
      next,
      JSON.stringify(parsed.destinationIds),
      now,
      now,
      now,
    );
    return this.get(id)!;
  }

  update(id: string, body: Record<string, unknown>, now: number): AlertRule | { error: string } | null {
    const existing = this.get(id);
    if (!existing) return null;
    const parsed = parseAlertInput(body, existing);
    if (typeof parsed === "string") return { error: parsed };
    const missing = this.missingDestinations(parsed.destinationIds);
    if (missing.length) return { error: `Unknown alert destination: ${missing.join(", ")}` };
    const defChanged = definitionChanged(parsed, existing);
    const watchChanged = parsed.name !== existing.name || parsed.condition !== existing.condition;
    const pauseChanged = parsed.paused !== existing.paused;
    const previousSilenceFrom = Date.parse(existing.silenceFrom);
    const silenceFrom = watchChanged || !Number.isFinite(previousSilenceFrom) ? now : previousSilenceFrom;
    let state = existing.state;
    let consecutive = existing.consecutive;
    if (defChanged) {
      // A pending streak belonged to the old criteria; a firing incident stays open until the next evaluation.
      if (state === "pending") {
        state = "healthy";
        consecutive = 0;
      }
      if (state !== "firing") consecutive = 0;
    }
    let next: number | null = existing.nextEvaluationAt === null ? null : Date.parse(existing.nextEvaluationAt);
    if (parsed.paused) next = null;
    else if (defChanged || pauseChanged) next = now + ALERT_INITIAL_EVAL_MS;
    this.sql.exec(
      `UPDATE alerts SET label = ?, name = ?, metric = ?, condition = ?, threshold = ?, window_ms = ?, min_samples = ?, consecutive_violations = ?, cooldown_ms = ?, filter = ?, outcome = ?, paused = ?, state = ?, consecutive = ?, last_error = NULL, next_eval_at = ?, destination_ids = ?, silence_from = ?, updated_at = ? WHERE id = ?`,
      parsed.label,
      parsed.name,
      parsed.metric,
      parsed.condition,
      parsed.threshold,
      parsed.windowMs,
      parsed.minSamples,
      parsed.consecutiveViolations,
      parsed.cooldownMs,
      JSON.stringify(parsed.where),
      parsed.status,
      parsed.paused ? 1 : 0,
      state,
      consecutive,
      next,
      JSON.stringify(parsed.destinationIds),
      silenceFrom,
      now,
      id,
    );
    return this.get(id)!;
  }

  setPaused(id: string, paused: boolean, now: number): AlertRule | null {
    const existing = this.get(id);
    if (!existing) return null;
    if (existing.paused === paused) return existing;
    const next = paused ? null : now + ALERT_INITIAL_EVAL_MS;
    this.sql.exec(
      `UPDATE alerts SET paused = ?, next_eval_at = ?, updated_at = ? WHERE id = ?`,
      paused ? 1 : 0,
      next,
      now,
      id,
    );
    return this.get(id)!;
  }

  remove(id: string, beforeDelete?: () => void): boolean {
    const found = this.get(id);
    if (!found) return false;
    this.transaction(() => {
      beforeDelete?.();
      this.sql.exec(`DELETE FROM alert_transitions WHERE rule_id = ?`, id);
      this.sql.exec(`DELETE FROM alert_incidents WHERE rule_id = ?`, id);
      this.sql.exec(`DELETE FROM alerts WHERE id = ?`, id);
    });
    return true;
  }

  /**
   * Starts a fresh silence window for noData rules watching an event whose stored data was
   * deleted, and wakes active rules so a past incident can recover on the next check.
   */
  eventDeleted(name: string, now: number): boolean {
    const rows = this.sql
      .exec<{ id: string }>(`SELECT id FROM alerts WHERE name = ? AND condition = 'noData'`, name)
      .toArray();
    if (!rows.length) return false;
    this.sql.exec(
      `UPDATE alerts SET silence_from = ?, next_eval_at = CASE WHEN paused = 0 THEN ? ELSE next_eval_at END WHERE name = ? AND condition = 'noData'`,
      now,
      now + ALERT_INITIAL_EVAL_MS,
      name,
    );
    return true;
  }

  /** Recomputes monitored deadlines after a freshness monitor changes, so earlier stale times wake promptly. */
  refreshMonitored(now: number): void {
    const rows = this.sql
      .exec<AlertRow>(`SELECT ${ALERT_COLUMNS} FROM alerts WHERE paused = 0 AND condition IN ('noData', 'staleGauge')`)
      .toArray()
      .map(toRule);
    for (const rule of rows) {
      if (rule.state === "pending" || rule.state === "firing") continue;
      const next = nextEvaluationAt(rule, now, this.metrics);
      this.sql.exec(`UPDATE alerts SET next_eval_at = ? WHERE id = ?`, next > 0 ? next : null, rule.id);
    }
  }

  nextCheckAt(): number | null {
    const row = this.sql
      .exec<{ at: number | null }>(`SELECT MIN(next_eval_at) AS at FROM alerts WHERE paused = 0 AND next_eval_at IS NOT NULL`)
      .toArray()[0];
    return row && row.at !== null ? Number(row.at) : null;
  }

  /** Evaluates up to `limit` rules whose deadline has arrived at `now`. */
  evaluateDue(now: number, limit = ALERT_EVALUATION_BATCH): { evaluated: number; more: boolean; deliveries: AlertDeliveryEvent[] } {
    const due = this.sql
      .exec<AlertRow>(
        `SELECT ${ALERT_COLUMNS} FROM alerts WHERE paused = 0 AND next_eval_at IS NOT NULL AND next_eval_at <= ? ORDER BY next_eval_at, id LIMIT ?`,
        now,
        limit,
      )
      .toArray()
      .map(toRule);
    const deliveries: AlertDeliveryEvent[] = [];
    let evaluated = 0;
    for (const rule of due) {
      try {
        const result = this.evaluateOne(rule, now);
        evaluated++;
        if (result) deliveries.push(alertDelivery(result));
      } catch {
        // A failed write leaves the rule as it was. Try once more to schedule its next check; if
        // that also fails, the next alarm retries rather than resolving anything.
        try {
          const cadence = Math.max(ALERT_MIN_CHECK_MS, Math.min(rule.windowMs, ALERT_MAX_CHECK_MS));
          this.sql.exec(`UPDATE alerts SET next_eval_at = ?, last_error = 'evaluation_failed' WHERE id = ?`, now + cadence, rule.id);
        } catch {
          // storage is unavailable; leave the alarm to retry
        }
      }
    }
    const remaining = this.sql
      .exec(`SELECT 1 AS x FROM alerts WHERE paused = 0 AND next_eval_at IS NOT NULL AND next_eval_at <= ? LIMIT 1`, now)
      .toArray().length > 0;
    return { evaluated, more: remaining, deliveries };
  }

  private evaluateOne(rule: AlertRule, now: number): AlertTransition | null {
    let evaluation: AlertEvaluation;
    try {
      evaluation = evaluateAlert(rule, this.metrics, now);
    } catch (err) {
      evaluation = evaluationError(err, now - rule.windowMs, now, rule.threshold);
    }
    const errorCode = evaluation.outcome === "unavailable" ? evaluation.reason : null;
    let status = rule.state;
    let consecutive = rule.consecutive;
    let incidentId = rule.incidentId;
    let incidentStartedAt = rule.incidentStartedAt === null ? null : Date.parse(rule.incidentStartedAt);
    let cooldownUntil = rule.cooldownUntil === null ? null : Date.parse(rule.cooldownUntil);
    let transitionKind: AlertTransitionKind | null = null;
    let transitionIncidentId: string | null = null;
    let transitionIncidentStartedAt: number | null = null;

    if (evaluation.outcome === "ok") {
      if (status === "firing") {
        transitionKind = "recovered";
        transitionIncidentId = incidentId;
        transitionIncidentStartedAt = incidentStartedAt;
        status = "recovered";
        consecutive = 0;
        cooldownUntil = now + rule.cooldownMs;
        incidentId = null;
        incidentStartedAt = null;
      } else if (status === "pending") {
        transitionKind = "healthy";
        status = "healthy";
        consecutive = 0;
      } else if (status === "recovered") {
        status = "healthy";
        consecutive = 0;
      } else {
        consecutive = 0;
      }
    } else if (evaluation.outcome === "violation") {
      if (status === "firing") {
        consecutive = Math.max(consecutive, rule.consecutiveViolations);
      } else if (status === "pending") {
        consecutive += 1;
        if (consecutive >= rule.consecutiveViolations) {
          const id = `inc_${randomHex(8)}`;
          status = "firing";
          incidentId = id;
          incidentStartedAt = now;
          transitionKind = "firing";
          transitionIncidentId = id;
          transitionIncidentStartedAt = now;
          consecutive = 1;
          cooldownUntil = null;
        }
      } else {
        // healthy or recovered
        if (cooldownUntil !== null && now < cooldownUntil) {
          consecutive = 0;
        } else if (rule.consecutiveViolations <= 1) {
          const id = `inc_${randomHex(8)}`;
          status = "firing";
          incidentId = id;
          incidentStartedAt = now;
          transitionKind = "firing";
          transitionIncidentId = id;
          transitionIncidentStartedAt = now;
          consecutive = 1;
          cooldownUntil = null;
        } else {
          status = "pending";
          consecutive = 1;
          transitionKind = "pending";
          incidentId = null;
          incidentStartedAt = null;
        }
      }
    }
    // Unavailable evaluations leave state, streak and incident untouched.

    const updated: AlertRule = {
      ...rule,
      state: status,
      consecutive,
      incidentId,
      incidentStartedAt: incidentStartedAt === null ? null : iso(incidentStartedAt),
      cooldownUntil: cooldownUntil === null ? null : iso(cooldownUntil),
      lastEvaluatedAt: iso(now),
      lastObservedValue: evaluation.observedValue,
      lastError: errorCode,
      paused: false,
    };
    let next: number | null = null;
    if (!updated.paused) {
      const computed = nextEvaluationAt(updated, now, this.metrics);
      next = computed > 0 ? computed : now + Math.max(ALERT_MIN_CHECK_MS, Math.min(rule.windowMs, ALERT_MAX_CHECK_MS));
    }
    updated.nextEvaluationAt = next === null ? null : iso(next);

    let transition: AlertTransition | null = null;
    this.transaction(() => {
      let lastTransitionAt = rule.lastTransitionAt;
      if (transitionKind !== null) {
        const eventId = `ale_${randomHex(8)}`;
        const atIso = iso(now);
        transition = {
          eventId,
          timestamp: atIso,
          kind: transitionKind,
          incidentId: transitionIncidentId,
          incidentStartedAt: transitionIncidentStartedAt === null ? null : iso(transitionIncidentStartedAt),
          ruleId: rule.id,
          rule: alertRuleSnapshot(updated),
          observedValue: evaluation.observedValue,
          threshold: evaluation.threshold,
          sampleCount: evaluation.sampleCount,
          windowFrom: evaluation.from,
          windowTo: evaluation.to,
          dashboardLink: this.dashboardLink(rule.id),
        };
        lastTransitionAt = atIso;
        this.sql.exec(
          `INSERT INTO alert_transitions (event_id, rule_id, incident_id, kind, timestamp, rule_snapshot, observed_value, threshold, sample_count, incident_started_at, window_from, window_to, dashboard_link)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          transition.eventId,
          transition.ruleId,
          transition.incidentId,
          transition.kind,
          now,
          JSON.stringify(transition.rule),
          transition.observedValue,
          transition.threshold,
          transition.sampleCount,
          transitionIncidentStartedAt,
          Date.parse(evaluation.from),
          Date.parse(evaluation.to),
          transition.dashboardLink,
        );
        this.sql.exec(
          `DELETE FROM alert_transitions WHERE seq <= (SELECT MAX(seq) FROM alert_transitions) - ?`,
          MAX_ALERT_TRANSITIONS,
        );
        if (transition.kind === "firing" && transition.incidentId !== null) {
          this.sql.exec(
            `INSERT INTO alert_incidents (id, rule_id, rule_snapshot, status, started_at, firing_event_id, observed_value, threshold, dashboard_link)
             VALUES (?, ?, ?, 'firing', ?, ?, ?, ?, ?)`,
            transition.incidentId,
            rule.id,
            JSON.stringify(transition.rule),
            now,
            transition.eventId,
            transition.observedValue,
            transition.threshold,
            transition.dashboardLink,
          );
        } else if (transition.kind === "recovered" && transition.incidentId !== null) {
          this.sql.exec(
            `UPDATE alert_incidents SET status = 'recovered', recovered_at = ?, recovery_event_id = ? WHERE id = ?`,
            now,
            transition.eventId,
            transition.incidentId,
          );
          this.sql.exec(
            `DELETE FROM alert_incidents WHERE id IN (
               SELECT id FROM alert_incidents WHERE status = 'recovered' ORDER BY started_at DESC, id DESC LIMIT -1 OFFSET ?
             )`,
            MAX_ALERT_INCIDENTS,
          );
        }
        if ((transition.kind === "firing" || transition.kind === "recovered") && this.onTransition) this.onTransition(alertDelivery(transition));
      }
      this.sql.exec(
        `UPDATE alerts SET state = ?, consecutive = ?, incident_id = ?, incident_started_at = ?, cooldown_until = ?, last_evaluated_at = ?, last_transition_at = ?, last_observed_value = ?, last_error = ?, next_eval_at = ? WHERE id = ?`,
        updated.state,
        updated.consecutive,
        updated.incidentId,
        updated.incidentStartedAt === null ? null : Date.parse(updated.incidentStartedAt),
        updated.cooldownUntil === null ? null : Date.parse(updated.cooldownUntil),
        now,
        lastTransitionAt === null ? null : Date.parse(lastTransitionAt),
        updated.lastObservedValue,
        updated.lastError,
        next,
        rule.id,
      );
    });
    return transition;
  }

  preview(body: Record<string, unknown>, now: number): { rule: AlertInput; evaluation: AlertEvaluation } | { error: string } {
    const parsed = parseAlertInput(body, null);
    if (typeof parsed === "string") return { error: parsed };
    const draft: AlertRule = {
      id: "preview",
      ...parsed,
      state: "healthy",
      consecutive: 0,
      incidentId: null,
      incidentStartedAt: null,
      cooldownUntil: null,
      lastEvaluatedAt: null,
      lastTransitionAt: null,
      lastObservedValue: null,
      lastError: null,
      nextEvaluationAt: null,
      silenceFrom: iso(now),
      createdAt: iso(now),
      updatedAt: iso(now),
    };
    let evaluation: AlertEvaluation;
    try {
      // A saved rule waits a full window from its baseline; a preview reports the silence so far.
      if (parsed.condition === "noData") draft.silenceFrom = this.metrics.monitoring(parsed.name, now)?.lastSeenAt ?? draft.silenceFrom;
      evaluation = evaluateAlert(draft, this.metrics, now);
    } catch (err) {
      evaluation = evaluationError(err, now - parsed.windowMs, now, parsed.threshold);
    }
    const { id: _id, state: _s, consecutive: _c, incidentId: _i, incidentStartedAt: _is, cooldownUntil: _cu, lastEvaluatedAt: _le, lastTransitionAt: _lt, lastObservedValue: _lo, lastError: _err, nextEvaluationAt: _ne, silenceFrom: _sf, createdAt: _cr, updatedAt: _up, ...input } = draft;
    return { rule: input, evaluation };
  }

  transitions(q: AlertTransitionQuery): AlertTransition[] {
    const where: string[] = [];
    const bindings: unknown[] = [];
    if (q.ruleId) {
      where.push("rule_id = ?");
      bindings.push(q.ruleId);
    }
    if (q.incidentId) {
      where.push("incident_id = ?");
      bindings.push(q.incidentId);
    }
    if (q.kind) {
      where.push("kind = ?");
      bindings.push(q.kind);
    }
    if (q.from !== undefined && q.from !== null) {
      where.push("timestamp >= ?");
      bindings.push(q.from);
    }
    if (q.to !== undefined && q.to !== null) {
      where.push("timestamp < ?");
      bindings.push(q.to);
    }
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    return this.sql
      .exec<TransitionRow>(
        `SELECT event_id, rule_id, incident_id, kind, timestamp, rule_snapshot, observed_value, threshold, sample_count, incident_started_at, window_from, window_to, dashboard_link
         FROM alert_transitions ${filter} ORDER BY seq DESC LIMIT ?`,
        ...bindings,
        Math.max(1, Math.min(1000, Math.floor(q.limit))),
      )
      .toArray()
      .map(toTransition);
  }

  incidents(q: AlertIncidentQuery): AlertIncident[] {
    const where: string[] = [];
    const bindings: unknown[] = [];
    if (q.ruleId) {
      where.push("rule_id = ?");
      bindings.push(q.ruleId);
    }
    if (q.status) {
      where.push("status = ?");
      bindings.push(q.status);
    }
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    return this.sql
      .exec<IncidentRow>(
        `SELECT id, rule_id, rule_snapshot, status, started_at, recovered_at, firing_event_id, recovery_event_id, observed_value, threshold, dashboard_link
         FROM alert_incidents ${filter} ORDER BY started_at DESC, id DESC LIMIT ?`,
        ...bindings,
        Math.max(1, Math.min(1000, Math.floor(q.limit))),
      )
      .toArray()
      .map(toIncident);
  }
}


