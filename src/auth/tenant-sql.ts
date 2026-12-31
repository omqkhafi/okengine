/**
 * {@link TenantStore} on PostgreSQL: `oke.oke_tenants`,
 * `oke.oke_tenant_members` and `oke.oke_tenant_roles` (`okeTenantTables`).
 *
 * A change locks the tenant's row, so changes of one tenant take turns on
 * every instance. A request reads its membership in one statement, cached at
 * most 60 s. A database failure is {@link AuthStoreUnavailableError}, never
 * "not a member".
 */

import { engineRef } from "../drivers/engine-schema.ts";
import { requireEngineTables } from "../drivers/pg-ddl.ts";
import type { SqlConnection } from "../drivers/types.ts";
import { onAuthChange, SCOPE_CACHE_TTL_MS } from "./live-scopes.ts";
import { pageOf } from "./page.ts";
import { AuthStoreUnavailableError } from "./sessions.ts";
import { ask, numberOrNull, stringList } from "./sql-rows.ts";
import type { TenantMemberRow, TenantRoleRow, TenantRow } from "./tables.ts";
import { AUTH_TENANT_TABLES } from "./tenant-tables.ts";
import {
  slugTaken,
  tenantExists,
  type TenantAccess,
  type TenantStore,
  type TenantTx,
} from "./tenants.ts";

const T = engineRef(AUTH_TENANT_TABLES.tenants);
const M = engineRef(AUTH_TENANT_TABLES.tenantMembers);
const R = engineRef(AUTH_TENANT_TABLES.tenantRoles);

const MEMBER_COLUMNS = "id, tenant_id, user_id, role, created_at";
const ROLE_COLUMNS = "tenant_id, role_name, scopes, created_at, updated_at";

/** Most memberships one instance keeps cached. */
export const TENANT_CACHE_MAX = 10_000;

/**
 * Check the tenant tables are there.
 *
 * @param conn - App SQL connection
 * @throws OkeError `STORE_ENGINE_TABLES_MISSING` (OKE1115)
 */
export async function requireTenantTables(conn: SqlConnection): Promise<void> {
  await requireEngineTables(
    conn,
    "gate.auth.tenant (spread okeTenantTables into the schema of store.sql)",
    [T, M, R],
  );
}

/**
 * Tenants on a SQL connection.
 *
 * @param sql - Connection
 */
