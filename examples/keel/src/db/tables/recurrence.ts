import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const recurrence = table(
  "recurrence",
  {
    id: t.text().primaryKey().default(okid()),
    task_id: t.text(),
    every: t.text(),
    next_at: t.timestamptz(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      recurrence_task_id_tasks_id_fkey: {
        columns: ["task_id"],
        references: { table: "tasks", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
