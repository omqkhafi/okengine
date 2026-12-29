/** One OKModel `bookings` store on the test process's PGlite, for Console tests. */
import { index, schema, sql, t, table } from "okmodel/pg";
import "okmodel/policy";

import { memoryDrivers } from "../../drivers/memory.ts";
import { store } from "../../elements/store/declare.ts";
import { createStoreRuntime, type StoreRuntime } from "../../elements/store/runtime.ts";
import type { Manifest } from "../../manifest/types.ts";
import { leaseSharedModelDb } from "../../test/shared-model-db.ts";

const bookings = table(
  "bookings",
  {
    id: t.text().primaryKey(),
    email: t.text().nullable().unique(),
    flightId: t.text().nullable(),
    seats: t.integer().nullable(),
  },
  {
    indexes: (c) => [index(c.flightId)],
    policies: () => ({
      seated: { for: "select" as const, to: "public", using: sql`seats > 0` },
    }),
  },
);

/** The store's schema. `email` is classified as PII where the store is declared. */
export const bookingsSchema = schema({ tables: [bookings], casing: "snake" });

/** The app's Manifest. */
export const BOOKINGS_MANIFEST: Manifest = {
  oke: "1.0",
  app: "bookings-test",
  stores: {
    db: {
      facet: "sql",
      tables: { bookings: { columns: { email: { type: "text", pii: true } } } },
    },
  },
};

/** One row, by SQL names. */
export interface BookingRow {
  readonly id: string;
  readonly email?: string;
  readonly flight_id?: string;
  readonly seats?: number;
}

/**
 * A runtime whose `sql:db` holds `rows`. Close it before the next one opens.
 *
 * @param rows - Rows to insert
 */
export async function bookingsRuntime(
  rows: readonly BookingRow[] = [],
): Promise<{ readonly runtime: StoreRuntime; close(): Promise<void> }> {
  const lease = await leaseSharedModelDb([bookingsSchema]);
  const { sql: _sql, ...drivers } = memoryDrivers;
  const runtime = createStoreRuntime({
    drivers,
    modelAdapter: "pglite",
    modelConnect: async () => lease.connect,
    sqlUrl: "memory://bookings",
  });
  runtime.register(
    store.sql("db", { schema: bookingsSchema, classify: { bookings: { email: { pii: true } } } }),
  );
  await runtime.startModels();
  const db = runtime.model("db") as unknown as {
    bookings: { insert(rows: readonly object[], options: object): Promise<unknown> };
  };
  if (rows.length > 0) {
    await db.bookings.insert(
      rows.map(({ flight_id, ...row }) => ({ ...row, flightId: flight_id })),
      { returning: false },
    );
  }
  return {
    runtime,
    async close() {
      await runtime.close();
      lease.release();
    },
  };
}
