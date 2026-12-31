/**
 * Effect inference v1 — through the `fx` door only.
 *
 * Deep static analysis is a later optimisation. `fx.raw` requires an
 * explicit `effects` annotation on the flow; unannotated raw access marks
 * the flow cache-ineligible rather than silently guessing.
 */

import type {
  AuthApiKeysResourceRef,
  AuthTenantsResourceRef,
  Effects,
  EmbedRef,
  FetchHostRef,
  PromptRef,
  ResourceRef,
  SecretRef,
  SignalRef,
  SignalResourceRef,
  TemplateRef,
  FlowRef,
} from "../manifest/types.ts";
import {
  scanModelStores,
  type ModelScanWarning,
  type UnscopedUse,
  type TrustedUse,
} from "./effects-infer-model.ts";
import {
  VALUE_WRAPPERS,
  functionParams,
  identifierName,
  isAstNode,
  isFunctionNode,
  paramIdentifierName,
  stringArg,
  unwrapValue,
  unwrapValueNode,
  walkSkipFunctions,
  type AstNode,
  type CallExpression,
  type Identifier,
  type Literal,
} from "./ast-util.ts";

export { identifierName, stringArg };
export type { AstNode, CallExpression, Identifier, Literal };

/** Binding known to the extractor (stores, signals, prompts, …). */
export interface InferBinding {
  /** Kind of binding. */
  readonly kind:
    | "store"
    | "signal"
    | "clock"
    | "prompt"
    | "agent"
    | "secret"
    | "template"
    | "flow"
    | "embed"
    | "decision"
    | "decider"
    | "mcp-server"
    | "mcp-tool"
    | "unknown";
  /** Resolved resource / name. */
  readonly ref: string;
  /** Store facet when kind is `store`. */
  readonly facet?: "sql" | "kv" | "files" | "index";
  /** Prompt version when kind is `prompt`. */
  readonly version?: number;
  /** Nested agent tools when kind is `agent`. */
  readonly agentCalls?: readonly string[];
}

/** What a callee that is passed `fx` resolves to. */
export type FxCalleeResolution =
  | { readonly kind: "function"; readonly fn: AstNode; readonly file?: string }
  | { readonly kind: "unresolved"; readonly label: string };

/** Options for {@link inferEffects}. */
export interface InferEffectsOptions {
  /** The `do` handler AST node (function / arrow). */
  readonly doNode: AstNode;
  /** Local name → binding (from the project scope). */
  readonly bindings: ReadonlyMap<string, InferBinding>;
  /**
   * True when the flow options already declare an `effects` object.
   * Required for `fx.raw` to stay cache-eligible. Opaque `fx` (a renamed
   * parameter, an escaped chain alias, an unresolved callee) is allowed
   * only when this is set; the declared set must still cover every effect
   * the walk can see.
   */
  readonly hasExplicitEffects: boolean;
  /** Manifest flow name, used in OKE1900. */
  readonly flowName?: string;
  /**
   * Resolve a callee in the flow's file. Absent only for unit tests that
   * never pass `fx` into another function.
   */
  /** File that contains `do`, so imported helpers resolve from there. */
  readonly file?: string;
  /**
   * Resolve a callee as seen from `file`. Absent only for unit tests that
   * never pass `fx` into another function.
   */
  readonly resolveCallee?: (callee: AstNode, file: string) => FxCalleeResolution;
  /**
   * Flow name of an imported handle in `file`. Absent when inference does
   * not follow imports (unit tests).
   */
  readonly resolveFlowRef?: (localName: string, file: string) => string | undefined;
}

/** Result of effect inference for one flow body. */
export interface InferredEffects {
  /** Inferred effect set. */
  readonly effects: Effects;
  /** Named durable steps from `fx.step("…")`. */
  readonly steps: string[];
  /** True when the body calls `fx.raw`. */
  readonly usesRaw: boolean;
  /**
   * True when `fx.raw` appears without an explicit effects annotation —
   * the flow must opt out of auto-caching.
   */
  readonly cacheIneligible: boolean;
  /** True when any `fx.ask` or `fx.embed` was seen (implies nondeterministic). */
  readonly nondeterministic: boolean;
  /** True when the body references `fx.auth.userId`. */
  readonly readsUserId: boolean;
  /**
   * `fx.fetch` / `fx.send` calls that are not inside an `fx.step` callback.
   * A `durable: true` flow must not call these directly.
   */
  readonly bareIrreversible: readonly ("fetch" | "send")[];
  /**
   * OKModel client calls inference could not place on a table. Each is a broad
   * effect on its store (read and write on `sql:<store>`), never `{}`.
   */
  readonly modelWarnings: readonly ModelScanWarning[];
  /** Every `unscoped(reason)` call on an OKModel client in the flow body, helpers included. */
  readonly unscoped: readonly UnscopedUse[];
  /** Every `trusted(client, reason)` call on an OKModel client in the flow body, helpers included. */
  readonly trusted: readonly TrustedUse[];
}

/** Reads of the KV, files and index handles. */
const READ_METHODS = new Set(["get", "list", "ttlMs", "search"]);

