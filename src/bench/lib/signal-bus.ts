/**
 * The `postgres` signal bus on live Postgres, as boot opens it: the OKModel
 * store over a named-statement client, woken through `LISTEN` / `NOTIFY`. The
 * engine tables must be there (`oke migrate`, or `applyEngineTables`).
 */

import { connect } from "okmodel/pg/bun";
import { named } from "okmodel/pg/named";

import type { SignalBus } from "../../drivers/signal-types.ts";
import type { SignalDecl } from "../../elements/signal/declare.ts";
import { engineDb, type EngineDb } from "../../engine-state/db.ts";
import { openModelSignal } from "../../engine-state/signals.ts";
import { okeTestSchema } from "../../tables/test-helpers.ts";

/** One client, and the buses opened on it. */
export interface BenchSignalStore {
  /** The engine tables, for cleanup. */
  readonly db: EngineDb;
  /**
   * Open a bus.
   *
   * @param signals - Declarations
   * @param leaseMs - Visibility lease
   */
  open(signals: ReadonlyMap<string, SignalDecl>, leaseMs?: number): Promise<SignalBus>;
  /** Close the buses, then the client. */
  close(): Promise<void>;
}

/**
 * Connect the signal store of a bench.
 *
 * @param url - A database with the engine tables
 */
export function openBenchSignalStore(url: string): BenchSignalStore {
  const client = connect(url, { schema: okeTestSchema(), prepared: named() });
  const db = engineDb(client);
  const buses: SignalBus[] = [];
  return {
    db,
    async open(signals, leaseMs) {
      const bus = await openModelSignal(db, { signals, leaseMs });
      buses.push(bus);
      return bus;
    },
    async close() {
      for (const bus of buses.splice(0)) await bus.close().catch(() => {});
      await client.close();
    },
  };
}
