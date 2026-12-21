import { on, flow, http, fail } from "okengine/http";

import { db, member, shapes } from "@/core";
import { Forbidden, NotFound } from "../shapes";

/**
 * Fetch one of the caller's links by code.
 *
 * Load by `code`, then check the owner → `Forbidden` for someone else's row.
 */
export const get = on(
  http
    .get({ in: shapes.links.key("code"), out: shapes.links.row, errors: { NotFound, Forbidden } })
    .gate(member),
  flow({
    do: async ({ code }, fx) => {
      const { links } = fx.store(db);
      const row = await links.one({ where: { code } });
      if (!row) return fail.notFound({ code });
      if (row.userId !== fx.auth.userId) return fail.forbidden({ code });
      return row;
    },
  }),
);
