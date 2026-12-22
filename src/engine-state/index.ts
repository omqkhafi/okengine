/**
 * Engine state on the app's OKModel client.
 *
 * `createEngineState(client)` binds the stores that keep the engine's state —
 * fleet census, durable KV, channel ledger, decision labels, agent events, wide
 * events, the durable-run journal, idempotency, the clock's cron leases, and the
 * signal queue — to the client of the `store.sql` that carries the
 * engine tables. Binders load this module only after
 * `StoreRuntime.engineModel()` returned a client, so `okmodel` stays off the
 * startup graph. The stores run no DDL; the tables come from the app's
 * migrations.
 */
import type { PostgresChannelLedger } from "../elements/channel/ledger-core.ts";
import type { SignalDriver } from "../drivers/signal-types.ts";
import type { CronStore } from "../elements/clock/reconcile.ts";
import type { SqlKvNamespace } from "../elements/store/kv-sql.ts";
import type { AgentEventStore } from "../kernel/agent-event-store.ts";
import type { DecisionLabelStore } from "../kernel/decision-label-store.ts";
import type { InstanceStore } from "../kernel/instances.ts";
import type { RunsStore } from "../runs/types.ts";
import { createModelAgentEventStore } from "./agent-events.ts";
import { openModelChannelLedger } from "./channel-ledger.ts";
import { createModelCronStore } from "./clock.ts";
import { createModelDecisionLabelStore } from "./decision-labels.ts";
import { engineDb, type EngineDb } from "./db.ts";
import { createModelIdempotencyStore, type ModelIdempotencyStore } from "./idempotency.ts";
import { createModelInstanceStore } from "./instances.ts";
import { createModelJournalStore, type ModelJournalStore } from "./journal.ts";
import { createModelKvNamespace } from "./kv.ts";
import { createModelRunsStore } from "./runs.ts";
import { openModelSignal } from "./signals.ts";

/** The stores over one engine client. */
export interface EngineState {
  /** The typed engine tables. */
  readonly db: EngineDb;
  /** Fleet census (`oke_instances`). */
  instances(): InstanceStore;
  /**
   * Durable KV namespace (`oke_kv`), with its expiry purge.
   *
   * @param namespace - `store.kv` name
   * @param now - Clock (epoch ms)
   * @param driverId - Driver id the handle reports. Default `postgres`.
   */
  kv(
    namespace: string,
    now: () => number,
    driverId?: "postgres" | "pglite",
  ): Promise<SqlKvNamespace>;
  /** Consent, bounce, and receipt ledger. */
  channelLedger(): Promise<PostgresChannelLedger>;
  /** Decision labels, candidates, and drift flags. */
  decisionLabels(): DecisionLabelStore;
  /** Agent run headers and events. */
  agentEvents(): AgentEventStore;
  /**
   * Wide events of the `postgres` runs driver.
   *
   * @param options - Retention window and clock
   */
  runs(options?: Parameters<typeof createModelRunsStore>[1]): RunsStore;
  /**
   * Durable-run journal (`oke_journal_runs`, `oke_journal_entries`), with its
   * idempotency records, decision labels and agent events.
   */
  journal(): ModelJournalStore;
  /** Idempotency claims and stored responses (`oke_idempotency`). */
  idempotency(): ModelIdempotencyStore;
  /** Clock schedules and their leader lease (`oke_crons`). */
  crons(): CronStore;
  /** Signal queue (`oke_signal_messages`, `oke_signal_writes`), as the `postgres` signal driver. */
  signalDriver(): SignalDriver;
}

/**
 * Bind the engine-state stores to a client.
 *
 * @param client - The started client `StoreRuntime.engineModel()` returned
 */
export function createEngineState(client: object): EngineState {
  const db = engineDb(client);
  return {
    db,
    instances: () => createModelInstanceStore(db),
    kv: (namespace, now, driverId) =>
      createModelKvNamespace({
        db,
        namespace,
        now,
        ...(driverId ? { driverId } : {}),
      }),
    channelLedger: () => openModelChannelLedger(db),
    decisionLabels: () => createModelDecisionLabelStore(db),
    agentEvents: () => createModelAgentEventStore(db),
    runs: (options) => createModelRunsStore(db, options),
    journal: () => createModelJournalStore(db),
    idempotency: () => createModelIdempotencyStore(db),
    crons: () => createModelCronStore(db),
    signalDriver: () => ({
      id: "postgres",
      open: (options) => openModelSignal(db, options),
    }),
  };
}
