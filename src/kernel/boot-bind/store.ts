/**
 * Lazy store binder — loaded only when Store is declared.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  assertSqlDriverPins,
  driverRefId,
  resolveDriverId,
  resolveDriverRef,
  type ConfigEnv,
  type DriverRef,
} from "../../config/index.ts";
import { STORE_FILES_DEFAULTS, STORE_SQL_DEFAULTS } from "../../config/driver-defaults.ts";
import { fsDriver } from "../../drivers/fs.ts";
import { meilisearchDriver } from "../../drivers/meilisearch.ts";
import { memoryFilesDriver, memoryIndexDriver, memoryKvDriver } from "../../drivers/memory.ts";
import {
  PGLITE_DEFAULT_DATADIR,
  pgliteDriver,
  resolvePgliteDataDir,
} from "../../drivers/pglite.ts";
import { postgresDriver } from "../../drivers/postgres.ts";
import { redisDriver } from "../../drivers/redis.ts";
import { s3Driver } from "../../drivers/s3.ts";
import type { FilesDriver, IndexDriver, KvDriver, SqlDriver } from "../../drivers/types.ts";
import { createStoreRuntime, type StoreRuntime } from "../../elements/store.ts";
import type { CreateStoreRuntimeOptions, SqlRuntimeBinding } from "../../elements/store/runtime.ts";
import type { StoreDecl } from "../../elements/store/declare.ts";
import { emitBootWarn } from "../../runtime/boot-warn.ts";
import { throwOke } from "../errors.ts";
import type { BootOptions } from "../boot.ts"; // type-only — no cycle at runtime
import { resolveKvDriverId, type KvDriverId } from "./kv-driver.ts";
import { engineRef } from "../../drivers/engine-schema.ts";

export { resolveKvDriverId };

/**
 * Construct a Store runtime and register facet declarations.
 *
 * With compose infra (`OKE_DOCKER=1` / `oke dev`), SQL/KV URLs come from
 * `.env.local`. `env: "test"` uses PGLite (`memory://` by default), and no raw SQL
 * driver at all when the app declares no `store.sql` or the client is lent.
 *
 * @param options - Boot options
 * @param env - Active environment
 * @param now - Clock
 * @param docker - Prefer compose URLs when opening postgres/redis
 */
let filesFsWarned = false;
let kvCacheShapedWarned = false;

/** Test helper — reset the one-shot `fs` multi-instance warn. */
export function resetFilesFsWarnForTests(): void {
  filesFsWarned = false;
}

/** Test helper — reset the cache-shaped KV boot warn. */
export function resetKvDurableWarnsForTests(): void {
  kvCacheShapedWarned = false;
}

/**
 * Warn once when `drivers.store.files` is `fs` — per-process (or per-pod)
 * filesystem visibility under horizontal scale.
 */
function warnFilesFsMultiInstance(): void {
  if (filesFsWarned) return;
  filesFsWarned = true;
  emitBootWarn(
    'oke boot: drivers.store.files "fs" is single-host — each instance sees its own ' +
      "filesystem (temp root when unbound). For horizontal scale use drivers.store.files s3 " +
      "(or an explicitly shared volume root, still single-host semantics).",
  );
}

/**
 * Warn once: default KV namespaces are cache-shaped (no AOF) unless
 * `{ durable: true }` persists them in SQL (`oke_kv`).
 */
function warnKvCacheShaped(names: readonly string[]): void {
  if (kvCacheShapedWarned) return;
  kvCacheShapedWarned = true;
  const listed = names
    .slice(0, 4)
    .map((n) => `"${n}"`)
    .join(", ");
  const extra = names.length > 4 ? ` (and ${String(names.length - 4)} more)` : "";
  emitBootWarn(
    `oke boot: store.kv ${listed}${extra} is cache-shaped — a Redis recreate drops keys ` +
      "(no AOF). Declare `{ durable: true }` on a separate namespace to persist in " +
      "your SQL database (`oke.oke_kv`).",
  );
}

