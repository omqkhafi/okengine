/**
 * Materialize Gate auth HTTP surfaces as real {@link Binding}s.
 *
 * Must be pushed into `adopted` + the smart router **before**
 * `assertHttpGatePosture` — never registry `flows[]` alone.
 */

import { loadZod, once } from "../shared/zod.ts";
import { gate, type PolicyGateDecl } from "../elements/gate.ts";
import type { GateDecl } from "../elements/gate/declare.ts";
import { applyBoundaryContract, stampBoundaryContract } from "../kernel/boundary-contract.ts";
import { fail } from "../kernel/errors.ts";
import { flow, type AnyFlowDef } from "../kernel/flow.ts";
import type { Binding } from "../kernel/on.ts";
import { http, normalizeTrigger, type HttpTrigger, type Trigger } from "../kernel/triggers.ts";
import type { ResolvedGateAuth } from "./config.ts";
import { BreachCheckError } from "./breach-check.ts";
import {
  authenticateUser,
  createIdentityStore,
  createUserWithPassword,
  getUserById,
  IdentityError,
  type IdentityStore,
} from "./identity.ts";
import type { LiveScopes } from "./live-scopes.ts";
import { getActiveGateAuthContext } from "./method-context.ts";
import { PasswordPolicyError } from "./password-policy.ts";
import {
  AuthStoreUnavailableError,
  createSessionStore,
  hashSessionToken,
  issueSessionWithScopes,
  revokeFamily,
  rotateRefresh,
  SessionError,
  type SessionCrypto,
  type SessionStore,
} from "./sessions.ts";
import { type LoginAttemptBag, createLoginAttemptBag } from "./rate.ts";

/** Built-in policy: verified user session (for `/auth/me` and step-up surfaces). */
export const AUTH_SESSION_GATE: PolicyGateDecl = gate.policy(
  "auth.session",
  ({ auth }) => !!auth.userId && auth.verified === true,
);

/** Built-in policy: session within `freshAge` (step-up). Requires `meta.sessionCreatedAt`. */
export function createFreshSessionGate(freshAgeMs: number): GateDecl {
  return gate.policy("auth.fresh", (ctx) => {
    if (!ctx.auth.userId || ctx.auth.verified !== true) return false;
    const createdAt = ctx.meta?.sessionCreatedAt;
    if (typeof createdAt !== "number") return false;
    return Date.now() - createdAt <= freshAgeMs;
  });
}

/** Auth rate presets (stricter on credential paths). */
export const AUTH_RATE_PRESETS = {
  signIn: { max: 5, per: "1m", keyBy: "ip" },
  signUp: { max: 10, per: "1m", keyBy: "ip" },
  refresh: { max: 30, per: "1m", keyBy: "ip" },
  otp: { max: 5, per: "1m", keyBy: "ip" },
} as const;

/** Runtime context shared by auth Flows. */
export interface AuthRuntimeContext {
  readonly config: ResolvedGateAuth;
  readonly sessions: SessionStore;
  readonly identities: IdentityStore;
  readonly loginAttempts: LoginAttemptBag;
  readonly authGates: readonly GateDecl[];
  now(): number;
  sessionCrypto(): SessionCrypto;
  /** Live scope source: sign-in mints from it, refresh narrows by it. */
  readonly liveScopes?: LiveScopes;
}

/** Result of {@link createAuthHttpBindings}. */
export interface AuthHttpMaterialization {
  readonly bindings: readonly Binding[];
  readonly flows: {
    readonly refresh: AnyFlowDef;
    readonly revoke: AnyFlowDef;
    readonly me: AnyFlowDef;
    readonly signInEmail?: AnyFlowDef;
    readonly signUpEmail?: AnyFlowDef;
  };
  readonly ctx: AuthRuntimeContext;
  /** Rate + policy gates to merge into boot `gates`. */
  readonly authGates: readonly GateDecl[];
}

