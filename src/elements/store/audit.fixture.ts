/**
 * The schema `audit.test.ts` runs `audit()` on: a sensitive, a hidden, a
 * generated and a `bytea` column, a composite key with a cascading foreign key,
 * and a table every tenant shares. `evolved` adds columns, `renamed` renames a table.
 */
import { index, schema, sql, table, t } from "okmodel/pg";
import { columnTenancy, global, rlsTenancy } from "okmodel/tenancy";

import { okeTables } from "../../tables/index.ts";
import { audit, type AuditOptions } from "./audit.ts";
import { okeSession, type OkeSessionOptions } from "./session.ts";

/** What differs between the suites. */
export interface AuditFixtureOptions {
  readonly tenancy?: "rls" | "column";
  /** The next release: `invoices` gains two columns, one of them sensitive. */
  readonly evolved?: boolean;
  /**
   * `invoices` becomes `bills`. Column tenancy only: OKModel 0.12.4 refuses the
   * policy it recreates for a renamed table under `rlsTenancy`, with or without
   * `audit()`.
   */
  readonly renamed?: boolean;
  readonly audit?: AuditOptions;
}

/**
 * Build the schema and its session.
 *
 * @param keys - Signing keys, newest first
 * @param options - Tenancy, the next release, and `audit()` options
 */
export function auditSchema(keys: OkeSessionOptions["keys"], options: AuditFixtureOptions = {}) {
  const session = okeSession({ keys });
  const next = options.evolved === true;
  const name = options.renamed === true ? "bills" : "invoices";

  const invoices = table(
    name,
    {
      id: t.identity(),
      title: t.text(),
      total: t.integer().default(0),
      mail: t.text().nullable().sensitive(),
      iban: t.text().nullable().hidden(),
      doubled: t.integer().generated(() => sql`(total * 2)`),
      scan: t.bytea().nullable(),
      ...(next ? { memo: t.text().nullable(), taxNumber: t.text().nullable().sensitive() } : {}),
    },
    options.renamed === true ? { renamedFrom: "invoices" } : {},
  );

  const lines = table(
    "orderLines",
    { orderId: t.bigint(), lineNo: t.integer(), qty: t.integer() },
    {
      primaryKey: ["orderId", "lineNo"],
      indexes: (c) => [index(c.orderId)],
      foreignKeys: () => ({
        order_lines_order: {
          columns: ["orderId", "tenantId" as "orderId"],
          references: { table: name, columns: ["id", "tenantId"] },
          onDelete: "cascade",
        },
      }),
    },
  );

  const plans = table("plans", { id: t.identity(), name: t.text() }, { tenancy: global("shared") });

  const tables = [invoices, lines, plans];
  const trail = audit(session, tables, options.audit);

  const tenancy = { key: "tenantId", type: "text" } as const;
  const appSchema = schema({
    casing: "snake",
    defaults: { bigint: "number" },
    tables: [...okeTables, ...trail.tables, ...tables],
    functions: trail.functions,
    triggers: trail.triggers,
    tenancy: options.tenancy === "column" ? columnTenancy(tenancy) : rlsTenancy(tenancy),
    session,
  });
  return { schema: appSchema, session };
}
