import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const tasks = table(
  "tasks",
  {
    id: t.text().primaryKey().default(okid()),
    identifier: t.text().unique(),
    title: t
      .text()
      .validate([
        v.min(1, "title_required"),
        v.rule<string>((title) => title.length <= 500, "title", "title_too_long"),
      ]),
    description: t.text().nullable(),
    kind: t.text(),
    priority: t.bigint(),
    estimate: t.bigint().nullable(),
    status: t.text(),
    space_id: t.text(),
    project_id: t.text().nullable(),
    section_id: t.text().nullable(),
    parent_id: t.text().nullable(),
    start_date: t.timestamptz().nullable(),
    due_date: t.timestamptz().nullable(),
    completed_at: t.timestamptz().nullable(),
    archived_at: t.timestamptz().nullable(),
    creator_email: t.text().nullable().sensitive(),
    role_needed: t.text().nullable(),
    created_at: t.timestamptz().defaultNow(),
    updated_at: t.timestamptz().defaultNow(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      tasks_space_id_spaces_id_fkey: {
        columns: ["space_id"],
        references: { table: "spaces", columns: ["id"] },
      },
      tasks_project_id_projects_id_fkey: {
        columns: ["project_id"],
        references: { table: "projects", columns: ["id"] },
        onDelete: "set null",
      },
      tasks_section_id_sections_id_fkey: {
        columns: ["section_id"],
        references: { table: "sections", columns: ["id"] },
        onDelete: "set null",
      },
    }),
  },
);
