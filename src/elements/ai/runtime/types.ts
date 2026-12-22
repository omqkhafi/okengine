/**
 * Public types of the AI runtime: options, run records, journal entries and the runtime surface.
 *
 * @module
 */

import type { AiDriver, AiMessage, AiModelClient } from "../../../drivers/ai-types.ts";
import type { JournalSession, JournalStore } from "../../../kernel/journal.ts";
import type { AgentApprovalDecision, AgentApprovalResolveResult } from "../approval.ts";
import type { McpTransport } from "../mcp-transport.ts";
import type { IndexStore } from "../../../drivers/types.ts";
import type { GatePolicyContext } from "../../gate/declare.ts";
import type { GateRuntime } from "../../gate/runtime.ts";
import type {
  AiAgentDecl,
  AiEmbedDecl,
  AiMcpServerDecl,
  AiModelDecl,
  AiPromptDecl,
  AiTimeout,
} from "../declare.ts";
import type { AgentEventLog } from "../run-events.ts";
import type { AgUiEvent } from "../events.ts";
import type { AiSchemaMismatch } from "../schema.ts";

/** Why an agent loop stopped. A fed-back denial is not `denied`. */
export type AgentStopReason = "completed" | "max_steps" | "budget" | "denied" | "aborted" | "error";

/** Recorded agent tool denial (containment proof — not an error). */
export interface AgentDenial {
  readonly agent: string;
  readonly tool: string;
  readonly gate: string;
  readonly reason: string;
  readonly at: number;
}

/** Effect on a tool flow — same vocabulary as Flows / Traces. */
export interface AgentToolEffect {
  readonly kind: "read" | "write" | "emit" | "send" | "ask" | "embed" | "secret" | "call";
  readonly resource: string;
}

/**
 * One tool-call line in an agent run.
 * Denied calls are status `"denied"` — never classified as errors.
 */
export interface AgentToolStep {
  readonly tool: string;
  readonly status: "ok" | "denied";
  readonly effects: readonly AgentToolEffect[];
  readonly denial?: AgentDenial;
  readonly at: number;
  /** Who approved this tool, when a human resolution ran it. */
  readonly approver?: string;
}

/** Full agent run recorded on the denial / trail ledger. */
export interface AgentRunRecord {
  readonly id: string;
  readonly agent: string;
  readonly message: string;
  readonly ok: boolean;
  readonly stopReason: AgentStopReason;
  readonly steps: number;
  readonly trail: readonly AgentToolStep[];
  readonly denials: readonly AgentDenial[];
  readonly output?: unknown;
  readonly at: number;
  readonly cost: number;
  /** Parent agent run, when this run is a nested tool. */
  readonly parentRunId?: string;
  /** Message when {@link stopReason} is `error`. */
  readonly error?: string;
  /** AG-UI thread, when the run opened a follow log. */
  readonly threadId?: string;
  /** Epoch ms the run finished. Absent while it is still open. */
  readonly finishedAt?: number;
  /** Driver-reported input tokens. Omitted when the driver did not supply them. */
  readonly inputTokens?: number;
  /** Driver-reported output tokens. Omitted when the driver did not supply them. */
  readonly outputTokens?: number;
}

/** Fallback attempt for model routing (`via` chains). */
export interface AiFallbackAttempt {
  readonly model: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly cost?: number;
  readonly latencyMs?: number;
  readonly at: number;
}

/** Ask outcome class — schema failure is not a provider error. */
export type AiAskOutcome = "ok" | "provider_error" | "schema_invalid" | "budget_exceeded";

/** Journal entry for a nondeterministic ask. */
export interface AiJournalEntry {
  readonly prompt: string;
  readonly version?: number;
  readonly input: unknown;
  readonly output: unknown;
  readonly attempts: readonly AiFallbackAttempt[];
  readonly outcome: AiAskOutcome;
  readonly cost: number;
  readonly latencyMs: number;
  /** Driver-reported input tokens (omitted when the driver did not supply them). */
  readonly inputTokens?: number;
  /** Driver-reported output tokens (omitted when the driver did not supply them). */
  readonly outputTokens?: number;
  readonly schemaMismatch?: AiSchemaMismatch;
  readonly at: number;
}

