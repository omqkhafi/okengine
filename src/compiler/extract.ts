/**
 * Manifest extraction — oxc parse → bindings → flows → effects → Manifest.
 *
 * Never uses the TypeScript compiler API (unified-theory §11). `tsc` remains
 * for type-checking only; this module is the build-time close-the-loop path
 * from source to `manifest.oke.json`.
 */

import { readdir } from "node:fs/promises";
import { parseSync } from "oxc-parser";
import { join } from "node:path";

import {
  AI_NATIVE_DRIVER_IDS,
  formatAiProviderTier2Warn,
  getAiProviderEntry,
} from "../elements/ai/providers.ts";
import { resolveDecider, type DeciderCapabilities } from "../elements/ai/deciders/presets.ts";
import { buildCronExpression, type CronField } from "../elements/clock/cron-fields.ts";
import {
  hasMutatingEffects,
  idempotencyTtlMs,
  resolveIdempotencyMode,
  ttlOf,
  type FlowIdempotencyOption,
} from "../kernel/idempotency.ts";
import { SearchConfigError } from "../elements/store/search-errors.ts";

import type {
  Ai,
  AiAgent,
  AiDecider,
  AiDecision,
  AiMcpServer,
  AiModel,
  AiPrompt,
  Channel,
  ChannelMedium,
  Clock,
  DeclaredColumn,
  Effects,
  Flow,
  Gate,
  Journey,
  JsonSchema,
  Manifest,
  RateStrategy,
  ResourceRef,
  SecretContract,
  Signal,
  SignalDelivery,
  Slo,
  Store,
  TablePolicy,
  Trigger,
} from "../manifest/types.ts";
import { sqlTableRef } from "../manifest/sql-resource.ts";
import {
  effectsMissingFromDeclaration,
  identifierName,
  inferEffects,
  resolveCallTarget,
  stringArg,
  walk,
  type AstNode,
  type CallExpression,
  type Identifier,
  type InferBinding,
  type Literal,
} from "./effects-infer.ts";
import type { ModelScanWarning } from "./effects-infer-model.ts";
import { readSchemaFacts } from "../schema-facts/read.ts";
import type { SchemaFactsInput } from "../schema-facts/types.ts";
import { buildFxIndex, readTsconfigPaths, type FxIndex } from "./fx-index.ts";
import { applySchemaFacts, isModelStore, type ModelSchemaRef } from "./okmodel-store.ts";
import { checkRoutePath, type RouteShapeKind } from "./route-shape.ts";
import { createValidatorResolver, factsLookup } from "./validators-schema.ts";
import {
  isFlowsTreeFile,
  isSkippedExtractSource,
  nameFromFlowFile,
  pathFromFlowFile,
  toPosixPath,
} from "./flow-path.ts";
import {
  defaultListInSchema,
  jsonSchemaFromAst,
  type SchemaExpandContext,
} from "./schema-from-ast.ts";

/** One source file for extraction. */
export interface SourceFile {
  /** Path relative to the app root (used in `source` and for imports). */
  readonly path: string;
  /** File contents. */
  readonly source: string;
}

/** Options for {@link extractManifest}. */
export interface ExtractManifestOptions {
  /** Application root (for reading files when `files` is omitted). */
  readonly rootDir?: string;
  /** Explicit sources (tests / synthetic apps). */
  readonly files?: readonly SourceFile[];
  /** Glob under `rootDir` (default: all TypeScript files recursively). */
  readonly glob?: string;
  /** Override app name when `oke({ name })` is absent. */
  readonly app?: string;
  /**
   * OKModel schema facts (see `schema-facts/`). Given: used as is, nothing is
   * read. Omitted: with a `rootDir`, `.oke/schema-facts.json` is read when the
   * sources declare a store whose `schema` is an identifier. Apps without an
   * OKModel store never read it.
   */
  readonly schemaFacts?: SchemaFactsInput;
}

/** Internal project scope accumulated across files. */
type DeclaredSchemaTable = {
  readonly name: string;
  readonly columns: Record<string, DeclaredColumn>;
  readonly rls?: boolean;
  readonly policies?: Record<string, TablePolicy>;
  readonly tenantScoped?: boolean;
  /** `false` when `store.schema.live(false)` opted out (project flag on). */
  readonly live?: boolean;
};

interface ProjectScope {
  app: string;
  bindings: Map<string, InferBinding>;
  signals: Record<string, Signal>;
  stores: Record<string, Store>;
  /** Binding or table name → declared columns from `store.schema.table`. */
  schemaTables: Map<string, DeclaredSchemaTable>;
  /** `store.sql(name, { schema: <identifier> })` declarations — candidates for OKModel facts. */
  modelRefs: ModelSchemaRef[];
  /** OKModel facts, once read; flows are collected after it so `validators(app)` contracts resolve. */
  schemaFacts?: SchemaFactsInput;
  /** Reads `validators(app)` chains from `schemaFacts`. */
  validators?: ReturnType<typeof createValidatorResolver>;
  /** Warnings already printed, by file and offset. */
  validatorWarned: Set<string>;
  /** `const Name = <init>` per file — used to expand flow `in` / `out`. */
  constInitsByFile: Map<string, Map<string, AstNode>>;
  /** Unique project-wide const names (ambiguous names omitted). */
  uniqueConstInits: Map<string, { node: AstNode; file: string }>;
  clocks: Record<string, Clock>;
  gates: Record<string, Gate>;
  /** Local binding name → gate manifest id (policy name or rate expression). */
  gateIds: Map<string, string>;
  /** Local binding name → member binding names (`gate.all` or a const array). */
  gateAllIds: Map<string, string[]>;
  /** Bindings declared with `gate.all(...)` (catalogued; arrays are not). */
  gateAllDecls: Set<string>;
  vault: Record<string, SecretContract>;
  channels: Record<string, Channel>;
  ai: Ai;
  journeys: Record<string, Journey>;
  drivers: Record<string, string[]>;
  tenancy?: Manifest["tenancy"];
  i18n?: Manifest["i18n"];
  topology?: Manifest["topology"];
  images?: Record<string, string>;
  /** Store-wide live defaulting — `oke({ store: { live: true } })`. */
  store?: Manifest["store"];
  flows: Record<string, Flow>;
  /** Project functions that can receive `fx`, built once per extract. */
  fxIndex: FxIndex;
  /** Export name → flow id (for agent tools). */
  flowExports: Map<string, string>;
  /** Local binding name → store.resource declaration (for on(http.resource)). */
  resources: Map<
    string,
    {
      storeName: string;
      storeRef: string;
      breaking?: boolean;
      /** Physical table name (second argument or schema-table binding ref). */
      tableName?: string;
      /**
       * Raw `live` option on `store.resource(…, { live })` — `undefined`
       * when omitted. Resolved against the project-wide `store.live` flag
       * and the table's `live: false` opt-out in pass 2.
       */
      liveOpt?: boolean;
      /** `true` when the resource carries a live query surface. */
      live?: boolean;
    }
  >;
  /** Local binding name → medium, for `const x = channel.email(…)` binders. */
  channelMediumBindings: Map<string, ChannelMedium>;
}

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
    flowExports: new Map(),
    resources: new Map(),
    channelMediumBindings: new Map(),
  };

  const parsed = files.map((file) => {
    const result = parseSync(file.path, file.source, {
      sourceType: "module",
      lang: file.path.endsWith("x") ? "tsx" : "ts",
    });
    return { file, program: result.program as unknown as AstNode };
  });

  const tsPaths = options.rootDir ? await readTsconfigPaths(options.rootDir) : [];
  scope.fxIndex = buildFxIndex(
    parsed.map(({ file, program }) => ({ path: file.path, program })),
    tsPaths,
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
      ? { file: await readSchemaFacts(options.rootDir) }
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
    if (scope.store.live === true) storeManifest.live = true;
    if (scope.store.search?.embed) {
      storeManifest.search = {
        embed: {
          model: scope.store.search.embed.model,
          dims: scope.store.search.embed.dims,
        },
      };
    }
    if (storeManifest.live === true || storeManifest.search?.embed) {
      manifest.store = storeManifest;
    }
  }
  if (scope.i18n) manifest.i18n = scope.i18n;
  if (scope.topology) manifest.topology = scope.topology;
  if (scope.images) manifest.images = scope.images;

  applyTenancyDefaults(manifest);
  assertTenantSafeSchema(manifest);
  applyLiveDefaults(manifest, scope);
  resolveSearchEmbedDefaults(manifest);
  assertSearchConfig(manifest);

  return manifest;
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

async function readSources(rootDir: string, pattern: string): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  if (pattern === "**/*.{ts,tsx}") {
    await walkSources(rootDir, rootDir, files);
  } else {
    // Bun.Glob (global) — bare `import … from "bun"` is rejected by JSR.
    const glob = new Bun.Glob(pattern);
    for await (const path of glob.scan({ cwd: rootDir, onlyFiles: true })) {
      if (isSkippedExtractSource(path)) continue;
      const abs = join(rootDir, path);
      files.push({ path: toPosixPath(path), source: await Bun.file(abs).text() });
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

/**
 * Walk an app tree without entering `node_modules` or directory symlinks.
 *
 * A template's `node_modules/okengine` link points back at this repo, which
 * contains the template again. Globbing through that link never terminates.
 */
async function walkSources(rootDir: string, dir: string, files: SourceFile[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.isSymbolicLink()) continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkSources(rootDir, abs, files);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
    const rel = toPosixPath(abs.slice(rootDir.length + 1));
    if (isSkippedExtractSource(rel)) continue;
    files.push({ path: rel, source: await Bun.file(abs).text() });
  }
}

function collectDeclarations(filePath: string, program: AstNode, scope: ProjectScope): void {
  walk(program, (node) => {
    if (node.type === "CallExpression") {
      visitDeclarationCall(node as CallExpression, program, scope, filePath);
    }
    if (node.type === "VariableDeclarator") {
      visitDeclarator(node as AstNode, filePath, scope);
    }
  });

  // oke({ name, gate: { auth: { tenant } } })
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const call = node as CallExpression;
    if (identifierName(call.callee) !== "oke") return;
    const opts = objectArg(call.arguments[0]);
    const name = stringProp(opts, "name");
    if (name) scope.app = name;
    applyOkeTenantConfig(opts, scope);
    applyOkeStoreLiveConfig(opts, scope);
    applyOkeStoreSearchConfig(opts, scope);
  });
}

function visitDeclarator(decl: AstNode, filePath: string, scope: ProjectScope): void {
  const id = (decl as AstNode & { id?: AstNode }).id;
  const init = (decl as AstNode & { init?: AstNode }).init;
  if (!id || !init) return;
  const name = identifierName(id);
  if (!name) return;
  recordConstInit(scope, filePath, name, unwrapTsExpr(init));

  // export const x = on(...) / flow(...) — flow export alias
  if (init.type === "CallExpression") {
    const call = init as CallExpression;
    const callee = identifierName(call.callee);
    if (callee === "on" || callee === "flow") {
      // Resolved in pass 2 once the flow name is known; stash export hint.
      scope.flowExports.set(name, name);
    }
  }

  // Re-exports / aliases: const canBook = bookingCreateGate
  if (init.type === "Identifier") {
    const target = (init as Identifier).name;
    const binding = scope.bindings.get(target);
    if (binding) scope.bindings.set(name, binding);
    const gateId = scope.gateIds.get(target);
    if (gateId) scope.gateIds.set(name, gateId);
    const allIds = scope.gateAllIds.get(target);
    if (allIds) scope.gateAllIds.set(name, allIds);
    if (scope.gateAllDecls.has(target)) scope.gateAllDecls.add(name);
  }

  const arrayInit = unwrapTsExpr(init);
  if (arrayInit.type === "ArrayExpression") {
    const members = arrayMemberNames(arrayInit);
    if (members.length > 0) scope.gateAllIds.set(name, members);
  }
}

function finalizeRefs(scope: ProjectScope): void {
  for (const binding of scope.gateAllDecls) {
    const members = scope.gateAllIds.get(binding);
    if (!members) continue;
    scope.gates[binding] = {
      kind: "all",
      members: expandGateNames(members, scope, new Set()),
    };
  }
  if (scope.ai.agents) {
    for (const agent of Object.values(scope.ai.agents)) {
      if (!agent.tools) continue;
      agent.tools = agent.tools.map(
        (id) => scope.flowExports.get(id) ?? scope.bindings.get(id)?.ref ?? id,
      );
    }
  }
  if (scope.ai.mcpServers) {
    for (const server of Object.values(scope.ai.mcpServers)) {
      if (!server.auth) continue;
      const binding = scope.bindings.get(server.auth);
      if (binding?.kind === "secret") server.auth = binding.ref;
    }
  }
  for (const journey of Object.values(scope.journeys)) {
    if (!journey.flows) continue;
    journey.flows = journey.flows.map(
      (id) => scope.flowExports.get(id) ?? scope.bindings.get(id)?.ref ?? id,
    );
  }

  // Merge declared columns into store.tables (handles declare-after-sql order).
  for (const store of Object.values(scope.stores)) {
    if (!store.tables) continue;
    for (const [name, table] of Object.entries(store.tables)) {
      const declared = [...scope.schemaTables.values()].find((t) => t.name === name);
      if (!declared) continue;
      const existing = table.columns ?? {};
      if (Object.keys(existing).length === 0) {
        store.tables[name] = { ...table, ...tableFromDeclared(declared) };
      }
    }
  }

  // Orphan abstract tables (declared but not wired via store.sql schema):
  // attach under the first sql store, or create a synthetic "app" sql store.
  const attachedNames = new Set<string>();
  for (const store of Object.values(scope.stores)) {
    if (!store.tables) continue;
    for (const name of Object.keys(store.tables)) attachedNames.add(name);
  }
  const orphanByName = new Map<string, DeclaredSchemaTable>();
  for (const t of scope.schemaTables.values()) {
    if (!attachedNames.has(t.name)) orphanByName.set(t.name, t);
  }
  if (orphanByName.size > 0) {
    let target = Object.entries(scope.stores).find(([, s]) => s.facet === "sql")?.[1];
    if (!target) {
      scope.stores.app = scope.stores.app ?? { facet: "sql" };
      target = scope.stores.app!;
    }
    target.tables = target.tables ?? {};
    for (const t of orphanByName.values()) {
      if (target.tables[t.name]) continue;
      target.tables[t.name] = tableFromDeclared(t);
    }
  }
}

function collectSchemaTable(call: CallExpression, program: AstNode, scope: ProjectScope): void {
  const tableName = stringArg(call.arguments[0]);
  if (!tableName) return;
  const colsNode = objectArg(call.arguments[1]);
  const columns = colsNode ? parseDeclaredColumns(colsNode) : {};
  const extras = parseSchemaTableExtras(call.arguments[2]);
  const entry = { name: tableName, columns, ...extras };
  scope.schemaTables.set(tableName, entry);
  const bindingName = enclosingConstName(call, program);
  if (bindingName) {
    scope.schemaTables.set(bindingName, entry);
    // Declared table name, not the JS binding — resolved by
    // tableFromStoreChain so `const notesTable = store.schema.table("notes",
    // …)` still infers "sql:notes", matching what the kernel reads off the
    // live table object (see ../manifest/sql-resource.ts).
    scope.bindings.set(bindingName, { kind: "table", ref: tableName });
  }
}

/**
 * True when a `store.sql` options object gives `schema` as anything but an
 * inline table record: an identifier or a call, which may be an OKModel `schema()`.
 *
 * @param optsNode - Second argument of `store.sql`
 */
function isModelSchemaOption(optsNode: AstNode | undefined): boolean {
  const schemaNode = objectProp(objectArg(optsNode), "schema");
  return schemaNode !== undefined && schemaNode.type !== "ObjectExpression";
}

/**
 * ` (path:line)` of a call inference warned about. The line is known when the
 * call is in the flow's own file; a helper in another file is named by path.
 *
 * @param file - File the flow is declared in
 * @param warning - What inference saw, and where
 */
function locationOf(file: SourceFile, warning: ModelScanWarning): string {
  if (warning.file === "") return "";
  if (warning.file !== file.path || warning.start === undefined) return ` (${warning.file})`;
  const line = file.source.slice(0, warning.start).split("\n").length;
  return ` (${file.path}:${String(line)})`;
}

function attachSchemaOption(
  optsNode: AstNode | undefined,
  store: Store,
  scope: ProjectScope,
  storeName: string,
  filePath: string,
): void {
  const opts = objectArg(optsNode);
  if (!opts) return;
  const schemaNode = objectProp(opts, "schema");
  if (!schemaNode) return;

  // schema: { notes } or schema: { notes: store.schema.table(...) }
  if (schemaNode.type === "ObjectExpression") {
    store.tables = store.tables ?? {};
    for (const prop of objectProperties(schemaNode)) {
      const key = propKey(prop);
      const value = (prop as AstNode & { value?: AstNode }).value;
      if (!key || !value) continue;

      if (value.type === "Identifier") {
        const id = (value as Identifier).name;
        const declared = scope.schemaTables.get(id) ?? scope.schemaTables.get(key);
        if (declared) {
          store.tables[declared.name] = tableFromDeclared(declared);
        } else {
          store.tables[key] = store.tables[key] ?? {};
        }
        continue;
      }

      if (value.type === "CallExpression") {
        const inline = parseInlineSchemaTable(value as CallExpression);
        if (inline) {
          store.tables[inline.name] = tableFromDeclared(inline);
          scope.schemaTables.set(inline.name, inline);
        }
      }
    }
    return;
  }

  // schema: appSchema (identifier). Its shape is unknown here: an OKModel
  // schema takes its tables from schema facts (see applySchemaFacts); a
  // namespace import of Drizzle tables keeps none, as before.
  if (schemaNode.type === "Identifier") {
    scope.modelRefs.push({
      store: storeName,
      identifier: (schemaNode as Identifier).name,
      file: filePath,
    });
  }
}

function parseInlineSchemaTable(call: CallExpression): DeclaredSchemaTable | undefined {
  const callee = call.callee;
  if (callee.type !== "MemberExpression") return undefined;
  const member = callee as AstNode & { object: AstNode; property: AstNode };
  if (identifierName(member.property) !== "table") return undefined;
  if (member.object.type !== "MemberExpression") return undefined;
  const inner = member.object as AstNode & { object: AstNode; property: AstNode };
  if (identifierName(inner.object) !== "store" || identifierName(inner.property) !== "schema") {
    return undefined;
  }
  const tableName = stringArg(call.arguments[0]);
  if (!tableName) return undefined;
  const colsNode = objectArg(call.arguments[1]);
  return {
    name: tableName,
    columns: colsNode ? parseDeclaredColumns(colsNode) : {},
    ...parseSchemaTableExtras(call.arguments[2]),
  };
}

