/**
 * `field.*` column chains: types, references and options.
 *
 * @module
 */

import type { DeclaredColumn } from "../../manifest/types.ts";
import {
  identifierName,
  stringArg,
  type AstNode,
  type CallExpression,
  type Identifier,
  type Literal,
} from "../effects-infer.ts";
import { numberProp, objectProp, boolProp, stringProp } from "./ast.ts";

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
export function parseFieldChain(node: AstNode, key: string): DeclaredColumn | undefined {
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
        const member = callee as AstNode & {
          object: AstNode;
          property: AstNode;
        };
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
        const member = callee as AstNode & {
          object: AstNode;
          property: AstNode;
        };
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
        const member = callee as AstNode & {
          object: AstNode;
          property: AstNode;
        };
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
        const member = callee as AstNode & {
          object: AstNode;
          property: AstNode;
        };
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
        const member = callee as AstNode & {
          object: AstNode;
          property: AstNode;
        };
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
