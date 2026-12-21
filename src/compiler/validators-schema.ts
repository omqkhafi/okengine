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
import type { SchemaFacts, SchemaFactsInput, SchemaFactsTable } from "../schema-facts/types.ts";
import { identifierName, stringArg, type AstNode, type CallExpression } from "./ast-util.ts";

/** Which of a table's validators an expression names; `route` is one of the four route shapes. */
export type ValidatorShape = "insert" | "update" | "row" | "route";

/** The route shapes of a table: they read a key from the path of a route. */
export type RouteForm = "key" | "updateBy" | "insertIn" | "scope";

const ROUTE_FORMS: ReadonlySet<string> = new Set<RouteForm>([
  "key",
  "updateBy",
  "insertIn",
  "scope",
]);

/** What a route shape reads from the path, as far as the source says. */
export interface RouteShapeInfo {
  readonly form: RouteForm;
  readonly table: string;
  /** `shapes.tasks`: the source of the table, for a message. */
  readonly receiver: string;
  /** Every path field the call names, in order; `undefined` when the source does not say. */
  readonly path: readonly { readonly param: string; readonly column: string }[] | undefined;
}

const SHAPES: ReadonlySet<string> = new Set(["insert", "update", "row"]);
const MAX_DEPTH = 16;

/** Module that exports `validators`. */
export const VALIDATE_MODULE = "okmodel/validate";

type Doc = Record<string, unknown>;

/** What a recognised chain came to. */
export type ValidatorResolution =
  | {
      readonly kind: "schema";
      readonly schema: Doc;
      readonly shape: ValidatorShape;
      readonly route?: RouteShapeInfo;
      /** `shapes.tasks`: the source of the table, for a message. */
      readonly receiver?: string;
    }
  /** A `validators(app)` chain the Manifest cannot read; `reason` is for the warning. */
  | { readonly kind: "unresolved"; readonly reason: string; readonly route?: RouteShapeInfo };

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

  /** `<shapes>.<table>.key(…)` and the other route shapes. */
  function routeResolution(
    call: CallExpression,
    method: { object: AstNode; name: string },
    file: string,
    seen: Set<string>,
    depth: number,
  ): ValidatorResolution | undefined {
    const base = tableOf(method.object, file, seen, depth + 1);
    if (base === undefined) return undefined;
    if (base === "unresolved") {
      return {
        kind: "unresolved",
        reason: "its validators(app) argument is not a schema the schema facts describe",
      };
    }
    const form = method.name as RouteForm;
    const owner = memberOf(unwrap(method.object));
    const receiverHead = owner ? identifierName(unwrap(owner.object)) : undefined;
    const table = base.facts.tables.find((tb) => tb.name === base.table);
    const read = routePath(form, call.arguments.map(unwrap), table);
    const info: RouteShapeInfo = {
      form,
      table: base.table,
      receiver: `${receiverHead ?? "shapes"}.${base.table}`,
      path: typeof read === "string" ? undefined : read,
    };
    if (typeof read === "string") return { kind: "unresolved", reason: read, route: info };
    const doc = routeDocument(form, read, table?.validators);
    if (typeof doc === "string") return { kind: "unresolved", reason: doc, route: info };
    return { kind: "schema", schema: doc, shape: "route", route: info };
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
      if (ROUTE_FORMS.has(method.name)) {
        const route = routeResolution(call, method, file, seen, depth);
        if (route !== undefined) return route;
      }
      if (method.name === "filters") {
        const base = tableOf(method.object, file, seen, depth + 1);
        if (base !== undefined) {
          return {
            kind: "unresolved",
            reason:
              base === "unresolved"
                ? "its validators(app) argument is not a schema the schema facts describe"
                : "filters(spec) takes its schema from the spec, which only OKModel can turn into one",
          };
        }
      }
      const inner = resolveChain(method.object, file, seen, depth + 1);
      if (inner === undefined || inner.kind === "unresolved") return inner;
      if (inner.shape === "route") {
        return { kind: "unresolved", reason: `a route shape has no .${method.name}(…)` };
      }
      const args = call.arguments.map((arg) => stringArg(unwrap(arg)));
      let step: ValidatorStep | undefined;
      if (
        method.name === "strip" &&
        call.arguments.length === 0 &&
        (inner.shape === "insert" || inner.shape === "update")
      ) {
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
        ? {
            kind: "schema",
            schema: next,
            shape: inner.shape,
            ...(inner.receiver !== undefined ? { receiver: inner.receiver } : {}),
          }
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
    const kind = shape.name as Exclude<ValidatorShape, "route">;
    const doc = base.facts.tables.find((t) => t.name === base.table)?.validators?.[kind];
    if (doc === undefined) {
      return {
        kind: "unresolved",
        reason: `the schema facts hold no ${kind} schema for table "${base.table}" (run \`oke build\`, or check the table name)`,
      };
    }
    const owner = memberOf(unwrap(shape.object));
    const head = owner ? identifierName(unwrap(owner.object)) : undefined;
    return {
      kind: "schema",
      schema: structuredClone(doc) as Doc,
      shape: kind,
      receiver: `${head ?? "shapes"}.${base.table}`,
    };
  }

  return {
    resolve(node, file) {
      return resolveChain(node, file, new Set(), 0);
    },
  };
}

