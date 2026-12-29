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
const identities = [
  { id: "u1", scopes: ["role_member"], tenantId: "acme" },
  { id: "u2", scopes: ["other"] },
  { id: "u3", scopes: ["role_member"], status: "disabled" },
];

describe("resolveViewAs", () => {
  test("a user brings their own scopes and tenant", () => {
    expect(resolveViewAs({ asUserId: "u1", identities, manifest })).toEqual({
      gate: "member",
      userId: "u1",
      scopes: ["role_member"],
      tenantId: "acme",
    });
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

  test("nobody for the operator, an unknown or disabled user, and a rate gate", () => {
    for (const input of [
      {},
      { asUserId: "ghost" },
      { asUserId: "u2" },
      { asUserId: "u3" },
      { asGate: "rate:http" },
      { asGate: "missing" },
    ]) {
      expect(resolveViewAs({ ...input, identities, manifest })).toBeNull();
    }
  });
});
