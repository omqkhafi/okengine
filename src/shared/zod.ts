/**
 * Lazy access to the optional peer `zod`.
 *
 * `zod` is an optional peer: a package that never builds a Zod schema must
 * import cleanly without it. Engine-owned contracts (auth, console, plugins,
 * `resource()`) therefore build their schemas on first use, through
 * {@link loadZod}, instead of importing `zod` at module load.
 *
 * Type-only imports (`import type … from "zod"`) are erased and stay fine.
 */

import type { StandardSchemaV1 } from "../validation/standard-schema.ts";
import { requireOptionalPeer } from "./optional-peer.ts";

/** The `zod` module namespace (what `import * as zod from "zod"` gives). */
export type ZodModule = typeof import("zod");

/** The `z` namespace (what `import { z } from "zod"` gives). */
export type Z = ZodModule["z"];

let cached: ZodModule | undefined;

/**
 * Load `zod` on first call; later calls return the cached module.
 *
 * @param feature - Human feature label for the install hint
 * @throws {Error} naming `zod` and `bun add zod` when it is not installed
 */
export function loadZod(feature: string): ZodModule {
  cached ??= requireOptionalPeer<ZodModule>("zod", feature);
  return cached;
}

/**
 * `zod` when it is installed, `undefined` when it is not. For code that only
 * needs Zod to recognise a Zod value: a Zod value cannot exist without it.
 */
export function tryLoadZod(): ZodModule | undefined {
  try {
    return loadZod("Zod schemas");
  } catch {
    return undefined;
  }
}

/**
 * Memoise a factory. Used to build a module's Zod schemas once, on first use.
 *
 * @param build - Runs once; its result is returned by every later call
 */
export function once<T>(build: () => T): () => T {
  let value: { readonly v: T } | undefined;
  return () => (value ??= { v: build() }).v;
}

/**
 * A `z` whose members load `zod` on first access. Lets code that only builds
 * schemas inside functions keep writing `z.object(…)` without a static import.
 *
 * @param feature - Human feature label for the install hint
 */
export function lazyZ(feature: string): Z {
  return new Proxy({} as Z, {
    get: (_target, prop) => Reflect.get(loadZod(feature).z, prop),
    has: (_target, prop) => Reflect.has(loadZod(feature).z, prop),
  });
}

/**
 * A Standard Schema that builds its Zod schema on the first `validate`. For a
 * module-level export (a channel template) that cannot defer its construction
 * but is only ever validated, never introspected.
 *
 * @param build - Builds the real schema; runs once
 */
export function lazySchema<Input = unknown, Output = Input>(
  build: () => StandardSchemaV1<Input, Output>,
): StandardSchemaV1<Input, Output> {
  const real = once(build);
  return {
    "~standard": {
      version: 1,
      vendor: "zod",
      validate: (value, options) => real()["~standard"].validate(value, options),
    },
  };
}
