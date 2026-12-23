/**
 * Build a {@link WideEvent} from an execution context — zero instrumentation.
 *
 * Dimensions come from the flow contract, trigger, principals, effect ledger,
 * and {@link RunTelemetry} accumulated through `fx`.
 */

import type { EffectLedger } from "../kernel/effects.ts";
import type { FlowFailure } from "../kernel/errors.ts";
import type { AnyFlowDef } from "../kernel/flow.ts";
import type { Fx } from "../kernel/fx.ts";
import type { Trigger } from "../kernel/triggers.ts";
import type { FlowPlane } from "../manifest/types.ts";
import { cacheDimensionOf, type RunTelemetry } from "../kernel/run-telemetry.ts";
import { newId } from "../kernel/new-id.ts";
import type { RunError, RunHttpFrame, WideEvent } from "./types.ts";

/** Inputs for {@link collectWideEvent}. */
export interface CollectWideEventInput {
  /** Flow definition. */
  readonly flow: AnyFlowDef;
  /** Trigger that started the run. */
  readonly trigger: Trigger;
  /** Fx context (principals). */
  readonly fx: Fx;
  /** Effect ledger for this invocation. */
  readonly ledger: EffectLedger;
  /** Telemetry collector (logs, cache, gates, cost). */
  readonly telemetry: RunTelemetry;
  /** Epoch-ms when the run started. */
  readonly startedAt: number;
  /** Epoch-ms when the run ended. */
  readonly endedAt: number;
  /**
   * High-res handler duration. When omitted, falls back to
   * `endedAt - startedAt` (integer ms).
   */
  readonly durationMs?: number;
  /** Pipeline failure when present. */
  readonly failure?: FlowFailure | null;
  /** Validated flow input (for local replay). */
  readonly input?: unknown;
  /** Flow return value when the run completed with an output. */
  readonly output?: unknown;
  /** HTTP wire frame when the trigger was `http`. */
  readonly http?: RunHttpFrame;
  /** Optional parent run id (causal chain). */
  readonly parentId?: string;
  /** Optional run id (generated when omitted). */
  readonly id?: string;
  /** Build version stamp. */
  readonly buildVersion?: string;
  /**
   * Personal field cleartext to archive under the subject key.
   * Keys become ciphertext entries on {@link WideEvent.archived}.
   */
  readonly archiveFields?: Readonly<Record<string, string>>;
  /** Pre-encrypted archived map (when shred already ran). */
  readonly archived?: Readonly<Record<string, string>>;
}

/**
 * Collect every declared / observed dimension into one wide event.
 *
 * @param input - Execution context
 */
export function collectWideEvent(input: CollectWideEventInput): WideEvent {
  const plane: FlowPlane = input.flow.plane ?? "user";
  const identity = input.fx.identity;
  const principal = identity.id;
  const actor = identity.actor ?? null;
  const tenant = input.fx.tenant.id;
  // Shredding keys on the data subject (a person), not the caller: unchanged.
  const subject = plane === "operator" ? input.fx.operator.id : input.fx.auth.userId;
  const subjectId = input.telemetry.subjectId ?? subject ?? tenant ?? null;
  const cache = cacheDimensionOf(input.telemetry);
  const gates =
    input.telemetry.gates.length > 0 ? [...input.telemetry.gates] : httpGates(input.trigger);

  const error = failureToRunError(input.failure);
  const durationMs =
    input.durationMs !== undefined && Number.isFinite(input.durationMs)
      ? Math.max(0, input.durationMs)
      : Math.max(0, input.endedAt - input.startedAt);

  const dimensions: WideEvent["dimensions"] = {
    flow: input.flow.name,
    unit: input.flow.unit ?? null,
    trigger: input.trigger.kind,
    plane,
    tenant: tenant ?? null,
    principal,
    actor,
    cache,
    replica: input.telemetry.replica ?? null,
    replica_lag_ms: input.telemetry.replicaLagMs ?? null,
    cost: input.telemetry.cost || null,
    input_tokens: input.telemetry.inputTokens || null,
    output_tokens: input.telemetry.outputTokens || null,
    prompt_version: input.telemetry.promptVersion ?? null,
    build_version: input.buildVersion ?? null,
    error_code: error?.code ?? null,
    duration_ms: durationMs,
    ...input.telemetry.dimensions,
  };

  return {
    id: input.id ?? newId(),
    ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
    flow: input.flow.name,
    ...(input.flow.unit !== undefined ? { unit: input.flow.unit } : {}),
    trigger: input.trigger.kind,
    plane,
    tenant,
    principal,
    ...(actor !== null ? { actor } : {}),
    subjectId,
    gates,
    cache,
    ...(input.telemetry.replica !== undefined ? { replica: input.telemetry.replica } : {}),
    ...(input.telemetry.replicaLagMs !== undefined
      ? { replicaLagMs: input.telemetry.replicaLagMs }
      : {}),
    ...(input.telemetry.cost > 0 ? { cost: input.telemetry.cost } : {}),
    ...(input.telemetry.inputTokens > 0 ? { inputTokens: input.telemetry.inputTokens } : {}),
    ...(input.telemetry.outputTokens > 0 ? { outputTokens: input.telemetry.outputTokens } : {}),
    ...(input.telemetry.promptVersion !== undefined
      ? { promptVersion: input.telemetry.promptVersion }
      : {}),
    ...(input.buildVersion !== undefined ? { buildVersion: input.buildVersion } : {}),
    error,
    ...(input.input !== undefined ? { input: input.input } : {}),
    ...(input.output !== undefined ? { output: input.output } : {}),
    ...(input.http !== undefined ? { http: input.http } : {}),
    effects: [...input.ledger.entries],
    logs: [...input.telemetry.logs],
    durationMs,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    ...(input.archived !== undefined ? { archived: input.archived } : {}),
    dimensions,
  };
}

function httpGates(trigger: Trigger): string[] {
  if (trigger.kind !== "http") return [];
  return trigger.gates.map((g) => (typeof g === "string" ? g : g.name));
}

function failureToRunError(failure: FlowFailure | null | undefined): RunError | null {
  if (!failure) return null;
  const code = failure.error?.code ?? "failure";
  const message = failure.error?.message ?? messageFromFailureData(failure.error?.data);
  return message !== undefined ? { code, message } : { code };
}

/**
 * App flows often put the human line on `fail(code, { message })` data
 * instead of `fail(code, data, { message })`. Lift it so Traces can show it.
 *
 * @param data - Failure payload
 */
function messageFromFailureData(data: unknown): string | undefined {
  if (data === null || data === undefined || typeof data !== "object") return undefined;
  const message = (data as { message?: unknown }).message;
  return typeof message === "string" && message.trim().length > 0 ? message : undefined;
}
