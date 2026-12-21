/**
 * `useLiveQuery`: rows of a live-read route (`fx.live(table, { query })`) with
 * optimistic `mutate`. The store is `client/use-live-query.ts`.
 *
 * @module
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ClientCall, ClientResult } from "../client/types.ts";
import { createLiveQuery, IDLE_LIVE_QUERY, type LiveQueryState } from "../client/use-live-query.ts";

/** Options for {@link useLiveQuery}. */
export interface UseLiveQueryOptions {
  /** Changing it drops the rows and reopens (identity or token changes). */
  readonly refreshKey?: string | number;
  /**
   * Register for auth identity changes: each call drops the rows and reopens, so
   * they reflect the new identity.
   */
  readonly onAuthRefresh?: (cb: () => void) => () => void;
  /** `false` opens nothing and keeps `data` at `null`. Default `true`. */
  readonly enabled?: boolean;
}

/**
 * Live query state plus imperative mutation.
 *
 * @typeParam Row - Row shape
 */
export interface UseLiveQueryState<Row> extends LiveQueryState<Row> {
  /** Reopen the stream, so the server sends the current result. */
  refetch: () => void;
  /**
   * Call a Flow, showing `optimistic(rows)` until the first frame that arrives
   * after its response. An error result or a throw removes the patch.
   *
   * @param flow - Any typed Flow call (e.g. `api.tasks.update`)
   * @param input - Flow input
   * @param options - Pure projection of the rows; make ids outside it
   */
  mutate<X, Y, M extends Record<string, unknown>>(
    flow: ClientCall<X, Y, M>,
    input: X,
    options?: { readonly optimistic?: (rows: readonly Row[]) => readonly Row[] },
  ): Promise<ClientResult<Y, M>>;
}

/**
 * Subscribe a component to one live-read route.
 *
 * @param args.api - Typed client from `createClient`
 * @param args.path - The route that returns `fx.live(table, { query })`
 * @param args.query - The Flow's input (path params and query string)
 * @param args.options - Refresh key, auth changes, `enabled`
 */
export function useLiveQuery<Row, I = void>(args: {
  readonly api: object;
  readonly path: string;
  readonly query?: I;
  readonly options?: UseLiveQueryOptions;
}): UseLiveQueryState<Row> {
  const { api, path, query, options } = args;
  const enabled = options?.enabled ?? true;
  const onAuthRefresh = options?.onAuthRefresh;
  const queryKey = JSON.stringify(query ?? null);
  const [identity, setIdentity] = useState(0);

  const live = useMemo(
    () => createLiveQuery<Row>(api, path, query),
    // `query` is compared by value through `queryKey`.
    [api, path, queryKey, options?.refreshKey, identity], // eslint-disable-line react-hooks/exhaustive-deps
  );

  useEffect(() => {
    if (!enabled) return;
    live.start();
    return () => live.stop();
  }, [live, enabled]);

  useEffect(() => {
    if (!enabled) return;
    return onAuthRefresh?.(() => setIdentity((v) => v + 1));
  }, [enabled, onAuthRefresh]);

  const state = useSyncExternalStore(
    live.subscribe,
    live.getState,
    () => IDLE_LIVE_QUERY as LiveQueryState<Row>,
  );

  const refetch = useCallback(() => live.refetch(), [live]);
  const mutate = useCallback(
    <X, Y, M extends Record<string, unknown>>(
      flow: ClientCall<X, Y, M>,
      input: X,
      mopts?: { readonly optimistic?: (rows: readonly Row[]) => readonly Row[] },
    ): Promise<ClientResult<Y, M>> =>
      live.mutate(
        () =>
          input === undefined
            ? (flow as unknown as () => Promise<ClientResult<Y, M>>)()
            : (flow as unknown as (i: X) => Promise<ClientResult<Y, M>>)(input),
        mopts?.optimistic,
      ),
    [live],
  );

  return { ...state, refetch, mutate };
}
