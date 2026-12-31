/**
 * `fx.auth` tenant methods — session-only, lazy-attached like API keys.
 */

import {
  AUTH_TENANTS_RESOURCE,
  addMember,
  createTenant,
  deleteTenant,
  isMember,
  listMembers,
  listTenantRoles,
  listTenantsForUser,
  removeMember,
  removeTenantRole,
  setMemberRole,
  TenantError,
  upsertTenantRole,
  type TenantActor,
  type TenantMemberRow,
  type TenantPublicRow,
  type TenantRoleRow,
  type TenantRoleView,
  type TenantRow,
  type TenantStore,
} from "../auth/tenants.ts";
import {
  issueSession,
  revokeFamily,
  type IssuedSession,
  type SessionCrypto,
  type SessionStore,
} from "../auth/sessions.ts";
import type { Manifest } from "../manifest/types.ts";
import { deriveModuleActions } from "../elements/gate/permissions.ts";
import type { EffectKind } from "./effects.ts";
import { fail, type FlowFailure } from "./errors.ts";
import type { FxAuthIdentity } from "./fx-auth-keys.ts";

/** Options for {@link FxAuth.createTenant}. */
export interface FxCreateTenantInput {
  readonly name: string;
  readonly slug?: string | null;
  readonly id?: string;
}

/** Options for {@link FxAuth.addMember}. */
export interface FxAddMemberInput {
  readonly tenantId: string;
  readonly userId: string;
  readonly role?: string;
}

/** Options for {@link FxAuth.setMemberRole}. */
export interface FxSetMemberRoleInput {
  readonly tenantId: string;
  readonly userId: string;
  readonly role: string;
}

/** Options for {@link FxAuth.upsertTenantRole}. */
export interface FxUpsertTenantRoleInput {
  readonly tenantId: string;
  readonly roleName: string;
  readonly scopes: readonly string[];
}

/**
 * Session-only tenant primitives attached onto {@link FxAuthIdentity}.
 * What each needs is the caller's role in the tenant being changed.
 */
export interface FxAuthTenantMethods {
  listTenants(): Promise<readonly TenantPublicRow[]>;
  switchTenant(id: string): Promise<IssuedSession>;
  createTenant(input: FxCreateTenantInput): Promise<TenantRow>;
  deleteTenant(id: string): Promise<TenantRow>;
  addMember(input: FxAddMemberInput): Promise<TenantMemberRow>;
  setMemberRole(input: FxSetMemberRoleInput): Promise<TenantMemberRow>;
  removeMember(
    tenantId: string,
    userId: string,
    options?: { readonly keepKeys?: boolean },
  ): Promise<TenantMemberRow>;
  listMembers(tenantId: string): Promise<readonly TenantMemberRow[]>;
  upsertTenantRole(input: FxUpsertTenantRoleInput): Promise<TenantRoleRow>;
  removeTenantRole(tenantId: string, roleName: string): Promise<TenantRoleRow>;
  listTenantRoles(tenantId: string): Promise<readonly TenantRoleView[]>;
}

/** Dependencies for {@link attachTenantMethods}. */
export interface AttachAuthTenantMethodsOptions {
  readonly auth: FxAuthIdentity & { readonly ceiling?: ReadonlySet<string> };
  readonly store: TenantStore | undefined;
  readonly sessions: SessionStore | undefined;
  readonly crypto: SessionCrypto | undefined;
  readonly manifest: Manifest | undefined;
  readonly now: () => number;
  readonly gated: <T>(kind: EffectKind, resource: string, body: () => T | Promise<T>) => Promise<T>;
}

function sessionOnly(auth: FxAuthIdentity): FlowFailure | null {
  if (auth.apiKeyId) {
    return fail("Forbidden", { gate: AUTH_TENANTS_RESOURCE, reason: "session_only" });
  }
  if (!auth.userId) {
    return fail("Unauthorized", {});
  }
  return null;
}

const forbidden = (reason: string, scope?: string): FlowFailure =>
  fail("Forbidden", {
    gate: AUTH_TENANTS_RESOURCE,
    reason,
    ...(scope !== undefined ? { scope } : {}),
  });

/**
 * Attach tenant primitives onto a live identity bag.
 *
 * @param options - Auth bag + tenant store + session crypto
 */
