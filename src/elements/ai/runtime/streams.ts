/**
 * Streamed asks and raw model token streams.
 *
 * @module
 */

import { currentAbortSignal } from "../../../kernel/abort-scope.ts";
import { isRetryableAiError } from "../errors.ts";
import { createEventQueue, emitAssistantText, type AgUiEvent } from "../events.ts";
import {
  AI_DEFAULT_MAX_STEPS,
  askUserContent,
  parsePromptRef,
  promptContentFromInput,
  tokenFields,
} from "./helpers.ts";
import { type AiRuntimeContext } from "./context.ts";
import { toolLoop } from "./tool-loop.ts";
import { type AiAskOptions, type AiStreamOptions } from "./types.ts";

/**
 * Ask and yield AG-UI events.
 *
 * @param ctx - Runtime state
 * @param prompt - Prompt name
 * @param input - Prompt input
 * @param opts - via / tools / callTool
 */
export function streamAskPrompt(
  ctx: AiRuntimeContext,
  prompt: string,
  input: unknown,
  opts: AiAskOptions | undefined,
): AsyncIterable<AgUiEvent> {
  const { prompts, models, journal, clientFor } = ctx;
  const queue = createEventQueue();
  const runId = `ask-${++ctx.runSeq}`;
  const signal = currentAbortSignal();
  void (async () => {
    try {
      queue.emit({ type: "RUN_STARTED", threadId: "default", runId });
      const tools = opts?.tools ?? [];
      if (tools.length > 0) {
        const pin = parsePromptRef(prompt);
        const decl = prompts.get(pin.name) ?? prompts.get(prompt);
        if (!decl) throw new Error(`ai: unknown prompt "${prompt}"`);
        const via =
          opts?.via ?? decl.via ?? (decl.model ? [decl.model] : [...models.keys()].slice(0, 1));
        const modelName = via[0];
        if (!modelName) throw new Error(`ai: no model for prompt "${prompt}"`);
        const client = await clientFor(modelName);
        const loop = await toolLoop(ctx, {
          client,
          modelName,
          messages: [{ role: "user", content: askUserContent(input, decl.out) }],
          tools,
          maxSteps: opts?.maxSteps ?? AI_DEFAULT_MAX_STEPS,
          agentLabel: prompt,
          callTool: opts?.callTool,
          emit: queue.emit,
          signal,
        });
        queue.emit({
          type: "RUN_FINISHED",
          threadId: "default",
          runId,
          result: { cost: loop.cost, stopReason: loop.stopReason, output: loop.output },
          ...(tokenFields(loop).inputTokens !== undefined ||
          tokenFields(loop).outputTokens !== undefined
            ? { usage: [tokenFields(loop)] }
            : {}),
        });
      } else {
        const output = await ctx.self!.ask(prompt, input, opts);
        emitAssistantText(queue.emit, "m-1", JSON.stringify(output));
        const spent = journal.at(-1)?.cost ?? 0;
        queue.emit({
          type: "RUN_FINISHED",
          threadId: "default",
          runId,
          result: { cost: spent, stopReason: "completed", output },
        });
      }
      queue.finish();
    } catch (err) {
      queue.emit({
        type: "RUN_ERROR",
        message: err instanceof Error ? err.message : String(err),
        ...(err instanceof Error && err.name !== "Error" ? { code: err.name } : {}),
      });
      queue.finish();
    }
  })();
  return queue.events;
}

/**
 * Stream model tokens (real driver stream; fails loud if unsupported).
 *
 * @param ctx - Runtime state
 * @param model - Model name
 * @param streamOpts - Prompt / data / signal
 */
export async function* streamModelTokens(
  ctx: AiRuntimeContext,
  model: string,
  streamOpts: AiStreamOptions | undefined,
): AsyncGenerator<string> {
  const { clientFor, wireModel } = ctx;
  const via = [model, ...(streamOpts?.via ?? []).filter((name) => name !== model)];
  const content =
    streamOpts?.data !== undefined
      ? promptContentFromInput(streamOpts.data)
      : promptContentFromInput(streamOpts?.prompt ?? "");
  let lastError: unknown;
  for (const modelName of via) {
    let yielded = false;
    try {
      const client = await clientFor(modelName);
      if (!client.stream) {
        throw new Error(
          `ai: model "${modelName}" (driver ${client.driverId}) does not support stream`,
        );
      }
      for await (const chunk of client.stream({
        model: wireModel(modelName, client),
        messages: [{ role: "user", content }],
        signal: streamOpts?.signal,
      })) {
        if (chunk.text) {
          yielded = true;
          yield chunk.text;
        }
      }
      return;
    } catch (err) {
      lastError = err;
      if (yielded || !isRetryableAiError(err)) {
        throw err instanceof Error ? err : new Error(String(err));
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`ai: all models failed to stream: ${String(lastError)}`);
}
