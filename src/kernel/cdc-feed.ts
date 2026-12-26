/**
 * CDC from the OKModel change feed.
 *
 * A table that declares `watch: watch({ feed: { keep } })` has a durable change
 * feed written by the database itself, so it records every write whoever makes
 * it: a Flow, a plain OKModel client, raw SQL, the Console, another service. For
 * each table with a `changed()` flow the app holds one named feed subscription.
 * Each change becomes one `once` signal job per flow, keyed by `table:key`, so one
 * row's changes run in order and no other key waits on it (one in-flight message
 * per ordering key is a database rule: `oke_signal_messages_key_inflight`).
 *
 * The job carries `{ table, op, key }` and the Flow reads the row itself. A change
 * of a tenant table also carries the row's tenant, in the job's origin: the Flow
 * runs inside it, so `fx.store(db)` is `db.for(change.tenant)`. A truncate and a
 * table with no tenant carry none. The feed runs wherever OKModel's named watch
 * does: PostgreSQL over any connection, and PGlite. When the
 * signal queue lives in the same database as the feed (the engine store), the jobs
 * are written in the same transaction that moves the feed cursor, so a crash
 * neither loses nor repeats an enqueue. Otherwise the enqueue and the cursor move
 * are two steps and a crash between them can enqueue a change twice: a Flow must
 * tolerate a repeat, as for any `once` job.
 *
 * Loaded only when an app has a `changed()` flow: OKModel's watch module and this
 * file stay off every other graph.
 */

import type { SignalDecl } from "../elements/signal/declare.ts";
import { isOkModelSchema, type OkModelSchemaLike } from "../elements/store/okmodel-schema.ts";
import type { SignalBus, SignalEmitOptions, SignalOrigin } from "../drivers/signal-types.ts";
import type { CdcPayload } from "./cdc-payload.ts";
import { newId } from "./new-id.ts";
import type { Binding } from "./on.ts";
import type { CdcTrigger } from "./triggers.ts";

/** Name of the feed cursor. A cursor is per table, so one name serves every table. */
export const CDC_FEED_CURSOR = "oke_cdc";

/** One `changed()` flow. */
export interface CdcTarget {
  readonly flow: string;
  readonly table: string;
  /** `store.sql` name from the trigger, when it names one. */
  readonly store?: string;
}

/** The `once` signal that carries one flow's CDC jobs. */
export function cdcSignalName(flow: string): string {
  return `_oke_cdc.${flow}`;
}

/** Subscriber id of a flow's CDC jobs. Every instance uses it, so they compete for the queue. */
export function cdcConsumerId(flow: string): string {
  return `oke:cdc:${flow}`;
}

/** The `changed()` flows among `bindings`. */
export function cdcTargets(bindings: readonly Binding[]): CdcTarget[] {
  const out: CdcTarget[] = [];
  for (const b of bindings) {
    if (b.trigger.kind !== "cdc") continue;
    const t = b.trigger as CdcTrigger;
    out.push({
      flow: b.flow.name,
      table: t.table,
      ...(t.store !== undefined ? { store: t.store } : {}),
    });
  }
  return out;
}

/**
 * Signal declarations for the CDC jobs, registered at boot so the queue knows them.
 *
 * @param bindings - Adopted bindings
 * @param grantsOf - Grants of a flow's `changed()` registration
 */
export function cdcSignalDecls(
  bindings: readonly Binding[],
  grantsOf: (binding: Binding) => readonly string[] | undefined,
): SignalDecl[] {
  const out: SignalDecl[] = [];
  const seen = new Set<string>();
  for (const b of bindings) {
    if (b.trigger.kind !== "cdc") continue;
    const name = cdcSignalName(b.flow.name);
    if (seen.has(name)) continue;
    seen.add(name);
    const grants = grantsOf(b);
    out.push({
      name,
      delivery: "once",
      retries: 3,
      deadLetter: true,
      optional: false,
      ...(grants !== undefined ? { grants } : {}),
    });
  }
  return out;
}

