/**
 * Console Store projection — Manifest + StoreRuntime over `fx` (console §9.5).
 *
 * The UI must not reimplement cache invalidation, PII masking, or effects graph.
 */

import { readSchemaFingerprint, schemaFingerprint } from "../../cli/schema.ts";
import { memoryFilesDriver, memoryIndexDriver, memoryKvDriver } from "../../drivers/memory.ts";
import {
  computedCacheKey,
  createStoreRuntime,
  files as declareFiles,
  fileKeyWarnings,
  index as declareIndex,
  coerceSafeFileObjectKey,
  inferFileContentType,
  isInvalidatedByWrite,
  kv as declareKv,
  projectFileKeys,
  type FilesStoreFxHandle,
  type IndexStoreFxHandle,
  type KvStoreFxHandle,
  type SqlStoreDecl,
  type StoreRuntime,
} from "../../elements/store.ts";
import { DryRunWriteIsolationError, withDryRun } from "../../kernel/dry-run.ts";
import { addPiiFieldName, PII_MASK } from "../../elements/store/classify.ts";
import { rankIndexHits } from "./index-search.ts";
import {
  browseModelTable,
  deleteModelRows,
  hasRowPolicies,
  modelTable,
  isSharedTarget,
  personalOf,
  personalTables,
  readModelSql,
  SQL_CONSOLE_ROWS,
  writeModelRow,
  writeModelSql,
  type ModelAccess,
  type ModelTable,
} from "./model-data.ts";
import { isOkModelSchema, type OkModelSchemaLike } from "../../elements/store/okmodel-schema.ts";
import { engineTableSchema, isEngineTable } from "../../elements/store/engine-model.ts";
import type { Manifest, ResourceRef, StoreFacet } from "../../manifest/types.ts";
import type { WideEvent } from "../../runs/types.ts";
import { consoleAuthStoreEnabled, projectConsoleAuthStore } from "./auth-store.ts";
import {
  fileObjectRecord,
  isFilesCatalogKey,
  readFilesCatalog,
  removeFilesCatalogRecords,
  upsertFilesCatalogRecord,
} from "./files-catalog.ts";
import { catalogConnection } from "./catalog-read.ts";
import {
  applyTableRowSecurity,
  listSqlCatalog,
  listTableRowSecurity,
  sqlCatalogKind,
  sqlCatalogStoreChildren,
} from "./sql-catalog.ts";
import type { ColumnClassification } from "../../manifest/types.ts";
import { classifySql, type SqlClass } from "../sql-statement.ts";
import { isPersonalTag } from "./personal.ts";
import { requireStoreWrite, StoreRefusal } from "./store-refusal.ts";
import { statementError } from "./statement-error.ts";
import type { ConsoleViewAs } from "./view-as.ts";

/** Whether multi-tenancy is declared on the Manifest (off by default). */
export function tenancyDeclared(manifest: Manifest | null): boolean {
  return manifest?.tenancy !== undefined;
}

/**
 * True when `gate.auth.tenant` was extracted (`tenancy.enabled`).
 *
 * @param manifest - Current Manifest
 */
export function tenancyEnabled(manifest: Manifest | null): boolean {
  return manifest?.tenancy?.enabled === true;
}

/** Cache projection for one resource. */
export interface ConsoleStoreCacheView {
  /** Tier-1 key produced by a read of this resource. */
  readonly producedByRead: string;
  /** Write resource refs that invalidate the key. */
  readonly invalidatedByWrites: readonly string[];
  /** Flow ids whose writes touch this resource. */
  readonly invalidatingFlowIds: readonly string[];
}

/** Migration drift — declared schema fingerprint vs applied on disk. */
export interface ConsoleMigrationDrift {
  readonly declared: string;
  readonly applied: string | null;
  readonly drifted: boolean;
}

/** What a direct edit will NOT fire (Manifest effects of writers). */
export interface ConsoleWillNotFire {
  readonly writerFlowIds: readonly string[];
  readonly signals: readonly string[];
  readonly channels: readonly string[];
}

/** One child resource under a store (table / namespace / bucket / index). */
export interface ConsoleStoreChild {
  readonly name: string;
  /** Effect ref used in Manifest (`sql:bookings`). */
  readonly effectRef: ResourceRef;
  /** SQL catalog folder when not a table. */
  readonly kind?: "table" | "index" | "function" | "trigger" | "extension" | "policy";
  /** PostgreSQL schema of a SQL table. */
  readonly schema?: string;
  /** True for one of the engine's own tables, which the Console only reads. */
  readonly engine?: boolean;
  readonly writers: readonly string[];
  readonly readers: readonly string[];
  readonly cache: ConsoleStoreCacheView;
  readonly willNotFire: ConsoleWillNotFire;
  readonly piiColumns: readonly string[];
  /** Column key → optional human description (SQL tables). */
  readonly columnDescriptions: Readonly<Record<string, string>>;
  /** Row-level security of a SQL table. Absent when the database has no such table. */
  readonly rls?: boolean;
  /** Policies on a SQL table. */
  readonly rlsPolicyCount?: number;
}

/** One row in `console.store.list`. */
export interface ConsoleStoreRow {
  readonly ref: ResourceRef;
  readonly facet: StoreFacet;
  readonly name: string;
  readonly description?: string;
  readonly children: readonly ConsoleStoreChild[];
  readonly replicaLagMs: number | null;
  readonly migrationDrift: ConsoleMigrationDrift | null;
  readonly contentAddressed: boolean;
  /** Files driver when the runtime could open the handle (`memory` / `fs` / `s3`). */
  readonly driverId?: "memory" | "fs" | "s3";
  /** Why the database's catalog could not be read: the tables then carry no RLS facts. */
  readonly catalogError?: string;
  readonly warnings: ReadonlyArray<{
    readonly code: string;
    readonly message: string;
    readonly key: string;
  }>;
}

/** Options when projecting the store list. */
export interface ProjectStoresOptions {
  readonly manifest: Manifest | null;
  readonly runtime: StoreRuntime | null;
  readonly runs?: ReadonlyArray<Pick<WideEvent, "flow" | "replicaLagMs" | "effects" | "tenant">>;
  readonly cwd?: string;
  /** Injected fingerprints for tests. */
  readonly declaredFingerprint?: string;
  readonly appliedFingerprint?: string | null;
  /**
   * Surface `sql:oke_console` (operator-plane auth). Default: env
   * `OKE_CONSOLE_AUTH_STORE=1`.
   */
  readonly includeAuthStore?: boolean;
}

