/** The runtime runs no DDL: `requireEngineTables` reads the catalog and stops with OKE1115. */
import { describe, expect, test } from "bun:test";

import { OkeError } from "../kernel/errors.ts";
import { isDuplicateRelation, requireEngineTables, tableExists } from "./pg-ddl.ts";

/** A catalog that knows `present`, and records every statement it is sent. */
function catalog(present: readonly string[]) {
  const statements: string[] = [];
  return {
    statements,
    async query(statement: string) {
      statements.push(statement);
      const name = /to_regclass\('([^']+)'\)/.exec(statement)?.[1] ?? "";
      return [{ found: present.includes(name) ? name : null }];
    },
  };
}

describe("tableExists", () => {
  test("reads the catalog: a regclass name is found, null is not", async () => {
    expect(await tableExists(catalog(["oke_kv"]), "oke_kv")).toBe(true);
    expect(await tableExists(catalog([]), "oke_kv")).toBe(false);
  });
});

describe("requireEngineTables", () => {
  test("passes when every table is there, and sends only catalog reads", async () => {
    const sql = catalog(["oke_a", "oke_b"]);
    await requireEngineTables(sql, "the test", ["oke_a", "oke_b"]);
    expect(sql.statements.every((statement) => /^SELECT to_regclass/.test(statement))).toBe(true);
  });

  test("stops with OKE1115 naming each missing table and the migration to run", async () => {
    const sql = catalog(["oke_a"]);
    const error = await requireEngineTables(sql, "the test driver", [
      "oke_a",
      "oke_b",
      "oke_c",
    ]).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(OkeError);
    const oke = error as OkeError;
    expect(oke.code).toBe(1115);
    expect(oke.message).toContain("the test driver");
    expect(oke.message).toContain("oke_b, oke_c");
    expect(oke.message).not.toContain("oke_a,");
    expect(oke.message).toMatch(/oke migrate/);
  });

  test("a schema-qualified name is asked for as written", async () => {
    const sql = catalog(['"oke_console"."oke_operators"']);
    await requireEngineTables(sql, "the Console", ['"oke_console"."oke_operators"']);
  });
});

describe("isDuplicateRelation", () => {
  test("23505 and 42P07 are a lost race, another code is not", () => {
    expect(isDuplicateRelation(Object.assign(new Error("dup"), { code: "23505" }))).toBe(true);
    expect(isDuplicateRelation(Object.assign(new Error("exists"), { errno: "42P07" }))).toBe(true);
    expect(
      isDuplicateRelation(Object.assign(new Error("wrapped"), { cause: { code: "23505" } })),
    ).toBe(true);
    expect(isDuplicateRelation(Object.assign(new Error("syntax"), { code: "42601" }))).toBe(false);
  });
});
