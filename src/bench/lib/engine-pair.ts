/**
 * The two engine-state implementations on one database, for the paired benches.
 *
 * The 0.24 stores ("legacy") run their own DDL, so opening them first creates
 * the tables; the OKModel stores then connect to those same tables with a plain
 * client and run no DDL — the arrangement `src/engine-state/compat-0-24.test.ts`
 * proves. Both arms therefore read and write the same physical tables and
 * indexes, and the comparison isolates the code path.
 */

import { connect } from "okmodel/pg/bun";
import { named } from "okmodel/pg/named";

import { createPostgresCronStore } from "../../drivers/clock-postgres.ts";
import { createPostgresJournalStore } from "../../drivers/journal-postgres.ts";
import {
  closeSharedPostgresClients,
  postgresDriver,
  sharedPostgresClient,
} from "../../drivers/postgres.ts";
import { openPostgresSignal } from "../../drivers/signal-postgres.ts";
import type { SignalBus } from "../../drivers/signal-types.ts";
import { openPostgresChannelLedger } from "../../elements/channel/sql-ledger.ts";
import type { SignalDecl } from "../../elements/signal/declare.ts";
import { openSqlKvNamespace, type SqlKvNamespace } from "../../elements/store/kv-sql.ts";
import { createEngineState, type EngineState } from "../../engine-state/index.ts";
import { openModelSignal } from "../../engine-state/signals.ts";
import { asChannelSql } from "../../kernel/boot-bind/channel.ts";
import { asSignalSql } from "../../kernel/boot-bind/signal.ts";
import { postgresRunsDriver } from "../../runs/drivers/postgres.ts";
import type { RunsStore } from "../../runs/types.ts";
import { okeTestSchema } from "../../tables/test-helpers.ts";

/** What the legacy arm of each engine-state group is built from. */
export interface LegacyEngine {
  /** Journal store; carries the idempotency store of the 0.24 path. */
  readonly journal: Awaited<ReturnType<typeof createPostgresJournalStore>>;
  readonly crons: Awaited<ReturnType<typeof createPostgresCronStore>>;
  /** Durable KV namespace of the 0.24 path. */
  kv(namespace: string, now: () => number): Promise<SqlKvNamespace>;
  /** A fresh channel ledger over the shared pool (loads its rows). */
  channelLedger(): ReturnType<typeof openPostgresChannelLedger>;
  /** The runs driver over the shared pool. */
  runs(): Promise<RunsStore>;
  /** A signal bus over the shared pool. */
  signal(signals: ReadonlyMap<string, SignalDecl>): Promise<SignalBus>;
}

/** Both arms on one database. */
export interface EnginePair {
  readonly legacy: LegacyEngine;
  /** The OKModel stores over `okeTestSchema()`. */
  readonly model: EngineState;
  /** A signal bus of the OKModel path. */
  modelSignal(signals: ReadonlyMap<string, SignalDecl>): Promise<SignalBus>;
  close(): Promise<void>;
}

/**
 * Open the legacy stores, then connect the OKModel client to the tables they made.
 *
 * @param url - A database made for this bench (`isolatedPostgres`)
 */
export async function openEnginePair(url: string): Promise<EnginePair> {
  const closers: Array<() => Promise<unknown>> = [];
  const shared = sharedPostgresClient(url);
  const conn = await postgresDriver.connect({ url });
  closers.push(() => conn.close());
  const journal = await createPostgresJournalStore({ url });
  closers.push(() => journal.close());
  const crons = await createPostgresCronStore({ url });
  closers.push(() => crons.close());
  const raw = new Bun.SQL(url, { max: 2 });
  closers.push(() => raw.close());
  const runsClient = {
    async query(sql: string, params: readonly unknown[] = []) {
      return Array.from(await raw.unsafe(sql, [...params])) as Record<string, unknown>[];
    },
    async exec(sql: string, params: readonly unknown[] = []) {
      await raw.unsafe(sql, [...params]);
    },
  };

  const legacy: LegacyEngine = {
    journal,
    crons,
    kv: (namespace, now) => openSqlKvNamespace({ conn, namespace, now }),
    channelLedger: () => openPostgresChannelLedger(asChannelSql(shared)),
    runs: () => postgresRunsDriver.open({ client: runsClient }),
    signal: async (signals) => {
      const bus = await openPostgresSignal({ signals, sql: asSignalSql(shared) });
      closers.push(() => bus.close());
      return bus;
    },
  };
  // Every legacy store has run its DDL by now except the ones opened per group
  // (KV, ledger, runs, signal); the model client needs none of them at connect.
  // Named statements, as the engine-state client opens in `elements/store/okmodel.ts`.
  const client = connect(url, { schema: okeTestSchema(), prepared: named() });
  closers.push(() => client.close());
  const model = createEngineState(client);
  return {
    legacy,
    model,
    modelSignal: async (signals) => {
      const bus = await openModelSignal(model.db, { signals });
      closers.push(() => bus.close());
      return bus;
    },
    async close() {
      for (const close of closers.reverse()) await close().catch(() => {});
      await closeSharedPostgresClients();
    },
  };
}
