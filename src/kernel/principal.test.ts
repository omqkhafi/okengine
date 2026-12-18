/**
 * Principal — one typed identity per piece of work, one builder per surface.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { extractFromSources } from "../compiler/extract.ts";
import { memorySignalDriver } from "../drivers/signal-memory.ts";
import type { SignalMessage, SignalOrigin } from "../drivers/signal-types.ts";
import { clock, resetClocks } from "../elements/clock/declare.ts";
import { createSignalRuntime } from "../elements/signal/runtime.ts";
import { resetSignals, signal } from "../elements/signal/declare.ts";
import { oke } from "./app.ts";
import { OkeError } from "./errors.ts";
import { createFx } from "./fx.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { identityOf, surfaceOf } from "./principal.ts";
import { holds } from "./principal-authorize.ts";
import { dbContextOf } from "./principal-context.ts";

beforeEach(() => {
  resetBindings();
  resetFlowSeq();
  resetSignals();
  resetClocks();
});

const none = { userId: null, operatorId: null, scopes: [] as string[] };

describe("Principal — identity per surface", () => {
  test("http user, service (API key), and anonymous", () => {
    const user = identityOf("http", "r1", "t1", { ...none, userId: "u1", scopes: ["a"] });
    expect(user).toEqual({
      id: "u1",
      kind: "user",
      tenant: "t1",
      scopes: ["a"],
      surface: "http",
      request: "r1",
    });
    const key = identityOf("http", "r2", null, { ...none, userId: "u1", apiKeyId: "k1" });
    expect(key.kind).toBe("service");
    const anon = identityOf("http", "r3", null, none);
    expect([anon.id, anon.kind]).toEqual(["anonymous", "user"]);
  });

  test("console builds an operator; invoke-as keeps the operator as actor", () => {
    const op = identityOf("console", "r1", null, { ...none, operatorId: "op1" });
    expect([op.id, op.kind, op.surface, op.actor]).toEqual([
      "op1",
      "operator",
      "console",
      undefined,
    ]);
    const as = identityOf("console", "r2", "t1", { ...none, operatorId: "op1", userId: "u9" });
    expect([as.id, as.kind, as.actor]).toEqual(["u9", "user", "op1"]);
  });

  test("worker and clock build system:<handler> with exactly the declared grants", () => {
    const origin: SignalOrigin = { principal: "u1", tenant: "t1", request: "req-1" };
    const worker = identityOf(
      "worker",
      "run-7",
      null,
      { ...none, userId: "ignored", scopes: ["ignored"] },
      { handler: "orders.ship", grants: ["orders:ship"], origin },
    );
    expect(worker).toEqual({
      id: "system:orders.ship",
      kind: "system",
      tenant: "t1",
      scopes: ["orders:ship"],
      surface: "worker",
      request: "req-1",
      origin: "u1",
    });
    const tick = identityOf("clock", "run-8", "t2", none, { handler: "nightly", grants: [] });
    expect([tick.id, tick.surface, tick.tenant, tick.request, tick.scopes]).toEqual([
      "system:nightly",
      "clock",
      "t2",
      "run-8",
      [],
    ]);
  });

  test("surfaceOf maps trigger kinds", () => {
    expect(surfaceOf("http", false)).toBe("http");
    expect(surfaceOf("mcp", false)).toBe("mcp");
    expect(surfaceOf("signal", false)).toBe("worker");
    expect(surfaceOf("cdc", false)).toBe("worker");
    expect(surfaceOf("clock", false)).toBe("clock");
    expect(surfaceOf("every", false)).toBe("clock");
    expect(surfaceOf("http", true)).toBe("console");
  });
});

describe("Principal — authorization and context parts", () => {
  test("holds checks every scope", () => {
    const p = identityOf("http", "r", null, { ...none, userId: "u", scopes: ["a", "b"] });
    expect(holds(p, ["a", "b"])).toBe(true);
    expect(holds(p, ["a", "c"])).toBe(false);
  });

  test("context keeps today's database stamp", () => {
    const p = identityOf("http", "r", "t1", { ...none, userId: "u1", scopes: ["a"] });
    expect(dbContextOf(p, ["member"], true)).toEqual({
      gate: "member",
      userId: "u1",
      scopes: ["a"],
      tenantId: "t1",
    });
    expect(dbContextOf(p, ["member"], false)).toEqual({
      gate: "member",
      userId: "u1",
      scopes: ["a"],
    });
    const anon = identityOf("http", "r", null, none);
    expect(dbContextOf(anon, ["public"], true)).toEqual({
      gate: "public",
      userId: "",
      scopes: [],
      tenantId: "",
    });
    // A worker has no gates and is not stamped, as before.
    const job = identityOf("worker", "r", "t1", none, { handler: "h", grants: [] });
    expect(dbContextOf(job, [], true)).toBeNull();
  });
});

describe("Principal — Fx.identity", () => {
  test("is live: a tenant switch shows at once", () => {
    const tenant = { id: "t1" as string | null };
    const fx = createFx({
      flow: "f",
      runId: "run-1",
      tenant,
      auth: { userId: "u1", scopes: new Set() },
    });
    expect(fx.identity.tenant).toBe("t1");
    expect(fx.identity.request).toBe("run-1");
    tenant.id = "t2";
    expect(fx.identity.tenant).toBe("t2");
  });

  test("fx.emit stamps the origin on the message options", async () => {
    const seen: unknown[] = [];
    const fx = createFx({
      flow: "f",
      runId: "run-1",
      effects: { emits: ["sig"] },
      tenant: { id: "t1" },
      auth: { userId: "u1", scopes: new Set() },
      signalRuntime: {
        emit: async (_n: string, _p: unknown, o: unknown) => void seen.push(o),
      } as never,
    });
    await fx.emit("sig", {});
    expect(seen[0]).toMatchObject({ origin: { principal: "u1", tenant: "t1", request: "run-1" } });
  });
});

describe("Workers and Clock refuse tenant tables without a tenant (OKE1840)", () => {
  const tenantStore = {
    facet: "sql",
    ref: "sql:db",
    name: "db",
    schema: { notes: { tenantScoped: undefined } },
  } as never;
  const build = (surface: "worker" | "clock" | "http", tenant: string | null, scoped = true) =>
    createFx({
      flow: "job",
      surface,
      tenantEnabled: true,
      flowTenantScoped: scoped,
      tenant: { id: tenant },
      storeRuntime: {} as never,
      job: surface === "http" ? undefined : { handler: "job", grants: [] },
    });

  for (const surface of ["worker", "clock"] as const) {
    test(`${surface} with no tenant is refused before any statement`, () => {
      try {
        build(surface, null).store(tenantStore);
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(OkeError);
        expect((err as OkeError).code).toBe(1840);
        expect((err as OkeError).causeText).toContain(surface);
      }
    });
  }

  test("a tenant, a tenant-less opt-out, or unscoped tables are not refused by this check", () => {
    const pass = (fx: ReturnType<typeof build>, decl = tenantStore) => {
      try {
        fx.store(decl);
      } catch (err) {
        expect((err as OkeError).code).not.toBe(1840);
      }
    };
    pass(build("worker", "t1"));
    pass(build("worker", null, false));
    pass(build("http", null));
    pass(build("worker", null), {
      facet: "sql",
      ref: "sql:db",
      name: "db",
      schema: { plans: { tenantScoped: false } },
    } as never);
  });
});

describe("A retried job keeps origin, tenant and request id", () => {
  test("every attempt sees the same origin on the message", async () => {
    const decl = signal.once("orders.placed", { retries: 3 });
    const runtime = createSignalRuntime({ driver: memorySignalDriver });
    runtime.register(decl);
    const bus = await runtime.start();
    const origin: SignalOrigin = { principal: "u1", tenant: "t1", request: "req-1" };
    const seen: SignalMessage[] = [];
    await bus.subscribe("orders.placed", "w", async (msg) => {
      seen.push(msg);
      if (seen.length < 2) throw new Error("boom");
    });
    await runtime.emit("orders.placed", { id: 1 }, { origin });
    for (let i = 0; i < 20 && seen.length < 2; i++) await bus.drain();
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.map((m) => m.origin)).toEqual(seen.map(() => origin));
    expect(seen[1]!.attempts).toBeGreaterThan(seen[0]!.attempts);
  });

  test("a job runs as system:<handler> with the origin tenant, request and live grants", async () => {
    const placed = signal.once("orders.placed", { grants: ["orders:ship"] });
    const seen: unknown[] = [];
    on(
      placed,
      flow("orders.ship", {
        do: (_i: unknown, fx) => {
          seen.push(fx.identity);
        },
      }),
    );
    const app = oke({ name: "p", env: "test", signals: [placed] });
    await app.boot({ env: "test", startScheduler: false, signals: [placed] });
    const origin: SignalOrigin = { principal: "u1", tenant: "t1", request: "req-1" };
    await app.dispatchSignal("orders.placed", {}, { origin });
    expect(seen[0]).toEqual({
      id: "system:orders.ship",
      kind: "system",
      tenant: "t1",
      scopes: ["orders:ship"],
      surface: "worker",
      request: "req-1",
      origin: "u1",
    });
  });

  test("a clock job runs as system:<handler> with its declared grants", async () => {
    const nightly = clock("nightly", { every: "1h", grants: ["reports:build"] });
    const seen: unknown[] = [];
    on(
      nightly,
      flow("reports.build", {
        do: (_i: unknown, fx) => {
          seen.push(fx.identity);
        },
      }),
    );
    const app = oke({ name: "c", env: "test", clocks: [nightly] });
    await app.boot({ env: "test", startScheduler: false, clocks: [nightly] });
    await app.dispatchEvery("nightly");
    expect(seen[0]).toMatchObject({
      id: "system:reports.build",
      kind: "system",
      surface: "clock",
      scopes: ["reports:build"],
    });
  });
});

describe("Manifest lists declared grants", () => {
  test("Signal, Clock, and the flows that handle them", async () => {
    const manifest = await extractFromSources({
      "src/jobs.ts": `
        import { on, flow, signal, clock } from "okengine";
        const placed = signal.once("orders.placed", { grants: ["orders:ship", "mail:send"] });
        on(placed, flow("orders.ship", { do: () => {} }));
        const nightly = clock("nightly", { every: "1h", grants: ["reports:build"] });
        on(nightly, flow("reports.build", { do: () => {} }));
      `,
    });
    expect(manifest.signals?.["orders.placed"]?.grants).toEqual(["orders:ship", "mail:send"]);
    expect(manifest.clocks?.["nightly"]?.grants).toEqual(["reports:build"]);
    expect(manifest.flows?.["orders.ship"]?.grants).toEqual(["orders:ship", "mail:send"]);
    expect(manifest.flows?.["reports.build"]?.grants).toEqual(["reports:build"]);
  });
});
