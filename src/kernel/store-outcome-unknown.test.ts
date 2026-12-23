/**
 * An outcome that is unknown (OKM1401/1402/1403) is never retried by the engine, on any
 * path that runs a flow, and never cached under an `Idempotency-Key`.
 *
 * The flow throws the OKModel error the way a lost COMMIT reply surfaces it; the
 * real-database version of the same story is `store-lost-commit.postgres.test.ts`.
 * Paths: HTTP with and without a key, the signal consumer, the clock, a durable flow
 * over HTTP, and a durable flow that resumes after a sleep.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { OkmError } from "okmodel";
import { z } from "zod";
import { clock, resetClocks } from "../elements/clock/declare.ts";
import { resetSignals, signal } from "../elements/signal/declare.ts";
import { oke } from "./app.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { createMemoryJournalStore } from "./journal.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

const KEY = "idem-key-0123456789";

const unknown = (code: "OKM1401" | "OKM1402" | "OKM1403" = "OKM1401") =>
  new OkmError(code, "The result never arrived.", { kind: "outcome_unknown" });
const unavailable = () => new OkmError("OKM1102", "connection lost", { kind: "unavailable" });

/** What OKModel raises for an RLS `WITH CHECK` refusal (SQLSTATE 42501). */
const refused = () =>
  new OkmError("forbidden", 'new row violates row-level security policy for table "notes"', {
    kind: "forbidden",
    fieldReason: "policy",
    sqlstate: "42501",
  });

afterEach(() => {
  resetBindings();
  resetFlowSeq();
  resetSignals();
  resetClocks();
});

const journalElements = () => ({
  journal: {
    store: createMemoryJournalStore(),
    instanceId: "outcome-unknown",
    leaseMs: 30_000,
    driverId: "memory",
  },
});

const post = (path: string, key?: string) =>
  new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key === undefined ? {} : { "idempotency-key": key }),
    },
    body: JSON.stringify({ n: 1 }),
  });

describe("HTTP", () => {
  const boot = async (calls: { n: number }, fail: () => unknown) => {
    on(
      http.post("/charge", { in: z.object({ n: z.number() }) }),
      // `usesRaw`: the flow wrote through a raw client, so a failure is a mutation attempt.
      Object.assign(
        flow("pay.charge", {
          effects: { writes: ["sql:payments"] },
          retry: { retries: 2, delay: 1 },
          do: async () => {
            calls.n += 1;
            throw fail();
          },
        }),
        { usesRaw: true },
      ),
    );
    const app = oke({
      name: "outcome-http",
      gate: { unguardedHttp: "allow" },
      startScheduler: false,
      elements: journalElements(),
    });
    await app.boot({ env: "test", unguardedHttp: "allow" });
    return app;
  };

  for (const code of ["OKM1401", "OKM1402", "OKM1403"] as const) {
    test(`${code} with a key: 503 that says retry with the same key, one call, nothing cached, the key runs again`, async () => {
      const calls = { n: 0 };
      const app = await boot(calls, () => unknown(code));
      const first = await app.fetch(post("/charge", KEY));
      expect(first.status).toBe(503);
      const body = (await first.json()) as {
        error: {
          code: string;
          message: string;
          data: { oke: number; okm: string };
        };
      };
      expect(body.error.code).toBe("OutcomeUnknown");
      expect(body.error.data).toEqual({ oke: 1112, okm: code });
      expect(body.error.message).toContain("Retry with the same Idempotency-Key");
      expect(calls.n).toBe(1); // flow.retry did not run it again
      const second = await app.fetch(post("/charge", KEY));
      expect(second.status).toBe(503);
      expect(second.headers.get("idempotent-replayed")).toBeNull();
      expect(calls.n).toBe(2); // the claim was released: the key ran the flow again
    });

    test(`${code} without a key: 503 that says a retry may run the write twice, one call`, async () => {
      const calls = { n: 0 };
      const app = await boot(calls, () => unknown(code));
      const res = await app.fetch(post("/charge"));
      expect(res.status).toBe(503);
      const body = (await res.json()) as {
        error: {
          code: string;
          message: string;
          data: { oke: number; okm: string };
        };
      };
      expect(body.error.code).toBe("OutcomeUnknownUnkeyed");
      expect(body.error.data).toEqual({ oke: 1113, okm: code });
      expect(body.error.message).toContain("twice");
      expect(calls.n).toBe(1);
    });
  }

  test("unavailable with a key: 503 ServiceUnavailable, the claim is released, flow.retry still retries", async () => {
    const calls = { n: 0 };
    const app = await boot(calls, unavailable);
    const first = await app.fetch(post("/charge", KEY));
    expect(first.status).toBe(503);
    expect(((await first.json()) as { error: { code: string } }).error.code).toBe(
      "ServiceUnavailable",
    );
    expect(calls.n).toBe(3); // 1 + 2 retries: an unavailable connection is worth another try
    const second = await app.fetch(post("/charge", KEY));
    expect(second.headers.get("idempotent-replayed")).toBeNull();
    expect(calls.n).toBe(6);
  });

  test("an RLS refusal (OKModel forbidden): 403 Forbidden with OKE1116, no SQL detail, one call, the claim is released", async () => {
    const calls = { n: 0 };
    const app = await boot(calls, refused);
    const first = await app.fetch(post("/charge", KEY));
    expect(first.status).toBe(403);
    const text = await first.text();
    const body = JSON.parse(text) as {
      error: { code: string; data: { oke: number } };
    };
    expect(body.error.code).toBe("Forbidden");
    expect(body.error.data).toEqual({ oke: 1116 });
    expect(text).not.toMatch(/row-level|notes|42501|policy/i);
    expect(calls.n).toBe(1); // flow.retry does not run a refusal again
    const second = await app.fetch(post("/charge", KEY));
    expect(second.status).toBe(403);
    expect(second.headers.get("idempotent-replayed")).toBeNull(); // never stored
    expect(calls.n).toBe(2);
  });

  test("a refusal that OKModel wraps as a cause is still 403", async () => {
    const calls = { n: 0 };
    const app = await boot(calls, () => new Error("write failed", { cause: refused() }));
    const res = await app.fetch(post("/charge"));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("Forbidden");
  });

  test("a plain failure under a key is still stored and replayed", async () => {
    const calls = { n: 0 };
    const app = await boot(calls, () => new Error("boom"));
    const first = await app.fetch(post("/charge", KEY));
    expect(first.status).toBe(500);
    const second = await app.fetch(post("/charge", KEY));
    expect(second.status).toBe(500);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
  });
});

