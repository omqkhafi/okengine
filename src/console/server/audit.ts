/**
 * The Console's reads of the audit log (`audit()` of `okengine/audit`): newest
 * first, by id, through the viewer login with `console:store.sql:read`.
 */
import { and, gte, lt, lte, or } from "okmodel/pg";

import type { SqlStoreDecl } from "../../elements/store/declare.ts";
import {
  auditedTablesOf,
  isOkModelSchema,
  type OkModelSchemaLike,
} from "../../elements/store/okmodel-schema.ts";
import type { StoreRuntime } from "../../elements/store/runtime.ts";
import type { ResourceRef } from "../../manifest/types.ts";
import { maskPersonal, modelTable, operatorReadClient, personalTables } from "./model-data.ts";

/** Rows of one page. */
export const AUDIT_PAGE = 50;

/** One change of one row. */
export interface AuditEntry {
  readonly id: string;
  /** ISO time. */
  readonly at: string;
  readonly tenant: string | null;
  readonly principal: string;
  readonly kind: string | null;
  readonly actor: string | null;
  readonly surface: string | null;
  readonly request: string | null;
  readonly login: string;
  readonly table: string;
  readonly op: "insert" | "update" | "delete";
  readonly rowKey: string;
  /** The row, or for an update the changed columns as `[before, after]`. */
  readonly changes: Record<string, unknown>;
}

/** What narrows the list. Every field is optional. */
export interface AuditFilters {
  /** `sql:<store>`, when more than one store has a log. */
  readonly ref?: string | undefined;
  readonly table?: string | undefined;
  readonly rowKey?: string | undefined;
  /** Principal or actor. */
  readonly person?: string | undefined;
  readonly tenant?: string | undefined;
  readonly op?: AuditEntry["op"] | undefined;
  /** ISO time, inclusive. */
  readonly from?: string | undefined;
  /** ISO time, inclusive. */
  readonly to?: string | undefined;
  /** Only rows older than this id: the next page. */
  readonly before?: string | undefined;
}

/** One page, or `enabled: false` when no schema carries a log. */
export interface AuditPage {
  readonly enabled: boolean;
  /** SQL names of the recorded tables. */
  readonly tables: readonly string[];
  readonly entries: readonly AuditEntry[];
  /** `before` of the next page. */
  readonly next?: string;
}

type Decl = SqlStoreDecl & { readonly schema: OkModelSchemaLike };

/** The first store whose schema carries a log, or the one `ref` names. */
function auditStore(runtime: StoreRuntime, ref: string | undefined): Decl | undefined {
  for (const [key, decl] of runtime.declarations ?? []) {
    if (ref !== undefined && key !== ref) continue;
    if (decl.facet !== "sql" || !isOkModelSchema(decl.schema)) continue;
    if (auditedTablesOf(decl.schema) !== undefined) return decl as Decl;
  }
  return undefined;
}

/** SQL names of the tables a store's log records. */
async function recorded(decl: Decl): Promise<string[]> {
  const { schemaFactsInProcess } = await import("../../schema-facts/describe.ts");
  const declared = new Set(auditedTablesOf(decl.schema));
  const facts = await schemaFactsInProcess(decl.schema);
  return facts.tables.filter((t) => declared.has(t.declared ?? t.name)).map((t) => t.name);
}

/** `where` of one page. */
function whereOf(filters: AuditFilters): object | undefined {
  const parts: object[] = [];
  const { table, rowKey, person, tenant, op, from, to, before } = filters;
  if (table !== undefined) parts.push({ tableName: table });
  if (rowKey !== undefined) parts.push({ rowKey });
  if (tenant !== undefined) parts.push({ tenant });
  if (op !== undefined) parts.push({ op });
  if (person !== undefined) parts.push(or([{ principal: person }, { actor: person }]));
  if (from !== undefined) parts.push({ at: gte(from) });
  if (to !== undefined) parts.push({ at: lte(to) });
  if (before !== undefined) parts.push({ id: lt(before) });
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0] : and(parts as Parameters<typeof and>[0]);
}

