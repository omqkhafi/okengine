/**
 * Child process of the facts step: `bun child.ts <rootDir> <resultFile>`.
 *
 * Runs the application's OKModel schema module (found through
 * `okmodel.config.ts`), describes it, and writes one JSON result to
 * `<resultFile>`. The schema module may print; only the result file counts.
 * A separate process keeps application code out of the compiler and the CLI.
 */
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { describeSchemaFacts } from "./describe.ts";
import { findOkModelConfig } from "./read.ts";
import type { SchemaFacts } from "./types.ts";

/** Why the step failed. */
export type FactsFailureCode = "no-config" | "no-schema" | "no-export" | "throws" | "describe";

/** What the child writes. */
export type ChildResult =
  | { readonly ok: true; readonly facts: SchemaFacts }
  | {
      readonly ok: false;
      readonly code: FactsFailureCode;
      readonly message: string;
      /** File the failure belongs to, relative to the app root. */
      readonly file?: string;
    };

const posix = (path: string): string => path.replaceAll("\\", "/");

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The `schema` path of the config: from the config's default export, or, when
 * the config does not load offline (it reads `DATABASE_URL`, for one), from its
 * text.
 *
 * @param configPath - Absolute config path
 */
async function schemaPathOf(configPath: string): Promise<string | undefined> {
  try {
    const mod = (await import(pathToFileURL(configPath).href)) as {
      default?: { schema?: unknown };
    };
    if (typeof mod.default?.schema === "string") return mod.default.schema;
  } catch {
    // Falls through to the text of the config.
  }
  const text = await Bun.file(configPath).text();
  return /\bschema\s*:\s*(["'`])([^"'`\n]+)\1/.exec(text)?.[2];
}

/**
 * Run the step.
 *
 * @param rootDir - App root
 * @param generator - Written to the file
 */
export async function runFactsStep(rootDir: string, generator?: string): Promise<ChildResult> {
  const configName = findOkModelConfig(rootDir);
  if (configName === undefined) {
    return {
      ok: false,
      code: "no-config",
      message: `no okmodel.config.ts in ${rootDir}; create one with \`okm init\``,
    };
  }
  const configPath = resolve(rootDir, configName);
  const schemaPath = await schemaPathOf(configPath);
  if (schemaPath === undefined) {
    return {
      ok: false,
      code: "no-schema",
      message: `${configName} has no \`schema\` path`,
      file: configName,
    };
  }
  const modulePath = resolve(dirname(configPath), schemaPath);
  const file = posix(relative(rootDir, modulePath));
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>;
  } catch (error) {
    return { ok: false, code: "throws", message: messageOf(error), file };
  }
  const exportName = Object.keys(mod).find((name) => {
    const value = mod[name];
    return typeof value === "object" && value !== null && "tables" in value && "catalog" in value;
  });
  if (exportName === undefined) {
    return {
      ok: false,
      code: "no-export",
      message: `${file} exports no OKModel schema (an export with \`tables\` and \`catalog\`)`,
      file,
    };
  }
  try {
    const facts = await describeSchemaFacts(mod[exportName] as object, {
      source: { path: file, export: exportName },
      ...(generator !== undefined ? { generator } : {}),
    });
    return { ok: true, facts };
  } catch (error) {
    return { ok: false, code: "describe", message: messageOf(error), file };
  }
}

if (import.meta.main) {
  const [rootDir, resultFile] = process.argv.slice(2);
  if (rootDir === undefined || resultFile === undefined) {
    console.error("usage: child.ts <rootDir> <resultFile>");
    process.exit(2);
  }
  let generator: string | undefined;
  try {
    const pkg = (await Bun.file(resolve(import.meta.dir, "../../package.json")).json()) as {
      name?: string;
      version?: string;
    };
    if (typeof pkg.version === "string") generator = `${pkg.name ?? "okengine"}@${pkg.version}`;
  } catch {
    // The version is a label; a shipped layout without package.json still runs.
  }
  const result = await runFactsStep(resolve(rootDir), generator);
  await Bun.write(resultFile, JSON.stringify(result));
  process.exit(0);
}
