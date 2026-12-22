/**
 * One tool call inside a tool loop: allowlist, gates, approval, subagent, invoke.
 *
 * @module
 */

import { currentAbortSignal, withAbortSignal } from "../../../kernel/abort-scope.ts";
import { type JournalSession } from "../../../kernel/journal.ts";
import { mcpCapabilityRefFromName } from "../../../manifest/mcp-ref.ts";
import { type GatePolicyContext } from "../../gate/declare.ts";
import {
  AiDurableRequiredError,
  approvalId,
  approvalStepName,
  approvalTimeoutMs,
  readAgentApproval,
  resolveAgentApproval,
  type AgentApprovalRecord,
} from "../approval.ts";
import { type AiAgentDecl } from "../declare.ts";
import { type AgentEventEmit } from "../events.ts";
import { loadOkid } from "../runtime-load.ts";
import { type AiRuntimeContext } from "./context.ts";
import { type AgentDenial, type AgentToolStep } from "./types.ts";

/**
 * Run one model-requested tool call.
 *
 * @param ctx - Runtime state
 * @param opts - Call, principal and run context
 */
export async function dispatchTool(
  ctx: AiRuntimeContext,
  opts: {
    readonly tool: string;
    readonly args: unknown;
    readonly agentLabel: string;
    readonly allowedTools: ReadonlySet<string>;
    readonly callTool?: (name: string, input: unknown) => Promise<unknown>;
    readonly auth?: GatePolicyContext["auth"];
    readonly operator?: GatePolicyContext["operator"];
    readonly meta?: GatePolicyContext["meta"];
    readonly trail: AgentToolStep[];
    readonly runDenials: AgentDenial[];
    readonly signal?: AbortSignal;
    readonly callId?: string;
    readonly step?: number;
    readonly index?: number;
    readonly threadId?: string;
    readonly journal?: JournalSession;
    readonly flow?: string;
    readonly tenantId?: string | null;
    readonly approvals?: AiAgentDecl["approvals"];
    readonly emit?: AgentEventEmit;
    readonly runId?: string;
    readonly depth?: number;
    readonly maxCostPerRun?: number;
    readonly spent?: number;
    readonly recordCall?: (name: string, runId?: string) => void | Promise<void>;
    readonly spend?: { cost: number; inputTokens?: number; outputTokens?: number };
  },
): Promise<unknown> {
  const { options, agents, denials, now, effectsFor, self } = ctx;
  const {
    tool,
    args,
    agentLabel,
    allowedTools,
    callTool,
    auth,
    operator,
    meta,
    trail,
    runDenials,
    signal,
  } = opts;
  const capability = mcpCapabilityRefFromName(tool) ?? tool;
  const effects = effectsFor(capability);

  if (!allowedTools.has(tool) && !allowedTools.has(capability)) {
    const denial: AgentDenial = {
      agent: agentLabel,
      tool,
      gate: "(unknown-tool)",
      reason: `tool "${tool}" was not offered`,
      at: now(),
    };
    runDenials.push(denial);
    denials.push(denial);
    trail.push({ tool, status: "denied", effects, denial, at: denial.at });
    const unknown = new Error(`ai: model requested unknown tool "${tool}"`);
    unknown.name = "AgentDenied";
    throw unknown;
  }

  const requiredGates = options.gatesForFlow?.(capability) ?? [];
  if (requiredGates.length > 0 && options.gates) {
    const ctx: GatePolicyContext = {
      auth: auth ?? { userId: null, scopes: new Set() },
      operator: operator ?? { id: null },
      meta,
    };
    const evaluations = await options.gates.check(requiredGates, ctx);
    const denied = evaluations.find((e) => !e.allowed);
    if (denied) {
      const denial: AgentDenial = {
        agent: agentLabel,
        tool,
        gate: denied.name,
        reason: denied.reason ?? "gate denied",
        at: now(),
      };
      runDenials.push(denial);
      denials.push(denial);
      trail.push({ tool, status: "denied", effects, denial, at: denial.at });
      return { error: denial.reason, denied: true };
    }
  }

  const approval = opts.approvals?.[capability] ?? opts.approvals?.[tool];
  const needsApproval =
    approval !== undefined &&
    (approval.when === undefined || approval.when(args, { auth, tenant: opts.tenantId ?? null }));
  if (needsApproval) {
    if (!opts.journal) {
      throw new AiDurableRequiredError(opts.flow ?? "(unknown)", agentLabel);
    }
    const toolCallId =
      opts.callId && opts.callId.length > 0
        ? opts.callId
        : `${agentLabel}:${opts.step ?? 0}:${opts.index ?? 0}`;
    const id = approvalId(opts.journal.runId, toolCallId);
    const record: AgentApprovalRecord = {
      status: "pending",
      agent: agentLabel,
      tool: capability,
      args,
      gate: approval.gate,
      tenant: opts.tenantId ?? null,
      requestedAt: now(),
    };
    const stored = (await opts.journal.step(
      approvalStepName(id),
      () => record,
    )) as AgentApprovalRecord;
    if (stored.status === "pending") {
      opts.emit?.({
        type: "RUN_FINISHED",
        threadId: opts.threadId ?? opts.runId ?? opts.journal.runId,
        runId: opts.runId ?? opts.journal.runId,
        outcome: {
          type: "interrupt",
          interrupts: [{ id, reason: "approval", payload: { tool: capability, args } }],
        },
      });
    }
    // Always consume the sleep row. Resolve moves wakeAt to now, so a
    // resolved replay returns here instead of parking again.
    await opts.journal.sleep(approvalStepName(id), approval.timeout, () =>
      approvalTimeoutMs(approval.timeout),
    );
    const store = options.journalStore;
    if (!store) throw new Error("ai: approval resume requires a journal store");
    let decision = (await readAgentApproval(store, id)) ?? stored;
    if (decision.status === "pending") {
      const wrote = await resolveAgentApproval(
        store,
        id,
        { decision: "deny", reason: "timeout", tenant: decision.tenant },
        now,
        opts.journal.run.lockedBy,
      );
      decision = wrote.ok
        ? { ...decision, status: "denied", reason: "timeout" }
        : ((await readAgentApproval(store, id)) ?? decision);
    }
    if (decision.status === "denied") {
      const denial: AgentDenial = {
        agent: agentLabel,
        tool: capability,
        gate: approval.gate,
        reason: decision.reason ?? "denied",
        at: now(),
      };
      runDenials.push(denial);
      denials.push(denial);
      trail.push({ tool: capability, status: "denied", effects, denial, at: denial.at });
      return { denied: true, reason: denial.reason };
    }
    const toolArgs = decision.editedArgs !== undefined ? decision.editedArgs : args;
    const output = await opts.journal.effect("call", approvalStepName(id), () => {
      const call = callTool ?? options.callFlow;
      if (!call) throw new Error("callFlow not configured");
      return withAbortSignal(signal ?? currentAbortSignal(), () => call(capability, toolArgs));
    });
    trail.push({
      tool: capability,
      status: "ok",
      effects,
      at: now(),
      ...(decision.approver !== undefined ? { approver: decision.approver } : {}),
    });
    return output;
  }

  const childDecl = agents.get(capability) ?? agents.get(tool);
  if (childDecl && self) {
    const depth = opts.depth ?? 1;
    const parentLimit = agents.get(agentLabel)?.maxDepth ?? 3;
    if (depth >= parentLimit) {
      return { error: `ai: agent "${agentLabel}" is nested past maxDepth ${parentLimit}` };
    }
    const childId = loadOkid().okid();
    opts.emit?.({
      type: "CUSTOM",
      name: "oke.subagent.started",
      value: { runId: childId, parentToolCallId: opts.callId },
    });
    await opts.recordCall?.(childDecl.name, childId);
    const parentRemaining =
      opts.maxCostPerRun !== undefined ? opts.maxCostPerRun - (opts.spent ?? 0) : undefined;
    const childCap = childDecl.budget?.maxCostPerRun;
    const cap =
      parentRemaining !== undefined
        ? childCap !== undefined
          ? Math.min(childCap, parentRemaining)
          : parentRemaining
        : childCap;
    try {
      const child = await self.runAgent(childDecl.name, {
        message: typeof args === "string" ? args : JSON.stringify(args ?? {}),
        runId: childId,
        parentRunId: opts.runId,
        depth: depth + 1,
        ...(cap !== undefined ? { maxCostPerRun: cap } : {}),
        ...(callTool !== undefined ? { callTool } : {}),
        ...(auth !== undefined ? { auth } : {}),
        ...(operator !== undefined ? { operator } : {}),
        ...(meta !== undefined ? { meta } : {}),
        ...(opts.journal !== undefined ? { journal: opts.journal } : {}),
        ...(opts.flow !== undefined ? { flow: opts.flow } : {}),
        ...(opts.tenantId !== undefined ? { tenantId: opts.tenantId } : {}),
        ...(opts.recordCall !== undefined ? { recordCall: opts.recordCall } : {}),
      });
      if (opts.spend) {
        opts.spend.cost += child.cost;
        opts.spend.inputTokens = (opts.spend.inputTokens ?? 0) + (child.inputTokens ?? 0);
        opts.spend.outputTokens = (opts.spend.outputTokens ?? 0) + (child.outputTokens ?? 0);
      }
      opts.emit?.({
        type: "CUSTOM",
        name: "oke.subagent.finished",
        value: { runId: childId, parentToolCallId: opts.callId },
      });
      trail.push({ tool: capability, status: "ok", effects, at: now() });
      return child.output ?? child;
    } catch (err) {
      opts.emit?.({
        type: "CUSTOM",
        name: "oke.subagent.error",
        value: { runId: childId, parentToolCallId: opts.callId },
      });
      throw err;
    }
  }

  const invoke = callTool ?? options.callFlow;
  if (!invoke) {
    const denial: AgentDenial = {
      agent: agentLabel,
      tool,
      gate: "(no-callFlow)",
      reason: "callFlow not configured",
      at: now(),
    };
    runDenials.push(denial);
    denials.push(denial);
    trail.push({ tool, status: "denied", effects, denial, at: denial.at });
    return { error: denial.reason, denied: true };
  }

  const invokeSignal = signal ?? currentAbortSignal();
  const output = await withAbortSignal(invokeSignal, () => invoke(capability, args));
  trail.push({ tool: capability, status: "ok", effects, at: now() });
  return output;
}
