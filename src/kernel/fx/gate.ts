/**
 * The effect gate every `fx` surface runs through.
 *
 * @module
 */

import type { CapabilityToken } from "../capability.ts";
import type { EffectExternal } from "../effects.ts";

/** Signature of the effect gate. */
export type FxGated = <T>(
  kind: Parameters<CapabilityToken["assert"]>[0],
  resource: string,
  body: () => T | Promise<T>,
  externalOf?:
    | EffectExternal
    | ((result: T | undefined, error: unknown) => EffectExternal | undefined),
  stamp?: (result: T | undefined) => { readonly agentRunId?: string } | undefined,
) => Promise<T>;
