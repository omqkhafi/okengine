/**
 * The `once` dispatcher of a signal bus: claims one message at a time and runs
 * up to `concurrency` handlers side by side.
 *
 * Claims are made one after another, so a claim always sees the ones before it:
 * a message whose ordering key is already running here is not claimable, and
 * per-key order is the storage's claim rule (the postgres table, the redis
 * stream), not this file's. A running message has its lease renewed, so a long
 * handler is not claimed again while it runs. Shutdown waits for running
 * handlers up to a deadline.
 */

import { withAbortSignal } from "../kernel/abort-scope.ts";

/** How long a shutdown waits for running handlers when `signal.shutdownTimeoutMs` is unset. */
export const SIGNAL_DEFAULT_SHUTDOWN_TIMEOUT_MS = 25_000;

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

/**
 * Validate an app's `signal.shutdownTimeoutMs`.
 *
 * @param value - Configured value, or `undefined` for the default
 */
export function resolveSignalShutdownTimeout(value: number | undefined): number {
  if (value === undefined) return SIGNAL_DEFAULT_SHUTDOWN_TIMEOUT_MS;
  // `setTimeout` fires at once above 2^31 - 1.
  if (!Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new TypeError(
      `signal.shutdownTimeoutMs must be an integer from 0 to 2147483647 (got ${String(value)})`,
    );
  }
  return value;
}

/** One job of the shutdown log. */
export function describeSignalJob(
  signal: string,
  id: string,
  key: string | null,
  attempt: number,
): string {
  return `${signal} ${id}${key === null ? "" : ` key=${key}`} attempt=${attempt}`;
}

/** What the dispatcher needs from a bus. */
export interface OncePoolOptions<Consumer, Job> {
  readonly concurrency: number;
  readonly leaseMs: number;
  /** The `once` subscriptions, read on every claim round. */
  consumers(): readonly Consumer[];
  /** Claim the next message for a consumer, or `undefined` when none is claimable. */
  claim(consumer: Consumer): Promise<Job | undefined>;
  /**
   * Run the handler and settle the message. `signal` aborts when the shutdown
   * deadline cuts the job; a cut job must not be settled.
   */
  run(job: Job, consumer: Consumer, signal: AbortSignal): Promise<void>;
  /** Name a job in the log of jobs cut at shutdown. */
  describe(job: Job): string;
  /** Push the lease of a running message forward. */
  renew(job: Job): Promise<void>;
  /** Deliveries that are not `once` (broadcast, live). Returns whether any happened. */
  others(): Promise<boolean>;
  /** How long `quiesce` waits for running handlers. */
  readonly shutdownTimeoutMs?: number;
  /** While handlers run, look for new messages this often (ms). Unset waits to be woken. */
  readonly idlePollMs?: number;
}

/** The dispatcher. */
export interface OncePool {
  /**
   * Deliver until nothing is claimable and nothing is running. Concurrent calls
   * share one run, which looks again for work committed before each call.
   */
  drain(): Promise<void>;
  /** Make a run that is waiting on its handlers look for new messages. */
  wake(): void;
  /**
   * Stop claiming and resolve when the running handlers have settled, or at the
   * shutdown deadline: handlers still running are aborted and their leases are
   * left to lapse, so their messages run again.
   */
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
  interface Running {
    readonly job: Job;
    readonly abort: AbortController;
  }
  const running = new Map<Promise<void>, Running>();
  const shutdownTimeoutMs = resolveSignalShutdownTimeout(options.shutdownTimeoutMs);
  /** Aborted at the deadline: deliveries that are not `once`. */
  const othersAbort = new AbortController();
  let othersBusy = false;
  let stopping: Promise<void> | undefined;
  /** Resolves when the deadline has passed, so `drain` callers stop waiting too. */
  const cut = Promise.withResolvers<void>();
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
    const abort = new AbortController();
    abort.signal.addEventListener("abort", () => clearInterval(heartbeat), { once: true });
    const done: Promise<void> = withAbortSignal(abort.signal, () =>
      options.run(job, consumer, abort.signal),
    )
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
    running.set(done, { job, abort });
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
      let delivered = false;
      if (!halted) {
        othersBusy = true;
        try {
          delivered = await withAbortSignal(othersAbort.signal, () => options.others());
        } finally {
          othersBusy = false;
        }
      }
      if (failure !== undefined) {
        const { error } = failure;
        failure = undefined;
        throw error;
      }
      // A job that settled during this round may have freed a key the claims above
      // still saw in flight, so look again before going idle.
      if (claimed > 0 || delivered || calls !== seen || settled !== before) continue;
      if (running.size === 0) return;
      await untilChanged(next);
    }
  }

  async function untilChanged(next: Promise<void>): Promise<void> {
    if (options.idlePollMs === undefined) return next;
    const poll = Promise.withResolvers<void>();
    const timer = setTimeout(poll.resolve, options.idlePollMs);
    try {
      await Promise.race([next, poll.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The deadline passed: abort what still runs and stop waiting for it. */
  function cutRunning(): void {
    const jobs = [...running.values()].map((r) => options.describe(r.job));
    if (othersBusy) jobs.push("a broadcast or live delivery");
    if (jobs.length === 0) return;
    console.warn(
      `oke: signal shutdown deadline (${shutdownTimeoutMs} ms) reached; aborted ${jobs.length} ` +
        `running job(s), which run again when their lease lapses: ${jobs.join("; ")}`,
    );
    const reason = new DOMException("signal shutdown deadline reached", "AbortError");
    for (const { abort } of running.values()) abort.abort(reason);
    othersAbort.abort(reason);
    running.clear();
    heartbeats.clear();
    cut.resolve();
    wake();
  }

  async function stop(): Promise<void> {
    const settledAll = (async () => {
      await current?.catch(() => {});
      await Promise.all(running.keys());
    })();
    const deadline = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => deadline.resolve(true), shutdownTimeoutMs);
    try {
      if (await Promise.race([settledAll.then(() => false), deadline.promise])) cutRunning();
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    drain() {
      calls += 1;
      if (current === null) {
        current = Promise.race([loop(), cut.promise]).finally(() => {
          current = null;
        });
      } else {
        wake();
      }
      return current;
    },
    wake,
    quiesce() {
      halted = true;
      wake();
      // Shared, so a second caller does not start a second deadline.
      return (stopping ??= stop());
    },
    close() {
      halted = true;
      for (const heartbeat of heartbeats) clearInterval(heartbeat);
      heartbeats.clear();
      wake();
    },
  };
}
