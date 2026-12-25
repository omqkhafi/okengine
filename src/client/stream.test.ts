/**
 * How a finite stream ends for the reader, and when the server is told to stop.
 */

import { describe, expect, test } from "bun:test";
import { readAgentEvents } from "./agent.ts";
import { createClient } from "./create.ts";
import type { AppOf, ClientOptions } from "./types.ts";

type ChatApp = AppOf<{
  chat: {
    say: { in: Record<string, never>; out: number; method: "GET"; path: "/say"; stream: true };
  };
}>;

const SSE = { headers: { "content-type": "text/event-stream" } };
const encoder = new TextEncoder();

function client(base: string, opts: ClientOptions = {}) {
  return createClient<ChatApp>(base, {
    ...opts,
    $routes: { chat: { say: { method: "GET", path: "/say", stream: true } } },
  });
}

/** A client whose response body is exactly `chunks`, then closed. */
function scripted(...chunks: string[]) {
  return client("http://app.test", {
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
          },
        }),
        SSE,
      ),
  });
}

/** Read to the end. `error` is what the loop threw, if anything. */
async function drain(stream: AsyncIterable<unknown>): Promise<{ got: unknown[]; error: unknown }> {
  const got: unknown[] = [];
  try {
    for await (const item of stream) got.push(item);
  } catch (error) {
    return { got, error };
  }
  return { got, error: undefined };
}

/** A real server that writes `first`, leaves the response open, and records `cancel()`. */
function openServer(first: string) {
  const cancelled = Promise.withResolvers<true>();
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(first));
          },
          cancel() {
            cancelled.resolve(true);
          },
        }),
        SSE,
      ),
  });
  return {
    url: server.url.origin,
    cancelled: (): Promise<boolean> =>
      Promise.race([cancelled.promise, Bun.sleep(1_000).then(() => false)]),
    [Symbol.dispose]: (): void => void server.stop(true),
  };
}

describe("client stream — end of body", () => {
  test("frames then [DONE] end cleanly", async () => {
    const api = scripted("data: 1\n\ndata: 2\n\ndata: [DONE]\n\n");
    expect(await drain(api.chat.say({}))).toEqual({ got: [1, 2], error: undefined });
  });

  test("[DONE] split across two chunks", async () => {
    const api = scripted("data: 1\n\ndata: [DO", "NE]\n\n");
    expect(await drain(api.chat.say({}))).toEqual({ got: [1], error: undefined });
  });

  test("frames after [DONE] are ignored", async () => {
    const api = scripted("data: 1\n\ndata: [DONE]\n\ndata: 2\n\n");
    expect(await drain(api.chat.say({}))).toEqual({ got: [1], error: undefined });
  });

  test.each([
    ["between frames", "data: 1\n\n"],
    ["in the middle of a frame", 'data: 1\n\ndata: {"a":'],
  ])("a body cut %s yields what arrived, then throws", async (_name, body) => {
    const { got, error } = await drain(scripted(body).chat.say({}));
    expect(got).toEqual([1]);
    expect((error as Error).message).toBe("stream ended before [DONE]");
  });
});

describe("client stream — abort and early leave", () => {
  test("abort while reading ends without throwing", async () => {
    using server = openServer("data: 1\n\n");
    const abort = new AbortController();
    const got: unknown[] = [];
    for await (const item of client(server.url, { signal: abort.signal }).chat.say({})) {
      got.push(item);
      setTimeout(() => abort.abort(), 20);
    }
    expect(got).toEqual([1]);
  });

  test("abort before the response arrives ends without throwing", async () => {
    using server = openServer("data: 1\n\n");
    const api = client(server.url, { signal: AbortSignal.abort() });
    expect(await drain(api.chat.say({}))).toEqual({ got: [], error: undefined });
  });

  test("break cancels the server's stream", async () => {
    using server = openServer("data: 1\n\n");
    for await (const _ of client(server.url).chat.say({})) break;
    expect(await server.cancelled()).toBe(true);
  });

  test("a connection left open after [DONE] is cancelled", async () => {
    using server = openServer("data: 1\n\ndata: [DONE]\n\n");
    const api = client(server.url);
    expect(await drain(api.chat.say({}))).toEqual({ got: [1], error: undefined });
    expect(await server.cancelled()).toBe(true);
  });

  test("break in the agent reader cancels the server's stream", async () => {
    using server = openServer('data: {"type":"RUN_STARTED","threadId":"t","runId":"r"}\n\n');
    for await (const _ of readAgentEvents(await fetch(server.url))) break;
    expect(await server.cancelled()).toBe(true);
  });
});
