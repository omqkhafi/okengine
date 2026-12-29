/**
 * One database, two implementations of the engine stores: the SQL stores of 0.24.1 and the
 * OKModel stores. The tables come from a migration (`applyEngineTables`), never from a store:
 * neither runs DDL. The SQL stores write rows, the OKModel stores read those rows, write more,
 * and the SQL stores read what they wrote — the journal's leases and fencing, idempotency
 * claims, cron leases included. The JSONB cells of `oke_kv` and
 * `oke_runs` are not shared (see `cli/okmodel/jsonb-cells.ts`). Skipped without
 * `OKE_TEST_POSTGRES_URL`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connect } from "okmodel/pg/bun";

import { closeSharedPostgresClients, sharedPostgresClient } from "../drivers/postgres.ts";
import { createPostgresInstanceStore } from "../drivers/instances-postgres.ts";
import { createPostgresCronStore } from "../drivers/clock-postgres.ts";
import { createPostgresJournalStore } from "../drivers/journal-postgres.ts";
import { asChannelSql } from "../kernel/boot-bind/channel.ts";
import { openPostgresChannelLedger } from "../elements/channel/sql-ledger.ts";
import { AgentEventDuplicateSeqError } from "../kernel/agent-event-store.ts";
import { applyEngineTables, isolatedPostgres, okeTestSchema } from "../tables/test-helpers.ts";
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
      await admin.unsafe("DROP SCHEMA IF EXISTS oke CASCADE");
      await admin.unsafe("CREATE SCHEMA public");
    }

    /** Connect the OKModel client to the migrated database. */
    function openModel(): EngineState {
      client = connect(URL_!, { schema: okeTestSchema() });
      return createEngineState(client);
    }

    let migration: { close(): Promise<void> } | undefined;

    beforeEach(async () => {
      await reset();
      migration = await applyEngineTables(URL_!);
    });
    afterEach(async () => {
      for (const cleanup of cleanups.splice(0)) await cleanup();
      await client?.close();
      client = undefined;
      await migration?.close().catch(() => undefined);
      migration = undefined;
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
      await sql.exec(`INSERT INTO oke.oke_channel_receipt (id, body) VALUES (?, ?)`, [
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
        `SELECT message_id, updated_at FROM oke.oke_channel_receipt WHERE id = ?`,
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
      const stamped = await sql.query(
        `SELECT updated_at FROM oke.oke_channel_receipt WHERE id = ?`,
        ["r2"],
      );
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

    test("oke_journal_runs / oke_journal_entries: leases and fencing hold across the two stores", async () => {
      const old = await createPostgresJournalStore({ url: URL_! });
      cleanups.push(() => old.close());
      await old.put({
        id: "r1",
        flow: "charge",
        input: { amount: 5 },
        status: "running",
        entries: [
          { kind: "step", name: "one", value: { ok: 1 }, at: 10 },
          { kind: "sleep", label: "wait", duration: "1h", wakeAt: 3_600_010, at: 11 },
          { kind: "effect", effectKind: "emit", resource: "order", value: null, at: 12 },
        ],
        createdAt: 1,
        updatedAt: 2,
        tenant: "acme",
      });
      expect(await old.acquireLease("r1", "A", 1_000, 500)).toBe(true);

      const model = openModel().journal();
      const seen = await model.get("r1");
      expect(seen).toEqual(await old.get("r1"));
      expect(seen).toMatchObject({
        id: "r1",
        flow: "charge",
        input: { amount: 5 },
        tenant: "acme",
        lockedBy: "A",
        leaseExpiresAt: 1_500,
        leaseToken: 1,
      });
      expect(seen?.entries.map((entry) => entry.kind)).toEqual(["step", "sleep", "effect"]);

      // The model holder writes under the old holder's token; the old store reads it.
      const fenceA = { lockedBy: "A", leaseToken: 1, now: 1_100 };
      await model.appendEntry("r1", 3, { kind: "step", name: "two", value: 2, at: 13 }, fenceA);
      expect((await old.get("r1"))?.entries).toHaveLength(4);

      // The model reclaims an expired lease and bumps the token; the old holder is fenced.
      expect(await model.acquireLease("r1", "B", 2_000, 500)).toBe(true);
      expect((await old.get("r1"))?.leaseToken).toBe(2);
      await expect(
        old.appendEntry!("r1", 4, { kind: "step", name: "late", value: 0, at: 14 }, fenceA),
      ).rejects.toMatchObject({ name: "OkeError" });
      // And the other way round: the old store reclaims, the model holder is fenced.
      expect(await old.acquireLease("r1", "C", 3_000, 500)).toBe(true);
      await expect(
        model.appendEntry(
          "r1",
          4,
          { kind: "step", name: "late", value: 0, at: 14 },
          { lockedBy: "B", leaseToken: 2, now: 2_100 },
        ),
      ).rejects.toMatchObject({ name: "OkeError" });
      expect((await model.get("r1"))?.entries).toHaveLength(4);
    });

    test("oke_idempotency: claims and stored responses cross the two stores", async () => {
      const journal = await createPostgresJournalStore({ url: URL_! });
      cleanups.push(() => journal.close());
      const old = journal.idempotency!;
      const model = openModel().journal().idempotency;
      const scope = { tenant: "acme", principal: "p1", flow: "pay", key: "k1" };
      const input = (token: string, now: number) => ({
        scope,
        fingerprint: "fp",
        claimToken: token,
        now,
        leaseMs: 30_000,
        ttlMs: 600_000,
      });

      expect((await old.claim(input("old-1", 1_000))).kind).toBe("claimed");
      // The model sees the old claim as in progress, and reads its row.
      expect((await model.claim(input("model-1", 2_000))).kind).toBe("in_progress");
      expect(await model.read(scope)).toMatchObject({
        status: "in_progress",
        claimToken: "old-1",
        fingerprint: "fp",
      });
      // The old holder completes; the model replays the stored response.
      expect(
        await old.complete(scope, "old-1", {
          status: 201,
          contentType: "application/json",
          body: '{"id":1}',
        }),
      ).toBe(true);
      const replay = await model.claim(input("model-2", 3_000));
      expect(replay.kind).toBe("replay");
      expect(replay.kind === "replay" ? replay.row.responseBody : undefined).toBe('{"id":1}');
      expect(replay.kind === "replay" ? replay.row.responseStatus : undefined).toBe(201);

      // The other way: a model claim and completion, replayed by the old store.
      const second = { ...scope, key: "k2" };
      const claimed = await model.claim({ ...input("model-3", 4_000), scope: second });
      expect(claimed.kind).toBe("claimed");
      expect(await model.complete(second, "model-3", { status: 200, body: "done" })).toBe(true);
      const again = await old.claim({ ...input("old-2", 5_000), scope: second });
      expect(again.kind).toBe("replay");
      expect(again.kind === "replay" ? again.row.responseBody : undefined).toBe("done");
    });

    test("oke_crons: a lease taken through one store holds against the other", async () => {
      const old = await createPostgresCronStore({ url: URL_! });
      cleanups.push(() => old.close());
      await old.put({
        name: "nightly",
        effectiveEvery: "1h",
        timezone: "UTC",
        overridable: true,
        status: "active",
        nextRunAt: 5_000,
      });
      const model = openModel().crons();
      expect(await model.get("nightly")).toEqual(await old.get("nightly"));
      expect(await old.acquireLease("nightly", "old-node", 1_000, 500)).toBe(true);
      expect(await model.acquireLease("nightly", "model-node", 1_100, 500)).toBe(false);
      expect((await model.get("nightly"))?.leaderInstanceId).toBe("old-node");
      // Lapsed: the model reclaims it, and the old store is now the one held out.
      expect(await model.acquireLease("nightly", "model-node", 2_000, 500)).toBe(true);
      expect(await old.acquireLease("nightly", "old-node", 2_100, 500)).toBe(false);
      expect((await old.get("nightly"))?.leaderInstanceId).toBe("model-node");
      expect(await old.list()).toEqual(await model.list());
    });
  },
);
