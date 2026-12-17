/**
 * OKModel's `validators(app)` as a flow's `in` / `out`, end to end at run time:
 * the body is checked before the handler, issues reach the client as OKE's
 * problem body with OKModel's issue keys, transforms are applied, and the
 * client type descriptor prints the real types.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";
import { v, validators } from "okmodel/validate";

import { oke } from "../kernel/app.ts";
import type { AnyFlowDef } from "../kernel/flow.ts";
import { flow, resetFlowSeq } from "../kernel/flow.ts";
import type { RuntimeRouteMap } from "../kernel/adopt-routes.ts";
import { buildClientDescriptor } from "../kernel/client-descriptor.ts";
import { on, resetBindings } from "../kernel/on.ts";
import { http } from "../kernel/triggers.ts";

afterEach(() => {
  resetBindings();
  resetFlowSeq();
});

const tasks = table("tasks", {
  id: t.identity(),
  title: t.varchar(80).validate([v.trim(), v.min(1, "title_required")]),
  dueAt: t.timestamptz().nullable(),
  role: t.text().guarded().default("member"),
  passwordHash: t.text().hidden().default(""),
});
const app0 = schema({
  tables: [tasks],
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
});
const shapes = validators(app0);

function post(app: { fetch(req: Request): Promise<Response> }, path: string, body: unknown) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );
}

function build() {
  const seen: unknown[] = [];
  const create = on(
    http.post("/tasks", { in: shapes.tasks.insert, out: shapes.tasks.row }).public(),
    flow("tasks.create", {
      do: (input: { title: string }) => {
        seen.push(input);
        return { id: "7", title: input.title, dueAt: null, role: "member", tenantId: "t" };
      },
    }),
  );
  const picked = on(
    http.post("/tasks/lite", { in: shapes.tasks.insert.pick("title", "dueAt") }).public(),
    flow("tasks.lite", {
      do: (input: unknown) => {
        seen.push(input);
        return { ok: true };
      },
    }),
  );
  const stripped = on(
    http.post("/tasks/open", { in: shapes.tasks.insert.strip() }).public(),
    flow("tasks.open", {
      do: (input: unknown) => {
        seen.push(input);
        return { ok: true };
      },
    }),
  );
  const app = oke({ autoBoot: false, name: "okmodel-validators" }).adopt({
    create,
    picked,
    stripped,
  });
  return { app, seen };
}

describe("HTTP round trip with OKModel validators as the contract", () => {
  test("a valid body reaches the handler once, with OKModel's transforms applied", async () => {
    const { app, seen } = build();
    const res = await post(app, "/tasks", { title: "  Write the docs  " });
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ title: "Write the docs" }]);
    const body = (await res.json()) as { data: { title: string }; error: null };
    expect(body.error).toBeNull();
    expect(body.data.title).toBe("Write the docs");
  });

  const problem = async (body: unknown, path = "/tasks") => {
    const { app, seen } = build();
    const res = await post(app, path, body);
    return { status: res.status, json: await res.json(), handlerRan: seen.length > 0 };
  };

  const cases: [string, unknown, { message: string; path: (string | number)[] }, string?][] = [
    ["a rule failure", { title: "   " }, { message: "title_required", path: ["title"] }],
    ["a missing required field", {}, { message: "required", path: ["title"] }],
    ["an unknown key", { title: "a", bogus: 1 }, { message: "unknown_key", path: ["bogus"] }],
    ["a guarded column", { title: "a", role: "admin" }, { message: "guarded", path: ["role"] }],
    [
      "the tenant key",
      { title: "a", tenantId: "x" },
      { message: "tenant_key", path: ["tenantId"] },
    ],
    [
      "a column the database writes",
      { title: "a", id: 1 },
      { message: "not_writable", path: ["id"] },
    ],
    ["a body that is not an object", "[1]", { message: "required", path: ["title"] }],
  ];
  for (const [name, body, issue] of cases) {
    test(`${name}: 422 with OKE's problem body and OKModel's issue key, handler not run`, async () => {
      const { status, json, handlerRan } = await problem(body);
      expect(status).toBe(422);
      expect(handlerRan).toBe(false);
      const error = (json as { data: null; error: { code: string; data: { issues: unknown[] } } })
        .error;
      expect(error.code).toBe("ValidationError");
      expect(error.data.issues).toContainEqual(issue);
      expect((json as { data: unknown }).data).toBeNull();
    });
  }

  test("a picked body refuses the columns it does not pick, and says unknown_key", async () => {
    const { json, status } = await problem({ title: "a", notes: "x" }, "/tasks/lite");
    expect(status).toBe(422);
    expect(JSON.stringify(json)).toContain("unknown_key");
    const ok = await problem({ title: "a", dueAt: "2026-12-01T00:00:00Z" }, "/tasks/lite");
    expect(ok.status).toBe(200);
  });

  test("a stripped body drops the unknown key instead of refusing it", async () => {
    const { app, seen } = build();
    const res = await post(app, "/tasks/open", { title: "a", bogus: 1 });
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ title: "a" }]);
  });

  test("every issue of a body is reported together", async () => {
    const { json } = await problem({ title: "", bogus: 1, role: "x" });
    const issues = (json as { error: { data: { issues: { message: string; path: string[] }[] } } })
      .error.data.issues;
    expect(issues).toContainEqual({ message: "title_required", path: ["title"] });
    expect(issues).toContainEqual({ message: "unknown_key", path: ["bogus"] });
    expect(issues).toContainEqual({ message: "guarded", path: ["role"] });
  });

  test("a handler that passes its input on still gets only the body (headers and cookie are not unknown keys)", async () => {
    const { app, seen } = build();
    const res = await app.fetch(
      new Request("http://localhost/tasks", {
        method: "POST",
        body: JSON.stringify({ title: "a" }),
        headers: { "content-type": "application/json", cookie: "sid=1", "x-trace": "abc" },
      }),
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ title: "a" }]);
  });
});

describe("client descriptor prints OKModel validator types", () => {
  const routes: RuntimeRouteMap = {
    tasks: {
      create: { method: "POST", path: "/tasks" },
      pick: { method: "POST", path: "/tasks/pick" },
    },
  };
  const flows = new Map<string, AnyFlowDef>([
    ["tasks.create", { in: shapes.tasks.insert, out: shapes.tasks.row } as unknown as AnyFlowDef],
    [
      "tasks.pick",
      {
        in: shapes.tasks.insert.pick("title", "dueAt"),
        out: shapes.tasks.row.pick("id", "title"),
      } as unknown as AnyFlowDef,
    ],
  ]);

  test("in is the body as sent; out is the row; nullable columns print `| null`", () => {
    const d = buildClientDescriptor(routes, flows).routes["tasks"]!;
    expect(d["create"]!.in).toBe(
      '{ "title": string; "dueAt"?: string | null; "passwordHash"?: string }',
    );
    expect(d["create"]!.out).toBe(
      '{ "id": string; "title": string; "dueAt": string | null; "role": string; "tenantId": string }',
    );
    expect(d["pick"]!.in).toBe('{ "title": string; "dueAt"?: string | null }');
    expect(d["pick"]!.out).toBe('{ "id": string; "title": string }');
  });

  test("a hidden column is not in `out`; a guarded or tenant-key column is not in `in`", () => {
    const d = buildClientDescriptor(routes, flows).routes["tasks"]!;
    expect(d["create"]!.out).not.toContain("passwordHash");
    expect(d["create"]!.in).not.toContain('"role"');
    expect(d["create"]!.in).not.toContain("tenantId");
  });
});
