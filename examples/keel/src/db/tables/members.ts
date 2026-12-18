import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

export const members = table(
  "members",
  {
    id: t.text().primaryKey().default(okid()),
    space_id: t.text().nullable(),
    name: t.text(),
    email: t
      .text()
      .validate([v.min(1, "email_required")])
      .sensitive(),
    role: t.text().validate([v.min(1, "role_required")]),
    created_at: t.timestamptz().defaultNow(),
  },
  {
    tenancy: global("Keel workspace data"),
    foreignKeys: () => ({
      members_space_id_spaces_id_fkey: {
        columns: ["space_id"],
        references: { table: "spaces", columns: ["id"] },
        onDelete: "set null",
      },
    }),
  },
);
