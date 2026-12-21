/**
 * `oke db generate | migrate | status | check | push` for an app on OKModel.
 *
 * Engines, per command (`okmodel` 0.11.2):
 *
 * | command  | engine                          | why                                              |
 * | -------- | ------------------------------- | ------------------------------------------------ |
 * | generate | `okm generate` (child)          | `okmodel/migrate` has `plan`, which writes nothing |
 * | generate `--jsonb-cells` | `./jsonb-cells.ts`   | a data rewrite, which no schema diff produces    |
 * | migrate  | `okmodel/migrate` `apply`       | exported; typed result, no process               |
 * | status   | `okmodel/migrate` `status`      | exported; typed result, no process               |
 * | check    | `okm check` (child)             | not exported                                     |
 * | push     | `okm push` (child)              | not exported                                     |
 *
 * Exit codes: `0` done · `1` usage · `2` failed or could not run; `check` keeps
 * the `oke check` contract (`0` clean · `1` findings · `2` could not run).
 * Output never carries a database URL. `--json` prints one {@link DbReport}.
 */
import { relative } from "node:path";

import type { ConfigEnv } from "../../config/index.ts";
import { applyEnvOverlay } from "../drizzle-env.ts";
import { EXIT_OK, EXIT_RUNTIME } from "../exit.ts";
import {
  chooseTarget,
  compatWord,
  loadTargets,
  loadMigrateApi,
  okModelEnvOverlay,
  OkModelNotInstalledError,
  resolveOkModel,
  type MigrateApi,
  type OkModelApp,
} from "./app.ts";
import { runOkm, scrub, secretsOf, type OkmIssue, type OkmRun, type RunOkmOptions } from "./okm.ts";

/** Subcommands of `oke db` that run on OKModel for an OKModel app. */
export type OkModelDbCommand = "generate" | "migrate" | "status" | "check" | "push";

/** Exit code of `oke db check` when `okm check` found something. */
const DB_CHECK_FINDINGS = 1;

/** One failure or finding. */
export interface DbIssue {
  readonly code: string;
  readonly message: string;
  readonly fix?: string;
}

/** The `--json` document of an `oke db` command on OKModel. */
export interface DbReport {
  readonly ok: boolean;
  readonly command: OkModelDbCommand;
  /** What ran: the programmatic API or the `okm` child. */
  readonly engine: "okmodel/migrate" | "okm" | "oke";
  readonly exit: number;
  /** The `okm` exit code, when a child ran. */
  readonly okmExit?: number;
  readonly target?: string;
  readonly data: Record<string, unknown>;
  /** Failures; for `check`, the findings. */
  readonly errors: readonly DbIssue[];
  readonly warnings: readonly DbIssue[];
}

/** Flags `oke db` passes to OKModel by the same name. */
export interface DbGuardFlags {
  readonly allowProtected?: boolean;
  readonly allowPooler?: boolean;
  readonly allowBlocking?: boolean;
  readonly allowDataLoss?: boolean;
}

/** Options for {@link runOkModelDb}. */
export interface OkModelDbOptions {
  readonly cwd: string;
  readonly env: ConfigEnv;
  readonly write: (text: string) => void;
  readonly json?: boolean;
  /** `--target`. */
  readonly target?: string;
  /** `generate [name]`. */
  readonly name?: string;
  /** `generate --jsonb-cells`: write the 0.24 JSONB cell rewrite instead of a schema diff. */
  readonly jsonbCells?: boolean;
  readonly flags?: DbGuardFlags;
  /** Arguments after `--`, passed to `okm` as they are (`generate`, `push`, `check`). */
  readonly passthrough?: readonly string[];
  /** The detected app (its facts feed `status`). */
  readonly app?: OkModelApp;
  /** `okmodel/migrate` (tests). */
  readonly api?: MigrateApi;
  /** Child launcher (tests). */
  readonly spawn?: RunOkmOptions["spawn"];
  /** Time limit and stop grace of the `okm` child (tests shorten them). */
  readonly limits?: Pick<RunOkmOptions, "timeoutMs" | "graceMs">;
}

const issueOf = (issue: OkmIssue): DbIssue => ({
  code: issue.code,
  message: firstLine(issue.summary),
  ...(issue.fix !== undefined ? { fix: issue.fix } : {}),
});

function firstLine(text: string): string {
  return text.split("\n")[0] ?? text;
}

