import { on, flow, http, fail } from "okengine";

import { db, member, memberAdminWrite, shapes } from "@/core";
import { members as memberTable } from "@/db/schema";
import { listResponse, pageSize } from "@/lib/page";
import { Ok } from "@/lib/shapes";

const listSpec = {
  allow: { space_id: ["eq"], role: ["eq", "in"], name: ["eq", "ilike"] },
  sort: ["name", "role", "created_at"],
} as const;
const memberFilters = memberTable.filters(listSpec);

/** List members. */
export const list = on(
  http.get("/members", { in: shapes.members.filters(listSpec) }).gate(member),
  flow("members.list", {
    do: async (input, fx) => {
      const { members } = fx.store(db);
      const { where, orderBy } = await memberFilters.parse(input);
      const limit = pageSize(input);
      const page = await members.page({
        where,
        orderBy: orderBy ?? { name: "asc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);

/** Fetch one member. */
export const get = on(
  http.get("/members/:id", { in: shapes.members.key(), out: shapes.members.row }).gate(member),
  flow("members.get", {
    do: async ({ id }, fx) => {
      const { members } = fx.store(db);
      return (await members.one({ where: { id } })) ?? fail.notFound({ id });
    },
  }),
);

/** Patch a member. */
export const update = on(
  http
    .patch("/members/:id", { in: shapes.members.updateBy(), out: shapes.members.row })
    .gate(memberAdminWrite),
  flow("members.update", {
    do: async ({ id, ...set }, fx) => {
      const { members } = fx.store(db);
      const row =
        Object.keys(set).length > 0
          ? (await members.update({ where: { id }, set }, { returning: true }))[0]
          : await members.one({ where: { id } });
      return row ?? fail.notFound({ id });
    },
  }),
);

/** Remove a member. */
export const remove = on(
  http.delete("/members/:id", { in: shapes.members.key(), out: Ok }).gate(memberAdminWrite),
  flow("members.delete", {
    do: async ({ id }, fx) => {
      const { members } = fx.store(db);
      const { count } = await members.delete({ where: { id } });
      return count === 0 ? fail.notFound({ id }) : { ok: true as const };
    },
  }),
);

/** Invite a member. */
export const invite = on(
  http
    .post("/members/invite", {
      in: shapes.members.insert.pick("email", "role", "space_id"),
      out: shapes.members.row.pick("id"),
    })
    .gate(memberAdminWrite),
  flow("members.invite", {
    do: async (input, fx) => {
      const { members, spaces } = fx.store(db);
      if (input.space_id && !(await spaces.exists({ where: { id: input.space_id } }))) {
        return fail.notFound({ id: input.space_id });
      }
      const { id } = await members.insert({
        space_id: input.space_id ?? null,
        name: input.email.split("@")[0] ?? input.email,
        email: input.email,
        role: input.role,
      });
      return { id };
    },
  }),
);
