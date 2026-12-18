import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const comments = table(
  "comments",
  {
    id: t.text().primaryKey().default(okid()),
    taskId: t.text(),
    authorEmail: t.text().nullable().sensitive(),
    body: t
      .text()
      .validate([
        v.min(1, "body_required"),
        v.rule<string>((body) => body.length <= 20_000, "body", "body_too_long"),
      ]),
    resolvedAt: t.timestamptz().nullable(),
    createdAt: t.timestamptz().defaultNow(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      comments_task_id_tasks_id_fkey: {
        columns: ["taskId"],
        references: { table: "tasks", columns: ["id"] },
        onDelete: "cascade",
      },
    }),
  },
);
