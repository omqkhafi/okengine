/**
 * `oke doctor`: the database URLs and the role each one connects as.
 *
 * `DATABASE_URL` (the runtime) must be the app login — the runtime refuses a superuser,
 * a `BYPASSRLS` role or the table owner (OKE1114), and doctor says so before boot does.
 * `MIGRATE_DATABASE_URL` is reported as it is. The Console needs `CONSOLE_DATABASE_URL`
 * (OKE1117) and `VIEWER_DATABASE_URL` (OKE1125); a console login with `BYPASSRLS` or that
 * inherits the app role, and a viewer that can write or belongs to a role, are errors. An app on the built-in vault also
 * needs `VAULT_DATABASE_URL`, or it does not boot (OKE1121). Schema `oke` must belong to the
 * migration role, or the engine tables cannot be migrated into it.
 */
import { ENGINE_SCHEMA } from "../drivers/engine-schema.ts";
import {
  appRoleRefusal,
  isPostgresUrl,
  OKE_DB_ROLES,
  OKE_DB_URL_ENV,
  probeLoginReach,
  probeLoginRole,
  type LoginReach,
  type LoginRole,
  type OkeDbRoleKey,
} from "../drivers/pg-roles.ts";
import { probeSessionContext, type SessionContextFacts } from "../drivers/pg-session-probe.ts";

/** How `doctor` writes the command for a database that is not the local one. */
const ROLES_APPLY =
  "`okm roles apply --admin-env <NAME> --transfer-schema-ownership` (the flag makes `oke_migrate` the owner of schema `public`)";

/** One role URL. */
export interface RoleUrlReport {
  readonly key: OkeDbRoleKey;
  /** The variable (`DATABASE_URL`, …). */
  readonly url: string;
  /** The role the project declares for this work (`oke_app`, …). */
  readonly expected: string;
  readonly set: boolean;
  /** What the URL connects as. Absent when unset or not reachable. */
  readonly login?: LoginRole;
  /** Memberships and writes, of the Console's two logins. */
  readonly reach?: LoginReach;
  /** Why there is no `login` although the URL is set. */
  readonly unreachable?: string;
}

/** A finding in `oke doctor`'s own shape. */
export interface RoleFinding {
  readonly code: "db_role" | "context_key" | "context_clock";
  readonly severity: "error" | "warn";
  readonly message: string;
}

/** Options for {@link rolesReport}. */
export interface RolesReportOptions {
  /** Reads a variable (process env, then `.env.local` for `--env dev`). */
  readonly env: (name: string) => string | undefined;
  /** The app uses the built-in vault, so it needs the vault login. */
  readonly builtinVault?: boolean;
  /** Reads the login behind a URL (tests inject one). */
  readonly probe?: (url: string) => Promise<LoginRole>;
  /** Reads what a Console login reaches (tests inject one). */
  readonly reachProbe?: (url: string) => Promise<LoginReach>;
  /** Reads who owns schema `oke`, `undefined` when there is none (tests inject one). */
  readonly schemaOwnerProbe?: (url: string) => Promise<string | undefined>;
  /** Reads the signed context behind the app URL (tests inject one). */
  readonly sessionProbe?: (url: string) => Promise<SessionContextFacts | undefined>;
}

/**
 * Read the role URLs. `undefined` when the app has no postgres `DATABASE_URL`
 * (PGlite or memory: there are no roles to report).
 *
 * @param options - Env reader and probe
 */
export async function rolesReport(options: RolesReportOptions): Promise<
  | {
      readonly urls: readonly RoleUrlReport[];
      readonly findings: readonly RoleFinding[];
      readonly lines: readonly string[];
    }
  | undefined
