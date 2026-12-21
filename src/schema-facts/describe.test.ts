/**
 * `catalogHash` of the facts is OKModel's own `describe().catalogHash`: stable
 * across schema values and processes, and no longer computed here.
 */
import { describe, expect, test } from "bun:test";
import { describe as describeSchema } from "okmodel/migrate";
import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, global } from "okmodel/tenancy";

import { okeTestSchema } from "../tables/test-helpers.ts";
import { SCHEMA_FACTS_VERSION } from "./types.ts";
import { describeSchemaFacts } from "./describe.ts";

/** What 0.25 builds before this change computed itself: SHA-256 of `JSON.stringify(catalog)`. */
const sha256OfJson = (value: unknown): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

const withDefault = (label: string) =>
  schema({
    tables: [
      table(
        "things",
        { id: t.text().primaryKey(), label: t.text().default(label) },
        { tenancy: global("test") },
      ),
    ],
    tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  });

describe("schema facts — catalogHash", () => {
  test("is OKModel's catalogHash, and equals startupHash for a schema() value", async () => {
    const built = okeTestSchema();
    const description = describeSchema(built as never);
    const facts = await describeSchemaFacts(built);
    expect(facts.catalogHash).toBe(description.catalogHash);
    expect(facts.catalogHash).toBe(description.startupHash);
    expect(facts.catalogHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("two separately built schemas of one declaration hash alike", async () => {
    const [a, b] = [
      await describeSchemaFacts(okeTestSchema()),
      await describeSchemaFacts(okeTestSchema()),
    ];
    expect(a.catalogHash).toBe(b.catalogHash);
  });

  test("a changed schema hashes differently", async () => {
    const a = await describeSchemaFacts(withDefault("one"));
    const b = await describeSchemaFacts(withDefault("two"));
    expect(a.catalogHash).not.toBe(b.catalogHash);
  });

  test("the engine tables hash as the earlier SHA-256 over the catalog JSON did", async () => {
    const built = okeTestSchema();
    expect((await describeSchemaFacts(built)).catalogHash).toBe(
      sha256OfJson(describeSchema(built as never).catalog),
    );
    expect((await describeSchemaFacts(withDefault("plain ascii"))).catalogHash).toBe(
      sha256OfJson(describeSchema(withDefault("plain ascii") as never).catalog),
    );
  });

  test("text outside ASCII is where OKModel's hash and the earlier one differ", async () => {
    // OKModel hashes its own canonical text, which JSON.stringify does not reproduce for
    // non-ASCII characters. The Manifest diff classes the one-time change as `no-impact`.
    const built = withDefault("héllo 日本");
    const facts = await describeSchemaFacts(built);
    expect(facts.catalogHash).toBe(describeSchema(built as never).catalogHash);
    expect(facts.catalogHash).not.toBe(sha256OfJson(describeSchema(built as never).catalog));
  });

  test("the facts file is at version 2", async () => {
    expect(SCHEMA_FACTS_VERSION).toBe(2);
    expect((await describeSchemaFacts(okeTestSchema())).version).toBe(2);
  });
});

describe("schema facts — field keys", () => {
  test("a column carries its field key when it differs from the SQL name (casing or .sqlName())", async () => {
    const built = schema({
      casing: "snake",
      tables: [
        table("jobs", {
          id: t.text().primaryKey(),
          dueDate: t.text(),
          owner: t.text().sqlName("owned_by"),
        }),
      ],
    });
    const columns = (await describeSchemaFacts(built)).tables.find(
      (x) => x.name === "jobs",
    )!.columns;
    const field = (name: string) => columns.find((c) => c.name === name)?.field;
    expect(field("due_date")).toBe("dueDate");
    expect(field("owned_by")).toBe("owner");
    expect(field("id")).toBeUndefined();
  });
});

describe("schema facts — watch", () => {
  test("a table that declares watch() is flagged; notify: false and no watch are not", async () => {
    const built = schema({
      tables: [
        table("a", { id: t.text().primaryKey() }, { tenancy: global("test"), watch: watch() }),
        table(
          "b",
          { id: t.text().primaryKey() },
          { tenancy: global("test"), watch: watch({ notify: false }) },
        ),
        table("c", { id: t.text().primaryKey() }, { tenancy: global("test") }),
      ],
      tenancy: columnTenancy({ key: "tenantId", type: "text" }),
    });
    const facts = await describeSchemaFacts(built);
    const watched = (name: string) => facts.tables.find((x) => x.name === name)?.watch;
    expect(watched("a")).toBe(true);
    expect(watched("b")).toBeUndefined();
    expect(watched("c")).toBeUndefined();
  });
});
