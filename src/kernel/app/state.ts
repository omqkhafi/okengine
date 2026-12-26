/**
 * Shared state of one `oke()` instance, passed to the app shell modules.
 * Fields without `readonly` change after construction; always read them off the object.
 *
 * @module
 */

import type { CompiledRoute } from "../../compiler/aot.ts";
import type { RuntimeRouteMap } from "../adopt-routes.ts";
import type { BootOptions, BootResult } from "../boot.ts";
import type { CapabilityToken } from "../capability.ts";
import type { AppAuthBinding } from "../auth-resolve.ts";
import type { AuthHttpMaterialization } from "../../auth/bindings.ts";
import type { WiredGateAuth } from "../app-auth.ts";
import type { AnyFlowDef } from "../flow.ts";
import type { Fx, FxContext } from "../fx.ts";
import { type HookMap, type InvocationContext } from "../hooks.ts";
import { type JournalSession, type JournalStore } from "../journal.ts";
import type { Binding } from "../on.ts";
import type { PrincipalBag } from "../pipeline.ts";
import type { PluginRegistry } from "../registry.ts";
import type { Router } from "../router.ts";
import type { Trigger } from "../triggers.ts";
import { createRunTelemetry } from "../run-telemetry.ts";
import type { Effects, ResourceRef } from "../../manifest/types.ts";
import type { resolveDeclarations } from "./declarations.ts";
import type { OkeOptions, ReadyState, ExecuteExtras, ExecuteResult, OkeApp } from "./types.ts";

export interface AppState extends ReturnType<typeof resolveDeclarations> {
  readonly options: OkeOptions;
  readonly aot: boolean;
  /** Its identity is this instance: open live reads are counted against it. */
  readonly liveLimits: object;
  readonly adopted: Binding[];
  readonly appHooks: HookMap;
  readonly unitHooks: Map<string, HookMap>;
  readonly flowsByName: Map<string, AnyFlowDef>;
  readonly compiled: WeakMap<Binding, CompiledRoute>;
  readonly pluginRegistry: PluginRegistry;
  /** Runtime route table — types accumulate on the returned {@link OkeApp}. */
  readonly routes: RuntimeRouteMap;
  readonly router: Router<Binding>;
  readonly authMaterialization: AuthHttpMaterialization | undefined;
  readonly wiredAuth: WiredGateAuth | undefined;
  authBinding: AppAuthBinding | undefined;
  bootResult: BootResult | undefined;
  /** The running `changed()` feeds; stopped before the store closes. */
  cdcFeed: { stop(): Promise<void> } | undefined;
  bootPromise: Promise<BootResult> | undefined;
  /** The last boot rejected: an explicit `boot()` starts again. */
  bootFailed: boolean;
  readyState: ReadyState;
  bootEnv: BootOptions["env"];
  /** Once-per-app system bindings already registered. */
  searchEmbedFlowsBound: boolean;
  decisionFlowsBound: boolean;
  readonly processInstanceId: string;
  readonly sleepingRuns: Map<
    string,
    { readonly flow: AnyFlowDef; readonly input: unknown; readonly wakeAt: number }
  >;
  /** Same-process mutual exclusion per runId. */
  readonly inflightRuns: Set<string>;
  /** Runs whose undeclared flow was already logged (sweep ticks must not spam). */
  readonly warnedOrphanRuns: Set<string>;
  /** Store reads observed on open (unstamped) flows — next lookup uses these. */
  readonly learnedTier1Reads: Map<string, readonly ResourceRef[]>;
  /** Active journal: the boot-bound store once available, else the fallback. */
  activeJournal(): {
    readonly store: JournalStore;
    readonly instanceId: string;
    readonly leaseMs: number;
  };
  registerFlow(flowDef: AnyFlowDef): void;
  adoptBinding(binding: Binding): void;
  execute(
    flowDef: AnyFlowDef,
    input: unknown,
    trigger: Trigger,
    extras?: ExecuteExtras,
  ): Promise<ExecuteResult>;
  readonly app: OkeApp;
}

/** Mutable per-execution facts, set while the run progresses. */
export interface RunState {
  journalSession: JournalSession | undefined;
  /** True once this request holds a claim on its `Idempotency-Key`. */
  claimHeld: boolean;
}

/** One execution, as the invoke, claim, and finalize steps see it. */
export interface RunContext {
  readonly state: AppState;
  readonly flowDef: AnyFlowDef;
  readonly trigger: Trigger;
  readonly extras: ExecuteExtras | undefined;
  readonly booted: BootResult | undefined;
  readonly fx: Fx;
  readonly ledger: FxContext["ledger"];
  readonly telemetry: ReturnType<typeof createRunTelemetry>;
  readonly now: () => number;
  readonly runId: string;
  readonly ctx: InvocationContext;
  readonly inv: RunState;
  readonly capability: CapabilityToken | undefined;
  readonly effects: Effects | undefined;
  readonly principals: PrincipalBag | undefined;
}
