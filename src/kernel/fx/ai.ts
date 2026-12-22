/**
 * AI calls on `fx`: ask, embed, search, decide, agent, run and stream.
 *
 * @module
 */

import type { AiMessage } from "../../drivers/ai-types.ts";
import type { RunTelemetry } from "../run-telemetry.ts";
import type { AiRuntime } from "../../elements/ai.ts";
import type { CreateFxOptions } from "./options.ts";
import { recordEffect, type EffectLedger } from "../effects.ts";
import type { CapabilityToken } from "../capability.ts";
import type { FxAuth, FxOperator } from "./principal.ts";
import type { FxGated } from "./gate.ts";
import type { FxGatedSecret } from "./vault.ts";
import type { Fx } from "./interface.ts";
import type { AgentApprovalResolveResult } from "../../elements/ai/approval.ts";
import { resolveName } from "./refs.ts";
import { isDryRun, recordWouldHaveFired } from "../dry-run.ts";
import { linkAbort, currentAbortSignal, withAbortSignal } from "../abort-scope.ts";
import type { FxSearchOptions } from "./call-options.ts";
import { loadFxFetch, loadFxDecide } from "../fx-load.ts";
import type { AgUiEvent } from "../../elements/ai/events.ts";

/**
 * Split `fx.run` input into one message or a history.
 *
 * @param input - String, `{ message }`, or `{ messages }`
 */
function agentTurn(input: unknown): { message?: string; messages?: readonly AiMessage[] } {
  if (typeof input === "string") return { message: input };
  if (input && typeof input === "object") {
    const record = input as { message?: unknown; messages?: unknown };
    const hasMessage = "message" in record && record.message !== undefined;
    const hasMessages = "messages" in record && record.messages !== undefined;
    if (hasMessage && hasMessages) {
      throw new TypeError("fx.run: pass message or messages, not both");
    }
    if (hasMessages && Array.isArray(record.messages)) {
      return { messages: record.messages as readonly AiMessage[] };
    }
    if (hasMessage) return { message: String(record.message) };
  }
  return { message: JSON.stringify(input ?? {}) };
}

/**
 * Stamp prompt version, cost, and driver-supplied tokens onto run telemetry.
 * Cost and tokens are added only when the journal recorded a value greater
 * than zero — token-only drivers must not invent a $0 WideEvent field.
 *
 * @param telemetry - Per-run collector
 * @param runtime - AI runtime that just ran the ask
 * @param prompt - Resolved prompt name
 */
function stampAskTelemetry(
  telemetry: RunTelemetry | undefined,
  runtime: AiRuntime,
  prompt: string,
): void {
  if (!telemetry) return;
  const last = runtime.journal[runtime.journal.length - 1];
  const fromJournal = last?.prompt === prompt ? last : undefined;
  const version = fromJournal?.version ?? runtime.prompts.get(prompt)?.version;
  if (typeof version === "number") telemetry.promptVersion = version;
  const cost = fromJournal?.cost ?? 0;
  if (cost > 0) telemetry.cost += cost;
  const inputTokens = fromJournal?.inputTokens ?? 0;
  if (inputTokens > 0) telemetry.inputTokens += inputTokens;
  const outputTokens = fromJournal?.outputTokens ?? 0;
  if (outputTokens > 0) telemetry.outputTokens += outputTokens;
}

/**
 * The arguments are the run state `createFxContext` closes over; positional so
 * that no property names reach the edge bundle.
 *
 * @param gatedSecret - Secret gate of `fx.vault`
 * @param getFx - The run's `fx`, built after its surfaces
 */
