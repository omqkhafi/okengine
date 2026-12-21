/**
 * Engine tables every app that runs the engine on SQL owns.
 *
 * Each declaration reproduces what the 0.24.1 run-time DDL creates, column for
 * column: types, nullability, defaults, keys, and index names.
 */
import { index, sql, table, t } from "okmodel/pg";
import { sequence } from "okmodel/seq";

import { DB_CLOCK_MS, engineTable, ms } from "./engine.ts";

/** Durable flow runs. */
// app grant: claimed, renewed, fenced and finished; a run is never deleted.
const journalRuns = table(
  "oke_journal_runs",
  {
    id: t.text().primaryKey(),
    flow: t.text(),
    input: t.text().nullable(),
    status: t.text(),
    entries: t.text(),
    wakeAt: ms().nullable().sqlName("wake_at"),
    error: t.text().nullable(),
    output: t.text().nullable(),
    lockedBy: t.text().nullable().sqlName("locked_by"),
    leaseExpiresAt: ms().nullable().sqlName("lease_expires_at"),
    createdAt: ms().sqlName("created_at"),
    updatedAt: ms().sqlName("updated_at"),
    tenant: t.text().nullable(),
    leaseToken: ms().nullable().sqlName("lease_token"),
    codeVersion: t.text().nullable().sqlName("code_version"),
    origin: t.text().nullable(),
  },
  {
    ...engineTable(["select", "insert", "update"]),
    indexes: (c) => [
      index(c.status, c.wakeAt).name("oke_journal_runs_wake"),
      index(c.status, c.leaseExpiresAt).name("oke_journal_runs_lease"),
    ],
  },
);

/** Journal entries of a run, in sequence. */
// app grant: appended; a wake-up rewrites one entry; never deleted.
const journalEntries = table(
  "oke_journal_entries",
  {
    runId: t.text().sqlName("run_id"),
    seq: ms(),
    kind: t.text(),
    name: t.text().nullable(),
    resource: t.text().nullable(),
    value: t.text().nullable(),
    at: ms(),
  },
  { ...engineTable(["select", "insert", "update"]), primaryKey: ["runId", "seq"] },
);

/** Idempotency claims and the stored response. */
// app grant: claimed, completed, expired, and purged.
const idempotency = table(
  "oke_idempotency",
  {
    tenant: t.text().default(""),
    principal: t.text(),
    flow: t.text(),
    key: t.text(),
    fingerprint: t.text(),
    status: t.text(),
    claimToken: t.text().sqlName("claim_token"),
    leaseExpiresAt: ms().sqlName("lease_expires_at"),
    runId: t.text().nullable().sqlName("run_id"),
    responseStatus: t.integer().nullable().sqlName("response_status"),
    responseHeaders: t.text().nullable().sensitive().sqlName("response_headers"),
    responseBody: t.text().nullable().sensitive().sqlName("response_body"),
    createdAt: ms().sqlName("created_at"),
    expiresAt: ms().sqlName("expires_at"),
  },
  {
    ...engineTable("write"),
    primaryKey: ["tenant", "principal", "flow", "key"],
    indexes: (c) => [index(c.expiresAt).name("oke_idempotency_expires")],
  },
);

/** Signal messages. Every column but the id is nullable, as in 0.24.1. */
// app grant: enqueued, claimed, acked, dead-lettered, and purged.
const signalMessages = table(
  "oke_signal_messages",
  {
    id: t.text().primaryKey(),
    signal: t.text().nullable(),
    payload: t.text().nullable(),
    orderingKey: t.text().nullable().sqlName("ordering_key"),
    delivery: t.text().nullable(),
    attempts: t.integer().nullable(),
    failures: t.text().nullable(),
    createdAt: ms().nullable().sqlName("created_at"),
    availableAt: ms().nullable().sqlName("available_at"),
    status: t.text().nullable(),
    lockedBy: t.text().nullable().sqlName("locked_by"),
    leaseExpiresAt: ms().nullable().sqlName("lease_expires_at"),
    deliveredTo: t.text().nullable().sqlName("delivered_to"),
    parentRunId: t.text().nullable().sqlName("parent_run_id"),
    origin: t.text().nullable(),
    dbAt: ms().nullable().sqlName("db_at"),
  },
  {
    ...engineTable("write"),
    indexes: (c) => [
      index(c.signal, c.delivery, c.createdAt).name("oke_signal_messages_live_created"),
      index(c.signal, c.delivery, c.dbAt).name("oke_signal_messages_delivery_db_at"),
      // One in-flight message per ordering key. The claim's `NOT EXISTS` cannot see another
      // consumer's uncommitted claim under READ COMMITTED; this index is what holds the rule.
      index(c.signal, c.orderingKey)
        .unique()
        .name("oke_signal_messages_key_inflight")
        .where(sql`${c.status} = 'inflight' AND ${c.orderingKey} IS NOT NULL`),
    ],
  },
);

