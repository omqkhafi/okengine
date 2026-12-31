/**
 * The session, identity, verification, two-factor and passkey stores: one behaviour suite, run on
 * memory and on SQL (PGlite; real PostgreSQL when `OKE_TEST_POSTGRES_URL` is set).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { engineRef } from "../drivers/engine-schema.ts";
import { oke } from "../kernel/app.ts";
import { connectPostgres } from "../drivers/postgres.ts";
import type { SqlConnection } from "../drivers/types.ts";
import {
  applyEngineTables,
  isolatedPostgres,
  pgliteWithEngineTables,
} from "../tables/test-helpers.ts";
import { assertAuthSchemaHonoured } from "./host-sql.ts";
import { createSqlIdentityStore } from "./identity-sql.ts";
import { createSqlPasskeyStore } from "./passkey-sql.ts";
import { createPasskeyStore, type PasskeyStore } from "./passkey-store.ts";
import {
  createIdentityStore,
  createUserWithPassword,
  linkAccount,
  provisionUser,
  resolveSignIn,
  type IdentityStore,
  type UserAccountRow,
  type UserIdentityRow,
} from "./identity.ts";
import { createSqlSessionStore } from "./session-sql.ts";
import {
  AuthStoreUnavailableError,
  createSessionStore,
  issueSession,
  revokeFamily,
  revokePrincipalSessions,
  revokeTenantSessions,
  rotateRefresh,
  SessionError,
  verifyAccess,
  type SessionCrypto,
  type SessionStore,
} from "./sessions.ts";
import { resolveAuthSchema } from "./schema.ts";
import { AUTH_TABLES } from "./tables.ts";
import { createSqlTwoFactorStore } from "./two-factor-sql.ts";
import {
  createTwoFactorStore,
  type TwoFactorPending,
  type TwoFactorStore,
} from "./two-factor-store.ts";
import { createSqlVerificationStore } from "./verification-sql.ts";
import {
  createVerificationStore,
  type VerificationRow,
  type VerificationStore,
} from "./verification.ts";

interface Stores {
  readonly sessions: SessionStore;
  readonly identities: IdentityStore;
  readonly verifications: VerificationStore;
  readonly factors: TwoFactorStore;
  readonly passkeys: PasskeyStore;
  /** The SQL connection, for the SQL-only checks. */
  readonly sql?: SqlConnection;
  close(): Promise<void>;
}

const sqlStores = (sql: SqlConnection, close: () => Promise<void>): Stores => ({
  sessions: createSqlSessionStore(sql),
  identities: createSqlIdentityStore(sql),
  verifications: createSqlVerificationStore(sql),
  factors: createSqlTwoFactorStore(sql),
  passkeys: createSqlPasskeyStore(sql),
  sql,
  close,
});

const postgres = await isolatedPostgres();

const variants: ReadonlyArray<readonly [string, () => Promise<Stores>]> = [
  [
    "memory",
    async () => ({
      sessions: createSessionStore(),
      identities: createIdentityStore(),
      verifications: createVerificationStore(),
      factors: createTwoFactorStore(),
      passkeys: createPasskeyStore(),
      close: async () => {},
    }),
  ],
  [
    "sql (PGlite)",
    async () => {
      const db = await pgliteWithEngineTables({ auth: true });
      return sqlStores(db.conn, db.close);
    },
  ],
  ...(postgres === undefined
    ? []
    : [
        [
          "sql (PostgreSQL)",
          async () => {
            const tables = await applyEngineTables(postgres.url, { auth: true });
            const conn = await connectPostgres({ url: postgres.url });
            return sqlStores(conn, async () => {
              await conn.close();
              await tables.close();
            });
          },
        ] as const,
      ]),
];

const SECRET = "auth-stores-test-secret";
const T0 = 1_000_000_000;

const id = () => crypto.randomUUID();

const newUser = (email: string): UserIdentityRow => ({
  id: id(),
  email,
  name: "N",
  emailVerified: false,
  status: "active",
  createdAt: T0,
  updatedAt: T0,
  extra: { locale: "ar" },
});

