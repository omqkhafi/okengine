import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const views = table(
  "views",
  {
    id: t.text().primaryKey().default(okid()),
    project_id: t.text(),
    name: t.text().validate([v.min(1, "name_required")]),
    kind: t.text().picklist(["list", "board", "timeline", "calendar"]),
    filters_json: t.text().nullable(),
    owner_email: t.text().nullable().sensitive(),
    created_at: t.timestamptz().defaultNow(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      views_project_id_projects_id_fkey: {
        columns: ["project_id"],
        references: { table: "projects", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
