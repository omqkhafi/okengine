/**
 * `oke db push|generate|migrate|status|check` on OKModel (see `./okmodel/db.ts`),
 * plus explicit seed runs and the hybrid-search backfill.
 *
 * Distinct from `oke schema generate` (core/auth stub tables).
 */

import { type ConfigEnv, type OkeConfig } from "../config/index.ts";
import { applyEnvOverlay, resolveSqlEnv } from "./compose-env.ts";
import { runSeed, type SeedOptions } from "./db-seed.ts";
import { resolveDevSqlEnv } from "./resolve-dev-sql-env.ts";
import { EXIT_OK, EXIT_RUNTIME, EXIT_USAGE } from "./exit.ts";
import { loadOkeConfig } from "./load-config.ts";

export {
  executeSeedDef,
  formatSeedTarget,
  isSeedDef,
  loadSeedDef,
  redactConnectionTarget,
  runSeed,
  runSeedFns,
  type SeedOptions,
  type SeedTally,
} from "./db-seed.ts";

/** Subcommands under `oke db`. */
export type DbSubcommand =
  | "push"
  | "generate"
  | "migrate"
  | "status"
  | "check"
  | "seed"
  | "search-backfill";

/** What an app on OKModel adds to `oke db` (see `./okmodel/db.ts`). */
export interface DbOkModelOptions {
  /** `--target`. */
  readonly target?: string;
  /** `--json`. */
  readonly json?: boolean;
  /** `generate [name]`. */
  readonly name?: string;
  /** `generate --jsonb-cells`. */
  readonly jsonbCells?: boolean;
  readonly allowProtected?: boolean;
  readonly allowPooler?: boolean;
  readonly allowBlocking?: boolean;
  readonly allowDataLoss?: boolean;
  /** Arguments after `--`, handed to `okm`. */
  readonly passthrough?: readonly string[];
  /** Test seams: `okmodel/migrate`, the `okm` launcher, the facts step. */
  readonly api?: import("./okmodel/app.ts").MigrateApi;
  readonly spawn?: import("./okmodel/okm.ts").RunOkmOptions["spawn"];
  readonly refresh?: Parameters<typeof import("./okmodel/app.ts").detectOkModelApp>[1];
}

/** Options for {@link runDb}. */
export interface DbOptions {
  readonly cwd?: string;
  readonly write?: (text: string) => void;
  /** Active config env (default: the dev SQL env of the project). */
  readonly env?: ConfigEnv;
  /** Override app entry path for seed boot. */
  readonly entry?: string;
  /** Skip docker/prod confirm for seed (`--force`). */
  readonly force?: boolean;
  /** Seed module path override. */
  readonly seedPath?: string;
  /** Seed-only injectables forwarded to {@link runSeed}. */
  readonly seedDef?: SeedOptions["seedDef"];
  readonly createFx?: SeedOptions["createFx"];
  readonly confirmEnv?: SeedOptions["confirmEnv"];
  readonly stdinIsTTY?: boolean;
  /** `oke db search-backfill <table>` target. */
  readonly table?: string;
  /** Rows per backfill page (default 32). */
  readonly batchSize?: number;
  /** Injectable embedder (tests / programmatic). */
  readonly embed?: (model: string, text: string, dims: number) => Promise<readonly number[]>;
  /** Injectable SQL connection (tests). */
  readonly sqlConn?: import("../drivers/types.ts").SqlConnection;
  /** Injectable Manifest (tests). */
  readonly manifest?: import("../manifest/types.ts").Manifest;
  /** Options for an app on OKModel. */
  readonly okmodel?: DbOkModelOptions;
}

/**
 * Run `oke db <subcommand>`.
 *
 * @param sub - push | generate | migrate | status | check | seed | search-backfill
 * @param options - Paths / injectables
 */
export async function runDb(sub: DbSubcommand, options: DbOptions = {}): Promise<number> {
  const write = options.write ?? ((t) => process.stdout.write(t));
  const cwd = options.cwd ?? process.cwd();
  const loaded = await loadOkeConfig(cwd).catch(() => null);
  const env = options.env ?? (await resolveDevSqlEnv(cwd));

  if (sub === "seed") {
    return runSeed({
      cwd,
      write,
      env,
      force: options.force,
      seedPath: options.seedPath,
      entry: options.entry,
      seedDef: options.seedDef,
      createFx: options.createFx,
      confirmEnv: options.confirmEnv,
      stdinIsTTY: options.stdinIsTTY,
    });
  }

  if (sub === "search-backfill") {
    return runSearchBackfillCli(cwd, options, write, env, loaded?.config ?? null);
  }

  const { detectOkModelApp } = await import("./okmodel/app.ts");
  const app = await detectOkModelApp(cwd, options.okmodel?.refresh);
  if (app === undefined) {
    write(
      `oke db ${sub}: this app is not on OKModel (it needs an okmodel.config.ts whose schema is an OKModel schema)\n`,
    );
    return EXIT_USAGE;
  }
  const { runOkModelDb } = await import("./okmodel/db.ts");
  const ok = options.okmodel ?? {};
  return runOkModelDb(sub, {
    cwd,
    env,
    write,
    app,
    ...(ok.json === true ? { json: true } : {}),
    ...(ok.target !== undefined ? { target: ok.target } : {}),
    ...(ok.name !== undefined ? { name: ok.name } : {}),
    ...(ok.jsonbCells === true ? { jsonbCells: true } : {}),
    flags: {
      allowProtected: ok.allowProtected === true,
      allowPooler: ok.allowPooler === true,
      allowBlocking: ok.allowBlocking === true,
      allowDataLoss: ok.allowDataLoss === true,
    },
    ...(ok.passthrough !== undefined ? { passthrough: ok.passthrough } : {}),
    ...(ok.api !== undefined ? { api: ok.api } : {}),
    ...(ok.spawn !== undefined ? { spawn: ok.spawn } : {}),
  });
}