export function attach(
  options: AttachAuthTenantMethodsOptions,
): FxAuthIdentity & FxAuthTenantMethods {
  const { auth, now, gated } = options;

  /** Run a session-only tenant call; a refusal becomes `Forbidden`. */
  const call = <T>(
    kind: EffectKind,
    body: (store: TenantStore, actor: TenantActor) => Promise<T>,
  ): Promise<T> =>
    gated(kind, AUTH_TENANTS_RESOURCE, async () => {
      const denied = sessionOnly(auth);
      if (denied) throw denied;
      if (!options.store) throw forbidden("no_store");
      try {
        return await body(options.store, {
          userId: auth.userId!,
          ...(auth.ceiling ? { ceiling: auth.ceiling } : {}),
        });
      } catch (err) {
        if (err instanceof TenantError) throw forbidden(err.reason, err.scope);
        throw err;
      }
    });

  const requireMember = async (store: TenantStore, tenantId: string): Promise<void> => {
    if (!(await isMember(store, tenantId, auth.userId!))) throw forbidden("not_member");
  };

  const methods: FxAuthTenantMethods = {
    listTenants: () => call("read", (store) => listTenantsForUser(store, auth.userId!)),
    switchTenant: (id) =>
      call("write", async (store) => {
        const member = async (): Promise<boolean> =>
          (await store.change(id, async (tx) => !!(await tx.member(auth.userId!))))?.value === true;
        if (!(await member())) throw forbidden("not_member");
        const { sessions, crypto } = options;
        if (!sessions || !crypto) throw forbidden("no_sessions");
        // New family — tab A rotation cannot reuse-detect tab B.
        // Mint from session scopes, never the live tenant-unioned set.
        const issued = await issueSession(sessions, crypto, {
          id: auth.userId!,
          plane: "user",
          scopes: [...(auth.sessionScopes ?? auth.scopes)],
          tenantId: id,
        });
        // A removal that committed meanwhile did not see this session.
        if (!(await member())) {
          await revokeFamily(sessions, issued.session.familyId, now());
          throw forbidden("not_member");
        }
        return issued;
      }),
    createTenant: (input) =>
      call("write", (store) =>
        createTenant(store, {
          name: input.name,
          createdBy: auth.userId!,
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
          ...(input.id !== undefined ? { id: input.id } : {}),
          now,
        }),
      ),
    deleteTenant: (id) =>
      call("write", async (store, actor) => (await deleteTenant(store, id, { actor, now }))!),
    addMember: (input) =>
      call("write", (store, actor) => addMember(store, { ...input, actor, now })),
    setMemberRole: (input) =>
      call("write", (store, actor) => setMemberRole(store, { ...input, actor, now })),
    removeMember: (tenantId, userId, opts) =>
      call("write", (store, actor) =>
        removeMember(store, tenantId, userId, {
          actor,
          now,
          ...(opts?.keepKeys ? { keepKeys: true } : {}),
        }),
      ),
    listMembers: (tenantId) =>
      call("read", async (store) => {
        await requireMember(store, tenantId);
        return listMembers(store, tenantId);
      }),
    upsertTenantRole: (input) =>
      call("write", (store, actor) =>
        upsertTenantRole(store, {
          tenantId: input.tenantId,
          roleName: input.roleName,
          scopes: input.scopes,
          catalog: options.manifest ? deriveModuleActions(options.manifest) : [],
          actor,
          now,
        }),
      ),
    removeTenantRole: (tenantId, roleName) =>
      call("write", (store, actor) => removeTenantRole(store, { tenantId, roleName, actor, now })),
    listTenantRoles: (tenantId) =>
      call("read", async (store) => {
        await requireMember(store, tenantId);
        return listTenantRoles(store, tenantId);
      }),
  };

  return Object.assign(auth, methods);
}

/**
 * Compact attach from `createFx` so Store-only graphs do not spell the
 * tenant store / session crypto field names.
 *
 * @param auth - Identity after API-key methods
 * @param options - createFx options bag
 * @param now - Clock
 * @param gated - Capability gate
 */
export function bind(
  auth: FxAuthIdentity,
  options: {
    readonly tenantStore?: TenantStore;
    readonly sessions?: SessionStore;
    readonly sessionCrypto?: SessionCrypto;
    readonly manifest?: Manifest;
  },
  now: () => number,
  gated: AttachAuthTenantMethodsOptions["gated"],
): FxAuthIdentity & FxAuthTenantMethods {
  return attach({
    auth,
    store: options.tenantStore,
    sessions: options.sessions,
    crypto: options.sessionCrypto,
    manifest: options.manifest ?? undefined,
    now,
    gated,
  });
}