/** Writes of the KV, files and index handles. */
const WRITE_METHODS = new Set(["set", "delete", "upsert", "put", "putImage"]);

/** `fx.vault.*` methods whose first argument is a secret path. */
const VAULT_PATH_METHODS = new Set(["get", "set", "rotate", "delete"]);

/**
 * Infer effects for a flow `do` body by walking `fx.*` call sites.
 *
 * @param options - Handler AST, bindings, and annotation flag
 */
export function inferEffects(options: InferEffectsOptions): InferredEffects {
  const reads = new Set<
    ResourceRef | SignalResourceRef | AuthApiKeysResourceRef | AuthTenantsResourceRef
  >();
  const writes = new Set<ResourceRef | AuthApiKeysResourceRef | AuthTenantsResourceRef>();
  const emits = new Set<SignalRef>();
  const sends = new Set<TemplateRef>();
  const asks = new Set<PromptRef>();
  const embeds = new Set<EmbedRef>();
  const secrets = new Set<SecretRef>();
  const calls = new Set<FlowRef>();
  const fetches = new Set<FetchHostRef>();
  const decides = new Set<string>();
  const steps: string[] = [];
  let usesRaw = false;

  const opaque: string[] = [];
  const userIdRoots: AstNode[] = [options.doNode];
  const bareIrreversible = new Set<"fetch" | "send">();
  const chains = collectFxChains(options, opaque, userIdRoots, bareIrreversible);

  for (const { call, chain } of chains) {
    if (chain.rootMethod === "raw") {
      usesRaw = true;
      continue;
    }

    if (chain.rootMethod === "step" && call === chain.rootCall) {
      const name = stringArg(call.arguments[0]);
      if (name !== undefined && !steps.includes(name)) steps.push(name);
      continue;
    }

    if (chain.rootMethod === "emit" && call === chain.rootCall) {
      const ref = resolveNamed(call.arguments[0], options.bindings, "signal");
      if (ref) emits.add(ref);
      continue;
    }

    if (chain.rootMethod === "deadLetters" && call === chain.rootCall) {
      const ref = resolveNamed(call.arguments[0], options.bindings, "signal");
      if (ref) reads.add(`signal:${ref}`);
      continue;
    }

    // `fx.live(table, { query })` is a table read, followed by the store-client scan.
    if (chain.rootMethod === "live" && call === chain.rootCall) {
      if (hasProperty(call.arguments[1], "query")) continue;
      const ref = resolveNamed(call.arguments[0], options.bindings, "signal");
      if (ref) reads.add(`signal:${ref}`);
      continue;
    }

    if (chain.rootMethod === "send" && call === chain.rootCall) {
      const ref = resolveNamed(call.arguments[0], options.bindings, "template");
      if (ref) sends.add(ref);
      continue;
    }

    if (chain.rootMethod === "run" && call === chain.rootCall) {
      const binding = resolveBinding(call.arguments[0], options.bindings);
      const name =
        stringArg(call.arguments[0]) ?? (binding?.kind === "agent" ? binding.ref : undefined);
      if (name) asks.add(name);
      if (binding?.kind === "agent") {
        for (const child of binding.agentCalls ?? []) calls.add(child);
      }
      continue;
    }

    if (chain.rootMethod === "ask" && call === chain.rootCall) {
      const ref = resolvePrompt(call.arguments[0], options.bindings);
      if (ref) asks.add(ref);
      // fx.ask(…, { tools: [flowRef, …] }) → effects.calls (same as fx.call)
      const askOpts = call.arguments[2];
      if (askOpts && askOpts.type === "ObjectExpression") {
        for (const toolRef of toolsFromAskOptions(askOpts, options.bindings)) {
          calls.add(toolRef);
        }
      }
      continue;
    }

    if (chain.rootMethod === "embed" && call === chain.rootCall) {
      // fx.embed(model, text) — distinct from fx.ask; never classified as asks.
      // Prefer model binding; also accept string literals.
      const lit = stringArg(call.arguments[0]);
      if (lit) {
        embeds.add(lit);
      } else {
        const binding = resolveBinding(call.arguments[0], options.bindings);
        if (binding && binding.kind === "unknown") {
          embeds.add(binding.ref);
        } else {
          const name = identifierName(call.arguments[0]);
          if (name) embeds.add(name);
        }
      }
      continue;
    }

    if (chain.rootMethod === "decide" && call === chain.rootCall) {
      const binding = resolveBinding(call.arguments[0], options.bindings);
      const name =
        stringArg(call.arguments[0]) ?? (binding?.kind === "decision" ? binding.ref : undefined);
      if (name) decides.add(name);
      continue;
    }

    if (chain.rootMethod === "fetch" && call === chain.rootCall) {
      // fx.fetch(url) — host becomes effects.fetches entry.
      const lit = stringArg(call.arguments[0]);
      if (lit) {
        const host = hostFromUrlLiteral(lit);
        if (host) fetches.add(host);
      }
      continue;
    }

    if (chain.rootMethod === "vault" && call === chain.rootCall) {
      // `fx.vault.list()` / `fx.vault.status()` take no path — nothing to
      // declare. Every other method's first argument is the secret.
      const method = chain.methods[1] ?? "get";
      if (!VAULT_PATH_METHODS.has(method)) continue;
      const ref = resolveNamed(call.arguments[0], options.bindings, "secret");
      if (ref) secrets.add(ref);
      continue;
    }

    if (chain.rootMethod === "call" && call === chain.rootCall) {
      const arg = unwrapValueNode(call.arguments[0]);
      const local = identifierName(arg);
      const imported =
        local && options.file && options.resolveFlowRef
          ? options.resolveFlowRef(local, options.file)
          : undefined;
      const ref = imported ?? resolveCallTarget(call.arguments[0], options.bindings);
      if (ref) calls.add(ref);
      continue;
    }

    if (chain.rootMethod === "auth" && call === chain.rootCall) {
      const method = chain.methods[1];
      if (method === "listApiKeys") reads.add("auth:api-keys");
      if (method === "listTenants" || method === "listMembers" || method === "listTenantRoles") {
        reads.add("auth:tenants");
      }
      if (
        method === "createApiKey" ||
        method === "revokeApiKey" ||
        method === "rotateApiKey" ||
        method === "updateApiKey"
      ) {
        writes.add("auth:api-keys");
      }
      if (
        method === "switchTenant" ||
        method === "createTenant" ||
        method === "deleteTenant" ||
        method === "addMember" ||
        method === "setMemberRole" ||
        method === "removeMember" ||
        method === "upsertTenantRole" ||
        method === "removeTenantRole"
      ) {
        writes.add("auth:tenants");
      }
      continue;
    }

    if (chain.rootMethod === "store") {
      const resolved = storeResourceFromChain(chain, options.bindings);
      if (!resolved) continue;
      const op = classifyStoreMethods(resolved.methods);
      if (op === "none") continue;
      if (op === "read" || op === "both") reads.add(resolved.resource);
      if (op === "write" || op === "both") writes.add(resolved.resource);
    }
  }

  const model = scanModelStores({
    doNode: options.doNode,
    bindings: options.bindings,
    ...(options.file !== undefined ? { file: options.file } : {}),
    ...(options.resolveCallee !== undefined ? { resolveCallee: options.resolveCallee } : {}),
  });
  for (const ref of model.reads) reads.add(ref as ResourceRef);
  for (const ref of model.writes) writes.add(ref as ResourceRef);
  if (model.usesRaw) usesRaw = true;

  if (opaque.length > 0 && !options.hasExplicitEffects) {
    const flow = options.flowName ?? "flow";
    const detail = opaque[0] ?? "hides fx from effect inference";
    throw new Error(
      `OKE1900: flow "${flow}" ${detail}. Name the parameter fx and keep chain aliases in the same function, or declare effects that include every effect inference can see.`,
    );
  }

  const effects: Effects = {};
  if (reads.size > 0) effects.reads = sortUnique([...reads]);
  if (writes.size > 0) effects.writes = sortUnique([...writes]);
  if (emits.size > 0) effects.emits = sortUnique([...emits]);
  if (sends.size > 0) effects.sends = sortUnique([...sends]);
  if (asks.size > 0) effects.asks = sortUnique([...asks]);
  if (embeds.size > 0) effects.embeds = sortUnique([...embeds]);
  if (secrets.size > 0) effects.secrets = sortUnique([...secrets]);
  if (calls.size > 0) effects.calls = sortUnique([...calls]);
  if (fetches.size > 0) effects.fetches = sortUnique([...fetches]);
  if (decides.size > 0) effects.decides = sortUnique([...decides]);

  return {
    effects,
    steps,
    usesRaw,
    cacheIneligible: usesRaw && !options.hasExplicitEffects,
    nondeterministic: asks.size > 0 || embeds.size > 0 || decides.size > 0,
    readsUserId: userIdRoots.some((node) => containsAuthUserId(node)),
    bareIrreversible: [...bareIrreversible],
    modelWarnings: model.warnings,
    unscoped: model.unscoped,
    trusted: model.trusted,
  };
}

