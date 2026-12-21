import { on, flow, http, fail } from "okengine/http";

import { db, member, shapes } from "@/core";
import { Forbidden, LinkReportOut, NotFound } from "../shapes";

/**
 * Daily click rows for a link the caller owns — owner check on `links`, then
 * the `daily` rows for that code, oldest day first.
 */
export const report = on(
  http
    .get({
      in: shapes.links.key("code"),
      out: LinkReportOut,
      errors: { NotFound, Forbidden },
    })
    .gate(member),
  flow({
    do: async ({ code }, fx) => {
      const { links, daily } = fx.store(db);
      const row = await links.one({ where: { code } });
      if (!row) return fail.notFound({ code });
      if (row.userId !== fx.auth.userId) return fail.forbidden({ code });

      const rows = await daily
        .find({ where: { code }, orderBy: { day: "asc" } })
        .all("one row per day the link was clicked");
      return {
        code,
        clicks: Number(row.clicks),
        days: rows.map(({ day, clicks }) => ({ day, clicks: Number(clicks) })),
      };
    },
  }),
);
