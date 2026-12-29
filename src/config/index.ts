/**
 * `oke.config.ts` surface. Subpath: `okengine/config`.
 *
 * Driver maps are protocol-named; vendor/image choice lives in `images`.
 * Three environment targets: `dev` (Docker Compose), `test` (PGLite), `prod`.
 * @module
 */

/**
 * Environment role keys used in driver maps.
 *
 * - `dev` — local development via Docker Compose (`oke dev`)
 * - `test` — automated tests (`oke test` / PGLite)
 * - `prod` — production deploy
 */
import type { VaultElementConfig } from "../elements/vault/types.ts";

export type { VaultElementConfig };

export type ConfigEnv = "dev" | "test" | "prod";

/** Pool options for SQL drivers. */
export interface DriverPoolOptions {
  readonly max?: number;
  readonly min?: number;
}

/** Per-environment driver id (string) or rich `{ driver, url, … }` object. */
export type DriverRef =
  | string
  | {
      readonly driver: string;
      readonly url?: unknown;
      readonly pool?: DriverPoolOptions;
      readonly key?: unknown;
    };

/** Map of env → driver ref (canonical three-key shape). */
export type EnvDriverMap = Partial<Record<ConfigEnv, DriverRef>>;

/** Driver pin: bare ref (all envs) or per-env map (`dev` / `test` / `prod`). */
export type EnvDriverInput = DriverRef | EnvDriverMap;

/** Store facet driver maps. */
export interface StoreDriversConfig {
  readonly sql?: EnvDriverInput;
  readonly kv?: EnvDriverInput;
  readonly files?: EnvDriverInput;
  readonly index?: EnvDriverInput;
}

/** Channel medium → env driver map. */
export interface ChannelDriversConfig {
  readonly email?: EnvDriverInput;
  readonly sms?: EnvDriverInput;
  readonly whatsapp?: EnvDriverInput;
  readonly push?: EnvDriverInput;
}

/** Top-level drivers block in {@link OkeConfig}. */
export interface DriversConfig {
  /**
   * Flat prod protocol list (Manifest `drivers.prod`).
   * Optional — nested maps are preferred for boot binding.
   */
  readonly prod?: readonly string[];
  readonly store?: StoreDriversConfig;
  readonly signal?: EnvDriverInput;
  readonly clock?: EnvDriverInput;
  /** Durable-run journal: `memory` · `file` · `postgres`. */
  readonly journal?: EnvDriverInput;
  readonly vault?: EnvDriverInput;
  readonly channel?: ChannelDriversConfig;
  readonly ai?: EnvDriverInput;
  /**
   * Decision transport. Default `{ test: "mock" }`.
   * Unset dev and prod call the decider host.
   */
  readonly decide?: EnvDriverInput;
  readonly runs?: EnvDriverInput;
}

/**
 * Container image pins, nested the same way as {@link DriversConfig}:
 * `store.*` / `channel.*` facets nest under their owning element; roles with
 * no driver counterpart (`vault` picks a driver but pins its own image;
 * `ai`, `pgdog`, `proxy` have no config-level element at all) stay flat.
 *
 * Always fully explicit — `images` has no hidden default merge. Omitted keys
 * mean "no container for that role," never "inherit a default image."
 */
export interface ImagesConfig {
  readonly store?: {
    readonly sql?: string;
    readonly kv?: string;
    readonly files?: string;
    readonly index?: string;
  };
  readonly channel?: {
    readonly email?: string;
  };
  readonly vault?: string;
  readonly ai?: string;
  readonly pgdog?: string;
  readonly proxy?: string;
}

/**
 * Flatten {@link ImagesConfig} to the dotted-role `Record<string, string>`
 * every internal consumer (compose role matching, credentials, env prefixes)
 * has always kept working with — the nesting is a config-surface / type-safety
 * concern only, not an internal representation change.
 *
 * @param images - Nested config-surface images (or `undefined`)
 */
export function flattenImagesConfig(
  images: ImagesConfig | undefined,
): Readonly<Record<string, string>> {
  if (!images) return {};
  const out: Record<string, string> = {};
  if (images.store?.sql) out["store.sql"] = images.store.sql;
  if (images.store?.kv) out["store.kv"] = images.store.kv;
  if (images.store?.files) out["store.files"] = images.store.files;
  if (images.store?.index) out["store.index"] = images.store.index;
  if (images.channel?.email) out["channel.email"] = images.channel.email;
  if (images.vault) out.vault = images.vault;
  if (images.ai) out.ai = images.ai;
  if (images.pgdog) out.pgdog = images.pgdog;
  if (images.proxy) out.proxy = images.proxy;
  return out;
}

