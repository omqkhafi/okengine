/**
 * Which OKModel `store.sql` carries the engine tables — the selection rule.
 */

import { describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { columnTenancy, global } from "okmodel/tenancy";
import { okeTables } from "../../tables/index.ts";
import {
  carriesEngineTables,
  ENGINE_STATE_TABLES,
  EngineStateSelectionError,
  selectEngineStore,
} from "./engine-model.ts";

const tenancy = columnTenancy({ key: "tenantId", type: "text" });
const widgets = table(
  "widgets",
  { id: t.text().primaryKey(), label: t.text() },
  { tenancy: global("test") },
);

const appOnly = schema({ tables: [widgets], tenancy });
const engineAndApp = schema({ tables: [...okeTables, widgets], tenancy });
const engineOnly = schema({ tables: [...okeTables], tenancy });
const partial = schema({
  tables: okeTables.filter((tbl) => tbl.name !== "oke_instances"),
  tenancy,
});

describe("engine table selection", () => {
  test("the required tables are exactly the tables of okeTables", () => {
    expect([...ENGINE_STATE_TABLES].sort()).toEqual(okeTables.map((tbl) => tbl.name).sort());
  });

  test.each(["oke_journal_runs", "oke_idempotency", "oke_crons", "oke_signal_messages"])(
    "a schema without %s does not carry the engine",
    (missing) => {
      const without = schema({ tables: okeTables.filter((tbl) => tbl.name !== missing), tenancy });
      expect(carriesEngineTables(without)).toBe(false);
    },
  );

  test("a schema carries the engine tables only when it has all of them", () => {
    expect(carriesEngineTables(appOnly)).toBe(false);
    expect(carriesEngineTables(partial)).toBe(false);
    expect(carriesEngineTables(engineOnly)).toBe(true);
    expect(carriesEngineTables(engineAndApp)).toBe(true);
  });

  test("no store, or none that carries them, selects nothing", () => {
    expect(selectEngineStore([])).toBeUndefined();
    expect(selectEngineStore([{ name: "app", schema: appOnly }])).toBeUndefined();
    expect(selectEngineStore([{ name: "half", schema: partial }])).toBeUndefined();
  });

  test("the one store that carries them is selected, among others", () => {
    expect(
      selectEngineStore([
        { name: "app", schema: appOnly },
        { name: "main", schema: engineAndApp },
      ]),
    ).toBe("main");
  });

  test("two stores that carry them fail, naming both", () => {
    let error: unknown;
    try {
      selectEngineStore([
        { name: "primary", schema: engineAndApp },
        { name: "app", schema: appOnly },
        { name: "archive", schema: engineOnly },
      ]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EngineStateSelectionError);
    expect((error as EngineStateSelectionError).stores).toEqual(["primary", "archive"]);
    expect((error as Error).message).toContain('"primary"');
    expect((error as Error).message).toContain('"archive"');
    expect((error as Error).message).not.toContain('"app"');
  });
});