/**
 * CLI entry: parse `oke db <push|generate|migrate|status|check|seed|search-backfill> […]`.
 *
 * @param args - Args after `db`
 */
export async function dbCli(args: readonly string[]): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") {
    console.log(`oke db push|generate|migrate|status|check|seed|search-backfill [--env name] [--force]

Schema sync on OKModel (an okmodel.config.ts whose schema is an OKModel schema; no
run-time DDL), plus explicit seed and hybrid-search backfill.
Not the same as \`oke schema generate\` (core/auth stub tables).

  push             Apply schema to the live local DB (dev; no migration files)
  generate [name]  Write a versioned migration for review
  migrate          Apply generated migrations (explicit; never automatic in prod)
  status           Pending migrations, PostgreSQL floor, extensions
  check            Lint the schema and compare it with the database (okm check)
  seed             Run defineSeed (essential + env category) — standard CLI path
  search-backfill  Rebuild BM25 corpus stats / LSH embeddings (never auto on push)

  --env      Override config env (dev|test|prod)
  --force    Skip docker/prod confirmation prompt (CI)
  --entry    App entry for seed boot

push, generate, migrate, status and check:
  --target|-t <name>   Database target of okmodel.config.ts (dev: "dev" when there are several)
  --json|-j            One JSON document on stdout
  --allow-protected --allow-pooler --allow-blocking --allow-data-loss
                       The OKModel flags of the same names (push, migrate, check)
  generate [name]      Arguments after \`--\` go to okm as they are
  generate --jsonb-cells
                       Once, for a database with 0.24 rows: rewrite the oke_kv and
                       oke_runs JSONB strings into JSONB values
  Exit codes: 0 done · 1 usage · 2 failed; check: 0 clean · 1 findings · 2 could not run
`);
    return sub ? EXIT_OK : EXIT_USAGE;
  }
  if (
    sub !== "push" &&
    sub !== "generate" &&
    sub !== "migrate" &&
    sub !== "status" &&
    sub !== "check" &&
    sub !== "seed" &&
    sub !== "search-backfill"
  ) {
    console.error(`oke db: unknown subcommand "${sub}"`);
    return EXIT_USAGE;
  }

  let env: ConfigEnv | undefined;
  let force = false;
  let entry: string | undefined;
  let table: string | undefined;
  let batchSize: number | undefined;
  let target: string | undefined;
  let json = false;
  let name: string | undefined;
  let jsonbCells = false;
  const guard = {
    allowProtected: false,
    allowPooler: false,
    allowBlocking: false,
    allowDataLoss: false,
  };
  let passthrough: string[] | undefined;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      passthrough = args.slice(i + 1) as string[];
      break;
    }
    if (a === "--env") {
      const value = args[++i];
      const parsed = parseConfigEnv(value);
      if (!parsed) {
        console.error(`oke db: invalid --env ${JSON.stringify(value)} (dev|test|prod)`);
        return EXIT_USAGE;
      }
      env = parsed;
    } else if (a === "--force") force = true;
    else if (a === "--entry" || a === "-e") entry = args[++i];
    else if (a === "--batch") {
      const raw = args[++i];
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 1) {
        console.error(`oke db search-backfill: invalid --batch ${JSON.stringify(raw)}`);
        return EXIT_USAGE;
      }
      batchSize = Math.floor(n);
    } else if (a === "--target" || a === "-t") {
      target = args[++i];
      if (target === undefined || target.startsWith("-")) {
        console.error(`oke db ${sub}: ${a} needs a target name`);
        return EXIT_USAGE;
      }
    } else if (a === "--json" || a === "-j") json = true;
    else if (a === "--jsonb-cells" && sub === "generate") jsonbCells = true;
    else if (a === "--allow-protected") guard.allowProtected = true;
    else if (a === "--allow-pooler") guard.allowPooler = true;
    else if (a === "--allow-blocking") guard.allowBlocking = true;
    else if (a === "--allow-data-loss") guard.allowDataLoss = true;
    else if (a === "--help" || a === "-h") {
      return dbCli(["--help"]);
    } else if (a.startsWith("-")) {
      console.error(`oke db ${sub}: unknown flag ${a}`);
      return EXIT_USAGE;
    } else if (sub === "search-backfill" && table === undefined) {
      table = a;
    } else if (sub === "generate" && name === undefined) {
      name = a;
    } else {
      console.error(`oke db ${sub}: unexpected argument ${JSON.stringify(a)}`);
      return EXIT_USAGE;
    }
  }

  return runDb(sub, {
    env,
    force,
    entry,
    table,
    batchSize,
    okmodel: {
      ...(target !== undefined ? { target } : {}),
      ...(json ? { json } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(jsonbCells ? { jsonbCells } : {}),
      ...guard,
      ...(passthrough !== undefined ? { passthrough } : {}),
    },
  });
}

