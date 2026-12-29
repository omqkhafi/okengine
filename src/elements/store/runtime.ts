/**
 * Store runtime — binds facet declarations to protocol drivers and produces
 * the handles `fx.store(...)` returns.
 */

import {
  resolveDbPrepared,
  type DbDriverId,
  type DbPrepared,
  type DomainDdlMode,
} from "../../config/index.ts";
import type { Effects, ResourceRef } from "../../manifest/types.ts";
import type {
  ClassificationMap,
  FilesBucket,
  FilesDriver,
  IndexDriver,
  IndexStore,
  KvDriver,
  KvNamespace,
  SqlConnection,
  SqlConnectOptions,
  SqlDriver,
  SqlRole,
  SqlRow,
  TextIndexSearchOptions,
  TextIndexSearchResult,
  VectorIndexDriver,
  VectorIndexStore,
} from "../../drivers/types.ts";
import { indexDriverNeedsSql } from "../../drivers/types.ts";
import type { RlsIdentity } from "../../drivers/pg-rls.ts";
import { buildClassificationMap, type MaskRowsOptions } from "./classify.ts";
import {
  createStoreCache,
  computedCacheKey,
  parseTtlMs,
  tier1KeysForReads,
  type StoreCache,
} from "./cache.ts";
import { resolveSqlTarget, type SqlBindingConfig } from "./replica.ts";
import { createSqlStoreHandle, type SqlStoreHandle } from "./sql-session.ts";
import { classificationsFromTable, type TableHandle } from "./table.ts";
import type {
  FilesStoreDecl,
  IndexStoreDecl,
  KvStoreDecl,
  SqlStoreDecl,
  StoreDecl,
} from "./declare.ts";
import { throwOke } from "../../kernel/errors.ts";
import { selectEngineStore } from "./engine-model.ts";
import type {
  LostCommitPolicy,
  ModelCallGuard,
  ModelConnect,
  ModelLifecycle,
  ModelTarget,
  StoreModelClient,
} from "./okmodel.ts";
import {
  hasOkeSession,
  isOkModelSchema,
  prunesAudit,
  type OkModelSchemaLike,
} from "./okmodel-schema.ts";
import type { Principal } from "../../kernel/principal.ts";
import type { LoginProbe } from "./app-role.ts";
import { withStoreErrorMap } from "./store-errors.ts";
import { createGatedFilesStoreHandle, type GatedFilesFxBridge } from "./files-fx.ts";
import {
  createFilesImagePipeline,
  putImageToBucket,
  type FilesImageOptions,
  type FilesImagePipeline,
  type PutImageOptions,
  type PutImageResult,
} from "./files-image.ts";
import { engineRef } from "../../drivers/engine-schema.ts";

export type { GatedFilesFxBridge } from "./files-fx.ts";
export { createGatedFilesStoreHandle } from "./files-fx.ts";

/** Driver bundle wired into a runtime. */
export interface StoreDriverBundle {
  readonly sql?: SqlDriver;
  readonly kv?: KvDriver;
  readonly files?: FilesDriver;
  readonly index?: IndexDriver;
}

/** SQL binding for one named store. */
export interface SqlRuntimeBinding extends SqlBindingConfig {
  /** Store declaration name. */
  readonly name: string;
}

/** Options for {@link createStoreRuntime}. */
export interface CreateStoreRuntimeOptions {
  /** Protocol drivers. */
  readonly drivers: StoreDriverBundle;
  /** SQL bindings keyed by store name. */
  readonly sql?: Readonly<Record<string, SqlRuntimeBinding>>;
  /** KV open options keyed by store name. */
  readonly kv?: Readonly<Record<string, { readonly url?: string; readonly client?: unknown }>>;
  /** Files open options keyed by store name. */
  readonly files?: Readonly<Record<string, { readonly root?: string; readonly client?: unknown }>>;
  /** Index open options keyed by store name. */
  readonly index?: Readonly<
    Record<
      string,
      {
        readonly dims?: number;
        readonly url?: string;
        readonly apiKey?: string;
        readonly sql?: SqlConnection;
      }
    >
  >;
  /**
   * `drivers.store.kv: "postgres"` — every `store.kv` namespace lives in `oke_kv`
   * on the engine's OKModel client, and `drivers.kv` is not used.
   */
  readonly kvOnSql?: boolean;
  /** Clock for cache TTLs. */
  readonly now?: () => number;
  /** Auto-cache entry cap. Default 10_000. */
  readonly cacheMaxEntries?: number;
  /** Auto-cache TTL when a flow sets none. Default 60_000. */
  readonly cacheDefaultTtlMs?: number;
  /**
   * Domain DDL policy for SQL handles. Default `ensure` (test-friendly).
   * Boot sets `off` for prod.
   */
  readonly domainDdl?: DomainDdlMode;
  /**
   * OKModel adapter (`db.driver`) for stores whose `schema` is an OKModel
   * schema. Without it such a store cannot start.
   */
  readonly modelAdapter?: DbDriverId;
  /**
   * `db.prepared` for the OKModel clients. Unset: named statements for the
   * engine store on adapter `bun`, none elsewhere. A value applies to every
   * OKModel store.
   */
  readonly modelPrepared?: DbPrepared;
  /**
   * Adapter import for the OKModel clients. Tests pass one that observes or
   * replaces the client; boot never sets it (the test harness lends one through
   * `bindStore`, so a store whose schema is an OKModel schema runs on a shared PGlite).
   */
  readonly modelConnect?: (adapter: DbDriverId) => Promise<ModelConnect>;
  /**
   * Refuse a postgres URL that logs in as a superuser, a `BYPASSRLS` role, or the table
   * owner (OKE1114) before any connection serves a flow. Boot sets it for `dev` and `prod`;
   * `probe` is the test seam.
   */
  readonly appRole?: { readonly probe?: LoginProbe };
  /**
   * Shared SQL URL for durable KV (and apps with no `store.sql()` decl).
   * Durable namespaces open via `sharedSqlConn`, never a second Redis.
   */
  readonly sqlUrl?: string;
}

