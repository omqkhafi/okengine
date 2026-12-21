/**
 * Build {@link ClientDescriptor} for `GET /_oke/client.json` / `oke client add`.
 *
 * @module
 */

import type { ClientDescriptor } from "../client/types.ts";
import type { AnyFlowDef } from "./flow.ts";
import type { RuntimeRouteMap } from "./adopt-routes.ts";
import { tryLoadZod } from "../shared/zod.ts";

/**
 * Printed type string per schema object.
 *
 * A flows-tree reload replaces the schema objects of the modules that
 * actually changed. Every other flow keeps the same reference and hits
 * this map instead of running `toJSONSchema` again.
 */
const schemaTsCache = new WeakMap<object, string>();

/**
 * A reply schema is printed as the value it returns; a request schema, as the
 * value the client sends. Only Standard JSON Schema validators tell them apart.
 */
type SchemaIo = "input" | "output";

/** Cache for request schemas, which can print differently from the same schema as a reply. */
const inputTsCache = new WeakMap<object, string>();

/**
 * Build a client descriptor from runtime routes + flow defs (type strings + stamps).
 *
 * @param routes - Runtime `$routes` map
 * @param flowsByName - Flow name → definition (for schemas)
 */
export function buildClientDescriptor(
  routes: RuntimeRouteMap,
  flowsByName: ReadonlyMap<string, AnyFlowDef> | Readonly<Record<string, AnyFlowDef>>,
): ClientDescriptor {
  const lookup =
    flowsByName instanceof Map
      ? flowsByName
      : new Map(Object.entries(flowsByName as Record<string, AnyFlowDef>));

  type RouteEntry = ClientDescriptor["routes"][string][string];
  const out: Record<string, Record<string, RouteEntry>> = {};
  for (const [unit, flows] of Object.entries(routes)) {
    const unitOut: Record<string, RouteEntry> = {};
    for (const [flowName, stamp] of Object.entries(flows)) {
      const full = `${unit}.${flowName}`;
      const def = lookup.get(full) ?? lookup.get(flowName);
      const errors: Record<string, string> = {};
      if (def?.errors) {
        for (const [code, schema] of Object.entries(def.errors)) {
          errors[code] = schemaToTsString(schema);
        }
      }
      unitOut[flowName] = {
        in: schemaToTsString(def?.in, "input"),
        out: schemaToTsString(def?.out),
        ...(Object.keys(errors).length > 0 ? { errors } : { errors: {} }),
        ...(stamp.method !== undefined ? { method: stamp.method } : {}),
        ...(stamp.path !== undefined ? { path: stamp.path } : {}),
        ...(stamp.live !== undefined ? { live: stamp.live } : {}),
        ...(stamp.stream === true ? { stream: true as const } : {}),
        ...(stamp.matchKey !== undefined ? { matchKey: stamp.matchKey } : {}),
        ...(stamp.gates !== undefined && stamp.gates.length > 0 ? { gates: stamp.gates } : {}),
        ...(def?.resolvedIdempotency !== undefined ? { idempotency: def.resolvedIdempotency } : {}),
      };
    }
    out[unit] = unitOut;
  }
  return { routes: out };
}

/**
 * Print a compact TypeScript type string from a schema (Zod / JSON Schema).
 * Falls back to `unknown` when unprintable.
 *
 * @param schema - Flow in/out/error schema
 * @param io - `input` for a request schema, `output` (default) for a reply
 */
export function schemaToTsString(schema: unknown, io: SchemaIo = "output"): string {
  if (schema === undefined || schema === null) return "unknown";
  if (typeof schema !== "object" && typeof schema !== "function") return "unknown";
  const cache = io === "input" ? inputTsCache : schemaTsCache;
  const cached = cache.get(schema);
  if (cached !== undefined) return cached;
  const printed = printSchemaToTs(schema, io);
  cache.set(schema, printed);
  return printed;
}