export function bindStore(
  options: BootOptions,
  env: ConfigEnv,
  now: () => number,
  docker = false,
  lend?: Pick<CreateStoreRuntimeOptions, "modelConnect" | "appRole">,
): StoreRuntime {
  assertSqlDriverPins(options.config?.drivers?.store?.sql);
  // A lent client brings its own database, and a test app with no `store.sql` has none:
  // a raw SQL driver would open a second, empty one beside it.
  const rawSql =
    lend?.modelConnect === undefined &&
    (env !== "test" || (options.stores ?? []).some((decl) => decl.facet === "sql"));
  const sqlId = resolveSqlDriverId(options, env, docker);
  const kvId = resolveKvDriverId(options, env, docker);
  const filesId = resolveFilesDriverId(options, env, docker);
  const indexId = resolveIndexDriverId(options, env, docker);
  if (filesId === "fs") warnFilesFsMultiInstance();
  const kvDecls = (options.stores ?? []).filter(isKvDecl);
  const durableKvDecls = kvDecls.filter((d) => d.durable === true);
  const cacheKvDecls = kvDecls.filter((d) => d.durable !== true);
  if (rawSql && durableKvDecls.length > 0 && sqlId === "postgres") {
    const url = process.env.DATABASE_URL ?? process.env.OKE_STORE_SQL_URL;
    if (!url) {
      throw new Error(
        docker
          ? "oke boot: durable store.kv needs DATABASE_URL (did `oke dev` write .env.local?)"
          : "oke boot: durable store.kv needs DATABASE_URL",
      );
    }
  }
  const sqlUrl = rawSql ? sqlUrlFor(sqlId, docker, env) : "memory://";
  const kvUrl = kvUrlFor(kvId, docker);
  const filesRoot = filesRootFor(filesId);
  if (kvId === "redis" && env !== "test" && cacheKvDecls.length > 0) {
    warnKvCacheShaped(cacheKvDecls.map((d) => d.name));
  }

  const sqlRef = resolveSqlDriverRef(options, env, docker);
  const sqlBindings: Record<string, SqlRuntimeBinding> = {};
  const kvBindings: Record<string, { url?: string }> = {};
  const filesBindings: Record<string, { root?: string }> = {};
  const indexBindings: Record<string, { url?: string; apiKey?: string }> = {};

  for (const decl of options.stores ?? []) {
    if (isSqlDecl(decl)) {
      sqlBindings[decl.name] = sqlBindingForDecl(decl.name, sqlUrl, sqlRef);
    } else if (isKvDecl(decl)) {
      if (decl.durable === true) {
        kvBindings[decl.name] = {};
      } else {
        kvBindings[decl.name] = kvUrl !== undefined ? { url: kvUrl } : {};
      }
    } else if (isFilesDecl(decl)) {
      filesBindings[decl.name] = filesRoot !== undefined ? { root: filesRoot } : {};
    } else if (isIndexDecl(decl)) {
      // Meilisearch is a standalone HTTP service: its own URL + key, never sqlUrl.
      indexBindings[decl.name] =
        indexId === "meilisearch" ? { url: indexUrlFor(docker), apiKey: indexApiKeyFor() } : {};
    }
  }

  const store: StoreRuntime = createStoreRuntime({
    drivers: {
      ...(rawSql ? { sql: sqlDriverFor(sqlId) } : {}),
      ...(kvId === "postgres" ? {} : { kv: kvDriverFor(kvId) }),
      files: filesDriverFor(filesId),
      index: indexDriverFor(indexId),
    },
    sql: sqlBindings,
    ...(kvId === "postgres" ? { kvOnSql: true } : {}),
    kv: kvBindings,
    files: filesBindings,
    index: indexBindings,
    now,
    ...(options.cache?.maxEntries !== undefined
      ? { cacheMaxEntries: options.cache.maxEntries }
      : {}),
    ...(options.cache?.defaultTtlMs !== undefined
      ? { cacheDefaultTtlMs: options.cache.defaultTtlMs }
      : {}),
    sqlUrl,
    ...(lend?.modelConnect !== undefined ? { modelConnect: lend.modelConnect } : {}),
    // A real postgres in `dev` / `prod`: `DATABASE_URL` must be the app login (OKE1114).
    ...(sqlId === "postgres" && env !== "test" && lend?.modelConnect === undefined
      ? { appRole: lend?.appRole ?? {} }
      : {}),
    modelAdapter: options.config?.db?.driver ?? (sqlId === "pglite" ? "pglite" : "bun"),
    ...(options.config?.db?.prepared !== undefined
      ? { modelPrepared: options.config.db.prepared }
      : {}),
  });
  for (const decl of options.stores ?? []) {
    store.register?.(decl);
  }
  return store;
}

