import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const task_dependencies = table(
  "task_dependencies",
  {
    id: t.text().primaryKey().default(okid()),
    task_id: t.text(),
    blocks_task_id: t.text(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      task_dependencies_task_id_tasks_id_fkey: {
        columns: ["task_id"],
        references: { table: "tasks", columns: ["id"] },
        onDelete: "cascade",
      },
      task_dependencies_blocks_task_id_tasks_id_fkey: {
        columns: ["blocks_task_id"],
        references: { table: "tasks", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
