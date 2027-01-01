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
import type {
  LostCommitPolicy,
  ModelCall,
  ModelCallGuard,
  StoreModelClient,
} from "../elements/store/okmodel.ts";
import type { SignalTransaction } from "../drivers/signal-types.ts";
import { sqlRawRef, sqlTableRef } from "../manifest/sql-resource.ts";
import type { CapabilityToken } from "./capability.ts";
import { DryRunWriteIsolationError, isDryRun } from "./dry-run.ts";
import { recordObservedEffect, type EffectLedger } from "./effects.ts";
import { throwOke } from "./errors.ts";
import type { Principal } from "./principal.ts";
import { principalMayUnscope } from "./unscoped.ts";
import type { JournalSession } from "./journal.ts";
import { isOkmCode } from "./outcome-unknown.ts";
import { currentSignalTransaction, runInSignalTransaction } from "./signal-tx.ts";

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
  /**
   * Set for a worker, Clock, or CDC job that may have no tenant. Called with
   * each call's table (`undefined` when it names none); throws OKE1840 for a
   * tenant table while the job has no tenant.
   */
  readonly refuseTenantTable?: (table: string | undefined) => void;
  /**
   * The Principal now. Read at each call: a call that arrives through an unscoped
   * client under a user or service Principal is refused (OKE1850).
   */
  readonly principal?: () => Pick<Principal, "kind" | "surface">;
  /** Ledger the guard records each allowed call in. Omit to record nothing. */
  readonly ledger?: EffectLedger;
  /** Epoch-ms clock for ledger entries. */
  readonly now?: () => number;
  /** Journal of a durable flow. Calls outside `fx.step` cannot be replayed from it. */
  readonly journal?: JournalSession | undefined;
}

/**
 * The one place `unscoped(reason)` is allowed or refused at run time: the call of
 * `unscoped()` itself and, as the second line, every call on a client it returned.
 * Compile time uses the same rule (`kernel/unscoped.ts`) and the same two codes.
 *
 * @param flow - Flow id, for the message
 * @param principal - Who the work runs as
 * @param reason - What `unscoped()` was given
 * @returns The reason
 * @throws OKE1851 for a missing or empty reason, OKE1850 under a user or service Principal
 */
export function assertUnscopedAllowed(
  flow: string,
  principal: Pick<Principal, "kind" | "surface">,
  reason: unknown,
): string {
  const where = `Flow "${flow}"`;
  if (typeof reason !== "string" || reason.trim().length === 0) {
    throwOke("TENANT_UNSCOPED_REASON", { where });
  }
  if (!principalMayUnscope(principal.kind)) {
    throwOke("TENANT_UNSCOPED_REFUSED", {
      where,
      surface: `${principal.kind}, ${principal.surface}`,
    });
  }
  return reason;
}

/**
 * The one place `trusted(client, reason)` is allowed or refused at run time. OKModel hands
 * the reason to the call guard as `scope.trusted` on every typed `raw()` through a trusted
 * client, so a client obtained any way (dynamic code, a helper the compiler cannot follow)
 * is checked here. Compile time uses the same rule (`kernel/unscoped.ts`).
 *
 * @param flow - Flow id, for the message
 * @param principal - Who the work runs as
 * @param reason - What `trusted()` stored
 * @returns The reason
 * @throws OKE1853 for a missing or empty reason, OKE1852 under a user or service Principal
 */
export function assertTrustedAllowed(
  flow: string,
  principal: Pick<Principal, "kind" | "surface">,
  reason: unknown,
): string {
  const where = `Flow "${flow}"`;
  if (typeof reason !== "string" || reason.trim().length === 0) {
    throwOke("TENANT_TRUSTED_REASON", { where });
  }
  if (!principalMayUnscope(principal.kind)) {
    throwOke("TENANT_TRUSTED_REFUSED", {
      where,
      surface: `${principal.kind}, ${principal.surface}`,
    });
  }
  return reason;
}

