/**
 * Binders pick the engine's OKModel store when a `store.sql` schema carries the
 * engine tables, and keep their own path when none does.
 *
 * The source is the store runtime's `engineModel()`; here it answers with the
 * `okmodel/testing` client. Each case runs on PGlite and, when
 * `OKE_TEST_POSTGRES_URL` is set, on real PostgreSQL.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clock } from "../../elements/clock/declare.ts";
import { EngineStateSelectionError } from "../../elements/store/engine-model.ts";
import { okeModelVariants } from "../../tables/test-helpers.ts";
import type { InstanceStore } from "../instances.ts";
import { bindChannel } from "./channel.ts";
import { bindClock } from "./clock.ts";
import { engineStateOf } from "./engine-state.ts";
import { bindInstances } from "./instances.ts";
import { bindJournal } from "./journal.ts";
import { bindRuns } from "./runs.ts";
import { bindSignal } from "./signal.ts";
import { createPostgresSignalFake } from "../../drivers/signal-postgres.ts";
import { signal } from "../../elements/signal/declare.ts";

const savedUrl = {
  DATABASE_URL: process.env.DATABASE_URL,
  OKE_STORE_SQL_URL: process.env.OKE_STORE_SQL_URL,
};

beforeEach(() => {
  delete process.env.DATABASE_URL;
  delete process.env.OKE_STORE_SQL_URL;
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedUrl)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const noEngine = { engineModel: async () => undefined };
const consoleEmail = { config: { drivers: { channel: { email: { dev: "console" } } } } } as never;

const wideEvent = (id: string) =>
  ({
    id,
    flow: "f",
    trigger: "internal",
    plane: "user",
    gates: [],
    cache: "none",
    effects: [],
    logs: [],
    durationMs: 1,
    startedAt: 1,
    endedAt: 2,
    dimensions: { flow: "f" },
    error: null,
  }) as never;

describe("engineStateOf", () => {
  test("no source, or a source that selected nothing, gives nothing", async () => {
    expect(await engineStateOf(undefined)).toBeUndefined();
    expect(await engineStateOf({})).toBeUndefined();
    expect(await engineStateOf(noEngine)).toBeUndefined();
  });

  test("a selection failure is not swallowed", async () => {
    const source = {
      engineModel: async () => {
        throw new EngineStateSelectionError(["a", "b"]);
      },
    };
    await expect(engineStateOf(source)).rejects.toBeInstanceOf(EngineStateSelectionError);
  });
});

for (const variant of okeModelVariants()) {
  describe(`boot binders on the engine client — ${variant.name}`, () => {
    test("instances: the fleet registry heartbeats into oke_instances", async () => {
      const harness = await variant.open();
      try {
        const source = { engineModel: async () => harness.db };
        const bound = await bindInstances({}, "dev", "inst-1", () => 5_000, source);
        expect(bound).toBeDefined();
        const rows = await harness.db.oke_instances.find({ limit: 10 });
        expect(rows.map((row) => row.id)).toEqual(["inst-1"]);
        expect(bound?.instances.store.kind).toBe("postgres");
      } finally {
        await harness.close();
      }
    });

    test("instances: `test` stays off and an injected store wins", async () => {
      const harness = await variant.open();
      try {
        const source = { engineModel: async () => harness.db };
        expect(await bindInstances({}, "test", "inst-1", () => 5_000, source)).toBeUndefined();
        const injected = {
          kind: "memory",
          upsert: async () => {},
          get: async () => undefined,
          list: async () => [],
          listAlive: async () => [],
          remove: async () => {},
        } as InstanceStore;
        const bound = await bindInstances(
          { instanceStore: injected },
          "dev",
          "inst-2",
          () => 5_000,
          source,
        );
        expect(bound?.instances.store).toBe(injected);
        expect(await harness.db.oke_instances.count()).toBe(0);
      } finally {
        await harness.close();
      }
    });

    test("instances: no engine store and no URL binds nothing, as before", async () => {
      expect(await bindInstances({}, "dev", "inst-1", () => 5_000, noEngine)).toBeUndefined();
    });

    test("channel: consent lands in oke_channel_consent and reloads on another ledger", async () => {
      const harness = await variant.open();
      try {
        const source = { engineModel: async () => harness.db };
        const channel = await bindChannel(consoleEmail, "dev", () => 1, false, source);
        channel.suppression.optOut("a@b.c", "email");
        await (channel.receipts as { flush?: () => Promise<void> }).flush?.();
        const rows = await harness.db.oke_channel_consent.find({ limit: 10 });
        expect(rows.map((row) => [row.subject, row.medium])).toEqual([["a@b.c", "email"]]);

        const other = await bindChannel(consoleEmail, "dev", () => 1, false, source);
        expect(other.suppression.isSuppressed("a@b.c", "email")).toEqual({
          suppressed: true,
          reason: "opted-out",
        });
        expect(typeof other.refresh).toBe("function");
      } finally {
        await harness.close();
      }
    });

    test("channel: `test` keeps the in-memory ledger", async () => {
      const harness = await variant.open();
      try {
        const source = { engineModel: async () => harness.db };
        const channel = await bindChannel({}, "test", () => 1, false, source);
        channel.suppression.optOut("a@b.c", "email");
        expect(await harness.db.oke_channel_consent.count()).toBe(0);
        expect(channel.refresh).toBeUndefined();
      } finally {
        await harness.close();
      }
    });

    test("journal: labels and agent events move to the engine tables on every driver", async () => {
      const harness = await variant.open();
      try {
        const source = { engineModel: async () => harness.db };
        const { journal } = await bindJournal(
          { config: { drivers: { journal: { dev: "memory" } } } } as never,
          "dev",
          source,
        );
        expect(journal.driverId).toBe("memory");
        await journal.store.decisions!.insert(
          { decision: "triage", question: "team", value: "billing", propensity: 1, reviewer: "a" },
          10,
        );
        await journal.store.agentEvents!.writeHeader({
          runId: "run-1",
          threadId: "t",
          tenant: null,
          gates: [],
          userId: null,
          operatorId: null,
        });
        await journal.store.agentEvents!.append("run-1", {
          seq: 1,
          event: { type: "RUN_STARTED" },
        });
        expect(await harness.db.oke_decision_labels.count()).toBe(1);
        expect(await harness.db.oke_agent_run.count()).toBe(1);
        expect(await harness.db.oke_agent_event.count()).toBe(1);
      } finally {
        await harness.close();
      }
    });

    test("journal: the postgres driver is the OKModel journal, runs and idempotency included", async () => {
      const harness = await variant.open();
      try {
        const source = { engineModel: async () => harness.db };
        const { journal } = await bindJournal(
          { config: { drivers: { journal: { dev: "postgres" } } } } as never,
          "dev",
          source,
        );
        expect(journal.driverId).toBe("postgres");
        const store = journal.store;
        await store.put({
          id: "run-1",
          flow: "charge",
          input: { n: 1 },
          status: "running",
          entries: [{ kind: "step", name: "a", value: 1, at: 2 }],
          createdAt: 1,
          updatedAt: 2,
        });
        expect(await store.acquireLease!("run-1", "inst", 100, 50)).toBe(true);
        expect((await store.get("run-1"))?.lockedBy).toBe("inst");
        const scope = { tenant: "", principal: "p", flow: "charge", key: "k" };
        const claim = await store.idempotency!.claim({
          scope,
          fingerprint: "f",
          claimToken: "t",
          now: 1,
          leaseMs: 10,
          ttlMs: 100,
        });
        expect(claim.kind).toBe("claimed");
        expect(await harness.db.oke_journal_runs.count()).toBe(1);
        expect(await harness.db.oke_journal_entries.count()).toBe(1);
        expect(await harness.db.oke_idempotency.count()).toBe(1);
      } finally {
        await harness.close();
      }
    });

    test("journal: the postgres driver with no engine store and no URL still fails", async () => {
      await expect(
        bindJournal(
          { config: { drivers: { journal: { dev: "postgres" } } } } as never,
          "dev",
          noEngine,
        ),
      ).rejects.toThrow('journal driver "postgres" needs DATABASE_URL');
    });

    test("clock: the postgres driver keeps its schedules and lease in oke_crons", async () => {
      const harness = await variant.open();
      try {
        const source = { engineModel: async () => harness.db };
        const bound = await bindClock(
          {
            instanceId: "inst-clock",
            clocks: [clock("nightly", { every: "1h" })],
            config: { drivers: { clock: { dev: "postgres" } } },
          } as never,
          "dev",
          () => 10_000,
          undefined,
          source,
        );
        try {
          const rows = await harness.db.oke_crons.find({ limit: 10 });
          expect(rows.map((row) => [row.name, row.status])).toEqual([["nightly", "active"]]);
          bound.clock.onCron("nightly", () => {});
          expect(await bound.clock.runNow("nightly")).toBe(true);
          const leased = await harness.db.oke_crons.one({ where: { name: "nightly" } });
          expect(leased?.lockedBy).toBe("inst-clock");
        } finally {
          bound.clock.stopWakes?.();
        }
      } finally {
        await harness.close();
      }
    });

    test("clock: the postgres driver with no engine store and no URL still fails", async () => {
      await expect(
        bindClock(
          { config: { drivers: { clock: { dev: "postgres" } } } } as never,
          "dev",
          () => 1,
          undefined,
          noEngine,
        ),
      ).rejects.toThrow('clock driver "postgres" needs DATABASE_URL');
    });

    test("signal: the postgres driver keeps its queue in oke_signal_messages", async () => {
      const harness = await variant.open();
      try {
        const source = { engineModel: async () => harness.db };
        const runtime = await bindSignal(
          {
            instanceId: "inst-signal",
            signals: [signal.once("order-placed", { optional: true })],
            config: { drivers: { signal: { dev: "postgres" } } },
          } as never,
          "dev",
          () => 10_000,
          false,
          source,
        );
        try {
          const got: unknown[] = [];
          await runtime.bus!.subscribe("order-placed", "c1", async (m) => {
            got.push(m.payload);
          });
          await runtime.emit("order-placed", { id: 1 });
          await runtime.bus!.drain();
          expect(got).toEqual([{ id: 1 }]);
          const rows = await harness.db.oke_signal_messages.find({ limit: 10 });
          expect(rows.map((row) => [row.signal, row.status, row.delivery])).toEqual([
            ["order-placed", "delivered", "once"],
          ]);
        } finally {
          await runtime.bus?.close();
        }
      } finally {
        await harness.close();
      }
    });

    test("signal: an injected SQL client keeps the driver's own path", async () => {
      const harness = await variant.open();
      try {
        const source = { engineModel: async () => harness.db };
        const fake = createPostgresSignalFake();
        const runtime = await bindSignal(
          {
            signals: [signal.once("order-placed", { optional: true })],
            config: { drivers: { signal: { dev: "postgres" } } },
            clients: { signalSql: fake },
          } as never,
          "dev",
          () => 10_000,
          false,
          source,
        );
        try {
          await runtime.emit("order-placed", { id: 1 });
          expect(await harness.db.oke_signal_messages.find({ limit: 10 })).toEqual([]);
          expect((await runtime.bus!.inspect("order-placed"))[0]?.pending).toBe(1);
        } finally {
          await runtime.bus?.close();
        }
      } finally {
        await harness.close();
      }
    });

    test("signal: the postgres driver with no engine store and no URL still fails", async () => {
      await expect(
        bindSignal(
          { config: { drivers: { signal: { dev: "postgres" } } } } as never,
          "dev",
          () => 1,
          false,
          noEngine,
        ),
      ).rejects.toThrow('signal driver "postgres" needs DATABASE_URL');
    });

    test("signal: two stores carrying the engine tables stop the start", async () => {
      const twoStores = {
        engineModel: async () => {
          throw new EngineStateSelectionError(["main", "audit"]);
        },
      };
      await expect(
        bindSignal(
          { config: { drivers: { signal: { dev: "postgres" } } } } as never,
          "dev",
          () => 1,
          false,
          twoStores,
        ),
      ).rejects.toBeInstanceOf(EngineStateSelectionError);
    });

    test("journal: without an engine store the memory journal keeps its own stores", async () => {
      const harness = await variant.open();
      try {
        const { journal } = await bindJournal(
          { config: { drivers: { journal: { dev: "memory" } } } } as never,
          "dev",
          noEngine,
        );
        await journal.store.decisions!.insert(
          { decision: "triage", question: "team", value: "billing", propensity: 1, reviewer: "a" },
          10,
        );
        expect(await harness.db.oke_decision_labels.count()).toBe(0);
      } finally {
        await harness.close();
      }
    });

    test("runs: the postgres driver stores wide events in oke_runs", async () => {
      const harness = await variant.open();
      try {
        const source = { engineModel: async () => harness.db };
        const runs = await bindRuns(
          { config: { drivers: { runs: { dev: "postgres" } } } } as never,
          "dev",
          undefined,
          source,
        );
        await runs.append(wideEvent("e1"));
        expect((await harness.db.oke_runs.find({ limit: 5 })).map((row) => row.id)).toEqual(["e1"]);
        expect((await runs.all()).map((event) => event.id)).toEqual(["e1"]);
        await runs.close();
      } finally {
        await harness.close();
      }
    });

    test("runs: an injected client or a table name keeps the driver's own path", async () => {
      const harness = await variant.open();
      try {
        const source = { engineModel: async () => harness.db };
        const config = { config: { drivers: { runs: { dev: "postgres" } } } } as never;
        const named = await bindRuns(config, "dev", { name: "audit_runs" }, source);
        await named.append(wideEvent("e1"));
        const files = await bindRuns(
          { config: { drivers: { runs: { dev: "memory" } } } } as never,
          "dev",
          undefined,
          source,
        );
        await files.append(wideEvent("e2"));
        expect(await harness.db.oke_runs.count()).toBe(0);
        await named.close();
        await files.close();
      } finally {
        await harness.close();
      }
    });
  });
}
