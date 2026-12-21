/**
 * Route shapes (`key`, `updateBy`, `insertIn`, `scope`) in `oke build`: the
 * Manifest `in` is the JSON Schema OKModel writes for the call, with path fields
 * marked `x-okmodel: { in: "path" }`, and a route that disagrees with its shape
 * about the path fails the build with the fix.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { index, schema, table, t } from "okmodel/pg";
import { validators } from "okmodel/validate";

import { describeSchemaFacts } from "../schema-facts/describe.ts";
import type { SchemaFacts } from "../schema-facts/types.ts";
import { extractManifest } from "./extract.ts";
import { checkRoutePath, pathParams, routeShapeOf } from "./route-shape.ts";

const projects = table("projects", { id: t.identity({ as: "number" }), name: t.text() });
const tasks = table("tasks", {
  id: t.identity({ as: "number" }),
  slug: t.text().unique(),
  title: t.text(),
  dueAt: t.timestamptz().nullable(),
  project_id: t.bigint().references("projects").nullable(),
});
const orgs = table("orgs", { id: t.identity({ as: "number" }) });
const docs = table(
  "docs",
  {
    id: t.identity({ as: "number" }),
    org_id: t.bigint().references("orgs"),
    slug: t.text(),
    body: t.text().default(""),
  },
  { indexes: (c) => [index(c.org_id, c.slug).unique()] },
);
const app = schema({ tables: [projects, tasks, orgs, docs] });
const shapes = validators(app);
const JSON_TARGET = "draft-2020-12";

let facts: SchemaFacts;
let warn: ReturnType<typeof spyOn<Console, "warn">>;
beforeEach(async () => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
  facts ??= await describeSchemaFacts(app, {
    source: { path: "src/core/store.ts", export: "app" },
    generator: "okengine@test",
    now: () => new Date(0),
  });
});
afterEach(() => warn.mockRestore());

const files = (flowLines: string) => [
  {
    path: "src/core/store.ts",
    source: `import { schema } from "okmodel/pg";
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
];

const build = (flowLines: string) =>
  extractManifest({ files: files(flowLines), schemaFacts: { file: facts } });

const route = (method: string, path: string, inExpr: string) =>
  `export const r = on(http.${method}("${path}", { in: ${inExpr} }), flow("r", { do: () => ({}) }));`;

describe("the Manifest carries OKModel's own schema for each route shape", () => {
  const cases: [string, string, string, string, () => { jsonSchema(t?: string): object }][] = [
    ["get", "/tasks/:id", "shapes.tasks.key()", "key()", () => shapes.tasks.key()],
    ["patch", "/tasks/:id", "shapes.tasks.updateBy()", "updateBy()", () => shapes.tasks.updateBy()],
    ["delete", "/tasks/:id", "shapes.tasks.key()", "key() on DELETE", () => shapes.tasks.key()],
    [
      "get",
      "/tasks/:slug",
      'shapes.tasks.key("slug")',
      'key("slug")',
      () => shapes.tasks.key("slug"),
    ],
    [
      "patch",
      "/tasks/:taskId",
      'shapes.tasks.updateBy({ taskId: "id" })',
      "updateBy with a map",
      () => shapes.tasks.updateBy({ taskId: "id" }),
    ],
    [
      "get",
      "/orgs/:orgId/docs/:slug",
      'shapes.docs.key({ orgId: "org_id", slug: "slug" })',
      "a composite key",
      () => shapes.docs.key({ orgId: "org_id", slug: "slug" }),
    ],
    [
      "post",
      "/projects/:projectId/tasks",
      'shapes.tasks.insertIn({ projectId: "project_id" })',
      "insertIn",
      () => shapes.tasks.insertIn({ projectId: "project_id" }),
    ],
    [
      "get",
      "/projects/:projectId/tasks",
      'shapes.tasks.scope({ projectId: "project_id" })',
      "scope",
      () => shapes.tasks.scope({ projectId: "project_id" }),
    ],
  ];
  for (const [method, path, expr, label, real] of cases) {
    test(`${method.toUpperCase()} ${path} with ${label}`, async () => {
      const manifest = await build(route(method, path, expr));
      expect(manifest.flows!["r"]!.in).toEqual(real().jsonSchema(JSON_TARGET) as never);
    });
  }

  test("a path field is marked in: path, so it is a parameter and not a body field", async () => {
    const manifest = await build(
      route("patch", "/tasks/:taskId", 'shapes.tasks.updateBy({ taskId: "id" })'),
    );
    const doc = manifest.flows!["r"]!.in as {
      properties: Record<string, { "x-okmodel"?: unknown }>;
    };
    expect(doc.properties["taskId"]!["x-okmodel"]).toEqual({
      in: "path",
      param: "taskId",
      column: "id",
    });
    expect(doc.properties["title"]!["x-okmodel"]).toBeUndefined();
    expect(Object.keys(doc.properties)).not.toContain("id");
  });
});

describe("a route and its shape must agree about the path (OKE1903)", () => {
  test("a :param the shape does not read names the fix", async () => {
    const run = build(route("patch", "/tasks/:taskId", "shapes.tasks.updateBy()"));
    await expect(run).rejects.toThrow(/OKE1903/);
    await expect(run).rejects.toThrow(/PATCH \/tasks\/:taskId/);
    await expect(run).rejects.toThrow(/use shapes\.tasks\.updateBy\(\{ taskId: "id" \}\)/);
  });

  test("a parent key suggests the field of the same name", async () => {
    const run = build(
      route("post", "/projects/:projectId/tasks", 'shapes.tasks.insertIn({ orgId: "org_id" })'),
    );
    await expect(run).rejects.toThrow(
      /use shapes\.tasks\.insertIn\(\{ projectId: "projectId" \}\)/,
    );
  });

  test("a path field with no :param in the path", async () => {
    await expect(build(route("get", "/tasks", "shapes.tasks.key()"))).rejects.toThrow(
      /GET \/tasks has no :id in its path/,
    );
  });

  test("a body shape on a route with a :param", async () => {
    const run = build(route("patch", "/tasks/:id", "shapes.tasks.update"));
    await expect(run).rejects.toThrow(/body shape/);
    await expect(run).rejects.toThrow(/shapes\.tasks\.updateBy\(\)/);
  });

  test("a body shape on a route without params builds", async () => {
    const manifest = await build(route("post", "/tasks", "shapes.tasks.insert"));
    expect(manifest.flows!["r"]!.in).toBeDefined();
  });

  test("the check does not need the facts to carry path fields: the Manifest keeps … and builds", async () => {
    const stripped: SchemaFacts = {
      ...facts,
      tables: facts.tables.map((tb) =>
        tb.validators ? { ...tb, validators: { ...tb.validators, pathFields: undefined } } : tb,
      ) as never,
    };
    const manifest = await extractManifest({
      files: files(route("get", "/tasks/:id", "shapes.tasks.key()")),
      schemaFacts: { file: stripped },
    });
    expect(manifest.flows!["r"]!.in).toBe("…");
    await expect(
      extractManifest({
        files: files(route("get", "/tasks/:taskId", "shapes.tasks.key()")),
        schemaFacts: { file: stripped },
      }),
    ).rejects.toThrow(/OKE1903/);
  });
});

describe("the shared check", () => {
  test("path params are the :tokens", () => {
    expect(pathParams("/orgs/:orgId/docs/:slug")).toEqual(["orgId", "slug"]);
    expect(pathParams("/tasks")).toEqual([]);
  });

  test("only an OKModel validator is a route or body shape", () => {
    expect(routeShapeOf(shapes.tasks.key())).toEqual({
      kind: "route",
      path: [{ param: "id", column: "id" }],
    });
    expect(routeShapeOf(shapes.tasks.insert)).toEqual({ kind: "body" });
    expect(routeShapeOf({ "~standard": { vendor: "zod", version: 1, validate: () => ({}) } })).toBe(
      undefined,
    );
    expect(routeShapeOf(undefined)).toBe(undefined);
  });

  test("agreement is silent", () => {
    expect(
      checkRoutePath(
        { method: "get", path: "/tasks/:id" },
        { kind: "route", path: [{ param: "id", column: "id" }] },
      ),
    ).toBeUndefined();
  });
});

describe("route shapes read fields by field key, whatever the SQL column is called", () => {
  const items = table("items", { id: t.text().primaryKey(), name: t.text() });
  const taskRows = table("task_rows", {
    taskId: t.text().primaryKey(),
    itemId: t.text().references("items").nullable(),
    dueDate: t.timestamptz().nullable(),
    title: t.text(),
  });
  const members = table(
    "members",
    { id: t.text().primaryKey(), orgId: t.text().references("items"), handle: t.text() },
    { indexes: (c) => [index(c.orgId, c.handle).unique()] },
  );
  const camelApp = schema({ casing: "snake", tables: [items, taskRows, members] });
  const camelShapes = validators(camelApp);
  let camelFacts: SchemaFacts;
  beforeEach(async () => {
    camelFacts ??= await describeSchemaFacts(camelApp, {
      source: { path: "src/core/store.ts", export: "app" },
      generator: "okengine@test",
      now: () => new Date(0),
    });
  });
  const buildCamel = (flowLines: string) =>
    extractManifest({ files: files(flowLines), schemaFacts: { file: camelFacts } });

  test("the facts carry the field key beside the SQL name, and path fields by field key", () => {
    const table = camelFacts.tables.find((tb) => tb.name === "task_rows")!;
    expect(table.columns.find((c) => c.name === "due_date")?.field).toBe("dueDate");
    expect(table.columns.find((c) => c.name === "title")?.field).toBeUndefined();
    expect(Object.keys(table.validators!.pathFields!).sort()).toEqual(["itemId", "taskId"]);
    expect(table.validators!.pathErrors).toBeUndefined();
  });

  const cases: [string, string, string, string, () => { jsonSchema(t?: string): object }][] = [
    ["get", "/rows/:taskId", "shapes.taskRows.key()", "key()", () => camelShapes.task_rows.key()],
    [
      "patch",
      "/rows/:rowId",
      'shapes.task_rows.updateBy({ rowId: "taskId" })',
      "updateBy with a map",
      () => camelShapes.task_rows.updateBy({ rowId: "taskId" }),
    ],
    [
      "post",
      "/items/:itemId/rows",
      'shapes.task_rows.insertIn({ itemId: "itemId" })',
      "insertIn",
      () => camelShapes.task_rows.insertIn({ itemId: "itemId" }),
    ],
    [
      "get",
      "/items/:itemId/rows",
      'shapes.task_rows.scope({ itemId: "itemId" })',
      "scope",
      () => camelShapes.task_rows.scope({ itemId: "itemId" }),
    ],
    [
      "get",
      "/orgs/:orgId/members/:handle",
      'shapes.members.key({ orgId: "orgId", handle: "handle" })',
      "a composite key",
      () => camelShapes.members.key({ orgId: "orgId", handle: "handle" }),
    ],
  ];
  for (const [method, path, expr, label, real] of cases) {
    test(`${method.toUpperCase()} ${path} with ${label}`, async () => {
      const expression = expr.replace("shapes.taskRows", "shapes.task_rows");
      const manifest = await buildCamel(route(method, path, expression));
      expect(manifest.flows!["r"]!.in).toEqual(real().jsonSchema(JSON_TARGET) as never);
      expect(manifest.flows!["r"]!.in).not.toBe("…");
    });
  }

  test("an OKModel error that is not 'not a path field' is kept for the build warning", async () => {
    const broken: SchemaFacts = {
      ...camelFacts,
      tables: camelFacts.tables.map((tb) =>
        tb.name === "task_rows" && tb.validators
          ? {
              ...tb,
              validators: {
                ...tb.validators,
                pathFields: { itemId: tb.validators.pathFields!["itemId"]! },
                pathErrors: { taskId: "boom" },
              },
            }
          : tb,
      ),
    };
    const manifest = await extractManifest({
      files: files(route("get", "/rows/:taskId", "shapes.task_rows.key()")),
      schemaFacts: { file: broken },
    });
    expect(manifest.flows!["r"]!.in).toBe("…");
    expect(warn.mock.calls.flat().join("\n")).toContain("boom");
  });
});
