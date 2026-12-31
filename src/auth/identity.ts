/**
 * User-plane identity + credential store (email/password Gate auth).
 */

import type { PasswordHashOptions } from "../runtime/types.ts";
import { pageInMemory, type Page, type PageQuery } from "./page.ts";
import { createBunCrypto } from "../runtime/primitives.ts";
import { assertNotBreached, type BreachCheckFn } from "./breach-check.ts";
import { assertPasswordPolicy, type PasswordPolicyOptions } from "./password-policy.ts";
import { revokePrincipalSessions, type SessionStore } from "./sessions.ts";
import { newId } from "../kernel/new-id.ts";

/** User-plane identity row (logical). */
export interface UserIdentityRow {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  status: "active" | "suspended";
  createdAt: number;
  updatedAt: number;
  /** Extra fields from `additionalFields`. */
  extra: Record<string, unknown>;
}

/** Credential account linked to a user. */
export interface UserAccountRow {
  id: string;
  userId: string;
  provider: string;
  providerAccountId: string;
  passwordHash: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * Where users and their sign-in methods live. Memory without a SQL store,
 * PostgreSQL with one. Rows are read by key; one email belongs to one user and
 * one provider id to one account, on every instance.
 */
export interface IdentityStore {
  findUser(id: string): Promise<UserIdentityRow | undefined>;
  /** By normalized email ({@link normalizeEmail}). */
  findUserByEmail(email: string): Promise<UserIdentityRow | undefined>;
  findAccount(provider: string, providerAccountId: string): Promise<UserAccountRow | undefined>;
  /** One page of users, in id order. */
  listUsers(query: PageQuery): Promise<Page<UserIdentityRow>>;
  /**
   * Add a user, with its first sign-in method in the same transaction.
   *
   * @throws IdentityError `email_taken` or `account_taken` when another caller has it
   */
  createUser(user: UserIdentityRow, account?: UserAccountRow): Promise<void>;
  /** @throws IdentityError `account_taken` */
  createAccount(account: UserAccountRow): Promise<void>;
  /** Mark the user's email proven. */
  verifyEmail(userId: string, at: number): Promise<void>;
  /** Drop every sign-in method of the user, password included, except `keep`. */
  removeOtherAccounts(userId: string, keep: SignInMethod): Promise<void>;
}

/**
 * Create an empty in-memory identity store (tests, apps with no SQL store).
 */
export function createIdentityStore(): IdentityStore {
  const users = new Map<string, UserIdentityRow>();
  const accounts = new Map<string, UserAccountRow>();
  const copy = (row: UserIdentityRow): UserIdentityRow => ({ ...row, extra: { ...row.extra } });
  const byEmail = (email: string): UserIdentityRow | undefined => {
    if (email === "") return undefined;
    for (const row of users.values()) if (row.email === email) return row;
    return undefined;
  };
  const byProvider = (provider: string, id: string): UserAccountRow | undefined => {
    for (const row of accounts.values()) {
      if (row.provider === provider && row.providerAccountId === id) return row;
    }
    return undefined;
  };
  const assertAccountFree = (account: UserAccountRow): void => {
    if (byProvider(account.provider, account.providerAccountId) !== undefined) {
      throw new IdentityError("account_taken", "sign-in method already registered");
    }
  };
  return {
    async findUser(id) {
      const row = users.get(id);
      return row === undefined ? undefined : copy(row);
    },
    async findUserByEmail(email) {
      const row = byEmail(email);
      return row === undefined ? undefined : copy(row);
    },
    async findAccount(provider, providerAccountId) {
      const row = byProvider(provider, providerAccountId);
      return row === undefined ? undefined : { ...row };
    },
    async listUsers(query) {
      const page = pageInMemory(users.values(), query, (row) => [row.email, row.name]);
      return { rows: page.rows.map(copy), next: page.next };
    },
    async createUser(user, account) {
      if (byEmail(user.email) !== undefined) {
        throw new IdentityError("email_taken", "email already registered");
      }
      if (users.has(user.id)) throw new IdentityError("account_taken", "user already exists");
      if (account !== undefined) assertAccountFree(account);
      users.set(user.id, copy(user));
      if (account !== undefined) accounts.set(account.id, { ...account });
    },
    async createAccount(account) {
      assertAccountFree(account);
      accounts.set(account.id, { ...account });
    },
    async verifyEmail(userId, at) {
      const row = users.get(userId);
      if (row) Object.assign(row, { emailVerified: true, updatedAt: at });
    },
    async removeOtherAccounts(userId, keep) {
      for (const [id, row] of accounts) {
        if (row.userId !== userId) continue;
        if (row.provider === keep.provider && row.providerAccountId === keep.providerAccountId) {
          continue;
        }
        accounts.delete(id);
      }
    },
  };
}

/** Options for {@link createUserWithPassword}. */
export interface CreateUserWithPasswordOptions {
  readonly email: string;
  readonly password: string;
  readonly name?: string;
  readonly id?: string;
  readonly emailVerified?: boolean;
  readonly extra?: Record<string, unknown>;
  readonly passwordPolicy?: PasswordPolicyOptions;
  readonly skipPasswordPolicy?: boolean;
  readonly passwordHash?: PasswordHashOptions;
  readonly breachCheck?: BreachCheckFn;
  readonly now?: () => number;
}

/**
 * Normalize email for lookup / uniqueness.
 *
 * @param email - Raw email
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Find or create a user row keyed by email (magic-link / OTP sign-in).
 *
 * @param store - Identity store
 * @param email - Normalized email
 * @param now - Clock
 */
export async function ensureUserByEmail(
  store: IdentityStore,
  email: string,
  now: number,
): Promise<UserIdentityRow> {
  const existing = await store.findUserByEmail(email);
  if (existing) return existing;
  const user: UserIdentityRow = {
    id: newId(),
    email,
    name: email.split("@")[0] || "user",
    emailVerified: true,
    status: "active",
    createdAt: now,
    updatedAt: now,
    extra: {},
  };
  try {
    await store.createUser(user);
  } catch (err) {
    // Another caller made it first.
    const winner = await store.findUserByEmail(email);
    if (winner) return winner;
    throw err;
  }
  return user;
}

/**
 * Create a user with a credential account (provider `credential`).
 *
 * @param store - Identity store
 * @param options - Email + password + profile
 */
export async function createUserWithPassword(
  store: IdentityStore,
  options: CreateUserWithPasswordOptions,
): Promise<UserIdentityRow> {
  const email = normalizeEmail(options.email);
  if (!email.includes("@")) {
    throw new IdentityError("invalid_email", "invalid email");
  }
  if (await store.findUserByEmail(email)) {
    throw new IdentityError("email_taken", "email already registered");
  }
  if (!options.skipPasswordPolicy) {
    assertPasswordPolicy(options.password, options.passwordPolicy ?? {});
  }
  await assertNotBreached(options.password, options.breachCheck);

  const crypto = createBunCrypto();
  const now = options.now ?? (() => Date.now());
  const t = now();
  const id = options.id ?? newId();
  const user: UserIdentityRow = {
    id,
    email,
    name: options.name?.trim() || email.split("@")[0] || "user",
    emailVerified: options.emailVerified === true,
    status: "active",
    createdAt: t,
    updatedAt: t,
    extra: { ...(options.extra ?? {}) },
  };
  const accountId = newId();
  const account: UserAccountRow = {
    id: accountId,
    userId: id,
    provider: "credential",
    providerAccountId: email,
    passwordHash: await crypto.hashPassword(
      options.password,
      options.passwordHash ?? { algorithm: "argon2id" },
    ),
    createdAt: t,
    updatedAt: t,
  };

  try {
    await store.createUser(user, account);
  } catch (err) {
    // Two sign-ups raced: the loser gets the same answer as a later one.
    if (err instanceof IdentityError && err.code === "account_taken") {
      throw new IdentityError("email_taken", "email already registered");
    }
    throw err;
  }
  return user;
}

/**
 * Authenticate email + password. Enumeration-safe: same timing path on miss.
 *
 * @param store - Identity store
 * @param email - Submitted email
 * @param password - Submitted password
 */
export async function authenticateUser(
  store: IdentityStore,
  email: string,
  password: string,
): Promise<UserIdentityRow | null> {
  const crypto = createBunCrypto();
  const key = normalizeEmail(email);
  const user = await store.findUserByEmail(key);
  const account = await store.findAccount("credential", key);
  const hash = account?.passwordHash ?? (await dummyHash(crypto));
  const ok = await crypto.verifyPassword(password, hash);
  if (!ok || !user || user.status !== "active") return null;
  return user;
}

/**
 * Look up a user by id.
 *
 * @param store - Identity store
 * @param id - User id
 */
export function getUserById(
  store: IdentityStore,
  id: string,
): Promise<UserIdentityRow | undefined> {
  return store.findUser(id);
}

/** A sign-in method: the provider and its id for the account. */
export interface SignInMethod {
  /** Provider name (`otp`, `passkey`, `username`, `anonymous`, `oauth:google`, …). */
  readonly provider: string;
  /** Provider-scoped subject (email, phone, username, credential id). */
  readonly providerAccountId: string;
}

/** A user and the sign-in method that leads to them. */
export interface LinkedCredential {
  readonly user: UserIdentityRow;
  readonly account: UserAccountRow;
  /** `true` when this call wrote the account. */
  readonly created: boolean;
}

/**
 * Who a **proven** sign-in belongs to. Call it only once the caller has proved
 * they hold the method (password, code, provider assertion): the answer is a
 * user to sign in. It writes nothing.
 *
 * @param store - Shared identity store
 * @param method - Proven sign-in method
 * @returns `undefined` when no user has this method
 */
export async function resolveSignIn(
  store: IdentityStore,
  method: SignInMethod,
): Promise<LinkedCredential | undefined> {
  const account = await store.findAccount(method.provider, method.providerAccountId);
  if (!account) return undefined;
  const user = await store.findUser(account.userId);
  return user ? { user, account, created: false } : undefined;
}

/** Options for {@link linkAccount}. */
export interface LinkAccountOptions extends SignInMethod {
  /** The **signed-in** user the method is added to. */
  readonly userId: string;
  /** Email the method asserts; refused when another user has it. */
  readonly email?: string;
  /** Injectable clock. */
  readonly now?: () => number;
}

/**
 * Add a sign-in method to the signed-in user. A method the user already has is
 * left as it is. One that belongs to someone else is refused.
 *
 * @param store - Shared identity store
 * @param options - Signed-in user and the method
 * @throws IdentityError `account_taken` or `email_conflict`
 */
export async function linkAccount(
  store: IdentityStore,
  options: LinkAccountOptions,
): Promise<LinkedCredential> {
  try {
    return await linkOnce(store, options);
  } catch (err) {
    // A concurrent caller wrote the same user or provider id: read again.
    if (!isTaken(err)) throw err;
    return linkOnce(store, options);
  }
}

async function linkOnce(
  store: IdentityStore,
  options: LinkAccountOptions,
): Promise<LinkedCredential> {
  const { userId, provider, providerAccountId } = options;
  const linked = await store.findAccount(provider, providerAccountId);
  if (linked && linked.userId !== userId) {
    throw new IdentityError("account_taken", "sign-in method already registered");
  }
  const existing = await store.findUser(userId);
  if (linked && existing) return { user: existing, account: linked, created: false };

  const email = options.email ? normalizeEmail(options.email) : undefined;
  const emailOwner = email ? await store.findUserByEmail(email) : undefined;
  if (emailOwner && emailOwner.id !== userId) {
    throw new IdentityError("email_conflict", "email belongs to another user");
  }

  const t = (options.now ?? (() => Date.now()))();
  const account: UserAccountRow = {
    id: newId(),
    userId,
    provider,
    providerAccountId,
    passwordHash: null,
    createdAt: t,
    updatedAt: t,
  };
  if (existing) {
    await store.createAccount(account);
    return { user: existing, account, created: true };
  }
  const user = newUser({ id: userId, ...(email ? { email } : {}), now: t });
  await store.createUser(user, account);
  return { user, account, created: true };
}

/** Options for {@link provisionUser}. */
export interface ProvisionUserOptions extends SignInMethod {
  /** Email of the new user. */
  readonly email?: string;
  /** Whether the email is proven. */
  readonly emailVerified?: boolean;
  /** Display name. */
  readonly name?: string;
  /** Password hash kept on the account row. */
  readonly passwordHash?: string | null;
  /** Injectable clock. */
  readonly now?: () => number;
}

/**
 * Create a **new** user with its first sign-in method, in one write. It never
 * returns a user that was already there.
 *
 * @param store - Shared identity store
 * @param options - Method and profile
 * @throws IdentityError `account_taken` when the method exists, `email_in_use`
 *   when another user has the email
 */
export async function provisionUser(
  store: IdentityStore,
  options: ProvisionUserOptions,
): Promise<LinkedCredential> {
  const { provider, providerAccountId } = options;
  if (await store.findAccount(provider, providerAccountId)) {
    throw new IdentityError("account_taken", "sign-in method already registered");
  }
  const email = options.email ? normalizeEmail(options.email) : undefined;
  const inUse = () =>
    new IdentityError("email_in_use", "email already registered to another credential");
  if (email && (await store.findUserByEmail(email))) throw inUse();

  const t = (options.now ?? (() => Date.now()))();
  const user = newUser({
    id: newId(),
    now: t,
    ...(email ? { email } : {}),
    ...(options.name !== undefined ? { name: options.name } : {}),
    emailVerified: options.emailVerified === true,
  });
  const account: UserAccountRow = {
    id: newId(),
    userId: user.id,
    provider,
    providerAccountId,
    passwordHash: options.passwordHash ?? null,
    createdAt: t,
    updatedAt: t,
  };
  try {
    await store.createUser(user, account);
  } catch (err) {
    if (err instanceof IdentityError && err.code === "email_taken") throw inUse();
    throw err;
  }
  return { user, account, created: true };
}

function newUser(input: {
  readonly id: string;
  readonly now: number;
  readonly email?: string;
  readonly name?: string;
  readonly emailVerified?: boolean;
}): UserIdentityRow {
  const email = input.email ?? "";
  return {
    id: input.id,
    email,
    name: input.name?.trim() || (email ? email.split("@")[0] || "user" : "user"),
    emailVerified: input.emailVerified === true,
    status: "active",
    createdAt: input.now,
    updatedAt: input.now,
    extra: {},
  };
}

function isTaken(err: unknown): boolean {
  return err instanceof IdentityError && /^(email|account)_taken$/.test(err.code);
}

/** Options for {@link completeVerifiedEmailSignIn}. */
export interface CompleteVerifiedEmailSignInOptions {
  /** Passwordless provider (`magic-link` or `otp`). */
  readonly provider: string;
  /** Provider-scoped subject — normalized email for email OTP / magic-link. */
  readonly providerAccountId: string;
  /** Proven email address (ownership verified by consuming the challenge). */
  readonly email: string;
  /** Injectable clock. */
  readonly now?: () => number;
  /**
   * Run while reclaiming an unverified account, before the email is marked
   * proven: drop what the planter added outside the sign-in methods (second
   * factor, passkeys, API keys, OAuth grants).
   */
  readonly onReclaim?: (userId: string) => Promise<void>;
}

/** Result of {@link completeVerifiedEmailSignIn}. */
export interface VerifiedEmailSignInResult extends LinkedCredential {
  /**
   * `true` when an existing unverified account was reclaimed and planted
   * credentials were purged (CVE-2026-67327 pre-account hijack defense).
   */
  readonly credentialsCompromised: boolean;
}

/**
 * Complete a proven-email passwordless sign-in (magic-link / email OTP).
 *
 * Unlike {@link linkAccount}, this path may reclaim an existing email
 * owner because the challenge consumption proved inbox ownership:
 * - Existing `provider:email` → re-auth (ensure `emailVerified`).
 * - Unverified email owner → drop every sign-in method but the proven one,
 *   revoke sessions, drop what else was added, mark verified, attach the
 *   passwordless credential (pre-account hijack fix).
 * - Verified email owner → attach passwordless credential; no credential purge.
 * - No owner → provision a new verified user.
 *
 * @param store - Shared identity store
 * @param sessions - Session store (for principal revoke on reclaim)
 * @param options - Proven email + passwordless provider
 */
export async function completeVerifiedEmailSignIn(
  store: IdentityStore,
  sessions: SessionStore,
  options: CompleteVerifiedEmailSignInOptions,
): Promise<VerifiedEmailSignInResult> {
  const email = normalizeEmail(options.email);
  if (!email.includes("@")) {
    throw new IdentityError("invalid_email", "invalid email");
  }
  try {
    return await completeOnce(store, sessions, { ...options, email });
  } catch (err) {
    // A concurrent sign-in provisioned it: read again.
    if (!isTaken(err)) throw err;
    return completeOnce(store, sessions, { ...options, email });
  }
}

async function completeOnce(
  store: IdentityStore,
  sessions: SessionStore,
  options: CompleteVerifiedEmailSignInOptions,
): Promise<VerifiedEmailSignInResult> {
  const { email, provider } = options;
  const providerAccountId = normalizeEmail(options.providerAccountId);
  const now = options.now ?? (() => Date.now());
  const t = now();

  // 1. Existing passwordless credential → re-auth (no purge for a proven email).
  const linked = await store.findAccount(provider, providerAccountId);
  const linkedUser = linked ? await store.findUser(linked.userId) : undefined;
  if (linked && linkedUser && (linkedUser.emailVerified || linkedUser.email !== email)) {
    if (!linkedUser.emailVerified) {
      await store.verifyEmail(linkedUser.id, t);
      Object.assign(linkedUser, { emailVerified: true, updatedAt: t });
    }
    return { user: linkedUser, account: linked, created: false, credentialsCompromised: false };
  }

  const emailOwner = linkedUser ?? (await store.findUserByEmail(email));
  if (emailOwner) {
    const wasUnverified = !emailOwner.emailVerified;
    if (wasUnverified) {
      // Pre-account hijack: whoever made the account may have added any sign-in
      // method to it. The password goes first, so it cannot open a session after
      // the revoke; the second pass drops what a still-open session linked.
      const proven = { provider, providerAccountId };
      await store.removeOtherAccounts(emailOwner.id, proven);
      await revokePrincipalSessions(sessions, "user", emailOwner.id, t);
      await store.removeOtherAccounts(emailOwner.id, proven);
      await options.onReclaim?.(emailOwner.id);
      await store.verifyEmail(emailOwner.id, t);
      Object.assign(emailOwner, { emailVerified: true, updatedAt: t });
    }

    // Attach the passwordless provider if missing (reclaim or verified re-auth).
    let account = linked;
    let created = false;
    if (!account) {
      account = {
        id: newId(),
        userId: emailOwner.id,
        provider,
        providerAccountId,
        passwordHash: null,
        createdAt: t,
        updatedAt: t,
      };
      await store.createAccount(account);
      created = true;
    }

    return { user: emailOwner, account, created, credentialsCompromised: wasUnverified };
  }

  // 3. Fresh provision — verified from the start.
  const userId = newId();
  const user: UserIdentityRow = {
    id: userId,
    email,
    name: email.split("@")[0] || "user",
    emailVerified: true,
    status: "active",
    createdAt: t,
    updatedAt: t,
    extra: {},
  };
  const account: UserAccountRow = {
    id: newId(),
    userId,
    provider,
    providerAccountId,
    passwordHash: null,
    createdAt: t,
    updatedAt: t,
  };
  await store.createUser(user, account);
  return { user, account, created: true, credentialsCompromised: false };
}

/**
 * Ensure a user row exists for `userId` (defensive — two-factor enable on an
 * established session principal).
 *
 * @param store - Shared identity store
 * @param userId - Existing principal id
 * @param now - Clock
 */
export async function ensureUserExists(
  store: IdentityStore,
  userId: string,
  now: number,
): Promise<UserIdentityRow> {
  const existing = await store.findUser(userId);
  if (existing) return existing;
  const user: UserIdentityRow = {
    id: userId,
    email: "",
    name: "user",
    emailVerified: false,
    status: "active",
    createdAt: now,
    updatedAt: now,
    extra: {},
  };
  try {
    await store.createUser(user);
  } catch (err) {
    const winner = await store.findUser(userId);
    if (winner) return winner;
    throw err;
  }
  return user;
}

/** Identity-plane error. */
export class IdentityError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "IdentityError";
    this.code = code;
  }
}

/** Dummy argon2id hash so missing-user paths pay a verify round-trip. */
let dummyPasswordHash: string | null = null;

async function dummyHash(crypto: ReturnType<typeof createBunCrypto>): Promise<string> {
  if (dummyPasswordHash === null) {
    dummyPasswordHash = await crypto.hashPassword("oke-user-timing-dummy", "argon2id");
  }
  return dummyPasswordHash;
}
