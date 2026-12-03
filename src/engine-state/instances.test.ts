/**
 * Fleet census contract — the same cases against the `postgres` driver
 * (legacy, over PGlite) and the OKModel-backed store (PGlite, and real
 * PostgreSQL when `OKE_TEST_POSTGRES_URL` is set).
 */

import { describe, expect, test } from "bun:test";
import { createPostgresInstanceStore } from "../drivers/instances-postgres.ts";
import { connectPglite } from "../drivers/pglite.ts";
import type { InstanceStore } from "../kernel/instances.ts";
import { okeModelVariants } from "../tables/test-helpers.ts";
import { createEngineState } from "./index.ts";

interface Impl {
  readonly name: string;
  open(): Promise<{ readonly store: InstanceStore; close(): Promise<void> }>;
}

const impls: Impl[] = [
  {
    name: "legacy (postgres driver on PGlite)",
    async open() {
      const conn = await connectPglite({ url: "memory://" });
      const store = await createPostgresInstanceStore({ sql: conn });
      return { store, close: () => conn.close() };
    },
  },
  ...okeModelVariants().map((variant): Impl => ({
    name: `OKModel (${variant.name})`,
    async open() {
      const model = await variant.open();
      return { store: createEngineState(model.db).instances(), close: () => model.close() };
    },
  })),
];

for (const impl of impls) {
  describe(`instance store — ${impl.name}`, () => {
    test("kind is postgres; upsert then get round-trips a row with a pid", async () => {
      const { store, close } = await impl.open();
      try {
        expect(store.kind).toBe("postgres");
        await store.upsert({
          id: "a",
          startedAt: 10,
          heartbeatAt: 11,
          leaseExpiresAt: 40,
          env: "dev",
          pid: 4242,
        });
        expect(await store.get("a")).toEqual({
          id: "a",
          startedAt: 10,
          heartbeatAt: 11,
          leaseExpiresAt: 40,
          env: "dev",
          pid: 4242,
        });
        expect(await store.get("missing")).toBeUndefined();
      } finally {
        await close();
      }
    });

    test("a row without a pid has no pid key", async () => {
      const { store, close } = await impl.open();
      try {
        await store.upsert({
          id: "a",
          startedAt: 1,
          heartbeatAt: 2,
          leaseExpiresAt: 3,
          env: "prod",
        });
        const row = await store.get("a");
        expect(row).toEqual({
          id: "a",
          startedAt: 1,
          heartbeatAt: 2,
          leaseExpiresAt: 3,
          env: "prod",
        });
        expect("pid" in row!).toBe(false);
      } finally {
        await close();
      }
    });

    test("upsert never rewrites startedAt; heartbeat, lease, env and pid move", async () => {
      const { store, close } = await impl.open();
      try {
        await store.upsert({
          id: "a",
          startedAt: 10,
          heartbeatAt: 11,
          leaseExpiresAt: 40,
          env: "dev",
          pid: 1,
        });
        await store.upsert({
          id: "a",
          startedAt: 999,
          heartbeatAt: 20,
          leaseExpiresAt: 60,
          env: "prod",
        });
        expect(await store.get("a")).toEqual({
          id: "a",
          startedAt: 10,
          heartbeatAt: 20,
          leaseExpiresAt: 60,
          env: "prod",
        });
        expect(await store.list()).toHaveLength(1);
      } finally {
        await close();
      }
    });

    test("listAlive keeps rows whose lease is strictly after now", async () => {
      const { store, close } = await impl.open();
      try {
        await store.upsert({
          id: "a",
          startedAt: 1,
          heartbeatAt: 1,
          leaseExpiresAt: 100,
          env: "dev",
        });
        await store.upsert({
          id: "b",
          startedAt: 1,
          heartbeatAt: 1,
          leaseExpiresAt: 200,
          env: "dev",
        });
        const ids = async (now: number) => (await store.listAlive(now)).map((row) => row.id).sort();
        expect(await ids(99)).toEqual(["a", "b"]);
        expect(await ids(100)).toEqual(["b"]);
        expect(await ids(199)).toEqual(["b"]);
        expect(await ids(200)).toEqual([]);
        expect((await store.list()).map((row) => row.id).sort()).toEqual(["a", "b"]);
      } finally {
        await close();
      }
    });

    test("remove deletes only that row, and a missing id is a no-op", async () => {
      const { store, close } = await impl.open();
      try {
        await store.upsert({
          id: "a",
          startedAt: 1,
          heartbeatAt: 1,
          leaseExpiresAt: 100,
          env: "dev",
        });
        await store.upsert({
          id: "b",
          startedAt: 1,
          heartbeatAt: 1,
          leaseExpiresAt: 100,
          env: "dev",
        });
        await store.remove("a");
        await store.remove("nope");
        expect((await store.list()).map((row) => row.id)).toEqual(["b"]);
      } finally {
        await close();
      }
    });
  });
}

describe("instance store — OKModel close", () => {
  for (const variant of okeModelVariants()) {
    test(`close leaves the client open (${variant.name})`, async () => {
      const model = await variant.open();
      try {
        const store = createEngineState(model.db).instances();
        await store.close?.();
        await store.upsert({
          id: "a",
          startedAt: 1,
          heartbeatAt: 1,
          leaseExpiresAt: 9,
          env: "dev",
        });
        expect((await store.list()).map((row) => row.id)).toEqual(["a"]);
      } finally {
        await model.close();
      }
    });
  }
});
