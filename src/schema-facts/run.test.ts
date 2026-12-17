import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseSchemaFacts, readSchemaFacts, SchemaFactsError } from "./read.ts";
import { refreshSchemaFacts, type FactsSpawn } from "./run.ts";
import type { SchemaFacts } from "./types.ts";

const repoNodeModules = new URL("../../node_modules", import.meta.url).pathname;

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oke-facts-run-"));
  await mkdir(join(root, "db"), { recursive: true });
  await symlink(repoNodeModules, join(root, "node_modules"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const config = (schema = "./db/schema.ts") =>
  `import { defineConfig } from "okmodel/migrate";
const url = process.env.DATABASE_URL;
if (url === undefined) throw new Error("DATABASE_URL is not set");
export default defineConfig({ schema: ${JSON.stringify(schema)}, database: url });
`;

const schemaSource = (extra = "") => `import { schema, table, t } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";
export const appSchema = schema({
  tables: [table("notes", { id: t.identity(), title: t.text() }${extra})],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});
`;

describe("facts step — real child process", () => {
  test("runs the schema module found through okmodel.config.ts and writes the file", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(join(root, "db/schema.ts"), schemaSource());
    const result = await refreshSchemaFacts(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.written).toBe(true);
    expect(result.facts.source).toEqual({ path: "db/schema.ts", export: "appSchema" });
    const onDisk = await readSchemaFacts(root);
    expect(onDisk?.catalogHash).toBe(result.facts.catalogHash);
    expect(onDisk?.tables.map((t) => t.name)).toEqual(["notes"]);
    expect(onDisk?.generator).toMatch(/^okengine@/);
  });

  test("a single-store app works from the config alone: first export with tables and catalog", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(
      join(root, "db/schema.ts"),
      `${schemaSource()}export const note = 1;\nexport const zeta = { tables: [], catalog: {} };\n`,
    );
    const result = await refreshSchemaFacts(root);
    expect(result.ok && result.facts.source?.export).toBe("appSchema");
  });

  test("an unchanged schema does not rewrite the file", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(join(root, "db/schema.ts"), schemaSource());
    const first = await refreshSchemaFacts(root);
    const second = await refreshSchemaFacts(root);
    expect(first.ok && first.written).toBe(true);
    expect(second.ok && second.written).toBe(false);
  });

  test("a module that throws keeps the last good facts and names the file", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(join(root, "db/schema.ts"), schemaSource());
    const good = await refreshSchemaFacts(root);
    expect(good.ok).toBe(true);
    const before = await Bun.file(join(root, ".oke/schema-facts.json")).text();

    await Bun.write(
      join(root, "db/schema.ts"),
      'export const appSchema = (() => { throw new Error("half-typed"); })();\n',
    );
    const bad = await refreshSchemaFacts(root);
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.code).toBe("throws");
    expect(bad.file).toBe("db/schema.ts");
    expect(bad.message).toContain("half-typed");
    expect(bad.keptLastGood).toBe(true);
    expect(await Bun.file(join(root, ".oke/schema-facts.json")).text()).toBe(before);
  });

  test("a throwing module on the first run leaves no file", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(join(root, "db/schema.ts"), 'throw new Error("nope");\n');
    const bad = await refreshSchemaFacts(root);
    expect(bad).toMatchObject({
      ok: false,
      code: "throws",
      file: "db/schema.ts",
      keptLastGood: false,
    });
    expect(await Bun.file(join(root, ".oke/schema-facts.json")).exists()).toBe(false);
  });

  test("a module that prints does not disturb the result", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(
      join(root, "db/schema.ts"),
      `console.log("hello from the schema");\n${schemaSource()}`,
    );
    expect((await refreshSchemaFacts(root)).ok).toBe(true);
  });

  test("a missing okmodel.config.ts is reported, not thrown", async () => {
    const result = await refreshSchemaFacts(root);
    expect(result).toMatchObject({ ok: false, code: "no-config", keptLastGood: false });
  });

  test("a module with no schema export is reported with its file", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(join(root, "db/schema.ts"), "export const x = 1;\n");
    expect(await refreshSchemaFacts(root)).toMatchObject({
      ok: false,
      code: "no-export",
      file: "db/schema.ts",
    });
  });

  test("two schema exports: the first by name is described", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(
      join(root, "db/schema.ts"),
      `${schemaSource()}export const auditSchema = schema({ tables: [table("audit", { id: t.identity() })], tenancy: columnTenancy({ key: "tenantId", type: "text" }) });\n`,
    );
    const result = await refreshSchemaFacts(root);
    expect(result.ok && result.facts.source?.export).toBe("appSchema");
    expect(result.ok && result.facts.tables.map((t) => t.name)).toEqual(["notes"]);
  });
});

