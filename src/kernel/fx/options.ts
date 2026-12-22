/**
 * Inputs and result of building an `fx` context.
 *
 * @module
 */

import type { Effects, Manifest } from "../../manifest/types.ts";
import type { EffectLedger } from "../effects.ts";
import type { CapabilityToken } from "../capability.ts";
import type { FxAuthIdentity } from "../fx-auth-keys.ts";
import type { ApiKeyStore } from "../../auth/api-keys.ts";
import type { TenantStore } from "../../auth/tenants.ts";
import type { SessionStore, SessionCrypto } from "../../auth/sessions.ts";
import type { FxOperator, FxPrincipal, FxTenant } from "./principal.ts";
import type { PrincipalSurface, JobIdentity } from "../principal.ts";
import type { StoreRuntime } from "../../elements/store.ts";
import type { SignalRuntime } from "../../elements/signal.ts";
import type { RunsRuntime } from "../../runs/runtime.ts";
import type { VaultRuntime, VaultAdapter } from "../../elements/vault.ts";
import type { ChannelRuntime } from "../../elements/channel.ts";
import type { AiRuntime } from "../../elements/ai.ts";
import type { RunTelemetry } from "../run-telemetry.ts";
import type { LiveConfig } from "../../config/index.ts";
import type { JournalSession } from "../journal.ts";
import type { MessageCatalogs } from "../../i18n/messages.ts";
import type { Fx } from "./interface.ts";

/**
 * Dispatch target for {@link Fx.call}. Wired by the app so untriggered
 * flows execute through the same pipeline as triggered ones.
 */
export type FxCallHandler = (name: string, input: unknown) => Promise<unknown>;

