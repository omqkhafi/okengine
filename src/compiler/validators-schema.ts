/**
 * `in` / `out` built from OKModel's `validators(app)`, read for the Manifest.
 *
 * The compiler never runs application code. The schema-facts child already
 * ran the schema module and wrote each table's `insert`, `update` and `row`
 * JSON Schema from OKModel's own `jsonSchema()`. This module only recognises
 * the expression in source and looks the document up:
 *
 * ```ts
 * shapes.tasks.insert                          // a document of the facts
 * shapes.tasks.insert.pick("title", "dueAt")   // that document, narrowed
 * shapes.tasks.insert.omit("dueAt").strip()    // …and left open to unknown keys
 * ```
 *
 * `pick`, `omit` and `strip` change only the object at the top of the
 * document (its properties, `required`, `additionalProperties` and the keys
 * OKModel lists as unchecked); no column rule is read or written here. Anything
 * the chain does not allow, and any name the document does not list, stays
 * unresolved: the Manifest then keeps `"…"`, never a guess.
 *
 * `filters(spec)` is not read: its document depends on the spec, which only
 * OKModel can turn into a schema, and the facts step does not know the specs.
 */
import type { SchemaFacts, SchemaFactsInput } from "../schema-facts/types.ts";
import { identifierName, stringArg, type AstNode, type CallExpression } from "./ast-util.ts";

/** Which of a table's three validators an expression names. */
export type ValidatorShape = "insert" | "update" | "row";

const SHAPES: ReadonlySet<string> = new Set<ValidatorShape>(["insert", "update", "row"]);
const MAX_DEPTH = 16;

/** Module that exports `validators`. */
export const VALIDATE_MODULE = "okmodel/validate";

type Doc = Record<string, unknown>;

/** What a recognised chain came to. */
export type ValidatorResolution =
  | { readonly kind: "schema"; readonly schema: Doc; readonly shape: ValidatorShape }
  /** A `validators(app)` chain the Manifest cannot read; `reason` is for the warning. */
  | { readonly kind: "unresolved"; readonly reason: string };

/** Where the resolver reads the project from. */
export interface ValidatorContext {
  /** Module and export that define a binding (imports and re-exports followed). */
  readonly definition: (
    file: string,
    localName: string,
  ) => { readonly file: string; readonly name: string } | undefined;
  /** Import a binding comes from. */
  readonly importOf: (
    file: string,
    localName: string,
  ) => { readonly from: string; readonly imported?: string } | undefined;
  /** `const name = <init>` as declared in `file`. */
  readonly constInit: (file: string, name: string) => AstNode | undefined;
  /** Facts of the schema a module and export define. */
  readonly factsOf: (schema: {
    readonly file: string;
    readonly name: string;
  }) => SchemaFacts | undefined;
}

/**
 * The facts a schema value takes: in-process facts of the store that declares
 * it, else the facts file when it names that module and export.
 *
 * @param input - Facts handed to the compiler
 * @param stores - `store.sql` declarations: store name, `schema` identifier and file
 * @param definition - Module and export that define a binding
 * @returns A lookup by where the schema is defined
 */
export function factsLookup(
  input: SchemaFactsInput,
  stores: readonly { readonly store: string; readonly identifier: string; readonly file: string }[],
  definition: ValidatorContext["definition"],
): ValidatorContext["factsOf"] {
  return (schema) => {
    for (const ref of stores) {
      const facts = input.stores?.[ref.store];
      if (!facts) continue;
      const where = definition(ref.file, ref.identifier);
      if (where?.file === schema.file && where.name === schema.name) return facts;
    }
    const source = input.file?.source;
    if (input.file && source?.path === schema.file && source.export === schema.name) {
      return input.file;
    }
    return undefined;
  };
}

const unwrap = (node: AstNode): AstNode => {
  let cur = node;
  while (
    cur.type === "TSAsExpression" ||
    cur.type === "TSTypeAssertion" ||
    cur.type === "TSSatisfiesExpression" ||
    cur.type === "TSNonNullExpression" ||
    cur.type === "ParenthesizedExpression"
  ) {
    const expr = (cur as AstNode & { expression?: AstNode }).expression;
    if (!expr) break;
    cur = expr;
  }
  return cur;
};

