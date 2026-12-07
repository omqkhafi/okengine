/**
 * Engine tables every app that runs the engine on SQL owns.
 *
 * Each declaration reproduces what the 0.24.1 run-time DDL creates, column for
 * column: types, nullability, defaults, keys, and index names.
 */
import { index, sql, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { sequence } from "okmodel/seq";

import { DB_CLOCK_MS, ENGINE_TABLE, ms } from "./engine.ts";

/** Durable flow runs. */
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
  },
  {
    ...ENGINE_TABLE,
    indexes: (c) => [
      index(c.status, c.wakeAt).name("oke_journal_runs_wake"),
      index(c.status, c.leaseExpiresAt).name("oke_journal_runs_lease"),
    ],
  },
);

/** Journal entries of a run, in sequence. */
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
  { ...ENGINE_TABLE, primaryKey: ["runId", "seq"] },
);

/** Idempotency claims and the stored response. */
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
    responseHeaders: t.text().nullable().sqlName("response_headers"),
    responseBody: t.text().nullable().sqlName("response_body"),
    createdAt: ms().sqlName("created_at"),
    expiresAt: ms().sqlName("expires_at"),
  },
  {
    ...ENGINE_TABLE,
    primaryKey: ["tenant", "principal", "flow", "key"],
    indexes: (c) => [index(c.expiresAt).name("oke_idempotency_expires")],
  },
);

/**
 * Signal messages. Every column but the id is nullable, as in 0.24.1.
 *
 * `watch({ push: false })` installs no trigger. OKModel's `db.watch(channel)`, the
 * `LISTEN` wake the signal bus uses, needs one table that declares `watch()`.
 */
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
    dbAt: ms().nullable().sqlName("db_at"),
  },
  {
    ...ENGINE_TABLE,
    watch: watch({ push: false }),
    indexes: (c) => [
      index(c.signal, c.delivery, c.createdAt).name("oke_signal_messages_live_created"),
      index(c.signal, c.delivery, c.dbAt).name("oke_signal_messages_delivery_db_at"),
    ],
  },
);

/** Signal write markers. */
const signalWrites = table(
  "oke_signal_writes",
  { key: t.text().primaryKey(), value: t.text().nullable() },
  ENGINE_TABLE,
);

/** Clock schedules and their leader lease. */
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
  ENGINE_TABLE,
);

/** Running instances (the fleet census). */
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
  { ...ENGINE_TABLE, indexes: (c) => [index(c.leaseExpiresAt).name("oke_instances_lease")] },
);

/** Durable key-value namespaces. */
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
    ...ENGINE_TABLE,
    primaryKey: ["namespace", "key"],
    indexes: (c) => [
      index(c.expiresAt)
        .name("oke_kv_expires")
        .where(sql`${c.expiresAt} IS NOT NULL`),
    ],
  },
);

/** Wide run events of the Postgres runs driver (default table name). */
const runs = table(
  "oke_runs",
  { id: t.text().primaryKey(), payload: t.jsonb().nullable() },
  ENGINE_TABLE,
);

/** Channel opt-ins. */
const channelConsent = table(
  "oke_channel_consent",
  { subject: t.text(), medium: t.text(), at: ms() },
  { ...ENGINE_TABLE, primaryKey: ["subject", "medium"] },
);

/** Channel bounces. */
const channelBounce = table(
  "oke_channel_bounce",
  { subject: t.text(), medium: t.text(), at: ms() },
  { ...ENGINE_TABLE, primaryKey: ["subject", "medium"] },
);

/** Channel delivery receipts. */
const channelReceipt = table(
  "oke_channel_receipt",
  {
    id: t.text().primaryKey(),
    body: t.text(),
    updatedAt: ms().default(0).sqlName("updated_at"),
    messageId: t.text().nullable().sqlName("message_id"),
  },
  {
    ...ENGINE_TABLE,
    indexes: (c) => [
      index(c.messageId).name("oke_channel_receipt_message_id_idx"),
      index(c.updatedAt).name("oke_channel_receipt_updated_at_idx"),
    ],
  },
);

/** Human labels recorded for decisions. */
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
  ENGINE_TABLE,
);

/** Candidate decider bodies awaiting certification. */
const decisionCandidates = table(
  "oke_decision_candidates",
  { decisionId: t.text().primaryKey().sqlName("decision_id"), body: t.text() },
  ENGINE_TABLE,
);

/** Drift state of a certified decision. */
const decisionDrift = table(
  "oke_decision_drift",
  {
    decisionId: t.text().primaryKey().sqlName("decision_id"),
    suspended: t.integer(),
    certifiedAt: ms().sqlName("certified_at"),
  },
  ENGINE_TABLE,
);

/** Agent run headers. */
const agentRun = table(
  "oke_agent_run",
  {
    runId: t.text().primaryKey().sqlName("run_id"),
    header: t.text(),
    sweepClaimAt: ms().nullable().sqlName("sweep_claim_at"),
  },
  ENGINE_TABLE,
);

/** Agent run events, in sequence. */
const agentEvent = table(
  "oke_agent_event",
  {
    runId: t.text().sqlName("run_id"),
    seq: t.integer(),
    event: t.text(),
    eventType: t.text().nullable().sqlName("event_type"),
    eventName: t.text().nullable().sqlName("event_name"),
  },
  { ...ENGINE_TABLE, primaryKey: ["runId", "seq"] },
);

/** Cache invalidations shared between instances. */
const cacheInvalidations = table(
  "oke_cache_invalidations",
  {
    id: t.text().primaryKey(),
    resource: t.text(),
    origin: t.text(),
    createdAt: ms().defaultSql(DB_CLOCK_MS).sqlName("created_at"),
  },
  {
    ...ENGINE_TABLE,
    indexes: (c) => [index(c.createdAt).name("oke_cache_invalidations_created_at")],
  },
);

/** Change-data-capture outbox. */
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
    ...ENGINE_TABLE,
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
const searchStats = table(
  "oke_search_stats",
  {
    tableName: t.text().primaryKey().sqlName("table_name"),
    n: ms().default(0),
    avgdl: t.double().default(0),
    updatedAt: t.timestamptz().defaultNow().sqlName("updated_at"),
  },
  ENGINE_TABLE,
);

/** Hybrid-search document frequencies. */
const searchDf = table(
  "oke_search_df",
  { tableName: t.text().sqlName("table_name"), term: t.text(), df: ms().default(0) },
  { ...ENGINE_TABLE, primaryKey: ["tableName", "term"] },
);

/** Hybrid-search LSH planes. */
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
  { ...ENGINE_TABLE, primaryKey: ["tableName", "columnName"] },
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
