import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const project_updates = table(
  "project_updates",
  {
    id: t.text().primaryKey().default(okid()),
    project_id: t.text(),
    health: t.text().default("on_track"),
    body: t.text().validate([v.min(1, "body_required")]),
    author_email: t.text().nullable().sensitive(),
    created_at: t.timestamptz().defaultNow(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      project_updates_project_id_projects_id_fkey: {
        columns: ["project_id"],
        references: { table: "projects", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
