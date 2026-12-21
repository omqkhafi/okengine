/**
 * Durable KV on the OKModel client — `oke_kv`, JSONB values with an optional
 * expiry. Same rows and expiry as `elements/store/kv-sql.ts`; the purge of
 * expired rows runs on {@link KV_PURGE_INTERVAL_MS} instead of before every write.
 */
import { gt, like, lte, or } from "okmodel/pg";

import type { KvNamespace } from "../drivers/types.ts";
import { parseTtlMs } from "../elements/store/cache.ts";
import type { SqlKvNamespace } from "../elements/store/kv-sql.ts";
import { ALL_ROWS, mapped, type EngineDb } from "./db.ts";

/**
 * How long a namespace waits between purges of expired rows (ms), counted on its clock.
 *
 * A purge only reclaims space. Every read already hides an expired row (`get`,
 * `ttlMs` and `list` compare `expires_at` with the clock), and `set` overwrites
 * one, so no caller can see an expired key whether or not a purge has run. A
 * namespace purges when it opens, then from the first `set` after this long
 * (so a busy namespace sends one purge a second, not one per write), and on
 * `purgeExpired()`. One second keeps an expired row from outliving the next
 * write by more than that, as it did when every write purged.
 */
export const KV_PURGE_INTERVAL_MS = 1_000;

/** Options for {@link createModelKvNamespace}. */
export interface ModelKvOptions {
  /** The engine tables on the app's OKModel client. */
  readonly db: EngineDb;
  /** `store.kv` namespace name. */
  readonly namespace: string;
  /** Injectable clock (epoch ms). */
  readonly now: () => number;
  /** Driver id the handle reports. Default `postgres`. */
  readonly driverId?: "postgres" | "pglite";
}

/**
 * Decode a stored cell. The 0.24 SQL path wrote `CAST(? AS JSONB)` of JSON text,
 * which Postgres keeps as a JSONB string, so a cell that is a string holds the
 * JSON text of the value.
 *
 * @param stored - Cell value
 */
function decodeJsonb(stored: unknown): unknown {
  if (typeof stored !== "string") return stored;
  try {
    return JSON.parse(stored) as unknown;
  } catch {
    return stored;
  }
}

/**
 * Absolute expiry from a TTL string, or `null` when omitted or unparsed.
 *
 * @param ttl - Duration like `"7d"`
 * @param t - Now (epoch ms)
 */
function ttlExpiresAt(ttl: string | undefined, t: number): number | null {
  if (ttl === undefined) return null;
  const ms = parseTtlMs(ttl);
  if (ms <= 0) return null;
  return t + ms;
}

/**
 * Open a durable KV namespace on the engine client.
 *
 * @param options - Client / namespace / clock
 */
export async function createModelKvNamespace(options: ModelKvOptions): Promise<SqlKvNamespace> {
  const { db, namespace, now } = options;
  const table = db.oke_kv;

  /** Delete expired rows across every namespace. */
  async function purge(t: number): Promise<number> {
    const result = await mapped(() => table.delete({ where: { expiresAt: lte(t) } }));
    return result.count;
  }

  /** A live row (no expiry, or one still ahead). */
  async function live(key: string) {
    const row = await mapped(() => table.one({ where: { namespace, key } }));
    if (row === null) return null;
    if (row.expiresAt !== null && row.expiresAt <= now()) return null;
    return row;
  }

  let lastPurge = now();
  await purge(lastPurge);

  return {
    driverId: options.driverId ?? "postgres",
    async get(key) {
      const row = await live(key);
      return row === null ? undefined : decodeJsonb(row.value);
    },
    async set(key, value, ttl) {
      const t = now();
      if (t - lastPurge >= KV_PURGE_INTERVAL_MS) {
        lastPurge = t;
        await purge(t);
      }
      const expiresAt = ttlExpiresAt(ttl, t);
      // The cell holds the JSON text of the value, byte for byte what the 0.24 SQL path wrote,
      // so a 0.24 instance reads these rows. A value with no JSON form (`undefined`) is left
      // unset, and the NOT NULL column rejects it with 23502, as the 0.24 path did.
      const text = JSON.stringify(value);
      await mapped(() =>
        table.insert(
          { namespace, key, value: text as never, expiresAt, updatedAt: t },
          { onConflict: { on: ["namespace", "key"], update: ["value", "expiresAt", "updatedAt"] } },
        ),
      );
    },
    async delete(key) {
      const result = await mapped(() => table.delete({ where: { namespace, key } }));
      return result.count > 0;
    },
    async list(prefix = "") {
      const t = now();
      const rows = await mapped(() =>
        table.find({
          where: or([
            { namespace, key: like(`${prefix}%`), expiresAt: null },
            { namespace, key: like(`${prefix}%`), expiresAt: gt(t) },
          ]),
          orderBy: { key: "asc" },
          limit: ALL_ROWS,
        }),
      );
      return rows.map((row) => row.key);
    },
    async ttlMs(key) {
      const row = await live(key);
      if (row === null || row.expiresAt === null) return null;
      return Math.max(0, row.expiresAt - now());
    },
    async eval() {
      throw new Error("oke store: durable store.kv does not support eval");
    },
    async close() {
      /* The OKModel client belongs to the store runtime. */
    },
    async purgeExpired() {
      return purge(now());
    },
  } satisfies KvNamespace & SqlKvNamespace;
}
