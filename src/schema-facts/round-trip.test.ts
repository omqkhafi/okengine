/**
 * The facts file gives back what the CLI wrote. `read.ts` names every key it
 * keeps, so a key added to the types without its reader would be lost in silence.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { index, schema, table, t } from "okmodel/pg";
import { pgvector } from "okmodel/pg/pgvector";
import { watch } from "okmodel/pg/watch";
import { global, rlsTenancy } from "okmodel/tenancy";

import { runDoctor } from "../cli/doctor.ts";
import { extractManifest } from "../compiler/extract.ts";
import { access } from "../elements/store/access.ts";
import { okeSession } from "../elements/store/session.ts";
import { describeSchemaFacts } from "./describe.ts";
import { readSchemaFacts, schemaFactsPath } from "./read.ts";
import type {
  SchemaFacts,
  SchemaFactsColumn,
  SchemaFactsExtension,
  SchemaFactsForeignKey,
  SchemaFactsSource,
  SchemaFactsTable,
  SchemaFactsValidators,
} from "./types.ts";

type OptionalKey<T> = { [K in keyof T]-?: object extends Pick<T, K> ? K : never }[keyof T];
type Every<T> = Record<OptionalKey<T>, true>;

/** Every optional key of the file. A key missing here does not compile. */
const OPTIONAL: {
  facts: Every<SchemaFacts>;
  source: Every<SchemaFactsSource>;
  extension: Every<SchemaFactsExtension>;
  table: Every<SchemaFactsTable>;
  column: Every<SchemaFactsColumn>;
  foreignKey: Every<SchemaFactsForeignKey>;
  references: Every<SchemaFactsForeignKey["references"]>;
  validators: Every<SchemaFactsValidators>;
} = {
  facts: { generator: true, source: true },
  source: {},
  extension: {},
  table: { declared: true, foreignKeys: true, watch: true, noBaseAccess: true, validators: true },
  column: { field: true, hidden: true, sensitive: true },
  foreignKey: { onDelete: true },
  references: { schema: true },
  validators: { pathFields: true, pathErrors: true },
};

const pgvectorPack = pgvector();
const session = okeSession({ keys: ["facts-test-context-key-0123456789abcdefgh"] });

/** Uses every optional key but `pathErrors`, which only a failing OKModel writes. */
const appSchema = schema({
  casing: "snake",
  tables: [
    table(
      "stockItems",
      {
        id: t.uuid().primaryKey(),
        costPrice: t.integer().sensitive(),
        supplierKey: t.text().hidden(),
        embedding: pgvectorPack.vector(3),
      },
      { namespace: "shop", watch: watch() },
    ),
    table(
      "orders",
      {
        id: t.uuid().primaryKey(),
        item: t.uuid().references("stockItems", { onDelete: "cascade" }),
      },
      { indexes: (c) => [index(c.item)] },
    ),
    table(
      "products",
      { id: t.identity(), title: t.text() },
      { tenancy: global("shared"), policies: access(session, "products", { read: "any" }) },
    ),
  ],
  tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
  session,
  extensions: [pgvectorPack],
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oke-facts-trip-"));
  await mkdir(join(root, ".oke"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function describeApp(): Promise<SchemaFacts> {
  const facts = await describeSchemaFacts(appSchema, {
    source: { path: "db/schema.ts", export: "appSchema" },
    generator: "okengine@test",
  });
  return {
    ...facts,
    tables: facts.tables.map((entry) =>
      entry.name === "orders" && entry.validators !== undefined
        ? { ...entry, validators: { ...entry.validators, pathErrors: { item: "boom" } } }
        : entry,
    ),
  };
}

test("a schema that uses every optional key reads back the same", async () => {
  const facts = await describeApp();
  const keys = facts.tables.flatMap((entry) => entry.foreignKeys ?? []);
  const written: Record<keyof typeof OPTIONAL, readonly object[]> = {
    facts: [facts],
    source: [facts.source!],
    extension: facts.extensions,
    table: facts.tables,
    column: facts.tables.flatMap((entry) => entry.columns),
    foreignKey: keys,
    references: keys.map((key) => key.references),
    validators: facts.tables.flatMap((entry) => entry.validators ?? []),
  };
  for (const [part, optional] of Object.entries(OPTIONAL)) {
    const values = written[part as keyof typeof OPTIONAL];
    expect(values.length, part).toBeGreaterThan(0);
    for (const key of Object.keys(optional)) {
      expect(
        values.some((value) => key in value),
        `${part}.${key}`,
      ).toBe(true);
    }
  }

  await Bun.write(schemaFactsPath(root), JSON.stringify(facts));
  const read = await readSchemaFacts(root);
  expect(read).toEqual(facts);
  // The facts step compares the file with a new run as text, so the order counts too.
  expect(JSON.stringify(read)).toBe(JSON.stringify(facts));
});

test("`watch` reaches the Manifest from the file, and doctor does not ask for it", async () => {
  await Bun.write(schemaFactsPath(root), JSON.stringify(await describeApp()));
  await Bun.write(join(root, "db/schema.ts"), "export const appSchema = 1;");
  await Bun.write(
    join(root, "src/app.ts"),
    'import { store } from "okengine"; import { appSchema } from "../db/schema.ts"; store.sql("main", { schema: appSchema });',
  );
  const manifest = await extractManifest({ rootDir: root });
  const tables = manifest.stores!["main"]!.tables!;
  expect(tables["stock_items"]!.watch).toBe(true);
  expect(tables["orders"]).not.toHaveProperty("watch");

  const { findings } = await runDoctor({
    manifest,
    secrets: [],
    ports: [],
    currentSchemaFingerprint: null,
    skipDbDrift: true,
    write: () => {},
  });
  const ttlOnly = findings.filter((finding) => finding.code === "cache_ttl_only");
  expect(ttlOnly.some((finding) => finding.message.includes("stock_items"))).toBe(false);
  expect(ttlOnly.some((finding) => finding.message.includes("orders"))).toBe(true);
});
