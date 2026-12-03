/**
 * Coalesced agent event log: cap, truncation, and TTL.
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_EVENT_SWEEP_CLAIM_MS,
  AgentEventDuplicateSeqError,
  createFileAgentEventStore,
  createMemoryAgentEventStore,
  createPostgresAgentEventStore,
  type AgentEventStore,
} from "../../kernel/agent-event-store.ts";
import { connectPglite } from "../../drivers/pglite.ts";
import { OkmError } from "okmodel";
import { createModelAgentEventStore } from "../../engine-state/agent-events.ts";
import { engineDb } from "../../engine-state/db.ts";
import { okeModelVariants } from "../../tables/test-helpers.ts";
import {
  AGENT_EVENT_CAP,
  AGENT_EVENT_TTL_MS,
  AGENT_EVENTS_GAP,
  createMemoryAgentEventLog,
  setAgentEventLog,
  sweepInstalledAgentEvents,
} from "./run-events.ts";

const header = {
  runId: "r1",
  threadId: "t1",
  tenant: null,
  gates: [] as string[],
  userId: null,
  operatorId: null,
};

/** One SQL-backed agent event store under test, and how to release it. */
interface SqlStoreImpl {
  readonly name: string;
  open(): Promise<{ readonly store: AgentEventStore; close(): Promise<void> }>;
}

/**
 * The postgres-shaped implementations: the SQL store on PGlite (legacy), and the
 * OKModel store on PGlite and, when `OKE_TEST_POSTGRES_URL` is set, real PostgreSQL.
 */
const sqlImpls: readonly SqlStoreImpl[] = [
  {
    name: "legacy sql (pglite)",
    async open() {
      const sql = await connectPglite({ url: "memory://" });
      return { store: await createPostgresAgentEventStore(sql), close: () => sql.close() };
    },
  },
  ...okeModelVariants().map((variant): SqlStoreImpl => ({
    name: `okmodel (${variant.name})`,
    async open() {
      const harness = await variant.open();
      return {
        store: createModelAgentEventStore(engineDb(harness.db)),
        close: () => harness.close(),
      };
    },
  })),
];