/**
 * Project Manifest stores into operator rows.
 *
 * @param options - Manifest, runtime, runs
 */
export async function projectStoresList(options: ProjectStoresOptions): Promise<{
  readonly stores: readonly ConsoleStoreRow[];
  readonly tenancyDeclared: boolean;
  readonly tenants: readonly string[];
}> {
  const manifest = options.manifest;
  const tenancy = tenancyDeclared(manifest);
  const tenants = tenancy ? collectTenants(options.runs ?? []) : [];

  let drift: ConsoleMigrationDrift | null = null;
  if (manifest) {
    const declared =
      options.declaredFingerprint ??
      (await schemaFingerprint(options.cwd ?? process.cwd(), manifest));
    const applied =
      options.appliedFingerprint !== undefined
        ? options.appliedFingerprint
        : await readSchemaFingerprint(options.cwd ?? process.cwd());
    drift = {
      declared,
      applied,
      drifted: applied !== null && applied !== declared,
    };
  }

  const stores: ConsoleStoreRow[] = [];
  for (const [name, store] of Object.entries(manifest?.stores ?? {})) {
    const facet = store.facet;
    const ref = `${facet}:${name}` as ResourceRef;
    let children: readonly ConsoleStoreChild[] = childrenOf(
      manifest!,
      name,
      facet,
      store,
      appTableSchemas(options.runtime, ref),
    );
    let catalogError: string | undefined;
    if (facet === "sql" && options.runtime !== null) {
      children = await withPersonalColumns(options.runtime, ref, children);
      try {
        const schema = modelSchemaOf(options.runtime, ref);
        children = applyTableRowSecurity(
          children,
          await listTableRowSecurity(options.runtime, name, schema),
        );
      } catch (error) {
        catalogError = statementError(error);
      }
    }
    const replicaLagMs = facet === "sql" ? latestReplicaLag(options.runs ?? [], children) : null;

    let warnings: ConsoleStoreRow["warnings"] = [];
    let filesDriverId: FilesStoreFxHandle["driverId"] | undefined;
    if (facet === "files" && options.runtime) {
      try {
        const handle = (await options.runtime.openRef(ref)) as FilesStoreFxHandle;
        filesDriverId = handle.driverId;
        const keys = await handle.list();
        warnings = projectFileKeys(keys.filter((k) => !isFilesCatalogKey(k))).flatMap(
          (k) => k.warnings,
        );
      } catch {
        warnings = [];
      }
    }

    stores.push({
      ref,
      facet,
      name,
      ...(store.description !== undefined ? { description: store.description } : {}),
      children,
      replicaLagMs,
      migrationDrift: facet === "sql" ? drift : null,
      contentAddressed: facet === "files",
      ...(filesDriverId ? { driverId: filesDriverId } : {}),
      ...(catalogError !== undefined ? { catalogError } : {}),
      warnings,
    });
  }

  if (options.includeAuthStore ?? consoleAuthStoreEnabled()) {
    stores.push(projectConsoleAuthStore());
  }

  stores.sort((a, b) => {
    const order: StoreFacet[] = ["sql", "kv", "files", "index"];
    const d = order.indexOf(a.facet) - order.indexOf(b.facet);
    return d !== 0 ? d : a.name.localeCompare(b.name);
  });

  return { stores, tenancyDeclared: tenancy, tenants };
}

function childrenOf(
  manifest: Manifest,
  storeName: string,
  facet: StoreFacet,
  store: NonNullable<Manifest["stores"]>[string],
  schemas: ReadonlyMap<string, string>,
): ConsoleStoreChild[] {
  const names: string[] = [];
  if (facet === "sql") {
    names.push(...Object.keys(store.tables ?? {}), ...(store.engineTables ?? []));
    // Also surface table suffixes from effects when Manifest tables are sparse, except the
    // ones another store declares: opening those here could only fail.
    const elsewhere = new Set(
      Object.entries(manifest.stores ?? {}).flatMap(([other, row]) =>
        other !== storeName && row.facet === "sql"
          ? [...Object.keys(row.tables ?? {}), ...(row.engineTables ?? [])]
          : [],
      ),
    );
    for (const flow of Object.values(manifest.flows ?? {})) {
      for (const ref of [...(flow.effects?.reads ?? []), ...(flow.effects?.writes ?? [])]) {
        if (ref.startsWith("sql:")) {
          const table = ref.slice(4);
          if (!names.includes(table) && !elsewhere.has(table)) names.push(table);
        }
      }
    }
  } else if (facet === "kv") {
    names.push(...(store.namespaces ?? [storeName]));
  } else if (facet === "files") {
    names.push(...(store.buckets ?? [storeName]));
  } else {
    names.push(...(store.indexes ?? [storeName]));
  }

  const unique = [...new Set(names)].sort();
  const tables = unique.map((childName) => {
    const effectRef = `${facet}:${childName}` as ResourceRef;
    const writers = flowsTouching(manifest, effectRef, "writes");
    const readers = flowsTouching(manifest, effectRef, "reads");
    const willNotFire = willNotFireFor(manifest, writers);
    const piiColumns = piiColumnsFor(store, childName);
    const producedByRead = computedCacheKey(effectRef);
    const invalidatingFlowIds = writers;
    const invalidatedByWrites = writers.length > 0 ? [effectRef] : [];
    return {
      name: childName,
      effectRef,
      writers,
      readers,
      cache: {
        producedByRead,
        invalidatedByWrites,
        invalidatingFlowIds,
      },
      willNotFire,
      piiColumns,
      columnDescriptions: {},
      ...(facet === "sql"
        ? {
            kind: "table" as const,
            schema: engineTableSchema(childName) ?? schemas.get(childName) ?? "public",
            ...(isEngineTable(childName) ? { engine: true } : {}),
          }
        : {}),
    };
  });
  if (facet !== "sql") return tables;
  // The app's tables first, then the engine's, each in name order.
  tables.sort((a, b) => Number(a.engine === true) - Number(b.engine === true));
  return [...tables, ...sqlCatalogStoreChildren(`${facet}:${storeName}` as ResourceRef)];
}

/** The store's OKModel schema, when it has one. */
function modelSchemaOf(runtime: StoreRuntime, ref: ResourceRef): OkModelSchemaLike | undefined {
  const decl = runtime.declarations?.get(ref);
  return decl?.facet === "sql" && isOkModelSchema(decl.schema) ? decl.schema : undefined;
}

/**
 * The OKModel store behind a `sql:` ref.
 *
 * @throws {StoreRefusal} When the store comes from a Manifest, with no app behind it
 */