/**
 * The call guard for one flow run on one store.
 *
 * @param options - Flow, store, token, tenant, ledger
 */
export function createModelGuard(options: ModelGuardOptions): ModelCallGuard {
  const { flow, storeRef, capability, ledger, journal } = options;
  const now = options.now ?? Date.now;
  const rawRef = sqlRawRef(storeRef);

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
    const unscoped = scope?.unscoped;
    if (unscoped !== undefined) {
      // Second line: the compiler refuses these flows; dynamic code gets here.
      if (options.principal !== undefined)
        assertUnscopedAllowed(flow, options.principal(), unscoped);
    } else {
      options.refuseTenantTable?.(table);
    }
    const trusted = scope?.trusted;
    if (trusted !== undefined) {
      // Same second line as `unscoped`: the client came through `trusted()` under a Principal
      // that is a user, or dynamic code that the compiler could not follow.
      if (options.principal !== undefined) assertTrustedAllowed(flow, options.principal(), trusted);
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
    let resource: string = rawRef;
    if (call.kind === "raw") capability.assert("write", rawRef);
    else resource = resourceFor(call.kind, table);
    if (ledger !== undefined) {
      recordObservedEffect(
        ledger,
        call.kind === "read" ? "read" : "write",
        resource,
        now(),
        0,
        undefined,
        unscoped !== undefined || trusted !== undefined
          ? {
              ...(unscoped !== undefined ? { unscoped } : {}),
              ...(typeof trusted === "string" ? { trusted } : {}),
            }
          : undefined,
      );
    }
  };
}

/** What the wrapped `tx` of a flow's client needs from its run. */
export interface ModelTxOptions {
  /** Opens the signal outbox of this run. Absent when the app has no signal runtime. */
  readonly beginSignal?: () => Promise<SignalTransaction | undefined>;
  /**
   * How to settle a lost COMMIT on this store (`LostCommit.resolve` of its
   * adapter). Absent when the store passes nothing (PGlite).
   */
  readonly lostCommit?: LostCommitPolicy | undefined;
}

/** `tx(fn)` or `tx(options, fn)` with `onLostCommit` set unless the caller set it. */
function withLostCommit(args: unknown[], resolve: unknown): unknown[] | undefined {
  const last = args.length - 1;
  if (last < 0) return undefined;
  if (args.length === 1) return [{ onLostCommit: resolve }, args[0]];
  const given = args[0];
  if (typeof given !== "object" || given === null) return undefined;
  if ("onLostCommit" in given) return undefined;
  return [{ ...given, onLostCommit: resolve }, ...args.slice(1)];
}

/**
 * Run `base` with `onLostCommit: LostCommit.resolve`, so a COMMIT whose reply
 * is lost is settled by asking the server: `committed` returns the callback's
 * value, `rolled_back` throws the failure (retryable), and a check that cannot
 * reach the server stays `outcome_unknown` (OKM1403).
 *
 * The option is the flow's only; the engine-state transactions do not go through
 * here. A caller that passed `onLostCommit` keeps it. A store whose pool cannot
 * ask refuses it at the start of `tx()` (OKM1131), before BEGIN and before the
 * callback: the policy then remembers it and the call runs again without it.
 */
async function txResolving(
  base: (...args: unknown[]) => Promise<unknown>,
  client: StoreModelClient,
  args: unknown[],
  policy: LostCommitPolicy | undefined,
): Promise<unknown> {
  if (policy === undefined || policy.refused) return base.apply(client, args);
  const resolving = withLostCommit(args, policy.resolve);
  if (resolving === undefined) return base.apply(client, args);
  const last = resolving.length - 1;
  const body = resolving[last] as (tx: unknown) => unknown;
  let entered = false;
  resolving[last] = (tx: unknown) => {
    entered = true;
    return body(tx);
  };
  try {
    return await base.apply(client, resolving);
  } catch (error) {
    // Only a refusal that came before the callback ran is the pool saying no.
    if (entered || !isOkmCode(error, "OKM1131")) throw error;
    policy.refused = true;
    return base.apply(client, args);
  }
}

