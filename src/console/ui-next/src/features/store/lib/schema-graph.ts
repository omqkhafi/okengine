/**
 * Manifest + store-list → schema visualizer graph (tables, columns, FK edges).
 */

import dagre from "@dagrejs/dagre";
import { MarkerType, type Edge, type Node } from "@xyflow/react";
import type {
  ColumnClassification,
  DeclaredColumn,
  Manifest,
  Table,
  TableForeignKey,
} from "../../../../../../manifest/types.ts";
import type { StoreListStore } from "@/client.ts";
import { expandPiiNames } from "../../../../../../elements/store/classify.ts";
import type { SchemaSwatch } from "./schema-color.ts";
import { isSqlCatalogChild } from "./sql-catalog.ts";

/** Column drawn on a schema-visualizer table card. */
export type SchemaGraphColumn = {
  readonly name: string;
  readonly type: string;
  readonly pii?: boolean;
  readonly primaryKey?: boolean;
  readonly nullable?: boolean;
  /** Set on the column a foreign key is drawn from ({@link foreignKeyAnchor}). */
  readonly references?: { readonly table: string; readonly column?: string };
};

/** One SQL table in the schema visualizer. */
export type SchemaGraphTable = {
  readonly id: string;
  readonly name: string;
  /** PostgreSQL schema, shown on the card. */
  readonly schema?: string;
  readonly storeName: string;
  readonly storeRef: string;
  readonly columns: readonly SchemaGraphColumn[];
  /** Declared foreign keys. A key can reference a table the canvas does not draw. */
  readonly foreignKeys?: readonly TableForeignKey[];
  /** Row security, as the database reports it for the table. */
  readonly rls?: boolean;
};

/** Custom data on a schema-visualizer table node. */
export type SchemaGraphNodeData = {
  readonly table: SchemaGraphTable;
  readonly showStore: boolean;
  readonly color?: SchemaSwatch;
  /** FK column name → target table hex (smart colorize). */
  readonly refHex?: Readonly<Record<string, string>>;
  readonly dimmed?: boolean;
  readonly selected?: boolean;
};

/** React Flow node for a schema table card. */
export type SchemaGraphNode = Node<SchemaGraphNodeData, "table">;

/** Cardinality drawn on a schema-visualizer edge. */
export type SchemaRelationKind = "one-to-one" | "many-to-one" | "many-to-many" | "self";

/** React Flow edge for one foreign key. */
export type SchemaGraphEdge = Edge<
  {
    readonly kind: "references";
    readonly relation: SchemaRelationKind;
    /** Cardinality, every column of the key, and the target. */
    readonly label: string;
    readonly hex?: string;
  },
  "relation"
>;

/** Built visualizer graph. */
export type SchemaGraph = {
  readonly tables: readonly SchemaGraphTable[];
  readonly nodes: readonly SchemaGraphNode[];
  readonly edges: readonly SchemaGraphEdge[];
};

const NODE_WIDTH = 248;
const HEADER_H = 32;
const COL_H = 22;
const NODE_PAD = 4;

/**
 * Card height for a table (header + one row per column).
 *
 * @param columnCount - Columns on the card
 */
export function schemaNodeHeight(columnCount: number): number {
  return HEADER_H + Math.max(columnCount, 1) * COL_H + NODE_PAD;
}

/**
 * The column a key is drawn from, and the one it points at: the first whose name
 * differs from the one it references, else the first. Under column tenancy that is
 * `author` of `(author, tenant_id)`.
 *
 * @param key - Foreign key
 */
export function foreignKeyAnchor(key: TableForeignKey): {
  readonly column: string;
  readonly references: string;
} {
  const target = key.references.columns;
  const at = Math.max(
    key.columns.findIndex((column, i) => column !== target[i]),
    0,
  );
  return { column: key.columns[at] ?? "", references: target[at] ?? "" };
}

