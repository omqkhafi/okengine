/**
 * Console Gates projection + evaluate-only simulator (console §9.7).
 */

import { describe, expect, test } from "bun:test";
import { createApiKeyStore } from "../../auth/index.ts";
import { memoryKvDriver } from "../../drivers/memory.ts";
import { createGateRuntime, gate, type GateRuntime } from "../../elements/gate.ts";
import type { Manifest } from "../../manifest/types.ts";
import {
  declsFromManifest,
  isApplicationScope,
  projectGatesPanel,
  simulateGates,
} from "./gates.ts";

const MANIFEST: Manifest = {
  oke: "1.0",
  app: "gates-console-test",
  flows: {
    "bookings.create": {
      plane: "user",
      gates: ["member", "booking:create", "rate:sliding-window-counter:2/1m"],
    },
    "reports.export": {
      plane: "user",
      gates: ["staff"],
    },
    "health.ping": {
      plane: "user",
      gates: [],
    },
    "console.store.query": {
      plane: "operator",
      gates: [],
    },
  },
  gates: {
    member: { kind: "policy" },
    "booking:create": { kind: "policy", scopes: ["booking:create"] },
    staff: { kind: "policy", roles: ["staff"] },
    "rate:sliding-window-counter:2/1m": {
      kind: "rate",
      strategy: "sliding-window-counter",
      max: 2,
      per: "1m",
      keyBy: "user",
    },
    unusedGate: { kind: "policy" },
  },
};

async function liveRuntime(): Promise<{
  runtime: GateRuntime;
  close: () => Promise<void>;
}> {
  const kv = await memoryKvDriver.open({ name: "gates-test-live" });
  const member = gate.policy("member", ({ auth }) => Boolean(auth.verified));
  const canBook = gate.policy("booking:create", ({ auth }) => auth.scopes.has("booking:create"));
  const staff = gate.policy("staff", ({ auth }) => auth.scopes.has("staff"));
  const fair = gate.rate({
    strategy: "sliding-window-counter",
    max: 2,
    per: "1m",
    keyBy: "user",
  });
  // fair.name is rate:sliding-window-counter:2/1m — matches Manifest.
  return {
    runtime: createGateRuntime({
      gates: [member, canBook, staff, fair],
      kv,
      now: () => 5_000,
    }),
    close: async () => {
      await kv.close();
    },
  };
}

/** Roles as `roles()` declares them. */
const ROLES = [
  { name: "member", scopes: ["member", "booking:create"] },
  { name: "viewer", scopes: ["member"] },
];

/** A user lookup over a fixed set of signed-in users. */
function users(rows: Record<string, readonly string[]>) {
  return async (id: string) =>
    rows[id] ? { status: "active" as const, scopes: rows[id] } : undefined;
}

describe("isApplicationScope", () => {
  test("console:* is not application; everything else is", () => {
    expect(isApplicationScope("console:store.sql:write")).toBe(false);
    expect(isApplicationScope("booking:create")).toBe(true);
    expect(isApplicationScope("member")).toBe(true);
  });
});

describe("projectGatesPanel", () => {
  test("flows, unused gates, and principals from the roles and keys the app has", () => {
    const apiKeys = createApiKeyStore();
    apiKeys.keys.set("key_fixture", {
      id: "key_fixture",
      plane: "user",
      hash: "fixture",
      name: "Fixture",
      scopes: ["member"],
      expiresAt: null,
      rateLimit: null,
      ipAllowlist: [],
      creatorId: "u1",
      creatorScopes: ["member"],
      createdAt: 0,
      lastUsedAt: null,
      revokedAt: null,
    });
    const projection = projectGatesPanel({ manifest: MANIFEST, roles: ROLES, apiKeys });

    expect(projection.moduleActions).toContain("bookings:create");
    expect(projection.flows.find((f) => f.flowId === "health.ping")?.unguarded).toBe(true);
    expect(projection.audit.unguardedFlows).toContain("health.ping");
    expect(projection.audit.unattachedGates).toContain("unusedGate");
    expect(projection.principals.map((p) => `${p.kind}:${p.id}`)).toEqual([
      "role:member",
      "role:viewer",
      "key:key_fixture",
    ]);
  });

  test("actions no role grants are orphans; with no roles there are none", () => {
    const apiKeys = createApiKeyStore();
    const some = projectGatesPanel({
      manifest: MANIFEST,
      roles: [{ name: "only-member", scopes: ["member"] }],
      apiKeys,
    });
    expect(some.audit.orphanPermissions).toContain("booking:create");
    expect(some.audit.orphanPermissions).not.toContain("member");
    const none = projectGatesPanel({ manifest: MANIFEST, roles: [], apiKeys });
    expect(none.audit.orphanPermissions).toEqual([]);
  });
});

describe("declsFromManifest", () => {
  test("reconstructs gate.public instead of calling reserved gate.policy", () => {
    const catalogued = declsFromManifest({
      oke: "1.0",
      app: "public-catalog",
      flows: {
        "health.check": { plane: "user", gates: ["public"] },
      },
      gates: {
        public: { kind: "policy" },
      },
    });
    expect(catalogued.find((d) => d.name === "public")).toBe(gate.public);

    const flowOnly = declsFromManifest({
      oke: "1.0",
      app: "public-flow",
      flows: {
        "health.check": { plane: "user", gates: ["public"] },
      },
    });
    expect(flowOnly.find((d) => d.name === "public")).toBe(gate.public);
  });
});

