import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { schema, table, t } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

import type { Manifest } from "../manifest/types.ts";
import { validateManifest } from "../manifest/validate.ts";
import { describeSchemaFacts } from "../schema-facts/describe.ts";
import type { SchemaFacts } from "../schema-facts/types.ts";
import { extractManifest } from "./extract.ts";
import { okeTables } from "../tables/index.ts";
import { appSchema } from "./fixtures/okmodel-app/db/schema.ts";

const fixtureRoot = new URL("./fixtures/okmodel-app", import.meta.url).pathname;
const goldenUrl = new URL("./fixtures/okmodel-app.expected.json", import.meta.url);

/** Real `describe()` of the fixture schema, as the CLI step would write it. */
async function fixtureFacts(): Promise<SchemaFacts> {
  return describeSchemaFacts(appSchema, {
    source: { path: "db/schema.ts", export: "appSchema" },
    generator: "okengine@test",
    now: () => new Date(0),
  });
}

describe("OKModel store — Manifest from real describe()", () => {
  test("golden Manifest: application tables apart from engine tables", async () => {
    const facts = await fixtureFacts();
    const manifest = await extractManifest({ rootDir: fixtureRoot, schemaFacts: { file: facts } });
    const expected = JSON.parse(await Bun.file(goldenUrl).text()) as Manifest;
    expect(manifest).toEqual(expected);
    expect((await validateManifest(manifest)).ok).toBe(true);
  });

  test("engine tables (okeTables and okeVaultTables) are marked and kept apart", async () => {
    const facts = await fixtureFacts();
    const store = (await extractManifest({ rootDir: fixtureRoot, schemaFacts: { file: facts } }))
      .stores!["main"]!;
    expect(Object.keys(store.tables!)).toEqual(["notes", "tags"]);
    expect(store.engineTables).toHaveLength(17 + 5);
    expect(store.engineTables).toContain("oke_vault_secrets");
    expect(store.engineTables).toContain("oke_journal_runs");
    expect(facts.tables.filter((t) => t.engine)).toHaveLength(17 + 5);
    expect(store.okmodel).toEqual({
      catalogHash: facts.catalogHash,
      minPostgres: facts.minPostgres,
      extensions: [],
    });
  });

  test("columns take the Manifest's existing column shape", async () => {
    const facts = await fixtureFacts();
    const notes = (await extractManifest({ rootDir: fixtureRoot, schemaFacts: { file: facts } }))
      .stores!["main"]!.tables!["notes"]!;
    expect(notes.columns!["slug"]).toEqual({ type: "varchar", length: 80, nullable: false });
    expect(notes.columns!["body"]).toEqual({ type: "text", nullable: true });
    expect(notes.columns!["created_at"]).toEqual({
      type: "timestamp",
      withTimezone: true,
      nullable: false,
    });
    expect(notes.columns!["id"]).toMatchObject({ type: "bigint", primaryKey: true });
  });

  test("date and time types keep their precision and time zone", async () => {
    const built = schema({
      tables: [
        table("times", {
          id: t.text().primaryKey(),
          ts: t.timestamp({ precision: 3 }),
          ts0: t.timestamp({ precision: 0 }),
          tstz: t.timestamptz({ precision: 6 }),
          clock: t.time({ precision: 2 }),
          clocktz: t.timetz({ precision: 1 }),
          plain: t.timetz(),
          span: t.interval(),
        }),
      ],
    });
    const manifest = await extractManifest({
      rootDir: fixtureRoot,
      schemaFacts: { stores: { main: await describeSchemaFacts(built) } },
    });
    expect(manifest.stores!["main"]!.tables!["times"]!.columns).toMatchObject({
      ts: { type: "timestamp", precision: 3 },
      ts0: { type: "timestamp", precision: 0 },
      tstz: { type: "timestamp", withTimezone: true, precision: 6 },
      clock: { type: "time", precision: 2 },
      clocktz: { type: "time", withTimezone: true, precision: 1 },
      plain: { type: "time", withTimezone: true },
      span: { type: "interval" },
    });
    expect(manifest.stores!["main"]!.tables!["times"]!.columns!["ts"]).not.toHaveProperty(
      "withTimezone",
    );
    expect((await validateManifest(manifest)).ok).toBe(true);
  });

  test("foreign keys are on the table, by SQL name, and absent where there are none", async () => {
    const built = schema({
      casing: "snake",
      tables: [
        table("users", { id: t.uuid().primaryKey(), bossId: t.uuid().references("users") }),
        table("posts", {
          id: t.uuid().primaryKey(),
          editor: t.uuid().references("users"),
          author: t.uuid().references("users", { onDelete: "cascade" }),
          run: t.text().references("oke_runs"),
        }),
        table("labels", { id: t.uuid().primaryKey(), warehouseId: t.uuid() }),
        ...okeTables,
      ],
      tenancy: columnTenancy({ key: "tenantId", type: "text" }),
    });
    const manifest = await extractManifest({
      rootDir: fixtureRoot,
      schemaFacts: { stores: { main: await describeSchemaFacts(built) } },
    });
    const tables = manifest.stores!["main"]!.tables!;
    const users = { table: "users", columns: ["id", "tenant_id"] };
    expect(tables["users"]!.foreignKeys).toEqual([
      { columns: ["boss_id", "tenant_id"], references: users },
    ]);
    expect(tables["posts"]!.foreignKeys).toEqual([
      { columns: ["author", "tenant_id"], references: users, onDelete: "cascade" },
      { columns: ["editor", "tenant_id"], references: users },
      { columns: ["run"], references: { schema: "oke", table: "oke_runs", columns: ["id"] } },
    ]);
    expect(tables["labels"]).not.toHaveProperty("foreignKeys");
    expect((await validateManifest(manifest)).ok).toBe(true);
  });

  test("a sensitive column carries the Manifest tag `sensitive`, never `pii`", async () => {
    const people = table("notes", {
      id: t.identity(),
      email: t.text().sensitive(),
      title: t.text(),
      token: t.text().hidden(),
    });
    const facts = await describeSchemaFacts(
      schema({ tables: [people], tenancy: columnTenancy({ key: "tenantId", type: "text" }) }),
    );
    const manifest = await extractManifest({
      rootDir: fixtureRoot,
      schemaFacts: { stores: { main: facts } },
    });
    const columns = manifest.stores!["main"]!.tables!["notes"]!.columns!;
    expect(columns["email"]).toMatchObject({ sensitive: true });
    expect(columns["email"]).not.toHaveProperty("pii");
    expect(columns["title"]).not.toHaveProperty("sensitive");
    // `hidden` is in the facts, not in the Manifest: the client never returns it.
    expect(facts.tables[0]!.columns.find((c) => c.name === "token")).toMatchObject({
      hidden: true,
    });
    expect(columns["token"]).not.toHaveProperty("hidden");
    expect((await validateManifest(manifest)).ok).toBe(true);
  });

  test("the catalog hash tracks the schema", async () => {
    const a = await fixtureFacts();
    const b = await fixtureFacts();
    expect(a.catalogHash).toBe(b.catalogHash);
    expect(a.catalogHash).toMatch(/^[0-9a-f]{64}$/);
    const { schema, table, t } = await import("okmodel/pg");
    const { columnTenancy } = await import("okmodel/tenancy");
    const other = schema({
      tables: [table("other", { id: t.identity() })],
      tenancy: columnTenancy({ key: "tenantId", type: "text" }),
    });
    expect((await describeSchemaFacts(other)).catalogHash).not.toBe(a.catalogHash);
  });

  test("facts without a match change nothing (a store the file does not describe)", async () => {
    const facts = await fixtureFacts();
    const withoutFacts = await extractManifest({ rootDir: fixtureRoot, schemaFacts: {} });
    const wrongSource = await extractManifest({
      rootDir: fixtureRoot,
      schemaFacts: { file: { ...facts, source: { path: "db/other.ts", export: "appSchema" } } },
    });
    expect(wrongSource).toEqual(withoutFacts);
    expect(withoutFacts.stores!["main"]).toEqual({ facet: "sql" });
  });

  test("in-process facts bind by store name, without a facts file or a source", async () => {
    const facts = await describeSchemaFacts(appSchema);
    expect(facts.source).toBeUndefined();
    const manifest = await extractManifest({
      rootDir: fixtureRoot,
      schemaFacts: { stores: { main: facts } },
    });
    expect(manifest.stores!["main"]!.okmodel?.catalogHash).toBe(facts.catalogHash);
    expect(Object.keys(manifest.stores!["main"]!.tables!)).toEqual(["notes", "tags"]);
  });

  test("the schema is found through a re-exporting barrel", async () => {
    const facts = await fixtureFacts();
    const manifest = await extractManifest({
      files: [
        { path: "db/schema.ts", source: "export const appSchema = 1;" },
        { path: "db/index.ts", source: 'export * from "./schema.ts";' },
        {
          path: "src/app.ts",
          source:
            'import { store } from "okengine"; import { appSchema } from "../db/index.ts"; store.sql("main", { schema: appSchema });',
        },
      ],
      schemaFacts: { file: facts },
    });
    expect(manifest.stores!["main"]!.okmodel).toBeDefined();
  });

  test("two stores: each takes the facts that describe its own schema", async () => {
    const facts = await fixtureFacts();
    const manifest = await extractManifest({
      files: [
        {
          path: "db/schema.ts",
          source: "export const appSchema = 1; export const otherSchema = 2;",
        },
        {
          path: "src/app.ts",
          source:
            'import { store } from "okengine"; import { appSchema, otherSchema } from "../db/schema.ts"; ' +
            'store.sql("main", { schema: appSchema }); store.sql("audit", { schema: otherSchema });',
        },
      ],
      schemaFacts: { file: facts },
    });
    expect(manifest.stores!["main"]!.okmodel).toBeDefined();
    expect(manifest.stores!["audit"]).toEqual({ facet: "sql" });
  });
});

