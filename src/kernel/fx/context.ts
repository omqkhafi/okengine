/**
 * Builds the `fx` object of one run from its surfaces.
 *
 * @module
 */

import type { CreateFxOptions, FxContext } from "./options.ts";
import type { Fx, StepOptions } from "./interface.ts";
import { createEffectLedger, recordEffect, type EffectExternal } from "../effects.ts";
import { createCapabilityToken, type CapabilityToken } from "../capability.ts";
import {
  loadFxAuthKeys,
  loadDecisionLabels,
  loadMessages,
  loadFail,
  loadConcurrency,
  loadFxTenantStore,
} from "../fx-load.ts";
import type { FxAuth, FxOperator, FxPrincipal } from "./principal.ts";
import { identityOf, type Principal } from "../principal.ts";
import type { RlsIdentity } from "../../drivers/pg-rls.ts";
import { dbContextOf } from "../principal-context.ts";
import { currentAbortSignal, abortError } from "../abort-scope.ts";
import { createStoreSurface } from "./store.ts";
import { createLocalSurfaces } from "./local.ts";
import { createVaultSurface } from "./vault.ts";
import { createRunsSurface } from "./runs.ts";
import { createMessagingMethods } from "./messaging.ts";
import { createAiMethods } from "./ai.ts";
import { newId } from "../new-id.ts";
import { fxJson } from "./json.ts";
import type { FxAuthIdentity } from "../fx-auth-keys.ts";

/**
 * Create an in-memory `fx` context (v1 stubs, full surface).
 *
 * @param options - Flow identity, declared effects, ledger, principals
 */
export function createFx(options: CreateFxOptions): Fx {
  return createFxContext(options).fx;
}

/**
 * Create `fx` plus its ledger and capability token.
 *
 * @param options - Same as {@link createFx}
 */
export function createFxContext(options: CreateFxOptions): FxContext {
  const ledger = options.ledger ?? createEffectLedger();
  const capability = options.capability ?? createCapabilityToken(options.flow, options.effects);
  const now = options.now ?? (() => Date.now());
  const secrets = options.secrets ?? {};

  const stores = new Map<string, Map<string, unknown>>();
  for (const [ref, rows] of Object.entries(options.storeData ?? {})) {
    stores.set(ref, new Map(Object.entries(rows)));
  }
  const cacheStore = new Map<string, unknown>();

  const authBag = options.auth ?? { userId: null, scopes: new Set() };
  const keys = loadFxAuthKeys().attach({
    auth: authBag,
    store: options.apiKeyStore,
    now,
    gated,
  });
  const auth: FxAuth = keys as FxAuth;
  const operator: FxOperator = options.operator ?? { id: null };
  const tenant: { id: string | null } = options.tenant ?? { id: null };
  const defaultLocale = options.i18n?.defaultLocale ?? "en";
  const locale = options.i18n?.locale ?? defaultLocale;
  const catalogs = options.i18n?.catalogs ?? {};
  const principal: FxPrincipal =
    options.principal ??
    ({
      get userId() {
        return auth.userId;
      },
      get operatorId() {
        return operator.id;
      },
      get scopes() {
        return auth.scopes;
      },
      get verified() {
        return auth.verified;
      },
      get plane() {
        if (operator.id) return "operator" as const;
        if (auth.userId) return "user" as const;
        return undefined;
      },
    } satisfies FxPrincipal);
  const journal = options.journal;
  const liveLimits = options.liveLimits ?? {};

  /** The Principal, rebuilt from the live bags on each read. */
  function identity(): Principal {
    return identityOf(
      options.surface ?? "http",
      options.requestId ?? options.runId ?? "",
      tenant.id,
      {
        userId: auth.userId,
        operatorId: operator.id,
        apiKeyId: auth.apiKeyId,
        scopes: auth.scopes,
      },
      options.job,
    );
  }

  function rlsInvokeContext(): { rls?: RlsIdentity } {
    if (options.rlsBypass === true) return {};
    if (options.rls) return { rls: options.rls };
    const stamp = dbContextOf(
      identity(),
      options.rlsGateNames ?? [],
      options.tenantEnabled === true,
    );
    return stamp ? { rls: stamp } : {};
  }

  async function gated<T>(
    kind: Parameters<CapabilityToken["assert"]>[0],
    resource: string,
    body: () => T | Promise<T>,
    externalOf?:
      | EffectExternal
      | ((result: T | undefined, error: unknown) => EffectExternal | undefined),
    stamp?: (result: T | undefined) => { readonly agentRunId?: string } | undefined,
  ): Promise<T> {
    const signal = currentAbortSignal();
    if (signal.aborted) throw abortError(signal.reason);
    capability.assert(kind, resource);
    const execute = () => recordEffect(ledger, kind, resource, now, body, externalOf, stamp);
    if (journal) {
      return journal.effect(kind, resource, execute);
    }
    return execute();
  }

  const getFx = (): Fx => fx;
  const storeHandle = createStoreSurface(
    options,
    ledger,
    capability,
    now,
    tenant,
    identity,
    rlsInvokeContext,
    gated,
    stores,
    getFx,
  );
  const telemetry = options.runTelemetry;
  if (telemetry) loadDecisionLabels().bindDecisionLabelTelemetry(telemetry);
  const [clock, cache, log] = createLocalSurfaces(options, now, cacheStore);
  const [vaultSurface, gatedSecret] = createVaultSurface(
    options,
    ledger,
    capability,
    now,
    secrets,
    tenant,
  );

  const fx: Fx = {
    store: storeHandle,
    runs: createRunsSurface(options, now, gated),
    ...createMessagingMethods(options, auth, operator, identity, gated, liveLimits, locale),
    clock,
    vault: vaultSurface,
    cache,
    ...createAiMethods(
      options,
      ledger,
      capability,
      now,
      secrets,
      auth,
      operator,
      tenant,
      gated,
      gatedSecret,
      getFx,
    ),
    log,
    t(key, values) {
      return loadMessages().translate({
        locale,
        defaultLocale,
        catalogs,
        key,
        values,
      });
    },
    locale,
    lastEventId: options.lastEventId,
    id() {
      return newId();
    },
    auth,
    operator,
    principal,
    get identity() {
      return identity();
    },
    tenant,
    fail: loadFail(),
    json: fxJson,
    async step<T>(name: string, fn: () => T | Promise<T>, opts?: StepOptions<T>): Promise<T> {
      if (journal) {
        return journal.step(name, fn, opts);
      }
      return await fn();
    },
    get signal(): AbortSignal {
      return currentAbortSignal();
    },
    get rlsIdentity() {
      return rlsInvokeContext().rls;
    },
    all(thunks) {
      return loadConcurrency().fxAll(thunks);
    },
    race(thunks) {
      return loadConcurrency().fxRace(thunks);
    },
    retry(fn, opts) {
      return loadConcurrency().fxRetry(fn, opts);
    },
    using(acquire, release, use) {
      return loadConcurrency().fxUsing(acquire, release, use);
    },
  };

  if (options.tenantStore !== undefined || options.tenantEnabled === true) {
    (
      loadFxTenantStore() as unknown as {
        install: (
          bag: { auth: FxAuthIdentity; store: (ref: never) => object },
          ctx: {
            readonly tenantId: string | null;
            readonly options: typeof options;
            readonly now: () => number;
            readonly gated: typeof gated;
          },
        ) => void;
      }
    ).install(fx, {
      tenantId: tenant.id,
      options,
      now,
      gated,
    });
  }

  return { fx, ledger, capability };
}
