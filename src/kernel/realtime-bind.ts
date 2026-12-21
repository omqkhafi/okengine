/**
 * Boot-time CDC outbox wire-up for the old `sql-session` write path.
 *
 * When the booted Store exposes a primary SQL connection on a
 * `row_passes_policies`-capable driver (`postgres` / `pglite`), writes made
 * through `sql-session` are appended to `oke_cdc_outbox`, and a
 * {@link CdcOutboxRunner} marks them delivered and prunes them. Nothing reads
 * the events: live reads are `fx.live(table, { query })` (`live-read.ts`) and
 * `changed()` flows follow the OKModel change feed (`cdc-feed.ts`).
 *
 * Torn down by {@link unbindRealtimeBridge} on app stop.
 */

import { CdcOutbox, CdcOutboxRunner } from "../drivers/cdc-outbox.ts";
import { RLS_CONTEXT_DRIVERS } from "../drivers/pg-rls.ts";
import type { SqlConnection } from "../drivers/types.ts";
import { setSqlCdcSink, type SqlCdcSink } from "../elements/store/sql-session.ts";
import { OKE_ERRORS } from "./errors.ts";

export { MUTATION_ID_HEADER } from "./mutation-id.ts";

/** Active bridge state (singleton per process). */
let active: {
  /** Primary connection the outbox polls. */
  readonly primary: SqlConnection;
  readonly outbox: CdcOutbox;
  readonly runner: CdcOutboxRunner;
} | null = null;

/**
 * Wire the outbox for this process. Idempotent for the **same** primary
 * connection (test graphs re-`oke()` freely); a different primary tears down
 * the old bridge and rebinds.
 *
 * @param primary - Shared primary SQL connection (postgres/pglite only)
 * @throws Any `oke_cdc_outbox` failure other than the table missing
 */
export async function bindRealtimeBridge(primary: SqlConnection): Promise<void> {
  if (!RLS_CONTEXT_DRIVERS.has(primary.driverId)) return;
  if (active) {
    if (active.primary === primary) return;
    unbindRealtimeBridge();
  }

  const outbox = new CdcOutbox(primary);
  // The outbox table is made by the migration role (`okeTables`). Without it
  // nothing is appended; any other failure is real.
  try {
    await outbox.ensure();
  } catch (error) {
    if ((error as { code?: unknown }).code !== OKE_ERRORS.STORE_ENGINE_TABLES_MISSING.code)
      throw error;
    return;
  }
  const sink: SqlCdcSink = (event) => {
    void outbox.append(event).catch(() => undefined);
  };
  setSqlCdcSink(sink);
  const runner = new CdcOutboxRunner(outbox, async () => undefined, {});
  runner.start();
  active = { primary, outbox, runner };
}

/** Tear down polling and the process-wide sink (app stop). */
export function unbindRealtimeBridge(): void {
  if (!active) return;
  active.runner.stop();
  setSqlCdcSink(null);
  active = null;
}

/**
 * Outbox snapshot (metrics / doctor): pending rows, delivered-over-cap gauge,
 * and runner counters.
 *
 * Returns `null` when no bridge is bound (no Postgres-capable primary SQL
 * driver, or app already stopped).
 */
export async function realtimeMetrics(): Promise<{
  outbox:
    | {
        pending: number;
        dispatchedOverCap: number;
        runner?: { polls: number; batches: number; eventsDrained: number; pruneFailures: number };
      }
    | { unavailable: "no_bridge" };
} | null> {
  if (!active) return null;
  const outboxStats = await active.outbox.stats().catch(() => null);
  return {
    outbox:
      outboxStats === null
        ? { unavailable: "no_bridge" as const }
        : { ...outboxStats, runner: { ...active.runner.metrics } },
  };
}
