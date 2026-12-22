/**
 * Resource refs and name resolution shared by the `fx` surfaces.
 *
 * @module
 */

import type { SignalResourceRef, ResourceRef } from "../../manifest/types.ts";
import type { FlowInput, FlowOutput } from "../flow.ts";
import { loadFxFetch } from "../fx-load.ts";

/** Resource ref Flows declare to read the Runs store via {@link Fx.runs}. */
export const RUNS_RESOURCE = "runs";

/**
 * Resource ref Flows declare for {@link Fx.auth} key management.
 * Same string as `src/auth/api-keys.ts` — defined here so the HMAC / key-store
 * module stays off the edge and Store-only graphs.
 */
export const AUTH_API_KEYS_RESOURCE = "auth:api-keys";

/**
 * Capability ref for {@link Fx.deadLetters} / {@link Fx.live} — `signal:<name>`, never a store facet.
 *
 * @param name - Signal name
 */
export function signalReadRef(name: string): SignalResourceRef {
  return `signal:${name}`;
}

/** Named ref: plain string or `{ name }` element handle (optional pin). */
export type NamedRef = string | { readonly name: string; readonly version?: number };

/** Input of {@link Fx.call}: the flow's input, or `unknown` for a name. */
export type FxCallInput<F> = FlowInput<F>;

/** Result of {@link Fx.call}: the flow's output, or `unknown` for a name. */
export type FxCallResult<F> = Promise<FlowOutput<F>>;

/** Resolve a {@link NamedRef} to its string id (`name@version` when pinned). */
export function resolveName(ref: NamedRef): string {
  if (typeof ref === "string") return ref;
  return ref.version !== undefined ? `${ref.name}@${ref.version}` : ref.name;
}

/** Resolve a store argument to a `facet:name` resource ref. */
export function resolveStoreRef(ref: NamedRef | { readonly ref: ResourceRef }): ResourceRef {
  if (typeof ref === "string") return ref as ResourceRef;
  if ("ref" in ref) return ref.ref;
  return ref.name as ResourceRef;
}

/**
 * Hostname for `fx.fetch` capability / ledger resource.
 *
 * @param href - Absolute URL string
 */
export function hostFromFetchUrl(href: string): string {
  return loadFxFetch().hostFromFetchUrl(href);
}