function tableFromDeclared(t: DeclaredSchemaTable): {
  columns: Record<string, DeclaredColumn>;
  rls?: boolean;
  policies?: Record<string, TablePolicy>;
  tenantScoped?: boolean;
  live?: boolean;
  search?: { engines: Array<"bm25" | "lsh"> };
} {
  const engines = searchEnginesFromColumns(t.columns);
  return {
    columns: t.columns,
    ...(t.rls ? { rls: true } : {}),
    ...(t.policies ? { policies: t.policies } : {}),
    ...(t.tenantScoped === false ? { tenantScoped: false } : {}),
    ...(t.live === false ? { live: false } : {}),
    ...(engines ? { search: { engines } } : {}),
  };
}

function searchEnginesFromColumns(
  columns: Record<string, DeclaredColumn>,
): Array<"bm25" | "lsh"> | undefined {
  let bm25 = false;
  let lsh = false;
  for (const col of Object.values(columns)) {
    if (col.searchable) bm25 = true;
    if (col.embed) lsh = true;
  }
  if (!bm25 && !lsh) return undefined;
  const engines: Array<"bm25" | "lsh"> = [];
  if (bm25) engines.push("bm25");
  if (lsh) engines.push("lsh");
  return engines;
}

function parseSchemaTableExtras(
  node: AstNode | undefined,
): Pick<DeclaredSchemaTable, "rls" | "policies" | "tenantScoped" | "live"> {
  if (!node || node.type !== "ArrayExpression") return {};
  const els = (node as AstNode & { elements?: AstNode[] }).elements ?? [];
  const policies: Record<string, TablePolicy> = {};
  let rls = false;
  let tenantScoped: boolean | undefined;
  let live: boolean | undefined;
  for (const el of els) {
    if (!el || el.type !== "CallExpression") continue;
    const extra = parseSchemaTableExtra(el as CallExpression);
    if (!extra) continue;
    if (extra.kind === "rls") {
      rls = true;
      continue;
    }
    if (extra.kind === "unscoped") {
      tenantScoped = false;
      continue;
    }
    if (extra.kind === "live") {
      live = false;
      continue;
    }
    policies[extra.name] = extra.policy;
    rls = true;
  }
  return {
    ...(rls ? { rls: true } : {}),
    ...(Object.keys(policies).length > 0 ? { policies } : {}),
    ...(tenantScoped === false ? { tenantScoped: false } : {}),
    ...(live === false ? { live: false } : {}),
  };
}

function parseSchemaTableExtra(
  call: CallExpression,
):
  | { kind: "rls" }
  | { kind: "unscoped" }
  | { kind: "live" }
  | { kind: "policy"; name: string; policy: TablePolicy }
  | undefined {
  const callee = call.callee;
  if (callee.type !== "MemberExpression") return undefined;
  const member = callee as AstNode & { object: AstNode; property: AstNode };
  const method = identifierName(member.property);
  if (method === "rls" && isStoreSchemaCallee(member.object)) {
    return { kind: "rls" };
  }
  if (method === "unscoped" && isStoreSchemaCallee(member.object)) {
    return { kind: "unscoped" };
  }
  if (method === "live" && isStoreSchemaCallee(member.object)) {
    return { kind: "live" };
  }
  if (method === "policy" && isStoreSchemaCallee(member.object)) {
    const name = stringArg(call.arguments[0]);
    if (!name) return undefined;
    return { kind: "policy", name, policy: parseTablePolicyOptions(objectArg(call.arguments[1])) };
  }
  if (
    (method === "gate" || method === "owner" || method === "scope" || method === "tenant") &&
    isStoreSchemaPolicyCallee(member.object)
  ) {
    const key = stringArg(call.arguments[0]);
    if (!key) return undefined;
    const opts = objectArg(call.arguments[1]);
    const command = (stringProp(opts, "for") ??
      (method === "owner"
        ? "all"
        : method === "tenant"
          ? "all"
          : method === "scope"
            ? "insert"
            : "select")) as TablePolicy["for"];
    const slug = key.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "");
    const name = `${method}_${slug}_${command}`;
    const lit = `'${key.replaceAll("'", "''")}'`;
    const expr =
      method === "gate"
        ? `oke.gate() = ${lit}`
        : method === "owner"
          ? `${key} = oke.user()`
          : method === "tenant"
            ? `${key} = oke.tenant()`
            : `oke.has_scope(${lit})`;
    const policy: TablePolicy = {
      for: command,
      ...(command === "insert"
        ? { withCheck: expr }
        : command === "update" || command === "all"
          ? { using: expr, withCheck: expr }
          : { using: expr }),
    };
    return { kind: "policy", name, policy };
  }
  return undefined;
}

function isStoreSchemaCallee(node: AstNode): boolean {
  if (node.type !== "MemberExpression") return false;
  const member = node as AstNode & { object: AstNode; property: AstNode };
  return identifierName(member.object) === "store" && identifierName(member.property) === "schema";
}

function isStoreSchemaPolicyCallee(node: AstNode): boolean {
  if (node.type !== "MemberExpression") return false;
  const member = node as AstNode & { object: AstNode; property: AstNode };
  return identifierName(member.property) === "policy" && isStoreSchemaCallee(member.object);
}

function parseTablePolicyOptions(opts: AstNode | undefined): TablePolicy {
  const as = stringProp(opts, "as") as TablePolicy["as"];
  const forCmd = stringProp(opts, "for") as TablePolicy["for"];
  const using = stringProp(opts, "using");
  const withCheck = stringProp(opts, "withCheck");
  const toNode = objectProp(opts, "to");
  const to = stringArg(toNode) ?? stringArrayProp(opts, "to");
  return {
    ...(as ? { as } : {}),
    ...(to ? { to } : {}),
    ...(forCmd ? { for: forCmd } : {}),
    ...(using ? { using } : {}),
    ...(withCheck ? { withCheck } : {}),
  };
}

function parseDeclaredColumns(obj: AstNode): Record<string, DeclaredColumn> {
  const out: Record<string, DeclaredColumn> = {};
  for (const prop of objectProperties(obj)) {
    const key = propKey(prop);
    const value = (prop as AstNode & { value?: AstNode }).value;
    if (!key || !value) continue;
    const col = parseFieldChain(value, key);
    if (col) out[key] = col;
  }
  return out;
}

/**
 * Abstract `field.*` SQL type heads recognized by the compiler.
 */
const FIELD_SQL_TYPES: ReadonlySet<string> = new Set([
  "text",
  "varchar",
  "char",
  "boolean",
  "smallint",
  "integer",
  "bigint",
  "serial",
  "smallserial",
  "bigserial",
  "numeric",
  "decimal",
  "real",
  "doublePrecision",
  "json",
  "jsonb",
  "uuid",
  "time",
  "timestamp",
  "date",
  "interval",
  "point",
  "line",
  "bytea",
  "inet",
  "cidr",
  "macaddr",
  "macaddr8",
  // Prepared text-id factories (`field.id()` / `field.okid()` ≡ text + defaultFn).
  "id",
  "okid",
]);

/** Prepared text-id heads that imply a dynamic default (same as `.okid()` / `.defaultFn(id)`). */
const FIELD_ID_HEADS: ReadonlySet<string> = new Set(["id", "okid"]);

/** Manifest primitive for a field head (`decimal` collapses into `numeric`). */
function manifestFieldType(head: string): DeclaredColumn["type"] {
  if (head === "decimal") return "numeric";
  if (FIELD_ID_HEADS.has(head)) return "text";
  return head as DeclaredColumn["type"];
}

/**
 * Walk `field.text().notNull().pii()` (and similar) into a DeclaredColumn.
 *
 * Recognizes every {@link FIELD_SQL_TYPES} head plus the option bag passed to
 * the factory call (`field.varchar({ length: 256 })`,
 * `field.timestamp({ mode: "date", precision: 6 })`, …).
 *
 * @param node - AST node for the column value
 * @param key - JS key (for default sqlName)
 */
