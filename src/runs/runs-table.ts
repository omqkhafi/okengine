/**
 * The `runs` table the in-memory runs driver queries (`FROM runs`).
 *
 * A query used to drop and rebuild the table from every event it had ever
 * seen, so its cost grew with the history, not with the query. The table now
 * keeps what it built and inserts only the events it has not seen — when that
 * leaves every result exactly as a rebuild would have made it. When it could
 * not (a new column, a value the column's type would change or round), it
 * rebuilds, as before.
 */
import type { DuckDBAppender, DuckDBConnection } from "@duckdb/node-api";

import { importOptionalPeer } from "../shared/optional-peer.ts";
import { duckIdent, duckLiteral, duckQuery } from "./duckdb.ts";
import { wideEventToRow, type ParquetRow } from "./parquet.ts";
import type { WideEvent } from "./types.ts";

/** What a column holds, as far as an append can keep it unchanged. */
type ColumnKind =
  | { readonly kind: "null" }
  | { readonly kind: "text" }
  | { readonly kind: "bool" }
  | { readonly kind: "int"; readonly bits: 32 | 64 }
  | { readonly kind: "decimal"; readonly width: number; readonly scale: number };

/** Ids per `DELETE` when events leave the table. */
const DELETE_CHUNK = 1000;

const DECIMAL = /^DECIMAL\((\d+),\s*(\d+)\)$/;

/** Column kinds DuckDB types a `VALUES` list as; anything else is rebuilt, never appended to. */
function kindOf(duckType: string): ColumnKind | undefined {
  // DuckDB 2 types a column of only NULLs as `"NULL"`; it keeps that type for further NULLs only.
  if (duckType === '"NULL"') return { kind: "null" };
  if (duckType === "VARCHAR") return { kind: "text" };
  if (duckType === "BOOLEAN") return { kind: "bool" };
  if (duckType === "INTEGER") return { kind: "int", bits: 32 };
  if (duckType === "BIGINT") return { kind: "int", bits: 64 };
  const decimal = DECIMAL.exec(duckType);
  if (decimal !== null)
    return { kind: "decimal", width: Number(decimal[1]), scale: Number(decimal[2]) };
  return undefined;
}

const INT32_MAX = 2_147_483_647;

type Cell = ParquetRow[string];

/** Puts one non-null cell into the appender's current column. */
type CellWriter = (appender: DuckDBAppender, value: NonNullable<Cell>) => void;

/** Rows appended between two turns of the event loop: the appender is synchronous. */
const APPEND_YIELD = 2000;

/** A non-finite number is `NULL`, as {@link duckLiteral} writes it. */
function cellOf(value: Cell | undefined): Cell {
  return value === undefined || (typeof value === "number" && !Number.isFinite(value))
    ? null
    : value;
}

/** How to write a cell into a column of `duckType`, when the appender can keep it unchanged. */
function writerFor(
  duckType: string,
  api: typeof import("@duckdb/node-api"),
): CellWriter | undefined {
  if (duckType === '"NULL"') return () => undefined; // only NULLs reach such a column
  if (duckType === "VARCHAR") return (a, v) => a.appendVarchar(v as string);
  if (duckType === "BOOLEAN") return (a, v) => a.appendBoolean(v as boolean);
  if (duckType === "INTEGER") return (a, v) => a.appendInteger(v as number);
  if (duckType === "BIGINT") return (a, v) => a.appendBigInt(BigInt(v as number));
  if (duckType === "HUGEINT") return (a, v) => a.appendHugeInt(BigInt(v as number));
  if (duckType === "DOUBLE") return (a, v) => a.appendDouble(v as number);
  const decimal = DECIMAL.exec(duckType);
  if (decimal === null) return undefined;
  const width = Number(decimal[1]);
  const scale = Number(decimal[2]);
  return (a, v) => {
    const [whole = "", fraction = ""] = String(v).split(".");
    const scaled = BigInt(whole + fraction.padEnd(scale, "0"));
    a.appendDecimal(new api.DuckDBDecimalValue(scaled, width, scale));
  };
}

/**
 * The part of a number literal DuckDB types it by: sign, digit counts on each
 * side of the point, and whether it is past a 32-bit integer.
 */
