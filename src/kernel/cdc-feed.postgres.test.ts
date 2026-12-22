/**
 * `changed()` flows run from the OKModel change feed, on real PostgreSQL
 * (`OKE_TEST_POSTGRES_URL`; named subscriptions are refused on PGlite).
 *
 * Insert, update, delete and truncate each run the flow once. A write from a
 * plain OKModel client and one from raw SQL both run it. A throwing flow retries
 * without holding up other keys, two app instances run each change once, and one
 * key keeps its order while other keys run side by side.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { open as openBun, connect } from "okmodel/pg/bun";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, global } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { postgresDriver } from "../drivers/postgres.ts";
import { sql } from "../elements/store/declare.ts";
import { createStoreRuntime } from "../elements/store/runtime.ts";
import { isolatedPostgres } from "../tables/test-helpers.ts";
import { okeTables } from "../tables/index.ts";
import { oke } from "./app.ts";
import type { CdcPayload } from "./cdc-payload.ts";
import { flow, type AnyFlowDef } from "./flow.ts";
import type { Binding } from "./on.ts";

const tenancy = columnTenancy({ key: "tenantId", type: "text" });
const notes = table(
  "notes",
  { id: t.text().primaryKey(), body: t.text() },
  { tenancy: global("test"), watch: watch({ feed: { keep: "1d" } }) },
);

const LIVE_PG = (await isolatedPostgres())?.url;

describe.skipIf(!LIVE_PG)("changed() flows from the change feed, PostgreSQL", () => {
  const url = LIVE_PG!;
  const app = sql("app", { schema: schema({ tables: [...okeTables, notes], tenancy }) });
  const model = schema({ tables: [...okeTables, notes], tenancy });

  /** A flow's log, shared by every instance a test starts. */
  interface Seen {
    readonly payload: CdcPayload;
    readonly by: string;
    readonly at: number;
  }

  /** One instance with a `changed()` flow on `notes`. */
  function instance(name: string, seen: Seen[], run?: (payload: CdcPayload) => Promise<void>) {
    const watcher = flow("notes.watch", {
      effects: { reads: ["sql:app"] },
      do: async (payload: CdcPayload) => {
        await run?.(payload);
        seen.push({ payload, by: name, at: Date.now() });
      },
    });
    const bindings: Binding[] = [
      { trigger: { kind: "cdc", table: "notes", store: "app" }, flow: watcher as AnyFlowDef },
    ];
    return oke({
      name,
      env: "test",
      autoBoot: false,
      startScheduler: false,
      stores: [app],
      bindings,
      config: { drivers: { signal: { test: "postgres" } } },
      elements: {
        store: createStoreRuntime({
          drivers: { sql: postgresDriver },
          sql: { app: { name: "app", primary: { url } } },
          modelAdapter: "bun",
        }),
      },
    });
  }

  let harness: { close(): Promise<void> } | undefined;
  let plain: ReturnType<typeof connect<typeof model>>;
  let admin: Bun.SQL;
  beforeAll(async () => {
    harness = await testing(openBun({ url }), { schema: model });
    plain = connect(url, { schema: model });
    admin = new Bun.SQL(url, { max: 2 });
  }, 60_000);
  afterAll(async () => {
    await admin?.close();
    await (plain as unknown as { close?(): Promise<void> }).close?.();
    await harness?.close();
  });

  async function until(check: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await check()) return;
      await Bun.sleep(10);
    }
    expect(await check()).toBe(true);
  }

  async function withInstances(
    count: number,
    run: ((payload: CdcPayload) => Promise<void>) | undefined,
    body: (seen: Seen[], hosts: ReturnType<typeof instance>[]) => Promise<void>,
  ): Promise<void> {
    // The cursor survives a restart, so a change made while no instance ran is delivered
    // to the next one. Clear the feed with the table, so a test starts from now.
    await admin.unsafe(`TRUNCATE notes`);
    await admin.unsafe(`DELETE FROM okm_changes`);
    await admin.unsafe(`DELETE FROM okm_cursors`);
    await admin.unsafe(`DELETE FROM oke_signal_messages`);
    const seen: Seen[] = [];
    const hosts = Array.from({ length: count }, (_, i) => instance(`cdc-${i}`, seen, run));
    try {
      for (const host of hosts) await host.boot();
      await body(seen, hosts);
    } finally {
      for (const host of hosts) await host.stop();
    }
  }

  const ops = (seen: Seen[]) => seen.map((s) => `${s.payload.op}:${JSON.stringify(s.payload.key)}`);

  test("insert, update, delete and truncate each run the flow once, from any writer", async () => {
    await withInstances(1, undefined, async (seen) => {
      // A plain OKModel client, not a Flow of the app.
      await plain.notes.insert({ id: "a", body: "one" });
      await until(() => seen.length === 1);
      await plain.notes.update({ where: { id: "a" }, set: { body: "two" } });
      await until(() => seen.length === 2);
      await plain.notes.delete({ where: { id: "a" } });
      await until(() => seen.length === 3);
      // Raw SQL, and a statement that changes no row, which records nothing.
      await admin.unsafe(`INSERT INTO notes (id, body) VALUES ('b', 'raw')`);
      await until(() => seen.length === 4);
      await admin.unsafe(`TRUNCATE notes`);
      await until(() => seen.length === 5);
      await Bun.sleep(300);
      expect(ops(seen)).toEqual([
        'insert:{"id":"a"}',
        'update:{"id":"a"}',
        'delete:{"id":"a"}',
        'insert:{"id":"b"}',
        "truncate:{}",
      ]);
      expect(seen.every((s) => s.payload.table === "notes")).toBe(true);
      expect(Object.keys(seen[0]!.payload).sort()).toEqual(["key", "op", "table"]);
    });
  }, 30_000);

  test("a throwing flow is retried until it succeeds", async () => {
    let attempts = 0;
    await withInstances(
      1,
      async () => {
        attempts += 1;
        if (attempts < 3) throw new Error("boom");
      },
      async (seen) => {
        await plain.notes.insert({ id: "retry", body: "x" });
        await until(() => seen.length === 1);
        expect(attempts).toBe(3);
        await Bun.sleep(200);
        expect(seen).toHaveLength(1);
      },
    );
  }, 30_000);

  test("a flow that always throws dead-letters and does not hold up another key", async () => {
    const attempts = new Map<string, number>();
    await withInstances(
      1,
      async (payload) => {
        const id = String(payload.key["id"]);
        attempts.set(id, (attempts.get(id) ?? 0) + 1);
        if (id === "bad") throw new Error("always");
      },
      async (seen) => {
        await plain.notes.insert({ id: "bad", body: "x" });
        await plain.notes.insert({ id: "good", body: "y" });
        await until(() => seen.some((s) => s.payload.key["id"] === "good"));
        // An attempt is counted as it starts; the dead letter is written after it throws,
        // so wait for the row, not for the last attempt.
        let dead: unknown[] = [];
        await until(async () => {
          dead = await admin.unsafe(
            `SELECT signal, ordering_key FROM oke_signal_messages WHERE status = 'dead'`,
          );
          return dead.length > 0;
        });
        // retries: 3 is three more attempts after the first.
        expect(attempts.get("bad")).toBe(4);
        expect(attempts.get("good")).toBe(1);
        expect(seen.map((s) => s.payload.key["id"])).toEqual(["good"]);
        expect(dead).toEqual([
          { signal: "_oke_cdc.notes.watch", ordering_key: 'notes:[["id","bad"]]' },
        ]);
      },
    );
  }, 30_000);

  test("two app instances run each change once", async () => {
    await withInstances(2, undefined, async (seen) => {
      const ids = Array.from({ length: 20 }, (_, i) => `k${i}`);
      for (const id of ids) await plain.notes.insert({ id, body: id });
      await until(() => seen.length >= ids.length);
      await Bun.sleep(500);
      expect(seen.map((s) => s.payload.key["id"]).sort()).toEqual([...ids].sort());
    });
  }, 40_000);

  test("one key keeps its order and runs one at a time; keys run side by side on two instances", async () => {
    const inflight = new Map<string, number>();
    let overlapSameKey = false;
    let running = 0;
    let maxRunning = 0;
    // One instance drains one job at a time, so side by side needs a second instance.
    await withInstances(
      2,
      async (payload) => {
        const id = String(payload.key["id"]);
        const n = (inflight.get(id) ?? 0) + 1;
        inflight.set(id, n);
        if (n > 1) overlapSameKey = true;
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await Bun.sleep(40);
        running -= 1;
        inflight.set(id, n - 1);
      },
      async (seen) => {
        const keys = ["p", "q", "r", "s"];
        for (const id of keys) await plain.notes.insert({ id, body: "0" });
        for (let round = 1; round <= 3; round++) {
          for (const id of keys) {
            await plain.notes.update({ where: { id }, set: { body: String(round) } });
          }
        }
        for (const id of keys) await plain.notes.delete({ where: { id } });
        const total = keys.length * 5;
        await until(() => seen.length >= total, 20_000);
        await Bun.sleep(500);
        expect(seen.length).toBe(total);
        for (const id of keys) {
          expect(seen.filter((s) => s.payload.key["id"] === id).map((s) => s.payload.op)).toEqual([
            "insert",
            "update",
            "update",
            "update",
            "delete",
          ]);
        }
        expect(overlapSameKey).toBe(false);
        expect(maxRunning).toBeGreaterThan(1);
      },
    );
  }, 60_000);
});
