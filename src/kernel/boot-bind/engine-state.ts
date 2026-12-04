/**
 * Lazy slot for engine state on the app's OKModel client.
 *
 * `okengine/tables` declares the engine tables; an app that carries them in an
 * OKModel `store.sql` has its simple engine state (fleet census, durable KV,
 * channel ledger, decision labels, agent events, wide events) stored through
 * that store's client. Binders ask here; the `engine-state` module, and
 * `okmodel` with it, loads only when a client was selected.
 */
import { loadEngineState } from "../../elements/store/engine-state-slot.ts";
import type { EngineState } from "../../engine-state/index.ts";

/** What boot hands a binder: the store runtime, or anything that answers `engineModel`. */
export interface EngineModelSource {
  engineModel?(): Promise<object | undefined>;
}

/**
 * Engine state for the selected OKModel store.
 *
 * @param source - The store runtime
 * @returns `undefined` when no store carries the engine tables
 * @throws EngineStateSelectionError when more than one does
 */
export async function engineStateOf(source?: EngineModelSource): Promise<EngineState | undefined> {
  const client = await source?.engineModel?.();
  if (client === undefined) return undefined;
  const { createEngineState } = await loadEngineState();
  return createEngineState(client);
}
