/**
 * The retention of `audit()`: call `oke.oke_audit_prune()` at start and once an
 * hour, until it deletes less than a full batch. Loaded only for a schema that
 * declares the function.
 */
import { fragment, raw, trusted } from "okmodel/pg";

import { AUDIT_PRUNE_BATCH } from "./audit-batch.ts";

/** How often the log is pruned. */
export const AUDIT_PRUNE_INTERVAL_MS = 3_600_000;

/** A running prune loop. */
export interface AuditPrune {
  /** Stop, waiting out a batch in flight. */
  stop(): Promise<void>;
}

/** Options of {@link startAuditPrune}. */
export interface AuditPruneOptions {
  /** Time between runs. Default {@link AUDIT_PRUNE_INTERVAL_MS}. */
  readonly intervalMs?: number;
  /** Where a failure goes. Default `console.warn`. */
  readonly warn?: (message: string) => void;
}

class Pruned {
  n = 0;
}

/**
 * One call of `oke.oke_audit_prune()` on a store's client. It runs as a read
 * inside `tx()`: a raw `"write"` must start with `insert`, `update` or `delete`,
 * and a `"read"` outside a transaction would run `READ ONLY`.
 *
 * @param client - The store's client, signed as `system`
 * @returns Rows deleted
 */
export function auditPruneBatch(client: object): () => Promise<number> {
  const app = client as { tx<R>(work: (tx: Record<string, object>) => Promise<R>): Promise<R> };
  return () =>
    app.tx(async (inner) => {
      const handle = trusted(inner["oke_audit"]!, "audit log: delete rows older than keep");
      const rows = await raw(handle, Pruned, "read", fragment`SELECT oke.oke_audit_prune() AS n`);
      return Number((rows as Pruned[])[0]?.n ?? 0);
    });
}

/**
 * Prune now, then on a timer. A failure is a warning: the app keeps running and
 * the next run tries again.
 *
 * @param batch - Deletes one batch and returns how many rows it deleted
 * @param options - Interval and warning sink
 */
export function startAuditPrune(
  batch: () => Promise<number>,
  options: AuditPruneOptions = {},
): AuditPrune {
  const warn = options.warn ?? ((message: string) => console.warn(message));
  let stopped = false;
  let running: Promise<void> | undefined;
  const run = (): void => {
    if (running !== undefined || stopped) return;
    running = (async () => {
      try {
        while (!stopped && (await batch()) >= AUDIT_PRUNE_BATCH);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        warn(`oke audit: pruning the log failed, it will try again: ${reason}`);
      } finally {
        running = undefined;
      }
    })();
  };
  run();
  const timer = setInterval(run, options.intervalMs ?? AUDIT_PRUNE_INTERVAL_MS);
  timer.unref?.();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
