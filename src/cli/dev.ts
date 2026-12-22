/**
 * `oke dev` — watch · hot reload · Console :6533 · MCP :6535 · client types on save.
 * Always starts Docker Compose infra and runs the app on host Bun.
 */

export { devCli } from "./dev/cli.ts";
export { runDev } from "./dev/run.ts";
export type {
  DevAppHandle,
  DevConsoleHandle,
  DevMcpHandle,
  DevOptions,
  DevPlan,
  DevResult,
  DevServeDocsMcpOptions,
  DevServeMcpOptions,
  DevSession,
  DevSurfaceHandle,
  DevWatchFn,
} from "./dev/types.ts";
export {
  CLIENT_REGEN_DEBOUNCE_MS,
  isClientRegenWatchPath,
  isFlowsTreeWatchPath,
} from "./dev/watch-paths.ts";