function modelStore(runtime: StoreRuntime, ref: ResourceRef): ModelTable["decl"] {
  const decl = runtime.declarations?.get(ref);
  if (decl?.facet !== "sql") throw new Error(`unknown SQL store "${ref}"`);
  if (isOkModelSchema(decl.schema)) return decl as ModelTable["decl"];
  throw new StoreRefusal(
    "noDatabase",
    `no database is connected to store "${decl.name}": the Console has the app's Manifest, not a running app`,
  );
}

/** The table a data call names. A name outside the store's schema is an error, not no rows. */
async function modelChild(
  runtime: StoreRuntime,
  ref: ResourceRef,
  table: string,
): Promise<ModelTable> {
  const decl = modelStore(runtime, ref);
  const found = await modelTable(runtime, ref, table);
  if (found === undefined) {
    throw new Error(`table "${table}" is not in the schema of store "${decl.name}"`);
  }
  return found;
}

/** Schema of each table whose OKModel declaration names one (`namespace`). */
function appTableSchemas(
  runtime: StoreRuntime | null,
  ref: ResourceRef,
): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const entry of (runtime && modelSchemaOf(runtime, ref)?.tables) ?? []) {
    const table = entry as { name?: unknown; options?: { namespace?: unknown } } | null;
    if (typeof table?.name === "string" && typeof table.options?.namespace === "string") {
      out.set(table.name, table.options.namespace);
    }
  }
  return out;
}

/**
 * The "PII" badge of each table, from the same answer the grid masks by. The Manifest's
 * tags stand only for a store no running app is behind.
 */
async function withPersonalColumns(
  runtime: StoreRuntime,
  ref: ResourceRef,
  children: readonly ConsoleStoreChild[],
): Promise<readonly ConsoleStoreChild[]> {
  const decl = runtime.declarations?.get(ref);
  if (decl?.facet !== "sql" || !isOkModelSchema(decl.schema)) return children;
  const tables = await personalTables(decl as ModelTable["decl"]);
  return children.map((child) => {
    const personal = tables.get(child.name)?.personal;
    return personal === undefined ? child : { ...child, piiColumns: [...personal].sort() };
  });
}

/** Indexes, policies and the rest come from the schema: `okm generate` changes them. */
function refuseCatalogEdit(child: string): void {
  if (sqlCatalogKind(child) !== null) {
    throw new Error(
      `"${child}" is view only: declare the change in the app's schema and run \`okm generate\``,
    );
  }
}

/** The engine writes its own tables; an edit from the data browser would corrupt that state. */
function refuseEngineTable(ref: ResourceRef, child: string | undefined): void {
  if (ref.startsWith("sql:") && child !== undefined && isEngineTable(child)) {
    throw new Error(`"${child}" is an engine table: the Console only reads it`);
  }
}

function flowsTouching(manifest: Manifest, ref: ResourceRef, kind: "reads" | "writes"): string[] {
  const out: string[] = [];
  for (const [flowId, flow] of Object.entries(manifest.flows ?? {})) {
    if ((flow.effects?.[kind] ?? []).includes(ref)) out.push(flowId);
  }
  return out.sort();
}

/**
 * Signals / channels that writers of this table would emit/send — skipped on
 * a direct Console edit (not a flow execution).
 *
 * @param manifest - Manifest
 * @param writerFlowIds - Flows that write the resource
 */
export function willNotFireFor(
  manifest: Manifest,
  writerFlowIds: readonly string[],
): ConsoleWillNotFire {
  const signals = new Set<string>();
  const channels = new Set<string>();
  for (const flowId of writerFlowIds) {
    const flow = manifest.flows?.[flowId];
    for (const s of flow?.effects?.emits ?? []) signals.add(s);
    for (const c of flow?.effects?.sends ?? []) channels.add(c);
  }
  return {
    writerFlowIds: [...writerFlowIds],
    signals: [...signals].sort(),
    channels: [...channels].sort(),
  };
}

function piiColumnsFor(store: NonNullable<Manifest["stores"]>[string], table: string): string[] {
  const cols = new Set<string>();
  const tableMeta = store.tables?.[table];
  for (const [col, tags] of Object.entries(tableMeta?.columns ?? {})) {
    if (!isPersonalTag(tags)) continue;
    addPiiFieldName(cols, col);
  }
  for (const [key, tags] of Object.entries(store.classifications ?? {})) {
    if (
      key.startsWith(`${table}.`) &&
      tags &&
      typeof tags === "object" &&
      !Array.isArray(tags) &&
      isPersonalTag(tags as ColumnClassification)
    ) {
      addPiiFieldName(cols, key.slice(table.length + 1));
    }
  }
  return [...cols].sort();
}

function latestReplicaLag(
  runs: ReadonlyArray<Pick<WideEvent, "replicaLagMs" | "effects">>,
  children: readonly ConsoleStoreChild[],
): number | null {
  const refs = new Set(children.map((c) => c.effectRef));
  let lag: number | null = null;
  for (const run of runs) {
    if (run.replicaLagMs == null) continue;
    const touches = (run.effects ?? []).some((e) => refs.has(e.resource as ResourceRef));
    if (!touches) continue;
    if (lag === null || run.replicaLagMs > lag) lag = run.replicaLagMs;
  }
  return lag;
}

function collectTenants(runs: ReadonlyArray<{ readonly tenant?: string | null }>): string[] {
  const set = new Set<string>();
  for (const r of runs) {
    if (r.tenant) set.add(r.tenant);
  }
  return [...set].sort();
}

/** Query / browse input. */
export interface StoreQueryInput {
  readonly ref: ResourceRef;
  readonly child?: string;
  readonly tenant?: string;
  readonly prefix?: string;
  readonly limit?: number;
  readonly vector?: readonly number[];
  readonly q?: string;
  readonly topK?: number;
  readonly revealPii?: boolean;
  readonly asGate?: string;
  readonly asUserId?: string;
  readonly rls?: ConsoleViewAs;
  /** The operator asking, for the signed context of an OKModel table. */
  readonly operator?: string;
  /** The scopes the operator's session holds. */
  readonly operatorScopes?: readonly string[];
}