/** `object.name` or `object["name"]`. */
function memberOf(node: AstNode): { object: AstNode; name: string } | undefined {
  if (node.type !== "MemberExpression") return undefined;
  const member = node as AstNode & { object: AstNode; property: AstNode; computed?: boolean };
  const name =
    member.computed === true ? stringArg(member.property) : identifierName(member.property);
  return name === undefined ? undefined : { object: member.object, name };
}

/** One step the chain applies after the shape. */
export type ValidatorStep =
  | { readonly op: "pick" | "omit"; readonly fields: readonly string[] }
  | { readonly op: "strip" };

/** Allowed top-level keys of an OKModel object schema, in the order OKModel writes them. */
const ROOT_KEYS = [
  "$schema",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "x-okmodel",
] as const;

const isRecord = (value: unknown): value is Doc =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Narrow an OKModel object schema the way `pick`, `omit` and `strip` do.
 * `undefined` for a document of a shape this does not know, and for a field
 * the document does not list.
 *
 * @param doc - A `validators(app).<table>.<shape>.jsonSchema()` document
 * @param step - The chain step
 */
export function applyValidatorStep(doc: Doc, step: ValidatorStep): Doc | undefined {
  if (Object.keys(doc).some((key) => !(ROOT_KEYS as readonly string[]).includes(key))) {
    return undefined;
  }
  const properties = doc["properties"];
  if (doc["type"] !== "object" || !isRecord(properties)) return undefined;
  const meta = doc["x-okmodel"];
  if (meta !== undefined && !isRecord(meta)) return undefined;
  if (
    meta !== undefined &&
    Object.keys(meta).some((key) => key !== "validation" && key !== "unchecked")
  ) {
    return undefined;
  }
  const unchecked = meta?.["unchecked"];
  if (unchecked !== undefined && !Array.isArray(unchecked)) return undefined;
  if (step.op === "strip") {
    const { additionalProperties: _closed, ...open } = doc;
    return open;
  }
  if (step.fields.length === 0 || step.fields.some((f) => !Object.hasOwn(properties, f))) {
    return undefined;
  }
  const chosen = new Set(step.fields);
  const keep = (field: string): boolean => (step.op === "pick") === chosen.has(field);
  const kept = Object.fromEntries(Object.entries(properties).filter(([field]) => keep(field)));
  const required = Array.isArray(doc["required"])
    ? (doc["required"] as unknown[]).filter((f): f is string => typeof f === "string" && keep(f))
    : [];
  const keptUnchecked = (unchecked as unknown[] | undefined)?.filter(
    (item) => !isRecord(item) || typeof item["field"] !== "string" || keep(item["field"]),
  );
  const out: Doc = {};
  for (const key of ROOT_KEYS) {
    if (key === "properties") out[key] = kept;
    else if (key === "required") {
      if (required.length > 0) out[key] = required;
    } else if (key === "x-okmodel") {
      if (keptUnchecked !== undefined && keptUnchecked.length > 0) {
        out[key] = { ...meta, unchecked: keptUnchecked };
      }
    } else if (doc[key] !== undefined) out[key] = doc[key];
  }
  return out;
}

interface Table {
  readonly table: string;
  readonly facts: SchemaFacts;
}

/**
 * Resolve expressions to the JSON Schema OKModel wrote for them.
 *
 * @param ctx - What the resolver reads from the project
 */