> {
  const appUrl = options.env(OKE_DB_URL_ENV.app)?.trim();
  if (appUrl === undefined || appUrl === "" || !isPostgresUrl(appUrl)) return undefined;
  const probe = options.probe ?? probeLoginRole;
  const urls: RoleUrlReport[] = [];
  const findings: RoleFinding[] = [];
  const reachProbe =
    options.reachProbe ?? (options.probe === undefined ? probeLoginReach : undefined);
  for (const key of ["app", "migrate", "console", "viewer", "vault"] as const) {
    const variable = OKE_DB_URL_ENV[key];
    const expected = OKE_DB_ROLES[key];
    const value = options.env(variable)?.trim();
    // Without the built-in vault there is no vault login to ask for.
    if (key === "vault" && options.builtinVault !== true && !value) continue;
    if (value === undefined || value === "" || !isPostgresUrl(value)) {
      urls.push({ key, url: variable, expected, set: false });
      continue;
    }
    try {
      const login = await probe(value);
      const reach =
        (key === "console" || key === "viewer") && reachProbe !== undefined
          ? await reachProbe(value)
          : undefined;
      urls.push({
        key,
        url: variable,
        expected,
        set: true,
        login,
        ...(reach !== undefined ? { reach } : {}),
      });
    } catch (error) {
      urls.push({
        key,
        url: variable,
        expected,
        set: true,
        unreachable: error instanceof Error ? error.message.split("\n")[0]! : String(error),
      });
    }
  }
  for (const entry of urls) {
    if (entry.key === "app" && entry.login !== undefined) {
      const reason = appRoleRefusal(entry.login);
      if (reason !== undefined) {
        findings.push({
          code: "db_role",
          severity: "error",
          message: `DATABASE_URL connects as ${entry.login.name}, ${reason} — the runtime refuses it (OKE1114). Set DATABASE_URL to the ${entry.expected} login; \`oke dev\` creates the roles, elsewhere run ${ROLES_APPLY}`,
        });
      }
    }
    if (entry.key === "migrate" && !entry.set) {
      findings.push({
        code: "db_role",
        severity: "warn",
        message: `MIGRATE_DATABASE_URL is not set — \`oke migrate\` falls back to DATABASE_URL, the ${OKE_DB_ROLES.app} login, which cannot run DDL. Set it to the ${entry.expected} login`,
      });
    }
    if (entry.key === "console" && !entry.set) {
      findings.push({
        code: "db_role",
        severity: "warn",
        message: `CONSOLE_DATABASE_URL is not set — the Console will not start (OKE1117): its operator tables are closed to ${OKE_DB_ROLES.app}. Set it to the ${entry.expected} login (\`oke dev\` creates it and writes it to .env.local; elsewhere ${ROLES_APPLY} creates it from okmodel.config.ts)`,
      });
    }
    if (entry.key === "viewer" && !entry.set) {
      findings.push({
        code: "db_role",
        severity: "warn",
        message: `VIEWER_DATABASE_URL is not set — the Console will not start (OKE1125): it reads the database as the ${entry.expected} login. Declare \`roles.reporting\` in okmodel.config.ts and set it (\`oke dev\` creates it and writes it to .env.local; elsewhere run ${ROLES_APPLY})`,
      });
    }
    findings.push(...consoleLoginFindings(entry, urls));
    if (entry.key === "vault" && !entry.set) {
      findings.push({
        code: "db_role",
        severity: "error",
        message: `VAULT_DATABASE_URL is not set — the app does not boot (OKE1121): the vault tables are closed to ${OKE_DB_ROLES.app}. Set it to the ${entry.expected} login (\`oke dev\` creates it and writes it to .env.local; elsewhere ${ROLES_APPLY} creates it from okmodel.config.ts)`,
      });
    }
  }
  const app = urls.find((entry) => entry.key === "app");
  const sessionProbe =
    options.sessionProbe ?? (options.probe === undefined ? probeSessionContext : undefined);
  if (app?.login !== undefined && sessionProbe !== undefined) {
    // A catalog the login cannot read is already reported as an unreachable URL.
    const session = await sessionProbe(appUrl).catch(() => undefined);
    if (session !== undefined) findings.push(...sessionFindings(session, options.env));
  }
  const ownerProbe =
    options.schemaOwnerProbe ?? (options.probe === undefined ? probeSchemaOwner : undefined);
  if (app?.login !== undefined && ownerProbe !== undefined) {
    const owner = await ownerProbe(appUrl).catch(() => undefined);
    const migrate =
      urls.find((entry) => entry.key === "migrate")?.login?.name ?? OKE_DB_ROLES.migrate;
    if (owner !== undefined && owner !== migrate) {
      findings.push({
        code: "db_role",
        severity: "error",
        message: `schema ${ENGINE_SCHEMA} is owned by ${owner}, not ${migrate} — \`okm roles apply\` stops (OKM1914) and the migration is refused (permission denied for schema ${ENGINE_SCHEMA}). As an admin run \`alter schema ${ENGINE_SCHEMA} owner to ${migrate}\` (\`oke dev\` does it on the local database)`,
      });
    }
  }
  const lines = urls.map((entry) => {
    const status = !entry.set
      ? "not set"
      : entry.login !== undefined
        ? `connects as ${entry.login.name}${attributes(entry.login)}`
        : `unreachable (${entry.unreachable ?? "unknown"})`;
    return `${entry.url.padEnd(21)} ${status}`;
  });
  return { urls, findings, lines };
}

