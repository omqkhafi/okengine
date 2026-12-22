/**
 * Lazy loaders for the AI runtime. Beside `runtime.ts` so `import.meta.dir` is unchanged.
 *
 * @module
 */

import { lazyRequire } from "../../kernel/lazy-require.ts";

/** Model-turn reader. Stream parsing stays off the AI barrel until a turn runs. */
export function loadStreamTurn(): typeof import("./stream-turn.ts") {
  return lazyRequire(import.meta.dir, ["stream", "turn"].join("-"));
}

/** Follow log. A static import pulls the journal event store onto every AI import. */
export function loadRunEvents(): typeof import("./run-events.ts") {
  return lazyRequire(import.meta.dir, ["run", "events"].join("-"));
}

/** Approval HTTP routes. Bound when an AI runtime is created, not at import. */
export function loadApprovalHttp(): typeof import("./approval-http.ts") {
  return lazyRequire(import.meta.dir, ["approval", "http"].join("-"));
}

/** Run ids. The extended okid table stays off this graph. */
export function loadOkid(): typeof import("../../okid.ts") {
  return lazyRequire(`${import.meta.dir}/../..`, ["ok", "id"].join(""));
}

/** SSE id stamp for a followed event. */
export function loadSseId(): typeof import("../../kernel/sse-id.ts") {
  return lazyRequire(`${import.meta.dir}/../../kernel`, ["sse", "id"].join("-"));
}