/** An `OkmError`, read without importing `okmodel`. */
function issueFromError(error: unknown, secrets: readonly string[]): DbIssue {
  const e = error as {
    code?: unknown;
    kind?: unknown;
    message?: unknown;
    fix?: { summary?: unknown };
  };
  const code = typeof e.code === "string" ? e.code : typeof e.kind === "string" ? e.kind : "error";
  const message = scrub(
    firstLine(typeof e.message === "string" ? e.message : String(error)),
    secrets,
  );
  const fix = typeof e.fix?.summary === "string" ? scrub(e.fix.summary, secrets) : undefined;
  return { code, message, ...(fix !== undefined ? { fix } : {}) };
}

/**
 * An `okm check` error that is a finding about the schema or the database. The
 * OKM185x codes refuse the target (protection, pooler, several targets); they are
 * "could not run", like a connection that fails.
 *
 * @param code - Error code
 */
function isFindingCode(code: string): boolean {
  return /^OKM\d+$/.test(code) && !/^OKM18[5-9]\d$/.test(code);
}

/** The report of an `okm` child run. */
function reportFromOkm(command: OkModelDbCommand, run: OkmRun, target?: string): DbReport {
  const envelope = run.envelope;
  if (envelope === undefined) {
    return {
      ok: false,
      command,
      engine: "okm",
      exit: EXIT_RUNTIME,
      okmExit: run.exit,
      ...(target !== undefined ? { target } : {}),
      // `noDocument`: `okm` printed nothing to read, so what it changed is not known.
      data: { noDocument: true, ...(run.timedOut !== undefined ? { timedOut: run.timedOut } : {}) },
      errors: [{ code: "okm", message: run.failure ?? `okm exited ${String(run.exit)}` }],
      warnings: [],
    };
  }
  const issues = envelope.errors.map(issueOf);
  const warnings = envelope.warnings.map((w): DbIssue => ({
    code: w.code ?? "warning",
    message: firstLine(w.summary),
  }));
  let exit = run.exit === 0 ? EXIT_OK : EXIT_RUNTIME;
  // `check`: errors with an OKM code are findings (drift, a server older than the
  // schema needs: okm exits 1 or 5); anything else (cannot connect, cannot load
  // the schema, a usage error) means the check did not run.
  if (
    command === "check" &&
    (run.exit === 1 || run.exit === 5) &&
    issues.every((i) => isFindingCode(i.code))
  ) {
    exit = DB_CHECK_FINDINGS;
  }
  return {
    ok: run.exit === 0,
    command,
    engine: "okm",
    exit,
    okmExit: run.exit,
    ...(envelope.target !== undefined
      ? { target: envelope.target.name }
      : target !== undefined
        ? { target }
        : {}),
    data: envelope.data,
    errors: issues,
    warnings,
  };
}

/** `okm` arguments for one child command. */
function okmArgs(
  command: "generate" | "push" | "check",
  options: OkModelDbOptions,
  target?: string,
): string[] {
  const args: string[] = [command];
  if (command === "generate" && options.name !== undefined) args.push(options.name);
  if (target !== undefined && command !== "generate") args.push("--target", target);
  const flags = options.flags ?? {};
  if (command === "push") {
    if (flags.allowProtected === true) args.push("--allow-protected");
    if (flags.allowBlocking === true) args.push("--allow-blocking");
    if (flags.allowDataLoss === true) args.push("--allow-data-loss");
  }
  if (command !== "generate" && flags.allowPooler === true) args.push("--allow-pooler");
  args.push(...(options.passthrough ?? []));
  return args;
}

/**
 * Resolve the target for a command, loading the config only when it has to guess.
 *
 * @param options - Command options
 * @param overlay - Env overlay
 */
async function targetOf(
  options: OkModelDbOptions,
  overlay: Readonly<Record<string, string>>,
): Promise<ReturnType<typeof chooseTarget>> {
  if (options.target !== undefined || options.env !== "dev") {
    return chooseTarget(options.target, options.env, undefined);
  }
  const targets = await loadTargets(options.cwd, overlay);
  return chooseTarget(
    undefined,
    options.env,
    targets?.map((t) => t.name),
  );
}

function failure(command: OkModelDbCommand, engine: DbReport["engine"], issue: DbIssue): DbReport {
  return {
    ok: false,
    command,
    engine,
    exit: EXIT_RUNTIME,
    data: {},
    errors: [issue],
    warnings: [],
  };
}