/** `bigint` has no JSON form; a key travels as text then. */
function jsonSafe(_: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

/**
 * Ordering key of one change: the table and the row key, with the key's fields in a
 * fixed order. A truncate (empty key) is `table:`.
 *
 * @param table - Table name
 * @param key - Row key by field name
 */
export function cdcOrderingKey(table: string, key: Readonly<Record<string, unknown>>): string {
  const sorted = Object.keys(key)
    .sort()
    .map((field) => [field, key[field]]);
  return `${table}:${sorted.length === 0 ? "" : JSON.stringify(sorted, jsonSafe)}`;
}

/** What the feed hands the handler: a change item, as OKModel's `FeedChange`. */
interface FeedItem {
  readonly op: CdcPayload["op"];
  readonly key: Readonly<Record<string, unknown>>;
  /** The row's tenant, as `db.for()` takes it. Absent on a truncate and on a table with no tenant. */
  readonly tenant?: Readonly<Record<string, string | number>>;
}

/** The part of an OKModel table entry the checks read. */
interface TableEntryLike {
  readonly name?: unknown;
  readonly options?: {
    readonly watch?: { readonly feed?: unknown };
    readonly tenancy?: { readonly kind?: unknown };
  };
}

/** A `changed()` flow resolved to the store and table it follows. */
export interface CdcPlanEntry {
  readonly store: string;
  readonly table: string;
  readonly flows: readonly string[];
  /** The tenancy key of a tenant table: the field of `FeedChange.tenant` the Flow runs in. */
  readonly tenantKey?: string;
}

const FEED_FIX =
  'declare the feed on the table: table("<name>", { … }, { watch: watch({ feed: { keep: "7d" } }) }), ' +
  'with `watch` from "okmodel/pg/watch", then generate and run a migration (oke migrate)';

/**
 * Check every `changed()` flow against the stores and group them by table.
 *
 * Every problem is listed in one error, so a project fixes them in one pass.
 *
 * @param targets - The `changed()` flows
 * @param stores - The app's `store.sql` declarations
 * @returns One entry per table
 * @throws Error `oke boot: …` naming each table and its fix
 */
export function planCdcFeeds(
  targets: readonly CdcTarget[],
  stores: readonly { readonly name: string; readonly schema?: unknown }[],
): CdcPlanEntry[] {
  const models = stores.filter(
    (s): s is { readonly name: string; readonly schema: OkModelSchemaLike } =>
      isOkModelSchema(s.schema),
  );
  const problems: string[] = [];
  const byTable = new Map<
    string,
    { store: string; table: string; flows: string[]; tenantKey?: string }
  >();
  for (const target of targets) {
    const named =
      target.store === undefined ? models : models.filter((s) => s.name === target.store);
    const found = named.flatMap((store) => {
      const entry = (store.schema.tables as readonly (TableEntryLike | null)[]).find(
        (e) => e?.name === target.table,
      );
      return entry ? [{ store, entry }] : [];
    });
    const where = `changed() flow "${target.flow}" follows table "${target.table}"`;
    if (found.length === 0) {
      problems.push(
        `${where}, which is not a table of an OKModel store.sql. CDC runs from the OKModel change feed: ` +
          `declare the table in an OKModel schema and ${FEED_FIX}.`,
      );
      continue;
    }
    if (found.length > 1) {
      problems.push(
        `${where}, which is in more than one store (${found.map((f) => `"${f.store.name}"`).join(", ")}). ` +
          `Name the store with db.table(...) on that store's handle.`,
      );
      continue;
    }
    const { store, entry } = found[0]!;
    if (entry.options?.watch?.feed === undefined) {
      problems.push(
        `${where} (store "${store.name}"), which has no change feed. ` +
          `Fix: ${FEED_FIX.replace("<name>", target.table)}.`,
      );
      continue;
    }
    const tenancy = entry.options?.tenancy?.kind === "global" ? undefined : store.schema.tenancy;
    if (tenancy?.strategy === "composite") {
      problems.push(
        `${where} (store "${store.name}"), which is a table with composite tenancy. ` +
          `A flow runs in one tenant id, so it cannot run inside (${tenancy.keys?.join(", ")}). ` +
          `Use column tenancy, or mark the table tenancy: global("<reason>").`,
      );
      continue;
    }
    const key = `${store.name}\u0000${target.table}`;
    const planned = byTable.get(key) ?? {
      store: store.name,
      table: target.table,
      flows: [],
      ...(tenancy?.key !== undefined ? { tenantKey: tenancy.key } : {}),
    };
    if (!planned.flows.includes(target.flow)) planned.flows.push(target.flow);
    byTable.set(key, planned);
  }
  if (problems.length > 0) {
    throw new Error(`oke boot: ${problems.join("\noke boot: ")}`);
  }
  return [...byTable.values()];
}

/** What {@link startCdcFeed} needs. */
export interface CdcFeedOptions {
  readonly targets: readonly CdcTarget[];
  /** The app's `store.sql` declarations. */
  readonly stores: readonly { readonly name: string; readonly schema?: unknown }[];
  /** The started OKModel client of a store. */
  readonly client: (store: string) => unknown;
  /** The started OKModel client of the store that holds the engine tables. */
  readonly engineClient: () => Promise<unknown>;
  /** Name of that store, when one carries the engine tables. */
  readonly engineStore?: string | undefined;
  /** The started signal runtime. */
  readonly signal: { start(): Promise<SignalBus> };
  /**
   * Run one job. It throws when the flow fails, so the queue retries and then dead-letters it.
   *
   * @param flow - Flow name
   * @param payload - The change
   * @param origin - The job's origin: its `tenant` is the changed row's, or `null`
   */
  readonly run: (flow: string, payload: CdcPayload, origin?: SignalOrigin) => Promise<void>;
  /** Receives a failure of a feed pass after boot. Default: `console.error`. */
  readonly onError?: (error: unknown, table: string) => void;
}

/** A running CDC feed. */
export interface CdcFeed {
  /** Tables followed, as `store.table`. */
  readonly tables: readonly string[];
  /** Stop every subscription and take its job consumers off the queue. */
  stop(): Promise<void>;
}

type FeedBus = SignalBus & {
  emitInTransaction?: (
    tx: unknown,
    signal: string,
    payload?: unknown,
    options?: SignalEmitOptions,
  ) => Promise<void>;
};

interface FeedSubscription {
  run(): Promise<void>;
  stop(): Promise<void>;
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Turn a failure to start a feed into a boot error that names the table.
 *
 * @param error - What the subscription raised
 * @param store - Store name
 * @param table - Table name
 */
function startFailure(error: unknown, store: string, table: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(
    `oke boot: the change feed of table "${table}" (store "${store}") did not start ` +
      `(${codeOf(error) ?? "error"}): ${message}`,
    { cause: error },
  );
}

/**
 * Start the feed of every table with a `changed()` flow, and the consumers of its jobs.
 *
 * @param options - Targets, stores, clients, signal runtime, and the job runner
 * @throws Error `oke boot: …` when a flow's table cannot be followed, or a feed cannot start
 */
export async function startCdcFeed(options: CdcFeedOptions): Promise<CdcFeed> {
  const plan = planCdcFeeds(options.targets, options.stores);
  if (plan.length === 0) return { tables: [], async stop() {} };
  const { From } = await import("okmodel/pg/watch");
  const bus = (await options.signal.start()) as FeedBus;
  const engine = await options.engineClient();
  const onError =
    options.onError ??
    ((error: unknown, table: string) => {
      console.error(`oke cdc: change feed of "${table}" failed`, error);
    });

  // Stopping takes the consumers off too: the queue may outlive this app (a caller's runtime).
  const consumers: Array<() => void | Promise<void>> = [];
  const subscriptions: FeedSubscription[] = [];
  const stopAll = async (): Promise<void> => {
    await Promise.all(subscriptions.splice(0).map((s) => s.stop().catch(() => undefined)));
    await Promise.all(consumers.splice(0).map((unsubscribe) => unsubscribe()));
  };

  // Consumers first, so a job written the moment the feed starts has a taker.
  const subscribed = new Set<string>();
  for (const entry of plan) {
    for (const flow of entry.flows) {
      if (subscribed.has(flow)) continue;
      subscribed.add(flow);
      consumers.push(
        await bus.subscribe(cdcSignalName(flow), cdcConsumerId(flow), async (message) => {
          await options.run(flow, message.payload as CdcPayload, message.origin);
        }),
      );
    }
  }

  try {
    for (const entry of plan) {
      const client = options.client(entry.store) as Record<
        string,
        { watch?: (...args: unknown[]) => FeedSubscription } | undefined
      >;
      // The feed holds one cursor per table and sees every write, so ask for no tenant scope.
      const root = client as unknown as { unscoped?: (reason: string) => unknown };
      const api = (
        typeof root.unscoped === "function"
          ? root.unscoped("CDC follows every row of the table")
          : client
      ) as typeof client;
      const table = api[entry.table];
      if (typeof table?.watch !== "function") {
        throw new Error(
          `oke boot: the OKModel client of store "${entry.store}" has no watch() on table "${entry.table}"; ` +
            `declare it with ${FEED_FIX.replace("<name>", entry.table)}.`,
        );
      }
      // One transaction for the cursor and the jobs needs the queue in this database.
      const transactional =
        engine !== undefined &&
        options.engineStore === entry.store &&
        bus.emitInTransaction !== undefined;
      const enqueue = (
        emit: (signal: string, payload: unknown, opts: SignalEmitOptions) => Promise<void>,
        changes: readonly FeedItem[],
      ): Promise<void[]> =>
        Promise.all(
          changes.flatMap((change) =>
            entry.flows.map((flow) => {
              const payload: CdcPayload = {
                table: entry.table,
                op: change.op,
                key: JSON.parse(JSON.stringify(change.key, jsonSafe)) as CdcPayload["key"],
              };
              const tenant =
                entry.tenantKey === undefined ? undefined : change.tenant?.[entry.tenantKey];
              return emit(cdcSignalName(flow), payload, {
                key: cdcOrderingKey(entry.table, change.key),
                ...(tenant === undefined
                  ? {}
                  : {
                      origin: { principal: "system:cdc", tenant: String(tenant), request: newId() },
                    }),
              });
            }),
          ),
        );
      const settings = {
        from: From.now,
        ...(transactional ? { transaction: true } : {}),
        // A cursor behind what the feed retains means changes were pruned unseen: say so, then
        // carry on from what is retained. Skipping silently is worse than stopping; stopping is
        // worse than telling.
        onResync: (info: { readonly cursor: string; readonly floor: string }) =>
          onError(
            new Error(
              `the feed cursor (${info.cursor}) is behind the oldest retained change (${info.floor}): ` +
                `changes older than watch({ feed: { keep } }) were not delivered. Raise keep.`,
            ),
            entry.table,
          ),
        onError: (error: unknown) => onError(error, entry.table),
      };
      const sub = table.watch(
        CDC_FEED_CURSOR,
        settings,
        async (changes: readonly FeedItem[], ctx: { readonly tx?: unknown }) => {
          if (transactional) {
            await enqueue(
              (signal, payload, opts) => bus.emitInTransaction!(ctx.tx, signal, payload, opts),
              changes,
            );
          } else {
            await enqueue((signal, payload, opts) => bus.emit(signal, payload, opts), changes);
          }
        },
      );
      subscriptions.push(sub);
      // `run()` returns after the first pass, so a feed that cannot start is a boot error.
      try {
        await sub.run();
      } catch (error) {
        throw startFailure(error, entry.store, entry.table);
      }
    }
  } catch (error) {
    await stopAll();
    throw error;
  }
  return {
    tables: plan.map((p) => `${p.store}.${p.table}`),
    stop: stopAll,
  };
}
