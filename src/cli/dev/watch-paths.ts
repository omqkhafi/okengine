/**
 * Which `src/` watcher events regenerate the adopt barrel and the typed client.
 *
 * @module
 */

import { isAdoptBarrelRelPath } from "../../compiler/generate-adopt.ts";

/**
 * True when a `src/` watcher event is a flows tree change that should
 * regenerate `src/flows/index.ts` (never the barrel itself, nor a leftover
 * `generated.ts`). Unit `index.ts` files still trigger regen.
 *
 * @param rel - Watcher filename (POSIX or Windows)
 */
export function isFlowsTreeWatchPath(rel: string): boolean {
  const posix = rel.replace(/\\/g, "/");
  if (!posix.includes("flows/")) return false;
  if (isAdoptBarrelRelPath(posix)) return false;
  return true;
}

/** Quiet window before one `oke-client.d.ts` regen after a burst of saves. */
export const CLIENT_REGEN_DEBOUNCE_MS = 200;

/**
 * True when a `src/` watcher event can change the typed client
 * (flow files, or a schema declare module those flows import).
 *
 * Editor temp files and the adopt barrel are excluded so a regen cannot
 * retrigger itself.
 *
 * @param rel - Watcher filename (POSIX or Windows)
 */
export function isClientRegenWatchPath(rel: string): boolean {
  const posix = rel.replace(/\\/g, "/");
  if (posix.endsWith(".tmp")) return false;
  if (isFlowsTreeWatchPath(posix)) return true;
  if (/(^|\/)schema(\.decl)?\.tsx?$/.test(posix)) return true;
  if (/(^|\/)schema\/.+\.tsx?$/.test(posix)) return true;
  return false;
}
