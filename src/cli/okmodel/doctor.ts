/**
 * `oke doctor` for an app on OKModel.
 *
 * Offline: the schema module runs, and the engine-state selection and the
 * Manifest checks of `oke check`. Live (one database target):
 *
 * - the database is reachable;
 * - the server major against the facts' `minPostgres`;
 * - every extension the facts name is installed or available;
 * - catalog drift, by OKModel's own comparison (`okm check`; our catalog hash is
 *   not compared with the database: `describe()` carries no `okm_meta` hash);
 * - every other finding of `okm check`.
 *
 * Nothing printed carries a database URL.
 */
import type { ConfigEnv, DbDriverId } from "../../config/index.ts";
import type { DoctorFinding } from "../doctor.ts";
import {
  chooseTarget,
  detectOkModelApp,
  loadTargets,
  okModelEnvOverlay,
  OkModelNotInstalledError,
  resolveOkModel,
  type OkModelApp,
} from "./app.ts";
import { runOkm, scrub, secretsOf, type OkmRun, type RunOkmOptions } from "./okm.ts";

/** What the server says about itself. */
export interface ServerInfo {
  /** `server_version_num` (`160015`). */
  readonly versionNum: number;
  /** Extension names the server has installed or can install. */
  readonly extensions: ReadonlySet<string>;
}

/** Reads the server (tests inject one). Rejects with an error whose `code` names the failure. */
export type ServerProbe = (url: string) => Promise<ServerInfo>;

/** The default probe: Bun's native PostgreSQL client, one connection, five seconds. */
const probeServer: ServerProbe = async (url) => {
  const sql = new Bun.SQL(url, { max: 1, connectionTimeout: 5 });
  try {
    const [version] = (await sql.unsafe(
      "select current_setting('server_version_num')::int as v",
    )) as { v: number }[];
    const names = (await sql.unsafe(
      "select name from pg_available_extensions union select extname from pg_extension",
    )) as { name: string }[];
    return {
      versionNum: Number(version?.v ?? 0),
      extensions: new Set(names.map((row) => row.name)),
    };
  } finally {
    await sql.close();
  }
};

/** Options for {@link okModelDoctor}. */
export interface OkModelDoctorOptions {
  readonly cwd: string;
  readonly env: ConfigEnv;
  /** `--target`. */
  readonly target?: string;
  /** Resolved `db.driver`. Named statements stay off behind a pooler on every adapter but `bun`. */
  readonly adapter?: DbDriverId;
  /** Skip every live check (the offline ones still run). */
  readonly offline?: boolean;
  /** Test seams. */
  readonly refresh?: Parameters<typeof detectOkModelApp>[1];
  readonly probe?: ServerProbe;
  readonly spawn?: RunOkmOptions["spawn"];
}

/** What doctor adds to its report for an OKModel app. */
export interface OkModelDoctorResult {
  readonly findings: readonly DoctorFinding[];
  /** The `okmodel` key of the JSON report. */
  readonly summary: {
    readonly target?: string;
    readonly serverVersion?: number;
    readonly minPostgres?: number;
    readonly extensions: readonly string[];
  };
}

const finding = (
  code: DoctorFinding["code"],
  severity: DoctorFinding["severity"],
  message: string,
): DoctorFinding => ({ code, severity, message });

/** The `oke check` findings: which are errors (boot stops) and which warn (boot continues). */
async function offlineFindings(app: OkModelApp, cwd: string): Promise<DoctorFinding[]> {
  if (app.facts === undefined) return [];
  const { runCheck } = await import("../check.ts");
  const facts = app.facts;
  let text = "";
  await runCheck({
    rootDir: cwd,
    json: true,
    write: (t) => {
      text += t;
    },
    refresh: async () => ({
      ok: true,
      facts,
      path: "",
      written: false,
      superseded: false,
    }),
  });
  const report = JSON.parse(text) as {
    findings?: { code: string; message: string; file?: string }[];
    error?: { message: string };
  };
  if (report.error !== undefined) {
    return [finding("okmodel_check", "error", `oke check could not run: ${report.error.message}`)];
  }
  return (report.findings ?? []).map((f) =>
    finding(
      f.code.endsWith("engine-store") || f.code.endsWith("engine-stores")
        ? "engine_state"
        : "okmodel_check",
      // Boot stops on several engine stores and only warns on the rest.
      f.code === "several-engine-stores" ? "error" : "warn",
      `${f.code}${f.file !== undefined ? ` [${f.file}]` : ""}: ${f.message}`,
    ),
  );
}

/** The `sslmode` values OKModel accepts in a connection URL. */
const SSL_MODES = ["disable", "require", "verify-ca", "verify-full"];

