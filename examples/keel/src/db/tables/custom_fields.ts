import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const custom_fields = table(
  "custom_fields",
  {
    id: t.text().primaryKey().default(okid()),
    project_id: t.text(),
    name: t.text(),
    type: t.text(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      custom_fields_project_id_projects_id_fkey: {
        columns: ["project_id"],
        references: { table: "projects", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
