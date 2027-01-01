/**
 * Console Access projection — two planes, attenuation by absence,
 * effective permissions with provenance, revocation blast radius
 * (console §9.14).
 *
 * Grantable scopes are derived via {@link grantableScopes} /
 * {@link attenuateScopes} against an expanded ceiling — never a
 * hand-maintained allow-list in the UI.
 */

import {
  ACCESS_TTL_MS,
  assertCanGrant,
  assertScopePlane,
  createApiKey,
  expandHeldScopes,
  grantableScopes,
  revokeApiKey,
  revokePrincipalSessions,
  rotateApiKey,
  updateApiKey,
  type ApiKeyStore,
  type OperatorStore,
  type SessionStore,
} from "../../auth/index.ts";
import { SCOPE_CACHE_TTL_MS } from "../../auth/live-scopes.ts";
import { deriveModuleActions } from "../../elements/gate.ts";
import type { Manifest } from "../../manifest/types.ts";
import type { WideEvent } from "../../runs/types.ts";
import type { Directory, DirectoryRole } from "./directory.ts";

/** 90 days — hygiene threshold for unused keys. */
export const KEY_UNUSED_MS = 90 * 24 * 60 * 60 * 1000;

/** What an operator holds: every Console session carries it. */
export const OPERATOR_SCOPES: readonly string[] = ["console:*"];

/** Operator row for Access. */
export interface AccessOperatorRow {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly status: "active" | "suspended" | "invited";
  readonly lastSeenAt: number | null;
  readonly neverSignedIn: boolean;
}

/** A role written in code — read-only. */
export interface AccessRoleRow {
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly string[];
}

/** API key row (never includes the secret). */
export interface AccessKeyRow {
  readonly id: string;
  readonly name: string;
  readonly plane: "user" | "operator";
  /** Stored issuer — user id or operator id. Frozen after mint. */
  readonly creatorId: string;
  /** The tenant the key works in, or `null`. */
  readonly tenantId: string | null;
  /** Issuer ceiling stored on the key — edit scopes stay at or under this. */
  readonly creatorScopes: readonly string[];
  readonly scopes: readonly string[];
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly expiresAt: number | null;
  readonly revokedAt: number | null;
  readonly rateLimit: { max: number; per: string } | null;
  readonly ipAllowlist: readonly string[];
  readonly unused90d: boolean;
}

/** Provenance for one effective scope. */
export interface AccessScopeProvenance {
  readonly scope: string;
  /** Roles that grant this scope (`direct` for a key's or a session's own). */
  readonly sources: readonly {
    readonly kind: "role" | "direct";
    readonly id: string;
    readonly name: string;
  }[];
}

/** Effective permissions for a principal. */
export interface AccessEffectivePermissions {
  readonly kind: "operator" | "user" | "role" | "key";
  readonly id: string;
  readonly plane: "user" | "operator";
  readonly scopes: readonly AccessScopeProvenance[];
}

/** Blast radius from Runs for key revoke/rotate. */
export interface AccessKeyBlastRadius {
  readonly callVolume: number;
  readonly lastUsedAt: number | null;
  readonly sourceAddresses: readonly string[];
  /** Access-token TTL from config (ms). A user's sign-in, never a key. */
  readonly accessTtlMs: number;
  /** What a revoke does to the key: {@link residualAccessNote}. */
  readonly residualAccessNote: string;
}

/** Hygiene findings. */
export interface AccessHygiene {
  readonly unusedKeys: readonly AccessKeyRow[];
  readonly neverSignedInOperators: readonly AccessOperatorRow[];
}

/** One plane's Access surface — never merged with the other. */
export interface AccessPlaneSection {
  readonly plane: "user" | "operator";
  readonly operators?: readonly AccessOperatorRow[];
  /** Tenant roles from code; the app's users are read a page at a time. */
  readonly roles?: readonly AccessRoleRow[];
  readonly keys: readonly AccessKeyRow[];
  /** Scopes the actor may grant on this plane (absence = impossible). */
  readonly grantableScopes: readonly string[];
}

/** Full Access panel projection. */
export interface AccessPanelProjection {
  /** Whether the Console is attached to an app with a sign-in. */
  readonly signIn: boolean;
  /** Why the app is not running, when it failed to start. */
  readonly appError?: string;
  readonly tenancy: "off" | "optional" | "required";
  readonly operatorPlane: AccessPlaneSection;
  readonly userPlane: AccessPlaneSection;
  readonly hygiene: AccessHygiene;
  readonly accessTtlMs: number;
  readonly catalog: readonly string[];
}

