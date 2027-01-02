import { on, flow, clock } from "okengine/http";
import { inList } from "okmodel/pg";

import { db, reachDigestMail } from "@/core";
import { utcDay } from "./_shared";

/** Daily 09:00 UTC Reach digest. */
const reachClock = clock.daily("links.reach", { at: "09:00" });

/**
 * Daily Reach digest (`clock.daily` 09:00 UTC).
 *
 * Yesterday’s `daily` rows, grouped by link owner, one demo inbox.
 */
export const reach = on(
  reachClock,
  flow({
    plane: "operator",
    do: async (_input, fx) => {
      const day = utcDay(fx.clock.ago("1d"));
      const { links, daily } = fx.store(db);
      const rows = await daily.find({ where: { day } }).all("the digest sums every link clicked that day");
      const codes = [...new Set(rows.map((row) => row.code))];

      const ownerByCode = new Map<string, string>();
      if (codes.length > 0) {
        const owned = await links
          .find({ select: ["code", "userId"], where: { code: inList<string>(codes) } })
          .all("one row per clicked code");
        for (const link of owned) ownerByCode.set(link.code, link.userId);
      }

      const totals = new Map<string, number>();
      for (const row of rows) {
        const userId = ownerByCode.get(String(row.code));
        if (!userId) continue;
        totals.set(userId, (totals.get(userId) ?? 0) + Number(row.clicks));
      }
      const owners = [...totals.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([userId, clicks]) => ({ userId, clicks }));
      const total = owners.reduce((sum, o) => sum + o.clicks, 0);

      await fx.send(reachDigestMail, {
        to: "you@example.com",
        data: { day, total, owners },
      });
      return { day, total, owners };
    },
  }),
);
