/**
 * Shared state of one AI runtime, passed to the functions split out of `createAiRuntime`.
 *
 * @module
 */

import type { AiModelClient, AiToolDef } from "../../../drivers/ai-types.ts";
import type { AiAgentDecl, AiModelDecl, AiPromptDecl } from "../declare.ts";
import type { AgentEventLog } from "../run-events.ts";
import type {
  AgentDenial,
  AgentRunRecord,
  AgentToolEffect,
  AiJournalEntry,
  AiRuntime,
  CreateAiRuntimeOptions,
} from "./types.ts";

/** Model and tool access bound to one runtime's declarations. */
export interface AiModelAccess {
  clientFor(name: string): Promise<AiModelClient>;
  wireModel(logicalName: string, client: AiModelClient): string;
  effectsFor(tool: string): readonly AgentToolEffect[];
  toolDefsFor(toolNames: readonly string[]): Promise<AiToolDef[]>;
}

/** State one AI runtime shares across ask, agent and stream calls. */
export interface AiRuntimeContext extends AiModelAccess {
  readonly options: CreateAiRuntimeOptions;
  readonly prompts: ReadonlyMap<string, AiPromptDecl>;
  readonly agents: ReadonlyMap<string, AiAgentDecl>;
  readonly models: ReadonlyMap<string, AiModelDecl>;
  readonly eventLog: AgentEventLog;
  readonly denials: AgentDenial[];
  readonly agentRuns: AgentRunRecord[];
  readonly journal: AiJournalEntry[];
  readonly now: () => number;
  readonly journalingForced: boolean;
  /** Mutable egress stamp shared by ask / embed / toolLoop. */
  readonly egress: {
    lastExternal?: import("../../../drivers/external.ts").DriverExternal;
  };
  readonly noteAppendFailure: (
    runId: string,
    agentName: string,
    label: string,
    err: unknown,
  ) => void;
  /** Sequence for tool-less and tool `streamAsk` run ids. */
  runSeq: number;
  /** The runtime object, set once it exists (subagents and `streamAsk` re-enter it). */
  self?: AiRuntime;
}