const authSchemas = once(() => {
  const { z } = loadZod("Gate auth HTTP bindings");
  const SessionTokensOut = z.object({
    accessToken: z.string(),
    refreshToken: z.string(),
    accessExpiresAt: z.number(),
    userId: z.string().optional(),
  });

  const SignInOut = z.union([
    SessionTokensOut,
    z.object({
      twoFactorRequired: z.literal(true),
      challengeId: z.string(),
      method: z.enum(["totp", "email_otp"]),
      userId: z.string(),
      devOtp: z.string().optional(),
    }),
  ]);

  const RefreshIn = z.object({
    refreshToken: z.string().min(1),
  });

  const RevokeIn = z.object({
    refreshToken: z.string().min(1).optional(),
  });

  const EmailPasswordIn = z.object({
    email: z.string().min(3),
    password: z.string().min(1),
    name: z.string().optional(),
  });

  const AuthFailed = z.object({
    reason: z.string().optional(),
    /** Password-policy failure details (`reason: "password_policy"`). */
    reasons: z.array(z.string()).optional(),
  });

  const AuthRateLimited = z.object({
    reason: z.string(),
  });

  const MeOut = z.object({
    userId: z.string(),
    email: z.string(),
    name: z.string(),
    emailVerified: z.boolean(),
    /** Live principal scopes — for UI chrome only; Gate on Flows is real authz. */
    scopes: z.array(z.string()),
    /** Active tenant id when multi-tenancy is on; otherwise null. */
    tenantId: z.string().nullable(),
    /** Authenticating API key id when Bearer was a key secret; otherwise null. */
    apiKeyId: z.string().nullable(),
    /** Whether the session completed verification (email / MFA). */
    sessionFresh: z.boolean().optional(),
  });

  const RevokeOut = z.object({ ok: z.literal(true) });

  return {
    SessionTokensOut,
    SignInOut,
    RefreshIn,
    RevokeIn,
    RevokeOut,
    EmailPasswordIn,
    AuthFailed,
    AuthRateLimited,
    MeOut,
  };
});

/**
 * Build rate gate decls for auth paths (when rate limiting enabled).
 *
 * @param enabled - Whether presets are active
 */
export function createAuthRateGates(enabled: boolean): GateDecl[] {
  if (!enabled) return [];
  return [
    gate.rate({
      max: AUTH_RATE_PRESETS.signIn.max,
      per: AUTH_RATE_PRESETS.signIn.per,
      keyBy: AUTH_RATE_PRESETS.signIn.keyBy,
      description: "Auth sign-in rate limit",
    }),
    gate.rate({
      max: AUTH_RATE_PRESETS.signUp.max,
      per: AUTH_RATE_PRESETS.signUp.per,
      keyBy: AUTH_RATE_PRESETS.signUp.keyBy,
      description: "Auth sign-up rate limit",
    }),
    gate.rate({
      max: AUTH_RATE_PRESETS.refresh.max,
      per: AUTH_RATE_PRESETS.refresh.per,
      keyBy: AUTH_RATE_PRESETS.refresh.keyBy,
      description: "Auth refresh rate limit",
    }),
  ];
}

/**
 * Policy gates contributed by Gate auth (session + optional fresh).
 *
 * @param config - Resolved auth
 */
export function createAuthPolicyGates(config: ResolvedGateAuth): GateDecl[] {
  return [AUTH_SESSION_GATE, createFreshSessionGate(config.session.freshAgeMs)];
}

/**
 * Materialize auth HTTP Bindings for the same `adopted` / router / posture path.
 *
 * @param config - Resolved gate.auth
 * @param options - Rate-limit enable + optional shared stores
 */
