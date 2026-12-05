/**
 * OKModel client lifecycle for `store.sql` declarations whose `schema` is an
 * OKModel schema. Loaded on first start; `okmodel` itself loads only through
 * the adapter import inside {@link openModelClient}.
 */
import type { DbDriverId } from "../../config/index.ts";

import type { OkModelSchemaLike } from "./okmodel-schema.ts";

/** The part of an OKModel client the runtime relies on. */
export interface StoreModelClient {
  /** Resolves when the dialect and migration-state checks finish (OKM1520 on a database that is behind). */
  readonly connected: Promise<void>;
  /** Closes the pool. A second call waits on the same close. */
  close(): Promise<void>;
}

/** One OKModel-schema `store.sql` and where it connects. */
export interface ModelTarget {
  readonly name: string;
  readonly schema: OkModelSchemaLike;
  readonly url: string;
  readonly poolMax?: number;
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
  try {
    switch (adapter) {
      case "bun":
        return (await import("okmodel/pg/bun")).connect as unknown as ModelConnect;
      case "postgresjs":
        return (await import("okmodel/pg/postgresjs")).connect as unknown as ModelConnect;
      case "pg":
        return (await import("okmodel/pg/pg")).connect as unknown as ModelConnect;
      case "pglite":
        return (await import("okmodel/pg/pglite")).connect as unknown as ModelConnect;
      case "neon":
        return (await import("okmodel/pg/neon")).connect as unknown as ModelConnect;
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

/** Loads OKModel's validation engine now (`okmodel/validate`). */
async function preloadEngine(): Promise<void> {
  await (await import("okmodel/validate")).preloadValidation();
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
  const connect = await connectFor(adapter);
  const url = adapter === "pglite" && target.url.startsWith("memory://") ? undefined : target.url;
  const options = {
    schema: target.schema,
    ...(target.poolMax !== undefined ? { max: target.poolMax } : {}),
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
 * @param preload - Loads the validation engine; a suite passes one that observes the call
 */
export function createModelLifecycle(
  adapter: DbDriverId,
  targets: () => readonly ModelTarget[],
  connectFor: (adapter: DbDriverId) => Promise<ModelConnect> = loadConnect,
  preload: () => Promise<void> = preloadEngine,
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
    // The engine loads on OKModel's first write otherwise. Loading it while the clients connect
    // hides that behind the connect and the migration-state check. A failed import is not a
    // failed start: the first write rejects with the same error.
    const engine = preload().catch(() => undefined);
    await Promise.all([
      engine,
      ...targets().map(async (target) => {
        const client = await openModelClient(adapter, target, (c) => opened.push(c), connectFor);
        if (stopping) return;
        await client.connected;
        clients.set(target.name, client);
      }),
    ]);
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