/** Options for {@link projectAccessPanel}. */
export interface ProjectAccessOptions {
  readonly manifest: Manifest | null;
  readonly apiKeys: ApiKeyStore;
  readonly operators: OperatorStore;
  readonly directory: Directory | null;
  readonly appError?: string | null;
  readonly accessTtlMs?: number;
  readonly now?: () => number;
}

/**
 * Project Access panel — planes kept separate; grantable via attenuation.
 *
 * @param options - Stores and the app's sign-in
 */
export function projectAccessPanel(options: ProjectAccessOptions): AccessPanelProjection {
  const now = options.now ?? (() => Date.now());
  const accessTtlMs = options.accessTtlMs ?? ACCESS_TTL_MS;
  const catalog = accessCatalog(options.manifest, options.apiKeys);
  const held = expandAccessCeiling(OPERATOR_SCOPES, catalog);

  const operators = projectOperators(options.operators);
  const keys = [...options.apiKeys.keys.values()]
    .map((key) => toKeyRow(key, now))
    .sort((a, b) => a.name.localeCompare(b.name));
  const roles = [...(options.directory?.roles() ?? [])]
    .map((role) => ({ id: role.name, name: role.name, scopes: sorted(role.scopes) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    signIn: options.directory !== null,
    ...(options.appError ? { appError: options.appError } : {}),
    tenancy: options.directory?.tenancy ?? "off",
    operatorPlane: {
      plane: "operator",
      operators,
      keys: keys.filter((k) => k.plane === "operator"),
      grantableScopes: grantableScopes({ held, catalog, plane: "operator" }),
    },
    userPlane: {
      plane: "user",
      roles,
      keys: keys.filter((k) => k.plane === "user"),
      grantableScopes: grantableScopes({ held, catalog, plane: "user" }),
    },
    hygiene: {
      unusedKeys: keys.filter((k) => k.unused90d && k.revokedAt === null),
      neverSignedInOperators: operators.filter((o) => o.neverSignedIn),
    },
    accessTtlMs,
    catalog,
  };
}

/**
 * The actions the Manifest names; without one, what the keys carry.
 *
 * @param manifest - Manifest
 * @param apiKeys - Key store
 */
export function accessCatalog(manifest: Manifest | null, apiKeys: ApiKeyStore): string[] {
  if (manifest) return deriveModuleActions(manifest);
  return sorted(new Set([...apiKeys.keys.values()].flatMap((key) => key.scopes)));
}

/**
 * Effective permissions with provenance — inverse of the Gates simulator.
 *
 * @param options - Principal + stores
 */
export async function effectivePermissions(options: {
  readonly kind: "operator" | "user" | "role" | "key";
  readonly id: string;
  /** Users only: the tenant they act in. */
  readonly tenantId?: string;
  readonly apiKeys: ApiKeyStore;
  readonly operators: OperatorStore;
  readonly directory: Directory | null;
}): Promise<AccessEffectivePermissions | null> {
  const direct = (scopes: readonly string[], id: string, name: string) =>
    sorted(scopes).map((scope) => ({ scope, sources: [{ kind: "direct" as const, id, name }] }));

  if (options.kind === "key") {
    const key = options.apiKeys.keys.get(options.id);
    if (!key) return null;
    const scopes = direct(key.scopes, key.id, key.name);
    return { kind: "key", id: key.id, plane: key.plane, scopes };
  }

  if (options.kind === "role") {
    const role = options.directory?.roles().find((r) => r.name === options.id);
    if (!role) return null;
    return {
      kind: "role",
      id: role.name,
      plane: "user",
      scopes: fromRole(role, role.scopes),
    };
  }

  if (options.kind === "operator") {
    const op = options.operators.operators.get(options.id);
    if (!op) return null;
    const scopes = direct(OPERATOR_SCOPES, op.id, op.name);
    return { kind: "operator", id: op.id, plane: "operator", scopes };
  }

  const user = await options.directory?.findUser(options.id);
  if (!user) return null;
  const held = await options.directory!.signedIn(user.id, options.tenantId ?? null);
  if (!held) return null;
  const roleScopes = new Set(held.role?.scopes ?? []);
  const scopes = [
    ...(held.role ? fromRole(held.role, held.role.scopes) : []),
    ...direct(
      held.session.filter((scope) => !roleScopes.has(scope)),
      user.id,
      user.name,
    ),
  ].sort((a, b) => a.scope.localeCompare(b.scope));
  return { kind: "user", id: user.id, plane: "user", scopes };
}

function fromRole(role: DirectoryRole, scopes: readonly string[]): AccessScopeProvenance[] {
  return sorted(scopes).map((scope) => ({
    scope,
    sources: [{ kind: "role" as const, id: role.name, name: role.name }],
  }));
}

/** Who a user-plane key would be for, and what it may hold. */
export interface KeyHolder {
  readonly userId: string;
  readonly tenantId: string | null;
  /** What the user holds outside any tenant role — stored with the key. */
  readonly session: readonly string[];
  /** Everything the user holds there — the ceiling. */
  readonly all: readonly string[];
}

/**
 * The real, active user a key is for. In an app with tenants it names one the
 * user is a member of.
 *
 * @param directory - The app's sign-in
 * @param userId - Creator of the key
 * @param tenantId - Tenant of the key
 * @throws AccessGrantError saying what is missing
 */
export async function keyHolder(
  directory: Directory | null,
  userId: string | undefined,
  tenantId: string | null | undefined,
): Promise<KeyHolder> {
  if (!directory) throw new AccessGrantError("this app has no sign-in, so it has no users");
  if (!userId) throw new AccessGrantError("creatorUserId is required for user-plane keys");
  const user = await directory.findUser(userId);
  if (!user) throw new AccessGrantError(`unknown user: ${userId}`);
  if (user.status !== "active") throw new AccessGrantError(`user is disabled: ${userId}`);
  if (directory.tenancy === "off") {
    if (tenantId) throw new AccessGrantError("this app has no tenants");
  } else if (!tenantId) {
    throw new AccessGrantError("tenantId is required: the app has tenants");
  }
  const held = await directory.signedIn(userId, tenantId || null);
  if (!held) throw new AccessGrantError(`user ${userId} is not a member of tenant ${tenantId}`);
  return { userId, tenantId: tenantId || null, session: held.session, all: held.all };
}

/**
 * Blast radius for key revoke/rotate — queried from Runs, not guessed.
 *
 * @param options - Key id, runs, TTL config
 */
export function keyBlastRadius(options: {
  readonly keyId: string;
  readonly apiKeys: ApiKeyStore;
  readonly runs: readonly WideEvent[];
  readonly accessTtlMs?: number;
}): AccessKeyBlastRadius {
  const accessTtlMs = options.accessTtlMs ?? ACCESS_TTL_MS;
  const key = options.apiKeys.keys.get(options.keyId);
  const matching = options.runs.filter((r) => runTouchesKey(r, options.keyId));
  const addresses = new Set<string>();
  let lastUsedAt: number | null = key?.lastUsedAt ?? null;
  for (const run of matching) {
    if (lastUsedAt === null || run.startedAt > lastUsedAt) {
      lastUsedAt = run.startedAt;
    }
    const ip = sourceAddressOf(run);
    if (ip) addresses.add(ip);
  }
  return {
    callVolume: matching.length,
    lastUsedAt,
    sourceAddresses: [...addresses].sort((a, b) => a.localeCompare(b)),
    accessTtlMs,
    residualAccessNote: residualAccessNote(),
  };
}

/**
 * What a revoke does to a key. A key is read from the database on every use, so
 * the access-token TTL (a user's sign-in) does not apply to it. Work that
 * outlives its request is checked again at most a cache lifetime later.
 */
export function residualAccessNote(): string {
  const seconds = SCOPE_CACHE_TTL_MS / 1000;
  return `A revoke refuses new calls at once. A call already running finishes, and an open stream ends within ${seconds} seconds.`;
}

/**
 * What a user key's maker holds now where the key works, for a change to the
 * key. The maker must still be a real, active user.
 *
 * @param directory - The app's sign-in
 * @param key - A user-plane key
 * @throws AccessGrantError when the maker is unknown or disabled
 */
export async function keyMakerScopes(
  directory: Directory | null,
  key: { readonly creatorId: string; readonly tenantId?: string | null },
): Promise<readonly string[]> {
  if (!directory) throw new AccessGrantError("this app has no sign-in, so it has no users");
  const user = await directory.findUser(key.creatorId);
  if (!user) throw new AccessGrantError(`unknown user: ${key.creatorId}`);
  if (user.status !== "active") throw new AccessGrantError(`user is disabled: ${user.id}`);
  // No longer a member (the key was kept): it can gain nothing.
  return (await directory.signedIn(user.id, key.tenantId ?? null))?.all ?? [];
}

/** Input for creating a key through Access. */
export interface AccessCreateKeyInput {
  readonly plane: "user" | "operator";
  readonly name: string;
  readonly scopes: readonly string[];
  readonly creatorId: string;
  /** Operator plane: what the operator holds. User plane: the user's session scopes. */
  readonly creatorScopes: Iterable<string>;
  /** User plane: everything the user holds where the key works. */
  readonly ceiling?: Iterable<string>;
  readonly tenantId?: string | null;
  readonly catalog: readonly string[];
  readonly expiresAt?: number | null;
  readonly rateLimit?: { max: number; per: string } | null;
  readonly ipAllowlist?: readonly string[];
  readonly now?: () => number;
}

/**
 * Create a key — attenuation + plane absence enforced server-side.
 *
 * @param store - API key store
 * @param input - Create payload
 */
export async function accessCreateKey(
  store: ApiKeyStore,
  input: AccessCreateKeyInput,
): Promise<{ readonly row: AccessKeyRow; readonly secret: string }> {
  const user = input.plane === "user";
  const held = user
    ? new Set(input.ceiling ?? input.creatorScopes)
    : expandAccessCeiling(input.creatorScopes, input.catalog);
  // Plane (OKE1402), then delegation (OKE1403), both typed.
  assertScopePlane(input.plane, input.scopes, "api key");
  assertCanGrant(held, input.scopes, "api key");
  if (!user) {
    // A `console:` scope is also one the Console names.
    const allowed = new Set(grantableScopes({ held, catalog: input.catalog, plane: input.plane }));
    for (const scope of input.scopes) {
      if (!allowed.has(scope)) {
        throw new AccessGrantError(`scope ${scope} is not grantable on the ${input.plane} plane`);
      }
    }
  }
  const created = await createApiKey(store, {
    plane: input.plane,
    name: input.name,
    scopes: input.scopes,
    creatorId: input.creatorId,
    creatorScopes: user ? input.creatorScopes : held,
    ceiling: held,
    ...(input.tenantId ? { tenantId: input.tenantId } : {}),
    expiresAt: input.expiresAt,
    rateLimit: input.rateLimit,
    ipAllowlist: input.ipAllowlist,
    now: input.now,
  });
  return {
    row: toKeyRow(created.row, input.now ?? (() => Date.now())),
    secret: created.secret,
  };
}

/**
 * Revoke a key and any session families bound to it.
 *
 * @param options - Stores + key id
 */
export async function accessRevokeKey(options: {
  readonly apiKeys: ApiKeyStore;
  readonly sessions: SessionStore;
  readonly keyId: string;
  readonly now?: () => number;
}): Promise<AccessKeyRow | null> {
  const now = options.now ?? (() => Date.now());
  const row = await revokeApiKey(options.apiKeys, options.keyId, now);
  if (!row) return null;
  for (const plane of ["user", "operator"] as const) {
    await revokePrincipalSessions(options.sessions, plane, options.keyId, now());
  }
  return toKeyRow(row, now);
}

/**
 * Rotate a key secret — shown exactly once.
 *
 * @param store - API key store
 * @param keyId - Key id
 */
export async function accessRotateKey(
  store: ApiKeyStore,
  keyId: string,
): Promise<{ readonly row: AccessKeyRow; readonly secret: string } | null> {
  const rotated = await rotateApiKey(store, keyId);
  if (!rotated) return null;
  return {
    row: toKeyRow(rotated.row, () => Date.now()),
    secret: rotated.secret,
  };
}

/**
 * Update key metadata. Scope changes re-attenuate against stored creatorScopes.
 *
 * @param store - API key store
 * @param input - Patch
 */
export async function accessUpdateKey(
  store: ApiKeyStore,
  input: {
    readonly keyId: string;
    readonly name?: string;
    readonly scopes?: readonly string[];
    readonly expiresAt?: number | null;
    readonly rateLimit?: { max: number; per: string } | null;
    readonly ipAllowlist?: readonly string[];
    /**
     * The editing operator's scopes and the catalog they expand against. An operator-plane
     * key may only gain scopes the editor holds (OKE1403); a user-plane key stays under the
     * user who issued it.
     */
    readonly actorScopes?: Iterable<string>;
    readonly catalog?: readonly string[];
    /** A user-plane key: what its maker holds now where the key works. */
    readonly signedIn?: readonly string[];
  },
): Promise<AccessKeyRow | null> {
  // Another process may have changed it: judge the scopes it has now.
  await store.reload?.();
  const existing = store.keys.get(input.keyId);
  if (!existing) return null;
  if (
    input.scopes !== undefined &&
    input.actorScopes !== undefined &&
    existing.plane === "operator"
  ) {
    const held = expandAccessCeiling(input.actorScopes, input.catalog ?? []);
    assertCanGrant(
      held,
      input.scopes.filter((scope) => !existing.scopes.includes(scope)),
      `api key "${existing.id}"`,
    );
  }
  const row = await updateApiKey(store, input.keyId, {
    // Keeping a scope the key has is not a grant: each use still checks the role.
    ceiling: [...(input.signedIn ?? existing.creatorScopes), ...existing.scopes],
    name: input.name,
    scopes: input.scopes,
    expiresAt: input.expiresAt,
    rateLimit: input.rateLimit,
    ipAllowlist: input.ipAllowlist,
  });
  return row ? toKeyRow(row, () => Date.now()) : null;
}

/** Access grant / plane error. */
export class AccessGrantError extends Error {
  /** @param message - Diagnostic */
  constructor(message: string) {
    super(message);
    this.name = "AccessGrantError";
  }
}

// ── internals ──────────────────────────────────────────────────────────────

/**
 * Expand held scopes for Access administration.
 *
 * `console:*` covers every `console:…` pair in the catalog. Application
 * scopes are never added — user-plane keys are attenuated to the issuer's
 * own grants (`scopesForRoles`), not the operator catalog.
 *
 * @param held - Actor scopes
 * @param catalog - Manifest Module:Action pairs
 */
export function expandAccessCeiling(
  held: Iterable<string>,
  catalog: readonly string[],
): Set<string> {
  return expandHeldScopes(held, catalog);
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => a.localeCompare(b));
}

function projectOperators(operators: OperatorStore): AccessOperatorRow[] {
  return [...operators.operators.values()]
    .map((op) => ({
      id: op.id,
      email: op.email,
      name: op.name,
      status: op.status,
      lastSeenAt: op.lastSeenAt,
      neverSignedIn: op.lastSeenAt === null,
    }))
    .sort((a, b) => a.email.localeCompare(b.email));
}

function toKeyRow(
  key: {
    readonly id: string;
    readonly name: string;
    readonly plane: "user" | "operator";
    readonly creatorId: string;
    readonly creatorScopes: readonly string[];
    readonly tenantId?: string | null;
    readonly scopes: readonly string[];
    readonly createdAt: number;
    readonly lastUsedAt: number | null;
    readonly expiresAt: number | null;
    readonly revokedAt: number | null;
    readonly rateLimit: { max: number; per: string } | null;
    readonly ipAllowlist: readonly string[];
  },
  now: () => number,
): AccessKeyRow {
  const unused90d = isKeyUnused90d(key, now);
  return {
    id: key.id,
    name: key.name,
    plane: key.plane,
    creatorId: key.creatorId,
    tenantId: key.tenantId ?? null,
    creatorScopes: [...key.creatorScopes].sort((a, b) => a.localeCompare(b)),
    scopes: [...key.scopes].sort((a, b) => a.localeCompare(b)),
    createdAt: key.createdAt,
    lastUsedAt: key.lastUsedAt,
    expiresAt: key.expiresAt,
    revokedAt: key.revokedAt,
    rateLimit: key.rateLimit,
    ipAllowlist: [...key.ipAllowlist],
    unused90d,
  };
}

/**
 * Whether a key has been unused for 90+ days (or never used and aged 90d+).
 *
 * @param key - Key timestamps
 * @param now - Clock
 */
export function isKeyUnused90d(
  key: {
    readonly createdAt: number;
    readonly lastUsedAt: number | null;
    readonly revokedAt: number | null;
  },
  now: () => number = () => Date.now(),
): boolean {
  if (key.revokedAt !== null) return false;
  const t = now();
  if (key.lastUsedAt === null) {
    return t - key.createdAt >= KEY_UNUSED_MS;
  }
  return t - key.lastUsedAt >= KEY_UNUSED_MS;
}

function runTouchesKey(run: WideEvent, keyId: string): boolean {
  const dims = run.dimensions;
  if (dims.api_key === keyId || dims.apiKey === keyId || dims.key === keyId) {
    return true;
  }
  return false;
}

function sourceAddressOf(run: WideEvent): string | null {
  const dims = run.dimensions;
  for (const key of ["ip", "source_ip", "sourceIp", "remote_addr", "client_ip"]) {
    const v = dims[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}
