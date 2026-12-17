/**
 * The engine-state stores on a client opened with `prepared: named()`, as the
 * engine store's client is (`elements/store/okmodel.ts`). Real PostgreSQL only:
 * PGlite refuses named statements.
 *
 * Typed calls run named on Bun.sql's second client; the engine's `raw` statements
 * (a lease claim, a fenced write) stay unnamed. Both must reach the same rows.
 */
import { describe, expect, test } from "bun:test";
import { open } from "okmodel/pg/bun";
import { named } from "okmodel/pg/named";
import { testing } from "okmodel/testing";

import type { JournalRun } from "../kernel/journal.ts";
import { isolatedPostgres, okeTestSchema } from "../tables/test-helpers.ts";
import { createEngineState } from "./index.ts";

const iso = await isolatedPostgres();

describe.skipIf(iso === undefined)("engine state on named statements (real PostgreSQL)", () => {
  test("durable KV: set, get, miss, delete", async () => {
    const model = await testing(open({ url: iso!.url, prepared: named() }), {
      schema: okeTestSchema(),
    });
    try {
      const kv = await createEngineState(model.db).kv("ns", () => 1_000_000);
      await kv.set("a", { v: 1 });
      expect(await kv.get("a")).toEqual({ v: 1 });
      expect(await kv.get("missing")).toBeUndefined();
      await kv.delete("a");
      expect(await kv.get("a")).toBeUndefined();
    } finally {
      await model.close();
    }
  });

  test("journal: a typed write, a raw lease claim, a typed read, in one run", async () => {
    const model = await testing(open({ url: iso!.url, prepared: named() }), {
      schema: okeTestSchema(),
    });
    try {
      const journal = createEngineState(model.db).journal();
      const run: JournalRun = {
        id: "r1",
        flow: "f",
        input: { id: "r1" },
        status: "running",
        entries: [],
        createdAt: 1,
        updatedAt: 1,
      };
      await journal.put(run);
      expect(await journal.acquireLease("r1", "instance-a", 1_000, 5_000)).toBe(true);
      expect(await journal.acquireLease("r1", "instance-b", 2_000, 5_000)).toBe(false);
      expect((await journal.get("r1"))?.lockedBy).toBe("instance-a");
    } finally {
      await model.close();
    }
  });
});
