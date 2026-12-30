/**
 * Schema visualizer table card — columns, PK / nullability, FK handles.
 */

import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { JSX } from "react";
import { ShieldEnergyIcon, ShieldOff } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { cn } from "@/lib/utils.ts";
import type { TableForeignKey } from "../../../../../../manifest/types.ts";
import {
  foreignKeyAnchor,
  schemaForeignKeyLabel,
  schemaRelationKind,
  type SchemaGraphColumn,
  type SchemaGraphNodeData,
  type SchemaGraphTable,
} from "../lib/schema-graph.ts";
import { SchemaColumnMarks } from "./schema-constraint-icon.tsx";
import { SchemaRelationIcon } from "./schema-relation-icon.tsx";

type SchemaTableNode = Node<SchemaGraphNodeData, "table">;

/**
 * React Flow node for one SQL table.
 *
 * @param props - xyflow node props
 */
export function SchemaTableNode({ data }: NodeProps<SchemaTableNode>): JSX.Element {
  const { table, showStore, dimmed, selected, color, refHex } = data;
  const hex = color?.hex ?? "#38BDF8";
  return (
    <div
      data-slot="store-schema-table"
      data-table={table.name}
      data-cluster={color?.cluster}
      className={cn(
        "flex h-full w-full flex-col overflow-hidden rounded-lg border bg-card text-[11px] shadow-sm",
        dimmed && "opacity-30 saturate-[0.4]",
      )}
      style={{
        borderColor: selected ? hex : `color-mix(in oklab, ${hex} 42%, var(--border))`,
        boxShadow: selected ? `0 0 0 2px color-mix(in oklab, ${hex} 35%, transparent)` : undefined,
      }}
    >
      <div
        className="flex h-8 shrink-0 items-center gap-1.5 border-b px-2"
        style={{
          background: `color-mix(in oklab, ${hex} 22%, var(--card))`,
          borderColor: `color-mix(in oklab, ${hex} 28%, var(--border))`,
        }}
      >
        <span className="size-2 shrink-0 rounded-full" style={{ background: hex }} aria-hidden />
        <span className="min-w-0 truncate font-semibold text-foreground">
          {table.schema ? (
            <span className="font-normal text-muted-foreground">{table.schema}.</span>
          ) : null}
          {table.name}
        </span>
        <span
          data-slot="store-schema-rls"
          data-rls={table.rls === true ? "on" : "off"}
          title={table.rls === true ? "RLS enabled" : "RLS disabled"}
          className={cn(
            "shrink-0",
            table.rls === true ? "text-emerald-500" : "text-muted-foreground/35",
          )}
        >
          <HugeiconsIcon
            icon={table.rls === true ? ShieldEnergyIcon : ShieldOff}
            className="size-3"
            aria-hidden
          />
        </span>
        {showStore ? (
          <span className="ml-auto shrink-0 font-mono text-[9px] tracking-[0.08em] text-muted-foreground uppercase">
            {table.storeName}
          </span>
        ) : (
          <span className="ml-auto shrink-0 tabular-nums text-[10px] text-muted-foreground">
            {table.columns.length}
          </span>
        )}
      </div>
      <ul className="flex min-h-0 flex-1 flex-col">
        {table.columns.length === 0 ? (
          <li className="relative flex h-[22px] items-center px-2 text-muted-foreground">
            No columns
          </li>
        ) : (
          table.columns.map((col) => (
            <ColumnRow
              key={col.name}
              column={col}
              table={table}
              tableHex={hex}
              refHex={refHex?.[col.name]}
            />
          ))
        )}
      </ul>
    </div>
  );
}

function ColumnRow({
  column,
  table,
  tableHex,
  refHex,
}: {
  readonly column: SchemaGraphColumn;
  readonly table: SchemaGraphTable;
  readonly tableHex: string;
  readonly refHex?: string;
}): JSX.Element {
  const handleHex = refHex ?? tableHex;
  const [key] = keysAt(column, table);
  const title = foreignKeyTitle(column, table);
  const typeTone =
    column.type === "integer"
      ? "text-teal-600 dark:text-teal-400"
      : column.type === "text"
        ? "text-muted-foreground"
        : "text-muted-foreground/80";
  return (
    <li className="relative flex h-[22px] items-center gap-1.5 px-2">
      <Handle
        type="target"
        position={Position.Left}
        id={`in:${column.name}`}
        className="!size-1.5 !border-0"
        style={{ background: tableHex }}
      />
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          column.nullable === false ? "bg-foreground/70" : "border border-foreground/50",
        )}
        title={column.nullable === false ? "Not null" : "Nullable"}
        aria-hidden
      />
      <SchemaColumnMarks
        primaryKey={column.primaryKey}
        foreignKey={column.references !== undefined}
        hex={handleHex}
      />
      <span
        className={cn("min-w-0 truncate font-mono text-[10px]", !refHex && "text-foreground")}
        style={refHex ? { color: refHex } : undefined}
        title={title}
      >
        {column.name}
      </span>
      {key ? (
        <span
          className="inline-flex max-w-[6rem] shrink-0 items-center gap-0.5 truncate text-muted-foreground"
          title={title}
        >
          <SchemaRelationIcon
            kind={schemaRelationKind(key, table)}
            hex={handleHex}
            className="size-3"
          />
          <span className="truncate font-mono text-[8px]">{key.references.table}</span>
        </span>
      ) : null}
      <span className={cn("ml-auto shrink-0 font-mono text-[9px]", typeTone)}>{column.type}</span>
      {column.pii ? (
        <span className="shrink-0 rounded border border-border/70 px-1 text-[8px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
          PII
        </span>
      ) : null}
      <Handle
        type="source"
        position={Position.Right}
        id={`out:${column.name}`}
        className="!size-1.5 !border-0"
        style={{ background: handleHex }}
      />
    </li>
  );
}

/** Titles of the keys drawn from a column. */
function foreignKeyTitle(column: SchemaGraphColumn, table: SchemaGraphTable): string | undefined {
  const titles = keysAt(column, table).map((key) =>
    schemaForeignKeyLabel(schemaRelationKind(key, table), key),
  );
  return titles.length > 0 ? titles.join("\n") : undefined;
}

/** The keys drawn from a column. Two keys may start at the same one. */
function keysAt(column: SchemaGraphColumn, table: SchemaGraphTable): readonly TableForeignKey[] {
  if (column.references === undefined) return [];
  return (table.foreignKeys ?? []).filter((key) => foreignKeyAnchor(key).column === column.name);
}

/** nodeTypes registry for the schema visualizer. */
export const schemaGraphNodeTypes = {
  table: SchemaTableNode,
};