describe("agent event log", () => {
  test("the default cap is 5000 rows", () => {
    expect(AGENT_EVENT_CAP).toBe(5_000);
  });

  test("coalesces text deltas and keeps structural events", async () => {
    const log = createMemoryAgentEventLog();
    await log.open({
      runId: "r1",
      threadId: "t1",
      tenant: null,
      gates: [],
      userId: null,
      operatorId: null,
    });
    await log.append("r1", { type: "TEXT_MESSAGE_START", messageId: "m-1", role: "assistant" }, 0);
    await log.append("r1", { type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "Hel" }, 0);
    await log.append("r1", { type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "lo" }, 0);
    await log.append("r1", { type: "TEXT_MESSAGE_END", messageId: "m-1" }, 50);
    const rows = await log.read("r1", 0);
    const content = rows.find((row) => row.event.type === "TEXT_MESSAGE_CONTENT");
    expect(content?.event).toMatchObject({ delta: "Hello" });
    expect(rows.some((row) => row.event.type === "TEXT_MESSAGE_END")).toBe(true);
  });

  test("at the cap, deltas stop and structural events stay", async () => {
    const log = createMemoryAgentEventLog(undefined, { cap: 3 });
    await log.open({
      runId: "r1",
      threadId: "t1",
      tenant: null,
      gates: [],
      userId: null,
      operatorId: null,
    });
    for (let i = 0; i < 3; i++) {
      await log.append("r1", { type: "STEP_STARTED", stepName: `step-${i}` }, i);
    }
    await log.append("r1", { type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "x" }, 1_000);
    await log.flush("r1", 1_000);
    await log.append("r1", { type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "y" }, 1_000);
    await log.append("r1", { type: "STEP_STARTED", stepName: "after" }, 1_001);
    await log.append(
      "r1",
      {
        type: "RUN_FINISHED",
        threadId: "t1",
        runId: "r1",
        outcome: {
          type: "interrupt",
          interrupts: [{ id: "ap-1", reason: "approval" }],
        },
      },
      1_002,
    );
    await log.append(
      "r1",
      {
        type: "RUN_FINISHED",
        threadId: "t1",
        runId: "r1",
        result: { cost: 0, stopReason: "completed", output: "ok" },
      },
      1_003,
    );
    const rows = await log.read("r1", 0);
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rows.filter((row) => row.event.type === "CUSTOM")).toHaveLength(1);
    expect(rows.some((row) => row.event.type === "TEXT_MESSAGE_CONTENT")).toBe(false);
    expect(
      rows.some((row) => row.event.type === "STEP_STARTED" && row.event.stepName === "after"),
    ).toBe(true);
    expect(rows.at(-2)?.event.type).toBe("RUN_FINISHED");
    expect(rows.at(-1)?.event.type).toBe("RUN_FINISHED");
  });

  test("sweep deletes a finished run after the TTL", async () => {
    const log = createMemoryAgentEventLog();
    await log.open({
      runId: "r1",
      threadId: "t1",
      tenant: null,
      gates: [],
      userId: null,
      operatorId: null,
    });
    await log.append(
      "r1",
      {
        type: "RUN_FINISHED",
        threadId: "t1",
        runId: "r1",
        result: { cost: 0, stopReason: "completed" },
      },
      10,
    );
    expect(await log.sweep(10 + AGENT_EVENT_TTL_MS - 1)).toBe(0);
    expect(await log.header("r1")).toBeDefined();
    expect(await log.sweep(10 + AGENT_EVENT_TTL_MS)).toBe(1);
    expect(await log.header("r1")).toBeUndefined();
  });

  test("sweepInstalledAgentEvents runs the scheduler hook", async () => {
    const log = createMemoryAgentEventLog();
    setAgentEventLog(log);
    await log.open({
      runId: "r1",
      threadId: "t1",
      tenant: null,
      gates: [],
      userId: null,
      operatorId: null,
    });
    await log.append("r1", { type: "RUN_ERROR", message: "nope", code: "Error" }, 10);
    expect((await log.header("r1"))?.finishedAt).toBe(10);
    expect(await sweepInstalledAgentEvents(10 + AGENT_EVENT_TTL_MS)).toBe(1);
    setAgentEventLog(undefined);
  });

  test("100 aborted follows leave no listeners", async () => {
    const log = createMemoryAgentEventLog();
    await log.open({
      runId: "r1",
      threadId: "t1",
      tenant: null,
      gates: [],
      userId: null,
      operatorId: null,
    });
    const controllers = Array.from({ length: 100 }, () => new AbortController());
    const iters = controllers.map((controller) =>
      log.subscribe("r1", 0, controller.signal)[Symbol.asyncIterator](),
    );
    for (const controller of controllers) controller.abort();
    await Promise.all(iters.map((iter) => iter.next()));
    expect(log.listenerCount("r1")).toBe(0);
  });

  test("a restarted log resumes the next seq from the store", async () => {
    const store = createMemoryAgentEventStore();
    const first = createMemoryAgentEventLog(store);
    await first.open({
      runId: "r1",
      threadId: "t1",
      tenant: null,
      gates: [],
      userId: null,
      operatorId: null,
    });
    await first.append("r1", { type: "RUN_STARTED", threadId: "t1", runId: "r1" }, 1);
    const second = createMemoryAgentEventLog(store);
    await second.open({
      runId: "r1",
      threadId: "t1",
      tenant: null,
      gates: [],
      userId: null,
      operatorId: null,
    });
    const seq = await second.append(
      "r1",
      {
        type: "RUN_FINISHED",
        threadId: "t1",
        runId: "r1",
        result: { cost: 0, stopReason: "completed" },
      },
      2,
    );
    expect(seq).toBe(2);
    expect((await second.read("r1", 0)).map((row) => row.seq)).toEqual([1, 2]);
  });

  test("sweep reads the store, and an abandoned run is closed then removed", async () => {
    const store = createMemoryAgentEventStore();
    const first = createMemoryAgentEventLog(store);
    await first.open({
      runId: "done",
      threadId: "t1",
      tenant: null,
      gates: [],
      userId: null,
      operatorId: null,
    });
    await first.append(
      "done",
      {
        type: "RUN_FINISHED",
        threadId: "t1",
        runId: "done",
        result: { cost: 0, stopReason: "completed" },
      },
      10,
    );
    await first.open({
      runId: "stuck",
      threadId: "t1",
      tenant: null,
      gates: [],
      userId: null,
      operatorId: null,
      openedAt: 10,
    });
    const second = createMemoryAgentEventLog(store, { maxAgeMs: 50 });
    expect(second.listenerCount("done")).toBe(0);
    expect(await second.sweep(10 + AGENT_EVENT_TTL_MS, AGENT_EVENT_TTL_MS, 50)).toBe(2);
    expect(await second.header("done")).toBeUndefined();
    expect(await second.header("stuck")).toBeUndefined();
  });

  test("a duplicate seq is an error", async () => {
    const store = createMemoryAgentEventStore();
    await store.writeHeader(header);
    await store.append("r1", { seq: 1, event: { type: "RUN_STARTED" } });
    await expect(
      store.append("r1", { seq: 1, event: { type: "RUN_STARTED" } }),
    ).rejects.toBeInstanceOf(AgentEventDuplicateSeqError);
  });

  test("a file store appends JSONL under a write lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oke-events-"));
    const store = createFileAgentEventStore(dir);
    const log = createMemoryAgentEventLog(store);
    await log.open(header);
    await Promise.all([
      log.append("r1", { type: "STEP_STARTED", stepName: "a" }, 1),
      log.append("r1", { type: "STEP_STARTED", stepName: "b" }, 2),
    ]);
    const text = await Bun.file(join(dir, `${encodeURIComponent("r1")}.jsonl`)).text();
    const lines = text.trim().split("\n");
    expect(lines[0]).toContain('"kind":"header"');
    expect(lines.filter((line) => line.includes('"kind":"row"'))).toHaveLength(2);
    expect((await log.read("r1", 0)).map((row) => row.seq)).toEqual([1, 2]);
  });

  test("park on A, resume on B, resume on A stores each event once", async () => {
    const store = createMemoryAgentEventStore();
    const a = createMemoryAgentEventLog(store);
    const b = createMemoryAgentEventLog(store);
    await a.open(header);
    await a.append("r1", { type: "RUN_STARTED", threadId: "t1", runId: "r1" }, 1);
    await a.append(
      "r1",
      {
        type: "RUN_FINISHED",
        threadId: "t1",
        runId: "r1",
        outcome: { type: "interrupt", interrupts: [{ id: "ap-1", reason: "approval" }] },
      },
      2,
    );
    await b.open(header);
    await b.append("r1", { type: "STEP_STARTED", stepName: "on-b" }, 3);
    await a.open(header);
    await a.append("r1", { type: "STEP_STARTED", stepName: "on-a" }, 4);
    const rows = await store.read("r1");
    expect(rows?.rows.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expect(new Set(rows?.rows.map((row) => row.seq)).size).toBe(4);
  });

  test("a new log keeps the truncation marker and drops later deltas", async () => {
    const store = createMemoryAgentEventStore();
    const first = createMemoryAgentEventLog(store, { cap: 2 });
    await first.open(header);
    await first.append("r1", { type: "STEP_STARTED", stepName: "a" }, 1);
    await first.append("r1", { type: "STEP_STARTED", stepName: "b" }, 2);
    await first.append("r1", { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "x" }, 1_000);
    await first.flush("r1", 1_000);
    const second = createMemoryAgentEventLog(store, { cap: 2 });
    await second.open(header);
    const seq = await second.append(
      "r1",
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "y" },
      2_000,
    );
    await second.flush("r1", 2_000);
    expect(seq).toBeUndefined();
    const rows = await second.read("r1", 0);
    expect(rows.some((row) => row.event.type === "TEXT_MESSAGE_CONTENT")).toBe(false);
    expect(rows.filter((row) => row.event.type === "CUSTOM")).toHaveLength(1);
  });

  test("two sweeps close an abandoned run once and a duplicate seq is not thrown", async () => {
    const store = createMemoryAgentEventStore();
    const opener = createMemoryAgentEventLog(store);
    await opener.open({ ...header, openedAt: 1 });
    const a = createMemoryAgentEventLog(store, { maxAgeMs: 10 });
    const b = createMemoryAgentEventLog(store, { maxAgeMs: 10 });
    const removed = await Promise.all([
      a.sweep(100, AGENT_EVENT_TTL_MS, 10),
      b.sweep(100, AGENT_EVENT_TTL_MS, 10),
    ]);
    expect(removed.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(await store.read("r1")).toBeUndefined();
    await expect(b.sweep(100, AGENT_EVENT_TTL_MS, 10)).resolves.toBe(0);
  });

  test("a failed store write retries once, then the next stored row is a gap", async () => {
    const inner = createMemoryAgentEventStore();
    let failures = 2;
    const store: AgentEventStore = {
      ...inner,
      async append(runId, row) {
        if (failures > 0) {
          failures -= 1;
          throw new Error("store write failed");
        }
        await inner.append(runId, row);
      },
    };
    const log = createMemoryAgentEventLog(store);
    await log.open(header);
    expect(await log.append("r1", { type: "STEP_STARTED", stepName: "lost" }, 1)).toBeUndefined();
    expect(await inner.maxSeq("r1")).toBe(0);
    await log.append("r1", { type: "STEP_STARTED", stepName: "kept" }, 2);
    const rows = await inner.read("r1");
    expect(rows?.rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(rows?.rows[0]?.event).toMatchObject({ type: "CUSTOM", name: AGENT_EVENTS_GAP });
    expect(rows?.rows[1]?.event).toMatchObject({ type: "STEP_STARTED", stepName: "kept" });
  });

  test("a sweep claim expires so another instance can reclaim the run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oke-events-claim-"));
    const stores: AgentEventStore[] = [
      createMemoryAgentEventStore(),
      createFileAgentEventStore(dir),
    ];
    for (const store of stores) {
      await store.writeHeader({ ...header, openedAt: 1 });
      expect(await store.claim("r1", 1_000)).toBe(true);
      expect(await store.claim("r1", 1_000 + AGENT_EVENT_SWEEP_CLAIM_MS - 1)).toBe(false);
      expect(await store.claim("r1", 1_000 + AGENT_EVENT_SWEEP_CLAIM_MS)).toBe(true);
      await store.remove("r1");
    }
  });
});

