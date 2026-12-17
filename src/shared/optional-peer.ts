/**
 * Resolve optional peer dependencies with a clear install hint.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * Dynamically import an optional peer, or throw an actionable error.
 *
 * @param spec - Module specifier (a package name, or a deep import like `ajv/dist/2020.js`)
 * @param feature - Human feature label for the error
 * @param pkg - Package to install when it is missing (default: `spec`)
 */
export async function importOptionalPeer<T>(
  spec: string,
  feature: string,
  pkg: string = spec,
): Promise<T> {
  try {
    return (await import(spec)) as T;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${feature} requires optional peer \`${pkg}\`. Install it with \`bun add ${pkg}\`. (${detail})`,
    );
  }
}

/**
 * Synchronously require an optional peer, or throw an actionable error.
 *
 * @param spec - Package name
 * @param feature - Human feature label
 */
export function requireOptionalPeer<T>(spec: string, feature: string): T {
  try {
    return require(spec) as T;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${feature} requires optional peer \`${spec}\`. Install it with \`bun add ${spec}\`. (${detail})`,
    );
  }
}
