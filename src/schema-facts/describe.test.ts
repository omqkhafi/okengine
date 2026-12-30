/**
 * `catalogHash` of the facts is OKModel's own `describe().catalogHash`: stable
 * across schema values and processes, and no longer computed here.
 */
import { describe, expect, test } from "bun:test";
import { describe as describeSchema } from "okmodel/migrate";
import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, global } from "okmodel/tenancy";

import { okeTables } from "../tables/index.ts";
import { okeTestSchema } from "../tables/test-helpers.ts";
import { SCHEMA_FACTS_VERSION } from "./types.ts";
import { describeSchemaFacts } from "./describe.ts";
import { parseSchemaFacts } from "./read.ts";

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

describe("schema facts — foreign keys", () => {
  const tenancy = columnTenancy({ key: "tenantId", type: "text" });
  const plain = { tenancy: global("test") };
  const keysOf = async (built: object, name: string) =>
    (await describeSchemaFacts(built)).tables.find((x) => x.name === name)?.foreignKeys;

  const users = table(
    "users",
    { id: t.uuid().primaryKey(), bossId: t.uuid().references("users").nullable() },
    plain,
  );
  const posts = table(
    "posts",
    {
      id: t.uuid().primaryKey(),
      reviewedBy: t.uuid().references("users", { onDelete: "set null" }).nullable(),
      author: t.uuid().references("users", { onDelete: "cascade" }),
      run: t.text().references("oke_runs"),
      warehouseId: t.uuid(),
    },
    plain,
  );
  const app = schema({ casing: "snake", tables: [posts, users, ...okeTables], tenancy });

  test("a self key, two keys to one table and a key to an engine table, by SQL name", async () => {
    expect(await keysOf(app, "users")).toEqual([
      { columns: ["boss_id"], references: { table: "users", columns: ["id"] } },
    ]);
    // `run` names schema `oke`: the engine table is not in `public`. `warehouse_id` is no key.
    expect(await keysOf(app, "posts")).toEqual([
      { columns: ["author"], references: { table: "users", columns: ["id"] }, onDelete: "cascade" },
      {
        columns: ["reviewed_by"],
        references: { table: "users", columns: ["id"] },
        onDelete: "set null",
      },
      { columns: ["run"], references: { schema: "oke", table: "oke_runs", columns: ["id"] } },
    ]);
  });

  test("a key between tenant tables carries the tenant key", async () => {
    const built = schema({
      casing: "snake",
      tables: [
        table("users", { id: t.uuid().primaryKey() }),
        table("posts", { id: t.uuid().primaryKey(), author: t.uuid().references("users") }),
      ],
      tenancy,
    });
    expect(await keysOf(built, "posts")).toEqual([
      {
        columns: ["author", "tenant_id"],
        references: { table: "users", columns: ["id", "tenant_id"] },
      },
    ]);
  });

  test("the target's own schema is named, under casing too", async () => {
    const built = schema({
      casing: "snake",
      tables: [
        table("stockItems", { id: t.uuid().primaryKey() }, { ...plain, namespace: "shop" }),
        table(
          "orders",
          { id: t.uuid().primaryKey(), item: t.uuid().references("stockItems") },
          plain,
        ),
      ],
      tenancy,
    });
    expect(await keysOf(built, "orders")).toEqual([
      { columns: ["item"], references: { schema: "shop", table: "stock_items", columns: ["id"] } },
    ]);
  });

  test("a table without one has no `foreignKeys`, and the file reads back the same keys", async () => {
    const facts = await describeSchemaFacts(app);
    expect(facts.tables.find((x) => x.name === "oke_kv")).not.toHaveProperty("foreignKeys");
    const read = parseSchemaFacts(JSON.parse(JSON.stringify(facts)));
    expect(read.tables.map((x) => x.foreignKeys)).toEqual(facts.tables.map((x) => x.foreignKeys));
  });

  test("a damaged key in the file is an error that names the table", () => {
    const file = (key: unknown) => ({
      version: SCHEMA_FACTS_VERSION,
      catalogHash: "x",
      minPostgres: 15,
      extensions: [],
      tables: [{ name: "posts", engine: false, columns: [], foreignKeys: [key] }],
    });
    const references = { table: "users", columns: ["id"] };
    expect(() => parseSchemaFacts(file({ columns: ["a", "b"], references }))).toThrow(/"posts"/);
    expect(() => parseSchemaFacts(file({ columns: ["a"], references, onDelete: "drop" }))).toThrow(
      /unknown onDelete/,
    );
    expect(parseSchemaFacts(file({ columns: ["a"], references })).tables[0]?.foreignKeys).toEqual([
      { columns: ["a"], references },
    ]);
  });
});
