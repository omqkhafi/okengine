/** What the app needs from an Authorization Server to accept its access tokens. */

import type { SqlConnection } from "../../drivers/types.ts";
import type { AsStore } from "./store.ts";

/** The AS an app trusts: its stores and the resource its tokens are for. */
export interface OAuthResourceBinding {
  readonly stores: Pick<AsStore, "publicKey" | "findAccess">;
  /** Canonical RFC 8707 resource URI; a token's `aud` must equal it. */
  readonly resource: string;
}

/** What boot hands a plugged Authorization Server. */
export interface OAuthServerHost {
  /** The app's SQL store; without one the server keeps everything in memory. */
  readonly conn?: SqlConnection;
  /** The auth secret, which seals the signing keys. */
  readonly secret?: string;
}

/**
 * The binding a plugged `mcpOauth` offers to `gate.auth`. Its stores load with
 * the Authorization Server, so they arrive through `load`.
 */
export interface PluginOAuthResource {
  readonly issuer: string;
  readonly resource: string;
  load(): Promise<OAuthResourceBinding>;
  /** Point the server at the app's SQL store, at boot. */
  bind(host: OAuthServerHost): Promise<void>;
  /** End every grant the user gave: a reclaimed account keeps none. */
  revokeUser(userId: string): Promise<void>;
}
