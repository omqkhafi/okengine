/**
 * Boot with the engine tables in an OKModel `store.sql`.
 *
 * - One store that carries them: the engine-state stores, the journal, the
 *   clock, and the signal queue use its client.
 * - No such store: boot is unchanged and the OKModel path stays unopened.
 * - Two such stores: the start fails, naming both.
 *
 * The positive case needs a real PostgreSQL (`OKE_TEST_POSTGRES_URL`): boot
 * opens its own client from `DATABASE_URL`, and the fleet registry only runs
 * against a shared database. The tables come from the `okmodel/testing` harness.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { clock } from "../elements/clock/declare.ts";
import { gate } from "../elements/gate.ts";
import { signal } from "../elements/signal/declare.ts";
import { store, field, id } from "../elements/store.ts";
import { resetStores } from "../elements/store/declare.ts";
import { EngineStateSelectionError } from "../elements/store/engine-model.ts";
import { createRunsRuntime } from "../runs/index.ts";
import {
  appLoginFor,
  OKE_TEST_POSTGRES_URL,
  okeModelVariants,
  okeTestSchema,
} from "../tables/test-helpers.ts";
import { oke } from "./app.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

const savedUrl = process.env.DATABASE_URL;

beforeEach(() => {
  resetBindings();
  resetFlowSeq();
  resetStores();
});

afterEach(() => {
  resetBindings();
  resetFlowSeq();
  resetStores();
  if (savedUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedUrl;
});

describe("boot — engine tables in an OKModel store", () => {
  test("two stores that carry the engine tables stop the start, naming both", async () => {
    const first = store.sql("primary", { schema: okeTestSchema() });
    const second = store.sql("archive", { schema: okeTestSchema() });
    const app = oke({
      name: "engine-two",
      stores: [first, second],
      gate: { policies: [gate.public] },
      env: "test",
      startScheduler: false,
    });
    const failure = await app
      .boot({
        env: "test",
        startScheduler: false,
        config: { drivers: { store: { sql: "pglite" } } },
      } as never)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(EngineStateSelectionError);
    expect((failure as EngineStateSelectionError).stores).toEqual(["primary", "archive"]);
    expect(app.bootResult?.store?.model("primary")).toBeUndefined();
    await app.stop();
  });

  test("the scheduler tick drives the runs store's prune", async () => {
    let prunes = 0;
    const runs = createRunsRuntime({ driver: "memory" });
    runs.prune = async () => {
      prunes++;
      return 0;
    };
    const app = oke({ name: "engine-prune", env: "test" });
    await app.boot({ env: "test", startScheduler: true, schedulerIntervalMs: 5, runs } as never);
    try {
      const deadline = Date.now() + 5_000;
      while (prunes < 2 && Date.now() < deadline) await Bun.sleep(5);
      expect(prunes).toBeGreaterThanOrEqual(2);
    } finally {
      await app.stop();
    }
  });

  test("an app with no store that carries the engine tables boots as before", async () => {
    const notes = store.schema.table("notes", {
      id: field.text().primaryKey().defaultFn(id),
      title: field.text().notNull(),
    });
    const legacy = store.sql("legacy", { schema: { notes } });
    on(
      http.get("/ping", { out: z.object({ ok: z.boolean() }) }).public(),
      flow("ping", { effects: {}, do: () => ({ ok: true }) }),
    );
    const app = oke({
      name: "engine-none",
      stores: [legacy],
      gate: { policies: [gate.public] },
      env: "test",
      startScheduler: false,
    });
    await app.boot({
      env: "test",
      startScheduler: false,
      config: { drivers: { store: { sql: "pglite" } } },
    } as never);
    const res = await app.fetch(new Request("http://localhost/ping"));
    expect(res.status).toBe(200);
    expect(await app.bootResult?.store?.engineModel()).toBeUndefined();
    await app.stop();
  });
});

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)(
  "boot — engine state on real PostgreSQL",
  () => {
    test("instances, durable KV, channel ledger, labels, agent events, and runs use the OKModel client", async () => {
      const appLogin = await appLoginFor(OKE_TEST_POSTGRES_URL!);
      process.env.DATABASE_URL = appLogin.url;
      const harness = await okeModelVariants()
        .find((variant) => variant.name === "postgres")!
        .open();
      try {
        const main = store.sql("main", { schema: okeTestSchema() });
        const ledger = store.kv("ledger", { durable: true });
        on(
          http.post("/kv", { out: z.object({ ok: z.boolean() }) }).public(),
          flow("kv.put", {
            effects: { writes: ["kv:ledger"] },
            durable: true,
            do: async (_input: unknown, fx) => {
              await fx.store(ledger).set("k", { n: 1 });
              return { ok: true };
            },
          }),
        );
        const app = oke({
          name: "engine-boot",
          stores: [main, ledger],
          gate: { policies: [gate.public] },
          env: "dev",
          startScheduler: false,
        });
        await app.boot({
          env: "dev",
          docker: false,
          startScheduler: false,
          runs: { driver: "postgres" },
          channel: {},
          config: {
            db: { driver: "bun" },
            drivers: {
              journal: { dev: "postgres" },
              store: { sql: { dev: "postgres" }, kv: { dev: "memory" } },
              channel: { email: { dev: "console" } },
            },
          },
        } as never);
        const booted = app.bootResult!;
        try {
          expect(await booted.store?.engineModel()).toBe(booted.store?.model("main"));

          // instances: the process registered itself
          expect((await harness.db.oke_instances.find({ limit: 10 })).length).toBe(1);

          // durable KV
          const res = await app.fetch(new Request("http://localhost/kv", { method: "POST" }));
          expect(res.status).toBe(200);
          expect(
            (await harness.db.oke_kv.one({ where: { namespace: "ledger", key: "k" } }))?.value,
          ).toEqual({ n: 1 });

          // channel ledger
          booted.channel!.suppression.optOut("a@b.c", "email");
          await (booted.channel!.receipts as { flush?: () => Promise<void> }).flush?.();
          expect(await harness.db.oke_channel_consent.count()).toBe(1);

          // decision labels and agent events, through the journal
          const journal = booted.journal!.store;
          await journal.decisions!.insert(
            {
              decision: "triage",
              question: "team",
              value: "billing",
              propensity: 1,
              reviewer: "a",
            },
            10,
          );
          await journal.agentEvents!.writeHeader({
            runId: "run-1",
            threadId: "t",
            tenant: null,
            gates: [],
            userId: null,
            operatorId: null,
          });
          expect(await harness.db.oke_decision_labels.count()).toBe(1);
          expect(await harness.db.oke_agent_run.count()).toBe(1);

          // wide events
          await booted.runs!.append({
            id: "e1",
            flow: "f",
            trigger: "internal",
            plane: "user",
            gates: [],
            cache: "none",
            effects: [],
            logs: [],
            durationMs: 1,
            startedAt: 1,
            endedAt: 2,
            dimensions: { flow: "f" },
            error: null,
          } as never);
          // The request above recorded its own wide event too.
          expect(await harness.db.oke_runs.exists({ where: { id: "e1" } })).toBe(true);
          expect(await harness.db.oke_runs.count()).toBeGreaterThanOrEqual(2);
        } finally {
          await app.stop();
        }
      } finally {
        await harness.close();
        await appLogin.drop();
      }
    });

    test("the journal, the clock, and the signal queue use the OKModel client", async () => {
      const appLogin = await appLoginFor(OKE_TEST_POSTGRES_URL!);
      process.env.DATABASE_URL = appLogin.url;
      const harness = await okeModelVariants()
        .find((variant) => variant.name === "postgres")!
        .open();
      try {
        const main = store.sql("main", { schema: okeTestSchema() });
        const orderPlaced = signal.once("boot-order-placed");
        const nightly = clock("boot-nightly", { every: "1h" });
        let notified = 0;
        on(
          http.post("/orders", { out: z.object({ ok: z.boolean() }) }).public(),
          flow("orders.create", {
            effects: { emits: ["boot-order-placed"] },
            durable: true,
            do: async (_input: unknown, fx) => {
              await fx.emit(orderPlaced, { id: "ord_1" });
              return { ok: true };
            },
          }),
        );
        on(
          orderPlaced,
          flow("orders.notify", {
            do: () => {
              notified += 1;
            },
          }),
        );
        const app = oke({
          name: "engine-coordination",
          stores: [main],
          signals: [orderPlaced],
          clocks: [nightly],
          gate: { policies: [gate.public] },
          env: "dev",
          startScheduler: false,
        });
        await app.boot({
          env: "dev",
          docker: false,
          startScheduler: false,
          clocks: [nightly],
          channel: {},
          config: {
            db: { driver: "bun" },
            drivers: {
              channel: { email: { dev: "console" } },
              journal: { dev: "postgres" },
              signal: { dev: "postgres" },
              clock: { dev: "postgres" },
              store: { sql: { dev: "postgres" }, kv: { dev: "memory" } },
            },
          },
        } as never);
        const booted = app.bootResult!;
        try {
          // the clock reconciled its schedule into oke.oke_crons
          expect((await harness.db.oke_crons.find({ limit: 10 })).map((row) => row.name)).toEqual([
            "boot-nightly",
          ]);

          // the durable flow journalled its run; the emit landed in the queue
          const res = await app.fetch(new Request("http://localhost/orders", { method: "POST" }));
          expect(res.status).toBe(200);
          expect(await harness.db.oke_journal_runs.count()).toBeGreaterThanOrEqual(1);
          const queued = await harness.db.oke_signal_messages.find({ limit: 10 });
          expect(queued.map((row) => row.signal)).toEqual(["boot-order-placed"]);

          // the consumer claims it from the queue
          await booted.signal!.bus!.drain();
          expect(notified).toBe(1);
          expect(
            (await harness.db.oke_signal_messages.find({ limit: 10 })).map((row) => row.status),
          ).toEqual(["delivered"]);
        } finally {
          await app.stop();
        }
      } finally {
        await harness.close();
        await appLogin.drop();
      }
    });
  },
);
