import { schema, table, t } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

// A real app imports these from "okengine/tables".
import { okeTables, okeVaultTables } from "../../../../tables/index.ts";

const notes = table("notes", {
  id: t.identity(),
  title: t.text(),
  body: t.text().nullable(),
  slug: t.varchar(80),
  createdAt: t.timestamptz().defaultNow().sqlName("created_at"),
});

const tags = table("tags", {
  id: t.identity(),
  label: t.text().unique(),
});

export const appSchema = schema({
  tables: [...okeTables, ...okeVaultTables, notes, tags],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});
