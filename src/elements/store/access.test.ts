/**
 * `access()`: the declaration, and what PostgreSQL lets each caller do. The
 * database cases need `OKE_TEST_POSTGRES_URL` (an admin login, PostgreSQL 16 or
 * later): the four logins `okm roles apply` creates, with passwords, and the
 * schema applied with `okm generate` and `okm migrate apply`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "okmodel/pg/bun";
import { sessionSettings } from "okmodel/session";

import { checkScopes, scopeCatalogOf, scopeResourceOf } from "../../auth/scopes.ts";
import { assertBootScopes, declaredScopesOf } from "../../auth/scopes-boot.ts";
import { signedPostgres, type SignedPostgres } from "../../kernel/signed-db.fixture.ts";
import { sessionValuesOf } from "../../kernel/principal-context.ts";
import { identityOf } from "../../kernel/principal.ts";
import type { Manifest } from "../../manifest/types.ts";
import { OKE_TEST_POSTGRES_URL } from "../../tables/test-helpers.ts";
import { accessSchema } from "./access.fixture.ts";
import { access } from "./access.ts";
import { store } from "./declare.ts";
import { okeSession } from "./session.ts";

const KEY = "access-test-context-key-0123456789abcdefgh";
const session = okeSession({ keys: [KEY] });

const policiesOf = (policies: () => object) => Object.keys(policies());

describe("access()", () => {
  test("one policy per command, restrictive on a tenant table", () => {
    const made = access(session, "invoices", { read: "any", create: "any" })();
    expect(Object.keys(made)).toEqual([
      "access_read",
      "access_create",
      "access_update",
      "access_delete",
    ]);
    for (const policy of Object.values(made)) {
      expect(policy).toMatchObject({ as: "restrictive" });
      expect(policy).not.toHaveProperty("to");
    }
  });

  test('"open" emits no policy on a tenant table and `true` on a shared one', () => {
    const open = { read: "open", create: "open", update: "open", delete: "open" } as const;
    expect(policiesOf(access(session, "invoices", open))).toEqual([]);
    const shared = access(session, "invoices", { ...open, shared: true })();
    expect(shared.access_read).toMatchObject({ as: "permissive", using: true });
    expect(shared.access_create).toMatchObject({ check: true });
  });

  test("an unsigned session is refused (OKE1124)", () => {
    const unsigned = sessionSettings({
      principal: { name: "app.principal", type: "text" },
      scopes: { name: "app.scopes", type: "text[]" },
    });
    expect(() => access(unsigned as never, "invoices", {})).toThrow(
      expect.objectContaining({ code: 1124 }),
    );
  });

  test('"own" without owner is refused, by type and at run time', () => {
    // @ts-expect-error "own" needs owner
    expect(() => access(session, "invoices", { read: "own" })).toThrow(
      expect.objectContaining({ code: 1124 }),
    );
    for (const options of [{ read: "mine" }, { udpate: "any" }]) {
      expect(() => access(session, "invoices", options as never)).toThrow(
        expect.objectContaining({ code: 1124 }),
      );
    }
  });

  test("the resource is a scope resource: a camelCase table is named in snake_case", () => {
    expect(() => access(session, "orderItems", {})).toThrow(
      expect.objectContaining({ code: 1400 }),
    );
    expect(() => access(session, "invoices.total", {})).toThrow(
      expect.objectContaining({ code: 1124 }),
    );
    expect(["orderItems", "order_items", "APIKeys"].map(scopeResourceOf)).toEqual([
      "order_items",
      "order_items",
      "api_keys",
    ]);
  });

  test("boot checks the resources against the app's tables", () => {
    const { schema } = accessSchema([KEY]);
    const stores = [store.sql("db", { schema })];
    const manifest = (tables: readonly string[]) =>
      ({
        stores: {
          db: { facet: "sql", tables: Object.fromEntries(tables.map((name) => [name, {}])) },
        },
      }) as unknown as Manifest;
    const all = manifest(["invoices", "receipts", "orderItems", "products"]);
    expect(checkScopes(declaredScopesOf({ stores }), scopeCatalogOf(all))).toEqual([]);
    expect(() => assertBootScopes({ stores, manifest: manifest(["receipts"]) })).toThrow(
      expect.objectContaining({ code: 1401, message: expect.stringContaining("access()") }),
    );
  });

  test("only an operator is signed with a console: scope", () => {
    const scopes = ["invoices:read", "console:store.sql:write", "console:*"];
    const signed = (userId: string | null, operatorId: string | null, apiKeyId?: string) =>
      sessionValuesOf(
        identityOf("http", "r1", "a", {
          userId,
          operatorId,
          scopes,
          ...(apiKeyId !== undefined ? { apiKeyId } : {}),
        }),
      ).scopes;
    expect(signed("u1", null)).toEqual(["invoices:read"]);
    expect(signed(null, null)).toEqual(["invoices:read"]);
    expect(signed("u1", "op1")).toEqual(["invoices:read"]);
    expect(signed(null, "op1", "key1")).toEqual(["invoices:read"]);
    const job = identityOf(
      "worker",
      "r1",
      "a",
      { userId: null, operatorId: null, scopes: [] },
      { handler: "nightly", grants: scopes },
    );
    expect(sessionValuesOf(job).scopes).toEqual(["invoices:read"]);
    expect(signed(null, "op1")).toEqual(scopes);
  });
});

interface Table {
  find(options: object): Promise<{ id: bigint; title: string }[]>;
  insert(row: object, options?: object): Promise<unknown>;
  update(options: object): Promise<unknown>;
  delete(options: object): Promise<unknown>;
}
type Client = {
  connected: Promise<void>;
  close(): Promise<void>;
  with(values: object): Client;
  for(input: { tenantId: string }): Client;
  unscoped(reason: string): Client;
  invoices: Table;
  receipts: Table;
  orderItems: Table;
  products: Table;
};

const FIXTURE = new URL("./access.fixture.ts", import.meta.url).pathname;
const SCHEMA_SOURCE = `import { accessSchema } from ${JSON.stringify(FIXTURE)};
export const appSchema = accessSchema([process.env.OKE_CONTEXT_KEY]).schema;
`;

/** The reason of a refusal (`policy`, `returning`), or `ok`. */
async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (error) {
    const refusal = error as { code?: string; fieldReason?: string };
    if (refusal.code !== "forbidden") throw error;
    return refusal.fieldReason!;
  }
}

