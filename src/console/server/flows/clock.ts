/**
 * Clock and instance flows with their contracts.
 *
 * @module
 */

import { z } from "zod";
import { fail, flow } from "../../../kernel/index.ts";
import { ClockResourceNotFoundError, ScheduleNotOverridableError } from "../clock.ts";
import { JournalLeaseBusy } from "../../../kernel/journal.ts";
import { isoAt } from "../iso-at.ts";
import type { ConsoleState } from "../state.ts";

export const ClockNotFound = z.object({
  kind: z.enum(["cron", "run"]),
  id: z.string(),
});

export const ScheduleNotOverridable = z.object({ name: z.string() });

export const ClockRunBusy = z.object({ runId: z.string() });

const CronHealthOut = z.object({
  driftMs: z.number().nullable(),
  overdue: z.boolean(),
  missedRuns: z.number(),
  catchUp: z.literal("one"),
  leaderInstanceId: z.string().optional(),
  leaderLeaseUntil: z.number().optional(),
});

const ClockCronOut = z.object({
  name: z.string(),
  description: z.string().optional(),
  status: z.enum(["active", "paused", "orphaned"]),
  timezone: z.string(),
  overridable: z.boolean(),
  declaredCron: z.string().optional(),
  declaredEvery: z.string().optional(),
  effectiveCron: z.string().optional(),
  effectiveEvery: z.string().optional(),
  lastRunAt: z.number().optional(),
  nextRunAt: z.number().optional(),
  health: CronHealthOut,
  dstAmbiguity: z
    .object({
      kind: z.enum(["gap", "overlap"]),
      reason: z.string(),
      on: z.string(),
      localTime: z.string(),
    })
    .nullable(),
  external: z.boolean(),
  flowIds: z.array(z.string()),
});

const WaitingOnOut = z.object({
  runId: z.string(),
  flow: z.string(),
  label: z.string(),
  wakeAt: z.number(),
  wakeInMs: z.number(),
  step: z.string().nullable(),
});

export const ClockListOut = z.object({
  now: z.number(),
  crons: z.array(ClockCronOut),
  waitingOn: z.array(WaitingOnOut),
  waitingOnCounts: z.array(z.object({ label: z.string(), count: z.number() })),
  timeline: z.array(
    z.object({
      at: z.number(),
      kind: z.enum(["cron", "wake"]),
      name: z.string(),
      meta: z.string().optional(),
    }),
  ),
});

const InstanceClockLeaseOut = z.object({
  name: z.string(),
  leaseUntil: z.number(),
});

const InstanceJournalLeaseOut = z.object({
  runId: z.string(),
  flow: z.string(),
  leaseUntil: z.number(),
});

const InstanceDetailOut = z.object({
  id: z.string(),
  startedAt: z.number(),
  heartbeatAt: z.number(),
  leaseExpiresAt: z.number(),
  env: z.enum(["dev", "test", "prod"]),
  pid: z.number().optional(),
  clock: z.array(InstanceClockLeaseOut),
  journal: z.array(InstanceJournalLeaseOut),
});

export const InstancesListOut = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("empty") }),
  z.object({
    kind: z.literal("fleet"),
    now: z.number(),
    alive: z.number(),
    instances: z.array(InstanceDetailOut),
  }),
]);

export const ClockRunNowIn = z.object({
  name: z.string().min(1),
  confirmation: z.string().optional(),
  reason: z.string().optional(),
});

export const ClockRunNowOut = z.object({
  ok: z.literal(true),
  name: z.string(),
  ran: z.boolean(),
  at: z.string(),
});

export const ClockPauseIn = z.object({ name: z.string().min(1) });

export const ClockPauseOut = z.object({
  ok: z.literal(true),
  name: z.string(),
  status: z.string(),
  at: z.string(),
});

export const ClockEditIn = z.object({
  name: z.string().min(1),
  cron: z.string().optional(),
  every: z.string().optional(),
});

export const ClockEditOut = z.object({
  ok: z.literal(true),
  name: z.string(),
  effectiveCron: z.string().optional(),
  effectiveEvery: z.string().optional(),
  at: z.string(),
});

export const ClockWakeEarlyIn = z.object({ runId: z.string().min(1) });

