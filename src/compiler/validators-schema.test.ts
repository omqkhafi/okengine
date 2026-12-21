/**
 * `in` / `out` built from OKModel's `validators(app)`: the Manifest carries the
 * JSON Schema OKModel wrote, not `"…"`.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema, table, t } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";
import { v, validators } from "okmodel/validate";

import { diffManifest } from "../manifest/diff.ts";
import type { Manifest } from "../manifest/types.ts";
import { okeTables } from "../tables/index.ts";
import { describeSchemaFacts } from "../schema-facts/describe.ts";
import type { SchemaFacts } from "../schema-facts/types.ts";
import { extractManifest } from "./extract.ts";
import { applyValidatorStep } from "./validators-schema.ts";

type Column = Parameters<typeof table>[1][string];

function build<Title extends Column>(title: Title) {
  const tasks = table("tasks", {
    id: t.identity(),
    title,
    dueAt: t.timestamptz().nullable(),
    notes: t.text().default(""),
    passwordHash: t.text().hidden().default(""),
    ssn: t.text().sensitive().default(""),
    role: t.text().guarded().default("member"),
  });
  const app = schema({
    tables: [tasks],
    tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  });
  return { app, shapes: validators(app) };
}

const { app, shapes } = build(t.varchar(80).validate([v.trim(), v.min(1, "title_required")]));

const SOURCE = { path: "src/core/store.ts", export: "app" } as const;

async function factsOf(schemaValue: object): Promise<SchemaFacts> {
  return describeSchemaFacts(schemaValue, {
    source: { path: SOURCE.path, export: SOURCE.export },
    generator: "okengine@test",
    now: () => new Date(0),
  });
}

/** Store module, an API module and a flows module, as an app would lay them out. */
function sources(flowLines: string, extra: Record<string, string> = {}) {
  return [
    {
      path: "src/core/store.ts",
      source: `import { schema, table, t } from "okmodel/pg";
import { validators } from "okmodel/validate";
export const app = schema({ tables: [] });
export const shapes = validators(app);
`,
    },
    {
      path: "src/main.ts",
      source: `import { store } from "okengine";
import { app } from "./core/store.ts";
export const main = store.sql("main", { schema: app });
`,
    },
    {
      path: "src/flows.ts",
      source: `import { on, flow, http } from "okengine";
import { shapes } from "./core/store.ts";
${flowLines}
`,
    },
    ...Object.entries(extra).map(([path, source]) => ({ path, source })),
  ];
}

async function manifestOf(
  flowLines: string,
  facts: SchemaFacts,
  extra: Record<string, string> = {},
): Promise<Manifest> {
  return extractManifest({ files: sources(flowLines, extra), schemaFacts: { file: facts } });
}

const flowIn = (m: Manifest, name = "tasks.create") => m.flows![name]!.in;
const flowOut = (m: Manifest, name = "tasks.create") => m.flows![name]!.out;

let warn: ReturnType<typeof spyOn<Console, "warn">>;
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

const create = (inExpr: string, outExpr: string) =>
  `export const create = on(http.post("/tasks", { in: ${inExpr}, out: ${outExpr} }), flow("tasks.create", { do: () => ({}) }));`;

describe("facts carry OKModel's own validator JSON Schemas", () => {
  test("each application table has insert, update and row, equal to jsonSchema()", async () => {
    const facts = await factsOf(app);
    const tasks = facts.tables.find((tb) => tb.name === "tasks")!;
    expect(tasks.validators).toEqual({
      target: "draft-2020-12",
      insert: shapes.tasks.insert.jsonSchema("draft-2020-12"),
      update: shapes.tasks.update.jsonSchema("draft-2020-12"),
      row: shapes.tasks.row.jsonSchema("draft-2020-12"),
      pathFields: expect.any(Object),
    });
  });

  test("engine tables have none", async () => {
    const withEngine = await describeSchemaFacts(
      schema({
        tables: [...okeTables, table("notes", { id: t.identity(), body: t.text() })],
        tenancy: columnTenancy({ key: "tenantId", type: "text" }),
      }),
    );
    const engine = withEngine.tables.filter((x) => x.engine);
    expect(engine.length).toBe(21);
    for (const tb of engine) expect(tb.validators).toBeUndefined();
    expect(withEngine.tables.find((x) => x.name === "notes")!.validators).toBeDefined();
  });
});

