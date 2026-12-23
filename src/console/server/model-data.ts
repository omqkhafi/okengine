/**
 * The Console data browser on an OKModel `store.sql`.
 *
 * Tables are read and written through the OKModel client, with column facts from
 * the same schema facts `validators(app)` reads. Two ways in:
 *
 * - **As the operator:** on the `oke_console` login (`CONSOLE_DATABASE_URL`), every
 *   tenant or the selected one. Without that URL, on the store's own login.
 * - **View as:** the client a flow gets (`runtime.modelClient`) for the principal's
 *   tenant, on the app login, so it shows what that principal's query shows.
 *
 * OKModel refuses any scoped client of an `rlsTenancy` schema on a `BYPASSRLS`
 * login (OKM1707). There the operator path runs the same statements as SQL on the
 * `oke_console` connection, over the same visible columns.
 */
import type { SqlStoreDecl } from "../../elements/store/declare.ts";
import { buildClassificationMap, maskRows } from "../../elements/store/classify.ts";
import { scopeModelClient, type StoreModelClient } from "../../elements/store/okmodel.ts";
import { isOkModelSchema, type OkModelSchemaLike } from "../../elements/store/okmodel-schema.ts";
import type { StoreRuntime } from "../../elements/store/runtime.ts";
import type { SqlStoreHandle } from "../../elements/store/sql-session.ts";
import { isPostgresUrl } from "../../drivers/pg-roles.ts";
import { newId } from "../../kernel/new-id.ts";
import { identityOf, type Principal } from "../../kernel/principal.ts";
import type { ResourceRef } from "../../manifest/types.ts";
import { consoleDatabaseUrl, openConsoleData } from "./console-db.ts";

/** Why the operator's cross-tenant client is unscoped (on the OKModel call record). */
const UNSCOPED_REASON = "console data browser";

/** One column, as the schema facts describe it. */
interface ModelColumn {
  /** SQL name: what the Manifest, the UI and a patch use. */
  readonly name: string;
  /** Field key on the OKModel client. */
  readonly field: string;
  readonly type: string;
  readonly hidden: boolean;
  readonly primaryKey: boolean;
  readonly hasDefault: boolean;
  readonly nullable: boolean;
}

/** One table of an OKModel store, ready to browse. */
interface ModelShape {
  /** SQL table name. */
  readonly name: string;
  /** Key of the table on the client. */
  readonly client: string;
  readonly columns: readonly ModelColumn[];
  /** The single-column key a row is addressed by. */
  readonly key: ModelColumn | undefined;
}

/** An OKModel table behind a Console `sql:` child. */
export interface ModelTable {
  readonly runtime: StoreRuntime;
  readonly decl: SqlStoreDecl & { readonly schema: OkModelSchemaLike };
  readonly shape: ModelShape;
}

/** The principal a browse runs as. */
export interface ModelViewAs {
  /** The principal's tenant, or `null` when it has none. */
  readonly tenant: string | null;
  /** The identity assumed, or `null` for a Gate or the public. */
  readonly user: string | null;
  /** The scopes it holds. */
  readonly scopes: readonly string[];
}

/** Who is asking: the operator (optionally inside one tenant) or an assumed principal. */
export interface ModelAccess {
  readonly tenant?: string | undefined;
  readonly viewAs?: ModelViewAs | undefined;
  /** The operator's id. */
  readonly operator?: string | undefined;
}

/** Table calls the Console makes. */
interface TableClient {
  find(options: object): Promise<Record<string, unknown>[]>;
  insert(row: object): Promise<unknown>;
  update(options: object): Promise<unknown>;
  delete(options: object): Promise<unknown>;
}

type Client = Record<string, unknown> & {
  tx<R>(fn: (tx: Record<string, unknown>) => Promise<R>): Promise<R>;
};

/** Column facts, derived once per schema. */
const shapes = new WeakMap<object, Promise<ReadonlyMap<string, ModelShape>>>();

function shapesOf(schema: OkModelSchemaLike): Promise<ReadonlyMap<string, ModelShape>> {
  let found = shapes.get(schema);
  if (found === undefined) {
    found = buildShapes(schema);
    shapes.set(schema, found);
    found.catch(() => shapes.delete(schema));
  }
  return found;
}

