import { on, flow, type Fx } from "okengine";

import { db, formReceivedMail, goalAtRiskMail, mentionReplyMail, taskAssignedMail } from "@/core";
import { commentAdded } from "@/flows/comments/signals";
import { draftExpired } from "@/flows/drafts/signals";
import { formSubmitted } from "@/flows/forms/signals";
import { goalAtRisk, goalChanged } from "@/flows/goals/signals";
import { projectUpdated } from "@/flows/projects/signals";
import { taskChanged, taskCompleted } from "@/flows/tasks/signals";

async function pushInbox(
  fx: Fx,
  member_email: string,
  kind: string,
  title: string,
  ref_id: string,
): Promise<void> {
  if (!member_email) return;
  const { inbox } = fx.store(db);
  await inbox.insert({
    member_email,
    kind,
    title,
    ref_id,
    read_at: null,
    created_at: new Date(fx.clock.now()).toISOString(),
  });
}

/** On task change → assignee email + inbox. */
export const onTask = on(
  taskChanged,
  flow("notify.onTask", {
    do: async (payload, fx) => {
      const email = payload.assignee_email;
      if (!email) return;
      await fx.send(taskAssignedMail, {
        to: email,
        data: {
          id: payload.id,
          identifier: payload.identifier,
          title: payload.title,
          email,
        },
      });
      await pushInbox(fx, email, "task-created", payload.title, payload.id);
    },
  }),
);

/** On comment → mention reply + inbox. */
export const onComment = on(
  commentAdded,
  flow("notify.onComment", {
    do: async (payload, fx) => {
      const mentions = payload.body.match(/@([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/gi) ?? [];
      const to = mentions[0]?.slice(1) ?? "ops@keel.dev";
      await fx.send(mentionReplyMail, {
        to,
        data: { id: payload.id, task_id: payload.task_id, body: payload.body },
      });
      await pushInbox(fx, to, "mention", payload.body.slice(0, 80), payload.task_id);
    },
  }),
);

/** On form submit → intake mail + inbox. */
export const onForm = on(
  formSubmitted,
  flow("notify.onForm", {
    do: async (payload, fx) => {
      await fx.send(formReceivedMail, {
        to: "ops@keel.dev",
        data: {
          form_id: payload.form_id,
          task_id: payload.task_id,
          customer_name: payload.customer_name,
        },
      });
      await pushInbox(
        fx,
        "aria@keel.dev",
        "form-submitted",
        payload.customer_name,
        payload.task_id,
      );
    },
  }),
);

/** On goal at-risk → mail. */
export const onGoal = on(
  goalAtRisk,
  flow("notify.onGoal", {
    do: async (payload, fx) => {
      await fx.send(goalAtRiskMail, {
        to: "ops@keel.dev",
        data: {
          goal_id: payload.goal_id,
          name: payload.name,
          status: payload.status,
        },
      });
    },
  }),
);

/** On goal change → ops inbox. */
export const onGoalChanged = on(
  goalChanged,
  flow("notify.onGoalChanged", {
    do: async (payload, fx) => {
      await pushInbox(fx, "ops@keel.dev", "goal-changed", payload.name, payload.goal_id);
    },
  }),
);

/** On task complete → assignee inbox. */
export const onComplete = on(
  taskCompleted,
  flow("notify.onComplete", {
    do: async (payload, fx) => {
      const { task_assignees } = fx.store(db);
      const assignee = await task_assignees.one({
        where: { task_id: payload.id },
        orderBy: { assignee_email: "asc" },
      });
      await pushInbox(
        fx,
        assignee?.assignee_email ?? "ops@keel.dev",
        "task-completed",
        payload.title,
        payload.id,
      );
    },
  }),
);

/** On project health/archive → lead inbox. */
export const onProject = on(
  projectUpdated,
  flow("notify.onProject", {
    do: async (payload, fx) => {
      await pushInbox(
        fx,
        payload.actor_email ?? "ops@keel.dev",
        "project-updated",
        payload.name,
        payload.project_id,
      );
    },
  }),
);

/** On draft expire → ops inbox. */
export const onDraft = on(
  draftExpired,
  flow("notify.onDraft", {
    do: async (payload, fx) => {
      await pushInbox(fx, "ops@keel.dev", "draft-expired", payload.id, payload.id);
    },
  }),
);