/**
 * Cardinality of a foreign key.
 *
 * @param key - Foreign key
 * @param from - Table that declares it
 */
export function schemaRelationKind(
  key: TableForeignKey,
  from: SchemaGraphTable,
): SchemaRelationKind {
  if (key.references.table === from.name) return "self";
  const primary = from.columns.filter(
    (col) => col.primaryKey === true && !isTenantColumn(col.name, from),
  );
  if (primary.length > 0 && primary.every((col) => key.columns.includes(col.name))) {
    return "one-to-one";
  }
  return isJunctionTable(from) ? "many-to-many" : "many-to-one";
}

const RELATION_TEXT: Readonly<Record<SchemaRelationKind, string>> = {
  "one-to-one": "One-to-one",
  "many-to-one": "Many-to-one",
  "many-to-many": "Many-to-many",
  self: "Self",
};

/**
 * What a relation glyph says: `Many-to-one: author, tenant_id → users (id, tenant_id)`.
 *
 * @param kind - Cardinality
 * @param key - Foreign key
 */
export function schemaForeignKeyLabel(kind: SchemaRelationKind, key: TableForeignKey): string {
  const { schema, table, columns } = key.references;
  const target = schema === undefined ? table : `${schema}.${table}`;
  const onDelete = key.onDelete === undefined ? "" : `, on delete ${key.onDelete}`;
  return `${RELATION_TEXT[kind]}: ${key.columns.join(", ")} → ${target} (${columns.join(", ")})${onDelete}`;
}

/**
 * Tables for the SQL schema visualizer (catalog folders omitted).
 *
 * @param stores - Projected store rows
 * @param manifest - Current Manifest
 */
export function schemaGraphTables(
  stores: readonly StoreListStore[],
  manifest: Manifest | null,
): readonly SchemaGraphTable[] {
  const out: SchemaGraphTable[] = [];
  for (const store of stores) {
    if (store.facet !== "sql") continue;
    for (const child of store.children) {
      // The visualizer draws the app's model; the engine's tables are grouped in the tree.
      if (isSqlCatalogChild(child) || child.engine === true) continue;
      const declared = manifest?.stores?.[store.name]?.tables?.[child.name];
      out.push({
        id: child.effectRef,
        name: child.name,
        ...(child.schema !== undefined ? { schema: child.schema } : {}),
        storeName: store.name,
        storeRef: store.ref,
        rls: child.rls === true,
        columns: columnsForChild(declared, child.columnDescriptions, child.piiColumns),
        ...(declared?.foreignKeys !== undefined ? { foreignKeys: declared.foreignKeys } : {}),
      });
    }
  }
  return out;
}

/**
 * Layout tables + FK edges for React Flow.
 *
 * @param tables - Visualizer tables
 */
export function buildSchemaGraph(tables: readonly SchemaGraphTable[]): SchemaGraph {
  const showStore = new Set(tables.map((t) => t.storeRef)).size > 1;
  const edges = schemaGraphEdges(tables);
  const nodes = layoutSchemaNodes(tables, edges, showStore);
  return { tables, nodes, edges };
}

/**
 * Selected table plus every table sharing an FK edge. `null` when the
 * selection has no relations (do not dim the rest of the canvas).
 *
 * @param edges - Visualizer edges
 * @param selectedId - Selected effectRef
 */
export function schemaNeighborIds(
  edges: readonly SchemaGraphEdge[],
  selectedId: string | null,
): ReadonlySet<string> | null {
  if (!selectedId) return null;
  const neighbors = new Set<string>([selectedId]);
  for (const edge of edges) {
    if (edge.source === selectedId) neighbors.add(edge.target);
    if (edge.target === selectedId) neighbors.add(edge.source);
  }
  return neighbors.size > 1 ? neighbors : null;
}

/**
 * Dim / select flags for the live canvas (search + relation focus).
 *
 * @param nodes - Laid-out nodes
 * @param query - Find-table needle
 * @param selectedId - Selected effectRef
 * @param edges - Visualizer edges (relation neighborhood)
 * @param isolate - When false, skip relation dimming
 */
