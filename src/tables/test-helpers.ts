/**
 * Test helper for okengine's own suites — not exported from `okengine/tables`.
 *
 * Opens a PGlite-backed OKModel client over the engine tables so a suite can
 * run against the real schema instead of a hand-written SQL fake.
 */
import { afterAll } from "bun:test";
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
  return testing(await open(), { schema: okeTestSchema(options) });
}

/**
 * Real PostgreSQL for the engine suites, or `undefined` (those cases are skipped):
 * `OKE_TEST_POSTGRES_URL`, or `DATABASE_URL` / `OKE_STORE_SQL_URL` with `OKE_TEST_POSTGRES=1`.
 */
export const OKE_TEST_POSTGRES_URL: string | undefined =
  process.env.OKE_TEST_POSTGRES_URL?.trim() ||
  (process.env.OKE_TEST_POSTGRES === "1"
    ? (process.env.DATABASE_URL ?? process.env.OKE_STORE_SQL_URL)?.trim() || undefined
    : undefined);

/** A database made for one test file. */
export interface IsolatedPostgres {
  /** The new database, on the base URL's server and credentials. */
  readonly url: string;
  /** Drop it, ending any connection still open. Runs after the file on its own; safe to call twice. */
  drop(): Promise<void>;
}

/**
 * Create a uniquely named database on the server `OKE_TEST_POSTGRES_URL` points at,
 * and drop it when the calling test file ends. Call it at the top of a suite that
 * leaves tables behind or drops the `public` schema, so files never see each
 * other's tables. `undefined` without a server (the suite skips).
 *
 * @param baseUrl - Server to create the database on
 */
export async function isolatedPostgres(
  baseUrl: string | undefined = OKE_TEST_POSTGRES_URL,
): Promise<IsolatedPostgres | undefined> {
  if (baseUrl === undefined) return undefined;
  const name = `oke_test_${process.pid}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const onServer = async (statement: string) => {
    const admin = new Bun.SQL(baseUrl, { max: 1 });
    try {
      await admin.unsafe(statement);
    } finally {
      await admin.close();
    }
  };
  await onServer(`CREATE DATABASE "${name}"`);
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  let dropped: Promise<void> | undefined;
  const drop = () => (dropped ??= onServer(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  afterAll(drop);
  return { url: url.toString(), drop };
}

/**
 * A login for the runtime on the database `baseUrl` names: not a superuser, not
 * `BYPASSRLS`, owns nothing, with DML on every table in `public` (now and later,
 * for tables `baseUrl`'s login creates). The runtime refuses `baseUrl` itself as
 * `DATABASE_URL` (OKE1114), so a suite that boots an app on a real server runs it
 * as this login. Call it from a `beforeAll` (or at the top of the file) and run `drop`
 * after the suite.
 *
 * @param baseUrl - An admin URL for the database (the login that creates the tables)
 */
export async function appLoginFor(
  baseUrl: string,
): Promise<{ readonly url: string; drop(): Promise<void> }> {
  const name = `oke_test_app_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const password = `pw${crypto.randomUUID().replaceAll("-", "")}`;
  const onServer = async (...statements: string[]) => {
    const admin = new Bun.SQL(baseUrl, { max: 1 });
    try {
      for (const statement of statements) await admin.unsafe(statement);
    } finally {
      await admin.close();
    }
  };
  await onServer(
    `CREATE ROLE "${name}" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '${password}'`,
    `DO $grant$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO "${name}"', current_database()); END $grant$`,
    `GRANT USAGE ON SCHEMA public TO "${name}"`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${name}"`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${name}"`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${name}"`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "${name}"`,
  );
  const url = new URL(baseUrl);
  url.username = name;
  url.password = password;
  return {
    url: url.toString(),
    drop: () =>
      onServer(`DROP OWNED BY "${name}"`, `DROP ROLE IF EXISTS "${name}"`).catch(() => undefined),
  };
}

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
      open: (options = {}) => testing(openBun({ url }), { schema: okeTestSchema(options) }),
    });
  }
  return variants;
}