describe("facts step — versions", () => {
  test("a facts file of another version is never overwritten; the error names its CLI", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(join(root, "db/schema.ts"), schemaSource());
    await mkdir(join(root, ".oke"), { recursive: true });
    const newer = JSON.stringify({ version: 3, generator: "okengine@9.0.0" });
    await Bun.write(join(root, ".oke/schema-facts.json"), newer);
    const result = await refreshSchemaFacts(root);
    expect(result).toMatchObject({ ok: false, code: "version" });
    expect(!result.ok && result.message).toContain("written by okengine@9.0.0");
    expect(await Bun.file(join(root, ".oke/schema-facts.json")).text()).toBe(newer);
  });

  test("a facts file of an older version is replaced, not treated as another CLI's", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(join(root, "db/schema.ts"), schemaSource());
    await mkdir(join(root, ".oke"), { recursive: true });
    await Bun.write(
      join(root, ".oke/schema-facts.json"),
      JSON.stringify({ version: 1, generator: "okengine@0.24.1" }),
    );
    await expect(readSchemaFacts(root)).rejects.toThrow(
      /version 1, written by okengine@0\.24\.1.*oke build/,
    );
    const result = await refreshSchemaFacts(root);
    expect(result.ok).toBe(true);
    const onDisk = await readSchemaFacts(root);
    expect(onDisk?.version).toBe(2);
    expect(onDisk?.tables.find((t) => t.name === "notes")?.validators?.insert).toBeDefined();
  });

  test("validators survive the file: the real child writes them and the reader returns them", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(join(root, "db/schema.ts"), schemaSource());
    const result = await refreshSchemaFacts(root);
    expect(result.ok).toBe(true);
    const onDisk = await readSchemaFacts(root);
    const notes = onDisk!.tables.find((t) => t.name === "notes")!;
    expect(notes.validators?.target).toBe("draft-2020-12");
    expect(Object.keys(notes.validators!.insert["properties"] as object)).toEqual(["title"]);
    expect(Object.keys(notes.validators!.row["properties"] as object)).toEqual([
      "id",
      "title",
      "tenantId",
    ]);
  });

  test("a damaged validators entry is an invalid file, named", () => {
    const base = {
      version: 2,
      generatedAt: "2026-01-01T00:00:00.000Z",
      catalogHash: "abc",
      minPostgres: 15,
      extensions: [],
    };
    const table = (validators: unknown) => ({
      ...base,
      tables: [{ name: "notes", engine: false, columns: [], validators }],
    });
    expect(() => parseSchemaFacts(table({ target: "draft-07" }))).toThrow(
      /another JSON Schema target/,
    );
    expect(() =>
      parseSchemaFacts(table({ target: "draft-2020-12", insert: {}, update: {}, row: "x" })),
    ).toThrow(/notes\.row is not a JSON Schema object/);
    expect(
      parseSchemaFacts(table({ target: "draft-2020-12", insert: {}, update: {}, row: {} }))
        .tables[0]!.validators,
    ).toEqual({ target: "draft-2020-12", insert: {}, update: {}, row: {} });
  });

  test("unknown keys are ignored on read, so later steps add flags without a bump", () => {
    const facts = parseSchemaFacts({
      version: 2,
      generatedAt: "2026-01-01T00:00:00.000Z",
      catalogHash: "abc",
      minPostgres: 15,
      extensions: [],
      future: { hidden: true },
      tables: [
        {
          name: "t",
          engine: false,
          rls: "later",
          columns: [
            {
              name: "c",
              type: "text",
              nullable: false,
              hasDefault: false,
              primaryKey: false,
              guarded: true,
            },
          ],
        },
      ],
    });
    expect(facts.tables[0]!.columns[0]).toEqual({
      name: "c",
      type: "text",
      nullable: false,
      hasDefault: false,
      primaryKey: false,
    });
  });

  test("hidden and sensitive are read when they are true, and nothing else is kept", () => {
    const column = (extra: object) => ({
      name: "c",
      type: "text",
      nullable: false,
      hasDefault: false,
      primaryKey: false,
      ...extra,
    });
    const facts = parseSchemaFacts({
      version: 2,
      generatedAt: "",
      catalogHash: "abc",
      minPostgres: 15,
      extensions: [],
      tables: [
        {
          name: "t",
          engine: false,
          columns: [
            column({ hidden: true, sensitive: true }),
            column({ hidden: false, sensitive: "yes" }),
          ],
        },
      ],
    });
    expect(facts.tables[0]!.columns[0]).toMatchObject({ hidden: true, sensitive: true });
    expect(facts.tables[0]!.columns[1]).not.toHaveProperty("hidden");
    expect(facts.tables[0]!.columns[1]).not.toHaveProperty("sensitive");
  });

  test("a version without a generator says so", () => {
    expect(() => parseSchemaFacts({ version: 3 })).toThrow(/written by an unknown CLI/);
    try {
      parseSchemaFacts({ version: 3 });
    } catch (error) {
      expect(error).toBeInstanceOf(SchemaFactsError);
    }
  });
});