function parseFieldChain(node: AstNode, key: string): DeclaredColumn | undefined {
  const chain: string[] = [];
  let sqlType: DeclaredColumn["type"];
  let sqlName: string | undefined;
  let description: string | undefined;
  let defaultValue: string | number | boolean | null | undefined;
  let hasDefault = false;
  let optionsNode: AstNode | undefined;
  let cur: AstNode | undefined = node;

  while (cur && cur.type === "CallExpression") {
    const call = cur as CallExpression;
    const callee = call.callee;
    if (callee.type === "MemberExpression") {
      const member = callee as AstNode & { object: AstNode; property: AstNode };
      const method = identifierName(member.property);
      if (method) {
        chain.push(method);
        if (method === "as") {
          sqlName = stringArg(call.arguments[0]) ?? sqlName;
        }
        if (method === "describe") {
          description = stringArg(call.arguments[0]) ?? description;
        }
        if (method === "defaultFn" || method === "okid" || method === "now" || method === "id") {
          hasDefault = true;
          defaultValue = defaultValue ?? null;
        }
        if (method === "default") {
          const lit = call.arguments[0];
          if (lit && lit.type === "Literal") {
            const v = (lit as Literal).value;
            if (
              v === null ||
              typeof v === "string" ||
              typeof v === "number" ||
              typeof v === "boolean"
            ) {
              defaultValue = v as string | number | boolean | null;
              hasDefault = true;
            }
          }
        }
      }
      cur = member.object;
      continue;
    }
    if (callee.type === "Identifier" && (callee as Identifier).name === "field") {
      // shouldn't happen — field.text() is MemberExpression
      break;
    }
    break;
  }

  // Remaining should be field.<type> — bare MemberExpression or factory call
  // with an options object (field.varchar({ length: 256 })).
  if (cur && cur.type === "MemberExpression") {
    const member = cur as AstNode & { object: AstNode; property: AstNode };
    if (identifierName(member.object) === "field") {
      const t = identifierName(member.property);
      if (t && FIELD_SQL_TYPES.has(t)) {
        sqlType = manifestFieldType(t);
        if (FIELD_ID_HEADS.has(t)) {
          hasDefault = true;
          defaultValue = defaultValue ?? null;
        }
      }
    }
  }

  // Also: field.text() / field.id() ends as CallExpression with callee MemberExpression
  if (!sqlType && node.type === "CallExpression") {
    let probe: AstNode | undefined = node;
    while (probe && probe.type === "CallExpression") {
      const call = probe as CallExpression;
      const callee = call.callee;
      if (callee.type === "MemberExpression") {
        const member = callee as AstNode & { object: AstNode; property: AstNode };
        const head = identifierName(member.property);
        if (identifierName(member.object) === "field" && head && FIELD_SQL_TYPES.has(head)) {
          sqlType = manifestFieldType(head);
          if (FIELD_ID_HEADS.has(head)) {
            hasDefault = true;
            defaultValue = defaultValue ?? null;
          }
          const arg0 = call.arguments[0];
          if (arg0?.type === "ObjectExpression") optionsNode = arg0;
          break;
        }
        probe = member.object;
        continue;
      }
      break;
    }
  }

  if (!sqlType) return undefined;

  const methods = new Set(chain);
  const col: DeclaredColumn = {
    type: sqlType,
    sqlName: sqlName ?? camelToSnakeKey(key),
    nullable: !(methods.has("notNull") || methods.has("primaryKey")),
    ...(methods.has("primaryKey") ? { primaryKey: true } : {}),
    ...(methods.has("unique") ? { unique: true } : {}),
    ...(hasDefault ? { default: defaultValue ?? null } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(methods.has("pii") ? { pii: true } : {}),
    ...(methods.has("sensitive") ? { sensitive: true } : {}),
    ...parseFieldOptions(optionsNode),
  };
  if (methods.has("searchable")) {
    let weight = 1;
    let probe: AstNode | undefined = node;
    while (probe && probe.type === "CallExpression") {
      const call = probe as CallExpression;
      const callee = call.callee;
      if (callee.type === "MemberExpression") {
        const member = callee as AstNode & { object: AstNode; property: AstNode };
        if (identifierName(member.property) === "searchable") {
          const arg0 = call.arguments[0];
          if (arg0?.type === "ObjectExpression") {
            const w = numberProp(arg0, "weight");
            if (w !== undefined) weight = w;
          }
          break;
        }
        probe = member.object;
        continue;
      }
      break;
    }
    col.searchable = { weight };
  }
  if (methods.has("embed")) {
    if (!methods.has("searchable")) {
      throw new Error(
        `extract: .embed() on column "${key}" requires a prior .searchable() — weight is free SQL math; embed is an async AI pipeline`,
      );
    }
    let dims: number | undefined;
    let model: string | undefined;
    let probe: AstNode | undefined = node;
    while (probe && probe.type === "CallExpression") {
      const call = probe as CallExpression;
      const callee = call.callee;
      if (callee.type === "MemberExpression") {
        const member = callee as AstNode & { object: AstNode; property: AstNode };
        if (identifierName(member.property) === "embed") {
          const arg0 = call.arguments[0];
          if (arg0?.type === "ObjectExpression") {
            const d = numberProp(arg0, "dims");
            if (d !== undefined) dims = d;
            const modelNode = objectProp(arg0, "model");
            if (modelNode) {
              const lit = stringArg(modelNode);
              if (lit) model = lit;
              else {
                const bindingName = identifierName(modelNode);
                if (bindingName) model = bindingName;
                else if (modelNode.type === "MemberExpression") {
                  const m = modelNode as AstNode & { property: AstNode };
                  const prop = identifierName(m.property);
                  if (prop === "name") {
                    const obj = (modelNode as AstNode & { object: AstNode }).object;
                    model = identifierName(obj) ?? model;
                  }
                }
              }
            }
          }
          break;
        }
        probe = member.object;
        continue;
      }
      break;
    }
    if (dims !== undefined && !(Number.isInteger(dims) && dims > 0)) {
      throw new Error(
        `extract: .embed() on column "${key}" has invalid dims (need positive integer)`,
      );
    }
    // Stamp partial embed; resolveSearchEmbedDefaults fills model/dims from
    // oke({ store: { search: { embed } } }) before assertSearchConfig.
    // Cast: Manifest DeclaredColumn requires concrete dims after resolution.
    (col as { embed?: { model?: string; dims?: number } }).embed = {
      ...(dims !== undefined ? { dims } : {}),
      ...(model !== undefined ? { model } : {}),
    };
  }
  if (methods.has("retain")) {
    // retain("7y") — find the call in the original chain by re-walk
    let probe: AstNode | undefined = node;
    while (probe && probe.type === "CallExpression") {
      const call = probe as CallExpression;
      const callee = call.callee;
      if (callee.type === "MemberExpression") {
        const member = callee as AstNode & { object: AstNode; property: AstNode };
        if (identifierName(member.property) === "retain") {
          const dur = stringArg(call.arguments[0]);
          if (dur) col.retain = dur;
          break;
        }
        probe = member.object;
        continue;
      }
      break;
    }
  }
  if (methods.has("references")) {
    // .references(() => links.code) — record table.column when statically readable
    let probe: AstNode | undefined = node;
    while (probe && probe.type === "CallExpression") {
      const call = probe as CallExpression;
      const callee = call.callee;
      if (callee.type === "MemberExpression") {
        const member = callee as AstNode & { object: AstNode; property: AstNode };
        if (identifierName(member.property) === "references") {
          const ref = parseReferencesArg(call.arguments[0]);
          if (ref) col.references = ref;
          break;
        }
        probe = member.object;
        continue;
      }
      break;
    }
  }
  return col;
}

/**
 * Parse `.references(() => table.column)` into a Manifest reference.
 *
 * @param arg - First argument to `.references(...)`
 */
function parseReferencesArg(
  arg: AstNode | undefined,
): { table?: string; column?: string } | undefined {
  if (!arg) return undefined;
  // ArrowFunctionExpression: () => links.code
  if (arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression") {
    const fn = arg as AstNode & { body: AstNode };
    const body = fn.body;
    if (body.type === "MemberExpression") {
      const member = body as AstNode & { object: AstNode; property: AstNode };
      const table = identifierName(member.object);
      const column = identifierName(member.property);
      if (table || column) return { ...(table ? { table } : {}), ...(column ? { column } : {}) };
    }
  }
  return {};
}

/**
 * Extract per-type options (`length`, `precision`, `scale`, `withTimezone`,
 * `mode`, `fields`, `enumValues`) from a factory call's options object.
 *
 * @param node - Options object AST node (may be undefined)
 */
function parseFieldOptions(node: AstNode | undefined): Partial<DeclaredColumn> | undefined {
  if (!node || node.type !== "ObjectExpression") return undefined;
  const length = numberProp(node, "length");
  const precision = numberProp(node, "precision");
  const scale = numberProp(node, "scale");
  const withTimezone = boolProp(node, "withTimezone");
  const mode = stringProp(node, "mode");
  const fields = stringProp(node, "fields");
  const enumNode = objectProp(node, "enum");
  const enumValues =
    enumNode?.type === "ArrayExpression"
      ? ((enumNode as AstNode & { elements?: AstNode[] }).elements ?? [])
          .map((el) => stringArg(el))
          .filter((v): v is string => v !== undefined)
      : undefined;
  if (
    length === undefined &&
    precision === undefined &&
    scale === undefined &&
    withTimezone === undefined &&
    mode === undefined &&
    fields === undefined &&
    (enumValues === undefined || enumValues.length === 0)
  ) {
    return undefined;
  }
  return {
    ...(length !== undefined ? { length } : {}),
    ...(precision !== undefined ? { precision } : {}),
    ...(scale !== undefined ? { scale } : {}),
    ...(withTimezone !== undefined ? { withTimezone } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(fields !== undefined ? { fields } : {}),
    ...(enumValues !== undefined && enumValues.length > 0 ? { enumValues } : {}),
  };
}

function camelToSnakeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

const CHANNEL_MEDIUM_METHODS = new Set(["email", "sms", "whatsapp", "push"]);

function visitDeclarationCall(
  call: CallExpression,
  program: AstNode,
  scope: ProjectScope,
  filePath: string,
): void {
  const callee = call.callee;

  // store.sql("name") / store.kv(...) / …
  if (callee.type === "MemberExpression") {
    const member = callee as AstNode & {
      object: AstNode;
      property: AstNode;
    };
    const obj = identifierName(member.object);
    const prop = identifierName(member.property);

    if (obj === "store" && prop) {
      const facets = ["sql", "kv", "files", "index"] as const;
      if ((facets as readonly string[]).includes(prop)) {
        const facet = prop as (typeof facets)[number];
        const storeName = stringArg(call.arguments[0]) ?? "store";
        const ref = `${facet}:${storeName}` as const;
        const bindingName = enclosingConstName(call, program);
        const storeOpts = objectArg(call.arguments[1]);
        const description = stringProp(storeOpts, "description");
        scope.stores[storeName] = scope.stores[storeName] ?? { facet };
        const storeEntry = scope.stores[storeName]!;
        if (description) {
          storeEntry.description = description;
        }
        if (facet === "sql") {
          attachSchemaOption(call.arguments[1], storeEntry, scope, storeName, filePath);
        } else if (facet === "kv") {
          const namespaces = new Set(storeEntry.namespaces ?? []);
          namespaces.add(storeName);
          storeEntry.namespaces = [...namespaces].sort();
          if (boolProp(storeOpts, "durable")) storeEntry.durable = true;
          if (boolProp(storeOpts, "tenantScoped") === false) storeEntry.tenantScoped = false;
          else if (boolProp(storeOpts, "tenantScoped") === true) storeEntry.tenantScoped = true;
        } else if (facet === "files") {
          const buckets = new Set(storeEntry.buckets ?? []);
          buckets.add(storeName);
          storeEntry.buckets = [...buckets].sort();
        } else {
          const indexes = new Set(storeEntry.indexes ?? []);
          indexes.add(storeName);
          storeEntry.indexes = [...indexes].sort();
        }
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "store",
            ref,
            facet,
            ...(facet === "sql" && isModelSchemaOption(call.arguments[1])
              ? { model: true as const }
              : {}),
          });
        }
      }

      // store.resource(db, table, { … }) — remember for on(http.resource(…))
      if (prop === "resource") {
        const bindingName = enclosingConstName(call, program);
        const dbName = identifierName(call.arguments[0]);
        const storeBinding = dbName ? scope.bindings.get(dbName) : undefined;
        const ref =
          storeBinding?.kind === "store" ? storeBinding.ref : (`sql:${dbName ?? "store"}` as const);
        const storeName = ref.split(":")[1] ?? dbName ?? "store";
        const opts = objectArg(call.arguments[2]);
        const breaking = opts ? boolProp(opts, "breaking") === true : false;
        // Table name: the second argument may be a schema-table binding
        // (resolve to its declared name) or a bare string literal.
        const tableArgName = identifierName(call.arguments[1]);
        const tableName =
          (tableArgName
            ? scope.bindings.get(tableArgName)?.kind === "table"
              ? scope.bindings.get(tableArgName)?.ref
              : undefined
            : undefined) ?? stringArg(call.arguments[1]);
        if (bindingName) {
          // Raw declaration: `{ live: true }` opts in, `{ live: false }`
          // opts out of the project-wide default, omitted defers to the
          // project flag resolved in pass 2 (scope/store live stamp complete
          // and `schemaTables` populated regardless of file order).
          const liveOpt = opts ? boolProp(opts, "live") : undefined;
          scope.resources.set(bindingName, {
            storeName,
            storeRef: ref,
            ...(breaking ? { breaking: true } : {}),
            ...(tableName !== undefined ? { tableName } : {}),
            ...(liveOpt !== undefined ? { liveOpt } : {}),
          });
        }
      }
    }

    // store.schema.table("notes", { … })
    if (prop === "table" && member.object.type === "MemberExpression") {
      const inner = member.object as AstNode & { object: AstNode; property: AstNode };
      if (identifierName(inner.object) === "store" && identifierName(inner.property) === "schema") {
        collectSchemaTable(call, program, scope);
      }
    }

    if (obj === "clock" && prop === "perTenant") {
      const name = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (name) {
        recordClockDecl(scope, program, call, name, {
          ...(stringProp(opts, "every") ? { every: stringProp(opts, "every") } : {}),
          ...(stringProp(opts, "cron") ? { cron: stringProp(opts, "cron") } : {}),
          ...(boolProp(opts, "overridable") !== undefined
            ? { overridable: boolProp(opts, "overridable") }
            : {}),
          ...(stringProp(opts, "description")
            ? { description: stringProp(opts, "description") }
            : {}),
          perTenant: true,
        });
      }
    }

    // clock.every("name", "30s", opts?)
    if (obj === "clock" && prop === "every") {
      const name = stringArg(call.arguments[0]);
      const duration = stringArg(call.arguments[1]);
      const opts = objectArg(call.arguments[2]);
      if (name && duration) {
        recordClockDecl(scope, program, call, name, {
          every: duration,
          ...clockHelperOptsFromAst(opts),
        });
      }
    }

    // clock.cron("name", "0 6 * * *" | fields, opts?)
    if (obj === "clock" && prop === "cron") {
      const name = stringArg(call.arguments[0]);
      if (name) {
        const expr = stringArg(call.arguments[1]);
        const fieldsObj = objectArg(call.arguments[1]);
        if (expr) {
          recordClockDecl(scope, program, call, name, {
            cron: expr,
            ...clockHelperOptsFromAst(objectArg(call.arguments[2])),
          });
        } else if (fieldsObj) {
          const built = cronExpressionFromFieldsAst(fieldsObj);
          if (built) {
            recordClockDecl(scope, program, call, name, {
              cron: built,
              ...clockHelperOptsFromAst(fieldsObj),
            });
          }
        }
      }
    }

    // clock.daily / hourly / weekly / monthly
    if (
      obj === "clock" &&
      (prop === "daily" || prop === "hourly" || prop === "weekly" || prop === "monthly")
    ) {
      const name = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (name) {
        const cron = cronFromPresetHelper(prop, opts);
        if (cron) {
          recordClockDecl(scope, program, call, name, {
            cron,
            ...clockHelperOptsFromAst(opts),
          });
        }
      }
    }

    if (obj === "gate" && prop === "policy") {
      const policyName = stringArg(call.arguments[0]);
      if (policyName) {
        const opts = objectArg(call.arguments[1]);
        const description = stringProp(opts, "description");
        scope.gates[policyName] = {
          kind: "policy",
          roles: [policyName],
          ...(description ? { description } : {}),
        };
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.gateIds.set(bindingName, policyName);
          scope.bindings.set(bindingName, {
            kind: "unknown",
            ref: policyName,
          });
        }
      }
    }

    if (obj === "gate" && prop === "scope") {
      const scopeName = stringArg(call.arguments[0]);
      if (scopeName) {
        scope.gates[scopeName] = {
          kind: "policy",
          roles: [scopeName],
          scopes: [scopeName],
        };
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.gateIds.set(bindingName, scopeName);
          scope.bindings.set(bindingName, {
            kind: "unknown",
            ref: scopeName,
          });
        }
      }
    }

    if (obj === "gate" && prop === "all") {
      const members = call.arguments
        .map((arg) => identifierName(unwrapTsExpr(arg)))
        .filter((id): id is string => Boolean(id));
      const bindingName = enclosingConstName(call, program);
      if (bindingName && members.length > 0) {
        scope.gateAllIds.set(bindingName, members);
        scope.gateAllDecls.add(bindingName);
      }
    }

    if (obj === "gate" && prop === "rate") {
      const opts = objectArg(call.arguments[0]);
      const strategy = (stringProp(opts, "strategy") ?? "sliding-window-counter") as RateStrategy;
      const max = numberProp(opts, "max");
      const per = stringProp(opts, "per");
      const keyBy = stringProp(opts, "keyBy");
      const description = stringProp(opts, "description");
      if (max !== undefined && per) {
        const expr = `rate:${strategy}:${max}/${per}`;
        const bindingName = enclosingConstName(call, program);
        const rateGate = {
          kind: "rate" as const,
          strategy,
          max,
          per,
          ...(keyBy ? { keyBy } : {}),
          ...(description ? { description } : {}),
        };
        if (bindingName) {
          scope.gates[bindingName] = rateGate;
          scope.gateIds.set(bindingName, expr);
        } else {
          scope.gates[expr] = rateGate;
        }
      }
    }

    // channel.email(…) / .sms(…) / .whatsapp(…) / .push(…) — medium binder,
    // usually held in a local const and called later as `mail.template(…)`.
    if (obj === "channel" && prop && CHANNEL_MEDIUM_METHODS.has(prop)) {
      const bindingName = enclosingConstName(call, program);
      if (bindingName) {
        scope.channelMediumBindings.set(bindingName, prop as ChannelMedium);
      }
    }

    const boundMedium = obj ? scope.channelMediumBindings.get(obj) : undefined;
    if ((obj === "channel" && prop === "template") || (prop === "template" && boundMedium)) {
      const templateName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (templateName) {
        const medium = stringProp(opts, "medium");
        const locales = stringArrayProp(opts, "locales");
        const description = stringProp(opts, "description");
        scope.channels[templateName] = {
          ...(medium
            ? { medium: medium as Channel["medium"] }
            : { medium: boundMedium ?? "email" }),
          ...(locales ? { locales } : {}),
          ...(description ? { description } : {}),
        };
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "template",
            ref: templateName,
          });
        }
      }
    }

    if (obj === "ai" && prop === "model") {
      const modelName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (modelName) {
        const provider = stringProp(opts, "provider");
        const driverId = stringProp(opts, "driverId");
        const baseUrl = stringProp(opts, "baseUrl");
        const model: AiModel = {
          ...(provider ? { provider } : {}),
          ...(stringProp(opts, "tier") ? { tier: stringProp(opts, "tier") } : {}),
          ...(driverId ? { driverId } : {}),
        };
        scope.ai.models = scope.ai.models ?? {};
        scope.ai.models[modelName] = model;
        // Limited OpenAI-compat caveat — same honesty as declare-time warn.
        if (provider && !baseUrl && !(driverId && AI_NATIVE_DRIVER_IDS.has(driverId))) {
          const entry = getAiProviderEntry(provider);
          if (entry?.tier === 2 && entry.caveat) {
            console.warn(formatAiProviderTier2Warn(provider, entry.caveat, "[oke extract] warn"));
          }
        }
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "unknown",
            ref: modelName,
          });
        }
      }
    }

    if (obj === "ai" && prop === "agent") {
      collectAgent(call, program, scope);
    }

    if (obj === "ai" && prop === "decider") {
      collectDecider(call, program, scope);
    }

    if (obj === "ai" && prop === "decision") {
      collectDecision(call, program, scope);
    }

    if (obj === "ai" && prop === "mcpServer") {
      collectMcpServer(call, program, scope);
    }

    if (prop === "tool" && obj) {
      const toolName = stringArg(call.arguments[0]);
      const server = scope.bindings.get(obj);
      if (server?.kind === "mcp-server" && toolName) {
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "mcp-tool",
            ref: `mcp:${server.ref}/${toolName}`,
          });
        }
      }
    }

    if (obj === "ai" && prop === "embed") {
      const embedName = stringArg(call.arguments[0]);
      if (embedName) {
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "embed",
            ref: embedName,
            facet: "index",
          });
        }
      }
    }

    // model.prompt("ticket-triage", { version, evals, budget, via, timeout })
    if (prop === "prompt") {
      const promptName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (promptName) {
        const version = numberProp(opts, "version");
        const evals = stringProp(opts, "evals");
        const budgetObj = objectProp(opts, "budget");
        const via = stringArrayProp(opts, "via");
        const timeoutStr = stringProp(opts, "timeout");
        const timeoutNum = numberProp(opts, "timeout");
        const timeout = timeoutStr ?? timeoutNum;
        const prompt: AiPrompt = {
          ...(version !== undefined ? { version } : {}),
          ...(evals ? { evals } : {}),
          ...(budgetObj
            ? {
                budget: {
                  ...(numberProp(budgetObj, "maxCostPerCall") !== undefined
                    ? {
                        maxCostPerCall: numberProp(budgetObj, "maxCostPerCall"),
                      }
                    : {}),
                  ...(numberProp(budgetObj, "maxCostPerRun") !== undefined
                    ? {
                        maxCostPerRun: numberProp(budgetObj, "maxCostPerRun"),
                      }
                    : {}),
                },
              }
            : {}),
          ...(via && via.length > 0 ? { via } : {}),
          ...(timeout !== undefined ? { timeout } : {}),
          ...(numberProp(opts, "repair") === 1 ? { repair: 1 as const } : {}),
        };
        scope.ai.prompts = scope.ai.prompts ?? {};
        scope.ai.prompts[promptName] = prompt;
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "prompt",
            ref: promptName,
            version,
          });
        }
      }
    }

    if (obj === "vault" && (prop === "secret" || prop === "define" || prop === "config")) {
      const secretName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (secretName) {
        scope.vault[secretName] = {
          ...(stringProp(opts, "description")
            ? { description: stringProp(opts, "description") }
            : {}),
          ...(stringProp(opts, "rotate") ? { rotate: stringProp(opts, "rotate") } : {}),
          ...(prop === "config" ? { sensitive: false } : {}),
          ...(boolProp(opts, "perTenant") === true ? { perTenant: true } : {}),
          ...(boolProp(opts, "perTenant") === false ? { perTenant: false } : {}),
        };
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "secret",
            ref: secretName,
          });
        }
      }
    }

    // signal.once("name", opts?) / .broadcast / .live
    if (obj === "signal" && (prop === "once" || prop === "broadcast" || prop === "live")) {
      const signalName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (signalName) {
        const delivery = prop as SignalDelivery;
        const retentionObj = objectProp(opts, "retention");
        const maxAge = retentionObj ? stringProp(retentionObj, "maxAge") : undefined;
        const maxCount = retentionObj ? numberProp(retentionObj, "maxCount") : undefined;
        const retention =
          maxAge !== undefined || maxCount !== undefined
            ? {
                ...(maxAge !== undefined ? { maxAge } : {}),
                ...(maxCount !== undefined ? { maxCount } : {}),
              }
            : undefined;
        const signal: Signal = {
          delivery,
          ...(stringProp(opts, "description")
            ? { description: stringProp(opts, "description") }
            : {}),
          ...(numberProp(opts, "retries") !== undefined
            ? { retries: numberProp(opts, "retries") }
            : {}),
          ...(boolProp(opts, "deadLetter") !== undefined
            ? { deadLetter: boolProp(opts, "deadLetter") }
            : {}),
          ...(retention !== undefined ? { retention } : {}),
        };
        scope.signals[signalName] = signal;
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "signal",
            ref: signalName,
          });
        }
      }
    }
  }

  // clock.every("10m") / clock("expire-holds", { every, overridable })
  if (identifierName(callee) === "clock") {
    const name = stringArg(call.arguments[0]);
    const opts = objectArg(call.arguments[1]);
    if (name && opts) {
      recordClockDecl(scope, program, call, name, {
        ...(stringProp(opts, "every") ? { every: stringProp(opts, "every") } : {}),
        ...(stringProp(opts, "cron") ? { cron: stringProp(opts, "cron") } : {}),
        ...(boolProp(opts, "overridable") !== undefined
          ? { overridable: boolProp(opts, "overridable") }
          : {}),
        ...(stringProp(opts, "description")
          ? { description: stringProp(opts, "description") }
          : {}),
        ...(boolProp(opts, "perTenant") === true ? { perTenant: true } : {}),
      });
    }
  }

  // journey("book-a-flight", { slo, composes, path })
  if (identifierName(callee) === "journey") {
    const name = stringArg(call.arguments[0]);
    const opts = objectArg(call.arguments[1]);
    if (name && opts) {
      const sloObj = objectProp(opts, "slo");
      const pathArr = arrayProp(opts, "path");
      const flows = pathArr
        ?.map((el) => {
          const id = identifierName(el);
          if (!id) return stringArg(el);
          return scope.flowExports.get(id) ?? scope.bindings.get(id)?.ref ?? id;
        })
        .filter((x): x is string => typeof x === "string");
      const journey: Journey = {
        ...(sloObj
          ? {
              slo: {
                ...(stringProp(sloObj, "availability")
                  ? { availability: stringProp(sloObj, "availability") }
                  : {}),
              },
            }
          : {}),
        ...(stringProp(opts, "composes") ? { composes: stringProp(opts, "composes") } : {}),
        ...(flows && flows.length > 0 ? { flows } : {}),
      };
      scope.journeys[name] = journey;
    }
  }

  // defineConfig({ drivers, tenancy, i18n, topology, images })
  if (identifierName(callee) === "defineConfig") {
    collectConfig(objectArg(call.arguments[0]), scope);
  }

  // vault("STRIPE_KEY", { … }) — bare call form
  if (identifierName(callee) === "vault") {
    const secretName = stringArg(call.arguments[0]);
    const opts = objectArg(call.arguments[1]);
    if (secretName) {
      scope.vault[secretName] = {
        ...(stringProp(opts, "description")
          ? { description: stringProp(opts, "description") }
          : {}),
        ...(stringProp(opts, "rotate") ? { rotate: stringProp(opts, "rotate") } : {}),
        ...(boolProp(opts, "perTenant") === true ? { perTenant: true } : {}),
        ...(boolProp(opts, "perTenant") === false ? { perTenant: false } : {}),
      };
      const bindingName = enclosingConstName(call, program);
      if (bindingName) {
        scope.bindings.set(bindingName, { kind: "secret", ref: secretName });
      }
    }
  }
}

function agentToolEntry(
  el: AstNode,
  scope: ProjectScope,
): { name: string; approval: boolean } | undefined {
  if (el.type === "ObjectExpression") {
    const nameNode = objectProp(el, "name");
    const raw =
      (nameNode ? resolveCallTarget(nameNode, scope.bindings) : undefined) ??
      stringArg(nameNode) ??
      identifierName(nameNode);
    if (!raw) return undefined;
    const name = scope.flowExports.get(raw) ?? scope.bindings.get(raw)?.ref ?? raw;
    const approvalNode = objectProp(el, "approval");
    return { name, approval: approvalNode !== undefined && boolProp(el, "approval") !== false };
  }
  const resolved = resolveCallTarget(el, scope.bindings);
  const raw = resolved ?? identifierName(el) ?? stringArg(el);
  if (!raw) return undefined;
  const name = scope.flowExports.get(raw) ?? scope.bindings.get(raw)?.ref ?? raw;
  return { name, approval: false };
}

function assertDecisionPlacement(flowName: string, flow: Flow, scope: ProjectScope): void {
  const names = flow.effects?.decides ?? [];
  if (names.length === 0) return;
  const http = flow.trigger !== undefined && "http" in flow.trigger;
  for (const decisionName of names) {
    const decision = scope.ai.decisions?.[decisionName];
    if (!decision || decision.mode !== "review") continue;
    if (http) {
      throw new Error(
        `ai.decision("${decisionName}") review cannot run in HTTP flow "${flowName}" — a park answers 204. fx.emit a signal and decide in a consumer.`,
      );
    }
    if (flow.durable !== true) {
      throw new Error(
        `ai.decision("${decisionName}"): flow "${flowName}" must set durable: true to review`,
      );
    }
  }
}

