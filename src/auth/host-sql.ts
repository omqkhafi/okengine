/**
 * Point `gate.auth`'s stores at the app's SQL connection at boot. Nothing is
 * loaded: every row is read by key when a request needs it.
 */

import { engineRef } from "../drivers/engine-schema.ts";
import { requireEngineTables } from "../drivers/pg-ddl.ts";
import type { SqlConnection } from "../drivers/types.ts";
import type { ResolvedGateAuth } from "./config.ts";
import { hostBinding } from "./host-stores.ts";
import { createSqlIdentityStore } from "./identity-sql.ts";
import { createSqlPasskeyStore } from "./passkey-sql.ts";
import {
  AUTH_MODEL_DEFAULT_FIELDS,
  AUTH_MODEL_DEFAULT_TABLES,
  type AuthCoreModel,
} from "./schema.ts";
import { createSqlSessionStore } from "./session-sql.ts";
import { AUTH_TABLES } from "./tables.ts";
import { createSqlTwoFactorStore } from "./two-factor-sql.ts";
import { createSqlVerificationStore } from "./verification-sql.ts";

/** The parts of `gate.auth` boot binds. */
export type HostAuthStores = Pick<
  ResolvedGateAuth,
  "sessions" | "identities" | "verifications" | "twoFactors" | "passkeys" | "schema"
>;

/** Models the engine writes under fixed table and column names. */
const WRITTEN: readonly AuthCoreModel[] = [
  "user",
  "account",
  "session",
  "refreshToken",
  "verification",
  "apiKeys",
];

/**
 * Refuse a renamed table or column: the engine would write to the default one.
 *
 * @param schema - Resolved `gate.auth` schema
 * @throws Error naming the option
 */
export function assertAuthSchemaHonoured(schema: ResolvedGateAuth["schema"]): void {
  const renamed: string[] = [];
  for (const name of WRITTEN) {
    const model = schema.models[name];
    if (model.tableName !== AUTH_MODEL_DEFAULT_TABLES[name]) {
      renamed.push(`gate.auth.${name}.modelName`);
    }
    const defaults = AUTH_MODEL_DEFAULT_FIELDS[name];
    for (const [field, column] of Object.entries(model.fields)) {
      if (defaults[field] !== column) {
        renamed.push(`gate.auth.${name}.fields.${field}`);
      }
    }
  }
  if (renamed.length > 0) {
    throw new Error(
      `gate.auth: ${renamed.join(", ")} cannot be used with a SQL store: the engine writes ` +
        "the tables and columns of okeAuthTables. Remove the option.",
    );
  }
}

/**
 * Bind every host-made store on `conn`.
 *
 * @param conn - App SQL connection
 * @param auth - Resolved `gate.auth`
 * @throws OkeError `STORE_ENGINE_TABLES_MISSING` (OKE1115) when a table is missing
 */
export async function bindHostAuthSql(conn: SqlConnection, auth: HostAuthStores): Promise<void> {
  assertAuthSchemaHonoured(auth.schema);
  const identities = hostBinding(auth.identities);
  const sessions = auth.sessions === undefined ? undefined : hostBinding(auth.sessions);
  const verifications = hostBinding(auth.verifications);
  const twoFactors = hostBinding(auth.twoFactors);
  const passkeys = hostBinding(auth.passkeys);
  await requireEngineTables(conn, "built-in auth", [
    ...(identities ? [engineRef(AUTH_TABLES.identities), engineRef(AUTH_TABLES.credentials)] : []),
    ...(sessions ? [engineRef(AUTH_TABLES.sessions), engineRef(AUTH_TABLES.refreshTokens)] : []),
    ...(verifications ? [engineRef(AUTH_TABLES.verifications)] : []),
    ...(twoFactors ? [engineRef(AUTH_TABLES.twoFactor)] : []),
    ...(passkeys ? [engineRef(AUTH_TABLES.passkeys)] : []),
  ]);
  identities?.(createSqlIdentityStore(conn));
  sessions?.(createSqlSessionStore(conn));
  verifications?.(createSqlVerificationStore(conn));
  twoFactors?.(createSqlTwoFactorStore(conn));
  passkeys?.(createSqlPasskeyStore(conn));
}

/** Runtime that can open the app's shared primary SQL connection. */
export interface HostAuthSqlRuntime {
  primarySql(): Promise<SqlConnection | undefined>;
}

/**
 * {@link bindHostAuthSql} through {@link HostAuthSqlRuntime.primarySql}. An app
 * with no SQL store keeps sign-ins in memory.
 *
 * @param runtime - Booted `store` element
 * @param auth - Resolved `gate.auth`
 */
export async function bindHostAuthSqlFromStore(
  runtime: HostAuthSqlRuntime,
  auth: HostAuthStores,
): Promise<void> {
  const conn = await runtime.primarySql();
  if (conn) await bindHostAuthSql(conn, auth);
}
