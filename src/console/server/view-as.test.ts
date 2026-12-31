import { describe, expect, test } from "bun:test";
import type { Manifest } from "../../manifest/types.ts";
import { resolveViewAs } from "./view-as.ts";

const manifest: Manifest = {
  oke: "1.0",
  app: "t",
  gates: {
    member: { kind: "policy", roles: ["role_member"] },
    "invoices:read": { kind: "policy", scopes: ["invoices:read", "invoices:list"] },
    "rate:http": { kind: "rate", max: 1, per: "1m" },
  },
};
const user = { id: "u1", all: ["role_member"], tenantId: "acme" };

describe("resolveViewAs", () => {
  test("a user brings their own scopes and tenant", () => {
    expect(resolveViewAs({ user, manifest })).toEqual({
      gate: "member",
      userId: "u1",
      scopes: ["role_member"],
      tenantId: "acme",
    });
    expect(resolveViewAs({ user: { ...user, tenantId: null }, manifest })).not.toHaveProperty(
      "tenantId",
    );
  });

  test("a gate brings its scopes and no user", () => {
    expect(resolveViewAs({ asGate: "invoices:read", manifest })).toEqual({
      gate: "invoices:read",
      userId: "",
      scopes: ["invoices:read", "invoices:list"],
    });
    expect(resolveViewAs({ asGate: "member", manifest })?.scopes).toEqual(["member"]);
    expect(resolveViewAs({ asGate: "public" })).toEqual({ gate: "public", userId: "", scopes: [] });
  });

  test("a user no gate fits is still that user, never the operator", () => {
    expect(resolveViewAs({ user: { id: "u2", all: ["other"], tenantId: null }, manifest })).toEqual(
      {
        gate: "",
        userId: "u2",
        scopes: ["other"],
      },
    );
  });

  test("nobody for the operator, and a rate or unknown gate", () => {
    for (const input of [{}, { asGate: "rate:http" }, { asGate: "missing" }]) {
      expect(resolveViewAs({ ...input, manifest })).toBeNull();
    }
  });
});
