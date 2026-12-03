import { describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { columnTenancy, global } from "okmodel/tenancy";

import { isOkModelSchema } from "./okmodel-schema.ts";

describe("isOkModelSchema", () => {
  test("accepts the result of okmodel schema()", () => {
    const things = table("things", { id: t.text().primaryKey() }, { tenancy: global("test") });
    const built = schema({
      tables: [things],
      tenancy: columnTenancy({ key: "tenantId", type: "text" }),
    });
    expect(isOkModelSchema(built)).toBe(true);
  });

  test("rejects the table-record form and non-objects", () => {
    expect(isOkModelSchema({})).toBe(false);
    expect(isOkModelSchema({ notes: { columns: {} } })).toBe(false);
    expect(isOkModelSchema(undefined)).toBe(false);
    expect(isOkModelSchema(null)).toBe(false);
    expect(isOkModelSchema("schema")).toBe(false);
  });

  test("rejects a lookalike missing the catalog, model or types", () => {
    expect(isOkModelSchema({ tables: [], catalog: {}, model: {} })).toBe(false);
    expect(isOkModelSchema({ tables: [], catalog: {}, types: "inferred" })).toBe(false);
    expect(isOkModelSchema({ catalog: {}, model: {}, types: "inferred" })).toBe(false);
  });
});
