import { on, flow, http, fail } from "okengine";

import { db, member, projectAdminWrite, shapes } from "@/core";
import { tags as tagTable } from "@/db/schema";
import { listResponse, pageSize } from "@/lib/page";
import { Ok } from "@/lib/shapes";

const listSpec = {
  allow: { name: ["eq", "ilike"], group_name: ["eq"] },
  sort: ["name", "group_name"],
} as const;
const tagFilters = tagTable.filters(listSpec);

/** List tags. */
export const list = on(
  http.get("/tags", { in: shapes.tags.filters(listSpec) }).gate(member),
  flow("tags.list", {
    do: async (input, fx) => {
      const { tags } = fx.store(db);
      const { where, orderBy } = await tagFilters.parse(input);
      const limit = pageSize(input);
      const page = await tags.page({
        where,
        orderBy: orderBy ?? { name: "asc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);

/** Create a tag. */
export const create = on(
  http
    .post("/tags", { in: shapes.tags.insert, out: shapes.tags.row.pick("id") })
    .gate(projectAdminWrite),
  flow("tags.create", {
    do: async (input, fx) => {
      const { tags } = fx.store(db);
      const { id } = await tags.insert(input);
      return { id };
    },
  }),
);

/** Fetch one tag. */
export const get = on(
  http.get("/tags/:id", { in: shapes.tags.key(), out: shapes.tags.row }).gate(member),
  flow("tags.get", {
    do: async ({ id }, fx) => {
      const { tags } = fx.store(db);
      return (await tags.one({ where: { id } })) ?? fail.notFound({ id });
    },
  }),
);

/** Patch a tag. */
export const update = on(
  http
    .patch("/tags/:id", { in: shapes.tags.updateBy(), out: shapes.tags.row })
    .gate(projectAdminWrite),
  flow("tags.update", {
    do: async ({ id, ...set }, fx) => {
      const { tags } = fx.store(db);
      const row =
        Object.keys(set).length > 0
          ? (await tags.update({ where: { id }, set }, { returning: true }))[0]
          : await tags.one({ where: { id } });
      return row ?? fail.notFound({ id });
    },
  }),
);

/** Delete a tag. */
export const remove = on(
  http.delete("/tags/:id", { in: shapes.tags.key(), out: Ok }).gate(projectAdminWrite),
  flow("tags.delete", {
    do: async ({ id }, fx) => {
      const { tags } = fx.store(db);
      const { count } = await tags.delete({ where: { id } });
      return count === 0 ? fail.notFound({ id }) : { ok: true as const };
    },
  }),
);
