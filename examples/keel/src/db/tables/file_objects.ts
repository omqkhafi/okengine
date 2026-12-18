import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const file_objects = table(
  "file_objects",
  {
    id: t.text().primaryKey().default(okid()),
    object_key: t.text(),
    original_name: t.text(),
    content_type: t.text(),
    size_bytes: t.bigint(),
    store_ref: t.text(),
  },
  { tenancy: global("Keel workspace data") },
);
