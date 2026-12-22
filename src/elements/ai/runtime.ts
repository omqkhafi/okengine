/**
 * AI runtime — prompts, agents (flow tools + gates), embeds, journaling.
 *
 * Nondeterministic ⇒ journaling forced, auto-cache disabled.
 * Schema-validation failures are their own class (console §9.10).
 * Agent denials are recorded on the denial ledger — not errors.
 * Tool invocations go through a caller-supplied `callTool` (host `fx.call`).
 */

import { currentAbortSignal } from "../../kernel/abort-scope.ts";
import { hasJournalLease } from "../../kernel/journal.ts";
import { readAgentApproval, resolveAgentApproval } from "./approval.ts";
import { createMcpClient, type McpClient } from "./mcp-client.ts";
import type { AiAgentDecl, AiEmbedDecl, AiModelDecl, AiPromptDecl } from "./declare.ts";
import { setAgentEventLog } from "./agent-event-slot.ts";
import type {
  CreateAiRuntimeOptions,
  AiRuntime,
  AgentDenial,
  AgentRunRecord,
  AiJournalEntry,
} from "./runtime/types.ts";
import { askPrompt } from "./runtime/ask.ts";
import { runAgentOnce } from "./runtime/agent-run.ts";
import { streamAgentRun } from "./runtime/agent-stream.ts";
import type { AiRuntimeContext } from "./runtime/context.ts";
import { createModelAccess } from "./runtime/model-access.ts";
import { streamAskPrompt, streamModelTokens } from "./runtime/streams.ts";
import { loadRunEvents, loadApprovalHttp } from "./runtime-load.ts";
import { pushObservability } from "./runtime/helpers.ts";

export type {
  AgentStopReason,
  AgentDenial,
  AgentToolEffect,
  AgentToolStep,
  AgentRunRecord,
  AiFallbackAttempt,
  AiAskOutcome,
  AiJournalEntry,
  CreateAiRuntimeOptions,
  AiAskOptions,
  AiAgentRunOptions,
  AiStreamOptions,
  AiRuntime,
} from "./runtime/types.ts";
export {
  AI_DEFAULT_MAX_STEPS,
  AI_OBSERVABILITY_LIMIT,
  parsePromptRef,
  promptContentFromInput,
} from "./runtime/helpers.ts";

/**
 * Create an AI runtime.
 *
 * @param options - Declarations + clients + gates
 */
