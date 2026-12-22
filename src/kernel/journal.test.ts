/**
 * Journal lease lifecycle — same SKIP LOCKED + lazy-reclaim law as Signal /
 * Clock, here against the memory store (fake-free, single process).
 */

import { describe, expect, test } from "bun:test";

import { runDurable } from "../elements/clock/durable.ts";
import { flow } from "./flow.ts";
import {
  clearJournalHeartbeats,
  createJournal,
  createMemoryJournalStore,
  hasJournalLease,
  isJournalLeaseBusy,
  isJournalSuspend,
  JOURNAL_DEFAULT_LEASE_MS,
  type JournalSession,
} from "./journal.ts";
import { OkeError } from "./errors.ts";

describe("journal lease (memory store)", () => {
  test("built-in stores expose the lease surface", () => {
    expect(hasJournalLease(createMemoryJournalStore())).toBe(true);
  });

  test("start inserts already holding the lease; persist renews it", async () => {
    let t = 1_000;
    const store = createMemoryJournalStore();
    const journal = createJournal({
      store,
      now: () => t,
      lease: { instanceId: "a", leaseMs: 500 },
    });
    const session = await journal.start("charge", { orderId: "o1" });

    let row = await store.get(session.runId);
    expect(row?.lockedBy).toBe("a");
    expect(row?.leaseExpiresAt).toBe(1_500);

    t = 1_400;
    await session.step("create-intent", () => ({ id: "pi_1" }));
    row = await store.get(session.runId);
    expect(row?.leaseExpiresAt).toBe(1_900);
  });

  test("a live lease blocks a second claimant until expiry", async () => {
    let t = 1_000;
    const store = createMemoryJournalStore();
    const a = createJournal({ store, now: () => t, lease: { instanceId: "a", leaseMs: 200 } });
    const session = await a.start("charge");

    const b = createJournal({ store, now: () => t, lease: { instanceId: "b", leaseMs: 200 } });
    try {
      await b.resume(session.runId);
      expect.unreachable("resume under a live lease must throw");
    } catch (err) {
      expect(isJournalLeaseBusy(err)).toBe(true);
    }

    // After expiry the survivor reclaims lazily.
    t = 1_300;
    const resumed = await b.resume(session.runId);
    expect(resumed.runId).toBe(session.runId);
    expect((await store.get(session.runId))?.lockedBy).toBe("b");
  });

  test("parking a sleep releases the lease; run stays claimable when due", async () => {
    let t = 1_000;
    const store = createMemoryJournalStore();
    const journal = createJournal({
      store,
      now: () => t,
      lease: { instanceId: "a", leaseMs: 30_000 },
    });
    const session = await journal.start("charge");
    try {
      await session.sleep("verify-window", "2m", () => 120_000);
      expect.unreachable("sleep must suspend");
    } catch (err) {
      expect(isJournalSuspend(err)).toBe(true);
    }

    const parked = await store.get(session.runId);
    expect(parked?.status).toBe("sleeping");
    expect(parked?.lockedBy).toBeUndefined();
    expect(parked?.leaseExpiresAt).toBeUndefined();

    // Due → another instance claims + resumes without a lease race.
    t += 121_000;
    const claimed = await store.claimDueSleep!("b", t, JOURNAL_DEFAULT_LEASE_MS);
    expect(claimed?.id).toBe(session.runId);
  });

  test("terminal commit releases the lease", async () => {
    const store = createMemoryJournalStore();
    const journal = createJournal({
      store,
      now: () => 1_000,
      lease: { instanceId: "a", leaseMs: 30_000 },
    });
    const session = await journal.start("charge");
    await session.commit("completed", { output: 42 });

    const row = await store.get(session.runId);
    expect(row?.status).toBe("completed");
    expect(row?.lockedBy).toBeUndefined();
    expect(row?.leaseExpiresAt).toBeUndefined();
  });

  test("crash mid-run: orphan discovery sees the expired lease; replay skips completed steps", async () => {
    let t = 1_000;
    const store = createMemoryJournalStore();
    const calls: string[] = [];
    const a = createJournal({ store, now: () => t, lease: { instanceId: "a", leaseMs: 100 } });
    const session = await a.start("charge");
    await session.step("create-intent", () => {
      calls.push("create-intent");
      return { id: "pi_1" };
    });
    // "Crash": no commit, lease left to expire.

    t = 1_200;
    const orphans = await store.listOrphans!(t);
    expect(orphans.map((r) => r.id)).toEqual([session.runId]);

    const b = createJournal({ store, now: () => t, lease: { instanceId: "b", leaseMs: 100 } });
    const resumed = await b.resume(session.runId);
    const value = await resumed.step("create-intent", () => {
      calls.push("re-run");
      return { id: "pi_2" };
    });
    expect(value).toEqual({ id: "pi_1" });
    expect(calls).toEqual(["create-intent"]);
  });

  test("no lease option → legacy uncoordinated sessions still work", async () => {
    const store = createMemoryJournalStore();
    const journal = createJournal({ store, now: () => 1_000 });
    const session = await journal.start("charge");
    await session.step("s", () => 1);
    expect((await store.get(session.runId))?.lockedBy).toBeUndefined();
    // Resume without lease never throws busy.
    const again = await journal.resume(session.runId);
    expect(await again.step("s", () => 2)).toBe(1);
  });

  test("a stale lease holder cannot append", async () => {
    let t = 1_000;
    const store = createMemoryJournalStore();
    const a = createJournal({
      store,
      now: () => t,
      lease: { instanceId: "a", leaseMs: 100 },
      codeVersion: "v1",
    });
    const session = await a.start("charge");
    await session.step("create-intent", () => ({ id: "pi_1" }));
    t = 1_200;
    const b = createJournal({
      store,
      now: () => t,
      lease: { instanceId: "b", leaseMs: 100 },
      codeVersion: "v1",
    });
    await b.resume(session.runId);
    try {
      await session.step("capture", () => ({ ok: true }));
      expect.unreachable("stale holder must be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(OkeError);
      expect((err as OkeError).code).toBe(1074);
    }
  });

  test("heartbeat extends the lease, and a lost lease does not persist the step", async () => {
    let t = 1_000;
    const store = createMemoryJournalStore();
    const a = createJournal({
      store,
      now: () => t,
      lease: { instanceId: "a", leaseMs: 60 },
      codeVersion: "v1",
    });
    const session = await a.start("charge");
    t = 1_030;
    await Bun.sleep(40);
    expect((await store.get(session.runId))?.leaseExpiresAt).toBe(1_090);
    t = 2_000;
    const b = createJournal({
      store,
      now: () => t,
      lease: { instanceId: "b", leaseMs: 60 },
      codeVersion: "v1",
    });
    await b.resume(session.runId);
    await Bun.sleep(40);
    await expect(session.step("capture", () => 1)).rejects.toBeInstanceOf(OkeError);
    expect((await store.get(session.runId))?.entries ?? []).toHaveLength(0);
    expect((await store.get(session.runId))?.lockedBy).toBe("b");
    clearJournalHeartbeats();
  });

  test("replay throws when the next call does not match the journal", async () => {
    const store = createMemoryJournalStore();
    const journal = createJournal({ store, now: () => 1, codeVersion: "v1" });
    const session = await journal.start("charge");
    await session.step("a", () => 1);
    const resumed = await journal.resume(session.runId);
    try {
      await resumed.step("b", () => 2);
      expect.unreachable("divergent replay must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(OkeError);
      expect((err as OkeError).code).toBe(1075);
    }
  });

  test("a non-JSON journal value is OKE1077", async () => {
    const store = createMemoryJournalStore();
    const session = await createJournal({ store, now: () => 1 }).start("charge");
    try {
      await session.effect("call", "charge", () => 1n);
      expect.unreachable("bigint must not journal");
    } catch (err) {
      expect(err).toBeInstanceOf(OkeError);
      expect((err as OkeError).code).toBe(1077);
    }
  });

  test("a 0.23.1 stamp resumes and is restamped when codeVersion is set", async () => {
    const store = createMemoryJournalStore();
    const started = await createJournal({ store, now: () => 1, codeVersion: "v1" }).start("charge");
    const row = await store.get(started.runId);
    if (row) {
      row.codeVersion = "0.23.1";
      await store.put(row);
    }
    const resumed = await createJournal({ store, now: () => 2, codeVersion: "v9" }).resume(
      started.runId,
    );
    expect(resumed.run.codeVersion).toBe("app:v9");
    expect((await store.get(started.runId))?.status).not.toBe("failed");
  });

  test("resume rejects a run stamped with another code version", async () => {
    const store = createMemoryJournalStore();
    const started = await createJournal({ store, now: () => 1, codeVersion: "v1" }).start("charge");
    try {
      await createJournal({ store, now: () => 2, codeVersion: "v2" }).resume(started.runId);
      expect.unreachable("version skew must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(OkeError);
      expect((err as OkeError).code).toBe(1076);
    }
  });
});

describe("journal fetch snapshot", () => {
  test("a durable flow replays fx.fetch without calling the network again", async () => {
    const store = createMemoryJournalStore();
    let calls = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("hello", { status: 201 });
    }) as unknown as typeof fetch;
    const load = flow("load", {
      durable: true,
      do: async (_input, fx) => {
        const res = await fx.step("load", () => fx.fetch("https://example.com/data"));
        return { status: res.status, text: await res.text() };
      },
    });
    try {
      const first = await runDurable({
        flow: load,
        input: {},
        journalStore: store,
        now: () => 1,
      });
      expect(first).toMatchObject({ status: "completed", output: { status: 201, text: "hello" } });
      expect(calls).toBe(1);
      const row = await store.get(first.runId);
      expect(row?.entries.some((entry) => entry.kind === "step" && entry.name === "load")).toBe(
        true,
      );
      const replay = await createJournal({ store, now: () => 2 }).resume(first.runId);
      const again = await replay.step("load", () => {
        calls += 1;
        return new Response("nope", { status: 500 });
      });
      expect(again).toBeInstanceOf(Response);
      expect(again.status).toBe(201);
      expect(await again.text()).toBe("hello");
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("inStep is per call, not per run", () => {
  test("true inside a step's own async context, false beside it and after it", async () => {
    const session = await createJournal({ store: createMemoryJournalStore(), now: () => 1 }).start(
      "scope",
      {},
    );
    expect(session.inStep()).toBe(false);
    let release!: () => void;
    const parked = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const seen: Record<string, boolean> = {};
    const step = session.step("a", async () => {
      started();
      seen.inside = session.inStep();
      await parked;
      await Promise.resolve();
      seen.afterAwait = session.inStep();
      await session.step("nested", async () => {
        seen.nested = session.inStep();
        return 1;
      });
      return 1;
    });
    await running;
    // The step is mid-flight; a call that does not run inside it is not in it.
    seen.beside = session.inStep();
    release();
    await step;
    seen.after = session.inStep();
    expect(seen).toEqual({
      inside: true,
      afterAwait: true,
      nested: true,
      beside: false,
      after: false,
    });
  });

  test("an effect beside a running step is journaled, one inside it is the step's snapshot", async () => {
    const store = createMemoryJournalStore();
    const session = await createJournal({ store, now: () => 1 }).start("scope", {});
    let release!: () => void;
    const parked = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const step = session.step("a", async () => {
      started();
      await session.effect("fetch", "host:a", () => "inner");
      await parked;
      return 1;
    });
    await running;
    const beside = await session.effect("fetch", "host:b", () => "beside");
    release();
    await step;
    expect(beside).toBe("beside");
    const row = await store.get(session.runId);
    const effects = row?.entries.filter((e) => e.kind === "effect") ?? [];
    expect(effects.map((e) => (e.kind === "effect" ? e.resource : ""))).toEqual(["host:b"]);
  });
});

describe("journal lease: the last write of a session", () => {
  async function takenOver(codeVersion = "v1") {
    let t = 1_000;
    const store = createMemoryJournalStore();
    const holder = (instanceId: string) =>
      createJournal({ store, now: () => t, lease: { instanceId, leaseMs: 100 }, codeVersion });
    const stale = await holder("a").start("charge");
    await stale.step("one", () => 1);
    t = 1_200;
    await holder("b").resume(stale.runId);
    return { store, stale };
  }

  for (const [name, finish] of [
    ["complete", (s: JournalSession) => s.commit("completed", { output: "stale" })],
    ["park", (s: JournalSession) => s.sleep("wait", "1h", () => 3_600_000)],
  ] as const) {
    test(`a stale holder cannot ${name} a run another instance holds`, async () => {
      const { store, stale } = await takenOver();
      await expect(finish(stale)).rejects.toMatchObject({ code: 1074 });
      const row = await store.get(stale.runId);
      expect(row?.status).toBe("running");
      expect(row?.lockedBy).toBe("b");
    });
  }

  test("a run that finishes after the status check is not run again", async () => {
    const store = createMemoryJournalStore();
    let bodies = 0;
    const charge = flow("charge", {
      durable: true,
      do: () => {
        bodies += 1;
        return "ok";
      },
    });
    const first = await runDurable({ flow: charge, input: {}, journalStore: store });
    expect(bodies).toBe(1);
    // A second instance read the run while it was still open, then lost the race.
    const get = store.get.bind(store);
    let reads = 0;
    store.get = async (runId) => {
      const run = await get(runId);
      reads += 1;
      return run && reads === 1 ? { ...run, status: "running" } : run;
    };
    const second = await runDurable({
      flow: charge,
      input: {},
      journalStore: store,
      runId: first.runId,
      lease: { instanceId: "b" },
    });
    expect(second).toMatchObject({ status: "failed", error: "journal: run is already completed" });
    expect(bodies).toBe(1);
    expect((await get(first.runId))?.lockedBy).toBeUndefined();
  });
});
