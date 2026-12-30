/**
 * Console fleet list — unbound is empty; injected store is a real join.
 */

import { describe, expect, test } from "bun:test";

import { createMemoryCronStore } from "../../elements/clock.ts";
import { createMemoryJournalStore } from "../../kernel/journal.ts";
import { createInstanceRuntime, createMemoryInstanceStore } from "../../kernel/instances.ts";
import { bindHostFleetStores, type HostFleetOpeners } from "./instances.ts";
import { createConsoleState } from "./state.ts";

describe("listInstances", () => {
  test("unbound registry is empty, not alive 0", async () => {
    const prevDatabase = process.env.DATABASE_URL;
    const prevStoreSql = process.env.OKE_STORE_SQL_URL;
    delete process.env.DATABASE_URL;
    delete process.env.OKE_STORE_SQL_URL;
    try {
      const state = createConsoleState({ silentClaim: true });
      const list = await state.listInstances();
      expect(list).toEqual({ kind: "empty" });
    } finally {
      if (prevDatabase === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDatabase;
      if (prevStoreSql === undefined) delete process.env.OKE_STORE_SQL_URL;
      else process.env.OKE_STORE_SQL_URL = prevStoreSql;
    }
  });

  test("injected store returns fleet + lease join", async () => {
    const instanceStore = createMemoryInstanceStore();
    const fleetCronStore = createMemoryCronStore();
    const journalStore = createMemoryJournalStore();
    const now = () => 1_000;
    const rt = createInstanceRuntime({
      instanceId: "inst-a",
      store: instanceStore,
      env: "dev",
      now,
    });
    await rt.heartbeat(1_000);
    await fleetCronStore.put({
      name: "hourly",
      status: "active",
      timezone: "UTC",
      overridable: false,
      leaderInstanceId: "inst-a",
      leaderLeaseUntil: 2_000,
    });
    await journalStore.put({
      id: "run-1",
      flow: "charge",
      status: "running",
      input: {},
      entries: [],
      createdAt: 1,
      updatedAt: 1,
      lockedBy: "inst-a",
      leaseExpiresAt: 2_000,
    });

    const state = createConsoleState({
      silentClaim: true,
      now,
      instanceStore,
      fleetCronStore,
      journalStore,
    });
    const list = await state.listInstances();
    expect(list.kind).toBe("fleet");
    if (list.kind !== "fleet") return;
    expect(list.alive).toBe(1);
    expect(list.instances[0]).toMatchObject({
      id: "inst-a",
      clock: [{ name: "hourly", leaseUntil: 2_000 }],
      journal: [{ runId: "run-1", flow: "charge", leaseUntil: 2_000 }],
    });
  });
});

describe("bindHostFleetStores", () => {
  /** Memory stores behind one microtask each, counting opens; the first cron open fails on demand. */
  function openers(failCrons = 0) {
    const opened = { instances: 0, crons: 0, journal: 0 };
    const fakes: HostFleetOpeners = {
      async instances() {
        opened.instances += 1;
        return createMemoryInstanceStore();
      },
      async crons() {
        opened.crons += 1;
        if (opened.crons <= failCrons) throw new Error("not reachable");
        return createMemoryCronStore();
      },
      async journal() {
        opened.journal += 1;
        return createMemoryJournalStore();
      },
    };
    return { opened, fakes };
  }

  async function withUrl(run: () => Promise<void>): Promise<void> {
    const before = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgres://unused@127.0.0.1:1/none";
    try {
      await run();
    } finally {
      if (before === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = before;
    }
  }

  test("two requests open three stores, not six, and both see all of them", () =>
    withUrl(async () => {
      const { opened, fakes } = openers();
      const state = createConsoleState({ silentClaim: true });
      const seen = await Promise.all(
        [1, 2].map(async () => {
          await bindHostFleetStores(state, fakes);
          return [state.instanceStore, state.fleetCronStore, state.journalStore];
        }),
      );
      expect(opened).toEqual({ instances: 1, crons: 1, journal: 1 });
      expect(seen[0]).not.toContain(null);
      expect(seen[1]).toEqual(seen[0]!);
      await bindHostFleetStores(state, fakes);
      expect(opened.instances).toBe(1);
    }));

  test("a store that fails leaves the registry unbound, and the next request retries", () =>
    withUrl(async () => {
      const { opened, fakes } = openers(1);
      const state = createConsoleState({ silentClaim: true });
      await bindHostFleetStores(state, fakes);
      expect(state.instanceStore).toBeNull();
      await bindHostFleetStores(state, fakes);
      expect(state.instanceStore).not.toBeNull();
      expect(opened).toEqual({ instances: 2, crons: 2, journal: 1 });
    }));

  test("an injected journal is kept and not opened again", () =>
    withUrl(async () => {
      const { opened, fakes } = openers();
      const journalStore = createMemoryJournalStore();
      const state = createConsoleState({ silentClaim: true, journalStore });
      await bindHostFleetStores(state, fakes);
      expect(state.journalStore).toBe(journalStore);
      expect(opened.journal).toBe(0);
    }));
});