function shapeOf(value: number): string {
  const text = String(value);
  if (text.includes("e")) return "e";
  const [whole = "", fraction = ""] = text.split(".");
  return `${whole.length}.${fraction.length}.${Math.abs(value) > INT32_MAX}`;
}

/**
 * The type a `VALUES` list gives column `name` of `rows`, asked of DuckDB with
 * one literal per shape, in the order they first appear. `undefined` when the
 * column mixes JavaScript types, which only the literals themselves settle.
 */
async function columnType(
  conn: DuckDBConnection,
  rows: readonly ParquetRow[],
  name: string,
): Promise<string | undefined> {
  let type: string | undefined;
  const numbers = new Map<string, number>();
  for (const row of rows) {
    const value = cellOf(row[name]);
    if (value === null) continue;
    if (type !== undefined && type !== typeof value) return undefined;
    type = typeof value;
    if (typeof value === "number") {
      const shape = shapeOf(value);
      if (!numbers.has(shape)) numbers.set(shape, value);
    }
  }
  if (type === undefined) return '"NULL"';
  if (type === "string") return "VARCHAR";
  if (type === "boolean") return "BOOLEAN";
  const literals = [...numbers.values()].map((n) => `(${duckLiteral(n)})`).join(", ");
  const [described] = await duckQuery(
    conn,
    `SELECT column_type FROM (DESCRIBE SELECT * FROM (VALUES ${literals}) AS t(v))`,
  );
  return String(described!.column_type);
}

/** Append `rows` to `runs`, one writer per column in the table's order. */
async function appendRows(
  conn: DuckDBConnection,
  names: readonly string[],
  writers: readonly CellWriter[],
  rows: readonly ParquetRow[],
): Promise<void> {
  const appender = await conn.createAppender("runs");
  try {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      for (let c = 0; c < names.length; c++) {
        const value = cellOf(row[names[c]!]);
        if (value === null) appender.appendNull();
        else writers[c]!(appender, value);
      }
      appender.endRow();
      if ((i + 1) % APPEND_YIELD === 0) await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    appender.closeSync();
  }
}

function duckApi(): Promise<typeof import("@duckdb/node-api")> {
  return importOptionalPeer<typeof import("@duckdb/node-api")>(
    "@duckdb/node-api",
    "Runs DuckDB / Parquet queries",
  );
}

/**
 * Create `runs` with the types `VALUES` would have given it and bulk-append the
 * rows. Parsing every value as a SQL literal took 28 s for 100,000 rows.
 *
 * @returns False, leaving no `runs` table, when a column needs the literal path
 */
async function bulkLoad(
  conn: DuckDBConnection,
  names: readonly string[],
  rows: readonly ParquetRow[],
): Promise<boolean> {
  const api = await duckApi();
  const columns: string[] = [];
  const writers: CellWriter[] = [];
  for (const name of names) {
    const type = await columnType(conn, rows, name);
    const writer = type === undefined ? undefined : writerFor(type, api);
    if (writer === undefined) return false;
    columns.push(`${duckIdent(name)} ${type}`);
    writers.push(writer);
  }
  await conn.run(`CREATE TABLE runs (${columns.join(", ")})`);
  await appendRows(conn, names, writers, rows);
  return true;
}

/**
 * True when `value` goes into a column of `kind` with the same type and the
 * same printed result a rebuild gives. A rebuild types a column from all its
 * values together, so any value that would widen it is refused.
 *
 * @param kind - The column's kind
 * @param value - The new row's value
 */
function fits(kind: ColumnKind, value: string | number | boolean | null): boolean {
  if (value === null) return true;
  switch (kind.kind) {
    case "null":
      return false;
    case "text":
      return typeof value === "string";
    case "bool":
      return typeof value === "boolean";
    case "int":
      return (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        (kind.bits === 64 || Math.abs(value) <= INT32_MAX)
      );
    case "decimal": {
      if (typeof value !== "number" || !Number.isFinite(value)) return false;
      const text = String(value);
      if (/e/i.test(text)) return false;
      const [whole = "", fraction = ""] = text.replace("-", "").split(".");
      return fraction.length <= kind.scale && whole.length <= kind.width - kind.scale;
    }
  }
}

