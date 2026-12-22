/**
 * Settle one execution: journal commit or compensation, then the run record.
 *
 * @module
 */

import { failureFromUnknown, runCompensationPhase } from "../compensate.ts";
import type { JsonStreamResult } from "../fx.ts";
import { resolveDurationMs } from "../elapsed.ts";
import { captureHttpFrame } from "../http-frame.ts";
import type { PipelineResult } from "../hooks.ts";
import {
  hasJournalLease,
  isJournalLeaseBusy,
  isJournalSuspend,
  isLostJournalLease,
} from "../journal.ts";
import type { RunsRuntime } from "../../runs/runtime.ts";
import type { OkeOptions } from "./types.ts";
import type { RunContext } from "./state.ts";
import { archiveFromInput, redactArchivedFields } from "./archive.ts";

/** True when `oke({ runs })` was handed a ready runtime rather than boot options. */
export function isRunsRuntimeLike(value: OkeOptions["runs"]): value is RunsRuntime {
  return (
    typeof value === "object" &&
    value !== null &&
    "record" in value &&
    typeof (value as RunsRuntime).record === "function"
  );
}

/** True when the pipeline ended in a terminal failure (not sleep park). */
export function isTerminalFailure(result: PipelineResult): boolean {
  if (result.failure) return true;
  return result.ctx.error !== undefined && !isJournalSuspend(result.ctx.error);
}

/**
 * Finalize a run once its output (or open stream) is complete.
 *
 * @param run - Execution context
 * @param settled - Pipeline result and timings
 */
export async function finalizeRun(
  rc: RunContext,
  settled: {
    readonly result: PipelineResult;
    readonly streamOut: JsonStreamResult | undefined;
    readonly startedAt: number;
    readonly startedHr: number;
    readonly endedAt: number;
    readonly durationMs: number;
    readonly parentId: string | undefined;
  },
): Promise<void> {
  const { state, flowDef, trigger, extras, booted, fx, ledger, telemetry, ctx, inv, now, runId } =
    rc;
  const { options, inflightRuns, sleepingRuns } = state;
  const { result, streamOut, startedAt, startedHr, endedAt, durationMs, parentId } = settled;
  const { journalSession } = inv;
  // Stream rows land in Traces only after close. Measure wall time then
  // so duration / waterfall cover the open stream, not just TTFB.
  const recordEndedAt = streamOut ? now() : endedAt;
  const recordDurationMs = streamOut
    ? resolveDurationMs(recordEndedAt - startedAt, performance.now() - startedHr)
    : durationMs;
  if (journalSession) {
    inflightRuns.delete(journalSession.runId);
    const parked = streamOut?.parked;
    if (parked) {
      ctx.state.sleeping = {
        wakeAt: parked.wakeAt,
        label: parked.label,
        runId: journalSession.runId,
      };
    }
    const sleeping = ctx.state.sleeping as
      | { readonly wakeAt: number; readonly label: string; readonly runId: string }
      | undefined;
    try {
      // Lease-capable stores make the shared row the wake schedule; the
      // in-process map is only for custom stores without the lease surface.
      if (sleeping && !hasJournalLease(state.activeJournal().store)) {
        sleepingRuns.set(sleeping.runId, {
          flow: flowDef,
          input: ctx.input,
          wakeAt: sleeping.wakeAt,
        });
      } else if (!sleeping && isTerminalFailure(result)) {
        const terminalErr = result.failure ?? result.ctx.error;
        const lost =
          isLostJournalLease(terminalErr) ||
          isJournalLeaseBusy(terminalErr) ||
          (terminalErr != null &&
            typeof terminalErr === "object" &&
            "error" in terminalErr &&
            (terminalErr as { error?: { code?: string } }).error?.code === "JournalLeaseBusy");
        if (!lost) {
          await runCompensationPhase({
            flow: flowDef,
            input: ctx.input,
            session: journalSession,
            fx,
            error: terminalErr,
          });
        }
      } else if (parked && sleeping) {
        await journalSession.commit("sleeping", { wakeAt: sleeping.wakeAt });
      } else if (!sleeping) {
        await journalSession.commit("completed", {
          output: streamOut ? { streamed: true } : result.output,
        });
      }
    } catch (err) {
      // Another instance holds the run now and finishes it. The work of
      // this request ran, so its answer stands.
      if (!isLostJournalLease(err)) throw err;
      console.warn(JSON.stringify({ event: "journal.lease.lost", runId: journalSession.runId }));
    }
  }

  const runsRuntime = booted?.runs ?? (isRunsRuntimeLike(options.runs) ? options.runs : undefined);
  if (runsRuntime) {
    const archiveCleartext = archiveFromInput(ctx.input, options.archiveInputFields);
    const replayInput = redactArchivedFields(ctx.input, options.archiveInputFields);
    const recordFailure =
      result.failure ??
      (isTerminalFailure(result) ? failureFromUnknown(result.ctx.error) : undefined);
    await runsRuntime.record(
      {
        flow: flowDef,
        trigger,
        fx,
        ledger,
        telemetry,
        startedAt,
        endedAt: recordEndedAt,
        durationMs: recordDurationMs,
        failure: recordFailure,
        id: runId,
        input: replayInput,
        ...(result.output !== undefined && !recordFailure
          ? { output: streamOut ? { streamed: true } : result.output }
          : {}),
        ...(parentId !== undefined ? { parentId } : {}),
        ...(trigger.kind === "http" && extras?.request
          ? { http: captureHttpFrame(extras.request, result.response) }
          : {}),
      },
      archiveCleartext,
    );
  }
}
