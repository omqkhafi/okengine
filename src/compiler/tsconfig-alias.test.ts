/**
 * An app that imports through tsconfig `paths` (`@/…`, with the config
 * `extends`ed) gets the same Manifest as one that imports by relative path:
 * `shapes.*` contracts reach it whole, and an alias that names no file is
 * said, not swallowed.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { schema, table, t } from "okmodel/pg";
import { validators } from "okmodel/validate";

import type { Manifest } from "../manifest/types.ts";
import { describeSchemaFacts } from "../schema-facts/describe.ts";
import type { SchemaFacts } from "../schema-facts/types.ts";
import { extractManifest } from "./extract.ts";

const tasks = table("tasks", {
  id: t.identity(),
  title: t.varchar(80),
  notes: t.text().default(""),
});
const app = schema({ tables: [tasks] });
const shapes = validators(app);

let root: string;
let warn: ReturnType<typeof spyOn<Console, "warn">>;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oke-alias-"));
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  warn.mockRestore();
  await rm(root, { recursive: true, force: true });
});

async function put(files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await Bun.write(join(root, path), text);
  }
}

const facts = (): Promise<SchemaFacts> =>
  describeSchemaFacts(app, {
    source: { path: "src/core/store.ts", export: "app" },
    generator: "okengine@test",
    now: () => new Date(0),
  });

const STORE = `import { schema, table, t } from "okmodel/pg";
import { validators } from "okmodel/validate";
export const app = schema({ tables: [] });
export const shapes = validators(app);
`;
const MAIN = `import { store } from "okengine";
import { app } from "@/core/store";
export const main = store.sql("main", { schema: app });
`;
/** `@/core` is a directory index that re-exports the store module. */
const CORE_INDEX = `export { app, shapes } from "./store";\n`;

const FLOWS = (imports: string) => `import { on, flow, http } from "okengine";
${imports}
export const create = on(
  http.post("/tasks", { in: shapes.tasks.insert.pick("title"), out: shapes.tasks.row }),
  flow("tasks.create", { do: () => ({}) }),
);
export const patch = on(
  http.patch("/tasks/:id", { in: shapes.tasks.updateBy(), out: shapes.tasks.row }),
  flow("tasks.patch", { do: () => ({}) }),
);
`;

const manifestOf = async (): Promise<Manifest> =>
  extractManifest({ rootDir: root, schemaFacts: { file: await facts() } });

const EXPECT_IN = () => shapes.tasks.insert.pick("title").jsonSchema();
const EXPECT_OUT = () => shapes.tasks.row.jsonSchema();

