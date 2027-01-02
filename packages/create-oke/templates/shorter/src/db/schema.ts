/**
 * Shorter's OKModel schema — `links`, `daily`, and the engine's own tables
 * (in the PostgreSQL schemas `oke` and `oke_console`, apart from yours).
 *
 * `okmodel.config.ts` points `okm` here. Field keys are camelCase (`userId`);
 * `casing: "snake"` writes the SQL columns as `user_id`.
 *
 * After a change, `oke dev` pushes it; for production run `oke db generate`
 * and commit the migration.
 */
import { okeAuthTables, okeConsoleTables, okeTables, okeVaultTables } from "okengine/tables";
import { schema } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

import { daily } from "./tables/daily.ts";
import { links } from "./tables/links.ts";

/** The table definitions, for `table.filters(spec).parse` in a flow. */
export { daily, links };

export const appSchema = schema({
  casing: "snake",
  tables: [
    ...okeTables,
    ...okeVaultTables,
    ...okeAuthTables,
    ...okeConsoleTables,
    links,
    daily,
  ],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

export default appSchema;
