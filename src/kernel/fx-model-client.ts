/**
 * The guard behind `fx.store(db)` for a `store.sql` on an OKModel schema — lazy chunk.
 *
 * The flow gets the OKModel client itself, derived once per run with
 * `db.use(guarded(fn))`. `fn` is {@link createModelGuard}: it checks each call
 * (`kind`, `method`, `table`, `scope`) against the flow's capability token
 * before OKModel builds a statement. The guard is the authority at run time;
 * the compiler's inference only feeds the Manifest and the checks around it.
 *
 * Refusals are okengine's own errors: `UNDECLARED_READ` / `UNDECLARED_WRITE`
 * (code, cause, fix) for an effect the flow did not declare, and
 * `STORE_CLIENT_REFUSED` for what declaring cannot allow. Never OKM1121.
 */
import { isEngineTable } from "../elements/store/engine-model.ts";
import type { ModelCall, ModelCallGuard, StoreModelClient } from "../elements/store/okmodel.ts";
import type { SignalTransaction } from "../drivers/signal-types.ts";
import { sqlTableRef } from "../manifest/sql-resource.ts";
import type { CapabilityToken } from "./capability.ts";
import { DryRunWriteIsolationError, isDryRun } from "./dry-run.ts";
import { recordObservedEffect, type EffectLedger } from "./effects.ts";
import { throwOke } from "./errors.ts";
import type { JournalSession } from "./journal.ts";
import { currentSignalTransaction, runInSignalTransaction } from "./signal-tx.ts";

/** Suffix of the store-level raw effect: `sql:<store>:raw`, declared in `effects.writes`. */
export const RAW_EFFECT_SUFFIX = ":raw";

/**
 * The effect ref that allows `raw` on a store.
 *
 * @param storeRef - `sql:<store>`
 */
export function rawEffectRef(storeRef: string): string {
  return `${storeRef}${RAW_EFFECT_SUFFIX}`;
}

/** Inputs for {@link createModelGuard}. */
export interface ModelGuardOptions {
  /** Flow id, for error messages. */
  readonly flow: string;
  /** `sql:<store>`. */
  readonly storeRef: string;
  /** The flow's capability token. */
  readonly capability: CapabilityToken;
  /**
   * The caller's tenant id now, or `null`. Read at each call: a client taken
   * before `switchTenant` is refused afterwards, not served from the old tenant.
   */
  readonly tenant: () => string | null;
  /** Ledger the guard records each allowed call in. Omit to record nothing. */
  readonly ledger?: EffectLedger;
  /** Epoch-ms clock for ledger entries. */
  readonly now?: () => number;
  /** Journal of a durable flow. Calls outside `fx.step` cannot be replayed from it. */
  readonly journal?: JournalSession | undefined;
}

/**
 * The call guard for one flow run on one store.
 *
 * @param options - Flow, store, token, tenant, ledger
 */
export function createModelGuard(options: ModelGuardOptions): ModelCallGuard {
  const { flow, storeRef, capability, ledger, journal } = options;
  const now = options.now ?? Date.now;
  const rawRef = rawEffectRef(storeRef);

  const refuse = (call: ModelCall, resource: string, reason: string, fix: string): never =>
    throwOke("STORE_CLIENT_REFUSED", {
      flow,
      action: call.kind === "read" ? "read" : call.kind === "raw" ? "run raw SQL on" : "write",
      resource,
      reason,
      fix,
    });

  /** The ref this call is allowed on, or throws `UNDECLARED_*` naming the precise one. */
  const resourceFor = (kind: "read" | "write", table: string | undefined): string => {
    const precise = table === undefined ? storeRef : sqlTableRef(table);
    if (capability.allows(kind, precise)) return precise;
    if (precise !== storeRef && capability.allows(kind, storeRef)) return storeRef;
    capability.assert(kind, precise);
    return precise;
  };

  return (call) => {
    const table = call.table;
    if (table !== undefined && isEngineTable(table)) {
      refuse(
        call,
        sqlTableRef(table),
        "it is an engine table, owned by the engine",
        "Use the engine's own surfaces (fx.auth, fx.vault, fx.runs, the Console); no effect declaration lifts this",
      );
    }
    const scope = call.scope;
    if (scope?.unscoped !== undefined) {
      refuse(
        call,
        table === undefined ? storeRef : sqlTableRef(table),
        "the client is unscoped",
        "Query the client fx.store(db) returns, which is already inside your tenant",
      );
    }
    if (scope?.tenant !== undefined) {
      const mine = options.tenant();
      const theirs = Object.values(scope.tenant as Record<string, unknown>);
      if (mine === null || theirs.length !== 1 || String(theirs[0]) !== mine) {
        refuse(
          call,
          table === undefined ? storeRef : sqlTableRef(table),
          "the handle is scoped to a tenant other than the caller's",
          "Take the handles again from fx.store(db) after switching tenant",
        );
      }
    }
    if (call.kind !== "read" && isDryRun()) {
      throw new DryRunWriteIsolationError(
        `Driver-backed store "${storeRef}" cannot isolate writes during dry-run; dry-run refused rather than risk a double-write.`,
      );
    }
    if (journal !== undefined && !journal.inStep()) {
      refuse(
        call,
        table === undefined ? storeRef : sqlTableRef(table),
        "a durable flow replays only what runs inside fx.step",
        'Wrap the call: await fx.step("name", () => …)',
      );
    }
    let resource = rawRef;
    if (call.kind === "raw") capability.assert("write", rawRef);
    else resource = resourceFor(call.kind, table);
    if (ledger !== undefined) {
      recordObservedEffect(ledger, call.kind === "read" ? "read" : "write", resource, now(), 0);
    }
  };
}

/** Where an emit made inside `tx` stages until the transaction commits. */
export interface ModelTxOptions {
  /** Opens the signal outbox of this run. Absent when the app has no signal runtime. */
  readonly beginSignal?: () => Promise<SignalTransaction | undefined>;
}

/**
 * Keep today's `fx.emit` behaviour inside `client.tx(...)`: emits made in the
 * callback stage on the signal outbox and publish only after the SQL
 * transaction commits; a rollback drops them. A `tx` nested in one (a
 * savepoint) joins the outer's. The transaction itself is OKModel's.
 *
 * @param client - The derived client; its `tx` is replaced
 * @param options - Signal outbox opener
 */
export function wrapModelTx(client: StoreModelClient, options: ModelTxOptions): void {
  const target = client as unknown as { tx?: (...args: unknown[]) => Promise<unknown> };
  const base = target.tx;
  if (typeof base !== "function") return;
  Object.defineProperty(target, "tx", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: async (...args: unknown[]): Promise<unknown> => {
      if (isDryRun()) {
        throw new DryRunWriteIsolationError(
          "Driver-backed store transactions cannot isolate writes during dry-run; dry-run refused rather than risk a double-write.",
        );
      }
      if (currentSignalTransaction() || options.beginSignal === undefined) {
        return base.apply(client, args);
      }
      const signalTx = await options.beginSignal();
      if (signalTx === undefined) return base.apply(client, args);
      const last = args.length - 1;
      const body = args[last] as (tx: unknown) => Promise<unknown>;
      const staged = [...args];
      staged[last] = (tx: unknown) => runInSignalTransaction(signalTx, () => body(tx));
      try {
        const result = await base.apply(client, staged);
        await signalTx.commit();
        return result;
      } catch (error) {
        await signalTx.rollback();
        throw error;
      }
    },
  });
}
