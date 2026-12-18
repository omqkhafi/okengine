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
    .get("/tasks/:taskId/comments", { in: shapes.comments.scope({ taskId: "task_id" }) })
    .gate(member),
  flow("comments.list", {
    do: async ({ task_id }, fx) => {
      const { comments } = fx.store(db);
      const rows = await comments.find({
        where: { task_id },
        orderBy: { created_at: "asc" },
        limit: 200,
      });
      return rows.map(({ id, task_id, author_email, body }) => ({
        id,
        task_id,
        author_email,
        body,
      }));
    },
  }),
);

/** Create a comment. */
export const create = on(
  http
    .post("/tasks/:taskId/comments", {
      in: shapes.comments.insertIn({ taskId: "task_id" }),
      out: shapes.comments.row.pick("id", "task_id", "body"),
    })
    .gate(tasksWrite),
  flow("comments.create", {
    do: async ({ task_id, body }, fx) => {
      const { tasks, comments } = fx.store(db);
      if (!(await tasks.exists({ where: { id: task_id } }))) return fail.notFound({ id: task_id });
      const { id } = await comments.insert({
        task_id,
        author_email: fx.auth.userId ?? "member@keel.dev",
        body,
        resolved_at: null,
      });
      const payload = { id, task_id, body };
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
      out: shapes.comments.row.pick("id", "task_id", "body"),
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
      out: shapes.comments.row.pick("id", "task_id", "body"),
    })
    .gate(commentsWrite),
  flow("comments.update", {
    do: async ({ id, body }, fx) => {
      const { comments } = fx.store(db);
      const [row] = await comments.update({ where: { id }, set: { body } }, { returning: true });
      if (!row) return fail.notFound({ id });
      const payload = { id, task_id: row.task_id, body };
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
      const resolved_at = new Date(fx.clock.now()).toISOString();
      const [row] = await comments.update(
        { where: { id }, set: { resolved_at } },
        { returning: true },
      );
      if (!row) return { ok: true as const };
      const payload = { id, task_id: row.task_id, body: row.body };
      await fx.emit(commentChanged, payload);
      await fx.emit(commentThread, payload);
      return { ok: true as const };
    },
  }),
);
