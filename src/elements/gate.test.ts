/**
 * Gate element acceptance:
 * - five rate strategies pass a concurrency test
 * - Module:Action pairs derived from the Manifest
 * - policy evaluation order
 */

import { describe, expect, test } from "bun:test";
import { memoryKvDriver } from "../drivers/memory.ts";
import { createRedisFakeClient, redisDriver } from "../drivers/redis.ts";
import { startupRedisUrl } from "../test/reset-element-registries.ts";
import type { Manifest } from "../manifest/types.ts";
import {
  ALL_RATE_STRATEGIES,
  assertHttpGatePosture,
  createGateRuntime,
  deriveModuleActions,
  flattenGateMembers,
  formatGatesList,
  gate,
  GateBootError,
  resolveGateConfig,
  takeRate,
} from "./gate.ts";

describe("gate declaration", () => {
  test("policy and rate shapes", () => {
    const member = gate.policy("member", ({ auth }) => !!auth.verified);
    expect(member.kind).toBe("policy");
    expect(member.name).toBe("member");

    const fair = gate.rate({
      strategy: "sliding-window-counter",
      max: 60,
      per: "1m",
      keyBy: "ip",
    });
    expect(fair.kind).toBe("rate");
    expect(fair.name).toBe("rate:sliding-window-counter:60/1m");
    expect(fair.strategy).toBe("sliding-window-counter");
  });

  test("scope is sugar over policy with auth.scopes.has(name)", async () => {
    const canBook = gate.scope("booking:create");
    expect(canBook.kind).toBe("policy");
    expect(canBook.name).toBe("booking:create");
    expect(canBook.scopes).toEqual(["booking:create"]);
    expect(
      await canBook.check({
        auth: { userId: "u1", scopes: new Set(["booking:create"]), verified: true },
        operator: { id: null },
      }),
    ).toBe(true);
    expect(
      await canBook.check({
        auth: { userId: "u1", scopes: new Set(), verified: true },
        operator: { id: null },
      }),
    ).toBe(false);
  });

  test("public sentinel always allows and reserves the name", async () => {
    expect(gate.public.name).toBe("public");
    expect(
      await gate.public.check({
        auth: { userId: null, scopes: new Set() },
        operator: { id: null },
      }),
    ).toBe(true);
    expect(() => gate.policy("public", () => true)).toThrow(/reserved/);
    expect(() => gate.scope("public")).toThrow(/reserved/);
  });

  test("defaults strategy to sliding-window-counter", () => {
    const r = gate.rate({ max: 10, per: "1s" });
    expect(r.strategy).toBe("sliding-window-counter");
  });

  test("all flattens nested handles and rejects empty", () => {
    const member = gate.policy("member", ({ auth }) => !!auth.verified);
    const canBook = gate.scope("booking:create");
    const fair = gate.rate({ max: 60, per: "1m" });
    const write = gate.all(member, canBook, fair);
    expect(write.kind).toBe("all");
    expect(write.members).toEqual([member, canBook, fair]);

    const nested = gate.all(write, gate.scope("extra"));
    expect(flattenGateMembers(nested.members).map((g) => g.name)).toEqual([
      "member",
      "booking:create",
      "rate:sliding-window-counter:60/1m",
      "extra",
    ]);
    expect(() => gate.all()).toThrow(/at least one member/);
  });
});

describe("Module:Action derivation", () => {
  test("pairs come from Manifest flows — never hand-written", () => {
    const manifest: Manifest = {
      oke: "1.0",
      app: "skyport",
      flows: {
        "bookings.create": {
          plane: "user",
          gates: ["booking:create"],
          effects: { writes: ["sql:bookings"] },
        },
        "console.store.query": {
          plane: "operator",
        },
      },
      gates: {
        member: { kind: "policy" },
      },
    };
    const pairs = deriveModuleActions(manifest);
    expect(pairs).toContain("bookings:create");
    expect(pairs).toContain("booking:create");
    expect(pairs).toContain("console:store.query");
    expect(pairs).toContain("store.sql:write");
    expect(pairs).toContain("pii:reveal");
    expect(pairs).toContain("console:flows:invoke-as");
    expect(formatGatesList(pairs)).toContain("bookings:create");
  });
});

const redisUrl = startupRedisUrl();

describe("five rate strategies — concurrency", () => {
  for (const strategy of ALL_RATE_STRATEGIES) {
    test(`${strategy} never exceeds max under concurrent takes`, async () => {
      const kv = await memoryKvDriver.open({ name: `rate-${strategy}` });
      const max = 20;
      const windowMs = 60_000;
      const subject = "user-1";
      const nowMs = 1_000_000;

      const results = await Promise.all(
        Array.from({ length: 100 }, () =>
          takeRate(kv, { strategy, max, windowMs, subject, nowMs }),
        ),
      );

      const allowed = results.filter((r) => r.allowed).length;
      expect(allowed).toBe(max);
      expect(results.filter((r) => !r.allowed).length).toBe(100 - max);
      await kv.close();
    });
  }

  for (const strategy of ALL_RATE_STRATEGIES) {
    test.skipIf(!redisUrl)(`${strategy} never exceeds max on a real Redis`, async () => {
      const kv = await redisDriver.open({ name: `rate-${strategy}`, url: redisUrl });
      const max = 20;
      // The server outlives the run, so the subject must not repeat.
      const subject = crypto.randomUUID();

      const results = await Promise.all(
        Array.from({ length: 100 }, () =>
          takeRate(kv, { strategy, max, windowMs: 60_000, subject, nowMs: 1_000_000 }),
        ),
      );

      expect(results.filter((r) => r.allowed).length).toBe(max);
      await kv.close();
    });
  }

  test("redis fake EVAL matches memory for sliding-window-counter", async () => {
    const client = createRedisFakeClient(() => 1_000_000);
    const kv = await redisDriver.open({
      name: "rate-redis",
      client,
      nowMs: () => 1_000_000,
    });
    const max = 5;
    let allowed = 0;
    for (let i = 0; i < 10; i++) {
      const r = await takeRate(kv, {
        strategy: "sliding-window-counter",
        max,
        windowMs: 60_000,
        subject: "ip",
        nowMs: 1_000_000,
      });
      if (r.allowed) allowed++;
    }
    expect(allowed).toBe(max);
    await kv.close();
  });
});

