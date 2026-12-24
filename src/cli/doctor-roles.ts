/**
 * `oke doctor`: the database URLs and the role each one connects as.
 *
 * `DATABASE_URL` (the runtime) must be the app login — the runtime refuses a superuser,
 * a `BYPASSRLS` role or the table owner (OKE1114), and doctor says so before boot does.
 * `MIGRATE_DATABASE_URL` and `CONSOLE_DATABASE_URL` are reported as they are. Without the
 * console URL, the Console does not start (OKE1117). An app on the built-in vault also
 * needs `VAULT_DATABASE_URL`, or it does not boot (OKE1121).
 */
import {
  appRoleRefusal,
  isPostgresUrl,
  OKE_DB_ROLES,
  OKE_DB_URL_ENV,
  probeLoginRole,
  type LoginRole,
  type OkeDbRoleKey,
} from "../drivers/pg-roles.ts";
import { probeSessionContext, type SessionContextFacts } from "../drivers/pg-session-probe.ts";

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
  for (const key of ["app", "migrate", "console", "vault"] as const) {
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
      urls.push({ key, url: variable, expected, set: true, login: await probe(value) });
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
          message: `DATABASE_URL connects as ${entry.login.name}, ${reason} — the runtime refuses it (OKE1114). Set DATABASE_URL to the ${entry.expected} login; \`oke dev\` creates the roles, elsewhere run \`okm roles apply\``,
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
        message: `CONSOLE_DATABASE_URL is not set — the Console will not start (OKE1117): its operator tables are closed to ${OKE_DB_ROLES.app}. Set it to the ${entry.expected} login (\`oke dev\` creates it and writes it to .env.local; elsewhere \`okm roles apply\` creates it from okmodel.config.ts)`,
      });
    }
    if (entry.key === "vault" && !entry.set) {
      findings.push({
        code: "db_role",
        severity: "error",
        message: `VAULT_DATABASE_URL is not set — the app does not boot (OKE1121): the vault tables are closed to ${OKE_DB_ROLES.app}. Set it to the ${entry.expected} login (\`oke dev\` creates it and writes it to .env.local; elsewhere \`okm roles apply\` creates it from okmodel.config.ts)`,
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