/** Options for {@link createFx}. */
export interface CreateFxOptions {
  /** Flow id — used in capability error messages. */
  readonly flow: string;
  /** Declared effects that mint the capability token. */
  readonly effects?: Effects;
  /** Ledger to append to (created if omitted). */
  readonly ledger?: EffectLedger;
  /** Pre-built token (defaults from `flow` + `effects`). */
  readonly capability?: CapabilityToken;
  /** Injectable clock for timestamps / `fx.clock.now`. */
  readonly now?: () => number;
  /** Auth principal bag (key methods attach at create time). */
  readonly auth?: FxAuthIdentity;
  /** Shared API key store for {@link Fx.auth} key methods. */
  readonly apiKeyStore?: ApiKeyStore;
  /** Tenant registry (when `gate.auth.tenant` is on). */
  readonly tenantStore?: TenantStore;
  /** Session store for {@link Fx.auth.switchTenant}. */
  readonly sessions?: SessionStore;
  /** Session crypto for {@link Fx.auth.switchTenant}. */
  readonly sessionCrypto?: SessionCrypto;
  /** Manifest for tenant-role catalog validation. */
  readonly manifest?: Manifest | null;
  /** When true, tenant-scoped KV / vault defaults apply. */
  readonly tenantEnabled?: boolean;
  /**
   * When false, skip tenant-role scope union (tenant-unaware flow).
   * Default true when {@link tenantEnabled}.
   */
  readonly flowTenantScoped?: boolean;
  /** Current flow plane (tenant-role union is user-plane only). */
  readonly flowPlane?: "user" | "operator";
  /** Operator principal. */
  readonly operator?: FxOperator;
  /**
   * Frozen originating principal (e.g. propagated across {@link Fx.call}).
   * When omitted, {@link Fx.principal} tracks live {@link Fx.auth} / {@link Fx.operator}.
   */
  readonly principal?: FxPrincipal;
  /** Where the work came in. Default `http`. */
  readonly surface?: PrincipalSurface;
  /** Correlation id for {@link Fx.identity}. Default the run id. */
  readonly requestId?: string;
  /** Worker / Clock registration. Makes {@link Fx.identity} a `system:<handler>` principal. */
  readonly job?: JobIdentity;
  /** Tenant. */
  readonly tenant?: FxTenant;
  /** Secret name → value map for `fx.vault.get`. */
  readonly secrets?: Readonly<Record<string, string>>;
  /** Seed data for in-memory stores: ref → key → value. */
  readonly storeData?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Optional log sink (defaults to no-op). */
  readonly onLog?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    data?: Record<string, unknown>,
  ) => void;
  /**
   * Real `fx.call` dispatch. When omitted, calls are ledgered and return
   * `undefined` (v1 stub).
   */
  readonly callHandler?: FxCallHandler;
  /**
   * Optional store runtime (protocol drivers). When set, `fx.store(decl)`
   * opens driver-backed handles; string refs still use the in-memory stub
   * unless registered on the runtime.
   */
  readonly storeRuntime?: StoreRuntime;
  /**
   * Optional signal runtime. When set, `fx.emit` enrols through the
   * configured driver (postgres = same transaction as store writes).
   */
  readonly signalRuntime?: SignalRuntime;
  /**
   * Optional runs runtime. When set, `fx.runs` queries wide events for
   * native SLO checkers (Clock + Channel alerting).
   */
  readonly runsRuntime?: RunsRuntime;
  /**
   * Optional vault runtime. When set, `fx.vault.get` reads through it and
   * `fx.log` redacts loaded secret values automatically.
   */
  readonly vaultRuntime?: VaultRuntime;
  /**
   * Optional encrypted-at-rest Vault backend. Required by the `fx.vault`
   * mutation / introspection methods (`set`, `rotate`, `delete`, `list`,
   * `status`); reads never need it.
   */
  readonly vaultAdapter?: VaultAdapter;
  /**
   * Optional channel runtime. When set, `fx.send` delivers through it
   * (templates, consent, fallback chains, receipts).
   */
  readonly channelRuntime?: ChannelRuntime;
  /**
   * Optional AI runtime. When set, `fx.ask` routes through it.
   * Nondeterministic ⇒ journaling forced; auto-cache disabled.
   */
  readonly aiRuntime?: AiRuntime;
  /**
   * Optional run telemetry collector. When set, `fx.cache` and `fx.log`
   * accumulate dimensions / log lines for the wide-event runs store
   * with zero flow instrumentation.
   */
  readonly runTelemetry?: RunTelemetry;
  /**
   * This invocation's WideEvent / run id. Stamped onto `fx.emit` messages
   * as `parentRunId` so consuming Flows can join the trace chain.
   */
  readonly runId?: string;
  /**
   * Live-read limits of the app instance. The object's identity is the instance:
   * open reads are counted against it. Absent, only this `fx` is counted.
   */
  readonly liveLimits?: LiveConfig;
  /** Watch the request's credential; `end` runs when it expires or is revoked. */
  readonly watchPrincipal?: (end: () => void) => () => void;
  /** HTTP `Last-Event-ID` for {@link Fx.live} resume (tests may pass `opts.afterId`). */
  readonly lastEventId?: string;
  /** Reveal PII through the store runtime (requires `pii:reveal` upstream). */
  readonly revealPii?: boolean;
  /** Trigger gate names for RLS (`oke.gate` = first policy/public). */
  readonly rlsGateNames?: readonly string[];
  /** Skip RLS stamp (Operator / `bypassGates` / operator-plane flows). */
  readonly rlsBypass?: boolean;
  /** Forced bag (Console / Call API). Wins over {@link rlsGateNames}. */
  readonly rls?: import("../../drivers/pg-rls.ts").RlsIdentity;
  /**
   * Active journal session when the flow is durable. Every `fx` call is
   * recorded; `step` / `sleep` replay from the journal on resume.
   */
  readonly journal?: JournalSession;
  /** When true (or when `journal` is set), journal every fx call. */
  readonly durable?: boolean;
  /**
   * i18n for {@link Fx.t}. When omitted, `fx.t` returns the key
   * (optionally with a JSON params suffix) — same as an empty catalog.
   */
  readonly i18n?: {
    readonly locale?: string;
    readonly defaultLocale?: string;
    readonly catalogs?: MessageCatalogs;
  };
}

/** Bundle returned by {@link createFxContext}. */
export interface FxContext {
  /** The context object passed into flows. */
  readonly fx: Fx;
  /** Effect ledger for this invocation. */
  readonly ledger: EffectLedger;
  /** Capability token enforcing declared effects. */
  readonly capability: CapabilityToken;
}