/** i18n config. */
export interface I18nConfig {
  readonly locales?: readonly string[];
  readonly default?: string;
  readonly dir?: Readonly<Record<string, "ltr" | "rtl">>;
}

/** Clock element defaults in {@link defineConfig}. */
export interface ClockConfig {
  /**
   * Default IANA timezone for `clock()` declarations that omit `timezone`.
   * Overridden by `oke({ clock: { timezone } })` and by per-clock `timezone`.
   */
  readonly timezone?: string;
}

/** Context passed to {@link TenancyConfig.resolve} (Skyport / multi-tenant). */
export interface TenancyResolveContext {
  readonly auth: {
    readonly orgId?: string | null;
  };
  readonly [key: string]: unknown;
}

/** Tenancy config. */
export interface TenancyConfig {
  readonly isolation?: "row" | "schema" | "database";
  /** Tenant resolver — opaque string id or function (Skyport). */
  readonly resolve?: string | ((ctx: TenancyResolveContext) => string | null | undefined);
}

/** Port overrides (defaults: app 6530 · console 6533 · mcp 6535). */
export interface PortsConfig {
  readonly app?: number;
  readonly console?: number;
  readonly mcp?: number;
}

/** Console production surface. */
export interface ConsoleConfig {
  readonly prod?: {
    readonly enabled?: boolean;
    readonly auth?: "required" | "optional" | "none";
  };
}

/**
 * Runs retention / redaction at the config surface (privacy state derivation).
 * Distinct from {@link DriversConfig.runs} (driver map under `drivers`).
 */
export interface RunsConfig {
  /**
   * How long to keep Parquet partitions (`"7d"`, `"30d"`, `"forever"`).
   * Distinct from {@link redact} (PII field policy, not deletion).
   */
  readonly keep?: string | "forever";
  /** Field → retention duration for redaction (privacy on when present). */
  readonly redact?: Readonly<Record<string, string>>;
}

/**
 * Optional privacy block — presence turns CORE `privacy` on in Plugins panel.
 */
export type PrivacyConfig = Readonly<Record<string, unknown>>;

/**
 * OKModel connect adapter (`okmodel/pg/<id>`). Names follow the client
 * library each adapter binds: Bun.sql, postgres.js, node-postgres, PGlite, Neon.
 */
export type DbDriverId = "bun" | "postgresjs" | "pg" | "pglite" | "neon";

/**
 * Prepared statements of the OKModel clients: `"named"` sends proven key
 * lookups and one-row writes as named statements, `"unnamed"` sends none.
 */
export type DbPrepared = "named" | "unnamed";

/**
 * The `db.prepared` an OKModel client runs with.
 *
 * Unset: `"named"` for the engine store on adapter `bun` (Bun.sql names only
 * statements OKModel proved safe, caps them at 512 shapes, and falls back
 * behind a pooler), `"unnamed"` for every other store and adapter. A value you
 * set applies to every OKModel store.
 *
 * @param prepared - `db.prepared`
 * @param adapter - Resolved `db.driver`
 * @param engine - True for the store that carries the engine tables
 */
export function resolveDbPrepared(
  prepared: DbPrepared | undefined,
  adapter: DbDriverId,
  engine: boolean,
): DbPrepared {
  return prepared ?? (adapter === "bun" && engine ? "named" : "unnamed");
}

/**
 * Refuse a `db.prepared` value that cannot hold.
 *
 * `"named"` is for adapter `bun` only: postgres.js, node-postgres and Neon
 * name every parameterised statement with no cap and no fallback behind a
 * pooler (server memory, 42P05 / 26000, the wrong statement), and PGlite has
 * no server to name them on.
 *
 * @param prepared - `db.prepared`
 * @param adapter - Resolved `db.driver`
 * @throws when the value is unknown, or `"named"` on an adapter other than `bun`
 */
