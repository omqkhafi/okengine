import { describe, expect, test } from "bun:test";
import type { ExecuteResult } from "../../kernel/app.ts";
import { OkeError, OKE_ERRORS } from "../../kernel/errors.ts";
import { jsonResultBrand, type JsonResult } from "../../kernel/fx.ts";
import {
  invokeResultFromExecute,
  resolveInvokeAs,
  viewAsAccessOf,
  type InvokeAsOperator,
} from "./invoke-user-flow.ts";
import type { Manifest } from "../../manifest/types.ts";
import { directoryOf } from "./directory.fixture.ts";

const IDENTITIES = await directoryOf([
  { id: "user_demo", scopes: ["member", "issue:write"] },
  { id: "user_off", scopes: ["member"], status: "suspended" },
]);

/** An operator whose credential holds every Console scope, reading. */
const OPERATOR: InvokeAsOperator = { id: "op_1", scopes: ["console:*"], access: "read" };
const as = (scopes: string[], access: "read" | "write"): InvokeAsOperator => ({
  id: "op_1",
  scopes,
  access,
});

const MANIFEST = {
  oke: "1.0",
  app: "t",
  gates: {
    member: { kind: "policy", description: "Signed-in", scopes: ["member"] },
    "issue:write": { kind: "policy", scopes: ["issue:write"] },
    "rate:api": { kind: "rate", max: 10, per: "1m" },
  },
} as Manifest;

function execute(over: Partial<ExecuteResult>): ExecuteResult {
  const result = {
    output: undefined,
    failure: undefined,
    response: undefined,
    ctx: {} as ExecuteResult["ctx"],
    fx: {} as ExecuteResult["fx"],
    cache: "none" as const,
    durationMs: 0,
    runId: "run_test",
    ...over,
  };
  return {
    ...result,
    get error() {
      return result.ctx.error;
    },
  };
}

describe("invokeResultFromExecute", () => {
  test("keeps handler output", async () => {
    const result = await invokeResultFromExecute(
      execute({ output: { items: [{ id: "iss_1" }], count: 1 } }),
    );
    expect(result).toEqual({
      output: { items: [{ id: "iss_1" }], count: 1 },
      status: 200,
      cache: "none",
      durationMs: 0,
    });
  });

  test("unwraps fx.json carriers", async () => {
    const output = {
      [jsonResultBrand]: true,
      status: 200,
      value: { ok: true },
    } as JsonResult<{ ok: true }>;
    const result = await invokeResultFromExecute(execute({ output }));
    expect(result.output).toEqual({ ok: true });
  });

  test("reads HTTP envelope when output is missing", async () => {
    const result = await invokeResultFromExecute(
      execute({
        response: Response.json({ data: { items: [], count: 0 }, error: null }),
      }),
    );
    expect(result.output).toEqual({ items: [], count: 0 });
    expect(result.status).toBe(200);
  });

  test("projects host handler duration", async () => {
    const result = await invokeResultFromExecute(
      execute({ output: { ok: true }, durationMs: 0.37 }),
    );
    expect(result.durationMs).toBe(0.37);
  });

  test("projects host cache hit and does not invent one", async () => {
    const hit = await invokeResultFromExecute(execute({ output: { ok: true }, cache: "hit" }));
    expect(hit.cache).toBe("hit");
    const omitted = await invokeResultFromExecute({
      output: { ok: true },
      failure: undefined,
      response: undefined,
      ctx: {} as ExecuteResult["ctx"],
      fx: {} as ExecuteResult["fx"],
    } as ExecuteResult);
    expect(omitted.cache).toBeUndefined();
  });

  test("success with no body is null, not omitted", async () => {
    const result = await invokeResultFromExecute(execute({}));
    expect(result.output).toBeNull();
    expect(result.status).toBe(200);
  });

  test("thrown OkeError is a 500 failure, not a null 200", async () => {
    const thrown = new OkeError(OKE_ERRORS.UNDECLARED_SECRET, {
      flow: "issues.list",
      resource: "PUBLIC_APP_URL",
    });
    const result = await invokeResultFromExecute(
      execute({
        ctx: { error: thrown } as ExecuteResult["ctx"],
        response: Response.json(
          { data: null, error: { code: "InternalError", message: thrown.message } },
          { status: 500 },
        ),
      }),
    );
    expect(result.status).toBe(500);
    expect(result.output).toBeNull();
    expect(result.failure?.code).toBe("OKE1006");
    expect(result.failure?.message).toContain("PUBLIC_APP_URL");
  });

  test("HTTP error envelope is a failure, not data: null success", async () => {
    const result = await invokeResultFromExecute(
      execute({
        response: Response.json(
          { data: null, error: { code: "InternalError", message: "vault missing" } },
          { status: 500 },
        ),
      }),
    );
    expect(result.status).toBe(500);
    expect(result.output).toBeNull();
    expect(result.failure).toEqual({
      code: "InternalError",
      message: "vault missing",
    });
  });
});

