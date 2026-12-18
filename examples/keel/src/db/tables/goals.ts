import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const goals = table(
  "goals",
  {
    id: t.text().primaryKey().default(okid()),
    name: t.text().validate([v.min(1, "name_required")]),
    status: t.text().default("active"),
    owner_email: t.text().nullable().sensitive(),
    target_date: t.timestamptz().nullable(),
    created_at: t.timestamptz().defaultNow(),
    updated_at: t.timestamptz().defaultNow(),
  },
  { tenancy: global("Keel workspace data") },
);