async function buildShapes(schema: OkModelSchemaLike): Promise<ReadonlyMap<string, ModelShape>> {
  const { schemaFactsInProcess } = await import("../../schema-facts/describe.ts");
  const facts = await schemaFactsInProcess(schema);
  return new Map(
    facts.tables.map((table) => {
      const columns = table.columns.map((c) => ({
        name: c.name,
        field: c.field ?? c.name,
        type: c.type,
        hidden: c.hidden === true,
        primaryKey: c.primaryKey,
        hasDefault: c.hasDefault,
        nullable: c.nullable,
      }));
      // Column tenancy puts the tenant column in the primary key; the scope supplies it.
      const keys = columns.filter((c) => c.primaryKey && c.field !== schema.tenancy?.key);
      const key = keys.length === 1 ? keys[0] : columns.find((c) => c.name === "id");
      return [
        table.name,
        { name: table.name, client: table.declared ?? table.name, columns, key },
      ] as const;
    }),
  );
}

/**
 * The OKModel table behind `ref` + `table`, or `undefined` when the store has no
 * OKModel schema or the schema has no such table.
 *
 * @param runtime - Store runtime
 * @param ref - `sql:<store>`
 * @param table - SQL table name
 */
export async function modelTable(
  runtime: StoreRuntime,
  ref: ResourceRef,
  table: string,
): Promise<ModelTable | undefined> {
  const decl = runtime.declarations?.get(ref);
  if (decl?.facet !== "sql" || !isOkModelSchema(decl.schema)) return undefined;
  const shape = (await shapesOf(decl.schema)).get(table);
  if (shape === undefined) return undefined;
  return { runtime, decl: decl as ModelTable["decl"], shape };
}

/** The `oke_console` URL, when the store's adapter can log in with it. */
function operatorUrl(): string | undefined {
  const url = consoleDatabaseUrl();
  return url !== undefined && isPostgresUrl(url) ? url : undefined;
}

/**
 * Who the Console's call runs as: the assumed identity with the operator behind
 * it, or the operator.
 *
 * @param access - Operator or principal
 * @param tenant - Tenant the operator works in, or `null` for every tenant
 */
function consolePrincipal(access: ModelAccess, tenant: string | null): Principal {
  const operator = access.operator ?? "operator:console";
  const viewAs = access.viewAs;
  if (viewAs === undefined) {
    const facts = { userId: null, operatorId: operator, scopes: [] };
    return identityOf("console", newId(), tenant, facts);
  }
  const facts = { userId: viewAs.user, operatorId: null, scopes: viewAs.scopes };
  return { ...identityOf("console", newId(), viewAs.tenant, facts), actor: operator };
}

/**
 * The client a browse or edit runs on.
 *
 * @param target - Table
 * @param access - Operator or principal
 * @param rowTenant - Tenant of the row being inserted, when the patch names one
 */
async function clientFor(
  target: ModelTable,
  access: ModelAccess,
  rowTenant?: string,
): Promise<Client> {
  const { runtime, decl } = target;
  if (access.viewAs !== undefined) {
    await runtime.startModels();
    // The derivation a flow run gets; the Console holds no capability token to check.
    const principal = consolePrincipal(access, access.viewAs.tenant);
    return runtime.modelClient(decl, principal, () => {}) as unknown as Client;
  }
  const url = operatorUrl();
  let root: StoreModelClient;
  if (url !== undefined) root = await runtime.modelClientAt(decl.name, url);
  else {
    await runtime.startModels();
    root = runtime.model(decl.name)!;
  }
  const tenant =
    decl.schema.tenancy?.strategy === "composite" ? null : (access.tenant ?? rowTenant ?? null);
  return scopeModelClient(
    root,
    decl.schema,
    consolePrincipal(access, tenant),
    tenant === null ? UNSCOPED_REASON : undefined,
  ) as unknown as Client;
}

/** OKModel refused the login: row-level security would not apply to it. */
function isRoleRefusal(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "OKM1707";
}

/** Run one statement (`?` placeholders). */
type RawRun = (sql: string, params: readonly unknown[]) => Promise<Record<string, unknown>[]>;

/**
 * The raw path of the operator on an `rlsTenancy` schema behind `BYPASSRLS`: the
 * `oke_console` connection, or the store's own handle without one.
 *
 * @param target - Table
 * @param transaction - Run `work` in one transaction
 * @param work - Statements
 */