describe("signal consumer", () => {
  const run = async (fail: () => unknown) => {
    let n = 0;
    const s = signal.once("outcome.s", { retries: 2, deadLetter: true });
    on(
      s,
      flow("outcome.consumer", {
        retry: { retries: 2, delay: 1 },
        do: async () => {
          n += 1;
          throw fail();
        },
      }),
    );
    const app = oke({
      name: "outcome-signal",
      signals: [s],
      startScheduler: false,
    });
    await app.boot({ env: "test" });
    const bus = app.bootResult!.signal!.bus!;
    await app.bootResult!.signal!.emit("outcome.s", { a: 1 });
    for (let i = 0; i < 4; i++) await bus.drain();
    return {
      calls: () => n,
      dead: (await bus.deadLetters("outcome.s")).length,
    };
  };

  test("an unknown outcome is not retried", async () => {
    const result = await run(() => unknown());
    expect(result.calls()).toBe(1);
    expect(result.dead).toBe(0); // the message is settled, not redelivered
  });

  test("an unavailable connection is retried by flow.retry", async () => {
    const result = await run(unavailable);
    expect(result.calls()).toBe(3);
  });
});

describe("clock", () => {
  const run = async (fail: () => unknown) => {
    let n = 0;
    on(
      clock("outcome-hourly", { every: "1h" }),
      flow("outcome.tick", {
        retry: { retries: 2, delay: 1 },
        do: async () => {
          n += 1;
          throw fail();
        },
      }),
    );
    const app = oke({ name: "outcome-clock", startScheduler: false });
    await app.boot({ env: "test" });
    const results = await app.dispatchEvery("outcome-hourly");
    return { calls: n, error: results[0]?.error };
  };

  test("an unknown outcome is not retried; the run records that it is unknown", async () => {
    const result = await run(() => unknown("OKM1402"));
    expect(result.calls).toBe(1);
    expect(result.error).toBeDefined();
  });

  test("an unavailable connection is retried by flow.retry", async () => {
    expect((await run(unavailable)).calls).toBe(3);
  });
});

