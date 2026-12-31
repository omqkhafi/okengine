/**
 * The users, tenants and roles of the app the Console is attached to.
 *
 * Read from the app's own stores on the app's connection, one page at a time.
 * The Console keeps no people of its own.
 */

import type { IdentityStore, UserIdentityRow } from "../../auth/identity.ts";
import { narrowTo, type LiveScopes } from "../../auth/live-scopes.ts";
import type { Page, PageQuery } from "../../auth/page.ts";
import type { ResolvedTenantAuth } from "../../auth/tenant-config.ts";
import {
  tenantRoleScopes,
  type TenantPublicRow,
  type TenantRoleCount,
  type TenantRow,
  type TenantStore,
} from "../../auth/tenants.ts";

/** Whether the app has tenants, and whether every user request needs one. */
export type Tenancy = "off" | "optional" | "required";

/** A role written in code, with the scopes the code gives it. */
export interface DirectoryRole {
  readonly name: string;
  readonly scopes: readonly string[];
}

/** What a user holds when signed in somewhere. */
export interface SignedInScopes {
  /** What the session carries, outside any tenant role. */
  readonly session: readonly string[];
  /** The member's role in the tenant, and what it gives. */
  readonly role?: DirectoryRole;
  /** Everything a request holds: `session` and the role's scopes. */
  readonly all: readonly string[];
}

/** The signed-in app, as the Console reads it. */
export interface Directory {
  readonly tenancy: Tenancy;
  listUsers(query: PageQuery): Promise<Page<UserIdentityRow>>;
  findUser(id: string): Promise<UserIdentityRow | undefined>;
  /** The tenants the user is a member of; none for an app without tenants. */
  memberships(userId: string): Promise<readonly TenantPublicRow[]>;
  /**
   * What the user would hold signed in, by the rules the app applies to a
   * request.
   *
   * @returns `undefined` for a tenant the user is not a member of
   */
  signedIn(userId: string, tenantId: string | null): Promise<SignedInScopes | undefined>;
  /** Tenant roles from `gate.auth.tenant.roles`; none for an app without tenants. */
  roles(): readonly DirectoryRole[];
  listTenants(query: PageQuery): Promise<Page<TenantRow>>;
  countRoles(tenantIds: readonly string[]): Promise<readonly TenantRoleCount[]>;
}

/** What {@link createDirectory} reads of a booted app. */
export interface DirectorySource {
  readonly identities: IdentityStore;
  readonly liveScopes?: LiveScopes;
  readonly tenant?: ResolvedTenantAuth;
  readonly tenantStore?: TenantStore;
}

/**
 * Read an app's sign-in.
 *
 * @param source - The app's stores and `gate.auth` settings
 */
export function createDirectory(source: DirectorySource): Directory {
  const { identities, liveScopes, tenant } = source;
  const store = tenant ? source.tenantStore : undefined;
  const declared = (): ResolvedTenantAuth["roles"] => store?.roles ?? tenant!.roles;

  /** As sign-in reads them: nothing without `gate.auth.scopes`. */
  const read = async (userId: string, tenantId: string | null): Promise<readonly string[]> =>
    (await liveScopes?.read(userId, tenantId)) ?? [];

  return {
    tenancy: store ? (tenant!.required ? "required" : "optional") : "off",
    listUsers: (query) => identities.listUsers(query),
    findUser: (id) => identities.findUser(id),
    memberships: async (userId) => (await store?.listForUser(userId)) ?? [],
    async signedIn(userId, tenantId) {
      let session = await read(userId, null);
      if (tenantId === null) return { session, all: session };
      const access = await store?.access(tenantId, userId);
      if (!access) return undefined;
      // A token that carries the tenant is narrowed to what the user holds there.
      if (tenant!.source === "claim" && liveScopes) {
        session = narrowTo(session, await read(userId, tenantId));
      }
      const role = {
        name: access.role,
        scopes: tenantRoleScopes(declared(), access.role, access.scopes),
      };
      return { session, role, all: [...new Set([...session, ...role.scopes])] };
    },
    roles: () =>
      store
        ? declared().names.map((name) => ({ name, scopes: tenantRoleScopes(declared(), name) }))
        : [],
    listTenants: async (query) => (await store?.list(query)) ?? { rows: [], next: null },
    countRoles: async (tenantIds) => (await store?.countRoles(tenantIds)) ?? [],
  };
}