const newAccount = (userId: string, providerAccountId: string): UserAccountRow => ({
  id: id(),
  userId,
  provider: "credential",
  providerAccountId,
  passwordHash: "hash",
  createdAt: T0,
  updatedAt: T0,
});

const newChallenge = (over: Partial<VerificationRow> = {}): VerificationRow => ({
  id: id(),
  identifier: `otp:${id()}`,
  value: "right",
  expiresAt: T0 + 60_000,
  createdAt: T0,
  consumedAt: null,
  attempts: 0,
  ...over,
});

describe.each(variants)("auth stores — %s", (_name, open) => {
  let stores: Stores;
  beforeAll(async () => {
    stores = await open();
  }, 60_000);
  afterAll(async () => {
    await stores.close();
  });

  const at = (now: number, over: Partial<SessionCrypto> = {}): SessionCrypto => ({
    secret: SECRET,
    now: () => now,
    ...over,
  });
  const signIn = (user: string = id(), over: Partial<SessionCrypto> = {}, tenantId?: string) =>
    issueSession(stores.sessions, at(T0, over), {
      id: user as ReturnType<typeof id>,
      plane: "user",
      scopes: ["notes:read"],
      ...(tenantId === undefined ? {} : { tenantId }),
    });

  describe("sessions", () => {
    test("a session is found by id with every field; an unknown id is not", async () => {
      const issued = await signIn("u-fields", { audience: "oke-app" });
      expect(await stores.sessions.find(issued.session.id, T0)).toEqual(issued.session);
      expect(await stores.sessions.find(id(), T0)).toBeUndefined();
      const claims = await verifyAccess(stores.sessions, SECRET, issued.accessToken, {
        now: () => T0,
      });
      expect(claims.sub).toBe("u-fields");
    });

    test("a refresh token works once; using it again revokes the family", async () => {
      const issued = await signIn();
      const next = await rotateRefresh(stores.sessions, at(T0 + 1), issued.refreshToken);
      await expect(rotateRefresh(stores.sessions, at(T0 + 2), issued.refreshToken)).rejects.toThrow(
        "reuse detected",
      );
      await expect(
        rotateRefresh(stores.sessions, at(T0 + 3), next.refreshToken),
      ).rejects.toBeInstanceOf(SessionError);
      expect((await stores.sessions.find(issued.session.id, T0 + 3))?.revokedAt).not.toBeNull();
    });

    test("two uses of one token at once: one new pair, the family revoked", async () => {
      const issued = await signIn();
      const results = await Promise.allSettled([
        rotateRefresh(stores.sessions, at(T0 + 1), issued.refreshToken),
        rotateRefresh(stores.sessions, at(T0 + 1), issued.refreshToken),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((await stores.sessions.find(issued.session.id, T0 + 1))?.revokedAt).not.toBeNull();
    });

    test("the tenant and the scopes follow a rotation", async () => {
      const issued = await signIn("u-tenant", {}, "t-1");
      const next = await rotateRefresh(stores.sessions, at(T0 + 1), issued.refreshToken);
      const claims = await verifyAccess(stores.sessions, SECRET, next.accessToken, {
        now: () => T0 + 1,
      });
      expect(claims.tid).toBe("t-1");
      expect(claims.scopes).toEqual(["notes:read"]);
    });

    test("revoke a family, a principal, a tenant: seen by the next request", async () => {
      const one = await signIn("u-a");
      const two = await signIn("u-a");
      const other = await signIn("u-b", {}, "t-9");
      const isRevoked = async (issued: typeof one) =>
        (await stores.sessions.find(issued.session.id, T0 + 5))?.revokedAt !== null;
      // Cached before the revocation: the revoke drops it.
      expect(await isRevoked(one)).toBe(false);

      await revokeFamily(stores.sessions, one.session.familyId, T0 + 5);
      expect(await isRevoked(one)).toBe(true);
      expect(await isRevoked(two)).toBe(false);

      await revokePrincipalSessions(stores.sessions, "user", "u-a", T0 + 5);
      expect(await isRevoked(two)).toBe(true);
      expect(await isRevoked(other)).toBe(false);

      await revokeTenantSessions(stores.sessions, "t-9", "someone-else", T0 + 5);
      expect(await isRevoked(other)).toBe(false);
      await revokeTenantSessions(stores.sessions, "t-9", undefined, T0 + 5);
      expect(await isRevoked(other)).toBe(true);
    });

    test("singleSessionPerUser leaves one session", async () => {
      const [first, second] = await Promise.all([
        signIn("u-single", { singleSessionPerUser: true }),
        signIn("u-single", { singleSessionPerUser: true }),
      ]);
      const live = await Promise.all(
        [first, second].map((s) => stores.sessions.find(s.session.id, T0, { fresh: true })),
      );
      expect(live.filter((row) => row?.revokedAt === null)).toHaveLength(1);
    });

    test("activity is written once a minute, and the idle timeout never ends a session early", async () => {
      const issued = await signIn("u-idle");
      const lastActive = async () =>
        (await stores.sessions.find(issued.session.id, T0, { fresh: true }))?.lastActiveAt;
      await stores.sessions.touch(issued.session.id, T0 + 30_000);
      expect(await lastActive()).toBe(T0);
      await stores.sessions.touch(issued.session.id, T0 + 60_000);
      expect(await lastActive()).toBe(T0 + 60_000);
      // Idle for exactly the timeout, plus less than the write interval.
      const idle = 10 * 60_000;
      await rotateRefresh(
        stores.sessions,
        at(T0 + 60_000 + idle + 59_000, { idleTtlMs: idle }),
        issued.refreshToken,
      );
    });

    test("expired sessions go, with their tokens; a used token stays until then", async () => {
      const store = stores.sql ? createSqlSessionStore(stores.sql) : createSessionStore();
      const old = await issueSession(store, at(T0, { refreshTtlMs: 10 * 60_000 }), {
        id: "u-old",
        plane: "user",
        scopes: [],
      });
      await rotateRefresh(store, at(T0 + 1, { refreshTtlMs: 10 * 60_000 }), old.refreshToken);
      const tokensOf = async () =>
        (await store.list()).refresh.filter((t) => t.sessionId === old.session.id).length;
      expect(await tokensOf()).toBe(2);
      // Past the refresh lifetime and the longest access token.
      await issueSession(store, at(T0 + 60 * 60_000), { id: "u-new", plane: "user", scopes: [] });
      expect(await store.find(old.session.id, T0 + 60 * 60_000, { fresh: true })).toBeUndefined();
      expect(await tokensOf()).toBe(0);
    });
  });

  describe("identities", () => {
    test("a user and its first account are read back by key", async () => {
      const user = newUser("read@example.com");
      const account = newAccount(user.id, user.email);
      await stores.identities.createUser(user, account);
      expect(await stores.identities.findUser(user.id)).toEqual(user);
      expect(await stores.identities.findUserByEmail(user.email)).toEqual(user);
      expect(await stores.identities.findAccount("credential", user.email)).toEqual(account);
      expect(await stores.identities.findUser(id())).toBeUndefined();
    });

    test("one user per email, one account per provider id, and no half sign-up", async () => {
      const user = newUser("taken@example.com");
      await stores.identities.createUser(user, newAccount(user.id, "taken@example.com"));
      await expect(stores.identities.createUser(newUser(user.email))).rejects.toMatchObject({
        code: "email_taken",
      });
      const loser = newUser("fresh@example.com");
      await expect(
        stores.identities.createUser(loser, newAccount(loser.id, "taken@example.com")),
      ).rejects.toMatchObject({ code: "account_taken" });
      expect(await stores.identities.findUser(loser.id)).toBeUndefined();
      await expect(
        stores.identities.createAccount(newAccount(user.id, "taken@example.com")),
      ).rejects.toMatchObject({ code: "account_taken" });
    });

    test("users with no email do not clash", async () => {
      await stores.identities.createUser(newUser(""));
      await stores.identities.createUser(newUser(""));
      expect(await stores.identities.findUserByEmail("")).toBeUndefined();
    });

    test("two sign-ups of one email at once: one user, the other email_taken", async () => {
      const signUp = () =>
        createUserWithPassword(stores.identities, {
          email: "race@example.com",
          password: "CorrectHorse1!",
        });
      const results = await Promise.allSettled([signUp(), signUp()]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(lost.reason.code).toBe("email_taken");
    });

    test("two users of one provider id at once: one, the other account_taken", async () => {
      const method = { provider: "username", providerAccountId: `name-${id()}` };
      const make = () => provisionUser(stores.identities, method);
      const results = await Promise.allSettled([make(), make()]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(lost.reason.code).toBe("account_taken");
    });

    test("resolving reads, creating and linking never hand back another user", async () => {
      const method = { provider: "oauth:github", providerAccountId: `sub-${id()}` };
      expect(await resolveSignIn(stores.identities, method)).toBeUndefined();
      const owner = await provisionUser(stores.identities, method);
      expect((await resolveSignIn(stores.identities, method))?.user.id).toBe(owner.user.id);
      await expect(provisionUser(stores.identities, method)).rejects.toMatchObject({
        code: "account_taken",
      });
      const other = await provisionUser(stores.identities, {
        provider: "anonymous",
        providerAccountId: id(),
      });
      await expect(
        linkAccount(stores.identities, { ...method, userId: other.user.id }),
      ).rejects.toMatchObject({ code: "account_taken" });
      // The owner linking it again changes nothing.
      expect(
        await linkAccount(stores.identities, { ...method, userId: owner.user.id }),
      ).toMatchObject({ created: false, user: { id: owner.user.id } });
    });

    test("verify an email and drop every other sign-in method", async () => {
      const user = newUser("proof@example.com");
      await stores.identities.createUser(user, newAccount(user.id, user.email));
      const planted = { provider: "oauth:google", providerAccountId: `sub-${id()}` };
      const proven = { provider: "magic-link", providerAccountId: user.email };
      await linkAccount(stores.identities, { ...planted, userId: user.id });
      await linkAccount(stores.identities, { ...proven, userId: user.id });
      await stores.identities.verifyEmail(user.id, T0 + 1);
      await stores.identities.removeOtherAccounts(user.id, proven);
      expect((await stores.identities.findUser(user.id))?.emailVerified).toBe(true);
      expect(await stores.identities.findAccount("credential", user.email)).toBeUndefined();
      expect(await resolveSignIn(stores.identities, planted)).toBeUndefined();
      expect((await resolveSignIn(stores.identities, proven))?.user.id).toBe(user.id);
    });
  });

  describe("verifications", () => {
    test("the newest active challenge of an identifier, until it is invalidated", async () => {
      const first = newChallenge();
      const second = newChallenge({ identifier: first.identifier, createdAt: T0 + 1 });
      await stores.verifications.add(first);
      await stores.verifications.add(second);
      expect((await stores.verifications.findActive(first.identifier, T0 + 2))?.id).toBe(second.id);
      expect(
        await stores.verifications.findActive(first.identifier, second.expiresAt),
      ).toBeUndefined();
      await stores.verifications.invalidate(first.identifier, T0 + 2);
      expect(await stores.verifications.findActive(first.identifier, T0 + 2)).toBeUndefined();
    });

    test("a secret is taken once, by one of two callers", async () => {
      const row = newChallenge({ identifier: "magic:a@example.com", value: id() });
      await stores.verifications.add({ ...row, sessionId: "s1", sealedOtp: "sealed" });
      expect(
        await stores.verifications.take(
          { identifier: row.identifier, value: row.value, sessionId: "s2" },
          T0,
        ),
      ).toBeUndefined();
      const match = { identifierPrefix: "magic:", value: row.value };
      const taken = await Promise.all([
        stores.verifications.take(match, T0),
        stores.verifications.take(match, T0),
      ]);
      const got = taken.filter((t) => t !== undefined);
      expect(got).toHaveLength(1);
      expect(got[0]?.sealedOtp).toBeNull();
    });

    test("the right code is redeemed once, by one of two callers", async () => {
      const row = newChallenge();
      await stores.verifications.add(row);
      const got = await Promise.all([
        stores.verifications.redeem(row.id, "right", 5, T0),
        stores.verifications.redeem(row.id, "right", 5, T0),
      ]);
      expect(got.sort()).toEqual([false, true]);
    });

    test("wrong guesses made at once are all counted, and the last one burns the code", async () => {
      const row = newChallenge();
      await stores.verifications.add(row);
      await Promise.all(
        Array.from({ length: 3 }, () => stores.verifications.redeem(row.id, "wrong", 3, T0)),
      );
      expect(await stores.verifications.redeem(row.id, "right", 3, T0)).toBe(false);
      expect(await stores.verifications.findActive(row.identifier, T0)).toBeUndefined();
    });

    test("attempt counts guesses something else checks; consume succeeds once", async () => {
      const row = newChallenge();
      await stores.verifications.add(row);
      expect(await stores.verifications.attempt(row.id, 2, T0)).toBe(1);
      expect(await stores.verifications.attempt(row.id, 2, T0)).toBe(2);
      expect(await stores.verifications.attempt(row.id, 2, T0)).toBeUndefined();
      expect(await stores.verifications.consume(row.id, T0)).toBe(true);
      expect(await stores.verifications.consume(row.id, T0)).toBe(false);
    });

    test("a delivery is recorded on the challenge", async () => {
      const row = newChallenge({ email: "d@example.com" });
      await stores.verifications.add(row);
      await stores.verifications.recordDelivery(row.id, {
        lastDeliveredAt: T0 + 7,
        lastChannel: "sms",
        phone: "+1555",
      });
      expect(await stores.verifications.findActive(row.identifier, T0)).toMatchObject({
        lastDeliveredAt: T0 + 7,
        lastChannel: "sms",
        email: "d@example.com",
        phone: "+1555",
      });
    });
  });

  test("SQL: another instance sees a revocation within 60 s, a new sign-in at once", async () => {
    if (!stores.sql) return;
    const here = createSqlSessionStore(stores.sql);
    const there = createSqlSessionStore(stores.sql);
    const issued = await issueSession(here, at(T0), { id: "u-two", plane: "user", scopes: [] });
    expect((await there.find(issued.session.id, T0))?.revokedAt).toBeNull();
    await revokeFamily(here, issued.session.familyId, T0 + 1);
    expect((await there.find(issued.session.id, T0 + 59_999))?.revokedAt).toBeNull();
    expect((await there.find(issued.session.id, T0 + 60_000))?.revokedAt).toBe(T0 + 1);
  });

  test("SQL: a session asked for again costs no query", async () => {
    if (!stores.sql) return;
    let queries = 0;
    const counted = createSqlSessionStore({
      ...stores.sql,
      query: (statement, params) => {
        queries++;
        return stores.sql!.query(statement, params);
      },
    });
    const issued = await issueSession(stores.sessions, at(T0), {
      id: "u-warm",
      plane: "user",
      scopes: [],
    });
    for (let i = 0; i < 3; i++)
      await verifyAccess(counted, SECRET, issued.accessToken, { now: () => T0 });
    expect(queries).toBe(1);
  });

  test("SQL: a used-up or expired code keeps no sealed copy in the row", async () => {
    if (!stores.sql) return;
    const sealed = async (rowId: string) =>
      (
        await stores.sql!.query(
          `SELECT sealed_otp FROM ${engineRef(AUTH_TABLES.verifications)} WHERE id = ?`,
          [rowId],
        )
      )[0]?.["sealed_otp"];
    const used = newChallenge({ sealedOtp: "sealed" });
    const expired = newChallenge({ sealedOtp: "sealed" });
    await stores.verifications.add(used);
    await stores.verifications.add(expired);
    await stores.verifications.redeem(used.id, "right", 5, T0);
    await stores.verifications.findActive(expired.identifier, expired.expiresAt);
    expect(await sealed(used.id)).toBeNull();
    expect(await sealed(expired.id)).toBeNull();
  });
  describe("second factors", () => {
    const totp = (secret = "sealed-a"): TwoFactorPending => ({
      method: "totp",
      secret,
      recoveryHashes: ["h1", "h2"],
    });

    test("an offer is active once it is confirmed; a newer one replaces it", async () => {
      const userId = id();
      await stores.factors.offer(userId, totp(), T0);
      expect(await stores.factors.find(userId)).toMatchObject({ enabled: false, pending: totp() });
      expect(await stores.factors.useStep(userId, 1)).toBe(false);
      expect(await stores.factors.useRecovery(userId, "h1")).toBe(false);

      await stores.factors.offer(userId, totp("sealed-b"), T0 + 1);
      expect(await stores.factors.confirm(userId, totp(), 10, T0 + 2)).toBe(false);
      expect(await stores.factors.confirm(userId, totp("sealed-b"), 10, T0 + 2)).toBe(true);
      const row = await stores.factors.find(userId);
      expect(row).toEqual({
        userId,
        method: "totp",
        secret: "sealed-b",
        enabled: true,
        recoveryHashes: ["h1", "h2"],
        lastStep: 10,
      });

      // A later offer leaves the active factor as it is.
      await stores.factors.offer(
        userId,
        { method: "email_otp", secret: "", recoveryHashes: [], email: "a@b.co" },
        T0 + 3,
      );
      expect(await stores.factors.find(userId)).toMatchObject({
        method: "totp",
        secret: "sealed-b",
        enabled: true,
        pending: { method: "email_otp", email: "a@b.co" },
      });
    });

    test("a time step only goes up and a recovery code works once, also at once", async () => {
      const userId = id();
      await stores.factors.offer(userId, totp(), T0);
      await stores.factors.confirm(userId, totp(), 10, T0);
      expect(await stores.factors.useStep(userId, 10)).toBe(false);
      const steps = await Promise.all([1, 2].map(() => stores.factors.useStep(userId, 11)));
      expect(steps.sort()).toEqual([false, true]);
      expect(await stores.factors.useStep(userId, 9)).toBe(false);

      const codes = await Promise.all([1, 2].map(() => stores.factors.useRecovery(userId, "h1")));
      expect(codes.sort()).toEqual([false, true]);
      expect((await stores.factors.find(userId))?.recoveryHashes).toEqual(["h2"]);
      await stores.factors.remove(userId);
      expect(await stores.factors.find(userId)).toBeUndefined();
    });
  });

  describe("passkeys", () => {
    const credential = (userId: string, counter = 0) => ({
      credentialId: id(),
      userId,
      publicKey: "spki",
      counter,
      createdAt: T0,
    });

    test("a credential id is registered once", async () => {
      const first = credential(id());
      expect(await stores.passkeys.add(first)).toBe(true);
      expect(await stores.passkeys.add({ ...first, userId: id() })).toBe(false);
      expect(await stores.passkeys.find(first.credentialId)).toEqual(first);
      await stores.passkeys.remove(first.credentialId);
      expect(await stores.passkeys.find(first.credentialId)).toBeUndefined();
    });

    test("the counter only goes up, also at once; one that stays 0 is accepted", async () => {
      const synced = credential(id());
      await stores.passkeys.add(synced);
      expect(await stores.passkeys.advance(synced.credentialId, 0)).toBe(true);
      const both = await Promise.all(
        [1, 2].map(() => stores.passkeys.advance(synced.credentialId, 5)),
      );
      expect(both.sort()).toEqual([false, true]);
      expect(await stores.passkeys.advance(synced.credentialId, 4)).toBe(false);
      expect(await stores.passkeys.advance(synced.credentialId, 0)).toBe(false);
      expect((await stores.passkeys.find(synced.credentialId))?.counter).toBe(5);
    });

    test("every passkey of a user is removed", async () => {
      const userId = id();
      const mine = [credential(userId), credential(userId)];
      const other = credential(id());
      for (const row of [...mine, other]) await stores.passkeys.add(row);
      await stores.passkeys.removeUser(userId);
      for (const row of mine) expect(await stores.passkeys.find(row.credentialId)).toBeUndefined();
      expect(await stores.passkeys.find(other.credentialId)).toBeDefined();
    });
  });

  describe("a fixed verification row", () => {
    test("renew keeps an active row and replaces a used or expired one", async () => {
      const row = newChallenge();
      await stores.verifications.renew(row);
      expect(await stores.verifications.attempt(row.id, 5, T0)).toBe(1);
      await stores.verifications.renew({ ...row, value: "next" });
      expect(await stores.verifications.find(row.id, T0)).toMatchObject({
        value: "right",
        attempts: 1,
      });
      await stores.verifications.consume(row.id, T0);
      expect(await stores.verifications.find(row.id, T0)).toBeUndefined();
      await stores.verifications.renew({ ...row, value: "next" });
      expect(await stores.verifications.find(row.id, T0)).toMatchObject({
        value: "next",
        attempts: 0,
      });
      expect(await stores.verifications.find(row.id, row.expiresAt)).toBeUndefined();
    });
  });
});

test("a database that cannot answer is an outage, not a sign-out", async () => {
  const broken = {
    query: async () => {
      throw new Error("connection refused");
    },
  } as unknown as SqlConnection;
  const sessions = createSqlSessionStore(broken);
  await expect(sessions.find("sid", T0)).rejects.toBeInstanceOf(AuthStoreUnavailableError);
  const issued = await issueSession(
    createSessionStore(),
    { secret: SECRET },
    {
      id: "u",
      plane: "user",
      scopes: [],
    },
  );
  await expect(verifyAccess(sessions, SECRET, issued.accessToken)).rejects.toBeInstanceOf(
    AuthStoreUnavailableError,
  );
});

test("over HTTP, a session store that is down answers 503 on a request and on refresh", async () => {
  const down = async (): Promise<never> => {
    throw new AuthStoreUnavailableError(new Error("connection refused"));
  };
  const memory = createSessionStore();
  let broken = false;
  const sessions: SessionStore = {
    ...memory,
    find: (...args) => (broken ? down() : memory.find(...args)),
    findRefresh: (...args) => (broken ? down() : memory.findRefresh(...args)),
  };
  const app = oke({
    name: `auth-down-${crypto.randomUUID()}`,
    env: "test",
    registry: "ignore",
    gate: { auth: { secret: SECRET, sessions, emailAndPassword: { enabled: true } } },
  });
  await app.boot({ env: "test" });
  const post = (path: string, body: unknown) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const signUp = await post("/auth/sign-up/email", {
    email: "down@example.com",
    password: "CorrectHorse1!",
  });
  const { data } = (await signUp.json()) as {
    data: { accessToken: string; refreshToken: string };
  };
  broken = true;
  const me = await app.fetch(
    new Request("http://localhost/auth/me", {
      headers: { authorization: `Bearer ${data.accessToken}` },
    }),
  );
  expect(me.status).toBe(503);
  expect((await post("/auth/refresh", { refreshToken: data.refreshToken })).status).toBe(503);
  expect((await post("/auth/revoke", { refreshToken: data.refreshToken })).status).toBe(503);
  await app.stop();
});

test("a renamed table or column is refused when the engine would write to it", () => {
  expect(() => assertAuthSchemaHonoured(resolveAuthSchema({}))).not.toThrow();
  expect(() =>
    assertAuthSchemaHonoured(resolveAuthSchema({ session: { modelName: "my_sessions" } })),
  ).toThrow("gate.auth.session.modelName");
  expect(() =>
    assertAuthSchemaHonoured(resolveAuthSchema({ user: { fields: { email: "mail" } } })),
  ).toThrow("gate.auth.user.fields.email");
  // Extra columns of your own are not ones the engine writes.
  expect(() =>
    assertAuthSchemaHonoured(
      resolveAuthSchema({ user: { additionalFields: { locale: { type: "string" } } } }),
    ),
  ).not.toThrow();
});
