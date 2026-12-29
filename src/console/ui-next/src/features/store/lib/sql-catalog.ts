/**
 * SQL catalog folders in the Store tree (indexes / functions / triggers /
 * extensions / RLS policies).
 */

import type { Manifest } from "../../../../../../manifest/types.ts";
import type { StoreListChild } from "@/client.ts";

/** Catalog kind on a SQL store child. */
export type SqlCatalogKind = "index" | "function" | "trigger" | "extension" | "policy";

/**
 * Catalog kind when the child is a catalog folder.
 *
 * @param child - Store-list child
 */
export function childCatalogKind(child: StoreListChild): SqlCatalogKind | null {
  if (
    child.kind === "index" ||
    child.kind === "function" ||
    child.kind === "trigger" ||
    child.kind === "extension" ||
    child.kind === "policy"
  ) {
    return child.kind;
  }
  return null;
}

/**
 * True when the child is Indexes / Functions / Extensions (not a table).
 *
 * @param child - Store-list child
 */
export function isSqlCatalogChild(child: StoreListChild): boolean {
  return childCatalogKind(child) !== null;
}

/**
 * True when the child is the Extensions catalog (enable / disable).
 *
 * @param child - Store-list child
 */
export function isSqlExtensionChild(child: StoreListChild): boolean {
  return childCatalogKind(child) === "extension";
}

/**
 * True when the child is the RLS Policies catalog.
 *
 * @param child - Store-list child
 */
export function isSqlPolicyChild(child: StoreListChild): boolean {
  return childCatalogKind(child) === "policy";
}

/**
 * True when the explorer should show the Postgres RLS badge.
 *
 * KV / files / index children reuse `kind: "table"` but have no `rls` flag.
 *
 * @param child - Store-list child
 */
export function storeChildShowsRls(child: StoreListChild): boolean {
  return child.kind === "table" && typeof child.rls === "boolean";
}

/**
 * Policy count for the resource-header RLS chip.
 *
 * Prefers the store-list stamp; falls back to Manifest `table.policies`.
 *
 * @param child - Store-list child
 * @param manifest - Current Manifest, or null
 * @param storeName - Manifest store key
 */
export function storeChildRlsPolicyCount(
  child: StoreListChild,
  manifest: Manifest | null,
  storeName: string,
): number {
  if (typeof child.rlsPolicyCount === "number") return child.rlsPolicyCount;
  return Object.keys(manifest?.stores?.[storeName]?.tables?.[child.name]?.policies ?? {}).length;
}

/**
 * Tree / header label for a child (`Indexes` instead of `indexes`).
 *
 * @param child - Store-list child
 */
export function storeChildLabel(child: StoreListChild): string {
  const kind = childCatalogKind(child);
  if (kind === "index") return "Indexes";
  if (kind === "function") return "Functions";
  if (kind === "trigger") return "Triggers";
  if (kind === "extension") return "Extensions";
  if (kind === "policy") return "RLS Policies";
  return child.name;
}

/**
 * Split SQL children into tables vs catalog folders.
 *
 * @param children - Store children
 */
export function groupSqlChildren(children: readonly StoreListChild[]): {
  readonly tables: readonly StoreListChild[];
  readonly engine: readonly StoreListChild[];
  readonly catalog: readonly StoreListChild[];
} {
  const tables: StoreListChild[] = [];
  const engine: StoreListChild[] = [];
  const catalog: StoreListChild[] = [];
  for (const child of children) {
    if (isSqlCatalogChild(child)) catalog.push(child);
    else if (child.engine === true) engine.push(child);
    else tables.push(child);
  }
  return { tables, engine, catalog };
}

/**
 * How a table is named where its schema matters: `schema.table`, or the bare name when the
 * list carries no schema.
 *
 * @param child - Store child
 */
export function qualifiedChildName(child: StoreListChild): string {
  return child.schema === undefined ? child.name : `${child.schema}.${child.name}`;
}