export function createAiMethods(
  options: CreateFxOptions,
  ledger: EffectLedger,
  capability: CapabilityToken,
  now: () => number,
  secrets: NonNullable<CreateFxOptions["secrets"]>,
  auth: FxAuth,
  operator: FxOperator,
  tenant: { id: string | null },
  gated: FxGated,
  gatedSecret: FxGatedSecret,
  getFx: () => Fx,
): Pick<Fx, "ask" | "embed" | "search" | "fetch" | "decide" | "agent" | "run" | "stream"> {
  const telemetry = options.runTelemetry;

  async function resolveAgentDecision(
    id: string,
    decision: {
      readonly decision: "approve" | "deny";
      readonly args?: unknown;
      readonly reason?: string;
    },
  ): Promise<AgentApprovalResolveResult> {
    const runtime = options.aiRuntime;
    if (!runtime?.resolveApproval) return { ok: false, status: 404 };
    const approver = auth.userId ?? operator.id;
    return runtime.resolveApproval(
      id,
      {
        decision: decision.decision,
        tenant: tenant.id,
        ...(decision.args !== undefined ? { args: decision.args } : {}),
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        ...(approver ? { approver } : {}),
      },
      {
        auth: {
          userId: auth.userId,
          scopes: auth.scopes,
          verified: auth.verified,
        },
        operator: { id: operator.id },
      },
    );
  }

  return {
    ask: function (prompt, input, opts) {
      const name = resolveName(prompt);
      if (opts?.stream) {
        return (async function* () {
          await gated("ask", name, async () => undefined);
          if (isDryRun()) {
            recordWouldHaveFired("ask", name);
            return;
          }
          if (!options.aiRuntime) {
            throw new Error(`fx.ask: AI runtime is not configured for prompt "${name}"`);
          }
          const local = new AbortController();
          const unlink = linkAbort(currentAbortSignal(), local);
          try {
            const events = await withAbortSignal(local.signal, () =>
              options.aiRuntime!.streamAsk(name, input, {
                via: opts.via?.map(resolveName),
                ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
                tools: opts.tools?.map(resolveName),
                maxSteps: opts.maxSteps,
                callTool: (tool, toolInput) => getFx().call(tool, toolInput),
              }),
            );
            yield* events;
          } finally {
            unlink();
            if (!local.signal.aborted) local.abort();
          }
        })();
      }
      return gated(
        "ask",
        name,
        async () => {
          // Dry-run: stub the model call the same way as send.
          if (isDryRun()) {
            recordWouldHaveFired("ask", name);
            return {};
          }
          if (options.aiRuntime) {
            try {
              return await options.aiRuntime.ask(name, input, {
                via: opts?.via?.map(resolveName),
                ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}),
                tools: opts?.tools?.map(resolveName),
                maxSteps: opts?.maxSteps,
                // Host fx.call — same capability / ledger / Runs path as any call.
                callTool: (tool, toolInput) => getFx().call(tool, toolInput),
              });
            } finally {
              stampAskTelemetry(telemetry, options.aiRuntime, name);
            }
          }
          throw new Error(`fx.ask: AI runtime is not configured for prompt "${name}"`);
        },
        () => options.aiRuntime?.lastExternal,
      );
    } as Fx["ask"],
    embed(model, text) {
      const name = resolveName(model);
      return gated(
        "embed",
        name,
        async () => {
          if (isDryRun()) {
            recordWouldHaveFired("embed", name);
            return [];
          }
          if (options.aiRuntime && typeof options.aiRuntime.embedVector === "function") {
            return options.aiRuntime.embedVector(name, text);
          }
          throw new Error(`fx.embed: AI runtime is not configured for model "${name}"`);
        },
        () => options.aiRuntime?.lastExternal,
      );
    },
    search(embed, query, opts) {
      const name = resolveName(embed);
      return gated("read", name, async () => {
        if (options.aiRuntime && "search" in options.aiRuntime) {
          const searchFn = (
            options.aiRuntime as {
              search?: (
                embed: string,
                query: unknown,
                opts?: FxSearchOptions,
              ) => Promise<unknown[]>;
            }
          ).search;
          if (typeof searchFn === "function") {
            return searchFn(name, query, opts);
          }
        }
        // Deterministic stub for tests without an index driver.
        if (typeof query === "string" && query.length > 0) {
          return [{ id: "stub", score: 1, text: query, topK: opts?.topK ?? 5 }];
        }
        return [];
      });
    },
    fetch(url, init) {
      return loadFxFetch().runFxFetch(gated, url, init);
    },
    decide<T>(decision: { name: string }, input: unknown) {
      return loadFxDecide().runFxDecide({
        gated,
        journal: options.journal,
        signal: currentAbortSignal(),
        now,
        runId: options.runId,
        tenantId: tenant.id,
        getSecret: async (secretName) => {
          const value = await gatedSecret(secretName, async () => secrets[secretName]);
          return typeof value === "string" && value.length > 0 ? value : undefined;
        },
        decision,
        input,
      }) as Promise<T>;
    },
    agent: {
      approve(id, opts) {
        return resolveAgentDecision(id, { decision: "approve", args: opts?.args });
      },
      deny(id, opts) {
        return resolveAgentDecision(id, { decision: "deny", reason: opts?.reason });
      },
    },
    run: function (agent, input, opts?: { readonly stream?: boolean; readonly threadId?: string }) {
      const name = resolveName(agent);
      const turn = agentTurn(input);
      if (opts?.stream) {
        let inner: (AsyncIterable<AgUiEvent> & { readonly result?: Promise<unknown> }) | undefined;
        let heldRunId: string | undefined;
        let markRun: () => void = () => undefined;
        const heldReady = new Promise<void>((resolve) => {
          markRun = resolve;
        });
        const gen = (async function* () {
          if (!options.aiRuntime) {
            await gated("ask", name, async () => {
              throw new Error(`fx.run: AI runtime is not configured for agent "${name}"`);
            });
            return;
          }
          const local = new AbortController();
          const unlink = linkAbort(currentAbortSignal(), local);
          try {
            await withAbortSignal(local.signal, async () => {
              // The inner tool loop journals each step. Recording the whole
              // stream as one ask effect would replay the run id and skip
              // the parked tool.
              capability.assert("ask", name);
              const events = await options.aiRuntime!.streamAgent(name, {
                ...turn,
                ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}),
                gates: (options.rlsGateNames ?? []).filter((gate) => gate !== "public"),
                userId: auth.userId,
                operatorId: operator.id,
                ...(options.journal ? { journal: options.journal } : {}),
                ...(options.flow !== undefined ? { flow: options.flow } : {}),
                tenantId: tenant.id,
                auth: {
                  userId: auth.userId,
                  scopes: auth.scopes,
                  verified: auth.verified,
                },
                callTool: (tool, toolInput) => getFx().call(tool, toolInput),
                recordCall: (tool, runId) => {
                  void gated(
                    "call",
                    tool,
                    async () => runId,
                    undefined,
                    (id) =>
                      typeof id === "string" && id.length > 0 ? { agentRunId: id } : undefined,
                  );
                },
                onRunId(id) {
                  heldRunId = id;
                  markRun();
                },
              });
              inner = events as AsyncIterable<AgUiEvent> & {
                readonly result?: Promise<unknown>;
              };
              const settled = inner.result?.then(
                () => undefined,
                () => undefined,
              );
              await Promise.race([heldReady, settled ?? Promise.resolve()]);
              await recordEffect(
                ledger,
                "ask",
                name,
                now,
                async () => heldRunId,
                undefined,
                (id) => (typeof id === "string" && id.length > 0 ? { agentRunId: id } : undefined),
              );
            });
            if (inner) yield* inner;
          } finally {
            unlink();
            if (!local.signal.aborted) local.abort();
          }
        })();
        Object.defineProperty(gen, "result", {
          enumerable: true,
          get() {
            return inner?.result;
          },
        });
        return gen;
      }
      return gated(
        "ask",
        name,
        async () => {
          if (options.aiRuntime) {
            return options.aiRuntime.runAgent(name, {
              ...turn,
              gates: (options.rlsGateNames ?? []).filter((gate) => gate !== "public"),
              userId: auth.userId,
              operatorId: operator.id,
              ...(options.journal ? { journal: options.journal } : {}),
              ...(options.flow !== undefined ? { flow: options.flow } : {}),
              tenantId: tenant.id,
              auth: {
                userId: auth.userId,
                scopes: auth.scopes,
                verified: auth.verified,
              },
              callTool: (tool, toolInput) => getFx().call(tool, toolInput),
              recordCall: (tool, runId) => {
                void gated(
                  "call",
                  tool,
                  async () => runId,
                  undefined,
                  (id) =>
                    typeof id === "string" && id.length > 0 ? { agentRunId: id } : undefined,
                );
              },
            });
          }
          return { ok: true, steps: 0, denials: [], output: input };
        },
        undefined,
        (result) => {
          if (!result || typeof result !== "object" || !("runId" in result)) return undefined;
          const id = (result as { runId?: unknown }).runId;
          return typeof id === "string" && id.length > 0 ? { agentRunId: id } : undefined;
        },
      );
    } as Fx["run"],
    stream(model, opts) {
      const name = resolveName(model);
      const chunks = (async function* () {
        await gated("ask", name, async () => undefined);
        if (isDryRun()) {
          recordWouldHaveFired("ask", name);
          return;
        }
        if (!options.aiRuntime) {
          throw new Error(`fx.stream: AI runtime is not configured for model "${name}"`);
        }
        // One cancellation channel: ambient ALS signal (Prompt 57) + local
        // controller aborted when the consumer stops iterating.
        const ambient = currentAbortSignal();
        const local = new AbortController();
        const unlink = linkAbort(ambient, local);
        try {
          for await (const text of options.aiRuntime.stream(name, {
            prompt: opts?.prompt,
            data: opts?.data,
            signal: local.signal,
            via: opts?.via?.map(resolveName),
          })) {
            if (local.signal.aborted) break;
            yield text;
          }
        } finally {
          unlink();
          if (!local.signal.aborted) local.abort();
        }
      })();
      return chunks;
    },
  };
}
