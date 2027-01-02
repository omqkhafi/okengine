/**
 * The engine's own flows declare their effects: a boot without a Manifest (a
 * bundle run outside `oke start`) never stops on a flow the developer did not write.
 */

import { describe, expect, test } from "bun:test";
import { createConsoleApp } from "../console/server/app.ts";
import type { ChannelDriver, SmsOtpTransport, SmsTransport } from "../drivers/channel-types.ts";
import * as plugins from "../plugins/index.ts";
import { oke } from "./app.ts";
import { resetBindings } from "./on.ts";
import type { PluginDef } from "./plugin.ts";

const issuer = "http://127.0.0.1:6530";

/** Provider-mode `otp()` boots only with an SMS driver that verifies codes. Nothing sends here. */
const transport: SmsTransport & SmsOtpTransport = {
  provider: "stub",
  send: never,
  sendOtp: never,
  verifyOtp: never,
};
const verifyDriver: ChannelDriver = {
  id: "taqnyat",
  smsTransport: transport,
  channel: { provider: "stub", mediums: ["sms", "email"], send: never },
};

function never(): Promise<never> {
  return Promise.reject(new Error("unused"));
}

/** Every plugin `okengine/plugins` exports, by export name. `otp` has two modes. */
const PLUGINS: Record<string, readonly (() => PluginDef)[]> = {
  anonymous: [() => plugins.anonymous()],
  compression: [() => plugins.compression()],
  cors: [() => plugins.cors()],
  csrf: [() => plugins.csrf()],
  headers: [() => plugins.headers()],
  ipAllowlist: [() => plugins.ipAllowlist({ allow: ["127.0.0.1"] })],
  magicLink: [() => plugins.magicLink()],
  maintenanceMode: [() => plugins.maintenanceMode()],
  mcpOauth: [() => plugins.mcpOauth({ issuer, resource: `${issuer}/mcp` })],
  mena: [() => plugins.mena()],
  oauth: [() => plugins.oauth({ providers: { github: { clientId: "id" } } })],
  otp: [
    () => plugins.otp({ mode: "provider" }),
    () => plugins.otp({ mode: "app", channels: ["email"] }),
  ],
  passkey: [() => plugins.passkey()],
  twoFactor: [() => plugins.twoFactor()],
  username: [() => plugins.username()],
};

/** Exported functions and classes that are not plugins. */
const HELPERS = [
  "UsernamePolicyError",
  "assertUsernamePolicy",
  "b64urlDecode",
  "b64urlEncode",
  "buildAuthenticatorData",
  "configSource",
  "createPasskeyStore",
  "createTwoFactorStore",
  "defaultCspDirectives",
  "isConfigSource",
  "mcpOauthConsentFlows",
  "menaChannels",
  "resolvePluginOptions",
  "resolveUsernamePolicy",
  "signWebAuthnAssertion",
  "verifyTotp",
  "verifyWebAuthnCeremony",
];

/** Names of the engine flows that declare nothing. */
function undeclared(app: ReturnType<typeof oke>): readonly string[] {
  return [
    ...new Set(
      app.bindings.filter((b) => b.flow.effects === undefined).map((binding) => binding.flow.name),
    ),
  ];
}

describe("engine flows declare effects", () => {
  test("every exported plugin is listed here", () => {
    const exported = Object.entries(plugins)
      .filter(([name, value]) => typeof value === "function" && !HELPERS.includes(name))
      .map(([name]) => name);
    expect(Object.keys(PLUGINS).sort()).toEqual(exported.sort());
  });

  test.each(Object.entries(PLUGINS).flatMap(([name, all]) => all.map((make) => [name, make])))(
    "auth routes and %s",
    async (name, make) => {
      resetBindings();
      const app = oke({
        name: "engine-flows",
        gate: { auth: { secret: "x".repeat(32), emailAndPassword: { enabled: true } } },
        ...(name === "otp" ? { channel: { drivers: [verifyDriver] } } : {}),
      }).plug((make as () => PluginDef)());
      await app.boot({ env: "test" });
      try {
        expect(app.bindings.length).toBeGreaterThan(5);
        expect(undeclared(app)).toEqual([]);
      } finally {
        await app.stop();
      }
    },
  );

  test("Console routes", () => {
    resetBindings();
    expect(undeclared(createConsoleApp({ silentClaim: true }).app)).toEqual([]);
  });
});
