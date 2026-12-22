/**
 * Manifest extraction — oxc parse → bindings → flows → effects → Manifest.
 *
 * Never uses the TypeScript compiler API (unified-theory §11). `tsc` remains
 * for type-checking only; this module is the build-time close-the-loop path
 * from source to `manifest.oke.json`.
 */

import { parseSync } from "oxc-parser";
import type { Manifest } from "../manifest/types.ts";
import type { AstNode } from "./effects-infer.ts";
import { readSchemaFacts, SchemaFactsError } from "../schema-facts/read.ts";
import type { SchemaFacts } from "../schema-facts/types.ts";
import { buildFxIndex } from "./fx-index.ts";
import { readTsconfig } from "./module-resolver.ts";
import { applySchemaFacts } from "./okmodel-store.ts";
import { createValidatorResolver, factsLookup } from "./validators-schema.ts";
import type { ExtractManifestOptions, ProjectScope } from "./extract/types.ts";
import { readSources, warnUnresolvedImport } from "./extract/sources.ts";
import { collectDeclarations, finalizeRefs } from "./extract/collect.ts";
import { collectFlows, assertOnceSignalSingleFlow } from "./extract/flows.ts";
import {
  sortRecord,
  applyTenancyDefaults,
  applyHandlerGrants,
  assertTenantSafeSchema,
  resolveSearchEmbedDefaults,
  assertSearchConfig,
} from "./extract/project-config.ts";

export type { SourceFile, ExtractManifestOptions } from "./extract/types.ts";
export { lineAt } from "./extract/ast.ts";
export { deepMatch } from "./extract/project-config.ts";

/**
 * Extract a Manifest from TypeScript sources via oxc.
 *
 * @param options - Root directory and/or explicit files
 */
