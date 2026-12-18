import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const spaces = table(
  "spaces",
  {
    id: t.text().primaryKey().default(okid()),
    key: t
      .text()
      .unique()
      .validate([v.min(1, "key_required")]),
    name: t.text().validate([v.min(1, "name_required")]),
    color: t.text().nullable(),
    created_at: t.timestamptz().defaultNow(),
  },
  { tenancy: global("Keel workspace data") },
);
