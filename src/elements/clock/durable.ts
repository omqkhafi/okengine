/**
 * Durable flow runner — journals every fx call when `durable: true`.
 *
 * Workflows are not a separate API: an ordinary flow with one option.
 * A process killed between steps resumes at the failed step; the prior
 * step never re-runs (four-applications · Provisions).
 */

import { fxRetry } from "../../kernel/concurrency.ts";
import { failureCodeOf, rebindUndosFromDo, runCompensationPhase } from "../../kernel/compensate.ts";
import type { AnyFlowDef } from "../../kernel/flow.ts";
import { createFxContext, type CreateFxOptions, type Fx } from "../../kernel/fx.ts";
import { isFlowFailure } from "../../kernel/hooks.ts";
import { isJsonStreamResult } from "../../kernel/json-result.ts";
import {
  createJournal,
  isJournalLeaseBusy,
  isJournalSuspend,
  isLostJournalLease,
  JournalLeaseBusy,
  JournalRunFinished,
  type Journal,
  type JournalLeaseOptions,
  type JournalSession,
  type JournalStore,
} from "../../kernel/journal.ts";

/** Outcome of one durable attempt. */
export type DurableResult<O = unknown> =
  | {
      readonly status: "completed";
      readonly runId: string;
      readonly output: O;
    }
  | {
      readonly status: "sleeping";
      readonly runId: string;
      readonly wakeAt: number;
      readonly label: string;
    }
  | {
      readonly status: "failed";
      readonly runId: string;
      readonly error: string;
    };

/** Options for {@link runDurable}. */
export interface RunDurableOptions {
  /** Flow with `durable: true` (or forced via this runner). */
  readonly flow: AnyFlowDef;
  /** Input payload. */
  readonly input?: unknown;
  /** Journal store (memory or file). */
  readonly journalStore: JournalStore;
  /** Resume an existing run id (crash recovery). */
  readonly runId?: string;
  /**
   * Run-level lease (SKIP LOCKED + lazy reclaim when the store supports it).
   * Resume throws `JournalLeaseBusy` when another live instance holds the run.
   */
  readonly lease?: JournalLeaseOptions;
  /** Opt-in app code version. Unset skips the stamp and the check. */
  readonly codeVersion?: string;
  /** Injectable clock. */
  readonly now?: () => number;
  /** Extra fx options (secrets, store runtime, …). */
  readonly fx?: Omit<CreateFxOptions, "flow" | "effects" | "capability" | "now" | "journal">;
}

/**
 * Execute (or resume) a durable flow against a journal.
 *
 * @param options - Flow, input, journal, clock
 */
export async function runDurable<O = unknown>(
  options: RunDurableOptions,
): Promise<DurableResult<O>> {
  const now = options.now ?? (() => Date.now());
  const journal: Journal = createJournal({
    store: options.journalStore,
    now,
    ...(options.lease ? { lease: options.lease } : {}),
    ...(options.codeVersion ? { codeVersion: options.codeVersion } : {}),
  });

  if (options.runId) {
    const existing = await options.journalStore.get(options.runId);
    if (!existing) {
      return {
        status: "failed",
        runId: options.runId,
        error: `journal: run "${options.runId}" not found`,
      };
    }
    if (existing.status === "failed" || existing.status === "completed") {
      return {
        status: "failed",
        runId: existing.id,
        error: existing.error ?? `journal: run is already ${existing.status}`,
      };
    }
    if (existing.wakeAt !== undefined && now() < existing.wakeAt) {
      const sleepEntry = [...existing.entries].reverse().find((e) => e.kind === "sleep");
      return {
        status: "sleeping",
        runId: existing.id,
        wakeAt: existing.wakeAt,
        label: sleepEntry && sleepEntry.kind === "sleep" ? sleepEntry.label : "",
      };
    }
  }

  let session: JournalSession;
  try {
    session = options.runId
      ? // The check above ran without the lease: another instance may have
        // finished the run since.
        await journal.resume(options.runId, { unfinished: true })
      : await journal.start(options.flow.name, options.input);
  } catch (err) {
    if (!(err instanceof JournalRunFinished)) throw err;
    return { status: "failed", runId: err.run.id, error: err.run.error ?? err.message };
  }

  if (session.run.status === "sleeping") {
    session.run.status = "running";
  }

  const { fx } = createFxContext({
    ...options.fx,
    flow: options.flow.name,
    effects: options.flow.effects,
    now,
    journal: session,
    durable: true,
  });

  if (session.run.status === "compensating") {
    if (isLostJournalLease(session.run.error)) throw new JournalLeaseBusy(session.runId);
    await rebindUndosFromDo(options.flow, options.input, fx, session);
    const priorError = session.run.error ?? "Error";
    await runCompensationPhase({
      flow: options.flow,
      input: options.input,
      session,
      fx,
      error: new Error(priorError),
    });
    return {
      status: "failed",
      runId: session.runId,
      error: session.run.error ?? priorError,
    };
  }

  try {
    const run = () => {
      // Same journal session across attempts — rewind so completed steps replay.
      session.rewind();
      return options.flow.do(options.input as never, fx);
    };
    const produced = await (options.flow.retry ? fxRetry(run, options.flow.retry) : run());
    if (isJsonStreamResult(produced)) {
      try {
        for await (const chunk of produced.chunks) {
          void chunk;
        }
      } catch (err) {
        if (isJournalSuspend(err)) {
          return {
            status: "sleeping",
            runId: session.runId,
            wakeAt: err.wakeAt,
            label: err.label,
          };
        }
        throw err;
      }
      const settled = await produced.result;
      await session.commit("completed", { output: settled });
      return {
        status: "completed",
        runId: session.runId,
        output: settled as O,
      };
    }
    const output = produced;
    if (isFlowFailure(output)) {
      if (isLostJournalLease(output)) throw new JournalLeaseBusy(session.runId);
      await runCompensationPhase({
        flow: options.flow,
        input: options.input,
        session,
        fx,
        error: output,
      });
      return {
        status: "failed",
        runId: session.runId,
        error: session.run.error ?? failureCodeOf(output),
      };
    }
    await session.commit("completed", { output });
    return {
      status: "completed",
      runId: session.runId,
      output: output as O,
    };
  } catch (err) {
    if (isJournalSuspend(err)) {
      return {
        status: "sleeping",
        runId: session.runId,
        wakeAt: err.wakeAt,
        label: err.label,
      };
    }
    if (isLostJournalLease(err) || isJournalLeaseBusy(err)) {
      throw isJournalLeaseBusy(err) ? err : new JournalLeaseBusy(session.runId);
    }
    await runCompensationPhase({
      flow: options.flow,
      input: options.input,
      session,
      fx,
      error: err,
    });
    return {
      status: "failed",
      runId: session.runId,
      error: session.run.error ?? failureCodeOf(err),
    };
  }
}

/**
 * Bind a journal session onto an existing {@link Fx} factory path —
 * re-exported type helper for tests that build fx directly.
 */
export type { JournalSession, Fx };
