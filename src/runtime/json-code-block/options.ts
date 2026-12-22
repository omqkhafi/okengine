/**
 * Inputs of the JSON page: render options, auth mark and route nav types.
 *
 * @module
 */

/** One highlighted JSON span. */
export type JsonCodeTokenKind = "key" | "string" | "number" | "literal" | "punct" | "space";

/** Highlighted span. */
export interface JsonCodeToken {
  readonly kind: JsonCodeTokenKind;
  readonly text: string;
}

/** Inputs for {@link renderJsonCodeBlockHtml}. */
export interface JsonCodeBlockRenderOptions {
  readonly json: string;
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly app: string;
  readonly rawHref: string;
  readonly prettyHref: string;
  /** Compact one-line JSON (`?raw=1`). Default pretty. */
  readonly compact?: boolean;
  /** Route tree for the right-rail nav (Schema panel language). */
  readonly nav?: readonly JsonCodeNavGroup[];
  /** Handler elapsed time in milliseconds. */
  readonly latencyMs?: number;
  /** Wide-event cache dimension from the invocation. */
  readonly cache?: JsonCodeCache;
  /** Auth principal that handled the request (traces language). */
  readonly auth?: JsonCodeAuth;
  /**
   * Response headers for the Fields view. Credential names are shown as
   * `[redacted]`. Omit `content-length` — the page replaces the body.
   */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Wide-event cache dimension on the browser JSON page. */
export type JsonCodeCache = "hit" | "miss" | "none";

/**
 * Auth mark on the browser JSON page — who handled the request.
 *
 * `public` is the intentional unauthenticated sentinel (`.public()` /
 * `gate.public`). `none` means no credentials and no public gate.
 */
export type JsonCodeAuthKind = "none" | "public" | "user" | "key" | "operator";

/** Auth principal projection for {@link renderJsonCodeBlockHtml}. */
export interface JsonCodeAuth {
  readonly kind: JsonCodeAuthKind;
  /** Subject id when known (user / key / operator). */
  readonly id?: string | null;
}

/**
 * Build the auth mark from the resolved principal + optional public gate.
 *
 * @param input - Identity + whether the route is `.public()`
 */
export function jsonCodeAuthFrom(input: {
  readonly userId?: string | null;
  readonly apiKeyId?: string | null;
  readonly operatorId?: string | null;
  readonly publicGate?: boolean;
}): JsonCodeAuth {
  if (input.operatorId) return { kind: "operator", id: input.operatorId };
  if (input.apiKeyId) return { kind: "key", id: input.apiKeyId };
  if (input.userId) return { kind: "user", id: input.userId };
  if (input.publicGate) return { kind: "public" };
  return { kind: "none" };
}

/** One HTTP route under a {@link JsonCodeNavGroup}. */
export interface JsonCodeNavRoute {
  readonly method: string;
  readonly path: string;
  /** Set for static GET — parameterized GET uses Path tab values. */
  readonly href: string | null;
  readonly current: boolean;
  /** `:name` segments from {@link path} (empty when static). */
  readonly paramNames: readonly string[];
}

/** First-segment group in the Routes rail. */
export interface JsonCodeNavGroup {
  readonly name: string;
  readonly routes: readonly JsonCodeNavRoute[];
}

/** Binding-shaped input for {@link httpGetNavPaths} and {@link httpNavGroups}. */
export interface HttpGetNavSource {
  readonly trigger: {
    readonly kind: string;
    readonly method?: string;
    readonly path?: string;
  };
}
