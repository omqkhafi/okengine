/**
 * `createTestApp` on a signed `rlsTenancy` schema (`okeSession`): the shared
 * PGlite gets the schema, its verifier functions and its signing keys from
 * `okmodel/testing`, and the app's client is the harness's, which runs under a
 * role that owns nothing: a scoped statement is accepted and another tenant
 * reads nothing. The engine tables are in the schema, so the engine state
 * (signals, runs) goes through that client too.
 */
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";

import { resetStores, store } from "../elements/store/declare.ts";
import { okeSession } from "../elements/store/session.ts";
import { signal } from "../elements/signal.ts";
import { oke } from "../kernel/app.ts";
import { createFx } from "../kernel/fx.ts";
import { flow, resetFlowSeq } from "../kernel/flow.ts";
import { on, resetBindings } from "../kernel/on.ts";
import { http } from "../kernel/triggers.ts";
import { okeTables } from "../tables/index.ts";
import { createTestApp } from "./create-test-app.ts";

const session = okeSession({ keys: ["create-test-app-context-key-0123456789abcdef"] });
const notes = table("notes", { id: t.identity(), title: t.text() });
const noteAdded = signal.once("note-added", { retries: 1, deadLetter: true });
const appSchema = schema({
  tables: [...okeTables, notes],
  tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
  session,
});

/** The app, rebuilt for each harness so a flow's bindings never leak between them. */
function build() {
  resetBindings();
  resetFlowSeq();
  resetStores();
  const db = store.sql("db", { schema: appSchema });
  on(
    http.post("/notes", { in: z.object({ title: z.string() }), out: z.boolean() }),
    flow("notes.create", {
      effects: { writes: ["sql:db"], emits: ["note-added"] },
      do: async ({ title }, fx) => {
        await fx.store(db).notes.insert({ title });
        await fx.emit(noteAdded, { title });
        return true;
      },
    }),
  );
  on(
    noteAdded,
    flow("notes.echo", {
      effects: { writes: ["sql:db"] },
      do: async ({ title }, fx) => {
        await fx.store(db).notes.insert({ title: `${title}, again` });
      },
    }),
  );
  const app = oke({
    name: "signed-harness",
    stores: [db],
    gate: { auth: { tenant: true } },
    signals: [noteAdded],
    env: "test",
  });
  return { app, db };
}

describe("createTestApp — signed rlsTenancy schema", () => {
  test("a scoped write, its consumer and the read are accepted, by a second app too", async () => {
    for (const title of ["first", "second"]) {
      const { app, db } = build();
      const harness = await createTestApp(app, { capability: "open" });
      try {
        const acme = await harness.auth.loginAs({ tenantId: "acme" });
        expect((await harness.api.notes!.create!({ title }, { as: acme })).error).toBeNull();
        await harness.signals.drain();
        const read = (tenantId: string) =>
          createFx({
            flow: "probe",
            storeRuntime: harness.app.bootResult!.store!,
            tenantEnabled: true,
            tenant: { id: tenantId },
          })
            .store(db)
            .notes.find({ limit: 5 });
        expect((await read("acme")).map((row) => row.title)).toEqual([title, `${title}, again`]);
        expect(await read("other")).toEqual([]);
      } finally {
        await harness.close();
      }
    }
  });
});
