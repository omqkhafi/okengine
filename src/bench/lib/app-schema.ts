/**
 * The OKModel schema of the cold-start bench app: the engine, auth and vault
 * tables of `okengine/tables` (30) plus a few application tables of the kind a
 * real app declares.
 */
import { schema, table, t } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

import { okeAuthTables, okeTables, okeVaultTables } from "../../tables/index.ts";

const orders = table("bench_orders", {
  id: t.text().primaryKey(),
  customer: t.text(),
  total: t.bigint({ as: "number" }),
  status: t.text(),
});
const orderLines = table("bench_order_lines", {
  id: t.text().primaryKey(),
  orderId: t.text(),
  sku: t.text(),
  qty: t.bigint({ as: "number" }),
});
const customers = table("bench_customers", {
  id: t.text().primaryKey(),
  name: t.text(),
  email: t.text(),
});

/** Tables the app declares on top of the engine's. */
export const APP_TABLES = [orders, orderLines, customers] as const;

/** Engine + auth + vault tables, then {@link APP_TABLES}, under text tenancy. */
export function benchAppSchema() {
  return schema({
    tables: [...okeTables, ...okeAuthTables, ...okeVaultTables, ...APP_TABLES],
    tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  });
}