const EFFECT_KEYS = [
  "reads",
  "writes",
  "emits",
  "sends",
  "asks",
  "embeds",
  "secrets",
  "calls",
  "fetches",
  "decides",
] as const satisfies readonly (keyof Effects)[];

/**
 * Keys in `inferred` that `declared` does not include.
 *
 * An explicit `effects` object is a floor: it may add keys inference
 * cannot see, and it must include every key the walk can see.
 *
 * @param declared - Author-declared effects
 * @param inferred - Effects the walk can see
 */
export function effectsMissingFromDeclaration(declared: Effects, inferred: Effects): string[] {
  const missing: string[] = [];
  for (const key of EFFECT_KEYS) {
    const have = new Set<string>(declared[key] ?? []);
    for (const item of inferred[key] ?? []) {
      if (!have.has(item)) missing.push(`${key} ${item}`);
    }
  }
  return missing;
}

/**
 * Walk an AST and collect every CallExpression.
 *
 * @param root - Root node
 */
export function collectCallExpressions(root: AstNode): CallExpression[] {
  const out: CallExpression[] = [];
  walk(root, (node) => {
    if (node.type === "CallExpression") out.push(node as CallExpression);
  });
  return out;
}

/**
 * Generic AST walk.
 *
 * @param node - Current node
 * @param visit - Visitor
 */
