import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const activity = table(
  "activity",
  {
    id: t.text().primaryKey().default(okid()),
    parentKind: t.text(),
    parentId: t.text(),
    actorEmail: t.text().nullable().sensitive(),
    kind: t.text(),
    body: t.text(),
    createdAt: t.timestamptz().defaultNow(),
  },
  { tenancy: global("Keel workspace data") },
);
