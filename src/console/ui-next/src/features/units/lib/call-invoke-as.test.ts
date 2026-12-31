import { describe, expect, test } from "bun:test";
import { callInvokeAsReady, callInvokeAsToolbarLabel } from "../call/call-identity-menu.tsx";

describe("callInvokeAsReady", () => {
  test("Operator and Public are always ready", () => {
    expect(callInvokeAsReady({ asGate: null, asUserId: null })).toBe(true);
    expect(callInvokeAsReady({ asGate: "public", asUserId: null })).toBe(true);
  });

  test("As needs a user or a policy", () => {
    expect(callInvokeAsReady({ asGate: "member", asUserId: null })).toBe(true);
    expect(callInvokeAsReady({ asGate: "member", asUserId: "user_demo" })).toBe(true);
  });
});

describe("callInvokeAsToolbarLabel", () => {
  test("labels Operator, Public, user, and policy", () => {
    expect(callInvokeAsToolbarLabel({ asGate: null, asUserId: null })).toBe("Operator");
    expect(callInvokeAsToolbarLabel({ asGate: "public", asUserId: null })).toBe("Public");
    expect(
      callInvokeAsToolbarLabel({
        asGate: "member",
        asUserId: "user_demo",
        asUserLabel: "Demo User",
      }),
    ).toBe("Demo User");
    expect(callInvokeAsToolbarLabel({ asGate: "member", asUserId: null })).toBe("As · member");
  });
});
