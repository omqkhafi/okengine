/**
 * Stateless helpers of the AI runtime: bounds, loop halt, token totals and run labels.
 *
 * @module
 */

import type { AiMessage } from "../../../drivers/ai-types.ts";
import type { JournalSession } from "../../../kernel/journal.ts";
import { maskRedactedDeep } from "../../../kernel/redacted.ts";
import type { AgentRunHeader } from "../run-events.ts";
import { promptOutJsonSchema } from "../schema.ts";
import type { AgentToolStep, AgentDenial, AiAgentRunOptions } from "./types.ts";
import { loadOkid } from "../runtime-load.ts";

/** Brief pause before the same-model retry on a retryable failure. */
export const AI_SAME_MODEL_RETRY_BACKOFF_MS = 250;

/** Default bound for tool / agent loops. */
export const AI_DEFAULT_MAX_STEPS = 6;

/** Thrown inside the tool loop when a deny or abort ends the run. */
export class AgentLoopHalt extends Error {
  readonly stopReason: "aborted" | "denied" | "error";
  override readonly cause: unknown;
  readonly trail: readonly AgentToolStep[];
  readonly denials: readonly AgentDenial[];
  readonly steps: number;
  readonly cost: number;
  readonly output: unknown;

  constructor(
    stopReason: "aborted" | "denied" | "error",
    cause: unknown,
    partial: {
      readonly trail: readonly AgentToolStep[];
      readonly denials: readonly AgentDenial[];
      readonly steps: number;
      readonly cost: number;
      readonly output: unknown;
    },
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = stopReason === "aborted" ? "AbortError" : "AgentLoopHalt";
    this.stopReason = stopReason;
    this.cause = cause;
    this.trail = partial.trail;
    this.denials = partial.denials;
    this.steps = partial.steps;
    this.cost = partial.cost;
    this.output = partial.output;
  }
}

/** Console observability cap for ask journal entries and agent run records. */
export const AI_OBSERVABILITY_LIMIT = 500;

/**
 * Keep the newest entries. Older rows are observability, not storage.
 *
 * @param buf - Mutable ring
 * @param item - Entry to append
 */
export function pushObservability<T>(buf: T[], item: T): void {
  buf.push(item);
  if (buf.length > AI_OBSERVABILITY_LIMIT) buf.shift();
}

/**
 * Split `name` / `name@version` the same way capability pins do.
 *
 * @param ref - Prompt id from `fx.ask`
 */
export function parsePromptRef(ref: string): {
  readonly name: string;
  readonly version?: number;
} {
  const at = ref.lastIndexOf("@");
  if (at <= 0) return { name: ref };
  const tail = ref.slice(at + 1);
  if (!/^\d+$/.test(tail)) return { name: ref };
  return { name: ref.slice(0, at), version: Number(tail) };
}

/** Optional token counts from a complete() / tool-loop usage bag. */
type UsageTokens = {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
};

/**
 * Copy driver token fields when they are numbers — never invent counts.
 *
 * @param usage - Complete / loop usage
 */
export function tokenFields(usage: UsageTokens | undefined): UsageTokens {
  return {
    ...(typeof usage?.inputTokens === "number" ? { inputTokens: usage.inputTokens } : {}),
    ...(typeof usage?.outputTokens === "number" ? { outputTokens: usage.outputTokens } : {}),
  };
}

/**
 * Add one complete() usage onto running token totals.
 *
 * @param acc - Mutable totals
 * @param usage - Driver usage
 */
export function addUsageTokens(
  acc: { inputTokens?: number; outputTokens?: number },
  usage: UsageTokens | undefined,
): void {
  if (typeof usage?.inputTokens === "number") {
    acc.inputTokens = (acc.inputTokens ?? 0) + usage.inputTokens;
  }
  if (typeof usage?.outputTokens === "number") {
    acc.outputTokens = (acc.outputTokens ?? 0) + usage.outputTokens;
  }
}

/**
 * Build provider-facing prompt text — Redacted values become placeholders.
 *
 * @param input - Ask input or stream data
 */
export function promptContentFromInput(input: unknown): string {
  const masked = maskRedactedDeep(input);
  if (typeof masked === "string") return masked;
  return JSON.stringify(masked ?? {});
}

/**
 * Initial model messages for an agent run.
 *
 * @param runOpts - Single message or a history
 */
export function agentMessages(runOpts: AiAgentRunOptions): AiMessage[] {
  if (runOpts.message !== undefined && runOpts.messages !== undefined) {
    throw new TypeError("fx.run: pass message or messages, not both");
  }
  if (runOpts.messages !== undefined) return [...runOpts.messages];
  return [{ role: "user", content: promptContentFromInput(runOpts.message ?? "") }];
}

const agentRunSlots = new WeakMap<JournalSession, { epoch: number; slot: number }>();

/**
 * Run id for one agent invocation. A durable Flow journals the id so two
 * streamed runs in the same Flow do not share a log, and a replay keeps it.
 *
 * @param agent - Agent name
 * @param runOpts - Run options
 */
export async function allocateAgentRunId(
  agent: string,
  runOpts: AiAgentRunOptions,
): Promise<string> {
  if (runOpts.runId) return runOpts.runId;
  const journal = runOpts.journal;
  if (!journal) return loadOkid().okid();
  const epoch = journal.epoch;
  const prev = agentRunSlots.get(journal);
  const next = prev && prev.epoch === epoch ? prev.slot + 1 : 1;
  agentRunSlots.set(journal, { epoch, slot: next });
  const stored = await journal.effect("ask", `oke.agent.run.${agent}.${next}`, () =>
    loadOkid().okid(),
  );
  return typeof stored === "string" ? stored : loadOkid().okid();
}

/**
 * Principal and gates stored on the follow log.
 *
 * @param runId - Agent run id
 * @param threadId - AG-UI thread
 * @param runOpts - Run options
 */
export function agentLogHeader(
  runId: string,
  threadId: string,
  agent: string,
  runOpts: AiAgentRunOptions,
): AgentRunHeader {
  return {
    runId,
    threadId,
    agent,
    ...(runOpts.parentRunId !== undefined ? { parentRunId: runOpts.parentRunId } : {}),
    tenant: runOpts.tenantId ?? null,
    gates: runOpts.gates ?? [],
    userId: runOpts.userId ?? runOpts.auth?.userId ?? null,
    operatorId: runOpts.operatorId ?? runOpts.operator?.id ?? null,
  };
}

/**
 * Ledger label for a run that may be a history rather than one string.
 *
 * @param runOpts - Single message or a history
 */
export function agentMessageLabel(runOpts: AiAgentRunOptions): string {
  if (typeof runOpts.message === "string") return runOpts.message;
  const lastUser = [...(runOpts.messages ?? [])]
    .reverse()
    .find((message) => message.role === "user");
  return lastUser?.content ?? "";
}

export function askUserContent(input: unknown, out: unknown): string {
  const base = promptContentFromInput(input);
  const schema = promptOutJsonSchema(out);
  if (!schema) return base;
  return `${base}\nReply with JSON only matching this schema: ${JSON.stringify(schema)}`;
}
