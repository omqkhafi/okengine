import { on, flow, http, fail, type Fx } from "okengine";
import { inList, like } from "okmodel/pg";

import {
  db,
  keelWorkspace,
  publicAppUrl,
  taskAssignedMail,
  tasksWrite,
  member,
  shapes,
} from "@/core";
import { listResponse, pageSize } from "@/lib/page";
import { Ok, Duplicate } from "@/lib/shapes";
import {
  AssignIn,
  DependIn,
  MoveIn,
  TagIn,
  TaskCreateIn,
  TaskCreateOut,
  taskFilters,
  taskListSpec,
} from "./shapes";
import { taskAssigned, taskChanged, taskCompleted, taskCreated } from "./signals";

import "./signals";

async function nextIdentifier(fx: Fx, spaceKey: string): Promise<string> {
  const { tasks } = fx.store(db);
  const prefix = `${spaceKey}-`;
  const existing = await tasks
    .find({ where: { identifier: like(`${prefix}%`) }, select: ["identifier"] })
    .all("the next identifier is one past the highest in the space");
  const next =
    existing
      .map((r) => Number(r.identifier.slice(prefix.length)))
      .filter((n) => Number.isFinite(n))
      .reduce((max, n) => Math.max(max, n), 0) + 1;
  return `${spaceKey}-${next}`;
}

async function writeActivity(fx: Fx, parentId: string, kind: string, body: string): Promise<void> {
  const { activity } = fx.store(db);
  await activity.insert({
    parentKind: "task",
    parentId,
    actorEmail: fx.auth.userId ?? null,
    kind,
    body,
  });
}

/** Create a task, emit `task-created`. */
export const create = on(
  http
    .post("/tasks", { in: TaskCreateIn, out: TaskCreateOut, errors: { Duplicate } })
    .gate(tasksWrite),
  flow("tasks.create", {
    do: async (input, fx) => {
      await fx.vault.get(keelWorkspace);
      const { spaces, tasks, task_assignees } = fx.store(db);
      const space = await spaces.one({ where: { key: input.spaceKey } });
      if (!space) return fail.notFound({ id: input.spaceKey });
      const identifier = await nextIdentifier(fx, input.spaceKey);
      const { id } = await tasks.insert({
        identifier,
        title: input.title,
        description: input.description ?? "",
        kind: input.kind ?? "task",
        priority: input.priority ?? 3,
        estimate: null,
        status: "todo",
        spaceId: space.id,
        projectId: input.projectId ?? null,
        sectionId: input.sectionId ?? null,
        parentId: input.parentId ?? null,
        startDate: input.startDate ?? null,
        dueDate: input.dueDate ?? null,
        completedAt: null,
        archivedAt: null,
        creatorEmail: fx.auth.userId ?? null,
        roleNeeded: input.roleNeeded ?? null,
      });
      if (input.assigneeEmail) {
        await task_assignees.insert({ taskId: id, assigneeEmail: input.assigneeEmail });
      }
      await writeActivity(fx, id, "created", input.title);
      const created = {
        id,
        identifier,
        title: input.title,
        assigneeEmail: input.assigneeEmail ?? null,
      };
      await fx.emit(taskCreated, created, { key: id });
      await fx.emit(taskChanged, created);
      if (input.assigneeEmail) {
        await fx.emit(taskAssigned, {
          id,
          identifier,
          title: input.title,
          email: input.assigneeEmail,
        });
      }
      return { id, identifier, userId: fx.auth.userId ?? null };
    },
  }),
);

/** Patch task fields. */
export const update = on(
  http.patch("/tasks/:id", { in: shapes.tasks.updateBy(), out: shapes.tasks.row }).gate(tasksWrite),
  flow("tasks.update", {
    do: async ({ id, ...set }, fx) => {
      const { tasks } = fx.store(db);
      const updatedAt = new Date(fx.clock.now()).toISOString();
      const [task] = await tasks.update(
        { where: { id }, set: { ...set, updatedAt } },
        { returning: true },
      );
      if (!task) return fail.notFound({ id });
      await writeActivity(fx, id, "updated", task.title);
      if (set.status !== undefined) await writeActivity(fx, id, "status", task.status);
      return task;
    },
  }),
);

