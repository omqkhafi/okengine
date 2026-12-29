/**
 * All five trigger kinds — effects inferred through `fx` for each.
 */
import { on, flow, http, internal, signal, store, clock } from "okengine";
import { schema, t, table } from "okmodel/pg";

/** The const is not the table's name: a CDC trigger must take the name. */
export const orderRows = table("orders", { id: t.text().primaryKey(), status: t.text() });
export const links = table("links", {
  code: t.text().primaryKey(),
  clicks: t.integer(),
  createdAt: t.integer(),
});
export const db = store.sql("db", { schema: schema({ tables: [orderRows, links] }) });

export const linkClicked = signal.once("link-clicked", { retries: 3, deadLetter: true });

// ① HTTP
export const create = on(
  http.post("/orders"),
  flow("triggers.http", {
    do: async (input, fx) => {
      await fx.store(db).orders.insert(input);
      return { ok: true };
    },
  }),
);

// ② CLOCK / every
export const cleanup = clock("cleanup", { every: "10m" });
on(
  cleanup,
  flow("triggers.every", {
    do: (_, fx) => fx.store(db).links.delete({ where: { createdAt: 0 } }),
  }),
);

// ③ SIGNAL
on(
  linkClicked,
  flow("triggers.signal", {
    do: async ({ code }, fx) => {
      const { clicks } = await fx.store(db).links.update({ where: { code }, set: { clicks: 1 } });
      await fx.emit(linkClicked, { code, clicks });
    },
  }),
);

// ④ CDC
on(
  db.table(orderRows).changed(),
  flow("triggers.cdc", {
    do: ({ table, op, key }, fx) => fx.store(db).orders.insert({ table, op, key }),
  }),
);

// ⑤ INTERNAL / call-only
export const stats = on(
  internal,
  flow("triggers.internal", {
    do: async ({ code }, fx) => {
      const row = await fx.store(db).links.one({ where: { code } });
      return row?.clicks ?? 0;
    },
  }),
);
