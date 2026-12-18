import { on, flow, http, fail } from "okengine";
import { inList } from "okmodel/pg";
import { z } from "zod";

import { db, member, projectAdminWrite, shapes, viewPrefsKv } from "@/core";
import { views as viewTable } from "@/db/schema";
import { listResponse, pageSize } from "@/lib/page";
import { Ok } from "@/lib/shapes";

const listSpec = {
  allow: { projectId: ["eq"], kind: ["eq", "in"], name: ["eq", "ilike"] },
  sort: ["name", "kind", "createdAt"],
} as const;
const viewFilters = viewTable.filters(listSpec);

/** List saved views. */
export const list = on(
  http.get("/views", { in: shapes.views.filters(listSpec) }).gate(member),
  flow("views.list", {
    do: async (input, fx) => {
      const { views } = fx.store(db);
      const { where, orderBy } = await viewFilters.parse(input);
      const limit = pageSize(input);
      const page = await views.page({
        where,
        orderBy: orderBy ?? { createdAt: "desc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);

/** Fetch one view. */
export const get = on(
  http.get("/views/:id", { in: shapes.views.key(), out: shapes.views.row }).gate(member),
  flow("views.get", {
    do: async ({ id }, fx) => {
      const { views } = fx.store(db);
      return (await views.one({ where: { id } })) ?? fail.notFound({ id });
    },
  }),
);

/** Patch a view. */
export const update = on(
  http
    .patch("/views/:id", { in: shapes.views.updateBy(), out: shapes.views.row })
    .gate(projectAdminWrite),
  flow("views.update", {
    do: async ({ id, ...set }, fx) => {
      const { views } = fx.store(db);
      const row =
        Object.keys(set).length > 0
          ? (await views.update({ where: { id }, set }, { returning: true }))[0]
          : await views.one({ where: { id } });
      return row ?? fail.notFound({ id });
    },
  }),
);

/** Delete a view. */
export const remove = on(
  http.delete("/views/:id", { in: shapes.views.key(), out: Ok }).gate(projectAdminWrite),
  flow("views.delete", {
    do: async ({ id }, fx) => {
      const { views } = fx.store(db);
      const { count } = await views.delete({ where: { id } });
      return count === 0 ? fail.notFound({ id }) : { ok: true as const };
    },
  }),
);

/** Create a saved view. */
export const create = on(
  http
    .post("/views", { in: shapes.views.insert, out: shapes.views.row.pick("id") })
    .gate(projectAdminWrite),
  flow("views.create", {
    do: async (input, fx) => {
      const { views } = fx.store(db);
      const { id } = await views.insert({
        ...input,
        filtersJson: input.filtersJson ?? "{}",
        ownerEmail: fx.auth.userId ?? input.ownerEmail ?? null,
      });
      await fx.store(viewPrefsKv).set(id, { kind: input.kind, projectId: input.projectId });
      return { id };
    },
  }),
);

/** Board = tasks grouped by section. */
export const board = on(
  http
    .get("/views/:id/board", {
      in: shapes.views.key(),
      out: z.array(
        z.object({
          sectionId: z.string(),
          name: z.string(),
          tasks: z.array(z.object({ id: z.string(), title: z.string(), identifier: z.string() })),
        }),
      ),
    })
    .gate(member),
  flow("views.board", {
    do: async ({ id }, fx) => {
      const { views, sections } = fx.store(db);
      const view = await views.one({ where: { id } });
      if (!view) return fail.notFound({ id });
      const columns = await sections.find({
        where: { projectId: view.projectId },
        orderBy: { sortOrder: "asc" },
        limit: 100,
      });
      const cards =
        columns.length === 0
          ? []
          : await fx
              .store(db)
              .tasks.find({
                where: { sectionId: inList(columns.map((c) => c.id)), archivedAt: null },
                select: ["id", "title", "identifier", "sectionId"],
              })
              .all("the board shows every open card in its sections");
      return columns.map((column) => ({
        sectionId: column.id,
        name: column.name,
        tasks: cards
          .filter((card) => card.sectionId === column.id)
          .map(({ id, title, identifier }) => ({ id, title, identifier })),
      }));
    },
  }),
);