/** List tasks — archived rows stay out; filter and sort by `taskListSpec`. */
export const list = on(
  http.get("/tasks", { in: shapes.tasks.filters(taskListSpec) }).gate(member),
  flow("tasks.list", {
    do: async (input, fx) => {
      await fx.vault.get(publicAppUrl);
      const { tasks } = fx.store(db);
      const { where, orderBy } = await taskFilters.parse(input);
      const limit = pageSize(input);
      const page = await tasks.page({
        where: { ...where, archivedAt: null },
        orderBy: orderBy ?? { createdAt: "desc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);

/** Fetch one task. */
export const get = on(
  http.get("/tasks/:id", { in: shapes.tasks.key(), out: shapes.tasks.row }).gate(member),
  flow("tasks.get", {
    do: async ({ id }, fx) => {
      const { tasks } = fx.store(db);
      const task = await tasks.one({ where: { id } });
      return task ?? fail.notFound({ id });
    },
  }),
);

/** Assign a task and notify. */
export const assign = on(
  http.post("/tasks/:id/assign", { in: AssignIn, out: TaskCreateOut }).gate(tasksWrite),
  flow("tasks.assign", {
    do: async (input, fx) => {
      const { tasks, task_assignees, inbox } = fx.store(db);
      const task = await tasks.one({ where: { id: input.id } });
      if (!task) return fail.notFound({ id: input.id });
      await task_assignees.insert({ taskId: input.id, assigneeEmail: input.assigneeEmail });
      await writeActivity(fx, task.id, "assigned", input.assigneeEmail);
      await fx.send(taskAssignedMail, {
        to: input.assigneeEmail,
        data: {
          id: task.id,
          identifier: task.identifier,
          title: task.title,
          email: input.assigneeEmail,
        },
      });
      await inbox.insert({
        memberEmail: input.assigneeEmail,
        kind: "task-assigned",
        title: task.title,
        refId: task.id,
        readAt: null,
        createdAt: new Date(fx.clock.now()).toISOString(),
      });
      await fx.emit(taskAssigned, {
        id: task.id,
        identifier: task.identifier,
        title: task.title,
        email: input.assigneeEmail,
      });
      return { id: task.id, identifier: task.identifier, userId: fx.auth.userId ?? null };
    },
  }),
);

/** Mark complete. */
export const complete = on(
  http.post("/tasks/:id/complete", { in: shapes.tasks.key(), out: Ok }).gate(tasksWrite),
  flow("tasks.complete", {
    do: async ({ id }, fx) => {
      const { tasks } = fx.store(db);
      const at = new Date(fx.clock.now()).toISOString();
      const [task] = await tasks.update(
        { where: { id }, set: { status: "done", completedAt: at, updatedAt: at } },
        { returning: true },
      );
      if (!task) return fail.notFound({ id });
      await writeActivity(fx, id, "status", task.status);
      await writeActivity(fx, id, "completed", task.title);
      await fx.emit(taskCompleted, {
        id: task.id,
        identifier: task.identifier,
        title: task.title,
      });
      return { ok: true as const };
    },
  }),
);

/** Soft-archive. */
export const archive = on(
  http.post("/tasks/:id/archive", { in: shapes.tasks.key(), out: Ok }).gate(tasksWrite),
  flow("tasks.archive", {
    do: async ({ id }, fx) => {
      const { tasks } = fx.store(db);
      const { count } = await tasks.update({
        where: { id },
        set: { archivedAt: new Date(fx.clock.now()).toISOString() },
      });
      if (count === 0) return fail.notFound({ id });
      return { ok: true as const };
    },
  }),
);

/** Follow a task. */
export const follow = on(
  http.post("/tasks/:id/follow", { in: shapes.tasks.key(), out: Ok }).gate(member),
  flow("tasks.follow", {
    do: async ({ id }, fx) => {
      const { tasks, task_followers } = fx.store(db);
      if (!(await tasks.exists({ where: { id } }))) return fail.notFound({ id });
      await task_followers.insert({
        taskId: id,
        followerEmail: fx.auth.userId ?? "ops@keel.dev",
      });
      return { ok: true as const };
    },
  }),
);

/** Unfollow a task. */
export const unfollow = on(
  http.post("/tasks/:id/unfollow", { in: shapes.tasks.key(), out: Ok }).gate(member),
  flow("tasks.unfollow", {
    do: async ({ id }, fx) => {
      const { task_followers } = fx.store(db);
      await task_followers.delete({
        where: { taskId: id, followerEmail: fx.auth.userId ?? "" },
      });
      return { ok: true as const };
    },
  }),
);

/** Duplicate via `tasks.create`. */
export const duplicate = on(
  http
    .post("/tasks/:id/duplicate", { in: shapes.tasks.key(), out: TaskCreateOut })
    .gate(tasksWrite),
  flow("tasks.duplicate", {
    do: async ({ id }, fx) => {
      const { tasks, spaces } = fx.store(db);
      const task = await tasks.one({ where: { id } });
      if (!task) return fail.notFound({ id });
      const space = await spaces.one({ where: { id: task.spaceId } });
      return fx.call(create, {
        title: `${task.title} (copy)`,
        spaceKey: space?.key ?? "ENG",
        priority: task.priority,
        description: task.description ?? undefined,
        projectId: task.projectId ?? undefined,
      });
    },
  }),
);

/** Move to another project / section / space. */
export const move = on(
  http.post("/tasks/:id/move", { in: MoveIn, out: TaskCreateOut }).gate(tasksWrite),
  flow("tasks.move", {
    do: async (input, fx) => {
      const { tasks, spaces } = fx.store(db);
      const task = await tasks.one({ where: { id: input.id } });
      if (!task) return fail.notFound({ id: input.id });
      let spaceId: string | undefined;
      if (input.spaceKey) {
        const space = await spaces.one({ where: { key: input.spaceKey } });
        if (!space) return fail.notFound({ id: input.spaceKey });
        spaceId = space.id;
      }
      await tasks.update({
        where: { id: input.id },
        set: {
          updatedAt: new Date(fx.clock.now()).toISOString(),
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(input.sectionId !== undefined ? { sectionId: input.sectionId } : {}),
          ...(spaceId !== undefined ? { spaceId } : {}),
        },
      });
      return { id: task.id, identifier: task.identifier, userId: fx.auth.userId ?? null };
    },
  }),
);

/** Record a blocks/blocked-by edge. */
export const depend = on(
  http.post("/tasks/:id/depend", { in: DependIn, out: Ok, errors: { Duplicate } }).gate(tasksWrite),
  flow("tasks.depend", {
    do: async (input, fx) => {
      if (input.id === input.blocksTaskId) return fail("Duplicate", { id: input.id });
      const { tasks, task_dependencies } = fx.store(db);
      const found = await tasks.count({ where: { id: inList([input.id, input.blocksTaskId]) } });
      if (found < 2) return fail.notFound({ id: input.id });
      await task_dependencies.insert({ taskId: input.id, blocksTaskId: input.blocksTaskId });
      return { ok: true as const };
    },
  }),
);

/** Attach a tag. */
export const addTag = on(
  http.post("/tasks/:id/tags", { in: TagIn, out: Ok }).gate(tasksWrite),
  flow("tasks.addTag", {
    do: async (input, fx) => {
      const { tasks, task_tags } = fx.store(db);
      if (!(await tasks.exists({ where: { id: input.id } })))
        return fail.notFound({ id: input.id });
      await task_tags.insert({ taskId: input.id, tagId: input.tagId });
      return { ok: true as const };
    },
  }),
);

/** Delete a task. */
export const remove = on(
  http.delete("/tasks/:id", { in: shapes.tasks.key(), out: Ok }).gate(tasksWrite),
  flow("tasks.delete", {
    do: async ({ id }, fx) => {
      const { tasks } = fx.store(db);
      const { count } = await tasks.delete({ where: { id } });
      if (count === 0) return fail.notFound({ id });
      return { ok: true as const };
    },
  }),
);