describe("durable flows", () => {
  const boot = async (steps: { w: number; body: number }, fail: () => unknown, sleep: boolean) => {
    on(
      http.post("/durable", { in: z.object({ n: z.number() }) }),
      flow("outcome.durable", {
        durable: true,
        retry: { retries: 2, delay: 1 },
        do: async (_input: { n: number }, fx) => {
          steps.body += 1;
          await fx.step("a", async () => 1);
          if (sleep) await fx.clock.sleep("nap", "1h");
          await fx.step("w", async () => {
            steps.w += 1;
            throw fail();
          });
        },
      }),
    );
    const app = oke({
      name: "outcome-durable",
      gate: { unguardedHttp: "allow" },
      startScheduler: false,
      elements: journalElements(),
    });
    await app.boot({ env: "test", unguardedHttp: "allow" });
    return app;
  };

  test("over HTTP: an unknown outcome in a step runs once and answers 503 OutcomeUnknownUnkeyed", async () => {
    const steps = { w: 0, body: 0 };
    const app = await boot(steps, () => unknown(), false);
    const res = await app.fetch(post("/durable"));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "OutcomeUnknownUnkeyed",
    );
    expect(steps.w).toBe(1);
  });

  test("over HTTP: an unavailable connection in a step is retried", async () => {
    const steps = { w: 0, body: 0 };
    const app = await boot(steps, unavailable, false);
    const res = await app.fetch(post("/durable"));
    expect(res.status).toBe(503);
    expect(steps.w).toBe(3);
  });

  test("resume after a sleep: an unknown outcome in a step is not retried, the run ends failed", async () => {
    const steps = { w: 0, body: 0 };
    const app = await boot(steps, () => unknown(), true);
    const started = await app.fetch(post("/durable"));
    expect(started.status).toBe(204); // parked on the sleep
    expect(steps.w).toBe(0);
    await app.resumeDurable(Date.now() + 2 * 3_600_000);
    expect(steps.w).toBe(1);
    await app.resumeDurable(Date.now() + 4 * 3_600_000);
    expect(steps.w).toBe(1); // nothing resumed it again
    expect(await app.bootResult!.journal!.store.listOrphans?.(Date.now() + 1e9)).toHaveLength(0);
  });
});

describe("the claim under an Idempotency-Key", () => {
  const boot = async (
    calls: { n: number },
    patch: (
      idempotency: NonNullable<ReturnType<typeof createMemoryJournalStore>["idempotency"]>,
    ) => void,
    timing: { leaseMs: number; workMs: number } = {
      leaseMs: 30_000,
      workMs: 0,
    },
  ) => {
    const store = createMemoryJournalStore();
    patch(store.idempotency!);
    on(
      http.post("/charge", { in: z.object({ n: z.number() }) }),
      Object.assign(
        flow("pay.charge", {
          effects: { writes: ["sql:payments"] },
          do: async () => {
            calls.n += 1;
            if (timing.workMs > 0) await Bun.sleep(timing.workMs);
            return { ok: true };
          },
        }),
        { usesRaw: true },
      ),
    );
    const app = oke({
      name: "outcome-claim",
      gate: { unguardedHttp: "allow" },
      startScheduler: false,
      elements: {
        journal: {
          store,
          instanceId: "outcome-claim",
          leaseMs: timing.leaseMs,
          driverId: "memory",
        },
      },
    });
    await app.boot({ env: "test", unguardedHttp: "allow" });
    return app;
  };

  test("a claim whose outcome is unknown answers 503 ServiceUnavailable, and the flow does not run", async () => {
    const calls = { n: 0 };
    const app = await boot(calls, (idempotency) => {
      idempotency.claim = async () => {
        throw unknown("OKM1402");
      };
    });
    const res = await app.fetch(post("/charge", KEY));
    expect(res.status).toBe(503);
    // Not "the result of the request is unknown": the request's work never started.
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "ServiceUnavailable",
    );
    expect(calls.n).toBe(0);
  });

  test("a finished flow keeps its own answer when storing it ends with an unknown outcome", async () => {
    const calls = { n: 0 };
    const app = await boot(calls, (idempotency) => {
      idempotency.complete = async () => {
        throw unknown("OKM1402");
      };
    });
    const res = await app.fetch(post("/charge", KEY));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { ok: true }, error: null });
    expect(calls.n).toBe(1);
  });

  test("a renewal that fails does not become an unhandled rejection, and the flow still answers", async () => {
    const calls = { n: 0 };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    let renewals = 0;
    try {
      const app = await boot(
        calls,
        (idempotency) => {
          idempotency.renew = async () => {
            renewals += 1;
            throw unknown("OKM1402");
          };
        },
        { leaseMs: 30, workMs: 120 }, // a renewal every 10 ms while the flow works
      );
      const res = await app.fetch(post("/charge", KEY));
      expect(res.status).toBe(200);
      await Bun.sleep(10);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(renewals).toBeGreaterThan(0);
    expect(unhandled).toEqual([]);
  });
});