export function createAuthHttpBindings(
  config: ResolvedGateAuth,
  options: {
    readonly rateLimitEnabled?: boolean;
    readonly sessions?: SessionStore;
    readonly identities?: IdentityStore;
    readonly liveScopes?: LiveScopes;
  } = {},
): AuthHttpMaterialization {
  const {
    SessionTokensOut,
    SignInOut,
    RefreshIn,
    RevokeIn,
    RevokeOut,
    EmailPasswordIn,
    AuthFailed,
    AuthRateLimited,
    MeOut,
  } = authSchemas();
  const sessions = options.sessions ?? config.sessions ?? createSessionStore();
  const identities = options.identities ?? config.identities ?? createIdentityStore();
  const loginAttempts = createLoginAttemptBag();
  const rateGates = createAuthRateGates(options.rateLimitEnabled !== false);
  const policyGates = createAuthPolicyGates(config);
  const authGates = [...policyGates, ...rateGates];
  const signInRate = rateGates[0];
  const signUpRate = rateGates[1];
  const refreshRate = rateGates[2];

  const ctx: AuthRuntimeContext = {
    config,
    sessions,
    identities,
    loginAttempts,
    authGates,
    now: () => (config.now ?? (() => Date.now()))(),
    sessionCrypto: () => ({
      secret: config.secret,
      now: () => ctx.now(),
      accessTtlMs: config.session.accessTtlMs,
      refreshTtlMs: config.session.refreshTtlMs,
      idleTtlMs: config.session.idleTtlMs,
      absoluteTtlMs: config.session.absoluteTtlMs,
      singleSessionPerUser: config.session.singleSessionPerUser,
      audience: config.audience,
    }),
    ...(options.liveScopes !== undefined ? { liveScopes: options.liveScopes } : {}),
  };

  const base = config.basePath;

  const refreshContract = {
    in: RefreshIn,
    out: SessionTokensOut,
    errors: { AuthFailed, AuthRateLimited },
  };

  const refresh = flow("auth.refresh", {
    plane: "user",
    do: async (input) => {
      try {
        const live = ctx.liveScopes;
        const issued = await rotateRefresh(sessions, ctx.sessionCrypto(), input.refreshToken, {
          ...(live !== undefined ? { liveScopes: (id, tid) => live.read(id, tid) } : {}),
        });
        return {
          accessToken: issued.accessToken,
          refreshToken: issued.refreshToken,
          accessExpiresAt: issued.accessExpiresAt,
          userId: issued.session.principalId,
        };
      } catch (err) {
        if (err instanceof SessionError) {
          // Enumeration-safe: same error shape for unknown / reused / expired.
          return fail("AuthFailed", { reason: "invalid_refresh" });
        }
        if (err instanceof AuthStoreUnavailableError) return fail("ServiceUnavailable", {});
        throw err;
      }
    },
  });

  const revokeContract = {
    in: RevokeIn,
    out: RevokeOut,
    errors: { AuthFailed },
  };

  const revoke = flow("auth.revoke", {
    plane: "user",
    do: async (input) => {
      if (input.refreshToken) {
        // Revoking an unknown token is a no-op; a store that cannot answer is
        // not a sign-out.
        try {
          const found = await sessions.findRefresh(await hashSessionToken(input.refreshToken));
          if (found) await revokeFamily(sessions, found.token.familyId, ctx.now());
        } catch (err) {
          if (err instanceof AuthStoreUnavailableError) return fail("ServiceUnavailable", {});
          throw err;
        }
      }
      return { ok: true as const };
    },
  });

  const meContract = {
    out: MeOut,
    errors: { AuthFailed },
  };

  const me = flow("auth.me", {
    plane: "user",
    do: async (_input, fx) => {
      const userId = fx.auth.userId;
      if (!userId) return fail("AuthFailed", { reason: "unauthenticated" });
      const user = await getUserById(identities, userId);
      if (!user) return fail("AuthFailed", { reason: "unauthenticated" });
      return {
        userId: user.id,
        email: user.email,
        name: user.name,
        emailVerified: user.emailVerified,
        scopes: [...fx.auth.scopes],
        tenantId: fx.tenant.id,
        apiKeyId: fx.auth.apiKeyId ?? null,
        ...(fx.auth.verified !== undefined ? { sessionFresh: fx.auth.verified } : {}),
      };
    },
  });

  const flows: {
    refresh: AnyFlowDef;
    revoke: AnyFlowDef;
    me: AnyFlowDef;
    signInEmail?: AnyFlowDef;
    signUpEmail?: AnyFlowDef;
  } = { refresh, revoke, me };
  const bindings: Binding[] = [
    bindAuthHttp(
      http
        .post(`${base}/refresh`, refreshContract)
        .public()
        .gate(...(refreshRate ? [refreshRate] : [])),
      refresh,
    ),
    bindAuthHttp(http.post(`${base}/revoke`, revokeContract).public(), revoke),
    bindAuthHttp(http.get(`${base}/me`, meContract).gate(AUTH_SESSION_GATE), me),
  ];

  if (config.emailAndPassword.enabled) {
    const signInEmailContract = {
      in: EmailPasswordIn,
      out: SignInOut,
      errors: { AuthFailed, AuthRateLimited },
    };

    const signInEmail = flow("auth.signInEmail", {
      plane: "user",
      do: async (input) => {
        // Rate limit is Gate KV (`signInRate` on the binding) — shared across
        // instances when `drivers.store.kv` is redis. No process-local email bag.
        const user = await authenticateUser(identities, input.email, input.password);
        // Enumeration hygiene: identical failure for unknown email / bad password.
        if (!user) return fail("AuthFailed", { reason: "invalid_credentials" });
        if (config.emailAndPassword.requireEmailVerification && !user.emailVerified) {
          return fail("AuthFailed", { reason: "invalid_credentials" });
        }
        const bridge = getActiveGateAuthContext()?.twoFactor;
        if (bridge?.isEnabled(user.id)) {
          const challenge = await bridge.beginLoginChallenge(user.id);
          if (challenge) return challenge;
        }
        const issued = await issueSessionWithScopes(sessions, ctx.sessionCrypto(), {
          id: user.id,
          plane: "user",
          scopes: (await ctx.liveScopes?.read(user.id, null)) ?? [],
        });
        return {
          accessToken: issued.accessToken,
          refreshToken: issued.refreshToken,
          accessExpiresAt: issued.accessExpiresAt,
          userId: user.id,
        };
      },
    });

    const signUpEmailContract = {
      in: EmailPasswordIn,
      out: SessionTokensOut,
      errors: { AuthFailed, AuthRateLimited },
    };

    const signUpEmail = flow("auth.signUpEmail", {
      plane: "user",
      do: async (input) => {
        try {
          const user = await createUserWithPassword(identities, {
            email: input.email,
            password: input.password,
            name: input.name,
            passwordPolicy: config.passwordPolicy,
            passwordHash: config.password,
            breachCheck: config.breachCheck,
            now: () => ctx.now(),
          });
          if (config.hooks?.user?.create?.after) {
            await config.hooks.user.create.after({
              id: user.id,
              email: user.email,
              name: user.name,
            });
          }
          const issued = await issueSessionWithScopes(sessions, ctx.sessionCrypto(), {
            id: user.id,
            plane: "user",
            scopes: (await ctx.liveScopes?.read(user.id, null)) ?? [],
          });
          return {
            accessToken: issued.accessToken,
            refreshToken: issued.refreshToken,
            accessExpiresAt: issued.accessExpiresAt,
            userId: user.id,
          };
        } catch (err) {
          if (err instanceof PasswordPolicyError) {
            return fail("AuthFailed", {
              reason: "password_policy",
              reasons: [...err.reasons],
            });
          }
          if (err instanceof BreachCheckError) {
            return fail("AuthFailed", { reason: "password_breached" });
          }
          if (err instanceof IdentityError) {
            // Enumeration-safe on email_taken — same shape as generic failure.
            if (err.code === "email_taken") {
              return fail("AuthFailed", { reason: "invalid_credentials" });
            }
            return fail("AuthFailed", { reason: err.code });
          }
          throw err;
        }
      },
    });

    flows.signInEmail = signInEmail;
    flows.signUpEmail = signUpEmail;
    bindings.push(
      bindAuthHttp(
        http
          .post(`${base}/sign-in/email`, signInEmailContract)
          .public()
          .gate(...(signInRate ? [signInRate] : [])),
        signInEmail,
      ),
      bindAuthHttp(
        http
          .post(`${base}/sign-up/email`, signUpEmailContract)
          .public()
          .gate(...(signUpRate ? [signUpRate] : [])),
        signUpEmail,
      ),
    );
  }

  return { bindings, flows, ctx, authGates };
}

/**
 * Whether a session is still within the fresh-age window.
 *
 * @param createdAt - Session creation epoch-ms
 * @param freshAgeMs - Fresh window
 * @param now - Clock
 */
export function isSessionFresh(
  createdAt: number,
  freshAgeMs: number,
  now: number = Date.now(),
): boolean {
  return now - createdAt <= freshAgeMs;
}

/**
 * Bind without touching the global `on` registry.
 *
 * @param trigger - HTTP trigger (must already carry posture)
 * @param flowDef - Flow
 */
export function bindAuthHttp(trigger: HttpTrigger, flowDef: AnyFlowDef): Binding {
  const withPosture = trigger.gates.length > 0 ? trigger : trigger.public();
  const normalized = normalizeTrigger(withPosture);
  const list = flowDef.triggers as Trigger[];
  list.push(normalized);
  (flowDef as { $trigger: Trigger }).$trigger = normalized;
  if (normalized.kind === "http" && normalized.contract !== undefined) {
    applyBoundaryContract(flowDef, stampBoundaryContract(normalized.contract));
  }
  return { trigger: normalized, flow: flowDef };
}
