/**
 * Lazy slot: compare the loaded OKModel schemas with the Manifest.
 *
 * Boot loads this only when a Manifest was given and a `store.sql` declares an
 * OKModel schema, so `okmodel` and `describe()` stay off the startup graph.
 * Findings are warnings: a stale Manifest never stops a start.
 */
import type { ConfigEnv, OkeConfig } from "../../config/index.ts";
import type { StoreDecl } from "../../elements/store/declare.ts";
import { emitBootWarn } from "../../runtime/boot-warn.ts";
import { schemaFactsOfStores } from "../../schema-facts/describe.ts";
import {
  builtinVaultEnabled,
  engineStateFindings,
  hashFindings,
  tableListFindings,
  type SchemaFinding,
} from "../../schema-facts/findings.ts";
import type { Manifest } from "../../manifest/types.ts";

/** Inputs of {@link checkSchemaFacts}. */
export interface CheckSchemaFactsOptions {
  readonly stores: readonly StoreDecl[];
  readonly manifest: Manifest;
  readonly config: OkeConfig | undefined;
  readonly env: ConfigEnv;
  /** The vault element is booted (secrets declared). */
  readonly vault: boolean;
}

const warned = new Set<string>();

/** Test helper — forget which findings were already warned. */
export function resetSchemaFactsWarnForTests(): void {
  warned.clear();
}

/**
 * Findings for the loaded schemas against the Manifest.
 *
 * @param options - Declarations and Manifest
 */
export async function schemaFactsFindings(
  options: CheckSchemaFactsOptions,
): Promise<SchemaFinding[]> {
  const facts = await schemaFactsOfStores(options.stores);
  if (facts === undefined) return [];
  const live: Record<string, string> = {};
  const recorded: Record<string, string | undefined> = {};
  const stores = Object.entries(facts).map(([name, f]) => {
    live[name] = f.catalogHash;
    const store = options.manifest.stores?.[name];
    if (store !== undefined) recorded[name] = store.okmodel?.catalogHash;
    return { name, engineTables: f.tables.filter((t) => t.engine).map((t) => t.name) };
  });
  return [
    ...hashFindings(live, recorded),
    ...engineStateFindings(stores),
    ...tableListFindings(stores, {
      vault: options.vault && builtinVaultEnabled(options.config, options.env),
    }),
  ];
}

/**
 * Warn, once per message and process, about each finding.
 *
 * @param options - Declarations and Manifest
 */
export async function checkSchemaFacts(options: CheckSchemaFactsOptions): Promise<void> {
  for (const finding of await schemaFactsFindings(options)) {
    const line = `oke boot: ${finding.message}`;
    if (warned.has(line)) continue;
    warned.add(line);
    emitBootWarn(line);
  }
}
