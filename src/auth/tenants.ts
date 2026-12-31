/**
 * Built-in tenant registry, N:N membership, and tenant roles.
 *
 * Opt-in via `gate.auth.tenant`. Not an organizations product — no
 * invitations UI, billing, or admin portal.
 *
 * Every change runs in {@link TenantStore.change}, which holds the tenant, so
 * a permission check and the write it allows cannot be separated: a tenant
 * always keeps an owner, also when two instances change it at once.
 *
 * The functions here are for server code. With `actor` they apply what that
 * user may do; without it the caller is trusted.
 */

import type { SqlConnection } from "../drivers/types.ts";
import { isApplicationScope } from "../elements/gate/permissions.ts";
import { newId } from "../kernel/new-id.ts";
import { emitAuthChange, narrowTo } from "./live-scopes.ts";
import { pageInMemory, type Page, type PageQuery } from "./page.ts";
import { ungrantable } from "./scopes.ts";
import type { TenantMemberRow, TenantRoleRow, TenantRow } from "./tables.ts";
import { DEFAULT_TENANT_ROLES, OWNER_ROLE, TENANT_SCOPES, type TeamRoles } from "./team-roles.ts";

export type { TenantMemberRow, TenantRoleRow, TenantRow };

/** Capability / Manifest resource for `fx.auth` tenant methods. */
export const AUTH_TENANTS_RESOURCE = "auth:tenants";

/** Tenant registry / membership / role error. */
export class TenantError extends Error {
  readonly reason: string;
  readonly scope?: string;

  /**
   * @param reason - Stable reason token
   * @param message - Diagnostic
   * @param scope - The scope that is unknown, missing, or not the caller's to give
   */
  constructor(reason: string, message: string, scope?: string) {
    super(message);
    this.name = "TenantError";
    this.reason = reason;
    if (scope !== undefined) this.scope = scope;
  }
}

/** Role `addMember` gives when none is named. */
export const DEFAULT_TENANT_ROLE = "member";

/** A membership that ends: one member's, or without `userId` the whole tenant's. */
export interface TenantEnd {
  readonly tenantId: string;
  readonly userId?: string;
  /** Leave the API keys the member made for the tenant. */
  readonly keepKeys?: boolean;
  /** With `keepKeys`: what the member's role gave, so kept keys hold no more. */
  readonly roleScopes?: readonly string[];
  readonly at: number;
  /** The open transaction of a SQL store: what is written here commits with the change. */
  readonly within?: SqlConnection;
}

/** What the app does when tenants and memberships change. Set at boot. */
export interface TenantStoreHooks {
  readonly onCreate?: (tenant: TenantRow) => void | Promise<void>;
  readonly onDelete?: (tenant: TenantRow) => void | Promise<void>;
  /** Whether `userId` is a user of the app. */
  readonly knownUser?: (userId: string) => Promise<boolean>;
  /**
   * End sessions and API keys, inside the change. A throw cancels the change.
   *
   * @returns Work for after the commit
   */
  readonly onEnd?: (end: TenantEnd) => Promise<(() => Promise<void>) | undefined>;
}

/** A membership as a request reads it. */
export interface TenantAccess {
  readonly role: string;
  /** Scopes of the tenant's own role of that name, when it has one. */
  readonly scopes?: readonly string[];
}

/** One tenant, held for the length of a change. */
export interface TenantTx {
  readonly tenant: TenantRow;
  /** The SQL transaction, when there is one. */
  readonly within?: SqlConnection;
  member(userId: string): Promise<TenantMemberRow | undefined>;
  /** Whether an owner other than `userId` exists. */
  hasOtherOwner(userId: string): Promise<boolean>;
  /** Whether any member has the role. */
  roleHeld(roleName: string): Promise<boolean>;
  role(roleName: string): Promise<TenantRoleRow | undefined>;
  /** Add the membership, or set the role of the existing one. */
  putMember(row: TenantMemberRow): Promise<void>;
  deleteMember(userId: string): Promise<void>;
  putRole(row: TenantRoleRow): Promise<void>;
  deleteRole(roleName: string): Promise<void>;
  /** Delete the tenant: its id stays taken, its slug is free, members and roles go. */
  remove(at: number): Promise<void>;
}

