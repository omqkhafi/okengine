/**
 * `fx.ask`: model fallback chain, repair, budgets and the ask journal.
 *
 * @module
 */

import { type AiMessage } from "../../../drivers/ai-types.ts";
import { currentAbortSignal } from "../../../kernel/abort-scope.ts";
import {
  isRetryableAiError,
  mergeAskAbortSignal,
  outExpectsVia,
  resolveTimeoutMs,
} from "../errors.ts";
import {
  AiSchemaValidationError,
  coerceModelObject,
  promptResponseFormat,
  validatePromptOut,
  type AiSchemaMismatch,
} from "../schema.ts";
import {
  AI_DEFAULT_MAX_STEPS,
  AI_SAME_MODEL_RETRY_BACKOFF_MS,
  addUsageTokens,
  askUserContent,
  parsePromptRef,
  pushObservability,
  tokenFields,
} from "./helpers.ts";
import { type AiRuntimeContext } from "./context.ts";
import { toolLoop } from "./tool-loop.ts";
import { type AiAskOptions, type AiFallbackAttempt, type AiJournalEntry } from "./types.ts";

/**
 * Ask a prompt with optional model fallback chain and optional tools.
 *
 * @param ctx - Runtime state
 * @param prompt - Prompt name
 * @param input - Prompt input
 * @param opts - via / tools / callTool / allowPii
 */