describe("resolveInvokeAs", () => {
  test("omitted gate and user is Operator bypass", async () => {
    const resolved = await resolveInvokeAs({}, IDENTITIES, MANIFEST, OPERATOR);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.bypassGates).toBe(true);
    expect(resolved.asUserId).toBe("console:operator");
    expect(resolved.asGate).toBeNull();
  });

  test("public is anonymous and not bypass", async () => {
    const resolved = await resolveInvokeAs({ asGate: "public" }, IDENTITIES, MANIFEST, OPERATOR);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.bypassGates).toBe(false);
    expect(resolved.principal.verified).toBe(false);
    expect(resolved.principal.userId).toBe("");
    expect(resolved.asUserId).toBe("public");
  });

  test("as user uses identity scopes", async () => {
    const resolved = await resolveInvokeAs(
      { asUserId: "user_demo", asGate: "member" },
      IDENTITIES,
      MANIFEST,
      OPERATOR,
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.bypassGates).toBe(false);
    expect(resolved.asUserId).toBe("user_demo");
    expect([...resolved.principal.scopes].sort()).toEqual(["issue:write", "member"]);
  });

  test("as policy uses gate scopes", async () => {
    const resolved = await resolveInvokeAs({ asGate: "member" }, IDENTITIES, MANIFEST, OPERATOR);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.asUserId).toBe("");
    expect(resolved.principal.userId).toBe("");
    expect(resolved.rls).toEqual({ gate: "member", userId: "", scopes: ["member"] });
    expect([...resolved.principal.scopes]).toEqual(["member"]);
    expect(resolved.principal.verified).toBe(true);
  });

  test("unknown or rate gate is denied", async () => {
    expect(await resolveInvokeAs({ asGate: "missing" }, IDENTITIES, MANIFEST, OPERATOR)).toEqual({
      ok: false,
      code: "InvokeDenied",
      reason: "unknown gate: missing",
    });
    expect(await resolveInvokeAs({ asGate: "rate:api" }, IDENTITIES, MANIFEST, OPERATOR)).toEqual({
      ok: false,
      code: "InvokeDenied",
      reason: "unknown gate: rate:api",
    });
  });

  test("disabled identity is denied", async () => {
    expect(await resolveInvokeAs({ asUserId: "user_off" }, IDENTITIES, MANIFEST, OPERATOR)).toEqual(
      {
        ok: false,
        code: "InvokeDenied",
        reason: "identity not found or disabled",
      },
    );
  });
});