export function createSqlTenantStore(sql: SqlConnection): TenantStore {
  const cache = new Map<string, { readonly at: number; readonly access: TenantAccess }>();
  // A change that lands while a read is in flight must not be cached over.
  let epoch = 0;
  onAuthChange((change) => {
    if (change.kind !== "membership" && change.kind !== "role") return;
    epoch++;
    cache.clear();
  });

  // PGlite has one connection, so a second transaction would run inside the first:
  // changes take turns here instead. PostgreSQL takes them on the row lock.
  let queue: Promise<unknown> = Promise.resolve();
  const turn = <T_>(run: () => Promise<T_>): Promise<T_> => {
    if (sql.driverId !== "pglite") return run();
    const next = queue.then(run);
    queue = next.catch(() => undefined);
    return next;
  };

  return {
    async create(tenant, owner) {
      const rows = await ask(
        sql,
        `WITH tenant AS (
           INSERT INTO ${T} (id, name, slug, created_at, created_by)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id
         )
         INSERT INTO ${M} (${MEMBER_COLUMNS})
         SELECT ?::text, id, ?::text, ?::text, ?::bigint FROM tenant
         RETURNING tenant_id`,
        [
          tenant.id,
          tenant.name,
          tenant.slug,
          tenant.createdAt,
          tenant.createdBy,
          owner.id,
          owner.userId,
          owner.role,
          owner.createdAt,
        ],
      );
      if (rows.length > 0) return;
      const taken = await ask(sql, `SELECT id FROM ${T} WHERE id = ?`, [tenant.id]);
      throw taken.length > 0 ? tenantExists(tenant.id) : slugTaken(tenant.slug ?? "");
    },

    async ids() {
      const rows = await ask(sql, `SELECT id FROM ${T} WHERE deleted_at IS NULL ORDER BY id`);
      return rows.map((r) => String(r["id"]));
    },

    async access(tenantId, userId, now = Date.now()) {
      const key = `${tenantId}\u0000${userId}`;
      const hit = cache.get(key);
      if (hit !== undefined && now - hit.at < SCOPE_CACHE_TTL_MS) return hit.access;
      const started = epoch;
      const [raw] = await ask(
        sql,
        `SELECT m.role, r.scopes FROM ${M} m
         JOIN ${T} t ON t.id = m.tenant_id AND t.deleted_at IS NULL
         LEFT JOIN ${R} r ON r.tenant_id = m.tenant_id AND r.role_name = m.role
         WHERE m.tenant_id = ? AND m.user_id = ?`,
        [tenantId, userId],
      );
      cache.delete(key);
      if (raw === undefined) return undefined;
      const access: TenantAccess = {
        role: String(raw["role"]),
        ...(raw["scopes"] === null ? {} : { scopes: stringList(raw["scopes"]) }),
      };
      if (epoch === started) {
        cache.set(key, { at: now, access });
        if (cache.size > TENANT_CACHE_MAX) cache.delete(cache.keys().next().value!);
      }
      return access;
    },

    async listForUser(userId) {
      const rows = await ask(
        sql,
        `SELECT t.id, t.name, t.slug, m.role FROM ${M} m
         JOIN ${T} t ON t.id = m.tenant_id AND t.deleted_at IS NULL
         WHERE m.user_id = ?`,
        [userId],
      );
      return rows
        .map((r) => ({
          id: String(r["id"]),
          name: String(r["name"]),
          slug: r["slug"] === null ? null : String(r["slug"]),
          role: String(r["role"]),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    async listMembers(tenantId) {
      const rows = await ask(
        sql,
        `SELECT ${MEMBER_COLUMNS} FROM ${M} WHERE tenant_id = ? ORDER BY user_id`,
        [tenantId],
      );
      return rows.map(memberFromSql);
    },

    async listRoles(tenantId) {
      const rows = await ask(
        sql,
        `SELECT ${ROLE_COLUMNS} FROM ${R} WHERE tenant_id = ? ORDER BY role_name`,
        [tenantId],
      );
      return rows.map(roleFromSql);
    },

    async list({ search, after, limit }) {
      const where = ["deleted_at IS NULL"];
      const params: unknown[] = [];
      const said = search?.trim() ?? "";
      if (after !== undefined) {
        where.push('id COLLATE "C" > ?');
        params.push(after);
      }
      if (said !== "") {
        where.push(
          "(id = ? OR strpos(lower(name), ?) > 0 OR strpos(lower(coalesce(slug, '')), ?) > 0)",
        );
        params.push(said, said.toLowerCase(), said.toLowerCase());
      }
      const rows = await ask(
        sql,
        `SELECT id, name, slug, created_at, created_by FROM ${T}
         WHERE ${where.join(" AND ")} ORDER BY id COLLATE "C" LIMIT ?`,
        [...params, limit + 1],
      );
      return pageOf(rows.map(tenantFromSql), limit);
    },

    async countRoles(tenantIds) {
      if (tenantIds.length === 0) return [];
      const rows = await ask(
        sql,
        `SELECT tenant_id, role, count(*) AS members FROM ${M}
         WHERE tenant_id IN (${tenantIds.map(() => "?").join(", ")})
         GROUP BY tenant_id, role`,
        [...tenantIds],
      );
      return rows.map((r) => ({
        tenantId: String(r["tenant_id"]),
        role: String(r["role"]),
        members: Number(r["members"]),
      }));
    },

    async change<T_>(tenantId: string, body: (tx: TenantTx) => Promise<T_>) {
      // What the body threw is the caller's; anything else is the database.
      let thrown: { readonly error: unknown } | undefined;
      const run = async (conn: SqlConnection) => {
        const [raw] = await ask(
          conn,
          `SELECT id, name, slug, created_at, created_by FROM ${T}
           WHERE id = ? AND deleted_at IS NULL FOR UPDATE`,
          [tenantId],
        );
        if (raw === undefined) return undefined;
        try {
          return { value: await body(txOn(conn, tenantFromSql(raw))) };
        } catch (error) {
          thrown = { error };
          throw error;
        }
      };
      try {
        return await turn(() => (sql.transaction ? sql.transaction(run) : run(sql)));
      } catch (error) {
        if (thrown) throw thrown.error;
        if (error instanceof AuthStoreUnavailableError) throw error;
        throw new AuthStoreUnavailableError(error);
      }
    },
  };
}

function txOn(conn: SqlConnection, tenant: TenantRow): TenantTx {
  const id = tenant.id;
  const run = async (statement: string, params: readonly unknown[]): Promise<void> => {
    await ask(conn, statement, params);
  };
  return {
    tenant,
    within: conn,
    async member(userId) {
      const [raw] = await ask(
        conn,
        `SELECT ${MEMBER_COLUMNS} FROM ${M} WHERE tenant_id = ? AND user_id = ?`,
        [id, userId],
      );
      return raw === undefined ? undefined : memberFromSql(raw);
    },
    async hasOtherOwner(userId) {
      const rows = await ask(
        conn,
        `SELECT 1 FROM ${M} WHERE tenant_id = ? AND role = 'owner' AND user_id <> ? LIMIT 1`,
        [id, userId],
      );
      return rows.length > 0;
    },
    async roleHeld(roleName) {
      const rows = await ask(conn, `SELECT 1 FROM ${M} WHERE tenant_id = ? AND role = ? LIMIT 1`, [
        id,
        roleName,
      ]);
      return rows.length > 0;
    },
    async role(roleName) {
      const [raw] = await ask(
        conn,
        `SELECT ${ROLE_COLUMNS} FROM ${R} WHERE tenant_id = ? AND role_name = ?`,
        [id, roleName],
      );
      return raw === undefined ? undefined : roleFromSql(raw);
    },
    putMember: (row) =>
      run(
        `INSERT INTO ${M} (${MEMBER_COLUMNS}) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = excluded.role`,
        [row.id, id, row.userId, row.role, row.createdAt],
      ),
    deleteMember: (userId) =>
      run(`DELETE FROM ${M} WHERE tenant_id = ? AND user_id = ?`, [id, userId]),
    putRole: (row) =>
      run(
        `INSERT INTO ${R} (${ROLE_COLUMNS}) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, role_name)
         DO UPDATE SET scopes = excluded.scopes, updated_at = excluded.updated_at`,
        [id, row.roleName, JSON.stringify(row.scopes), row.createdAt, row.updatedAt],
      ),
    deleteRole: (roleName) =>
      run(`DELETE FROM ${R} WHERE tenant_id = ? AND role_name = ?`, [id, roleName]),
    async remove(at) {
      await run(`DELETE FROM ${M} WHERE tenant_id = ?`, [id]);
      await run(`DELETE FROM ${R} WHERE tenant_id = ?`, [id]);
      await run(`UPDATE ${T} SET deleted_at = ? WHERE id = ?`, [at, id]);
    },
  };
}

function tenantFromSql(raw: Record<string, unknown>): TenantRow {
  return {
    id: String(raw["id"]),
    name: String(raw["name"]),
    slug: raw["slug"] === null ? null : String(raw["slug"]),
    createdAt: numberOrNull(raw["created_at"]) ?? 0,
    createdBy: String(raw["created_by"]),
  };
}

function memberFromSql(raw: Record<string, unknown>): TenantMemberRow {
  return {
    id: String(raw["id"]),
    tenantId: String(raw["tenant_id"]),
    userId: String(raw["user_id"]),
    role: String(raw["role"]),
    createdAt: numberOrNull(raw["created_at"]) ?? 0,
  };
}

function roleFromSql(raw: Record<string, unknown>): TenantRoleRow {
  return {
    tenantId: String(raw["tenant_id"]),
    roleName: String(raw["role_name"]),
    scopes: stringList(raw["scopes"]),
    createdAt: numberOrNull(raw["created_at"]) ?? 0,
    updatedAt: numberOrNull(raw["updated_at"]) ?? 0,
  };
}
