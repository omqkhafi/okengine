/**
 * A database created by 0.24.1: the tables come only from the old stores'
 * run-time DDL, and the rows from the old stores. The six OKModel stores then
 * connect with a plain client (no harness, no migration, no DDL), read those
 * rows, write more, and the old stores read what they wrote. Skipped without
 * `OKE_TEST_POSTGRES_URL`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connect } from "okmodel/pg/bun";

import {
  postgresDriver,
  closeSharedPostgresClients,
  sharedPostgresClient,
} from "../drivers/postgres.ts";
import { createPostgresInstanceStore } from "../drivers/instances-postgres.ts";
import { createPostgresJournalStore } from "../drivers/journal-postgres.ts";
import { asChannelSql } from "../kernel/boot-bind/channel.ts";
import { openPostgresChannelLedger } from "../elements/channel/sql-ledger.ts";
import { openSqlKvNamespace } from "../elements/store/kv-sql.ts";
import { AgentEventDuplicateSeqError } from "../kernel/agent-event-store.ts";
import { postgresRunsDriver } from "../runs/drivers/postgres.ts";
import type { WideEvent } from "../runs/types.ts";
import { isolatedPostgres, okeTestSchema } from "../tables/test-helpers.ts";
import { createEngineState, type EngineState } from "./index.ts";

/** Its own database: the suite drops and recreates `public`. */
const URL_ = (await isolatedPostgres())?.url;

