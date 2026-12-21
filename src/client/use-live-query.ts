/**
 * Live query store over a live-read route (`fx.live(table, { query })`).
 *
 * Framework-agnostic so `useLiveQuery` (`okengine/client-react`) and other
 * renderers share it. Every frame is the whole result `{ rows }`, so a frame
 * replaces the rows. Reconnects send `Last-Event-ID` (see `live.ts`).
 *
 * An optimistic patch is a function over the rows, re-applied to each frame
 * until the first one that arrives after the mutation's response.
 *
 * @module
 */

import { transportOf } from "./create.ts";
import { subscribeLive } from "./live.ts";

/** One frame of a live read. */
export interface LiveQueryFrame<Row> {
  readonly rows: readonly Row[];
}

/**
 * `initial`: nothing arrived yet. `connection`: the stream dropped and is being
 * reopened. `auth`: the credential expired or was refused; nothing reopens.
 */
export type LiveQueryError =
  | { readonly kind: "initial"; readonly error: unknown }
  | { readonly kind: "connection"; readonly error: unknown }
  | { readonly kind: "auth"; readonly error: unknown };

/** What a renderer shows. A new object on every change. */
export interface LiveQueryState<Row> {
  /** Latest frame plus pending optimistic patches; `null` until the first frame. */
  readonly data: readonly Row[] | null;
  readonly error: LiveQueryError | null;
  readonly isLoading: boolean;
  readonly isConnected: boolean;
  /** Dropped after the first frame and reopening. Rows stay shown. */
  readonly isReconnecting: boolean;
}

/** State before `start()`. */
export const IDLE_LIVE_QUERY: LiveQueryState<never> = {
  data: null,
  error: null,
  isLoading: true,
  isConnected: false,
  isReconnecting: false,
};

/** One live query. */
export interface LiveQuery<Row> {
  getState(): LiveQueryState<Row>;
  subscribe(listener: () => void): () => void;
  /** Open the stream. No-op while open. */
  start(): void;
  /** Close the stream and forget rows and patches. */
  stop(): void;
  /** Reopen without a cursor, so the server sends the current snapshot. */
  refetch(): void;
  /**
   * Run `send`, showing `optimistic(rows)` meanwhile. The patch is dropped on
   * the first frame after the response, and at once when `send` fails.
   *
   * @param send - The mutation; a result with a non-null `error` failed
   * @param optimistic - Pure projection of the rows
   */
  mutate<R extends { readonly error: unknown }>(
    send: () => Promise<R>,
    optimistic?: (rows: readonly Row[]) => readonly Row[],
  ): Promise<R>;
}

interface Patch<Row> {
  readonly apply: (rows: readonly Row[]) => readonly Row[];
  /** The response arrived: the next frame replaces this patch. */
  settled: boolean;
}

/**
 * Create a live query on a `createClient` instance.
 *
 * @param api - Client the request goes through (origin, headers, auth)
 * @param path - Live-read route (`/tasks/live`); `:params` come from `input`
 * @param input - The Flow's input, as path params and query string
 */
export function createLiveQuery<Row>(api: object, path: string, input?: unknown): LiveQuery<Row> {
  const listeners = new Set<() => void>();
  let state: LiveQueryState<Row> = IDLE_LIVE_QUERY;
  let rows: readonly Row[] | null = null;
  let patches: Patch<Row>[] = [];
  let frames = 0;
  let close: (() => void) | undefined;

  const emit = (next: Partial<LiveQueryState<Row>>): void => {
    let data = rows;
    if (data !== null) for (const patch of patches) data = patch.apply(data);
    state = { ...state, ...next, data };
    for (const listener of [...listeners]) listener();
  };

  const open = (): void => {
    const bag = transportOf(api);
    if (!bag) throw new Error("useLiveQuery requires a client from createClient");
    const unsubscribe = subscribeLive(
      bag.base,
      { flow: path, method: "GET", path, matchKey: [] },
      input,
      {
        autoResubscribe: true,
        onOpen: () => emit({ isConnected: true, isReconnecting: false, error: null }),
        onEvent: (event) => {
          rows = (event as LiveQueryFrame<Row>).rows;
          frames += 1;
          patches = patches.filter((patch) => !patch.settled);
          emit({ isLoading: false, error: null });
        },
        onError: (error) => {
          const status = (error as { status?: number }).status;
          const refused = status === 401 || status === 403;
          emit({
            error: {
              kind: refused ? "auth" : rows === null ? "initial" : "connection",
              error,
            },
            isLoading: false,
            isConnected: false,
            isReconnecting: !refused && rows !== null,
          });
        },
      },
      bag.opts,
    );
    close = unsubscribe;
  };

  const refetch = (): void => {
    if (!close) return;
    close();
    open();
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start() {
      if (!close) open();
    },
    stop() {
      close?.();
      close = undefined;
      rows = null;
      patches = [];
      state = IDLE_LIVE_QUERY;
    },
    refetch,
    async mutate(send, optimistic) {
      let patch: Patch<Row> | undefined;
      if (optimistic && rows !== null) {
        patch = { apply: optimistic, settled: false };
        patches.push(patch);
        emit({});
      }
      const drop = (): void => {
        if (!patch || !patches.includes(patch)) return;
        patches = patches.filter((other) => other !== patch);
        emit({});
      };
      const framesBefore = frames;
      try {
        const result = await send();
        if (result.error !== null) drop();
        else if (patch) {
          patch.settled = true;
          // A frame overtook the response and may already hold the write, in which
          // case no other follows: ask for the current snapshot.
          if (frames !== framesBefore) refetch();
        }
        return result;
      } catch (error) {
        drop();
        throw error;
      }
    },
  };
}
