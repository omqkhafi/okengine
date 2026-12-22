/**
 * Widened `field.*` surface — inference, options round-trip, and runtime
 * auto-DDL across the full Postgres column types.
 */

import { describe, expect, test } from "bun:test";
import type { FieldBuilder } from "./schema-decl.ts";
import { ddlTypeOf, resolveColumns, type ResolvedColumn } from "./table.ts";
import { field, id, store } from "../store.ts";

// ---------------------------------------------------------------------------
// Declare-site inference
// ---------------------------------------------------------------------------

describe("field.* — widened inference", () => {
  test("text with enum narrows to literal union", () => {
    const col = field
      .text({ enum: ["todo", "doing", "done"] as const })
      .notNull()
      .finalize("status");
    expect(col.sqlType).toBe("text");
  });

  test("varchar / char carry length + enum options", () => {
    const v = field.varchar({ length: 256 }).finalize("slug");
    expect(v.sqlType).toBe("varchar");
    expect(v.typeOptions?.length).toBe(256);

    const c = field.char({ length: 2 }).finalize("country");
    expect(c.sqlType).toBe("char");
    expect(c.typeOptions?.length).toBe(2);

    const e = field.varchar({ enum: ["a", "b"] as const }).finalize("letter");
    expect(e.sqlType).toBe("varchar");
    expect(e.typeOptions?.enumValues).toEqual(["a", "b"]);
  });

  test("bigint modes round-trip through finalize", () => {
    expect(field.bigint().finalize("a").typeOptions?.mode).toBe("number");
    expect(field.bigint({ mode: "bigint" }).finalize("b").typeOptions?.mode).toBe("bigint");
    expect(field.bigint({ mode: "string" }).finalize("c").typeOptions?.mode).toBe("string");
  });

  test("serial family implies notNull", () => {
    expect(field.serial().finalize("s").notNull).toBe(true);
    expect(field.smallserial().finalize("ss").notNull).toBe(true);
    expect(field.bigserial().finalize("bs").notNull).toBe(true);
    expect(field.bigserial({ mode: "bigint" }).finalize("bs2").typeOptions?.mode).toBe("bigint");
  });

  test("numeric precision/scale/mode round-trip; decimal aliases numeric", () => {
    const n = field.numeric({ precision: 10, scale: 2 }).finalize("amount");
    expect(n.sqlType).toBe("numeric");
    expect(n.typeOptions?.precision).toBe(10);
    expect(n.typeOptions?.scale).toBe(2);

    const m = field.numeric({ mode: "number" }).finalize("amt_num");
    expect(m.typeOptions?.mode).toBe("number");

    const d = field.decimal({ precision: 6, scale: 3 }).finalize("rate");
    expect(d.sqlType).toBe("numeric");
    expect(d.typeOptions).toEqual({ precision: 6, scale: 3 });
  });

  test("temporal defaults are date mode; string opt-in recorded", () => {
    // Default timestamp is date mode.
    const ts = field.timestamp().finalize("created");
    expect(ts.sqlType).toBe("timestamp");
    expect(ts.typeOptions?.mode).toBe("date");

    const tsStr = field.timestamp({ mode: "string" }).finalize("wire_at");
    expect(tsStr.typeOptions?.mode).toBe("string");

    const tsTz = field.timestamp({ withTimezone: true, precision: 6 }).finalize("seen_at");
    expect(tsTz.typeOptions?.withTimezone).toBe(true);
    expect(tsTz.typeOptions?.precision).toBe(6);

    const d = field.date().finalize("day");
    expect(d.sqlType).toBe("date");
    expect(d.typeOptions?.mode).toBe("date");

    const dStr = field.date({ mode: "string" }).finalize("wire_day");
    expect(dStr.typeOptions?.mode).toBe("string");
  });

  test("time is string-physics; interval carries fields qualifier", () => {
    const t = field.time({ precision: 3 }).finalize("at");
    expect(t.typeOptions?.precision).toBe(3);

    const i = field.interval({ fields: "year to month", precision: 2 }).finalize("span");
    expect(i.sqlType).toBe("interval");
    expect(i.typeOptions?.fields).toBe("year to month");
    expect(i.typeOptions?.precision).toBe(2);
  });

  test("point / line default to tuple mode", () => {
    const p = field.point().finalize("loc");
    expect(p.typeOptions?.mode).toBe("tuple");
    const xy = field.point({ mode: "xy" }).finalize("loc_xy");
    expect(xy.typeOptions?.mode).toBe("xy");

    const l = field.line().finalize("ln");
    expect(l.typeOptions?.mode).toBe("tuple");
    const abc = field.line({ mode: "abc" }).finalize("ln_abc");
    expect(abc.typeOptions?.mode).toBe("abc");
  });

  test("network + binary + json factories record their sql type", () => {
    expect(field.uuid().finalize("u").sqlType).toBe("uuid");
    expect(field.bytea().finalize("blob_col").sqlType).toBe("bytea");
    expect(field.json().finalize("meta").sqlType).toBe("json");
    expect(field.jsonb().finalize("doc").sqlType).toBe("jsonb");
    expect(field.inet().finalize("ip").sqlType).toBe("inet");
    expect(field.cidr().finalize("net").sqlType).toBe("cidr");
    expect(field.macaddr().finalize("mac").sqlType).toBe("macaddr");
    expect(field.macaddr8().finalize("mac8").sqlType).toBe("macaddr8");
    expect(field.boolean().finalize("active").sqlType).toBe("boolean");
    expect(field.smallint().finalize("small").sqlType).toBe("smallint");
    expect(field.real().finalize("r").sqlType).toBe("real");
    expect(field.doublePrecision().finalize("d").sqlType).toBe("doublePrecision");
  });

  test(".type<T>() override preserves state and nullability", () => {
    const branded = field.uuid().primaryKey().finalize("id") as unknown as ReturnType<
      FieldBuilder<string, true>["type"]
    >;
    void branded;

    const b = field.text();
    const overridden = b.type<{ brand: "x" }>();
    const col = (overridden as FieldBuilder<unknown, false>).notNull().finalize("thing");
    expect(col.sqlType).toBe("text");
    expect(col.notNull).toBe(true);
  });

  test(".okid() is a prepared id default — string columns only", () => {
    const col = field.text().notNull().okid();
    const decl = col.finalize("id");
    expect(decl.defaultFnKind).toBe("id");
    expect(typeof decl.defaultFn).toBe("function");
    expect(String(decl.defaultFn!())).toMatch(/^[A-Za-z0-9-_]{21}$/);

    // Non-string columns reject .okid() at the type level.
    // @ts-expect-error — .okid() requires a string-typed column
    field.integer().okid();
    // @ts-expect-error — shared builder widened to unknown does not permit .okid()
    (field.text() as FieldBuilder<unknown, false>).okid();
  });

  test("field.id() is a prepared default-generation-id text column", () => {
    const col = field.id().primaryKey().finalize("id");
    expect(col.sqlType).toBe("text");
    expect(col.notNull).toBe(true);
    expect(col.primaryKey).toBe(true);
    expect(col.defaultFnKind).toBe("id");
    expect(typeof col.defaultFn).toBe("function");
    expect(String(col.defaultFn!())).toMatch(/^[A-Za-z0-9-_]{21}$/);
  });

  test("field.okid() is an explicit OK-ID text column", () => {
    const col = field.okid().primaryKey().finalize("id");
    expect(col.sqlType).toBe("text");
    expect(col.notNull).toBe(true);
    expect(col.defaultFnKind).toBe("id");
    expect(String(col.defaultFn!())).toMatch(/^[A-Za-z0-9-_]{21}$/);
  });

  test(".now() is a prepared default — resolved to the column's temporal mode", () => {
    // number-shaped column → epoch-ms.
    const col = field.integer().notNull().now();
    const decl = col.finalize("at");
    expect(decl.defaultFnKind).toBe("now");
    expect(typeof decl.defaultFn).toBe("function");
    const v = decl.defaultFn!();
    expect(typeof v).toBe("number");
    expect(v).toBeGreaterThan(0);

    // timestamp (default date mode) → Date object.
    const at = field.timestamp().notNull().now().finalize("seen_at");
    expect(at.defaultFnKind).toBe("nowDate");
    expect(at.defaultFn!() instanceof Date).toBe(true);

    // timestamp ({ mode: "string" }) → ISO-8601 string.
    const born = field.timestamp({ mode: "string" }).notNull().now().finalize("born_at");
    expect(born.defaultFnKind).toBe("nowIso");
    expect(typeof born.defaultFn!()).toBe("string");
  });

  test(".okid()/.now() chain through constraints like defaultFn", () => {
    const viaShorthand = field.text().primaryKey().okid().finalize("id");
    const viaDefaultFn = field.text().primaryKey().defaultFn(id).finalize("id");
    expect(viaShorthand.defaultFnKind).toBe(viaDefaultFn.defaultFnKind);
    expect(viaShorthand.defaultFnKind).toBe("id");

    const atShorthand = field.integer().notNull().now().finalize("created_ms");
    expect(atShorthand.defaultFnKind).toBe("now");

    const tsShorthand = field.timestamp().notNull().now().finalize("created_at");
    expect(tsShorthand.defaultFnKind).toBe("nowDate");

    const dateShorthand = field.timestamp({ mode: "string" }).notNull().now().finalize("born_at");
    expect(dateShorthand.defaultFnKind).toBe("nowIso");
  });

  test("options survive schemaTable finalize", () => {
    const events = store.schema.table("events", {
      id: field.uuid().primaryKey().defaultFn(id),
      kind: field.varchar({ length: 64 }).notNull(),
      payload: field.jsonb(),
      at: field.timestamp({ precision: 6, withTimezone: true }).notNull(),
      amount: field.numeric({ precision: 12, scale: 4 }),
    });
    expect(events.columns.kind.typeOptions?.length).toBe(64);
    expect(events.columns.at.typeOptions).toEqual({
      precision: 6,
      withTimezone: true,
      mode: "date",
    });
    expect(events.columns.amount.typeOptions).toEqual({ precision: 12, scale: 4 });
  });
});

