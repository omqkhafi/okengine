/**
 * A database with no engine tables: every engine store stops at open with OKE1115 and
 * sends no DDL. The runtime logs in as `oke_app`, which cannot `CREATE`, so the migration
 * role makes the tables (`okeTables`, `okeVaultTables`, `okeAuthTables`, `okeConsoleTables`).
 */
import { describe, expect, test } from "bun:test";

import { bindHostApiKeySql } from "../auth/api-key-sql.ts";
import { createApiKeyStore } from "../auth/api-keys.ts";
import { bindHostIdentitySql } from "../auth/identity-sql.ts";
import { createIdentityStore } from "../auth/identity.ts";
import { openConsolePersistence } from "../console/server/operator-db.ts";
import { openPostgresChannelLedger } from "../elements/channel/sql-ledger.ts";
import { createStoreCache } from "../elements/store/cache.ts";
import { openCacheInvalidation } from "../elements/store/cache-bus.ts";
import { openSqlKvNamespace } from "../elements/store/kv-sql.ts";
import { createBuiltinVaultAdapter } from "../elements/vault/builtin-adapter.ts";
import { requireVaultTables } from "../elements/vault/storage.ts";
import { createPostgresAgentEventStore } from "../kernel/agent-event-store.ts";
import { createPostgresDecisionLabelStore } from "../kernel/decision-label-store.ts";
import { OkeError } from "../kernel/errors.ts";
import { CdcOutbox } from "./cdc-outbox.ts";
import { createPostgresCronStore } from "./clock-postgres.ts";
import { createPostgresInstanceStore } from "./instances-postgres.ts";
import { createPostgresJournalStore } from "./journal-postgres.ts";
import { openPostgresSignal } from "./signal-postgres.ts";
import type { SqlConnection } from "./types.ts";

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
  [
    "signal",
    "oke_signal_messages",
    (sql) => openPostgresSignal({ sql: sql as never, signals: new Map() }),
  ],
  ["instances", "oke_instances", (sql) => createPostgresInstanceStore({ sql: sql as never })],
  ["CDC outbox", "oke_cdc_outbox", (sql) => new CdcOutbox(sql as never).ensure()],
  [
    "cache bus",
    "oke_cache_invalidations",
    async (sql) => {
      const bus = openCacheInvalidation(createStoreCache(), {
        kind: "postgres",
        sql: async () => sql as never,
      });
      try {
        await bus.poll();
      } finally {
        await bus.stop();
      }
    },
  ],
  [
    "durable KV",
    "oke_kv",
    (sql) =>
      openSqlKvNamespace({ conn: sql as unknown as SqlConnection, namespace: "n", now: Date.now }),
  ],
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
  [
    "identity",
    "oke_identities",
    (sql) => bindHostIdentitySql(sql as unknown as SqlConnection, createIdentityStore()),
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
