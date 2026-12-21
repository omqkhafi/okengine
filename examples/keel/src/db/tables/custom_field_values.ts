import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const custom_field_values = table(
  "custom_field_values",
  {
    id: t.text().primaryKey().default(okid()),
    taskId: t.text(),
    fieldId: t.text(),
    value: t.text(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      custom_field_values_task_id_tasks_id_fkey: {
        columns: ["taskId"],
        references: { table: "tasks", columns: ["id"] },
        onDelete: "cascade",
      },
      custom_field_values_field_id_custom_fields_id_fkey: {
        columns: ["fieldId"],
        references: { table: "custom_fields", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
