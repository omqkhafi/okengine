/**
 * What the extractor notes about a `store.sql` schema, and where a call is.
 *
 * @module
 */

import { type AstNode, type Identifier } from "../effects-infer.ts";
import type { ModelScanWarning } from "../effects-infer-model.ts";
import type { ProjectScope, SourceFile } from "./types.ts";
import { objectArg, objectProp } from "./ast.ts";

/**
 * ` (path:line)` of a call inference warned about. The line is known when the
 * call is in the flow's own file; a helper in another file is named by path.
 *
 * @param file - File the flow is declared in
 * @param warning - What inference saw, and where
 */
export function locationOf(file: SourceFile, warning: ModelScanWarning): string {
  if (warning.file === "") return "";
  if (warning.file !== file.path || warning.start === undefined) return ` (${warning.file})`;
  const line = file.source.slice(0, warning.start).split("\n").length;
  return ` (${file.path}:${String(line)})`;
}

/**
 * Note `store.sql(name, { schema: <identifier> })`. The tables come from schema
 * facts, bound to the store by this identifier (see `applySchemaFacts`).
 *
 * @param optsNode - Second argument of `store.sql`
 * @param scope - Project scope
 * @param storeName - Store name
 * @param filePath - File the declaration is in
 */
export function noteSchemaRef(
  optsNode: AstNode | undefined,
  scope: ProjectScope,
  storeName: string,
  filePath: string,
): void {
  const schemaNode = objectProp(objectArg(optsNode), "schema");
  if (schemaNode?.type !== "Identifier") return;
  scope.modelRefs.push({
    store: storeName,
    identifier: (schemaNode as Identifier).name,
    file: filePath,
  });
}