describe("retryAfterMs of a denied take", () => {
  const windowMs = 60_000;
  /** A window boundary, so an offset is the position inside the window. */
  const start = 1_000 * windowMs;
  const drivers = [
    { name: "memory", open: (name: string) => memoryKvDriver.open({ name }) },
    {
      name: "redis fake",
      open: (name: string) => redisDriver.open({ name, client: createRedisFakeClient() }),
    },
    ...(redisUrl
      ? [{ name: "redis", open: (name: string) => redisDriver.open({ name, url: redisUrl }) }]
      : []),
  ];

  for (const driver of drivers) {
    // The first hit lands at the offset, so a TTL set then would read a full window.
    for (const [at, offset] of [
      ["start", 0],
      ["middle", 30_000],
      ["end", 59_999],
    ] as const) {
      test(`fixed-window counts to the end of the window, first hit at the ${at} (${driver.name})`, async () => {
        const kv = await driver.open("retry-fixed");
        const options = {
          strategy: "fixed-window" as const,
          max: 1,
          windowMs,
          subject: crypto.randomUUID(),
          nowMs: start + offset,
        };
        expect((await takeRate(kv, options)).allowed).toBe(true);
        expect(await takeRate(kv, options)).toEqual({
          allowed: false,
          remaining: 0,
          retryAfterMs: windowMs - offset,
        });
        await kv.close();
      });
    }

    test(`sliding-log counts to when the oldest hit leaves the window (${driver.name})`, async () => {
      const kv = await driver.open("retry-log");
      const subject = crypto.randomUUID();
      const take = (offset: number) =>
        takeRate(kv, {
          strategy: "sliding-log",
          max: 2,
          windowMs,
          subject,
          nowMs: start + offset,
        });
      await take(10_000);
      await take(25_000);
      expect((await take(40_000)).retryAfterMs).toBe(30_000);
      // At that time the oldest hit is gone and the take passes.
      expect((await take(70_000)).allowed).toBe(true);
      await kv.close();
    });
  }
});

describe("gate boot posture", () => {
  const unguarded = [
    {
      trigger: { kind: "http" as const, method: "GET", path: "/health", gates: [] as const },
      flow: { name: "health.ping" },
    },
  ];

  test("GateBootError lists every unguarded HTTP trigger", () => {
    expect(() =>
      assertHttpGatePosture([
        ...unguarded,
        {
          trigger: { kind: "http", method: "POST", path: "/x", gates: [gate.public] },
          flow: { name: "x.public" },
        },
      ]),
    ).toThrow(GateBootError);
  });

  test("unguardedHttp allow skips audit only when env is test", () => {
    expect(() =>
      assertHttpGatePosture(unguarded, { unguardedHttp: "allow", env: "test" }),
    ).not.toThrow();
  });

  test("unguardedHttp allow has no effect outside env === test", () => {
    for (const env of ["dev", "prod"] as const) {
      expect(() => assertHttpGatePosture(unguarded, { unguardedHttp: "allow", env })).toThrow(
        GateBootError,
      );
    }
  });
});

describe("gate runtime", () => {
  test("public sentinel is always registered", async () => {
    const rt = createGateRuntime();
    const ok = await rt.allow(["public"], {
      auth: { userId: null, scopes: new Set() },
      operator: { id: null },
    });
    expect(ok).toBe(true);
  });

  test("policy then rate — evaluation order", async () => {
    const kv = await memoryKvDriver.open({ name: "gate-rt" });
    const member = gate.policy("member", ({ auth }) => !!auth.verified);
    const fair = gate.rate({ max: 2, per: "1m", keyBy: "user" });
    const rt = createGateRuntime({
      gates: [member, fair],
      kv,
      now: () => 5_000,
    });

    const denied = await rt.check(["member", fair.name], {
      auth: { userId: "u1", scopes: new Set(), verified: false },
      operator: { id: null },
    });
    expect(denied[0]?.allowed).toBe(false);
    expect(denied).toHaveLength(1);

    const ok = await rt.allow(["member", fair.name], {
      auth: { userId: "u1", scopes: new Set(), verified: true },
      operator: { id: null },
    });
    expect(ok).toBe(true);
    await kv.close();
  });

  test("policies: [all] expands members into the runtime", async () => {
    const member = gate.policy("member", ({ auth }) => !!auth.verified);
    const canBook = gate.scope("booking:create");
    const write = gate.all(member, canBook);
    const resolved = resolveGateConfig({ gate: { policies: [write] } });
    expect(resolved.policies.map((g) => g.name)).toEqual(["member", "booking:create"]);

    const rt = createGateRuntime({ gates: [write] });
    expect(rt.gates.has("member")).toBe(true);
    expect(rt.gates.has("booking:create")).toBe(true);
  });
});
