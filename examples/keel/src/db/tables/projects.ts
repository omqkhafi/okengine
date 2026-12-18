import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const projects = table(
  "projects",
  {
    id: t.text().primaryKey().default(okid()),
    spaceId: t.text(),
    goalId: t.text().nullable(),
    name: t
      .text()
      .validate([
        v.min(1, "name_required"),
        v.rule<string>((name) => name.length <= 200, "name", "name_too_long"),
      ]),
    status: t.text().default("planned"),
    leadEmail: t.text().nullable().sensitive(),
    startDate: t.timestamptz().nullable(),
    targetDate: t.timestamptz().nullable(),
    color: t.text().nullable(),
    createdAt: t.timestamptz().defaultNow(),
    updatedAt: t.timestamptz().defaultNow(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      projects_space_id_spaces_id_fkey: {
        columns: ["spaceId"],
        references: { table: "spaces", columns: ["id"] },
      },
      projects_goal_id_goals_id_fkey: {
        columns: ["goalId"],
        references: { table: "goals", columns: ["id"] },
        onDelete: "set null",
      },
    }),
  },
);
