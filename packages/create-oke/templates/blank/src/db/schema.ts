/**
 * Domain schema — OKModel tables, one `table()` per entity.
 *
 * `okmodel.config.ts` points `okm` here. Field keys are camelCase (`userId`);
 * `casing: "snake"` writes the SQL columns as `user_id`. The engine's own tables
 * (`okeTables`, `okeVaultTables` for the built-in vault, `okeConsoleTables`) are part of this schema and live in the PostgreSQL
 * schemas `oke` and `oke_console`, apart from yours. Add yours to `tables`.
 *
 * After a change, `oke dev` pushes it; for production run `oke db generate`
 * and commit the migration.
 */
import { okeConsoleTables, okeTables, okeVaultTables } from "okengine/tables";
import { schema } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

export const appSchema = schema({
  casing: "snake",
  defaults: { bigint: "number" },
  tables: [...okeTables, ...okeVaultTables, ...okeConsoleTables],
  // The engine tables carry a text tenant id; your own tables say `global(...)`.
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

export default appSchema;