/** A user as the Console lists and picks them. */
export interface DirectoryUser {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly status: "active" | "disabled";
  /** What they hold outside any tenant. */
  readonly scopes: readonly string[];
  /** Where they are a member, with everything they hold there. */
  readonly tenants: readonly {
    readonly id: string;
    readonly name: string;
    readonly role: string;
    readonly scopes: readonly string[];
  }[];
}

/** One page of {@link DirectoryUser}. */
export interface DirectoryUsers {
  /** Whether the Console is attached to an app with a sign-in. */
  readonly signIn: boolean;
  readonly tenancy: Tenancy;
  readonly users: readonly DirectoryUser[];
  readonly next: string | null;
}

/** Users per page when the caller names no limit. */
export const USER_PAGE = 25;

const byName = (a: string, b: string): number => a.localeCompare(b);

/**
 * One page of users, each with their tenants and what they hold.
 *
 * @param directory - The app's sign-in, or `null`
 * @param query - Search and page
 */
export async function directoryUsers(
  directory: Directory | null,
  query: { readonly search?: string; readonly after?: string; readonly limit?: number },
): Promise<DirectoryUsers> {
  if (!directory) return { signIn: false, tenancy: "off", users: [], next: null };
  const page = await directory.listUsers({ ...query, limit: query.limit ?? USER_PAGE });
  const users: DirectoryUser[] = [];
  for (const row of page.rows) {
    const tenants: DirectoryUser["tenants"][number][] = [];
    for (const member of await directory.memberships(row.id)) {
      const held = await directory.signedIn(row.id, member.id);
      if (!held) continue;
      tenants.push({
        id: member.id,
        name: member.name,
        role: member.role,
        scopes: [...held.all].sort(byName),
      });
    }
    const outside = (await directory.signedIn(row.id, null))!;
    users.push({
      id: row.id,
      email: row.email,
      name: row.name,
      status: row.status === "active" ? "active" : "disabled",
      scopes: [...outside.all].sort(byName),
      tenants,
    });
  }
  return { signIn: true, tenancy: directory.tenancy, users, next: page.next };
}

/** Tenants with how many members hold each role. */
export async function directoryRoleMembers(
  directory: Directory | null,
  query: { readonly search?: string; readonly after?: string; readonly limit?: number },
): Promise<{
  readonly tenants: readonly {
    readonly id: string;
    readonly name: string;
    readonly roles: readonly { readonly role: string; readonly members: number }[];
  }[];
  readonly next: string | null;
}> {
  if (!directory) return { tenants: [], next: null };
  const page = await directory.listTenants({ ...query, limit: query.limit ?? USER_PAGE });
  const counts = await directory.countRoles(page.rows.map((row) => row.id));
  const roles = directory.roles();
  return {
    tenants: page.rows.map((row) => ({
      id: row.id,
      name: row.name,
      roles: roles.map(({ name }) => ({
        role: name,
        members: counts.find((c) => c.tenantId === row.id && c.role === name)?.members ?? 0,
      })),
    })),
    next: page.next,
  };
}

/** A real user a "call as" or "view as" assumes. */
export interface PickedUser {
  readonly id: string;
  readonly tenantId: string | null;
  /** What their session carries; the app adds the tenant role to a request. */
  readonly session: readonly string[];
  /** Everything they hold there. */
  readonly all: readonly string[];
}

/**
 * Look up the user a picker named, as they would be signed in.
 *
 * @param directory - The app's sign-in, or `null`
 * @param userId - Chosen user
 * @param tenantId - Chosen tenant, when the app has tenants
 * @returns The user, or why they cannot be assumed
 */
export async function pickUser(
  directory: Directory | null,
  userId: string,
  tenantId: string | null | undefined,
): Promise<{ readonly user: PickedUser } | { readonly error: string }> {
  if (!directory) return { error: "this app has no sign-in, so it has no users" };
  const row = await directory.findUser(userId);
  if (!row || row.status !== "active") return { error: "identity not found or disabled" };
  if (directory.tenancy === "required" && !tenantId) {
    return { error: "a tenant is required: every request of this app has one" };
  }
  const held = await directory.signedIn(userId, tenantId || null);
  if (!held) return { error: `not a member of tenant ${tenantId}` };
  return {
    user: { id: userId, tenantId: tenantId || null, session: held.session, all: held.all },
  };
}
