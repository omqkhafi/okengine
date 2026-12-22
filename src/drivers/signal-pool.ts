/**
 * The `once` dispatcher of a signal bus: claims one message at a time and runs
 * up to `concurrency` handlers side by side.
 *
 * Claims are made one after another, so a claim always sees the ones before it:
 * a message whose ordering key is already running here is not claimable, and
 * per-key order is the table's rule, not this file's. A running message has its
 * lease renewed, so a long handler is not claimed again while it runs.
 */

/** Handlers one process runs at once when the app sets no `signal.concurrency`. */
export const SIGNAL_DEFAULT_CONCURRENCY = 4;

/** Claims one run of {@link createOncePool} makes before it returns, unless called again. */
const MAX_CLAIMS_PER_RUN = 1_000;

/**
 * Validate an app's `signal.concurrency`.
 *
 * @param value - Configured value, or `undefined` for the default
 */
export function resolveSignalConcurrency(value: number | undefined): number {
  if (value === undefined) return SIGNAL_DEFAULT_CONCURRENCY;
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`signal.concurrency must be an integer ≥ 1 (got ${String(value)})`);
  }
  return value;
}

/** What the dispatcher needs from a bus. */
export interface OncePoolOptions<Consumer, Job> {
  readonly concurrency: number;
  readonly leaseMs: number;
  /** The `once` subscriptions, read on every claim round. */
  consumers(): readonly Consumer[];
  /** Claim the next message for a consumer, or `undefined` when none is claimable. */
  claim(consumer: Consumer): Promise<Job | undefined>;
  /** Run the handler and settle the message. */
  run(job: Job, consumer: Consumer): Promise<void>;
  /** Push the lease of a running message forward. */
  renew(job: Job): Promise<void>;
  /** Deliveries that are not `once` (broadcast, live). Returns whether any happened. */
  others(): Promise<boolean>;
}

/** The dispatcher. */
export interface OncePool {
  /**
   * Deliver until nothing is claimable and nothing is running. Concurrent calls
   * share one run, which looks again for work committed before each call.
   */
  drain(): Promise<void>;
  /** Stop claiming and resolve when the running handlers have settled. */
  quiesce(): Promise<void>;
  /** Stop claiming and renewing without waiting. */
  close(): void;
}

/**
 * Create a `once` dispatcher.
 *
 * @param options - Bus callbacks and limits
 */
export function createOncePool<Consumer, Job>(options: OncePoolOptions<Consumer, Job>): OncePool {
  const running = new Set<Promise<void>>();
  const heartbeats = new Set<ReturnType<typeof setInterval>>();
  const renewEveryMs = Math.max(5, Math.floor(options.leaseMs / 3));
  let current: Promise<void> | null = null;
  let halted = false;
  /** Bumped by every `drain()` call, so the running loop knows to look again. */
  let calls = 0;
  /** Where the next claim round starts, so no subscription is starved. */
  let turn = 0;
  /** Bumped when a job settles: its key may be claimable now. */
  let settled = 0;
  let failure: { readonly error: unknown } | undefined;
  let changed = Promise.withResolvers<void>();

  function wake(): void {
    changed.resolve();
    changed = Promise.withResolvers<void>();
  }

  function start(job: Job, consumer: Consumer): void {
    const heartbeat = setInterval(() => {
      // A failed renewal only shortens the lease; the next tick tries again.
      void options.renew(job).catch(() => {});
    }, renewEveryMs);
    heartbeat.unref?.();
    heartbeats.add(heartbeat);
    const done: Promise<void> = options
      .run(job, consumer)
      .catch((error: unknown) => {
        failure ??= { error };
      })
      .finally(() => {
        clearInterval(heartbeat);
        heartbeats.delete(heartbeat);
        running.delete(done);
        settled += 1;
        wake();
      });
    running.add(done);
  }

  /** Claim until every slot is taken or no subscription has a message. */
  async function fill(limit: number): Promise<number> {
    const consumers = options.consumers();
    let claimed = 0;
    let empty = 0;
    while (
      !halted &&
      running.size < options.concurrency &&
      claimed < limit &&
      empty < consumers.length
    ) {
      const consumer = consumers[turn++ % consumers.length]!;
      const job = await options.claim(consumer);
      if (job === undefined) {
        empty += 1;
        continue;
      }
      empty = 0;
      claimed += 1;
      start(job, consumer);
    }
    return claimed;
  }

  async function loop(): Promise<void> {
    let seen = calls;
    let claims = 0;
    for (;;) {
      const next = changed.promise;
      const before = settled;
      if (calls !== seen) {
        seen = calls;
        claims = 0;
      }
      const claimed = await fill(MAX_CLAIMS_PER_RUN - claims);
      claims += claimed;
      const delivered = halted ? false : await options.others();
      if (failure !== undefined) {
        const { error } = failure;
        failure = undefined;
        throw error;
      }
      // A job that settled during this round may have freed a key the claims above
      // still saw in flight, so look again before going idle.
      if (claimed > 0 || delivered || calls !== seen || settled !== before) continue;
      if (running.size === 0) return;
      await next;
    }
  }

  return {
    drain() {
      calls += 1;
      if (current === null) {
        current = loop().finally(() => {
          current = null;
        });
      } else {
        wake();
      }
      return current;
    },
    async quiesce() {
      halted = true;
      wake();
      await current?.catch(() => {});
      await Promise.all(running);
    },
    close() {
      halted = true;
      for (const heartbeat of heartbeats) clearInterval(heartbeat);
      heartbeats.clear();
      wake();
    },
  };
}
