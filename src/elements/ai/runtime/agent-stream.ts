/**
 * Streamed agent runs as AG-UI events.
 *
 * @module
 */

import { currentAbortSignal } from "../../../kernel/abort-scope.ts";
import { isJournalSuspend } from "../../../kernel/journal-suspend.ts";
import { AiDurableRequiredError } from "../approval.ts";
import { createEventQueue, type AgentEventEmit, type AgUiEvent } from "../events.ts";
import { newId } from "../../../kernel/new-id.ts";
import { loadSseId } from "../runtime-load.ts";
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
import { type AgentRunRecord, type AiAgentRunOptions } from "./types.ts";

/**
 * Run an agent and yield AG-UI events.
 *
 * @param ctx - Runtime state
 * @param agent - Agent name
 * @param runOpts - Message + auth context
 */
export function streamAgentRun(
  ctx: AiRuntimeContext,
  agent: string,
  runOpts: AiAgentRunOptions,
): AsyncIterable<AgUiEvent> & { readonly result: Promise<unknown> } {
  const { agents, models, eventLog, agentRuns, now, noteAppendFailure, clientFor } = ctx;
  const queue = createEventQueue();
  const signal = currentAbortSignal();
  const threadId = runOpts.threadId ?? newId();
  let skipLoggedStart = false;
  let runId = runOpts.runId ?? "";
  let appendChain: Promise<unknown> = Promise.resolve();
  const emit: AgentEventEmit = (event) => {
    if (!runOpts.journal) {
      queue.emit(event);
      return;
    }
    if (skipLoggedStart && event.type === "RUN_STARTED") {
      queue.emit(event);
      return;
    }
    appendChain = appendChain.then(async () => {
      let seq: number | undefined;
      try {
        seq = await eventLog.append(runId, event, now());
      } catch (err) {
        noteAppendFailure(runId, agent, agentMessageLabel(runOpts), err);
      }
      queue.emit(seq !== undefined ? loadSseId().withSseId(event, String(seq)) : event);
    });
  };
  let resolveResult: (value: unknown) => void = () => undefined;
  let rejectResult: (err: unknown) => void = () => undefined;
  const result = new Promise<unknown>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // HTTP drains the iterator and may never await `result`.
  void result.catch(() => undefined);
  void (async () => {
    let closed = false;
    const close = (err?: unknown): void => {
      if (closed) return;
      closed = true;
      queue.finish(err);
    };
    try {
      if (runOpts.journal) {
        runId = await allocateAgentRunId(agent, runOpts);
        runOpts.onRunId?.(runId);
        await eventLog.open(agentLogHeader(runId, threadId, agent, runOpts));
        const prior = await eventLog.read(runId, 0);
        skipLoggedStart = prior.some((row) => row.event.type === "RUN_STARTED");
      } else {
        runId = runOpts.runId ?? newId();
        runOpts.onRunId?.(runId);
      }
      emit({ type: "RUN_STARTED", threadId, runId });
      const decl = agents.get(agent);
      if (!decl) throw new Error(`ai: unknown agent "${agent}"`);
      const maxSteps = decl.maxSteps ?? AI_DEFAULT_MAX_STEPS;
      const modelName = decl.model ?? [...models.keys()][0] ?? "mock";
      const client = await clientFor(modelName);
      const started = now();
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
        emit,
        signal,
        threadId,
        ...(runOpts.journal !== undefined ? { journal: runOpts.journal } : {}),
        ...(runOpts.flow !== undefined ? { flow: runOpts.flow } : {}),
        ...(runOpts.tenantId !== undefined ? { tenantId: runOpts.tenantId } : {}),
        ...(decl.approvals !== undefined ? { approvals: decl.approvals } : {}),
      });
      const record: AgentRunRecord = {
        id: runId,
        agent,
        message: agentMessageLabel(runOpts),
        ...(runOpts.parentRunId !== undefined ? { parentRunId: runOpts.parentRunId } : {}),
        ok: loop.stopReason === "completed" && loop.denials.length === 0,
        stopReason: loop.stopReason,
        steps: loop.steps,
        trail: loop.trail,
        denials: loop.denials,
        output: loop.output,
        at: started,
        cost: loop.cost,
      };
      pushObservability(agentRuns, record);
      const usage = tokenFields(loop);
      const settled = {
        ok: record.ok,
        stopReason: record.stopReason,
        steps: record.steps,
        denials: record.denials,
        trail: record.trail,
        output: record.output,
        cost: record.cost,
        ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      };
      resolveResult(settled);
      await appendChain;
      emit({
        type: "RUN_FINISHED",
        threadId,
        runId,
        result: { cost: loop.cost, stopReason: loop.stopReason, output: loop.output },
        ...(usage.inputTokens !== undefined || usage.outputTokens !== undefined
          ? { usage: [usage] }
          : {}),
      });
      await appendChain;
      close();
    } catch (err) {
      if (isJournalSuspend(err)) {
        await appendChain;
        rejectResult(err);
        close(err);
        return;
      }
      if (err instanceof AiDurableRequiredError) {
        emit({
          type: "RUN_ERROR",
          message: err.message,
          code: err.name,
        });
        await appendChain;
        rejectResult(err);
        close();
        return;
      }
      if (err instanceof AgentLoopHalt) {
        const message = err.cause instanceof Error ? err.cause.message : String(err.cause);
        pushObservability(agentRuns, {
          id: runId,
          agent,
          message: agentMessageLabel(runOpts),
          ok: false,
          stopReason: err.stopReason,
          ...(err.stopReason === "error" ? { error: message } : {}),
          steps: err.steps,
          trail: err.trail,
          denials: err.denials,
          output: err.output,
          at: now(),
          cost: err.cost,
        });
        if (err.stopReason === "error") {
          const settled = {
            ok: false,
            stopReason: err.stopReason,
            error: message,
            steps: err.steps,
            denials: err.denials,
            trail: err.trail,
            output: err.output,
            cost: err.cost,
          };
          resolveResult(settled);
          await appendChain;
          emit({
            type: "RUN_FINISHED",
            threadId,
            runId,
            result: {
              cost: err.cost,
              stopReason: "error",
              output: err.output,
              error: message,
            },
          });
          await appendChain;
          close();
          return;
        }
      }
      const message = err instanceof Error ? err.message : String(err);
      rejectResult(err);
      emit({
        type: "RUN_ERROR",
        message,
        ...(err instanceof Error && err.name !== "Error" ? { code: err.name } : {}),
      });
      await appendChain;
      close();
    } finally {
      try {
        await appendChain;
      } catch (err) {
        noteAppendFailure(runId, agent, agentMessageLabel(runOpts), err);
      }
      if (!closed) {
        queue.emit({ type: "RUN_ERROR", message: "agent run ended" });
        close();
      }
    }
  })();
  return Object.assign(queue.events, { result });
}
