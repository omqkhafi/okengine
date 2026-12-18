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

async function nextIdentifier(fx: Fx, space_key: string): Promise<string> {
  const { tasks } = fx.store(db);
  const prefix = `${space_key}-`;
  const existing = await tasks
    .find({ where: { identifier: like(`${prefix}%`) }, select: ["identifier"] })
    .all("the next identifier is one past the highest in the space");
  const next =
    existing
      .map((r) => Number(r.identifier.slice(prefix.length)))
      .filter((n) => Number.isFinite(n))
      .reduce((max, n) => Math.max(max, n), 0) + 1;
  return `${space_key}-${next}`;
}

async function writeActivity(fx: Fx, parent_id: string, kind: string, body: string): Promise<void> {
  const { activity } = fx.store(db);
  await activity.insert({
    parent_kind: "task",
    parent_id,
    actor_email: fx.auth.userId ?? null,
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
      const space = await spaces.one({ where: { key: input.space_key } });
      if (!space) return fail.notFound({ id: input.space_key });
      const identifier = await nextIdentifier(fx, input.space_key);
      const { id } = await tasks.insert({
        identifier,
        title: input.title,
        description: input.description ?? "",
        kind: input.kind ?? "task",
        priority: input.priority ?? 3,
        estimate: null,
        status: "todo",
        space_id: space.id,
        project_id: input.project_id ?? null,
        section_id: input.section_id ?? null,
        parent_id: input.parent_id ?? null,
        start_date: input.start_date ?? null,
        due_date: input.due_date ?? null,
        completed_at: null,
        archived_at: null,
        creator_email: fx.auth.userId ?? null,
        role_needed: input.role_needed ?? null,
      });
      if (input.assignee_email) {
        await task_assignees.insert({ task_id: id, assignee_email: input.assignee_email });
      }
      await writeActivity(fx, id, "created", input.title);
      const created = {
        id,
        identifier,
        title: input.title,
        assignee_email: input.assignee_email ?? null,
      };
      await fx.emit(taskCreated, created, { key: id });
      await fx.emit(taskChanged, created);
      if (input.assignee_email) {
        await fx.emit(taskAssigned, {
          id,
          identifier,
          title: input.title,
          email: input.assignee_email,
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
      const updated_at = new Date(fx.clock.now()).toISOString();
      const [task] = await tasks.update(
        { where: { id }, set: { ...set, updated_at } },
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
        where: { ...where, archived_at: null },
        orderBy: orderBy ?? { created_at: "desc" },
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
      await task_assignees.insert({ task_id: input.id, assignee_email: input.assignee_email });
      await writeActivity(fx, task.id, "assigned", input.assignee_email);
      await fx.send(taskAssignedMail, {
        to: input.assignee_email,
        data: {
          id: task.id,
          identifier: task.identifier,
          title: task.title,
          email: input.assignee_email,
        },
      });
      await inbox.insert({
        member_email: input.assignee_email,
        kind: "task-assigned",
        title: task.title,
        ref_id: task.id,
        read_at: null,
        created_at: new Date(fx.clock.now()).toISOString(),
      });
      await fx.emit(taskAssigned, {
        id: task.id,
        identifier: task.identifier,
        title: task.title,
        email: input.assignee_email,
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
        { where: { id }, set: { status: "done", completed_at: at, updated_at: at } },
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
        set: { archived_at: new Date(fx.clock.now()).toISOString() },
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
        task_id: id,
        follower_email: fx.auth.userId ?? "ops@keel.dev",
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
        where: { task_id: id, follower_email: fx.auth.userId ?? "" },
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
      const space = await spaces.one({ where: { id: task.space_id } });
      return fx.call(create, {
        title: `${task.title} (copy)`,
        space_key: space?.key ?? "ENG",
        priority: task.priority,
        description: task.description ?? undefined,
        project_id: task.project_id ?? undefined,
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
      let space_id: string | undefined;
      if (input.space_key) {
        const space = await spaces.one({ where: { key: input.space_key } });
        if (!space) return fail.notFound({ id: input.space_key });
        space_id = space.id;
      }
      await tasks.update({
        where: { id: input.id },
        set: {
          updated_at: new Date(fx.clock.now()).toISOString(),
          ...(input.project_id !== undefined ? { project_id: input.project_id } : {}),
          ...(input.section_id !== undefined ? { section_id: input.section_id } : {}),
          ...(space_id !== undefined ? { space_id } : {}),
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
      if (input.id === input.blocks_task_id) return fail("Duplicate", { id: input.id });
      const { tasks, task_dependencies } = fx.store(db);
      const found = await tasks.count({ where: { id: inList([input.id, input.blocks_task_id]) } });
      if (found < 2) return fail.notFound({ id: input.id });
      await task_dependencies.insert({ task_id: input.id, blocks_task_id: input.blocks_task_id });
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
      await task_tags.insert({ task_id: input.id, tag_id: input.tag_id });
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