describe("Manifest in/out from validators(app) — parity with OKModel", () => {
  test("insert, update and row, whole", async () => {
    const facts = await factsOf(app);
    const m = await manifestOf(
      `${create("shapes.tasks.insert", "shapes.tasks.row")}
export const patch = on(http.patch("/tasks", { in: shapes.tasks.update, out: shapes.tasks.row }), flow("tasks.patch", { do: () => ({}) }));`,
      facts,
    );
    expect(flowIn(m)).toEqual(shapes.tasks.insert.jsonSchema());
    expect(flowOut(m)).toEqual(shapes.tasks.row.jsonSchema());
    expect(flowIn(m, "tasks.patch")).toEqual(shapes.tasks.update.jsonSchema());
    expect(warn).not.toHaveBeenCalled();
  });

  test("pick, omit and strip, alone and chained, equal OKModel's own", async () => {
    const facts = await factsOf(app);
    const cases: [string, Record<string, unknown>][] = [
      [
        `shapes.tasks.insert.pick("title", "dueAt")`,
        shapes.tasks.insert.pick("title", "dueAt").jsonSchema(),
      ],
      [
        `shapes.tasks.insert.pick("dueAt", "title")`,
        shapes.tasks.insert.pick("dueAt", "title").jsonSchema(),
      ],
      [`shapes.tasks.insert.omit("notes")`, shapes.tasks.insert.omit("notes").jsonSchema()],
      [
        `shapes.tasks.insert.omit("title", "notes")`,
        shapes.tasks.insert.omit("title", "notes").jsonSchema(),
      ],
      [`shapes.tasks.insert.strip()`, shapes.tasks.insert.strip().jsonSchema()],
      [
        `shapes.tasks.insert.pick("title").strip()`,
        shapes.tasks.insert.pick("title").strip().jsonSchema(),
      ],
      [
        `shapes.tasks.insert.strip().omit("notes")`,
        shapes.tasks.insert.strip().omit("notes").jsonSchema(),
      ],
      [
        `shapes.tasks.insert.pick("title", "dueAt", "notes").omit("notes")`,
        shapes.tasks.insert.pick("title", "dueAt", "notes").omit("notes").jsonSchema(),
      ],
      [`shapes.tasks.update.pick("title")`, shapes.tasks.update.pick("title").jsonSchema()],
      [
        `shapes.tasks.update.omit("title").strip()`,
        shapes.tasks.update.omit("title").strip().jsonSchema(),
      ],
      [`shapes.tasks.row.pick("id", "title")`, shapes.tasks.row.pick("id", "title").jsonSchema()],
      [`shapes.tasks.row.omit("id")`, shapes.tasks.row.omit("id").jsonSchema()],
      [`shapes.tasks["insert"].pick("title")`, shapes.tasks.insert.pick("title").jsonSchema()],
    ];
    for (const [expr, expected] of cases) {
      const m = await manifestOf(create(expr, "shapes.tasks.row"), facts);
      expect({ expr, schema: flowIn(m) }).toEqual({ expr, schema: expected });
    }
    expect(warn).not.toHaveBeenCalled();
  });

  test("a rule OKModel cannot state keeps its x-okmodel note only for the fields that stay", async () => {
    const { app: ruled, shapes: ruledShapes } = build(
      t.varchar(80).validate([v.rule((s: string) => s !== "no", "title", "nope")]),
    );
    const facts = await factsOf(ruled);
    const m = await manifestOf(
      `${create(`shapes.tasks.insert.pick("title")`, `shapes.tasks.row.omit("id")`)}
export const other = on(http.post("/other", { in: shapes.tasks.insert.omit("title") }), flow("tasks.other", { do: () => ({}) }));`,
      facts,
    );
    expect(flowIn(m)).toEqual(ruledShapes.tasks.insert.pick("title").jsonSchema());
    expect((flowIn(m) as Record<string, unknown>)["x-okmodel"]).toEqual({
      validation: "partial",
      unchecked: [{ field: "title", key: "nope" }],
    });
    expect(flowIn(m, "tasks.other")).toEqual(ruledShapes.tasks.insert.omit("title").jsonSchema());
    expect((flowIn(m, "tasks.other") as Record<string, unknown>)["x-okmodel"]).toBeUndefined();
  });
});

