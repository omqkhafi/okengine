/**
 * Lazy slot for the `engine-state` module (the stores over the engine's OKModel client).
 *
 * One import, shared by the store runtime and the boot binders. The store
 * runtime asks for it as soon as it starts the client, so the module loads
 * while the client is connecting and checking the migration state, not after.
 * Nothing here loads `okmodel` for an app without an engine store.
 */
type EngineStateModule = typeof import("../../engine-state/index.ts");

let loading: Promise<EngineStateModule> | undefined;

/** Load `engine-state` once; a failed load is tried again on the next ask. */
export function loadEngineState(): Promise<EngineStateModule> {
  loading ??= import("../../engine-state/index.ts").catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}