async function operatorSql<T>(
  target: ModelTable,
  transaction: boolean,
  work: (run: RawRun) => Promise<T>,
): Promise<T> {
  const url = operatorUrl();
  if (url === undefined) {
    const handle = (await target.runtime.open(target.decl, {
      effects: { reads: [target.decl.ref], writes: [target.decl.ref] },
      revealPii: true,
    })) as SqlStoreHandle;
    if (!transaction) return work((sql, params) => handle.raw(sql, params));
    return handle.transaction((tx) => work((sql, params) => tx.raw(sql, params)));
  }
  const { connection, close } = await openConsoleData(url);
  try {
    if (!transaction) return await work((sql, params) => connection.query(sql, params));
    return await connection.transaction!((tx) => work((sql, params) => tx.query(sql, params)));
  } finally {
    await close();
  }
}

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** `tenant_id` column of the schema's single-column tenancy, when the table has it. */
function tenantColumn(target: ModelTable): ModelColumn | undefined {
  const key = target.decl.schema.tenancy?.key;
  return typeof key === "string" ? target.shape.columns.find((c) => c.field === key) : undefined;
}

/**
 * Rows of one table: visible columns only, by SQL name, PII masked unless revealed.
 *
 * @param target - Table
 * @param options - Access, row cap, key filter, reveal
 */
export async function browseModelTable(
  target: ModelTable,
  options: ModelAccess & {
    readonly limit: number;
    readonly id?: string | undefined;
    readonly revealPii?: boolean;
  },
): Promise<Record<string, unknown>[]> {
  const { shape, decl } = target;
  const visible = shape.columns.filter((c) => !c.hidden);
  const where = options.id !== undefined ? keyWhere(shape, options.id) : undefined;
  let rows: Record<string, unknown>[];
  try {
    const client = await clientFor(target, options);
    const found = await (client[shape.client] as TableClient).find({
      limit: options.limit,
      ...(where !== undefined ? { where } : {}),
    });
    rows = found.map((row) => Object.fromEntries(visible.map((c) => [c.name, row[c.field]])));
  } catch (error) {
    if (options.viewAs !== undefined || !isRoleRefusal(error)) throw error;
    const filters: string[] = [];
    const params: unknown[] = [];
    const tenant = tenantColumn(target);
    if (options.tenant !== undefined && tenant !== undefined) {
      filters.push(`${quote(tenant.name)} = ?`);
      params.push(options.tenant);
    }
    if (options.id !== undefined && shape.key !== undefined) {
      filters.push(`${quote(shape.key.name)} = ?`);
      params.push(options.id);
    }
    const select =
      `SELECT ${visible.map((c) => quote(c.name)).join(", ")} FROM ${quote(shape.name)}` +
      `${filters.length > 0 ? ` WHERE ${filters.join(" AND ")}` : ""} LIMIT ${Math.trunc(options.limit)}`;
    rows = await operatorSql(target, false, (run) => run(select, params));
  }
  return maskRows(rows, {
    classifications: buildClassificationMap(decl.classify ?? {}),
    table: shape.name,
    ...(options.revealPii === true ? { revealPii: true } : {}),
  });
}

/** A form value as the column type takes it: OKModel does not coerce text. */
function columnValue(column: ModelColumn | undefined, value: unknown): unknown {
  if (column === undefined || typeof value !== "string") return value;
  const { type } = column;
  if (type === "text" || /^(var)?char/.test(type)) return value;
  if (value === "" && column.nullable) return null;
  if (type === "integer" || type === "smallint" || type === "real" || type === "double precision") {
    const n = Number(value);
    return value.trim() !== "" && Number.isFinite(n) ? n : value;
  }
  if (type === "boolean") {
    return value === "true" ? true : value === "false" ? false : value;
  }
  if (type === "json" || type === "jsonb") {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }
  return value;
}

function keyWhere(shape: ModelShape, id: string): Record<string, unknown> {
  if (shape.key === undefined) {
    throw new Error(`table "${shape.name}" has no single-column key to address a row by`);
  }
  return { [shape.key.field]: columnValue(shape.key, id) };
}

