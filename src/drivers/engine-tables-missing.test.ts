/**
 * A database with no engine tables: every engine store stops at open with OKE1115 and
 * sends no DDL. The runtime logs in as `oke_app`, which cannot `CREATE`, so the migration
 * role makes the tables (`okeTables`, `okeVaultTables`, `okeAuthTables`, `okeConsoleTables`).
 */
import { describe, expect, test } from "bun:test";

import { bindHostApiKeySql } from "../auth/api-key-sql.ts";
import { createApiKeyStore } from "../auth/api-keys.ts";
import { bindAsStoresSql, createAsStores } from "../auth/oauth-as/stores.ts";
import { bindHostAuthSql } from "../auth/host-sql.ts";
import {
  hostIdentityStore,
  hostSessionStore,
  hostVerificationStore,
  hostTwoFactorStore,
  hostPasskeyStore,
} from "../auth/host-stores.ts";
import { resolveAuthSchema } from "../auth/schema.ts";
import { createSessionStore } from "../auth/sessions.ts";
import { openConsolePersistence } from "../console/server/operator-db.ts";
import { openPostgresChannelLedger } from "../elements/channel/sql-ledger.ts";
import { createBuiltinVaultAdapter } from "../elements/vault/builtin-adapter.ts";
import { requireVaultTables, withVaultErrors } from "../elements/vault/storage.ts";
import { createPostgresAgentEventStore } from "../kernel/agent-event-store.ts";
import { createPostgresDecisionLabelStore } from "../kernel/decision-label-store.ts";
import { OkeError } from "../kernel/errors.ts";
import { createPostgresCronStore } from "./clock-postgres.ts";
import { createPostgresInstanceStore } from "./instances-postgres.ts";
import { createPostgresJournalStore } from "./journal-postgres.ts";
import type { SqlConnection } from "./types.ts";
import { isolatedPostgres } from "../tables/test-helpers.ts";

/** Bind what `gate.auth` makes itself, as boot does. */
const bindAuth = (sql: unknown, sessions = hostSessionStore()) =>
  bindHostAuthSql(sql as SqlConnection, {
    identities: hostIdentityStore(),
    sessions,
    verifications: hostVerificationStore(),
    twoFactors: hostTwoFactorStore(),
    passkeys: hostPasskeyStore(),
    schema: resolveAuthSchema({}),
  });

/** An empty database: the catalog knows no table, and every statement is recorded. */
function emptyDatabase() {
  const statements: string[] = [];
  const sql = {
    statements,
    async query(statement: string) {
      statements.push(statement);
      if (/to_regclass/i.test(statement)) return [{ found: null }];
      return [];
    },
    async exec(statement: string) {
      statements.push(statement);
      return { changes: 0 };
    },
    async execute(statement: string) {
      statements.push(statement);
    },
    async begin<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(sql);
    },
    async close() {},
  };
  return sql;
}

/** The OKE1115 a promise rejects with, and the statements the database saw. */
async function stoppedWith(
  open: (sql: ReturnType<typeof emptyDatabase>) => Promise<unknown>,
): Promise<{ error: OkeError; statements: string[] }> {
  const sql = emptyDatabase();
  const error = await open(sql).then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(OkeError);
  return { error: error as OkeError, statements: sql.statements };
}

const DDL = /^\s*(CREATE|ALTER|DROP|GRANT)\b/i;