export async function extractManifest(options: ExtractManifestOptions = {}): Promise<Manifest> {
  const files = options.files
    ? [...options.files]
    : await readSources(options.rootDir ?? ".", options.glob ?? "**/*.{ts,tsx}");

  const scope: ProjectScope = {
    app: options.app ?? "app",
    fxIndex: buildFxIndex([]),
    bindings: new Map(),
    signals: {},
    stores: {},
    schemaTables: new Map(),
    modelRefs: [],
    validatorWarned: new Set(),
    constInitsByFile: new Map(),
    uniqueConstInits: new Map(),
    clocks: {},
    gates: {},
    gateIds: new Map(),
    gateAllIds: new Map(),
    gateAllDecls: new Set(),
    vault: {},
    channels: {},
    ai: {},
    journeys: {},
    drivers: {},
    flows: {},
    sources: new Map(files.map((file) => [file.path, file.source])),
    flowExports: new Map(),
    channelMediumBindings: new Map(),
  };

  const parsed = files.map((file) => {
    const result = parseSync(file.path, file.source, {
      sourceType: "module",
      lang: file.path.endsWith("x") ? "tsx" : "ts",
    });
    return { file, program: result.program as unknown as AstNode };
  });

  const tsconfig = options.rootDir ? await readTsconfig(options.rootDir) : undefined;
  for (const problem of tsconfig?.problems ?? []) {
    console.warn(
      `[oke extract] warn: OKE1905 tsconfig: ${problem}. Its \`baseUrl\` and \`paths\` are not applied, so imports through them are not followed.`,
    );
  }
  scope.fxIndex = buildFxIndex(
    parsed.map(({ file, program }) => ({ path: file.path, program })),
    { tsconfig, onUnresolved: warnUnresolvedImport },
  );

  // Pass 1 — declarations (elements, config, named bindings).
  for (const { file, program } of parsed) {
    collectDeclarations(file.path, program, scope);
  }

  // OKModel facts — tables and request-boundary schemas come from the CLI step's
  // file or from a schema value the caller holds, never from executing the schema
  // here. Read before the flows, so a flow's `in` / `out` built from
  // `validators(app)` can take its JSON Schema from them.
  const usesValidators = files.some((file) => file.source.includes("okmodel/validate"));
  const schemaFacts =
    options.schemaFacts ??
    (options.rootDir !== undefined && (scope.modelRefs.length > 0 || usesValidators)
      ? { file: await readUsableFacts(options.rootDir) }
      : undefined);
  if (schemaFacts !== undefined) {
    scope.schemaFacts = schemaFacts;
    scope.validators = createValidatorResolver({
      definition: (file, name) => scope.fxIndex.definition(file, name),
      importOf: (file, name) => scope.fxIndex.importOf(file, name),
      constInit: (file, name) => scope.constInitsByFile.get(file)?.get(name),
      factsOf: factsLookup(schemaFacts, scope.modelRefs, (file, name) =>
        scope.fxIndex.definition(file, name),
      ),
    });
  }

  // Pass 2 — flows / on() bindings.
  for (const { file, program } of parsed) {
    collectFlows(file, program, scope);
  }

  // Pass 3 — resolve deferred refs (agent tools, journey paths).
  finalizeRefs(scope);

  // OKModel stores — tables from the same facts.
  if (schemaFacts !== undefined) {
    applySchemaFacts(scope.stores, scope.modelRefs, schemaFacts, (file, identifier) =>
      scope.fxIndex.definition(file, identifier),
    );
  }

  // Pass 4 — once-signal uniqueness (every flow.trigger.signal + delivery
  // is known). HTTP / live uniqueness is construction-time in `oke()`.
  assertOnceSignalSingleFlow(scope);

  // Stable ordering for golden files.
  const flows = sortRecord(scope.flows);
  const signals = sortRecord(scope.signals);
  const stores = sortRecord(scope.stores);
  const clocks = sortRecord(scope.clocks);
  const gates = sortRecord(scope.gates);
  const vault = sortRecord(scope.vault);
  const channels = sortRecord(scope.channels);
  const journeys = sortRecord(scope.journeys);
  const drivers = sortRecord(scope.drivers);

  const manifest: Manifest = {
    oke: "1.0",
    app: scope.app,
  };

  if (Object.keys(flows).length > 0) manifest.flows = flows;
  if (Object.keys(signals).length > 0) manifest.signals = signals;
  if (Object.keys(stores).length > 0) manifest.stores = stores;
  if (Object.keys(clocks).length > 0) manifest.clocks = clocks;
  if (Object.keys(gates).length > 0) manifest.gates = gates;
  if (Object.keys(vault).length > 0) manifest.vault = vault;
  if (Object.keys(channels).length > 0) manifest.channels = channels;
  if (
    scope.ai.models ||
    scope.ai.prompts ||
    scope.ai.agents ||
    scope.ai.deciders ||
    scope.ai.decisions ||
    scope.ai.mcpServers
  ) {
    manifest.ai = {
      ...(scope.ai.models ? { models: sortRecord(scope.ai.models) } : {}),
      ...(scope.ai.prompts ? { prompts: sortRecord(scope.ai.prompts) } : {}),
      ...(scope.ai.agents ? { agents: sortRecord(scope.ai.agents) } : {}),
      ...(scope.ai.deciders ? { deciders: sortRecord(scope.ai.deciders) } : {}),
      ...(scope.ai.decisions ? { decisions: sortRecord(scope.ai.decisions) } : {}),
      ...(scope.ai.mcpServers ? { mcpServers: sortRecord(scope.ai.mcpServers) } : {}),
    };
  }
  if (Object.keys(journeys).length > 0) manifest.journeys = journeys;
  if (Object.keys(drivers).length > 0) manifest.drivers = drivers;
  if (scope.tenancy) manifest.tenancy = scope.tenancy;
  if (scope.store) {
    const storeManifest: NonNullable<Manifest["store"]> = {};
    if (scope.store.search?.embed) {
      storeManifest.search = {
        embed: {
          model: scope.store.search.embed.model,
          dims: scope.store.search.embed.dims,
        },
      };
    }
    if (storeManifest.search?.embed) {
      manifest.store = storeManifest;
    }
  }
  if (scope.i18n) manifest.i18n = scope.i18n;
  if (scope.topology) manifest.topology = scope.topology;
  if (scope.images) manifest.images = scope.images;

  applyTenancyDefaults(manifest);
  applyHandlerGrants(manifest);
  assertTenantSafeSchema(manifest);
  resolveSearchEmbedDefaults(manifest);
  assertSearchConfig(manifest);

  return manifest;
}

/**
 * The facts file, or nothing when it cannot be used: a damaged file, or one of
 * another version, warns and reads as missing, so the next facts step writes it.
 *
 * @param rootDir - App root
 */
async function readUsableFacts(rootDir: string): Promise<SchemaFacts | undefined> {
  try {
    return await readSchemaFacts(rootDir);
  } catch (error) {
    if (!(error instanceof SchemaFactsError)) throw error;
    console.warn(
      `[oke extract] warn: OKE1906 ${error.message.replace(/^oke: /, "")} Continuing without it: OKModel stores have no tables in this Manifest.`,
    );
    return undefined;
  }
}

/**
 * Extract from an in-memory map of path → source (convenience for tests).
 *
 * @param sources - Path → source text
 * @param app - Optional app name override
 */
export async function extractFromSources(
  sources: Readonly<Record<string, string>>,
  app?: string,
): Promise<Manifest> {
  const files = Object.entries(sources).map(([path, source]) => ({
    path,
    source,
  }));
  return extractManifest({ files, app });
}
