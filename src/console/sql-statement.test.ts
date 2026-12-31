/** The Console's one classifier of typed SQL, read by the server and the page. */
import { describe, expect, test } from "bun:test";

import { classifySql, type SqlKind } from "./sql-statement.ts";

/** Text, kind, command, and the written table (`schema.name`), `+returning` when it has one. */
const TEXTS: readonly (readonly [string, SqlKind, string, string?])[] = [
  ["SELECT 1", "read", "SELECT"],
  ["  (SELECT 1) UNION (SELECT 2)", "read", "SELECT"],
  ["VALUES (1)", "read", "VALUES"],
  ["TABLE notes", "read", "TABLE"],
  ["SHOW search_path", "read", "SHOW"],
  ["EXPLAIN SELECT 1", "read", "EXPLAIN"],
  ["EXPLAIN (COSTS OFF) SELECT 1", "read", "EXPLAIN"],
  ["EXPLAIN DELETE FROM notes", "read", "EXPLAIN"],
  ["EXPLAIN SELECT analyze FROM t", "read", "EXPLAIN"],
  ["SELECT 'DELETE FROM notes'", "read", "SELECT"],
  ['SELECT "update" FROM t', "read", "SELECT"],
  ["SELECT $$; DROP TABLE t$$", "read", "SELECT"],
  ["SELECT $tag$ ; delete $tag$", "read", "SELECT"],
  ["SELECT E'it\\'s; DROP TABLE t'", "read", "SELECT"],
  ["-- DELETE FROM notes\nSELECT 1", "read", "SELECT"],
  ["/* a /* nested */ DELETE */ SELECT 1", "read", "SELECT"],
  ["WITH x AS (SELECT 1) SELECT * FROM x", "read", "SELECT"],
  ["WITH update AS (SELECT 1) SELECT * FROM update", "read", "SELECT"],
  ["SELEC 1", "read", "SELEC"],
  ["", "read", ""],
  ["INSERT INTO notes (title) VALUES ('a')", "write", "INSERT", "notes"],
  [
    "insert into public.notes default values returning id",
    "write",
    "INSERT",
    "public.notes+returning",
  ],
  ['UPDATE ONLY "My Table" SET a = 1', "write", "UPDATE", "My Table"],
  ["UPDATE Notes AS n SET title = 'returning'", "write", "UPDATE", "notes"],
  ["UPDATE notes SET title = (SELECT 1 AS returning)", "write", "UPDATE", "notes"],
  ['DELETE FROM oke."oke_outbox" RETURNING *', "write", "DELETE", "oke.oke_outbox+returning"],
  [
    "MERGE INTO ONLY notes n USING src s ON n.id = s.id WHEN MATCHED THEN DELETE",
    "write",
    "MERGE",
    "notes",
  ],
  ["-- why\n/* and */ DELETE FROM notes", "write", "DELETE", "notes"],
  ["WITH x AS (SELECT 1) UPDATE notes SET a = 1", "write", "UPDATE", "notes"],
  [
    "WITH RECURSIVE x(n) AS MATERIALIZED (SELECT 1), y AS (SELECT 2) DELETE FROM notes",
    "write",
    "DELETE",
    "notes",
  ],
  ["DELETE FROM notes;", "write", "DELETE", "notes"],
  ["CREATE TABLE t (id text)", "other", "CREATE"],
  ["create index on notes (title)", "other", "CREATE"],
  ["ALTER TABLE notes ADD COLUMN a text", "other", "ALTER"],
  ["DROP TABLE notes", "other", "DROP"],
  ["TRUNCATE notes", "other", "TRUNCATE"],
  ["GRANT SELECT ON notes TO public", "other", "GRANT"],
  ["REVOKE SELECT ON notes FROM public", "other", "REVOKE"],
  ["CALL do_it()", "other", "CALL"],
  ["DO $$ BEGIN END $$", "other", "DO"],
  ["COPY notes TO STDOUT", "other", "COPY"],
  ["SET role app", "other", "SET"],
  ["ANALYZE notes", "other", "ANALYZE"],
  ["VACUUM notes", "other", "VACUUM"],
  ["EXPLAIN ANALYZE SELECT 1", "other", "EXPLAIN ANALYZE"],
  ["explain analyse delete from notes", "other", "EXPLAIN ANALYZE"],
  ["EXPLAIN VERBOSE ANALYZE SELECT 1", "other", "EXPLAIN ANALYZE"],
  ["EXPLAIN (ANALYZE, BUFFERS) SELECT 1", "other", "EXPLAIN ANALYZE"],
];

describe("classifySql", () => {
  for (const [text, kind, command, written] of TEXTS) {
    test(JSON.stringify(text), () => {
      const found = classifySql(text);
      const { target } = found;
      const table = target && [target.schema, target.name].filter(Boolean).join(".");
      expect([
        found.kind,
        found.command,
        table && `${table}${found.returning ? "+returning" : ""}`,
      ]).toEqual([kind, command, written]);
    });
  }

  test("counts statements, and a batch is as strict as its strictest one", () => {
    expect(classifySql("SELECT 1; SELECT 2;")).toMatchObject({ kind: "read", statements: 2 });
    expect(classifySql("SELECT 1; DELETE FROM notes")).toMatchObject({
      kind: "write",
      statements: 2,
    });
    expect(classifySql("DELETE FROM notes; DROP TABLE notes")).toMatchObject({ kind: "other" });
    expect(classifySql("SELECT 1; -- DELETE FROM notes")).toMatchObject({
      kind: "read",
      statements: 1,
    });
  });
});
