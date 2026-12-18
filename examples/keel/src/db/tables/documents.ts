import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const documents = table(
  "documents",
  {
    id: t.text().primaryKey().default(okid()),
    title: t.text().validate([v.min(1, "title_required")]),
    body: t.text().validate([v.min(1, "body_required")]),
    parent_kind: t.text().validate([v.min(1, "parent_kind_required")]),
    parent_id: t.text().validate([v.min(1, "parent_id_required")]),
    created_at: t.timestamptz().defaultNow(),
  },
  { tenancy: global("Keel workspace data") },
);
