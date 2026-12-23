/**
 * The engine's own ids: request, run, job and row ids, one OKID per call.
 *
 * `okmodel/ids` loads at the first id, from a chunk with a computed name, so
 * the kernel edge graph never inlines OKModel.
 */

import { lazyRequire } from "./lazy-require.ts";

let mint: (() => string) | undefined;

/** A new 21-character OKID. */
export function newId(): string {
  mint ??= lazyRequire<typeof import("./ids.ts")>(import.meta.dir, ["i", "ds"].join("")).okid();
  return mint();
}