function decisionOtherwiseName(node: AstNode | undefined, scope: ProjectScope): string {
  const literal = stringArg(node);
  if (literal) return literal;
  if (node?.type === "Identifier") {
    const name = (node as Identifier).name;
    return scope.gateIds.get(name) ?? name;
  }
  if (node?.type === "CallExpression") {
    const arg = stringArg((node as CallExpression).arguments[0]);
    if (arg) return arg;
  }
  if (node?.type === "MemberExpression") {
    const member = node as AstNode & { property: AstNode; computed?: boolean };
    if (member.property.type === "Identifier" && member.computed !== true) {
      return (member.property as Identifier).name;
    }
  }
  throw new Error("ai.decision: otherwise gate name could not be resolved");
}

function assertDecisionQuestion(
  decisionName: string,
  key: string,
  value: AstNode | undefined,
  program: AstNode,
): void {
  const resolved = resolveDecisionExpr(value, program, decisionName, key);
  if (!resolved || resolved.type !== "CallExpression") {
    throw new Error(
      `ai.decision("${decisionName}"): question "${key}" must be ai.choice, ai.score, or ai.boolean`,
    );
  }
  const callee = (resolved as CallExpression).callee;
  const member = callee as AstNode & { property?: AstNode };
  const fn =
    callee.type === "MemberExpression" && member.property?.type === "Identifier"
      ? (member.property as Identifier).name
      : undefined;
  const args = (resolved as CallExpression).arguments;
  if (fn === "choice") {
    const options = args[1];
    if (!options || options.type !== "ObjectExpression") {
      throw new Error(
        `ai.decision("${decisionName}"): choice "${key}" options must be an object literal`,
      );
    }
    const keys = objectProperties(options)
      .map((prop) => propKey(prop))
      .filter((name): name is string => typeof name === "string");
    if (keys.includes("none_of_these")) {
      throw new Error(`ai.decision("${decisionName}"): choice "${key}" must not set none_of_these`);
    }
  }
  if (fn === "score") {
    resolveScoreLevels(args[1], program, decisionName, key);
  }
}

function resolveDecisionExpr(
  value: AstNode | undefined,
  program: AstNode,
  decisionName: string,
  key: string,
): AstNode | undefined {
  if (!value) return undefined;
  if (value.type !== "Identifier") return value;
  const name = (value as Identifier).name;
  const init = sameFileConstInit(name, program);
  if (!init) {
    throw new Error(
      `ai.decision("${decisionName}"): question "${key}" is "${name}", which is not a same-file const`,
    );
  }
  return init;
}

function resolveScoreLevels(
  levels: AstNode | undefined,
  program: AstNode,
  decisionName: string,
  key: string,
): AstNode {
  const resolved =
    levels?.type === "Identifier"
      ? sameFileConstInit((levels as Identifier).name, program)
      : levels;
  if (!resolved || resolved.type !== "ArrayExpression") {
    const label = levels?.type === "Identifier" ? (levels as Identifier).name : "the levels";
    throw new Error(
      `ai.decision("${decisionName}"): score "${key}" levels (${label}) must be an array literal or a same-file const`,
    );
  }
  return resolved;
}

function sameFileConstInit(name: string, program: AstNode): AstNode | undefined {
  let found: AstNode | undefined;
  walk(program, (node) => {
    if (found || node.type !== "VariableDeclarator") return;
    const decl = node as AstNode & { id?: AstNode; init?: AstNode };
    if (decl.id?.type === "Identifier" && (decl.id as Identifier).name === name) {
      found = decl.init;
    }
  });
  return found;
}

function collectDecider(call: CallExpression, program: AstNode, scope: ProjectScope): void {
  const name = stringArg(call.arguments[0]);
  const opts = objectArg(call.arguments[1]);
  if (!name || !opts) return;
  if (scope.ai.deciders?.[name]) return;
  const capabilitiesNode = objectProp(opts, "capabilities");
  let resolved: ReturnType<typeof resolveDecider>;
  try {
    resolved = resolveDecider(name, {
      ...(stringProp(opts, "provider") !== undefined
        ? { provider: stringProp(opts, "provider") }
        : {}),
      ...(stringProp(opts, "driverId") !== undefined
        ? { driverId: stringProp(opts, "driverId") }
        : {}),
      ...(stringProp(opts, "baseUrl") !== undefined
        ? { baseUrl: stringProp(opts, "baseUrl") }
        : {}),
      ...(stringProp(opts, "model") !== undefined ? { model: stringProp(opts, "model") } : {}),
      ...(stringProp(opts, "secret") !== undefined ? { secret: stringProp(opts, "secret") } : {}),
      ...(capabilitiesNode ? { capabilities: capabilitiesFromAst(capabilitiesNode) } : {}),
      ...(stringProp(opts, "region") !== undefined ? { region: stringProp(opts, "region") } : {}),
      ...(boolProp(opts, "zdr") !== undefined ? { zdr: boolProp(opts, "zdr") } : {}),
      ...(numberProp(opts, "timeout") !== undefined
        ? { timeout: numberProp(opts, "timeout") }
        : stringProp(opts, "timeout") !== undefined
          ? { timeout: stringProp(opts, "timeout") }
          : {}),
      ...(numberProp(opts, "concurrency") !== undefined
        ? { concurrency: numberProp(opts, "concurrency") }
        : {}),
    });
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
  const decider: AiDecider = {
    ...(resolved.provider !== undefined ? { provider: resolved.provider } : {}),
    driverId: resolved.protocol,
    baseUrl: resolved.baseUrl,
    model: resolved.model,
    secret: resolved.secret,
    pinning: resolved.pinning,
    capabilities: { ...resolved.capabilities },
    ...(resolved.region !== undefined
      ? { region: resolved.region, regionStatus: resolved.regionStatus }
      : {}),
    ...(resolved.zdr !== undefined ? { zdr: resolved.zdr, zdrStatus: resolved.zdrStatus } : {}),
    ...(resolved.timeout !== undefined ? { timeout: resolved.timeout } : {}),
    ...(resolved.concurrency !== undefined ? { concurrency: resolved.concurrency } : {}),
  };
  scope.ai.deciders = scope.ai.deciders ?? {};
  scope.ai.deciders[name] = decider;
  const bindingName = enclosingConstName(call, program);
  if (bindingName) scope.bindings.set(bindingName, { kind: "decider", ref: name });
}

function capabilitiesFromAst(node: AstNode): DeciderCapabilities {
  if (node.type !== "ObjectExpression") {
    throw new Error("ai.decider: capabilities must be an object literal");
  }
  const maxChoices = numberProp(node, "maxChoices");
  const minLevels = numberProp(node, "minLevels");
  const maxLevels = numberProp(node, "maxLevels");
  const maxContext = numberProp(node, "maxContext");
  return {
    boolean: boolProp(node, "boolean") === true,
    choice: boolProp(node, "choice") === true,
    score: boolProp(node, "score") === true,
    refusal: boolProp(node, "refusal") === true,
    ...(maxChoices !== undefined ? { maxChoices } : {}),
    ...(minLevels !== undefined ? { minLevels } : {}),
    ...(maxLevels !== undefined ? { maxLevels } : {}),
    ...(maxContext !== undefined ? { maxContext } : {}),
  };
}

function deciderNames(node: AstNode | undefined, scope: ProjectScope, program: AstNode): string[] {
  if (!node) return [];
  if (node.type === "ArrayExpression") {
    const elements = (node as AstNode & { elements?: (AstNode | null)[] }).elements ?? [];
    return elements
      .filter((item): item is AstNode => item !== null)
      .map((item) => {
        const name = oneDeciderName(item, scope, program);
        if (!name) throw new Error("ai.decision: backup entry is not a decider");
        return name;
      });
  }
  const name = oneDeciderName(node, scope, program);
  return name ? [name] : [];
}

function oneDeciderName(node: AstNode, scope: ProjectScope, program: AstNode): string | undefined {
  if (node.type === "Identifier") {
    const binding = scope.bindings.get((node as Identifier).name);
    if (binding?.kind !== "decider") return undefined;
    return binding.ref;
  }
  if (node.type === "CallExpression") {
    const call = node as CallExpression;
    const callee = call.callee as AstNode & { property?: AstNode };
    const prop =
      callee.type === "MemberExpression" && callee.property?.type === "Identifier"
        ? (callee.property as Identifier).name
        : undefined;
    if (prop !== "decider") return undefined;
    collectDecider(call, program, scope);
    return stringArg(call.arguments[0]);
  }
  return undefined;
}

function collectDecision(call: CallExpression, program: AstNode, scope: ProjectScope): void {
  const decisionName = stringArg(call.arguments[0]);
  const opts = objectArg(call.arguments[1]);
  if (!decisionName || !opts) return;
  if (objectProp(opts, "shadow") !== undefined) {
    throw new Error(`ai.decision("${decisionName}"): shadow is planned`);
  }
  const ask = objectProp(opts, "ask");
  const questionProps = ask?.type === "ObjectExpression" ? objectProperties(ask) : [];
  const questionNames = questionProps
    .map((prop) => propKey(prop))
    .filter((name): name is string => typeof name === "string" && name.length > 0);
  if (questionNames.length === 0) {
    throw new Error(`ai.decision("${decisionName}"): ask is empty`);
  }
  for (const prop of questionProps) {
    const key = propKey(prop);
    if (!key) continue;
    if (key === "meta" || key === "$") {
      throw new Error(`ai.decision("${decisionName}"): question id "${key}" is reserved`);
    }
    assertDecisionQuestion(
      decisionName,
      key,
      (prop as AstNode & { value?: AstNode }).value,
      program,
    );
  }
  if (scope.ai.decisions?.[decisionName]) {
    throw new Error(`ai.decision("${decisionName}"): duplicate decision name`);
  }
  const deciderNode = objectProp(opts, "decider");
  if (!deciderNode) throw new Error(`ai.decision("${decisionName}"): decider is required`);
  const deciderName = oneDeciderName(deciderNode, scope, program);
  if (!deciderName || !scope.ai.deciders?.[deciderName]) {
    throw new Error(`ai.decision("${decisionName}"): decider is not a decider`);
  }
  const otherwiseNode = objectProp(opts, "otherwise");
  if (!otherwiseNode) throw new Error(`ai.decision("${decisionName}"): otherwise is required`);
  const otherwise =
    stringProp(opts, "otherwise") === "abstain"
      ? "abstain"
      : decisionOtherwiseName(otherwiseNode, scope);
  const backup = deciderNames(objectProp(opts, "backup"), scope, program);
  const chain = [deciderName, ...backup];
  for (const id of chain) {
    const row = scope.ai.deciders?.[id];
    if (!row) throw new Error(`ai.decision("${decisionName}"): decider "${id}" is not a decider`);
    assertDecisionCapabilities(decisionName, questionProps, program, row, id);
  }
  const autonomyNode = objectProp(opts, "autonomy");
  let autonomy: AiDecision["autonomy"];
  if (autonomyNode?.type === "ObjectExpression") {
    if (objectProp(autonomyNode, "audit") === undefined) {
      throw new Error(`ai.decision("${decisionName}"): autonomy requires audit`);
    }
    const maxError = numberProp(autonomyNode, "maxError");
    const audit = numberProp(autonomyNode, "audit");
    const risk = numberProp(autonomyNode, "risk");
    if (maxError === undefined || audit === undefined) {
      throw new Error(`ai.decision("${decisionName}"): autonomy requires maxError and audit`);
    }
    autonomy = { maxError, audit, ...(risk !== undefined ? { risk } : {}) };
  }
  const evals = stringProp(opts, "evals");
  const secrets = [
    ...new Set(
      chain
        .map((id) => scope.ai.deciders?.[id]?.secret)
        .filter((secret): secret is string => !!secret),
    ),
  ].sort();
  const decision: AiDecision = {
    mode: otherwise === "abstain" ? "abstain" : "review",
    questions: questionNames,
    decider: deciderName,
    ...(backup.length > 0 ? { backup } : {}),
    otherwise,
    ...(otherwise !== "abstain" ? { review: otherwise } : {}),
    ...(secrets.length > 0 ? { secrets } : {}),
    ...(evals !== undefined ? { evals } : {}),
    ...(autonomy !== undefined ? { autonomy } : {}),
  };
  scope.ai.decisions = scope.ai.decisions ?? {};
  scope.ai.decisions[decisionName] = decision;
  const bindingName = enclosingConstName(call, program);
  if (bindingName) {
    scope.bindings.set(bindingName, { kind: "decision", ref: decisionName });
  }
}

function assertDecisionCapabilities(
  decisionName: string,
  questionProps: readonly AstNode[],
  program: AstNode,
  row: AiDecider,
  deciderName: string,
): void {
  for (const prop of questionProps) {
    const key = propKey(prop);
    if (!key) continue;
    const value = (prop as AstNode & { value?: AstNode }).value;
    const resolved = resolveDecisionExpr(value, program, decisionName, key);
    const callee =
      resolved?.type === "CallExpression" ? (resolved as CallExpression).callee : undefined;
    const member = callee as (AstNode & { property?: AstNode }) | undefined;
    const fn =
      member?.type === "MemberExpression" && member.property?.type === "Identifier"
        ? (member.property as Identifier).name
        : undefined;
    const caps = row.capabilities;
    if (fn === "choice") {
      if (!caps.choice) {
        throw new Error(
          `ai.decision("${decisionName}"): decider "${deciderName}" cannot answer choice "${key}"`,
        );
      }
      const options = (resolved as CallExpression).arguments[1];
      const count = options?.type === "ObjectExpression" ? objectProperties(options).length : 0;
      if (typeof caps.maxChoices === "number" && count > caps.maxChoices) {
        throw new Error(
          `ai.decision("${decisionName}"): choice "${key}" has ${count} options; decider "${deciderName}" allows ${caps.maxChoices}`,
        );
      }
    }
    if (fn === "score") {
      if (!caps.score) {
        throw new Error(
          `ai.decision("${decisionName}"): decider "${deciderName}" cannot answer score "${key}"`,
        );
      }
      const levels = resolveScoreLevels(
        (resolved as CallExpression).arguments[1],
        program,
        decisionName,
        key,
      );
      const count = ((levels as AstNode & { elements?: unknown[] }).elements ?? []).length;
      if (typeof caps.minLevels === "number" && count < caps.minLevels) {
        throw new Error(
          `ai.decision("${decisionName}"): score "${key}" has ${count} levels; decider "${deciderName}" needs at least ${caps.minLevels}`,
        );
      }
      if (typeof caps.maxLevels === "number" && count > caps.maxLevels) {
        throw new Error(
          `ai.decision("${decisionName}"): score "${key}" has ${count} levels; decider "${deciderName}" allows ${caps.maxLevels}`,
        );
      }
    }
    if (fn === "boolean" && !caps.boolean) {
      throw new Error(
        `ai.decision("${decisionName}"): decider "${deciderName}" cannot answer boolean "${key}"`,
      );
    }
  }
}

function withDecisionSecrets(effects: Effects, scope: ProjectScope): Effects {
  const names = effects.decides;
  if (!names || names.length === 0) return effects;
  const secrets = new Set(effects.secrets ?? []);
  for (const name of names) {
    for (const secret of scope.ai.decisions?.[name]?.secrets ?? []) secrets.add(secret);
  }
  if (secrets.size === 0) return effects;
  return { ...effects, secrets: [...secrets].sort() };
}

function collectAgent(call: CallExpression, program: AstNode, scope: ProjectScope): void {
  const agentName = stringArg(call.arguments[0]);
  const opts = objectArg(call.arguments[1]);
  if (!agentName || !opts) return;
  const toolsArr = arrayProp(opts, "tools");
  const entries = (toolsArr ?? [])
    .map((el) => agentToolEntry(el, scope))
    .filter((entry): entry is { name: string; approval: boolean } => entry !== undefined);
  const tools = entries.map((entry) => entry.name);
  const agentCalls = tools.filter(
    (name) => scope.bindings.get(name)?.kind === "agent" || scope.ai.agents?.[name],
  );
  const approvals = Object.fromEntries(
    entries.filter((entry) => entry.approval).map((entry) => [entry.name, true as const]),
  );
  const agent: AiAgent = {
    ...(tools.length > 0 ? { tools } : {}),
    ...(Object.keys(approvals).length > 0 ? { approvals } : {}),
    ...(numberProp(opts, "maxSteps") !== undefined
      ? { maxSteps: numberProp(opts, "maxSteps") }
      : {}),
    ...(numberProp(opts, "maxDepth") !== undefined
      ? { maxDepth: numberProp(opts, "maxDepth") }
      : {}),
  };
  scope.ai.agents = scope.ai.agents ?? {};
  scope.ai.agents[agentName] = agent;
  const bindingName = enclosingConstName(call, program);
  if (bindingName) {
    scope.bindings.set(bindingName, {
      kind: "agent",
      ref: agentName,
      ...(agentCalls.length > 0 ? { agentCalls } : {}),
    });
  }
}

function collectMcpServer(call: CallExpression, program: AstNode, scope: ProjectScope): void {
  const serverName = stringArg(call.arguments[0]);
  const opts = objectArg(call.arguments[1]);
  if (!serverName || !opts) return;
  const tools = stringArrayProp(opts, "tools") ?? [];
  const url = stringProp(opts, "url");
  const command = stringProp(opts, "command");
  const args = stringArrayProp(opts, "args");
  const authObj = objectProp(opts, "auth");
  const bearerNode = authObj ? objectProp(authObj, "bearer") : undefined;
  const bearerLit = stringArg(bearerNode);
  const bearerId = identifierName(bearerNode);
  const auth =
    bearerLit ??
    (bearerId
      ? scope.bindings.get(bearerId)?.kind === "secret"
        ? scope.bindings.get(bearerId)?.ref
        : bearerId
      : undefined);
  const server: AiMcpServer = {
    tools,
    ...(url ? { url } : {}),
    ...(command ? { command } : {}),
    ...(args && args.length > 0 ? { args } : {}),
    ...(auth ? { auth } : {}),
  };
  scope.ai.mcpServers = scope.ai.mcpServers ?? {};
  scope.ai.mcpServers[serverName] = server;
  const bindingName = enclosingConstName(call, program);
  if (bindingName) {
    scope.bindings.set(bindingName, { kind: "mcp-server", ref: serverName });
  }
}

function collectConfig(opts: AstNode | undefined, scope: ProjectScope): void {
  if (!opts) return;

  const tenancy = objectProp(opts, "tenancy");
  if (tenancy) {
    const isolation = stringProp(tenancy, "isolation");
    if (isolation === "row" || isolation === "schema" || isolation === "database") {
      scope.tenancy = { ...scope.tenancy, isolation };
    }
  }

  const i18n = objectProp(opts, "i18n");
  if (i18n) {
    scope.i18n = {
      ...(stringArrayProp(i18n, "locales") ? { locales: stringArrayProp(i18n, "locales") } : {}),
      ...(stringProp(i18n, "default") ? { default: stringProp(i18n, "default") } : {}),
    };
    const dir = objectProp(i18n, "dir");
    if (dir && dir.type === "ObjectExpression") {
      const dirMap: Record<string, "ltr" | "rtl"> = {};
      for (const prop of objectProperties(dir)) {
        const key = propKey(prop);
        const val = stringArg((prop as AstNode & { value?: AstNode }).value);
        if (key && (val === "ltr" || val === "rtl")) dirMap[key] = val;
      }
      if (Object.keys(dirMap).length > 0) {
        scope.i18n = { ...scope.i18n, dir: dirMap };
      }
    }
  }

  const topology = stringProp(opts, "topology");
  if (topology === "monolith" || topology === "services") {
    scope.topology = topology;
  }

  const images = objectProp(opts, "images");
  if (images) {
    const map: Record<string, string> = {};
    // Nested like `drivers`: `store.*` / `channel.*` flatten to dotted keys;
    // everything else (`vault`, `ai`, `pgdog`, `proxy`) is already flat.
    for (const nestKey of ["store", "channel"] as const) {
      const nested = objectProp(images, nestKey);
      if (!nested || nested.type !== "ObjectExpression") continue;
      for (const prop of objectProperties(nested)) {
        const key = propKey(prop);
        const val = stringArg((prop as AstNode & { value?: AstNode }).value);
        if (key && val) map[`${nestKey}.${key}`] = val;
      }
    }
    for (const prop of objectProperties(images)) {
      const key = propKey(prop);
      if (key === "store" || key === "channel") continue;
      const val = stringArg((prop as AstNode & { value?: AstNode }).value);
      if (key && val) map[key] = val;
    }
    if (Object.keys(map).length > 0) scope.images = map;
  }

  // drivers: prefer an explicit prod string[], else flatten nested role maps.
  const drivers = objectProp(opts, "drivers");
  if (drivers) {
    const prodArr = arrayProp(drivers, "prod");
    if (prodArr && prodArr.length > 0 && prodArr.every((el) => stringArg(el))) {
      scope.drivers.prod = prodArr.map((el) => stringArg(el)!).filter((x) => x.length > 0);
    } else {
      const prod = new Set<string>();
      collectDriverProtocols(drivers, "prod", prod);
      if (prod.size > 0) scope.drivers.prod = [...prod];
    }
  }
}

function collectDriverProtocols(node: AstNode, env: string, into: Set<string>): void {
  if (node.type !== "ObjectExpression") return;
  for (const prop of objectProperties(node)) {
    const key = propKey(prop);
    const value = (prop as AstNode & { value?: AstNode }).value;
    if (!value) continue;

    if (key === env) {
      if (value.type === "Literal" && typeof (value as Literal).value === "string") {
        into.add((value as Literal).value as string);
      } else if (value.type === "ObjectExpression") {
        const driver = stringProp(value, "driver");
        if (driver) into.add(driver);
        // Nested role objects may also use env keys.
        collectDriverProtocols(value, env, into);
      }
      continue;
    }

    if (value.type === "ObjectExpression") {
      // role: { dev, test, prod } or nested store: { sql: { prod } }
      const envVal = objectProp(value, env);
      if (envVal) {
        if (envVal.type === "Literal" && typeof (envVal as Literal).value === "string") {
          into.add((envVal as Literal).value as string);
        } else if (envVal.type === "ObjectExpression") {
          const driver = stringProp(envVal, "driver");
          if (driver) into.add(driver);
        }
      } else {
        collectDriverProtocols(value, env, into);
      }
    }
  }
}

function collectFlows(file: SourceFile, program: AstNode, scope: ProjectScope): void {
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const call = node as CallExpression;
    const callee = identifierName(call.callee);

    if (callee === "on") {
      const triggerNode = call.arguments[0];
      const flowNode = call.arguments[1];
      if (!triggerNode) return;

      // on(http.resource(...)) or on(http.get(...).live(signal))
      if (!flowNode) {
        if (registerLiveHttpMount(call, triggerNode, file, program, scope)) return;
        registerResourceMount(call, triggerNode, file, program, scope);
        return;
      }

      const flowCall = unwrapFlowCall(flowNode);
      if (!flowCall) return;
      const exportName = enclosingConstName(call, program);
      registerFlow({
        flowCall,
        triggerNode,
        file,
        scope,
        exportName,
      });
      return;
    }

    if (callee === "flow" || callee === "call") {
      // Bare flow / call — skip when this call is the second arg of an on().
      if (isOnFlowArgument(call, program)) return;
      const exportName = enclosingConstName(call, program);
      registerFlow({
        flowCall: call,
        triggerNode: undefined,
        file,
        scope,
        exportName,
      });
      return;
    }

    // bindNamedTableCrud / bindCrud({ unit, path, table }) — expand like http.resource.
    if (callee === "bindNamedTableCrud" || callee === "bindCrud") {
      registerNamedTableCrud(call, file, scope);
    }
  });
}