export function walk(node: unknown, visit: (node: AstNode) => void): void {
  if (node === null || typeof node !== "object") return;
  const n = node as AstNode;
  if (typeof n.type === "string") visit(n);
  for (const value of Object.values(n)) {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, visit);
    } else if (value !== null && typeof value === "object") {
      walk(value, visit);
    }
  }
}

interface FxChain {
  rootMethod: string;
  methods: string[];
  rootCall: CallExpression;
  /** Outermost call of an alias init, when the continuation is a later statement. */
  aliasLeaf?: CallExpression;
}

/**
 * If `call` is part of an `fx.method…` chain, return the root method and
 * the full method path from root to this call.
 *
 * @param call - Call expression
 */
export function fxMemberChain(call: CallExpression): FxChain | null {
  let current: CallExpression | null = call;
  const methods: string[] = [];
  let rootCall: CallExpression | null = null;
  let rootMethod: string | null = null;

  while (current) {
    const callee = current.callee;
    if (callee.type !== "MemberExpression") return null;
    const member = callee as AstNode & {
      object: AstNode;
      property: AstNode;
      computed?: boolean;
    };
    if (member.computed) return null;
    if (member.property.type !== "Identifier") return null;
    const prop = (member.property as Identifier).name;
    methods.unshift(prop);

    if (member.object.type === "Identifier" && (member.object as Identifier).name === "fx") {
      rootCall = current;
      rootMethod = prop;
      break;
    }

    if (member.object.type === "CallExpression") {
      current = member.object as CallExpression;
      continue;
    }

    if (member.object.type === "MemberExpression") {
      const inner = member.object as AstNode & {
        object: AstNode;
        property: AstNode;
      };
      if (
        inner.object.type === "Identifier" &&
        (inner.object as Identifier).name === "fx" &&
        inner.property.type === "Identifier"
      ) {
        rootCall = current;
        rootMethod = (inner.property as Identifier).name;
        methods.unshift(rootMethod);
        break;
      }
    }

    return null;
  }

  if (!rootCall || !rootMethod) return null;
  return { rootMethod, methods, rootCall };
}

/** True for the client of a `store.sql`: `effects-infer-model.ts` follows it by value. */
function isSqlClient(chain: FxChain, bindings: ReadonlyMap<string, InferBinding>): boolean {
  if (chain.rootMethod !== "store") return false;
  const binding = resolveBinding(chain.rootCall.arguments[0], bindings);
  return binding?.kind === "store" && binding.facet === "sql";
}

/**
 * The store a `fx.store(…).method(…)` chain works on: a KV, files or index store.
 *
 * @param chain - Chain rooted at `fx.store`
 * @param bindings - Scope bindings
 */
function storeResourceFromChain(
  chain: FxChain,
  bindings: ReadonlyMap<string, InferBinding>,
): { resource: ResourceRef; methods: string[] } | undefined {
  if (isSqlClient(chain, bindings)) return undefined;
  const storeArg = chain.rootCall.arguments[0];
  const binding = resolveBinding(storeArg, bindings);
  if (binding?.kind === "store") {
    return { resource: binding.ref as ResourceRef, methods: chain.methods };
  }
  const name = stringArg(storeArg) ?? identifierName(storeArg);
  if (name === undefined) return undefined;
  return {
    resource: (name.includes(":") ? name : `${binding?.facet ?? "sql"}:${name}`) as ResourceRef,
    methods: chain.methods,
  };
}

function classifyStoreMethods(methods: string[]): "read" | "write" | "both" | "none" {
  const ops = methods.slice(1);
  let read = false;
  let write = false;
  for (const m of ops) {
    if (READ_METHODS.has(m)) read = true;
    if (WRITE_METHODS.has(m)) write = true;
  }
  if (!read && !write) return "none";
  if (read && write) return "both";
  return read ? "read" : "write";
}

function sortUnique<T extends string>(values: T[]): T[] {
  return [...new Set(values)].sort();
}

function resolveBinding(
  node: AstNode | undefined,
  bindings: ReadonlyMap<string, InferBinding>,
): InferBinding | undefined {
  const name = identifierName(node);
  if (!name) return undefined;
  return bindings.get(name);
}

/** True when `node` is an object literal with a property `name`. */
function hasProperty(node: AstNode | undefined, name: string): boolean {
  const object = unwrapValue(node);
  if (object?.type !== "ObjectExpression") return false;
  const props = (object as AstNode & { properties?: AstNode[] }).properties ?? [];
  return props.some((prop) => {
    const key = (prop as AstNode & { key?: AstNode }).key;
    return (identifierName(key) ?? stringArg(key)) === name;
  });
}

function resolveNamed(
  node: AstNode | undefined,
  bindings: ReadonlyMap<string, InferBinding>,
  kind: InferBinding["kind"],
): string | undefined {
  const lit = stringArg(node);
  if (lit) return lit;
  const binding = resolveBinding(node, bindings);
  if (binding && (binding.kind === kind || binding.kind === "unknown")) {
    return binding.ref;
  }
  return identifierName(node);
}

