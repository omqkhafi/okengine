import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const sections = table(
  "sections",
  {
    id: t.text().primaryKey().default(okid()),
    projectId: t.text(),
    name: t.text().validate([v.min(1, "name_required")]),
    sortOrder: t.bigint().default("0"),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      sections_project_id_projects_id_fkey: {
        columns: ["projectId"],
        references: { table: "projects", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
