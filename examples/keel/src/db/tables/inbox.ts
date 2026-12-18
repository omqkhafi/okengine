import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const inbox = table(
  "inbox",
  {
    id: t.text().primaryKey().default(okid()),
    member_email: t.text(),
    kind: t.text(),
    title: t.text(),
    ref_id: t.text(),
    read_at: t.timestamptz().nullable(),
    created_at: t.timestamptz().defaultNow(),
  },
  { tenancy: global("Keel workspace data") },
);
