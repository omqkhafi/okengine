import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const task_assignees = table(
  "task_assignees",
  {
    id: t.text().primaryKey().default(okid()),
    taskId: t.text(),
    assigneeEmail: t.text(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      task_assignees_task_id_tasks_id_fkey: {
        columns: ["taskId"],
        references: { table: "tasks", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
