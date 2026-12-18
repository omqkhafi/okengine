import { on, flow, clock } from "okengine/http";
import { lte } from "okmodel/pg";

import { db, redirects } from "@/core";

/** Hourly sweep of expired links. */
const expireClock = clock.every("links.expire", "1h");

/**
 * Hourly sweep — archive past `expiresAt` and drop KV.
 *
 * One UPDATE stamps live rows past `fx.clock.now()` (not SQL `now()`).
 * KV has no WHERE, so codes still delete one at a time after the stamp.
 * Public `GET /:code` then 404s.
 */
export const expire = on(
  expireClock,
  flow({
    do: async (_input, fx) => {
      const { links } = fx.store(db);
      const now = new Date(fx.clock.now()).toISOString();
      const where = { archivedAt: null, expiresAt: lte(now) };
      const rows = await links
        .find({ select: ["code"], where })
        .all("the sweep archives every expired link");
      if (rows.length === 0) return { archived: 0 };

      await links.update({ where, set: { archivedAt: now } });
      for (const { code } of rows) await fx.store(redirects).delete(code);
      return { archived: rows.length };
    },
  }),
);