describe("OKModel store — checks that read store.tables", () => {
  const tenantApp = [
    {
      path: "src/app.ts",
      source: `import { oke, store } from "okengine";
import { appSchema } from "../db/schema.ts";
store.sql("main", { schema: appSchema });
oke({ name: "x", gate: { auth: { tenant: true } } });`,
    },
    { path: "db/schema.ts", source: "export const appSchema = 1;" },
  ];

  test("an app with tenancy on needs nothing more: the tenant key lives on the schema", async () => {
    const facts = await fixtureFacts();
    const manifest = await extractManifest({
      files: tenantApp,
      schemaFacts: { file: facts },
    });
    expect(manifest.tenancy?.enabled).toBe(true);
    expect(manifest.stores!["main"]!.tables!["notes"]).toBeDefined();
  });

  test("search: skipped on purpose — facts carry no searchable or embed declarations", async () => {
    const facts = await fixtureFacts();
    const manifest = await extractManifest({ files: tenantApp, schemaFacts: { file: facts } });
    for (const table of Object.values(manifest.stores!["main"]!.tables!)) {
      for (const column of Object.values(table.columns!)) {
        expect(column).not.toHaveProperty("searchable");
        expect(column).not.toHaveProperty("embed");
      }
    }
  });
});

describe("facts file on disk", () => {
  test("rootDir reads .oke/schema-facts.json when a store takes an identifier schema", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-facts-read-"));
    try {
      await mkdir(join(root, "src"), { recursive: true });
      await mkdir(join(root, "db"), { recursive: true });
      await mkdir(join(root, ".oke"), { recursive: true });
      await Bun.write(join(root, "db/schema.ts"), "export const appSchema = 1;");
      await Bun.write(
        join(root, "src/app.ts"),
        'import { store } from "okengine"; import { appSchema } from "../db/schema.ts"; store.sql("main", { schema: appSchema });',
      );
      const facts = await fixtureFacts();
      await Bun.write(join(root, ".oke/schema-facts.json"), JSON.stringify(facts));
      const manifest = await extractManifest({ rootDir: root });
      expect(manifest.stores!["main"]!.okmodel?.catalogHash).toBe(facts.catalogHash);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  for (const [name, content, says] of [
    ["bad JSON", "{ not json", /not valid JSON/],
    [
      "another facts version",
      JSON.stringify({ version: 3, generator: "okengine@9.9.9" }),
      /version 3, written by okengine@9\.9\.9/,
    ],
  ] as const) {
    test(`${name}: extract warns once with OKE1906 and reads the facts as missing`, async () => {
      const root = await mkdtemp(join(tmpdir(), "oke-facts-ver-"));
      const warn = spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await mkdir(join(root, "src"), { recursive: true });
        await mkdir(join(root, ".oke"), { recursive: true });
        await Bun.write(
          join(root, "src/app.ts"),
          'import { store } from "okengine"; import { s } from "./s.ts"; store.sql("main", { schema: s });',
        );
        await Bun.write(join(root, ".oke/schema-facts.json"), content);
        const manifest = await extractManifest({ rootDir: root });
        expect(manifest.stores?.["main"]?.facet).toBe("sql");
        expect(manifest.stores?.["main"]?.okmodel).toBeUndefined();
        const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("OKE1906"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(says);
      } finally {
        warn.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});
