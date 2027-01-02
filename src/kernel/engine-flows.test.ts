/**
 * The engine's own flows declare their effects: a boot without a Manifest (a
 * bundle run outside `oke start`) never stops on a flow the developer did not write.
 */

import { describe, expect, test } from "bun:test";
import { createConsoleApp } from "../console/server/app.ts";
import { oauth } from "../plugins/oauth.ts";
import { twoFactor } from "../plugins/two-factor.ts";
import { oke } from "./app.ts";
import { resetBindings } from "./on.ts";

/** Names of the engine flows that declare nothing. */
function undeclared(app: ReturnType<typeof oke>): readonly string[] {
  return [
    ...new Set(
      app.bindings.filter((b) => b.flow.effects === undefined).map((binding) => binding.flow.name),
    ),
  ];
}

describe("engine flows declare effects", () => {
  test("auth, oauth, two-factor and agent routes", async () => {
    resetBindings();
    const app = oke({
      name: "engine-flows",
      gate: { auth: { secret: "x".repeat(32), emailAndPassword: { enabled: true } } },
    })
      .plug(oauth({ providers: { github: { clientId: "id" } } }))
      .plug(twoFactor({ method: "totp" }));
    await app.boot({ env: "test" });
    try {
      expect(app.bindings.length).toBeGreaterThan(10);
      expect(undeclared(app)).toEqual([]);
    } finally {
      await app.stop();
    }
  });

  test("Console routes", () => {
    resetBindings();
    expect(undeclared(createConsoleApp({ silentClaim: true }).app)).toEqual([]);
  });
});