/**
 * Where tenants live. Memory without a SQL store, PostgreSQL with one; callers
 * cannot tell which.
 */
export interface TenantStore {
  /** Roles declared in code (`gate.auth.tenant.roles`). */
  roles?: TeamRoles;
  hooks?: TenantStoreHooks;
  /**
   * Add a tenant and its first owner together.
   *
   * @throws TenantError `tenant_exists` (also for a deleted id) or `slug_taken`
   */
  create(tenant: TenantRow, owner: TenantMemberRow): Promise<void>;
  /** Ids of every tenant that is not deleted, sorted. */
  ids(): Promise<string[]>;
  /**
   * The user's membership. An implementation may answer from a cache of at
   * most 60 s, dropped by a membership or role change.
   */
  access(tenantId: string, userId: string, now?: number): Promise<TenantAccess | undefined>;
  listForUser(userId: string): Promise<TenantPublicRow[]>;
  listMembers(tenantId: string): Promise<TenantMemberRow[]>;
  listRoles(tenantId: string): Promise<TenantRoleRow[]>;
  /** One page of tenants that are not deleted, in id order. */
  list(query: PageQuery): Promise<Page<TenantRow>>;
  /** How many members hold each role, per tenant. */
  countRoles(tenantIds: readonly string[]): Promise<TenantRoleCount[]>;
  /**
   * Run `body` with the tenant held: changes of one tenant take turns, and a
   * throw keeps nothing.
   *
   * @returns `undefined` when there is no such tenant
   */
  change<T>(
    tenantId: string,
    body: (tx: TenantTx) => Promise<T>,
  ): Promise<{ readonly value: T } | undefined>;
}

/** Members of one tenant holding one role. */
export interface TenantRoleCount {
  readonly tenantId: string;
  readonly role: string;
  readonly members: number;
}

/** Public tenant row returned by `fx.auth.listTenants`. */
export interface TenantPublicRow {
  readonly id: string;
  readonly name: string;
  readonly slug: string | null;
  readonly role: string;
}

/**
 * Create an empty in-memory tenant store (tests, apps with no SQL store).
 *
 * @param hooks - Optional create/delete hooks
 */
