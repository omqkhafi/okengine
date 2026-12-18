import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const form_submissions = table(
  "form_submissions",
  {
    id: t.text().primaryKey().default(okid()),
    form_id: t.text(),
    task_id: t.text().nullable(),
    payload_json: t.text(),
    customer_name: t.text(),
    created_at: t.timestamptz().defaultNow(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      form_submissions_form_id_forms_id_fkey: {
        columns: ["form_id"],
        references: { table: "forms", columns: ["id"] },
        onDelete: "cascade",
      },
      form_submissions_task_id_tasks_id_fkey: {
        columns: ["task_id"],
        references: { table: "tasks", columns: ["id"] },
        onDelete: "set null",
      },
    }),
  },
);
