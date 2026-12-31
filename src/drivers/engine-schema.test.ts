/** Every hand-written engine statement names the engine's schema; `search_path` is never relied on. */
import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

import { ENGINE_OPTIONAL_TABLES, ENGINE_STATE_TABLES } from "../elements/store/engine-model.ts";
import {
  okeAuthTables,
  okeConsoleTables,
  okeOauthTables,
  okeTables,
  okeVaultTables,
} from "../tables/index.ts";
import { CONSOLE_SCHEMA, ENGINE_SCHEMA, engineRef } from "./engine-schema.ts";

const SRC = resolve(import.meta.dir, "..");

const TABLES = [...ENGINE_STATE_TABLES, ...Object.values(ENGINE_OPTIONAL_TABLES).flat()];

/**
 * An engine table straight after `FROM`, `INTO`, `UPDATE` or `JOIN`: bare or quoted, in a
 * statement or in a regex that matches one (`\s+`).
 */
const UNQUALIFIED = new RegExp(
  `\\b(?:FROM|INTO|UPDATE|JOIN)(?:\\s|\\\\s[+*])+"?(?:${TABLES.join("|")})\\b`,
  "gi",
);

/** Blank out comments and keep the line numbers. */
function code(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/^\s*\/\/.*$/gm, "");
}

function unqualified(source: string): string[] {
  const text = code(source);
  return [...text.matchAll(UNQUALIFIED)].map(
    (m) => `${String(text.slice(0, m.index).split("\n").length)}: ${m[0]}`,
  );
}

describe("engine schema", () => {
  test("the check finds an unqualified table and accepts a qualified one", () => {
    expect(unqualified("const q = `SELECT 1 FROM oke_kv`;")).toHaveLength(1);
    expect(unqualified('const q = `delete from "oke_kv" as t`;')).toHaveLength(1);
    expect(unqualified("const q = `SELECT *\n  FROM\n  oke_crons`;")).toHaveLength(1);
    expect(unqualified("const re = /^UPDATE\\s+oke_crons\\s+SET/i;")).toHaveLength(1);
    expect(unqualified("const q = `SELECT 1 FROM oke.oke_kv`;")).toEqual([]);
    expect(unqualified("const q = `SELECT 1 FROM ${ENGINE_SCHEMA}.oke_kv`;")).toEqual([]);
  });

  test("no source file names an engine table without its schema", async () => {
    const found: string[] = [];
    for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(SRC)) {
      if (/\.test\.tsx?$/.test(file) || file.includes("node_modules/")) continue;
      for (const hit of unqualified(await Bun.file(join(SRC, file)).text())) {
        found.push(`src/${file}:${hit}`);
      }
    }
    expect(found).toEqual([]);
  });

  test("every declared engine table names its schema", () => {
    const declared = (tables: readonly { name: string; options?: unknown }[]) =>
      tables.map(
        (table) =>
          `${(table.options as { namespace?: string }).namespace ?? "public"}.${table.name}`,
      );
    const engine = [...okeTables, ...okeAuthTables, ...okeOauthTables, ...okeVaultTables];
    expect(declared(engine)).toEqual(engine.map((table) => engineRef(table.name)));
    expect(declared(okeConsoleTables)).toEqual(
      okeConsoleTables.map((table) => `${CONSOLE_SCHEMA}.${table.name}`),
    );
    expect(ENGINE_SCHEMA).toBe("oke");
  });
});
