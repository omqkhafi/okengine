import { describe, expect, test } from "bun:test";
import type {
  DeclaredColumn,
  Manifest,
  TableForeignKey,
} from "../../../../../../manifest/types.ts";
import type { StoreListStore } from "@/client.ts";
import {
  buildSchemaGraph,
  emphasizeSchemaEdges,
  emphasizeSchemaNodes,
  foreignKeyAnchor,
  schemaForeignKeyLabel,
  schemaGraphTables,
  schemaGraphToSql,
  schemaNeighborIds,
  schemaNodeHeight,
  schemaRelationKind,
  type SchemaGraphTable,
} from "./schema-graph.ts";

const emptyWillNot = { writerFlowIds: [], signals: [], channels: [] };
const emptyCache = {
  producedByRead: "cache:sql:db",
  invalidatedByWrites: [] as string[],
  invalidatingFlowIds: [] as string[],
};

const STORES: readonly StoreListStore[] = [
  {
    ref: "sql:db",
    facet: "sql",
    name: "db",
    children: [
      {
        name: "airports",
        effectRef: "sql:airports",
        writers: [],
        readers: [],
        cache: emptyCache,
        willNotFire: emptyWillNot,
        piiColumns: [],
        columnDescriptions: {},
      },
      {
        name: "flights",
        effectRef: "sql:flights",
        writers: [],
        readers: [],
        cache: emptyCache,
        willNotFire: emptyWillNot,
        piiColumns: ["passenger_email"],
        columnDescriptions: {},
      },
      {
        name: "indexes",
        effectRef: "sql:db/indexes",
        kind: "index",
        writers: [],
        readers: [],
        cache: emptyCache,
        willNotFire: emptyWillNot,
        piiColumns: [],
        columnDescriptions: {},
      },
    ],
    replicaLagMs: null,
    migrationDrift: null,
    contentAddressed: false,
    warnings: [],
  },
  {
    ref: "kv:cache",
    facet: "kv",
    name: "cache",
    children: [
      {
        name: "holds",
        effectRef: "kv:cache",
        writers: [],
        readers: [],
        cache: emptyCache,
        willNotFire: emptyWillNot,
        piiColumns: [],
        columnDescriptions: {},
      },
    ],
    replicaLagMs: null,
    migrationDrift: null,
    contentAddressed: false,
    warnings: [],
  },
];

const MANIFEST = {
  oke: "1.0",
  app: "t",
  stores: {
    db: {
      facet: "sql",
      tables: {
        airports: {
          columns: {
            id: { type: "text", primaryKey: true },
            icao: { type: "text", nullable: false },
            name: { type: "text", nullable: false },
          },
        },
        flights: {
          columns: {
            id: { type: "text", primaryKey: true },
            airport_id: { type: "text", nullable: false },
            passenger_email: { type: "text", pii: true },
          },
          foreignKeys: [
            { columns: ["airport_id"], references: { table: "airports", columns: ["id"] } },
          ],
        },
      },
    },
  },
} as Manifest;

describe("schemaGraphTables", () => {
  test("keeps SQL tables and drops catalog / other facets", () => {
    const tables = schemaGraphTables(STORES, MANIFEST);
    expect(tables.map((t) => t.name)).toEqual(["airports", "flights"]);
    expect(tables[0]?.columns.find((c) => c.name === "id")?.primaryKey).toBe(true);
    expect(tables[1]?.columns.find((c) => c.name === "passenger_email")?.pii).toBe(true);
    expect(tables[1]?.columns.find((c) => c.name === "airport_id")?.references).toEqual({
      table: "airports",
      column: "id",
    });
  });
});

