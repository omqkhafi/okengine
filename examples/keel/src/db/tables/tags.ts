import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const tags = table(
  "tags",
  {
    id: t.text().primaryKey().default(okid()),
    name: t.text().validate([v.min(1, "name_required")]),
    group_name: t.text().nullable(),
  },
  { tenancy: global("Keel workspace data") },
);