function isOnFlowArgument(flowCall: CallExpression, program: AstNode): boolean {
  const targetStart = flowCall.start;
  if (targetStart === undefined) return false;
  let found = false;
  walk(program, (node) => {
    if (found) return;
    if (node.type !== "CallExpression") return;
    const call = node as CallExpression;
    if (identifierName(call.callee) !== "on") return;
    const arg = call.arguments[1];
    if (arg && arg.type === "CallExpression" && arg.start === targetStart) {
      found = true;
    }
  });
  return found;
}

function unwrapFlowCall(node: AstNode): CallExpression | undefined {
  if (node.type !== "CallExpression") return undefined;
  const name = identifierName((node as CallExpression).callee);
  if (name === "flow" || name === "call") return node as CallExpression;
  return undefined;
}

function registerFlow(args: {
  flowCall: CallExpression;
  triggerNode: AstNode | undefined;
  file: SourceFile;
  scope: ProjectScope;
  exportName: string | undefined;
}): void {
  const opts = flowOptionsArg(args.flowCall);
  if (!opts) return;

  // `flow(\`${unit}.list\`)` inside a helper — name is only known at the
  // call site (`bindNamedTableCrud`). Do not register as `list` / `create`.
  if (isInterpolatedTemplate(args.flowCall.arguments[0])) return;

  const trigger = args.triggerNode
    ? parseTrigger(args.triggerNode, args.scope, args.file.path)
    : undefined;

  const signalOrClock = isSignalOrClockTrigger(trigger);
  const treeName =
    !signalOrClock || isFlowsTreeFile(args.file.path)
      ? nameFromFlowFile(args.file.path, args.exportName)
      : undefined;

  // Signal / Clock: explicit `flow("name")` or a real `src/flows/<unit>/`
  // tree stamp. A bare `export const` outside that folder is not a name —
  // **OKE1072**, same as `oke()`. HTTP still falls through to exportName.
  const name =
    stringArg(args.flowCall.arguments[0]) ??
    treeName ??
    (signalOrClock ? unnamedElementFlowName(args.triggerNode, args.scope, trigger) : undefined) ??
    args.exportName ??
    `flow_${Object.keys(args.scope.flows).length + 1}`;

  if (args.exportName) {
    args.scope.flowExports.set(args.exportName, name);
    args.scope.bindings.set(args.exportName, { kind: "flow", ref: name });
  }
  args.scope.bindings.set(name, { kind: "flow", ref: name });

  const effectsNode = objectProp(opts, "effects");
  const hasExplicitEffects = effectsNode !== undefined;
  const doNode = objectProp(opts, "do");
  const inferredRaw = doNode
    ? inferEffects({
        doNode,
        bindings: args.scope.bindings,
        hasExplicitEffects,
        flowName: name,
        file: args.file.path,
        resolveCallee: (callee, file) => args.scope.fxIndex.resolve(file, callee),
        resolveFlowRef: (localName, file) => args.scope.fxIndex.flowRef(file, localName),
      })
    : {
        effects: {} as Effects,
        steps: [] as string[],
        usesRaw: false,
        cacheIneligible: false,
        nondeterministic: false,
        readsUserId: false,
        bareIrreversible: [] as ("fetch" | "send")[],
        modelWarnings: [] as ModelScanWarning[],
      };
  for (const warning of inferredRaw.modelWarnings) {
    console.warn(
      `[oke extract] warn: OKE1902 flow "${name}" ${warning.detail}${locationOf(args.file, warning)}. Inference treats it as a read and write of "${warning.store}"; call tables as fx.store(db).<table>.<method>(…) so each call names its table.`,
    );
  }
  const inferred = {
    ...inferredRaw,
    effects: withDecisionSecrets(inferredRaw.effects, args.scope),
  };

  let effects: Effects | undefined;
  if (hasExplicitEffects && effectsNode?.type === "ObjectExpression") {
    effects = parseEffectsObject(effectsNode);
    const missing = effectsMissingFromDeclaration(effects ?? {}, inferred.effects);
    if (missing.length > 0) {
      throw new Error(
        `OKE1900: flow "${name}" declares effects that omit ${missing.join(", ")}. An effects block must include every effect inference can see.`,
      );
    }
  } else if (hasExplicitEffects) {
    effects = parseEffectsObject(effectsNode);
  } else {
    effects = inferred.effects;
  }

  // Spec excerpt includes empty secrets[] when other keys present for create.
  if (
    effects &&
    (effects.reads || effects.writes || effects.emits) &&
    effects.secrets === undefined &&
    !inferred.usesRaw
  ) {
    // Keep secrets omitted unless the excerpt-style empty list is needed —
    // only add empty secrets when emits are present (bookings.create shape).
    if (effects.emits && effects.emits.length > 0) {
      effects = { ...effects, secrets: [] };
    }
  }

  const gates = trigger?.gates;
  const liveFromTrigger = trigger?.live;
  const manifestTrigger = trigger ? stripTriggerExtras(trigger.trigger) : undefined;

  const flow: Flow = {};

  if (manifestTrigger && Object.keys(manifestTrigger).length > 0) {
    flow.trigger = manifestTrigger;
  }
  if (gates && gates.length > 0) flow.gates = gates;

  const inSchema =
    schemaProp(opts, "in", args.scope, args.file.path) ??
    exposureSchemaProp(trigger?.contract, "in", args.scope, args.file.path);
  if (inSchema !== undefined) flow.in = inSchema;
  assertRouteShapePath(
    name,
    flow.trigger,
    objectProp(opts, "in") ?? objectProp(trigger?.contract, "in"),
    args.scope,
    args.file.path,
  );
  const outSchema =
    schemaProp(opts, "out", args.scope, args.file.path) ??
    exposureSchemaProp(trigger?.contract, "out", args.scope, args.file.path);
  if (outSchema !== undefined) flow.out = outSchema;

  const errors =
    parseErrors(objectProp(opts, "errors")) ?? parseErrors(objectProp(trigger?.contract, "errors"));
  if (errors) flow.errors = errors;

  if (effects) flow.effects = effects;

  const line = lineAt(args.file.source, args.flowCall.start ?? 0);
  flow.source = `${args.file.path}:${line}`;

  if (boolProp(opts, "durable")) {
    flow.durable = true;
    const bare = inferred.bareIrreversible[0];
    if (bare !== undefined) {
      throw new Error(
        `OKE1901: durable flow "${name}" calls fx.${bare} outside fx.step. Wrap fx.fetch and fx.send in fx.step.`,
      );
    }
  }
  assertDecisionPlacement(name, flow, args.scope);
  if (typeof liveFromTrigger === "string") {
    flow.live = liveFromTrigger;
    // Manual live surface — `.live(tableBinding)` on the trigger. Synthesize
    // the internal signal exactly like `store.resource({ live: true })` so
    // the Manifest stays a faithful mirror of what booted, and enforce the
    // same guardrails (PK required; updatedAt / RLS warnings).
    const liveTable = trigger?.liveTable;
    if (liveTable !== undefined) {
      assertLiveGuardrails(args.scope, liveTable, `sql:${liveTable}`);
      args.scope.signals[`oke/live/sql:${liveTable}`] = {
        delivery: "live",
        description: `Live query CDC fan-out for ${liveTable} (synthesized by .live(table))`,
      };
    }
  }
  if (boolProp(opts, "breaking") || boolProp(trigger?.contract, "breaking")) flow.breaking = true;

  const slo = parseSlo(objectProp(opts, "slo"));
  if (slo) flow.slo = slo;

  const stepsFromOpts = stringArrayProp(opts, "steps");
  const steps = stepsFromOpts && stepsFromOpts.length > 0 ? stepsFromOpts : inferred.steps;
  if (steps.length > 0) flow.steps = steps;

  if (boolProp(opts, "nondeterministic") || inferred.nondeterministic) {
    flow.nondeterministic = true;
  }

  const cost = objectProp(opts, "cost");
  if (cost) {
    flow.cost = {
      ...(numberProp(cost, "estimatePerCall") !== undefined
        ? { estimatePerCall: numberProp(cost, "estimatePerCall") }
        : {}),
      ...(numberProp(cost, "budget") !== undefined ? { budget: numberProp(cost, "budget") } : {}),
    };
  } else if (inferred.nondeterministic) {
    // Derive budget from the first ask prompt when present.
    const ask = effects?.asks?.[0];
    if (ask) {
      const promptName = ask.split("@")[0]!;
      const promptBudget = args.scope.ai.prompts?.[promptName]?.budget?.maxCostPerCall;
      if (promptBudget !== undefined) {
        flow.cost = {
          estimatePerCall: Number((promptBudget * 0.55).toFixed(3)),
          budget: promptBudget,
        };
      }
    }
  }

  const pii = stringProp(opts, "pii");
  if (pii === "masked" || pii === "allow" || pii === "denied") {
    flow.pii = pii;
  } else if (inferred.nondeterministic) {
    flow.pii = "masked";
  }
  if (boolProp(opts, "allowPii") === true || pii === "allow") {
    flow.allowPii = true;
    flow.pii = "allow";
  }

  const plane = stringProp(opts, "plane");
  if (plane === "user" || plane === "operator") flow.plane = plane;
  if (boolProp(opts, "tenantScoped") === false) flow.tenantScoped = false;
  else if (boolProp(opts, "tenantScoped") === true) flow.tenantScoped = true;

  if (inferred.cacheIneligible) {
    flow.cache = false;
  } else {
    const cache = (opts && objectProperties(opts).find((p) => propKey(p) === "cache")) as
      | AstNode
      | undefined;
    if (cache) {
      const val = (cache as AstNode & { value?: AstNode }).value;
      if (val?.type === "Literal") {
        const v = (val as Literal).value;
        if (typeof v === "boolean" || typeof v === "string") flow.cache = v;
      }
    }
  }

  const cacheKeys = stringProp(opts, "cacheKeys");
  if (cacheKeys) {
    flow.cacheKeys = cacheKeys;
  } else if (inferred.readsUserId && effects?.reads?.[0]) {
    flow.cacheKeys = `computed:${effects.reads[0]}/userId`;
  }

  const idempotencyOption = parseIdempotencyOption(opts);
  const httpMethod = manifestTrigger?.http?.method;
  const stream = boolProp(opts, "stream") === true;
  const live = typeof liveFromTrigger === "string";
  const canHonor =
    httpMethod !== "GET" && !stream && !live && (inferred.usesRaw || hasMutatingEffects(effects));
  if (idempotencyRequired(idempotencyOption) && !canHonor) {
    throw new Error(
      `flow "${name}" sets idempotency required, but the header would be ignored (read-only, GET, stream, or live).`,
    );
  }
  const ttl = ttlOf(idempotencyOption);
  if (idempotencyTtlMs(ttl) <= 0) {
    throw new Error(`flow "${name}" has an idempotency ttl that is not a duration ("${ttl}").`);
  }
  flow.idempotency = resolveIdempotencyMode(idempotencyOption, canHonor);
  if (inferred.usesRaw) flow.usesRaw = true;

  putFlow(args.scope, name, flow);
}

/**
 * Synthesize a Manifest flow for one-arg `on(http.get(path).live(signal))`.
 *
 * @param onCall - The outer `on(…)` call
 * @param triggerNode - HTTP trigger expression
 * @param file - Source file
 * @param program - Program root (for export-name lookup)
 * @param scope - Project scope
 * @returns True when a live HTTP exposure was registered
 */
function registerLiveHttpMount(
  onCall: CallExpression,
  triggerNode: AstNode,
  file: SourceFile,
  program: AstNode,
  scope: ProjectScope,
): boolean {
  const parsed = parseHttpTrigger(triggerNode, scope, file.path);
  if (typeof parsed?.live !== "string" || parsed.trigger.http === undefined) {
    return false;
  }
  const exportName = enclosingConstName(onCall, program);
  const name =
    nameFromFlowFile(file.path, exportName) ??
    exportName ??
    `flow_${Object.keys(scope.flows).length + 1}`;
  if (exportName) {
    scope.flowExports.set(exportName, name);
    scope.bindings.set(exportName, { kind: "flow", ref: name });
  }
  scope.bindings.set(name, { kind: "flow", ref: name });
  const line = lineAt(file.source, onCall.start ?? 0);
  const flow: Flow = {
    trigger: { http: parsed.trigger.http },
    live: parsed.live,
    effects: { reads: [`signal:${parsed.live}`] },
    source: `${file.path}:${line}`,
  };
  if (parsed.gates && parsed.gates.length > 0) flow.gates = parsed.gates;
  putFlow(scope, name, flow);
  return true;
}

/**
 * `http.resource(path, bag).gate(...).public()` — find the resource call
 * and collect the same chain {@link parseHttpTrigger} reads on a single verb.
 *
 * @param node - First argument to `on(…)`
 * @param scope - Project scope (gate name expansion)
 */