export function createValidatorResolver(ctx: ValidatorContext): {
  /**
   * @param node - `in` / `out` expression
   * @param file - File that holds it
   * @returns `undefined` when the expression is not a `validators(app)` chain
   */
  resolve(node: AstNode, file: string): ValidatorResolution | undefined;
} {
  /** The `const` an identifier names, wherever it is declared. */
  function followConst(
    file: string,
    node: AstNode,
    seen: Set<string>,
  ): { node: AstNode; file: string } | undefined {
    const name = identifierName(node);
    const where = name === undefined ? undefined : ctx.definition(file, name);
    if (!where) return undefined;
    const key = `${where.file}#${where.name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const init = ctx.constInit(where.file, where.name);
    return init ? { node: unwrap(init), file: where.file } : undefined;
  }

  /** Whether a callee is OKModel's `validators`. */
  function isValidators(callee: AstNode, file: string): boolean {
    const direct = identifierName(callee);
    if (direct !== undefined) {
      const from = ctx.importOf(file, direct);
      return from?.from === VALIDATE_MODULE && from.imported === "validators";
    }
    const member = memberOf(callee);
    const ns = member ? identifierName(member.object) : undefined;
    if (member === undefined || ns === undefined || member.name !== "validators") return false;
    const from = ctx.importOf(file, ns);
    return from?.from === VALIDATE_MODULE && from.imported === undefined;
  }

  /** `validators(app)`, direct or through consts: the facts of `app`. */
  function factsOfApi(
    node: AstNode,
    file: string,
    seen: Set<string>,
    depth: number,
  ): SchemaFacts | "unresolved" | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const cur = unwrap(node);
    if (cur.type === "Identifier") {
      const next = followConst(file, cur, seen);
      return next ? factsOfApi(next.node, next.file, seen, depth + 1) : undefined;
    }
    if (cur.type !== "CallExpression") return undefined;
    const call = cur as CallExpression;
    if (!isValidators(unwrap(call.callee), file)) return undefined;
    const arg = call.arguments[0] ? unwrap(call.arguments[0]) : undefined;
    const name = arg ? identifierName(arg) : undefined;
    if (name === undefined) return "unresolved";
    const schema = ctx.definition(file, name);
    return (schema ? ctx.factsOf(schema) : undefined) ?? "unresolved";
  }

  /** `<shapes>.<table>`, direct or through a const. */
  function tableOf(
    node: AstNode,
    file: string,
    seen: Set<string>,
    depth: number,
  ): Table | "unresolved" | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const cur = unwrap(node);
    if (cur.type === "Identifier") {
      const next = followConst(file, cur, seen);
      return next ? tableOf(next.node, next.file, seen, depth + 1) : undefined;
    }
    const member = memberOf(cur);
    if (!member) return undefined;
    const facts = factsOfApi(member.object, file, seen, depth + 1);
    if (facts === undefined || facts === "unresolved") return facts;
    return { table: member.name, facts };
  }

  function resolveChain(
    node: AstNode,
    file: string,
    seen: Set<string>,
    depth: number,
  ): ValidatorResolution | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const cur = unwrap(node);

    if (cur.type === "Identifier") {
      const next = followConst(file, cur, seen);
      return next ? resolveChain(next.node, next.file, seen, depth + 1) : undefined;
    }

    if (cur.type === "CallExpression") {
      const call = cur as CallExpression;
      const method = memberOf(unwrap(call.callee));
      if (!method) return undefined;
      const inner = resolveChain(method.object, file, seen, depth + 1);
      if (inner === undefined || inner.kind === "unresolved") return inner;
      const args = call.arguments.map((arg) => stringArg(unwrap(arg)));
      let step: ValidatorStep | undefined;
      if (method.name === "strip" && call.arguments.length === 0 && inner.shape !== "row") {
        step = { op: "strip" };
      } else if (
        (method.name === "pick" || method.name === "omit") &&
        args.every((arg) => arg !== undefined)
      ) {
        step = { op: method.name, fields: args as string[] };
      }
      if (step === undefined) {
        return {
          kind: "unresolved",
          reason: `.${method.name}(…) is not pick(…) or omit(…) with literal field names, or strip() on a body`,
        };
      }
      const next = applyValidatorStep(inner.schema, step);
      return next
        ? { kind: "schema", schema: next, shape: inner.shape }
        : {
            kind: "unresolved",
            reason: `.${method.name}(…) names a field the ${inner.shape} schema does not list, or the schema has a shape this does not read`,
          };
    }

    const shape = memberOf(cur);
    if (!shape || !SHAPES.has(shape.name)) return undefined;
    const base = tableOf(shape.object, file, seen, depth + 1);
    if (base === undefined) return undefined;
    if (base === "unresolved") {
      return {
        kind: "unresolved",
        reason: "its validators(app) argument is not a schema the schema facts describe",
      };
    }
    const kind = shape.name as ValidatorShape;
    const doc = base.facts.tables.find((t) => t.name === base.table)?.validators?.[kind];
    if (doc === undefined) {
      return {
        kind: "unresolved",
        reason: `the schema facts hold no ${kind} schema for table "${base.table}" (run \`oke build\`, or check the table name)`,
      };
    }
    return { kind: "schema", schema: structuredClone(doc) as Doc, shape: kind };
  }

  return {
    resolve(node, file) {
      return resolveChain(node, file, new Set(), 0);
    },
  };
}