/** Refused modes that are named in the finding; any other value is not echoed. */
const NAMED_REFUSED_MODES = ["allow", "prefer", "no-verify"];

/**
 * The finding for a URL whose `sslmode` OKModel refuses (OKM1120), or `undefined`.
 * It names the mode and the accepted values, never the URL.
 *
 * @param target - Target name
 * @param url - The target's connection URL
 */
function sslModeFinding(target: string, url: string): DoctorFinding | undefined {
  let mode: string | null;
  try {
    mode = new URL(url).searchParams.get("sslmode");
  } catch {
    return undefined;
  }
  if (mode === null || SSL_MODES.includes(mode)) return undefined;
  const named = NAMED_REFUSED_MODES.includes(mode)
    ? `sslmode=${mode}`
    : "an sslmode it does not know";
  return finding(
    "db_sslmode",
    "error",
    `target ${target}: the database URL has ${named}, which OKModel refuses (OKM1120) — use sslmode=${SSL_MODES.join(", ")} (allow and prefer connect in the clear on some drivers and verify the certificate on others)`,
  );
}

/**
 * What kind of pooler a database URL goes through, by the host and port
 * patterns of the common ones, or `undefined`. Reads the URL; names only the
 * kind, never the host.
 *
 * @param url - The target's connection URL
 */
export function poolerOf(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port;
  if (
    /\.pooler\.supabase\.(com|co)$/.test(host) ||
    (host.endsWith(".supabase.com") && port === "6543")
  ) {
    return "Supavisor";
  }
  if (/-pooler(\.|$)/.test(host) && /(neon\.tech|neon\.build)$/.test(host))
    return "the Neon pooler";
  if (/\.proxy-[a-z0-9]+\.[a-z0-9-]+\.rds\.amazonaws\.com$/.test(host)) return "RDS Proxy";
  if (
    /pgbouncer/.test(host) ||
    parsed.searchParams.get("pgbouncer") === "true" ||
    port === "6432"
  ) {
    return "PgBouncer";
  }
  return undefined;
}

/**
 * The finding for a pooled URL on an adapter that names every statement, or
 * `undefined`. `bun` stays quiet: its named mode falls back to unnamed behind a pooler.
 *
 * @param target - Target name
 * @param url - The target's connection URL
 * @param adapter - Resolved `db.driver`
 */
function poolerFinding(
  target: string,
  url: string,
  adapter: DbDriverId | undefined,
): DoctorFinding | undefined {
  if (adapter === undefined || adapter === "bun") return undefined;
  const pooler = poolerOf(url);
  if (pooler === undefined) return undefined;
  return finding(
    "db_pooler",
    "warn",
    `target ${target}: the database URL looks like it goes through ${pooler} and db.driver is "${adapter}" — named prepared statements stay off there (db.prepared "unnamed"; "named" is refused on this adapter). Use a direct URL for migrations and the pooled one only for the app.`,
  );
}

/** A connection failure, without anything of the URL: the error code, never the message. */
function connectFailure(error: unknown): string {
  const code = (error as { code?: unknown; errno?: unknown }).code;
  return typeof code === "string" ? code : "no connection";
}

/** Findings of one `okm check` run. */
function checkFindings(run: OkmRun, covered: ReadonlySet<string>): DoctorFinding[] {
  const envelope = run.envelope;
  if (envelope === undefined) {
    return [
      finding("okmodel_check", "error", `okm check could not run: ${run.failure ?? "no result"}`),
    ];
  }
  const out: DoctorFinding[] = [];
  for (const issue of envelope.errors) {
    if (covered.has(issue.code)) continue;
    const first = issue.summary.split("\n")[0] ?? issue.summary;
    if (issue.code === "OKM1520") {
      out.push(
        finding(
          "db_drift",
          "error",
          `the database differs from the schema (OKM1520): ${first.replace(/^The database differs from the schema\.?\s*/, "") || "see `oke db check`"} — run \`oke db generate\` then \`oke db migrate\`, or \`oke db push\` in dev`,
        ),
      );
    } else if (/^OKM\d+$/.test(issue.code)) {
      out.push(finding("okmodel_check", "error", `${issue.code}: ${first}`));
    } else {
      out.push(finding("okmodel_check", "error", `okm check could not run: ${first}`));
    }
  }
  for (const w of envelope.warnings) {
    out.push(
      finding("okmodel_check", "warn", `${w.code ?? "warning"}: ${w.summary.split("\n")[0]}`),
    );
  }
  return out;
}

/**
 * Run the OKModel checks of `oke doctor`.
 *
 * @param options - App root, env, target, seams
 * @returns The findings and the report summary, or `undefined` for a legacy app
 */
