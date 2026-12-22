/** What the app needs from an Authorization Server to accept its access tokens. */

import type { AsStoreBundle } from "./http.ts";

/** The AS an app trusts: its stores and the resource its tokens are for. */
export interface OAuthResourceBinding {
  readonly stores: Pick<AsStoreBundle, "keys" | "accessTokens">;
  /** Canonical RFC 8707 resource URI; a token's `aud` must equal it. */
  readonly resource: string;
}

/**
 * The binding a plugged `mcpOauth` offers to `gate.auth`. Its stores load with
 * the Authorization Server, so they arrive through `load`.
 */
export interface PluginOAuthResource {
  readonly issuer: string;
  readonly resource: string;
  load(): Promise<OAuthResourceBinding>;
}
