/**
 * What the SQL auth stores share: cell coercion and the outage wrapper.
 */

import type { SqlConnection, SqlRow } from "../drivers/types.ts";
import { AuthStoreUnavailableError } from "./sessions.ts";

/**
 * A `BIGINT` / number cell, or `null`.
 *
 * @param value - Driver cell
 */
export function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * A JSON array of strings, or empty.
 *
 * @param value - Driver cell
 */
export function stringList(value: unknown): string[] {
  if (typeof value !== "string" || value.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * Run a statement; a database failure is an outage, never an answer.
 *
 * @param sql - Connection
 * @param statement - SQL with `?` placeholders
 * @param params - Bound values
 * @throws AuthStoreUnavailableError
 */
export async function ask(
  sql: SqlConnection,
  statement: string,
  params: readonly unknown[] = [],
): Promise<SqlRow[]> {
  try {
    return await sql.query(statement, params);
  } catch (error) {
    throw new AuthStoreUnavailableError(error);
  }
}

/** How long a store waits between clean-ups of expired rows. */
export const AUTH_PURGE_INTERVAL_MS = 60_000;

/** Rows one clean-up deletes at most. */
export const AUTH_PURGE_BATCH = 500;

/**
 * Run `purge` on a write, at most once per interval. A failed clean-up never
 * fails the write; a full batch runs again on the next write.
 *
 * @param purge - Delete one batch; returns the rows removed
 */
export function purgeEvery(
  purge: (before: number) => Promise<number>,
): (now: number, before: number) => Promise<void> {
  let due = -Infinity;
  return async (now, before) => {
    if (now < due) return;
    due = now + AUTH_PURGE_INTERVAL_MS;
    try {
      if ((await purge(before)) >= AUTH_PURGE_BATCH) due = -Infinity;
    } catch (error) {
      console.error("oke auth: deleting expired rows failed", error);
    }
  };
}