describe("resolveInvokeAs — the view-as ceiling", () => {
  const asDemo = { asUserId: "user_demo" };

  test("reading as a user needs console:view-as", async () => {
    const refused = await resolveInvokeAs(asDemo, IDENTITIES, MANIFEST, as([], "read"));
    expect(refused).toEqual({
      ok: false,
      code: "ViewAsDenied",
      reason: "reading as another identity needs console:view-as",
      scope: "console:view-as",
      access: "read",
    });
    const allowed = await resolveInvokeAs(
      asDemo,
      IDENTITIES,
      MANIFEST,
      as(["console:view-as"], "read"),
    );
    expect(allowed.ok).toBe(true);
  });

  test("writing as a user needs console:view-as:write", async () => {
    const refused = await resolveInvokeAs(asDemo, IDENTITIES, MANIFEST, as([], "write"));
    expect(refused).toMatchObject({
      ok: false,
      code: "ViewAsDenied",
      scope: "console:view-as:write",
      access: "write",
    });
    expect(
      (await resolveInvokeAs(asDemo, IDENTITIES, MANIFEST, as(["console:view-as:write"], "write")))
        .ok,
    ).toBe(true);
  });

  test("the write scope does not cover reading, and the read scope does not cover writing", async () => {
    expect(
      await resolveInvokeAs(asDemo, IDENTITIES, MANIFEST, as(["console:view-as:write"], "read")),
    ).toMatchObject({ ok: false, code: "ViewAsDenied", scope: "console:view-as" });
    expect(
      await resolveInvokeAs(asDemo, IDENTITIES, MANIFEST, as(["console:view-as"], "write")),
    ).toMatchObject({ ok: false, code: "ViewAsDenied", scope: "console:view-as:write" });
  });

  test("console:* covers both", async () => {
    for (const access of ["read", "write"] as const) {
      expect(
        (await resolveInvokeAs(asDemo, IDENTITIES, MANIFEST, as(["console:*"], access))).ok,
      ).toBe(true);
    }
  });

  test("a Gate and the public are view-as too", async () => {
    for (const input of [{ asGate: "member" }, { asGate: "public" }]) {
      expect(await resolveInvokeAs(input, IDENTITIES, MANIFEST, as([], "read"))).toMatchObject({
        ok: false,
        code: "ViewAsDenied",
      });
    }
  });

  test("the ceiling is checked before the identity is looked up, so it leaks nothing", async () => {
    const below = as(["console:store.sql:read"], "read");
    expect(
      await resolveInvokeAs({ asUserId: "nobody" }, IDENTITIES, MANIFEST, below),
    ).toMatchObject({
      code: "ViewAsDenied",
    });
    expect(
      await resolveInvokeAs({ asUserId: "user_off" }, IDENTITIES, MANIFEST, below),
    ).toMatchObject({
      code: "ViewAsDenied",
    });
    expect(await resolveInvokeAs({ asGate: "missing" }, IDENTITIES, MANIFEST, below)).toMatchObject(
      {
        code: "ViewAsDenied",
      },
    );
  });

  test("the Operator invoke (no identity assumed) is not view-as", async () => {
    const resolved = await resolveInvokeAs({}, IDENTITIES, MANIFEST, as([], "write"));
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.viewAs).toBeUndefined();
  });

  test("the assumed identity runs with its own scopes and tenant, never the operator's", async () => {
    const identities = await directoryOf([
      { id: "user_acme", scopes: ["member"], tenant: "acme" },
      { id: "user_bare", scopes: [] },
    ]);
    const operator = as(["console:*", "console:sql", "console:team"], "write");
    const acme = await resolveInvokeAs(
      { asUserId: "user_acme", asTenantId: "acme" },
      identities,
      MANIFEST,
      operator,
    );
    expect(acme.ok).toBe(true);
    if (!acme.ok) return;
    expect([...acme.principal.scopes]).toEqual(["member"]);
    expect(acme.tenantId).toBe("acme");
    expect(acme.bypassGates).toBe(false);
    expect(acme.viewAs).toEqual({
      user: "user_acme",
      gate: null,
      access: "write",
      scope: "console:view-as:write",
    });
    // No tenant on the identity: none, not the operator's and not a default.
    const bare = await resolveInvokeAs({ asUserId: "user_bare" }, identities, MANIFEST, operator);
    if (!bare.ok) throw new Error("expected ok");
    expect([...bare.principal.scopes]).toEqual([]);
    expect(bare.tenantId).toBeNull();
    // A Gate or the public has no tenant either.
    const pub = await resolveInvokeAs({ asGate: "public" }, identities, MANIFEST, operator);
    if (!pub.ok) throw new Error("expected ok");
    expect(pub.tenantId).toBeNull();
  });

  test("an identity that holds an operator scope is refused, not run with it", async () => {
    const identities = await directoryOf([{ id: "user_odd", scopes: ["member", "console:sql"] }]);
    expect(await resolveInvokeAs({ asUserId: "user_odd" }, identities, MANIFEST, OPERATOR)).toEqual(
      {
        ok: false,
        code: "InvokeDenied",
        reason: "identity holds an operator scope (console:sql)",
      },
    );
  });
});

describe("viewAsAccessOf", () => {
  test("reads and no effect are reads; anything else is a write", () => {
    expect(viewAsAccessOf(undefined)).toBe("read");
    expect(viewAsAccessOf({})).toBe("read");
    expect(viewAsAccessOf({ reads: ["sql:notes"] } as never)).toBe("read");
    for (const key of ["writes", "emits", "sends", "asks", "secrets"]) {
      expect(viewAsAccessOf({ [key]: ["x"] } as never)).toBe("write");
    }
  });
});