/**
 * Keep today's `fx.emit` behaviour inside `client.tx(...)`: emits made in the
 * callback stage on the signal outbox and publish only after the SQL
 * transaction commits; a rollback, or an outcome that stays unknown, drops
 * them. A `tx` nested in one (a savepoint) joins the outer's. The transaction
 * itself is OKModel's, and settles a lost COMMIT ({@link txResolving}).
 *
 * An emit publishes only after a COMMIT that resolved as committed: with
 * `LostCommit.resolve`, a lost reply that the server says landed returns the
 * callback's value (so the outbox commits), one it says rolled back throws (so
 * the outbox drops), and one it could not settle throws (so the outbox drops: an
 * emit that never publishes is the safe side of an unknown).
 *
 * @param client - The derived client; its `tx` is replaced
 * @param options - Signal outbox opener, lost-COMMIT policy
 */
export function wrapModelTx(client: StoreModelClient, options: ModelTxOptions): void {
  const target = client as unknown as {
    tx?: (...args: unknown[]) => Promise<unknown>;
  };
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
        return txResolving(base, client, args, options.lostCommit);
      }
      const signalTx = await options.beginSignal();
      if (signalTx === undefined) return txResolving(base, client, args, options.lostCommit);
      const last = args.length - 1;
      const body = args[last] as (tx: unknown) => Promise<unknown>;
      const staged = [...args];
      staged[last] = (tx: unknown) => runInSignalTransaction(signalTx, () => body(tx));
      try {
        const result = await txResolving(base, client, staged, options.lostCommit);
        await signalTx.commit();
        return result;
      } catch (error) {
        await signalTx.rollback();
        throw error;
      }
    },
  });
}

/**
 * A tenant-less run's client carries only the global tables: OKModel leaves the
 * tenant tables off a client that is in no tenant. Each one is stood in for, on
 * the client and on a `tx` client, so naming it does nothing (a destructure that
 * uses a global table works) and a call on it is refused: with OKE1840 in a job,
 * with the typed `403` in a request.
 *
 * @param client - The derived client
 * @param tenantTables - Names (and camel-case names) of the schema's tenant tables
 * @param refuse - Throws for a table while the run has no tenant
 * @param where - Flow and store, for the refusal of a handle taken before a tenant was set
 */
export function refuseTenantTablesOf<C extends object>(
  client: C,
  tenantTables: ReadonlySet<string>,
  refuse: (table: string) => void,
  where: Pick<ModelGuardOptions, "flow" | "storeRef">,
): C {
  const standIn = (table: string): unknown =>
    new Proxy(() => {}, {
      // Not a thenable and not serialized as one: `await` and JSON leave it alone.
      get: (_target, key) =>
        typeof key === "symbol" || key === "then" || key === "toJSON" ? undefined : standIn(table),
      apply: () => {
        refuse(table);
        // The run has a tenant now, and this handle was taken without one.
        return throwOke("STORE_CLIENT_REFUSED", {
          flow: where.flow,
          action: "use",
          resource: sqlTableRef(table),
          reason: "the handle was taken while the run had no tenant",
          fix: "Take the handles again from fx.store(db) after switching tenant",
        });
      },
    });
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(obj, key, receiver) {
        if (typeof key === "string" && tenantTables.has(key) && !(key in obj)) return standIn(key);
        const value = Reflect.get(obj, key, receiver) as unknown;
        if (key !== "tx" || typeof value !== "function") return value;
        return (...args: unknown[]): unknown => {
          const last = args.length - 1;
          const body = args[last];
          if (typeof body !== "function") return value.apply(obj, args);
          const wrapped = [...args];
          wrapped[last] = (tx: unknown) =>
            (body as (c: unknown) => unknown)(
              typeof tx === "object" && tx !== null ? wrap(tx) : tx,
            );
          return value.apply(obj, wrapped);
        };
      },
    });
  return wrap(client);
}