/** The owner of schema `oke`, read by any login from `pg_namespace`. */
async function probeSchemaOwner(url: string): Promise<string | undefined> {
  const sql = new Bun.SQL(url, { max: 1, connectionTimeout: 10 });
  try {
    const rows = (await sql`
      SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = ${ENGINE_SCHEMA}
    `) as { owner?: unknown }[];
    const owner = rows[0]?.owner;
    return typeof owner === "string" ? owner : undefined;
  } finally {
    await sql.close();
  }
}

/** What makes a Console login more than it should be. */
function consoleLoginFindings(entry: RoleUrlReport, urls: readonly RoleUrlReport[]): RoleFinding[] {
  const { key, login, reach } = entry;
  if (login === undefined) return [];
  const problems: string[] = [];
  const app = urls.find((e) => e.key === "app")?.login?.name ?? OKE_DB_ROLES.app;
  if (key === "console") {
    if (login.bypassRls) {
      problems.push(
        `${login.name} has BYPASSRLS — run \`alter role ${login.name} nobypassrls\` as an admin`,
      );
    }
    if (reach?.inherits.includes(app) === true) {
      problems.push(
        `${login.name} inherits ${app} — declare \`memberOf: [{ role: "app", inherit: false }]\` and run ${ROLES_APPLY}`,
      );
    }
  }
  if (key === "viewer" && reach !== undefined) {
    if (reach.canWrite) problems.push(`${login.name} can write — it must hold SELECT only`);
    if (reach.memberOf.length > 0) {
      problems.push(`${login.name} is a member of ${reach.memberOf.join(", ")} — revoke it`);
    }
  }
  return problems.map((problem) => ({
    code: "db_role",
    severity: "error",
    message: `${entry.url}: ${problem}`,
  }));
}

/** The signed context's findings. Names variables, never their values. */
function sessionFindings(
  session: SessionContextFacts,
  env: RolesReportOptions["env"],
): RoleFinding[] {
  const out: RoleFinding[] = [];
  if (!env("OKE_CONTEXT_KEY")) {
    out.push({
      code: "context_key",
      severity: "error",
      message:
        "the database verifies a signed session context and OKE_CONTEXT_KEY is not set — set the key `okm migrate apply` wrote (32 bytes or more)",
    });
  }
  if (session.keysReachable) {
    out.push({
      code: "context_key",
      severity: "error",
      message: `DATABASE_URL can reach okm_session_keys (OKM1710), so it can sign a context for any tenant — revoke every privilege on the table from the ${OKE_DB_ROLES.app} login and from PUBLIC`,
    });
  }
  // A quarter of `maxAge` leaves the rest for the wait for a connection and the transaction.
  const maxAge = session.maxAgeMs ?? 30_000;
  const skew = Math.abs(session.skewMs);
  if (skew > maxAge / 4) {
    out.push({
      code: "context_clock",
      severity: skew >= maxAge ? "error" : "warn",
      message: `the app and database clocks are ${(skew / 1000).toFixed(1)} s apart and the signed context allows ${String(maxAge / 1000)} s — sync both clocks (NTP)`,
    });
  }
  return out;
}

/** `  (superuser · BYPASSRLS · owns tables)` — the attributes that matter, or nothing. */
function attributes(login: LoginRole): string {
  const parts = [
    ...(login.superuser ? ["superuser"] : []),
    ...(login.bypassRls ? ["BYPASSRLS"] : []),
    ...(login.ownsTables ? ["owns tables"] : []),
    ...(login.canCreate ? ["can run DDL"] : []),
  ];
  return parts.length === 0 ? "" : ` (${parts.join(" · ")})`;
}