function unwrapResourceMount(
  node: AstNode,
  scope: ProjectScope,
): { httpCall: CallExpression; gates?: string[] } | undefined {
  const chain = flattenMemberCallChain(node);
  let httpCall: CallExpression | undefined;
  const gateNames: string[] = [];
  for (const item of chain) {
    if (item.type === "CallExpression") {
      const c = item as CallExpression;
      const callee = c.callee;
      if (callee.type !== "MemberExpression") continue;
      const member = callee as AstNode & { object: AstNode; property: AstNode };
      const prop = identifierName(member.property);
      const obj = member.object;
      if (obj.type === "Identifier" && identifierName(obj) === "http" && prop === "resource") {
        httpCall = c;
        continue;
      }
      if (prop === "gate") {
        for (const arg of c.arguments) {
          gateNames.push(...gateNamesFromArg(arg, scope));
        }
        continue;
      }
      if (prop === "public") gateNames.push("public");
    }
  }
  if (!httpCall) return undefined;
  return {
    httpCall,
    gates: gateNames.length > 0 ? gateNames : undefined,
  };
}

/**
 * Expand `on(http.resource(path, bag))` into the five CRUD flows.
 *
 * The flows are synthesized at runtime by `store.resource(…)`; statically we
 * register list/create/get/update/remove with their HTTP triggers and the
 * resource's store effects so the Manifest stays complete.
 *
 * @param onCall - The outer `on(…)` call
 * @param triggerNode - `http.resource(…)` expression
 * @param file - Source file
 * @param program - Program root (for export-name lookup)
 * @param scope - Project scope
 */
function registerResourceMount(
  onCall: CallExpression,
  triggerNode: AstNode,
  file: SourceFile,
  program: AstNode,
  scope: ProjectScope,
): void {
  const parsed = unwrapResourceMount(triggerNode, scope);
  if (!parsed) return;
  const { httpCall, gates } = parsed;

  const path = stringArg(httpCall.arguments[0]);
  if (!path) return;

  // bag: `notesR.all()` → resolve `notesR` to its store.resource declaration.
  const bagNode = httpCall.arguments[1];
  let baseName: string | undefined;
  if (bagNode?.type === "CallExpression") {
    const bagCallee = (bagNode as CallExpression).callee;
    if (bagCallee.type === "MemberExpression") {
      baseName = identifierName((bagCallee as AstNode & { object: AstNode }).object);
    }
  } else if (bagNode?.type === "Identifier") {
    baseName = identifierName(bagNode);
  }
  const resource = baseName ? scope.resources.get(baseName) : undefined;

  // Resolve the table's live posture once: an explicit `{ live: false }`
  // opts out, an explicit `{ live: true }` opts in, and an omitted `live`
  // defers to the project-wide `store.live` flag unless the table itself
  // declared `store.schema.live(false)`. The raw option stays on the
  // resource; this pass-2 resolution relies on the fully-populated scope
  // (project flag stamped in pass 1, `schemaTables` regardless of file order).
  const resourceLive =
    resource?.liveOpt !== undefined
      ? resource.liveOpt
      : resource?.tableName !== undefined &&
        scope.store?.live === true &&
        scope.schemaTables.get(resource.tableName)?.live !== false;

  const storeRef: ResourceRef | undefined =
    resource?.storeRef !== undefined ? (resource.storeRef as ResourceRef) : undefined;
  const effects: Effects | undefined = storeRef
    ? { reads: [storeRef], writes: [storeRef] }
    : undefined;
  const idPath = `${path}/:id`;
  const line = lineAt(file.source, onCall.start ?? 0);

  const verbs = [
    { op: "list", method: "GET", p: path, eff: storeRef ? { reads: [storeRef] } : undefined },
    { op: "create", method: "POST", p: path, eff: storeRef ? { writes: [storeRef] } : undefined },
    { op: "get", method: "GET", p: idPath, eff: storeRef ? { reads: [storeRef] } : undefined },
    { op: "update", method: "PATCH", p: idPath, eff: effects },
    {
      op: "remove",
      method: "DELETE",
      p: idPath,
      eff: storeRef ? { writes: [storeRef] } : undefined,
    },
  ] as const;

  for (const v of verbs) {
    // Short op names match `export const list = mounted.list` so Manifest Diff
    // keeps flow identity across a handwritten → store.resource migration.
    const name = v.op;
    const flow: Flow = {
      trigger: { http: { method: v.method as never, path: v.p } },
      ...(v.eff ? { effects: v.eff as Effects } : {}),
      ...(gates && gates.length > 0 ? { gates } : {}),
      ...(resource?.breaking ? { breaking: true } : {}),
      source: `${file.path}:${line}`,
    };
    scope.flows[name] = flow;
    scope.bindings.set(name, { kind: "flow", ref: name });
  }

  // Live query surface — synthesize GET <path>/live + the internal signal
  // exactly like `store.resource({ live: true })` does at runtime so the
  // Manifest stays a faithful mirror of what booted. Gate is the resolved
  // `resourceLive` (explicit opt-in/opt-out, else the project-wide
  // `store.live` flag minus the table's `live: false` opt-out). Requires a
  // statically known table name; runtime `resolveTableName` throws for
  // anything else, so an unresolvable table never boots a live surface either.
  if (resourceLive === true && resource !== undefined) {
    const tableName = resource.tableName;
    if (tableName !== undefined) {
      const resourceStoreRef = resource.storeRef;
      assertLiveGuardrails(scope, tableName, resourceStoreRef);
      const signalName = `oke/live/sql:${tableName}`;
      scope.signals[signalName] = {
        delivery: "live",
        description: `Live query CDC fan-out for ${tableName} (synthesized by store.resource live)`,
      };
      const flowName = `_live_${tableName}`;
      scope.flows[flowName] = {
        trigger: { http: { method: "GET", path: `${path}/live` } },
        effects: {
          reads: [
            (resourceStoreRef ?? sqlTableRef(tableName)) as ResourceRef,
            `signal:${signalName}` as ResourceRef,
          ],
        },
        ...(gates && gates.length > 0 ? { gates } : {}),
        ...(resource.breaking ? { breaking: true } : {}),
        source: `${file.path}:${line}`,
      };
      scope.bindings.set(flowName, { kind: "flow", ref: flowName });
    }
  }

  const exportName = enclosingConstName(onCall, program);
  if (exportName) {
    scope.bindings.set(exportName, { kind: "flow", ref: baseName ?? exportName });
  }
}

/**
 * Expand `bindNamedTableCrud` / `bindCrud({ unit, path, table })` into the
 * five CRUD flows. The helper builds `flow(\`${unit}.list\`)` at runtime;
 * statically we register the same names + inferred table effects so
 * docker/prod can stamp tokens without a hand-declared `effects` object.
 *
 * @param call - The `bindNamedTableCrud` / `bindCrud(…)` call
 * @param file - Source file
 * @param scope - Project scope
 */
function registerNamedTableCrud(call: CallExpression, file: SourceFile, scope: ProjectScope): void {
  const opts = objectArg(call.arguments[0]);
  if (!opts) return;
  const unit = stringProp(opts, "unit");
  const path = stringProp(opts, "path");
  if (!unit || !path) return;

  const tableId = identifierName(objectProp(opts, "table"));
  const tableBinding = tableId ? scope.bindings.get(tableId) : undefined;
  const tableName = tableBinding?.kind === "table" ? tableBinding.ref : tableId;
  const storeRef: ResourceRef | undefined = tableName ? sqlTableRef(tableName) : undefined;
  const both: Effects | undefined = storeRef
    ? { reads: [storeRef], writes: [storeRef] }
    : undefined;
  const idPath = `${path}/:id`;
  const line = lineAt(file.source, call.start ?? 0);
  const skipCreate = boolProp(opts, "skipCreate") === true;
  const ctx = schemaExpandContext(scope, file.path);
  const createIn = jsonSchemaFromAst(objectProp(opts, "createIn"), ctx);
  const itemOut = jsonSchemaFromAst(objectProp(opts, "out"), ctx);
  const updateIn = jsonSchemaFromAst(objectProp(opts, "updateIn"), ctx) ?? createIn;
  const idSchema: JsonSchema = {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
  };
  const okSchema: JsonSchema = {
    type: "object",
    properties: { ok: { const: true, type: "boolean" } },
    required: ["ok"],
  };

  const verbs: readonly {
    readonly op: string;
    readonly method: string;
    readonly p: string;
    readonly eff: Effects | undefined;
    readonly in?: JsonSchema;
    readonly out?: JsonSchema;
  }[] = [
    {
      op: "list",
      method: "GET",
      p: path,
      eff: storeRef ? { reads: [storeRef] } : undefined,
      in: defaultListInSchema(),
      ...(itemOut ? { out: { type: "array", items: itemOut } } : {}),
    },
    ...(skipCreate
      ? []
      : [
          {
            op: "create",
            method: "POST",
            p: path,
            eff: storeRef ? { writes: [storeRef] } : undefined,
            ...(createIn ? { in: createIn } : {}),
            out: idSchema,
          },
        ]),
    {
      op: "get",
      method: "GET",
      p: idPath,
      eff: storeRef ? { reads: [storeRef] } : undefined,
      in: idSchema,
      ...(itemOut ? { out: itemOut } : {}),
    },
    {
      op: "update",
      method: "PATCH",
      p: idPath,
      eff: both,
      in: updateIn ? mergeIdIntoSchema(updateIn) : idSchema,
      out: idSchema,
    },
    {
      op: "delete",
      method: "DELETE",
      p: idPath,
      eff: storeRef ? { reads: [storeRef], writes: [storeRef] } : undefined,
      in: idSchema,
      out: okSchema,
    },
  ];

  for (const v of verbs) {
    const name = `${unit}.${v.op}`;
    const flow: Flow = {
      trigger: { http: { method: v.method as never, path: v.p } },
      ...(v.eff ? { effects: v.eff as Effects } : {}),
      ...(v.in !== undefined ? { in: v.in } : {}),
      ...(v.out !== undefined ? { out: v.out } : {}),
      source: `${file.path}:${line}`,
    };
    scope.flows[name] = flow;
    scope.bindings.set(name, { kind: "flow", ref: name });
  }
}

interface ParsedTrigger {
  trigger: Trigger;
  gates?: string[];
  /** Live signal name from `.live(signal)` / `http.live(signal)` / `.live(table)`. */
  live?: string;
  /** Physical table name when `.live(tableBinding)` — manual live surface. */
  liveTable?: string;
  /** Invoke contract bag authored on `http.*` / `mcp.tool`. */
  contract?: AstNode;
}

const CLOCK_HELPER_PROPS = new Set([
  "every",
  "cron",
  "daily",
  "hourly",
  "weekly",
  "monthly",
  "perTenant",
]);

const SIGNAL_HELPER_PROPS = new Set(["once", "broadcast", "live"]);

/**
 * Record a Flow into the extract scope, failing on a duplicate Manifest key.
 *
 * @param scope - Project scope
 * @param name - Manifest flow id
 * @param flow - Flow entry
 */
function putFlow(scope: ProjectScope, name: string, flow: Flow): void {
  if (scope.flows[name]) {
    throw new Error(
      `extract: duplicate flow name "${name}". Give at least one Flow an explicit flow("…") or a distinct tree export.`,
    );
  }
  scope.flows[name] = flow;
}

/**
 * Refuse two different Flow names bound to the same `signal.once`.
 *
 * Horizontal replicas of one Flow are a single `on()` in source — this only
 * fires when the Manifest itself lists two or more Flow names on that signal.
 * `signal.broadcast` / `signal.live` bindings are unrestricted.
 *
 * @param scope - Project scope after flow collection
 */
function assertOnceSignalSingleFlow(scope: ProjectScope): void {
  const once = new Map<string, string>();
  for (const [name, flow] of Object.entries(scope.flows)) {
    const s = flow.trigger?.signal;
    if (!s || scope.signals[s]?.delivery !== "once") continue;
    const prev = once.get(s);
    if (prev) {
      throw new Error(
        `OKE1071: once signal "${s}" bound to ${prev}, ${name}. Use signal.broadcast.`,
      );
    }
    once.set(s, name);
  }
}

/**
 * True when the parsed trigger is a Signal or Clock (cron / every).
 *
 * @param parsed - Parsed `on()` trigger
 */
function isSignalOrClockTrigger(parsed: ParsedTrigger | undefined): boolean {
  const t = parsed?.trigger;
  return Boolean(t && (t.signal || t.cron || t.every));
}

/**
 * Stable Signal / Clock name on `on()`'s first argument, when one exists.
 * HTTP has no inherent name of this kind — returns undefined.
 *
 * Used only for **OKE1072** diagnostics — never as a Flow name.
 *
 * @param node - Trigger AST
 * @param scope - Project scope
 */
function elementTriggerName(node: AstNode | undefined, scope: ProjectScope): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier") {
    const id = (node as Identifier).name;
    const binding = scope.bindings.get(id);
    if (binding?.kind === "signal" || binding?.kind === "clock") return binding.ref;
    if (scope.signals[id] || scope.clocks[id]) return id;
    return undefined;
  }
  if (node.type !== "CallExpression") return undefined;
  const call = node as CallExpression;
  const callee = call.callee;
  if (identifierName(callee) === "clock") {
    return stringArg(call.arguments[0]);
  }
  if (callee.type !== "MemberExpression") return undefined;
  const member = callee as AstNode & { object: AstNode; property: AstNode };
  const obj = identifierName(member.object);
  const prop = identifierName(member.property);
  if (!obj || !prop) return undefined;
  if (obj === "signal" && SIGNAL_HELPER_PROPS.has(prop)) {
    return stringArg(call.arguments[0]);
  }
  if (obj === "clock" && CLOCK_HELPER_PROPS.has(prop)) {
    return stringArg(call.arguments[0]);
  }
  return undefined;
}

/**
 * Fail loud when a Signal / Clock consumer has no explicit or tree-derived name.
 * HTTP still falls through to the generic `flow_*` placeholder (OKE1045 at boot).
 *
 * @param triggerNode - Trigger AST
 * @param scope - Project scope
 * @param parsed - Parsed trigger
 * @returns Never for Signal / Clock; `undefined` otherwise
 */
function unnamedElementFlowName(
  triggerNode: AstNode | undefined,
  scope: ProjectScope,
  parsed: ParsedTrigger | undefined,
): undefined {
  if (!isSignalOrClockTrigger(parsed)) return undefined;
  const triggerName = elementTriggerName(triggerNode, scope);
  const kind = parsed?.trigger?.signal ? "signal" : "clock";
  const target = triggerName ? `${kind} "${triggerName}"` : kind;
  throw new Error(
    `OKE1072: nameless flow({ do }) bound to ${target}. Use flow("unit.export", { do }) or export it from a src/flows/<unit>/ file so the tree can stamp unit.export.`,
  );
}

/**
 * Inline `signal.once(…)` / `clock.every(…)` as `on()`'s first argument.
 *
 * @param call - Call expression
 * @param scope - Project scope
 */
function parseInlineSignalOrClockTrigger(
  call: CallExpression,
  scope: ProjectScope,
): ParsedTrigger | undefined {
  const callee = call.callee;
  if (callee.type !== "MemberExpression") return undefined;
  const member = callee as AstNode & { object: AstNode; property: AstNode };
  const obj = identifierName(member.object);
  const prop = identifierName(member.property);
  if (!obj || !prop) return undefined;
  if (obj === "signal" && SIGNAL_HELPER_PROPS.has(prop)) {
    const signalName = stringArg(call.arguments[0]);
    if (signalName) return { trigger: { signal: signalName } };
    return undefined;
  }
  if (obj === "clock" && CLOCK_HELPER_PROPS.has(prop)) {
    const clockName = stringArg(call.arguments[0]);
    if (!clockName) return undefined;
    const clockDef = scope.clocks[clockName];
    if (clockDef?.cron) return { trigger: { cron: clockDef.cron } };
    if (clockDef?.every) return { trigger: { every: clockDef.every } };
    return { trigger: { cron: clockName } };
  }
  return undefined;
}

function parseTrigger(
  node: AstNode,
  scope: ProjectScope,
  filePath?: string,
): ParsedTrigger | undefined {
  if (node.type === "CallExpression") {
    const call = node as CallExpression;
    const name = identifierName(call.callee);
    if (name === "clock") {
      const clockName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      const cron = stringProp(opts, "cron");
      const every = stringProp(opts, "every");
      if (cron) return { trigger: { cron } };
      if (every) return { trigger: { every } };
      if (clockName) {
        const clockDef = scope.clocks[clockName];
        if (clockDef?.cron) return { trigger: { cron: clockDef.cron } };
        if (clockDef?.every) return { trigger: { every: clockDef.every } };
        return { trigger: { cron: clockName } };
      }
    }
    if (name === "internal") {
      return { trigger: {} };
    }

    // mcp.tool("bookings.create").gate(...) / mcp.tool(name)
    const mcpTool = parseMcpTrigger(call, scope);
    if (mcpTool) return mcpTool;

    // http.post("/x").gate(...) / http.get("/x").live(signal) / http.live(signal)
    const http = parseHttpTrigger(call, scope, filePath);
    if (http) return http;

    // db.table(orders).changed(...) / <storeName>.table(orders).changed(...)
    const cdc = parseCdcTrigger(call, scope);
    if (cdc) return { trigger: { cdc } };

    const inline = parseInlineSignalOrClockTrigger(call, scope);
    if (inline) return inline;
  }

  if (node.type === "MemberExpression") {
    const http = parseHttpTrigger(node, scope, filePath);
    if (http) return http;
    const mcp = parseMcpTrigger(node, scope);
    if (mcp) return mcp;
  }

  if (node.type === "Identifier") {
    const id = (node as Identifier).name;
    if (id === "internal") return { trigger: {} };
    const binding = scope.bindings.get(id);
    if (binding?.kind === "clock") {
      const clockDef = scope.clocks[binding.ref];
      if (clockDef?.cron) return { trigger: { cron: clockDef.cron } };
      if (clockDef?.every) return { trigger: { every: clockDef.every } };
      return { trigger: { cron: binding.ref } };
    }
    if (scope.clocks[id]) {
      const clockDef = scope.clocks[id];
      if (clockDef?.cron) return { trigger: { cron: clockDef.cron } };
      if (clockDef?.every) return { trigger: { every: clockDef.every } };
      return { trigger: { cron: id } };
    }
    if (binding?.kind === "signal") {
      return { trigger: { signal: binding.ref } };
    }
    if (scope.signals[id]) return { trigger: { signal: id } };
    return { trigger: { signal: id } };
  }

  return undefined;
}

function resolveSignalName(node: AstNode | undefined, scope: ProjectScope): string | undefined {
  const lit = stringArg(node);
  if (lit) return lit;
  const id = identifierName(node);
  if (!id) return undefined;
  const binding = scope.bindings.get(id);
  if (binding?.kind === "signal") return binding.ref;
  if (scope.signals[id]) return id;
  return id;
}

