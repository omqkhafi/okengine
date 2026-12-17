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

/** The client a transaction callback receives. */
type TxClientOf<S> =
  ScopedClient<S> extends { tx(...args: infer A): unknown }
    ? Extract<A[number], (t: never) => unknown> extends (t: infer T) => unknown
      ? T
      : never
    : never;

/** Tables of the application: the engine's own tables are left out of the types. */
type AppTables<T> = { [K in keyof T as K extends EngineTableName ? never : K]: T[K] };

/** Options of `tx()` (OKModel's `TxOptions`). */
type TxOptionsOf<S> =
  ScopedClient<S> extends { tx(options: infer O, fn: never): unknown } ? O : never;

/** `tx()` over the application's tables. */
interface AppTx<S> {
  <R>(fn: (t: AppTables<TxClientOf<S>>) => Promise<R>): Promise<R>;
  <R>(options: TxOptionsOf<S>, fn: (t: AppTables<TxClientOf<S>>) => Promise<R>): Promise<R>;
}

/**
 * The OKModel client of a `store.sql`, as a flow sees it: scoped to the
 * caller's tenant, guarded by the flow's capability token, and without the
 * engine's tables. `for()`, `unscoped()` and `close()` are not on it.
 *
 * `const { tasks, projects } = fx.store(db)` takes the table handles once at
 * the top of a flow. Every handle stays scoped and guarded.
 *
 * @typeParam S - The OKModel `schema()` of the store
 */
export type ModelFxClient<S> = Omit<AppTables<ScopedClient<S>>, "tx" | "close" | "use"> & {
  tx: AppTx<S>;
};
