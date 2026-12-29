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

describe("OKModel store — an app without one is unchanged", () => {
  const legacy = [
    {
      path: "src/app.ts",
      source: `import { store } from "okengine";
import * as tables from "./tables.ts";
store.sql("main", { schema: tables });
const notes = store.schema.table("notes", { id: field.text().primaryKey() });
store.sql("other", { schema: { notes } });`,
    },
  ];

  test("byte-identical Manifest, with or without facts", async () => {
    const facts = await fixtureFacts();
    const plain = await extractManifest({ files: legacy });
    const withFacts = await extractManifest({ files: legacy, schemaFacts: { file: facts } });
    expect(JSON.stringify(withFacts)).toBe(JSON.stringify(plain));
    expect(JSON.stringify(plain)).not.toContain("okmodel");
  });

  test("a stale facts file on disk does not touch a table-record app", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-legacy-"));
    try {
      await mkdir(join(root, "src"), { recursive: true });
      await mkdir(join(root, ".oke"), { recursive: true });
      await Bun.write(join(root, "src/app.ts"), legacy[0]!.source);
      await Bun.write(join(root, ".oke/schema-facts.json"), JSON.stringify(await fixtureFacts()));
      const on = await extractManifest({ rootDir: root });
      const off = await extractManifest({ files: legacy });
      expect(JSON.stringify(on)).toBe(JSON.stringify(off));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("OKModel store — checks that read store.tables", () => {
  const tenantApp = (extra: string) => [
    {
      path: "src/app.ts",
      source: `import { oke, store } from "okengine";
import { appSchema } from "../db/schema.ts";
store.sql("main", { schema: appSchema });
${extra}
oke({ name: "x", gate: { auth: { tenant: true } } });`,
    },
    { path: "db/schema.ts", source: "export const appSchema = 1;" },
  ];

  test("tenant-safe: skipped on purpose — tenancy lives on the schema, no RLS policies to read", async () => {
    const facts = await fixtureFacts();
    const manifest = await extractManifest({
      files: tenantApp(""),
      schemaFacts: { file: facts },
    });
    expect(manifest.tenancy?.enabled).toBe(true);
    expect(manifest.stores!["main"]!.tables!["notes"]).toBeDefined();
  });

  test("tenant-safe still refuses a table-record store beside it", async () => {
    const facts = await fixtureFacts();
    const files = tenantApp(
      'const t1 = store.schema.table("things", { id: field.text().primaryKey() }); store.sql("legacy", { schema: { t1 } });',
    );
    await expect(extractManifest({ files, schemaFacts: { file: facts } })).rejects.toThrow(
      /needs store.schema.policy.tenant/,
    );
  });

  test("search: skipped on purpose — facts carry no searchable or embed declarations", async () => {
    const facts = await fixtureFacts();
    const manifest = await extractManifest({ files: tenantApp(""), schemaFacts: { file: facts } });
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