export function createTenantStore(hooks?: TenantStoreHooks): TenantStore {
  const tenants = new Map<string, TenantRow & { deletedAt: number | null }>();
  const members = new Map<string, Map<string, TenantMemberRow>>();
  const roles = new Map<string, Map<string, TenantRoleRow>>();
  let queue: Promise<unknown> = Promise.resolve();

  const live = (id: string): TenantRow | undefined => {
    const row = tenants.get(id);
    if (!row || row.deletedAt !== null) return undefined;
    const { deletedAt: _, ...tenant } = row;
    return tenant;
  };
  const turn = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn);
    queue = next.catch(() => undefined);
    return next;
  };
  const tx = (tenant: TenantRow): TenantTx => {
    const mine = members.get(tenant.id)!;
    const own = roles.get(tenant.id)!;
    return {
      tenant,
      member: async (userId) => mine.get(userId),
      hasOtherOwner: async (userId) =>
        [...mine.values()].some((m) => m.role === OWNER_ROLE && m.userId !== userId),
      roleHeld: async (roleName) => [...mine.values()].some((m) => m.role === roleName),
      role: async (roleName) => own.get(roleName),
      putMember: async (row) => void mine.set(row.userId, row),
      deleteMember: async (userId) => void mine.delete(userId),
      putRole: async (row) => void own.set(row.roleName, row),
      deleteRole: async (roleName) => void own.delete(roleName),
      remove: async (at) => {
        tenants.set(tenant.id, { ...tenant, deletedAt: at });
        mine.clear();
        own.clear();
      },
    };
  };

  const store: TenantStore = {
    create: (tenant, owner) =>
      turn(async () => {
        if (tenants.has(tenant.id)) throw tenantExists(tenant.id);
        const slug = tenant.slug;
        if (
          slug !== null &&
          [...tenants.values()].some((t) => t.deletedAt === null && t.slug === slug)
        ) {
          throw slugTaken(slug);
        }
        tenants.set(tenant.id, { ...tenant, deletedAt: null });
        members.set(tenant.id, new Map([[owner.userId, owner]]));
        roles.set(tenant.id, new Map());
      }),
    ids: async () => [...tenants.keys()].filter((id) => live(id) !== undefined).sort(),
    async access(tenantId, userId) {
      const member = live(tenantId) ? members.get(tenantId)?.get(userId) : undefined;
      if (!member) return undefined;
      const scopes = roles.get(tenantId)?.get(member.role)?.scopes;
      return { role: member.role, ...(scopes !== undefined ? { scopes } : {}) };
    },
    async listForUser(userId) {
      const out: TenantPublicRow[] = [];
      for (const [tenantId, mine] of members) {
        const member = mine.get(userId);
        const tenant = member ? live(tenantId) : undefined;
        if (!member || !tenant) continue;
        out.push({ id: tenant.id, name: tenant.name, slug: tenant.slug, role: member.role });
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },
    listMembers: async (tenantId) =>
      [...(members.get(tenantId)?.values() ?? [])].sort((a, b) => a.userId.localeCompare(b.userId)),
    listRoles: async (tenantId) =>
      [...(roles.get(tenantId)?.values() ?? [])].sort((a, b) =>
        a.roleName.localeCompare(b.roleName),
      ),
    async list(query) {
      const all = [...tenants.keys()].flatMap((id) => live(id) ?? []);
      return pageInMemory(all, query, (row) => [row.name, row.slug ?? ""]);
    },
    async countRoles(tenantIds) {
      return tenantIds.flatMap((tenantId) => {
        const counts = new Map<string, number>();
        for (const member of members.get(tenantId)?.values() ?? []) {
          counts.set(member.role, (counts.get(member.role) ?? 0) + 1);
        }
        return [...counts].map(([role, count]) => ({ tenantId, role, members: count }));
      });
    },
    change: (tenantId, body) =>
      turn(async () => {
        const tenant = live(tenantId);
        return tenant ? { value: await body(tx(tenant)) } : undefined;
      }),
  };
  if (hooks !== undefined) store.hooks = hooks;
  return store;
}

/**
 * @param id - Tenant id
 */
export function tenantExists(id: string): TenantError {
  return new TenantError("tenant_exists", `tenant already exists: ${id}`);
}

/**
 * @param slug - Tenant slug
 */
export function slugTaken(slug: string): TenantError {
  return new TenantError("slug_taken", `tenant slug already taken: ${slug}`);
}

/** The user a change is made for, and what their token is limited to. */
export interface TenantActor {
  readonly userId: string;
  /** Scopes of an OAuth token: the actor uses no tenant scope beyond them. */
  readonly ceiling?: ReadonlySet<string>;
}

/**
 * The scopes a role gives inside a tenant. A role declared in code wins over a
 * tenant's own role of the same name.
 *
 * @param declared - Roles from code
 * @param roleName - The member's role
 * @param own - Scopes of the tenant's own role of that name
 */
export function tenantRoleScopes(
  declared: TeamRoles | undefined,
  roleName: string,
  own?: readonly string[],
): readonly string[] {
  const code = declared ?? DEFAULT_TENANT_ROLES;
  if (!code.has(roleName)) return own ?? [];
  const scopes = code.scopesOf(roleName);
  return roleName === OWNER_ROLE ? [...scopes, ...TENANT_SCOPES] : scopes;
}

const codeRoles = (store: TenantStore): TeamRoles => store.roles ?? DEFAULT_TENANT_ROLES;