/**
 * Convert one schema object to a TypeScript type string. Uncached.
 *
 * @param schema - Object or function schema
 */
function printSchemaToTs(schema: object, io: SchemaIo): string {
  try {
    if (hasToJSONSchema(schema)) {
      return jsonSchemaToTs(schema.toJSONSchema());
    }
    const standard = standardJsonSchema(schema, io);
    if (standard !== undefined) return jsonSchemaToTs(standard);
    // Zod 4 schemas expose `~standard` — convert via z.toJSONSchema when possible.
    // A Zod schema cannot exist without Zod, so a missing install means this
    // is not one: fall through to `unknown` like any other unprintable schema.
    const zod = tryLoadZod();
    if (zod === undefined) throw new Error("not a Zod schema");
    return jsonSchemaToTs(zod.z.toJSONSchema(schema as never));
  } catch {
    if (isObjectSchema(schema)) return jsonSchemaToTs(schema);
    return "unknown";
  }
}

/**
 * JSON Schema from a Standard JSON Schema V1 validator that is not Zod
 * (`~standard.jsonSchema.input` / `.output`), as OKModel's `validators(app)` has.
 *
 * @param schema - Flow in/out schema
 * @param io - Request (`input`) or reply (`output`)
 */
function standardJsonSchema(schema: object, io: SchemaIo): unknown {
  const standard = (schema as { "~standard"?: unknown })["~standard"];
  if (typeof standard !== "object" || standard === null) return undefined;
  const props = standard as { vendor?: unknown; jsonSchema?: unknown };
  if (props.vendor === "zod" || typeof props.jsonSchema !== "object" || props.jsonSchema === null) {
    return undefined;
  }
  const convert = (props.jsonSchema as Record<string, unknown>)[io];
  return typeof convert === "function"
    ? (convert as (options: { target: string }) => unknown)({ target: "draft-2020-12" })
    : undefined;
}

function hasToJSONSchema(value: unknown): value is { toJSONSchema: () => unknown } {
  return (
    value !== null &&
    typeof value === "object" &&
    "toJSONSchema" in value &&
    typeof (value as { toJSONSchema?: unknown }).toJSONSchema === "function"
  );
}

function isObjectSchema(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && "type" in value;
}

function jsonSchemaToTs(schema: unknown): string {
  if (schema === null || typeof schema !== "object") return "unknown";
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s.anyOf) || Array.isArray(s.oneOf)) {
    const parts = ((s.anyOf ?? s.oneOf) as unknown[]).map(jsonSchemaToTs);
    return parts.join(" | ") || "unknown";
  }
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (Array.isArray(s.enum)) {
    return s.enum.map((v) => JSON.stringify(v)).join(" | ") || "unknown";
  }
  const typ = s.type;
  if (Array.isArray(typ)) {
    // `{ type: ["string", "null"] }` — one printed type per member.
    const parts = typ.map((member) => jsonSchemaToTs({ ...s, type: member }));
    return [...new Set(parts)].join(" | ") || "unknown";
  }
  if (typ === "string") return "string";
  if (typ === "number" || typ === "integer") return "number";
  if (typ === "boolean") return "boolean";
  if (typ === "null") return "null";
  if (typ === "array") {
    const items = s.items !== undefined ? jsonSchemaToTs(s.items) : "unknown";
    return `readonly ${items}[]`;
  }
  if (typ === "object" || s.properties) {
    const props = (s.properties ?? {}) as Record<string, unknown>;
    const required = new Set(
      Array.isArray(s.required) ? s.required.filter((k): k is string => typeof k === "string") : [],
    );
    const lines = Object.entries(props).map(([k, v]) => {
      const opt = required.has(k) ? "" : "?";
      return `${JSON.stringify(k)}${opt}: ${jsonSchemaToTs(v)}`;
    });
    return `{ ${lines.join("; ")} }`;
  }
  return "unknown";
}