describe("shapes imported through a tsconfig alias", () => {
  test("`@/` through an extended config: the whole contract, same as with relative imports", async () => {
    await put({
      "config/tsconfig.base.json":
        `{
  // ` +
        "`paths`" +
        ` is relative to this file, which sits one level down
  "compilerOptions": { "paths": { "@/*": ["../src/*"] }, },
}`,
      "tsconfig.json": `{ "extends": "./config/tsconfig.base.json" }`,
      "src/core/store.ts": STORE,
      "src/core/index.ts": CORE_INDEX,
      "src/main.ts": MAIN,
      "src/flows/tasks/index.ts": FLOWS(`import { shapes } from "@/core";`),
    });
    const m = await manifestOf();
    expect(m.flows!["tasks.create"]!.in).toEqual(EXPECT_IN());
    expect(m.flows!["tasks.create"]!.out).toEqual(EXPECT_OUT());
    expect(m.flows!["tasks.patch"]!.out).toEqual(EXPECT_OUT());
    expect(m.flows!["tasks.patch"]!.in).not.toBe("…");
    expect(warn).not.toHaveBeenCalled();
  });

  test("the alias gives the same Manifest as relative imports", async () => {
    const files = {
      "src/core/store.ts": STORE,
      "src/core/index.ts": CORE_INDEX,
      "src/main.ts": MAIN.replace("@/core/store", "./core/store"),
    };
    await put({
      ...files,
      "src/flows/tasks/index.ts": FLOWS(`import { shapes } from "../../core";`),
    });
    const relative = await manifestOf();
    await rm(join(root, "src"), { recursive: true });
    await put({
      ...files,
      "tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }`,
      "src/flows/tasks/index.ts": FLOWS(`import { shapes } from "@/core";`),
    });
    expect(await manifestOf()).toEqual(relative);
  });

  test("a baseUrl-only import (`core/store` under `src`) is followed", async () => {
    await put({
      "tsconfig.json": `{ "compilerOptions": { "baseUrl": "src" } }`,
      "src/core/store.ts": STORE,
      "src/main.ts": MAIN.replace("@/core/store", "core/store"),
      "src/flows/tasks/index.ts": FLOWS(`import { shapes } from "core/store";`),
    });
    const m = await manifestOf();
    expect(m.flows!["tasks.create"]!.in).toEqual(EXPECT_IN());
  });

  test("a `const` contract imported through the alias, under a name another file also declares", async () => {
    await put({
      "tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`,
      "src/core/store.ts": STORE,
      "src/main.ts": MAIN,
      "src/lib/contracts.ts": `import { shapes } from "@/core/store";
export const Body = shapes.tasks.insert.pick("title");
`,
      // `Body` is not unique in the project: only the import says which one is meant.
      "src/lib/other.ts": `export const Body = { not: "this one" };\n`,
      "src/flows/tasks/index.ts": `import { on, flow, http } from "okengine";
import { shapes } from "@/core/store";
import { Body } from "@/lib/contracts";
export const create = on(
  http.post("/tasks", { in: Body, out: shapes.tasks.row }),
  flow("tasks.create", { do: () => ({}) }),
);
`,
    });
    const m = await manifestOf();
    expect(m.flows!["tasks.create"]!.in).toEqual(EXPECT_IN());
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("an alias that cannot be followed is said", () => {
  const WITHOUT_ALIAS = {
    "src/core/store.ts": STORE,
    "src/core/index.ts": CORE_INDEX,
    "src/main.ts": MAIN.replace("@/core/store", "./core/store"),
    "src/flows/tasks/index.ts": FLOWS(`import { shapes } from "@/core";`),
  };

  test("no tsconfig at all: OKE1905 names the file and the import, and the contract stays …", async () => {
    await put(WITHOUT_ALIAS);
    const m = await manifestOf();
    expect(m.flows!["tasks.create"]!.in).toBe("…");
    const lines = warn.mock.calls.map((call) => String(call[0]));
    const hit = lines.filter((line) => line.includes("OKE1905"));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain(
      'src/flows/tasks/index.ts: import "@/core" looks like a tsconfig alias, but no `paths` entry matches it',
    );
  });

  test("an entry that points at the wrong folder: the message names the entry and where it looked", async () => {
    await put({
      ...WITHOUT_ALIAS,
      "tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./app/*"] } } }`,
    });
    const m = await manifestOf();
    expect(m.flows!["tasks.create"]!.in).toBe("…");
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes("OKE1905"))!;
    expect(line).toContain(
      'matches tsconfig `paths` "@/*" → "./app/*", but no source file is there',
    );
    expect(line).toContain("Looked for: app/core");
  });

  test("one warning for an import, however many flows follow it", async () => {
    await put({
      ...WITHOUT_ALIAS,
      "src/flows/tasks/more.ts": FLOWS(`import { shapes } from "@/core";`).replaceAll(
        "tasks.",
        "more.",
      ),
    });
    await manifestOf();
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("OKE1905"));
    expect(lines.filter((l) => l.includes("src/flows/tasks/index.ts"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("src/flows/tasks/more.ts"))).toHaveLength(1);
  });

  test("a tsconfig that cannot be read is said once, with the file", async () => {
    await put({
      ...WITHOUT_ALIAS,
      "tsconfig.json": `{ "extends": "./gone.json", "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`,
    });
    const m = await manifestOf();
    // The alias in the file itself still applies; only the missing base is reported.
    expect(m.flows!["tasks.create"]!.in).toEqual(EXPECT_IN());
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("OKE1905"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('tsconfig.json: "extends": "./gone.json" is not a file');
  });

  test("an app without aliases, and imports of packages and assets, stay silent", async () => {
    await put({
      "src/core/store.ts": STORE,
      "src/main.ts": MAIN.replace("@/core/store", "./core/store"),
      "src/flows/tasks/index.ts": FLOWS(
        `import { shapes } from "../../core/store";\nimport "./style.css";\nimport { z } from "zod";`,
      ),
    });
    const m = await manifestOf();
    expect(m.flows!["tasks.create"]!.in).toEqual(EXPECT_IN());
    expect(warn).not.toHaveBeenCalled();
  });
});
