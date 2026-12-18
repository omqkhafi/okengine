import { on, flow, http, fail } from "okengine";
import { z } from "zod";

import { commentsWrite, db, member, shapes, tasksWrite } from "@/core";
import { Ok } from "@/lib/shapes";
import { commentAdded, commentChanged, commentThread } from "./signals";

import "./signals";

/** Edit body — the comment's author and task never change. */
const CommentEditIn = z.object({
  id: z.string().min(1),
  body: z.string().min(1).max(20_000),
});

/** List comments on a task, oldest first. */
export const list = on(
  http
    .get("/tasks/:taskId/comments", { in: shapes.comments.scope({ taskId: "taskId" }) })
    .gate(member),
  flow("comments.list", {
    do: async ({ taskId }, fx) => {
      const { comments } = fx.store(db);
      const rows = await comments.find({
        where: { taskId },
        orderBy: { createdAt: "asc" },
        limit: 200,
      });
      return rows.map(({ id, taskId, authorEmail, body }) => ({
        id,
        taskId,
        authorEmail,
        body,
      }));
    },
  }),
);

/** Create a comment. */
export const create = on(
  http
    .post("/tasks/:taskId/comments", {
      in: shapes.comments.insertIn({ taskId: "taskId" }),
      out: shapes.comments.row.pick("id", "taskId", "body"),
    })
    .gate(tasksWrite),
  flow("comments.create", {
    do: async ({ taskId, body }, fx) => {
      const { tasks, comments } = fx.store(db);
      if (!(await tasks.exists({ where: { id: taskId } }))) return fail.notFound({ id: taskId });
      const { id } = await comments.insert({
        taskId,
        authorEmail: fx.auth.userId ?? "member@keel.dev",
        body,
        resolvedAt: null,
      });
      const payload = { id, taskId, body };
      await fx.emit(commentAdded, payload, { key: id });
      await fx.emit(commentChanged, payload);
      await fx.emit(commentThread, payload);
      return payload;
    },
  }),
);

/** Get one comment. */
export const get = on(
  http
    .get("/comments/:id", {
      in: shapes.comments.key(),
      out: shapes.comments.row.pick("id", "taskId", "body"),
    })
    .gate(member),
  flow("comments.get", {
    do: async ({ id }, fx) => {
      const { comments } = fx.store(db);
      return (await comments.one({ where: { id } })) ?? fail.notFound({ id });
    },
  }),
);

/** Edit a comment. */
export const update = on(
  http
    .patch("/comments/:id", {
      in: CommentEditIn,
      out: shapes.comments.row.pick("id", "taskId", "body"),
    })
    .gate(commentsWrite),
  flow("comments.update", {
    do: async ({ id, body }, fx) => {
      const { comments } = fx.store(db);
      const [row] = await comments.update({ where: { id }, set: { body } }, { returning: true });
      if (!row) return fail.notFound({ id });
      const payload = { id, taskId: row.taskId, body };
      await fx.emit(commentChanged, payload);
      await fx.emit(commentThread, payload);
      return payload;
    },
  }),
);

/** Delete a comment. */
export const remove = on(
  http.delete("/comments/:id", { in: shapes.comments.key(), out: Ok }).gate(commentsWrite),
  flow("comments.delete", {
    do: async ({ id }, fx) => {
      const { comments } = fx.store(db);
      const { count } = await comments.delete({ where: { id } });
      return count === 0 ? fail.notFound({ id }) : { ok: true as const };
    },
  }),
);

/** Mark resolved. */
export const resolve = on(
  http.post("/comments/:id/resolve", { in: shapes.comments.key(), out: Ok }).gate(commentsWrite),
  flow("comments.resolve", {
    do: async ({ id }, fx) => {
      const { comments } = fx.store(db);
      const resolvedAt = new Date(fx.clock.now()).toISOString();
      const [row] = await comments.update(
        { where: { id }, set: { resolvedAt } },
        { returning: true },
      );
      if (!row) return { ok: true as const };
      const payload = { id, taskId: row.taskId, body: row.body };
      await fx.emit(commentChanged, payload);
      await fx.emit(commentThread, payload);
      return { ok: true as const };
    },
  }),
);
