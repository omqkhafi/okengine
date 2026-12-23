/**
 * OKModel client lifecycle for `store.sql` declarations whose `schema` is an
 * OKModel schema. Loaded on first start; `okmodel` itself loads only through
 * the adapter import inside {@link openModelClient}.
 */
import { assertDbPrepared, type DbDriverId, type DbPrepared } from "../../config/index.ts";

import type { OkModelSchemaLike } from "./okmodel-schema.ts";

/** A call the OKModel guard asks about (`Call` of `okmodel/calls`). */
export interface ModelCall {
  readonly kind: "read" | "write" | "raw";
  readonly method: string;
  readonly table?: string;
  readonly scope?: {
    readonly tenant?: unknown;
    readonly unscoped?: string;
    readonly trusted?: string;
  };
}

/** Refuses a call by throwing (`CallGuard` of `okmodel/calls`). */
export type ModelCallGuard = (call: ModelCall) => void;

/** The part of an OKModel client the runtime relies on. */
export interface StoreModelClient {
  /** Resolves when the dialect and migration-state checks finish (OKM1520 on a database that is behind). */
  readonly connected: Promise<void>;
  /** Closes the pool. A second call waits on the same close. */
  close(): Promise<void>;
  /** Inside one tenant. Present when the schema sets tenancy. */
  for?(input: Record<string, unknown>): StoreModelClient;
  /** Across tenants, for a reason. Present when the schema sets tenancy. */
  unscoped?(reason: string): StoreModelClient;
  /** A client that asks `feature` (from `guarded()`) before each call. */
  use?(feature: unknown): StoreModelClient;
}

/** One OKModel-schema `store.sql` and where it connects. */
export interface ModelTarget {
  readonly name: string;
  readonly schema: OkModelSchemaLike;
  readonly url: string;
  readonly poolMax?: number;
  /** The store that carries the engine's own tables (`selectEngineStore`). */
  readonly engine?: true;
  /**
   * `db.prepared`, resolved by `resolveDbPrepared`: `"named"` opens the adapter's
   * named statements for this store. Absent is `"unnamed"`.
   */
  readonly prepared?: DbPrepared;
}

/** Lifecycle of the OKModel clients of one store runtime. */
export interface ModelLifecycle {
  /** Open every client once. Concurrent calls share one start. */
  start(): Promise<void>;
  /** Close every client, waiting out a start in flight. */
  stop(): Promise<void>;
  /** The open client of a store, when started. */
  client(name: string): StoreModelClient | undefined;
}

/**
 * What a flow's `tx` passes OKModel so a lost COMMIT is settled by asking the
 * server (`onLostCommit: LostCommit.resolve`). One per store: whether the pool can
 * ask is a property of the pool.
 */
export interface LostCommitPolicy {
  /** `LostCommit.resolve` of the store's adapter. */
  readonly resolve: unknown;
  /**
   * Set once OKModel refused `resolve` for this store (OKM1131: the driver has no
   * way to ask, as Neon). The flow's `tx` stops passing it; nothing else changes.
   */
  refused: boolean;
}

/** An OKModel adapter `connect`. */
export type ModelConnect = (
  target: string | undefined,
  options: Record<string, unknown>,
) => unknown;

/**
 * Adapter import for one driver id. A missing peer fails with an install hint.
 *
 * @param adapter - `db.driver`
 */
async function loadConnect(adapter: DbDriverId): Promise<ModelConnect> {
  return (await loadAdapterModule(adapter)).connect as unknown as ModelConnect;
}

/**
 * The adapter's module. A missing peer fails with an install hint.
 *
 * @param adapter - `db.driver`
 */
async function loadAdapterModule(adapter: DbDriverId): Promise<{ readonly connect: unknown }> {
  try {
    switch (adapter) {
      case "bun":
        return await import("okmodel/pg/bun");
      case "postgresjs":
        return await import("okmodel/pg/postgresjs");
      case "pg":
        return await import("okmodel/pg/pg");
      case "pglite":
        return await import("okmodel/pg/pglite");
      case "neon":
        return await import("okmodel/pg/neon");
      default:
        throw new Error(`unknown db.driver "${String(adapter)}"`);
    }
  } catch (cause) {
    throw new Error(
      `oke store: db.driver "${adapter}" needs the optional peer "okmodel" (bun add okmodel)` +
        (adapter === "pglite" ? ' and "@electric-sql/pglite"' : ""),
      { cause },
    );
  }
}

/**
 * The policy a flow's `tx` follows on a store opened through `adapter`, or
 * `undefined` when it passes nothing.
 *
 * `pglite` is one in-process database: its connection cannot be lost after COMMIT
 * was sent, so asking would only add a statement to every transaction. Every other
 * adapter is asked: its `LostCommit.resolve` is passed, and when OKModel refuses it
 * for that store (OKM1131) the policy is marked refused at the first call. OKModel
 * is the one that knows which drivers can ask, so there is no list of them here. An
 * adapter module that cannot be loaded gives `undefined`; it never fails a start.
 *
 * @param adapter - `db.driver`
 */
export async function loadLostCommitPolicy(
  adapter: DbDriverId,
): Promise<LostCommitPolicy | undefined> {
  if (adapter === "pglite") return undefined;
  try {
    const mode = (
      (await loadAdapterModule(adapter)) as { readonly LostCommit?: { readonly resolve?: unknown } }
    ).LostCommit?.resolve;
    return mode === undefined ? undefined : { resolve: mode, refused: false };
  } catch {
    // Nothing here may fail a start: a store that cannot say passes nothing, as before.
    return undefined;
  }
}