/**
 * With `drivers.store.kv: "postgres"` every `store.kv` namespace lives in
 * `oke_kv`, so a missing engine table stops the start instead of the first use.
 *
 * @param options - Boot options
 * @param env - Active env
 * @param docker - Docker mode
 * @param store - The bound store runtime
 * @throws OkeError `STORE_ENGINE_TABLES_MISSING` (OKE1115)
 */
export async function assertKvTables(
  options: BootOptions,
  env: ConfigEnv,
  docker: boolean,
  store: StoreRuntime | undefined,
): Promise<void> {
  if (resolveKvDriverId(options, env, docker) !== "postgres") return;
  if (!(options.stores ?? []).some(isKvDecl)) return;
  if (await store?.engineModel()) return;
  throwOke("STORE_ENGINE_TABLES_MISSING", {
    what: 'drivers.store.kv "postgres"',
    tables: engineRef("oke_kv"),
  });
}

/**
 * @param options - Boot options
 * @param env - Active env
 * @param docker - Docker mode
 */
export function resolveSqlDriverId(options: BootOptions, env: ConfigEnv, docker: boolean): string {
  const fromEnv = process.env.OKE_SQL_DRIVER?.trim();
  if (docker && fromEnv) return fromEnv;
  // Defaults cover every ConfigEnv key, so this is never undefined.
  return resolveDriverId(options.config?.drivers?.store?.sql, env, STORE_SQL_DEFAULTS)!;
}

/**
 * Rich SQL driver ref for the active env. A docker `OKE_SQL_DRIVER` override
 * that changes the protocol drops `pool` — it belongs to the configured driver,
 * not the override.
 *
 * @param options - Boot options
 * @param env - Active environment
 * @param docker - Docker mode
 */
function resolveSqlDriverRef(
  options: BootOptions,
  env: ConfigEnv,
  docker: boolean,
): DriverRef | undefined {
  const configured = resolveDriverRef(options.config?.drivers?.store?.sql, env, STORE_SQL_DEFAULTS);
  const fromEnv = process.env.OKE_SQL_DRIVER?.trim();
  if (docker && fromEnv && fromEnv !== driverRefId(configured)) return fromEnv;
  return configured;
}

/**
 * Database URL plus documented `pool.max`.
 *
 * `pool.min` is ignored — Bun.SQL has no minimum pool size. Unset `max`
 * leaves pool sizing to the postgres driver default of 8.
 *
 * @param name - Store declaration name
 * @param url - Connection URL
 * @param ref - Active driver pin (string or rich object)
 */
export function sqlBindingForDecl(
  name: string,
  url: string,
  ref: DriverRef | undefined,
): SqlRuntimeBinding {
  const max = driverPoolMax(ref);
  return { name, primary: { url, ...(max !== undefined ? { pool: { max } } : {}) } };
}

/**
 * Positive finite `pool.max` from a rich driver ref.
 *
 * @param ref - Driver pin
 */
function driverPoolMax(ref: DriverRef | undefined): number | undefined {
  if (ref === undefined || typeof ref === "string") return undefined;
  const max = ref.pool?.max;
  if (typeof max !== "number" || !Number.isFinite(max) || max < 1) return undefined;
  return Math.floor(max);
}

/**
 * @param options - Boot options
 * @param env - Active env
 * @param docker - Docker mode
 */
export function resolveFilesDriverId(
  options: BootOptions,
  env: ConfigEnv,
  docker: boolean,
): string {
  const fromEnv = process.env.OKE_FILES_DRIVER?.trim();
  if (docker && fromEnv) return fromEnv;
  // Defaults cover every ConfigEnv key, so this is never undefined.
  return resolveDriverId(options.config?.drivers?.store?.files, env, STORE_FILES_DEFAULTS)!;
}

/**
 * Index driver — same resolution chain as sql/kv/files. Defaults to `memory`.
 *
 * @param options - Boot options
 * @param env - Active env
 * @param docker - Docker mode
 */
export function resolveIndexDriverId(
  options: BootOptions,
  env: ConfigEnv,
  docker: boolean,
): string {
  const fromEnv = process.env.OKE_INDEX_DRIVER?.trim();
  if (docker && fromEnv) return fromEnv;
  const resolved = resolveDriverId(options.config?.drivers?.store?.index, env);
  if (resolved) return resolved;
  return "memory";
}

