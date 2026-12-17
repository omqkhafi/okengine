/**
 * Lazy door to `flows.ts`.
 *
 * `flows.ts` declares ~230 Zod contracts at module level. Importing it from
 * `okengine/console` would make `zod` (an optional peer) a requirement just to
 * import. These wrappers load it, and `zod`, on the first call, which is when
 * the Console actually builds its bindings.
 *
 * @module
 */

import { lazyRequire } from "../../kernel/lazy-require.ts";
import { loadZod } from "../../shared/zod.ts";
import type { WideEvent } from "../../runs/types.ts";
import type { ConsoleBindings } from "./flows.ts";
import type { ConsoleLiveRun, ConsoleState } from "./state.ts";

type Flows = typeof import("./flows.ts");

function flows(): Flows {
  loadZod("The Console server");
  return lazyRequire<Flows>(import.meta.dir, ["fl", "ows"].join(""));
}

/**
 * Build the Console's flow bindings (see `flows.ts`).
 *
 * @param state - Console state
 */
export function createConsoleBindings(state: ConsoleState): ConsoleBindings {
  return flows().createConsoleBindings(state);
}

/**
 * Project a wide event for the Console's live feed (see `flows.ts`).
 *
 * @param event - Run event
 * @param piiFields - PII field names to mask
 */
export function projectRun(
  event: WideEvent,
  piiFields: ReadonlySet<string> = new Set(),
): ConsoleLiveRun {
  return flows().projectRun(event, piiFields);
}
