import { on, flow, http, fail } from "okengine";

import { db, member, projectAdminWrite, shapes } from "@/core";
import { spaces as spaceTable } from "@/db/schema";
import { listResponse, pageSize } from "@/lib/page";
import { Ok } from "@/lib/shapes";

const listSpec = {
  allow: { key: ["eq"], name: ["eq", "ilike"] },
  sort: ["key", "name", "created_at"],
} as const;
const spaceFilters = spaceTable.filters(listSpec);

/** List spaces. */
export const list = on(
  http.get("/spaces", { in: shapes.spaces.filters(listSpec) }).gate(member),
  flow("spaces.list", {
    do: async (input, fx) => {
      const { spaces } = fx.store(db);
      const { where, orderBy } = await spaceFilters.parse(input);
      const limit = pageSize(input);
      const page = await spaces.page({
        where,
        orderBy: orderBy ?? { key: "asc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);

/** Create a space. */
export const create = on(
  http
    .post("/spaces", { in: shapes.spaces.insert, out: shapes.spaces.row.pick("id") })
    .gate(projectAdminWrite),
  flow("spaces.create", {
    do: async (input, fx) => {
      const { spaces } = fx.store(db);
      const { id } = await spaces.insert(input);
      return { id };
    },
  }),
);

/** Fetch one space. */
export const get = on(
  http.get("/spaces/:id", { in: shapes.spaces.key(), out: shapes.spaces.row }).gate(member),
  flow("spaces.get", {
    do: async ({ id }, fx) => {
      const { spaces } = fx.store(db);
      return (await spaces.one({ where: { id } })) ?? fail.notFound({ id });
    },
  }),
);

/** Patch a space. */
export const update = on(
  http
    .patch("/spaces/:id", { in: shapes.spaces.updateBy(), out: shapes.spaces.row })
    .gate(projectAdminWrite),
  flow("spaces.update", {
    do: async ({ id, ...set }, fx) => {
      const { spaces } = fx.store(db);
      const row =
        Object.keys(set).length > 0
          ? (await spaces.update({ where: { id }, set }, { returning: true }))[0]
          : await spaces.one({ where: { id } });
      return row ?? fail.notFound({ id });
    },
  }),
);

/** Delete a space. */
export const remove = on(
  http.delete("/spaces/:id", { in: shapes.spaces.key(), out: Ok }).gate(projectAdminWrite),
  flow("spaces.delete", {
    do: async ({ id }, fx) => {
      const { spaces } = fx.store(db);
      const { count } = await spaces.delete({ where: { id } });
      return count === 0 ? fail.notFound({ id }) : { ok: true as const };
    },
  }),
);
