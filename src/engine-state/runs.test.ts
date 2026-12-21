/**
 * `oke_runs` runs driver — the `postgres` driver with its fake client
 * (legacy) and the OKModel-backed store (PGlite, and real PostgreSQL when
 * `OKE_TEST_POSTGRES_URL` is set), plus how `bindRuns` chooses between them.
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { BootOptions } from "../kernel/boot.ts";
import { bindRuns } from "../kernel/boot-bind/runs.ts";
import { createRunsRuntime } from "../runs/index.ts";
import type { RunsStore, WideEvent } from "../runs/types.ts";
import { okeModelVariants } from "../tables/test-helpers.ts";
import { createEngineState } from "./index.ts";

function event(id: string, flow = "x", startedAt = 1): WideEvent {
  return {
    id,
    flow,
    trigger: "internal",
    plane: "user",
    gates: [],
    cache: "none",
    effects: [],
    logs: [],
    durationMs: 1,
    startedAt,
    endedAt: startedAt + 1,
    dimensions: { flow },
    error: null,
  } as unknown as WideEvent;
}

interface Impl {
  readonly name: string;
  open(): Promise<{ readonly store: RunsStore; close(): Promise<void> }>;
}

const impls: Impl[] = [
  {
    name: "legacy (postgres driver, fake client)",
    async open() {
      const runs = createRunsRuntime({ driver: "postgres" });
      const store = await runs.open();
      return { store, close: () => runs.close() };
    },
  },
  ...okeModelVariants().map((variant): Impl => ({
    name: `OKModel (${variant.name})`,
    async open() {
      const model = await variant.open();
      return { store: createEngineState(model.db).runs(), close: () => model.close() };
    },
  })),
];

for (const impl of impls) {
  describe(`runs postgres driver — ${impl.name}`, () => {
    test("reports driver id postgres; append then all returns the events", async () => {
      const { store, close } = await impl.open();
      try {
        expect(store.driverId).toBe("postgres");
        await store.append(event("pg1"));
        await store.append(event("pg2", "y", 5));
        await store.flush();
        const all = await store.all();
        expect(all.map((e) => e.id).sort()).toEqual(["pg1", "pg2"]);
        expect(all.find((e) => e.id === "pg2")?.flow).toBe("y");
      } finally {
        await close();
      }
    });

    test("a runtime appends and counts through the store", async () => {
      const { store, close } = await impl.open();
      try {
        await store.append(event("pg1"));
        const rows = impl.name.startsWith("legacy")
          ? await store.query("SELECT count(*) AS count FROM oke_runs")
          : await store.query("SELECT count(*) AS count FROM runs");
        expect(Number(rows[0]!.count)).toBe(1);
      } finally {
        await close();
      }
    });
  });
}

for (const variant of okeModelVariants()) {
  describe(`runs on the OKModel client — ${variant.name}`, () => {
    test("query answers the Console's FROM runs dialect over the stored events", async () => {
      const model = await variant.open();
      try {
        const store = createEngineState(model.db).runs();
        await store.append(event("a", "alpha", 1));
        await store.append(event("b", "beta", 2));
        await store.append(event("c", "alpha", 3));
        const rows = await store.query("SELECT id FROM runs WHERE flow = 'alpha' ORDER BY id");
        expect(rows.map((r) => String(r.id))).toEqual(["a", "c"]);
        const counted = await store.query("SELECT count(*) AS n FROM runs");
        expect(Number(counted[0]!.n)).toBe(3);
        // Events appended after a query are seen by the next one.
        await store.append(event("d", "beta", 4));
        const again = await store.query("SELECT count(*) AS n FROM runs");
        expect(Number(again[0]!.n)).toBe(4);
      } finally {
        await model.close();
      }
    });

    test("queries keep their session and read only the events they have not seen", async () => {
      const model = await variant.open();
      try {
        const store = createEngineState(model.db).runs();
        for (let i = 0; i < 20; i++) await store.append(event(`e${i}`, "f", i));
        expect(Number((await store.query("SELECT count(*) AS n FROM runs"))[0]!.n)).toBe(20);
        // Count what the next query fetches: the payloads of the one new event, not all 21.
        const finds: number[] = [];
        const table = model.db.oke_runs;
        const find = table.find.bind(table);
        (table as { find: unknown }).find = (args: { limit: number; select?: string[] }) => {
          if (args.select === undefined) finds.push(args.limit);
          return find(args as never);
        };
        await store.append(event("e20", "f", 20));
        expect(Number((await store.query("SELECT count(*) AS n FROM runs"))[0]!.n)).toBe(21);
        expect(finds).toEqual([1]);
        await store.close();
      } finally {
        await model.close();
      }
    });

    test("a query in flight and appends from another store never lose or double an event", async () => {
      const model = await variant.open();
      try {
        const engine = createEngineState(model.db);
        const reader = engine.runs();
        const writer = engine.runs();
        await writer.append(event("seed", "f", 0));
        let appended = 1;
        const writes = (async () => {
          for (let i = 0; i < 40; i++) {
            await writer.append(event(`w${i}`, "f", i + 1));
            appended++;
          }
        })();
        const counts: number[] = [];
        // Queries interleave with the appends; each sees a whole number of events, and never fewer than the last.
        for (let i = 0; i < 12; i++) {
          const rows = await reader.query(
            "SELECT count(*) AS n, count(DISTINCT id) AS d FROM runs",
          );
          const n = Number(rows[0]!.n);
          expect(Number(rows[0]!.d)).toBe(n);
          counts.push(n);
        }
        await writes;
        expect(counts).toEqual([...counts].sort((a, b) => a - b));
        const settled = await reader.query("SELECT count(*) AS n FROM runs");
        expect(Number(settled[0]!.n)).toBe(appended);
        // Concurrent queries on one store are answered one after the other, each whole.
        await writer.append(event("late", "f", 99));
        const both = await Promise.all([
          reader.query("SELECT count(*) AS n FROM runs"),
          reader.query("SELECT max(started_at) AS m FROM runs"),
        ]);
        expect(Number(both[0]![0]!.n)).toBe(appended + 1);
        expect(Number(both[1]![0]!.m)).toBe(99);
        await reader.close();
        await writer.close();
      } finally {
        await model.close();
      }
    });

    test("an event that leaves the table leaves the query's answer too", async () => {
      const model = await variant.open();
      try {
        const store = createEngineState(model.db).runs();
        for (const id of ["a", "b", "c"]) await store.append(event(id));
        expect(Number((await store.query("SELECT count(*) AS n FROM runs"))[0]!.n)).toBe(3);
        await model.db.oke_runs.delete({ where: { id: "b" } });
        await store.append(event("d"));
        const rows = await store.query("SELECT id FROM runs ORDER BY id");
        expect(rows.map((r) => String(r.id))).toEqual(["a", "c", "d"]);
        await store.close();
      } finally {
        await model.close();
      }
    });

    test("the payload is a JSONB object, and text JSONB cannot hold becomes U+FFFD", async () => {
      const model = await variant.open();
      try {
        const store = createEngineState(model.db).runs();
        await store.append(event("a", "x\0y\uD800"));
        const row = await model.db.oke_runs.one({ where: { id: "a" } });
        expect(row?.payload).toMatchObject({ id: "a", flow: "x\uFFFDy\uFFFD" });
        expect((await store.all())[0]?.flow).toBe("x\uFFFDy\uFFFD");
      } finally {
        await model.close();
      }
    });

    test("a query that writes to the runs table does not leak into the next one", async () => {
      const model = await variant.open();
      try {
        const store = createEngineState(model.db).runs();
        for (const id of ["a", "b"]) await store.append(event(id));
        await store.query("DELETE FROM runs WHERE id = 'a'").catch(() => undefined);
        const rows = await store.query("SELECT id FROM runs ORDER BY id");
        expect(rows.map((r) => String(r.id))).toEqual(["a", "b"]);
        await store.close();
      } finally {
        await model.close();
      }
    });

    test("query honours maxRows", async () => {
      const model = await variant.open();
      try {
        const store = createEngineState(model.db).runs();
        for (const id of ["a", "b", "c"]) await store.append(event(id));
        const rows = await store.query("SELECT id FROM runs ORDER BY id", { maxRows: 2 });
        expect(rows).toHaveLength(2);
      } finally {
        await model.close();
      }
    });

    test("events round-trip as stored JSON; a duplicate id is a unique violation", async () => {
      const model = await variant.open();
      try {
        const store = createEngineState(model.db).runs();
        const original = { ...event("dup"), dimensions: { flow: "x", tenant: "acme" } };
        await store.append(original as WideEvent);
        expect((await store.all())[0]).toEqual(JSON.parse(JSON.stringify(original)));
        const error = (await store.append(event("dup")).catch((e: unknown) => e)) as {
          code?: string;
        };
        expect(error.code).toBe("23505");
      } finally {
        await model.close();
      }
    });

    test("close leaves the client open", async () => {
      const model = await variant.open();
      try {
        const store = createEngineState(model.db).runs();
        await store.close();
        await store.append(event("after-close"));
        expect((await store.all()).map((e) => e.id)).toEqual(["after-close"]);
      } finally {
        await model.close();
      }
    });
  });
}

describe("bindRuns — which store the postgres driver uses", () => {
  const options = (driver: string): BootOptions =>
    ({
      config: { drivers: { runs: driver } },
      rootDir: resolve(import.meta.dir, "../../.tmp-runs-bind"),
    }) as unknown as BootOptions;

  async function withModel<T>(use: (source: { engineModel(): Promise<object> }) => Promise<T>) {
    const model = await okeModelVariants()[0]!.open();
    let asked = 0;
    try {
      return await use({
        async engineModel() {
          asked++;
          return model.db;
        },
        get asked() {
          return asked;
        },
      } as { engineModel(): Promise<object> });
    } finally {
      await model.close();
    }
  }

  const sample = event("bound");

  test("postgres with no client or name uses the OKModel store", async () => {
    await withModel(async (source) => {
      const runs = await bindRuns(options("postgres"), "dev", undefined, source);
      try {
        await runs.append(sample);
        // The OKModel store answers the `runs` dialect; the fake client would not.
        const rows = await runs.query("SELECT id FROM runs");
        expect(rows.map((r) => String(r.id))).toEqual(["bound"]);
      } finally {
        await runs.close();
      }
    });
  });

  test("an injected client keeps the postgres driver's own path", async () => {
    await withModel(async (source) => {
      const calls: string[] = [];
      const client = {
        async query(sql: string) {
          calls.push(sql);
          if (sql.includes("to_regclass")) return [{ found: "oke_runs" }];
          return [{ count: 7 }];
        },
        async exec(sql: string) {
          calls.push(sql);
        },
      };
      const runs = await bindRuns(options("postgres"), "dev", { client }, source);
      try {
        const rows = await runs.query("SELECT count(*) AS count FROM oke_runs");
        expect(Number(rows[0]!.count)).toBe(7);
        expect(calls.some((sql) => sql.includes("to_regclass('oke_runs')"))).toBe(true);
        expect(calls.some((sql) => /\bCREATE\b/i.test(sql))).toBe(false);
      } finally {
        await runs.close();
      }
    });
  });

  test("a custom table name keeps the postgres driver's own path", async () => {
    await withModel(async (source) => {
      const calls: string[] = [];
      const client = {
        async query(sql: string) {
          calls.push(sql);
          return sql.includes("to_regclass") ? [{ found: "my_runs" }] : [];
        },
        async exec(sql: string) {
          calls.push(sql);
        },
      };
      const runs = await bindRuns(options("postgres"), "dev", { client, name: "my_runs" }, source);
      await runs.close();
      expect(calls.some((sql) => sql.includes("my_runs"))).toBe(true);
    });
  });

  test("another driver never asks for the engine model", async () => {
    let asked = 0;
    const source = {
      async engineModel() {
        asked++;
        return {};
      },
    };
    const runs = await bindRuns(options("memory"), "test", undefined, source);
    await runs.close();
    expect(asked).toBe(0);
  });

  test("postgres without an engine model keeps the postgres driver (fake client)", async () => {
    const runs = await bindRuns(options("postgres"), "dev", undefined, {
      engineModel: async () => undefined,
    });
    try {
      expect(runs.store?.driverId).toBe("postgres");
      await runs.append(sample);
      expect((await runs.all()).map((e) => e.id)).toEqual(["bound"]);
    } finally {
      await runs.close();
    }
  });
});
