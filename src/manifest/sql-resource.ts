/**
 * SQL resource-ref naming — the one place both the compiler's AST-based
 * effect inference ({@link "../compiler/effects-infer-model.ts"}) and the
 * kernel's guard ({@link "../kernel/fx-model-client.ts"}) compute a per-table
 * `sql:<table>` ref, so the two cannot silently drift apart.
 */

import type { ResourceRef } from "./types.ts";

/**
 * `sql:<table>` resource ref for a declared table name.
 *
 * @param table - Declared table name
 */
export function sqlTableRef(table: string): ResourceRef {
  return `sql:${table}` as ResourceRef;
}

/** Suffix of the store-level raw effect: `sql:<store>:raw`, declared in `effects.writes`. */
export const SQL_RAW_SUFFIX = ":raw";

/**
 * `sql:<store>:raw` — the effect of `raw(...)` on an OKModel client: SQL the
 * application wrote, with no table to check. The kernel's guard asks for it and
 * inference emits it, so the two name it the same way.
 *
 * @param storeRef - `sql:<store>`
 */
export function sqlRawRef(storeRef: string): ResourceRef {
  return `${storeRef}${SQL_RAW_SUFFIX}` as ResourceRef;
}
