import { on, flow, http, fail } from "okengine";

import { db, member, shapes } from "@/core";
import { inbox as inboxTable } from "@/db/schema";
import { listResponse, pageSize } from "@/lib/page";
import { Ok } from "@/lib/shapes";

const listSpec = {
  allow: { kind: ["eq", "in"], read_at: ["eq"] },
  sort: ["created_at", "kind"],
} as const;
const inboxFilters = inboxTable.filters(listSpec);

/**
 * The caller's inbox, newest first. The member is the caller — `member_email` is
 * not a filter a request can name.
 */
export const list = on(
  http.get("/inbox", { in: shapes.inbox.filters(listSpec) }).gate(member),
  flow("inbox.list", {
    do: async (input, fx) => {
      const { inbox } = fx.store(db);
      const { where, orderBy } = await inboxFilters.parse(input);
      const limit = pageSize(input);
      const page = await inbox.page({
        where: { ...where, member_email: fx.auth.userId ?? "" },
        orderBy: orderBy ?? { created_at: "desc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);

/** Mark one inbox row read. */
export const read = on(
  http.post("/inbox/:id/read", { in: shapes.inbox.key(), out: Ok }).gate(member),
  flow("inbox.read", {
    do: async ({ id }, fx) => {
      const { inbox } = fx.store(db);
      const { count } = await inbox.update({
        where: { id },
        set: { read_at: new Date(fx.clock.now()).toISOString() },
      });
      return count === 0 ? fail.notFound({ id }) : { ok: true as const };
    },
  }),
);
