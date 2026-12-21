/**
 * Test helpers for the signal queue: one harness per implementation (the SQL
 * driver over its fake; the OKModel store on PGlite and, with
 * `OKE_TEST_POSTGRES_URL`, on real PostgreSQL), so a suite written once runs on
 * every implementation. Not exported from the package.
 */
import { createPostgresSignalFake, openPostgresSignal } from "../drivers/signal-postgres.ts";
import type { SignalBus, SignalDriver, SignalOpenOptions } from "../drivers/signal-types.ts";
import { okeModelVariants } from "../tables/test-helpers.ts";
import { engineDb, type EngineDb } from "./db.ts";
import { openModelSignal } from "./signals.ts";

/** What a harness opens a bus with. */
export type HarnessOpenOptions = SignalOpenOptions & { readonly lagMs?: number };

/** A `once` row planted directly in the queue, as a crashed worker would leave it. */
export interface SeededSignal {
  readonly id: string;
  readonly signal: string;
  readonly payload: unknown;
  readonly orderingKey?: string;
  readonly attempts: number;
  readonly createdAt: number;
  readonly status: "pending" | "inflight";
  readonly lockedBy?: string;
  readonly leaseExpiresAt?: number;
}

/** One database a signal suite runs against. */
export interface SignalHarness {
  /**
   * Open a bus on this database. Several buses on one harness are several
   * instances of one app.
   *
   * @param options - Declarations, clock, lease, overlap window
   */
  open(options: HarnessOpenOptions): Promise<SignalBus>;
  /**
   * Plant a `once` row.
   *
   * @param row - The row
   */
  seed(row: SeededSignal): Promise<void>;
  /** The engine tables, when this is an OKModel implementation. */
  readonly db?: EngineDb;
  close(): Promise<void>;
}

/** One implementation of the signal queue. */
export interface SignalVariant {
  readonly name: string;
  /** More than one connection: racing claims are real. */
  readonly concurrent: boolean;
  /**
   * Open a fresh, empty database.
   *
   * @param now - Clock the SQL fake reads
   */
  open(now?: () => number): Promise<SignalHarness>;
}

/** The implementations every signal suite runs on. */
export function signalVariants(): readonly SignalVariant[] {
  return [
    {
      name: "sql driver (fake)",
      concurrent: true,
      async open(now) {
        const sql = createPostgresSignalFake(now ? { now } : undefined);
        const buses: SignalBus[] = [];
        return {
          async open(options) {
            const bus = await openPostgresSignal({ ...options, sql });
            buses.push(bus);
            return bus;
          },
          async seed(row) {
            await sql.exec(
              `INSERT INTO oke_signal_messages (id, signal, payload, ordering_key, delivery, attempts, failures, created_at, available_at, status, locked_by, lease_expires_at, delivered_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                row.id,
                row.signal,
                JSON.stringify(row.payload),
                row.orderingKey ?? null,
                "once",
                row.attempts,
                "[]",
                row.createdAt,
                row.createdAt,
                row.status,
                row.lockedBy ?? null,
                row.leaseExpiresAt ?? null,
                "[]",
              ],
            );
          },
          async close() {
            for (const bus of buses.splice(0)) await bus.close().catch(() => {});
          },
        };
      },
    },
    ...okeModelVariants().map((variant): SignalVariant => ({
      name: `okmodel (${variant.name})`,
      concurrent: variant.name === "postgres",
      async open() {
        const harness = await variant.open();
        const db = engineDb(harness.db);
        const buses: SignalBus[] = [];
        return {
          db,
          async open(options) {
            const bus = await openModelSignal(db, options);
            buses.push(bus);
            return bus;
          },
          async seed(row) {
            await db.oke_signal_messages.insert({
              id: row.id,
              signal: row.signal,
              payload: JSON.stringify(row.payload),
              orderingKey: row.orderingKey ?? null,
              delivery: "once",
              attempts: row.attempts,
              failures: "[]",
              createdAt: row.createdAt,
              availableAt: row.createdAt,
              status: row.status,
              lockedBy: row.lockedBy ?? null,
              leaseExpiresAt: row.leaseExpiresAt ?? null,
              deliveredTo: "[]",
            });
          },
          async close() {
            for (const bus of buses.splice(0)) await bus.close().catch(() => {});
            await harness.close();
          },
        };
      },
    })),
  ];
}

/**
 * The OKModel implementations as `SignalDriver`s, for suites that loop over
 * drivers and open a bus per test. Each `open` gets its own database; closing
 * the bus drops it.
 */
export function modelSignalDrivers(): ReadonlyArray<{
  readonly label: string;
  readonly driver: SignalDriver;
  readonly setup: () => Record<string, unknown>;
}> {
  return okeModelVariants().map((variant) => ({
    label: `okmodel-${variant.name}`,
    setup: () => ({}),
    driver: {
      id: "postgres",
      async open(options: SignalOpenOptions): Promise<SignalBus> {
        const harness = await variant.open();
        const bus = await openModelSignal(engineDb(harness.db), options);
        return {
          ...bus,
          async close() {
            await bus.close();
            await harness.close();
          },
        };
      },
    },
  }));
}
