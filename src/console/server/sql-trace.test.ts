/** What the SQL box masks for a text, without a database. */
import { describe, expect, test } from "bun:test";

import { traceSql, type TracedTable } from "./sql-trace.ts";

const table = (columns: readonly string[], personal: readonly string[]): TracedTable => ({
  schema: undefined,
  columns: new Set(columns),
  personal: new Set(personal),
});
const catalog = new Map([
  ["people", table(["id", "name", "email"], ["email", "name"])],
  ["tasks", table(["id", "title", "owner_email"], ["owner_email"])],
  ["plans", table(["id", "name"], [])],
]);

/** The masked positions of a result with these columns, or `"untraced"`. */
function masked(text: string, columns: readonly string[]): readonly string[] | "untraced" {
  const trace = traceSql(text, catalog);
  if (!trace.traced) return "untraced";
  const mask = trace.mask(columns);
  return columns.filter((_, i) => mask[i]);
}

describe("traceSql", () => {
  test.each([
    ["select id, email from people", ["id", "email"], ["email"]],
    ['select "email" as e from "people"', ["e"], ["e"]],
    ["select p.email e from public.people as p", ["e"], ["e"]],
    ["select distinct on (email) id, email from people", ["id", "email"], ["email"]],
    ["select email is distinct from 'x' as other from people", ["other"], ["other"]],
    ["select lower(email), upper(id) from people", ["lower", "upper"], ["lower"]],
    ["select case when id = '1' then email end from people", ["case"], ["case"]],
    ["select row_to_json(people) from people", ["row_to_json"], ["row_to_json"]],
    ["select p::text from people p", ["p"], ["p"]],
    // Attribute notation calls a function on the whole row.
    ["select p.to_json as j from people p", ["j"], ["j"]],
    ["select people.row_to_json from people", ["row_to_json"], ["row_to_json"]],
    ["select people.email from (people cross join plans)", ["email"], ["email"]],
    ["select to_jsonb(p.*) from people p", ["to_jsonb"], ["to_jsonb"]],
    ["select (people).email from people", ["email"], ["email"]],
    ["select array[email] from people", ["array"], ["array"]],
    ["select id::text, email::varchar(9) from people", ["id", "email"], ["email"]],
    ["select * from people", ["id", "name", "email"], ["name", "email"]],
    ["select p.*, 1 as one from people p", ["id", "email", "one"], ["email"]],
    ["select t.title, p.* from tasks t, people p", ["title", "id", "email"], ["email"]],
    ["select name from plans", ["name"], []],
    ["select count(*), count(email) as n from people", ["count", "n"], []],
    ["select 'email' as label from people", ["label"], []],
    ["select 1 -- email\nfrom people", ["?column?"], []],
    ["select generate_series(1, 3)", ["generate_series"], []],
    ["select table_name from information_schema.tables", ["table_name"], []],
    ["select tablename from pg_tables", ["tablename"], []],
    ["explain select email from people", ["QUERY PLAN"], []],
    ["update people set name = 'x' where id = '1' returning id, email", ["id", "email"], ["email"]],
    ["delete from people returning *", ["id", "email"], ["email"]],
    [
      "insert into people (id, email) values ('1', 'a@b.c') returning email as e",
      ["e"],
      ["e"],
    ],
    ["update plans set id = id returning id", ["id"], []],
    ["with s as (select id from plans) select id from s", ["id"], []],
  ] as const)("%s", (text, columns, expected) => {
    expect(masked(text, columns)).toEqual([...expected]);
  });

  test.each([
    "select e from (select email as e from people) s",
    "select * from (select email from people) s",
    "with s as (select email as e from people) select e from s",
    "with plans as (select email as id from people) select id from plans",
    "select id from plans union select email from people",
    "select (select email from people limit 1) as e",
    "select array(select email from people)",
    "select e from plans, lateral (select email as e from people) s",
    "select my_function(id) from plans",
    'select "query_to_xml"(\'select email from people\', true, true, \'\')',
    "select * from people_view",
    "select z from people as p(x, y, z)",
    "select p.z from people p (x, y, z)",
    'select U&"\\0065mail" as e from people',
    "select e from (select 1) s, people",
    "select plans.name from plans join tasks on true, people",
    "select most_common_vals from pg_stats",
    "select query from pg_catalog.pg_stat_activity",
    "select * from other.people",
    "values ((select email from people limit 1))",
    "update plans set id = p.email from people p returning id",
    "update people set id = email returning id",
    "update people p set id = p::text returning id",
    "insert into plans (id) select email from people returning id",
    "insert into people (id) values ('1') on conflict (id) do update set id = people.email returning id",
  ])("does not trace %s", (text) => {
    expect(masked(text, ["a"])).toBe("untraced");
  });

  test("traces everything when no table holds anything personal", () => {
    const trace = traceSql("select query_to_xml('x') from nowhere", new Map([["plans", table(["id"], [])]]));
    expect(trace.traced).toBe(true);
  });
});
