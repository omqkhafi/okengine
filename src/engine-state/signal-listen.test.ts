/**
 * `listen(db, channel, handler)` from `okmodel/pg/listen`, the wake the signal
 * bus rides on, on real PostgreSQL: subscribe, notify, unsubscribe, and the
 * close of the client that owns the pool while a handler is running.
 * Skipped without `OKE_TEST_POSTGRES_URL`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { connect } from "okmodel/pg/bun";
import { listen } from "okmodel/pg/listen";

import { isolatedPostgres, okeTestSchema } from "../tables/test-helpers.ts";

const iso = await isolatedPostgres();

/** Poll `condition` every 10 ms until it holds. */
async function until(condition: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
}

describe.skipIf(iso === undefined)("listen on a channel — real PostgreSQL", () => {
  const open = () => connect(iso!.url, { schema: okeTestSchema() });
  const notify = async (db: ReturnType<typeof open>, channel: string) => {
    await db.tx(async (tx) => {
      await tx.notify(channel);
    });
  };

  test("subscribe, notify and unsubscribe", async () => {
    const listener = open();
    const sender = open();
    try {
      let runs = 0;
      const sub = listen(listener, "oke_listen_test", () => {
        runs += 1;
      });
      await sub.run();
      // The handler runs at start, so the first run is already counted.
      expect(runs).toBe(1);
      expect(sub.state).toBe("push");

      await notify(sender, "oke_listen_test");
      await until(() => runs === 2);

      await sub.stop();
      const settled = runs;
      await notify(sender, "oke_listen_test");
      await Bun.sleep(150);
      expect(runs).toBe(settled);
    } finally {
      await sender.close();
      await listener.close();
    }
  }, 30_000);

  test("close() of the client stops the listener and waits for the handler that is running", async () => {
    const db = open();
    const sender = open();
    try {
      let entered = false;
      let finished = false;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      let calls = 0;
      const sub = listen(db, "oke_listen_close", async () => {
        calls += 1;
        if (calls < 2) return;
        entered = true;
        await gate;
        finished = true;
      });
      await sub.run();
      await notify(sender, "oke_listen_close");
      await until(() => entered);

      let closed = false;
      const closing = db.close().then(() => {
        closed = true;
      });
      await Bun.sleep(150);
      // A handler is still running, so the close has not resolved.
      expect(closed).toBe(false);
      release();
      await closing;
      expect(finished).toBe(true);

      // Stopped by the close: a later notify reaches nobody.
      const after = calls;
      await notify(sender, "oke_listen_close");
      await Bun.sleep(150);
      expect(calls).toBe(after);

      // A listener opened once the client is closed is refused like any call on it.
      const late = listen(db, "oke_listen_close", () => {});
      const refused = await late.run().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toMatchObject({ code: "OKM1805" });
    } finally {
      await sender.close();
      await db.close().catch(() => {});
    }
  }, 30_000);

  test("a channel needs no table that declares watch()", async () => {
    // `okeTestSchema()` declares no `watch()` on any table now; the call must not
    // throw OKM1948 as `db.watch(channel)` did on a schema without one.
    const db = open();
    try {
      const sub = listen(db, "oke_listen_plain", () => {});
      await sub.run();
      await sub.stop();
    } finally {
      await db.close();
    }
  }, 30_000);
});

afterAll(async () => {
  await iso?.drop();
});