function resolvePrompt(
  node: AstNode | undefined,
  bindings: ReadonlyMap<string, InferBinding>,
): PromptRef | undefined {
  const lit = stringArg(node);
  if (lit) return lit;
  const binding = resolveBinding(node, bindings);
  if (binding?.kind === "prompt") {
    if (binding.version !== undefined) {
      return `${binding.ref}@${binding.version}`;
    }
    return binding.ref;
  }
  return identifierName(node);
}

/**
 * Resolve `tools: […]` from an `fx.ask` options object literal.
 *
 * @param opts - ObjectExpression
 * @param bindings - Known bindings
 */
function toolsFromAskOptions(
  opts: AstNode,
  bindings: ReadonlyMap<string, InferBinding>,
): FlowRef[] {
  const props = ((opts as AstNode & { properties?: AstNode[] }).properties ?? []).filter(
    (p) => p.type === "Property" || p.type === "ObjectProperty",
  );
  let toolsNode: AstNode | undefined;
  for (const prop of props) {
    const keyNode = (prop as AstNode & { key?: AstNode }).key;
    const key =
      keyNode?.type === "Identifier"
        ? (keyNode as Identifier).name
        : keyNode?.type === "Literal" && typeof (keyNode as Literal).value === "string"
          ? ((keyNode as Literal).value as string)
          : undefined;
    if (key === "tools") {
      toolsNode = (prop as AstNode & { value?: AstNode }).value;
      break;
    }
  }
  if (!toolsNode || toolsNode.type !== "ArrayExpression") return [];
  const els = ((toolsNode as AstNode & { elements?: AstNode[] }).elements ?? []).filter(
    (el): el is AstNode => el !== null && el !== undefined,
  );
  const out: FlowRef[] = [];
  for (const el of els) {
    const ref = resolveCallTarget(el, bindings);
    if (ref) out.push(ref as FlowRef);
  }
  return out;
}

/**
 * Resolve `fx.call` / ask-tools: flow name, `mcp:` ref, or `server.tool("x")`.
 *
 * @param node - Argument AST
 * @param bindings - Known bindings
 */
export function resolveCallTarget(
  node: AstNode | undefined,
  bindings: ReadonlyMap<string, InferBinding>,
): string | undefined {
  const mcp = resolveMcpToolExpr(node, bindings);
  if (mcp) return mcp;
  return resolveNamed(node, bindings, "flow");
}

/**
 * Resolve `server.tool("name")` or a bound `mcp-tool` identifier.
 *
 * @param node - AST
 * @param bindings - Known bindings
 */
export function resolveMcpToolExpr(
  node: AstNode | undefined,
  bindings: ReadonlyMap<string, InferBinding>,
): string | undefined {
  if (!node) return undefined;
  if (node.type === "CallExpression") {
    const callee = (node as CallExpression).callee;
    if (callee.type === "MemberExpression") {
      const member = callee as AstNode & { object: AstNode; property: AstNode };
      const obj = identifierName(member.object);
      const prop = identifierName(member.property);
      const tool = stringArg((node as CallExpression).arguments[0]);
      if (obj && prop === "tool" && tool) {
        const server = bindings.get(obj);
        if (server?.kind === "mcp-server") {
          return `mcp:${server.ref}/${tool}`;
        }
      }
    }
  }
  const binding = resolveBinding(node, bindings);
  if (binding?.kind === "mcp-tool") return binding.ref;
  return undefined;
}

/**
 * Hostname from a URL string literal for `fx.fetch` inference.
 *
 * @param url - Absolute or protocol-relative URL string
 */
export function hostFromUrlLiteral(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.hostname || undefined;
  } catch {
    return undefined;
  }
}

function containsAuthUserId(root: AstNode): boolean {
  let found = false;
  walk(root, (node) => {
    if (found) return;
    if (node.type !== "MemberExpression") return;
    const member = node as AstNode & {
      object: AstNode;
      property: AstNode;
      computed?: boolean;
    };
    if (member.computed) return;
    if (member.property.type !== "Identifier") return;
    if ((member.property as Identifier).name !== "userId") return;
    if (member.object.type !== "MemberExpression") return;
    const auth = member.object as AstNode & {
      object: AstNode;
      property: AstNode;
    };
    if (auth.property.type !== "Identifier") return;
    if ((auth.property as Identifier).name !== "auth") return;
    if (auth.object.type === "Identifier" && (auth.object as Identifier).name === "fx") {
      found = true;
    }
  });
  return found;
}

interface ChainAlias {
  readonly methods: readonly string[];
  readonly rootMethod: string;
  readonly rootCall: CallExpression;
  readonly leafCall: CallExpression;
}

interface ChainHit {
  readonly call: CallExpression;
  readonly chain: FxChain;
}

