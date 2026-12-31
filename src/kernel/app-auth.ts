/**
 * Sync auth wiring for `oke({ gate: { auth } })`.
 *
 * Loaded only when auth is configured so HTTP-only cold graphs never import
 * bindings / sessions / identity (`requirePackageModule` in `app.ts`).
 */

import type { ResolvedGateAuth } from "../auth/config.ts";
import { auth as authPlugin } from "../auth/plugin.ts";
import { createAuthHttpBindings, type AuthHttpMaterialization } from "../auth/bindings.ts";
import { tokenFromCookieHeader } from "../auth/cookies.ts";
import { createLiveScopes, onAuthChange } from "../auth/live-scopes.ts";
import { revokeTenantSessions } from "../auth/sessions.ts";
import { setActiveGateAuthContext, type ActiveGateAuthContext } from "../auth/method-context.ts";
import type { ResolvedGateConfig } from "../elements/gate/config.ts";
import {
  createAppAuthBinding,
  verifyBearerOrApiKey,
  verifyBearerToken,
  watchPrincipal,
  type AppAuthBinding,
} from "./auth-resolve.ts";
import { OkeError, OKE_ERRORS } from "./errors.ts";
import type { PluginDef } from "./plugin.ts";

/** Result of wiring Gate auth at construction. */
export interface WiredGateAuth {
  readonly materialization: AuthHttpMaterialization | undefined;
  readonly authPlugin: PluginDef | undefined;
  readonly authBinding: AppAuthBinding;
  readonly verifyBearerToken: typeof verifyBearerToken;
  readonly verifyBearerOrApiKey: typeof verifyBearerOrApiKey;
  readonly tokenFromCookieHeader: typeof tokenFromCookieHeader;
  readonly watchPrincipal: typeof watchPrincipal;
  /**
   * Accept the tokens of a plugged `mcpOauth`. An explicit
   * `gate.auth.oauthResource` wins.
   *
   * @param plugin - Plugin being attached
   * @throws OKE1404 when a second `mcpOauth` names another issuer or resource
   */
  bindPluginOAuth(plugin: PluginDef): void;
  /** Rebuild binding when boot supplies a clock. */
  rebind(now: () => number): AppAuthBinding;
}

/** Options for {@link wireGateAuth}. */
export interface WireGateAuthOptions {
  readonly gateConfig: ResolvedGateConfig & { readonly auth: ResolvedGateAuth };
  /** Clock fallback when `gate.auth.now` is omitted (`oke({ fx: { now } })`). */
  readonly now?: () => number;
}

/**
 * Materialize auth HTTP bindings, absorb the builtin auth plugin, and publish
 * the active Gate auth context for `.plug(username())` etc.
 *
 * @param options - Resolved Gate bag + optional clock
 */
export function wireGateAuth(options: WireGateAuthOptions): WiredGateAuth {
  const { gateConfig } = options;
  const auth = gateConfig.auth;
  // One resolver for sign-in, refresh, and every request, with one 60 s cache.
  const liveScopes =
    auth.scopes !== undefined
      ? createLiveScopes(auth.scopes, {
          now: () => (auth.now ?? options.now ?? (() => Date.now()))(),
        })
      : undefined;
  // Held by this app's built-in flows and by the method plugins plugged on it.
  const context: ActiveGateAuthContext = {
    secret: auth.secret,
    sessions: auth.sessions,
    identities: auth.identities,
    now: auth.now ?? options.now ?? (() => Date.now()),
    session: { ...auth.session, audience: auth.audience },
    ...(liveScopes !== undefined ? { liveScopes } : {}),
    passwordPolicy: auth.passwordPolicy,
    password: auth.password,
    breachCheck: auth.breachCheck,
    verifications: auth.verifications,
    factors: auth.twoFactors,
    passkeys: auth.passkeys,
    apiKeys: auth.apiKeyStore,
    reclaim: [],
  };
  setActiveGateAuthContext(context);
  let materialization: AuthHttpMaterialization | undefined;
  if (auth.http) {
    materialization = createAuthHttpBindings(auth, {
      rateLimitEnabled: gateConfig.rateLimitEnabled,
      sessions: auth.sessions,
      context,
      ...(liveScopes !== undefined ? { liveScopes } : {}),
    });
  }

  const pluginDef = authPlugin({
    secret: auth.secret,
    accessTtlMs: auth.session.accessTtlMs,
    refreshTtlMs: auth.session.refreshTtlMs,
    session: {
      accessTtlMs: auth.session.accessTtlMs,
      refreshTtlMs: auth.session.refreshTtlMs,
      idleTtlMs: auth.session.idleTtlMs,
      absoluteTtlMs: auth.session.absoluteTtlMs,
      singleSessionPerUser: auth.session.singleSessionPerUser,
    },
    password: auth.password,
    passwordPolicy: auth.passwordPolicy,
    breachCheck: auth.breachCheck,
  });

  let authBinding = createAppAuthBinding({
    secret: auth.secret,
    sessions: materialization?.ctx.sessions ?? auth.sessions,
    now: auth.now ?? options.now,
    ...(liveScopes !== undefined ? { liveScopes } : {}),
    ...(auth.oauthResource !== undefined ? { oauth: auth.oauthResource } : {}),
  });

  // A member removed from a tenant, or a tenant deleted, ends that tenant's sessions.
  onAuthChange((change) => {
    if (change.kind === "membership" && change.removed === true) {
      void revokeTenantSessions(
        authBinding.sessions,
        change.tenantId,
        change.userId,
        authBinding.now(),
      ).catch((error) => console.error("oke auth: revoking a tenant's sessions failed", error));
    }
  });

  let plugged: PluginDef["oauthResource"];
  return {
    materialization,
    authPlugin: pluginDef,
    authBinding,
    verifyBearerToken,
    verifyBearerOrApiKey,
    tokenFromCookieHeader,
    watchPrincipal,
    bindPluginOAuth({ oauthResource }) {
      if (oauthResource === undefined) return;
      if (plugged !== undefined) {
        if (
          plugged.resource === oauthResource.resource &&
          plugged.issuer === oauthResource.issuer
        ) {
          return;
        }
        throw new OkeError(OKE_ERRORS.OAUTH_BINDING_CONFLICT, {
          first: `${plugged.issuer} → ${plugged.resource}`,
          second: `${oauthResource.issuer} → ${oauthResource.resource}`,
        });
      }
      plugged = oauthResource;
      context.reclaim.push((userId) => oauthResource.revokeUser(userId));
      if (auth.oauthResource !== undefined) return;
      // In place: the app and the method plugins already hold this binding.
      (authBinding as { oauth?: AppAuthBinding["oauth"] }).oauth = oauthResource;
    },
    rebind(now) {
      authBinding = createAppAuthBinding({
        secret: authBinding.secret,
        sessions: authBinding.sessions,
        now,
        ...(authBinding.liveScopes !== undefined ? { liveScopes: authBinding.liveScopes } : {}),
        ...(authBinding.oauth !== undefined ? { oauth: authBinding.oauth } : {}),
      });
      return authBinding;
    },
  };
}