/** Options for {@link createAiRuntime}. */
export interface CreateAiRuntimeOptions {
  readonly models?: readonly AiModelDecl[];
  readonly prompts?: readonly AiPromptDecl[];
  readonly agents?: readonly AiAgentDecl[];
  readonly embeds?: readonly AiEmbedDecl[];
  /**
   * Model name → opened client (or driver used to open).
   * When a driver is provided, it is opened once at construction.
   */
  readonly clients?: Readonly<Record<string, AiModelClient>>;
  /** Default driver when a model has no client (usually mock in dev). */
  readonly defaultDriver?: AiDriver;
  /**
   * Protocol drivers keyed by id — used when a logical model sets
   * {@link AiModelDecl.driverId} instead of the app default.
   */
  readonly drivers?: Readonly<Record<string, AiDriver>>;
  /** Gate runtime for agent tool calls. */
  readonly gates?: GateRuntime;
  /**
   * Invoke a flow by name (agent tools / boot fallback). Prefer per-ask
   * `callTool` from the host `fx.call` so caller capability applies.
   *
   * @param name - Flow name
   * @param input - Tool input
   */
  readonly callFlow?: (name: string, input: unknown) => Promise<unknown>;
  /** Journal store that holds pending tool approvals. */
  readonly journalStore?: JournalStore;
  /** Event log for follow / resume. Defaults to an in-memory log. */
  readonly eventLog?: AgentEventLog;
  /**
   * Resolve gates required for a tool flow.
   *
   * @param flowName - Flow name
   */
  readonly gatesForFlow?: (flowName: string) => readonly string[];
  /**
   * Resolve declared effects for a tool flow (Manifest).
   *
   * @param flowName - Flow name
   */
  readonly effectsForFlow?: (flowName: string) => readonly AgentToolEffect[];
  /**
   * Resolve tool JSON-schema parameters for a flow (defaults to empty object).
   *
   * @param flowName - Flow name
   */
  readonly toolSchemaForFlow?: (flowName: string) => unknown;
  /** Index stores for embeds (`into` name → store). */
  readonly indexes?: Readonly<Record<string, IndexStore>>;
  /** Injectable clock. */
  readonly now?: () => number;
  /**
   * When true (default), asks are journaled and auto-cache is disabled.
   * Nondeterministic contract.
   */
  readonly forceJournal?: boolean;
  /** Declared external MCP servers. */
  readonly mcpServers?: readonly AiMcpServerDecl[];
  /** Resolve a vault secret by contract name (MCP bearer). */
  readonly resolveSecret?: (name: string) => string | Promise<string>;
  /** Injected MCP transports keyed by server name (tests). */
  readonly mcpTransports?: Readonly<Record<string, McpTransport>>;
}

/** Ask options. */
export interface AiAskOptions {
  readonly via?: readonly string[];
  /** Per-call deadline — overrides prompt `timeout` (`"30s"` or ms). */
  readonly timeout?: AiTimeout;
  readonly allowPii?: boolean;
  /** Flow names offered as tools — each model call dispatches via `callTool`. */
  readonly tools?: readonly string[];
  /** Bound on tool invocations (default {@link AI_DEFAULT_MAX_STEPS}). */
  readonly maxSteps?: number;
  /**
   * Host-flow dispatch — must be `fx.call` so capability + Runs apply.
   * Falls back to runtime `callFlow` when omitted.
   */
  readonly callTool?: (name: string, input: unknown) => Promise<unknown>;
  /** Yield AG-UI events instead of returning the validated object. */
  readonly stream?: boolean;
}

/** Agent run options. */
export interface AiAgentRunOptions {
  /** Single user turn. Mutually exclusive with {@link messages}. */
  readonly message?: string;
  /** Prior user, assistant, and tool turns. Mutually exclusive with {@link message}. */
  readonly messages?: readonly AiMessage[];
  readonly auth?: GatePolicyContext["auth"];
  readonly operator?: GatePolicyContext["operator"];
  readonly meta?: GatePolicyContext["meta"];
  /** Host-flow dispatch — must be `fx.call` when wired from fx.run. */
  readonly callTool?: (name: string, input: unknown) => Promise<unknown>;
  /** Durable journal when the calling Flow is `durable: true`. */
  readonly journal?: JournalSession;
  /** Calling flow name, used when approval requires durability. */
  readonly flow?: string;
  readonly tenantId?: string | null;
  /** This run's id. Nested tools stamp it as `parentRunId`. */
  readonly runId?: string;
  /** Parent agent run id. */
  readonly parentRunId?: string;
  /** 1-based nest level. Default 1. */
  readonly depth?: number;
  /** Cost cap for this invocation. Wins over the agent's own budget. */
  readonly maxCostPerRun?: number;
  /** Record a `call` effect on the host ledger when a child agent starts. */
  readonly recordCall?: (name: string, runId?: string) => void | Promise<void>;
  /** Fires once the agent run id exists, including streamed runs. */
  readonly onRunId?: (runId: string) => void;
  /** AG-UI thread. Defaults to a unique id. */
  readonly threadId?: string;
  /** Non-public gates on the calling Flow. */
  readonly gates?: readonly string[];
  /** Starting `auth.userId`. */
  readonly userId?: string | null;
  /** Starting operator id. */
  readonly operatorId?: string | null;
}

