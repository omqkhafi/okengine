/**
 * Outbox append and drain on PGlite: a row is handed to the runner once.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { pgliteWithEngineTables, type EngineTablesPglite } from "../tables/test-helpers.ts";
import { CdcOutbox, CdcOutboxRunner, type OutboxRow } from "./cdc-outbox.ts";

describe("cdc outbox (pglite)", () => {
  let database: EngineTablesPglite;

  beforeAll(async () => {
    database = await pgliteWithEngineTables();
  }, 30_000);

  afterAll(async () => {
    await database.close();
  });

  test("append, one tick drains the row, a second tick finds nothing", async () => {
    const outbox = new CdcOutbox(database.conn);
    const drained: OutboxRow[] = [];
    const runner = new CdcOutboxRunner(outbox, async (rows) => {
      drained.push(...rows);
    });

    await outbox.append({ tableName: "notes", op: "insert", after: { id: "n1" } });
    expect(await outbox.stats()).toEqual({ pending: 1, dispatchedOverCap: 0 });

    expect(await runner.tick()).toBe(1);
    expect(drained.map((r) => [r.tableName, r.op, r.after])).toEqual([
      ["notes", "insert", { id: "n1" }],
    ]);
    expect(await runner.tick()).toBe(0);
    expect(await outbox.stats()).toEqual({ pending: 0, dispatchedOverCap: 0 });
  });
});