describe.skipIf(URL_ === undefined)(
  "a 0.24.1 database, read and written by the OKModel stores",
  () => {
    const admin = new Bun.SQL(URL_ ?? "postgres://unused", { max: 1 });
    let client: ReturnType<typeof connect<ReturnType<typeof okeTestSchema>>> | undefined;
    const cleanups: Array<() => Promise<void>> = [];

    /** Drop everything a previous test created. */
    async function reset(): Promise<void> {
      await admin.unsafe("DROP SCHEMA public CASCADE");
      await admin.unsafe("CREATE SCHEMA public");
    }

    /** Connect the OKModel client after the old stores created the tables. */
    function openModel(): EngineState {
      client = connect(URL_!, { schema: okeTestSchema() });
      return createEngineState(client);
    }

    beforeEach(reset);
    afterEach(async () => {
      for (const cleanup of cleanups.splice(0)) await cleanup();
      await client?.close();
      client = undefined;
      await reset();
    });
    afterAll(async () => {
      await admin.close();
      await closeSharedPostgresClients();
    });

    test("oke_instances", async () => {
      const old = await createPostgresInstanceStore({ url: URL_! });
      cleanups.push(async () => void (await old.close?.()));
      await old.upsert({
        id: "old-1",
        startedAt: 1_700_000_000_000,
        heartbeatAt: 1_700_000_000_500,
        leaseExpiresAt: 1_700_000_030_000,
        env: "prod",
        pid: 4242,
      });
      await old.upsert({
        id: "old-2",
        startedAt: 2,
        heartbeatAt: 3,
        leaseExpiresAt: 4,
        env: "dev",
      });

      const model = openModel().instances();
      expect(await model.get("old-1")).toEqual({
        id: "old-1",
        startedAt: 1_700_000_000_000,
        heartbeatAt: 1_700_000_000_500,
        leaseExpiresAt: 1_700_000_030_000,
        env: "prod",
        pid: 4242,
      });
      expect(await model.get("old-2")).toEqual({
        id: "old-2",
        startedAt: 2,
        heartbeatAt: 3,
        leaseExpiresAt: 4,
        env: "dev",
      });
      expect((await model.listAlive(1_700_000_001_000)).map((r) => r.id)).toEqual(["old-1"]);

      await model.upsert({
        id: "new-1",
        startedAt: 10,
        heartbeatAt: 11,
        leaseExpiresAt: 12,
        env: "test",
        pid: 7,
      });
      await model.upsert({
        id: "old-1",
        startedAt: 0,
        heartbeatAt: 1_700_000_005_000,
        leaseExpiresAt: 1_700_000_035_000,
        env: "prod",
      });
      expect(await old.get("new-1")).toEqual({
        id: "new-1",
        startedAt: 10,
        heartbeatAt: 11,
        leaseExpiresAt: 12,
        env: "test",
        pid: 7,
      });
      expect(await old.get("old-1")).toEqual({
        id: "old-1",
        startedAt: 1_700_000_000_000,
        heartbeatAt: 1_700_000_005_000,
        leaseExpiresAt: 1_700_000_035_000,
        env: "prod",
      });
      await model.remove("new-1");
      expect(await old.get("new-1")).toBeUndefined();
      expect((await old.list()).map((r) => r.id).sort()).toEqual(["old-1", "old-2"]);
    });

    test("oke_kv", async () => {
      const conn = await postgresDriver.connect({ url: URL_! });
      cleanups.push(() => conn.close());
      let t = 1_700_000_000_000;
      const old = await openSqlKvNamespace({ conn, namespace: "ns", now: () => t });
      await old.set("obj", { a: 1, nested: [1, "x", null] });
      await old.set("str", "text");
      await old.set("nul", null);
      await old.set("ttl", { live: true }, "1h");
      await old.set("dead", 1, "1s");

      const model = await openModel().kv("ns", () => t);
      expect(await model.get("obj")).toEqual({ a: 1, nested: [1, "x", null] });
      expect(await model.get("str")).toBe("text");
      expect(await model.get("nul")).toBeNull();
      expect(await model.ttlMs("ttl")).toBe(3_600_000);
      expect(await model.list("")).toEqual(["dead", "nul", "obj", "str", "ttl"]);
      t += 2_000;
      expect(await model.get("dead")).toBeUndefined();
      expect(await model.list("")).toEqual(["nul", "obj", "str", "ttl"]);

      await model.set("fresh", { by: "model" });
      await model.set("fresh-null", null);
      await model.set("obj", { replaced: true }, "10s");
      expect(await old.get("fresh")).toEqual({ by: "model" });
      expect(await old.get("fresh-null")).toBeNull();
      expect(await old.get("obj")).toEqual({ replaced: true });
      expect(await old.ttlMs("obj")).toBe(10_000);
      expect(await old.purgeExpired()).toBe(0); // the model's constructor purge already removed `dead`
      expect(await model.delete("str")).toBe(true);
      expect(await old.get("str")).toBeUndefined();
    });

    test("oke_channel_consent / bounce / receipt", async () => {
      const sql = asChannelSql(sharedPostgresClient(URL_!));
      const old = await openPostgresChannelLedger(sql);
      old.consent.optOut("a@example.com", "email");
      old.suppression.addPriorBounce("b@example.com", "email");
      old.receipts.record({
        id: "r1",
        template: "welcome",
        to: "a@example.com",
        medium: "email",
        status: "sent",
        attempts: [],
        at: 1,
        messageId: "pm-1",
      });
      await old.flush();
      // A pre-`message_id` row: `updated_at` takes DEFAULT 0 and `message_id` stays NULL.
      await sql.exec(`INSERT INTO oke_channel_receipt (id, body) VALUES (?, ?)`, [
        "legacy",
        JSON.stringify({
          id: "legacy",
          template: "welcome",
          to: "c@example.com",
          medium: "email",
          status: "sent",
          attempts: [],
          at: 1,
          messageId: "pm-legacy",
        }),
      ]);

      const model = await openModel().channelLedger();
      expect(model.consent.isOptedOut("a@example.com", "email")).toBe(true);
      expect(model.suppression.isSuppressed("b@example.com", "email")).toEqual({
        suppressed: true,
        reason: "prior-bounce",
      });
      expect(model.receipts.byMessageId("pm-1")?.id).toBe("r1");
      expect(model.receipts.byMessageId("pm-legacy")?.id).toBe("legacy");
      // The model ledger backfilled the legacy row's message_id.
      const filled = await sql.query(
        `SELECT message_id, updated_at FROM oke_channel_receipt WHERE id = ?`,
        ["legacy"],
      );
      expect(filled[0]?.message_id).toBe("pm-legacy");
      expect(Number(filled[0]?.updated_at)).toBe(0);

      model.consent.optOut("d@example.com", "sms");
      model.suppression.clear("b@example.com", "email");
      model.receipts.record({
        id: "r2",
        template: "reset",
        to: "d@example.com",
        medium: "sms",
        status: "sent",
        attempts: [],
        at: 2,
        messageId: "pm-2",
      });
      await model.flush();
      const bumped = await model.receipts.updateStatus("pm-1", { status: "hard-bounce", at: 9 });
      expect(bumped?.status).toBe("hard-bounce");
      await model.flush();

      await old.reload();
      expect(old.consent.isOptedOut("d@example.com", "sms")).toBe(true);
      expect(old.suppression.isSuppressed("b@example.com", "email")).toEqual({ suppressed: false });
      expect(old.receipts.byMessageId("pm-2")?.id).toBe("r2");
      expect(old.receipts.byMessageId("pm-1")?.status).toBe("hard-bounce");
      const stamped = await sql.query(`SELECT updated_at FROM oke_channel_receipt WHERE id = ?`, [
        "r2",
      ]);
      expect(Number(stamped[0]?.updated_at)).toBeGreaterThan(1_700_000_000_000);
    });

    test("oke_decision_labels / candidates / drift", async () => {
      const journal = await createPostgresJournalStore({ url: URL_! });
      cleanups.push(() => journal.close());
      const old = journal.decisions!;
      await old.insert(
        {
          decision: "triage",
          question: "team",
          value: { team: "billing" },
          propensity: 0.5,
          reviewer: "ali",
          locale: "ar",
          model: "m1",
          score: 0.9,
          loss: 1,
          raw: { p: [0.1, 0.9] },
          input: { text: "hi" },
          reviewId: "rev-1",
        },
        1_700_000_000_000,
      );
      await old.insert(
        {
          decision: "triage",
          question: "team",
          value: "tech",
          propensity: 1,
          reviewer: "ali",
          tenant: "acme",
        },
        1_700_000_000_100,
      );
      await old.setDrift("triage", { suspended: true, certifiedAt: 1_700_000_000_200 });
      await old.putCandidate("triage", {
        decider: "d",
        model: "m1",
        pinned: false,
        questions: {},
      } as never);

      const model = openModel().decisionLabels();
      const all = await model.list("triage");
      expect(all).toHaveLength(2);
      expect(await model.list("triage", null)).toEqual([
        {
          decision: "triage",
          question: "team",
          value: { team: "billing" },
          propensity: 0.5,
          reviewer: "ali",
          locale: "ar",
          model: "m1",
          score: 0.9,
          loss: 1,
          raw: { p: [0.1, 0.9] },
          input: { text: "hi" },
          reviewId: "rev-1",
          at: 1_700_000_000_000,
        },
      ]);
      expect((await model.list("triage", "acme")).map((l) => l.value)).toEqual(["tech"]);
      expect(await model.drift()).toEqual({
        triage: { suspended: true, certifiedAt: 1_700_000_000_200 },
      });
      expect((await model.getCandidate("triage"))?.model).toBe("m1");
      expect(await model.listCandidates()).toEqual(["triage"]);

      await model.insert(
        {
          decision: "triage",
          question: "urgency",
          value: 3,
          propensity: 1,
          reviewer: "sara",
          reviewId: "rev-2",
        },
        1_700_000_000_300,
      );
      await model.setDrift("ship", { suspended: true, certifiedAt: 5 });
      await model.setDrift("triage", { suspended: false, certifiedAt: 6 });
      await model.putCandidate("ship", {
        decider: "d2",
        model: "m2",
        pinned: true,
        questions: {},
      } as never);
      expect((await old.list("triage")).map((l) => l.question).sort()).toEqual([
        "team",
        "team",
        "urgency",
      ]);
      expect((await old.list("triage")).find((l) => l.question === "urgency")?.reviewId).toBe(
        "rev-2",
      );
      expect(await old.drift()).toEqual({ ship: { suspended: true, certifiedAt: 5 } });
      expect([...(await old.listCandidates())].sort()).toEqual(["ship", "triage"]);
    });

    test("oke_agent_run / oke_agent_event", async () => {
      const journal = await createPostgresJournalStore({ url: URL_! });
      cleanups.push(() => journal.close());
      const old = journal.agentEvents!;
      const header = {
        runId: "run-1",
        threadId: "t",
        tenant: null,
        gates: ["g"],
        userId: "u",
        operatorId: null,
        openedAt: 1_700_000_000_000,
      };
      await old.writeHeader(header);
      await old.append("run-1", { seq: 1, event: { type: "RUN_STARTED", runId: "run-1" } });
      await old.append("run-1", {
        seq: 2,
        event: { type: "CUSTOM", name: "oke.events.truncated" },
      });
      // The journal's lazy wrapper does not forward `now`, so the claim is held from the real clock.
      const claimedAt = Date.now();
      expect(await old.claim("run-1")).toBe(true);

      const model = openModel().agentEvents();
      expect(await model.readHeader("run-1")).toEqual(header);
      expect((await model.read("run-1"))?.rows).toEqual([
        { seq: 1, event: { type: "RUN_STARTED", runId: "run-1" } },
        { seq: 2, event: { type: "CUSTOM", name: "oke.events.truncated" } },
      ]);
      expect(await model.maxSeq("run-1")).toBe(2);
      expect(await model.truncated("run-1")).toBe(true);
      // The old claim is still held; it lapses on the same 30s window.
      expect(await model.claim("run-1", claimedAt + 1_000)).toBe(false);
      expect(await model.claim("run-1", claimedAt + 31_000)).toBe(true);
      await expect(model.append("run-1", { seq: 2, event: {} })).rejects.toBeInstanceOf(
        AgentEventDuplicateSeqError,
      );

      await model.append("run-1", { seq: 3, event: { type: "STEP_STARTED", stepName: "s" } });
      await model.writeHeader({ ...header, finishedAt: 9 });
      expect((await old.readAfter("run-1", 2)).map((r) => r.seq)).toEqual([3]);
      expect((await old.readHeader("run-1"))?.finishedAt).toBe(9);
      await expect(old.append("run-1", { seq: 3, event: {} })).rejects.toBeInstanceOf(
        AgentEventDuplicateSeqError,
      );
      await model.remove("run-1");
      expect(await old.read("run-1")).toBeUndefined();
    });

    test("oke_runs", async () => {
      const raw = new Bun.SQL(URL_!, { max: 2 });
      cleanups.push(() => raw.close());
      const client = {
        async query(sql: string, params: readonly unknown[] = []) {
          return Array.from(await raw.unsafe(sql, [...params])) as Record<string, unknown>[];
        },
        async exec(sql: string, params: readonly unknown[] = []) {
          await raw.unsafe(sql, [...params]);
        },
      };
      const old = await postgresRunsDriver.open({ client });
      const event = (id: string, durationMs: number) =>
        ({
          id,
          flow: "f",
          trigger: "internal",
          plane: "user",
          gates: [],
          cache: "none",
          effects: [],
          logs: [],
          durationMs,
          startedAt: 1_700_000_000_000,
          endedAt: 1_700_000_000_001,
          dimensions: { flow: "f" },
          error: null,
        }) as unknown as WideEvent;
      await old.append(event("e1", 12));
      await old.append(event("e2", 7));

      const model = openModel().runs();
      expect((await model.all()).map((e) => e.id).sort()).toEqual(["e1", "e2"]);
      expect((await model.all()).find((e) => e.id === "e1")).toMatchObject({
        durationMs: 12,
        startedAt: 1_700_000_000_000,
        dimensions: { flow: "f" },
        error: null,
      });
      await model.append(event("e3", 5));
      expect((await old.all()).map((e) => e.id).sort()).toEqual(["e1", "e2", "e3"]);
      const rows = await model.query("SELECT count(*) AS n FROM runs");
      expect(Number(rows[0]?.n)).toBe(3);
    });
  },
);
