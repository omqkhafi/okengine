/** Types of `fx.live(table, { query })`: checked by `tsc`, never run. */
import { describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";

import { store } from "../elements/store/declare.ts";
import type { Fx } from "./fx.ts";

const tasks = table("tasks", { id: t.identity(), title: t.text() }, { watch: watch() });
const quiet = table("quiet", { id: t.identity() });
const db = store.sql("db", { schema: schema({ tables: [tasks, quiet] }) });

function typed(fx: Fx): void {
  const s = fx.store(db);
  fx.live(s.tasks, { query: { where: { title: "a" }, orderBy: { id: "asc" }, limit: 5 } });
  // @ts-expect-error `limit` is required
  fx.live(s.tasks, { query: { where: { title: "a" } } });
  // @ts-expect-error not a column
  fx.live(s.tasks, { query: { where: { nope: 1 }, limit: 5 } });
  // @ts-expect-error the table declares no watch()
  fx.live(s.quiet, { query: { limit: 5 } });
}

describe("fx.live types", () => {
  test("are checked by the typecheck", () => {
    expect(typed).toBeFunction();
  });
});