/**
 * `oke db search-backfill <table>` — live SQL + Manifest-driven corpus rebuild.
 * Never a side effect of push.
 *
 * @param cwd - Project root
 * @param options - Table / batch / injectables
 * @param write - Output
 * @param env - Active config env
 * @param config - Loaded oke config
 */
async function runSearchBackfillCli(
  cwd: string,
  options: DbOptions,
  write: (text: string) => void,
  env: ConfigEnv,
  config: OkeConfig | null,
): Promise<number> {
  const table = options.table?.trim();
  if (!table) {
    write(`oke db search-backfill: missing <table> (Manifest SQL table name)\n`);
    return EXIT_USAGE;
  }

  const { applyComposeEnvToProcess } = await import("./compose-env.ts");
  await applyComposeEnvToProcess(cwd);
  const { overlay } = await resolveSqlEnv(cwd, config, env);
  const restoreEnv = applyEnvOverlay(overlay);

  let manifest = options.manifest;
  if (!manifest) {
    try {
      const { extractManifest } = await import("../compiler/extract.ts");
      manifest = await extractManifest({ rootDir: cwd });
    } catch (err) {
      restoreEnv();
      write(
        `oke db search-backfill: Manifest extract failed — ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return EXIT_RUNTIME;
    }
  }

  const ownsConn = !options.sqlConn;
  let conn = options.sqlConn;
  if (!conn) {
    const url = process.env.DATABASE_URL ?? process.env.OKE_STORE_SQL_URL;
    const pgliteUrl = process.env.OKE_PGLITE_URL;
    try {
      if (pgliteUrl && !url) {
        const { connectPglite } = await import("../drivers/pglite.ts");
        conn = await connectPglite({ url: pgliteUrl });
      } else if (url) {
        const { connectPostgres } = await import("../drivers/postgres.ts");
        conn = await connectPostgres({ url });
      } else {
        restoreEnv();
        write(
          `oke db search-backfill: no DATABASE_URL / OKE_STORE_SQL_URL / OKE_PGLITE_URL — cannot open SQL\n`,
        );
        return EXIT_RUNTIME;
      }
    } catch (err) {
      restoreEnv();
      write(
        `oke db search-backfill: SQL connect failed — ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return EXIT_RUNTIME;
    }
  }

  try {
    const { runSearchBackfill } = await import("../elements/store/search-backfill.ts");
    const { createHash } = await import("node:crypto");
    const embed =
      options.embed ??
      (async (_model: string, text: string, dims: number) => {
        // Dims-matched local stand-in when no injectable AI embedder is passed.
        // Production semantic quality still needs a real AI embed via the
        // programmatic API; this keeps CLI backfill runnable for LSH columns.
        const v = new Array<number>(dims).fill(0);
        for (let i = 0; i < text.length; i++) {
          v[i % dims]! += text.charCodeAt(i) / 255;
        }
        const h = createHash("sha256").update(text).digest();
        for (let i = 0; i < dims; i++) v[i]! += (h[i % h.length]! / 255) * 0.1;
        return v;
      });

    write(`oke db search-backfill: rebuilding "${table}" (batch=${options.batchSize ?? 32})…\n`);
    const result = await runSearchBackfill(conn, manifest, {
      table,
      batchSize: options.batchSize ?? 32,
      embedPauseMs: 0,
      embed,
    });
    write(
      `oke db search-backfill: done — rows=${result.rows} embedded=${result.embedded}${result.warnedLowCorpus ? " (low corpus warn)" : ""}\n`,
    );
    return EXIT_OK;
  } catch (err) {
    write(`oke db search-backfill: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_RUNTIME;
  } finally {
    if (ownsConn && conn) await conn.close().catch(() => {});
    restoreEnv();
  }
}

function parseConfigEnv(value: string | undefined): ConfigEnv | undefined {
  if (value === "dev" || value === "test" || value === "prod") return value;
  // Soft-compat for older CLI flags / docs.
  if (value === "local") return "test";
  if (value === "docker") return "dev";
  return undefined;
}