function collectFxChains(
  options: InferEffectsOptions,
  opaque: string[],
  userIdRoots: AstNode[],
  bareIrreversible: Set<"fetch" | "send">,
): ChainHit[] {
  const stepBodies = new Set<AstNode>();
  const hits: ChainHit[] = [];
  const seen = new Set<AstNode>();

  const follow = (
    fn: AstNode,
    file: string,
    aliases: ReadonlyMap<string, ChainAlias>,
    locals: ReadonlyMap<string, AstNode>,
  ): void => {
    analyzeFunction(fn, "fx", aliases, locals, file, stepBodies.has(fn));
  };

  const analyzeFunction = (
    fn: AstNode,
    door: string,
    outerAliases: ReadonlyMap<string, ChainAlias>,
    outerLocals: ReadonlyMap<string, AstNode>,
    file: string,
    insideStep: boolean,
  ): void => {
    if (seen.has(fn)) return;
    seen.add(fn);
    userIdRoots.push(fn);
    const body = (fn as AstNode & { body?: AstNode }).body;
    if (!body) return;
    analyzeBody(body, door, outerAliases, outerLocals, file, insideStep);
  };

  const analyzeBody = (
    body: AstNode,
    door: string,
    outerAliases: ReadonlyMap<string, ChainAlias>,
    outerLocals: ReadonlyMap<string, AstNode>,
    file: string,
    insideStep: boolean,
  ): void => {
    const aliases = new Map(outerAliases);
    const locals = new Map(outerLocals);
    collectDirect(body, aliases, locals, options.bindings);
    checkEscapes(body, door, new Set(aliases.keys()), (detail) => {
      opaque.push(detail);
    });
    for (const call of callsSkippingNested(body)) {
      const chain = chainFromCall(call, aliases);
      if (chain?.rootMethod === "step") {
        for (const arg of call.arguments) {
          const fn = unwrapValue(arg);
          if (fn && isFunctionNode(fn)) stepBodies.add(fn);
        }
      }
      if (
        !insideStep &&
        chain &&
        call === chain.rootCall &&
        (chain.rootMethod === "fetch" || chain.rootMethod === "send")
      ) {
        bareIrreversible.add(chain.rootMethod);
      }
      if (chain) {
        hits.push({ call, chain });
        continue;
      }
      noteFxPass(call, door, aliases, locals, file, opaque, follow);
    }
    for (const nested of nestedFunctions(body)) {
      if (seen.has(nested)) continue;
      const shadows = functionParams(nested).some((param) => paramIdentifierName(param) === door);
      if (shadows) continue;
      analyzeFunction(nested, door, aliases, locals, file, insideStep || stepBodies.has(nested));
    }
  };

  const startFile = options.file ?? "";
  if (isFunctionNode(options.doNode)) {
    const params = functionParams(options.doNode);
    const second = params.length >= 2 ? params[1] : undefined;
    if (second && paramIdentifierName(second) !== "fx") {
      opaque.push("the do callback's second parameter is not named fx");
    }
    analyzeFunction(options.doNode, "fx", new Map(), new Map(), startFile, false);
  } else {
    analyzeBody(options.doNode, "fx", new Map(), new Map(), startFile, false);
  }

  return hits;

  function noteFxPass(
    call: CallExpression,
    door: string,
    aliases: ReadonlyMap<string, ChainAlias>,
    locals: ReadonlyMap<string, AstNode>,
    file: string,
    reasons: string[],
    enter: (
      fn: AstNode,
      file: string,
      aliases: ReadonlyMap<string, ChainAlias>,
      locals: ReadonlyMap<string, AstNode>,
    ) => void,
  ): void {
    const args = call.arguments ?? [];
    for (let index = 0; index < args.length; index++) {
      const arg = unwrapValue(args[index]);
      if (!arg || arg.type !== "Identifier") continue;
      const name = identifierName(arg);
      if (!name) continue;
      if (aliases.has(name)) {
        reasons.push(`passes chain alias "${name}" to a call`);
        continue;
      }
      if (name !== door) continue;
      const resolved = resolveCallee(call.callee, locals, options, file);
      if (resolved.kind === "function") {
        const param = functionParams(resolved.fn)[index];
        if (!param || paramIdentifierName(param) !== "fx") {
          reasons.push("passes fx to a parameter that is not named fx");
          continue;
        }
        const local = calleeLocal(call.callee, locals);
        enter(
          resolved.fn,
          resolved.file ?? file,
          local ? aliases : new Map(),
          local ? locals : new Map(),
        );
        continue;
      }
      reasons.push(`passes fx to "${resolved.label}", which inference cannot resolve`);
    }
  }
}

function calleeLocal(callee: AstNode, locals: ReadonlyMap<string, AstNode>): boolean {
  if (callee.type !== "Identifier") return false;
  const name = identifierName(callee);
  return name !== undefined && locals.has(name);
}

function resolveCallee(
  callee: AstNode,
  locals: ReadonlyMap<string, AstNode>,
  options: InferEffectsOptions,
  file: string,
): FxCalleeResolution {
  if (callee.type === "Identifier") {
    const name = identifierName(callee);
    const local = name ? locals.get(name) : undefined;
    if (local) return { kind: "function", fn: local, file };
  }
  if (options.resolveCallee) return options.resolveCallee(callee, file);
  const label = identifierName(callee) ?? "callee";
  return { kind: "unresolved", label };
}