/** A stand-in child: writes `result` to the result file after `delayMs`. */
function stubSpawn(runs: { delayMs: number; facts: SchemaFacts }[]): {
  spawn: FactsSpawn;
  killed: number[];
} {
  let n = 0;
  const killed: number[] = [];
  const spawn: FactsSpawn = (args) => {
    const index = n++;
    const run = runs[index]!;
    const resultFile = args[2]!;
    let kill!: () => void;
    const exited = new Promise<number>((done) => {
      const timer = setTimeout(async () => {
        await Bun.write(resultFile, JSON.stringify({ ok: true, facts: run.facts }));
        done(0);
      }, run.delayMs);
      kill = () => {
        killed.push(index);
        clearTimeout(timer);
        done(137);
      };
    });
    return { exited, kill: () => kill(), stderr: Promise.resolve("") };
  };
  return { spawn, killed };
}

const factsOf = (hash: string): SchemaFacts => ({
  version: 2,
  generatedAt: "2026-01-01T00:00:00.000Z",
  source: { path: "db/schema.ts", export: "appSchema" },
  catalogHash: hash,
  minPostgres: 15,
  extensions: [],
  tables: [],
});

describe("facts step — interleaved edits", () => {
  test("a slow first run that finishes after a faster second run never overwrites it", async () => {
    const { spawn, killed } = stubSpawn([
      { delayMs: 120, facts: factsOf("old-slow") },
      { delayMs: 5, facts: factsOf("new-fast") },
    ]);
    const slow = refreshSchemaFacts(root, { spawn });
    await Bun.sleep(10);
    const fast = refreshSchemaFacts(root, { spawn });
    const [slowResult, fastResult] = await Promise.all([slow, fast]);
    expect(fastResult.ok && fastResult.written).toBe(true);
    expect(slowResult.ok).toBe(false);
    expect(!slowResult.ok && slowResult.code).toBe("superseded");
    expect(killed).toEqual([0]);
    expect((await readSchemaFacts(root))?.catalogHash).toBe("new-fast");
  });

  test("an older run whose child outlives the kill still cannot write after the newer one", async () => {
    // A child that ignores the stop and finishes late: the check at write time decides.
    let n = 0;
    const spawn: FactsSpawn = (args) => {
      const index = n++;
      const delay = index === 0 ? 80 : 5;
      const hash = index === 0 ? "old-slow" : "new-fast";
      const exited = (async () => {
        await Bun.sleep(delay);
        await Bun.write(args[2]!, JSON.stringify({ ok: true, facts: factsOf(hash) }));
        return 0;
      })();
      return { exited, kill: () => undefined, stderr: Promise.resolve("") };
    };
    const slow = refreshSchemaFacts(root, { spawn });
    await Bun.sleep(10);
    const fast = refreshSchemaFacts(root, { spawn });
    const results = await Promise.all([slow, fast]);
    expect(results[1].ok && results[1].written).toBe(true);
    expect(results[0].ok).toBe(false);
    expect((await readSchemaFacts(root))?.catalogHash).toBe("new-fast");
  });

  test("runs in order each write; the later one wins", async () => {
    const { spawn } = stubSpawn([
      { delayMs: 1, facts: factsOf("first") },
      { delayMs: 1, facts: factsOf("second") },
    ]);
    await refreshSchemaFacts(root, { spawn });
    await refreshSchemaFacts(root, { spawn });
    expect((await readSchemaFacts(root))?.catalogHash).toBe("second");
  });

  test("a child that hangs is stopped at the time limit; the last good facts stay", async () => {
    const good = stubSpawn([{ delayMs: 1, facts: factsOf("good") }]);
    await refreshSchemaFacts(root, { spawn: good.spawn });
    const hang: FactsSpawn = () => {
      let done!: (code: number) => void;
      const exited = new Promise<number>((resolve) => (done = resolve));
      return { exited, kill: () => done(137), stderr: Promise.resolve("") };
    };
    const result = await refreshSchemaFacts(root, { spawn: hang, timeoutMs: 20 });
    expect(result).toMatchObject({ ok: false, code: "timeout", keptLastGood: true });
    expect((await readSchemaFacts(root))?.catalogHash).toBe("good");
  });

  test("a child that dies without a result is reported with its stderr", async () => {
    const crash: FactsSpawn = () => ({
      exited: Promise.resolve(1),
      kill: () => undefined,
      stderr: Promise.resolve("boom\n"),
    });
    const result = await refreshSchemaFacts(root, { spawn: crash });
    expect(result).toMatchObject({ ok: false, code: "crashed" });
    expect(!result.ok && result.message).toContain("boom");
  });
});
