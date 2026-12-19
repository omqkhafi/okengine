/**
 * Scope grammar: round-trips, invalid forms, plane rule, delegation rule,
 * boot check.
 */

import { describe, expect, test } from "bun:test";
import { signal } from "../elements/signal.ts";
import { clock } from "../elements/clock.ts";
import { OkeError } from "../kernel/errors.ts";
import { bootApplication } from "../kernel/boot.ts";
import type { Manifest } from "../manifest/types.ts";
import { attenuateScopes, expandHeldScopes } from "./attenuation.ts";
import { createRoleStore, setRoleGrants, upsertRole, assertRolesOnPlane } from "./roles.ts";
import {
  assertDeclaredScopes,
  assertRolePlane,
  assertScopePlane,
  canGrant,
  checkScopes,
  covers,
  formatScope,
  OPERATOR_SCOPES,
  parseScope,
  scopeCatalogOf,
  scopePlane,
  tryParseScope,
  ungrantable,
} from "./scopes.ts";

function codeOf(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof OkeError ? err.code : -1;
  }
  return undefined;
}

describe("scope grammar — parse and format", () => {
  const valid = [
    "invoices:read",
    "invoices:read:own",
    "invoices.total:read",
    "invoices.total:read:own",
    "invoices:publish",
    "bookings:create.confirm",
    "store.sql:read",
    "console:sql",
    "console:view-as",
    "console:view-as:write",
    "console:vault",
    "console:team",
    "console:store.sql:read",
    "console:*",
  ];

  test("every valid form round-trips", () => {
    for (const s of valid) expect(formatScope(parseScope(s))).toBe(s);
  });

  test("the parts are typed", () => {
    expect(parseScope("invoices.total:read:own")).toEqual({
      plane: "user",
      resource: "invoices",
      field: "total",
      action: "read",
      condition: "own",
    });
    expect(parseScope("console:view-as:write")).toEqual({
      plane: "operator",
      name: "view-as",
      action: "write",
    });
    expect(parseScope("console:*")).toEqual({ plane: "operator", name: "*" });
  });

  test("the five operator scopes parse", () => {
    for (const s of OPERATOR_SCOPES) expect(tryParseScope(s).ok).toBe(true);
  });

  test("invalid forms say why", () => {
    const cases: [string, string][] = [
      ["", "empty"],
      ["invoices", "shape"],
      ["a:b:c:d", "shape"],
      ["a.b.c:read", "shape"],
      ["Invoices:read", "segment"],
      ["invoices:Read", "segment"],
      ["invoices.:read", "segment"],
      ["invoices:read:mine", "condition"],
      ["invoices:read:read", "condition"],
      ["console:*:write", "shape"],
      ["console:Sql", "segment"],
      ["console", "shape"],
    ];
    for (const [input, reason] of cases) {
      const r = tryParseScope(input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe(reason as typeof r.reason);
    }
  });

  test("parseScope throws OKE1400 naming where", () => {
    try {
      parseScope("invoices", 'signal "orders.paid" grants');
      expect.unreachable();
    } catch (err) {
      expect((err as OkeError).code).toBe(1400);
      expect((err as OkeError).message).toContain('signal "orders.paid" grants');
    }
  });
});

describe("scope grammar — plane rule", () => {
  test("scopePlane is total", () => {
    expect(scopePlane("console:sql")).toBe("operator");
    expect(scopePlane("console:*")).toBe("operator");
    expect(scopePlane("invoices:read")).toBe("user");
    expect(scopePlane("admin")).toBe("user");
    expect(scopePlane("consoles:read")).toBe("user");
  });

  test("operator scope on the user plane and user scope on the operator plane are OKE1402", () => {
    expect(codeOf(() => assertScopePlane("user", ["invoices:read", "console:sql"]))).toBe(1402);
    expect(codeOf(() => assertScopePlane("operator", ["console:sql", "invoices:read"]))).toBe(1402);
    expect(
      codeOf(() => assertScopePlane("operator", ["console:sql", "console:*"])),
    ).toBeUndefined();
    expect(codeOf(() => assertScopePlane("user", ["invoices:read"]))).toBeUndefined();
  });

  test("a role is held on the plane it was made on", () => {
    expect(codeOf(() => assertRolePlane({ id: "editor", plane: "user" }, "operator"))).toBe(1402);
    expect(
      codeOf(() => assertRolePlane({ id: "owner", plane: "operator" }, "operator")),
    ).toBeUndefined();
    const store = createRoleStore();
    upsertRole(store, { id: "editor", plane: "user", name: "Editor" } as never);
    upsertRole(store, { id: "owner", plane: "operator", name: "Owner" } as never);
    expect(codeOf(() => assertRolesOnPlane(store, ["editor"], "operator"))).toBe(1402);
    expect(codeOf(() => assertRolesOnPlane(store, ["owner"], "operator"))).toBeUndefined();
  });

  test("a role's grants must be on its plane", () => {
    const store = createRoleStore();
    upsertRole(store, { id: "editor", plane: "user", name: "Editor" } as never);
    expect(codeOf(() => setRoleGrants(store, "editor", ["invoices:read", "console:sql"]))).toBe(
      1402,
    );
    setRoleGrants(store, "editor", ["invoices:read"]);
    expect([...(store.grants.get("editor") ?? [])]).toEqual(["invoices:read"]);
  });
});

describe("scope grammar — delegation rule", () => {
  test("nobody grants what they do not hold", () => {
    expect(canGrant(["invoices:read"], ["invoices:read"])).toBe(true);
    expect(canGrant(["invoices:read"], ["invoices:write"])).toBe(false);
    expect(ungrantable(["a:read"], ["a:read", "b:read", "c:read"])).toEqual(["b:read", "c:read"]);
    expect(canGrant([], [])).toBe(true);
  });

  test("a wider scope covers a narrower one, never the other way", () => {
    expect(covers("invoices:read", "invoices:read:own")).toBe(true);
    expect(covers("invoices:read", "invoices.total:read")).toBe(true);
    expect(covers("invoices:read", "invoices.total:read:own")).toBe(true);
    expect(covers("invoices.total:read", "invoices.total:read:own")).toBe(true);
    expect(covers("invoices:read:own", "invoices:read")).toBe(false);
    expect(covers("invoices.total:read", "invoices:read")).toBe(false);
    expect(covers("invoices.total:read", "invoices.tax:read")).toBe(false);
    expect(covers("invoices:read", "invoices:write")).toBe(false);
  });

  test("console:* covers every operator scope and no user scope", () => {
    for (const s of OPERATOR_SCOPES) expect(covers("console:*", s)).toBe(true);
    expect(covers("console:*", "invoices:read")).toBe(false);
    expect(covers("console:view-as:write", "console:view-as")).toBe(false);
    expect(covers("console:view-as", "console:view-as:write")).toBe(false);
  });

  test("a string that is not a scope covers only itself", () => {
    expect(covers("admin", "admin")).toBe(true);
    expect(covers("admin", "invoices:read")).toBe(false);
  });

  test("attenuation and expansion use the same rule", () => {
    expect(attenuateScopes(["bookings:read"], ["bookings:read:own"])).toEqual({
      ok: true,
      excess: [],
    });
    expect(attenuateScopes(["bookings:read:own"], ["bookings:read"]).excess).toEqual([
      "bookings:read",
    ]);
    const out = expandHeldScopes(["console:*"], ["console:sql", "invoices:read"]);
    expect([...out].sort()).toEqual(["console:*", "console:sql"]);
  });
});

describe("scope grammar — catalog and declared scopes", () => {
  const manifest = {
    oke: "1.0",
    flows: { "invoices.publish": {}, "invoices.list": {} },
    stores: {
      main: { facet: "sql", tables: { invoices: { columns: { total: {}, tax: {} } } } },
    },
  } as unknown as Manifest;
  const catalog = scopeCatalogOf(manifest);
  const at = (scope: string) => [{ scope, where: "gate test" }];

  test("known resource, field, action, condition, named action pass", () => {
    for (const s of [
      "invoices:read",
      "invoices:read:own",
      "invoices.total:update",
      "invoices:publish",
      "pii:reveal",
      "console:sql",
      "console:*",
    ]) {
      expect(checkScopes(at(s), catalog)).toEqual([]);
    }
  });

  test("unknown parts are named", () => {
    const what = (s: string) => checkScopes(at(s), catalog)[0]?.what;
    expect(what("invoces:read")).toBe("resource");
    expect(what("invoices.totl:read")).toBe("field");
    expect(what("invoices:publsh")).toBe("action");
    expect(what("console:sqll")).toBe("operator scope");
  });

  test("a resource that has no rows has no `own`", () => {
    expect(checkScopes(at("pii:reveal:own"), catalog)[0]?.what).toBe("condition");
  });

  test("with no catalog only grammar and plane are checked", () => {
    expect(checkScopes(at("anything:goes"))).toEqual([]);
    expect(checkScopes(at("nope"))[0]?.kind).toBe("invalid");
  });

  test("assertDeclaredScopes maps kinds to OKE1400 / 1401 / 1402", () => {
    expect(codeOf(() => assertDeclaredScopes(at("nope"), catalog))).toBe(1400);
    expect(codeOf(() => assertDeclaredScopes(at("invoces:read"), catalog))).toBe(1401);
    expect(
      codeOf(() =>
        assertDeclaredScopes([{ scope: "console:sql", where: "x", plane: "user" }], catalog),
      ),
    ).toBe(1402);
  });
});

describe("scope grammar — boot check", () => {
  test("a Signal grant naming nothing real fails boot with OKE1401 and where", async () => {
    const manifest = {
      oke: "1.0",
      flows: { "orders.ship": {} },
    } as unknown as Manifest;
    const paid = signal.once("orders.paid", { grants: ["orders:shp"] });
    try {
      await bootApplication({ env: "test", signals: [paid], manifest });
      expect.unreachable("boot should fail");
    } catch (err) {
      expect((err as OkeError).code).toBe(1401);
      expect((err as OkeError).message).toContain('signal "orders.paid" grants');
      expect((err as OkeError).message).toContain("orders:shp");
    }
  });

  test("an operator scope in a Clock grant fails boot with OKE1402", async () => {
    const nightly = clock("scopes-nightly", { every: "1h", grants: ["console:sql"] });
    expect(
      await bootApplication({ env: "test", clocks: [nightly] }).then(
        () => undefined,
        (err: OkeError) => err.code,
      ),
    ).toBe(1402);
  });

  test("a grant that is not a scope fails boot with OKE1400", async () => {
    const bad = signal.once("scopes.bad", { grants: ["admin"] });
    expect(
      await bootApplication({ env: "test", signals: [bad] }).then(
        () => undefined,
        (err: OkeError) => err.code,
      ),
    ).toBe(1400);
  });

  test("a flow gated by an operator scope on the user plane fails boot", async () => {
    const manifest = {
      oke: "1.0",
      flows: { "orders.list": { gates: ["console:sql"] } },
      gates: { "console:sql": { kind: "policy", scopes: ["console:sql"] } },
    } as unknown as Manifest;
    expect(
      await bootApplication({ env: "test", manifest }).then(
        () => undefined,
        (err: OkeError) => err.code,
      ),
    ).toBe(1402);
  });

  test("valid declarations boot", async () => {
    const manifest = { oke: "1.0", flows: { "orders.ship": {} } } as unknown as Manifest;
    const ok = signal.once("scopes.ok", { grants: ["orders:ship"] });
    const app = await bootApplication({ env: "test", signals: [ok], manifest });
    await app.close();
  });
});