/** Query result shape. */
export interface StoreQueryResult {
  readonly facet: StoreFacet;
  readonly rows?: readonly Record<string, unknown>[];
  readonly keys?: ReadonlyArray<{
    readonly key: string;
    readonly value?: unknown;
    readonly ttlMs?: number | null;
    readonly sizeBytes?: number;
    readonly originalName?: string;
    readonly warnings?: ReadonlyArray<{
      readonly code: string;
      readonly message: string;
    }>;
  }>;
  readonly hits?: ReadonlyArray<{
    readonly id: string;
    readonly score: number;
    readonly meta?: Record<string, unknown>;
  }>;
  readonly facetDistribution?: Record<string, Record<string, number>>;
  readonly masked: boolean;
  readonly routedRole?: "primary" | "replica";
  /** The table declares row policies: they decide which rows the operator sees too. */
  readonly appPolicies?: boolean;
  readonly rls?: {
    readonly gate: string | null;
    readonly userId: string;
    readonly applied: boolean;
  };
}

const KV_TTL_RE = /^(\d+)(ms|s|m|h|d)$/;

/**
 * Prefix for `kv.list` when Console browse does not pass an explicit one.
 *
 * A dedicated `store.kv("drafts")` keeps keys at the namespace root
 * (`ENG-184`). `${child}:` is only for a shared KV store whose children
 * are key prefixes (`kv:cache` / `drafts:…`).
 *
 * @param ref - Store ref (`kv:drafts`)
 * @param child - Selected child / namespace
 * @param explicit - Operator-supplied list prefix
 */
function kvBrowsePrefix(
  ref: string,
  child: string | undefined,
  explicit: string | undefined,
): string {
  if (explicit !== undefined) return explicit;
  if (!child) return "";
  const storeName = ref.split(":")[1] ?? "";
  if (child === storeName) return "";
  return `${child}:`;
}

/**
 * Resolve the TTL argument for `kv.set` from a Console patch.
 * Omitted `ttl` keeps the remaining expiry; `null` / empty clears it.
 *
 * @param patch - Edit patch
 * @param remainingMs - Current remaining TTL, or null
 */
function kvTtlFromPatch(
  patch: Readonly<Record<string, unknown>>,
  remainingMs: number | null,
): string | undefined {
  if (!("ttl" in patch)) {
    return remainingMs !== null && remainingMs > 0 ? `${Math.ceil(remainingMs)}ms` : undefined;
  }
  const raw = patch.ttl;
  if (raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !KV_TTL_RE.test(raw.trim())) {
    throw new Error("TTL must be a duration like 30m, 1h, or empty to clear");
  }
  return raw.trim();
}

/** UTF-8 byte length of a JSON-serialized KV value. */
function kvValueSizeBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value ?? null)).length;
  } catch {
    return 0;
  }
}

/**
 * Who a Console call on an OKModel table runs as. `null`: the assumed user is not
 * in the selected tenant, so there is nothing to show or change.
 *
 * @param manifest - Manifest (tenancy)
 * @param tenant - Selected tenant
 * @param rls - Assumed principal
 */
function modelAccess(
  manifest: Manifest | null,
  tenant: string | undefined,
  rls: ConsoleViewAs | undefined,
  who: { readonly operator?: string; readonly operatorScopes?: readonly string[] },
): ModelAccess | null {
  const asking = {
    ...(who.operator !== undefined ? { operator: who.operator } : {}),
    ...(who.operatorScopes !== undefined ? { scopes: who.operatorScopes } : {}),
  };
  if (!rls) return { tenant, ...asking };
  if (rls.userId && tenant !== undefined && rls.tenantId !== tenant) return null;
  // A flow is scoped to its caller's tenant only when tenancy is on; view-as is the same.
  const mine = rls.userId ? rls.tenantId : tenant;
  return {
    ...asking,
    viewAs: {
      tenant: tenancyEnabled(manifest) ? (mine ?? null) : null,
      user: rls.userId === "" ? null : rls.userId,
      scopes: rls.scopes,
    },
  };
}

/** Stamp of an assumed principal on an OKModel table: OKModel scopes the client. */
function modelStamp(rls: ConsoleViewAs, applied: boolean): NonNullable<StoreQueryResult["rls"]> {
  return { gate: rls.gate, userId: rls.userId, applied };
}

/** Refuse to write the mask a browse showed back over a personal column. */
function refuseMaskedPatch(model: ModelTable, patch: Readonly<Record<string, unknown>>): void {
  const personal = personalOf(model);
  for (const column of Object.keys(patch)) {
    if (personal.has(column) && patch[column] === PII_MASK) {
      throw new Error(
        `refusing to persist PII mask placeholder over column "${column}" — reveal or set a new value`,
      );
    }
  }
}

/**
 * Browse a store facet through the runtime (PII masked unless reveal).
 *
 * @param runtime - Store runtime
 * @param manifest - Manifest (classifications)
 * @param input - Browse input
 */
export async function queryStore(
  runtime: StoreRuntime,
  manifest: Manifest | null,
  input: StoreQueryInput,
): Promise<StoreQueryResult> {
  const [facet] = input.ref.split(":") as [StoreFacet, string];
  if (facet === "sql") return querySql(runtime, manifest, input);
  const handle = await runtime.openRef(input.ref);

  if (facet === "kv") {
    const kv = handle as KvStoreFxHandle;
    const keys = await kv.list(kvBrowsePrefix(input.ref, input.child, input.prefix));
    const limited = keys.slice(0, input.limit ?? 100);
    const entries = await Promise.all(
      limited.map(async (key) => {
        const value = await kv.get(key);
        return {
          key,
          value,
          ttlMs: await kv.ttlMs(key),
          sizeBytes: kvValueSizeBytes(value),
        };
      }),
    );
    return { facet, keys: entries, masked: false };
  }

  if (facet === "files") {
    const filesHandle = handle as FilesStoreFxHandle;
    const keys = (await filesHandle.list(input.prefix ?? "")).filter((k) => !isFilesCatalogKey(k));
    const catalog = await readFilesCatalog(filesHandle);
    const projected = projectFileKeys(keys.slice(0, input.limit ?? 100));
    const entries = await Promise.all(
      projected.map(async (k) => {
        const data = await filesHandle.get(k.key);
        const meta = catalog.objects[k.key];
        return {
          key: k.key,
          sizeBytes: data?.byteLength ?? 0,
          ...(meta ? { originalName: meta.originalName } : {}),
          warnings: k.warnings.map((w) => ({
            code: w.code,
            message: w.message,
          })),
        };
      }),
    );
    return { facet, keys: entries, masked: false };
  }

  // index — text query ranks stored meta; a vector still probes ANN.
  const idx = handle as IndexStoreFxHandle;
  void manifest;
  const topK = input.topK ?? 5;
  const listLimit = input.limit ?? 100;
  const q = input.q?.trim() ?? "";
  const vector = input.vector ?? [];

  if (idx.driverId === "meilisearch") {
    if (q.length > 0) {
      const result = await idx.search(q, { topK });
      return {
        facet,
        hits: result.hits,
        facetDistribution: result.facetDistribution,
        masked: false,
      };
    }
    return { facet, hits: await idx.list(listLimit), masked: false };
  }

  if (vector.length > 0) {
    return { facet, hits: await idx.search(vector, topK), masked: false };
  }
  if (q.length > 0) {
    return {
      facet,
      hits: rankIndexHits(await idx.list(INDEX_TEXT_SCAN), q, topK),
      masked: false,
    };
  }
  return { facet, hits: await idx.list(listLimit), masked: false };
}