/** A patch keyed by SQL name, as the client's field keys. An unknown name stays for OKModel to refuse. */
function fieldsOf(shape: ModelShape, patch: Readonly<Record<string, unknown>>) {
  return Object.fromEntries(
    Object.entries(patch).map(([name, value]) => {
      const column = shape.columns.find((c) => c.name === name);
      return [column?.field ?? name, columnValue(column, value)];
    }),
  );
}

/** Thrown inside a preview's transaction so nothing commits. */
class Rollback extends Error {}

/**
 * Update the row `id`, or insert one when `id` is absent. A preview runs the same
 * statement in a transaction and rolls it back.
 *
 * @param target - Table
 * @param options - Access, key, patch by SQL name, preview flag
 */
export async function writeModelRow(
  target: ModelTable,
  options: ModelAccess & {
    readonly id?: string | undefined;
    readonly patch: Readonly<Record<string, unknown>>;
    readonly dryRun?: boolean;
  },
): Promise<void> {
  const { shape } = target;
  const values = fieldsOf(shape, options.patch);
  let rowTenant: string | undefined;
  const tenant = tenantColumn(target);
  if (options.id === undefined) {
    if (shape.key !== undefined && !shape.key.hasDefault && !(shape.key.field in values)) {
      throw new Error(`sql insert requires ${shape.key.name} in the patch`);
    }
    // The scope sets the tenant key, so a key named in the patch picks the scope.
    if (tenant !== undefined && values[tenant.field] !== undefined) {
      rowTenant = String(values[tenant.field]);
      if (options.tenant !== undefined && options.tenant !== rowTenant) {
        throw new Error(`the patch names tenant "${rowTenant}", not the selected one`);
      }
      delete values[tenant.field];
    }
  }
  const run = async (table: TableClient): Promise<void> => {
    if (options.id === undefined) await table.insert(values);
    else await table.update({ where: keyWhere(shape, options.id), set: values });
  };
  try {
    const client = await clientFor(target, options, rowTenant);
    if (options.dryRun !== true) return await run(client[shape.client] as TableClient);
    await client.tx(async (tx) => {
      await run(tx[shape.client] as TableClient);
      throw new Rollback();
    });
  } catch (error) {
    if (error instanceof Rollback) return;
    if (options.viewAs !== undefined || !isRoleRefusal(error)) throw error;
    await writeSql(target, options);
  }
}

/** The raw write of an `rlsTenancy` table on the `oke_console` connection. */
async function writeSql(
  target: ModelTable,
  options: {
    readonly id?: string | undefined;
    readonly patch: Readonly<Record<string, unknown>>;
    readonly dryRun?: boolean;
  },
): Promise<void> {
  const { shape } = target;
  const names = Object.keys(options.patch);
  const unknown = names.find((name) => !shape.columns.some((c) => c.name === name));
  if (unknown !== undefined) throw new Error(`table "${shape.name}" has no column "${unknown}"`);
  const params = names.map((name) => options.patch[name]);
  const statement =
    options.id === undefined
      ? `INSERT INTO ${quote(shape.name)} (${names.map(quote).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`
      : `UPDATE ${quote(shape.name)} SET ${names.map((n) => `${quote(n)} = ?`).join(", ")} WHERE ${quote(shape.key!.name)} = ?`;
  if (options.id !== undefined) params.push(options.id);
  try {
    await operatorSql(target, true, async (run) => {
      await run(statement, params);
      if (options.dryRun === true) throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

/**
 * Delete rows by key.
 *
 * @param target - Table
 * @param ids - Key values
 * @param access - Operator or principal
 * @returns How many ids were sent
 */
export async function deleteModelRows(
  target: ModelTable,
  ids: readonly string[],
  access: ModelAccess,
): Promise<number> {
  const { shape } = target;
  let deleted = 0;
  for (const id of ids) {
    try {
      const client = await clientFor(target, access);
      await (client[shape.client] as TableClient).delete({ where: keyWhere(shape, id) });
    } catch (error) {
      if (access.viewAs !== undefined || !isRoleRefusal(error)) throw error;
      const statement = `DELETE FROM ${quote(shape.name)} WHERE ${quote(shape.key!.name)} = ?`;
      await operatorSql(target, false, (run) => run(statement, [id]));
    }
    deleted++;
  }
  return deleted;
}