/** Signal write markers. */
// app grant: write markers are inserted and read, never changed.
const signalWrites = table(
  "oke_signal_writes",
  { key: t.text().primaryKey(), value: t.text().nullable() },
  engineTable(["select", "insert"]),
);

/** Clock schedules and their leader lease. */
// app grant: schedules are upserted and leased; never deleted.
const crons = table(
  "oke_crons",
  {
    name: t.text().primaryKey(),
    declaredCron: t.text().nullable().sqlName("declared_cron"),
    declaredEvery: t.text().nullable().sqlName("declared_every"),
    overrideCron: t.text().nullable().sqlName("override_cron"),
    overrideEvery: t.text().nullable().sqlName("override_every"),
    effectiveCron: t.text().nullable().sqlName("effective_cron"),
    effectiveEvery: t.text().nullable().sqlName("effective_every"),
    timezone: t.text(),
    overridable: t.boolean().default(false),
    status: t.text(),
    lockedBy: t.text().nullable().sqlName("locked_by"),
    leaseExpiresAt: ms().nullable().sqlName("lease_expires_at"),
    lastRunAt: ms().nullable().sqlName("last_run_at"),
    nextRunAt: ms().nullable().sqlName("next_run_at"),
    dstAmbiguity: t.text().nullable().sqlName("dst_ambiguity"),
  },
  engineTable(["select", "insert", "update"]),
);

/** Running instances (the fleet census). */
// app grant: heartbeat upsert; an instance row is removed on shutdown.
const instances = table(
  "oke_instances",
  {
    id: t.text().primaryKey(),
    startedAt: ms().sqlName("started_at"),
    heartbeatAt: ms().sqlName("heartbeat_at"),
    leaseExpiresAt: ms().sqlName("lease_expires_at"),
    env: t.text(),
    pid: t.integer().nullable(),
  },
  {
    ...engineTable("write"),
    indexes: (c) => [index(c.leaseExpiresAt).name("oke_instances_lease")],
  },
);

/** Durable key-value namespaces. */
// app grant: get, set, delete, and expiry purge.
const kv = table(
  "oke_kv",
  {
    namespace: t.text(),
    key: t.text(),
    value: t.jsonb(),
    expiresAt: ms().nullable().sqlName("expires_at"),
    updatedAt: ms().sqlName("updated_at"),
  },
  {
    ...engineTable("write"),
    primaryKey: ["namespace", "key"],
    indexes: (c) => [
      index(c.expiresAt)
        .name("oke_kv_expires")
        .where(sql`${c.expiresAt} IS NOT NULL`),
    ],
  },
);

/** Wide run events of the Postgres runs driver (default table name). */
// app grant: run events are appended and queried, never changed.
const runs = table(
  "oke_runs",
  { id: t.text().primaryKey(), payload: t.jsonb().nullable() },
  engineTable(["select", "insert"]),
);

/** Channel opt-ins. */
// app grant: opt-ins are upserted and withdrawn.
const channelConsent = table(
  "oke_channel_consent",
  { subject: t.text().sensitive(), medium: t.text(), at: ms() },
  { ...engineTable("write"), primaryKey: ["subject", "medium"] },
);

/** Channel bounces. */
// app grant: bounces are upserted and cleared.
const channelBounce = table(
  "oke_channel_bounce",
  { subject: t.text().sensitive(), medium: t.text(), at: ms() },
  { ...engineTable("write"), primaryKey: ["subject", "medium"] },
);

/** Channel delivery receipts. */
// app grant: receipts are inserted and updated; never deleted.
const channelReceipt = table(
  "oke_channel_receipt",
  {
    id: t.text().primaryKey(),
    body: t.text().sensitive(),
    updatedAt: ms().default(0).sqlName("updated_at"),
    messageId: t.text().nullable().sqlName("message_id"),
  },
  {
    ...engineTable(["select", "insert", "update"]),
    indexes: (c) => [
      index(c.messageId).name("oke_channel_receipt_message_id_idx"),
      index(c.updatedAt).name("oke_channel_receipt_updated_at_idx"),
    ],
  },
);

/** Human labels recorded for decisions. */
// app grant: labels are appended and read, never changed.
const decisionLabels = table(
  "oke_decision_labels",
  {
    decisionId: t.text().sqlName("decision_id"),
    question: t.text(),
    value: t.text(),
    propensity: t.double(),
    reviewer: t.text(),
    locale: t.text().nullable(),
    model: t.text().nullable(),
    tenant: t.text().nullable(),
    score: t.double().nullable(),
    loss: t.integer().nullable(),
    raw: t.text().nullable(),
    at: ms(),
    input: t.text().nullable(),
    reviewId: t.text().nullable().sqlName("review_id"),
  },
  engineTable(["select", "insert"]),
);

/** Candidate decider bodies awaiting certification. */
// app grant: candidates are upserted; never deleted.
const decisionCandidates = table(
  "oke_decision_candidates",
  { decisionId: t.text().primaryKey().sqlName("decision_id"), body: t.text() },
  engineTable(["select", "insert", "update"]),
);

