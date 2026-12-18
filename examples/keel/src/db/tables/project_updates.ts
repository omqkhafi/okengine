import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const project_updates = table(
  "project_updates",
  {
    id: t.text().primaryKey().default(okid()),
    projectId: t.text(),
    health: t.text().default("on_track"),
    body: t.text().validate([v.min(1, "body_required")]),
    authorEmail: t.text().nullable().sensitive(),
    createdAt: t.timestamptz().defaultNow(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      project_updates_project_id_projects_id_fkey: {
        columns: ["projectId"],
        references: { table: "projects", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
