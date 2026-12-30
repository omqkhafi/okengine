/**
 * Read and validate the facts file. Pure file read: no application code runs.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import {
  SCHEMA_FACTS_FILE,
  SCHEMA_FACTS_JSON_TARGET,
  SCHEMA_FACTS_VERSION,
  type SchemaFacts,
  type SchemaFactsColumn,
  type SchemaFactsDeleteAction,
  type SchemaFactsExtension,
  type SchemaFactsForeignKey,
  type SchemaFactsJsonSchema,
  type SchemaFactsTable,
  type SchemaFactsValidators,
} from "./types.ts";

/** Config file names OKModel's CLI (`okm`) reads, in the order it prefers them. */
export const OKMODEL_CONFIG_NAMES = [
  "okmodel.config.ts",
  "okmodel.config.mts",
  "okmodel.config.js",
  "okmodel.config.mjs",
] as const;

/**
 * The OKModel config of an app.
 *
 * @param rootDir - App root
 * @returns The file name, or `undefined` when the app has none
 */
export function findOkModelConfig(rootDir: string): string | undefined {
  return OKMODEL_CONFIG_NAMES.find((name) => existsSync(resolve(rootDir, name)));
}

/** The facts file cannot be used. */
export class SchemaFactsError extends Error {
  /** `version` — written by another CLI version; `invalid` — damaged or incomplete. */
  readonly reason: "version" | "invalid";

  /**
   * @param reason - Failure class
   * @param message - What is wrong, naming the file
   */
  constructor(reason: "version" | "invalid", message: string) {
    super(message);
    this.name = "SchemaFactsError";
    this.reason = reason;
  }
}

/**
 * Path of the facts file.
 *
 * @param rootDir - App root
 */
export function schemaFactsPath(rootDir: string): string {
  return `${rootDir.replace(/[/\\]+$/, "")}/${SCHEMA_FACTS_FILE}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(file: string, what: string): never {
  throw new SchemaFactsError(
    "invalid",
    `oke: ${file} is not a schema facts file (${what}). Run \`oke build\` or \`oke check\` to write it again.`,
  );
}

function readColumn(value: unknown, file: string): SchemaFactsColumn {
  if (!isRecord(value)) return fail(file, "a column is not an object");
  const { name, type, nullable, hasDefault, primaryKey } = value;
  if (typeof name !== "string" || typeof type !== "string")
    return fail(file, "a column has no name or type");
  if (
    typeof nullable !== "boolean" ||
    typeof hasDefault !== "boolean" ||
    typeof primaryKey !== "boolean"
  ) {
    return fail(file, `column "${name}" needs nullable, hasDefault and primaryKey as booleans`);
  }
  return {
    name,
    type,
    nullable,
    hasDefault,
    primaryKey,
    ...(typeof value["field"] === "string" ? { field: value["field"] } : {}),
    ...(value["hidden"] === true ? { hidden: true as const } : {}),
    ...(value["sensitive"] === true ? { sensitive: true as const } : {}),
  };
}

const DELETE_ACTIONS: ReadonlySet<unknown> = new Set<SchemaFactsDeleteAction>([
  "no action",
  "restrict",
  "cascade",
  "set null",
  "set default",
]);

function isNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string");
}

function readForeignKey(value: unknown, file: string, table: string): SchemaFactsForeignKey {
  const target = isRecord(value) ? value["references"] : undefined;
  if (
    !isRecord(value) ||
    !isRecord(target) ||
    typeof target["table"] !== "string" ||
    !isNames(value["columns"]) ||
    !isNames(target["columns"]) ||
    value["columns"].length !== target["columns"].length
  ) {
    return fail(
      file,
      `a foreign key of table "${table}" needs columns and the ones they reference`,
    );
  }
  const { onDelete } = value;
  if (onDelete !== undefined && !DELETE_ACTIONS.has(onDelete)) {
    return fail(file, `a foreign key of table "${table}" has an unknown onDelete`);
  }
  return {
    columns: value["columns"],
    references: {
      ...(typeof target["schema"] === "string" ? { schema: target["schema"] } : {}),
      table: target["table"],
      columns: target["columns"],
    },
    ...(onDelete !== undefined ? { onDelete: onDelete as SchemaFactsDeleteAction } : {}),
  };
}

function readSchemaObject(value: unknown, file: string, what: string): SchemaFactsJsonSchema {
  if (!isRecord(value)) return fail(file, `${what} is not a JSON Schema object`);
  return value;
}

function readPathFields(
  value: unknown,
  file: string,
  table: string,
): Record<string, SchemaFactsJsonSchema> {
  if (!isRecord(value)) return fail(file, `${table}.pathFields is not an object`);
  const out: Record<string, SchemaFactsJsonSchema> = {};
  for (const [column, doc] of Object.entries(value)) {
    out[column] = readSchemaObject(doc, file, `${table}.pathFields.${column}`);
  }
  return out;
}

