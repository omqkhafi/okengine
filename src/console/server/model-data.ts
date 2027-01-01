/**
 * The Console data browser on an OKModel `store.sql`.
 *
 * Tables are read and written through the OKModel client, with column facts from
 * the same schema facts `validators(app)` reads. No path writes SQL by hand.
 *
 * On postgres the Console has two logins of its own:
 *
 * - **Reads** (`VIEWER_DATABASE_URL`, `oke_viewer`): `readOnly`, signed as the operator with
 *   `console:store.sql:read`, every tenant or the selected one. **View as** is the same login
 *   signed as the assumed principal, inside its tenant.
 * - **Edits** (`CONSOLE_DATABASE_URL`, `oke_console`): each transaction sets the role
 *   `oke_app`, always inside the row's tenant, so row-level security applies to an edit.
 *   An edit while viewing as a principal runs on the app login, as that principal's flow would.
 *   A write typed into the SQL box runs on this login too, through `writeSql()`.
 *
 * PGlite has no roles: the store's own client serves both.
 */
import type { SqlStoreDecl } from "../../elements/store/declare.ts";
import { PII_MASK } from "../../elements/store/classify.ts";
import { scopeModelClient, type StoreModelClient } from "../../elements/store/okmodel.ts";
import { isOkModelSchema, type OkModelSchemaLike } from "../../elements/store/okmodel-schema.ts";
import type { StoreRuntime } from "../../elements/store/runtime.ts";
import { OKE_DB_ROLES, OKE_DB_URL_ENV } from "../../drivers/pg-roles.ts";
import { throwOke } from "../../kernel/errors.ts";
import { newId } from "../../kernel/new-id.ts";
import { identityOf, type Principal } from "../../kernel/principal.ts";
import type { ResourceRef } from "../../manifest/types.ts";
import { classifySql, sqlTokens, type SqlClass } from "../sql-statement.ts";
import { consoleDatabaseUrl, viewerDatabaseUrl } from "./console-db.ts";
import { personalColumns } from "./personal.ts";
import { traceSql, type SqlTrace, type TracedTable } from "./sql-trace.ts";
import { statementError } from "./statement-error.ts";
import { holdsStoreWrite, STORE_WRITE_SCOPE, StoreRefusal } from "./store-refusal.ts";

/** Why the operator's cross-tenant clients are unscoped (on the OKModel call record). */
const BROWSE_REASON = "console: browse";
const SQL_REASON = "console: sql";

/** The operator scopes `access()` policies open reads and writes to. */
const READ_SCOPE = "console:store.sql:read";

/** Rows the SQL console returns at most. */
export const SQL_CONSOLE_ROWS = 500;

/** One column, as the schema facts describe it. */
interface ModelColumn {
  /** SQL name: what the Manifest, the UI and a patch use. */
  readonly name: string;
  /** Field key on the OKModel client. */
  readonly field: string;
  readonly type: string;
  readonly hidden: boolean;
  /** `.sensitive()`: personal data. */
  readonly sensitive: boolean;
  readonly primaryKey: boolean;
  readonly hasDefault: boolean;
  readonly nullable: boolean;
  /** What the client takes when it is not a string: `"number"`, `"bigint"`, `"date"`. */
  readonly as: string | undefined;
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
  /** The columns the table's `grants.reporting` names, when it lists them. */
  readonly viewerColumns: ReadonlySet<string> | undefined;
  /** The schema's tenancy filters it: not a `global()` table, and it has the key. */
  readonly tenantColumn: ModelColumn | undefined;
  /** The table declares row policies, which apply to the Console's reads too. */
  readonly policies: boolean;
}

/** What `schema().tables` carries about one table. */
interface TableEntry {
  readonly name: string;
  readonly options?: {
    readonly tenancy?: object;
    readonly policies?: unknown;
    readonly grants?: { readonly reporting?: { readonly select?: readonly string[] } | unknown };
  };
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
  /** The scopes the operator's session holds. */
  readonly scopes?: readonly string[] | undefined;
}