export function assertDbPrepared(prepared: unknown, adapter: DbDriverId): void {
  if (prepared === undefined || prepared === "unnamed") return;
  if (prepared !== "named") {
    throw new Error(
      `oke.config: db.prepared must be "named" or "unnamed" (got ${String(prepared)})`,
    );
  }
  if (adapter !== "bun") {
    throw new Error(
      `oke.config: db.prepared "named" needs db.driver "bun" (got "${adapter}"). ` +
        `Only Bun.sql names the statements OKModel proved safe, caps them at 512 shapes and falls back behind a pooler; ` +
        `postgres.js, pg and Neon name every parameterised statement with no cap and no pooler fallback. Remove db.prepared or set "unnamed".`,
    );
  }
}

/**
 * Schema sync (`oke db push|generate|migrate`) and `oke db seed`.
 *
 * Distinct from `oke schema generate` (core/auth stub tables).
 */
export interface DbConfig {
  /**
   * OKModel adapter for every `store.sql`.
   * Default `"bun"` (Bun.sql); `"pglite"` when the store runs on PGlite.
   */
  readonly driver?: DbDriverId;
  /**
   * Named prepared statements for the OKModel clients.
   *
   * Unset: `"named"` for the engine store on `driver: "bun"`, `"unnamed"`
   * everywhere else. `"named"` is refused at config load on any adapter other
   * than `bun`. A value you set applies to every OKModel store.
   */
  readonly prepared?: DbPrepared;
  /**
   * Push the OKModel schema (`okm push`) when its files change under `oke dev`.
   * Default `true`. Set `false` to opt out explicitly.
   * Forced off for `prod`.
   */
  readonly autoPush?: boolean;
  /**
   * App entry `oke db seed` boots.
   * Default: `package.json` `okengine.entry` / `src/app.ts` (same as `oke start`).
   */
  readonly entry?: string;
}

/**
 * Application config returned by {@link defineConfig}.
 */
/** Limits of live reads (`fx.live(table, { query })`). */
export interface LiveConfig {
  /** Open live reads of one signed-in Principal on one instance. Default 100. */
  readonly maxPerPrincipal?: number;
  /** Open live reads on one instance, anonymous callers included. Default 10 000. */
  readonly max?: number;
}

export interface OkeConfig {
  readonly drivers?: DriversConfig;
  readonly images?: ImagesConfig;
  readonly i18n?: I18nConfig;
  /** Default Clock timezone (and future clock element defaults). */
  readonly clock?: ClockConfig;
  readonly tenancy?: TenancyConfig;
  /** Limits of live reads. */
  readonly live?: LiveConfig;
  /**
   * Privacy tooling / redact policy. Presence (or {@link RunsConfig.redact})
   * marks CORE `privacy` as on — not a separate `.plug()` call.
   */
  readonly privacy?: PrivacyConfig;
  /**
   * Top-level runs retention. `runs.redact` turns CORE `privacy` on.
   * Not the same key as `drivers.runs`.
   */
  readonly runs?: RunsConfig;
  /**
   * Domain schema sync for OKModel apps (`oke db …`). Not related to `oke schema`.
   */
  readonly db?: DbConfig;
  /**
   * Encrypted-at-rest Vault settings (algorithm, master key, audit, seal).
   * Contracts stay in code — this block only configures the backend.
   */
  readonly vault?: VaultElementConfig;
  readonly topology?: "monolith" | "services";
  readonly ports?: PortsConfig;
  readonly console?: ConsoleConfig;
}

/**
 * Extract the protocol id from a {@link DriverRef}.
 *
 * @param ref - Driver ref
 */
export function driverRefId(ref: DriverRef | undefined): string | undefined {
  if (ref === undefined) return undefined;
  return typeof ref === "string" ? ref : ref.driver;
}

/**
 * True when `value` is a bare driver pin (string or `{ driver, … }`), not an env map.
 *
 * @param value - Unknown driver input
 */
function isBareDriverRef(value: unknown): value is DriverRef {
  if (typeof value === "string") return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.driver === "string";
}

/**
 * Expand a bare {@link DriverRef} to all three env keys.
 *
 * @param ref - Driver ref applied to every env
 */
export function expandDriverRefToMap(ref: DriverRef): EnvDriverMap {
  return { dev: ref, test: ref, prod: ref };
}

/**
 * Expand a bare driver pin to `{ dev, test, prod }`, or pass through a map.
 *
 * @param raw - Env → driver map, bare ref, or undefined
 */
