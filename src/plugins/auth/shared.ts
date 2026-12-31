/**
 * Shared helpers for Gate auth method plugins.
 */

import { AUTH_RATE_PRESETS, AUTH_SESSION_GATE, bindAuthHttp } from "../../auth/bindings.ts";
import { createIdentityStore, type IdentityStore } from "../../auth/identity.ts";
import { getActiveGateAuthContext, type ActiveGateAuthContext } from "../../auth/method-context.ts";
import { createSessionStore, type SessionCrypto, type SessionStore } from "../../auth/sessions.ts";
import { gate } from "../../elements/gate.ts";
import type { GateDecl } from "../../elements/gate/declare.ts";
import type { BoundaryContract } from "../../kernel/boundary-contract.ts";
import { fail } from "../../kernel/errors.ts";
import { flow, type AnyFlowDef } from "../../kernel/flow.ts";
import type { Binding } from "../../kernel/on.ts";
import { http } from "../../kernel/triggers.ts";
import { createEnv } from "../../runtime/primitives.ts";
import { lazyZ, loadZod, once } from "../../shared/zod.ts";

/** `z` that loads Zod on first use, so importing a plugin needs no Zod install. */
const z = lazyZ("Gate auth method plugins");

/**
 * Contract schemas shared by the auth method plugins. Built on first call,
 * which is when a plugin factory runs, not when the module is imported.
 */
export const authSchemas = once(() => {
  const { z } = loadZod("Gate auth method plugins");
  const AuthFailed = z.object({
    reason: z.string().optional(),
    /** Policy failure details (`username_policy` / `password_policy`). */
    reasons: z.array(z.string()).optional(),
  });
  const AuthRateLimited = z.object({ reason: z.string() });
  const Forbidden = z.object({
    reason: z.string().optional(),
  });

  const SessionTokensOut = z.object({
    accessToken: z.string(),
    refreshToken: z.string(),
    accessExpiresAt: z.number(),
    userId: z.string().optional(),
  });

  /** Sign-in may return tokens or a locked 2FA challenge. */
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

  return { AuthFailed, AuthRateLimited, Forbidden, SessionTokensOut, SignInOut };
});

/** Common options for auth method plugins (session issue). */
export interface AuthMethodOptions {
  /** HMAC secret; falls back to `OKE_AUTH_SECRET`, then a dev default. */
  readonly secret?: string;
  /** Shared session store (prefer the same store as `gate.auth`). */
  readonly sessions?: SessionStore;
  /** Shared identity/credential store (defaults to `gate.auth.identities`). */
  readonly identities?: IdentityStore;
  /** Injectable clock. */
  readonly now?: () => number;
}

/**
 * Resolve HMAC secret for method plugins.
 *
 * @param opts - Optional explicit secret
 */
export function resolveMethodSecret(opts: { readonly secret?: string } = {}): string {
  if (opts.secret && opts.secret.length > 0) return opts.secret;
  const active = getActiveGateAuthContext();
  if (active?.secret) return active.secret;
  const fromEnv = createEnv().get("OKE_AUTH_SECRET");
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  return "oke-dev-auth-secret-change-me";
}

/**
 * Session store + crypto closed over by a method plugin factory.
 * Prefers explicit opts, then the active `gate.auth` context from `oke()`.
 *
 * @param opts - Common method options
 */
export function createMethodRuntime(opts: AuthMethodOptions = {}): {
  readonly sessions: SessionStore;
  readonly crypto: SessionCrypto;
  /** The app's auth context when the plugin was made. */
  readonly context: ActiveGateAuthContext | undefined;
  now(): number;
} {
  const active = getActiveGateAuthContext();
  const sessions = opts.sessions ?? active?.sessions ?? createSessionStore();
  const now = opts.now ?? active?.now ?? (() => Date.now());
  return {
    sessions,
    now,
    context: active,
    crypto: {
      ...active?.session,
      secret: resolveMethodSecret(opts),
      now,
    },
  };
}

/**
 * Resolve the shared identity/credential store for a method plugin.
 * Prefers explicit opts, then the active `gate.auth.identities`, else a new
 * isolated store (advanced / test-injection).
 *
 * @param opts - Method options carrying an optional `identities`
 */
export function resolveSharedIdentities(opts: AuthMethodOptions = {}): IdentityStore {
  const active = getActiveGateAuthContext();
  return opts.identities ?? active?.identities ?? createIdentityStore();
}

/**
 * Public + rate gate chain for credential-ish auth paths.
 *
 * @param kind - Preset key
 */
export function authPublicGates(kind: keyof typeof AUTH_RATE_PRESETS = "otp"): GateDecl[] {
  const preset = AUTH_RATE_PRESETS[kind];
  return [
    gate.public,
    gate.rate({
      max: preset.max,
      per: preset.per,
      keyBy: preset.keyBy,
      description: `Auth ${kind} rate limit`,
    }),
  ];
}

/**
 * Bind a public auth Flow under `/auth/...`.
 *
 * @param path - Path under `/auth` (e.g. `/sign-in/username`)
 * @param flowDef - Flow
 * @param kind - Rate preset
 */
export function bindPublicAuth(
  path: string,
  flowDef: AnyFlowDef,
  kind: keyof typeof AUTH_RATE_PRESETS = "otp",
  contract?: BoundaryContract,
): Binding {
  const gates = authPublicGates(kind);
  let trigger =
    contract !== undefined ? http.post(`/auth${path}`, contract) : http.post(`/auth${path}`);
  for (const g of gates) trigger = trigger.gate(g);
  return bindAuthHttp(trigger, flowDef);
}

/**
 * Bind a session-gated auth Flow under `/auth/...`.
 *
 * @param path - Path under `/auth`
 * @param flowDef - Flow
 */
export function bindSessionAuth(
  path: string,
  flowDef: AnyFlowDef,
  contract?: BoundaryContract,
): Binding {
  const trigger =
    contract !== undefined ? http.post(`/auth${path}`, contract) : http.post(`/auth${path}`);
  return bindAuthHttp(trigger.gate(AUTH_SESSION_GATE), flowDef);
}

export { AUTH_SESSION_GATE, fail, flow, http, z };