/** Drift state of a certified decision. */
// app grant: drift state is upserted and cleared.
const decisionDrift = table(
  "oke_decision_drift",
  {
    decisionId: t.text().primaryKey().sqlName("decision_id"),
    suspended: t.integer(),
    certifiedAt: ms().sqlName("certified_at"),
  },
  engineTable("write"),
);

/** Agent run headers. */
// app grant: headers are inserted, claimed by the sweep, and removed.
const agentRun = table(
  "oke_agent_run",
  {
    runId: t.text().primaryKey().sqlName("run_id"),
    header: t.text(),
    sweepClaimAt: ms().nullable().sqlName("sweep_claim_at"),
  },
  engineTable("write"),
);

/** Agent run events, in sequence. */
// app grant: events are appended and removed with their run, never updated.
const agentEvent = table(
  "oke_agent_event",
  {
    runId: t.text().sqlName("run_id"),
    seq: t.integer(),
    event: t.text(),
    eventType: t.text().nullable().sqlName("event_type"),
    eventName: t.text().nullable().sqlName("event_name"),
  },
  { ...engineTable(["select", "insert", "delete"]), primaryKey: ["runId", "seq"] },
);

/** Cache invalidations shared between instances. */
// app grant: invalidations are appended, polled, and purged, never updated.
const cacheInvalidations = table(
  "oke_cache_invalidations",
  {
    id: t.text().primaryKey(),
    resource: t.text(),
    origin: t.text(),
    createdAt: ms()
      .default(sql`${DB_CLOCK_MS}`)
      .sqlName("created_at"),
  },
  {
    ...engineTable(["select", "insert", "delete"]),
    indexes: (c) => [index(c.createdAt).name("oke_cache_invalidations_created_at")],
  },
);

/** Change-data-capture outbox. */
// app grant: rows are inserted, claimed, marked delivered, and purged.
const cdcOutbox = table(
  "oke_cdc_outbox",
  {
    id: t.text().primaryKey(),
    // 0.24.1 declares `generated always as identity`; OKModel allows identity on a primary key only (OKM1020).
    seq: sequence("oke_cdc_outbox_seq_seq").column(),
    tableName: t.text().sqlName("table_name"),
    op: t.text(),
    beforeData: t.jsonb().nullable().sqlName("before_data"),
    afterData: t.jsonb().nullable().sqlName("after_data"),
    mutationId: t.text().nullable().sqlName("mutation_id"),
    createdAt: ms().sqlName("created_at"),
    claimedAt: ms().nullable().sqlName("claimed_at"),
    deliveredAt: ms().nullable().sqlName("delivered_at"),
  },
  {
    ...engineTable("write"),
    indexes: (c) => [
      index(c.seq)
        .name("oke_cdc_outbox_pending_idx")
        .where(sql`${c.deliveredAt} IS NULL`),
      index(c.createdAt)
        .name("oke_cdc_outbox_delivered_created_idx")
        .where(sql`${c.deliveredAt} IS NOT NULL`),
    ],
  },
);

/** Hybrid-search corpus statistics. */
// app grant: read by search; rebuilt by `oke db search-backfill`, which runs as the migration role.
const searchStats = table(
  "oke_search_stats",
  {
    tableName: t.text().primaryKey().sqlName("table_name"),
    n: ms().default(0),
    avgdl: t.double().default(0),
    updatedAt: t.timestamptz().defaultNow().sqlName("updated_at"),
  },
  engineTable(["select"]),
);

/** Hybrid-search document frequencies. */
// app grant: read by search; rebuilt by `oke db search-backfill`, which runs as the migration role.
const searchDf = table(
  "oke_search_df",
  { tableName: t.text().sqlName("table_name"), term: t.text(), df: ms().default(0) },
  { ...engineTable(["select"]), primaryKey: ["tableName", "term"] },
);

/** Hybrid-search LSH planes. */
// app grant: read by search; written by `oke db search-backfill`, which runs as the migration role.
const searchPlanes = table(
  "oke_search_planes",
  {
    tableName: t.text().sqlName("table_name"),
    columnName: t.text().sqlName("column_name"),
    dims: t.integer(),
    k: t.integer(),
    seed: t.text(),
    planes: t.bytea(),
  },
  { ...engineTable(["select"]), primaryKey: ["tableName", "columnName"] },
);

/**
 * Core engine tables: journal, idempotency, signals, crons, instances, kv,
 * runs, the channel ledger, decisions, agents, cache bus, CDC outbox, and
 * search statistics. Spread it into the app schema's `tables`.
 */
export const okeTables = [
  journalRuns,
  journalEntries,
  idempotency,
  signalMessages,
  signalWrites,
  crons,
  instances,
  kv,
  runs,
  channelConsent,
  channelBounce,
  channelReceipt,
  decisionLabels,
  decisionCandidates,
  decisionDrift,
  agentRun,
  agentEvent,
  cacheInvalidations,
  cdcOutbox,
  searchStats,
  searchDf,
  searchPlanes,
] as const;
