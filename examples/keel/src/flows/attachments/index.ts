import { on, flow, http, fail } from "okengine";
import { like } from "okmodel/pg";
import { z } from "zod";

import { db, keelFiles, member, shapes } from "@/core";
import { Ok } from "@/lib/shapes";

const FileRef = shapes.file_objects.row.pick("id", "object_key");

const UploadIn = z.object({
  task_id: z.string().min(1).optional(),
  id: z.string().optional(),
  name: z.string().min(1),
  text: z.string().min(1),
  content_type: z.string().optional(),
});

/** Upload an attachment. */
export const upload = on(
  http.post("/attachments", { in: UploadIn, out: shapes.file_objects.row.pick("id") }).gate(member),
  flow("attachments.upload", {
    do: async (input, fx) => {
      const task_id = input.task_id ?? input.id;
      if (!task_id) return fail.notFound({ id: "task" });
      const { tasks, file_objects } = fx.store(db);
      if (!(await tasks.exists({ where: { id: task_id } }))) return fail.notFound({ id: task_id });
      const key = `attachments/${task_id}/${input.name}`;
      await fx.store(keelFiles).put(key, input.text);
      const { id } = await file_objects.insert({
        object_key: key,
        original_name: input.name,
        content_type: input.content_type ?? "text/plain",
        size_bytes: new TextEncoder().encode(input.text).byteLength,
        store_ref: keelFiles.ref,
      });
      return { id };
    },
  }),
);

/** List attachments for a task. */
export const list = on(
  http.get("/tasks/:id/attachments", { in: shapes.tasks.key() }).gate(member),
  flow("attachments.list", {
    do: async ({ id }, fx) => {
      const { file_objects } = fx.store(db);
      const rows = await file_objects
        .find({
          where: { object_key: like(`attachments/${id}/%`) },
          select: ["id", "object_key"],
          orderBy: { object_key: "asc" },
        })
        .all("a task's attachments are listed whole");
      return rows;
    },
  }),
);

/** Get one attachment row. */
export const get = on(
  http.get("/attachments/:id", { in: shapes.file_objects.key(), out: FileRef }).gate(member),
  flow("attachments.get", {
    do: async ({ id }, fx) => {
      const { file_objects } = fx.store(db);
      return (await file_objects.one({ where: { id } })) ?? fail.notFound({ id });
    },
  }),
);

/** Delete attachment + object. */
export const remove = on(
  http.delete("/attachments/:id", { in: shapes.file_objects.key(), out: Ok }).gate(member),
  flow("attachments.delete", {
    do: async ({ id }, fx) => {
      const { file_objects } = fx.store(db);
      const row = await file_objects.one({ where: { id } });
      if (!row) return fail.notFound({ id });
      await fx.store(keelFiles).delete(row.object_key);
      await file_objects.delete({ where: { id } });
      return { ok: true as const };
    },
  }),
);
