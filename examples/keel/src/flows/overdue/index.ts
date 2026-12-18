import { on, flow } from "okengine";
import { inList, lte } from "okmodel/pg";

import { db, taskOverdueMail, watchOverdueClock } from "@/core";

/** Scan overdue tasks — named clock `watch-overdue`. */
export const watch = on(
  watchOverdueClock,
  flow("overdue.watch", {
    plane: "operator",
    do: async (_input, fx) => {
      const { tasks, task_assignees, inbox } = fx.store(db);
      const now = fx.clock.now();
      const due = await tasks
        .find({
          where: {
            archivedAt: null,
            completedAt: null,
            dueDate: lte(new Date(now).toISOString()),
          },
        })
        .all("the watch visits every task past its due date");
      if (due.length === 0) return;
      const assignees = await task_assignees
        .find({ where: { taskId: inList(due.map((row) => row.id)) } })
        .all("one assignee per overdue task is looked up from this list");
      for (const row of due) {
        const email = assignees.find((a) => a.taskId === row.id)?.assigneeEmail ?? "ops@keel.dev";
        const payload = { id: row.id, identifier: row.identifier, title: row.title };
        await fx.send(taskOverdueMail, { to: email, data: payload });
        await inbox.insert({
          memberEmail: email,
          kind: "overdue",
          title: payload.title,
          refId: payload.id,
          readAt: null,
          createdAt: new Date(now).toISOString(),
        });
      }
    },
  }),
);