type PathFieldList = readonly { readonly param: string; readonly column: string }[];

/**
 * The path fields a route shape call names, the way OKModel reads its arguments:
 * nothing (the primary key), column names (each its own param), or one
 * `{ param: column }` map of string literals.
 *
 * @returns The fields, or why the source does not say
 */
function routePath(
  form: RouteForm,
  args: readonly AstNode[],
  table: SchemaFacts["tables"][number] | undefined,
): PathFieldList | string {
  if (args.length === 0) {
    if (form === "insertIn" || form === "scope") return `${form}(…) needs a { param: column } map`;
    const keys = table?.columns.filter((c) => c.primaryKey) ?? [];
    return keys.length === 0
      ? `table "${table?.name ?? "?"}" has no primary key in the schema facts`
      : keys.map((c) => ({ param: c.field ?? c.name, column: c.field ?? c.name }));
  }
  const only = args[0]!;
  if (args.length === 1 && only.type === "ObjectExpression") {
    const fields: { param: string; column: string }[] = [];
    for (const prop of (only as AstNode & { properties: AstNode[] }).properties) {
      const entry = prop as AstNode & { key?: AstNode; value?: AstNode; computed?: boolean };
      const param =
        prop.type !== "Property" || entry.computed === true
          ? undefined
          : (identifierName(entry.key) ?? stringArg(entry.key));
      const column = entry.value ? stringArg(unwrap(entry.value)) : undefined;
      if (param === undefined || column === undefined) {
        return `${form}(…) takes a { param: "column" } map of literals`;
      }
      fields.push({ param, column });
    }
    return fields.length === 0 ? `${form}({}) names no column` : fields;
  }
  if (form !== "key" && form !== "updateBy") return `${form}(…) takes a { param: column } map`;
  const names = args.map((arg) => stringArg(arg));
  return names.every((name) => name !== undefined)
    ? (names as string[]).map((name) => ({ param: name, column: name }))
    : `${form}(…) takes column names as string literals`;
}

/**
 * The JSON Schema of a route shape: the path fields first, then what the body
 * may set. Each path field is OKModel's own schema for its column (read by the
 * facts step), marked `x-okmodel: { in: "path" }`; the body is the table's
 * insert or update schema without the columns the path names.
 *
 * @returns The document, or why the facts cannot give it
 */
function routeDocument(
  form: RouteForm,
  path: PathFieldList,
  validators: SchemaFactsTable["validators"],
): Doc | string {
  if (validators === undefined) return "the schema facts hold no validators for this table";
  const fields = validators.pathFields;
  if (fields === undefined) return "the schema facts hold no path fields (run `oke build`)";
  const pathProps: Record<string, unknown> = {};
  for (const { param, column } of path) {
    const field = fields[column];
    if (field === undefined) {
      const failed = validators.pathErrors?.[column];
      if (failed !== undefined)
        return `OKModel could not write the path schema of field "${column}": ${failed}`;
      return `field "${column}" is not one OKModel accepts in a path (a key, a unique field or a foreign key)`;
    }
    pathProps[param] = { ...field, "x-okmodel": { in: "path", param, column } };
  }
  const params = path.map((field) => field.param);
  const mapped = path.map((field) => field.column);
  const body =
    form === "updateBy" ? validators.update : form === "insertIn" ? validators.insert : undefined;
  if (body === undefined) {
    const schemaUri = validators.row["$schema"] ?? validators.update["$schema"];
    return {
      ...(schemaUri !== undefined ? { $schema: schemaUri } : {}),
      type: "object",
      properties: pathProps,
      required: params,
      additionalProperties: false,
    };
  }
  const own = isRecord(body["properties"]) ? body["properties"] : {};
  const drop = mapped.filter((column) => Object.hasOwn(own, column));
  const rest =
    drop.length === 0
      ? (body as Doc)
      : applyValidatorStep(body as Doc, { op: "omit", fields: drop });
  if (rest === undefined) return "the schema facts hold a body schema this does not read";
  const restProps = isRecord(rest["properties"]) ? rest["properties"] : {};
  const restRequired = Array.isArray(rest["required"]) ? (rest["required"] as string[]) : [];
  return {
    ...rest,
    properties: { ...pathProps, ...restProps },
    required: [...params, ...restRequired],
  };
}
