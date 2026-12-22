/**
 * `fx.run`: one bounded agent run and its follow log.
 *
 * @module
 */

import { currentAbortSignal } from "../../../kernel/abort-scope.ts";
import { type AgUiEvent } from "../events.ts";
import { loadOkid } from "../runtime-load.ts";
import {
  AI_DEFAULT_MAX_STEPS,
  AgentLoopHalt,
  agentLogHeader,
  agentMessageLabel,
  agentMessages,
  allocateAgentRunId,
  pushObservability,
  tokenFields,
} from "./helpers.ts";
import { type AiRuntimeContext } from "./context.ts";
import { toolLoop } from "./tool-loop.ts";
import {
  type AgentDenial,
  type AgentRunRecord,
  type AgentStopReason,
  type AgentToolStep,
  type AiAgentRunOptions,
  type AiRuntime,
} from "./types.ts";

/**
 * Run a bounded agent; tool calls that fail gates are denied + recorded.
 *
 * @param ctx - Runtime state
 * @param agent - Agent name
 * @param runOpts - Message + auth context
 */
export async function runAgentOnce(
  ctx: AiRuntimeContext,
  agent: string,
  runOpts: AiAgentRunOptions,
): ReturnType<AiRuntime["runAgent"]> {
  const { agents, models, eventLog, agentRuns, now, noteAppendFailure, clientFor } = ctx;
  const decl = agents.get(agent);
  if (!decl) throw new Error(`ai: unknown agent "${agent}"`);
  const maxSteps = decl.maxSteps ?? AI_DEFAULT_MAX_STEPS;
  const modelName = decl.model ?? [...models.keys()][0] ?? "mock";
  const client = await clientFor(modelName);
  const started = now();
  const runId = await allocateAgentRunId(agent, runOpts);
  runOpts.onRunId?.(runId);
  const threadId = runOpts.threadId ?? loadOkid().okid();
  const logHeader = agentLogHeader(runId, threadId, agent, runOpts);
  const safeAppend = async (event: AgUiEvent): Promise<void> => {
    try {
      await eventLog.append(runId, event, now());
    } catch (err) {
      noteAppendFailure(runId, agent, agentMessageLabel(runOpts), err);
    }
  };
  if (runOpts.journal) {
    await eventLog.open(logHeader);
    await safeAppend({ type: "RUN_STARTED", threadId, runId });
  }

  const remember = (partial: {
    readonly ok: boolean;
    readonly stopReason: AgentStopReason;
    readonly steps: number;
    readonly trail: readonly AgentToolStep[];
    readonly denials: readonly AgentDenial[];
    readonly output: unknown;
    readonly cost: number;
    readonly error?: string;
  }) => {
    const record: AgentRunRecord = {
      id: runId,
      agent,
      message: agentMessageLabel(runOpts),
      ...(runOpts.parentRunId !== undefined ? { parentRunId: runOpts.parentRunId } : {}),
      ok: partial.ok,
      stopReason: partial.stopReason,
      ...(partial.error !== undefined ? { error: partial.error } : {}),
      steps: partial.steps,
      trail: partial.trail,
      denials: partial.denials,
      output: partial.output,
      at: started,
      finishedAt: now(),
      threadId,
      cost: partial.cost,
      ...(loopTokens.inputTokens !== undefined ? { inputTokens: loopTokens.inputTokens } : {}),
      ...(loopTokens.outputTokens !== undefined ? { outputTokens: loopTokens.outputTokens } : {}),
    };
    pushObservability(agentRuns, record);
    return {
      runId,
      ok: record.ok,
      stopReason: record.stopReason,
      steps: record.steps,
      denials: record.denials,
      trail: record.trail,
      output: record.output,
      cost: record.cost,
      ...(loopTokens.inputTokens !== undefined ? { inputTokens: loopTokens.inputTokens } : {}),
      ...(loopTokens.outputTokens !== undefined ? { outputTokens: loopTokens.outputTokens } : {}),
    };
  };
  let loopTokens: { inputTokens?: number; outputTokens?: number } = {};
  let appendChain: Promise<unknown> = Promise.resolve();

  try {
    const loop = await toolLoop(ctx, {
      client,
      modelName,
      messages: agentMessages(runOpts),
      tools: decl.tools,
      maxSteps,
      ...(runOpts.maxCostPerRun !== undefined
        ? { maxCostPerRun: runOpts.maxCostPerRun }
        : decl.budget?.maxCostPerRun !== undefined
          ? { maxCostPerRun: decl.budget.maxCostPerRun }
          : {}),
      agentLabel: agent,
      runId,
      depth: runOpts.depth ?? 1,
      ...(runOpts.recordCall !== undefined ? { recordCall: runOpts.recordCall } : {}),
      callTool: runOpts.callTool,
      auth: runOpts.auth,
      operator: runOpts.operator,
      meta: runOpts.meta,
      signal: currentAbortSignal(),
      threadId,
      ...(runOpts.journal !== undefined
        ? {
            emit: (event: AgUiEvent) => {
              appendChain = appendChain.then(() => safeAppend(event));
            },
          }
        : {}),
      ...(runOpts.journal !== undefined ? { journal: runOpts.journal } : {}),
      ...(runOpts.flow !== undefined ? { flow: runOpts.flow } : {}),
      ...(runOpts.tenantId !== undefined ? { tenantId: runOpts.tenantId } : {}),
      ...(decl.approvals !== undefined ? { approvals: decl.approvals } : {}),
    });
    await appendChain;
    loopTokens = tokenFields(loop);
    const settled = remember({
      ok: loop.stopReason === "completed" && loop.denials.length === 0,
      stopReason: loop.stopReason,
      steps: loop.steps,
      trail: loop.trail,
      denials: loop.denials,
      output: loop.output,
      cost: loop.cost,
    });
    if (runOpts.journal) {
      await safeAppend({
        type: "RUN_FINISHED",
        threadId,
        runId,
        result: { cost: loop.cost, stopReason: loop.stopReason, output: loop.output },
        ...(loopTokens.inputTokens !== undefined || loopTokens.outputTokens !== undefined
          ? { usage: [tokenFields(loopTokens)] }
          : {}),
      });
    }
    return settled;
  } catch (err) {
    if (err instanceof AgentLoopHalt) {
      const result = remember({
        ok: false,
        stopReason: err.stopReason,
        steps: err.steps,
        trail: err.trail,
        denials: err.denials,
        output: err.output,
        cost: err.cost,
        ...(err.stopReason === "error"
          ? { error: err.cause instanceof Error ? err.cause.message : String(err.cause) }
          : {}),
      });
      if (err.stopReason === "aborted" || err.stopReason === "error") {
        if (runOpts.journal) {
          const cause = err.cause instanceof Error ? err.cause : undefined;
          await safeAppend({
            type: "RUN_ERROR",
            message: cause?.message ?? String(err.cause),
            ...(cause && cause.name !== "Error" ? { code: cause.name } : {}),
          });
        }
        throw err.cause;
      }
      if (runOpts.journal) {
        await safeAppend({
          type: "RUN_FINISHED",
          threadId,
          runId,
          result: {
            cost: err.cost,
            stopReason: err.stopReason,
            output: err.output,
          },
          ...(loopTokens.inputTokens !== undefined || loopTokens.outputTokens !== undefined
            ? { usage: [tokenFields(loopTokens)] }
            : {}),
        });
      }
      return result;
    }
    if (runOpts.journal) {
      const error = err instanceof Error ? err : undefined;
      await safeAppend({
        type: "RUN_ERROR",
        message: error?.message ?? String(err),
        ...(error && error.name !== "Error" ? { code: error.name } : {}),
      });
    }
    throw err;
  }
}