/** Table calls the Console makes. */
interface TableClient {
  find(options: object): Promise<Record<string, unknown>[]>;
  insert(row: object, options: object): Promise<unknown>;
  update(options: object): Promise<{ readonly count: number }>;
  delete(options: object): Promise<{ readonly count: number }>;
}

type Client = Record<string, unknown> & {
  tx<R>(fn: (tx: Record<string, unknown>) => Promise<R>): Promise<R>;
  readSql(
    text: string,
    options: { readonly limit: number },
  ): Promise<{
    readonly columns: readonly string[];
    readonly rows: readonly (readonly (string | null)[])[];
    readonly truncated: boolean;
  }>;
  writeSql(
    text: string,
    options: { readonly reason: string; readonly preview: boolean; readonly limit: number },
  ): Promise<{
    readonly affected: number;
    readonly columns: readonly string[];
    readonly rows: readonly (readonly (string | null)[])[];
    readonly truncated: boolean;
  }>;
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
  const { schemaTables } = await import("okmodel/validate");
  const facts = await schemaFactsInProcess(schema);
  const declared = schemaTables(
    schema as unknown as Parameters<typeof schemaTables>[0],
  ) as Readonly<
    Record<
      string,
      {
        readonly fields: Readonly<Record<string, { readonly as?: string; readonly time?: string }>>;
      }
    >
  >;
  const entries = new Map((schema.tables as readonly TableEntry[]).map((t) => [t.name, t]));
  return new Map(
    facts.tables.map((table) => {
      const fields = declared[table.declared ?? table.name]?.fields;
      const columns = table.columns.map((c) => ({
        name: c.name,
        field: c.field ?? c.name,
        type: c.type,
        hidden: c.hidden === true,
        sensitive: c.sensitive === true,
        primaryKey: c.primaryKey,
        hasDefault: c.hasDefault,
        nullable: c.nullable,
        as: fields?.[c.field ?? c.name]?.time ?? fields?.[c.field ?? c.name]?.as,
      }));
      // Column tenancy puts the tenant column in the primary key; the scope supplies it.
      const tenant = schema.tenancy?.key;
      const keys = columns.filter((c) => c.primaryKey && c.field !== tenant);
      const key = keys.length === 1 ? keys[0] : columns.find((c) => c.name === "id");
      const options = (entries.get(table.declared ?? table.name) ?? entries.get(table.name))
        ?.options;
      const granted = (options?.grants?.reporting as { select?: readonly string[] } | undefined)
        ?.select;
      return [
        table.name,
        {
          name: table.name,
          client: table.declared ?? table.name,
          columns,
          key,
          viewerColumns: granted === undefined ? undefined : new Set(granted),
          tenantColumn:
            options?.tenancy === undefined ? columns.find((c) => c.field === tenant) : undefined,
          policies: options?.policies !== undefined,
        },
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

/**
 * The personal columns of one table: what the grid masks, the badge lists and the
 * masked-patch guard protects.
 *
 * @param target - Table
 */
export function personalOf(target: ModelTable): ReadonlySet<string> {
  return tablePersonal(target.decl, target.shape);
}

function tablePersonal(decl: SqlStoreDecl, shape: ModelShape): ReadonlySet<string> {
  return personalColumns({
    table: shape.name,
    declared: shape.client,
    columns: shape.columns,
    classify: decl.classify,
  });
}

/**
 * Every table of an OKModel store with the personal columns a read can return, by SQL
 * name. A `.hidden()` column is never returned, so it is not in them.
 *
 * @param decl - OKModel store
 */
export async function personalTables(
  decl: ModelTable["decl"],
): Promise<ReadonlyMap<string, TracedTable>> {
  const namespaces = new Map(
    (decl.schema.tables as readonly TableEntry[]).map((t) => [
      t.name,
      (t.options as { readonly namespace?: string } | undefined)?.namespace,
    ]),
  );
  return new Map(
    [...(await shapesOf(decl.schema)).values()].map((shape) => {
      const personal = new Set(tablePersonal(decl, shape));
      for (const column of shape.columns) {
        if (column.hidden) personal.delete(column.name);
      }
      const space = namespaces.get(shape.client) ?? namespaces.get(shape.name);
      const columns = new Set(shape.columns.map((column) => column.name));
      return [shape.name, { schema: space, columns, personal }];
    }),
  );
}

/**
 * Rows with the values of `personal` columns replaced by the mask.
 *
 * @param rows - Rows keyed by column name
 * @param personal - Personal column names
 */
export function maskPersonal(
  rows: readonly Record<string, unknown>[],
  personal: ReadonlySet<string>,
): Record<string, unknown>[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([name, value]) => [name, personal.has(name) ? PII_MASK : value]),
    ),
  );
}

/** True when the store is on postgres, so the Console's own logins serve it. */
function onPostgres(runtime: StoreRuntime, decl: SqlStoreDecl): boolean {
  return runtime.modelUrl(decl.name) !== undefined;
}

/** The viewer's root client. It never falls back to a login that skips policies. */
async function viewerRoot(runtime: StoreRuntime, decl: SqlStoreDecl): Promise<StoreModelClient> {
  const url = viewerDatabaseUrl();
  if (url === undefined) {
    throwOke("STORE_CONSOLE_VIEWER_URL_MISSING", {
      url: OKE_DB_URL_ENV.viewer,
      viewer: OKE_DB_ROLES.viewer,
    });
  }
  return runtime.consoleClient(decl.name, url, "viewer");
}

/** The editor's root client: `oke_console`, with the app's role in each transaction. */
async function editorRoot(runtime: StoreRuntime, decl: SqlStoreDecl): Promise<StoreModelClient> {
  const url = consoleDatabaseUrl();
  if (url === undefined) {
    throwOke("STORE_CONSOLE_URL_MISSING", {
      url: OKE_DB_URL_ENV.console,
      console: OKE_DB_ROLES.console,
      app: OKE_DB_ROLES.app,
    });
  }
  return runtime.consoleClient(decl.name, url, "editor");
}

/** The store's own client, for PGlite. */
async function ownRoot(runtime: StoreRuntime, decl: SqlStoreDecl): Promise<StoreModelClient> {
  await runtime.startModels();
  return runtime.model(decl.name)!;
}

/**
 * The operator, signed with the store scopes alone: `access()` opens rows to these exact
 * scopes, and the session's `console:*` would not match them.
 *
 * @param access - Who is asking
 * @param tenant - Tenant worked in, or `null` for every tenant
 * @param write - Sign the write scope too, when the operator holds it
 */
function operatorPrincipal(access: ModelAccess, tenant: string | null, write: boolean): Principal {
  const scopes =
    write && holdsStoreWrite(access.scopes) ? [READ_SCOPE, STORE_WRITE_SCOPE] : [READ_SCOPE];
  const facts = { userId: null, operatorId: access.operator ?? "operator:console", scopes };
  return identityOf("console", newId(), tenant, facts);
}

/** The assumed identity, with the operator behind it. */
function viewPrincipal(access: ModelAccess, viewAs: ModelViewAs): Principal {
  const facts = { userId: viewAs.user, operatorId: null, scopes: viewAs.scopes };
  return {
    ...identityOf("console", newId(), viewAs.tenant, facts),
    actor: access.operator ?? "operator:console",
  };
}

/**
 * The client the Console's engine pages read on: the viewer login signed as the
 * operator, across tenants. On PGlite, the store's own client.
 *
 * @param runtime - Store runtime
 * @param decl - OKModel store
 * @param access - Who is asking
 */
export async function operatorReadClient(
  runtime: StoreRuntime,
  decl: ModelTable["decl"],
  access: ModelAccess,
): Promise<object> {
  const root = onPostgres(runtime, decl)
    ? await viewerRoot(runtime, decl)
    : await ownRoot(runtime, decl);
  return scopeModelClient(root, decl.schema, operatorPrincipal(access, null, false), BROWSE_REASON);
}

/** The client a browse reads on. */
async function readClient(target: ModelTable, access: ModelAccess): Promise<Client> {
  const { runtime, decl } = target;
  const viewAs = access.viewAs;
  const postgres = onPostgres(runtime, decl);
  if (viewAs !== undefined) {
    const principal = viewPrincipal(access, viewAs);
    if (!postgres) {
      await runtime.startModels();
      // The derivation a flow run gets; the Console holds no capability token to check.
      return runtime.modelClient(decl, principal, () => {}) as unknown as Client;
    }
    const root = await viewerRoot(runtime, decl);
    return scopeModelClient(root, decl.schema, principal) as unknown as Client;
  }
  const root = postgres ? await viewerRoot(runtime, decl) : await ownRoot(runtime, decl);
  // One column can name the selected tenant; composite tenancy reads them all.
  const tenant = decl.schema.tenancy?.strategy === "composite" ? null : (access.tenant ?? null);
  return scopeModelClient(
    root,
    decl.schema,
    operatorPrincipal(access, tenant, false),
    tenant === null ? BROWSE_REASON : undefined,
  ) as unknown as Client;
}

/**
 * The client an edit writes on, inside `tenant`. `null` is a table no tenant owns, or
 * composite tenancy, which one id cannot scope.
 */
async function writeClient(
  target: ModelTable,
  access: ModelAccess,
  tenant: string | null,
): Promise<Client> {
  const { runtime, decl, shape } = target;
  if (access.viewAs !== undefined) {
    await runtime.startModels();
    const principal = viewPrincipal(access, access.viewAs);
    return runtime.modelClient(decl, principal, () => {}) as unknown as Client;
  }
  const root = onPostgres(runtime, decl)
    ? await editorRoot(runtime, decl)
    : await ownRoot(runtime, decl);
  const composite = decl.schema.tenancy?.strategy === "composite";
  return scopeModelClient(
    root,
    decl.schema,
    operatorPrincipal(access, tenant, true),
    composite && shape.tenantColumn !== undefined ? "console: edit" : undefined,
  ) as unknown as Client;
}

/** A write that the policies, the tenant or the key left with nothing to change. */
export class NoRowChanged extends Error {
  constructor() {
    super("no row was changed: there is no such row here, or a row policy refused the write");
    this.name = "NoRowChanged";
  }
}

/**
 * Rows of one table: the columns the reader may see, by SQL name, PII masked unless revealed.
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
  const { shape, decl, runtime } = target;
  const granted = onPostgres(runtime, decl) ? shape.viewerColumns : undefined;
  const visible = shape.columns.filter(
    (c) => !c.hidden && (granted === undefined || granted.has(c.name)),
  );
  const where = options.id !== undefined ? keyWhere(shape, options.id) : undefined;
  const client = await readClient(target, options);
  const found = await (client[shape.client] as TableClient).find({
    limit: options.limit,
    ...(granted !== undefined ? { select: visible.map((c) => c.field) } : {}),
    ...(where !== undefined ? { where } : {}),
  });
  // JSON has no BigInt: it travels as text, and `columnValue` reads it back.
  const cell = (value: unknown) => (typeof value === "bigint" ? value.toString() : value);
  const rows = found.map((row) =>
    Object.fromEntries(visible.map((c) => [c.name, cell(row[c.field])])),
  );
  return options.revealPii === true ? rows : maskPersonal(rows, personalOf(target));
}

/** True when the app's own row policies decide which rows a browse shows. */
export function hasRowPolicies(target: ModelTable): boolean {
  return target.shape.policies && onPostgres(target.runtime, target.decl);
}

/**
 * The tenant an edit works in: the selected one, the one the patch names, or the row's own,
 * read with the viewer first (`unscoped()` cannot write under row-level security).
 */
async function tenantOfWrite(
  target: ModelTable,
  access: ModelAccess,
  id: string | undefined,
  named: string | undefined,
): Promise<string | null> {
  const column = target.shape.tenantColumn;
  if (access.viewAs !== undefined) return access.viewAs.tenant;
  if (column === undefined || target.decl.schema.tenancy?.strategy === "composite") return null;
  const known = access.tenant ?? named;
  if (known !== undefined) return known;
  if (id === undefined) {
    throw new Error(`select a tenant, or name ${column.name} in the patch`);
  }
  const client = await readClient(target, access);
  const rows = await (client[target.shape.client] as TableClient).find({
    select: [column.field],
    where: keyWhere(target.shape, id),
    limit: 2,
  });
  if (rows.length === 0) throw new NoRowChanged();
  if (rows.length > 1) throw new Error(`more than one tenant has "${id}": select one`);
  return String(rows[0]![column.field]);
}

/** A form value as the column type takes it: OKModel does not coerce text. */
function columnValue(column: ModelColumn | undefined, value: unknown): unknown {
  if (column === undefined || typeof value !== "string") return value;
  const { type } = column;
  if (type === "text" || /^(var)?char/.test(type)) return value;
  if (value === "" && column.nullable) return null;
  if (column.as === "date") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date;
  }
  if (column.as === "bigint") return /^-?\d+$/.test(value) ? BigInt(value) : value;
  if (column.as === "number" || /^(integer|smallint|real|double precision)$/.test(type)) {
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
 * @throws {NoRowChanged} when the update matched no row the writer may change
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
  const tenantColumn = shape.tenantColumn;
  let named: string | undefined;
  if (options.id === undefined) {
    if (shape.key !== undefined && !shape.key.hasDefault && !(shape.key.field in values)) {
      throw new Error(`sql insert requires ${shape.key.name} in the patch`);
    }
    // The scope sets the tenant key, so a key named in the patch picks the scope.
    if (tenantColumn !== undefined && values[tenantColumn.field] !== undefined) {
      named = String(values[tenantColumn.field]);
      if (options.tenant !== undefined && options.tenant !== named) {
        throw new Error(`the patch names tenant "${named}", not the selected one`);
      }
      delete values[tenantColumn.field];
    }
  }
  const tenant = await tenantOfWrite(target, options, options.id, named);
  const run = async (table: TableClient): Promise<void> => {
    // `returning: false`: a read policy that hides the new row must not fail the insert.
    if (options.id === undefined) await table.insert(values, { returning: false });
    else {
      const { count } = await table.update({ where: keyWhere(shape, options.id), set: values });
      if (count === 0) throw new NoRowChanged();
    }
  };
  const client = await writeClient(target, options, tenant);
  if (options.dryRun !== true) return await run(client[shape.client] as TableClient);
  try {
    await client.tx(async (tx) => {
      await run(tx[shape.client] as TableClient);
      throw new Rollback();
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
 * @returns How many rows were deleted
 * @throws {NoRowChanged} when none of the keys named a row the writer may delete
 */
export async function deleteModelRows(
  target: ModelTable,
  ids: readonly string[],
  access: ModelAccess,
): Promise<number> {
  const { shape } = target;
  let deleted = 0;
  for (const id of ids) {
    let tenant: string | null;
    try {
      tenant = await tenantOfWrite(target, access, id, undefined);
    } catch (error) {
      if (error instanceof NoRowChanged) continue;
      throw error;
    }
    const client = await writeClient(target, access, tenant);
    const result = await (client[shape.client] as TableClient).delete({
      where: keyWhere(shape, id),
    });
    deleted += result.count;
  }
  if (ids.length > 0 && deleted === 0) throw new NoRowChanged();
  return deleted;
}

/** Tables with hidden columns that `text` names, for the refusal of `select *`. */
async function hiddenColumnHint(decl: ModelTable["decl"], text: string): Promise<string> {
  const hints: string[] = [];
  for (const shape of (await shapesOf(decl.schema)).values()) {
    const hidden = shape.columns.filter((c) => c.hidden).map((c) => c.name);
    if (hidden.length === 0 || !new RegExp(`\\b${shape.name}\\b`, "i").test(text)) continue;
    hints.push(`${shape.name} has hidden columns (${hidden.join(", ")})`);
  }
  return hints.length === 0 ? "" : `. ${hints.join("; ")}: name the columns you select`;
}

/**
 * `readSql()` refuses `EXPLAIN`: it runs in a `READ ONLY` transaction on the viewer login.
 * One statement only, so nothing can follow a `COMMIT`.
 */
async function explain(text: string): Promise<Record<string, unknown>[]> {
  if (text.includes(";")) throw new Error("EXPLAIN takes one statement, without ;");
  const sql = new Bun.SQL(viewerDatabaseUrl()!, { max: 1, connectionTimeout: 10 });
  try {
    return await sql.begin("read only", async (tx) => [
      ...((await tx.unsafe(text)) as Record<string, unknown>[]),
    ]);
  } finally {
    await sql.close();
  }
}

/** Cells by column name. A join can repeat one; a later one is numbered so none is lost. */
function namedRows(result: {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly (string | null)[])[];
}): Record<string, unknown>[] {
  const seen = new Map<string, number>();
  const names = result.columns.map((name) => {
    const nth = (seen.get(name) ?? 0) + 1;
    seen.set(name, nth);
    return nth === 1 ? name : `${name}_${nth}`;
  });
  return result.rows.map((cells) => Object.fromEntries(names.map((n, i) => [n, cells[i]])));
}

/** The cells of a SQL box result, masked where the text puts personal data. */
function maskedResult(
  result: Parameters<typeof namedRows>[0],
  trace: SqlTrace | undefined,
): { readonly rows: Record<string, unknown>[]; readonly untraced?: true } {
  // Revealed: nothing to mask.
  if (trace === undefined) return { rows: namedRows(result) };
  const mask = trace.traced ? trace.mask(result.columns) : undefined;
  const rows = result.rows.map((cells) =>
    cells.map((cell, i) => (mask === undefined || mask[i] ? PII_MASK : cell)),
  );
  return {
    rows: namedRows({ columns: result.columns, rows }),
    ...(mask !== undefined || rows.length === 0 ? {} : { untraced: true as const }),
  };
}

/** What a read in the SQL console returns. */
export interface ModelSqlRead {
  readonly rows: Record<string, unknown>[];
  /** The statement had more rows than {@link SQL_CONSOLE_ROWS}. */
  readonly truncated: boolean;
  /** The text could not be traced to its columns, so every value is masked. */
  readonly untraced?: true;
}

/**
 * One read statement of the SQL console on a postgres OKModel store: `readSql()` on the viewer
 * login, read-only, across every tenant, or as the assumed principal. Cells are text, and
 * personal data is masked by what the text reads (`readSql()` does not mask).
 *
 * @param runtime - Store runtime
 * @param decl - OKModel store
 * @param text - One statement
 * @param access - Operator or principal, and reveal
 */
export async function readModelSql(
  runtime: StoreRuntime,
  decl: ModelTable["decl"],
  text: string,
  access: ModelAccess & { readonly revealPii?: boolean },
): Promise<ModelSqlRead> {
  try {
    const root = await viewerRoot(runtime, decl);
    const viewAs = access.viewAs;
    const client = (viewAs !== undefined
      ? scopeModelClient(root, decl.schema, viewPrincipal(access, viewAs))
      : scopeModelClient(
          root,
          decl.schema,
          operatorPrincipal(access, null, false),
          SQL_REASON,
        )) as unknown as Client;
    // `readSql()` refuses `EXPLAIN`. A plan holds no row.
    if (classifySql(text).command === "EXPLAIN") {
      return { rows: await explain(text), truncated: false };
    }
    const result = await client.readSql(text, { limit: SQL_CONSOLE_ROWS });
    const trace =
      access.revealPii === true ? undefined : traceSql(text, await personalTables(decl));
    return { ...maskedResult(result, trace), truncated: result.truncated };
  } catch (error) {
    const message = statementError(error);
    const hint = /permission denied/i.test(message) ? await hiddenColumnHint(decl, text) : "";
    throw new Error(`${message}${hint}`, { cause: error });
  }
}

/**
 * `RETURNING` runs as the app role, which may read a `.hidden()` column the SQL box refuses to
 * show, and `*` or an alias gets past a filter on names. So a text with a `RETURNING` anywhere
 * that names a table with hidden columns is refused.
 */
async function refuseHiddenReturning(decl: ModelTable["decl"], text: string): Promise<void> {
  const names = new Set<string>();
  let returning = false;
  for (const token of sqlTokens(text)) {
    if (token.kind !== "word" && token.kind !== "ident") continue;
    if (token.kind === "word" && token.text === "returning") returning = true;
    names.add(token.text.toLowerCase());
  }
  if (!returning) return;
  const found: string[] = [];
  for (const shape of (await shapesOf(decl.schema)).values()) {
    const hidden = shape.columns.filter((c) => c.hidden).map((c) => c.name);
    if (hidden.length === 0 || !names.has(shape.name.toLowerCase())) continue;
    found.push(`${shape.name} (${hidden.join(", ")})`);
  }
  if (found.length === 0) return;
  const detail = found.join("; ");
  throw new StoreRefusal(
    "sqlHidden",
    `RETURNING could show hidden columns. Run the write without it. Hidden: ${detail}`,
    detail,
  );
}

/**
 * True when a typed write names a table of the schema that no tenant owns. The text
 * cannot be filtered by tenant, so under column or composite tenancy only such a
 * write runs.
 *
 * @param decl - OKModel store
 * @param target - The table the text writes
 */
export async function isSharedTarget(
  decl: ModelTable["decl"],
  target: NonNullable<SqlClass["target"]>,
): Promise<boolean> {
  const shape = (await shapesOf(decl.schema)).get(target.name);
  if (shape === undefined || shape.tenantColumn !== undefined) return false;
  const table = (await personalTables(decl)).get(target.name)!;
  return target.schema === undefined || target.schema === (table.schema ?? "public");
}

/** What a write in the SQL console returns. */
export interface ModelSqlWrite extends ModelSqlRead {
  /** Rows the statement changed, or would change. */
  readonly affected: number;
}

/**
 * One write of the SQL console: `writeSql()` on the editor login, as the app role, signed for
 * the operator with the write scope. It runs inside the selected tenant, or, for a table no
 * tenant owns under column or composite tenancy, through `unscoped(reason)`. A preview is
 * rolled back.
 *
 * @param runtime - Store runtime
 * @param decl - OKModel store on postgres. Under column or composite tenancy the caller
 *   has checked {@link isSharedTarget}
 * @param text - One `INSERT`, `UPDATE`, `DELETE` or `MERGE`
 * @param options - Operator, tenant, the text's target, reason, preview and reveal
 */
export async function writeModelSql(
  runtime: StoreRuntime,
  decl: ModelTable["decl"],
  text: string,
  options: ModelAccess & {
    readonly target: SqlClass["target"];
    readonly reason: string;
    readonly preview: boolean;
    readonly revealPii?: boolean;
  },
): Promise<ModelSqlWrite> {
  await refuseHiddenReturning(decl, text);
  try {
    const root = await editorRoot(runtime, decl);
    const strategy = decl.schema.tenancy?.strategy;
    const shared = strategy !== undefined && strategy !== "rls";
    const tenant = strategy === "rls" ? (options.tenant ?? null) : null;
    const client = scopeModelClient(
      root,
      decl.schema,
      operatorPrincipal(options, tenant, true),
      shared ? options.reason : undefined,
    ) as unknown as Client;
    const result = await client.writeSql(text, {
      reason: options.reason,
      preview: options.preview,
      limit: SQL_CONSOLE_ROWS,
    });
    const trace =
      options.revealPii === true ? undefined : traceSql(text, await personalTables(decl));
    return {
      affected: result.affected,
      ...maskedResult(result, trace),
      truncated: result.truncated,
    };
  } catch (error) {
    throw new Error(statementError(error), { cause: error });
  }
}
