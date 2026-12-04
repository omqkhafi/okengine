/**
 * The OKModel state of an app, as the TUI Database panel shows it: pending
 * migrations, drift, the PostgreSQL floor, and the extensions the schema needs.
 *
 * It composes what `oke db status` (migrations; the facts) and `oke db check`
 * (drift: `okm check`) already report. A legacy app has no such state.
 */
import type { ConfigEnv } from "../../config/index.ts";
import { detectOkModelApp, type OkModelApp } from "./app.ts";
import { executeOkModelDb, pendingMigrations, type DbIssue, type OkModelDbOptions } from "./db.ts";

/** Migration state of the target. */
export interface MigrationState {
  /** `unknown` when the database could not be read; the reason is in `error`. */
  readonly state: "current" | "pending" | "ahead by expand" | "diverged" | "unknown";
  readonly pending: readonly { readonly id: string; readonly steps: number }[];
  readonly error?: string;
}

/** Drift between the schema and the database (`okm check`). */
export interface DriftState {
  readonly state: "none" | "drift" | "unknown";
  /** `okm check` findings; the drift itself is OKM1520. */
  readonly findings: readonly DbIssue[];
  readonly error?: string;
}

/** What the panel shows for an app on OKModel. */
export interface OkModelDbState {
  readonly target?: string;
  readonly migrations: MigrationState;
  readonly drift: DriftState;
  readonly minPostgres?: number;
  readonly extensions: readonly string[];
  /** The schema module has an error (a mid-edit); the facts are the last good ones or absent. */
  readonly schemaError?: { readonly message: string; readonly file?: string };
}

/** Options for {@link loadOkModelDbState}. */
export interface LoadStateOptions extends Pick<OkModelDbOptions, "api" | "spawn" | "target"> {
  readonly env?: ConfigEnv;
  /** The detected app, when the caller has it. */
  readonly app?: OkModelApp;
  /** Skip the `okm check` run (the drift line says `unknown`). */
  readonly skipDrift?: boolean;
}

const COMPAT = new Set(["current", "pending", "ahead by expand", "diverged"]);

function migrationState(
  rows: readonly { compatibility: string; pending: readonly string[] }[],
): MigrationState {
  const first = rows[0];
  if (first === undefined) return { state: "unknown", pending: [], error: "no target" };
  const pending = pendingMigrations(rows.flatMap((r) => r.pending));
  const compat = first.compatibility === "up to date" ? "current" : first.compatibility;
  return {
    state: COMPAT.has(compat) ? (compat as MigrationState["state"]) : "unknown",
    pending,
  };
}

/**
 * Load the state of an OKModel app.
 *
 * @param cwd - App root
 * @param options - Env, test seams
 * @returns The state, or `undefined` for a legacy app
 */
export async function loadOkModelDbState(
  cwd: string,
  options: LoadStateOptions = {},
): Promise<OkModelDbState | undefined> {
  const app = options.app ?? (await detectOkModelApp(cwd));
  if (app === undefined) return undefined;
  const common = {
    cwd,
    env: options.env ?? ("dev" as const),
    write: () => {},
    app,
    ...(options.target !== undefined ? { target: options.target } : {}),
    ...(options.api !== undefined ? { api: options.api } : {}),
    ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
  };
  const [status, check] = await Promise.all([
    executeOkModelDb("status", common),
    options.skipDrift === true ? undefined : executeOkModelDb("check", common),
  ]);

  const rows = (status.data.targets ?? []) as readonly {
    compatibility: string;
    pending: readonly string[];
  }[];
  const migrations: MigrationState = status.ok
    ? migrationState(rows)
    : { state: "unknown", pending: [], error: status.errors[0]?.message ?? "status failed" };

  const drift: DriftState =
    check === undefined
      ? { state: "unknown", findings: [] }
      : check.exit === 0
        ? { state: "none", findings: [] }
        : check.exit === 1
          ? { state: "drift", findings: check.errors }
          : { state: "unknown", findings: [], error: check.errors[0]?.message ?? "check failed" };

  return {
    ...(status.target !== undefined ? { target: status.target } : {}),
    migrations,
    drift,
    ...(app.facts !== undefined ? { minPostgres: app.facts.minPostgres } : {}),
    extensions: app.facts?.extensions.map((e) => e.name) ?? [],
    ...(app.schemaError !== undefined ? { schemaError: app.schemaError } : {}),
  };
}

/**
 * The panel's lines.
 *
 * @param state - From {@link loadOkModelDbState}
 */
export function formatOkModelState(state: OkModelDbState): readonly string[] {
  const m = state.migrations;
  const migrations =
    m.state === "unknown"
      ? `unknown${m.error !== undefined ? ` — ${m.error}` : ""}`
      : m.pending.length > 0
        ? `${String(m.pending.length)} pending: ${m.pending.map((p) => p.id).join(", ")}`
        : m.state;
  const d = state.drift;
  const drift =
    d.state === "none"
      ? "none"
      : d.state === "drift"
        ? `${String(d.findings.length)} finding(s): ${d.findings.map((f) => f.code).join(", ")}`
        : `unknown${d.error !== undefined ? ` — ${d.error}` : ""}`;
  const lines = [
    `target      ${state.target ?? "default"}`,
    `migrations  ${migrations}`,
    `drift       ${drift}`,
  ];
  if (state.minPostgres !== undefined) {
    lines.push(
      `PostgreSQL  ${String(state.minPostgres)} or later · extensions: ${
        state.extensions.length === 0 ? "none" : state.extensions.join(", ")
      }`,
    );
  }
  if (state.schemaError !== undefined) {
    lines.push(
      `schema      ${state.schemaError.file !== undefined ? `${state.schemaError.file}: ` : ""}${state.schemaError.message}`,
    );
  }
  return lines;
}