interface Held {
  readonly role: string;
  readonly scopes: readonly string[];
}

const notMember = (): TenantError => new TenantError("not_member", "not a member of this tenant");

/** What the actor holds in the tenant being changed, and that it includes `scope`. */
async function actorIn(
  store: TenantStore,
  tx: TenantTx,
  actor: TenantActor,
  scope?: (typeof TENANT_SCOPES)[number],
): Promise<Held> {
  const member = await tx.member(actor.userId);
  if (!member) throw notMember();
  const scopes = await scopesIn(store, tx, member.role);
  const held = actor.ceiling ? narrowTo(scopes, [...actor.ceiling]) : scopes;
  if (scope !== undefined && !held.includes(scope)) {
    throw new TenantError("missing_scope", `needs ${scope}`, scope);
  }
  return { role: member.role, scopes: held };
}

async function scopesIn(
  store: TenantStore,
  tx: TenantTx,
  roleName: string,
): Promise<readonly string[]> {
  return tenantRoleScopes(store.roles, roleName, (await tx.role(roleName))?.scopes);
}

/** Nobody gives or takes away scopes they do not hold. */
function assertHolds(actor: Held, scopes: readonly string[]): void {
  const over = ungrantable(actor.scopes, scopes)[0];
  if (over !== undefined) {
    throw new TenantError("exceeds_scopes", `you do not hold ${over}`, over);
  }
}

/** The delegation rule for a role, and: only an owner touches an owner. */
async function assertMayHandle(
  store: TenantStore,
  tx: TenantTx,
  actor: Held,
  roleName: string,
): Promise<void> {
  if (roleName === OWNER_ROLE && actor.role !== OWNER_ROLE) {
    throw new TenantError("owner_only", "only an owner changes an owner");
  }
  assertHolds(actor, await scopesIn(store, tx, roleName));
}

async function assertKnownRole(store: TenantStore, tx: TenantTx, roleName: string): Promise<void> {
  if (!codeRoles(store).has(roleName) && !(await tx.role(roleName))) {
    throw new TenantError("unknown_role", `unknown role: ${roleName}`);
  }
}

async function assertKnownUser(store: TenantStore, userId: string): Promise<void> {
  if (userId === "" || (store.hooks?.knownUser && !(await store.hooks.knownUser(userId)))) {
    throw new TenantError("unknown_user", `unknown user: ${userId}`);
  }
}

async function assertNotLastOwner(tx: TenantTx, member: TenantMemberRow): Promise<void> {
  if (member.role === OWNER_ROLE && !(await tx.hasOtherOwner(member.userId))) {
    throw new TenantError("last_owner", "a tenant always has an owner");
  }
}

/** Run a change; a tenant that is not there reads as "not a member" to a user. */
async function changing<T>(
  store: TenantStore,
  tenantId: string,
  actor: TenantActor | undefined,
  body: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  const done = await store.change(tenantId, body);
  if (done) return done.value;
  throw actor ? notMember() : new TenantError("unknown_tenant", `unknown tenant: ${tenantId}`);
}

/** Options for {@link createTenant}. */
export interface CreateTenantOptions {
  readonly name: string;
  readonly createdBy: string;
  readonly slug?: string | null;
  readonly id?: string;
  readonly now?: () => number;
}

/**
 * Create a tenant; its creator becomes `owner`.
 *
 * @param store - Tenant store
 * @param options - Name / creator / optional id
 */
export async function createTenant(
  store: TenantStore,
  options: CreateTenantOptions,
): Promise<TenantRow> {
  const at = (options.now ?? Date.now)();
  const id = options.id ?? newId();
  const row: TenantRow = {
    id,
    name: options.name,
    slug: options.slug || null,
    createdAt: at,
    createdBy: options.createdBy,
  };
  await store.create(row, {
    id: newId(),
    tenantId: id,
    userId: options.createdBy,
    role: OWNER_ROLE,
    createdAt: at,
  });
  emitAuthChange({ kind: "membership", tenantId: id, userId: options.createdBy });
  await store.hooks?.onCreate?.(row);
  return row;
}