export async function okModelDoctor(
  options: OkModelDoctorOptions,
): Promise<OkModelDoctorResult | undefined> {
  const { cwd, env } = options;
  const app = await detectOkModelApp(cwd, options.refresh);
  if (app === undefined) return undefined;

  const findings: DoctorFinding[] = [];
  const minPostgres = app.facts?.minPostgres;
  const extensions = app.facts?.extensions.map((e) => e.name) ?? [];
  const summary: {
    -readonly [K in keyof OkModelDoctorResult["summary"]]: OkModelDoctorResult["summary"][K];
  } = {
    extensions,
    ...(minPostgres !== undefined ? { minPostgres } : {}),
  };

  if (app.schemaError !== undefined) {
    findings.push(
      finding(
        "okmodel_schema",
        "error",
        `${app.schemaError.file !== undefined ? `${app.schemaError.file}: ` : ""}${app.schemaError.message.split("\n")[0]}`,
      ),
    );
  }
  findings.push(...(await offlineFindings(app, cwd)));
  if (options.offline === true || app.schemaError !== undefined) return { findings, summary };

  try {
    resolveOkModel(cwd);
  } catch (error) {
    if (error instanceof OkModelNotInstalledError) {
      findings.push(finding("okmodel_check", "error", error.message));
      return { findings, summary };
    }
    throw error;
  }

  const overlay = await okModelEnvOverlay(cwd, env);
  const targets = await loadTargets(cwd, overlay);
  if (targets === undefined) {
    findings.push(
      finding("okmodel_target", "error", "okmodel.config.ts does not load; `okm check` shows why"),
    );
    return { findings, summary };
  }
  const choice = chooseTarget(
    options.target,
    env,
    targets.map((t) => t.name),
  );
  if (!choice.ok) {
    findings.push(finding("okmodel_target", "error", choice.message));
    return { findings, summary };
  }
  const target =
    choice.target !== undefined ? targets.find((t) => t.name === choice.target) : targets[0];
  if (target === undefined || (choice.target === undefined && targets.length > 1)) {
    const [severity, message] =
      targets.length === 0
        ? ["error", "okmodel.config.ts declares no database target (`database` or `targets`)"]
        : choice.target !== undefined
          ? ["error", `okmodel.config.ts has no target named ${choice.target}`]
          : [
              "warn",
              `okmodel.config.ts has ${String(targets.length)} targets; pass --target <name> to check the database`,
            ];
    findings.push(finding("okmodel_target", severity as "error" | "warn", message));
    return { findings, summary };
  }
  summary.target = target.name;
  const secrets = secretsOf([...Object.values(overlay), process.env.DATABASE_URL, target.url]);

  if (target.url === undefined) {
    findings.push(
      finding(
        "db_unreachable",
        "error",
        `target ${target.name} has no database URL — set DATABASE_URL, or run with --env dev to read .env.local`,
      ),
    );
    return { findings, summary };
  }

  const sslMode = sslModeFinding(target.name, target.url);
  if (sslMode !== undefined) {
    findings.push(sslMode);
    return { findings, summary };
  }

  const pooled = poolerFinding(target.name, target.url, options.adapter);
  if (pooled !== undefined) findings.push(pooled);

  // Reachable, server major, extensions: one connection.
  const covered = new Set<string>();
  try {
    const server = await (options.probe ?? probeServer)(target.url);
    const major = Math.floor(server.versionNum / 10_000);
    summary.serverVersion = major;
    if (minPostgres !== undefined && major < minPostgres) {
      covered.add("OKM1802").add("OKM1803");
      findings.push(
        finding(
          "pg_version",
          "error",
          `PostgreSQL ${String(major)} is older than ${String(minPostgres)}, the lowest this schema supports — upgrade the server or drop the feature that needs ${String(minPostgres)}`,
        ),
      );
    }
    for (const extension of app.facts?.extensions ?? []) {
      if (!server.extensions.has(extension.name)) {
        covered.add("OKM1811");
        findings.push(
          finding(
            "pg_extension",
            "error",
            `extension ${extension.name} (${extension.reason}) is neither installed nor available on this server`,
          ),
        );
      }
    }
  } catch (error) {
    findings.push(
      finding(
        "db_unreachable",
        "error",
        scrub(`the database is not reachable (${connectFailure(error)})`, secrets),
      ),
    );
    return { findings, summary };
  }

  // Drift and the rest of `okm check`: OKModel's own comparison.
  const run = await runOkm(
    cwd,
    ["check", ...(choice.target !== undefined ? ["--target", choice.target] : [])],
    { overlay, ...(options.spawn !== undefined ? { spawn: options.spawn } : {}) },
  );
  findings.push(...checkFindings(run, covered));
  return { findings, summary };
}
