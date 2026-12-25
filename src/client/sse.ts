/**
 * Shared SSE frame pump for live subscribe and JSON streams.
 *
 * @module
 */

/** Comment a live read sends before closing because the credential no longer holds. */
const AUTH_END = ": oke:auth";

/** One parsed SSE data frame. */
export interface ParsedSseFrame {
  readonly event: unknown;
  readonly id: string | undefined;
}

/**
 * Text blocks of an SSE body, split on blank lines. A trailing partial block is
 * dropped. Leaving the loop, or the body failing, cancels the body so the
 * server stops producing.
 *
 * @param body - Response body
 * @param signal - Stops before the next read once aborted
 */
export async function* readSseBlocks(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      const blocks = buf.split("\n\n");
      buf = blocks.pop() ?? "";
      yield* blocks;
    }
  } finally {
    // Not awaited: a slow cancel must not hang or replace the caller's error.
    void reader.cancel().catch(() => undefined);
  }
}

/**
 * Shared frame pump. `[DONE]` and abort end the iterator without throwing; a
 * live read that ends on an expired or revoked credential throws `status: 401`.
 *
 * @param res - Fetch response
 * @param signal - Abort signal
 * @param onOpen - Called after content-type validation
 * @param onDone - Called when `[DONE]` arrives
 */
export async function* iterateSseFrames(
  res: Response,
  signal: AbortSignal,
  onOpen?: () => void,
  onDone?: () => void,
): AsyncGenerator<ParsedSseFrame> {
  if (signal.aborted) return;
  const ct = res.headers.get("content-type") ?? "";
  if (!res.ok || !res.body || !ct.includes("text/event-stream")) {
    const text = await res.text().catch(() => "");
    throw sseError(res.status, text);
  }
  onOpen?.();
  try {
    for await (const raw of readSseBlocks(res.body, signal)) {
      if (raw === AUTH_END) throw sseError(401, "");
      const frame = parseFrame(raw);
      if (signal.aborted) return;
      if (frame === "done") return onDone?.();
      if (frame) yield frame;
    }
  } catch (err) {
    // An aborted fetch rejects the pending read.
    if (!signal.aborted) throw err;
  }
}

/**
 * Parse one SSE block. `"done"` stops the pump; `null` skips empty blocks.
 *
 * @param raw - Text between blank lines
 */
function parseFrame(raw: string): ParsedSseFrame | "done" | null {
  const dataLines: string[] = [];
  let id: string | undefined;
  for (const line of raw.split("\n")) {
    if (line.startsWith("id:")) id = line.slice(3).replace(/^ /, "");
    if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (dataLines.length === 0) return null;
  const data = dataLines.join("\n");
  if (data === "[DONE]") return "done";
  return { event: JSON.parse(data) as unknown, id };
}

/** Build an Error with optional HTTP status. */
export function sseError(status: number, body: string): Error {
  let message = `HTTP ${status}`;
  if (body) {
    try {
      const json: unknown = JSON.parse(body);
      if (json !== null && typeof json === "object" && "error" in json) {
        const err = (
          json as {
            error?: { code?: string; message?: string; data?: { message?: string } };
          }
        ).error;
        message = err?.message ?? err?.data?.message ?? err?.code ?? message;
      }
    } catch {
      message = body.slice(0, 200);
    }
  }
  const e = new Error(message);
  (e as Error & { status?: number }).status = status;
  return e;
}