/**
 * Run one command and return its report; nothing is printed.
 *
 * @param command - The subcommand
 * @param options - Paths, env, target, flags
 */
export async function executeOkModelDb(
  command: OkModelDbCommand,
  options: OkModelDbOptions,
): Promise<DbReport> {
  if (command === "generate" && options.jsonbCells === true) return jsonbCells(options);
  const engine = command === "migrate" || command === "status" ? "okmodel/migrate" : "okm";
  const overlay = await okModelEnvOverlay(options.cwd, options.env);
  const chosen = await targetOf(options, overlay);
  if (!chosen.ok) return failure(command, engine, { code: "target", message: chosen.message });
  const target = chosen.target;
  const secrets = secretsOf([...Object.values(overlay), process.env.DATABASE_URL]);

  try {
    if (engine === "okm") {
      const run = await runOkm(
        options.cwd,
        okmArgs(command as "generate" | "push" | "check", options, target),
        {
          overlay,
          ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
          ...options.limits,
        },
      );
      return reportFromOkm(command, run, target);
    }
    const api = options.api ?? (await loadMigrateApi(resolveOkModel(options.cwd)));
    const restore = applyEnvOverlay(overlay);
    try {
      return command === "migrate"
        ? await migrate(api, options, target)
        : await status(api, options, target);
    } finally {
      restore();
    }
  } catch (error) {
    if (error instanceof OkModelNotInstalledError) {
      return failure(command, engine, { code: "okmodel-missing", message: error.message });
    }
    const issue = issueFromError(error, secrets);
    return {
      ...failure(command, engine, issue),
      ...(target !== undefined ? { target } : {}),
    };
  }
}

async function jsonbCells(options: OkModelDbOptions): Promise<DbReport> {
  const overlay = await okModelEnvOverlay(options.cwd, options.env);
  const restore = applyEnvOverlay(overlay);
  try {
    const { writeJsonbCellsMigration } = await import("./jsonb-cells.ts");
    const result = await writeJsonbCellsMigration(options.cwd);
    if (!result.ok) {
      return failure("generate", "oke", { code: "jsonb-cells", message: result.message });
    }
    return {
      ok: true,
      command: "generate",
      engine: "oke",
      exit: EXIT_OK,
      data: { path: result.path },
      errors: [],
      warnings: [],
    };
  } catch (error) {
    return failure("generate", "oke", issueFromError(error, secretsOf(Object.values(overlay))));
  } finally {
    restore();
  }
}

async function migrate(
  api: MigrateApi,
  options: OkModelDbOptions,
  target: string | undefined,
): Promise<DbReport> {
  const flags = options.flags ?? {};
  const result = await api.apply({
    cwd: options.cwd,
    ...(target !== undefined ? { target } : {}),
    ...(flags.allowProtected === true ? { allowProtected: true } : {}),
    ...(flags.allowPooler === true ? { allowPooler: true } : {}),
    ...(flags.allowBlocking === true ? { allowBlocking: true } : {}),
  });
  return {
    ok: true,
    command: "migrate",
    engine: "okmodel/migrate",
    exit: EXIT_OK,
    target: result.target,
    data: { applied: result.applied, text: result.text },
    errors: [],
    warnings: [],
  };
}

async function status(
  api: MigrateApi,
  options: OkModelDbOptions,
  target: string | undefined,
): Promise<DbReport> {
  const rows = await api.status({ cwd: options.cwd, ...(target !== undefined ? { target } : {}) });
  const facts = options.app?.facts;
  return {
    ok: true,
    command: "status",
    engine: "okmodel/migrate",
    exit: EXIT_OK,
    ...(rows.length === 1 ? { target: rows[0]!.target } : {}),
    data: {
      targets: rows.map((row) => ({
        target: row.target,
        state: compatWord(api, row.state),
        ...(row.kind !== undefined ? { kind: row.kind } : {}),
        pending: row.pending,
        migrations: pendingMigrations(row.pending),
      })),
      ...(facts !== undefined
        ? {
            minPostgres: facts.minPostgres,
            extensions: facts.extensions.map((e) => e.name),
          }
        : {}),
    },
    errors: [],
    warnings: [],
  };
}

/**
 * Pending step ids (`<migrationId>:<stepIndex>`) grouped into migrations.
 *
 * @param pending - Step ids from `status()`
 */
