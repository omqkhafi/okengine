/**
 * Signal list, replay and dead-letter flows with their contracts.
 *
 * @module
 */

import { z } from "zod";
import { fail, flow } from "../../../kernel/index.ts";
import { isoAt } from "../iso-at.ts";
import type { ConsoleState } from "../state.ts";

const SignalEndpointOut = z.object({
  flowId: z.string(),
  durable: z.boolean(),
  external: z.boolean(),
  peakTier: z.enum(["none", "reads", "writes", "emits", "external", "capabilities"]),
});

const DeadLetterOut = z.object({
  id: z.string(),
  signal: z.string(),
  payload: z.unknown(),
  delivery: z.enum(["once", "broadcast", "live"]),
  attempts: z.number(),
  failures: z.array(
    z.object({
      code: z.string(),
      message: z.string(),
      at: z.number(),
      attempt: z.number(),
    }),
  ),
  createdAt: z.number(),
  availableAt: z.number(),
  status: z.literal("dead"),
  causeRunId: z.string().optional(),
  causeFlow: z.string().optional(),
});

export const SignalsListOut = z.object({
  signals: z.array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
      delivery: z.enum(["once", "broadcast", "live"]),
      retries: z.number(),
      deadLetterEnabled: z.boolean(),
      orphaned: z.boolean(),
      pending: z.number(),
      inflight: z.number(),
      dead: z.number(),
      delivered: z.number(),
      outboxLagMs: z.number().nullable(),
      connections: z.number(),
      throughputPerSec: z.number(),
      schema: z.unknown().optional(),
      subscribers: z.array(
        z.object({
          id: z.string(),
          lag: z.number(),
          errorCount: z.number(),
        }),
      ),
      recentLive: z.array(z.unknown()),
      deadLetters: z.array(DeadLetterOut),
      producers: z.array(SignalEndpointOut),
      consumers: z.array(SignalEndpointOut),
      consumersDurable: z.boolean().nullable(),
    }),
  ),
});

export const SignalsReplayIn = z.object({
  signal: z.string().min(1),
  messageIds: z.array(z.string()).optional(),
  subscriberId: z.string().optional(),
  ratePerSec: z.number().min(1).max(1_000).default(10),
  dryRun: z.boolean(),
  payloads: z.record(z.string(), z.unknown()).optional(),
  /** Typed confirmation phrase for irreversible production replay. */
  confirmation: z.string().optional(),
  /** Recorded reason for irreversible production replay. */
  reason: z.string().optional(),
});

export const SignalsReplayOut = z.object({
  ok: z.literal(true),
  attempted: z.number(),
  succeeded: z.number(),
  failed: z.number(),
  dryRun: z.boolean(),
  results: z.array(
    z.object({
      id: z.string(),
      ok: z.boolean(),
      error: z.object({ code: z.string(), message: z.string() }).optional(),
    }),
  ),
  wouldHaveFired: z.array(
    z.object({
      kind: z.enum(["send", "ask", "embed", "fetch"]),
      resource: z.string(),
      messageId: z.string().optional(),
    }),
  ),
  at: z.string(),
});

export const SignalsDiscardIn = z.object({
  signal: z.string().min(1),
  messageIds: z.array(z.string()).min(1),
  confirmation: z.string().optional(),
  reason: z.string().optional(),
});

export const SignalsDiscardOut = z.object({
  ok: z.literal(true),
  discarded: z.number(),
  at: z.string(),
});

export const SignalNotFound = z.object({ signal: z.string() });

export const DryRunUnsafe = z.object({
  signal: z.string().optional(),
  ref: z.string().optional(),
  reason: z.string(),
});

export function createSignalsList(state: ConsoleState) {
  return flow("console.signals.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const signals = await state.listSignals();
      return { signals: [...signals] };
    },
  });
}

export function createSignalsReplay(state: ConsoleState) {
  return flow("console.signals.replay", {
    plane: "operator",
    do: async (input: z.infer<typeof SignalsReplayIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return runSignalReplay(state, fx, { ...input, dryRun: false });
    },
  });
}

export function createSignalsDryRunReplay(state: ConsoleState) {
  return flow("console.signals.dryRunReplay", {
    plane: "operator",
    do: async (input: Omit<z.infer<typeof SignalsReplayIn>, "dryRun">, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return runSignalReplay(state, fx, { ...input, dryRun: true });
    },
  });
}

