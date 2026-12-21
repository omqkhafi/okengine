import { on, flow, http } from "okengine/http";

import { db, member, shapes } from "@/core";
import { links as linkTable } from "@/db/schema";
import { listResponse, pageSize } from "./_shared";
import { linkListSpec } from "./shapes";

const linkFilters = linkTable.filters(linkListSpec);

/**
 * List the caller's active (non-archived) links, newest first.
 *
 * `filters(linkListSpec)` reads the query (`code`, `url`, `sort`, `limit`,
 * `after`); the owner and `archivedAt` conditions are added here. Pages are
 * keyset: pass `meta.next.cursor` back as `after`.
 */
export const list = on(
  http.get({ in: shapes.links.filters(linkListSpec) }).gate(member),
  flow({
    do: async (input, fx) => {
      const { links } = fx.store(db);
      const { where, orderBy } = await linkFilters.parse(input);
      const limit = pageSize(input);
      const page = await links.page({
        where: { ...where, userId: fx.auth.userId ?? "", archivedAt: null },
        orderBy: orderBy ?? { createdAt: "desc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);
