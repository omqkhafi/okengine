/**
 * `oke db generate --jsonb-cells`: the one-off data migration for `oke_kv.value` and
 * `oke_runs.payload`, whose 0.24 cells are JSONB strings of JSON text.
 *
 * The column type does not change, so a schema diff produces nothing. This writes the
 * migration by hand: the SQL file beside a copy of the head catalog snapshot, which is what
 * `okm migrate apply` needs. It runs once because the history records it. It must never run
 * on rows written by 0.25, where a JSONB string is a value of its own, so nothing writes it
 * without the flag.
 */
import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { findOkModelConfig } from "../../schema-facts/read.ts";

/** Migration name after its number. */
export const JSONB_CELLS_NAME = "oke_jsonb_cells";

/** The engine's JSONB columns. */
const CELLS = [
  ["oke_kv", "value"],
  ["oke_runs", "payload"],
] as const;

/**
 * The rewrite of one table. One statement in the migration's transaction, not a batched
 * backfill: a batch run twice would read a rewritten string as JSON text.
 *
 * @param namespace - Postgres schema of the table
 * @param table - Table
 * @param column - JSONB column
 */
function rewrite(namespace: string, table: string, column: string): string {
  return `-- class: expand
-- kind: backfill-expand
-- action: ddl
-- lock: ROW EXCLUSIVE
-- okm-allow OKM1542: rewrites every cell once, in one transaction with the history row
update "${namespace}"."${table}" set "${column}" = ("${column}" #>> '{}')::jsonb where jsonb_typeof("${column}") = 'string';
`;
}

/** A table object of a catalog snapshot. */
interface CatalogObject {
  readonly kind: string;
  readonly identity: { readonly name: string; readonly namespace?: { readonly name?: string } };
}

/** What the command wrote, or why it wrote nothing. */
export type JsonbCellsResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly message: string };

/**
 * Write the migration into the app's migrations folder.
 *
 * @param cwd - App root
 */
export async function writeJsonbCellsMigration(cwd: string): Promise<JsonbCellsResult> {
  const fail = (message: string): JsonbCellsResult => ({ ok: false, message });
  const config = findOkModelConfig(cwd);
  if (config === undefined) return fail("no okmodel.config.ts");
  const configPath = resolve(cwd, config);
  const mod = (await import(`${pathToFileURL(configPath).href}?t=${String(Date.now())}`)) as {
    default?: { migrations?: string };
  };
  const dir = resolve(dirname(configPath), mod.default?.migrations ?? "migrations");
  const files = (await readdir(dir).catch(() => [] as string[]))
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const written = files.find((file) => file.endsWith(`_${JSONB_CELLS_NAME}.sql`));
  if (written !== undefined) return fail(`already written: ${written}`);
  const head = files.at(-1);
  if (head === undefined) {
    return fail("no migration yet: a new database has no 0.24 cells to rewrite");
  }
  const snapshot = await Bun.file(join(dir, head.replace(/\.sql$/, ".catalog.json"))).text();
  const { objects } = JSON.parse(snapshot) as { objects: readonly CatalogObject[] };
  const steps = CELLS.flatMap(([table, column]) => {
    const found = objects.find((o) => o.kind === "table" && o.identity.name === table);
    return found === undefined
      ? []
      : [rewrite(found.identity.namespace?.name ?? "public", table, column)];
  });
  if (steps.length === 0) return fail(`${head} has neither oke_kv nor oke_runs`);
  const id = `${String(Number.parseInt(head, 10) + 1).padStart(4, "0")}_${JSONB_CELLS_NAME}`;
  const path = join(dir, `${id}.sql`);
  await Bun.write(join(dir, `${id}.catalog.json`), snapshot);
  await Bun.write(path, `-- class: expand\n-- name: ${JSONB_CELLS_NAME}\n\n${steps.join("\n")}`);
  return { ok: true, path };
}
