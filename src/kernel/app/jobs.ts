/**
 * Job registrations: grants at execution time and the `changed()` flow runner.
 *
 * @module
 */

import type { SignalOrigin } from "../../drivers/signal-types.ts";
import type { JobVia } from "../principal.ts";
import type { AnyFlowDef } from "../flow.ts";
import type { Binding } from "../on.ts";
import type { CdcTrigger } from "../triggers.ts";
import type { CdcPayload } from "../cdc-payload.ts";
import type { AppState } from "./state.ts";
import type { ExecuteResult } from "./types.ts";

/**
 * The grants a job registration holds now. Read on every attempt and every
 * resume, never stored, so narrowing a registration narrows a run in flight.
 */
export function grantsOfJob(
  state: AppState,
  flowDef: AnyFlowDef | undefined,
  via: JobVia | undefined,
): readonly string[] {
  if (via === undefined) return [];
  if (via.kind === "signal")
    return state.bootResult?.signal?.declarations.get(via.name)?.grants ?? [];
  for (const t of flowDef?.triggers ?? []) {
    if (via.kind === "clock" && t.kind === "clock" && t.name === via.name) {
      return t.clock?.grants ?? [];
    }
    if (via.kind === "cdc" && t.kind === "cdc" && t.table === via.name) return t.grants ?? [];
  }
  return [];
}

/**
 * Run one `changed()` flow for one change. It runs as `system:<flow>` with the
 * grants of its registration, inside the changed row's tenant when the origin
 * carries one.
 */
export function runCdcFlow(
  state: AppState,
  binding: Binding,
  payload: CdcPayload,
  origin?: SignalOrigin,
): Promise<ExecuteResult> {
  const via: JobVia = { kind: "cdc", name: payload.table };
  return state.execute(binding.flow, payload, binding.trigger as CdcTrigger, {
    ...(origin !== undefined ? { tenant: { id: origin.tenant } } : {}),
    job: {
      handler: binding.flow.name,
      grants: grantsOfJob(state, binding.flow, via),
      via,
      ...(origin !== undefined ? { origin } : {}),
    },
  });
}
