/**
 * The bounded model / tool loop shared by ask, streamAsk and agent runs.
 *
 * @module
 */

import { type AiMessage, type AiModelClient } from "../../../drivers/ai-types.ts";
import { type JournalSession } from "../../../kernel/journal.ts";
import { isJournalSuspend } from "../../../kernel/journal-suspend.ts";
import { mcpModelToolName, parseMcpToolRef } from "../../../manifest/mcp-ref.ts";
import { type GatePolicyContext } from "../../gate/declare.ts";
import { AiDurableRequiredError } from "../approval.ts";
import { type AiAgentDecl } from "../declare.ts";
import { emitAssistantText, type AgentEventEmit } from "../events.ts";
import { loadStreamTurn } from "../runtime-load.ts";
import { AgentLoopHalt, addUsageTokens, tokenFields } from "./helpers.ts";
import { type AiRuntimeContext } from "./context.ts";
import { dispatchTool } from "./dispatch-tool.ts";
import { type AgentDenial, type AgentStopReason, type AgentToolStep } from "./types.ts";

/**
 * Run model turns and tool calls until the model stops or a bound is hit.
 *
 * @param ctx - Runtime state
 * @param opts - Client, messages, tools and bounds
 */
export async function toolLoop(
  ctx: AiRuntimeContext,
  opts: {
    readonly client: AiModelClient;
    readonly modelName: string;
    readonly messages: AiMessage[];
    readonly tools: readonly string[];
    readonly maxSteps: number;
    /** Stop before the next model call once accumulated cost reaches this cap. */
    readonly maxCostPerRun?: number;
    readonly agentLabel: string;
    readonly responseFormat?: unknown;
    readonly signal?: AbortSignal;
    readonly callTool?: (name: string, input: unknown) => Promise<unknown>;
    readonly auth?: GatePolicyContext["auth"];
    readonly operator?: GatePolicyContext["operator"];
    readonly meta?: GatePolicyContext["meta"];
    readonly emit?: AgentEventEmit;
    readonly journal?: JournalSession;
    readonly flow?: string;
    readonly tenantId?: string | null;
    readonly approvals?: AiAgentDecl["approvals"];
    readonly runId?: string;
    readonly threadId?: string;
    readonly depth?: number;
    readonly recordCall?: (name: string, runId?: string) => void | Promise<void>;
  },
): Promise<{
  readonly output: unknown;
  readonly text: string;
  readonly raw: unknown;
  readonly lastToolResult: unknown;
  readonly trail: AgentToolStep[];
  readonly denials: AgentDenial[];
  readonly steps: number;
  readonly cost: number;
  readonly budgetExceeded: boolean;
  readonly stopReason: AgentStopReason;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}> {
  const { toolDefsFor, wireModel, egress } = ctx;
  const messages = [...opts.messages];
  const defs = await toolDefsFor(opts.tools);
  const allowed = new Set(opts.tools);
  for (const name of opts.tools) {
    const mcp = parseMcpToolRef(name);
    if (mcp) allowed.add(mcpModelToolName(mcp.server, mcp.tool));
  }
  const trail: AgentToolStep[] = [];
  const runDenials: AgentDenial[] = [];
  let steps = 0;
  let cost = 0;
  let budgetExceeded = false;
  let stopReason: AgentStopReason = "max_steps";
  const tokens: { inputTokens?: number; outputTokens?: number } = {};
  let lastText = "";
  let lastRaw: unknown = {};
  let lastToolResult: unknown;
  let messageSeq = 0;

  const capHit = (): boolean => opts.maxCostPerRun !== undefined && cost >= opts.maxCostPerRun;

  const finish = () => ({
    output: lastToolResult !== undefined ? lastToolResult : lastRaw,
    text: lastText,
    raw: lastRaw,
    lastToolResult,
    trail,
    denials: runDenials,
    steps,
    cost,
    budgetExceeded,
    stopReason,
    ...tokenFields(tokens),
  });

  const providerModel = wireModel(opts.modelName, opts.client);
  while (steps < opts.maxSteps) {
    if (opts.signal?.aborted) {
      stopReason = "aborted";
      throw new AgentLoopHalt("aborted", new Error("aborted"), {
        trail,
        denials: runDenials,
        steps,
        cost,
        output: lastToolResult !== undefined ? lastToolResult : lastRaw,
      });
    }
    if (capHit()) {
      budgetExceeded = true;
      stopReason = "budget";
      return finish();
    }
    const stepName = `step-${steps + 1}`;
    opts.emit?.({ type: "STEP_STARTED", stepName });
    let result: Awaited<ReturnType<AiModelClient["complete"]>>;
    let streamedLive = false;
    let executed = false;
    try {
      const produce = async () => {
        executed = true;
        const turn = await loadStreamTurn().readModelTurn(
          opts.client,
          {
            model: providerModel,
            messages,
            tools: defs.length > 0 ? defs : undefined,
            responseFormat: opts.responseFormat,
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          },
          opts.emit,
          () => `m-${++messageSeq}`,
        );
        streamedLive = turn.streamed;
        return turn.result;
      };
      result = opts.journal
        ? await opts.journal.effect("ask", `${opts.agentLabel}:${steps}`, produce)
        : await produce();
    } catch (err) {
      if (err instanceof AgentLoopHalt) throw err;
      if (err instanceof Error && err.name === "AbortError") {
        throw new AgentLoopHalt("aborted", err, {
          trail,
          denials: runDenials,
          steps,
          cost,
          output: lastToolResult !== undefined ? lastToolResult : lastRaw,
        });
      }
      throw err;
    }
    if (result.external !== undefined) {
      egress.lastExternal = result.external;
    }
    cost += result.usage?.cost ?? 0;
    addUsageTokens(tokens, result.usage);
    lastText = result.text;
    lastRaw = result.raw !== undefined ? result.raw : result.text;
    const replayed = opts.journal !== undefined && !executed;
    const messageId = streamedLive || replayed ? "" : `m-${++messageSeq}`;
    const emittedText =
      streamedLive || replayed
        ? false
        : emitAssistantText(opts.emit ?? (() => undefined), messageId, result.text);
    if (capHit()) {
      budgetExceeded = true;
      stopReason = "budget";
      opts.emit?.({ type: "STEP_FINISHED", stepName });
      return finish();
    }

    const toolCalls = result.toolCalls;
    if (!toolCalls || toolCalls.length === 0) {
      opts.emit?.({ type: "STEP_FINISHED", stepName });
      stopReason = "completed";
      return finish();
    }

    messages.push({
      role: "assistant",
      content: result.text || "",
      toolCalls,
    });

    for (const [index, tc] of toolCalls.entries()) {
      if (steps >= opts.maxSteps) break;
      steps++;
      const callId = tc.id.length > 0 ? tc.id : `${opts.agentLabel}:${steps}:${index}`;
      if (!streamedLive && !replayed) {
        opts.emit?.({
          type: "TOOL_CALL_START",
          toolCallId: callId,
          toolCallName: tc.name,
          ...(emittedText ? { parentMessageId: messageId } : {}),
        });
        opts.emit?.({
          type: "TOOL_CALL_ARGS",
          toolCallId: callId,
          delta: JSON.stringify(tc.arguments ?? {}),
        });
        opts.emit?.({ type: "TOOL_CALL_END", toolCallId: callId });
      }
      let toolResult: unknown;
      const spend = { cost: 0, inputTokens: 0, outputTokens: 0 };
      try {
        toolResult = await dispatchTool(ctx, {
          tool: tc.name,
          args: tc.arguments,
          agentLabel: opts.agentLabel,
          allowedTools: allowed,
          callTool: opts.callTool,
          auth: opts.auth,
          operator: opts.operator,
          meta: opts.meta,
          trail,
          runDenials,
          callId,
          step: steps,
          index,
          ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}),
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          ...(opts.journal !== undefined ? { journal: opts.journal } : {}),
          ...(opts.flow !== undefined ? { flow: opts.flow } : {}),
          ...(opts.tenantId !== undefined ? { tenantId: opts.tenantId } : {}),
          ...(opts.approvals !== undefined ? { approvals: opts.approvals } : {}),
          ...(opts.emit !== undefined ? { emit: opts.emit } : {}),
          ...(opts.runId !== undefined ? { runId: opts.runId } : {}),
          ...(opts.depth !== undefined ? { depth: opts.depth } : {}),
          ...(opts.maxCostPerRun !== undefined ? { maxCostPerRun: opts.maxCostPerRun } : {}),
          spent: cost,
          ...(opts.recordCall !== undefined ? { recordCall: opts.recordCall } : {}),
          spend,
        });
      } catch (err) {
        if (err instanceof AgentLoopHalt || isJournalSuspend(err)) throw err;
        if (err instanceof AiDurableRequiredError) throw err;
        if (err instanceof Error && err.name === "AgentDenied") {
          throw new AgentLoopHalt("denied", err, {
            trail,
            denials: runDenials,
            steps,
            cost,
            output: lastToolResult !== undefined ? lastToolResult : lastRaw,
          });
        }
        if (err instanceof Error && err.name === "AbortError") {
          throw new AgentLoopHalt("aborted", err, {
            trail,
            denials: runDenials,
            steps,
            cost,
            output: lastToolResult !== undefined ? lastToolResult : lastRaw,
          });
        }
        throw new AgentLoopHalt("error", err, {
          trail,
          denials: runDenials,
          steps,
          cost,
          output: lastToolResult !== undefined ? lastToolResult : lastRaw,
        });
      }
      lastToolResult = toolResult;
      cost += spend.cost;
      addUsageTokens(tokens, spend);
      opts.emit?.({
        type: "TOOL_CALL_RESULT",
        messageId: `m-${++messageSeq}`,
        toolCallId: callId,
        content: typeof toolResult === "string" ? toolResult : JSON.stringify(toolResult ?? null),
        role: "tool",
      });
      messages.push({
        role: "tool",
        content: typeof toolResult === "string" ? toolResult : JSON.stringify(toolResult ?? null),
        toolCallId: callId,
        name: tc.name,
      });
      if (capHit()) {
        budgetExceeded = true;
        stopReason = "budget";
        opts.emit?.({ type: "STEP_FINISHED", stepName });
        return finish();
      }
    }
    opts.emit?.({ type: "STEP_FINISHED", stepName });
  }

  return finish();
}