/** Who a change is for, and the clock. */
export interface TenantChangeOptions {
  /** Apply what this user may do. */
  readonly actor?: TenantActor;
  readonly now?: () => number;
}

/**
 * Delete a tenant, its memberships and its roles, and end its sessions and API
 * keys. The id stays taken: the app's rows with it may still exist.
 *
 * @param store - Tenant store
 * @param id - Tenant id
 * @param options - Actor and clock
 * @returns The tenant, or `undefined` when a trusted caller names none
 */
export async function deleteTenant(
  store: TenantStore,
  id: string,
  options: TenantChangeOptions = {},
): Promise<TenantRow | undefined> {
  const at = (options.now ?? Date.now)();
  const done = await store.change(id, async (tx) => {
    if (options.actor) await actorIn(store, tx, options.actor, "tenant:delete");
    const after = await store.hooks?.onEnd?.({
      tenantId: id,
      at,
      ...(tx.within !== undefined ? { within: tx.within } : {}),
    });
    await tx.remove(at);
    return { row: tx.tenant, after };
  });
  if (!done) {
    if (options.actor) throw notMember();
    return undefined;
  }
  const { row, after } = done.value;
  emitAuthChange({ kind: "membership", tenantId: id, removed: true });
  await after?.();
  await store.hooks?.onDelete?.(row);
  return row;
}

/** Options for {@link addMember}. */
export interface AddMemberOptions extends TenantChangeOptions {
  readonly tenantId: string;
  readonly userId: string;
  readonly role?: string;
}

/**
 * Add a member. An existing member is returned unchanged; see
 * {@link setMemberRole}.
 *
 * @param store - Tenant store
 * @param options - Membership fields
 */
export async function addMember(
  store: TenantStore,
  options: AddMemberOptions,
): Promise<TenantMemberRow> {
  const { tenantId, userId, actor } = options;
  const role = options.role ?? DEFAULT_TENANT_ROLE;
  await assertKnownUser(store, userId);
  const added = await changing(store, tenantId, actor, async (tx) => {
    const by = actor ? await actorIn(store, tx, actor, "tenant:members") : undefined;
    await assertKnownRole(store, tx, role);
    if (by) await assertMayHandle(store, tx, by, role);
    const existing = await tx.member(userId);
    if (existing) return { row: existing, fresh: false };
    const row: TenantMemberRow = {
      id: newId(),
      tenantId,
      userId,
      role,
      createdAt: (options.now ?? Date.now)(),
    };
    await tx.putMember(row);
    return { row, fresh: true };
  });
  if (added.fresh) emitAuthChange({ kind: "membership", tenantId, userId });
  return added.row;
}

/** Options for {@link setMemberRole}. */
export interface SetMemberRoleOptions extends TenantChangeOptions {
  readonly tenantId: string;
  readonly userId: string;
  readonly role: string;
}

/**
 * Change a member's role.
 *
 * @param store - Tenant store
 * @param options - Member and new role
 */
export async function setMemberRole(
  store: TenantStore,
  options: SetMemberRoleOptions,
): Promise<TenantMemberRow> {
  const { tenantId, userId, role, actor } = options;
  const row = await changing(store, tenantId, actor, async (tx) => {
    const by = actor ? await actorIn(store, tx, actor, "tenant:members") : undefined;
    const member = await tx.member(userId);
    if (!member) throw notMember();
    await assertKnownRole(store, tx, role);
    if (by) {
      await assertMayHandle(store, tx, by, member.role);
      await assertMayHandle(store, tx, by, role);
    }
    if (member.role === role) return member;
    await assertNotLastOwner(tx, member);
    const next = { ...member, role };
    await tx.putMember(next);
    return next;
  });
  emitAuthChange({ kind: "membership", tenantId, userId });
  return row;
}

