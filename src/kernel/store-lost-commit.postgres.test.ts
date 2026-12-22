/**
 * A COMMIT whose reply is lost, on a real PostgreSQL server, end to end:
 * an HTTP flow runs `fx.store(db).tx(...)` with an `fx.emit` inside, the
 * connection to the server is cut after (or before) COMMIT reaches it, and the
 * request ends the way the contract says.
 *
 * - committed: `LostCommit.resolve` asks the server, the callback's value comes
 *   back, the emit publishes, and the answer is the flow's own.
 * - rolled back: 503 `ServiceUnavailable`, the emit is dropped, the claim on the
 *   `Idempotency-Key` is released, the same key runs again.
 * - the check cannot reach the server (OKM1403): 503 that says the result is
 *   unknown, the emit is dropped, nothing is cached, the same key runs again.
 *
 * The connection is cut by a proxy in front of the server (`lossyPostgres`), which
 * sees the COMMIT go by. Skipped without `OKE_TEST_POSTGRES_URL`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { open as openBun } from "okmodel/pg/bun";
import { columnTenancy, global } from "okmodel/tenancy";
import { testing } from "okmodel/testing";
import { z } from "zod";

import { gate } from "../elements/gate.ts";
import { resetSignals, signal } from "../elements/signal/declare.ts";
import { resetStores, store } from "../elements/store/declare.ts";
import { appLoginFor, isolatedPostgres, type IsolatedPostgres } from "../tables/test-helpers.ts";
import { okeTables } from "../tables/index.ts";
import { lossyPostgres, type LossyPostgres } from "../tables/test-lossy-postgres.ts";
import { oke, type OkeApp } from "./app.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

const KEY = "lost-commit-key-0123";

const ledger = table(
  "ledger",
  {
    id: t.identity(),
    ref: t.text(),
  },
  { tenancy: global("test ledger") },
);
// The engine tables ride in the same store (boot finds them there), plus the app's own table.
const ledgerSchema = schema({
  tables: [...okeTables, ledger],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

// Top level: `isolatedPostgres` registers its own drop for the end of the file.
const database: IsolatedPostgres | undefined = await isolatedPostgres();

describe.skipIf(database === undefined)("a lost COMMIT on real PostgreSQL", () => {
  let harness: { readonly db: any; close(): Promise<void> };
  let proxy: LossyPostgres;
  let appLogin: Awaited<ReturnType<typeof appLoginFor>>;
  let app: OkeApp;
  let runs: number;
  let published: string[];
  const savedUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    harness = (await testing(openBun({ url: database!.url }), {
      schema: ledgerSchema,
    })) as unknown as typeof harness;
    // The runtime refuses the admin login as `DATABASE_URL` (OKE1114): it runs as an app login.
    appLogin = await appLoginFor(database!.url);
    proxy = await lossyPostgres(appLogin.url);
  }, 60_000);

  afterAll(async () => {
    await proxy.close();
    await harness.close();
    await appLogin.drop();
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  });

  beforeEach(async () => {
    resetBindings();
    resetFlowSeq();
    resetSignals();
    resetStores();
    runs = 0;
    published = [];
    await harness.db.ledger.delete({ where: { id: { gte: 0 } } }).catch(() => undefined);
    process.env.DATABASE_URL = proxy.url;
    const main = store.sql("main", { schema: ledgerSchema });
    const charged = signal.once("lost-commit-charged");
    on(
      http
        .post("/charge", {
          in: z.object({ ref: z.string() }),
          out: z.object({ id: z.any() }),
        })
        .public(),
      flow("pay.charge", {
        effects: {
          reads: ["sql:ledger"],
          writes: ["sql:ledger"],
          emits: ["lost-commit-charged"],
        },
        do: async (input: { ref: string }, fx) => {
          runs += 1;
          return fx.store(main).tx(async (tx) => {
            const row = await tx.ledger.insert({ ref: input.ref });
            await fx.emit(charged, { ref: input.ref });
            return { id: row.id };
          });
        },
      }),
    );
    on(
      charged,
      flow("pay.notify", {
        do: async (payload: { ref: string }) => {
          published.push(payload.ref);
        },
      }),
    );
    app = oke({
      name: "lost-commit",
      stores: [main],
      signals: [charged],
      gate: { policies: [gate.public] },
      env: "dev",
      startScheduler: false,
    });
    await app.boot({
      env: "dev",
      docker: false,
      startScheduler: false,
      channel: {},
      config: {
        db: { driver: "bun" },
        drivers: {
          channel: { email: { dev: "console" } },
          journal: { dev: "postgres" },
          signal: { dev: "postgres" },
          store: { sql: { dev: "postgres" }, kv: { dev: "memory" } },
        },
      },
    } as never);
  });

  afterEach(async () => {
    proxy.refuseNewConnections(false);
    await app?.stop();
    resetBindings();
    resetFlowSeq();
    resetSignals();
    resetStores();
  });

  const charge = (ref: string, key: string | false) =>
    app.fetch(
      new Request("http://localhost/charge", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(key === false ? {} : { "idempotency-key": key }),
        },
        body: JSON.stringify({ ref }),
      }),
    );

  const settle = async () => {
    await app.bootResult!.signal!.bus!.drain();
  };
  const rows = async (ref: string): Promise<number> =>
    (await harness.db.ledger.find({ where: { ref }, limit: 10 })).length;

  for (const key of [KEY, false] as const) {
    const label = key === false ? "without an Idempotency-Key" : "with an Idempotency-Key";

    test(`committed, ${label}: the server is asked, the value comes back, the emit publishes`, async () => {
      proxy.arm("lose-reply", "ledger");
      const res = await charge(`c-${label}`, key);
      expect(proxy.lost).toBeGreaterThan(0);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: { id: unknown };
        error: null;
      };
      expect(body.error).toBeNull();
      expect(body.data.id).toBeDefined();
      expect(await rows(`c-${label}`)).toBe(1);
      await settle();
      expect(published).toEqual([`c-${label}`]);
      if (key !== false) {
        // The success is stored: the same key replays it, the flow does not run again.
        const again = await charge(`c-${label}`, key);
        expect(again.headers.get("idempotent-replayed")).toBe("true");
        expect(runs).toBe(1);
      }
    }, 30_000);

    test(`rolled back, ${label}: 503, no row, no emit${key === false ? "" : ", the claim is released and the same key runs again"}`, async () => {
      proxy.arm("drop-before", "ledger");
      const res = await charge(`r-${label}`, key);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("ServiceUnavailable");
      expect(await rows(`r-${label}`)).toBe(0);
      await settle();
      expect(published).toEqual([]);
      if (key !== false) {
        const retry = await charge(`r-${label}`, key);
        expect(retry.status).toBe(200);
        expect(retry.headers.get("idempotent-replayed")).toBeNull();
        expect(runs).toBe(2);
        expect(await rows(`r-${label}`)).toBe(1);
        // Deliver it here: stopping the app claims nothing new, so it would reach the next test.
        await settle();
        expect(published).toEqual([`r-${label}`]);
      }
    }, 30_000);

    test(`the check cannot reach the server, ${label}: 503 that says the result is unknown, nothing cached`, async () => {
      proxy.arm("lose-reply", "ledger");
      proxy.refuseNewConnections(true);
      const res = await charge(`u-${label}`, key);
      expect(res.status).toBe(503);
      const body = (await res.json()) as {
        error: {
          code: string;
          data: { okm: string; oke: number };
          message: string;
        };
      };
      expect(body.error.code).toBe(key === false ? "OutcomeUnknownUnkeyed" : "OutcomeUnknown");
      expect(body.error.data.okm).toBe("OKM1403");
      expect(body.error.data.oke).toBe(key === false ? 1113 : 1112);
      expect(body.error.message).toContain(key === false ? "twice" : "same Idempotency-Key");
      proxy.refuseNewConnections(false);
      await settle();
      // The write did land (the reply was lost), but the engine could not know: the emit is dropped.
      expect(await rows(`u-${label}`)).toBe(1);
      expect(published).toEqual([]);
      if (key !== false) {
        // Nothing was stored under the key: it runs again, it is not a replay.
        const retry = await charge(`u-${label}`, key);
        expect(retry.headers.get("idempotent-replayed")).toBeNull();
        expect(retry.status).toBe(200);
        expect(runs).toBe(2);
        await settle();
        expect(published).toEqual([`u-${label}`]);
      }
    }, 30_000);
  }
});
