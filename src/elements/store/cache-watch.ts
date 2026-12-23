/**
 * Cross-instance cache invalidation from OKModel `watch()` wakes.
 *
 * A table that declares `watch: watch()` makes the database notify on every
 * statement that changes it, whoever runs the statement: another instance, raw
 * SQL, the Console, a migration. The store subscribes to that wake for each
 * table of an OKModel `store.sql` and drops the store's cache entries
 * (`sql:<store>`, the resource a flow's read effect names) on each run.
 *
 * OKModel runs the handler at start, on each notification, after a reconnect of
 * its listen connection, and on the `maxLag` floor, and names which in
 * `wake.cause`. A floor run while the watch is pushing drops nothing: the
 * notification already did, and a wake missed while the connection was down is
 * covered by the `reconnect` run. A watch that is not pushing (`state: "poll"`)
 * invalidates on the floor. A table without `watch()` stays TTL-only across
 * instances.
 */

import type { WatchWake } from "okmodel/pg/watch";

import type { ResourceRef } from "../../manifest/types.ts";
import { isEngineTable } from "./engine-model.ts";
import type { OkModelSchemaLike } from "./okmodel-schema.ts";

/** The part of an OKModel `WatchSubscription` the store keeps. */
export interface CacheWatchSubscription {
  /** `"poll"` until a delivery self-test succeeds, then `"push"`. */
  readonly state?: "push" | "poll";
  /** Resolves after the first run, once the watch hears writes (or is polling). */
  run?(): Promise<void>;
  /** Stops the watch, waiting for a handler that is running. */
  stop(): Promise<void>;
}

/** What {@link watchCachedTables} needs of one store. */
export interface CacheWatchOptions {
  /** `store.sql` name: the cache resource is `sql:<name>`. */
  readonly store: string;
  /** The store's OKModel schema. */
  readonly schema: OkModelSchemaLike;
  /** The store's started OKModel client. */
  readonly client: unknown;
  /** Drops entries that read the resources. */
  readonly acceptRemote: (resources: readonly ResourceRef[]) => unknown;
  /** Receives a failure to start or run a watch. Default: `console.error`. */
  readonly onError?: (error: unknown, table: string) => void;
}

/** Result of {@link watchCachedTables}. */
export interface CacheWatches {
  /** Tables whose wake invalidates the cache. */
  readonly watched: readonly string[];
  /** Application tables without `watch()`: TTL-only across instances. */
  readonly ttlOnly: readonly string[];
  /** Resolves once a write made from now on wakes every watched table. */
  readonly ready: Promise<void>;
  /** Stop every subscription. */
  stop(): Promise<void>;
}

interface TableLike {
  readonly name?: unknown;
  readonly options?: { readonly watch?: { readonly push?: unknown } };
}

/**
 * Subscribe to the change wake of every watched application table of a store.
 *
 * @param options - Store, schema, client, and the invalidation callback
 * @returns The watched and TTL-only tables, and `stop`
 */
export function watchCachedTables(options: CacheWatchOptions): CacheWatches {
  const resource = `sql:${options.store}` as ResourceRef;
  const onError =
    options.onError ??
    ((error: unknown, table: string) => {
      console.error(`oke store: cache watch on "${options.store}.${table}" failed`, error);
    });
  const watched: string[] = [];
  const ttlOnly: string[] = [];
  const subscriptions: CacheWatchSubscription[] = [];
  const starting: Promise<void>[] = [];
  // A tenant schema's root client refuses reads without a scope. The handler
  // reads nothing, and a wake concerns every tenant, so ask for no scope.
  const root = options.client as {
    unscoped?: (reason: string) => unknown;
  };
  const client = (
    typeof root.unscoped === "function"
      ? root.unscoped("store cache invalidation on a table change")
      : options.client
  ) as Record<string, { watch?: (...args: unknown[]) => CacheWatchSubscription } | undefined>;

  for (const entry of options.schema.tables as readonly (TableLike | null)[]) {
    const name = entry?.name;
    if (typeof name !== "string" || isEngineTable(name)) continue;
    if (entry?.options?.watch?.push !== true) {
      ttlOnly.push(name);
      continue;
    }
    const api = client[name];
    if (typeof api?.watch !== "function") {
      ttlOnly.push(name);
      continue;
    }
    try {
      const subscription: CacheWatchSubscription = api.watch(
        { onError: (error: unknown) => onError(error, name) },
        (wake: WatchWake) => {
          if (wake.cause === "floor" && subscription.state === "push") return;
          void options.acceptRemote([resource]);
        },
      );
      subscriptions.push(subscription);
      // `watch()` returns before LISTEN is in place; a write in between is lost.
      const started = subscription.run?.();
      if (started) starting.push(started.catch((error: unknown) => onError(error, name)));
      watched.push(name);
    } catch (error) {
      ttlOnly.push(name);
      onError(error, name);
    }
  }

  return {
    watched,
    ttlOnly,
    ready: Promise.all(starting).then(() => undefined),
    async stop() {
      await Promise.all(subscriptions.splice(0).map((subscription) => subscription.stop()));
    },
  };
}