/** Browse one table through the OKModel client, or one catalog folder. */
async function querySql(
  runtime: StoreRuntime,
  manifest: Manifest | null,
  input: StoreQueryInput,
): Promise<StoreQueryResult> {
  const result = { facet: "sql" as const, routedRole: "primary" as const };
  const { child, rls } = input;
  if (!child) return { ...result, rows: [], masked: !input.revealPii };
  const catalog = sqlCatalogKind(child);
  if (catalog !== null) {
    const store = input.ref.slice("sql:".length);
    const schema = modelSchemaOf(runtime, input.ref);
    // Nothing declares a catalog and no database holds one: the refusal says which is missing.
    if (schema === undefined && (await catalogConnection(runtime, store)) === undefined) {
      modelStore(runtime, input.ref);
    }
    const rows = await listSqlCatalog(runtime, store, schema, catalog, input.limit ?? 200);
    return { ...result, rows, masked: false };
  }
  // A failure is an error, never an empty list: that would hide a missing grant.
  const model = await modelChild(runtime, input.ref, child);
  const access = modelAccess(manifest, input.tenant, rls, input);
  const revealPii = input.revealPii === true;
  const rows =
    access === null
      ? []
      : await browseModelTable(model, { ...access, limit: input.limit ?? 50, revealPii });
  return {
    ...result,
    rows,
    masked: !revealPii,
    ...(hasRowPolicies(model) ? { appPolicies: true } : {}),
    ...(rls ? { rls: modelStamp(rls, true) } : {}),
  };
}

/** How many documents a text query scans before ranking. */
const INDEX_TEXT_SCAN = 2_000;

/** Max object body returned by {@link getStoreFile} (2 MiB). */
export const STORE_FILE_BODY_MAX = 2_000_000;

/** Request for {@link getStoreFile}. */
export interface StoreFileGetInput {
  readonly ref: ResourceRef;
  readonly key: string;
  readonly tenant?: string;
}

/** Object payload for Console preview / download. */
export interface StoreFileObject {
  readonly key: string;
  readonly sizeBytes: number;
  readonly contentType: string;
  readonly encoding: "utf8" | "base64";
  readonly body: string;
  readonly truncated: boolean;
  readonly originalName?: string;
  readonly warnings: ReadonlyArray<{
    readonly code: string;
    readonly message: string;
  }>;
}

/**
 * Read one files object for Console preview / download.
 *
 * @param runtime - Store runtime
 * @param input - Store ref + object key
 */
export async function getStoreFile(
  runtime: StoreRuntime,
  input: StoreFileGetInput,
): Promise<StoreFileObject> {
  const [facet] = input.ref.split(":") as [StoreFacet, string];
  if (facet !== "files") {
    throw new Error(`store object get requires a files ref, got ${input.ref}`);
  }
  const handle = (await runtime.openRef(input.ref)) as FilesStoreFxHandle;
  const data = await handle.get(input.key);
  if (!data) {
    throw new StoreFileNotFoundError(input.ref, input.key);
  }
  const truncated = data.byteLength > STORE_FILE_BODY_MAX;
  const slice = truncated ? data.subarray(0, STORE_FILE_BODY_MAX) : data;
  const catalog = await readFilesCatalog(handle);
  const meta = catalog.objects[input.key];
  const contentType = meta?.contentType ?? inferFileContentType(meta?.originalName ?? input.key);
  const asText = fileBytesAsUtf8(slice, contentType);
  return {
    key: input.key,
    sizeBytes: data.byteLength,
    contentType,
    encoding: asText !== null ? "utf8" : "base64",
    body: asText ?? bytesToBase64(slice),
    truncated,
    ...(meta ? { originalName: meta.originalName } : {}),
    warnings: fileKeyWarnings(input.key).map((w) => ({
      code: w.code,
      message: w.message,
    })),
  };
}

/** Missing object on {@link getStoreFile}. */
export class StoreFileNotFoundError extends Error {
  readonly ref: string;
  readonly key: string;

  constructor(ref: string, key: string) {
    super(`object not found: ${key}`);
    this.name = "StoreFileNotFoundError";
    this.ref = ref;
    this.key = key;
  }
}

