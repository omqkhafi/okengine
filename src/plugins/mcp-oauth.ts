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
  // Lazy: a static import would pin ES256/DPoP code on every app bundle.
  const loaded = import("../auth/oauth-as/http.ts").then((mod) => {
    const stores = mod.createAsStores();
    const runtime = mod.createOauthAs({
      issuer: options.issuer,
      resource: options.resource,
      stores,
      ...(options.refreshTtlMs !== undefined ? { refreshTtlMs: options.refreshTtlMs } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.fetchDoc !== undefined ? { fetchDoc: options.fetchDoc } : {}),
      ...(options.consentPath !== undefined ? { consentPath: options.consentPath } : {}),
      ...(options.userFromRequest !== undefined
        ? { userFromRequest: options.userFromRequest }
        : {}),
    });
    return { runtime, stores };
  });

  const def = plugin("mcpOauth", {
    version: "0.0.1",
    config: { issuer: options.issuer, resource: options.resource },
  }).edge((request, info) => loaded.then(({ runtime }) => runtime.edge(request, info)));

  // `oke()` reads this so the app accepts the tokens this server issues.
  const oauthResource: PluginOAuthResource = {
    issuer: options.issuer,
    resource: options.resource,
    load: () => loaded.then(({ stores }) => ({ stores, resource: options.resource })),
  };
  const loadAs = () => loaded.then(({ runtime }) => runtime);
  return Object.assign(def, { oauthResource, loadAs });
}

/**
 * Create the three consent JSON Flows (`view` / `approve` / `deny`) over a
 * plugin's Authorization Server, so they see the consents it parked. The
 * developer's SPA calls these over HTTP; each returns plain JSON — never HTML.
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
  const view = async (input: { pendingId: string }) =>
    (await server.loadAs()).describeConsent(input.pendingId);
  const approve = async (input: { pendingId: string; userId: string }) =>
    (await server.loadAs()).approveConsent(input.pendingId, input.userId);
  const deny = async (input: { pendingId: string; userId: string }) =>
    (await server.loadAs()).denyConsent(input.pendingId, input.userId);
  return { view, approve, deny };
}
