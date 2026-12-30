/**
 * One PGlite per test process for `createTestApp` apps whose `store.sql` is an
 * OKModel schema.
 *
 * Starting PGlite costs about two seconds, so the harness starts it once and
 * every later `createTestApp` (in any test file of the process) reuses it. An app
 * holds a lease on it while it runs; the next app waits for the lease and then
 * gets clean state:
 *
 * - **Same schemas as the app before** (the usual case: one schema per test file
 *   and one app per test): the tables are kept and emptied with one
 *   `TRUNCATE … RESTART IDENTITY CASCADE`, and the sequences restart. About
 *   70 ms for the 33 tables of a schema that carries the engine, against about
 *   350 ms to drop and apply them again.
 * - **A different schema, or a schema with more than tables** (views, functions,
 *   policies, extensions — whose state a truncate does not reset): the previous
 *   objects are dropped and the new catalog is applied by `okmodel/testing`, which
 *   is exact for every object kind.
 *
 * **`rlsTenancy` schemas:** PGlite's login is a superuser, which OKModel refuses
 * there (OKM1707), so the app's client is the one `okmodel/testing` made: it runs
 * every statement under a role that owns nothing, and the policies bind it.
 *
 * The schemas are compared by identity (`schema()` returns one value per call), so
 * the fast path can never reuse tables of a catalog that merely looks alike.
 *
 * Only one app holds the database at a time: two tables of the same name in two
 * apps' schemas cannot share one PGlite session. `createTestApp` waits for the
 * holder to close, and fails with a message that names the cause after
 * {@link LEASE_WAIT_MS}.
 */
import type { OkModelSchemaLike } from "../elements/store/okmodel-schema.ts";
import type { ModelConnect } from "../elements/store/okmodel.ts";

/** How long a second `createTestApp` waits for the app that holds the database. */
export const LEASE_WAIT_MS = 4_000;

/** A pool from `okmodel/pg/pglite` `open()`. */
type DriverPool = {
  execute(text: string): Promise<unknown>;
  close(): Promise<void>;
};

/** An applied catalog from `okmodel/testing`. */
interface Applied {
  /** The harness's client: under a plain role when the schema has row security. */
  readonly db: object;
  close(): Promise<void>;
}

/** What is applied on the shared database now. */
interface Resident {
  readonly schemas: readonly OkModelSchemaLike[];
  readonly applied: readonly Applied[];
  /** The SQL that empties it. `undefined` when only a drop and apply is exact. */
  readonly reset: readonly string[] | undefined;
}

/** The app that holds the database. */
export interface SharedModelLease {
  /** `connect` for the OKModel clients of the app: the shared pool, schema per store. */
  readonly connect: ModelConnect;
  /** Give the database back. Safe to call twice. */
  release(): void;
}

let pool: Promise<DriverPool> | undefined;
/** Extensions of the schemas the pool was started for: PGlite loads them only at start. */
let poolExtensions: ReadonlySet<string> = new Set();
let resident: Resident | undefined;
let holder: { readonly released: Promise<void>; readonly release: () => void } | undefined;
let exitHooked = false;

/** Object kinds that a truncate empties and a sequence restart resets. */
const RESETTABLE_KINDS: ReadonlySet<string> = new Set([
  "table",
  "column",
  "constraint",
  "index",
  "sequence",
]);

interface CatalogObject {
  readonly kind: string;
  readonly name?: string;
  readonly identity?: {
    readonly kind: string;
    readonly name: string;
    readonly namespace?: unknown;
  };
}

/** `"name"` for a Postgres identifier. */
function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * The schema each table lives in, by SQL name. A table's `namespace` option is on the
 * model; the catalog of `schema()` still says `public` for it.
 */
function tableHomes(schema: OkModelSchemaLike): ReadonlyMap<string, string> {
  const model = schema.model as Readonly<Record<string, { sql: string; namespace?: string }>>;
  return new Map(Object.values(model).map((t) => [t.sql, t.namespace ?? "public"]));
}

/**
 * The statements that empty an applied schema, or `undefined` when its catalog
 * holds anything a truncate does not reset (and the next app drops and applies).
 *
 * @param schemas - The schemas applied
 */
function resetStatements(schemas: readonly OkModelSchemaLike[]): readonly string[] | undefined {
  const tables: string[] = [];
  const sequences: string[] = [];
  for (const schema of schemas) {
    const objects = (schema.catalog as { readonly objects?: readonly CatalogObject[] }).objects;
    if (objects === undefined) return undefined;
    const homes = tableHomes(schema);
    for (const object of objects) {
      if (!RESETTABLE_KINDS.has(object.kind)) return undefined;
      const identity = object.identity;
      const namespace = identity?.namespace as { form?: string; name?: string } | undefined;
      if (object.kind !== "table" && object.kind !== "sequence") continue;
      if (identity === undefined || namespace?.form !== "static" || namespace.name !== "public") {
        return undefined;
      }
      // An owned sequence is named after its table, and lives beside it.
      const owner = [...homes.keys()]
        .filter((name) => identity.name === name || identity.name.startsWith(`${name}_`))
        .sort((x, y) => y.length - x.length)[0];
      const qualified = `${quoted(homes.get(owner ?? "") ?? "public")}.${quoted(identity.name)}`;
      (object.kind === "table" ? tables : sequences).push(qualified);
    }
  }
  const statements: string[] = [];
  if (tables.length > 0) statements.push(`truncate ${tables.join(", ")} restart identity cascade`);
  for (const name of sequences) statements.push(`alter sequence ${name} restart`);
  return statements;
}