/**
 * Resolve a `.live(tableBinding)` argument — a `store.schema.table(...)`
 * (or `table(...)`) binding — to the internal live-signal name
 * `oke/live/sql:<table>`. Returns `undefined` for anything that is not a
 * table binding (signal handles resolve through {@link resolveSignalName}).
 */
function resolveLiveTableName(node: AstNode | undefined, scope: ProjectScope): string | undefined {
  const id = identifierName(node);
  if (!id) return undefined;
  const binding = scope.bindings.get(id);
  return binding?.kind === "table" ? binding.ref : undefined;
}

function parseHttpTrigger(
  leaf: AstNode,
  scope: ProjectScope,
  filePath?: string,
): ParsedTrigger | undefined {
  // Walk: http.METHOD(path).gate(...).live(signal) / http.live(signal) / .public()
  const chain = flattenMemberCallChain(leaf);
  let method: string | undefined;
  let path: string | undefined;
  let live: string | undefined;
  /** Table name when `.live(tableBinding)` — a manual live query surface. */
  let liveTable: string | undefined;
  let contract: AstNode | undefined;
  const gateNames: string[] = [];

  for (const node of chain) {
    if (node.type === "CallExpression") {
      const c = node as CallExpression;
      const callee = c.callee;
      if (callee.type !== "MemberExpression") continue;
      const member = callee as AstNode & { object: AstNode; property: AstNode };
      const prop = identifierName(member.property);
      const obj = member.object;

      if (obj.type === "Identifier" && (obj as Identifier).name === "http" && prop) {
        if (prop === "live") {
          method = "GET";
          const tableName = resolveLiveTableName(c.arguments[0], scope);
          const signalName =
            tableName !== undefined
              ? `oke/live/sql:${tableName}`
              : resolveSignalName(c.arguments[0], scope);
          if (signalName) {
            live = signalName;
            if (tableName !== undefined) liveTable = tableName;
            // Keep any explicit GET path chained so far (e.g.
            // `http.get("/tasks/live").live(tasks)`); only synthesize the
            // firehose path for the bare `http.live(signal)` form.
            if (path === undefined) {
              path = `/_oke/live/${encodeURIComponent(signalName)}`;
            }
          }
          continue;
        }
        method = prop.toUpperCase();
        const pathArg = c.arguments[0];
        const contractArg = c.arguments[1];
        if (stringArg(pathArg) !== undefined) {
          path = stringArg(pathArg);
          if (isBoundaryContractObject(contractArg)) contract = contractArg;
        } else if (isBoundaryContractObject(pathArg)) {
          contract = pathArg;
        }
        continue;
      }

      if (prop === "gate") {
        for (const arg of c.arguments) {
          gateNames.push(...gateNamesFromArg(arg, scope));
        }
        continue;
      }

      if (prop === "public") gateNames.push("public");
      if (prop === "live") {
        const tableName = resolveLiveTableName(c.arguments[0], scope);
        const signalName =
          tableName !== undefined
            ? `oke/live/sql:${tableName}`
            : resolveSignalName(c.arguments[0], scope);
        if (signalName) {
          live = signalName;
          if (tableName !== undefined) liveTable = tableName;
        }
      }
    }
  }

  if (!method) return undefined;
  if (!path) {
    path = filePath ? pathFromFlowFile(filePath) : undefined;
  }
  if (!path) return undefined;

  const httpMethods = [
    "GET",
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "HEAD",
    "OPTIONS",
    "QUERY",
  ] as const;
  if (!(httpMethods as readonly string[]).includes(method)) return undefined;

  return {
    trigger: {
      http: {
        method: method as (typeof httpMethods)[number],
        path,
      },
    },
    gates: gateNames.length > 0 ? gateNames : undefined,
    ...(live !== undefined ? { live } : {}),
    ...(liveTable !== undefined ? { liveTable } : {}),
    ...(contract !== undefined ? { contract } : {}),
  };
}

function parseCdcTrigger(call: CallExpression, scope?: ProjectScope): Trigger["cdc"] | undefined {
  // *.changed("col") or *.changed()
  const callee = call.callee;
  if (callee.type !== "MemberExpression") return undefined;
  const member = callee as AstNode & { object: AstNode; property: AstNode };
  if (identifierName(member.property) !== "changed") return undefined;

  const column = stringArg(call.arguments[0]);
  // object is db.table(orders) or <storeName>.table(orders)
  const obj = member.object;
  if (obj.type === "CallExpression") {
    const inner = obj as CallExpression;
    const innerCallee = inner.callee;
    if (
      innerCallee.type === "MemberExpression" &&
      identifierName((innerCallee as AstNode & { property: AstNode }).property) === "table"
    ) {
      const argId = identifierName(inner.arguments[0]);
      const resolvedName = argId
        ? scope?.bindings.get(argId)?.kind === "table"
          ? scope.bindings.get(argId)?.ref
          : argId
        : undefined;
      const tableName = stringArg(inner.arguments[0]) ?? resolvedName;
      if (!tableName) return undefined;
      return column ? { table: tableName, column } : { table: tableName };
    }
  }
  return undefined;
}

function stripTriggerExtras(trigger: Trigger): Trigger {
  return trigger;
}

/**
 * `mcp.tool("name").gate(...)` — per-flow MCP tool opt-in. The Manifest
 * records `trigger.mcp: { name }` plus any chained gates; absence of the
 * trigger means the flow is not an MCP tool.
 */
function parseMcpTrigger(leaf: AstNode, scope: ProjectScope): ParsedTrigger | undefined {
  const chain = flattenMemberCallChain(leaf);
  let toolName: string | undefined;
  let contract: AstNode | undefined;
  const gateNames: string[] = [];

  for (const node of chain) {
    if (node.type !== "CallExpression") continue;
    const c = node as CallExpression;
    const callee = c.callee;
    if (callee.type !== "MemberExpression") continue;
    const member = callee as AstNode & { object: AstNode; property: AstNode };
    const prop = identifierName(member.property);
    if (
      prop === "tool" &&
      member.object.type === "Identifier" &&
      (member.object as Identifier).name === "mcp"
    ) {
      toolName = stringArg(c.arguments[0]);
      if (isBoundaryContractObject(c.arguments[1])) contract = c.arguments[1];
      continue;
    }
    if (prop === "gate") {
      for (const arg of c.arguments) {
        gateNames.push(...gateNamesFromArg(arg, scope));
      }
    }
  }

  if (!toolName) return undefined;
  return {
    trigger: { mcp: { name: toolName } },
    gates: gateNames.length > 0 ? gateNames : undefined,
    ...(contract !== undefined ? { contract } : {}),
  };
}

function parseEffectsObject(node: AstNode | undefined): Effects | undefined {
  if (!node) return undefined;
  const effects: Effects = {};
  const reads = stringArrayProp(node, "reads");
  const writes = stringArrayProp(node, "writes");
  const emits = stringArrayProp(node, "emits");
  const sends = stringArrayProp(node, "sends");
  const asks = stringArrayProp(node, "asks");
  const embeds = stringArrayProp(node, "embeds");
  const secrets = stringArrayProp(node, "secrets");
  const calls = stringArrayProp(node, "calls");
  const fetches = stringArrayProp(node, "fetches");
  const decides = stringArrayProp(node, "decides");
  if (reads) effects.reads = reads as Effects["reads"];
  if (writes) effects.writes = writes as Effects["writes"];
  if (emits) effects.emits = emits;
  if (sends) effects.sends = sends;
  if (asks) effects.asks = asks;
  if (embeds) effects.embeds = embeds;
  if (secrets) effects.secrets = secrets;
  if (calls) effects.calls = calls;
  if (fetches) effects.fetches = fetches;
  if (decides) effects.decides = decides;
  return effects;
}

function parseErrors(node: AstNode | undefined): Flow["errors"] | undefined {
  if (!node) return undefined;
  if (node.type === "ObjectExpression") {
    const names: string[] = [];
    for (const prop of objectProperties(node)) {
      const key = propKey(prop);
      if (key) names.push(key);
    }
    return names.length > 0 ? names : undefined;
  }
  if (node.type === "ArrayExpression") {
    const els = (node as AstNode & { elements?: AstNode[] }).elements ?? [];
    const names = els
      .map((el) => stringArg(el) ?? identifierName(el))
      .filter((x): x is string => typeof x === "string");
    return names.length > 0 ? names : undefined;
  }
  return undefined;
}

function parseSlo(node: AstNode | undefined): Slo | undefined {
  if (!node) return undefined;
  const availability = stringProp(node, "availability");
  const latencyObj = objectProp(node, "latency");
  const latency: Record<string, string> = {};
  if (latencyObj) {
    for (const prop of objectProperties(latencyObj)) {
      const key = propKey(prop);
      const val = stringArg((prop as AstNode & { value?: AstNode }).value);
      if (key && val) latency[key] = val;
    }
  }
  if (!availability && Object.keys(latency).length === 0) return undefined;
  return {
    ...(availability ? { availability } : {}),
    ...(Object.keys(latency).length > 0 ? { latency } : {}),
  };
}

function recordConstInit(scope: ProjectScope, filePath: string, name: string, node: AstNode): void {
  const byFile = scope.constInitsByFile.get(filePath) ?? new Map<string, AstNode>();
  byFile.set(name, node);
  scope.constInitsByFile.set(filePath, byFile);
  const existing = scope.uniqueConstInits.get(name);
  if (existing === undefined) {
    scope.uniqueConstInits.set(name, { node, file: filePath });
    return;
  }
  if (existing.file !== filePath) {
    scope.uniqueConstInits.delete(name);
  }
}

function schemaExpandContext(scope: ProjectScope, filePath: string): SchemaExpandContext {
  return {
    filePath,
    resolveConst: (name, fromFile) => {
      const local = scope.constInitsByFile.get(fromFile)?.get(name);
      if (local) return { node: local, file: fromFile };
      return scope.uniqueConstInits.get(name);
    },
    bindings: scope.bindings,
    tableColumns: (name) => scope.schemaTables.get(name)?.columns,
    ...(scope.validators
      ? {
          validators: (node, file) => {
            const hit = scope.validators!.resolve(node, file);
            if (hit?.kind === "unresolved") warnValidator(scope, file, node, hit.reason);
            return hit;
          },
        }
      : {}),
  };
}

/** One warning per expression: `in` / `out` from `validators(app)` the Manifest cannot read. */
function warnValidator(scope: ProjectScope, file: string, node: AstNode, reason: string): void {
  const key = `${file}:${String(node.start ?? "")}`;
  if (scope.validatorWarned.has(key)) return;
  scope.validatorWarned.add(key);
  console.warn(
    `[oke extract] warn: ${file}: a contract built from validators(app) stays "…" in the Manifest: ${reason}.`,
  );
}

/**
 * `oke build` check: an HTTP route's `:params` and the path fields its `in` route
 * shape reads agree (OKE1903). Needs only the source of the shape call, so a route
 * whose Manifest `in` stays `"…"` is checked all the same.
 */
function assertRouteShapePath(
  flowName: string,
  trigger: Flow["trigger"],
  inNode: AstNode | undefined,
  scope: ProjectScope,
  filePath: string,
): void {
  const http = trigger !== undefined && "http" in trigger ? trigger.http : undefined;
  if (http === undefined || inNode === undefined || scope.validators === undefined) return;
  const hit = scope.validators.resolve(inNode, filePath);
  if (hit === undefined) return;
  const route = hit.kind === "schema" || hit.kind === "unresolved" ? hit.route : undefined;
  const shape: RouteShapeKind | undefined =
    route !== undefined
      ? route.path === undefined
        ? undefined
        : { kind: "route", path: route.path }
      : hit.kind === "schema" && hit.shape !== "route"
        ? { kind: "body" }
        : undefined;
  if (shape === undefined) return;
  const message = checkRoutePath(
    {
      method: http.method,
      path: http.path,
      ...(route
        ? { table: route.receiver, form: route.form }
        : hit.kind === "schema" && hit.receiver !== undefined
          ? { table: hit.receiver }
          : {}),
    },
    shape,
  );
  if (message !== undefined) throw new Error(`${message} (flow "${flowName}")`);
}

function mergeIdIntoSchema(schema: JsonSchema): JsonSchema {
  if (typeof schema === "string") {
    return {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    };
  }
  const properties = {
    ...((schema.properties as Record<string, unknown> | undefined) ?? {}),
    id: { type: "string" },
  };
  const required = [
    ...new Set([...(Array.isArray(schema.required) ? (schema.required as string[]) : []), "id"]),
  ];
  return { ...schema, type: "object", properties, required };
}

function schemaProp(
  obj: AstNode | undefined,
  key: string,
  scope: ProjectScope,
  filePath: string,
): JsonSchema | undefined {
  const node = objectProp(obj, key);
  if (!node) return undefined;
  const expanded = jsonSchemaFromAst(node, schemaExpandContext(scope, filePath));
  if (expanded) return expanded;
  // Identifier / member / call that we could not expand — spec excerpt placeholder.
  if (
    node.type === "Identifier" ||
    node.type === "MemberExpression" ||
    node.type === "CallExpression"
  ) {
    return "…";
  }
  const lit = stringArg(node);
  if (lit) return lit;
  return "…";
}

/** Read invoke contract fields from an exposure bag (`http.*` / `mcp.tool`). */
function exposureSchemaProp(
  contract: AstNode | undefined,
  key: string,
  scope: ProjectScope,
  filePath: string,
): JsonSchema | undefined {
  return schemaProp(contract, key, scope, filePath);
}

/** True when an AST node looks like a {@link BoundaryContract} bag (not a path). */
function isBoundaryContractObject(node: AstNode | undefined): node is AstNode {
  if (!node || node.type !== "ObjectExpression") return false;
  for (const prop of objectProperties(node)) {
    const key = propKey(prop);
    if (key === "in" || key === "out" || key === "errors" || key === "breaking") return true;
  }
  return false;
}

// ── AST helpers ────────────────────────────────────────────────────────────

/** Leaf-to-root walk of `http.get("/x").public().live(signal)`. */
function flattenMemberCallChain(leaf: AstNode): AstNode[] {
  const chain: AstNode[] = [];
  let current: AstNode = leaf;
  while (true) {
    if (current.type === "CallExpression") {
      chain.unshift(current);
      const callee = (current as CallExpression).callee;
      if (callee.type === "MemberExpression") {
        current = (callee as AstNode & { object: AstNode }).object;
        continue;
      }
      break;
    }
    if (current.type === "MemberExpression") {
      chain.unshift(current);
      current = (current as AstNode & { object: AstNode }).object;
      continue;
    }
    break;
  }
  return chain;
}

function unwrapTsExpr(node: AstNode): AstNode {
  if (node.type === "TSAsExpression" || node.type === "TSTypeAssertion") {
    const expr = (node as AstNode & { expression?: AstNode }).expression;
    if (expr) return unwrapTsExpr(expr);
  }
  return node;
}

function arrayMemberNames(node: AstNode): string[] {
  const elements = (node as AstNode & { elements?: readonly (AstNode | null)[] }).elements ?? [];
  const names: string[] = [];
  for (const el of elements) {
    if (!el) continue;
    const id = identifierName(unwrapTsExpr(el));
    if (id) names.push(id);
  }
  return names;
}

function expandGateNames(
  members: readonly string[],
  scope: ProjectScope,
  seen: Set<string>,
): string[] {
  const out: string[] = [];
  for (const member of members) {
    if (seen.has(member)) continue;
    seen.add(member);
    const nested = scope.gateAllIds.get(member);
    if (nested) {
      out.push(...expandGateNames(nested, scope, seen));
      continue;
    }
    out.push(scope.gateIds.get(member) ?? member);
  }
  return out;
}

function gateNamesFromArg(arg: AstNode, scope: ProjectScope): string[] {
  if (arg.type === "SpreadElement") {
    const inner = (arg as AstNode & { argument?: AstNode }).argument;
    if (!inner) return [];
    return gateNamesFromArg(unwrapTsExpr(inner), scope);
  }
  const unwrapped = unwrapTsExpr(arg);
  if (unwrapped.type === "ArrayExpression") {
    return expandGateNames(arrayMemberNames(unwrapped), scope, new Set());
  }
  if (unwrapped.type === "MemberExpression") {
    const member = unwrapped as AstNode & { object: AstNode; property: AstNode };
    if (identifierName(member.object) === "gate" && identifierName(member.property) === "public") {
      return ["public"];
    }
  }
  const id = identifierName(unwrapped);
  if (!id) return [];
  return expandGateNames([id], scope, new Set());
}

function enclosingConstName(call: CallExpression, program: AstNode): string | undefined {
  const targetStart = call.start;
  if (targetStart === undefined) return undefined;
  let found: string | undefined;
  walk(program, (node) => {
    if (found) return;
    if (node.type !== "VariableDeclarator") return;
    const id = (node as AstNode & { id?: AstNode }).id;
    const init = (node as AstNode & { init?: AstNode }).init;
    if (!id || !init) return;
    const name = identifierName(id);
    if (!name) return;
    if (containsOffset(init, targetStart)) found = name;
  });
  return found;
}

function containsOffset(root: AstNode, start: number): boolean {
  let found = false;
  walk(root, (node) => {
    if (node.start === start) found = true;
  });
  return found;
}

function isInterpolatedTemplate(node: AstNode | undefined): boolean {
  if (!node || node.type !== "TemplateLiteral") return false;
  const exprs = (node as AstNode & { expressions?: readonly AstNode[] }).expressions;
  return (exprs?.length ?? 0) > 0;
}

function objectArg(node: AstNode | undefined): AstNode | undefined {
  if (!node) return undefined;
  if (node.type === "ObjectExpression") return node;
  return undefined;
}

/** Shared helper options (`timezone` is runtime-only — Manifest Clock has no zone field). */
function clockHelperOptsFromAst(opts: AstNode | undefined): {
  readonly overridable?: boolean;
  readonly description?: string;
  readonly perTenant?: boolean;
} {
  return {
    ...(boolProp(opts, "overridable") !== undefined
      ? { overridable: boolProp(opts, "overridable") }
      : {}),
    ...(stringProp(opts, "description") ? { description: stringProp(opts, "description") } : {}),
    ...(boolProp(opts, "perTenant") === true ? { perTenant: true } : {}),
  };
}

/**
 * Record a clock into the extract scope + binding map.
 *
 * @param scope - Project scope
 * @param program - AST program
 * @param call - Declaration call
 * @param name - Clock name
 * @param entry - Partial Manifest clock
 */
function recordClockDecl(
  scope: ProjectScope,
  program: AstNode,
  call: CallExpression,
  name: string,
  entry: Clock,
): void {
  scope.clocks[name] = entry;
  const bindingName = enclosingConstName(call, program);
  if (bindingName) {
    scope.bindings.set(bindingName, {
      kind: "clock",
      ref: name,
    });
  }
}