function fileBytesAsUtf8(bytes: Uint8Array, contentType: string): string | null {
  if (bytes.includes(0)) return null;
  const textual =
    contentType.startsWith("text/") ||
    contentType === "application/json" ||
    contentType === "application/xml" ||
    contentType === "application/javascript";
  if (!textual) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function decodeFilePatchBody(patch: Readonly<Record<string, unknown>>): Uint8Array {
  const body = patch.body;
  if (typeof body !== "string") {
    throw new Error("files put requires string patch.body");
  }
  if (patch.encoding === "utf8") {
    return new TextEncoder().encode(body);
  }
  if (patch.encoding !== undefined && patch.encoding !== "base64") {
    throw new Error("files put encoding must be utf8 or base64");
  }
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Options for a direct edit (not a flow execution). */
export interface StoreEditInput {
  readonly ref: ResourceRef;
  readonly child?: string;
  readonly tenant?: string;
  readonly id?: string;
  readonly key?: string;
  /**
   * Column values. Omit {@link StoreEditInput.id} to INSERT: `patch.id` is required unless
   * the table's OKModel schema generates the key.
   */
  readonly patch: Record<string, unknown>;
  readonly confirmation?: string;
  readonly reason?: string;
  readonly confirmed?: boolean;
  readonly asGate?: string;
  readonly asUserId?: string;
  readonly rls?: ConsoleViewAs;
  /** The operator asking, for the signed context of an OKModel table. */
  readonly operator?: string;
  /** The scopes the operator's session holds: a write is signed only with the write scope. */
  readonly operatorScopes?: readonly string[];
}

/** Result of a direct store edit (preview or applied). */
export interface StoreEditResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly willNotFire: ConsoleWillNotFire;
  readonly applied: boolean;
  readonly wouldHaveFired: ReadonlyArray<{
    readonly kind: "send" | "ask" | "embed" | "fetch";
    readonly resource: string;
  }>;
  readonly rls?: {
    readonly gate: string | null;
    readonly userId: string;
    readonly applied: boolean;
  };
}

/**
 * Preview or apply a direct row/key edit. Direct edit is NOT a flow execution.
 *
 * @param runtime - Store runtime
 * @param manifest - Manifest
 * @param input - Edit input
 * @param options - Production / dry-run
 */
export async function editStore(
  runtime: StoreRuntime,
  manifest: Manifest | null,
  input: StoreEditInput,
  options: {
    readonly production: boolean;
    readonly dryRun?: boolean;
  },
): Promise<StoreEditResult> {
  requireStoreWrite(input.operatorScopes);
  refuseEngineTable(input.ref, input.child);
  const effectRef = (
    input.child && input.ref.startsWith("sql:") ? `sql:${input.child}` : input.ref
  ) as ResourceRef;
  const writers = manifest ? flowsTouching(manifest, effectRef, "writes") : [];
  const willNotFire = willNotFireFor(manifest ?? { oke: "1.0", app: "" }, writers);

  if (input.ref.startsWith("sql:")) {
    if (!input.child) throw new Error("sql edit requires child");
    refuseCatalogEdit(input.child);
    const model = await modelChild(runtime, input.ref, input.child);
    const dryRun = options.dryRun === true;
    if (Object.keys(input.patch).length > 0) {
      refuseMaskedPatch(model, input.patch);
      const access = modelAccess(manifest, input.tenant, input.rls, input);
      if (!access) throw new Error("the assumed user is not in the selected tenant");
      await writeModelRow(model, { ...access, id: input.id, patch: input.patch, dryRun });
    }
    if (!dryRun) runtime.onWriteEffects({ writes: [effectRef] });
    return {
      ok: true,
      dryRun,
      willNotFire,
      applied: !dryRun,
      wouldHaveFired: [],
      ...(input.rls ? { rls: modelStamp(input.rls, !dryRun) } : {}),
    };
  }

  if (options.dryRun) {
    // Dual test: withDryRun stubs send/ask; we also snapshot touched keys
    // and restore after — memory KV and files drivers do not auto-register with
    // touchDryRunStore the way stub fx.store maps do.
    const snapshot = await snapshotEditTarget(runtime, input);
    try {
      const { wouldHaveFired } = await withDryRun(async () => {
        await applyEdit(runtime, input, { persistMeta: false });
      });
      await restoreEditTarget(runtime, snapshot);
      return {
        ok: true,
        dryRun: true,
        willNotFire,
        applied: false,
        wouldHaveFired,
      };
    } catch (err) {
      await restoreEditTarget(runtime, snapshot);
      if (err instanceof DryRunWriteIsolationError) {
        throw err;
      }
      throw err;
    }
  }

  await applyEdit(runtime, input, { persistMeta: true });
  // Direct edit: invalidate cache for written resource (effects-derived).
  runtime.onWriteEffects({ writes: [effectRef] });
  void options.production;
  return {
    ok: true,
    dryRun: false,
    willNotFire,
    applied: true,
    wouldHaveFired: [],
  };
}

/** Snapshot of a direct-edit target for dry-run rollback. */
type EditSnapshot =
  | {
      readonly kind: "kv";
      readonly ref: ResourceRef;
      readonly key: string;
      readonly value: unknown;
      readonly ttlMs: number | null;
    }
  | {
      readonly kind: "files";
      readonly ref: ResourceRef;
      readonly key: string;
      readonly data: Uint8Array | null;
      readonly writtenKey: string;
      readonly writtenData: Uint8Array | null;
    }
  | { readonly kind: "none" };

async function snapshotEditTarget(
  runtime: StoreRuntime,
  input: StoreEditInput,
): Promise<EditSnapshot> {
  const [facet] = input.ref.split(":") as [StoreFacet, string];
  if (facet === "files" && input.key) {
    const filesHandle = (await runtime.openRef(input.ref)) as FilesStoreFxHandle;
    const writtenKey = coerceSafeFileObjectKey(input.key);
    const data = await filesHandle.get(input.key);
    return {
      kind: "files",
      ref: input.ref,
      key: input.key,
      data,
      writtenKey,
      writtenData: writtenKey === input.key ? data : await filesHandle.get(writtenKey),
    };
  }
  if (facet === "kv" && input.key) {
    const kv = (await runtime.openRef(input.ref)) as KvStoreFxHandle;
    return {
      kind: "kv",
      ref: input.ref,
      key: input.key,
      value: await kv.get(input.key),
      ttlMs: await kv.ttlMs(input.key),
    };
  }
  return { kind: "none" };
}

async function restoreEditTarget(runtime: StoreRuntime, snapshot: EditSnapshot): Promise<void> {
  if (snapshot.kind === "files") {
    const filesHandle = (await runtime.openRef(snapshot.ref)) as FilesStoreFxHandle;
    if (snapshot.writtenKey !== snapshot.key) {
      if (snapshot.writtenData === null) {
        await filesHandle.delete(snapshot.writtenKey);
      } else {
        await filesHandle.put(snapshot.writtenKey, snapshot.writtenData);
      }
    }
    if (snapshot.data === null) {
      await filesHandle.delete(snapshot.key);
    } else {
      await filesHandle.put(snapshot.key, snapshot.data);
    }
    return;
  }
  if (snapshot.kind === "kv") {
    const kv = (await runtime.openRef(snapshot.ref)) as KvStoreFxHandle;
    if (snapshot.value === undefined) {
      await kv.delete(snapshot.key);
    } else {
      const ttl =
        snapshot.ttlMs !== null && snapshot.ttlMs > 0
          ? `${Math.ceil(snapshot.ttlMs)}ms`
          : undefined;
      await kv.set(snapshot.key, snapshot.value, ttl);
    }
    return;
  }
}

async function applyEdit(
  runtime: StoreRuntime,
  input: StoreEditInput,
  ctx: { readonly persistMeta: boolean },
): Promise<void> {
  const [facet] = input.ref.split(":") as [StoreFacet, string];
  const handle = await runtime.openRef(input.ref);

  if (facet === "files") {
    const filesHandle = handle as FilesStoreFxHandle;
    const requested = input.key;
    if (!requested) throw new Error("files edit requires key");
    const bytes = decodeFilePatchBody(input.patch);
    const key = coerceSafeFileObjectKey(requested);
    const originalName =
      typeof input.patch.originalName === "string" && input.patch.originalName.trim().length > 0
        ? input.patch.originalName.trim()
        : requested.slice(requested.lastIndexOf("/") + 1);
    await filesHandle.put(key, bytes);
    if (key !== requested) {
      await filesHandle.delete(requested);
    }
    if (ctx.persistMeta) {
      if (key !== requested) {
        await removeFilesCatalogRecords(filesHandle, [requested]);
      }
      await upsertFilesCatalogRecord(
        filesHandle,
        key,
        fileObjectRecord(originalName, bytes.byteLength, key),
      );
    }
    return;
  }

  if (facet === "kv") {
    const kv = handle as KvStoreFxHandle;
    const key = input.key;
    if (!key) throw new Error("kv edit requires key");
    const current = await kv.get(key);
    const nextValue = "value" in input.patch ? input.patch.value : current;
    if (nextValue === undefined) {
      throw new Error("kv edit requires a value for a new key");
    }
    const ttl = kvTtlFromPatch(input.patch, await kv.ttlMs(key));
    await kv.set(key, nextValue, ttl);
    return;
  }

  throw new Error(`direct edit not supported for facet ${facet}`);
}

/** Delete rows/keys. */
export interface StoreDeleteInput {
  readonly ref: ResourceRef;
  readonly child?: string;
  readonly tenant?: string;
  readonly ids?: readonly string[];
  readonly keys?: readonly string[];
  /** The operator asking, for the signed context of an OKModel table. */
  readonly operator?: string;
  /** The scopes the operator's session holds. */
  readonly operatorScopes?: readonly string[];
}

/**
 * Delete rows or keys through the runtime.
 *
 * @param runtime - Store runtime
 * @param input - Delete input
 */
export async function deleteStore(
  runtime: StoreRuntime,
  input: StoreDeleteInput,
): Promise<{ readonly deleted: number }> {
  requireStoreWrite(input.operatorScopes);
  const [facet] = input.ref.split(":") as [StoreFacet, string];
  refuseEngineTable(input.ref, input.child);
  let deleted = 0;
  if (facet === "sql") {
    if (!input.child) return { deleted };
    refuseCatalogEdit(input.child);
    const model = await modelChild(runtime, input.ref, input.child);
    deleted = await deleteModelRows(model, input.ids ?? [], {
      tenant: input.tenant,
      ...(input.operator !== undefined ? { operator: input.operator } : {}),
      ...(input.operatorScopes !== undefined ? { scopes: input.operatorScopes } : {}),
    });
    runtime.onWriteEffects({ writes: [`sql:${input.child}` as ResourceRef] });
    return { deleted };
  }
  const handle = await runtime.openRef(input.ref);
  if (facet === "kv") {
    const kv = handle as KvStoreFxHandle;
    for (const key of input.keys ?? []) {
      if (await kv.delete(key)) deleted++;
    }
  } else if (facet === "files") {
    const filesHandle = handle as FilesStoreFxHandle;
    const removed: string[] = [];
    for (const key of input.keys ?? []) {
      if (isFilesCatalogKey(key)) continue;
      if (await filesHandle.delete(key)) {
        deleted++;
        removed.push(key);
      }
    }
    await removeFilesCatalogRecords(filesHandle, removed);
  } else if (facet === "index") {
    const idx = handle as IndexStoreFxHandle;
    for (const id of input.ids ?? []) {
      if (await idx.delete(id)) deleted++;
    }
  }
  runtime.onWriteEffects({ writes: [input.ref] });
  return { deleted };
}

/**
 * Purge cache keys for a resource namespace (effects-derived invalidation).
 *
 * @param runtime - Store runtime
 * @param resource - Resource ref
 */
export function purgeStoreCache(
  runtime: StoreRuntime,
  resource: ResourceRef,
): { readonly keys: readonly string[] } {
  const event = runtime.cache.invalidate([resource]);
  // Also drop any live keys matching the computed prefix.
  const prefix = computedCacheKey(resource);
  const extra: string[] = [];
  for (const key of runtime.cache.keys()) {
    if (key === prefix || key.startsWith(`${prefix}/`)) {
      extra.push(key);
    }
  }
  if (extra.length > 0) {
    runtime.cache.invalidate([resource]);
  }
  return { keys: [...new Set([...event.keys, ...extra])] };
}

/**
 * True when `name` is `public` or a declared policy Gate (rate gates excluded).
 *
 * @param manifest - Current Manifest
 * @param name - Gate name from the query console
 */
export function isKnownConsoleSqlGate(manifest: Manifest | null, name: string): boolean {
  if (name === "public") return true;
  const gate = manifest?.gates?.[name];
  if (!gate) return false;
  return gate.kind !== "rate" && !name.startsWith("rate:");
}

/** Options of {@link runStoreSql}. */
export interface StoreSqlOptions {
  readonly revealPii?: boolean;
  readonly tenant?: string;
  readonly asGate?: string;
  readonly asUserId?: string;
  /** The principal signed into the read. */
  readonly rls?: ConsoleViewAs;
  /** The operator asking, for the signed context of an OKModel store. */
  readonly operator?: string;
  /** The scopes the operator's session holds: a write needs the write scope. */
  readonly operatorScopes?: readonly string[];
  /** Run a write and roll it back. */
  readonly preview?: boolean;
  /** Why a write runs. Default `"console: sql"`. */
  readonly reason?: string;
  /** Manifest (tenancy), for view as. */
  readonly manifest?: Manifest | null;
}

/** What {@link runStoreSql} returns. */
export interface StoreSqlResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly masked: boolean;
  /** Set when the text could not be traced to its columns: every value is masked. */
  readonly untraced?: true;
  readonly routedRole: "primary" | "replica";
  readonly asGate: string | null;
  readonly asUserId: string | null;
  readonly gateApplied: boolean;
  readonly rls: {
    readonly gate: string | null;
    readonly userId: string;
    readonly applied: boolean;
  };
  /** Set when the statement returned more than this many rows. */
  readonly truncatedAt?: number;
  /** Rows a write changed, or would change. Absent for a read. */
  readonly affected?: number;
  /** Set on a write: `true` when it was rolled back. */
  readonly preview?: boolean;
}

