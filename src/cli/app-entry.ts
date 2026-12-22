/**
 * Find a project's app entry and the live `oke()` export on it.
 */

import { resolve } from "node:path";
import type { PluginRegistry } from "../kernel/registry.ts";

/** Duck-type for an `oke()` app: it exposes a plugin registry. */
export interface AppWithPlugins {
  readonly plugins: PluginRegistry;
}

/**
 * Whether `value` looks like an {@link AppWithPlugins}.
 *
 * @param value - Candidate export
 */
export function isAppWithPlugins(value: unknown): value is AppWithPlugins {
  if (!value || typeof value !== "object") return false;
  const plugins = (value as { plugins?: unknown }).plugins;
  if (!plugins || typeof plugins !== "object") return false;
  return typeof (plugins as PluginRegistry).capabilities === "function";
}

/**
 * Find an `oke()` app export on a module (`app`, `default`, or first match).
 *
 * @param mod - Imported module namespace
 */
export function findAppWithPlugins(mod: Record<string, unknown>): AppWithPlugins | undefined {
  for (const key of ["app", "default", ...Object.keys(mod)]) {
    const value = mod[key];
    if (isAppWithPlugins(value)) return value;
  }
  return undefined;
}

/**
 * Resolve the app entry of a project: `--entry`, then `package.json`, then the usual paths.
 *
 * @param cwd - Project root
 * @param explicit - Optional relative/absolute entry override
 */
export async function resolveAppEntry(
  cwd: string,
  explicit?: string,
): Promise<string | undefined> {
  if (explicit) return resolve(cwd, explicit);
  const pkgPath = resolve(cwd, "package.json");
  if (await Bun.file(pkgPath).exists()) {
    const pkg = (await Bun.file(pkgPath).json()) as {
      main?: string;
      okengine?: { entry?: string };
    };
    if (pkg.okengine?.entry) return resolve(cwd, pkg.okengine.entry);
    if (pkg.main) return resolve(cwd, pkg.main);
  }
  for (const candidate of ["src/app.ts", "src/index.ts", "index.ts", "app.ts"]) {
    const path = resolve(cwd, candidate);
    if (await Bun.file(path).exists()) return path;
  }
  return undefined;
}