for (const impl of sqlImpls) {
  describe(`agent event store on SQL — ${impl.name}`, () => {
    /** Run a case on a fresh database. */
    async function withStore(run: (store: AgentEventStore) => Promise<void>): Promise<void> {
      const { store, close } = await impl.open();
      try {
        await run(store);
      } finally {
        await close();
      }
    }

    test("stores interleaved emits in call order", () =>
      withStore(async (store) => {
        const log = createMemoryAgentEventLog(store);
        await log.open(header);
        const names: string[] = [];
        const writes = [];
        for (let i = 0; i < 20; i++) {
          const stepName = i % 2 === 0 ? `a-${i}` : `b-${i}`;
          names.push(stepName);
          writes.push(log.append("r1", { type: "STEP_STARTED", stepName }, i));
        }
        await Promise.all(writes);
        const rows = await log.read("r1", 0);
        expect(
          rows.map((row) => (row.event.type === "STEP_STARTED" ? row.event.stepName : "")),
        ).toEqual(names);
        expect(rows.map((row) => row.seq)).toEqual(names.map((_, index) => index + 1));
      }));

    test("resume on another log continues seq without rewriting", () =>
      withStore(async (store) => {
        const first = createMemoryAgentEventLog(store);
        await first.open(header);
        await first.append("r1", { type: "RUN_STARTED", threadId: "t1", runId: "r1" }, 1);
        await first.append(
          "r1",
          {
            type: "RUN_FINISHED",
            threadId: "t1",
            runId: "r1",
            outcome: { type: "interrupt", interrupts: [{ id: "ap-1", reason: "approval" }] },
          },
          2,
        );
        const second = createMemoryAgentEventLog(store);
        await second.open(header);
        await second.append("r1", { type: "STEP_STARTED", stepName: "after" }, 3);
        await second.append(
          "r1",
          {
            type: "RUN_FINISHED",
            threadId: "t1",
            runId: "r1",
            result: { cost: 0, stopReason: "completed" },
          },
          4,
        );
        const rows = await store.read("r1");
        expect(rows?.rows.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
        expect(new Set(rows?.rows.map((row) => row.seq)).size).toBe(4);
      }));

    test("a sweep claim expires so another instance can reclaim the run", () =>
      withStore(async (store) => {
        await store.writeHeader({ ...header, openedAt: 1 });
        expect(await store.claim("r1", 1_000)).toBe(true);
        expect(await store.claim("r1", 1_000 + AGENT_EVENT_SWEEP_CLAIM_MS - 1)).toBe(false);
        expect(await store.claim("r1", 1_000 + AGENT_EVENT_SWEEP_CLAIM_MS)).toBe(true);
        await store.remove("r1");
        expect(await store.claim("r1", 1_000)).toBe(false);
      }));

    test("truncation matches the stored event type, not a payload string", () =>
      withStore(async (store) => {
        const log = createMemoryAgentEventLog(store);
        await log.open(header);
        await log.append(
          "r1",
          { type: "CUSTOM", name: "note", value: { text: "oke.events.truncated" } },
          1,
        );
        expect(await store.truncated("r1")).toBe(false);
        const capped = createMemoryAgentEventLog(store, { cap: 1 });
        await capped.open(header);
        await capped.append("r1", { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "x" }, 2);
        await capped.flush("r1", 2);
        expect(await store.truncated("r1")).toBe(true);
      }));

    test("a repeated seq throws AgentEventDuplicateSeqError and keeps the first row", () =>
      withStore(async (store) => {
        await store.writeHeader(header);
        await store.append("r1", { seq: 1, event: { type: "RUN_STARTED" } });
        await expect(
          store.append("r1", { seq: 1, event: { type: "STEP_STARTED" } }),
        ).rejects.toBeInstanceOf(AgentEventDuplicateSeqError);
        expect((await store.read("r1"))?.rows).toEqual([
          { seq: 1, event: { type: "RUN_STARTED" } },
        ]);
      }));

    test("maxSeq is 0 for an empty run, rows read in order, headers list, remove drops both", () =>
      withStore(async (store) => {
        expect(await store.maxSeq("none")).toBe(0);
        expect(await store.read("none")).toBeUndefined();
        expect(await store.readHeader("none")).toBeUndefined();
        await store.writeHeader(header);
        await store.writeHeader({ ...header, runId: "r2", threadId: "t2" });
        await store.append("r1", { seq: 3, event: { type: "C" } });
        await store.append("r1", { seq: 1, event: { type: "A" } });
        await store.append("r1", { seq: 2, event: { type: "B" } });
        expect(await store.maxSeq("r1")).toBe(3);
        expect((await store.readAfter("r1", 1)).map((row) => row.seq)).toEqual([2, 3]);
        expect(
          (await store.listHeaders()).map((h) => h.runId).sort((a, b) => a.localeCompare(b)),
        ).toEqual(["r1", "r2"]);
        await store.remove("r1");
        expect(await store.read("r1")).toBeUndefined();
        expect(await store.maxSeq("r1")).toBe(0);
        expect((await store.listHeaders()).map((h) => h.runId)).toEqual(["r2"]);
      }));

    test("rewriting a header keeps the stored rows and the sweep claim", () =>
      withStore(async (store) => {
        await store.writeHeader({ ...header, openedAt: 1 });
        await store.append("r1", { seq: 1, event: { type: "A" } });
        expect(await store.claim("r1", 10)).toBe(true);
        await store.writeHeader({ ...header, openedAt: 2, finishedAt: 5 });
        expect((await store.readHeader("r1"))?.finishedAt).toBe(5);
        expect((await store.readAfter("r1", 0)).map((row) => row.seq)).toEqual([1]);
        expect(await store.claim("r1", 11)).toBe(false);
      }));
  });
}

describe("agent event store on OKModel — database errors", () => {
  test("a non-unique failure surfaces through asDriverError, not as a duplicate seq", async () => {
    for (const variant of okeModelVariants()) {
      const harness = await variant.open();
      try {
        const store = createModelAgentEventStore(engineDb(harness.db));
        // event is NOT NULL: a null event violates it (23502), not the primary key.
        const failure = await store.append("r1", { seq: 1, event: undefined }).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeDefined();
        expect(failure).not.toBeInstanceOf(AgentEventDuplicateSeqError);
        // JSON.stringify(undefined) is undefined, so the column gets null.
        expect((failure as { code?: string }).code).toBe("23502");
        expect((failure as Error).cause).toBeInstanceOf(OkmError);
      } finally {
        await harness.close();
      }
    }
  });
});
