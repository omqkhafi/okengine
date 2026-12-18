import { on, flow, http } from "okengine";
import { inList } from "okmodel/pg";

import { db, member, plannerAgent, shapes } from "@/core";
import { taskFilters, taskListSpec } from "@/flows/tasks/shapes";
import { listResponse, pageSize } from "@/lib/page";

/** My Tasks — assigned to the caller, not completed. */
export const tasksMine = on(
  http.get("/me/tasks", { in: shapes.tasks.filters(taskListSpec) }).gate(member),
  flow("my.tasks", {
    do: async (input, fx) => {
      const { tasks, task_assignees } = fx.store(db);
      const limit = pageSize(input);
      const assigned = await task_assignees
        .find({ where: { assignee_email: fx.auth.userId ?? "" }, select: ["task_id"] })
        .all("a member's assignments are read whole to find their open tasks");
      if (assigned.length === 0) return fx.json.with(listResponse({ items: [] }, limit));
      const { where, orderBy } = await taskFilters.parse(input);
      const page = await tasks.page({
        where: {
          ...where,
          id: inList(assigned.map((a) => a.task_id)),
          completed_at: null,
          archived_at: null,
        },
        orderBy: orderBy ?? { created_at: "desc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);

/** Run the planner agent on the caller's inbox. */
export const plan = on(
  http.post("/me/plan").gate(member),
  flow("my.plan", {
    do: async (_input, fx) => {
      const email = fx.auth.userId ?? "ops@keel.dev";
      return await fx.run(plannerAgent, {
        message: `Plan today's work for ${email}`,
      });
    },
  }),
);