function collectDirect(
  body: AstNode,
  aliases: Map<string, ChainAlias>,
  locals: Map<string, AstNode>,
  bindings: ReadonlyMap<string, InferBinding>,
): void {
  walkStatements(body, (node) => {
    if (node.type === "FunctionDeclaration") {
      const name = identifierName((node as AstNode & { id?: AstNode }).id);
      if (name) locals.set(name, node);
      return;
    }
    if (node.type !== "VariableDeclarator") return;
    const name = identifierName((node as AstNode & { id?: AstNode }).id);
    const init = (node as AstNode & { init?: AstNode | null }).init;
    if (!name || !init) return;
    const value = unwrapValue(init);
    if (value && isFunctionNode(value)) {
      locals.set(name, value);
      return;
    }
    const alias = aliasFromInit(init, aliases, bindings);
    if (alias) aliases.set(name, alias);
  });
}

/**
 * A name bound to a KV, files or index handle. The client of a `store.sql` is
 * not one: it is followed by value, which says what it cannot place, while the
 * escape rules here would refuse a client that is destructured or handed on.
 */
function aliasFromInit(
  init: AstNode,
  aliases: ReadonlyMap<string, ChainAlias>,
  bindings: ReadonlyMap<string, InferBinding>,
): ChainAlias | null {
  const node = unwrapValue(init);
  if (!node || node.type !== "CallExpression") return null;
  const chain = chainFromCall(node as CallExpression, aliases);
  if (!chain || chain.rootMethod !== "store" || isSqlClient(chain, bindings)) return null;
  // `const row = await fx.store(kv).get(key)` is the result.
  // `const cache = await fx.store(kv)` is still the handle.
  if (expressionIsAwaited(init) && !isStoreHandle(chain)) return null;
  return {
    methods: chain.methods,
    rootMethod: chain.rootMethod,
    rootCall: chain.rootCall,
    leafCall: chain.aliasLeaf ?? (node as CallExpression),
  };
}

function isStoreHandle(chain: FxChain): boolean {
  return chain.rootMethod === "store" && classifyStoreMethods(chain.methods) === "none";
}

function expressionIsAwaited(node: AstNode): boolean {
  let current: AstNode | undefined = node;
  for (let i = 0; i < 8 && current; i++) {
    if (current.type === "AwaitExpression") return true;
    if (!VALUE_WRAPPERS.has(current.type)) return false;
    current =
      (current as AstNode & { expression?: AstNode }).expression ??
      (current as AstNode & { argument?: AstNode }).argument;
  }
  return false;
}

function chainFromCall(
  call: CallExpression,
  aliases: ReadonlyMap<string, ChainAlias>,
): FxChain | null {
  const direct = fxMemberChain(call);
  if (direct) return direct;

  let current: CallExpression | null = call;
  const methods: string[] = [];
  while (current) {
    const callee = current.callee;
    if (callee.type !== "MemberExpression") return null;
    const member = callee as AstNode & {
      object: AstNode;
      property: AstNode;
      computed?: boolean;
    };
    if (member.computed === true || member.property.type !== "Identifier") return null;
    methods.unshift((member.property as Identifier).name);
    if (member.object.type === "Identifier") {
      const alias = aliases.get((member.object as Identifier).name);
      if (!alias) return null;
      return {
        rootMethod: alias.rootMethod,
        methods: [...alias.methods, ...methods],
        rootCall: alias.rootCall,
        aliasLeaf: alias.leafCall,
      };
    }
    if (member.object.type === "CallExpression") {
      current = member.object as CallExpression;
      continue;
    }
    return null;
  }
  return null;
}

function checkEscapes(
  root: AstNode,
  door: string,
  aliasNames: ReadonlySet<string>,
  report: (detail: string) => void,
): void {
  const rec = (node: AstNode, parent: AstNode | undefined, inCallArg: boolean): void => {
    if (node !== root && isFunctionNode(node)) return;
    if (node.type === "Identifier") {
      const name = (node as Identifier).name;
      const isAlias = aliasNames.has(name);
      const isDoor = name === door;
      if (
        (isAlias || isDoor) &&
        !isTypePosition(parent) &&
        !(isDoor && inCallArg) &&
        !isAllowedFxUse(node, parent)
      ) {
        report(describeFxEscape(name, parent, isAlias));
      }
    }
    if (node.type === "CallExpression") {
      const call = node as CallExpression;
      rec(call.callee, node, false);
      for (const arg of call.arguments ?? []) {
        if (arg) rec(arg, node, true);
      }
      return;
    }
    if (VALUE_WRAPPERS.has(node.type) && inCallArg) {
      const inner =
        (node as AstNode & { expression?: AstNode }).expression ??
        (node as AstNode & { argument?: AstNode }).argument;
      if (inner) rec(inner, node, true);
      return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) rec(item, node, inCallArg);
        }
      } else if (isAstNode(value)) {
        rec(value, node, inCallArg);
      }
    }
  };
  rec(root, undefined, false);
}

