import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const inbox = table(
  "inbox",
  {
    id: t.text().primaryKey().default(okid()),
    memberEmail: t.text(),
    kind: t.text(),
    title: t.text(),
    refId: t.text(),
    readAt: t.timestamptz().nullable(),
    createdAt: t.timestamptz().defaultNow(),
  },
  { tenancy: global("Keel workspace data") },
);
