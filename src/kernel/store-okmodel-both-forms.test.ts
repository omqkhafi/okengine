/**
 * `store.sql` in both forms in one app: the table-record form and an OKModel
 * schema. The app boots, serves a request through the old store, and stops
 * with the OKModel client closed.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { columnTenancy, global } from "okmodel/tenancy";
import { z } from "zod";
import { gate } from "../elements/gate.ts";
import { field, id, store } from "../elements/store.ts";
import { resetStores } from "../elements/store/declare.ts";
import { oke } from "./app.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

beforeEach(() => {
  resetBindings();
  resetFlowSeq();
  resetStores();
});

afterEach(() => {
  resetBindings();
  resetFlowSeq();
  resetStores();
});

const notes = store.schema.table("notes", {
  id: field.text().primaryKey().defaultFn(id),
  title: field.text().notNull(),
});

const widgets = table(
  "widgets",
  { id: t.text().primaryKey(), label: t.text() },
  {
    tenancy: global("test"),
  },
);
const modelSchema = schema({
  tables: [widgets],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

describe("store.sql — table record and OKModel schema in one app", () => {
  test("boots, serves through the old store, and shuts down cleanly", async () => {
    const legacy = store.sql("legacy", { schema: { notes } });
    const modern = store.sql("modern", { schema: modelSchema });

    on(
      http
        .post("/notes", {
          in: z.object({ title: z.string() }),
          out: z.object({ id: z.string() }),
        })
        .public(),
      flow("notes.create", {
        effects: { reads: ["sql:legacy"], writes: ["sql:legacy"] },
        do: async (input: { title: string }, fx) => {
          const noteId = `n-${input.title}`;
          await fx.store(legacy).insert(notes).values({ id: noteId, title: input.title });
          const rows = await fx.store(legacy).select().from(notes);
          return { id: String(rows[0]?.id) };
        },
      }),
    );

    const app = oke({
      name: "both-forms",
      stores: [legacy, modern],
      gate: { policies: [gate.public] },
      env: "test",
      startScheduler: false,
    });
    await app.boot({
      env: "test",
      startScheduler: false,
      config: { drivers: { store: { sql: "pglite" } } },
    } as never);

    const res = await app.fetch(
      new Request("http://localhost/notes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Harbor" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { id: "n-Harbor" }, error: null });

    const booted = app.bootResult?.store;
    expect(booted?.model("modern")).toBeDefined();
    expect(booted?.model("legacy")).toBeUndefined();

    await app.stop();
    expect(booted?.model("modern")).toBeUndefined();
  });
});
