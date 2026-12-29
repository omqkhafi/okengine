/**
 * `oke check` — offline checks of the app's OKModel schema.
 *
 * Runs the schema-facts step (the schema module in a child process), reads
 * the Manifest with those facts, and reports:
 * a Manifest that records another catalog hash, a table list an enabled
 * element needs (`okeVaultTables`), an `access()` table with no tenant policy and no `shared: true`, no or several stores that carry the
 * engine tables, and the PostgreSQL floor and extensions the schema declares.
 *
 * Exit codes: 0 clean · 1 findings · 2 could not run (no `okmodel.config.ts`,
 * the schema module throws, facts of another version, the app does not extract).
 */
import { relative, resolve } from "node:path";

import type { ConfigEnv, OkeConfig } from "../config/index.ts";
import type { Manifest } from "../manifest/types.ts";
import {
  builtinVaultEnabled,
  engineStateFindings,
  hashFindings,
  tableListFindings,
} from "../schema-facts/findings.ts";
import type { RefreshFactsResult } from "../schema-facts/run.ts";
import { flagValue, hasFlag, wantsJson } from "./args.ts";
import { loadManifest, loadOkeConfig } from "./load-config.ts";

/** Exit codes of `oke check`. */
export const CHECK_EXIT = { clean: 0, findings: 1, couldNotRun: 2 } as const;

/** Options for {@link runCheck}. */
export interface CheckOptions {
  readonly rootDir?: string;
  /** Manifest to compare the live schema with (default: `oke.manifest.json`, then `manifest.oke.json`). */
  readonly manifestPath?: string;
  /** Config environment for "which elements are on" (default `prod`). */
  readonly env?: ConfigEnv;
  readonly json?: boolean;
  readonly write?: (text: string) => void;
  /** The facts step (tests). */
  readonly refresh?: (rootDir: string) => Promise<RefreshFactsResult>;
  /**
   * Also run `okm check` against the database (`--database`). It connects, so it is
   * never on by default: `oke check` stays offline.
   */
  readonly database?: boolean;
  /** OKModel database target for `--database`. */
  readonly target?: string;
  /** `okm` launcher for `--database` (tests). */
  readonly spawn?: import("./okmodel/okm.ts").RunOkmOptions["spawn"];
}

/** The `--json` document. */
export interface CheckReport {
  readonly ok: boolean;
  readonly findings: readonly { code: string; message: string; file?: string }[];
  readonly minPostgres: number | null;
  readonly extensions: readonly string[];
  /** `--database` only: warnings of `okm check` (they do not fail the check). */
  readonly warnings?: readonly { code: string; message: string }[];
  /** Set when the check could not run (exit 2). */
  readonly error?: { readonly code: string; readonly message: string; readonly file?: string };
}

async function findManifest(root: string, explicit?: string): Promise<string | undefined> {
  const names = explicit !== undefined ? [explicit] : ["oke.manifest.json", "manifest.oke.json"];
  for (const name of names) {
    const path = resolve(root, name);
    if (await Bun.file(path).exists()) return path;
  }
  return undefined;
}

/**
 * Run the checks.
 *
 * @param options - Root, Manifest, output
 * @returns Exit code, see {@link CHECK_EXIT}
 */
