/**
 * The two engine-state implementations on one database, for the paired benches.
 *
 * The migration applies the engine tables; the 0.24 SQL stores ("legacy") and
 * the OKModel stores then read and write those same physical tables and indexes,
 * so the comparison isolates the code path.
 */

import { connect } from "okmodel/pg/bun";
import { named } from "okmodel/pg/named";

import { createPostgresCronStore } from "../../drivers/clock-postgres.ts";
import { createPostgresJournalStore } from "../../drivers/journal-postgres.ts";
import { closeSharedPostgresClients, sharedPostgresClient } from "../../drivers/postgres.ts";
import { openPostgresChannelLedger } from "../../elements/channel/sql-ledger.ts";
import { createEngineState, type EngineState } from "../../engine-state/index.ts";
import { asChannelSql } from "../../kernel/boot-bind/channel.ts";
import { applyEngineTables, okeTestSchema } from "../../tables/test-helpers.ts";

/** What the legacy arm of each engine-state group is built from. */
export interface LegacyEngine {
  /** Journal store; carries the idempotency store of the 0.24 path. */
  readonly journal: Awaited<ReturnType<typeof createPostgresJournalStore>>;
  readonly crons: Awaited<ReturnType<typeof createPostgresCronStore>>;
  /** A fresh channel ledger over the shared pool (loads its rows). */
  channelLedger(): ReturnType<typeof openPostgresChannelLedger>;
}

/** Both arms on one database. */
export interface EnginePair {
  readonly legacy: LegacyEngine;
  /** The OKModel stores over `okeTestSchema()`. */
  readonly model: EngineState;
  close(): Promise<void>;
}

/**
 * Apply the engine tables, open the legacy stores, then connect the OKModel client.
 *
 * @param url - A database made for this bench (`isolatedPostgres`)
 */
export async function openEnginePair(url: string): Promise<EnginePair> {
  const closers: Array<() => Promise<unknown>> = [];
  const migration = await applyEngineTables(url);
  closers.push(() => migration.close());
  const shared = sharedPostgresClient(url);
  const journal = await createPostgresJournalStore({ url });
  closers.push(() => journal.close());
  const crons = await createPostgresCronStore({ url });
  closers.push(() => crons.close());
  const legacy: LegacyEngine = {
    journal,
    crons,
    channelLedger: () => openPostgresChannelLedger(asChannelSql(shared)),
  };
  // Named statements, as the engine-state client opens in `elements/store/okmodel.ts`.
  const client = connect(url, { schema: okeTestSchema(), prepared: named() });
  closers.push(() => client.close());
  const model = createEngineState(client);
  return {
    legacy,
    model,
    async close() {
      for (const close of closers.reverse()) await close().catch(() => {});
      await closeSharedPostgresClients();
    },
  };
}
