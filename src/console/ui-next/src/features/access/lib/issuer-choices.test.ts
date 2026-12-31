import { describe, expect, test } from "bun:test";
import type { FlowIdentity } from "@/client.ts";
import { issuerChoices } from "./issuer-choices.ts";

const ann: FlowIdentity = {
  id: "u_ann",
  name: "Ann",
  email: "ann@acme.test",
  status: "active",
  scopes: ["member"],
  tenants: [{ id: "t_acme", name: "Acme", role: "viewer", scopes: ["member", "notes:read"] }],
};

describe("issuerChoices", () => {
  test("an app without tenants has one row per active user", () => {
    const off = { ...ann, id: "u_off", status: "disabled" };
    expect(issuerChoices([ann, off], "off")).toMatchObject([
      { key: "u_ann", tenantId: null, scopes: ["member"] },
    ]);
  });

  test("with tenants, a key names a membership and holds what it gives", () => {
    for (const tenancy of ["optional", "required"] as const) {
      expect(issuerChoices([ann], tenancy)).toMatchObject([
        { userId: "u_ann", tenantId: "t_acme", scopes: ["member", "notes:read"] },
      ]);
    }
    expect(issuerChoices([{ ...ann, tenants: [] }], "optional")).toEqual([]);
  });
});
