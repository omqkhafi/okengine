import { on, flow, call, http, fail, type Fx } from "okengine";
import { searchFor } from "okengine/search";
import { z } from "zod";

import { db, member, openaiKey, publicDocsUrl, taskIndex } from "@/core";
import { listIn, pageOut, queryPage } from "@/lib/http";
import { Ok } from "@/lib/shapes";
import { commentChanged } from "@/flows/comments/signals";
import { formChanged } from "@/flows/forms/signals";
import { projectChanged } from "@/flows/projects/signals";
import { taskCompleted, taskCreated } from "@/flows/tasks/signals";

const SearchHit = z.object({
  id: z.string(),
  title: z.string(),
  identifier: z.string(),
});

const SearchIn = listIn({ mode: "offset", maxLimit: 50 });
const SearchOut = pageOut(SearchHit);

async function upsertTask(fx: Fx, row: Record<string, unknown>): Promise<void> {
  const idx = fx.store(taskIndex) as {
    driverId: string;
    upsert: (id: string, doc: unknown, meta?: Record<string, unknown>) => Promise<void>;
  };
  const id = String(row.id);
  const meta = {
    title: String(row.title),
    identifier: String(row.identifier),
  };
  if (idx.driverId === "meilisearch") {
    await idx.upsert(id, { id, ...meta, description: String(row.description ?? "") });
  } else {
    await idx.upsert(id, [0, 0, 0], meta);
  }
}

/** QUERY search — Meilisearch when it is bound, full-text search in the database otherwise. */
export const query = on(
  http.query("/search", { in: SearchIn, out: SearchOut }).gate(member),
  flow("search.query", {
    do: async (input, fx) => {
      if (!input.q?.trim()) {
        return fx.json.with(queryPage([], input, { mode: "offset", maxLimit: 50 }));
      }
      await fx.vault.get(publicDocsUrl);
      const idx = fx.store(taskIndex) as {
        driverId: string;
        search: (q: unknown, opts?: { limit?: number }) => Promise<unknown>;
      };
      const limit = input.limit ?? 25;
      if (idx.driverId === "meilisearch") {
        const result = (await idx.search(input.q, { limit })) as {
          hits?: ReadonlyArray<{ id: string; title?: string; identifier?: string }>;
        };
        const items = (result.hits ?? []).map((h) => ({
          id: String(h.id),
          title: String(h.title ?? ""),
          identifier: String(h.identifier ?? ""),
        }));
        return fx.json.with(
          queryPage(items, { ...input, q: undefined }, { mode: "offset", maxLimit: 50 }),
        );
      }
      const { tasks } = fx.store(db);
      // Whole words, the best match first: Arabic, English, or both in one query.
      const rows = await tasks.find({
        search: searchFor(input.q.trim()),
        select: ["id", "title", "identifier"],
        limit: 500,
      });
      return fx.json.with(
        queryPage(rows, { ...input, q: undefined }, { mode: "offset", maxLimit: 50 }),
      );
    },
  }),
);

/** Suggest from the index. */
export const suggest = on(
  http.get("/search/suggest", { in: SearchIn, out: SearchOut }).gate(member),
  flow("search.suggest", {
    do: async (input, fx) => {
      if (!input.q) {
        return fx.json.with(
          queryPage([], { ...input, limit: input.limit ?? 8 }, { mode: "offset", maxLimit: 50 }),
        );
      }
      return await fx.call(query, { q: input.q, limit: input.limit ?? 8 });
    },
  }),
);

/** Reindex every task. */
export const reindex = on(
  http.post("/search/reindex", { out: Ok }).gate(member),
  flow("search.reindex", {
    plane: "operator",
    durable: true,
    do: async (_input, fx) => {
      const { tasks } = fx.store(db);
      const rows = await tasks.find({ select: ["id"] }).all("a reindex walks every task");
      for (const row of rows) {
        await fx.call(embedTask, { id: row.id });
      }
      return { ok: true as const };
    },
  }),
);

/** Index one task (call-only). */
export const embedTask = call("search.embedTask", {
  plane: "operator",
  in: z.object({ id: z.string() }),
  out: Ok,
  do: async (input, fx) => {
    await fx.vault.get(openaiKey);
    const { tasks } = fx.store(db);
    const row = await tasks.one({ where: { id: input.id } });
    if (!row) return fail.notFound({ id: input.id });
    await upsertTask(fx, row);
    return { ok: true as const };
  },
});

/** On create → index. */
export const indexOnCreate = on(
  taskCreated,
  flow("search.index", {
    plane: "operator",
    do: async (payload, fx) => {
      const { tasks } = fx.store(db);
      const row = await tasks.one({ where: { id: payload.id } });
      if (row) await upsertTask(fx, row);
    },
  }),
);

/** On comment change → touch the task index. */
export const onComment = on(
  commentChanged,
  flow("search.onComment", {
    plane: "operator",
    do: async (payload, fx) => {
      const { tasks } = fx.store(db);
      const row = await tasks.one({ where: { id: payload.taskId } });
      if (row) await upsertTask(fx, row);
    },
  }),
);

/** On complete → refresh the task index. */
export const onComplete = on(
  taskCompleted,
  flow("search.onComplete", {
    plane: "operator",
    do: async (payload, fx) => {
      const { tasks } = fx.store(db);
      const row = await tasks.one({ where: { id: payload.id } });
      if (row) await upsertTask(fx, row);
    },
  }),
);

/** On form change → index the created task. */
export const onForm = on(
  formChanged,
  flow("search.onForm", {
    plane: "operator",
    do: async (payload, fx) => {
      const { tasks } = fx.store(db);
      const row = await tasks.one({ where: { id: payload.taskId } });
      if (row) await upsertTask(fx, row);
    },
  }),
);

/** On project change → reindex tasks in the project. */
export const onProject = on(
  projectChanged,
  flow("search.onProject", {
    plane: "operator",
    do: async (payload, fx) => {
      const { tasks } = fx.store(db);
      const rows = await tasks
        .find({ where: { projectId: payload.projectId } })
        .all("a project change reindexes every task in the project");
      for (const row of rows) await upsertTask(fx, row);
    },
  }),
);