export async function askPrompt(
  ctx: AiRuntimeContext,
  prompt: string,
  input: unknown,
  opts: AiAskOptions | undefined,
): Promise<Record<string, unknown>> {
  const { prompts, models, journal, now, journalingForced, egress, clientFor, wireModel } = ctx;
  const pin = parsePromptRef(prompt);
  const decl = prompts.get(pin.name) ?? prompts.get(prompt);
  if (!decl) throw new Error(`ai: unknown prompt "${prompt}"`);
  if (pin.version !== undefined && decl.version !== undefined && pin.version !== decl.version) {
    throw new Error(`ai: unknown prompt "${prompt}"`);
  }
  const version = decl.version;
  const started = now();
  const tools = opts?.tools ?? [];
  const signal = mergeAskAbortSignal(
    resolveTimeoutMs(opts?.timeout ?? decl.timeout),
    currentAbortSignal(),
  );

  const via = opts?.via ?? decl.via ?? (decl.model ? [decl.model] : [...models.keys()].slice(0, 1));
  const attempts: AiFallbackAttempt[] = [];
  let lastError: string | undefined;
  let lastSchema: AiSchemaMismatch | undefined;
  let totalCost = 0;
  const totalTokens: { inputTokens?: number; outputTokens?: number } = {};
  const userContent = askUserContent(input, decl.out);
  const responseFormat = promptResponseFormat(prompt, decl.out);

  const pushJournal = (entry: Omit<AiJournalEntry, "inputTokens" | "outputTokens">): void => {
    pushObservability(journal, {
      ...entry,
      ...tokenFields(totalTokens),
    });
  };

  const assertAskBudget = (spent: number): void => {
    const cap = decl.budget?.maxCostPerCall;
    if (cap === undefined || spent <= cap) return;
    const message = `ai: prompt "${prompt}" exceeded maxCostPerCall ${cap}`;
    if (journalingForced) {
      pushJournal({
        prompt,
        ...(version !== undefined ? { version } : {}),
        input,
        output: { error: message },
        attempts: [...attempts],
        outcome: "budget_exceeded",
        cost: spent,
        latencyMs: Math.max(0, now() - started),
        at: now(),
      });
    }
    const err = new Error(message);
    err.name = "AiBudgetExceededError";
    throw err;
  };

  for (const modelName of via) {
    let sameModelTries = 0;
    let repaired = false;
    let advance = true;
    while (sameModelTries < 2 && advance) {
      sameModelTries++;
      const attemptStart = now();
      try {
        const client = await clientFor(modelName);
        let raw: unknown;
        let attemptCost = 0;
        const sent: AiMessage[] = [{ role: "user", content: userContent }];

        if (tools.length > 0) {
          const loop = await toolLoop(ctx, {
            client,
            modelName,
            messages: [{ role: "user", content: userContent }],
            tools,
            maxSteps: opts?.maxSteps ?? AI_DEFAULT_MAX_STEPS,
            agentLabel: prompt,
            ...(responseFormat !== undefined ? { responseFormat } : {}),
            callTool: opts?.callTool,
            ...(signal !== undefined ? { signal } : {}),
          });
          raw = loop.lastToolResult !== undefined && !loop.text ? loop.lastToolResult : loop.raw;
          attemptCost = loop.cost;
          totalCost += attemptCost;
          addUsageTokens(totalTokens, loop);
          assertAskBudget(totalCost);
          if (loop.denials.length > 0 && loop.trail.every((t) => t.status === "denied")) {
            throw new Error(
              `ai: all tool calls denied for prompt "${prompt}": ${loop.denials[0]?.reason}`,
            );
          }
        } else {
          const result = await client.complete({
            model: wireModel(modelName, client),
            messages: sent,
            ...(responseFormat !== undefined ? { responseFormat } : {}),
            ...(signal !== undefined ? { signal } : {}),
          });
          if (result.external !== undefined) {
            egress.lastExternal = result.external;
          }
          attemptCost = result.usage?.cost ?? 0;
          totalCost += attemptCost;
          addUsageTokens(totalTokens, result.usage);
          assertAskBudget(totalCost);
          // Prefer assistant text — `raw` is often the transport envelope
          // (OpenAI chat.completion object), which must not shadow the content.
          raw =
            typeof result.text === "string" && result.text.length > 0
              ? result.text
              : result.raw !== undefined
                ? result.raw
                : result.text;
        }

        const latencyMs = Math.max(0, now() - attemptStart);

        try {
          const coerced = coerceModelObject(raw);
          const prepared = outExpectsVia(decl.out) ? { ...coerced, via: modelName } : coerced;
          const validated = decl.out
            ? validatePromptOut(prompt, version, decl.out, prepared)
            : prepared;
          // Always report the winning logical model for recovery chains.
          const output = { ...validated, via: modelName };
          attempts.push({
            model: modelName,
            ok: true,
            cost: attemptCost,
            latencyMs,
            at: now(),
          });
          if (journalingForced) {
            pushJournal({
              prompt,
              ...(version !== undefined ? { version } : {}),
              input,
              output,
              attempts: [...attempts],
              outcome: "ok",
              cost: totalCost,
              latencyMs: Math.max(0, now() - started),
              at: now(),
            });
          }
          return output;
        } catch (err) {
          if (err instanceof AiSchemaValidationError) {
            lastSchema = err.mismatch;
            attempts.push({
              model: modelName,
              ok: true,
              cost: attemptCost,
              latencyMs,
              at: now(),
            });
            if (journalingForced) {
              pushJournal({
                prompt,
                ...(version !== undefined ? { version } : {}),
                input,
                output: coerceModelObject(raw),
                attempts: [...attempts],
                outcome: "schema_invalid",
                cost: totalCost,
                latencyMs: Math.max(0, now() - started),
                schemaMismatch: err.mismatch,
                at: now(),
              });
            }
            if (decl.repair === 1 && !repaired) {
              repaired = true;
              const follow = await client.complete({
                model: wireModel(modelName, client),
                messages: [
                  ...sent,
                  {
                    role: "user",
                    content: `Schema mismatch: ${err.message}. Reply with JSON only.`,
                  },
                ],
                ...(responseFormat !== undefined ? { responseFormat } : {}),
                ...(signal !== undefined ? { signal } : {}),
              });
              const repairCost = follow.usage?.cost ?? 0;
              totalCost += repairCost;
              addUsageTokens(totalTokens, follow.usage);
              attempts.push({
                model: modelName,
                ok: true,
                cost: repairCost,
                latencyMs: Math.max(0, now() - attemptStart),
                at: now(),
              });
              assertAskBudget(totalCost);
              let repairRaw: unknown =
                typeof follow.text === "string" && follow.text.length > 0
                  ? follow.text
                  : follow.raw !== undefined
                    ? follow.raw
                    : follow.text;
              try {
                const coerced = coerceModelObject(repairRaw);
                const prepared = outExpectsVia(decl.out) ? { ...coerced, via: modelName } : coerced;
                const validated = validatePromptOut(prompt, version, decl.out, prepared);
                const output = { ...validated, via: modelName };
                if (journalingForced) {
                  pushJournal({
                    prompt,
                    ...(version !== undefined ? { version } : {}),
                    input,
                    output,
                    attempts: [...attempts],
                    outcome: "ok",
                    cost: totalCost,
                    latencyMs: Math.max(0, now() - started),
                    at: now(),
                  });
                }
                return output;
              } catch (again) {
                if (again instanceof AiSchemaValidationError && journalingForced) {
                  pushJournal({
                    prompt,
                    ...(version !== undefined ? { version } : {}),
                    input,
                    output: coerceModelObject(repairRaw),
                    attempts: [...attempts],
                    outcome: "schema_invalid",
                    cost: totalCost,
                    latencyMs: Math.max(0, now() - started),
                    schemaMismatch: again.mismatch,
                    at: now(),
                  });
                }
                throw again;
              }
            }
            throw err;
          }
          throw err;
        }
      } catch (err) {
        if (err instanceof AiSchemaValidationError) throw err;
        if (err instanceof Error && err.name === "AiBudgetExceededError") throw err;
        lastError = err instanceof Error ? err.message : String(err);
        attempts.push({
          model: modelName,
          ok: false,
          error: lastError,
          cost: 0,
          latencyMs: Math.max(0, now() - attemptStart),
          at: now(),
        });

        if (!isRetryableAiError(err)) {
          if (journalingForced) {
            pushJournal({
              prompt,
              ...(version !== undefined ? { version } : {}),
              input,
              output: { error: lastError },
              attempts,
              outcome: "provider_error",
              cost: totalCost,
              latencyMs: Math.max(0, now() - started),
              at: now(),
            });
          }
          throw err instanceof Error ? err : new Error(String(err));
        }

        if (sameModelTries < 2) {
          await new Promise((r) => setTimeout(r, AI_SAME_MODEL_RETRY_BACKOFF_MS));
          continue;
        }
        advance = true;
        break;
      }
    }
  }

  if (journalingForced) {
    pushJournal({
      prompt,
      ...(version !== undefined ? { version } : {}),
      input,
      output: { error: lastError },
      attempts,
      outcome: lastSchema ? "schema_invalid" : "provider_error",
      cost: totalCost,
      latencyMs: Math.max(0, now() - started),
      ...(lastSchema ? { schemaMismatch: lastSchema } : {}),
      at: now(),
    });
  }
  throw new Error(`ai: all models failed for prompt "${prompt}": ${lastError}`);
}
