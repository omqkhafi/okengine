/**
 * The schema `access.test.ts` runs `access()` on: a tenant table per case, one
 * shared table, and a camelCase table whose resource is its `snake_case` name.
 */
import { index, schema, table, t } from "okmodel/pg";
import { global, rlsTenancy } from "okmodel/tenancy";

import { access } from "./access.ts";
import { okeSession, type OkeSessionOptions } from "./session.ts";

/**
 * Build the schema and its session.
 *
 * @param keys - Signing keys, newest first
 */
export function accessSchema(keys: OkeSessionOptions["keys"]) {
  const session = okeSession({ keys });

  const invoices = table(
    "invoices",
    { id: t.identity(), ownerId: t.text(), title: t.text() },
    {
      indexes: (c) => [index(c.ownerId)],
      policies: access(session, "invoices", {
        owner: "ownerId",
        read: "own",
        create: "own",
        update: "own",
        delete: "any",
      }),
    },
  );

  /** `update` and `delete` are left out. */
  const receipts = table(
    "receipts",
    { id: t.identity(), title: t.text() },
    { policies: access(session, "receipts", { read: "any", create: "any" }) },
  );

  /** `"open"` on a tenant table: no policy for that command. */
  const orderItems = table(
    "orderItems",
    { id: t.identity(), title: t.text() },
    { policies: access(session, "order_items", { read: "open", create: "any" }) },
  );

  /** A table every tenant shares. */
  const products = table(
    "products",
    { id: t.identity(), ownerId: t.text(), title: t.text() },
    {
      tenancy: global("shared"),
      policies: access(session, "products", {
        shared: true,
        owner: "ownerId",
        read: "open",
        create: "own",
      }),
    },
  );

  const appSchema = schema({
    casing: "snake",
    tables: [invoices, receipts, orderItems, products],
    tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
    session,
  });
  return { schema: appSchema, session };
}