/** Options for {@link removeMember}. */
export interface RemoveMemberOptions extends TenantChangeOptions {
  /** Leave the API keys the member made for this tenant. Needs `tenant:members`. */
  readonly keepKeys?: boolean;
}

/**
 * Remove a member, ending their sessions in the tenant and the API keys they
 * made for it. A member may always remove themselves.
 *
 * @param store - Tenant store
 * @param tenantId - Tenant id
 * @param userId - Member
 * @param options - Actor, clock, `keepKeys`
 */
export async function removeMember(
  store: TenantStore,
  tenantId: string,
  userId: string,
  options: RemoveMemberOptions = {},
): Promise<TenantMemberRow> {
  const { actor, keepKeys } = options;
  const at = (options.now ?? Date.now)();
  const done = await changing(store, tenantId, actor, async (tx) => {
    const leaving = actor?.userId === userId;
    // Keeping keys keeps access: a leaver cannot grant that to themselves.
    const by = actor
      ? await actorIn(store, tx, actor, leaving && !keepKeys ? undefined : "tenant:members")
      : undefined;
    const member = await tx.member(userId);
    if (!member) throw notMember();
    if (by && !leaving) await assertMayHandle(store, tx, by, member.role);
    await assertNotLastOwner(tx, member);
    const after = await store.hooks?.onEnd?.({
      tenantId,
      userId,
      at,
      ...(keepKeys ? { keepKeys: true, roleScopes: await scopesIn(store, tx, member.role) } : {}),
      ...(tx.within !== undefined ? { within: tx.within } : {}),
    });
    await tx.deleteMember(userId);
    return { row: member, after };
  });
  emitAuthChange({ kind: "membership", tenantId, userId, removed: true });
  await done.after?.();
  return done.row;
}

/**
 * Look up one membership.
 *
 * @param store - Tenant store
 * @param tenantId - Tenant id
 * @param userId - User id
 */
export async function getMember(
  store: TenantStore,
  tenantId: string,
  userId: string,
): Promise<TenantMemberRow | undefined> {
  return (await store.listMembers(tenantId)).find((m) => m.userId === userId);
}

/**
 * Whether `userId` is a member of `tenantId`.
 *
 * @param store - Tenant store
 * @param tenantId - Tenant id
 * @param userId - User id
 */
export async function isMember(
  store: TenantStore,
  tenantId: string,
  userId: string,
): Promise<boolean> {
  return (await store.access(tenantId, userId)) !== undefined;
}

/**
 * List memberships for a user (for `listTenants`).
 *
 * @param store - Tenant store
 * @param userId - User id
 */
export function listTenantsForUser(store: TenantStore, userId: string): Promise<TenantPublicRow[]> {
  return store.listForUser(userId);
}

/**
 * List members of a tenant.
 *
 * @param store - Tenant store
 * @param tenantId - Tenant id
 */
export function listMembers(store: TenantStore, tenantId: string): Promise<TenantMemberRow[]> {
  return store.listMembers(tenantId);
}

/**
 * All tenant ids in the store (Clock reconcile expansion).
 *
 * @param store - Tenant store
 */
export function listTenantIds(store: TenantStore): Promise<string[]> {
  return store.ids();
}

/** A role a tenant can give: declared in code, or the tenant's own. */
export interface TenantRoleView {
  readonly roleName: string;
  readonly scopes: readonly string[];
  readonly source: "code" | "tenant";
}

/**
 * Every role of a tenant, with the scopes each gives there.
 *
 * @param store - Tenant store
 * @param tenantId - Tenant id
 */
export async function listTenantRoles(
  store: TenantStore,
  tenantId: string,
): Promise<TenantRoleView[]> {
  const code = codeRoles(store);
  return [
    ...code.names.map((roleName) => ({
      roleName,
      scopes: tenantRoleScopes(code, roleName),
      source: "code" as const,
    })),
    ...(await store.listRoles(tenantId))
      .filter((r) => !code.has(r.roleName))
      .map((r) => ({ roleName: r.roleName, scopes: r.scopes, source: "tenant" as const })),
  ];
}