export function pendingMigrations(
  pending: readonly string[],
): readonly { readonly id: string; readonly steps: number }[] {
  const counts = new Map<string, number>();
  for (const step of pending) {
    const id = step.slice(0, step.lastIndexOf(":"));
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return [...counts].map(([id, steps]) => ({ id, steps }));
}

/**
 * Human text of a report.
 *
 * @param report - From {@link executeOkModelDb}
 * @param cwd - App root, so file paths print relative
 */
export function formatDbReport(report: DbReport, cwd: string): string {
  const head = `oke db ${report.command}`;
  const lines: string[] = [];
  // Exit 1 of `check` is "findings" and prints below; every other failure prints here.
  if (!report.ok && report.exit !== DB_CHECK_FINDINGS) {
    if (typeof report.data.path === "string") {
      lines.push(`${head}: wrote ${relative(cwd, report.data.path)}`);
    }
    for (const e of report.errors) {
      lines.push(`${head}: ${e.code}: ${e.message}`);
      if (e.fix !== undefined) lines.push(`         → ${firstLine(e.fix)}`);
    }
    return `${lines.join("\n")}\n`;
  }
  const data = report.data;
  switch (report.command) {
    case "generate": {
      const path = typeof data.path === "string" ? relative(cwd, data.path) : undefined;
      lines.push(path === undefined ? `${head}: no schema changes` : `${head}: wrote ${path}`);
      break;
    }
    case "push":
      lines.push(`${head}: ${textLines(data.text, "ok")}`);
      break;
    case "migrate": {
      const applied = (data.applied as readonly string[] | undefined) ?? [];
      lines.push(
        applied.length === 0
          ? `${head}: already current`
          : `${head}: applied ${applied.join(", ")}`,
      );
      break;
    }
    case "status":
      lines.push(...statusLines(report));
      break;
    case "check":
      lines.push(`${head}${report.target !== undefined ? ` (target ${report.target})` : ""}`);
      for (const e of report.errors) {
        lines.push(`  ✗ ${e.code}: ${e.message}`);
        if (e.fix !== undefined) lines.push(`    → ${firstLine(e.fix)}`);
      }
      for (const w of report.warnings) lines.push(`  ! ${w.code}: ${w.message}`);
      if (report.errors.length === 0) lines.push("  ✓ no findings");
      break;
  }
  return `${lines.join("\n")}\n`;
}

/** `okm`'s `data.text`, one line (its header line dropped). */
function textLines(text: unknown, fallback: string): string {
  if (typeof text !== "string") return fallback;
  const lines = text
    .trim()
    .split("\n")
    .filter((l) => !l.startsWith("target "));
  return lines.length === 0 ? fallback : lines.join("; ");
}

/**
 * A status row's state as a phrase: `current`, `behind by expand`, `ahead by expand`, `diverged`.
 *
 * @param row - A `data.targets` entry of `oke db status`
 */
export function statusWord(row: { readonly state: string; readonly kind?: string }): string {
  return row.kind !== undefined ? `${row.state} by ${row.kind}` : row.state;
}

function statusLines(report: DbReport): string[] {
  const data = report.data as {
    targets?: readonly {
      target: string;
      state: string;
      kind?: string;
      pending: readonly string[];
      migrations: readonly { id: string; steps: number }[];
    }[];
    minPostgres?: number;
    extensions?: readonly string[];
  };
  const lines: string[] = [];
  for (const row of data.targets ?? []) {
    const word = statusWord(row);
    const state =
      row.pending.length > 0
        ? `${String(row.migrations.length)} pending (${word}): ${row.migrations.map((m) => m.id).join(", ")}`
        : word;
    lines.push(`oke db status (target ${row.target}): ${state}`);
  }
  if (data.minPostgres !== undefined) {
    lines.push(
      `  PostgreSQL ${String(data.minPostgres)} or later · extensions: ${
        (data.extensions ?? []).length === 0 ? "none" : (data.extensions ?? []).join(", ")
      }`,
    );
  }
  return lines;
}

/**
 * Run one command: execute it and print the report.
 *
 * @param command - The subcommand
 * @param options - Paths, env, target, flags, output
 * @returns The exit code
 */
export async function runOkModelDb(
  command: OkModelDbCommand,
  options: OkModelDbOptions,
): Promise<number> {
  const report = await executeOkModelDb(command, options);
  options.write(
    options.json === true
      ? `${JSON.stringify(report, null, 2)}\n`
      : formatDbReport(report, options.cwd),
  );
  return report.exit;
}