export function emphasizeSchemaNodes(
  nodes: readonly SchemaGraphNode[],
  query: string,
  selectedId: string | null,
  edges: readonly SchemaGraphEdge[] = [],
  isolate = true,
): SchemaGraphNode[] {
  const needle = query.trim().toLowerCase();
  const neighbors = isolate ? schemaNeighborIds(edges, selectedId) : null;
  return nodes.map((node) => {
    const hit =
      needle.length === 0 ||
      node.data.table.name.toLowerCase().includes(needle) ||
      node.data.table.storeName.toLowerCase().includes(needle);
    const selected = selectedId !== null && node.id === selectedId;
    const searchMiss = needle.length > 0 && !hit;
    const relationMiss = neighbors !== null && !neighbors.has(node.id);
    return {
      ...node,
      data: {
        ...node.data,
        dimmed: searchMiss || relationMiss,
        selected,
      },
    };
  });
}

/**
 * Fade edges that do not touch the focused table.
 *
 * @param edges - Visualizer edges
 * @param selectedId - Selected effectRef
 * @param isolate - When false, skip relation dimming
 * @param animate - When false, skip dash flow on focused edges
 */
export function emphasizeSchemaEdges(
  edges: readonly SchemaGraphEdge[],
  selectedId: string | null,
  isolate = true,
  animate = true,
): SchemaGraphEdge[] {
  const neighbors = isolate ? schemaNeighborIds(edges, selectedId) : null;
  return edges.map((edge) => {
    const dimmed = neighbors !== null && edge.source !== selectedId && edge.target !== selectedId;
    const focused = neighbors !== null && !dimmed;
    return {
      ...edge,
      animated: animate && focused,
      style: {
        ...edge.style,
        opacity: dimmed ? 0.14 : 1,
        strokeWidth: focused ? 2.25 : dimmed ? 1 : 1.5,
      },
    };
  });
}

/**
 * `CREATE TABLE` preview from the visualizer model (Manifest types only).
 *
 * @param tables - Visualizer tables
 */
export function schemaGraphToSql(tables: readonly SchemaGraphTable[]): string {
  const blocks: string[] = [];
  let lastStore: string | null = null;
  for (const table of tables) {
    if (table.storeName !== lastStore) {
      blocks.push(`-- ${table.storeName}`);
      lastStore = table.storeName;
    }
    const primary = table.columns.filter((col) => col.primaryKey === true);
    const lines = table.columns.map((col) => {
      const bits = [quoteIdent(col.name), col.type];
      if (col.primaryKey && primary.length === 1) bits.push("PRIMARY KEY");
      else if (col.nullable === false) bits.push("NOT NULL");
      return bits.join(" ");
    });
    if (primary.length > 1) lines.push(`PRIMARY KEY ${identList(primary.map((col) => col.name))}`);
    lines.push(...(table.foreignKeys ?? []).map(foreignKeySql));
    const body = lines.length > 0 ? `\n${lines.map((line) => `  ${line}`).join(",\n")}\n` : "\n";
    blocks.push(`CREATE TABLE ${qualifiedName(table.schema, table.name)} (${body});`);
  }
  return blocks.join("\n\n");
}

function columnsForChild(
  table: Table | undefined,
  descriptions: Readonly<Record<string, string>>,
  piiColumns: readonly string[],
): SchemaGraphColumn[] {
  if (table?.columns) return columnsFromManifest(table, piiColumns);
  const pii = expandPiiNames(piiColumns);
  const names = [...new Set([...Object.keys(descriptions), ...piiColumns])];
  return names.map((name) => ({
    name,
    type: "unknown",
    ...(pii.has(name) ? { pii: true } : {}),
  }));
}

