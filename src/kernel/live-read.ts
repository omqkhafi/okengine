/**
 * Live reads: `fx.live(s.tasks, { query })` — lazy chunk.
 *
 * OKModel owns the read. `table.watch({ query }, handler)` runs `find(query)`
 * through the scoped, guarded client, listens on every table the statement
 * reads, hashes the rows, and calls the handler only when they changed. OKE
 * owns the transport: the newest snapshot waiting for one client, the frame
 * id, resume, and the limits.
 *
 * OKModel does not hand its row hash to the handler, so the frame id is the
 * SHA-256 of the `{ rows }` body this module sends ({@link frameId}). It only
 * answers "does this client already hold this snapshot"; whether rows changed
 * stays OKModel's call.
 */

import type { LiveConfig } from "../config/index.ts";
import { throwOke } from "./errors.ts";

/** Defaults for `live` in `oke.config.ts`. */
export const LIVE_READ_DEFAULTS: Required<LiveConfig> = { maxPerPrincipal: 100, max: 10_000 };

/** The part of an OKModel watch subscription a live read uses. */
interface Watch {
  run(): Promise<void>;
  stop(): Promise<void>;
}

/** The part of a table of the scoped client a live read uses. */
interface Watchable {
  watch(
    options: { readonly query: object; readonly onError: (error: unknown) => void },
    handler: (rows: readonly unknown[]) => void,
  ): Watch;
}

/** One frame of a live read. */
export interface LiveReadFrame {
  /** Id of this snapshot: equal rows give an equal id. */
  readonly id: string;
  readonly data: { readonly rows: readonly unknown[] };
}

/** One open live read. */
export interface LiveRead {
  /** Resolves after the first read. Rejects when the limit or the read refuses. */
  ready(): Promise<void>;
  /** The newest unsent snapshot, waiting for one; `undefined` once closed. */
  next(): Promise<LiveReadFrame | undefined>;
  /** Stop the OKModel watch and free the slot. Idempotent. */
  close(): void;
}

/** What {@link openLiveRead} needs. */
export interface OpenLiveReadOptions {
  /** A table of the scoped `fx.store(db)` client. */
  readonly table: unknown;
  /** What `find` takes. `limit` is required. */
  readonly query: unknown;
  /** `Last-Event-ID`: a first snapshot with this id is not sent. */
  readonly afterId?: string | undefined;
  /** Who is counted. `null` (anonymous) counts against `max` only. */
  readonly principal: string | null;
  /** The instance's limits object. Its identity is the instance: counts hang off it. */
  readonly limits: LiveConfig;
}

interface Instance {
  total: number;
  readonly byPrincipal: Map<string, number>;
  readonly open: Set<() => void>;
}

const instances = new WeakMap<LiveConfig, Instance>();

function instanceOf(limits: LiveConfig): Instance {
  let instance = instances.get(limits);
  if (instance === undefined) {
    instance = { total: 0, byPrincipal: new Map(), open: new Set() };
    instances.set(limits, instance);
  }
  return instance;
}

/**
 * Take one slot, or refuse with OKE1119.
 *
 * @param limits - The instance's limits
 * @param principal - Who is counted
 * @returns Frees the slot, once
 */
function acquire(limits: LiveConfig, principal: string | null): () => void {
  const instance = instanceOf(limits);
  const max = limits.max ?? LIVE_READ_DEFAULTS.max;
  const perPrincipal = limits.maxPerPrincipal ?? LIVE_READ_DEFAULTS.maxPerPrincipal;
  if (instance.total >= max) {
    throwOke("STORE_LIVE_READ_LIMIT", { scope: "instance", max: String(max), key: "live.max" });
  }
  const mine = principal === null ? 0 : (instance.byPrincipal.get(principal) ?? 0);
  if (principal !== null && mine >= perPrincipal) {
    throwOke("STORE_LIVE_READ_LIMIT", {
      scope: "principal",
      max: String(perPrincipal),
      key: "live.maxPerPrincipal",
    });
  }
  instance.total += 1;
  if (principal !== null) instance.byPrincipal.set(principal, mine + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    instance.total -= 1;
    if (principal === null) return;
    const left = (instance.byPrincipal.get(principal) ?? 1) - 1;
    if (left <= 0) instance.byPrincipal.delete(principal);
    else instance.byPrincipal.set(principal, left);
  };
}