function isAllowedFxUse(node: AstNode, parent: AstNode | undefined): boolean {
  if (!parent) return false;
  if (parent.type === "MemberExpression") {
    const member = parent as AstNode & {
      object?: AstNode;
      property?: AstNode;
      computed?: boolean;
    };
    if (member.property === node && member.computed !== true) return true;
    if (member.object === node) return true;
  }
  if (parent.type === "VariableDeclarator" && (parent as AstNode & { id?: AstNode }).id === node) {
    return true;
  }
  if (
    (parent.type === "FunctionDeclaration" ||
      parent.type === "FunctionExpression" ||
      parent.type === "ArrowFunctionExpression") &&
    (parent as AstNode & { id?: AstNode }).id === node
  ) {
    return true;
  }
  return false;
}

function describeFxEscape(name: string, parent: AstNode | undefined, isAlias: boolean): string {
  if (isAlias) {
    if (parent?.type === "ReturnStatement") return `returns chain alias "${name}"`;
    if (parent?.type === "CallExpression") return `passes chain alias "${name}" to a call`;
    if (
      parent?.type === "ArrayExpression" ||
      parent?.type === "ObjectExpression" ||
      parent?.type === "Property" ||
      parent?.type === "ObjectProperty"
    ) {
      return `puts chain alias "${name}" in an object or array`;
    }
    if (parent?.type === "AssignmentExpression") return `reassigns chain alias "${name}"`;
    return `lets chain alias "${name}" escape`;
  }
  if (parent?.type === "VariableDeclarator") return "aliases fx";
  if (
    parent?.type === "ObjectPattern" ||
    parent?.type === "ArrayPattern" ||
    parent?.type === "Property" ||
    parent?.type === "ObjectProperty" ||
    parent?.type === "RestElement"
  ) {
    return "destructures fx";
  }
  return "lets fx escape";
}

function isTypePosition(parent: AstNode | undefined): boolean {
  if (!parent) return false;
  if (!parent.type.startsWith("TS")) return false;
  return !VALUE_WRAPPERS.has(parent.type);
}

function callsSkippingNested(body: AstNode): CallExpression[] {
  const out: CallExpression[] = [];
  const take = (node: AstNode): void => {
    if (node.type === "CallExpression") out.push(node as CallExpression);
  };
  take(body);
  walkSkipFunctions(body, take);
  return out;
}

function nestedFunctions(body: AstNode): AstNode[] {
  const out: AstNode[] = [];
  walkSkipFunctions(body, (node) => {
    if (isFunctionNode(node)) out.push(node);
  });
  return out;
}

function walkStatements(node: AstNode, visit: (node: AstNode) => void): void {
  if (node.type === "BlockStatement" || node.type === "Program" || node.type === "StaticBlock") {
    const body = (node as AstNode & { body?: AstNode[] }).body ?? [];
    for (const stmt of body) walkStatement(stmt, visit);
    return;
  }
  walkSkipFunctions(node, (child) => {
    if (child.type === "VariableDeclarator" || child.type === "FunctionDeclaration") visit(child);
  });
}

function walkStatement(stmt: AstNode, visit: (node: AstNode) => void): void {
  if (stmt.type === "FunctionDeclaration") {
    visit(stmt);
    return;
  }
  if (stmt.type === "VariableDeclaration") {
    const declarations = (stmt as AstNode & { declarations?: AstNode[] }).declarations ?? [];
    for (const decl of declarations) visit(decl);
    return;
  }
  if (stmt.type === "BlockStatement") {
    walkStatements(stmt, visit);
    return;
  }
  if (
    stmt.type === "IfStatement" ||
    stmt.type === "ForStatement" ||
    stmt.type === "ForInStatement" ||
    stmt.type === "ForOfStatement" ||
    stmt.type === "WhileStatement" ||
    stmt.type === "DoWhileStatement" ||
    stmt.type === "LabeledStatement"
  ) {
    const consequent = (stmt as AstNode & { consequent?: AstNode }).consequent;
    const alternate = (stmt as AstNode & { alternate?: AstNode }).alternate;
    const body = (stmt as AstNode & { body?: AstNode }).body;
    if (consequent) walkStatement(consequent, visit);
    if (alternate) walkStatement(alternate, visit);
    if (body && body !== consequent) walkStatement(body, visit);
    return;
  }
  if (stmt.type === "TryStatement") {
    const block = (stmt as AstNode & { block?: AstNode }).block;
    const handler = (stmt as AstNode & { handler?: AstNode }).handler;
    const finalizer = (stmt as AstNode & { finalizer?: AstNode }).finalizer;
    if (block) walkStatement(block, visit);
    const handlerBody = (handler as (AstNode & { body?: AstNode }) | undefined)?.body;
    if (handlerBody) walkStatement(handlerBody, visit);
    if (finalizer) walkStatement(finalizer, visit);
    return;
  }
  if (stmt.type === "SwitchStatement") {
    const cases = (stmt as AstNode & { cases?: AstNode[] }).cases ?? [];
    for (const item of cases) {
      const consequent = (item as AstNode & { consequent?: AstNode[] }).consequent ?? [];
      for (const child of consequent) walkStatement(child, visit);
    }
  }
}