/** PostgreSQL schemas of the engine's own tables. */
const ENGINE_SCHEMAS = new Set(["oke", "oke_console"]);

/** The one write the SQL box runs, or the refusal that says why not. */
async function writeStoreSql(
  runtime: StoreRuntime,
  text: string,
  statement: SqlClass,
  model: ModelTable["decl"],
  options: StoreSqlOptions,
): Promise<StoreSqlResult> {
  const tenancy = model.schema.tenancy;
  if (options.rls) {
    throw new StoreRefusal(
      "sqlViewAs",
      "The SQL box writes as you, the operator. Turn view as off to write.",
    );
  }
  const { target } = statement;
  if (target && (ENGINE_SCHEMAS.has(target.schema ?? "") || isEngineTable(target.name))) {
    throw new StoreRefusal(
      "sqlEngine",
      "This is an engine table: the Console only reads it.",
      target.name,
    );
  }
  if (tenancy?.strategy === "rls" && !options.tenant) {
    throw new StoreRefusal("sqlTenant", "Select a tenant: a write changes one tenant.");
  }
  if (tenancy !== undefined && tenancy.strategy !== "rls") {
    // `unscoped()` writes every tenant, so only a table no tenant owns is let through.
    if (target === undefined || !(await isSharedTarget(model, target))) {
      const name =
        target === undefined
          ? "a target that could not be read"
          : `"${[target.schema, target.name].filter(Boolean).join(".")}"`;
      throw new StoreRefusal(
        "sqlTenancy",
        `With column or composite tenancy a typed write changes only a table no tenant owns: any other would change in every tenant. Edit the row in its table instead. Refused: ${name}`,
        name,
      );
    }
  }
  const preview = options.preview === true;
  const written = await writeModelSql(runtime, model, text, {
    tenant: options.tenant,
    ...(options.operator !== undefined ? { operator: options.operator } : {}),
    ...(options.operatorScopes !== undefined ? { scopes: options.operatorScopes } : {}),
    target,
    reason: options.reason ?? "console: sql",
    preview,
    revealPii: options.revealPii === true,
  });
  if (!preview && target) {
    runtime.onWriteEffects({ writes: [`sql:${target.name}` as ResourceRef] });
  }
  return {
    rows: written.rows,
    masked: !options.revealPii,
    ...(written.untraced ? { untraced: true as const } : {}),
    routedRole: "primary",
    asGate: null,
    asUserId: null,
    gateApplied: false,
    rls: { gate: null, userId: "", applied: false },
    affected: written.affected,
    preview,
    ...(written.truncated ? { truncatedAt: SQL_CONSOLE_ROWS } : {}),
  };
}

