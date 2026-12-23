/**
 * `oke_vault_secrets` tenant RLS — same concurrent-identity proof as
 * domain tables: two tenants, one shared connection, row-level
 * isolation via `oke.tenant()`.
 *
 * The tables come from a migration; the policy is attached by {@link installOkeRlsHelpers}
 * (`oke db push`), never by the runtime's {@link requireVaultTables}.
 *
 * Runs on PGlite, and on real PostgreSQL when `OKE_TEST_POSTGRES_URL` is set.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  applyEngineTables,
  isolatedPostgres,
  pgliteWithEngineTables,
  type EngineTablesPglite,
} from "../../tables/test-helpers.ts";
import { installOkeRlsHelpers } from "../../drivers/pg-rls.ts";
import { connectPostgres } from "../../drivers/postgres.ts";
import type { SqlConnection } from "../../drivers/types.ts";
import { createSqlStoreHandle, type SqlStoreHandle } from "../store/sql-session.ts";
import { sqlConnectionAsExec } from "./builtin-adapter.ts";
import { requireVaultTables } from "./storage.ts";

const CIPHER = String.raw`'\x00'::bytea`;

const SEED = `
INSERT INTO oke_vault_secrets (path, encrypted_value, iv, auth_tag, version, tenant_id)
VALUES
  ('acme/stripe', ${CIPHER}, ${CIPHER}, ${CIPHER}, 1, 'acme'),
  ('globex/stripe', ${CIPHER}, ${CIPHER}, ${CIPHER}, 1, 'globex'),
  ('GLOBAL_KEY', ${CIPHER}, ${CIPHER}, ${CIPHER}, 1, NULL)
`;

/** Every policy on the table, one per command. */
const POLICIES = [
  { policyname: "oke_vault_secrets_delete", cmd: "DELETE" },
  { policyname: "oke_vault_secrets_insert", cmd: "INSERT" },
  { policyname: "oke_vault_secrets_select", cmd: "SELECT" },
  { policyname: "oke_vault_secrets_update", cmd: "UPDATE" },
];

/** The policy of earlier releases, as they created it. */
const OLD_POLICY = `CREATE POLICY oke_vault_secrets_tenant ON oke_vault_secrets
  AS PERMISSIVE FOR ALL TO public
  USING (tenant_id = oke.tenant() OR tenant_id IS NULL)
  WITH CHECK (tenant_id = oke.tenant() OR tenant_id IS NULL)`;

function policiesOf(on: SqlConnection) {
  return on.query(
    `SELECT policyname, cmd FROM pg_policies
     WHERE tablename = 'oke_vault_secrets' ORDER BY policyname`,
  );
}

const insertRow = (path: string, tenant: string) =>
  `INSERT INTO oke_vault_secrets (path, encrypted_value, iv, auth_tag, version, tenant_id)
   VALUES ('${path}', ${CIPHER}, ${CIPHER}, ${CIPHER}, 9, ${tenant})`;

const servers = [await isolatedPostgres(), await isolatedPostgres(), await isolatedPostgres()];

/** A database with the vault tables, as a migration leaves it. */
type OpenVaultDatabase = () => Promise<EngineTablesPglite>;

/** `server` is one of {@link servers}: each open takes a database nothing has installed on. */
const postgresWithVault =
  (server: number): OpenVaultDatabase =>
  async () => {
    const { url } = servers[server]!;
    await applyEngineTables(url, { vault: true });
    const conn = await connectPostgres({ url });
    return { conn, close: () => conn.close() };
  };

const pgliteWithVault: OpenVaultDatabase = () => pgliteWithEngineTables({ vault: true });

