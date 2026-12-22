/**
 * A single write that runs outside a transaction can lose its reply (OKM1402): the
 * write landed and the caller hears nothing. On a real PostgreSQL, behind a proxy that
 * drops the reply of the one statement, the engine-state stores that changed for it:
 *
 * - the signal commit of one message sends the same id again, which inserts nothing
 *   (a failure would make the caller emit again, and a `once` message ran twice);
 * - the idempotency claim writes that give the same answer twice (complete, remove,
 *   attach, renew, forfeit) are sent again.
 *
 * Skipped without `OKE_TEST_POSTGRES_URL`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { OkmError } from "okmodel";
import { connect, open as openBun } from "okmodel/pg/bun";
import { testing } from "okmodel/testing";

import type { NewSignalMessage } from "../drivers/signal-table-bus.ts";
import { isolatedPostgres, okeTestSchema } from "../tables/test-helpers.ts";
import { lossyPostgres, type LossyPostgres } from "../tables/test-lossy-postgres.ts";
import { engineDb } from "./db.ts";
import { createModelIdempotencyStore } from "./idempotency.ts";
import { createModelSignalTable } from "./signals.ts";

const database = await isolatedPostgres();

const message = (id: string): NewSignalMessage => ({
  id,
  signal: "orders.placed",
  payload: "{}",
  orderingKey: null,
  delivery: "once",
  createdAt: 1,
  availableAt: 1,
  parentRunId: null,
  origin: null,
});

const scope = {
  tenant: "",
  principal: "p",
  flow: "pay",
  key: "k-0123456789abcdef",
};
const claimInput = (token: string) => ({
  scope,
  fingerprint: "fp",
  claimToken: token,
  now: 1_000,
  leaseMs: 30_000,
  ttlMs: 60_000,
});

const openHarness = (url: string) => testing(openBun({ url }), { schema: okeTestSchema() });

describe.skipIf(database === undefined)("single statements that lose their reply", () => {
  let harness: Awaited<ReturnType<typeof openHarness>>;
  let proxy: LossyPostgres;
  const open: Array<{ close(): Promise<void> }> = [];

  beforeAll(async () => {
    harness = await openHarness(database!.url);
    proxy = await lossyPostgres(database!.url);
  }, 60_000);

  afterEach(async () => {
    for (const client of open.splice(0)) await client.close().catch(() => undefined);
  });

  afterAll(async () => {
    await proxy.close();
    await harness.close();
  });

  /** A client with its own connection, so its statements are parsed (and named) afresh. */
  const through = () => {
    const client = connect(proxy.url, { schema: okeTestSchema() });
    open.push(client as never);
    return engineDb(client);
  };

  test("a lost reply of a single-message signal commit is sent again with the same id, and is one row", async () => {
    const table = createModelSignalTable(through());
    proxy.arm("lose-statement", "oke_signal_messages");
    await table.commit(new Map(), [message("m1")]);
    expect(proxy.lost).toBeGreaterThan(0);
    expect(await harness.db.oke_signal_messages.count()).toBe(1);
  });

  test("a single-message commit that did not land still fails", async () => {
    const db = through();
    const table = createModelSignalTable(db);
    await db.close();
    await expect(table.commit(new Map(), [message("m2")])).rejects.toBeDefined();
    expect(await harness.db.oke_signal_messages.count({ where: { id: "m2" } })).toBe(0);
  });

  test("complete sends again when its reply is lost, and the row is completed once", async () => {
    const store = createModelIdempotencyStore(through());
    expect((await store.claim(claimInput("t1"))).kind).toBe("claimed");
    proxy.arm("lose-statement", "oke_idempotency");
    const done = await store.complete(scope, "t1", {
      status: 200,
      body: '{"ok":true}',
    });
    expect(done).toBe(true);
    const row = await harness.db.oke_idempotency.one({
      where: { key: scope.key },
    });
    expect(row?.status).toBe("completed");
  });

  test("remove sends again when its reply is lost, and says the claim is gone", async () => {
    const other = { ...scope, key: "k-removed-0123456789" };
    const store = createModelIdempotencyStore(through());
    expect((await store.claim({ ...claimInput("t2"), scope: other })).kind).toBe("claimed");
    proxy.arm("lose-statement", "oke_idempotency");
    expect(await store.remove(other, "t2")).toBe(true);
    expect(await harness.db.oke_idempotency.one({ where: { key: other.key } })).toBeNull();
  });

  test("forfeit sends again when its reply is lost, and the lease is released", async () => {
    const other = { ...scope, key: "k-forfeit-0123456789" };
    const store = createModelIdempotencyStore(through());
    expect((await store.claim({ ...claimInput("t3"), scope: other })).kind).toBe("claimed");
    proxy.arm("lose-statement", "oke_idempotency");
    expect(await store.forfeit(other, "t3")).toBe(true);
    const row = await harness.db.oke_idempotency.one({
      where: { key: other.key },
    });
    expect(row?.leaseExpiresAt).toBe(0);
  });

  test("the lost reply is OKM1402 on the client itself (what the stores above answer)", async () => {
    const db = through();
    const other = { ...scope, key: "k-raw-0123456789ab" };
    await db.oke_idempotency.count();
    proxy.arm("lose-statement", "oke_idempotency");
    const error = await db.oke_idempotency
      .delete({ where: { key: other.key } })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OkmError);
    expect((error as OkmError).kind).toBe("outcome_unknown");
  });
});
