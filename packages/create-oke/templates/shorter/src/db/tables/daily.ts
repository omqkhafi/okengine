import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

/** Per-day click totals keyed by `links.code`. */
export const daily = table(
  "daily",
  {
    id: t.text().primaryKey().default(okid()),
    code: t.text(),
    day: t.text(),
    clicks: t.integer().default(0),
  },
  {
    tenancy: global("Shorter click totals"),
    foreignKeys: () => ({
      daily_code_links_code_fkey: {
        columns: ["code"],
        references: { table: "links", columns: ["code"] },
        onDelete: "cascade",
      },
    }),
  },
);
