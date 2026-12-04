/**
 * `oke dev` auto-push for an app on OKModel: `okm push --json` as a child
 * process on the development target.
 *
 * The existing auto-push runner and its debounce stay; only the engine behind
 * them changes. A push that fails is one status line naming the schema file,
 * never an exception: the database, the facts, and the running app stay as they
 * were (`okm push` changes nothing when it fails to load the schema or plan).
 */
import { EXIT_OK, EXIT_RUNTIME } from "../exit.ts";
import { executeOkModelDb, type DbReport, type OkModelDbOptions } from "./db.ts";

/** The result of one push. */
export interface DevPushResult {
  readonly ok: boolean;
  /** One status line. */
  readonly line: string;
  /** `0` done, `2` failed (the `oke db push` codes). */
  readonly code: number;
}

/** Options for {@link createOkModelDevPush}. */
export interface DevPushOptions extends Pick<OkModelDbOptions, "spawn"> {
  readonly cwd: string;
  /** The schema file to name when the failure does not (relative to `cwd`). */
  readonly schemaFile?: () => string | undefined;
}

const MAX_LINE = 240;

/**
 * The file a failed push names: the one `okm` says it could not load, else the schema file.
 *
 * @param report - The failed push
 * @param fallback - The schema file, relative to the app root
 */
export function failedPushFile(report: DbReport, fallback: string | undefined): string {
  for (const issue of report.errors) {
    const named = /could not load (\S+?)[,.]?(?:\s|$)/.exec(issue.fix ?? "")?.[1];
    if (named !== undefined) return named.replace(/^\.\//, "");
  }
  return fallback ?? "okmodel.config.ts";
}

/**
 * One line for a push report.
 *
 * @param report - From `executeOkModelDb("push", …)`
 * @param fallback - The schema file, for a failure that names none
 * @param label - What the line starts with
 */
export function pushLine(report: DbReport, fallback: string | undefined, label: string): string {
  if (report.ok) {
    const text = typeof report.data.text === "string" ? report.data.text : "";
    const result = text
      .trim()
      .split("\n")
      .filter((l) => !l.startsWith("target "))
      .join("; ");
    return `${label}: ${result === "" ? "ok" : result}`;
  }
  const issue = report.errors[0];
  const why = issue === undefined ? "failed" : `${issue.code}: ${issue.message}`;
  const line = `${label} failed — ${failedPushFile(report, fallback)}: ${why} (the database and the last good state are unchanged)`;
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line;
}

/**
 * A push for `oke dev`. Calls overlap safely: a push that arrives while one runs
 * waits for it and runs once more, so a save during a slow push is not lost and
 * two `okm push` never run together.
 *
 * @param options - App root, the schema file to name, test seam
 * @returns The push; it never throws
 */
export function createOkModelDevPush(
  options: DevPushOptions,
): (label?: string) => Promise<DevPushResult> {
  let running: Promise<DevPushResult> | undefined;
  let again = false;

  const once = async (label: string): Promise<DevPushResult> => {
    try {
      const report = await executeOkModelDb("push", {
        cwd: options.cwd,
        env: "dev",
        write: () => {},
        ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
      });
      return {
        ok: report.ok,
        line: pushLine(report, options.schemaFile?.(), label),
        code: report.ok ? EXIT_OK : EXIT_RUNTIME,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        line: `${label} failed — ${options.schemaFile?.() ?? "okmodel.config.ts"}: ${message.split("\n")[0]}`,
        code: EXIT_RUNTIME,
      };
    }
  };

  return async (label = "okm push (dev)") => {
    if (running !== undefined) {
      again = true;
      return running;
    }
    const start = async (): Promise<DevPushResult> => {
      let result = await once(label);
      while (again) {
        again = false;
        result = await once(label);
      }
      return result;
    };
    running = start().finally(() => {
      running = undefined;
    });
    return running;
  };
}
