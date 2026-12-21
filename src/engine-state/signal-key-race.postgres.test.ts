/**
 * One in-flight `once` message per ordering key, on real PostgreSQL with several
 * consumers on independent connections. Under READ COMMITTED the claim's
 * `NOT EXISTS (… inflight …)` cannot see another consumer's uncommitted claim, and
 * `FOR UPDATE SKIP LOCKED` hands each consumer a different row, so two rows of one
 * key were claimed at once. The partial unique index
 * `oke_signal_messages_key_inflight` is what holds the rule now. Skipped without
 * `OKE_TEST_POSTGRES_URL`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { SignalTable } from "../drivers/signal-table-bus.ts";
import {
  OKE_TEST_POSTGRES_URL,
  okeModelVariants,
  openOkeSecondClient,
  type OkeTestModel,
} from "../tables/test-helpers.ts";
import { engineDb, type EngineDb, type EngineTx } from "./db.ts";
import { createModelSignalTable } from "./signals.ts";

const CONSUMERS = 6;
const KEYS = 4;
const ROWS_PER_KEY = 3;
const ROUNDS = 40;
const LEASE_MS = 60_000;
const NOW = 1_000_000;

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)(
  "signal ordering key — concurrent consumers, real PostgreSQL",
  () => {
    let first: OkeTestModel;
    const seconds: Array<ReturnType<typeof openOkeSecondClient>> = [];
    let dbs: EngineDb[] = [];
    let tables: Array<SignalTable<EngineTx>> = [];

    beforeAll(async () => {
      const variant = okeModelVariants().find((v) => v.name === "postgres")!;
      first = await variant.open();
      for (let i = 1; i < CONSUMERS; i++) {
        const client = openOkeSecondClient();
        await client.connected;
        seconds.push(client);
      }
      dbs = [engineDb(first.db), ...seconds.map((client) => engineDb(client))];
      tables = dbs.map((db) => createModelSignalTable(db));
    }, 60_000);

    afterAll(async () => {
      for (const client of seconds) await client.close();
      await first.close();
    });

    const seed = (db: EngineDb, signal: string, key: string, n: number, createdAt: number) =>
      db.oke_signal_messages.insert({
        id: `${signal}:${key}:${n}`,
        signal,
        payload: "{}",
        orderingKey: key,
        delivery: "once",
        attempts: 0,
        failures: "[]",
        createdAt,
        availableAt: 0,
        status: "pending",
        lockedBy: null,
        leaseExpiresAt: null,
        deliveredTo: "[]",
      });

    const inflightPerKey = async (db: EngineDb, signal: string) => {
      const rows = await db.oke_signal_messages.find({
        where: { signal, status: "inflight" },
        limit: 1_000,
      });
      const count = new Map<string, number>();
      for (const row of rows) {
        count.set(row.orderingKey!, (count.get(row.orderingKey!) ?? 0) + 1);
      }
      return count;
    };

    test("many consumers claiming rows that share keys never hold two of one key", async () => {
      let broken = 0;
      let keysDoubled = 0;
      for (let round = 0; round < ROUNDS; round++) {
        const signal = `race.${round}`;
        let createdAt = 1;
        for (let n = 0; n < ROWS_PER_KEY; n++) {
          for (let k = 0; k < KEYS; k++) await seed(dbs[0]!, signal, `k${k}`, n, createdAt++);
        }
        // Every consumer claims at once, more times than there are keys.
        const claims = await Promise.all(
          tables.flatMap((table, i) =>
            Array.from({ length: 3 }, () => table.claimOnce(signal, NOW, `c${i}`, LEASE_MS)),
          ),
        );
        const claimed = claims.filter((row) => row !== undefined);
        const perKey = await inflightPerKey(dbs[0]!, signal);
        // What the callers were handed is what the table holds: one row per key.
        const handed = new Map<string, number>();
        for (const row of claimed) {
          handed.set(row.orderingKey!, (handed.get(row.orderingKey!) ?? 0) + 1);
        }
        const doubled = [...perKey.values(), ...handed.values()].some((count) => count > 1);
        if (doubled) broken++;
        keysDoubled += [...perKey.values()].filter((count) => count > 1).length;
      }
      console.log(
        `signal key race: ${broken} of ${ROUNDS} rounds held two rows of one key (${keysDoubled} of ${ROUNDS * KEYS} keys)`,
      );
      expect(broken).toBe(0);
    }, 120_000);

    test("a lapsed lease is reclaimed first, and a newer row of its key waits", async () => {
      const signal = "lapsed";
      const [a, b] = tables as [SignalTable<EngineTx>, SignalTable<EngineTx>];
      await seed(dbs[0]!, signal, "k", 1, 1);
      await seed(dbs[0]!, signal, "k", 2, 2);
      const one = await a.claimOnce(signal, NOW, "dead-worker", LEASE_MS);
      expect(one?.id).toBe(`${signal}:k:1`);
      // Inside the lease the key holds back the newer row.
      expect(await b.claimOnce(signal, NOW + 1, "other", LEASE_MS)).toBeUndefined();
      // After the lease the oldest row comes back first (attempt 2) …
      const later = NOW + LEASE_MS + 1;
      const again = await b.claimOnce(signal, later, "other", LEASE_MS);
      expect(again?.id).toBe(`${signal}:k:1`);
      expect(again?.attempts).toBe(2);
      // … and the newer row waits until it is done.
      expect(await a.claimOnce(signal, later + 1, "third", LEASE_MS)).toBeUndefined();
      await b.settle(`${signal}:k:1`, { status: "delivered" });
      expect((await a.claimOnce(signal, later + 2, "third", LEASE_MS))?.id).toBe(`${signal}:k:2`);
    });

    test("a newer row cannot be claimed past a lapsed one while two consumers race", async () => {
      const signal = "lapsed-race";
      await seed(dbs[0]!, signal, "k", 1, 1);
      await seed(dbs[0]!, signal, "k", 2, 2);
      await tables[0]!.claimOnce(signal, NOW, "dead-worker", LEASE_MS);
      const later = NOW + LEASE_MS + 1;
      const claims = await Promise.all(
        tables.map((table, i) => table.claimOnce(signal, later, `c${i}`, LEASE_MS)),
      );
      const ids = claims.filter((row) => row !== undefined).map((row) => row.id);
      expect(ids).toEqual([`${signal}:k:1`]);
    });
  },
);
