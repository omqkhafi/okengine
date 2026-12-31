/**
 * `mcpOauth` — hand-rolled OAuth 2.1 Authorization Server plugin for MCP.
 *
 * This is the ISSUER track, separate from the `oauth()` RP plugin (which
 * consumes other IdPs for social sign-in). They share identity tables via
 * gate.auth; they do not share token formats or endpoints.
 *
 * Locked decisions implemented here:
 * - CIMD only (client_id is a metadata-document URL; no DCR)
 * - DPoP required on every token grant (`cnf.jkt` on issued tokens)
 * - RFC 8707 `resource` required on every authorize/token request,
 *   matched against the canonical resource URI
 * - Exact redirect_uri matching from fetched client metadata
 * - Consent is a JSON Flow contract the app's own UI renders;
 *   Console gets read-only audit only
 *
 * The AS crypto/JWKS module is dynamically imported at `.plug()` time so
 * Store-only / non-MCP apps never pay for it (zero-cost when unplugged).
 */

import type { PluginOAuthResource } from "../auth/oauth-as/binding.ts";
import type { createOauthAs, OauthAsOptions } from "../auth/oauth-as/http.ts";
import { plugin, type PluginDef } from "../kernel/plugin.ts";

/**
 * Options for {@link mcpOauth}.
 */
export interface McpOauthOptions {
  /** Issuer origin (e.g. `https://api.example.com`). */
  readonly issuer: string;
  /**
   * Canonical RFC 8707 resource URI clients must request (the MCP RS
   * origin/path). Every authorize/token request must match exactly.
   */
  readonly resource: string;
  /** Refresh-token TTL (default 14 days). */
  readonly refreshTtlMs?: number;
  /** App consent screen path (default `/oauth/consent`). */
  readonly consentPath?: string;
  /**
   * The signed-in user of a browser request to `/oauth/authorize`. Without it,
   * or when it returns `undefined`, the request is sent to `/auth/sign-in` and
   * no consent is parked.
   */
  readonly userFromRequest?: OauthAsOptions["userFromRequest"];
  /** Injectable clock. */
  readonly now?: () => number;
  /** Injectable CIMD document fetch (tests / mock IdP). */
  readonly fetchDoc?: (url: string) => Promise<unknown>;
}

/** The plugin {@link mcpOauth} returns. */
export interface McpOauthPlugin extends PluginDef {
  /** The plugin's Authorization Server, whose stores hold its pending consents. */
  loadAs(): Promise<ReturnType<typeof createOauthAs>>;
}

/**
 * Define the Authorization Server plugin.
 *
 * The plugin contributes an edge handler serving: `/.well-known/oauth-authorization-server`,
 * `/.well-known/oauth-protected-resource`, `/oauth/authorize`,
 * `/oauth/token`, `/oauth/jwks`.
 *
 * Consent Flows are created with {@link mcpOauthConsentFlows} — bind them
 * with session gates so the app's own consent screen can drive them over
 * JSON; the framework never ships end-user HTML.
 *
 * @param options - Issuer/resource identity plus injectables
 */
export function mcpOauth(options: McpOauthOptions): McpOauthPlugin {
  // Boot hands over the auth secret; the keyring reads it on each use.
  let secret: string | undefined;
  // Lazy: a static import would pin ES256/DPoP code on every app bundle.
  const loaded = import("../auth/oauth-as/http.ts").then((mod) => {
    const stores = mod.createAsStores();
    const runtime = mod.createOauthAs({
      issuer: options.issuer,
      resource: options.resource,
      stores,
      secret: () => secret ?? process.env["OKE_AUTH_SECRET"] ?? "oke-dev-auth-secret-change-me",
      ...(options.refreshTtlMs !== undefined ? { refreshTtlMs: options.refreshTtlMs } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.fetchDoc !== undefined ? { fetchDoc: options.fetchDoc } : {}),
      ...(options.consentPath !== undefined ? { consentPath: options.consentPath } : {}),
      ...(options.userFromRequest !== undefined
        ? { userFromRequest: options.userFromRequest }
        : {}),
    });
    return { mod, runtime, stores };
  });

  const def = plugin("mcpOauth", {
    version: "0.0.1",
    config: { issuer: options.issuer, resource: options.resource },
  }).edge((request, info) => loaded.then(({ runtime }) => runtime.edge(request, info)));

  // `oke()` reads this so the app accepts the tokens this server issues.
  const oauthResource: PluginOAuthResource = {
    issuer: options.issuer,
    resource: options.resource,
    load: () =>
      loaded.then(({ stores }) => ({ stores: stores.grants, resource: options.resource })),
    async bind(host) {
      secret = host.secret;
      if (host.conn === undefined) return;
      // Keys kept in the database are never sealed with a public secret.
      if (secret === undefined && process.env["OKE_AUTH_SECRET"] === undefined) {
        throw new Error(
          "mcpOauth() keeps its signing keys in the database: set gate.auth.secret or OKE_AUTH_SECRET",
        );
      }
      const { mod, stores } = await loaded;
      await mod.bindAsStoresSql(stores, host.conn);
    },
    revokeUser: (userId) => loaded.then(({ runtime }) => runtime.revokeUser(userId)),
  };
  const loadAs = () => loaded.then(({ runtime }) => runtime);
  return Object.assign(def, { oauthResource, loadAs });
}

/**
 * Create the consent JSON Flows (`view` / `approve` / `deny` / `list` /
 * `revoke`) over a plugin's Authorization Server. The developer's SPA calls
 * these over HTTP; each returns plain JSON — never HTML.
 *
 * Pass `userId` from the verified session (`fx.auth.userId`), never from the
 * request body.
 *
 * @param server - The plugged {@link mcpOauth}
 *
 * @example
 * ```ts
 * const oauthServer = mcpOauth({ issuer, resource, userFromRequest });
 * const consent = mcpOauthConsentFlows(oauthServer);
 * app.plug(oauthServer);
 * ```
 */
export function mcpOauthConsentFlows(server: Pick<McpOauthPlugin, "loadAs">) {
  const view = async (input: { pendingId: string; userId: string }) =>
    (await server.loadAs()).describeConsent(input.pendingId, input.userId);
  const approve = async (input: { pendingId: string; userId: string }) =>
    (await server.loadAs()).approveConsent(input.pendingId, input.userId);
  const deny = async (input: { pendingId: string; userId: string }) =>
    (await server.loadAs()).denyConsent(input.pendingId, input.userId);
  const list = async (input: { userId: string }) =>
    (await server.loadAs()).listConsents(input.userId);
  const revoke = async (input: { userId: string; clientId: string }) => {
    await (await server.loadAs()).revokeConsent(input.userId, input.clientId);
    return { revoked: true };
  };
  return { view, approve, deny, list, revoke };
}