const cases: ReadonlyArray<readonly [string, string, Parameters<typeof stoppedWith>[0]]> = [
  ["journal", "oke_journal_runs", (sql) => createPostgresJournalStore({ sql: sql as never })],
  ["clock", "oke_crons", (sql) => createPostgresCronStore({ sql: sql as never })],
  ["instances", "oke_instances", (sql) => createPostgresInstanceStore({ sql: sql as never })],
  ["channel ledger", "oke_channel_receipt", (sql) => openPostgresChannelLedger(sql as never)],
  ["agent events", "oke_agent_event", (sql) => createPostgresAgentEventStore(sql as never)],
  [
    "decision labels",
    "oke_decision_labels",
    (sql) => createPostgresDecisionLabelStore(sql as never),
  ],
  [
    "vault",
    "oke_vault_secrets",
    (sql) =>
      requireVaultTables({ query: (s) => sql.query(s) as never, execute: (s) => sql.execute(s) }),
  ],
  [
    "API keys",
    "oke_api_keys",
    (sql) => bindHostApiKeySql(sql as unknown as SqlConnection, createApiKeyStore()),
  ],
  ["identity", "oke_identities", (sql) => bindAuth(sql)],
  ["sessions", "oke_refresh_tokens", (sql) => bindAuth(sql)],
  ["verifications", "oke_verifications", (sql) => bindAuth(sql, createSessionStore())],
  [
    "OAuth server",
    "oke_oauth_signing_keys",
    (sql) => bindAsStoresSql(createAsStores(), sql as unknown as SqlConnection),
  ],
  [
    "Console operators",
    "oke_operators",
    (sql) =>
      openConsolePersistence(process.cwd(), {
        connection: sql as unknown as SqlConnection,
        envSecret: "s",
      }),
  ],
];

describe("an engine store on a database with no engine tables", () => {
  for (const [name, table, open] of cases) {
    test(`${name}: OKE1115 naming ${table}, and no DDL`, async () => {
      const { error, statements } = await stoppedWith(open);
      expect(error.code).toBe(1115);
      expect(error.message).toContain(table);
      expect(error.message).toMatch(/oke migrate/);
      expect(statements.filter((statement) => DDL.test(statement))).toEqual([]);
    });
  }

  test("a vault adapter surfaces OKE1115, not a backend error", async () => {
    const sql = emptyDatabase();
    const adapter = createBuiltinVaultAdapter({
      db: { query: (s) => sql.query(s) as never, execute: (s) => sql.execute(s) },
    });
    const error = await adapter.initialize().then(
      () => undefined,
      (err: unknown) => err,
    );
    expect((error as OkeError | undefined)?.code).toBe(1115);
  });
});

// A fresh app with the built-in vault on and no `okeVaultTables`: schema `oke` is there,
// and `oke_vault` was granted nothing in it, so PostgreSQL refuses `to_regclass`.
const server = await isolatedPostgres();

describe.skipIf(server === undefined)("a vault role with no USAGE on schema oke", () => {
  /** Run `body` as a login-less role that owns nothing, on a database with schema `oke`. */
  async function asBareRole(
    setup: readonly string[],
    body: (db: Parameters<typeof requireVaultTables>[0]) => Promise<void>,
  ): Promise<void> {
    const role = `oke_test_bare_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const sql = new Bun.SQL(server!.url, { max: 1 });
    try {
      for (const statement of ["CREATE SCHEMA IF NOT EXISTS oke", ...setup]) {
        await sql.unsafe(statement);
      }
      await sql.unsafe(`CREATE ROLE "${role}"`);
      await sql.unsafe(`SET ROLE "${role}"`);
      await body(
        withVaultErrors({
          query: async <T>(s: string) => (await sql.unsafe(s)) as T[],
          execute: async (s) => {
            await sql.unsafe(s);
          },
        }),
      );
    } finally {
      await sql.unsafe("RESET ROLE");
      await sql.unsafe(`DROP ROLE IF EXISTS "${role}"`);
      await sql.close();
    }
  }

  test("missing tables are OKE1115, not a wrong login", async () => {
    await asBareRole([], async (db) => {
      const error = await requireVaultTables(db).catch((err: unknown) => err);
      expect((error as OkeError).code).toBe(1115);
      expect((error as OkeError).message).toContain("oke_vault_secrets");
    });
  });

  test("tables that are there and refused are still a permission error", async () => {
    await asBareRole(["CREATE TABLE oke.oke_vault_secrets (id text)"], async (db) => {
      const error = await requireVaultTables(db).catch((err: unknown) => err);
      expect((error as Error).message).toContain("permission denied");
    });
  });
});
