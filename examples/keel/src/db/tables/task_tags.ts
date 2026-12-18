import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const task_tags = table(
  "task_tags",
  {
    id: t.text().primaryKey().default(okid()),
    taskId: t.text(),
    tagId: t.text(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      task_tags_task_id_tasks_id_fkey: {
        columns: ["taskId"],
        references: { table: "tasks", columns: ["id"] },
        onDelete: "cascade",
      },
      task_tags_tag_id_tags_id_fkey: {
        columns: ["tagId"],
        references: { table: "tags", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
