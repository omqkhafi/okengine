/**
 * Findings about an app's OKModel stores, shared by `oke check` (offline,
 * from the Manifest) and boot (from the loaded schemas). Pure: no I/O.
 */
import { ENGINE_OPTIONAL_TABLES, ENGINE_STATE_TABLES } from "../elements/store/engine-model.ts";
import type { ConfigEnv, OkeConfig } from "../config/index.ts";
import { resolveDriverId } from "../config/index.ts";
import { VAULT_DEFAULTS } from "../config/driver-defaults.ts";

/** What went wrong with the OKModel stores. */
export type SchemaFindingCode =
  | "catalog-hash-mismatch"
  | "catalog-hash-missing"
  | "missing-table-list"
  | "no-engine-store"
  | "several-engine-stores";

/** One finding. */
export interface SchemaFinding {
  readonly code: SchemaFindingCode;
  readonly message: string;
  /** Where to fix it, relative to the app root, when known. */
  readonly file?: string;
  /** The `store.sql` it is about. */
  readonly store?: string;
}

/** An OKModel `store.sql` and the engine tables its schema declares. */
export interface ModelStoreTables {
  readonly name: string;
  readonly engineTables: readonly string[];
}

/** Which elements are on: each needs its table list in a schema. */
export interface EnabledElements {
  /** The built-in vault driver (`drivers.vault: "vault"`). */
  readonly vault: boolean;
}

/** Elements whose table list the check reads, with the export that holds it. */
const TABLE_LISTS = [{ element: "vault" as const, list: "okeVaultTables" }] as const;

/**
 * Whether the built-in vault driver is configured for an environment.
 *
 * @param config - `oke.config.ts`
 * @param env - Config environment
 */
export function builtinVaultEnabled(config: OkeConfig | undefined, env: ConfigEnv): boolean {
  const id = resolveDriverId(config?.drivers?.vault, env, VAULT_DEFAULTS);
  return id === "vault" || id === "builtin";
}

const quote = (names: readonly string[]): string => names.map((n) => `"${n}"`).join(", ");

/**
 * Stores whose schema declares every engine-state table (`okeTables`).
 *
 * @param stores - OKModel stores
 */
export function engineStoreCandidates(stores: readonly ModelStoreTables[]): string[] {
  return stores
    .filter((s) => ENGINE_STATE_TABLES.every((table) => s.engineTables.includes(table)))
    .map((s) => s.name);
}

/**
 * The engine uses the one OKModel store that declares all of `okeTables`.
 * None, or several, is a finding.
 *
 * @param stores - OKModel stores
 * @param file - Schema module, when one file serves them
 */
export function engineStateFindings(
  stores: readonly ModelStoreTables[],
  file?: string,
): SchemaFinding[] {
  const candidates = engineStoreCandidates(stores);
  if (candidates.length === 1) return [];
  const at = file !== undefined ? { file } : {};
  if (candidates.length === 0) {
    return [
      {
        code: "no-engine-store",
        message:
          `no OKModel store.sql declares all ${String(ENGINE_STATE_TABLES.length)} tables of okeTables ` +
          `("okengine/tables")${stores.length > 0 ? ` (stores: ${quote(stores.map((s) => s.name))})` : ""}; ` +
          "engine state stays on the 0.24 tables. Spread okeTables into the schema of one store.",
        ...at,
      },
    ];
  }
  return [
    {
      code: "several-engine-stores",
      message:
        `store.sql ${quote(candidates)} all declare the engine tables (okeTables); ` +
        "the engine needs one. Keep them in a single schema.",
      ...at,
    },
  ];
}

/**
 * An enabled element needs its table list in an OKModel schema.
 *
 * @param stores - OKModel stores
 * @param enabled - Elements that are on
 * @param file - Schema module, when one file serves them
 */
export function tableListFindings(
  stores: readonly ModelStoreTables[],
  enabled: EnabledElements,
  file?: string,
): SchemaFinding[] {
  if (stores.length === 0) return [];
  const out: SchemaFinding[] = [];
  const engine = engineStoreCandidates(stores)[0] ?? stores[0]!.name;
  for (const { element, list } of TABLE_LISTS) {
    if (!enabled[element]) continue;
    const needed = ENGINE_OPTIONAL_TABLES[element];
    const present = stores.some((s) => needed.every((table) => s.engineTables.includes(table)));
    if (present) continue;
    out.push({
      code: "missing-table-list",
      message:
        `the built-in ${element} is enabled (drivers.${element}: "vault") but no OKModel store.sql ` +
        `declares ${list} ("okengine/tables"). Spread ${list} into the schema of store "${engine}".`,
      store: engine,
      ...(file !== undefined ? { file } : {}),
    });
  }
  return out;
}

/**
 * A Manifest that records another catalog hash than the live schema is stale.
 * So is one that has the store with no `okmodel` field: it was recorded before
 * schema facts.
 *
 * @param live - Hash of each store's schema now
 * @param recorded - Hash the Manifest records, by store: a key whose value is
 *   `undefined` is a store without `okmodel`, a missing key a store the
 *   Manifest does not have
 * @param file - File that holds the Manifest, when it is one
 */
export function hashFindings(
  live: Readonly<Record<string, string>>,
  recorded: Readonly<Record<string, string | undefined>>,
  file?: string,
): SchemaFinding[] {
  const out: SchemaFinding[] = [];
  for (const [store, hash] of Object.entries(live)) {
    if (!Object.hasOwn(recorded, store)) continue;
    const was = recorded[store];
    if (was === hash) continue;
    if (was === undefined) {
      out.push({
        code: "catalog-hash-missing",
        message:
          `store "${store}": the Manifest has no \`okmodel\` field, so it was recorded before schema ` +
          "facts and cannot be compared. Run `oke build` to refresh the Manifest.",
        store,
        ...(file !== undefined ? { file } : {}),
      });
      continue;
    }
    out.push({
      code: "catalog-hash-mismatch",
      message:
        `store "${store}": the Manifest records schema ${was.slice(0, 12)}, the schema is now ` +
        `${hash.slice(0, 12)}. Run \`oke build\` to refresh the Manifest.`,
      store,
      ...(file !== undefined ? { file } : {}),
    });
  }
  return out;
}