/** Stream options. */
export interface AiStreamOptions {
  readonly prompt?: string;
  readonly data?: unknown;
  readonly signal?: AbortSignal;
  /** Ordered fallback models after the primary `stream(model)` name. */
  readonly via?: readonly string[];
}

/** AI runtime surface. */
export interface AiRuntime {
  readonly prompts: ReadonlyMap<string, AiPromptDecl>;
  readonly agents: ReadonlyMap<string, AiAgentDecl>;
  readonly embeds: ReadonlyMap<string, AiEmbedDecl>;
  /** Whether auto-cache is disabled (always true for AI). */
  readonly autoCacheDisabled: true;
  /** Whether journaling is forced for asks. */
  readonly journalingForced: boolean;
  /** Agent denials recorded this process (the denial ledger). */
  readonly denials: readonly AgentDenial[];
  /** Agent runs with full tool trails. */
  readonly agentRuns: readonly AgentRunRecord[];
  /** Ask results kept for Console (last {@link AI_OBSERVABILITY_LIMIT}). Not a replay cache. */
  readonly journal: readonly AiJournalEntry[];
  /**
   * Egress identity from the most recent ask / embed / stream complete.
   * Used by `fx.ask` / `fx.embed` to stamp {@link EffectEntry.external}.
   */
  lastExternal?: import("../../../drivers/external.ts").DriverExternal;
  /**
   * Ask a prompt with optional model fallback chain and optional tools.
   *
   * @param prompt - Prompt name
   * @param input - Prompt input
   * @param opts - via / tools / callTool / allowPii
   */
  ask(prompt: string, input?: unknown, opts?: AiAskOptions): Promise<Record<string, unknown>>;
  /**
   * Ask and yield AG-UI events. Tool-less asks still throw on budget inside the stream.
   *
   * @param prompt - Prompt name
   * @param input - Prompt input
   * @param opts - via / tools / callTool
   */
  streamAsk(prompt: string, input?: unknown, opts?: AiAskOptions): AsyncIterable<AgUiEvent>;
  /**
   * Run a bounded agent; tool calls that fail gates are denied + recorded.
   *
   * @param agent - Agent name
   * @param options - Message + auth context
   */
  runAgent(
    agent: string,
    options: AiAgentRunOptions,
  ): Promise<{
    readonly ok: boolean;
    readonly stopReason: AgentStopReason;
    readonly steps: number;
    readonly denials: readonly AgentDenial[];
    readonly trail: readonly AgentToolStep[];
    readonly output?: unknown;
    readonly cost: number;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  }>;
  /**
   * Run an agent and yield AG-UI events.
   *
   * @param agent - Agent name
   * @param options - Message + auth context
   */
  streamAgent(agent: string, options: AiAgentRunOptions): AsyncIterable<AgUiEvent>;
  /**
   * Stream model tokens (real driver stream; fails loud if unsupported).
   *
   * @param model - Model name
   * @param options - Prompt / data / signal
   */
  stream(model: string, options?: AiStreamOptions): AsyncIterable<string>;
  /**
   * Call an allowlisted MCP tool (`mcp:<server>/<tool>`).
   *
   * @param ref - Capability ref
   * @param input - Tool arguments
   * @param signal - Cancel
   */
  callMcp(ref: string, input: unknown, signal?: AbortSignal): Promise<unknown>;
  /**
   * Embed text into the configured index store.
   *
   * @param embed - Embed name
   * @param id - Document id
   * @param text - Text to embed
   */
  embed(embed: string, id: string, text: string): Promise<void>;
  /**
   * Produce an embedding vector for text via a named model (no index write).
   * Used by built-in hybrid search (`fx.embed`) and the system embed CDC flow.
   *
   * @param model - Model name
   * @param text - Text to embed
   */
  embedVector(model: string, text: string): Promise<readonly number[]>;
  /**
   * Approve or deny a pending tool. First resolution wins.
   *
   * @param id - Approval id
   * @param decision - Approve or deny
   * @param ctx - Gate context for the tool's gate
   */
  resolveApproval(
    id: string,
    decision: AgentApprovalDecision,
    ctx: GatePolicyContext,
  ): Promise<AgentApprovalResolveResult>;
}
