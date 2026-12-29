import { describe, expect, test } from "bun:test";
import type { Manifest } from "../../../../../../manifest/types.ts";
import { mergeRlsGateCatalog, rlsGateCatalog, rlsGateVariant } from "./rls-gate-catalog.ts";

const MANIFEST: Manifest = {
  oke: "1.0",
  app: "demo",
  flows: {
    "bookings.create": {
      plane: "user",
      gates: ["member", "booking:create"],
    },
  },
  gates: {
    member: {
      kind: "policy",
      description: "Signed-in member",
      roles: ["role_member"],
    },
    "booking:create": {
      kind: "policy",
      scopes: ["booking:create"],
    },
    "rate:http": {
      kind: "rate",
      strategy: "sliding-window-counter",
      max: 60,
      per: "1m",
    },
  },
};

describe("rlsGateCatalog", () => {
  test("lists public, policy, and scope — skips rate", () => {
    const catalog = rlsGateCatalog(MANIFEST);
    expect(catalog.gates.map((gate) => gate.name)).toEqual(["public", "member", "booking:create"]);
    expect(catalog.gates.map((gate) => gate.variant)).toEqual(["public", "policy", "scope"]);
  });

  test("skips rate gates and still works without a Manifest", () => {
    const catalog = rlsGateCatalog(null);
    expect(catalog.gates.map((gate) => gate.name)).toEqual(["public"]);
    expect(catalog.gates[0]?.variant).toBe("public");
  });
});

describe("rlsGateVariant", () => {
  test("public by kind or name; scope when scopes are set", () => {
    expect(rlsGateVariant({ name: "public", kind: "public", scopes: [] })).toBe("public");
    expect(rlsGateVariant({ name: "member", kind: "policy", scopes: [] })).toBe("policy");
    expect(rlsGateVariant({ name: "issue:write", kind: "policy", scopes: ["issue:write"] })).toBe(
      "scope",
    );
  });
});

describe("mergeRlsGateCatalog", () => {
  test("adds Access roles and extra Module:Action pairs without changing Gate variants", () => {
    const merged = mergeRlsGateCatalog(rlsGateCatalog(MANIFEST), {
      moduleActions: ["vault:read"],
      principals: [
        { kind: "role", name: "admin" },
        { kind: "user", name: "ada" },
      ],
    });
    expect(merged.roles).toEqual(["admin", "role_member"]);
    expect(merged.actions).toContain("vault:read");
    expect(merged.gates).toEqual(rlsGateCatalog(MANIFEST).gates);
  });
});