/**
 * Run the statement of the SQL box. A read runs on the viewer login, whose policies and signed
 * context the database applies to the text itself. One `INSERT`, `UPDATE`, `DELETE` or `MERGE`
 * runs through `writeSql()` in one tenant. Anything else is refused.
 *
 * @param runtime - Store runtime
 * @param ref - SQL store ref
 * @param sqlText - SQL
 * @param options - Operator, tenant, reveal, view-as, preview
 */
export async function runStoreSql(
  runtime: StoreRuntime,
  ref: ResourceRef,
  sqlText: string,
  options: StoreSqlOptions,
): Promise<StoreSqlResult> {
  const trimmed = sqlText.trim().replace(/;+\s*$/, "");
  const statement = classifySql(trimmed);
  if (statement.kind === "write") requireStoreWrite(options.operatorScopes);
  if (statement.kind !== "read" && statement.statements > 1) {
    throw new StoreRefusal(
      "sqlBatch",
      "Run one statement at a time when one of them writes: each statement commits on its own.",
    );
  }
  if (statement.kind === "other") {
    throw new StoreRefusal(
      "sqlOther",
      "The SQL box runs reads, INSERT, UPDATE, DELETE and MERGE. Change the database in the app's schema and a migration.",
    );
  }
  const rls = options.rls;
  const model = modelStore(runtime, ref);
  if (runtime.modelUrl(model.name) === undefined) {
    throw new StoreRefusal(
      "sqlPglite",
      "The SQL box needs PostgreSQL: PGlite has no login of its own to run a statement on. Browse the table instead.",
    );
  }
  if (statement.kind === "write") {
    return writeStoreSql(runtime, trimmed, statement, model, options);
  }
  if (rls && model.schema.tenancy?.strategy !== "rls") {
    // Other tenancy filters in the client, which cannot filter a text.
    throw new Error(
      "view as in the SQL console needs row-level security tenancy — browse the table instead",
    );
  }
  const access = modelAccess(options.manifest ?? null, options.tenant, rls, options);
  const read =
    access === null
      ? { rows: [], truncated: false }
      : await readModelSql(runtime, model, trimmed, {
          ...access,
          revealPii: options.revealPii === true,
        });
  const stamp = {
    gate: rls?.gate ?? null,
    userId: rls?.userId ?? "",
    applied: rls !== undefined,
  };
  return {
    rows: read.rows,
    masked: !options.revealPii,
    ...("untraced" in read && read.untraced ? { untraced: true as const } : {}),
    routedRole: "primary",
    asGate: stamp.gate,
    asUserId: stamp.userId.length > 0 ? stamp.userId : null,
    gateApplied: stamp.applied,
    rls: stamp,
    ...(read.truncated ? { truncatedAt: SQL_CONSOLE_ROWS } : {}),
  };
}

/**
 * Whether a cache key would be invalidated by writers of a resource — pure
 * projection over {@link isInvalidatedByWrite}.
 *
 * @param key - Cache key
 * @param writeRef - Written resource
 */
export function cacheKeyInvalidatedBy(key: string, writeRef: ResourceRef): boolean {
  return isInvalidatedByWrite(key, { writes: [writeRef] });
}

/**
 * A StoreRuntime for a Manifest with no live app: memory KV, files and index, and no SQL
 * driver. A SQL store lists the tables the Manifest declares and has no rows to open.
 *
 * @param manifest - Manifest snapshot
 * @param now - Clock
 */
export async function createManifestStoreRuntime(
  manifest: Manifest | null,
  now: () => number = () => Date.now(),
): Promise<StoreRuntime> {
  const runtime = createStoreRuntime({
    drivers: {
      kv: memoryKvDriver,
      files: memoryFilesDriver,
      index: memoryIndexDriver,
    },
    now,
  });
  for (const [name, store] of Object.entries(manifest?.stores ?? {})) {
    switch (store.facet) {
      case "sql":
        // No schema to read rows through: `modelStore` refuses a data call on it.
        runtime.register({ facet: "sql", name, ref: `sql:${name}` } as SqlStoreDecl);
        break;
      case "kv":
        runtime.register(declareKv(name));
        break;
      case "files":
        runtime.register(declareFiles(name));
        break;
      case "index":
        runtime.register(declareIndex(name, { dims: 3 }));
        break;
    }
  }
  return runtime;
}
