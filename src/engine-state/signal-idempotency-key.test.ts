/**
 * `emit(…, { idempotencyKey })`: the caller's own retry after an unknown outcome
 * queues the message once, on the OKModel store and on the memory bus. `redis`
 * is `drivers/signal-redis-idempotency.test.ts`.
 */

import { describe, expect, test } from "bun:test";
import { OkmError } from "okmodel";

import { memorySignalDriver } from "../drivers/signal-memory.ts";
import { createSignalNatsFake, natsSignalDriver } from "../drivers/signal-nats.ts";
import type { SignalBus, SignalEmitOptions } from "../drivers/signal-types.ts";
import { signal } from "../elements/signal/declare.ts";
import { createSignalRuntime } from "../elements/signal/runtime.ts";
import { createFx } from "../kernel/fx.ts";
import { isOutcomeUnknown } from "../kernel/outcome-unknown.ts";
import { okeModelVariants } from "../tables/test-helpers.ts";
import { engineDb, type EngineDb } from "./db.ts";
import { modelSignalDrivers } from "./signals-test-helpers.ts";
import { openModelSignal } from "./signals.ts";

const placed = signal.once("orders.placed", { optional: true });
const signals = new Map([[placed.name, placed]]);
const origin = (principal: string, tenant: string | null = null): SignalEmitOptions["origin"] => ({
  principal,
  tenant,
  request: "r",
});

/**
 * The client whose next commit lands and loses its reply, and whose resend of it
 * cannot connect — so the unknown outcome reaches the caller.
 *
 * @param db - The engine client
 */
function losesOneCommit(db: EngineDb): EngineDb {
  let calls = 0;
  return new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (key !== "tx") {
        return typeof value === "function" ? (value as () => unknown).bind(target) : value;
      }
      return async (work: never) => {
        calls += 1;
        if (calls === 2) throw new Error("connection refused");
        const done = await target.tx(work);
        if (calls === 1) {
          throw new OkmError("OKM1401", "The commit was sent and its result never arrived.", {
            kind: "outcome_unknown",
          });
        }
        return done;
      };
    },
  });
}

/** A marker write beside the emit makes the commit a transaction, which has a `COMMIT` to lose. */
async function place(bus: SignalBus, options?: SignalEmitOptions): Promise<void> {
  const tx = await bus.begin();
  await tx.write(`placed:${crypto.randomUUID()}`, 1);
  await tx.emit(placed.name, { id: 1 }, options);
  await tx.commit();
}

async function deliveries(bus: SignalBus): Promise<number> {
  let delivered = 0;
  const off = await bus.subscribe(placed.name, "worker", async () => {
    delivered += 1;
  });
  await bus.drain();
  await off();
  return delivered;
}

for (const variant of okeModelVariants()) {
  describe(`emit idempotencyKey — ${variant.name}`, () => {
    async function withBus(
      run: (bus: SignalBus, db: EngineDb) => Promise<void>,
      wrap: (db: EngineDb) => EngineDb = (db) => db,
    ): Promise<void> {
      const model = await variant.open();
      const db = engineDb(model.db);
      const bus = await openModelSignal(wrap(db), { signals });
      try {
        await run(bus, db);
      } finally {
        await bus.close();
        await model.close();
      }
    }

    test("a lost COMMIT, then a retry with the same key: one row, one delivery", async () => {
      await withBus(async (bus, db) => {
        const options = { idempotencyKey: "order-1:placed" };
        const error = await place(bus, options).then(
          () => undefined,
          (err: unknown) => err,
        );
        expect(isOutcomeUnknown(error)).toBe(true);
        expect((error as Error).message).toContain("same idempotencyKey");
        await place(bus, options);
        expect(await db.oke_signal_messages.count()).toBe(1);
        // The retry's own write marker is not lost with the skipped message.
        expect(await db.oke_signal_writes.count()).toBe(2);
        expect(await deliveries(bus)).toBe(1);
      }, losesOneCommit);
    });

    test("without a key the same retry queues a second message, and the error says so", async () => {
      await withBus(async (bus, db) => {
        await expect(place(bus)).rejects.toThrow("may deliver it twice");
        await place(bus);
        expect(await db.oke_signal_messages.count()).toBe(2);
        expect(await deliveries(bus)).toBe(2);
      }, losesOneCommit);
    });

    test("a resend with a key that an earlier emit used still writes its markers", async () => {
      await withBus(async (bus, db) => {
        const options = { idempotencyKey: "k" };
        await bus.emit(placed.name, {}, options);
        let lost = false;
        const lossy = new Proxy(db, {
          get(target, key) {
            const value = Reflect.get(target, key, target) as unknown;
            if (key !== "tx") return value;
            return async (work: never) => {
              if (lost) return target.tx(work);
              lost = true;
              // Nothing committed: the reply is lost before the work ran.
              throw new OkmError("OKM1401", "lost", { kind: "outcome_unknown" });
            };
          },
        });
        const second = await openModelSignal(lossy, { signals });
        const tx = await second.begin();
        await tx.write("marker", 1);
        await tx.emit(placed.name, {}, options);
        await tx.commit();
        await second.close();
        expect(await second.getWrite("marker")).toBe(1);
        expect(await db.oke_signal_messages.count()).toBe(1);
      });
    });

    test("the key is per tenant, principal and signal", async () => {
      await withBus(async (bus, db) => {
        const key = "same";
        await bus.emit(placed.name, {}, { idempotencyKey: key, origin: origin("u1", "a") });
        await bus.emit(placed.name, {}, { idempotencyKey: key, origin: origin("u1", "a") });
        await bus.emit(placed.name, {}, { idempotencyKey: key, origin: origin("u2", "a") });
        await bus.emit(placed.name, {}, { idempotencyKey: key, origin: origin("u1", "b") });
        expect(await db.oke_signal_messages.count()).toBe(3);
      });
    });

    test("an empty key is refused", async () => {
      await withBus(async (bus) => {
        await expect(bus.emit(placed.name, {}, { idempotencyKey: "" })).rejects.toThrow(
          "non-empty string",
        );
      });
    });
  });
}

describe("emit idempotencyKey through fx and the other drivers", () => {
  for (const { label, driver } of [
    { label: "memory", driver: memorySignalDriver },
    ...modelSignalDrivers(),
  ]) {
    test(`${label}: fx.emit passes the key, and the second call is skipped`, async () => {
      const runtime = createSignalRuntime({ driver });
      runtime.register(placed);
      const bus = await runtime.start();
      const fx = createFx({
        flow: "orders.place",
        effects: { emits: [placed.name] },
        signalRuntime: runtime,
      });
      try {
        await fx.emit(placed, { id: 1 }, { idempotencyKey: "order-1" });
        await fx.emit(placed, { id: 2 }, { idempotencyKey: "order-1" });
        expect(await deliveries(bus)).toBe(1);
      } finally {
        await runtime.close();
      }
    });
  }

  test("nats refuses a key with OKE1241 before anything is published", async () => {
    const nats = createSignalNatsFake();
    const bus = await natsSignalDriver.open({ signals, nats });
    const refused = { name: "OkeError", code: 1241 };
    await expect(bus.emit(placed.name, {}, { idempotencyKey: "k" })).rejects.toMatchObject(refused);
    const tx = await bus.begin();
    await expect(tx.emit(placed.name, {}, { idempotencyKey: "k" })).rejects.toMatchObject(refused);
    await tx.commit();
    expect(nats.published).toEqual([]);
    await bus.close();
  });
});