export function normalizeEnvDriverMap(raw: EnvDriverInput | undefined): EnvDriverMap | undefined {
  if (raw === undefined) return undefined;
  if (isBareDriverRef(raw)) return expandDriverRefToMap(raw);
  const record = raw as EnvDriverMap;
  const out: EnvDriverMap = {};
  if (record.dev !== undefined) out.dev = record.dev;
  if (record.test !== undefined) out.test = record.test;
  if (record.prod !== undefined) out.prod = record.prod;
  return out;
}

/**
 * Apply `fn` to every env-driver slot under a drivers block.
 *
 * @param drivers - Drivers block
 * @param fn - Per-slot transform
 */
function mapDriversSlots(
  drivers: DriversConfig,
  fn: (input: EnvDriverInput | undefined) => EnvDriverInput | undefined,
): DriversConfig {
  const store = drivers.store
    ? {
        ...drivers.store,
        sql: fn(drivers.store.sql),
        kv: fn(drivers.store.kv),
        files: fn(drivers.store.files),
        index: fn(drivers.store.index),
      }
    : undefined;
  const channel = drivers.channel
    ? {
        ...drivers.channel,
        email: fn(drivers.channel.email),
        sms: fn(drivers.channel.sms),
        whatsapp: fn(drivers.channel.whatsapp),
        push: fn(drivers.channel.push),
      }
    : undefined;
  return {
    ...drivers,
    ...(store !== undefined ? { store } : {}),
    signal: fn(drivers.signal),
    clock: fn(drivers.clock),
    journal: fn(drivers.journal),
    vault: fn(drivers.vault),
    ...(channel !== undefined ? { channel } : {}),
    ai: fn(drivers.ai),
    decide: fn(drivers.decide),
    runs: fn(drivers.runs),
  };
}

/**
 * Normalize every env map under a drivers block (expand shorthand + rewrite keys).
 *
 * @param drivers - Drivers block
 */
export function normalizeDriversConfig(
  drivers: DriversConfig | undefined,
): DriversConfig | undefined {
  if (!drivers) return undefined;
  return mapDriversSlots(drivers, normalizeEnvDriverMap);
}

/**
 * Merge a developer's partial {@link EnvDriverMap} onto the real default map
 * for one specific driver — per environment key, never a whole-object
 * replace. An unset key keeps that driver's own real default; it never
 * inherits a sibling key's value.
 *
 * @param override - Developer-supplied partial map (may be `undefined`)
 * @param defaults - Real, already-established default map for this driver
 */
export function mergeEnvDriverMap(
  override: EnvDriverMap | undefined,
  defaults: EnvDriverMap,
): EnvDriverMap {
  return {
    dev: override?.dev ?? defaults.dev,
    test: override?.test ?? defaults.test,
    prod: override?.prod ?? defaults.prod,
  };
}

/**
 * Fill missing `dev` pins from `prod` (compose laptop ≈ production protocols).
 *
 * @param map - Env → driver map
 */
export function fillDevFromProd(map: EnvDriverMap | undefined): EnvDriverMap | undefined {
  if (!map) return undefined;
  if (map.dev !== undefined || map.prod === undefined) return map;
  return { ...map, dev: map.prod };
}

/**
 * Copy production driver pins onto `dev` wherever `dev` is omitted, except in
 * the `channel` block, which stays as written: a channel provider has no local
 * copy, so a filled `dev` pin would send to real people.
 *
 * @param drivers - Drivers block
 */
export function fillDriversDevFromProd(
  drivers: DriversConfig | undefined,
): DriversConfig | undefined {
  if (!drivers) return undefined;
  const filled = mapDriversSlots(drivers, (input) =>
    fillDevFromProd(input as EnvDriverMap | undefined),
  );
  return drivers.channel ? { ...filled, channel: drivers.channel } : filled;
}

/**
 * Refuse what `drivers.store.sql` no longer takes, in any environment: the
 * `memory` driver, and `replicas`.
 *
 * @param input - `drivers.store.sql`, as written
 */
export function assertSqlDriverPins(input: EnvDriverInput | undefined): void {
  for (const ref of Object.values(normalizeEnvDriverMap(input) ?? {})) {
    if (driverRefId(ref) === "memory") {
      throw new Error(
        'oke.config: drivers.store.sql "memory" was removed — use "postgres" (dev, prod) or "pglite"',
      );
    }
    if (typeof ref === "object" && "replicas" in ref) {
      throw new Error(
        "oke.config: drivers.store.sql.replicas was removed — a store.sql reads and writes the one database in DATABASE_URL",
      );
    }
  }
}

