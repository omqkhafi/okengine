import { searchText } from "okengine/search";
import { okid } from "okmodel/ids";
import { index, table, t } from "okmodel/pg";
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
    spaceId: t.text(),
    projectId: t.text().nullable(),
    sectionId: t.text().nullable(),
    parentId: t.text().nullable(),
    startDate: t.timestamptz().nullable(),
    dueDate: t.timestamptz().nullable(),
    completedAt: t.timestamptz().nullable(),
    archivedAt: t.timestamptz().nullable(),
    creatorEmail: t.text().nullable().sensitive(),
    roleNeeded: t.text().nullable(),
    createdAt: t.timestamptz().defaultNow(),
    updatedAt: t.timestamptz().defaultNow(),
    // The words `search.query` matches; `okm generate` prints the column and its index.
    search: searchText({ identifier: "A", title: "A", description: "B" }),
  },
  {
    tenancy: global("Keel workspace data"),
    indexes: (c) => [index(c.search).using("gin")],
    foreignKeys: () => ({
      tasks_space_id_spaces_id_fkey: {
        columns: ["spaceId"],
        references: { table: "spaces", columns: ["id"] },
      },
      tasks_project_id_projects_id_fkey: {
        columns: ["projectId"],
        references: { table: "projects", columns: ["id"] },
        onDelete: "set null",
      },
      tasks_section_id_sections_id_fkey: {
        columns: ["sectionId"],
        references: { table: "sections", columns: ["id"] },
        onDelete: "set null",
      },
    }),
  },
);