function columnsFromManifest(table: Table, piiColumns: readonly string[]): SchemaGraphColumn[] {
  const piiSet = expandPiiNames(piiColumns);
  const references = new Map<string, NonNullable<SchemaGraphColumn["references"]>>();
  for (const key of table.foreignKeys ?? []) {
    const anchor = foreignKeyAnchor(key);
    if (references.has(anchor.column)) continue;
    references.set(anchor.column, { table: key.references.table, column: anchor.references });
  }
  return Object.entries(table.columns ?? {}).map(([name, col]) => {
    const declared = isDeclaredColumn(col) ? col : null;
    const pii = col.pii === true || piiSet.has(name);
    const target = references.get(name);
    return {
      name,
      type: sqlTypeText(declared),
      ...(pii ? { pii: true } : {}),
      ...(declared?.primaryKey === true ? { primaryKey: true } : {}),
      ...(declared?.nullable === false || declared?.primaryKey === true
        ? { nullable: false }
        : { nullable: true }),
      ...(target !== undefined ? { references: target } : {}),
    };
  });
}

/** The declared type as PostgreSQL writes it: `varchar(80)`, `numeric(10,2)`, `timestamptz(3)`. */
function sqlTypeText(declared: DeclaredColumn | null): string {
  if (declared?.type === undefined) return "unknown";
  const { type, length, precision, scale, withTimezone } = declared;
  const name =
    type === "doublePrecision"
      ? "double precision"
      : withTimezone === true && (type === "timestamp" || type === "time")
        ? `${type}tz`
        : type;
  const size = length ?? precision;
  if (size === undefined) return name;
  return `${name}(${scale === undefined ? size : `${size},${scale}`})`;
}

function isDeclaredColumn(col: DeclaredColumn | ColumnClassification): col is DeclaredColumn {
  return "type" in col || "nullable" in col || "primaryKey" in col;
}

/** One edge per foreign key whose target is on the canvas. */
function schemaGraphEdges(tables: readonly SchemaGraphTable[]): SchemaGraphEdge[] {
  const drawn = new Map(tables.map((table) => [`${table.storeRef}\n${table.name}`, table]));
  return tables.flatMap((table) =>
    (table.foreignKeys ?? []).flatMap((key): SchemaGraphEdge[] => {
      const target = drawn.get(`${table.storeRef}\n${key.references.table}`);
      if (target === undefined) return [];
      const anchor = foreignKeyAnchor(key);
      const relation = schemaRelationKind(key, table);
      const hasTargetColumn = target.columns.some((col) => col.name === anchor.references);
      return [
        {
          id: `${table.id}.${key.columns.join(",")}->${target.id}.${key.references.columns.join(",")}`,
          source: table.id,
          target: target.id,
          sourceHandle: `out:${anchor.column}`,
          ...(hasTargetColumn ? { targetHandle: `in:${anchor.references}` } : {}),
          type: "relation",
          animated: false,
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: 16,
            height: 16,
            color: "#38BDF8",
          },
          style: { stroke: "#38BDF8", strokeWidth: 1.5 },
          data: { kind: "references", relation, label: schemaForeignKeyLabel(relation, key) },
        },
      ];
    }),
  );
}

function layoutSchemaNodes(
  tables: readonly SchemaGraphTable[],
  edges: readonly SchemaGraphEdge[],
  showStore: boolean,
): SchemaGraphNode[] {
  const g = new dagre.graphlib.Graph();
  g.setGraph({
    rankdir: "LR",
    align: "UL",
    nodesep: 72,
    ranksep: 160,
    edgesep: 28,
    marginx: 40,
    marginy: 40,
  });
  g.setDefaultEdgeLabel(() => ({}));

  for (const table of tables) {
    g.setNode(table.id, { width: NODE_WIDTH, height: schemaNodeHeight(table.columns.length) });
  }
  const linked = new Set<string>();
  for (const edge of edges) {
    const key = `${edge.source}->${edge.target}`;
    if (linked.has(key)) continue;
    if (!g.hasNode(edge.source) || !g.hasNode(edge.target)) continue;
    linked.add(key);
    g.setEdge(edge.source, edge.target);
  }
  dagre.layout(g);

  return tables.map((table) => {
    const n = g.node(table.id);
    const height = schemaNodeHeight(table.columns.length);
    return {
      id: table.id,
      type: "table" as const,
      position: {
        x: (n?.x ?? 0) - NODE_WIDTH / 2,
        y: (n?.y ?? 0) - height / 2,
      },
      data: { table, showStore },
      // Top-level width/height — MiniMap skips nodes that only set style.
      width: NODE_WIDTH,
      height,
      style: { width: NODE_WIDTH, height },
    };
  });
}