/**
 * Walk every driver pin and throw if `sqlite` appears, the SQL pin is one
 * {@link assertSqlDriverPins} refuses, or test SQL is not `pglite`.
 *
 * @param drivers - Normalized drivers block
 */
export function assertDriverSafety(drivers: DriversConfig | undefined): void {
  if (!drivers) return;
  assertSqlDriverPins(drivers.store?.sql);
  const maps: readonly (EnvDriverMap | undefined)[] = [
    drivers.store?.sql as EnvDriverMap | undefined,
    drivers.store?.kv as EnvDriverMap | undefined,
    drivers.store?.files as EnvDriverMap | undefined,
    drivers.store?.index as EnvDriverMap | undefined,
    drivers.signal as EnvDriverMap | undefined,
    drivers.clock as EnvDriverMap | undefined,
    drivers.journal as EnvDriverMap | undefined,
    drivers.vault as EnvDriverMap | undefined,
    drivers.channel?.email as EnvDriverMap | undefined,
    drivers.channel?.sms as EnvDriverMap | undefined,
    drivers.channel?.whatsapp as EnvDriverMap | undefined,
    drivers.channel?.push as EnvDriverMap | undefined,
    drivers.ai as EnvDriverMap | undefined,
    drivers.runs as EnvDriverMap | undefined,
  ];
  for (const map of maps) {
    if (!map) continue;
    for (const env of ["dev", "test", "prod"] as const) {
      const id = driverRefId(map[env]);
      if (id === "sqlite" || id === "libsql") {
        throw new Error(
          `oke.config: "${id}" was removed — use postgres (dev/prod) or pglite (test); index → meilisearch/memory`,
        );
      }
    }
  }
  const sqlTest = driverRefId((drivers.store?.sql as EnvDriverMap | undefined)?.test);
  if (sqlTest !== undefined && sqlTest !== "pglite") {
    throw new Error(`oke.config: drivers.store.sql.test must be "pglite" (got "${sqlTest}")`);
  }
}

/**
 * Define an `oke.config.ts` document.
 *
 * Bare string pins expand to all three envs. Missing `dev` pins fill from
 * `prod`, except under `channel`. Rejects `sqlite` / `libsql` and non-`pglite` test SQL.
 *
 * @param config - Driver / tenancy / i18n / topology
 */
export function defineConfig(config: OkeConfig): OkeConfig {
  assertDbPrepared(config.db?.prepared, config.db?.driver ?? "bun");
  if (!config.drivers) return config;
  const normalized = normalizeDriversConfig(config.drivers);
  const filled = fillDriversDevFromProd(normalized);
  assertDriverSafety(filled);
  return {
    ...config,
    drivers: filled,
  };
}

/**
 * Resolve a driver id for an env from an {@link EnvDriverMap}.
 *
 * With `defaults` given, the developer's map is merged onto it per-key via
 * {@link mergeEnvDriverMap} and the active env's slot is read directly — a
 * key the developer never set keeps that driver's real default, full stop.
 *
 * Without `defaults` (legacy path — `store.index`, `ai`): cascade is `env → dev → prod → test`.
 *
 * @param map - Env → driver map (or bare ref)
 * @param env - Active environment
 * @param defaults - Real default map for this specific driver (per-key merge)
 */
export function resolveDriverId(
  map: EnvDriverInput | undefined,
  env: ConfigEnv,
  defaults?: EnvDriverMap,
): string | undefined {
  return driverRefId(resolveDriverRef(map, env, defaults));
}

/**
 * Resolve the rich driver ref for an env (`pool`, `url`).
 *
 * Same merge rules as {@link resolveDriverId}. A string pin has no pool. With `defaults`, an unset env key keeps that driver's default
 * pin rather than a sibling environment.
 *
 * @param map - Env → driver map (or bare ref)
 * @param env - Active environment
 * @param defaults - Real default map for this specific driver (per-key merge)
 */
export function resolveDriverRef(
  map: EnvDriverInput | undefined,
  env: ConfigEnv,
  defaults?: EnvDriverMap,
): DriverRef | undefined {
  const normalized = normalizeEnvDriverMap(map);
  if (defaults) {
    const merged = mergeEnvDriverMap(normalized, defaults);
    return merged[env];
  }
  if (!normalized) return undefined;
  return normalized[env] ?? normalized.dev ?? normalized.prod ?? normalized.test;
}