/** A `runs` table on one connection that grows by append. */
export interface RunsTable {
  /**
   * Make the table hold exactly `events`, which only ever grows by appending.
   *
   * @param events - Every event so far, oldest first
   * @returns What it took: nothing, an insert of the new events, or a rebuild
   */
  sync(events: readonly WideEvent[]): Promise<"same" | "appended" | "rebuilt">;
  /**
   * Delete the rows of `events` that left the list, without a rebuild. A column
   * only they had stays, all `NULL`, until the next rebuild.
   *
   * @param ids - Ids of the removed events the table holds
   */
  remove(ids: readonly string[]): Promise<void>;
  /** Forget what is held: the next `sync` rebuilds (a query may have written to the table). */
  invalidate(): void;
}

/**
 * Keep a `runs` table on `conn`.
 *
 * @param conn - DuckDB connection
 */
export function createRunsTable(conn: DuckDBConnection): RunsTable {
  let held = 0;
  let columns: ReadonlyMap<string, ColumnKind | undefined> | undefined;

  /** One per column, in order; only read once every column's kind is known. */
  let writers: CellWriter[] = [];

  const rebuild = async (events: readonly WideEvent[]): Promise<"rebuilt"> => {
    columns = undefined; // a build that throws leaves no table to append to
    await materialiseRunsTable(conn, events);
    held = events.length;
    if (events.length === 0) return "rebuilt";
    const described = await duckQuery(conn, `SELECT column_name, column_type FROM (DESCRIBE runs)`);
    const api = await duckApi();
    writers = described.map((c) => writerFor(String(c.column_type), api)!);
    columns = new Map(described.map((c) => [String(c.column_name), kindOf(String(c.column_type))]));
    return "rebuilt";
  };

  return {
    async remove(ids) {
      if (columns === undefined || ids.length === 0) return;
      try {
        for (let from = 0; from < ids.length; from += DELETE_CHUNK) {
          const list = ids
            .slice(from, from + DELETE_CHUNK)
            .map(duckLiteral)
            .join(", ");
          await conn.run(`DELETE FROM runs WHERE id IN (${list})`);
        }
        held -= ids.length;
      } catch {
        columns = undefined; // the next sync rebuilds from the events
      }
    },
    invalidate() {
      columns = undefined;
    },
    async sync(events) {
      if (events.length === held && columns !== undefined) return "same";
      if (columns === undefined || events.length < held) return rebuild(events);
      const rows = events.slice(held).map(wideEventToRow);
      for (const row of rows) {
        for (const [key, value] of Object.entries(row)) {
          const kind = columns.get(key);
          if (kind === undefined || !fits(kind, value)) return rebuild(events);
        }
      }
      try {
        await appendRows(conn, [...columns.keys()], writers, rows);
        held = events.length;
        return "appended";
      } catch {
        // The column type refused a value the check let through: rebuild is the reference.
        return rebuild(events);
      }
    },
  };
}

/**
 * Build / replace the `runs` table from wide events.
 *
 * @param conn - DuckDB connection
 * @param events - Events to materialise
 */
export async function materialiseRunsTable(
  conn: DuckDBConnection,
  events: readonly WideEvent[],
): Promise<void> {
  await conn.run(`DROP TABLE IF EXISTS runs`);
  if (events.length === 0) {
    await conn.run(`CREATE TABLE runs AS SELECT * FROM (SELECT 1 AS id WHERE FALSE)`);
    return;
  }
  const rows = events.map(wideEventToRow);
  const cols = unionKeys(rows);
  if (await bulkLoad(conn, cols, rows)) return;
  // A column of mixed types: DuckDB casts the literals themselves, or refuses.
  const colList = cols.map(duckIdent).join(", ");
  const values = rows
    .map((r) => `(${cols.map((c) => duckLiteral(r[c] ?? null)).join(", ")})`)
    .join(",\n");
  await conn.run(`CREATE TABLE runs AS SELECT * FROM (VALUES ${values}) AS t(${colList})`);
}

function unionKeys(rows: readonly ParquetRow[]): string[] {
  const keys = new Set<string>();
  for (const r of rows) {
    for (const k of Object.keys(r)) keys.add(k);
  }
  return [...keys];
}
