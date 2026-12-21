/**
 * OKID random-byte pool and string scratch buffer.
 *
 * One CSPRNG call (`crypto.getRandomValues`) fills a {@link POOL_BYTES} pool;
 * ids consume it by offset, so the per-id cost is a typed-array read instead
 * of a fresh allocation plus a CSPRNG call. Entropy is unchanged: every byte
 * still comes from the CSPRNG, and a byte is handed out exactly once (the
 * offset only moves forward, and a refill overwrites bytes that were already
 * consumed).
 *
 * Concurrency: JS runs one task at a time per isolate and nothing here awaits,
 * so {@link takeBytes} → read → advance is atomic. Each worker / isolate loads
 * its own module instance, hence its own pool; nothing is shared across
 * threads.
 *
 * Strings are built by writing char codes into a reused scratch buffer and
 * decoding once ({@link decodeScratch}) — measured far cheaper on Bun than
 * 21 `+=` concatenations, which build a rope that must be flattened.
 *
 * The pool is process memory: ids are application identifiers, never secrets.
 */

/** Pool size. One refill serves ~780 default ids. */
const POOL_BYTES = 16_384;

/** Random bytes; valid region is `[offset, POOL_BYTES)`. */
export const pool: Uint8Array = new Uint8Array(POOL_BYTES);

/** Next unread byte. Starts exhausted so the first call fills the pool. */
let offset = POOL_BYTES;

/**
 * Reserve `count` fresh, never-before-served bytes (`count <= POOL_BYTES`).
 *
 * @param count - Number of bytes needed
 * @returns Start index into {@link pool}
 */
export function takeBytes(count: number): number {
  if (offset + count > POOL_BYTES) {
    crypto.getRandomValues(pool);
    offset = 0;
  }
  const start = offset;
  offset += count;
  return start;
}

/** Scratch for building ids: up to 32 prefix chars + 128 body chars. */
export const scratch: Uint8Array = new Uint8Array(160);

const scratchBuffer: Buffer | undefined =
  typeof Buffer === "undefined"
    ? undefined
    : Buffer.from(scratch.buffer, scratch.byteOffset, scratch.byteLength);
const latin1 = new TextDecoder("latin1");

/**
 * Decode `scratch[0, length)` (ASCII only) to a string.
 *
 * @param length - Number of chars written to {@link scratch}
 */
export function decodeScratch(length: number): string {
  return scratchBuffer !== undefined
    ? scratchBuffer.toString("latin1", 0, length)
    : latin1.decode(scratch.subarray(0, length));
}