/** Per-invocation context when opening a handle through the runtime. */
export interface StoreInvokeContext {
  /** Flow effects — drive replica routing and cache keys. */
  readonly effects: Effects;
  /** Reveal PII (gated elsewhere). */
  readonly revealPii?: boolean;
  /** Gate identity for RLS (`oke.gate` / `oke.user` / `oke.has_scope`). */
  readonly rls?: RlsIdentity;
}

/** Unified handle returned for any facet. */
export type StoreHandle =
  | SqlStoreHandle
  | KvStoreFxHandle
  | FilesStoreFxHandle
  | IndexStoreFxHandle;

/** KV handle on `fx.store`. */
export interface KvStoreFxHandle {
  readonly ref: `kv:${string}`;
  readonly driverId: "memory" | "redis" | "postgres" | "pglite";
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, ttl?: string): Promise<void>;
  delete(key: string): Promise<boolean>;
  /**
   * List keys (Console Store browser).
   *
   * @param prefix - Optional prefix filter
   */
  list(prefix?: string): Promise<string[]>;
  /**
   * Remaining TTL in milliseconds, or `null` when the key has no expiry.
   *
   * @param key - Entry key
   */
  ttlMs(key: string): Promise<number | null>;
}

/** Files handle on `fx.store`. */
export interface FilesStoreFxHandle {
  readonly ref: `files:${string}`;
  readonly driverId: "memory" | "fs" | "s3";
  put(key: string, data: Uint8Array | string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<boolean>;
  list(prefix?: string): Promise<string[]>;
  /**
   * Chainable Bun.Image pipeline over a stored key or raw bytes.
   *
   * @param source - Object key or image bytes
   * @param options - Decode guards (`maxPixels`, `autoOrient`)
   */
  image(source: string | Uint8Array, options?: FilesImageOptions): FilesImagePipeline;
  /**
   * Put an original image and optional named variants / LQIP.
   *
   * @param key - Object key for the original
   * @param data - Image bytes (or UTF-8 string, same as {@link put})
   * @param opts - Variants / placeholder / decode guards
   */
  putImage(key: string, data: Uint8Array | string, opts?: PutImageOptions): Promise<PutImageResult>;
}

/** Vector index handle on `fx.store`. */
export interface VectorIndexStoreFxHandle {
  readonly ref: `index:${string}`;
  readonly driverId: "memory" | "pgvector";
  upsert(id: string, vector: readonly number[], meta?: Record<string, unknown>): Promise<void>;
  search(
    vector: readonly number[],
    topK?: number,
  ): Promise<ReadonlyArray<{ id: string; score: number; meta?: Record<string, unknown> }>>;
  delete(id: string): Promise<boolean>;
  /**
   * List stored documents (id + meta, no embeddings).
   *
   * @param limit - Max documents (default 100)
   */
  list(
    limit?: number,
  ): Promise<ReadonlyArray<{ id: string; score: number; meta?: Record<string, unknown> }>>;
}

/** Full-text index handle on `fx.store`. */
export interface TextIndexStoreFxHandle {
  readonly ref: `index:${string}`;
  readonly driverId: "meilisearch";
  upsert(id: string, document: Record<string, unknown>): Promise<void>;
  search(q: string, opts?: TextIndexSearchOptions): Promise<TextIndexSearchResult>;
  delete(id: string): Promise<boolean>;
  /**
   * List stored documents (id + fields as meta).
   *
   * @param limit - Max documents (default 100)
   */
  list(
    limit?: number,
  ): Promise<ReadonlyArray<{ id: string; score: number; meta?: Record<string, unknown> }>>;
}

/** Index handle on `fx.store` — discriminated by `driverId`. */
export type IndexStoreFxHandle = VectorIndexStoreFxHandle | TextIndexStoreFxHandle;

/** The two Console logins of {@link StoreRuntime.consoleClient}. */
export type ConsoleClientMode = "viewer" | "editor";

/** Store runtime. */
export interface StoreRuntime {
  /** Shared multi-tier cache. */
  readonly cache: StoreCache;
  /** Configured KV driver id — `fx.store(kv).driverId` before first I/O. */
  readonly kvDriverId?: KvStoreFxHandle["driverId"];
  /** Configured index driver id — `fx.store(index).driverId` before first I/O. */
  readonly indexDriverId?: IndexStoreFxHandle["driverId"];
  /**
   * Open a handle for a store declaration under the given invoke context.
   *
   * @param decl - Store declaration from `store.sql` / `kv` / …
   * @param ctx - Effects + reveal policy
   */
  open(decl: StoreDecl, ctx: StoreInvokeContext): Promise<StoreHandle>;
  /**
   * Open by resource ref string.
   *
   * @param ref - `facet:name`
   * @param ctx - Invoke context
   */
  openRef(ref: ResourceRef, ctx: StoreInvokeContext): Promise<StoreHandle>;
  /**
   * Driver KV namespace for Console engine telemetry. Not the `fx.store`
   * handle — `send` stays off the public surface.
   *
   * @param ref - `kv:name`
   */
  kvNamespace(ref: ResourceRef): Promise<KvNamespace>;
  /**
   * Shared primary SQL connection (`sharedSqlConn`).
   *
   * Host auth persist (`oke_api_keys`) and durable KV borrow this same
   * connection — never a second open against `store.sql()` / `DATABASE_URL`.
   */
  primarySql(): Promise<SqlConnection | undefined>;
  /**
   * Register a declaration (usually done at module load).
   *
   * @param decl - Declaration to register
   */
  register(decl: StoreDecl): void;
  /** Registered declarations. */
  readonly declarations: ReadonlyMap<string, StoreDecl>;
  /**
   * After a write flow: invalidate tier-1 keys for written resources.
   *
   * @param effects - Write flow effects
   */
  onWriteEffects(effects: Effects): ReturnType<StoreCache["invalidateFromEffects"]>;
  /**
   * Seed / remember tier-1 entries for a read flow.
   *
   * @param effects - Read effects
   * @param value - Cached payload
   * @param dimsByResource - Optional key dimensions
   * @param ttlMs - Optional TTL; omit / `null` for invalidate-only
   */
  putTier1(
    effects: Effects,
    value: unknown,
    dimsByResource?: Readonly<Record<string, readonly string[]>>,
    ttlMs?: number | null,
  ): string[];
  /**
   * Open the OKModel client of every OKModel-schema `store.sql`. Concurrent
   * calls share one start. A database that is behind rejects with OKM1520.
   */
  startModels(): Promise<void>;
  /** Close the OKModel clients, waiting out a start in flight. */
  stopModels(): Promise<void>;
  /**
   * Open OKModel client of a store, once {@link startModels} resolved. It carries
   * no Principal: scope it (`scopeModelClient`) before reading a tenant table.
   *
   * @param name - `store.sql` declaration name
   */
  model(name: string): StoreModelClient | undefined;
  /**
   * The client of a store for the engine's own work, signed as `system:<handler>`.
   *
   * @param name - `store.sql` declaration name
   * @param handler - Which part of the engine asks
   */
  systemModel(name: string, handler: string): StoreModelClient | undefined;
  /** Name of the store that carries the engine tables, or `undefined`. */
  engineStore(): string | undefined;
  /**
   * The client `fx.store(decl)` hands a flow for an OKModel-schema store: signed
   * as `principal`, inside its tenant, and behind `guard`. Derive it once per flow run: it
   * builds every table's API twice (about 4 µs a table, each time).
   *
   * @param decl - `store.sql` declaration
   * @param principal - Who the flow runs as; `tenant` is where it works
   * @param guard - Asked before each call; refuses by throwing
   * @returns `undefined` when `decl` is not an OKModel-schema store
   * @throws when the store's client has not started
   */
  modelClient(
    decl: SqlStoreDecl,
    principal: Principal,
    guard: ModelCallGuard,
    unscoped?: string,
  ): StoreModelClient | undefined;
  /**
   * How a flow's `tx` asks OKModel to settle a lost COMMIT on this runtime's
   * adapter, or `undefined` when it passes nothing (PGlite). Available once
   * {@link startModels} resolved. The engine-state transactions do not use it.
   */
  lostCommit(): LostCommitPolicy | undefined;
  /**
   * The OKModel client of the one `store.sql` whose schema carries the engine
   * tables (`okeTables`), started and connected. The engine-state stores
   * take their client from it. `undefined` when no store carries them, so each
   * keeps its own implementation. Concurrent calls share one start.
   *
   * @throws EngineStateSelectionError when more than one store carries them
   */
  engineModel(): Promise<StoreModelClient | undefined>;
  /**
   * A Console client of a store, logged in as `url` instead of the store's own login:
   * `"viewer"` reads only, `"editor"` sets the store login's role in each transaction.
   * No flow gets either. One per store, URL and mode, closed by {@link close}.
   *
   * @param name - `store.sql` declaration name
   * @param url - `VIEWER_DATABASE_URL` or `CONSOLE_DATABASE_URL`
   * @param mode - Which Console login
   * @throws when `name` is not an OKModel-schema store on postgres
   */
  consoleClient(name: string, url: string, mode: ConsoleClientMode): Promise<StoreModelClient>;
  /**
   * The postgres URL the client of an OKModel store logs in with, or `undefined`
   * (PGlite, or no such store). Decides how the Console reads the store.
   *
   * @param name - `store.sql` declaration name
   */
  modelUrl(name: string): string | undefined;
  /** Close all open connections. */
  close(): Promise<void>;
  /**
   * Capability-gated files handle for `fx.store` (CRUD + image pipeline).
   *
   * Lives on the runtime so the kernel edge profile does not pull Bun.Image.
   *
   * @param decl - Files store declaration
   * @param ctx - Effects + reveal policy for {@link open}
   * @param bridge - fx gate + dry-run hooks
   */
  openFilesFx(
    decl: FilesStoreDecl,
    ctx: StoreInvokeContext,
    bridge: GatedFilesFxBridge,
  ): FilesStoreFxHandle;
}

/**
 * Create a store runtime bound to protocol drivers.
 *
 * @param options - Drivers and per-store bindings
 */
export function createStoreRuntime(options: CreateStoreRuntimeOptions): StoreRuntime {
  const now = options.now ?? (() => Date.now());
  const cache = createStoreCache({
    now,
    ...(options.cacheMaxEntries !== undefined ? { maxEntries: options.cacheMaxEntries } : {}),
    ...(options.cacheDefaultTtlMs !== undefined ? { defaultTtlMs: options.cacheDefaultTtlMs } : {}),
  });
  // Cross-instance invalidation: the `watch()` wakes of the OKModel stores' tables.
  let cacheWatches: Array<{ stop(): Promise<void> }> = [];
  let cacheWatchStart: Promise<void> | undefined;
  /** Subscribe once, after the OKModel clients are open. Loaded on first use. */
  function startCacheWatches(): Promise<void> {
    cacheWatchStart ??= (async () => {
      const { watchCachedTables } = await import("./cache-watch.ts");
      const ready: Promise<void>[] = [];
      for (const decl of modelDecls()) {
        const client = runtime.systemModel(decl.name, "oke.cache-watch");
        if (client === undefined) continue;
        const watches = watchCachedTables({
          store: decl.name,
          schema: decl.schema,
          client,
          acceptRemote: (resources) => cache.acceptRemote(resources),
        });
        cacheWatches.push(watches);
        ready.push(watches.ready);
      }
      await Promise.all(ready);
    })();
    return cacheWatchStart;
  }
  async function stopCacheWatches(): Promise<void> {
    const started = cacheWatchStart;
    cacheWatchStart = undefined;
    if (started) await started.catch(() => undefined);
    const stopping = cacheWatches;
    cacheWatches = [];
    await Promise.all(stopping.map((watch) => watch.stop()));
  }
  // The retention of `audit()`: one loop per store whose schema declares the prune function.
  let auditPrunes: Promise<Array<{ stop(): Promise<void> }>> | undefined;
  /** Start the loops once, after the OKModel clients are open. Loaded on first use. */
  async function startAuditPrunes(): Promise<void> {
    const stores = modelDecls().filter((decl) => prunesAudit(decl.schema));
    if (stores.length === 0) return;
    auditPrunes ??= import("./audit-prune.ts").then(({ auditPruneBatch, startAuditPrune }) =>
      stores.flatMap((decl) => {
        const client = runtime.systemModel(decl.name, "oke.audit");
        return client === undefined ? [] : [startAuditPrune(auditPruneBatch(client))];
      }),
    );
    await auditPrunes;
  }
  async function stopAuditPrunes(): Promise<void> {
    const started = auditPrunes;
    auditPrunes = undefined;
    const stopping = await started?.catch(() => []);
    await Promise.all((stopping ?? []).map((prune) => prune.stop()));
  }
  const declarations = new Map<string, StoreDecl>();
  // Loaded on first use: a runtime without `appRole` never imports the check.
  let appLoginGuard: Promise<(url: string | undefined) => Promise<void>> | undefined;
  const verifyAppLogin = async (url: string | undefined): Promise<void> => {
    const appRole = options.appRole;
    if (appRole === undefined) return;
    appLoginGuard ??= import("./app-role.ts").then((m) => m.createAppLoginGuard(appRole.probe));
    await (
      await appLoginGuard
    )(url);
  };
  const sqlConns = new Map<string, SqlConnection>();
  const kvNs = new Map<string, KvNamespace>();
  const fileBuckets = new Map<string, FilesBucket>();
  const indexes = new Map<string, IndexStore>();
  let models: ModelLifecycle | undefined;
  const otherLogins = new Map<string, ModelLifecycle>();
  let okModel: typeof import("./okmodel.ts") | undefined;
  let guardedFeature: ((guard: ModelCallGuard) => unknown) | undefined;
  let lostCommitPolicy: LostCommitPolicy | undefined;
  const engineClients = new WeakMap<object, StoreModelClient>();
  const clientIds = new WeakMap<object, number>();
  let nextClientId = 0;

  /** Injected test clients with the same URL still get distinct cache entries. */
  function clientTag(client: unknown): string {
    if ((typeof client !== "object" && typeof client !== "function") || client === null) return "";
    let id = clientIds.get(client as object);
    if (id === undefined) {
      id = ++nextClientId;
      clientIds.set(client as object, id);
    }
    return `#c${id}`;
  }

  function classificationsFor(decl: SqlStoreDecl): ClassificationMap {
    const nested: Record<
      string,
      Record<string, import("../../manifest/types.ts").ColumnClassification>
    > = { ...(decl.classify ?? {}) };
    if (decl.schema && !isOkModelSchema(decl.schema)) {
      for (const value of Object.values(decl.schema)) {
        if (value && typeof value === "object" && "columns" in value) {
          const table = value as TableHandle;
          nested[table.name] = {
            ...(nested[table.name] ?? {}),
            ...classificationsFromTable(table),
          };
        }
      }
    }
    return buildClassificationMap(nested);
  }

  /** `store.sql` declarations whose schema is an OKModel schema. */
  function modelDecls(): Array<SqlStoreDecl & { readonly schema: OkModelSchemaLike }> {
    return [...declarations.values()].filter(
      (decl): decl is SqlStoreDecl & { readonly schema: OkModelSchemaLike } =>
        decl.facet === "sql" && isOkModelSchema(decl.schema),
    );
  }

  /** The OKModel-schema stores and the URL each connects to. */
  function modelTargets(): ModelTarget[] {
    const targets: ModelTarget[] = [];
    const decls = modelDecls();
    const engine = selectEngineStore(decls);
    const adapter =
      options.modelAdapter ?? (options.drivers.sql?.id === "pglite" ? "pglite" : "bun");
    for (const decl of decls) {
      const primary = options.sql?.[decl.name]?.primary;
      const url = primary?.url ?? options.sqlUrl;
      // A lent client (`modelConnect`, the test harness) needs no URL and no
      // postgres-shaped driver: the in-process `memory` driver keeps the
      // non-OKModel stores, and the client comes from the lender.
      if (url === undefined || (options.drivers.sql?.id === "memory" && !options.modelConnect)) {
        throw new Error(
          `oke store: sql store "${decl.name}" declares an OKModel schema and needs a postgres or pglite database (drivers.store.sql)`,
        );
      }
      // Row-level security that any SQL on the app login can talk past is not a
      // boundary: on a real server the context has to be signed (OKE1122).
      const signed = hasOkeSession(decl.schema);
      const wrongSession = decl.schema.session?.signed !== undefined && !signed;
      const unsigned =
        !signed &&
        decl.schema.tenancy?.strategy === "rls" &&
        adapter !== "pglite" &&
        /^postgres(ql)?:/.test(url);
      if (wrongSession || unsigned) {
        throwOke("STORE_CONTEXT_MISSING", { store: decl.name });
      }
      const poolMax = primary?.pool?.max;
      targets.push({
        name: decl.name,
        schema: decl.schema,
        url,
        ...(poolMax !== undefined ? { poolMax } : {}),
        ...(decl.name === engine ? { engine: true as const } : {}),
        prepared: resolveDbPrepared(options.modelPrepared, adapter, decl.name === engine),
      });
    }
    return targets;
  }

  /** Lifecycle for the OKModel clients; its module loads on first use. */
  async function modelLifecycle(): Promise<ModelLifecycle> {
    if (models) return models;
    const module = await import("./okmodel.ts");
    const { createModelLifecycle } = module;
    okModel = module;
    guardedFeature = (await import("okmodel/calls")).guarded as typeof guardedFeature;
    const adapter =
      options.modelAdapter ?? (options.drivers.sql?.id === "pglite" ? "pglite" : "bun");
    lostCommitPolicy = await module.loadLostCommitPolicy(adapter);
    if (models === undefined) {
      const lifecycle = createModelLifecycle(adapter, modelTargets, options.modelConnect);
      models = {
        ...lifecycle,
        async start() {
          for (const target of modelTargets()) await verifyAppLogin(target.url);
          return lifecycle.start();
        },
      };
    }
    return models;
  }

  async function openSql(decl: SqlStoreDecl, ctx: StoreInvokeContext): Promise<SqlStoreHandle> {
    const binding = options.sql?.[decl.name] ?? {
      name: decl.name,
      // PGlite / postgres-shaped drivers persist under `.oke/`; the in-process
      // `memory` SQL driver ignores `url`. Never use SQLite's `:memory:` here —
      // PGlite treats that string as a filesystem path and creates `./:memory:`.
      primary: { url: ".oke/pgdata" },
    };
    const target = resolveSqlTarget(binding, ctx.effects);
    const driver = options.drivers.sql;
    if (!driver) throw new Error("No sql driver configured");

    const conn = await sharedSqlConn(driver, target.role, target.options);
    return createSqlStoreHandle(`sql:${decl.name}`, {
      connection: conn,
      classifications: classificationsFor(decl),
      revealPii: ctx.revealPii,
      routedRole: target.role,
      domainDdl: options.domainDdl ?? "ensure",
      ...(ctx.rls ? { rls: ctx.rls } : {}),
    });
  }

  /**
   * One connection per driver+role+URL (+ injected client) — `store.sql` and a
   * SQL-backed `store.index` share the same already-open connection, never a
   * second one.
   */
  async function sharedSqlConn(
    driver: SqlDriver,
    role: SqlRole,
    connectOptions: SqlConnectOptions,
  ): Promise<SqlConnection> {
    const cacheKey = `${driver.id}:${role}:${connectOptions.url ?? ""}${clientTag(connectOptions.client)}`;
    let conn = sqlConns.get(cacheKey);
    if (!conn) {
      if (driver.id === "postgres") await verifyAppLogin(connectOptions.url);
      conn = await driver.connect({ ...connectOptions, role });
      sqlConns.set(cacheKey, conn);
    }
    return conn;
  }

  /** SQL-backed index drivers borrow the sql facet's connection. */
  async function sqlConnForIndex(
    driver: VectorIndexDriver & { id: "pgvector" },
    url: string | undefined,
  ): Promise<SqlConnection> {
    const sqlDriver = options.drivers.sql;
    if (!sqlDriver) {
      throw new Error(
        `oke store: index driver "${driver.id}" needs a configured sql driver to share its connection`,
      );
    }
    if (sqlDriver.id !== "postgres" && sqlDriver.id !== "pglite") {
      throw new Error(
        `oke store: index driver "pgvector" cannot share sql driver "${sqlDriver.id}" — ` +
          `pgvector needs store.sql on "postgres" or "pglite"`,
      );
    }
    return sharedSqlConn(sqlDriver, "primary", { url });
  }

  /**
   * Durable KV — `oke_kv` through the engine's OKModel client.
   *
   * The in-process `memory` SQL driver keeps nothing across restarts, so there a
   * durable namespace is a process-local map (boot warns outside `test`).
   *
   * @param name - Namespace
   * @throws OkeError `STORE_ENGINE_TABLES_MISSING` (OKE1115) when no OKModel store
   *   carries the engine tables
   */
  async function openDurableKv(name: string): Promise<KvNamespace> {
    const engine = await runtime.engineModel();
    if (engine) {
      const { createEngineState } = await import("../../engine-state/index.ts");
      const adapter =
        options.modelAdapter ?? (options.drivers.sql?.id === "pglite" ? "pglite" : "bun");
      return createEngineState(engine).kv(name, now, adapter === "pglite" ? "pglite" : "postgres");
    }
    if (!options.kvOnSql && options.drivers.sql?.id === "memory") {
      const { memoryKvDriver } = await import("../../drivers/memory.ts");
      return memoryKvDriver.open({ name, nowMs: now });
    }
    throwOke("STORE_ENGINE_TABLES_MISSING", {
      what: options.kvOnSql ? 'drivers.store.kv "postgres"' : `durable store.kv "${name}"`,
      tables: engineRef("oke_kv"),
    });
  }

  async function openKv(decl: KvStoreDecl): Promise<KvStoreFxHandle> {
    let ns = kvNs.get(decl.name);
    if (!ns) {
      if (decl.durable === true || options.kvOnSql) {
        ns = await openDurableKv(decl.name);
      } else {
        const driver = options.drivers.kv;
        if (!driver) throw new Error("No kv driver configured");
        const binding = options.kv?.[decl.name] ?? {};
        ns = await driver.open({
          name: decl.name,
          url: binding.url,
          client: binding.client as never,
        });
      }
      kvNs.set(decl.name, ns);
    }
    const driverId = ns.driverId;
    const handle = ns;
    return {
      ref: `kv:${decl.name}`,
      driverId,
      get: (key) => withStoreErrorMap(() => handle.get(key)),
      set: (key, value, ttl) => withStoreErrorMap(() => handle.set(key, value, ttl)),
      delete: (key) => withStoreErrorMap(() => handle.delete(key)),
      list: (prefix) => withStoreErrorMap(() => handle.list(prefix)),
      ttlMs: (key) => withStoreErrorMap(() => handle.ttlMs(key)),
    };
  }

  async function openFiles(decl: FilesStoreDecl): Promise<FilesStoreFxHandle> {
    const driver = options.drivers.files;
    if (!driver) throw new Error("No files driver configured");
    let bucket = fileBuckets.get(decl.name);
    if (!bucket) {
      const binding = options.files?.[decl.name] ?? {};
      bucket = await driver.open({
        name: decl.name,
        root: binding.root,
        client: binding.client as never,
      });
      fileBuckets.set(decl.name, bucket);
    }
    const handle = bucket;
    const access = {
      get: (key: string) => withStoreErrorMap(() => handle.get(key)),
      put: (key: string, data: Uint8Array | string) =>
        withStoreErrorMap(() => handle.put(key, data)),
    };
    return {
      ref: `files:${decl.name}`,
      driverId: handle.driverId,
      put: (key, data) => withStoreErrorMap(() => handle.put(key, data)),
      get: (key) => withStoreErrorMap(() => handle.get(key)),
      delete: (key) => withStoreErrorMap(() => handle.delete(key)),
      list: (prefix) => withStoreErrorMap(() => handle.list(prefix)),
      image: (source, imageOpts) => createFilesImagePipeline(access, source, imageOpts),
      putImage: (key, data, putOpts) =>
        withStoreErrorMap(() => putImageToBucket(access, key, data, putOpts)),
    };
  }

  async function openIndex(decl: IndexStoreDecl): Promise<IndexStoreFxHandle> {
    const driver = options.drivers.index;
    if (!driver) throw new Error("No index driver configured");
    let idx = indexes.get(decl.name);
    if (!idx) {
      const binding = options.index?.[decl.name] ?? {};
      idx = await driver.open({
        name: decl.name,
        dims: binding.dims ?? decl.dims ?? 3,
        url: binding.url,
        apiKey: binding.apiKey,
        sql: indexDriverNeedsSql(driver)
          ? (binding.sql ?? (await sqlConnForIndex(driver, binding.url)))
          : undefined,
      });
      indexes.set(decl.name, idx);
    }
    if (idx.driverId === "meilisearch") {
      const text = idx;
      return {
        ref: `index:${decl.name}`,
        driverId: text.driverId,
        upsert: (id, document) => text.upsert(id, document),
        search: (q, opts) => text.search(q, opts),
        delete: (id) => text.delete(id),
        list: (limit) => text.list(limit),
      };
    }
    const vector = idx as VectorIndexStore;
    return {
      ref: `index:${decl.name}`,
      driverId: vector.driverId,
      upsert: (id, vec, meta) => vector.upsert(id, vec, meta),
      search: (vec, topK) => vector.search(vec, topK),
      delete: (id) => vector.delete(id),
      list: (limit) => vector.list(limit),
    };
  }

  /** The adapter the OKModel clients open through. */
  const modelAdapterId = (): DbDriverId =>
    options.modelAdapter ?? (options.drivers.sql?.id === "pglite" ? "pglite" : "bun");

  /** The postgres URL of an OKModel store's own login. */
  function modelUrl(name: string): string | undefined {
    const url = options.sql?.[name]?.primary.url ?? options.sqlUrl;
    return modelAdapterId() !== "pglite" && url !== undefined && /^postgres(ql)?:/i.test(url)
      ? url
      : undefined;
  }

  async function consoleClient(
    name: string,
    url: string,
    mode: ConsoleClientMode,
  ): Promise<StoreModelClient> {
    const key = `${mode}\n${name}\n${url}`;
    let lifecycle = otherLogins.get(key);
    if (lifecycle === undefined) {
      const decl = modelDecls().find((d) => d.name === name);
      const storeUrl = modelUrl(name);
      if (decl === undefined || storeUrl === undefined) {
        throw new Error(`store.sql "${name}" is not an OKModel schema on postgres`);
      }
      const { consoleLogin } = await import("./console-login.ts");
      const login = await consoleLogin(decl.schema, mode === "viewer" ? url : storeUrl, mode);
      const { createModelLifecycle } = await import("./okmodel.ts");
      lifecycle =
        otherLogins.get(key) ??
        createModelLifecycle(
          modelAdapterId(),
          () => [{ name, schema: decl.schema, url, poolMax: 2, console: login }],
          options.modelConnect,
        );
      otherLogins.set(key, lifecycle);
    }
    await lifecycle.start();
    const client = lifecycle.client(name);
    if (client === undefined) throw new Error(`store.sql "${name}": OKModel client did not open`);
    return client;
  }

  const runtime: StoreRuntime = {
    consoleClient,
    modelUrl,
    cache,
    kvDriverId: options.kvOnSql ? "postgres" : options.drivers.kv?.id,
    indexDriverId: options.drivers.index?.id,
    declarations,
    register(decl) {
      declarations.set(`${decl.facet}:${decl.name}`, decl);
    },
    async open(decl, ctx) {
      switch (decl.facet) {
        case "sql":
          return openSql(decl, ctx);
        case "kv":
          return openKv(decl);
        case "files":
          return openFiles(decl);
        case "index":
          return openIndex(decl);
        default: {
          const _exhaustive: never = decl;
          return _exhaustive;
        }
      }
    },
    async openRef(ref, ctx) {
      const decl = declarations.get(ref);
      if (!decl) throw new Error(`Unknown store ref: ${ref}`);
      return this.open(decl, ctx);
    },
    async kvNamespace(ref) {
      const decl = declarations.get(ref);
      if (!decl || decl.facet !== "kv") {
        throw new Error(`Unknown kv ref: ${ref}`);
      }
      await openKv(decl);
      const ns = kvNs.get(decl.name);
      if (!ns) throw new Error(`Unknown kv ref: ${ref}`);
      return ns;
    },
    async primarySql() {
      const sqlDriver = options.drivers.sql;
      if (!sqlDriver) return undefined;
      const firstSql = Object.values(options.sql ?? [])[0];
      const url = options.sqlUrl ?? firstSql?.primary.url;
      return sharedSqlConn(sqlDriver, "primary", { url });
    },
    onWriteEffects(effects) {
      return cache.invalidateFromEffects(effects);
    },
    putTier1(effects, value, dimsByResource, ttlMs) {
      const keys = tier1KeysForReads(effects, dimsByResource);
      const resources = (effects.reads ?? []).filter((r): r is ResourceRef => r !== "runs");
      const ttl = ttlMs !== undefined && ttlMs !== null && ttlMs > 0 ? ttlMs : cache.defaultTtlMs;
      const expiresAt = now() + ttl;
      for (const key of keys) {
        cache.set({
          tier: 1,
          key,
          value,
          resources,
          expiresAt,
        });
      }
      return keys;
    },
    async startModels() {
      const decls = modelDecls();
      if (decls.length === 0) return;
      selectEngineStore(decls);
      await (await modelLifecycle()).start();
      await startCacheWatches();
      await startAuditPrunes();
    },
    async stopModels() {
      await stopCacheWatches();
      await stopAuditPrunes();
      await models?.stop();
      await Promise.all([...otherLogins.values()].map((lifecycle) => lifecycle.stop()));
      otherLogins.clear();
    },
    model(name) {
      return models?.client(name);
    },
    systemModel(name, handler) {
      const root = models?.client(name);
      const decl = modelDecls().find((d) => d.name === name);
      if (root === undefined || decl === undefined || okModel === undefined) return undefined;
      return okModel.scopeModelClient(root, decl.schema, okModel.enginePrincipal(handler));
    },
    engineStore() {
      return selectEngineStore(modelDecls());
    },
    modelClient(decl, principal, guard, unscoped) {
      if (!isOkModelSchema(decl.schema)) return undefined;
      const root = models?.client(decl.name);
      if (root === undefined || okModel === undefined || guardedFeature === undefined) {
        throw new Error(
          `fx.store("${decl.ref}"): the OKModel client has not started — boot the app (startModels) before opening it`,
        );
      }
      return okModel.deriveFlowClient(
        root,
        decl.schema,
        principal,
        guardedFeature,
        guard,
        unscoped,
      );
    },
    lostCommit() {
      return lostCommitPolicy;
    },
    async engineModel() {
      const name = selectEngineStore(modelDecls());
      if (name === undefined) return undefined;
      await (await modelLifecycle()).start();
      // One per start: the engine-state stores key their handles on the client.
      const root = models?.client(name);
      if (root === undefined) return undefined;
      let engine = engineClients.get(root);
      if (engine === undefined) {
        engine = runtime.systemModel(name, "oke.engine")!;
        engineClients.set(root, engine);
      }
      return engine;
    },
    async close() {
      await stopCacheWatches();
      await stopAuditPrunes();
      await models?.stop();
      await Promise.all([...otherLogins.values()].map((lifecycle) => lifecycle.stop()));
      otherLogins.clear();
      for (const c of sqlConns.values()) await c.close();
      for (const n of kvNs.values()) await n.close();
      for (const b of fileBuckets.values()) await b.close();
      for (const i of indexes.values()) await i.close();
      sqlConns.clear();
      kvNs.clear();
      fileBuckets.clear();
      indexes.clear();
    },
    openFilesFx(decl, ctx, bridge) {
      const cache: { handle?: FilesStoreFxHandle } = {};
      return createGatedFilesStoreHandle(
        decl,
        async () => {
          if (!cache.handle) {
            cache.handle = (await runtime.open(decl, ctx)) as FilesStoreFxHandle;
          }
          return cache.handle;
        },
        bridge,
      );
    },
  };

  return runtime;
}

/**
 * Helper: cache a tier-2 flow result.
 *
 * @param cache - Store cache
 * @param key - Explicit key
 * @param ttl - TTL string
 * @param value - Value
 * @param now - Clock
 */
export function putTier2(
  cache: StoreCache,
  key: string,
  ttl: string,
  value: unknown,
  now: () => number = () => Date.now(),
): void {
  const ms = parseTtlMs(ttl);
  cache.set({
    tier: 2,
    key,
    value,
    resources: [],
    expiresAt: ms > 0 ? now() + ms : null,
  });
}

export { computedCacheKey };
export type { SqlRow, MaskRowsOptions };