describe("simulateGates — evaluate only", () => {
  test("stops at first denial with Forbidden and never needs a handler", async () => {
    const { runtime, close } = await liveRuntime();
    try {
      const denied = await simulateGates({
        flowId: "bookings.create",
        principal: { kind: "user", id: "user_no_scopes" },
        manifest: MANIFEST,
        gateRuntime: runtime,
        roles: ROLES,
        apiKeys: createApiKeyStore(),
        findUser: users({ user_no_scopes: [] }),
        now: () => 5_000,
      });
      expect(denied.allowed).toBe(false);
      // member passes (verified); first denial is booking:create — chain stops.
      expect(denied.deniedAt).toBe("booking:create");
      expect(denied.evaluations.map((e) => e.name)).toEqual(["member", "booking:create"]);
      expect(denied.denial?.code).toBe("Forbidden");
      expect(denied.denial?.status).toBe(403);
      expect(denied.denial?.data).toMatchObject({ gate: "booking:create" });
    } finally {
      await close();
    }
  });

  test("registration order preserved; ephemeral KV leaves live counters untouched", async () => {
    const { runtime, close } = await liveRuntime();
    const ctx = {
      auth: {
        userId: "user_demo",
        scopes: new Set(["member", "booking:create"]),
        verified: true,
      },
      operator: { id: null as string | null },
      meta: { userId: "user_demo" },
    };
    try {
      await runtime.check(["member", "booking:create", "rate:sliding-window-counter:2/1m"], ctx);
      await runtime.check(["member", "booking:create", "rate:sliding-window-counter:2/1m"], ctx);
      const liveDenied = await runtime.check(["rate:sliding-window-counter:2/1m"], ctx);
      expect(liveDenied[0]?.allowed).toBe(false);

      // Simulate clones decls onto ephemeral KV — does not consume live budget.
      const sim = await simulateGates({
        flowId: "bookings.create",
        principal: { kind: "user", id: "user_demo" },
        manifest: MANIFEST,
        gateRuntime: runtime,
        roles: ROLES,
        apiKeys: createApiKeyStore(),
        findUser: users({ user_demo: ["member", "booking:create"] }),
        now: () => 5_000,
      });
      expect(sim.allowed).toBe(true);
      expect(sim.evaluations.map((e) => e.name)).toEqual([
        "member",
        "booking:create",
        "rate:sliding-window-counter:2/1m",
      ]);
      expect(sim.denial).toBeNull();
    } finally {
      await close();
    }
  });

  test("RateLimited { retryAfterMs } is the typed client error", async () => {
    const { gateDenialFailure } = await import("../../kernel/pipeline.ts");
    const { statusForFailure } = await import("../../compiler/response.ts");
    const failure = gateDenialFailure(
      {
        name: "rate:sliding-window-counter:1/1m",
        allowed: false,
        kind: "rate",
        retryAfterMs: 42_000,
        reason: "rate limited",
      },
      {
        auth: { userId: "u", scopes: new Set(["member"]), verified: true },
        operator: { id: null },
      },
    );
    expect(failure.error.code).toBe("RateLimited");
    expect(failure.error.data).toEqual({ retryAfterMs: 42_000 });
    expect(statusForFailure(failure)).toBe(429);

    // Real strategy on ephemeral KV produces the same denial shape.
    const kv = await memoryKvDriver.open({ name: "gates-rate-shape" });
    const fair = gate.rate({ max: 1, per: "1m", keyBy: "user" });
    const member = gate.policy("member", ({ auth }) => Boolean(auth.verified));
    const rt = createGateRuntime({
      gates: [member, fair],
      kv,
      now: () => 10_000,
    });
    const ctx = {
      auth: {
        userId: "u",
        scopes: new Set(["member"]),
        verified: true,
      },
      operator: { id: null as string | null },
      meta: { userId: "u" },
    };
    await rt.check(["member", fair.name], ctx);
    const second = await rt.check(["member", fair.name], ctx);
    const denied = second.find((e) => !e.allowed);
    expect(denied?.kind).toBe("rate");
    const mapped = gateDenialFailure(denied!, {
      auth: ctx.auth,
      operator: ctx.operator,
    });
    expect(mapped.error.code).toBe("RateLimited");
    expect((mapped.error.data as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(0);
    await kv.close();
  });

  test("role principal resolves the scopes the code gives the role", async () => {
    const { runtime, close } = await liveRuntime();
    try {
      const ok = await simulateGates({
        flowId: "bookings.create",
        principal: { kind: "role", id: "member" },
        manifest: MANIFEST,
        gateRuntime: runtime,
        roles: ROLES,
        apiKeys: createApiKeyStore(),
        findUser: users({}),
        now: () => 5_000,
      });
      expect(ok.allowed).toBe(true);

      const denied = await simulateGates({
        flowId: "reports.export",
        principal: { kind: "role", id: "member" },
        manifest: MANIFEST,
        gateRuntime: runtime,
        roles: ROLES,
        apiKeys: createApiKeyStore(),
        findUser: users({}),
        now: () => 5_000,
      });
      expect(denied.allowed).toBe(false);
      expect(denied.denial?.code).toBe("Forbidden");
    } finally {
      await close();
    }
  });

  test("public flow reconstructs from Manifest without a live runtime", async () => {
    const result = await simulateGates({
      flowId: "health.check",
      principal: { kind: "user", id: "user_demo" },
      manifest: {
        oke: "1.0",
        app: "public-sim",
        flows: {
          "health.check": { plane: "user", gates: ["public"] },
        },
        gates: {
          public: { kind: "policy" },
        },
      },
      gateRuntime: null,
      roles: ROLES,
      apiKeys: createApiKeyStore(),
      findUser: users({ user_demo: [] }),
      now: () => 5_000,
    });
    expect(result.allowed).toBe(true);
    expect(result.evaluations.map((e) => e.name)).toEqual(["public"]);
  });
});
