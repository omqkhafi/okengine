/**
 * The stores `gate.auth` makes itself: in memory until boot finds a SQL store,
 * then PostgreSQL. Callers hold one object before and after, so a plugin built
 * with the app never sees which one it has.
 *
 * A store passed in (`gate.auth.sessions`, `identities`) is not one of these and
 * is never replaced.
 */

import { createIdentityStore, type IdentityStore } from "./identity.ts";
import { createPasskeyStore, type PasskeyStore } from "./passkey-store.ts";
import { createSessionStore, type SessionStore } from "./sessions.ts";
import { createTwoFactorStore, type TwoFactorStore } from "./two-factor-store.ts";
import { createVerificationStore, type VerificationStore } from "./verification.ts";

const bind: unique symbol = Symbol.for("oke.auth.bind") as never;

/** A store boot can point at another implementation. */
type Bindable<T> = T & { [bind]?: (next: T) => void };

/**
 * A store of `memory`'s methods that {@link hostBinding} can point elsewhere.
 *
 * @param memory - What it answers with until then
 */
export function hostStore<T extends object>(memory: T): T {
  let current = memory;
  const store = { [bind]: (next: T) => void (current = next) } as Record<string | symbol, unknown>;
  for (const name of Object.keys(memory)) {
    store[name] = (...args: unknown[]) =>
      (current as Record<string, (...a: unknown[]) => unknown>)[name]!(...args);
  }
  return store as T;
}

/** The app's session store. */
export const hostSessionStore = (): SessionStore => hostStore(createSessionStore());
/** The app's identity store. */
export const hostIdentityStore = (): IdentityStore => hostStore(createIdentityStore());
/** The app's second factors. */
export const hostTwoFactorStore = (): TwoFactorStore => hostStore(createTwoFactorStore());
/** The app's passkeys. */
export const hostPasskeyStore = (): PasskeyStore => hostStore(createPasskeyStore());
/** The app's verification store. */
export const hostVerificationStore = (): VerificationStore => hostStore(createVerificationStore());

/**
 * How boot points a host-made store at `next`; `undefined` for a store passed in.
 *
 * @param store - `gate.auth` store
 */
export function hostBinding<T>(store: T): ((next: T) => void) | undefined {
  return (store as Bindable<T>)[bind];
}