describe("how the expression is reached", () => {
  test("a const, a table const and a chain const", async () => {
    const facts = await factsOf(app);
    const m = await manifestOf(
      `const task = shapes.tasks;
const body = task.insert.pick("title");
export const create = on(http.post("/tasks", { in: body, out: task.row }), flow("tasks.create", { do: () => ({}) }));`,
      facts,
    );
    expect(flowIn(m)).toEqual(shapes.tasks.insert.pick("title").jsonSchema());
    expect(flowOut(m)).toEqual(shapes.tasks.row.jsonSchema());
  });

  test("a renamed import, a renamed validators, a re-export, and a const named api (any name resolves)", async () => {
    const facts = await factsOf(app);
    const m = await manifestOf(
      `import { backend } from "./reexport.ts";
${create('backend.tasks.insert.pick("title")', "backend.tasks.row")}`,
      facts,
      {
        "src/reexport.ts": `export { api as backend } from "./core/store.ts";`,
        "src/core/store.ts": `import { schema } from "okmodel/pg";
import { validators as makeValidators } from "okmodel/validate";
export const app = schema({ tables: [] });
export const api = makeValidators(app);
`,
      },
    );
    expect(flowIn(m)).toEqual(shapes.tasks.insert.pick("title").jsonSchema());
    expect(flowOut(m)).toEqual(shapes.tasks.row.jsonSchema());
  });

  test("a namespace import of okmodel/validate and a renamed schema export", async () => {
    const facts = await factsOf(app);
    const m = await manifestOf(create("shapes.tasks.insert", "shapes.tasks.row"), facts, {
      "src/core/store.ts": `import * as ov from "okmodel/validate";
import { schema } from "okmodel/pg";
export const app = schema({ tables: [] });
export const shapes = ov.validators(app);
`,
    });
    expect(flowIn(m)).toEqual(shapes.tasks.insert.jsonSchema());
  });

  test("the table key is the table name, not the variable that holds the table", async () => {
    const taskTable = table("tasks", { id: t.identity(), title: t.text() });
    const renamed = schema({ tables: [taskTable] });
    const facts = await factsOf(renamed);
    const m = await manifestOf(create("shapes.tasks.insert", "shapes.tasks.row"), facts);
    expect(flowIn(m)).toEqual(validators(renamed).tasks.insert.jsonSchema());
  });

  test("in-process facts (a store by name) resolve the same way, with no file", async () => {
    const facts = await factsOf(app);
    const m = await extractManifest({
      files: sources(create("shapes.tasks.insert", "shapes.tasks.row")),
      schemaFacts: { stores: { main: facts } },
    });
    expect(flowIn(m)).toEqual(shapes.tasks.insert.jsonSchema());
  });
});