describe("buildSchemaGraph", () => {
  test("lays out an edge per relation", () => {
    const tables = schemaGraphTables(STORES, MANIFEST);
    const graph = buildSchemaGraph(tables);
    expect(graph.nodes).toHaveLength(2);
    expect(graph.nodes.every((n) => (n.width ?? 0) > 0 && (n.height ?? 0) > 0)).toBe(true);
    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0]?.source).toBe("sql:flights");
    expect(graph.edges[0]?.target).toBe("sql:airports");
    expect(graph.edges[0]?.sourceHandle).toBe("out:airport_id");
    expect(graph.edges[0]?.targetHandle).toBe("in:id");
    expect(graph.edges[0]?.data?.relation).toBe("many-to-one");
    expect(graph.edges[0]?.data?.label).toBe("Many-to-one: airport_id → airports (id)");
    expect(graph.edges[0]?.style?.strokeDasharray).toBeUndefined();
    expect(graph.edges[0]?.type).toBe("relation");
    expect(graph.edges[0]?.label).toBeUndefined();
    expect(schemaNodeHeight(3)).toBeGreaterThan(schemaNodeHeight(1));
  });

  test("emphasizeSchemaNodes dims non-matching search hits", () => {
    const graph = buildSchemaGraph(schemaGraphTables(STORES, MANIFEST));
    const next = emphasizeSchemaNodes(graph.nodes, "flight", "sql:flights", graph.edges);
    expect(next.find((n) => n.id === "sql:flights")?.data.selected).toBe(true);
    expect(next.find((n) => n.id === "sql:flights")?.data.dimmed).toBe(false);
    expect(next.find((n) => n.id === "sql:airports")?.data.dimmed).toBe(true);
  });

  test("selecting a related table dims outsiders and unrelated edges", () => {
    const graph = buildSchemaGraph(schemaGraphTables(STORES, MANIFEST));
    expect(schemaNeighborIds(graph.edges, "sql:flights")).toEqual(
      new Set(["sql:flights", "sql:airports"]),
    );
    const nodes = emphasizeSchemaNodes(graph.nodes, "", "sql:flights", graph.edges);
    expect(nodes.find((n) => n.id === "sql:airports")?.data.dimmed).toBe(false);
    const edges = emphasizeSchemaEdges(graph.edges, "sql:flights");
    expect(edges[0]?.style?.opacity).toBe(1);
  });
});