/** A table that only joins others: two keys out, and no column of its own. */
function isJunctionTable(table: SchemaGraphTable): boolean {
  const keys = table.foreignKeys ?? [];
  if (keys.filter((key) => key.references.table !== table.name).length < 2) return false;
  return table.columns.every(
    (col) =>
      col.primaryKey === true ||
      isTenantColumn(col.name, table) ||
      keys.some((key) => key.columns.includes(col.name)),
  );
}

/**
 * The tenant key column tenancy adds to a table and its primary key. A `tenant_id`
 * that is a key of its own (`tenant_id -> tenants.id`) is the app's column.
 */
function isTenantColumn(column: string, table: SchemaGraphTable): boolean {
  return (
    (column === "tenant_id" || column === "tenantId") &&
    !(table.foreignKeys ?? []).some((key) => foreignKeyAnchor(key).column === column)
  );
}

/** `FOREIGN KEY (author) REFERENCES users (id) ON DELETE CASCADE`. */
function foreignKeySql({ columns, references, onDelete }: TableForeignKey): string {
  const target = qualifiedName(references.schema, references.table);
  const action = onDelete === undefined ? "" : ` ON DELETE ${onDelete.toUpperCase()}`;
  return `FOREIGN KEY ${identList(columns)} REFERENCES ${target} ${identList(references.columns)}${action}`;
}

function identList(names: readonly string[]): string {
  return `(${names.map(quoteIdent).join(", ")})`;
}

/** A table name, with its schema when that is not `public`. */
function qualifiedName(schema: string | undefined, table: string): string {
  return schema === undefined || schema === "public"
    ? quoteIdent(table)
    : `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

/**
 * Words PostgreSQL 15 to 19 does not take as a bare name everywhere: every key word of
 * `pg_get_keywords()` that is not unreserved.
 */
const KEY_WORDS: ReadonlySet<string> = new Set(
  `all analyse analyze and any array as asc asymmetric authorization between bigint binary bit
  boolean both case cast char character check coalesce collate collation column concurrently
  constraint create cross current_catalog current_date current_role current_schema current_time
  current_timestamp current_user dec decimal default deferrable desc distinct do else end except
  exists extract false fetch float for foreign freeze from full grant greatest group grouping
  having ilike in initially inner inout int integer intersect interval into is isnull join json
  json_array json_arrayagg json_exists json_object json_objectagg json_query json_scalar
  json_serialize json_table json_value lateral leading least left like limit localtime
  localtimestamp merge_action national natural nchar none normalize not notnull null nullif
  numeric offset on only or order out outer overlaps overlay placing position precision primary
  real references returning right row select session_user setof similar smallint some substring
  symmetric system_user table tablesample then time timestamp to trailing treat trim true union
  unique user using values varchar variadic verbose when where window with xmlattributes
  xmlconcat xmlelement xmlexists xmlforest xmlnamespaces xmlparse xmlpi xmlroot xmlserialize
  xmltable`.split(/\s+/),
);

/** Quoted where PostgreSQL would read the bare name as something else. */
function quoteIdent(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) && !KEY_WORDS.has(name)
    ? name
    : `"${name.replaceAll('"', '""')}"`;
}
