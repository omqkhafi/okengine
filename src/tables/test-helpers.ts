/**
 * Test helper for okengine's own suites — not exported from `okengine/tables`.
 *
 * Opens a PGlite-backed OKModel client over the engine tables so a suite can
 * run against the real schema instead of a hand-written SQL fake.
 */
import { schema } from "okmodel/pg";
import { open } from "okmodel/pg/pglite";
import { columnTenancy } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { okeAuthTables, okeTables, okeVaultTables } from "./index.ts";

/** Engine tables beyond core that a suite wants. */
export interface OkeTestModelOptions {
  /** Add `okeAuthTables`. */
  readonly auth?: boolean;
  /** Add `okeVaultTables`. */
  readonly vault?: boolean;
}

/**
 * The schema a suite connects to: the engine tables under text tenancy.
 *
 * @param options - Extra groups
 */
export function okeTestSchema(options: OkeTestModelOptions = {}) {
  return schema({
    tables: [
      ...okeTables,
      ...(options.auth === true ? okeAuthTables : []),
      ...(options.vault === true ? okeVaultTables : []),
    ],
    tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  });
}

/**
 * Open an in-memory PGlite database with the engine tables applied.
 * `close()` on the result drops them and closes the pool.
 *
 * @param options - Extra groups
 */
export async function openOkeTestModel(options: OkeTestModelOptions = {}) {
  return testing(okeTestSchema(options), { driver: await open() });
}
