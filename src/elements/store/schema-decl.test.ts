/**
 * Abstract store schema — declare → generate → PII.
 */

import { describe, expect, test } from "bun:test";
import {
  classificationsFromTable,
  createStoreRuntime,
  field,
  id,
  isSchemaTableDecl,
  maskRows,
  now,
  PII_MASK,
  store,
  type SqlStoreHandle,
} from "../store.ts";
import { pgliteDriver } from "../../drivers/pglite.ts";

describe("store.schema.table + field.*", () => {
  test("builds SchemaTableDecl with snake_case sql names and classifications", () => {
    const notes = store.schema.table("notes", {
      id: field.text().primaryKey().defaultFn(id),
      title: field.text().notNull(),
      body: field.text().notNull().pii(),
      createdAt: field.integer().notNull().defaultFn(now),
    });

    expect(notes.kind).toBe("schema-table");
    expect(notes.name).toBe("notes");
    expect(notes.columns.body.classification?.pii).toBe(true);
    expect(notes.columns.createdAt.sqlName).toBe("created_at");
    expect(notes.columns.createdAt.sqlType).toBe("integer");
    expect(notes.columns.id.defaultFnKind).toBe("id");
    expect(notes.columns.createdAt.defaultFnKind).toBe("now");
    expect(typeof notes.id.getSQL).toBe("function");
    expect(() => notes.id.getSQL()).toThrow(/type bridge/);
  });

  test("PII masks via declaration path without Drizzle metadata", async () => {
    const notes = store.schema.table("notes", {
      id: field.text().primaryKey(),
      email: field.text().notNull().pii(),
    });

    // Direct read — no Drizzle duck-typing.
    const fromTable = classificationsFromTable(notes);
    expect(fromTable.email?.pii).toBe(true);

    const views = store.schema.table("views", {
      id: field.text().primaryKey(),
      ownerEmail: field.text().pii(),
    });
    const fromViews = classificationsFromTable(views);
    expect(fromViews.ownerEmail?.pii).toBe(true);
    expect(fromViews.owner_email?.pii).toBe(true);

    const decl = store.sql("notes", { schema: { notes } });
    const runtime = createStoreRuntime({
      drivers: {},
      sql: { notes: { name: "notes", primary: {} } },
    });
    // Register so classificationsFor merges table columns.
    runtime.register(decl);

    const masked = maskRows([{ id: "1", email: "a@b.c" }], {
      classifications: new Map([["notes.email", { pii: true }]]),
      table: "notes",
    });
    expect(masked[0]!.email).toBe(PII_MASK);

    // Runtime path: open handle and query — ensure classificationsFromTable feeds mask.
    const { memorySqlDriver } = await import("../../drivers/index.ts");
    const rt = createStoreRuntime({
      drivers: { sql: memorySqlDriver },
      sql: { notes: { name: "notes", primary: {} } },
    });
    rt.register(decl);
    const handle = (await rt.open(decl, {
      effects: { writes: ["sql:notes"], reads: ["sql:notes"] },
    })) as SqlStoreHandle;
    await handle.ensureTable(notes);
    await handle.insert(notes).values({ id: "1", email: "secret@example.com" });
    const rows = await handle.select().from(notes);
    expect(rows[0]!.email).toBe(PII_MASK);
  });

  test("a `name` column does not break insert / select", async () => {
    const teams = store.schema.table("teams", {
      id: field.text().primaryKey(),
      key: field.text().notNull(),
      name: field.text().notNull(),
    });

    expect(teams.kind).toBe("schema-table");
    expect(teams.tableName).toBe("teams");
    expect(typeof teams.name).toBe("object");
    expect(teams.columns.name.sqlName).toBe("name");

    const { memorySqlDriver } = await import("../../drivers/index.ts");
    const decl = store.sql("app", { schema: { teams } });
    const rt = createStoreRuntime({
      drivers: { sql: memorySqlDriver },
      sql: { app: { name: "app", primary: {} } },
    });
    rt.register(decl);
    const handle = (await rt.open(decl, {
      effects: { writes: ["sql:app"], reads: ["sql:app"] },
    })) as SqlStoreHandle;
    await handle.insert(teams).values({ id: "team_eng", key: "ENG", name: "Engineering" });
    const rows = await handle.select().from(teams);
    expect(rows).toEqual([{ id: "team_eng", key: "ENG", name: "Engineering" }]);
  });

  test("a `kind` column does not hide the table discriminant", () => {
    const tasks = store.schema.table("tasks", {
      id: field.text().primaryKey(),
      kind: field.text().notNull(),
    });
    expect(isSchemaTableDecl(tasks)).toBe(true);
    expect(tasks.kind).toBe("schema-table");
    expect(tasks.columns.kind.sqlName).toBe("kind");
  });
});

describe("column references", () => {
  const links = store.schema.table("links", {
    id: field.text().primaryKey(),
    code: field.text().notNull().unique(),
    url: field.text().notNull(),
    userId: field.text().notNull(),
    clicks: field.integer().notNull().default(0),
    createdAt: field.integer().notNull(),
  });

  const daily = store.schema.table("daily", {
    id: field.text().primaryKey(),
    code: field
      .text()
      .notNull()
      .references(() => links.code),
    day: field.text().notNull(),
    clicks: field.integer().notNull().default(0),
  });

  test("column own-property ergonomics for references", () => {
    expect(daily.columns.code.references).toBeDefined();
    expect(daily.columns.code.references!.ref().key).toBe("code");
    expect(daily.columns.code.references!.ref().tableName).toBe("links");
    expect(links.code.sqlName).toBe("code");
  });
});

describe("store.schema RLS extras", () => {
  test("helpers stamp rls + named policies", () => {
    const bookings = store.schema.table(
      "bookings",
      {
        id: field.text().primaryKey(),
        owner: field.text().notNull(),
      },
      [
        store.schema.policy.gate("member", { for: "select" }),
        store.schema.policy.owner("owner", { for: "all" }),
        store.schema.policy.scope("booking:create", { for: "insert" }),
      ],
    );
    expect(bookings.rls).toBe(true);
    expect(bookings.policies?.map((p) => p.name)).toEqual([
      "gate_member_select",
      "owner_owner_all",
      "scope_booking_create_insert",
    ]);
  });

  test("rls() without policies marks the table", () => {
    const notes = store.schema.table("notes", { id: field.text().primaryKey() }, [
      store.schema.rls(),
    ]);
    expect(notes.rls).toBe(true);
    expect(notes.policies).toBeUndefined();
  });
});

describe("automatic table creation and row-level security", () => {
  test("a missing table that declares policies is refused, not created bare", async () => {
    const secured = store.schema.table("secured", { id: field.text().primaryKey() }, [
      store.schema.rls(),
    ]);
    const decl = store.sql("app", { schema: { secured } });
    const rt = createStoreRuntime({
      drivers: { sql: pgliteDriver },
      sql: { app: { name: "app", primary: { url: "memory://secured-ddl" } } },
    });
    rt.register(decl);
    const handle = (await rt.open(decl, {
      effects: { writes: ["sql:app"], reads: ["sql:app"] },
    })) as SqlStoreHandle;
    await expect(handle.insert(secured).values({ id: "1" })).rejects.toThrow(
      "declares row-level security",
    );
    await rt.close();
  });
});