const VARIANTS: ReadonlyArray<readonly [string, ReadonlyArray<OpenVaultDatabase>]> = [
  ["pglite", [pgliteWithVault, pgliteWithVault, pgliteWithVault]],
  ...(servers[0] === undefined ? [] : [["postgres", [0, 1, 2].map(postgresWithVault)] as const]),
];
describe.each(VARIANTS)("%s", (name, opens) => {
  let database: EngineTablesPglite;
  let conn: SqlConnection;
  /** Stamped as tenant acme. */
  let asAcme: SqlStoreHandle;
  /** Stamped as tenant globex. */
  let asGlobex: SqlStoreHandle;
  /** No stamp — table-owner / superuser bypass (ENABLE without FORCE). */
  let asOwner: SqlStoreHandle;

  beforeAll(async () => {
    database = await opens[0]!();
    conn = database.conn;
    await installOkeRlsHelpers((sql) => conn.exec(sql));
    await requireVaultTables(sqlConnectionAsExec(conn));
    await conn.exec(SEED);
    const handle = (tenantId?: string) =>
      createSqlStoreHandle("sql:app", {
        connection: conn,
        classifications: new Map(),
        routedRole: "primary",
        domainDdl: "off",
        ...(tenantId === undefined
          ? {}
          : { rls: { gate: "member", userId: "u1", scopes: ["member"], tenantId } }),
      });
    asAcme = handle("acme");
    asGlobex = handle("globex");
    asOwner = handle();
  }, 30_000);

  afterAll(async () => {
    await database.close();
  });

  describe(`oke_vault_secrets tenant RLS (${name})`, () => {
    test("production DDL installed one policy per command", async () => {
      expect(await policiesOf(conn)).toEqual(POLICIES);
    });

    test("sequential identities see own tenant plus global NULL rows", async () => {
      const acme = await asAcme.raw(`SELECT path, tenant_id FROM oke_vault_secrets ORDER BY path`);
      const globex = await asGlobex.raw(
        `SELECT path, tenant_id FROM oke_vault_secrets ORDER BY path`,
      );
      expect(acme).toEqual([
        { path: "GLOBAL_KEY", tenant_id: null },
        { path: "acme/stripe", tenant_id: "acme" },
      ]);
      expect(globex).toEqual([
        { path: "GLOBAL_KEY", tenant_id: null },
        { path: "globex/stripe", tenant_id: "globex" },
      ]);
    });

    test("concurrent identities do not leak across the shared connection", async () => {
      const [acme, globex, acmeAgain] = await Promise.all([
        asAcme.raw(`SELECT path, tenant_id FROM oke_vault_secrets ORDER BY path`),
        asGlobex.raw(`SELECT path, tenant_id FROM oke_vault_secrets ORDER BY path`),
        asAcme.raw(`SELECT path, tenant_id FROM oke_vault_secrets ORDER BY path`),
      ]);
      expect(acme).toEqual([
        { path: "GLOBAL_KEY", tenant_id: null },
        { path: "acme/stripe", tenant_id: "acme" },
      ]);
      expect(globex).toEqual([
        { path: "GLOBAL_KEY", tenant_id: null },
        { path: "globex/stripe", tenant_id: "globex" },
      ]);
      expect(acmeAgain).toEqual([
        { path: "GLOBAL_KEY", tenant_id: null },
        { path: "acme/stripe", tenant_id: "acme" },
      ]);
    });

    test("unstamped owner still sees every ciphertext row", async () => {
      const rows = await asOwner.raw(`SELECT path, tenant_id FROM oke_vault_secrets ORDER BY path`);
      expect(rows).toEqual([
        { path: "GLOBAL_KEY", tenant_id: null },
        { path: "acme/stripe", tenant_id: "acme" },
        { path: "globex/stripe", tenant_id: "globex" },
      ]);
    });
  });

  describe(`oke_vault_secrets writes as a tenant (${name})`, () => {
    /** `path → version` for every row, read as the owner. */
    const everyRow = () =>
      asOwner.raw(`SELECT path, version, tenant_id FROM oke_vault_secrets ORDER BY path`);

    test("global and other-tenant rows cannot be inserted, updated, or deleted", async () => {
      const before = await everyRow();
      for (const statement of [
        insertRow("PLANTED", "NULL"),
        insertRow("globex/planted", "'globex'"),
        `UPDATE oke_vault_secrets SET tenant_id = NULL WHERE path = 'acme/stripe'`,
        `UPDATE oke_vault_secrets SET tenant_id = 'globex' WHERE path = 'acme/stripe'`,
      ]) {
        await expect(asAcme.raw(statement)).rejects.toThrow();
      }
      for (const path of ["GLOBAL_KEY", "globex/stripe"]) {
        expect(
          await asAcme.raw(
            `UPDATE oke_vault_secrets SET version = 2 WHERE path = '${path}' RETURNING path`,
          ),
        ).toEqual([]);
        expect(
          await asAcme.raw(`DELETE FROM oke_vault_secrets WHERE path = '${path}' RETURNING path`),
        ).toEqual([]);
      }
      expect(await everyRow()).toEqual(before);
    });

    test("own rows can be inserted, updated, and deleted", async () => {
      const before = await everyRow();
      expect(await asAcme.raw(`${insertRow("acme/new", "'acme'")} RETURNING path`)).toEqual([
        { path: "acme/new" },
      ]);
      expect(
        await asAcme.raw(
          `UPDATE oke_vault_secrets SET version = 10 WHERE path = 'acme/new' RETURNING version`,
        ),
      ).toEqual([{ version: 10 }]);
      expect(
        await asAcme.raw(`DELETE FROM oke_vault_secrets WHERE path = 'acme/new' RETURNING path`),
      ).toEqual([{ path: "acme/new" }]);
      expect(await everyRow()).toEqual(before);
    });
  });

  describe(`oke_vault_secrets tenant RLS — install (${name})`, () => {
    test("helper install attaches the policies after the table exists", async () => {
      const lateDb = await opens[1]!();
      const late = lateDb.conn;
      try {
        await requireVaultTables(sqlConnectionAsExec(late));
        expect(await policiesOf(late)).toEqual([]);
        await installOkeRlsHelpers((sql) => late.exec(sql));
        expect(await policiesOf(late)).toEqual(POLICIES);
      } finally {
        await lateDb.close();
      }
    });

    test("a re-install replaces the old FOR ALL policy, and stays idempotent", async () => {
      const oldDb = await opens[2]!();
      const old = oldDb.conn;
      try {
        await installOkeRlsHelpers((sql) => old.exec(sql));
        for (const { policyname } of POLICIES) {
          await old.exec(`DROP POLICY ${policyname} ON oke_vault_secrets`);
        }
        await old.exec(OLD_POLICY);
        await installOkeRlsHelpers((sql) => old.exec(sql));
        expect(await policiesOf(old)).toEqual(POLICIES);
        await installOkeRlsHelpers((sql) => old.exec(sql));
        expect(await policiesOf(old)).toEqual(POLICIES);
      } finally {
        await oldDb.close();
      }
    });
  });
});
