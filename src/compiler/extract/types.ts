/**
 * Extraction inputs and the project-wide scope shared by the passes.
 *
 * @module
 */

import type {
  Ai,
  Channel,
  ChannelMedium,
  Clock,
  DeclaredColumn,
  Flow,
  Gate,
  Journey,
  Manifest,
  SecretContract,
  Signal,
  Store,
  TablePolicy,
} from "../../manifest/types.ts";
import type { AstNode, InferBinding } from "../effects-infer.ts";
import type { SchemaFactsInput } from "../../schema-facts/types.ts";
import type { FxIndex } from "../fx-index.ts";
import type { ModelSchemaRef } from "../okmodel-store.ts";
import { createValidatorResolver } from "../validators-schema.ts";

/** One source file for extraction. */
export interface SourceFile {
  /** Path relative to the app root (used in `source` and for imports). */
  readonly path: string;
  /** File contents. */
  readonly source: string;
}

/** Options for {@link extractManifest}. */
export interface ExtractManifestOptions {
  /** Application root (for reading files when `files` is omitted). */
  readonly rootDir?: string;
  /** Explicit sources (tests / synthetic apps). */
  readonly files?: readonly SourceFile[];
  /** Glob under `rootDir` (default: all TypeScript files recursively). */
  readonly glob?: string;
  /** Override app name when `oke({ name })` is absent. */
  readonly app?: string;
  /**
   * OKModel schema facts (see `schema-facts/`). Given: used as is, nothing is
   * read. Omitted: with a `rootDir`, `.oke/schema-facts.json` is read when the
   * sources declare a store whose `schema` is an identifier. Apps without an
   * OKModel store never read it.
   */
  readonly schemaFacts?: SchemaFactsInput;
}

/** Internal project scope accumulated across files. */
export type DeclaredSchemaTable = {
  readonly name: string;
  readonly columns: Record<string, DeclaredColumn>;
  readonly rls?: boolean;
  readonly policies?: Record<string, TablePolicy>;
  readonly tenantScoped?: boolean;
};

export interface ProjectScope {
  app: string;
  bindings: Map<string, InferBinding>;
  signals: Record<string, Signal>;
  stores: Record<string, Store>;
  /** Binding or table name → declared columns from `store.schema.table`. */
  schemaTables: Map<string, DeclaredSchemaTable>;
  /** `store.sql(name, { schema: <identifier> })` declarations — candidates for OKModel facts. */
  modelRefs: ModelSchemaRef[];
  /** OKModel facts, once read; flows are collected after it so `validators(app)` contracts resolve. */
  schemaFacts?: SchemaFactsInput;
  /** Reads `validators(app)` chains from `schemaFacts`. */
  validators?: ReturnType<typeof createValidatorResolver>;
  /** Warnings already printed, by file and offset. */
  validatorWarned: Set<string>;
  /** `const Name = <init>` per file — used to expand flow `in` / `out`. */
  constInitsByFile: Map<string, Map<string, AstNode>>;
  /** Unique project-wide const names (ambiguous names omitted). */
  uniqueConstInits: Map<string, { node: AstNode; file: string }>;
  clocks: Record<string, Clock>;
  gates: Record<string, Gate>;
  /** Local binding name → gate manifest id (policy name or rate expression). */
  gateIds: Map<string, string>;
  /** Local binding name → member binding names (`gate.all` or a const array). */
  gateAllIds: Map<string, string[]>;
  /** Bindings declared with `gate.all(...)` (catalogued; arrays are not). */
  gateAllDecls: Set<string>;
  vault: Record<string, SecretContract>;
  channels: Record<string, Channel>;
  ai: Ai;
  journeys: Record<string, Journey>;
  drivers: Record<string, string[]>;
  tenancy?: Manifest["tenancy"];
  i18n?: Manifest["i18n"];
  topology?: Manifest["topology"];
  images?: Record<string, string>;
  /** Store-wide defaults — `oke({ store: { search: { embed } } })`. */
  store?: Manifest["store"];
  flows: Record<string, Flow>;
  /** Project functions that can receive `fx`, built once per extract. */
  fxIndex: FxIndex;
  /** Source text by path, for a `file:line` in a diagnostic about another file. */
  sources: Map<string, string>;
  /** Export name → flow id (for agent tools). */
  flowExports: Map<string, string>;
  /** Local binding name → medium, for `const x = channel.email(…)` binders. */
  channelMediumBindings: Map<string, ChannelMedium>;
}