describe("facts read from the app root", () => {
  test("`.oke/schema-facts.json` is read for an app that only imports okmodel/validate (no store.sql schema identifier)", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-validators-"));
    try {
      await mkdir(join(root, ".oke"), { recursive: true });
      await Bun.write(join(root, ".oke/schema-facts.json"), JSON.stringify(await factsOf(app)));
      for (const file of sources(create("shapes.tasks.insert", "shapes.tasks.row")).filter(
        (f) => f.path !== "src/main.ts",
      )) {
        await Bun.write(join(root, file.path), file.source);
      }
      const m = await extractManifest({ rootDir: root });
      expect(flowIn(m)).toEqual(shapes.tasks.insert.jsonSchema());
      expect(flowOut(m)).toEqual(shapes.tasks.row.jsonSchema());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an app without OKModel never reads the file", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-validators-"));
    try {
      await mkdir(join(root, ".oke"), { recursive: true });
      await Bun.write(join(root, ".oke/schema-facts.json"), "not json");
      await Bun.write(
        join(root, "src/a.ts"),
        `import { on, flow, http } from "okengine";\nexport const a = on(http.post("/a"), flow("a.go", { do: () => ({}) }));`,
      );
      const m = await extractManifest({ rootDir: root });
      expect(Object.keys(m.flows!)).toEqual(["a.go"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('what stays "…" (never guessed)', () => {
  const stays = async (inExpr: string, facts?: SchemaFacts, extra?: Record<string, string>) => {
    const m = await manifestOf(
      create(inExpr, "shapes.tasks.row"),
      facts ?? (await factsOf(app)),
      extra,
    );
    return flowIn(m);
  };

  test("filters(spec): its schema depends on the spec only OKModel can read", async () => {
    expect(await stays(`shapes.tasks.filters({ fields: ["title"] })`)).toBe("…");
    // Said, not silent: one warning, naming the reason.
    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("filters(spec) takes its schema from the spec");
  });

  test("a non-literal pick, a method that is not pick/omit/strip, an unknown field", async () => {
    expect(await stays(`shapes.tasks.insert.pick(...["title"])`)).toBe("…");
    expect(await stays(`shapes.tasks.insert.pick(field)`)).toBe("…");
    expect(await stays(`shapes.tasks.insert.pick("nope")`)).toBe("…");
    expect(await stays(`shapes.tasks.insert.omit("nope")`)).toBe("…");
    expect(await stays(`shapes.tasks.insert.pick()`)).toBe("…");
    expect(await stays(`shapes.tasks.row.strip()`)).toBe("…");
    expect(await stays(`shapes.tasks.insert.extend({})`)).toBe("…");
    // A guarded column is not in the insert schema, so there is nothing to pick.
    expect(await stays(`shapes.tasks.insert.pick("role")`)).toBe("…");
    expect(warn).toHaveBeenCalled();
  });

  test("an unknown table, a dynamic key, a validators() argument the facts do not describe", async () => {
    expect(await stays(`shapes.nope.insert`)).toBe("…");
    expect(await stays(`shapes[name].insert`)).toBe("…");
    expect(
      await stays(`shapes.tasks.insert`, undefined, {
        "src/core/store.ts": `import { validators } from "okmodel/validate";
import { other } from "./other.ts";
export const shapes = validators(other);`,
      }),
    ).toBe("…");
  });

  test("a function that builds the validators, and a helper with the same name", async () => {
    expect(
      await stays(`makeShapes().tasks.insert`, undefined, {
        "src/core/store.ts": `export const makeShapes = () => ({});
export const shapes = {};`,
      }),
    ).toBe("…");
    // A `validators` that does not come from okmodel/validate is not OKModel's.
    expect(
      await stays(`shapes.tasks.insert`, undefined, {
        "src/core/store.ts": `import { schema } from "okmodel/pg";
import { validators } from "./my-validators.ts";
export const app = schema({ tables: [] });
export const shapes = validators(app);`,
      }),
    ).toBe("…");
  });

  test("no facts at all: the expression stays and the warning says why", async () => {
    const m = await extractManifest({
      files: sources(create("shapes.tasks.insert", "shapes.tasks.row")),
      schemaFacts: {},
    });
    expect(flowIn(m)).toBe("…");
    expect(warn.mock.calls.some((c) => String(c[0]).includes("validators(app)"))).toBe(true);
  });

  test("one warning per expression, naming the file and the reason", async () => {
    await stays(`shapes.tasks.insert.pick("nope")`);
    const lines = warn.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes("validators(app)"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("src/flows.ts");
    expect(lines[0]).toContain("pick");
  });

  test("an app that never imports okmodel/validate is unchanged and silent", async () => {
    const m = await extractManifest({
      files: [
        {
          path: "src/a.ts",
          source: `import { on, flow, http } from "okengine";
const body = { type: "object", properties: {} };
export const a = on(http.post("/a", { in: body }), flow("a.go", { do: () => ({}) }));`,
        },
      ],
      schemaFacts: { file: await factsOf(app) },
    });
    expect(m.flows!["a.go"]!.in).toBe("…");
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("visibility is OKModel's, asserted in the Manifest", () => {
  test("hidden and sensitive columns are never in `out`; guarded and tenant-key columns never in `in`", async () => {
    const m = await manifestOf(
      `${create("shapes.tasks.insert", "shapes.tasks.row")}
export const patch = on(http.patch("/tasks", { in: shapes.tasks.update, out: shapes.tasks.row.omit("id") }), flow("tasks.patch", { do: () => ({}) }));`,
      await factsOf(app),
    );
    for (const out of [flowOut(m), flowOut(m, "tasks.patch")] as Record<string, unknown>[]) {
      const props = Object.keys(out["properties"] as object);
      expect(props).not.toContain("passwordHash");
      expect(props).not.toContain("ssn");
      expect(props).toContain("title");
      // Guarded and the tenant key are readable, so a read returns them.
      expect(props).toContain("role");
      expect(props).toContain("tenantId");
    }
    for (const body of [flowIn(m), flowIn(m, "tasks.patch")] as Record<string, unknown>[]) {
      const props = Object.keys(body["properties"] as object);
      expect(props).not.toContain("role");
      expect(props).not.toContain("tenantId");
      expect(props).not.toContain("id");
      expect(props).toContain("title");
      expect(body["additionalProperties"]).toBe(false);
    }
  });
});

describe("the breaking-change gate sees a column or rule change", () => {
  const manifestFor = async (title: Column, extraColumn = false) => {
    const tasks = table("tasks", {
      id: t.identity(),
      title,
      ...(extraColumn ? { priority: t.integer() } : {}),
    });
    const next = schema({ tables: [tasks] });
    return manifestOf(create("shapes.tasks.insert", "shapes.tasks.row"), await factsOf(next));
  };

  const classes = (a: Manifest, b: Manifest) =>
    diffManifest(a, b).changes.map((c) => [c.path, c.category]);

  test("an equal Manifest is no change, though `type` arrays are re-read", async () => {
    const a = await manifestFor(t.varchar(80).nullable());
    const b = await manifestFor(t.varchar(80).nullable());
    expect(diffManifest(a, b).changes).toEqual([]);
  });

  test("a tightened length is contract-breaking on `in`; a loosened one is not", async () => {
    const wide = await manifestFor(t.varchar(80));
    const narrow = await manifestFor(t.varchar(40));
    expect(classes(wide, narrow)).toContainEqual(["/flows/tasks.create/in", "contract-breaking"]);
    expect(
      classes(wide, narrow).some(
        ([p, c]) => p === "/flows/tasks.create/out" && c === "contract-breaking",
      ),
    ).toBe(false);
    expect(classes(narrow, wide)).not.toContainEqual([
      "/flows/tasks.create/in",
      "contract-breaking",
    ]);
  });

  test("a rule added to a column (min length) is contract-breaking on `in`", async () => {
    const plain = await manifestFor(t.varchar(80));
    const ruled = await manifestFor(t.varchar(80).validate([v.min(3, "too_short")]));
    expect(classes(plain, ruled)).toContainEqual(["/flows/tasks.create/in", "contract-breaking"]);
  });

  test("a new required column breaks `in`; a new column also changes `out`", async () => {
    const before = await manifestFor(t.varchar(80));
    const after = await manifestFor(t.varchar(80), true);
    const result = classes(before, after);
    expect(result).toContainEqual(["/flows/tasks.create/in", "contract-breaking"]);
    expect(result.some(([p]) => p === "/flows/tasks.create/out")).toBe(true);
  });

  test("a column dropped from `out` is contract-breaking", async () => {
    const before = await manifestFor(t.varchar(80), true);
    const after = await manifestFor(t.varchar(80));
    expect(classes(before, after)).toContainEqual(["/flows/tasks.create/out", "contract-breaking"]);
  });

  test("a column that becomes nullable changes `out` type: contract-breaking", async () => {
    const before = await manifestFor(t.varchar(80));
    const after = await manifestFor(t.varchar(80).nullable());
    expect(classes(before, after)).toContainEqual(["/flows/tasks.create/out", "contract-breaking"]);
  });

  test('from "…" to the real schema is a `schema ref changed` break, once', async () => {
    const real = await manifestFor(t.varchar(80));
    const opaque = JSON.parse(JSON.stringify(real)) as Manifest;
    opaque.flows!["tasks.create"]!.in = "…";
    opaque.flows!["tasks.create"]!.out = "…";
    expect(classes(opaque, real)).toEqual([
      ["/flows/tasks.create/in", "contract-breaking"],
      ["/flows/tasks.create/out", "contract-breaking"],
    ]);
  });
});

describe("applyValidatorStep", () => {
  const doc = shapes.tasks.insert.jsonSchema();

  test("a document of a shape it does not know is left alone (undefined)", () => {
    expect(applyValidatorStep({ ...doc, anyOf: [] }, { op: "strip" })).toBeUndefined();
    expect(
      applyValidatorStep({ ...doc, type: "array" }, { op: "pick", fields: ["title"] }),
    ).toBeUndefined();
    expect(
      applyValidatorStep(
        { ...doc, "x-okmodel": { validation: "total" } as never, extra: 1 } as never,
        {
          op: "strip",
        },
      ),
    ).toBeUndefined();
    expect(applyValidatorStep(doc, { op: "pick", fields: [] })).toBeUndefined();
  });

  test("does not mutate its input", () => {
    const copy = structuredClone(doc);
    applyValidatorStep(doc, { op: "omit", fields: ["title"] });
    expect(doc).toEqual(copy);
  });
});