/** Options for {@link upsertTenantRole}. */
export interface UpsertTenantRoleOptions extends TenantChangeOptions {
  readonly tenantId: string;
  readonly roleName: string;
  readonly scopes: readonly string[];
  readonly catalog: readonly string[];
}

/**
 * Validate scopes against the Manifest-derived **user-plane** catalog.
 *
 * Unknown names and `console:*` / `console:…` fail the same way.
 *
 * @param scopes - Requested scope names
 * @param catalog - `deriveModuleActions(manifest)`
 * @returns Failure when any name is illegal; `null` when all are grantable
 */
export function tenantRoleScopeFailure(
  scopes: readonly string[],
  catalog: readonly string[],
): TenantError | null {
  const allowed = new Set(catalog.filter(isApplicationScope));
  for (const scope of scopes) {
    if (!allowed.has(scope)) {
      return new TenantError("unknown_scope", `unknown or operator-plane scope: ${scope}`, scope);
    }
  }
  return null;
}

function assertOwnRoleName(store: TenantStore, roleName: string): void {
  if (codeRoles(store).has(roleName)) {
    throw new TenantError("reserved_role", `"${roleName}" is declared in code`);
  }
}

/**
 * Create or replace one of the tenant's own roles.
 *
 * @param store - Tenant store
 * @param options - Role + catalog
 */
export async function upsertTenantRole(
  store: TenantStore,
  options: UpsertTenantRoleOptions,
): Promise<TenantRoleRow> {
  const { tenantId, roleName, scopes, actor } = options;
  const code = codeRoles(store);
  const at = (options.now ?? Date.now)();
  const row = await changing(store, tenantId, actor, async (tx) => {
    const by = actor ? await actorIn(store, tx, actor, "tenant:roles") : undefined;
    assertOwnRoleName(store, roleName);
    if (roleName === "") throw new TenantError("unknown_role", "a role needs a name");
    const denied = tenantRoleScopeFailure(scopes, [
      ...options.catalog,
      ...TENANT_SCOPES,
      ...code.names.flatMap((name) => code.scopesOf(name)),
    ]);
    if (denied) throw denied;
    const prev = await tx.role(roleName);
    if (by) {
      assertHolds(by, scopes);
      assertHolds(by, prev?.scopes ?? []);
    }
    const next: TenantRoleRow = {
      tenantId,
      roleName,
      scopes: [...scopes],
      createdAt: prev?.createdAt ?? at,
      updatedAt: at,
    };
    await tx.putRole(next);
    return next;
  });
  emitAuthChange({ kind: "role", roleId: roleName });
  return row;
}

/** Options for {@link removeTenantRole}. */
export interface RemoveTenantRoleOptions extends TenantChangeOptions {
  readonly tenantId: string;
  readonly roleName: string;
}

/**
 * Remove one of the tenant's own roles. Refused while a member has it.
 *
 * @param store - Tenant store
 * @param options - Role
 */
export async function removeTenantRole(
  store: TenantStore,
  options: RemoveTenantRoleOptions,
): Promise<TenantRoleRow> {
  const { tenantId, roleName, actor } = options;
  const row = await changing(store, tenantId, actor, async (tx) => {
    const by = actor ? await actorIn(store, tx, actor, "tenant:roles") : undefined;
    assertOwnRoleName(store, roleName);
    const prev = await tx.role(roleName);
    if (!prev) throw new TenantError("unknown_role", `unknown role: ${roleName}`);
    if (by) assertHolds(by, prev.scopes);
    if (await tx.roleHeld(roleName)) {
      throw new TenantError("role_in_use", `members still have the role "${roleName}"`);
    }
    await tx.deleteRole(roleName);
    return prev;
  });
  emitAuthChange({ kind: "role", roleId: roleName });
  return row;
}
