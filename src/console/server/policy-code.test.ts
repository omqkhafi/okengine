import { describe, expect, test } from "bun:test";
import * as pg from "okmodel/pg";
import { describe as describeSchema } from "okmodel/migrate";
import "okmodel/policy";

import { policyCode, type PolicyFacts } from "./policy-code.ts";

const POLICY: PolicyFacts = {
  name: "owner_only",
  command: "ALL",
  permissive: true,
  roles: ["public"],
  using: "(owner_id = 'u1'::text)",
  check: null,
};

/** The policy OKModel declares from the offered source. */
function declared(code: string) {
  const options = code.slice(code.indexOf("policies:"));
  const policies = new Function("sql", `return ({ ${options} }).policies`)(pg.sql) as never;
  const notes = pg.table(
    "notes",
    { id: pg.t.text().primaryKey(), ownerId: pg.t.text() },
    { policies },
  );
  const { catalog } = describeSchema(pg.schema({ tables: [notes], casing: "snake" }));
  const found = catalog.objects.find((object) => object.kind === "policy") as unknown as {
    readonly identity: { readonly name: string };
    readonly definition: Readonly<Record<string, unknown>>;
  };
  return { name: found.identity.name, ...found.definition };
}

describe("policyCode", () => {
  test("OKModel declares the same policy from the source", () => {
    const code = policyCode(POLICY)!;
    expect(code).toContain('import { sql } from "okmodel/pg";');
    expect(code).toContain('import "okmodel/policy";');
    expect(declared(code)).toMatchObject({
      name: "owner_only",
      command: "all",
      expression: POLICY.using,
    });
    // OKModel leaves the roles out for `public`, and names the app role when `to` is missing.
    expect(declared(code)).not.toHaveProperty("roles");
  });

  test("keeps a restrictive policy, its check, its roles and a quoted name", () => {
    const code = policyCode({
      name: "no moves",
      command: "UPDATE",
      permissive: false,
      roles: ["app", "admin"],
      using: "true",
      check: "(owner_id <> `x`)".replaceAll("`", "'"),
    })!;
    expect(code).toContain('"no moves": {');
    expect(declared(code)).toMatchObject({
      name: "no moves",
      command: "update",
      restrictive: true,
      roles: ["app", "admin"],
      check: "(owner_id <> 'x')",
    });
  });

  test("a backtick, a backslash and a template hole stay text", () => {
    const using = "(owner_id = '`\\d${x}'::text)";
    expect(declared(policyCode({ ...POLICY, using })!)).toMatchObject({ expression: using });
  });

  test("line breaks PostgreSQL prints become spaces, but one inside a literal has no source", () => {
    expect(policyCode({ ...POLICY, using: "(a\n   AND b)" })).toContain("(a AND b)");
    expect(policyCode({ ...POLICY, using: "(owner_id = 'a\nb')" })).toBeNull();
  });
});
