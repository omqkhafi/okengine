/**
 * OKE1900 — kept off the kernel edge profile.
 *
 * Effect inference throws a plain `Error` (`OKE1900` in the message) from
 * `okengine/compiler`. This definition is registry-only so the compiler
 * chunk does not import the kernel error module.
 */

import type { OkeErrorDefinition } from "./errors.ts";

/**
 * A Flow hides `fx` from effect inference, or an explicit `effects` block
 * omits an effect the walk can see.
 */
/**
 * A durable Flow calls `fx.fetch` or `fx.send` outside `fx.step`.
 * Those effects are irreversible and must be an explicit step so replay skips them.
 */
export const DURABLE_BARE_EFFECT: OkeErrorDefinition = {
  code: 1901,
  domain: "compiler",
  cause: 'Durable flow "{flow}" calls fx.{effect} outside fx.step.',
  fix: "Wrap fx.fetch and fx.send in fx.step so replay returns the journaled value instead of repeating the call.",
};

export const FX_INFERENCE_OPAQUE: OkeErrorDefinition = {
  code: 1900,
  domain: "compiler",
  cause: 'Flow "{flow}" hides fx from effect inference ({detail}).',
  fix: "Name the parameter fx, keep chain aliases in the same function, and include every effect inference can see. An effects block may add keys; it cannot omit keys inference can see.",
};

/**
 * A call on the OKModel client that inference could not place on a table. It is
 * a warning, not an error: inference reads and writes the whole store for that
 * call instead of declaring nothing.
 */
export const STORE_CLIENT_UNRESOLVED: OkeErrorDefinition = {
  code: 1902,
  domain: "compiler",
  cause: 'Flow "{flow}" {detail}; inference treats it as a read and write of "{store}".',
  fix: "Call tables as fx.store(db).<table>.<method>(…) so each call names its table, or declare effects.",
};

/**
 * A route's path and the path fields its `in` shape reads do not agree: a `:param`
 * the shape does not read, a path field with no `:param`, or an OKModel body shape
 * on a route that has a `:param`.
 */
export const ROUTE_PATH_KEY_MISMATCH: OkeErrorDefinition = {
  code: 1903,
  domain: "compiler",
  cause: "Route {method} {path} and its `in` shape disagree about the path params ({detail}).",
  fix: 'Read every :param with a route shape: shapes.tasks.updateBy({ taskId: "id" }) for PATCH /tasks/:taskId, key(…) for GET and DELETE, insertIn(…) and scope(…) for a parent key.',
};

/**
 * `oke build` found that the app's `oke.config.ts` selects an OKModel adapter
 * whose driver package the app does not install. Server targets leave
 * `node_modules` external, so only this check can catch it before the app starts.
 */
export const DB_DRIVER_NOT_INSTALLED: OkeErrorDefinition = {
  code: 1904,
  domain: "compiler",
  cause:
    'oke.config.ts selects db.driver "{driver}", but the package "{package}" is not installed.',
  fix: "Run `bun add {package}`, or select another db.driver.",
};
