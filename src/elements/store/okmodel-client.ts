/**
 * What `fx.store(db)` returns for a `store.sql` whose `schema` is an OKModel schema.
 *
 * Types only, so the kernel and edge graphs never load `okmodel`. The client
 * type comes from the adapter's own `connect` (OKModel does not export its
 * `Connected` type), scoped to the tenant and without the engine's tables.
 */
import type { connect } from "okmodel/pg/bun";

import type { EngineTableName } from "./engine-model.ts";

/** What OKModel's `connect` takes as `schema`. */
type QuerySchemaOf = Parameters<typeof connect>[1]["schema"];

/** The client `connect` opens for a schema. */
type RootClient<S> = S extends QuerySchemaOf ? ReturnType<typeof connect<S, undefined>> : never;

/**
 * The root client when the schema sets no tenancy, else what `for()` returns:
 * the client okengine hands a flow is already inside the caller's tenant.
 */
type ScopedClient<S> =
  RootClient<S> extends { for(input: never): infer Scoped } ? Scoped : RootClient<S>;

/**
 * What `unscoped(reason)` returns: across every tenant, so the tenant tables are on it.
 * The root client of a tenancy schema carries only the global ones.
 */
type AcrossClient<S> =
  RootClient<S> extends { unscoped(reason: never): infer U } ? U : RootClient<S>;

/** The client a transaction callback receives. */
type TxClientOf<C> = C extends { tx(...args: infer A): unknown }
  ? Extract<A[number], (t: never) => unknown> extends (t: infer T) => unknown
    ? T
    : never
  : never;

/** Tables of the application: the engine's own tables are left out of the types. */
type AppTables<T> = { [K in keyof T as K extends EngineTableName ? never : K]: T[K] };

/** Options of `tx()` (OKModel's `TxOptions`). */
type TxOptionsOf<C> = C extends { tx(options: infer O, fn: never): unknown } ? O : never;

/** `tx()` over the application's tables. */
interface AppTx<C> {
  <R>(fn: (t: AppTables<TxClientOf<C>>) => Promise<R>): Promise<R>;
  <R>(options: TxOptionsOf<C>, fn: (t: AppTables<TxClientOf<C>>) => Promise<R>): Promise<R>;
}

/** A client as a flow sees it: the application's tables and `tx`; no `for`, `with`, `use`, `close`. */
type FlowView<C> = Omit<AppTables<C>, "tx" | "close" | "use" | "for" | "unscoped" | "with"> & {
  tx: AppTx<C>;
};

/**
 * The OKModel client of a `store.sql`, as a flow sees it: scoped to the
 * caller's tenant, guarded by the flow's capability token, and without the
 * engine's tables. `for()` and `close()` are not on it.
 *
 * `const { tasks, projects } = fx.store(db)` takes the table handles once at
 * the top of a flow. Every handle stays scoped and guarded.
 *
 * `unscoped(reason)` is the one way across tenants. Only a Signal worker, a Clock
 * job, a CDC flow, or an operator (Console) flow may call it (OKE1850 otherwise),
 * and it needs a literal reason (OKE1851). The reason goes to the run record and
 * the Manifest.
 *
 * @typeParam S - The OKModel `schema()` of the store
 */
export type ModelFxClient<S> = FlowView<ScopedClient<S>> & {
  /**
   * The same client across every tenant.
   *
   * @param reason - Why, as a string literal: `unscoped("rebuild search index")`
   */
  unscoped(reason: string): FlowView<AcrossClient<S>>;
};