export function createSignalsDiscard(state: ConsoleState) {
  return flow("console.signals.discard", {
    plane: "operator",
    do: async (input: z.infer<typeof SignalsDiscardIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const rows = await state.listSignals();
      const row = rows.find((s) => s.name === input.signal);
      if (!row) return fail("SignalNotFound", { signal: input.signal });

      const irreversible = state.production && row.consumers.some((c) => c.external || !c.durable);
      if (irreversible) {
        if (input.confirmation !== "DISCARD" || (input.reason?.trim().length ?? 0) < 3) {
          return fail("ConfirmRequired", {
            phrase: "DISCARD" as const,
            reason: "discarding dead letters requires typed confirmation",
          });
        }
      }

      const result = await state.discardSignals({
        signal: input.signal,
        messageIds: input.messageIds,
      });
      fx.log.info("console.signals.discard", {
        operatorId: fx.operator.id,
        signal: input.signal,
        discarded: result.discarded,
        reason: input.reason,
      });
      return {
        ok: true as const,
        discarded: result.discarded,
        at: isoAt(state.now()),
      };
    },
  });
}

async function runSignalReplay(
  state: ConsoleState,
  fx: {
    operator: { id: string | null };
    log: { info: (m: string, data?: Record<string, unknown>) => void };
  },
  input: z.infer<typeof SignalsReplayIn>,
) {
  const rows = await state.listSignals();
  const row = rows.find((s) => s.name === input.signal);
  if (!row) return fail("SignalNotFound", { signal: input.signal });

  if (input.dryRun) {
    // Same refusal spirit as Traces: if we cannot offer a safe stubbed
    // dry run for this consumer shape, refuse rather than risk a side effect.
    const safety = dryRunSafety(row);
    if (!safety.ok) {
      return fail("DryRunUnsafe", {
        signal: input.signal,
        reason: safety.reason,
      });
    }
  } else {
    const retriggersExternal =
      state.production && row.consumers.some((c) => c.external) && row.consumersDurable !== true;
    if (retriggersExternal) {
      if (input.confirmation !== "REPLAY" || (input.reason?.trim().length ?? 0) < 3) {
        return fail("ConfirmRequired", {
          phrase: "REPLAY" as const,
          reason: "replay re-triggers an external effect; typed confirmation required",
        });
      }
    }
  }

  const result = await state.replaySignals({
    signal: input.signal,
    messageIds: input.messageIds,
    subscriberId: input.subscriberId,
    ratePerSec: input.ratePerSec,
    dryRun: input.dryRun,
    payloads: input.payloads,
  });
  if (result.refused) {
    return fail("DryRunUnsafe", {
      signal: input.signal,
      reason: result.refused.reason,
    });
  }
  fx.log.info(input.dryRun ? "console.signals.dryRunReplay" : "console.signals.replay", {
    operatorId: fx.operator.id,
    signal: input.signal,
    attempted: result.attempted,
    succeeded: result.succeeded,
    failed: result.failed,
    dryRun: result.dryRun,
    ratePerSec: input.ratePerSec,
    reason: input.reason,
    wouldHaveFired: result.wouldHaveFired.length,
  });
  return {
    ok: true as const,
    attempted: result.attempted,
    succeeded: result.succeeded,
    failed: result.failed,
    dryRun: result.dryRun,
    results: [...result.results],
    wouldHaveFired: [...result.wouldHaveFired],
    at: isoAt(state.now()),
  };
}

/**
 * Whether a dry-run can be offered safely for this signal.
 *
 * Orphaned / unknown consumers cannot be stubbed with confidence — refuse,
 * the same way Traces refuses a live replay when it cannot offer a safe dry run.
 *
 * @param row - Projected signal row
 */
function dryRunSafety(row: {
  readonly orphaned: boolean;
  readonly consumers: ReadonlyArray<{ readonly flowId: string }>;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (row.orphaned) {
    return {
      ok: false,
      reason:
        "Orphaned signal — consumer shape unknown; dry-run refused rather than risk a side effect.",
    };
  }
  if (row.consumers.length === 0) {
    return {
      ok: false,
      reason:
        "No Manifest consumer — dry-run refused rather than invoke an unknown handler unsafely.",
    };
  }
  return { ok: true };
}
