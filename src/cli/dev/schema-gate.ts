/**
 * One schema push at a time, and only for files that changed since the last good
 * one. The file watcher and the app child (before it boots new code) both ask
 * here, so a save is pushed once and no boot runs ahead of it.
 *
 * @module
 */

import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** Source files a schema can be made of. */
const SOURCES = "**/*.{ts,tsx,js,json}";

/** What the gate needs from the session. */
export interface DevSchemaGateOptions {
  readonly cwd: string;
  /** Whether a change at this project-relative path can change the schema. */
  readonly touches: (path: string) => boolean;
  /** The schema directory when it is outside `src/`. */
  readonly extraDir?: () => string | undefined;
  /** Push now; `false` when it failed (the next ask tries again). */
  readonly push: () => Promise<boolean>;
}

/** The running gate of one `oke dev` session. */
export interface DevSchemaGate {
  /** Record the current files as pushed. */
  settled(): Promise<void>;
  /** Push if the schema files changed; resolves once any running push is done. */
  ensure(): Promise<void>;
}

/**
 * @param options - Project root, which files count, and the push
 */
export function createDevSchemaGate(options: DevSchemaGateOptions): DevSchemaGate {
  const { cwd, touches, extraDir, push } = options;
  let pushed = "";
  let queue: Promise<unknown> = Promise.resolve();

  async function fingerprint(): Promise<string> {
    const files: string[] = [];
    const source = resolve(cwd, "src");
    if (existsSync(source)) {
      for await (const file of new Bun.Glob(SOURCES).scan({ cwd: source })) {
        const path = `src/${file.replaceAll("\\", "/")}`;
        if (touches(path)) files.push(path);
      }
    }
    const outside = extraDir?.();
    if (outside !== undefined && existsSync(outside)) {
      for await (const file of new Bun.Glob(SOURCES).scan({ cwd: outside })) {
        files.push(relative(cwd, join(outside, file)));
      }
    }
    const parts: string[] = [];
    for (const path of files.sort()) {
      // A file removed between the scan and the read counts as removed.
      const text = await Bun.file(resolve(cwd, path))
        .text()
        .catch(() => undefined);
      if (text !== undefined) parts.push(`${path}\0${Bun.hash(text)}`);
    }
    return parts.join("\n");
  }

  const next = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run;
    return run;
  };

  return {
    settled: () =>
      next(async () => {
        pushed = await fingerprint();
      }),
    ensure: () =>
      next(async () => {
        const now = await fingerprint();
        if (now === pushed) return;
        if (await push()) pushed = now;
      }),
  };
}
