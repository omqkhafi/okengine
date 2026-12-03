/**
 * Test helper for okengine's own suites — not exported from `okengine/tables`.
 *
 * Opens a PGlite-backed OKModel client over the engine tables so a suite can
 * run against the real schema instead of a hand-written SQL fake.
 */
import { schema } from "okmodel/pg";
import { connect as connectBun, open as openBun } from "okmodel/pg/bun";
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

/** Real PostgreSQL for the engine suites, or `undefined` (those cases are skipped). */
export const OKE_TEST_POSTGRES_URL = process.env.OKE_TEST_POSTGRES_URL?.trim() || undefined;

/** One database an engine-state suite runs on. */
export interface OkeModelVariant {
  /** `pglite` (in-process) or `postgres` (real, through Bun.sql). */
  readonly name: "pglite" | "postgres";
  /**
   * Open a database with the engine tables applied.
   * `close()` on the result drops them and closes the pool.
   *
   * @param options - Extra groups
   */
  open(options?: OkeTestModelOptions): Promise<OkeTestModel>;
}

/** The harness {@link openOkeTestModel} returns. */
export type OkeTestModel = Awaited<ReturnType<typeof openOkeTestModel>>;

/**
 * Open a second, independent client on the same real database, as another
 * process of the same app would. PGlite is one in-process database, so it has none.
 *
 * @param options - Extra groups (the first client's)
 */
export function openOkeSecondClient(options: OkeTestModelOptions = {}) {
  if (OKE_TEST_POSTGRES_URL === undefined) {
    throw new Error("openOkeSecondClient needs OKE_TEST_POSTGRES_URL");
  }
  return connectBun(OKE_TEST_POSTGRES_URL, { schema: okeTestSchema(options) });
}

/**
 * The databases a suite is parameterised over: PGlite always, real PostgreSQL
 * when `OKE_TEST_POSTGRES_URL` is set. Suites run on a real database serially,
 * because each open applies and each close drops the same tables.
 */
export function okeModelVariants(): readonly OkeModelVariant[] {
  const variants: OkeModelVariant[] = [{ name: "pglite", open: openOkeTestModel }];
  if (OKE_TEST_POSTGRES_URL !== undefined) {
    const url = OKE_TEST_POSTGRES_URL;
    variants.push({
      name: "postgres",
      open: (options = {}) => testing(okeTestSchema(options), { driver: openBun({ url }) }),
    });
  }
  return variants;
}