describe("declared foreign keys", () => {
  const uuid: DeclaredColumn = { type: "uuid", nullable: false };
  const pk: DeclaredColumn = { ...uuid, primaryKey: true };
  const key = (
    columns: string[],
    table: string,
    references: string[],
    extra: Partial<TableForeignKey> = {},
  ): TableForeignKey => ({ columns, references: { table, columns: references }, ...extra });

  type Tables = NonNullable<NonNullable<Manifest["stores"]>[string]["tables"]>;
  const graphOf = (tables: Tables) =>
    buildSchemaGraph(
      schemaGraphTables(seedStores(Object.keys(tables)), {
        oke: "1.0",
        app: "t",
        stores: { db: { facet: "sql", tables } },
      } as Manifest),
    );
  const relationOf = (graph: ReturnType<typeof graphOf>, from: string, to: string) =>
    graph.edges.find((e) => e.source === `sql:${from}` && e.target === `sql:${to}`)?.data?.relation;

  test("author -> users draws a line, whatever the column is called", () => {
    const graph = graphOf({
      users: { columns: { id: pk } },
      posts: {
        columns: { id: pk, author: uuid, title: { type: "text" } },
        foreignKeys: [key(["author"], "users", ["id"], { onDelete: "cascade" })],
      },
    });
    expect(graph.edges.map((e) => e.id)).toEqual(["sql:posts.author->sql:users.id"]);
    expect(graph.edges[0]?.data?.label).toBe("Many-to-one: author → users (id), on delete cascade");
    expect(graph.tables[1]?.columns[1]?.references).toEqual({ table: "users", column: "id" });
  });

  test("a warehouse_id without a key draws nothing, with a warehouses table beside it", () => {
    const graph = graphOf({
      warehouses: { columns: { id: pk } },
      bins: { columns: { id: pk, warehouse_id: uuid, parent_id: uuid } },
    });
    expect(graph.edges).toEqual([]);
    expect(graph.tables[1]?.columns.every((c) => c.references === undefined)).toBe(true);
  });

  test("a composite key is one edge, drawn from the column that is not carried along", () => {
    const composite = key(["tenant_id", "author"], "users", ["tenant_id", "id"]);
    const graph = graphOf({
      users: { columns: { id: pk, tenant_id: pk } },
      posts: {
        columns: { id: pk, author: uuid, tenant_id: pk, title: { type: "text" } },
        foreignKeys: [composite],
      },
    });
    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0]).toMatchObject({ sourceHandle: "out:author", targetHandle: "in:id" });
    expect(graph.edges[0]?.data).toMatchObject({
      relation: "many-to-one",
      label: "Many-to-one: tenant_id, author → users (tenant_id, id)",
    });
    const marked = graph.tables[1]?.columns.filter((c) => c.references).map((c) => c.name);
    expect(marked).toEqual(["author"]);
    expect(foreignKeyAnchor(key(["id", "tenant_id"], "users", ["id", "tenant_id"]))).toEqual({
      column: "id",
      references: "id",
    });
  });

  test("two keys to one table are two edges, and a self key stays on its table", () => {
    const graph = graphOf({
      users: {
        columns: { id: pk, boss: uuid },
        foreignKeys: [key(["boss"], "users", ["id"])],
      },
      posts: {
        columns: { id: pk, author: uuid, editor: uuid, title: { type: "text" } },
        foreignKeys: [key(["author"], "users", ["id"]), key(["editor"], "users", ["id"])],
      },
    });
    expect(graph.edges.map((e) => [e.sourceHandle, e.data?.relation])).toEqual([
      ["out:boss", "self"],
      ["out:author", "many-to-one"],
      ["out:editor", "many-to-one"],
    ]);
  });

  test("a key to a table that is not drawn keeps its column mark and has no line", () => {
    const graph = graphOf({
      audits: {
        columns: { id: pk, run: { type: "text" } },
        foreignKeys: [
          { columns: ["run"], references: { schema: "oke", table: "oke_runs", columns: ["id"] } },
        ],
      },
    });
    expect(graph.edges).toEqual([]);
    const [audits] = graph.tables;
    expect(audits?.columns[1]?.references).toEqual({ table: "oke_runs", column: "id" });
    expect(schemaForeignKeyLabel("many-to-one", audits!.foreignKeys![0]!)).toBe(
      "Many-to-one: run → oke.oke_runs (id)",
    );
  });

  test("tenancy does not change the kind of a relation", () => {
    const note: DeclaredColumn = { type: "text" };
    const plain = graphOf({
      users: { columns: { id: pk } },
      tags: { columns: { id: pk } },
      countries: { columns: { code: pk } },
      profiles: {
        columns: { user_id: pk, note },
        foreignKeys: [key(["user_id"], "users", ["id"])],
      },
      flags: {
        columns: { country: pk, note },
        foreignKeys: [key(["country"], "countries", ["code"])],
      },
      user_tags: {
        columns: { user_id: pk, tag_id: pk },
        foreignKeys: [key(["tag_id"], "tags", ["id"]), key(["user_id"], "users", ["id"])],
      },
      lines: {
        columns: { user_id: pk, line: pk, note },
        foreignKeys: [key(["user_id"], "users", ["id"])],
      },
    });
    const at = (column: string, table: string) =>
      key([column, "tenant_id"], table, ["id", "tenant_id"]);
    const tenant = graphOf({
      users: { columns: { id: pk, tenant_id: pk } },
      tags: { columns: { id: pk, tenant_id: pk } },
      countries: { columns: { code: pk } },
      profiles: {
        columns: { user_id: pk, tenant_id: pk, note },
        foreignKeys: [at("user_id", "users")],
      },
      flags: {
        columns: { country: pk, tenant_id: pk, note },
        foreignKeys: [key(["country"], "countries", ["code"])],
      },
      user_tags: {
        columns: { user_id: pk, tag_id: pk, tenant_id: pk },
        foreignKeys: [at("tag_id", "tags"), at("user_id", "users")],
      },
      lines: {
        columns: { user_id: pk, line: pk, tenant_id: pk, note },
        foreignKeys: [at("user_id", "users")],
      },
    });
    for (const graph of [plain, tenant]) {
      expect(relationOf(graph, "profiles", "users")).toBe("one-to-one");
      expect(relationOf(graph, "flags", "countries")).toBe("one-to-one");
      expect(relationOf(graph, "user_tags", "users")).toBe("many-to-many");
      expect(relationOf(graph, "lines", "users")).toBe("many-to-one");
    }
  });

  test("a tenant_id that is the app's own key counts as one", () => {
    const from: SchemaGraphTable = {
      id: "sql:memberships",
      name: "memberships",
      storeName: "db",
      storeRef: "sql:db",
      columns: [
        { name: "tenant_id", type: "uuid", primaryKey: true },
        { name: "user_id", type: "uuid", primaryKey: true },
      ],
      foreignKeys: [key(["tenant_id"], "tenants", ["id"]), key(["user_id"], "users", ["id"])],
    };
    expect(schemaRelationKind(from.foreignKeys![1]!, from)).toBe("many-to-many");
  });

  test("focusing a table dims the tables no key joins to it", () => {
    const graph = graphOf({
      teams: { columns: { id: pk } },
      cycles: {
        columns: { id: pk, team_id: uuid, n: { type: "integer" } },
        foreignKeys: [key(["team_id"], "teams", ["id"])],
      },
      issues: { columns: { id: pk } },
      comments: {
        columns: { id: pk, issue_id: uuid, body: { type: "text" } },
        foreignKeys: [key(["issue_id"], "issues", ["id"])],
      },
    });
    expect(schemaNeighborIds(graph.edges, "sql:issues")).toEqual(
      new Set(["sql:issues", "sql:comments"]),
    );
    const nodes = emphasizeSchemaNodes(graph.nodes, "", "sql:issues", graph.edges);
    expect(nodes.filter((n) => n.data.dimmed).map((n) => n.id)).toEqual([
      "sql:teams",
      "sql:cycles",
    ]);
    const edges = emphasizeSchemaEdges(graph.edges, "sql:issues");
    const [cycleEdge, commentEdge] = edges;
    expect(commentEdge).toMatchObject({ animated: true, style: { opacity: 1 } });
    expect(cycleEdge).toMatchObject({ animated: false, style: { opacity: 0.14 } });
    const all = emphasizeSchemaNodes(graph.nodes, "", "sql:issues", graph.edges, false);
    expect(all.every((n) => n.data.dimmed !== true)).toBe(true);
  });
});