/** Same schema values, in the same order. */
function sameSchemas(a: readonly object[], b: readonly object[]): boolean {
  return a.length === b.length && a.every((schema, i) => schema === b[i]);
}

/**
 * `close` that leaves the shared pool open, for `okmodel/testing`, which closes
 * the pool it was given.
 *
 * @param shared - The shared pool
 */
function unowned(shared: DriverPool): DriverPool {
  return new Proxy(shared, {
    get(target, key) {
      if (key === "close") return async () => {};
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/** Close the shared database when the process ends. */
function closeAtExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.once("beforeExit", () => {
    const open = pool;
    pool = undefined;
    const kept = resident;
    resident = undefined;
    void (async () => {
      await Promise.allSettled((kept?.applied ?? []).map((a) => a.close()));
      await (await open)?.close();
    })();
  });
}

/** Names of the PostgreSQL extensions the schemas create. */
function extensionsOf(schemas: readonly OkModelSchemaLike[]): string[] {
  return schemas.flatMap((schema) =>
    ((schema.catalog as { readonly objects?: readonly CatalogObject[] }).objects ?? []).flatMap(
      (object) => (object.kind === "extension" ? [object.identity?.name ?? object.name ?? ""] : []),
    ),
  );
}

/**
 * Close the shared pool when `schemas` need an extension it was started without.
 * The next {@link sharedPool} starts one that has it.
 */
async function restartForExtensions(schemas: readonly OkModelSchemaLike[]): Promise<void> {
  const needed = extensionsOf(schemas);
  if (pool !== undefined && needed.some((name) => !poolExtensions.has(name))) {
    const [open, kept] = [pool, resident];
    pool = undefined;
    resident = undefined;
    await Promise.allSettled((kept?.applied ?? []).map((applied) => applied.close()));
    await (await open).close();
  }
  if (pool === undefined) poolExtensions = new Set(needed);
}

/** The shared pool, started on first use. */
async function sharedPool(): Promise<DriverPool> {
  pool ??= import("okmodel/pg/pglite").then((adapter) => adapter.open() as Promise<DriverPool>);
  closeAtExit();
  return pool;
}

/** Wait until no app holds the database. */
async function waitForRelease(): Promise<void> {
  const deadline = Date.now() + LEASE_WAIT_MS;
  while (holder !== undefined) {
    const left = deadline - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), Math.max(left, 0));
    });
    const outcome = await Promise.race([holder.released.then(() => "released" as const), expired]);
    clearTimeout(timer);
    if (outcome === "expired" && holder !== undefined) {
      throw new Error(
        "createTestApp: another app still holds the shared test database " +
          `(waited ${String(LEASE_WAIT_MS)} ms). OKModel apps share one PGlite per test process and run ` +
          "one at a time: call `await t.close()` (or `app.stop()`) before creating the next one.",
      );
    }
  }
}

/**
 * Take the shared database for one app, with `schemas` applied and empty.
 *
 * @param schemas - The OKModel schema of each of the app's `store.sql` declarations
 * @throws when another app holds the database past {@link LEASE_WAIT_MS}
 */
export async function leaseSharedModelDb(
  schemas: readonly OkModelSchemaLike[],
): Promise<SharedModelLease> {
  await waitForRelease();
  let open!: () => void;
  const released = new Promise<void>((resolve) => {
    open = resolve;
  });
  const claim = {
    released,
    release: () => {
      if (holder === claim) holder = undefined;
      open();
    },
  };
  holder = claim;

  try {
    await restartForExtensions(schemas);
    const shared = await sharedPool();
    if (resident !== undefined && sameSchemas(resident.schemas, schemas) && resident.reset) {
      for (const statement of resident.reset) await shared.execute(statement);
    } else {
      const previous = resident;
      resident = undefined;
      await Promise.all((previous?.applied ?? []).map((applied) => applied.close()));
      const { testing } = await import("okmodel/testing");
      const applied: Applied[] = [];
      try {
        for (const schema of schemas) {
          applied.push(
            (await testing(unowned(shared) as never, { schema: schema as never })) as Applied,
          );
        }
      } catch (error) {
        await Promise.allSettled(applied.map((a) => a.close()));
        throw error;
      }
      resident = { schemas, applied, reset: resetStatements(schemas) };
    }
  } catch (error) {
    claim.release();
    throw error;
  }

  const held = resident!;
  const { connect: connectPglite } = await import("okmodel/pg/pglite");
  const shared = await sharedPool();
  const clients = new Set<object>();
  const connect: ModelConnect = async (_target, options) => {
    const schema = options["schema"] as OkModelSchemaLike;
    const own =
      schema.tenancy?.strategy === "rls"
        ? held.applied[held.schemas.indexOf(schema)]?.db
        : undefined;
    const client =
      own ?? ((await connectPglite(shared as never, { schema: schema as never })) as object);
    clients.add(client);
    return new Proxy(client, {
      get(target, key) {
        if (key === "close") {
          return async () => {
            await (target as { close(): Promise<void> }).close();
            clients.delete(client);
            if (clients.size === 0) claim.release();
          };
        }
        return Reflect.get(target, key);
      },
    });
  };
  return { connect, release: claim.release };
}
