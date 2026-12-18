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
    ownerEmail: t.text().nullable().sensitive(),
    targetDate: t.timestamptz().nullable(),
    createdAt: t.timestamptz().defaultNow(),
    updatedAt: t.timestamptz().defaultNow(),
  },
  { tenancy: global("Keel workspace data") },
);
