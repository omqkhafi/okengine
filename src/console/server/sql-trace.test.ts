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
  if (mask === undefined) return "untraced";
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
    ["select p.*, 1 as one from people p", ["id", "name", "email", "one"], ["name", "email"]],
    [
      "select t.title, p.* from tasks t, people p",
      ["title", "id", "name", "email"],
      ["name", "email"],
    ],
    ["select name from plans", ["name"], []],
    ["select count(*), count(email) as n from people", ["count", "n"], []],
    ["select 'email' as label from people", ["label"], []],
    ["select 1 -- email\nfrom people", ["?column?"], []],
    ["select generate_series(1, 3)", ["generate_series"], []],
    ["select table_name from information_schema.tables", ["table_name"], []],
    ["select tablename from pg_tables", ["tablename"], []],
    ["explain select email from people", ["QUERY PLAN"], []],
    ["update people set name = 'x' where id = '1' returning id, email", ["id", "email"], ["email"]],
    ["delete from people returning *", ["id", "name", "email"], ["name", "email"]],
    ["insert into people (id, email) values ('1', 'a@b.c') returning email as e", ["e"], ["e"]],
    ["update plans set id = id returning id", ["id"], []],
    ["with s as (select id from plans) select id from s", ["id"], []],
    // A reserved word after `as` is a label, and the list goes on.
    ["select id as order, email from people", ["order", "email"], ["email"]],
    ["select id as limit, email from people", ["limit", "email"], ["email"]],
    ["select id as from, email from people", ["from", "email"], ["email"]],
    ["update people set id = 'Q' returning id as order, email", ["order", "email"], ["email"]],
    ["select id email from people;", ["email"], []],
    ["select p.* from people as p;", ["id", "name", "email"], ["name", "email"]],
    ["select (array[1, 2])[1:email] as slice from people", ["slice"], ["slice"]],
    ["select date '2020-01-01' as d, extract(epoch from now()) from people", ["d", "e"], []],
    ["select id::double precision d, 1 one, null nothing from people", ["d", "one", "n"], []],
    ["select array[id, id], email from people", ["array", "email"], ["email"]],
    ["select g from generate_series(1, 3) g, people", ["g"], []],
    ["select n, email from generate_series(1, 3) g(n), people", ["n", "email"], ["email"]],
    ["select v, email from (values (1)) s(v), people", ["v", "email"], ["email"]],
    ["select id from people where email = 'a' order by name", ["id"], []],
    [
      "insert into people (id) values ('1') on conflict (id) do update set id = excluded.id returning email",
      ["email"],
      ["email"],
    ],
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
    "select \"query_to_xml\"('select email from people', true, true, '')",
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
    "insert into people (id) values ('1') on conflict (id) do update set id = excluded.email returning id",
    "select u from people p, unnest(array[p.email]) u",
    "select u.u from people p, unnest(array[p.email]) u",
    "select x from people p, jsonb_array_elements(to_jsonb(array[p.email])) x",
    "select x from people p, lateral (values (p.email)) v(x)",
    "select j from (people p cross join plans) as j",
    "select j from people join tasks using (id) as j",
    "select (t).* from tasks t",
    "select public.tasks.* from tasks",
    "select (plans).*, email from plans, people",
    "select array[id, name], (t).* from tasks t",
    "select * from people join plans using (id)",
    "insert into people (id, email, name) table people returning name",
    "update tasks set title = 'x' returning old",
    "update tasks set title = 'x' returning to_json(new)",
    "update tasks set title = 'x' returning old.*",
    "select unheard_of from people",
    "select p.unheard_of from people p",
    "select plans.my_function from plans, people",
    "select other.lower(id) from people",
    "merge into people t using plans s on t.id = s.id when not matched then insert (id) values (s.nope)",
  ])("does not trace %s", (text) => {
    expect(masked(text, ["a"])).toBe("untraced");
  });

  test("is not traced when the list does not account for the result's columns", () => {
    expect(masked("select id from people", ["id", "email"])).toBe("untraced");
    expect(masked("select * from people", ["id", "name", "email", "extra"])).toBe("untraced");
  });

  test("traces everything when no table holds anything personal", () => {
    const trace = traceSql(
      "select query_to_xml('x') from nowhere",
      new Map([["plans", table(["id"], [])]]),
    );
    expect(trace.traced).toBe(true);
  });
});