/**
 * One page of the audit log, newest first. Values of personal columns are masked
 * unless revealed (the log itself never holds a `.sensitive()` value).
 *
 * @param runtime - Store runtime
 * @param filters - What narrows the list
 * @param access - The operator, and reveal
 */
export async function readAuditLog(
  runtime: StoreRuntime,
  filters: AuditFilters,
  access: {
    readonly operator: string;
    readonly revealPii?: boolean;
    readonly limit?: number;
  },
): Promise<AuditPage> {
  const decl = auditStore(runtime, filters.ref);
  if (decl === undefined) return { enabled: false, tables: [], entries: [] };
  const limit = access.limit ?? AUDIT_PAGE;
  const client = (await operatorReadClient(runtime, decl, { operator: access.operator })) as {
    oke_audit: { find(options: object): Promise<Record<string, unknown>[]> };
  };
  const where = whereOf(filters);
  // One row more says whether there is a next page.
  const found = await client.oke_audit.find({
    ...(where !== undefined ? { where } : {}),
    orderBy: { id: "desc" },
    limit: limit + 1,
  });
  const tables = await personalTables(decl);
  const entries = found.slice(0, limit).map((row): AuditEntry => {
    const table = String(row["tableName"]);
    const raw = row["changes"] as Record<string, unknown>;
    const personal = tables.get(table)?.personal;
    const [changes] =
      access.revealPii === true || personal === undefined ? [raw] : maskPersonal([raw], personal);
    return {
      id: String(row["id"]),
      at: new Date(row["at"] as string | Date).toISOString(),
      tenant: (row["tenant"] as string | null) ?? null,
      principal: String(row["principal"]),
      kind: (row["kind"] as string | null) ?? null,
      actor: (row["actor"] as string | null) ?? null,
      surface: (row["surface"] as string | null) ?? null,
      request: (row["request"] as string | null) ?? null,
      login: String(row["login"]),
      table,
      op: row["op"] as AuditEntry["op"],
      rowKey: String(row["rowKey"]),
      changes: changes!,
    };
  });
  return {
    enabled: true,
    tables: await recorded(decl),
    entries,
    ...(found.length > limit ? { next: entries.at(-1)!.id } : {}),
  };
}

/**
 * The history of one row of the data browser: the same list for its table, key
 * and tenant. The key and tenant are read off the row, as the schema names them.
 *
 * @param runtime - Store runtime
 * @param target - `sql:<store>`, SQL table name, the row by SQL name, and the selected tenant
 * @param access - The operator, reveal, and the next page
 * @returns `enabled: false` when the table is not recorded or the row has no single key
 */
export async function readRowHistory(
  runtime: StoreRuntime,
  target: {
    readonly ref: ResourceRef;
    readonly table: string;
    readonly row: Readonly<Record<string, unknown>>;
    readonly tenant?: string | undefined;
  },
  access: {
    readonly operator: string;
    readonly revealPii?: boolean;
    readonly before?: string | undefined;
  },
): Promise<AuditPage> {
  const none: AuditPage = { enabled: false, tables: [], entries: [] };
  const decl = auditStore(runtime, target.ref);
  if (decl === undefined || !(await recorded(decl)).includes(target.table)) return none;
  const shape = (await modelTable(runtime, target.ref, target.table))?.shape;
  const key = shape?.key === undefined ? undefined : target.row[shape.key.name];
  if (key === undefined || key === null) return none;
  const column = shape!.tenantColumn;
  const own = column === undefined ? undefined : target.row[column.name];
  const tenant = own === undefined || own === null ? target.tenant : String(own);
  return readAuditLog(
    runtime,
    {
      ref: target.ref,
      table: target.table,
      rowKey: String(key),
      ...(tenant !== undefined ? { tenant } : {}),
      ...(access.before !== undefined ? { before: access.before } : {}),
    },
    access,
  );
}
