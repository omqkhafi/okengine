/**
 * What boot binds for `gate.auth.tenant`: the SQL store, and what a change of
 * tenants or members does to schedules, sessions and API keys.
 */

import { narrowTenantApiKeys, revokeTenantApiKeys, type ApiKeyStore } from "../auth/api-keys.ts";
import { hostBinding } from "../auth/host-stores.ts";
import type { IdentityStore } from "../auth/identity.ts";
import { revokeTenantSessions, type SessionStore } from "../auth/sessions.ts";
import { createSqlTenantStore, requireTenantTables } from "../auth/tenant-sql.ts";
import type { TenantStore, TenantStoreHooks } from "../auth/tenants.ts";
import type { SqlConnection } from "../drivers/types.ts";
import type { ClockDecl } from "../elements/clock/declare.ts";
import { orphanPerTenantCronRows, putPerTenantCronRows } from "./clock-reconcile.ts";

/**
 * Point the app's own tenant store at its SQL connection. A store passed in is
 * kept.
 *
 * @param runtime - Booted `store` element, when there is one
 * @param store - `gate.auth` tenant store
 * @throws OkeError `STORE_ENGINE_TABLES_MISSING` (OKE1115)
 */
export async function bindTenantSql(
  runtime: { primarySql(): Promise<SqlConnection | undefined> } | undefined,
  store: TenantStore,
): Promise<void> {
  const rebind = hostBinding(store);
  if (!rebind) return;
  const conn = await runtime?.primarySql();
  if (!conn) return;
  await requireTenantTables(conn);
  rebind(createSqlTenantStore(conn));
}

/** What {@link tenantHooks} reaches. */
export interface TenantHookDeps {
  readonly sessions?: SessionStore;
  readonly apiKeys?: ApiKeyStore;
  readonly identities?: IdentityStore;
  readonly clockStore?: Parameters<typeof putPerTenantCronRows>[0];
  readonly clocks: readonly ClockDecl[];
}

const logged = async (what: string, run: () => Promise<unknown>): Promise<void> => {
  try {
    await run();
  } catch (error) {
    console.error(`oke auth: ${what} failed`, error);
  }
};

/**
 * The app's side of a tenant change.
 *
 * @param deps - Stores and per-tenant schedules
 */
export function tenantHooks(deps: TenantHookDeps): TenantStoreHooks {
  const { sessions, apiKeys, identities, clockStore, clocks } = deps;
  return {
    ...(clockStore
      ? {
          onCreate: (row) => putPerTenantCronRows(clockStore, clocks, row.id),
          onDelete: (row) => orphanPerTenantCronRows(clockStore, clocks, row.id),
        }
      : {}),
    ...(identities
      ? { knownUser: async (userId) => (await identities.findUser(userId)) !== undefined }
      : {}),
    async onEnd({ tenantId, userId, keepKeys, roleScopes, at, within }) {
      await sessions?.revokeTenant(tenantId, userId, at, within);
      let keys: (() => Promise<void>) | undefined;
      if (apiKeys && !keepKeys) {
        keys = await revokeTenantApiKeys(apiKeys, tenantId, userId, at, within);
      } else if (apiKeys && userId !== undefined && roleScopes !== undefined) {
        keys = await narrowTenantApiKeys(apiKeys, tenantId, userId, roleScopes, within);
      }
      return async () => {
        // Committed: drop what this process cached meanwhile and say so.
        if (sessions) {
          await logged("revoking a tenant's sessions", () =>
            revokeTenantSessions(sessions, tenantId, userId, at),
          );
        }
        if (keys) await logged("ending a tenant's API keys", keys);
      };
    },
  };
}
