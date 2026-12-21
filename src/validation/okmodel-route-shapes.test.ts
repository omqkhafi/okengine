/**
 * OKModel's route shapes (`key`, `updateBy`, `insertIn`, `scope`) as the `in` of a
 * route that carries a key in its path, end to end: the path params are read by
 * name, coerced from text and handed to the handler under column names; a body
 * value for a column the URL names is a 400; the path wins a name clash; and a
 * route and its shape that disagree about the path fail when the app boots.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { index, schema, table, t } from "okmodel/pg";
import { validators } from "okmodel/validate";

import { oke } from "../kernel/app.ts";
import { flow, resetFlowSeq } from "../kernel/flow.ts";
import { on, resetBindings } from "../kernel/on.ts";
import { http, type HttpTrigger } from "../kernel/triggers.ts";

type AnyHttp = HttpTrigger<any, any, any>;

afterEach(() => {
  resetBindings();
  resetFlowSeq();
});

const projects = table("projects", { id: t.identity({ as: "number" }), name: t.text() });
const tasks = table(
  "tasks",
  {
    id: t.identity({ as: "number" }),
    slug: t.text().unique(),
    title: t.text(),
    project_id: t.bigint().references("projects").nullable(),
  },
  {},
);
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
const shapes = validators(schema({ tables: [projects, tasks, orgs, docs] }));

type Seen = { name: string; input: unknown };

function build() {
  const seen: Seen[] = [];
  const route = (name: string, trigger: AnyHttp) =>
    on(
      trigger.public(),
      flow(name, {
        do: (input: unknown) => {
          seen.push({ name, input });
          return { ok: true };
        },
      }),
    );
  const bindings = {
    get: route("tasks.get", http.get("/tasks/:id", { in: shapes.tasks.key() })),
    patch: route("tasks.patch", http.patch("/tasks/:id", { in: shapes.tasks.updateBy() })),
    del: route("tasks.del", http.delete("/tasks/:id", { in: shapes.tasks.key() })),
    bySlug: route("tasks.bySlug", http.get("/by-slug/:slug", { in: shapes.tasks.key("slug") })),
    renamed: route(
      "tasks.renamed",
      http.patch("/renamed/:taskId", { in: shapes.tasks.updateBy({ taskId: "id" }) }),
    ),
    composite: route(
      "docs.get",
      http.get("/orgs/:orgId/docs/:slug", {
        in: shapes.docs.key({ orgId: "org_id", slug: "slug" }),
      }),
    ),
    nested: route(
      "tasks.create",
      http.post("/projects/:projectId/tasks", {
        in: shapes.tasks.insertIn({ projectId: "project_id" }),
      }),
    ),
    list: route(
      "tasks.list",
      http.get("/projects/:projectId/tasks", {
        in: shapes.tasks.scope({ projectId: "project_id" }),
      }),
    ),
  };
  const app = oke({ autoBoot: false, name: "okmodel-route-shapes" }).adopt(bindings);
  return { app, seen };
}

function call(
  app: { fetch(req: Request): Promise<Response> },
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
    }),
  );
}

describe("a key in the path, read by the shape", () => {
  test("GET /tasks/:id with key(): the numeric id is coerced from text", async () => {
    const { app, seen } = build();
    const res = await call(app, "GET", "/tasks/123");
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ name: "tasks.get", input: { id: 123 } }]);
  });

  test("PATCH /tasks/:id with updateBy(): the key and the patch arrive as one input", async () => {
    const { app, seen } = build();
    const res = await call(app, "PATCH", "/tasks/7", { title: "New" });
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ name: "tasks.patch", input: { id: 7, title: "New" } }]);
  });

  test("DELETE /tasks/:id with key()", async () => {
    const { app, seen } = build();
    const res = await call(app, "DELETE", "/tasks/9");
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ name: "tasks.del", input: { id: 9 } }]);
  });

  test("GET /by-slug/:slug with key('slug')", async () => {
    const { app, seen } = build();
    const res = await call(app, "GET", "/by-slug/hello-world");
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ name: "tasks.bySlug", input: { slug: "hello-world" } }]);
  });

  test("PATCH /renamed/:taskId with updateBy({ taskId: 'id' }): the handler sees the column name", async () => {
    const { app, seen } = build();
    const res = await call(app, "PATCH", "/renamed/5", { title: "x" });
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ name: "tasks.renamed", input: { id: 5, title: "x" } }]);
  });

  test("a composite key reads both params (a bigint foreign key stays text, as OKModel reads it)", async () => {
    const { app, seen } = build();
    const res = await call(app, "GET", "/orgs/3/docs/intro");
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ name: "docs.get", input: { org_id: "3", slug: "intro" } }]);
  });

  test("POST /projects/:projectId/tasks with insertIn(): the parent key joins the body", async () => {
    const { app, seen } = build();
    const res = await call(app, "POST", "/projects/4/tasks", { slug: "s", title: "T" });
    expect(res.status).toBe(200);
    expect(seen).toEqual([
      { name: "tasks.create", input: { project_id: "4", slug: "s", title: "T" } },
    ]);
  });

  test("GET /projects/:projectId/tasks with scope()", async () => {
    const { app, seen } = build();
    const res = await call(app, "GET", "/projects/4/tasks");
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ name: "tasks.list", input: { project_id: "4" } }]);
  });

  test("a value that is not a number is a 422 with OKModel's issue, handler not run", async () => {
    const { app, seen } = build();
    const res = await call(app, "GET", "/tasks/abc");
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { code: string; data: { issues: unknown[] } } };
    expect(body.error.code).toBe("ValidationError");
    expect(body.error.data.issues).toContainEqual({ message: "type", path: ["id"] });
    expect(seen).toEqual([]);
  });

  test("headers and cookies the transport adds are not unknown keys", async () => {
    const { app, seen } = build();
    const res = await call(
      app,
      "PATCH",
      "/tasks/7",
      { title: "x" },
      { cookie: "sid=1", "x-t": "1" },
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ name: "tasks.patch", input: { id: 7, title: "x" } }]);
  });
});

describe("the body cannot set a column the path names", () => {
  test("a body value for a mapped column is a 400 path_key, handler not run", async () => {
    const { app, seen } = build();
    const res = await call(app, "PATCH", "/renamed/5", { id: 9, title: "x" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      data: null;
      error: { code: string; data: { issues: { message: string; path: string[] }[] } };
    };
    expect(body.error.code).toBe("ValidationError");
    expect(body.error.data.issues).toContainEqual({ message: "path_key", path: ["id"] });
    expect(seen).toEqual([]);
  });

  test("insertIn: the foreign key column in the body is a 400", async () => {
    const { app } = build();
    const res = await call(app, "POST", "/projects/4/tasks", {
      project_id: 8,
      slug: "s",
      title: "T",
    });
    expect(res.status).toBe(400);
  });

  test("a body value with the param's own name never replaces the path value", async () => {
    const { app, seen } = build();
    const res = await call(app, "PATCH", "/tasks/7", { id: 99, title: "x" });
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ name: "tasks.patch", input: { id: 7, title: "x" } }]);
  });

  test("a query value with the param's name never replaces it either", async () => {
    const { app, seen } = build();
    const res = await call(app, "GET", "/tasks/7?id=99");
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ name: "tasks.get", input: { id: 7 } }]);
  });
});

describe("the route and its shape agree about the path (OKE1903)", () => {
  /** Bindings exist before `oke()` builds its router, as in an app's flows module. */
  const adopt = (trigger: AnyHttp) => () => {
    const route = on(trigger.public(), flow("mismatch.route", { do: () => ({}) }));
    return oke({ autoBoot: false, name: "mismatch" }).adopt({ route });
  };

  test("a :param the shape does not read", () => {
    expect(adopt(http.patch("/tasks/:taskId", { in: shapes.tasks.updateBy() }))).toThrow(
      /OKE1903.*PATCH \/tasks\/:taskId.*:taskId/,
    );
  });

  test("a path field with no :param", () => {
    expect(adopt(http.get("/tasks", { in: shapes.tasks.key() }))).toThrow(
      /OKE1903.*GET \/tasks.*no :id/,
    );
  });

  test("a body shape on a route with a :param", () => {
    expect(adopt(http.patch("/tasks/:id", { in: shapes.tasks.update }))).toThrow(
      /OKE1903.*body shape.*updateBy/,
    );
  });

  test("a body shape on a route without params is untouched", () => {
    expect(adopt(http.post("/tasks", { in: shapes.tasks.insert }))).not.toThrow();
  });
});
