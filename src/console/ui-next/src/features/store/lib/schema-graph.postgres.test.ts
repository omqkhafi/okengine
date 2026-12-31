/**
 * The visualizer's `CREATE TABLE` preview, run on real PostgreSQL
 * (`OKE_TEST_POSTGRES_URL`; skipped without one): names that need quoting, and a
 * table outside `public`.
 */
import { describe, expect, test } from "bun:test";

import { isolatedPostgres } from "../../../../../../tables/test-helpers.ts";
import { schemaGraphToSql, type SchemaGraphTable } from "./schema-graph.ts";

const database = await isolatedPostgres();

const ORDERS: SchemaGraphTable = {
  id: "sql:order",
  name: "order",
  storeName: "db",
  storeRef: "sql:db",
  columns: [
    { name: "user", type: "text", primaryKey: true, nullable: false },
    { name: "Total", type: "integer", nullable: false },
  ],
};

const LINES: SchemaGraphTable = {
  id: "sql:Order Lines",
  name: "Order Lines",
  schema: "Shop",
  storeName: "db",
  storeRef: "sql:db",
  columns: [{ name: "select", type: "text", nullable: false }],
  foreignKeys: [{ columns: ["select"], references: { table: "order", columns: ["user"] } }],
};

describe.skipIf(database === undefined)("schemaGraphToSql on PostgreSQL", () => {
  test("the preview runs as written", async () => {
    const sql = new Bun.SQL(database!.url, { max: 1 });
    try {
      await sql.unsafe(`CREATE SCHEMA "Shop"`);
      await sql.unsafe(schemaGraphToSql([ORDERS, LINES]));
      const columns = await sql.unsafe(
        `SELECT table_schema || '.' || table_name || '.' || column_name AS name
         FROM information_schema.columns WHERE table_schema IN ('public', 'Shop') ORDER BY 1`,
      );
      expect(columns.map((row: { name: string }) => row.name).sort()).toEqual([
        "Shop.Order Lines.select",
        "public.order.Total",
        "public.order.user",
      ]);
    } finally {
      await sql.close();
    }
  });
});