const INVOICE_SCOPES = ["read", "create", "update", "delete"].map((a) => `invoices:${a}`);
const OWN_SCOPES = ["read", "create", "update"].map((a) => `invoices:${a}:own`);
const OPERATOR = ["console:store.sql:read", "console:store.sql:write"];

interface Caller {
  readonly name: string;
  readonly principal: string;
  readonly kind: string;
  readonly scopes: readonly string[];
  readonly tenant?: string;
  /** Titles the caller reads, then what it may create, change, and remove. */
  readonly expected: {
    read: string[];
    createOwn: boolean;
    createOther: boolean;
    updated: string[];
    deleted: string[];
  };
}

/** The seeded rows, by id order. */
const SEEDED = ["a-u1", "a-u2", "b-u1"];
const BOTH = ["a-u1", "a-u2"];
const NOTHING = { createOwn: false, createOther: false, updated: [], deleted: [] };
const EVERYTHING = { createOwn: true, createOther: true, updated: BOTH, deleted: BOTH };
const user = { principal: "u1", kind: "user" };

const CALLERS: readonly Caller[] = [
  {
    name: "any",
    ...user,
    scopes: INVOICE_SCOPES,
    expected: { read: BOTH, ...EVERYTHING },
  },
  {
    name: "own",
    ...user,
    scopes: OWN_SCOPES,
    // `delete` is "any": no `:own` scope opens it.
    expected: {
      read: ["a-u1"],
      createOwn: true,
      createOther: false,
      updated: ["a-u1"],
      deleted: [],
    },
  },
  {
    name: "no scope",
    ...user,
    scopes: ["invoices:write"],
    expected: { read: [], ...NOTHING },
  },
  {
    name: "other tenant",
    ...user,
    tenant: "b",
    scopes: INVOICE_SCOPES,
    // Its own tenant's row, and no row of tenant `a`.
    expected: {
      read: ["b-u1"],
      createOwn: true,
      createOther: true,
      updated: ["b-u1"],
      deleted: ["b-u1"],
    },
  },
  {
    name: "operator read",
    principal: "op1",
    kind: "operator",
    scopes: ["console:store.sql:read"],
    expected: { read: BOTH, ...NOTHING },
  },
  {
    name: "operator write",
    principal: "op1",
    kind: "operator",
    scopes: OPERATOR,
    expected: { read: BOTH, ...EVERYTHING },
  },
  {
    name: "job with a grant",
    principal: "system:nightly",
    kind: "system",
    scopes: ["invoices:read", "invoices:update"],
    expected: { read: BOTH, ...NOTHING, updated: BOTH },
  },
  {
    name: "job without a grant",
    principal: "system:nightly",
    kind: "system",
    scopes: [],
    expected: { read: [], ...NOTHING },
  },
];

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)("access() on PostgreSQL", () => {
  let database: SignedPostgres;
  let client: Client;
  let admin: Bun.SQL;

  const as = (caller: Pick<Caller, "principal" | "kind" | "scopes" | "tenant">) =>
    client
      .with({ principal: caller.principal, kind: caller.kind, scopes: caller.scopes })
      .for({ tenantId: caller.tenant ?? "a" });

  /** Two rows of `u1` and `u2` in tenant `a`, one of `u1` in tenant `b`. */
  async function seed(name: "invoices" | "receipts" | "order_items") {
    await admin.unsafe(`TRUNCATE ${name} RESTART IDENTITY`);
    const owner = name === "invoices" ? "owner_id, " : "";
    for (const [tenant, id] of [
      ["a", "u1"],
      ["a", "u2"],
      ["b", "u1"],
    ]) {
      await admin.unsafe(
        `INSERT INTO ${name} (tenant_id, ${owner}title) VALUES ('${tenant}', ${owner ? `'${id}', ` : ""}'${tenant}-${id}')`,
      );
    }
  }
  const titles = async (name: string, where = "true") =>
    (
      (await admin.unsafe(`SELECT title FROM ${name} WHERE ${where} ORDER BY title`)) as {
        title: string;
      }[]
    ).map((row) => row.title);
  const read = async (table: Table) =>
    (await table.find({ limit: 20 })).map((row) => row.title).sort();

  beforeAll(async () => {
    // `"open"` on a shared table is a `true` policy, acknowledged once.
    database = await signedPostgres(
      OKE_TEST_POSTGRES_URL!,
      SCHEMA_SOURCE,
      { OKE_CONTEXT_KEY: KEY },
      ["--ack", "OKM1550=every tenant reads products"],
    );
    const { schema, session: signed } = accessSchema([KEY]);
    client = connect(database.urls.app, {
      schema,
      session: signed,
      catalogDir: database.catalogDir,
    } as never) as unknown as Client;
    await client.connected;
    admin = new Bun.SQL(database.adminUrl, { max: 1 });
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    await admin?.close();
    await database?.drop();
  });

  for (const caller of CALLERS) {
    test(`caller: ${caller.name}`, async () => {
      await seed("invoices");
      const rows = () => as(caller).invoices;
      const create = async (ownerId: string) =>
        (await outcome(() => rows().insert({ ownerId, title: "new" }, { returning: false }))) ===
        "ok";
      const got = {
        read: await read(rows()),
        createOwn: await create(caller.principal),
        createOther: await create("u9"),
        updated: [] as string[],
        deleted: [] as string[],
      };
      for (const id of [1n, 2n, 3n]) {
        await rows().update({ where: { id }, set: { title: `changed-${id}` } });
      }
      const changed = await titles("invoices", "title LIKE 'changed-%'");
      got.updated = changed.map((title) => SEEDED[Number(title.slice(-1)) - 1]!);
      await seed("invoices");
      for (const id of [1n, 2n, 3n]) await rows().delete({ where: { id } });
      const left = await titles("invoices");
      got.deleted = SEEDED.filter((title) => !left.includes(title));
      expect(got).toEqual(caller.expected);
    });
  }

  test('"own" cannot hand a row away', async () => {
    await seed("invoices");
    const own = as({ ...user, scopes: OWN_SCOPES }).invoices;
    expect(await outcome(() => own.update({ where: { id: 1n }, set: { ownerId: "u2" } }))).toBe(
      "policy",
    );
    expect(await titles("invoices", "owner_id = 'u1' AND tenant_id = 'a'")).toEqual(["a-u1"]);
  });

  test("a write-only operator creates, and reads and changes nothing", async () => {
    await seed("invoices");
    const rows = as({ principal: "op1", kind: "operator", scopes: [OPERATOR[1]!] }).invoices;
    expect(await read(rows)).toEqual([]);
    expect(
      await outcome(() => rows.insert({ ownerId: "u1", title: "w" }, { returning: false })),
    ).toBe("ok");
    // PostgreSQL applies the read policy to the rows an UPDATE's WHERE looks at.
    await rows.update({ where: { id: 1n }, set: { title: "changed" } });
    expect(await titles("invoices", "title = 'changed'")).toEqual([]);
  });

  test("create without read needs { returning: false }", async () => {
    const rows = as({ ...user, scopes: ["receipts:create"] }).receipts;
    expect(await outcome(() => rows.insert({ title: "r" }))).toBe("returning");
    expect(await outcome(() => rows.insert({ title: "r" }, { returning: false }))).toBe("ok");
  });

  test("a command left out is denied to everyone but the operator", async () => {
    await seed("receipts");
    const holder = as({
      ...user,
      scopes: ["read", "create", "update", "delete", "write"].map((a) => `receipts:${a}`),
    }).receipts;
    await holder.update({ where: { id: 1n }, set: { title: "changed" } });
    await holder.delete({ where: { id: 2n } });
    expect(await titles("receipts", "tenant_id = 'a'")).toEqual(BOTH);
    const operator = as({ principal: "op1", kind: "operator", scopes: OPERATOR }).receipts;
    await operator.update({ where: { id: 1n }, set: { title: "changed" } });
    await operator.delete({ where: { id: 2n } });
    expect(await titles("receipts", "tenant_id = 'a'")).toEqual(["changed"]);
  });

  test('"open" on a tenant table: the tenant still applies', async () => {
    await seed("order_items");
    expect(await read(as({ ...user, scopes: [] }).orderItems)).toEqual(BOTH);
    expect(await read(as({ ...user, scopes: [], tenant: "b" }).orderItems)).toEqual(["b-u1"]);
  });

  test("a shared table: every tenant reads, create is own, the rest is denied", async () => {
    const own = { ...user, scopes: ["products:create:own", "products:update"] };
    const create = (ownerId: string) =>
      outcome(() => as(own).products.insert({ ownerId, title: ownerId }, { returning: false }));
    expect(await create("u1")).toBe("ok");
    expect(await create("u2")).toBe("policy");
    expect(await read(as({ ...user, scopes: [], tenant: "b" }).products)).toEqual(["u1"]);
    await as(own).products.update({ where: { title: "u1" }, set: { title: "changed" } });
    await as(own).products.delete({ where: { title: "u1" } });
    expect(await titles("products")).toEqual(["u1"]);
  });

  test("unscoped() crosses tenants, not access()", async () => {
    await seed("invoices");
    const job = { principal: "system:nightly", kind: "system" };
    const across = (scopes: string[]) =>
      client.with({ ...job, scopes }).unscoped("nightly report").invoices;
    expect(await read(across([]))).toEqual([]);
    expect(await read(across(["invoices:read"]))).toEqual(["a-u1", "a-u2", "b-u1"]);
  });
});