/**
 * Open live reads of one instance.
 *
 * @param limits - The instance's limits object
 */
export function openLiveReads(limits: LiveConfig): number {
  return instances.get(limits)?.total ?? 0;
}

/**
 * End every open live read of one instance (app stop).
 *
 * @param limits - The instance's limits object
 */
export function closeLiveReads(limits: LiveConfig): void {
  for (const close of instances.get(limits)?.open ?? []) close();
}

/**
 * Refuse what cannot be a live read, before anything starts.
 *
 * @param table - First argument of `fx.live`
 * @param query - `query` of the second
 * @throws OKE1118 for a table without `watch()` or a query without a `limit`
 */
export function assertLiveRead(table: unknown, query: unknown): void {
  if (typeof (table as Partial<Watchable> | null)?.watch !== "function") {
    throwOke("STORE_LIVE_READ_QUERY", {
      problem: "The first argument is not a watched table of fx.store(db)",
      fix: 'Declare watch: watch() (from "okmodel/pg/watch") on the table, run a migration, and pass fx.store(db).<table>.',
    });
  }
  const limit = (query as { limit?: unknown } | null | undefined)?.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throwOke("STORE_LIVE_READ_QUERY", {
      problem: "The query has no limit",
      fix: "Pass { query: { where, orderBy, limit } } with a positive integer limit: every frame is the whole result.",
    });
  }
}

/** Frame id: the digest of the body sent. */
function frameId(body: string): string {
  return new Bun.CryptoHasher("sha256").update(body).digest("hex");
}

/**
 * Open one live read. Nothing is counted or watched until `ready()` or `next()`.
 *
 * A client that reads slowly holds one snapshot: a newer one replaces it.
 *
 * @param options - Table, query, resume id, principal, limits
 */
export function openLiveRead(options: OpenLiveReadOptions): LiveRead {
  const { table, query, limits, principal } = options;
  let afterId = options.afterId;
  let pending: LiveReadFrame | undefined;
  let failure: { readonly error: unknown } | undefined;
  let wake: (() => void) | undefined;
  let closed = false;
  let watch: Watch | undefined;
  let release: (() => void) | undefined;
  let started: Promise<void> | undefined;

  const signalWake = (): void => {
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    pending = undefined;
    instanceOf(limits).open.delete(close);
    release?.();
    void watch?.stop().catch(() => undefined);
    signalWake();
  };

  const start = async (): Promise<void> => {
    if (closed) return;
    release = acquire(limits, principal);
    instanceOf(limits).open.add(close);
    try {
      watch = (table as Watchable).watch(
        {
          query: query as object,
          onError: (error) => {
            failure = { error };
            signalWake();
          },
        },
        (rows) => {
          if (closed) return;
          const data = { rows };
          const id = frameId(JSON.stringify(data));
          // Resume: only the first snapshot can be the one the client holds.
          const held = afterId;
          afterId = undefined;
          if (id === held) return;
          pending = { id, data };
          signalWake();
        },
      );
      await watch.run();
      if (failure !== undefined) throw failure.error;
    } catch (error) {
      close();
      throw error;
    }
  };

  const ready = (): Promise<void> => (started ??= start());

  return {
    ready,
    close,
    async next() {
      await ready();
      for (;;) {
        if (closed) return undefined;
        if (failure !== undefined) {
          const { error } = failure;
          close();
          throw error;
        }
        if (pending !== undefined) {
          const frame = pending;
          pending = undefined;
          return frame;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}