export const ClockWakeEarlyOut = z.object({
  ok: z.literal(true),
  runId: z.string(),
  wakeAt: z.number(),
  resumed: z.boolean(),
  at: z.string(),
});

export function createClockList(state: ConsoleState) {
  return flow("console.clock.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return state.listClocks();
    },
  });
}

export function createInstancesList(state: ConsoleState) {
  return flow("console.instances.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return state.listInstances();
    },
  });
}

export function createClockRunNow(state: ConsoleState) {
  return flow("console.clock.runNow", {
    plane: "operator",
    do: async (input: z.infer<typeof ClockRunNowIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const list = await state.listClocks();
      const cron = list.crons.find((c) => c.name === input.name);
      if (!cron) {
        return fail("ClockNotFound", { kind: "cron" as const, id: input.name });
      }
      if (state.production && cron.external) {
        if (input.confirmation !== "RUN" || !input.reason || input.reason.length < 3) {
          return fail("ConfirmRequired", {
            phrase: "RUN" as const,
            reason: "Type RUN and provide a reason — this cron has an external effect",
          });
        }
      }
      try {
        const result = await state.runCronNow(input.name);
        fx.log.info("console.clock.runNow", {
          operatorId: fx.operator.id,
          name: input.name,
          ran: result.ran,
          reason: input.reason,
        });
        return {
          ok: true as const,
          name: input.name,
          ran: result.ran,
          at: isoAt(state.now()),
        };
      } catch (err) {
        if (err instanceof ClockResourceNotFoundError) {
          return fail("ClockNotFound", { kind: err.kind, id: err.id });
        }
        throw err;
      }
    },
  });
}

export function createClockPause(state: ConsoleState) {
  return flow("console.clock.pause", {
    plane: "operator",
    do: async (input: z.infer<typeof ClockPauseIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      try {
        const result = await state.pauseCron(input.name);
        fx.log.info("console.clock.pause", {
          operatorId: fx.operator.id,
          name: result.name,
        });
        return {
          ok: true as const,
          name: result.name,
          status: result.status,
          at: isoAt(state.now()),
        };
      } catch (err) {
        if (err instanceof ClockResourceNotFoundError) {
          return fail("ClockNotFound", { kind: err.kind, id: err.id });
        }
        throw err;
      }
    },
  });
}

export function createClockEditSchedule(state: ConsoleState) {
  return flow("console.clock.editSchedule", {
    plane: "operator",
    do: async (input: z.infer<typeof ClockEditIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      try {
        const result = await state.editSchedule({
          name: input.name,
          cron: input.cron,
          every: input.every,
        });
        fx.log.info("console.clock.editSchedule", {
          operatorId: fx.operator.id,
          name: result.name,
        });
        return {
          ok: true as const,
          name: result.name,
          effectiveCron: result.effectiveCron,
          effectiveEvery: result.effectiveEvery,
          at: isoAt(state.now()),
        };
      } catch (err) {
        if (err instanceof ScheduleNotOverridableError) {
          return fail("ScheduleNotOverridable", { name: err.cronName });
        }
        if (err instanceof ClockResourceNotFoundError) {
          return fail("ClockNotFound", { kind: err.kind, id: err.id });
        }
        throw err;
      }
    },
  });
}

export function createClockWakeEarly(state: ConsoleState) {
  return flow("console.clock.wakeEarly", {
    plane: "operator",
    do: async (input: z.infer<typeof ClockWakeEarlyIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      try {
        const result = await state.wakeEarly(input.runId);
        fx.log.info("console.clock.wakeEarly", {
          operatorId: fx.operator.id,
          runId: result.runId,
          resumed: result.resumed,
        });
        return {
          ok: true as const,
          runId: result.runId,
          wakeAt: result.wakeAt,
          resumed: result.resumed,
          at: isoAt(state.now()),
        };
      } catch (err) {
        if (err instanceof ClockResourceNotFoundError) {
          return fail("ClockNotFound", { kind: err.kind, id: err.id });
        }
        if (err instanceof JournalLeaseBusy) {
          return fail("ClockRunBusy", { runId: err.runId });
        }
        throw err;
      }
    },
  });
}
