/**
 * `okengine/audit` — who changed which row, and when.
 *
 * ```ts
 * const tables = [invoices, plans, lines];
 * const trail = audit(session, tables, { keep: "13 months", reveal: { invoices: ["mail"] } });
 * export const app = schema({
 *   tables: [...okeTables, ...trail.tables, ...tables],
 *   functions: trail.functions,
 *   triggers: trail.triggers,
 *   tenancy,
 *   session,
 * });
 * ```
 *
 * Everything it returns is a plain OKModel declaration: `okm generate` prints the
 * table, the triggers and the functions, and nothing is added at run time. The
 * runtime only deletes rows older than `keep` (`audit-prune.ts`).
 *
 * Its own subpath: it imports `okmodel`, which the kernel and edge graphs never do.
 */
import {
  fn,
  trigger,
  triggerType,
  type DependsOn,
  type ProcedureBodyHandle,
  type Routine,
  type TableTriggerOptions,
  type TriggerDeclaration,
} from "okmodel/fn";
import { index, table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

import { ENGINE_SCHEMA } from "../../drivers/engine-schema.ts";
import { throwOke } from "../../kernel/errors.ts";
import { AUDIT_PRUNE_BATCH } from "./audit-batch.ts";
import { isEngineTable } from "./engine-model.ts";
import {
  AUDIT_PRUNE,
  AUDIT_TABLES,
  hasOkeSession,
  type OkModelSchemaLike,
} from "./okmodel-schema.ts";
import type { okeSession } from "./session.ts";

/** How long rows stay when `keep` is left out. */
const DEFAULT_KEEP = "13 months";

/** How the log shows a `.hidden()` or `.sensitive()` value. */
const REDACTED = "[redacted]";

/** `"13 months"`, `"90 days"`, or `"forever"`. */
export type AuditKeep =
  | "forever"
  | `${number} ${"day" | "days" | "week" | "weeks" | "month" | "months" | "year" | "years"}`;

/** Options of {@link audit}. */
export interface AuditOptions {
  /** Rows older than this are pruned. Default `"13 months"`. `"forever"` prunes nothing. */
  readonly keep?: AuditKeep;
  /** `.sensitive()` fields whose values the log shows, by table name and field key. */
  readonly reveal?: Readonly<Record<string, readonly string[]>>;
}

type Session = Pick<ReturnType<typeof okeSession>, "handles" | "signed">;

/** What `audit()` reads from a `table()` declaration. */
interface DeclaredTable {
  readonly name: string;
  readonly columns: Readonly<Record<string, DeclaredColumn | undefined>>;
  readonly options?: {
    readonly primaryKey?: readonly string[] | { readonly columns: readonly string[] };
    readonly sqlName?: string;
  };
}

interface DeclaredColumn {
  readonly state: {
    readonly hidden?: boolean | string;
    readonly sensitive?: boolean;
    readonly primaryKey?: boolean;
    readonly sqlName?: string;
  };
}

/** A declared table with what the log keeps out of it, by field key or `sqlName`. */
interface Audited {
  readonly declared: DeclaredTable;
  readonly primaryKey: readonly string[];
  readonly redacted: readonly string[];
}

/** The parts of a built catalog object the trigger function is written from. */
interface Built {
  readonly kind: string;
  readonly identity: { readonly name: string; readonly parent?: { readonly name: string } };
  readonly definition: Record<string, unknown>;
  readonly provenance?: { readonly name?: unknown };
}

/** Catalog types the log leaves out: large or derived values. */
const LEFT_OUT = /^(bytea|tsvector|vector|halfvec|sparsevec|bit varying|bit)\b/;

/** A name without case or underscores, so a field key meets its column under any `casing`. */
const loose = (name: string): string => name.replaceAll("_", "").toLowerCase();

const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;

const array = (values: readonly string[]): string =>
  `array[${values.map(literal).join(", ")}]::pg_catalog.text[]`;

/** The audit table: written by the trigger function alone, read by the viewer login. */
function auditTable(prunes: boolean, records: readonly string[]) {
  const declared = table(
    "oke_audit",
    {
      id: t.identity({ as: "string" }),
      at: t.timestamptz().defaultNow(),
      tenant: t.text().nullable(),
      principal: t.text().default(""),
      kind: t.text().nullable(),
      actor: t.text().nullable(),
      surface: t.text().nullable(),
      request: t.text().nullable(),
      login: t.text(),
      tableName: t.text().sqlName("table_name"),
      op: t.text(),
      rowKey: t.text().sqlName("row_key"),
      changes: t.jsonb(),
    },
    {
      namespace: ENGINE_SCHEMA,
      tenancy: global("engine state"),
      grants: { app: [], reporting: ["select"] },
      indexes: (c) => [
        index(c.at).name("oke_audit_at"),
        index(c.tableName, c.rowKey, c.id).name("oke_audit_row"),
        index(c.tenant, c.id).name("oke_audit_tenant"),
      ],
    },
  );
  // The Console reads which tables the log records.
  Object.defineProperty(declared, AUDIT_TABLES, { value: records });
  // The runtime prunes only a schema that declares the prune function.
  if (prunes) Object.defineProperty(declared, AUDIT_PRUNE, { value: true });
  return declared;
}

/**
 * The function every trigger calls, written from the built catalog: SQL names,
 * the primary key, the tenant column and the types are final there.
 *
 * @param audited - The declared tables
 * @param built - Catalog objects of the schema so far
 */
function recordBody(audited: readonly Audited[], built: readonly Built[]): string {
  const rules = audited.map(({ declared, primaryKey, redacted }) => {
    const found = built.find((o) => o.kind === "table" && o.provenance?.name === declared.name);
    if (found === undefined) {
      throwOke("STORE_AUDIT_INVALID", {
        reason: `table "${declared.name}" is audited but not in schema({ tables })`,
      });
    }
    const name = found.identity.name;
    const columns = built.filter((o) => o.kind === "column" && o.identity.parent?.name === name);
    const columnOf = (field: string): string => {
      const state = declared.columns[field]?.state;
      const wanted = loose(state?.sqlName ?? field);
      const column = columns.find((o) => loose(o.identity.name) === wanted);
      if (column === undefined) {
        // Never log a value in clear because its column was not found.
        throwOke("STORE_AUDIT_INVALID", {
          reason: `field "${field}" of "${declared.name}" has no column in the catalog`,
        });
      }
      return column.identity.name;
    };
    const key = primaryKey.map(columnOf);
    const inPrimaryKey = built.find(
      (o) =>
        o.kind === "constraint" &&
        o.identity.parent?.name === name &&
        o.definition["constraintKind"] === "primaryKey",
    )?.definition["columns"] as readonly string[] | undefined;
    // Tenancy adds its column to the key: it is what the declaration did not name.
    const tenant = (inPrimaryKey ?? []).find((column) => !key.includes(column));
    const omit = columns
      .filter(
        (o) =>
          o.definition["generated"] !== undefined ||
          LEFT_OUT.test(String(o.definition["dataType"])),
      )
      .map((o) => o.identity.name);
    const mask = redacted.map(columnOf).filter((column) => !omit.includes(column));
    return { name, key, tenant, omit, mask };
  });

  const arity = Math.max(...rules.map((r) => r.key.length + (r.tenant === undefined ? 0 : 1)));
  /** The values that pair an old row with its new one. */
  const pairOn = (row: string): string =>
    `pg_catalog.jsonb_build_array(${Array.from(
      { length: arity },
      (_, i) => `${row} -> ident[${i + 1}]`,
    ).join(", ")})`;

  const cases = rules
    .map(
      (r) => `    when ${literal(r.name)} then
      pk := ${array(r.key)};
      ident := ${array(r.tenant === undefined ? r.key : [...r.key, r.tenant])};
      tenant_column := ${r.tenant === undefined ? "null" : literal(r.tenant)};
      omit := ${array(r.omit)};
      redact := ${array(r.mask)};`,
    )
    .join("\n");

  // The tenant has a getter under `rlsTenancy` alone, so it is read off the verified
  // context, as that getter does.
  const context = [
    ...["principal", "kind", "actor", "surface", "request"].map(
      (key) => `  ctx_${key} := "public".okm_ctx_${key}();`,
    ),
    `  ctx_tenant := nullif("public".okm_ctx() ->> 'tenant', '');`,
  ].join("\n");

  const rowKey = (row: string): string =>
    `case when pg_catalog.cardinality(pk) = 1 then ${row} ->> pk[1]
        else (select pg_catalog.jsonb_agg(${row} -> c.name order by c.i)::pg_catalog.text
              from pg_catalog.unnest(pk) with ordinality c(name, i)) end`;

  const insert = `insert into ${ENGINE_SCHEMA}.oke_audit
      (tenant, principal, kind, actor, surface, request, login, table_name, op, row_key, changes)`;
  const who = `coalesce(ctx_principal, ''), ctx_kind, ctx_actor, ctx_surface, ctx_request,
      session_user::pg_catalog.text, tg_table_name::pg_catalog.text`;

  /** One row per inserted or deleted row. */
  const whole = (op: string, from: string): string => `${insert}
    select coalesce(s.r ->> tenant_column, ctx_tenant), ${who}, ${literal(op)},
      ${rowKey("s.r")},
      (s.r - omit) || mask
    from (select pg_catalog.to_jsonb(x) as r from ${from} x) s;`;

  return `declare
  pk pg_catalog.text[];
  ident pg_catalog.text[];
  tenant_column pg_catalog.text;
  omit pg_catalog.text[];
  redact pg_catalog.text[];
  mask pg_catalog.jsonb;
  ctx_principal pg_catalog.text;
  ctx_kind pg_catalog.text;
  ctx_actor pg_catalog.text;
  ctx_surface pg_catalog.text;
  ctx_request pg_catalog.text;
  ctx_tenant pg_catalog.text;
begin
  case tg_table_name
${cases}
    else
      raise exception 'oke audit: no rule for table %, run oke migrate', tg_table_name;
  end case;
  select coalesce(pg_catalog.jsonb_object_agg(c, ${literal(REDACTED)}::pg_catalog.text), '{}')
    into mask from pg_catalog.unnest(redact) c;
${context}
  if tg_op = 'INSERT' then
    ${whole("insert", "oke_new")}
  elsif tg_op = 'DELETE' then
    ${whole("delete", "oke_old")}
  else
    with o as (
      select s.r, ${pairOn("s.r")} as k
      from (select pg_catalog.to_jsonb(x) as r from oke_old x) s
    ), n as (
      select s.r, ${pairOn("s.r")} as k
      from (select pg_catalog.to_jsonb(x) as r from oke_new x) s
    ), p as (
      select o.r as o, n.r as n from o full join n on o.k = n.k
    )
    ${insert}
    select coalesce(p.n ->> tenant_column, p.o ->> tenant_column, ctx_tenant), ${who},
      case when p.o is null then 'insert' when p.n is null then 'delete' else 'update' end,
      ${rowKey("coalesce(p.n, p.o)")},
      case when p.o is null then (p.n - omit) || mask
        when p.n is null then (p.o - omit) || mask
        else d.changes end
    from p cross join lateral (
      select case when p.o is not null and p.n is not null then (
        select pg_catalog.jsonb_object_agg(e.key,
          case when e.key = any(redact) then pg_catalog.to_jsonb(${literal(REDACTED)}::pg_catalog.text)
            else pg_catalog.jsonb_build_array(p.o -> e.key, e.value) end)
        from pg_catalog.jsonb_each(p.n) e
        where e.key <> all(omit) and (p.o -> e.key) is distinct from e.value
      ) end as changes
    ) d
    where p.o is null or p.n is null or d.changes is not null
    order by p.n is not null;
  end if;
  return null;
end`;
}

/**
 * `keep` as a PostgreSQL interval, or `undefined` for `"forever"`.
 *
 * @param keep - What the app wrote
 */
function intervalOf(keep: string): string | undefined {
  if (keep === "forever") return undefined;
  if (!/^[1-9]\d{0,3} (day|week|month|year)s?$/.test(keep)) {
    throwOke("STORE_AUDIT_INVALID", {
      reason: `keep "${keep}" is not a span: write "13 months", "90 days", or "forever"`,
    });
  }
  return keep;
}

/**
 * The function the triggers call. `schema()` asks a declaration for its catalog
 * records after it built the tables, so the body is written then, from the final
 * SQL names.
 *
 * The object `schema()` sees is the one `fn()` returned, with `contribute`
 * replaced: OKModel keeps a function in the `namespace` it names by that
 * object's identity, so a wrapper of our own would be moved to `public`.
 */
function recordFunction(audited: readonly Audited[], dependsOn: readonly DependsOn[]): Routine {
  const declare = (body: string) =>
    fn("oke_audit_record", {
      returns: triggerType,
      language: "plpgsql",
      security: "definer",
      searchPath: "pg_catalog",
      namespace: ENGINE_SCHEMA,
      dependsOn,
      body: (handle: ProcedureBodyHandle) => handle.sql([body] as unknown as TemplateStringsArray),
    });
  const record = declare("begin return null; end");
  return Object.assign(record, {
    contribute(...args: Parameters<Routine["contribute"]>) {
      const made = declare(recordBody(audited, args[1] as readonly Built[]));
      // Every argument goes through: `schema()` also hands over its names and tables.
      return (made.contribute as (...all: unknown[]) => ReturnType<Routine["contribute"]>)(...args);
    },
  });
}

/** Delete one batch of rows older than `keep`. The span is in the body: a caller cannot pick one. */
function pruneFunction(keep: string, log: ReturnType<typeof auditTable>): Routine {
  return fn("oke_audit_prune", {
    returns: t.integer(),
    language: "plpgsql",
    volatility: "volatile",
    security: "definer",
    searchPath: "pg_catalog",
    namespace: ENGINE_SCHEMA,
    grants: { app: ["execute"] },
    dependsOn: [log],
    body: (handle: ProcedureBodyHandle) => handle.sql`declare
  deleted pg_catalog.int4;
begin
  with doomed as (
    select id from ${ENGINE_SCHEMA}.oke_audit
    where at < pg_catalog.now() - '${keep}'::pg_catalog.interval
    order by at
    limit ${AUDIT_PRUNE_BATCH}
    for update skip locked
  )
  delete from ${ENGINE_SCHEMA}.oke_audit a using doomed d where a.id = d.id;
  get diagnostics deleted = row_count;
  return deleted;
end`,
  });
}

/** The tables to audit, checked, with what stays out of the log. */
function auditedTables(
  tables: readonly DeclaredTable[],
  reveal: Readonly<Record<string, readonly string[]>>,
): Audited[] {
  const refuse = (reason: string): never => throwOke("STORE_AUDIT_INVALID", { reason });
  if (tables.length === 0) refuse("no table to audit");
  const names = new Set<string>();
  const audited = tables.map((declared): Audited => {
    const { name, columns } = declared;
    if (isEngineTable(name)) refuse(`"${name}" is an engine table`);
    if (names.has(name)) refuse(`"${name}" is listed twice`);
    names.add(name);
    const listed = declared.options?.primaryKey;
    const composite = listed === undefined ? [] : "columns" in listed ? listed.columns : listed;
    const fields = Object.keys(columns);
    const primaryKey =
      composite.length > 0 ? composite : fields.filter((f) => columns[f]?.state.primaryKey);
    if (primaryKey.length === 0) refuse(`table "${name}" has no primary key`);

    const shown = reveal[name] ?? [];
    for (const field of shown) {
      const column = columns[field];
      if (column === undefined) refuse(`reveal: "${name}" has no column "${field}"`);
      else if (column.state.hidden !== undefined && column.state.hidden !== false) {
        refuse(`reveal: "${name}.${field}" is .hidden() and stays redacted`);
      }
    }
    const redacted = fields.filter((field) => {
      const state = columns[field]!.state;
      if (state.hidden !== undefined && state.hidden !== false) return true;
      return state.sensitive === true && !shown.includes(field);
    });
    return { declared, primaryKey, redacted };
  });
  for (const name of Object.keys(reveal)) {
    if (!names.has(name)) refuse(`reveal: "${name}" is not an audited table`);
  }
  return audited;
}

const EVENTS = [
  { event: "insert", referencing: { new: "oke_new" } },
  { event: "update", referencing: { old: "oke_old", new: "oke_new" } },
  { event: "delete", referencing: { old: "oke_old" } },
] as const;

/**
 * The audit trail of a list of tables: one table, one function with three
 * statement triggers per audited table, and the prune function.
 *
 * @param session - The signed session of `okeSession()`
 * @param tables - The tables to audit: each needs a primary key
 * @param options - `keep` and `reveal`
 * @returns `tables`, `functions` and `triggers` for `schema()`
 * @throws OkeError OKE1126 when the schema loads with a session, table, column or span that is not valid
 */
export function audit(session: Session, tables: readonly object[], options: AuditOptions = {}) {
  if (!hasOkeSession({ session } as unknown as OkModelSchemaLike)) {
    throwOke("STORE_AUDIT_INVALID", { reason: "the session is not a signed okeSession()" });
  }
  const { keep = DEFAULT_KEEP, reveal = {}, ...unknown } = options;
  const extra = Object.keys(unknown)[0];
  if (extra !== undefined) {
    throwOke("STORE_AUDIT_INVALID", { reason: `"${extra}" is not an option` });
  }
  const span = intervalOf(keep);
  const audited = auditedTables(tables as readonly DeclaredTable[], reveal);
  const log = auditTable(
    span !== undefined,
    audited.map(({ declared }) => declared.name),
  );
  const dependsOn: DependsOn[] = [...(tables as readonly DependsOn[]), log];

  const record = recordFunction(audited, dependsOn);

  const triggers: TriggerDeclaration[] = audited.flatMap(({ declared }) =>
    EVENTS.map(({ event, referencing }) =>
      trigger(`oke_audit_${event}`, {
        on: declared as unknown as TableTriggerOptions["on"],
        timing: "after",
        events: [event],
        level: "statement",
        referencing,
        calls: record,
      }),
    ),
  );

  return {
    tables: [log] as const,
    functions: [record, ...(span !== undefined ? [pruneFunction(span, log)] : [])],
    triggers,
  };
}
