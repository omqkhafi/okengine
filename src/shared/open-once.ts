/**
 * One lazy open shared by every caller. `if (!x) x = await open()` lets each
 * caller that arrives during the first open start its own, and all but the last
 * are lost: never closed, and on a memory driver written to and never read.
 */

/** A connection, bucket or bus that opens on first use. */
export interface OpenOnce<T> {
  /**
   * What is open now, without a promise: read it first on a hot path. `undefined`
   * before the first open, after a failed one, and after {@link OpenOnce.close}.
   */
  readonly value: T | undefined;
  /** Open, or join the open in flight. A failed open is forgotten, so the next call retries. */
  open(): Promise<T>;
  /**
   * Wait for an open in flight, then close what it opened. Concurrent calls share
   * one close, and `value` stays readable until it ends: a handler that drains
   * during the close still finds the open handle. A later {@link OpenOnce.open} opens again.
   */
  close(): Promise<void>;
}

/**
 * Keep the pending promise of an open, not only its value.
 *
 * @param open - Opens it; runs once until it fails or is closed
 * @param close - Closes what `open` returned
 */
export function openOnce<T extends object>(
  open: () => Promise<T>,
  close?: (opened: T) => Promise<void> | void,
): OpenOnce<T> {
  let value: T | undefined;
  let pending: Promise<T> | undefined;
  let closing: Promise<void> | undefined;

  async function run(): Promise<T> {
    return (value = await open());
  }

  function start(): Promise<T> {
    const attempt = run();
    pending = attempt;
    attempt.catch(() => {
      if (pending === attempt) pending = undefined;
    });
    return attempt;
  }

  async function shut(opening: Promise<T>): Promise<void> {
    try {
      const opened = await opening.catch(() => undefined);
      if (opened !== undefined) await close?.(opened);
    } finally {
      // A failed open cleared `pending` itself, and a retry may hold it by now.
      if (pending === opening) {
        pending = undefined;
        value = undefined;
      }
      closing = undefined;
    }
  }

  return {
    get value() {
      return value;
    },
    open: () => pending ?? start(),
    async close() {
      if (pending !== undefined) closing ??= shut(pending);
      await closing;
    },
  };
}