/**
 * Read a structured cron field from an AST node (literal or array of literals).
 *
 * @param node - Property value
 */
function cronFieldFromAst(node: AstNode | undefined): CronField | undefined {
  if (!node) return undefined;
  if (node.type === "Literal") {
    const v = (node as Literal).value;
    if (typeof v === "number" || typeof v === "string") return v;
    return undefined;
  }
  if (node.type === "ArrayExpression") {
    const els = (node as AstNode & { elements?: AstNode[] }).elements ?? [];
    const out: Array<number | string> = [];
    for (const el of els) {
      if (!el || el.type !== "Literal") return undefined;
      const v = (el as Literal).value;
      if (typeof v !== "number" && typeof v !== "string") return undefined;
      out.push(v);
    }
    return out;
  }
  return undefined;
}

/**
 * Build a cron expression from a structured fields object literal.
 *
 * @param obj - ObjectExpression with CronFields keys
 */
function cronExpressionFromFieldsAst(obj: AstNode): string | undefined {
  const fields: {
    minute?: CronField;
    hour?: CronField;
    dayOfMonth?: CronField;
    month?: CronField;
    dayOfWeek?: CronField;
    at?: string;
  } = {};
  const minute = cronFieldFromAst(objectProp(obj, "minute"));
  const hour = cronFieldFromAst(objectProp(obj, "hour"));
  const dayOfMonth = cronFieldFromAst(objectProp(obj, "dayOfMonth"));
  const month = cronFieldFromAst(objectProp(obj, "month"));
  const dayOfWeek = cronFieldFromAst(objectProp(obj, "dayOfWeek"));
  const at = stringProp(obj, "at");
  if (minute !== undefined) fields.minute = minute;
  if (hour !== undefined) fields.hour = hour;
  if (dayOfMonth !== undefined) fields.dayOfMonth = dayOfMonth;
  if (month !== undefined) fields.month = month;
  if (dayOfWeek !== undefined) fields.dayOfWeek = dayOfWeek;
  if (at !== undefined) fields.at = at;
  try {
    return buildCronExpression(fields);
  } catch {
    return undefined;
  }
}

/**
 * Compile a preset helper (`daily` / `hourly` / `weekly` / `monthly`) to cron.
 *
 * @param prop - Helper name
 * @param opts - Options object literal
 */
function cronFromPresetHelper(
  prop: "daily" | "hourly" | "weekly" | "monthly",
  opts: AstNode | undefined,
): string | undefined {
  try {
    if (prop === "daily") {
      return buildCronExpression({ at: stringProp(opts, "at") ?? "00:00" });
    }
    if (prop === "hourly") {
      const minute = numberProp(opts, "minute") ?? 0;
      return buildCronExpression({ minute });
    }
    if (prop === "weekly") {
      const on = cronFieldFromAst(objectProp(opts, "on"));
      if (on === undefined) return undefined;
      return buildCronExpression({
        at: stringProp(opts, "at") ?? "00:00",
        dayOfWeek: on,
      });
    }
    const on = cronFieldFromAst(objectProp(opts, "on"));
    if (on === undefined) return undefined;
    return buildCronExpression({
      at: stringProp(opts, "at") ?? "00:00",
      dayOfMonth: on,
    });
  } catch {
    return undefined;
  }
}

/**
 * `flow("name", { do })` / `call("name", { do })` options live in arg1;
 * `flow({ do })` in arg0.
 *
 * @param flowCall - `flow(...)` / `call(...)` AST node
 */
function flowOptionsArg(flowCall: CallExpression): AstNode | undefined {
  const named = objectArg(flowCall.arguments[1]);
  if (named) return named;
  if (stringArg(flowCall.arguments[0]) !== undefined) return undefined;
  if (isInterpolatedTemplate(flowCall.arguments[0])) return undefined;
  return objectArg(flowCall.arguments[0]);
}

function objectProp(obj: AstNode | undefined, key: string): AstNode | undefined {
  if (!obj || obj.type !== "ObjectExpression") return undefined;
  for (const prop of objectProperties(obj)) {
    if (propKey(prop) === key) {
      return (prop as AstNode & { value?: AstNode }).value;
    }
  }
  return undefined;
}

function objectProperties(obj: AstNode): AstNode[] {
  return ((obj as AstNode & { properties?: AstNode[] }).properties ?? []).filter(
    (p) => p.type === "Property" || p.type === "ObjectProperty",
  );
}

function propKey(prop: AstNode): string | undefined {
  const key = (prop as AstNode & { key?: AstNode }).key;
  if (!key) return undefined;
  if (key.type === "Identifier") return (key as Identifier).name;
  if (key.type === "Literal" && typeof (key as Literal).value === "string") {
    return (key as Literal).value as string;
  }
  return undefined;
}

function stringProp(obj: AstNode | undefined, key: string): string | undefined {
  return stringArg(objectProp(obj, key));
}

function numberProp(obj: AstNode | undefined, key: string): number | undefined {
  const node = objectProp(obj, key);
  if (!node || node.type !== "Literal") return undefined;
  const v = (node as Literal).value;
  return typeof v === "number" ? v : undefined;
}

function parseIdempotencyOption(opts: AstNode | undefined): FlowIdempotencyOption | undefined {
  const node = objectProp(opts, "idempotency");
  if (!node) return undefined;
  if (node.type === "Literal") {
    const value = (node as Literal).value;
    if (value === false) return false;
    if (value === "required") return "required";
  }
  if (node.type === "ObjectExpression") {
    const required = boolProp(node, "required");
    const ttl = stringProp(node, "ttl");
    return {
      ...(required !== undefined ? { required } : {}),
      ...(ttl !== undefined ? { ttl } : {}),
    };
  }
  return undefined;
}

function idempotencyRequired(option: FlowIdempotencyOption | undefined): boolean {
  return option === "required" || (typeof option === "object" && option.required === true);
}

function boolProp(obj: AstNode | undefined, key: string): boolean | undefined {
  const node = objectProp(obj, key);
  if (!node || node.type !== "Literal") return undefined;
  const v = (node as Literal).value;
  return typeof v === "boolean" ? v : undefined;
}

function stringArrayProp(obj: AstNode | undefined, key: string): string[] | undefined {
  const node = objectProp(obj, key);
  if (!node || node.type !== "ArrayExpression") return undefined;
  const els = (node as AstNode & { elements?: AstNode[] }).elements ?? [];
  const out = els.map((el) => stringArg(el)).filter((x): x is string => typeof x === "string");
  return out;
}

function arrayProp(obj: AstNode | undefined, key: string): AstNode[] | undefined {
  const node = objectProp(obj, key);
  if (!node || node.type !== "ArrayExpression") return undefined;
  return ((node as AstNode & { elements?: AstNode[] }).elements ?? []).filter(
    (el): el is AstNode => el !== null && el !== undefined,
  );
}

/**
 * 1-based line number for a byte offset.
 *
 * @param source - Source text
 * @param offset - Byte offset
 */
export function lineAt(source: string, offset: number): number {
  let line = 1;
  const end = Math.min(offset, source.length);
  for (let i = 0; i < end; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function applyOkeTenantConfig(opts: AstNode | undefined, scope: ProjectScope): void {
  const gate = objectProp(opts, "gate");
  const auth = objectProp(gate, "auth");
  const tenant = objectProp(auth, "tenant");
  if (!tenant) return;
  if (tenant.type === "Literal" && (tenant as Literal).value === true) {
    scope.tenancy = {
      ...scope.tenancy,
      enabled: true,
      isolation: scope.tenancy?.isolation ?? "row",
      membershipRequired: false,
    };
    return;
  }
  if (tenant.type === "ObjectExpression") {
    scope.tenancy = {
      ...scope.tenancy,
      enabled: true,
      isolation: scope.tenancy?.isolation ?? "row",
      membershipRequired: boolProp(tenant, "required") === true,
    };
  }
}

function applyTenancyDefaults(manifest: Manifest): void {
  if (manifest.tenancy?.enabled !== true) return;
  for (const flow of Object.values(manifest.flows ?? {})) {
    if (flow.tenantScoped === undefined) flow.tenantScoped = true;
  }
  for (const store of Object.values(manifest.stores ?? {})) {
    if (store.facet === "kv" && store.tenantScoped === undefined) store.tenantScoped = true;
  }
  for (const secret of Object.values(manifest.vault ?? {})) {
    if (secret.perTenant === undefined) secret.perTenant = true;
  }
}

/**
 * Stamp the project-wide store-live default from `oke({ store: { live: true } })`.
 *
 * Mirrors {@link applyOkeTenantConfig} — the proven "opt-in flag flips the
 * default posture for NEW declarations" pattern. Only `live: true` flips the
 * default; `false` / omitted leaves today's explicit-only behavior untouched.
 */
function applyOkeStoreLiveConfig(opts: AstNode | undefined, scope: ProjectScope): void {
  const store = objectProp(opts, "store");
  const live = boolProp(store, "live");
  if (live !== true) return;
  scope.store = { ...scope.store, live: true };
}

/**
 * Stamp project default for field `.embed()` from
 * `oke({ store: { search: { embed: { model, dims } } } })`.
 *
 * @param opts - `oke({…})` options object
 * @param scope - Project scope
 */
function applyOkeStoreSearchConfig(opts: AstNode | undefined, scope: ProjectScope): void {
  const store = objectProp(opts, "store");
  const search = objectProp(store, "search");
  const embed = objectProp(search, "embed");
  if (!embed) return;
  const dims = numberProp(embed, "dims");
  if (dims === undefined || !(Number.isInteger(dims) && dims > 0)) {
    throw new Error(
      `extract: oke({ store: { search: { embed } } }) requires dims: positive integer`,
    );
  }
  const modelNode = objectProp(embed, "model");
  let model: string | undefined = stringArg(modelNode);
  if (!model && modelNode) {
    const bindingName = identifierName(modelNode);
    if (bindingName) {
      const binding = scope.bindings.get(bindingName);
      model = binding?.ref ?? bindingName;
    } else if (modelNode.type === "MemberExpression") {
      const prop = identifierName((modelNode as AstNode & { property: AstNode }).property);
      if (prop === "name") {
        const obj = (modelNode as AstNode & { object: AstNode }).object;
        const objName = identifierName(obj);
        if (objName) {
          const binding = scope.bindings.get(objName);
          model = binding?.ref ?? objName;
        }
      }
    }
  }
  if (!model) {
    throw new Error(
      `extract: oke({ store: { search: { embed } } }) requires model (ai.model handle or name string)`,
    );
  }
  scope.store = {
    ...scope.store,
    search: { embed: { model, dims } },
  };
}

/**
 * Default every SQL table to live when `oke({ store: { live: true } })` is
 * on, unless the table explicitly opted out with `store.schema.live(false)`.
 *
 * The default flip is declaration ergonomics only: each live table is
 * recorded in the Manifest and its DX Pack A guardrails run through the exact
 * same {@link assertLiveGuardrails} path as an explicit `live: true` — no
 * separate, weaker code path. RLS-per-event fan-out cost is unchanged.
 */
function applyLiveDefaults(manifest: Manifest, scope: ProjectScope): void {
  if (manifest.store?.live !== true) return;
  for (const [storeName, store] of Object.entries(manifest.stores ?? {})) {
    // OKModel stores are skipped on purpose: no live path on the OKModel client yet.
    if (store.facet !== "sql" || !store.tables || isModelStore(store)) continue;
    for (const [tableName, table] of Object.entries(store.tables)) {
      if (table.live === false) continue;
      table.live = true;
      const signalName = `oke/live/sql:${tableName}`;
      if (manifest.signals?.[signalName] === undefined) {
        manifest.signals = manifest.signals ?? {};
        manifest.signals[signalName] = {
          delivery: "live",
          description: `Live query CDC fan-out for ${tableName} (synthesized by store.live project default)`,
        };
      }
      assertLiveGuardrails(scope, tableName, `sql:${storeName}`);
    }
  }
}

/**
 * DX Pack A guardrails for live query surfaces (Realtime Hardening plan) —
 * enforced identically for `store.resource({ live: true })` and manual
 * `.live(table)` flows:
 *
 * - **error** — table has no primary key column (upsert/revoked/delete are
 *   PK-addressed; without one classification cannot address rows).
 * - **warn** — no `updatedAt`/`updated_at` timestamp column (`rowVersion`
 *   LWW guard unavailable; optimistic races rely on `mutationId` only).
 * - **warn** — table carries no RLS policies (live without RLS is
 *   operator-bypass territory — confirm intent).
 *
 * Column information lives on the declared schema table; when the compiler
 * could not resolve columns statically (bare string table), checks skip.
 *
 * @param scope - Project scope (declared tables + resolved drivers)
 * @param tableName - Physical SQL table name
 * @param storeRef - ResourceRef of the owning store (`sql:<name>`)
 */
function assertLiveGuardrails(scope: ProjectScope, tableName: string, storeRef: string): void {
  const declared = scope.schemaTables.get(tableName);
  if (!declared) return;
  const columns = Object.values(declared.columns);
  if (columns.length > 0 && !columns.some((c) => c.primaryKey === true)) {
    throw new Error(
      `extract: live: true on table "${tableName}" requires a primary key column (upsert/revoked/delete address rows by PK)`,
    );
  }
  const hasUpdatedAt = columns.some((c) => c.sqlName === "updated_at" || c.sqlName === "updatedAt");
  if (columns.length > 0 && !hasUpdatedAt) {
    console.warn(
      `[oke extract] warn: live: true on "${tableName}" has no updatedAt/updated_at column — rowVersion LWW guard unavailable; optimistic races rely on mutationId`,
    );
  }
  if (
    (declared.rls !== true || Object.keys(declared.policies ?? {}).length === 0) &&
    storeRef.startsWith("sql:")
  ) {
    console.warn(
      `[oke extract] warn: live: true on "${tableName}" without RLS policies — every gated subscriber sees every row; confirm this is intended`,
    );
  }
}

function assertTenantSafeSchema(manifest: Manifest): void {
  if (manifest.tenancy?.enabled !== true) return;
  for (const [storeName, store] of Object.entries(manifest.stores ?? {})) {
    // OKModel stores are skipped on purpose: tenancy is declared on the schema and
    // enforced when it is built, so the Manifest holds no RLS policies to read.
    if (store.facet !== "sql" || !store.tables || isModelStore(store)) continue;
    for (const [tableName, table] of Object.entries(store.tables)) {
      if (table.tenantScoped === false) continue;
      const policies = Object.values(table.policies ?? {});
      const hasTenant = policies.some(
        (p) =>
          (typeof p.using === "string" && p.using.includes("oke.tenant()")) ||
          (typeof p.withCheck === "string" && p.withCheck.includes("oke.tenant()")),
      );
      if (!hasTenant) {
        throw new Error(
          `extract: table "${storeName}.${tableName}" needs store.schema.policy.tenant(...) or store.schema.unscoped() when gate.auth.tenant is on`,
        );
      }
    }
  }
}

/**
 * Inherit `oke({ store: { search: { embed } } })` onto every column that
 * called `.embed()`, then stamp concrete `{ model, dims }` on the Manifest.
 * Per-field values win when set.
 */
function resolveSearchEmbedDefaults(manifest: Manifest): void {
  const project = manifest.store?.search?.embed;
  for (const store of Object.values(manifest.stores ?? {})) {
    // OKModel stores are skipped on purpose: facts carry no search declarations.
    if (store.facet !== "sql" || !store.tables || isModelStore(store)) continue;
    for (const [tableName, table] of Object.entries(store.tables)) {
      for (const [colName, col] of Object.entries(table.columns ?? {})) {
        if (!col || typeof col !== "object") continue;
        const declared = col as DeclaredColumn;
        // `embed: {}` is stamped when `.embed()` was called with no options.
        if (declared.embed === undefined) continue;
        const model = declared.embed.model ?? project?.model;
        const dims = declared.embed.dims ?? project?.dims;
        if (!model || dims === undefined || !(Number.isInteger(dims) && dims > 0)) {
          throw new SearchConfigError(
            tableName,
            colName,
            `.embed() needs model and dims — set oke({ store: { search: { embed: { model, dims } } } }) or pass them on .embed({ model, dims })`,
          );
        }
        declared.embed = { model, dims };
      }
    }
  }
}

/**
 * Fail-loud hybrid-search config: `.embed()` requires an `ai` element;
 * `.embed()` without `searchable` is already rejected in parseFieldChain.
 * Call after {@link resolveSearchEmbedDefaults} so columns carry concrete dims.
 */
function assertSearchConfig(manifest: Manifest): void {
  const hasAi =
    manifest.ai !== undefined &&
    (Object.keys(manifest.ai.models ?? {}).length > 0 ||
      Object.keys(manifest.ai.prompts ?? {}).length > 0 ||
      Object.keys(manifest.ai.agents ?? {}).length > 0);
  for (const store of Object.values(manifest.stores ?? {})) {
    // OKModel stores are skipped on purpose: facts carry no search declarations.
    if (store.facet !== "sql" || !store.tables || isModelStore(store)) continue;
    for (const [tableName, table] of Object.entries(store.tables)) {
      for (const [colName, col] of Object.entries(table.columns ?? {})) {
        if (!col || typeof col !== "object") continue;
        const declared = col as DeclaredColumn;
        if (declared.embed && !hasAi) {
          throw new SearchConfigError(
            tableName,
            colName,
            `.embed() requires a configured ai element (ai.model / ai.embed). Remove .embed() for BM25-only search, or declare an embedding model.`,
          );
        }
        if (declared.embed && !declared.searchable) {
          throw new SearchConfigError(
            tableName,
            colName,
            `.embed() requires a prior .searchable() on the same field`,
          );
        }
      }
    }
  }
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) {
    out[key] = record[key]!;
  }
  return out;
}

/**
 * Deep subset match — every key/value in `expected` appears in `actual`.
 *
 * @param actual - Extracted value
 * @param expected - Spec excerpt (or golden subset)
 */
export function deepMatch(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== "object") {
    return Object.is(actual, expected);
  }
  if (actual === null || typeof actual !== "object") return false;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return false;
    if (expected.length !== actual.length) return false;
    return expected.every((item, i) => deepMatch(actual[i], item));
  }
  const expObj = expected as Record<string, unknown>;
  const actObj = actual as Record<string, unknown>;
  for (const key of Object.keys(expObj)) {
    if (!(key in actObj)) return false;
    if (!deepMatch(actObj[key], expObj[key])) return false;
  }
  return true;
}
