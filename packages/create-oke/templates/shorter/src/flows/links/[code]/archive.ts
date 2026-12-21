import { on, flow, http, fail } from "okengine/http";

import { db, linksMutate, redirects, shapes } from "@/core";
import { Forbidden, NotFound } from "../shapes";

/**
 * Soft-archive a link the caller owns.
 *
 * 1. Owner check
 * 2. Stamp `archivedAt` from `fx.clock`
 * 3. Drop KV so `GET /:code` cannot 302 an archived link
 */
export const archive = on(
  http
    .post({
      in: shapes.links.key("code"),
      out: shapes.links.row,
      errors: { NotFound, Forbidden },
    })
    .gate(linksMutate),
  flow({
    do: async ({ code }, fx) => {
      const { links } = fx.store(db);
      const row = await links.one({ where: { code } });
      if (!row) return fail.notFound({ code });
      if (row.userId !== fx.auth.userId) return fail.forbidden({ code });

      const archivedAt = new Date(fx.clock.now()).toISOString();
      const [archived] = await links.update(
        { where: { id: row.id }, set: { archivedAt } },
        { returning: true },
      );
      await fx.store(redirects).delete(code);
      return archived ?? fail.notFound({ code });
    },
  }),
);