// ---------------------------------------------------------------------------
// Runtime auto-DDL — shared mapper
// ---------------------------------------------------------------------------

describe("ddlTypeOf — unparameterized PG DDL names", () => {
  test("int family maps per width rules", () => {
    expect(ddlTypeOf("smallint")).toBe("INTEGER");
    expect(ddlTypeOf("smallserial")).toBe("INTEGER");
    expect(ddlTypeOf("integer")).toBe("BIGINT");
    expect(ddlTypeOf("bigint")).toBe("BIGINT");
    expect(ddlTypeOf("serial")).toBe("BIGINT");
    expect(ddlTypeOf("bigserial")).toBe("BIGINT");
  });

  test("float family splits REAL vs DOUBLE PRECISION vs NUMERIC", () => {
    expect(ddlTypeOf("real")).toBe("REAL");
    expect(ddlTypeOf("doublePrecision")).toBe("DOUBLE PRECISION");
    expect(ddlTypeOf("numeric")).toBe("NUMERIC");
  });

  test("json/jsonb collapse to JSONB; bytea/geometric/temporals map", () => {
    expect(ddlTypeOf("json")).toBe("JSONB");
    expect(ddlTypeOf("jsonb")).toBe("JSONB");
    expect(ddlTypeOf("bytea")).toBe("BYTEA");
    expect(ddlTypeOf("point")).toBe("POINT");
    expect(ddlTypeOf("line")).toBe("LINE");
    expect(ddlTypeOf("timestamp")).toBe("TIMESTAMP");
    expect(ddlTypeOf("date")).toBe("DATE");
  });

  test("text-shaped types fall back to TEXT", () => {
    for (const t of [
      "text",
      "varchar",
      "char",
      "uuid",
      "time",
      "interval",
      "inet",
      "cidr",
      "macaddr",
      "macaddr8",
    ]) {
      expect(ddlTypeOf(t)).toBe("TEXT");
    }
    expect(ddlTypeOf("something-new")).toBe("TEXT");
  });

  test("resolveColumns consumes the mapper on TableHandles", () => {
    const handle = {
      name: "mixed",
      columns: {
        id: { name: "id" },
        count: { name: "count", sqlType: "integer" },
        active: { name: "active", sqlType: "boolean" },
        doc: { name: "doc", sqlType: "jsonb" },
        at: { name: "at", sqlType: "timestamp" },
      },
    };
    const cols = resolveColumns(handle) as ResolvedColumn[];
    expect(cols.map((c) => c.sqlName)).toEqual(["id", "count", "active", "doc", "at"]);
    expect(cols.find((c) => c.sqlName === "id")!.sqlType).toBe("TEXT");
    expect(cols.find((c) => c.sqlName === "count")!.sqlType).toBe("BIGINT");
    expect(cols.find((c) => c.sqlName === "active")!.sqlType).toBe("BOOLEAN");
    expect(cols.find((c) => c.sqlName === "doc")!.sqlType).toBe("JSONB");
    expect(cols.find((c) => c.sqlName === "at")!.sqlType).toBe("TIMESTAMP");
  });
});
