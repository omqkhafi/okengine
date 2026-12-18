/**
 * Domain schema — OKModel tables, one `table()` per entity.
 *
 * `okmodel.config.ts` points `okm` here. Field keys are camelCase (`userId`);
 * `casing: "snake"` writes the SQL columns as `user_id`. The engine's own state
 * tables (`okeTables`) live in the same schema. Add yours to `tables`.
 *
 * After a change, `oke dev` pushes it; for production run `oke db generate`
 * and commit the migration.
 */
import { okeTables } from "okengine/tables";
import { schema } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

export const appSchema = schema({
  casing: "snake",
  defaults: { bigint: "number" },
  tables: [...okeTables],
  // The engine tables carry a text tenant id; your own tables say `global(...)`.
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

export default appSchema;
