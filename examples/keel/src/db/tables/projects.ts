import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const projects = table(
  "projects",
  {
    id: t.text().primaryKey().default(okid()),
    space_id: t.text(),
    goal_id: t.text().nullable(),
    name: t
      .text()
      .validate([
        v.min(1, "name_required"),
        v.rule<string>((name) => name.length <= 200, "name", "name_too_long"),
      ]),
    status: t.text().default("planned"),
    lead_email: t.text().nullable().sensitive(),
    start_date: t.timestamptz().nullable(),
    target_date: t.timestamptz().nullable(),
    color: t.text().nullable(),
    created_at: t.timestamptz().defaultNow(),
    updated_at: t.timestamptz().defaultNow(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      projects_space_id_spaces_id_fkey: {
        columns: ["space_id"],
        references: { table: "spaces", columns: ["id"] },
      },
      projects_goal_id_goals_id_fkey: {
        columns: ["goal_id"],
        references: { table: "goals", columns: ["id"] },
        onDelete: "set null",
      },
    }),
  },
);