export async function runCheck(options: CheckOptions = {}): Promise<number> {
  const write = options.write ?? ((text) => process.stdout.write(text));
  const root = resolve(options.rootDir ?? process.cwd());
  const json = options.json === true;
  const couldNotRun = (code: string, message: string, file?: string): number => {
    const error = { code, message, ...(file !== undefined ? { file } : {}) };
    if (json) {
      const report: CheckReport = {
        ok: false,
        findings: [],
        minPostgres: null,
        extensions: [],
        error,
      };
      write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      write(`oke check: could not run${file ? ` (${file})` : ""}: ${message}\n`);
    }
    return CHECK_EXIT.couldNotRun;
  };

  // Lazy: the compiler and the facts step load only when the command runs.
  const refresh = options.refresh ?? (await import("../schema-facts/run.ts")).refreshSchemaFacts;
  const step = await refresh(root);
  if (!step.ok) {
    // OKModel refuses a permissive policy on a tenant table; for `access()` that is `shared: true`.
    const shared = /Policy access_\w+ on \S+ must be restrictive/.test(step.message);
    const hint = shared ? " access({ shared: true }) is for a table with no tenant policy." : "";
    return couldNotRun(step.code, `${step.message}${hint}`, step.file);
  }
  const facts = step.facts;
  const schemaFile = facts.source?.path;

  let manifest: Manifest;
  try {
    const { extractManifest } = await import("../compiler/extract.ts");
    manifest = await extractManifest({ rootDir: root, schemaFacts: { file: facts } });
  } catch (error) {
    return couldNotRun("extract", error instanceof Error ? error.message : String(error));
  }

  const env = options.env ?? "prod";
  let config: OkeConfig | undefined;
  try {
    config = (await loadOkeConfig(root)).config;
  } catch {
    config = undefined; // no oke.config.ts: driver defaults apply
  }
  const vaultOn = Object.keys(manifest.vault ?? {}).length > 0 && builtinVaultEnabled(config, env);

  const modelStores = Object.entries(manifest.stores ?? {})
    .filter(([, store]) => store.okmodel !== undefined)
    .map(([name, store]) => ({ name, engineTables: store.engineTables ?? [] }));
  const findings: { code: string; message: string; file?: string }[] = [
    ...engineStateFindings(modelStores, schemaFile),
    ...tableListFindings(modelStores, { vault: vaultOn }, schemaFile),
    ...facts.tables
      .filter((table) => table.noBaseAccess === true)
      .map((table) => ({
        code: "access-no-tenant",
        message:
          `table "${table.name}" has access() policies and no tenant policy, so it shows no rows. ` +
          "Pass shared: true to access().",
        ...(schemaFile !== undefined ? { file: schemaFile } : {}),
      })),
  ];

  // Reported, but not a failure: nothing says the recorded Manifest is wrong.
  const stale: { code: string; message: string }[] = [];
  const manifestPath = await findManifest(root, options.manifestPath);
  if (manifestPath !== undefined) {
    const recorded = (await loadManifest(manifestPath)).stores ?? {};
    const compared = hashFindings(
      Object.fromEntries(
        modelStores.map((s) => [s.name, manifest.stores![s.name]!.okmodel!.catalogHash]),
      ),
      Object.fromEntries(
        Object.entries(recorded).map(([name, s]) => [name, s.okmodel?.catalogHash]),
      ),
      relative(root, manifestPath),
    );
    stale.push(...compared.filter((f) => f.code === "catalog-hash-missing"));
    findings.unshift(...compared.filter((f) => f.code !== "catalog-hash-missing"));
  }

  // `--database`: the findings of `okm check` (lint, and the database compared with the schema).
  let okmWarnings: readonly { code: string; message: string }[] | undefined;
  if (options.database === true) {
    const { executeOkModelDb } = await import("./okmodel/db.ts");
    const run = await executeOkModelDb("check", {
      cwd: root,
      env,
      write: () => {},
      ...(options.target !== undefined ? { target: options.target } : {}),
      ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
    });
    if (run.exit === 2) {
      const first = run.errors[0];
      return couldNotRun(first?.code ?? "okm", first?.message ?? "okm check did not run");
    }
    findings.push(...run.errors.map((e) => ({ code: e.code, message: e.message })));
    okmWarnings = run.warnings.map((w) => ({ code: w.code, message: w.message }));
  }

  const extensions = facts.extensions.map((e) => e.name).sort();
  const report: CheckReport = {
    ok: findings.length === 0,
    findings: findings.map(({ code, message, file }) => ({
      code,
      message,
      ...(file !== undefined ? { file } : {}),
    })),
    minPostgres: facts.minPostgres,
    extensions,
    ...(okmWarnings !== undefined || stale.length > 0
      ? {
          warnings: [
            ...stale.map(({ code, message }) => ({ code, message })),
            ...(okmWarnings ?? []),
          ],
        }
      : {}),
  };
  if (json) {
    write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const where = facts.source ? `${facts.source.path} (${facts.source.export})` : "schema";
    write(`oke check: ${where} · catalog ${facts.catalogHash.slice(0, 12)}\n`);
    write(`  PostgreSQL ${String(facts.minPostgres)} or later\n`);
    write(
      extensions.length === 0
        ? "  extensions: none\n"
        : `  extensions: ${facts.extensions.map((e) => `${e.name} (${e.reason})`).join(", ")}\n`,
    );
    for (const f of report.findings) {
      write(`  ✗ ${f.code}${f.file ? ` [${f.file}]` : ""}: ${f.message}\n`);
    }
    for (const w of report.warnings ?? []) write(`  ! ${w.code}: ${w.message}\n`);
    if (report.ok) write("  ✓ no findings\n");
  }
  return report.ok ? CHECK_EXIT.clean : CHECK_EXIT.findings;
}

/**
 * CLI entry for `oke check`.
 *
 * @param args - Args after `check`
 */
export async function checkCli(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout
      .write(`oke check [--json] [--manifest|-m path] [--env dev|test|prod] [--database [--target|-t name]]

Offline checks of the OKModel schema: runs okmodel.config.ts's schema module,
then reports a Manifest recording another catalog hash, a missing table list
(okeVaultTables with the built-in vault), no or several engine-state stores, an access() table that
shows no rows (no tenant policy and no shared: true),
and the PostgreSQL floor and extensions the schema declares.

--database  Also run okm check against the database (it connects, so it is off
            by default): its errors are findings, its warnings are listed and do
            not fail the check. --env dev reads DATABASE_URL from .env.local.

Exit codes:
  0  clean
  1  findings
  2  could not run (no okmodel.config.ts, the schema module throws, facts of another version)
`);
    return CHECK_EXIT.clean;
  }
  const env = flagValue(args, "--env");
  if (env !== undefined && env !== "dev" && env !== "test" && env !== "prod") {
    process.stderr.write(`oke check: --env must be dev, test or prod (got "${env}")\n`);
    return CHECK_EXIT.couldNotRun;
  }
  const manifestPath = flagValue(args, "--manifest", "-m");
  const target = flagValue(args, "--target", "-t");
  return runCheck({
    json: wantsJson(args),
    ...(hasFlag(args, "--database") ? { database: true } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(manifestPath !== undefined ? { manifestPath } : {}),
    ...(env !== undefined ? { env } : {}),
  });
}
