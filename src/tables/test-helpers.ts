/**
 * Test helper for okengine's own suites — not exported from `okengine/tables`.
 *
 * Opens a PGlite-backed OKModel client over the engine tables so a suite can
 * run against the real schema instead of a hand-written SQL fake.
 */
import { afterAll } from "bun:test";
import { cpSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "okmodel/pg";
import { connect as connectBun, open as openBun } from "okmodel/pg/bun";
import { open, open as openPglite } from "okmodel/pg/pglite";
import { columnTenancy } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { ENGINE_SCHEMA } from "../drivers/engine-schema.ts";
import {
  okeAuthTables,
  okeConsoleTables,
  okeOauthTables,
  okeTables,
  okeTenantTables,
  okeVaultTables,
} from "./index.ts";

/** Engine tables beyond core that a suite wants. */
export interface OkeTestModelOptions {
  /** Add `okeAuthTables`. */
  readonly auth?: boolean;
  /** Add `okeVaultTables`. */
  readonly vault?: boolean;
  /** Add `okeTenantTables`. */
  readonly tenants?: boolean;
  /** Add `okeOauthTables`. */
  readonly oauth?: boolean;
  /** Add `okeConsoleTables` (schema `oke_console`). */
  readonly console?: boolean;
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
      ...(options.oauth === true ? okeOauthTables : []),
      ...(options.tenants === true ? okeTenantTables : []),
      ...(options.vault === true ? okeVaultTables : []),
      ...(options.console === true ? okeConsoleTables : []),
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
 * `BYPASSRLS`, owns nothing, with DML on every table in `public` and `oke` (now and later,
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
    // The engine's schema may not exist yet: the suite creates its tables after this.
    `CREATE SCHEMA IF NOT EXISTS ${ENGINE_SCHEMA}`,
    ...["public", ENGINE_SCHEMA].flatMap((schema) => [
      `GRANT USAGE ON SCHEMA ${schema} TO "${name}"`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO "${name}"`,
      `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO "${name}"`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${name}"`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT USAGE, SELECT ON SEQUENCES TO "${name}"`,
    ]),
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

/** What {@link pgliteWithEngineTables} opens. */
export interface EngineTablesPglite {
  /** An OKE SQL connection on a database that already has the engine tables, as a migration would leave it. */
  readonly conn: import("../drivers/types.ts").SqlConnection;
  /** Close the connection and delete its data directory. */
  close(): Promise<void>;
}

const pgliteTemplates = new Map<string, Promise<string>>();

/**
 * A PGlite data directory with the engine tables applied by OKModel, made once per process
 * for each option set. Each caller copies it, so a test starts from tables a migration made
 * and runs no DDL of its own.
 *
 * @param options - Extra groups
 */
function pgliteTemplate(options: OkeTestModelOptions): Promise<string> {
  const key = JSON.stringify([
    options.auth === true,
    options.oauth === true,
    options.vault === true,
    options.console === true,
    options.tenants === true,
  ]);
  let made = pgliteTemplates.get(key);
  if (made === undefined) {
    made = (async () => {
      const dir = await mkdtemp(join(tmpdir(), "oke-engine-template-"));
      const pool = await openPglite({ dataDir: dir });
      const applied = await testing(pool, { schema: okeTestSchema(options) });
      // Closing the client closes the pool; the harness's own `close` would drop the tables.
      await applied.db.close();
      process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
      return dir;
    })();
    pgliteTemplates.set(key, made);
  }
  return made;
}

/**
 * A PGlite data directory that already has the engine tables, as a migration leaves it. Pass
 * `dir` as the SQL URL of a runtime under test; `remove` deletes the copy.
 *
 * @param options - Extra groups
 */
export async function engineTablesDir(
  options: OkeTestModelOptions = {},
): Promise<{ readonly dir: string; remove(): void }> {
  const template = await pgliteTemplate(options);
  const dir = await mkdtemp(join(tmpdir(), "oke-engine-db-"));
  cpSync(template, dir, { recursive: true });
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Put a copy of the engine-table database at `path` (a PGlite data directory that does not exist
 * yet), for a test that hands the path to another process.
 *
 * @param path - Where the data directory goes
 * @param options - Extra groups
 */
export async function copyEngineTablesTo(
  path: string,
  options: OkeTestModelOptions = {},
): Promise<void> {
  cpSync(await pgliteTemplate(options), path, { recursive: true });
}

/**
 * Open OKE's PGlite connection on a copy of a database that has the engine tables, so a driver
 * under test finds them where the migration role would have put them.
 *
 * @param options - Extra groups
 */
export async function pgliteWithEngineTables(
  options: OkeTestModelOptions = {},
): Promise<EngineTablesPglite> {
  const copy = await engineTablesDir(options);
  const { connectPglite } = await import("../drivers/pglite.ts");
  const conn = await connectPglite({ url: copy.dir });
  return {
    conn,
    async close() {
      await conn.close();
      copy.remove();
    },
  };
}

/**
 * Apply the engine tables to a real database the way a migration would, and give back a
 * `close` that drops them. For suites that open a driver by URL on a server.
 *
 * @param url - Admin URL of the database
 * @param options - Extra groups
 */
export async function applyEngineTables(
  url: string,
  options: OkeTestModelOptions = {},
): Promise<{ close(): Promise<void> }> {
  return testing(openBun({ url }), { schema: okeTestSchema(options) });
}
