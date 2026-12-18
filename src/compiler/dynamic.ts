/**
 * Dynamic (`aot: false`) parse/validate path.
 *
 * Always materialises the full request context — no `new Function()`, no
 * dead-code elimination. Required on eval-restricted runtimes (the
 * documented Cloudflare / edge pain that makes AoT an optimisation, never
 * a requirement). Produces byte-identical responses to {@link compileAot}.
 */

import { lazyRequire } from "../kernel/lazy-require.ts";
import type { SchemaInput } from "../validation/standard-schema.ts";
import type { CompiledRoute, CompileRouteOptions } from "./aot.ts";
import { FULL_INFERENCE } from "./http-parse.ts";
import { createInterpretedParseValidate } from "./interpret.ts";
import { checkRoutePath, routeShapeOf } from "./route-shape.ts";

/**
 * Load AoT codegen. Computed stem so the edge profile keeps the interpreted path only.
 */
function loadAot(): typeof import("./aot.ts") {
  return lazyRequire(import.meta.dir, ["ao", "t"].join(""));
}

/**
 * Compile a route with the dynamic fallback (full context every request).
 *
 * @param options - Route metadata
 */
export function compileDynamic(options: CompileRouteOptions): CompiledRoute {
  return {
    inference: FULL_INFERENCE,
    parseValidate: createInterpretedParseValidate(FULL_INFERENCE, options.schema, options.body),
    aot: false,
  };
}

/**
 * Boot check: a route's `:params` and the path fields of its OKModel `in` shape agree.
 *
 * @param options - Route metadata
 * @throws Error `OKE1903`
 */
function assertRoutePath(options: CompileRouteOptions): void {
  const shape = routeShapeOf(options.schema);
  if (shape === undefined) return;
  const message = checkRoutePath({ method: options.method, path: options.path }, shape);
  if (message !== undefined) throw new Error(message);
}

/**
 * Compile with AoT when `aot` is true (default), else dynamic.
 *
 * @param options - Route metadata
 * @param aot - When `false`, force the dynamic path
 */
export function compileRoute(options: CompileRouteOptions, aot: boolean = true): CompiledRoute {
  assertRoutePath(options);
  if (!aot) return compileDynamic(options);
  return loadAot().compileAot(options);
}

/**
 * Full inference constant (tests / diagnostics).
 */
export { FULL_INFERENCE };

/** @internal re-export schema type for consumers */
export type { SchemaInput };