function sqlDriverFor(id: string): SqlDriver {
  switch (id) {
    case "postgres":
      return postgresDriver;
    case "pglite":
      return pgliteDriver;
    default:
      throw new Error(`oke boot: unknown sql driver "${id}"`);
  }
}

function kvDriverFor(id: "memory" | "redis"): KvDriver {
  return id === "redis" ? redisDriver : memoryKvDriver;
}

function filesDriverFor(id: string): FilesDriver {
  switch (id) {
    case "s3":
      return s3Driver;
    case "fs":
      return fsDriver;
    case "memory":
      return memoryFilesDriver;
    default:
      throw new Error(`oke boot: unknown files driver "${id}"`);
  }
}

/**
 * Single id → index driver switch — shared by `bindStore` and the Console's
 * Manifest runtime so resolution can never drift into two maintained copies.
 */
export function indexDriverFor(id: string): IndexDriver {
  switch (id) {
    case "memory":
      return memoryIndexDriver;
    case "meilisearch":
      return meilisearchDriver;
    default:
      throw new Error(`oke boot: unknown index driver "${id}"`);
  }
}

function sqlUrlFor(sqlId: string, docker: boolean, env: ConfigEnv): string {
  if (sqlId === "postgres") {
    const url = process.env.DATABASE_URL ?? process.env.OKE_STORE_SQL_URL ?? undefined;
    if (!url) {
      throw new Error(
        docker
          ? "oke boot: postgres driver needs DATABASE_URL (did `oke dev` write .env.local?)"
          : "oke boot: postgres driver needs DATABASE_URL",
      );
    }
    return url;
  }
  if (sqlId === "pglite") {
    const url =
      process.env.OKE_PGLITE_URL ?? (env === "test" ? "memory://" : PGLITE_DEFAULT_DATADIR);
    ensurePgliteParentDir(url);
    return url;
  }
  throw new Error(`oke boot: unknown sql driver "${sqlId}"`);
}

/**
 * PGlite creates its datadir but not the folders above it, so a project with no
 * `.oke/` yet could not start.
 */
function ensurePgliteParentDir(url: string): void {
  const dataDir = resolvePgliteDataDir(url);
  if (dataDir === "memory") return;
  // PGlite reads `file://<path>` as the path after the prefix.
  mkdirSync(dirname(dataDir.replace(/^file:\/\//, "")), { recursive: true });
}

function kvUrlFor(kvId: KvDriverId, docker: boolean): string | undefined {
  if (kvId !== "redis") return undefined;
  const url = process.env.REDIS_URL ?? process.env.OKE_STORE_KV_URL ?? undefined;
  if (!url) {
    throw new Error(
      docker
        ? "oke boot: redis driver needs REDIS_URL (did `oke dev` write .env.local?)"
        : "oke boot: redis driver needs REDIS_URL",
    );
  }
  return url;
}

function filesRootFor(filesId: string): string | undefined {
  if (filesId !== "s3") return undefined;
  return process.env.S3_BUCKET ?? process.env.OKE_STORE_FILES_DB ?? undefined;
}

/** Meilisearch base URL — standalone HTTP service, fail loud when missing. */
function indexUrlFor(docker: boolean): string {
  const url = process.env.OKE_STORE_INDEX_URL ?? undefined;
  if (!url) {
    throw new Error(
      docker
        ? "oke boot: meilisearch index needs OKE_STORE_INDEX_URL (did `oke dev` write .env.local?)"
        : "oke boot: meilisearch index needs OKE_STORE_INDEX_URL",
    );
  }
  return url;
}

/** Meilisearch API / master key. */
function indexApiKeyFor(): string | undefined {
  return process.env.OKE_STORE_INDEX_KEY ?? process.env.MEILI_MASTER_KEY ?? undefined;
}

function isSqlDecl(decl: StoreDecl): decl is Extract<StoreDecl, { facet: "sql" }> {
  return decl.facet === "sql";
}

function isKvDecl(decl: StoreDecl): decl is Extract<StoreDecl, { facet: "kv" }> {
  return decl.facet === "kv";
}

function isFilesDecl(decl: StoreDecl): decl is Extract<StoreDecl, { facet: "files" }> {
  return decl.facet === "files";
}

function isIndexDecl(decl: StoreDecl): decl is Extract<StoreDecl, { facet: "index" }> {
  return decl.facet === "index";
}
