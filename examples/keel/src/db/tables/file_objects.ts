import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const file_objects = table(
  "file_objects",
  {
    id: t.text().primaryKey().default(okid()),
    objectKey: t.text(),
    originalName: t.text(),
    contentType: t.text(),
    sizeBytes: t.bigint(),
    storeRef: t.text(),
  },
  { tenancy: global("Keel workspace data") },
);