/**
 * Open one client. The client is handed to `register` before its checks run,
 * so a stop that lands while the checks are pending can already close it.
 *
 * @param adapter - `db.driver`
 * @param target - Store, schema, URL
 * @param register - Records the client for {@link ModelLifecycle.stop}
 * @param connectFor - Adapter import
 */
async function openModelClient(
  adapter: DbDriverId,
  target: ModelTarget,
  register: (client: StoreModelClient) => void,
  connectFor: (adapter: DbDriverId) => Promise<ModelConnect>,
): Promise<StoreModelClient> {
  assertDbPrepared(target.prepared, adapter);
  const connect = await connectFor(adapter);
  const url = adapter === "pglite" && target.url.startsWith("memory://") ? undefined : target.url;
  // PGlite is one in-process connection: its `connect` refuses `max` (OKM1120).
  const pooled = adapter !== "pglite";
  const options = {
    schema: target.schema,
    ...(target.poolMax !== undefined && pooled ? { max: target.poolMax } : {}),
    // Bun only: its named mode names proven key lookups and one-row writes, caps at 512 shapes, and falls back behind a pooler.
    // postgres.js, pg and Neon name every parameterised statement (no cap, no fallback: server memory, 42P05/26000, wrong statement),
    // so `assertDbPrepared` refuses "named" on them before a connection opens.
    ...(target.prepared === "named"
      ? { prepared: (await import("okmodel/pg/named")).named() }
      : {}),
  };
  const client = (await connect(url, options)) as StoreModelClient;
  register(client);
  return client;
}

/**
 * Create the lifecycle for a set of targets.
 *
 * @param adapter - `db.driver`
 * @param targets - Called at start, so stores registered late are included
 * @param connectFor - Adapter import; a suite passes one that observes the clients
 */
export function createModelLifecycle(
  adapter: DbDriverId,
  targets: () => readonly ModelTarget[],
  connectFor: (adapter: DbDriverId) => Promise<ModelConnect> = loadConnect,
): ModelLifecycle {
  const clients = new Map<string, StoreModelClient>();
  const opened: StoreModelClient[] = [];
  let starting: Promise<void> | undefined;
  let stopping = false;

  async function closeOpened(): Promise<void> {
    await Promise.allSettled(opened.map((client) => client.close()));
  }

  function reset(): void {
    opened.length = 0;
    clients.clear();
    starting = undefined;
  }

  async function run(): Promise<void> {
    await Promise.all(
      targets().map(async (target) => {
        const client = await openModelClient(adapter, target, (c) => opened.push(c), connectFor);
        if (stopping) return;
        await client.connected;
        clients.set(target.name, client);
      }),
    );
  }

  return {
    start() {
      if (starting) return starting;
      stopping = false;
      const attempt: Promise<void> = run().catch(async (error: unknown) => {
        await closeOpened();
        if (starting === attempt) reset();
        throw error;
      });
      starting = attempt;
      return attempt;
    },
    async stop() {
      stopping = true;
      await closeOpened();
      await starting?.catch(() => undefined);
      await closeOpened();
      reset();
    },
    client: (name) => clients.get(name),
  };
}

/** The tenant a flow runs in, as the value `for()` takes for the schema's key type. */
function tenantValue(type: string | undefined, tenant: string): string | number {
  return type === "integer" ? Number(tenant) : tenant;
}

/**
 * The client a flow gets: the store's client inside the caller's tenant, behind
 * the call guard. Both derivations build every table's API, so a flow run
 * derives it once.
 *
 * With no tenant (a tenant-less run, or tenancy off) the client stays on the
 * root: global tables work, and OKModel itself refuses a tenant table there
 * (OKM1701). Nothing falls back to `unscoped()`.
 *
 * @param root - The store's started client
 * @param schema - The store's OKModel schema
 * @param tenant - The caller's tenant id, or `null`
 * @param guarded - `guarded` of `okmodel/calls`
 * @param guard - Asked before each call
 * @param unscoped - The reason of `unscoped(reason)`: derive across tenants instead of inside the caller's
 * @throws for composite tenancy, which one tenant id cannot scope
 */
export function deriveFlowClient(
  root: StoreModelClient,
  schema: OkModelSchemaLike,
  tenant: string | null,
  guarded: (guard: ModelCallGuard) => unknown,
  guard: ModelCallGuard,
  unscoped?: string,
): StoreModelClient {
  const tenancy = schema.tenancy;
  let client = root;
  if (unscoped !== undefined) {
    // No tenancy: there is nothing to cross, and the root client is already it.
    if (tenancy !== undefined) {
      if (root.unscoped === undefined) {
        throw new Error(
          "oke store: the OKModel client has no unscoped(); okmodel >= 0.12 is required",
        );
      }
      client = root.unscoped(unscoped);
    }
  } else if (tenant !== null && tenancy !== undefined) {
    if (tenancy.strategy === "composite" || tenancy.key === undefined || root.for === undefined) {
      throw new Error(
        "oke store: this store.sql uses composite tenancy, which fx.store(db) cannot scope from one tenant id. " +
          "Use column tenancy (columnTenancy) on the schema.",
      );
    }
    client = root.for({ [tenancy.key]: tenantValue(tenancy.type, tenant) });
  }
  if (client.use === undefined) {
    throw new Error("oke store: the OKModel client has no use(); okmodel >= 0.12 is required");
  }
  return client.use(guarded(guard));
}
