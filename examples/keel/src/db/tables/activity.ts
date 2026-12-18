import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const activity = table(
  "activity",
  {
    id: t.text().primaryKey().default(okid()),
    parent_kind: t.text(),
    parent_id: t.text(),
    actor_email: t.text().nullable().sensitive(),
    kind: t.text(),
    body: t.text(),
    created_at: t.timestamptz().defaultNow(),
  },
  { tenancy: global("Keel workspace data") },
);