export function createAiRuntime(options: CreateAiRuntimeOptions = {}): AiRuntime {
  const prompts = new Map<string, AiPromptDecl>();
  for (const p of options.prompts ?? []) prompts.set(p.name, p);
  const agents = new Map<string, AiAgentDecl>();
  for (const a of options.agents ?? []) agents.set(a.name, a);
  const embeds = new Map<string, AiEmbedDecl>();
  for (const e of options.embeds ?? []) embeds.set(e.name, e);
  const models = new Map<string, AiModelDecl>();
  for (const m of options.models ?? []) models.set(m.name, m);

  const eventStore = options.journalStore?.agentEvents;
  const eventLog =
    options.eventLog ??
    loadRunEvents().createMemoryAgentEventLog(eventStore, {
      claim: async (runId) => {
        const journal = options.journalStore;
        if (journal && hasJournalLease(journal)) {
          const row = await journal.get(runId);
          if (row) {
            return journal.acquireLease(runId, "agent-events", Date.now(), 30_000);
          }
        }
        return (await eventStore?.claim(runId)) ?? true;
      },
    });
  setAgentEventLog(eventLog);
  loadApprovalHttp().setAgentFollowGates(options.gates);
  const mcpClient: McpClient = createMcpClient({
    servers: options.mcpServers,
    ...(options.resolveSecret !== undefined ? { resolveSecret: options.resolveSecret } : {}),
    ...(options.mcpTransports !== undefined ? { transports: options.mcpTransports } : {}),
  });
  const denials: AgentDenial[] = [];
  const agentRuns: AgentRunRecord[] = [];
  const journal: AiJournalEntry[] = [];
  const now = options.now ?? (() => Date.now());
  const noteAppendFailure = (
    runId: string,
    agentName: string,
    label: string,
    err: unknown,
  ): void => {
    const message = err instanceof Error ? err.message : String(err);
    pushObservability(agentRuns, {
      id: runId,
      agent: agentName,
      message: label,
      ok: false,
      stopReason: "error",
      error: message,
      steps: 0,
      trail: [],
      denials: [],
      at: now(),
      cost: 0,
    });
  };
  const journalingForced = options.forceJournal !== false;
  /** Mutable egress stamp shared by ask / embed / toolLoop. */
  const egress: {
    lastExternal?: import("../../drivers/external.ts").DriverExternal;
  } = {};

  const ctx: AiRuntimeContext = {
    options,
    prompts,
    agents,
    models,
    eventLog,
    denials,
    agentRuns,
    journal,
    now,
    journalingForced,
    egress,
    noteAppendFailure,
    runSeq: 0,
    ...createModelAccess(options, models, mcpClient),
  };
  const { clientFor } = ctx;

  const runtime: AiRuntime = {
    prompts,
    agents,
    embeds,
    autoCacheDisabled: true,
    journalingForced,
    denials,
    agentRuns,
    journal,
    get lastExternal() {
      return egress.lastExternal;
    },
    set lastExternal(value) {
      egress.lastExternal = value;
    },
    ask: (prompt, input, opts) => askPrompt(ctx, prompt, input, opts),
    runAgent: (agent, runOpts) => runAgentOnce(ctx, agent, runOpts),
    streamAsk: (prompt, input, opts) => streamAskPrompt(ctx, prompt, input, opts),
    streamAgent: (agent, runOpts) => streamAgentRun(ctx, agent, runOpts),
    stream: (model, streamOpts) => streamModelTokens(ctx, model, streamOpts),

    async callMcp(ref, input, signal) {
      return mcpClient.call(ref, input, signal ?? currentAbortSignal());
    },

    async embed(embedName, id, text) {
      const decl = embeds.get(embedName);
      if (!decl) throw new Error(`ai: unknown embed "${embedName}"`);
      if (!decl.into) throw new Error(`ai: embed "${embedName}" has no into`);
      const index = options.indexes?.[decl.into];
      if (!index) {
        throw new Error(`ai: index "${decl.into}" not registered`);
      }
      if (index.driverId === "meilisearch") {
        throw new Error(
          `ai: embed into "${decl.into}" needs a vector index (memory/pgvector) — ` +
            `"${index.driverId}" is full-text; embeddings don't apply`,
        );
      }
      const modelName = decl.model ?? [...models.keys()][0] ?? "mock";
      const vector = await this.embedVector(modelName, text);
      await index.upsert(id, vector, { text });
    },

    async resolveApproval(id, decision, ctx) {
      const store = options.journalStore;
      if (!store) return { ok: false, status: 404 };
      const pending = await readAgentApproval(store, id);
      if (!pending) return { ok: false, status: 404 };
      if ((decision.tenant ?? null) !== (pending.tenant ?? null)) {
        return { ok: false, status: 404 };
      }
      if (options.gates) {
        const allowed = await options.gates.allow([pending.gate], ctx);
        if (!allowed) return { ok: false, status: 403 };
      } else if (pending.gate !== "public") {
        return { ok: false, status: 403 };
      }
      return resolveAgentApproval(store, id, decision, now);
    },

    async embedVector(modelName, text) {
      const client = await clientFor(modelName);
      if (!client.embed) {
        throw new Error(`ai: model "${modelName}" does not support embed`);
      }
      const result = await client.embed({ input: text, model: modelName });
      if (result.external !== undefined) {
        egress.lastExternal = result.external;
      }
      const vector = result.vectors[0];
      if (!vector) throw new Error("ai: empty embedding");
      return vector;
    },
  };
  ctx.self = runtime;
  return runtime;
}

export { AiSchemaValidationError } from "./schema.ts";

export type { AiSchemaMismatch } from "./schema.ts";
