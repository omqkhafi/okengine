/**
 * `createTestApp` with tenancy: `loginAs({ tenantId })` and the `{ tenant }`
 * call override decide what `fx.store(db)` sees. The same isolation enforced by
 * RLS policies is in `create-test-app.signed.test.ts`.
 */

import { expect, test } from "bun:test";
import { schema, t as c, table } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";
import { z } from "zod";
import { gate } from "../elements/gate.ts";
import { store } from "../elements/store.ts";
import { oke } from "../kernel/app.ts";
import { flow, resetFlowSeq } from "../kernel/flow.ts";
import { on, resetBindings } from "../kernel/on.ts";
import { http } from "../kernel/triggers.ts";
import { createTestApp } from "./create-test-app.ts";

const documents = table("documents", { id: c.text().primaryKey(), title: c.text() });
const docSchema = schema({
  tables: [documents],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

test("loginAs({ tenantId }) and the { tenant } override scope reads, writes and the read cache", async () => {
  resetBindings();
  resetFlowSeq();
  const member = gate.policy("member", ({ auth }) => !!auth.userId && !!auth.verified);
  const docs = store.sql("docs", { schema: docSchema });

  on(
    http
      .post("/docs", {
        in: z.object({ title: z.string() }),
        out: z.object({ tenantId: z.string().nullable() }),
      })
      .gate(member),
    flow("docs.create", {
      effects: { writes: ["sql:docs"] },
      do: async (input, fx) => {
        await fx.store(docs).documents.insert({ id: fx.id(), title: input.title });
        return { tenantId: fx.tenant.id };
      },
    }),
  );
  on(
    http.get("/docs", { out: z.array(z.string()) }).gate(member),
    flow("docs.list", {
      effects: { reads: ["sql:docs"] },
      do: async (_input, fx) => {
        const rows = await fx.store(docs).documents.find({ limit: 50 });
        return rows.map((row) => row.title).sort();
      },
    }),
  );

  const app = oke({
    name: "tenant-app",
    gate: { policies: [member], auth: { tenant: true } },
    stores: [docs],
    env: "test",
  });
  const t = await createTestApp(app, { capability: "open", gates: [member] });
  const create = async (title: string, as: object) => {
    const res = await t.api.docs!.create!({ title }, as as never);
    expect(res.error).toBeNull();
    return (res.data as { tenantId: string | null }).tenantId;
  };
  const list = async (as: object) => {
    const res = await t.api.docs!.list!(undefined, as as never);
    expect(res.error).toBeNull();
    return res.data;
  };
  try {
    const alice = await t.auth.loginAs({ id: "alice", tenantId: "acme" });
    const bob = await t.auth.loginAs({ id: "bob", tenantId: "globex" });
    expect(alice.tenantId).toBe("acme");
    expect(bob.tenantId).toBe("globex");

    expect(await create("Acme Roadmap", { as: alice })).toBe("acme");
    expect(await create("Globex Secrets", { as: bob })).toBe("globex");
    expect(await list({ as: alice })).toEqual(["Acme Roadmap"]);
    expect(await list({ as: bob })).toEqual(["Globex Secrets"]);

    // The override moves the write and the read, for the same principal.
    expect(await create("Globex Alice", { as: alice, tenant: "globex" })).toBe("globex");
    expect(await list({ as: alice })).toEqual(["Acme Roadmap"]);
    expect(await list({ as: alice, tenant: "globex" })).toEqual(["Globex Alice", "Globex Secrets"]);
  } finally {
    await t.close();
  }
});