function readValidators(value: unknown, file: string, table: string): SchemaFactsValidators {
  if (!isRecord(value) || value["target"] !== SCHEMA_FACTS_JSON_TARGET) {
    return fail(file, `table "${table}" has validators for another JSON Schema target`);
  }
  return {
    target: SCHEMA_FACTS_JSON_TARGET,
    insert: readSchemaObject(value["insert"], file, `${table}.insert`),
    update: readSchemaObject(value["update"], file, `${table}.update`),
    row: readSchemaObject(value["row"], file, `${table}.row`),
    ...(value["pathFields"] !== undefined
      ? { pathFields: readPathFields(value["pathFields"], file, table) }
      : {}),
    ...(isRecord(value["pathErrors"])
      ? {
          pathErrors: Object.fromEntries(
            Object.entries(value["pathErrors"]).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          ),
        }
      : {}),
  };
}

function readTable(value: unknown, file: string): SchemaFactsTable {
  if (!isRecord(value) || typeof value["name"] !== "string")
    return fail(file, "a table has no name");
  const { name, declared, engine, columns, foreignKeys } = value;
  if (typeof engine !== "boolean" || !Array.isArray(columns)) {
    return fail(file, `table "${String(name)}" needs engine (boolean) and columns (array)`);
  }
  if (foreignKeys !== undefined && !Array.isArray(foreignKeys)) {
    return fail(file, `foreignKeys of table "${String(name)}" is not an array`);
  }
  return {
    name: name as string,
    ...(typeof declared === "string" ? { declared } : {}),
    engine,
    columns: columns.map((c) => readColumn(c, file)),
    ...(foreignKeys !== undefined && foreignKeys.length > 0
      ? { foreignKeys: foreignKeys.map((k) => readForeignKey(k, file, name as string)) }
      : {}),
    ...(value["noBaseAccess"] === true ? { noBaseAccess: true as const } : {}),
    ...(value["watch"] === true ? { watch: true as const } : {}),
    ...(value["validators"] !== undefined
      ? { validators: readValidators(value["validators"], file, name as string) }
      : {}),
  };
}

function readExtension(value: unknown, file: string): SchemaFactsExtension {
  if (
    !isRecord(value) ||
    typeof value["name"] !== "string" ||
    typeof value["reason"] !== "string"
  ) {
    return fail(file, "an extension needs name and reason");
  }
  return { name: value["name"], reason: value["reason"] };
}

/**
 * Validate a parsed facts file. Unknown keys are ignored.
 *
 * @param value - Parsed JSON
 * @param file - File name, for messages
 * @throws {@link SchemaFactsError} for another version or a damaged file
 */
export function parseSchemaFacts(value: unknown, file: string = SCHEMA_FACTS_FILE): SchemaFacts {
  if (!isRecord(value)) return fail(file, "not an object");
  if (value["version"] !== SCHEMA_FACTS_VERSION) {
    const generator =
      typeof value["generator"] === "string" ? value["generator"] : "an unknown CLI";
    // An older file is ours to replace; only a newer one belongs to another CLI.
    if (typeof value["version"] === "number" && value["version"] < SCHEMA_FACTS_VERSION) {
      throw new SchemaFactsError(
        "invalid",
        `oke: ${file} is schema facts version ${String(value["version"])}, written by ${generator}; ` +
          `this CLI reads version ${String(SCHEMA_FACTS_VERSION)}. Run \`oke build\` or \`oke check\` to write it again.`,
      );
    }
    throw new SchemaFactsError(
      "version",
      `oke: ${file} is schema facts version ${String(value["version"])}, written by ${generator}; ` +
        `this CLI reads version ${String(SCHEMA_FACTS_VERSION)}. Upgrade okengine, or delete the file and run \`oke build\`.`,
    );
  }
  const { catalogHash, minPostgres, extensions, tables, generatedAt, source, generator } = value;
  if (typeof catalogHash !== "string" || catalogHash.length === 0)
    return fail(file, "no catalogHash");
  if (typeof minPostgres !== "number") return fail(file, "no minPostgres");
  if (!Array.isArray(extensions) || !Array.isArray(tables))
    return fail(file, "no extensions or tables");
  const src =
    isRecord(source) && typeof source["path"] === "string" && typeof source["export"] === "string"
      ? { path: source["path"], export: source["export"] }
      : undefined;
  return {
    version: SCHEMA_FACTS_VERSION,
    ...(typeof generator === "string" ? { generator } : {}),
    generatedAt: typeof generatedAt === "string" ? generatedAt : "",
    ...(src ? { source: src } : {}),
    catalogHash,
    minPostgres,
    extensions: extensions.map((e) => readExtension(e, file)),
    tables: tables.map((t) => readTable(t, file)),
  };
}

/**
 * Read the facts file under an app root.
 *
 * @param rootDir - App root
 * @returns `undefined` when there is no file
 * @throws {@link SchemaFactsError} for another version or a damaged file
 */
export async function readSchemaFacts(rootDir: string): Promise<SchemaFacts | undefined> {
  const file = Bun.file(schemaFactsPath(rootDir));
  if (!(await file.exists())) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    return fail(SCHEMA_FACTS_FILE, "not valid JSON");
  }
  return parseSchemaFacts(parsed, SCHEMA_FACTS_FILE);
}