describe("column types", () => {
  const TYPES: ReadonlyArray<readonly [DeclaredColumn, string]> = [
    [{ type: "integer" }, "integer"],
    [{ type: "bigint" }, "bigint"],
    [{ type: "uuid" }, "uuid"],
    [{ type: "jsonb" }, "jsonb"],
    [{ type: "doublePrecision" }, "double precision"],
    [{ type: "varchar", length: 80 }, "varchar(80)"],
    [{ type: "char", length: 2 }, "char(2)"],
    [{ type: "numeric" }, "numeric"],
    [{ type: "numeric", precision: 10 }, "numeric(10)"],
    [{ type: "numeric", precision: 10, scale: 2 }, "numeric(10,2)"],
    [{ type: "timestamp" }, "timestamp"],
    [{ type: "timestamp", withTimezone: true }, "timestamptz"],
    [{ type: "timestamp", withTimezone: true, precision: 3 }, "timestamptz(3)"],
    [{ type: "timestamp", precision: 0 }, "timestamp(0)"],
    [{ type: "time", withTimezone: true }, "timetz"],
    [{ type: "time", withTimezone: true, precision: 2 }, "timetz(2)"],
    [{ type: "time", precision: 2 }, "time(2)"],
    [{ nullable: true }, "unknown"],
  ];

  test("the card and the CREATE TABLE preview print the declared type", () => {
    const columns = Object.fromEntries(TYPES.map(([column], i) => [`c${i}`, column]));
    const tables = schemaGraphTables(seedStores(["things"]), {
      oke: "1.0",
      app: "t",
      stores: { db: { facet: "sql", tables: { things: { columns } } } },
    } as Manifest);
    expect(tables[0]?.columns.map((c) => c.type)).toEqual(TYPES.map(([, text]) => text));
    const sql = schemaGraphToSql(tables);
    for (const [i, [, text]] of TYPES.entries()) expect(sql).toContain(`  c${i} ${text}`);
  });
});

function seedStores(names: readonly string[]): readonly StoreListStore[] {
  return [
    {
      ...STORES[0]!,
      children: names.map((name) => ({
        name,
        effectRef: `sql:${name}`,
        writers: [],
        readers: [],
        cache: emptyCache,
        willNotFire: emptyWillNot,
        piiColumns: [],
        columnDescriptions: {},
      })),
    },
  ];
}

describe("schemaGraphToSql", () => {
  test("emits CREATE TABLE with PK / NOT NULL", () => {
    const sql = schemaGraphToSql(schemaGraphTables(STORES, MANIFEST));
    expect(sql).toContain("-- db");
    expect(sql).toContain("CREATE TABLE airports");
    expect(sql).toContain("id text PRIMARY KEY");
    expect(sql).toContain("icao text NOT NULL");
  });

  test("a composite primary key is one line, and foreign keys name their target", () => {
    const table: SchemaGraphTable = {
      id: "sql:lines",
      name: "lines",
      storeName: "db",
      storeRef: "sql:db",
      columns: [
        { name: "order_id", type: "uuid", primaryKey: true, nullable: false },
        { name: "line_no", type: "integer", primaryKey: true, nullable: false },
        { name: "part", type: "text", nullable: true },
      ],
      foreignKeys: [
        {
          columns: ["order_id"],
          references: { schema: "public", table: "orders", columns: ["id"] },
          onDelete: "set null",
        },
        {
          columns: ["part", "order_id"],
          references: { schema: "shop", table: "odd-name", columns: ["id", "order_id"] },
        },
      ],
    };
    expect(schemaGraphToSql([table])).toBe(`-- db

CREATE TABLE lines (
  order_id uuid NOT NULL,
  line_no integer NOT NULL,
  part text,
  PRIMARY KEY (order_id, line_no),
  FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE SET NULL,
  FOREIGN KEY (part, order_id) REFERENCES shop."odd-name" (id, order_id)
);`);
  });
});
