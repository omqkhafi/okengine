import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const forms = table(
  "forms",
  {
    id: t.text().primaryKey().default(okid()),
    project_id: t.text(),
    name: t.text().validate([v.min(1, "name_required")]),
    schema_json: t.text().default("{}"),
    created_at: t.timestamptz().defaultNow(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      forms_project_id_projects_id_fkey: {
        columns: ["project_id"],
        references: { table: "projects", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
