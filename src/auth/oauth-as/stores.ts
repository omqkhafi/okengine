/**
 * The stores of one Authorization Server: in memory until boot finds a SQL
 * store, then the `oke_oauth_*` tables. Callers hold one object before and after.
 */

import type { SqlConnection } from "../../drivers/types.ts";
import { requireEngineTables } from "../../drivers/pg-ddl.ts";
import { engineRef } from "../../drivers/engine-schema.ts";
import { newId } from "../../kernel/new-id.ts";
import { hostBinding, hostStore, hostVerificationStore } from "../host-stores.ts";
import { AUTH_TABLES } from "../tables.ts";
import type { VerificationStore } from "../verification.ts";
import { createSqlVerificationStore } from "../verification-sql.ts";
import { createMemoryAsStore, type AsStore } from "./store.ts";
import { createSqlAsStore } from "./store-sql.ts";
import { OAUTH_AS_TABLES } from "./tables.ts";

/** What an Authorization Server keeps. */
export interface AsStores {
  /** Keys, codes, tokens and consents. */
  readonly grants: AsStore;
  /** Consents waiting for the user's answer (`oke_verifications`). */
  readonly pending: VerificationStore;
}

/** Create the stores of an Authorization Server, in memory until {@link bindAsStoresSql}. */
export function createAsStores(): AsStores {
  return { grants: hostStore(createMemoryAsStore()), pending: hostVerificationStore() };
}

/**
 * Point the stores at the app's SQL connection.
 *
 * @param stores - From {@link createAsStores}
 * @param conn - App SQL connection
 * @throws OkeError `STORE_ENGINE_TABLES_MISSING` (OKE1115) when a table is missing
 */
export async function bindAsStoresSql(stores: AsStores, conn: SqlConnection): Promise<void> {
  await requireEngineTables(
    conn,
    "mcpOauth() (spread okeOauthTables and okeAuthTables into the schema of store.sql)",
    [...Object.values(OAUTH_AS_TABLES), AUTH_TABLES.verifications].map(engineRef),
  );
  hostBinding(stores.grants)?.(createSqlAsStore(conn));
  hostBinding(stores.pending)?.(createSqlVerificationStore(conn));
}

/** SHA-256 hex of a raw secret (codes / refresh tokens are never stored raw). */
export async function hashSecret(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Cryptographically random id (no dashes), same hygiene as session ids. */
export function cryptoId(): string {
  return newId();
}
