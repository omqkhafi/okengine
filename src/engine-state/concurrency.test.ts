/**
 * Engine state under concurrency, on real PostgreSQL with two independent
 * OKModel clients on one database (two processes of one app). Skipped without
 * `OKE_TEST_POSTGRES_URL`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { AgentEventDuplicateSeqError } from "../kernel/agent-event-store.ts";
import {
  OKE_TEST_POSTGRES_URL,
  okeModelVariants,
  openOkeSecondClient,
  type OkeTestModel,
} from "../tables/test-helpers.ts";
import { createModelAgentEventStore } from "./agent-events.ts";
import { createModelInstanceStore } from "./instances.ts";
import { createModelKvNamespace } from "./kv.ts";
import { openModelChannelLedger } from "./channel-ledger.ts";
import { engineDb, type EngineDb } from "./db.ts";

const ROUNDS = 20;

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)(
  "engine state — two clients, real PostgreSQL",
  () => {
    let first: OkeTestModel;
    let second: ReturnType<typeof openOkeSecondClient>;
    let a: EngineDb;
    let b: EngineDb;

    beforeAll(async () => {
      const variant = okeModelVariants().find((v) => v.name === "postgres")!;
      first = await variant.open();
      second = openOkeSecondClient();
      await second.connected;
      a = engineDb(first.db);
      b = engineDb(second);
    });

    afterAll(async () => {
      await second.close();
      await first.close();
    });

    test("two instances heartbeat and expire each other", async () => {
      const storeA = createModelInstanceStore(a);
      const storeB = createModelInstanceStore(b);
      const row = (id: string, at: number, lease: number) => ({
        id,
        startedAt: 1,
        heartbeatAt: at,
        leaseExpiresAt: lease,
        env: "dev" as const,
      });
      for (let round = 0; round < ROUNDS; round++) {
        const now = 1_000 * (round + 1);
        // Both heartbeat at once; each sees at least its own row, and after both settle each sees both.
        await Promise.all([
          storeA.upsert(row("A", now, now + 500)),
          storeB.upsert(row("B", now, now + 500)),
        ]);
        expect((await storeA.listAlive(now)).map((r) => r.id).sort()).toEqual(["A", "B"]);
        expect((await storeB.listAlive(now)).map((r) => r.id).sort()).toEqual(["A", "B"]);
        // A's lease lapses while B keeps heartbeating: B sees A expire.
        await storeB.upsert(row("B", now + 600, now + 1_100));
        expect((await storeB.listAlive(now + 600)).map((r) => r.id)).toEqual(["B"]);
        expect((await storeA.list()).map((r) => r.id).sort()).toEqual(["A", "B"]);
        // A's next heartbeat brings it back, and keeps its original startedAt.
        await storeA.upsert({ ...row("A", now + 700, now + 1_200), startedAt: 99 });
        expect((await storeB.listAlive(now + 700)).map((r) => r.id).sort()).toEqual(["A", "B"]);
        expect((await storeB.get("A"))?.startedAt).toBe(1);
        // Removing one never touches the other.
        await storeA.remove("A");
        expect(await storeB.get("A")).toBeUndefined();
        expect((await storeB.get("B"))?.heartbeatAt).toBe(now + 600);
        await storeB.remove("B");
        expect(await storeA.list()).toEqual([]);
      }
    });

    test("two writers on one KV key never error and leave one row", async () => {
      let clock = 5_000_000;
      const kvA = await createModelKvNamespace({ db: a, namespace: "race", now: () => clock });
      const kvB = await createModelKvNamespace({ db: b, namespace: "race", now: () => clock });
      for (let round = 0; round < ROUNDS; round++) {
        const key = `k-${round}`;
        clock += 1;
        await Promise.all([kvA.set(key, { from: "A", round }), kvB.set(key, { from: "B", round })]);
        const value = (await kvA.get(key)) as { from: string; round: number };
        expect(["A", "B"]).toContain(value.from);
        expect(value.round).toBe(round);
        expect(await kvB.get(key)).toEqual(value);
        const rows = await a.oke_kv.find({ where: { namespace: "race", key }, limit: 10 });
        expect(rows).toHaveLength(1);
        expect(rows[0]?.updatedAt).toBe(clock);
        expect(rows[0]?.expiresAt).toBeNull();
      }
      // Many distinct keys from both clients at once.
      await Promise.all(
        Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? kvA : kvB).set(`many-${i}`, i)),
      );
      expect(await kvA.list("many-")).toHaveLength(100);
      expect(await kvB.get("many-77")).toBe(77);
      await a.oke_kv.delete({ where: { namespace: "race" } });
    });

    test("purge racing a set of the same key never loses a live row", async () => {
      let clock = 9_000_000;
      const kvA = await createModelKvNamespace({ db: a, namespace: "purge", now: () => clock });
      const kvB = await createModelKvNamespace({ db: b, namespace: "purge", now: () => clock });
      for (let round = 0; round < ROUNDS; round++) {
        const key = `p-${round}`;
        await kvA.set(key, "old", "1s");
        clock += 2_000; // expired
        const [purged] = await Promise.all([kvA.purgeExpired(), kvB.set(key, "fresh", "1h")]);
        expect(purged).toBeGreaterThanOrEqual(0);
        expect(await kvA.get(key)).toBe("fresh");
        expect(await kvB.get(key)).toBe("fresh");
        const ttl = await kvA.ttlMs(key);
        expect(ttl).toBe(3_600_000);
      }
      // A second purge finds nothing live to delete.
      expect(await kvA.purgeExpired()).toBe(0);
      await a.oke_kv.delete({ where: { namespace: "purge" } });
    });

    test("two writers on one (run_id, seq) leave exactly one winner", async () => {
      const eventsA = createModelAgentEventStore(a);
      const eventsB = createModelAgentEventStore(b);
      await eventsA.writeHeader({
        runId: "run",
        threadId: "t",
        tenant: null,
        gates: [],
        userId: null,
        operatorId: null,
      });
      const seqs = Array.from({ length: 50 }, (_, i) => i + 1);
      const results = await Promise.all(
        seqs.flatMap((seq) => [
          eventsA.append("run", { seq, event: { type: "A", seq } }).then(
            () => "ok" as const,
            (error: unknown) => error,
          ),
          eventsB.append("run", { seq, event: { type: "B", seq } }).then(
            () => "ok" as const,
            (error: unknown) => error,
          ),
        ]),
      );
      for (let i = 0; i < seqs.length; i++) {
        const pair = [results[2 * i], results[2 * i + 1]];
        expect(pair.filter((r) => r === "ok")).toHaveLength(1);
        expect(pair.filter((r) => r instanceof AgentEventDuplicateSeqError)).toHaveLength(1);
      }
      const rows = await eventsA.readAfter("run", 0);
      expect(rows.map((r) => r.seq)).toEqual(seqs);
      expect(await eventsB.maxSeq("run")).toBe(50);
      await eventsA.remove("run");
    });

    test("two ledgers opting out the same subject persist one row without error", async () => {
      const ledgerA = await openModelChannelLedger(a);
      const ledgerB = await openModelChannelLedger(b);
      for (let round = 0; round < ROUNDS; round++) {
        const subject = `user-${round}@example.com`;
        ledgerA.consent.optOut(subject, "email");
        ledgerB.consent.optOut(subject, "email");
        await Promise.all([ledgerA.flush(), ledgerB.flush()]);
        const rows = await a.oke_channel_consent.find({ where: { subject }, limit: 10 });
        expect(rows).toHaveLength(1);
        await ledgerA.reload();
        await ledgerB.reload();
        expect(ledgerA.consent.isOptedOut(subject, "email")).toBe(true);
        expect(ledgerB.consent.isOptedOut(subject, "email")).toBe(true);
      }
      await a.oke_channel_consent.delete({ where: { medium: "email" } });
    });
  },
);
