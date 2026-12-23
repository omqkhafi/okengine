/**
 * One flow execution: locale, principals, gates, journal, `fx`, and the pipeline.
 *
 * @module
 */

import { surfaceOf } from "../principal.ts";
import { encodeExecuteResult } from "../../compiler/response.ts";
import { validate } from "../../validation/standard-schema.ts";
import type { CapabilityToken } from "../capability.ts";
import { parseAcceptLanguage } from "../../elements/channel/locale.ts";
import { runWithLocale } from "../../i18n/locale-context.ts";
import type { AnyFlowDef } from "../flow.ts";
import { withAbortSignal } from "../abort-scope.ts";
import { requestFailureOf } from "../outcome-unknown.ts";
import { resolveDurationMs } from "../elapsed.ts";
import { fail } from "../errors.ts";
import {
  isFlowFailure,
  mergeHooks,
  runPipeline,
  type HookMap,
  type InvocationContext,
} from "../hooks.ts";
import {
  createJournal,
  createJournalSlot,
  hasJournalLease,
  isJournalSuspend,
  isLostJournalLease,
  type JournalSession,
} from "../journal.ts";
import type { IdempotencyAttempt } from "../idempotency.ts";
import {
  applyPrincipal,
  createElementPipelineHooks,
  gateNamesOf,
  type PrincipalBag,
  type ResolvedPrincipal,
} from "../pipeline.ts";
import type { InternalTrigger, Trigger } from "../triggers.ts";
import { cacheDimensionOf, createRunTelemetry } from "../run-telemetry.ts";
import type { AppState, RunState, RunContext } from "./state.ts";
import type { ExecuteExtras, ExecuteResult } from "./types.ts";
import { loadMessages, loadAppTenant, loadIdempotency, loadFx } from "../app-load.ts";
import { ensureBoot } from "./boot.ts";
import { isRunsRuntimeLike, finalizeRun, isTerminalFailure } from "./finalize.ts";
import { runClaimed, type ClaimContext } from "./idempotent.ts";

/**
 * Run a flow once, booting the app first when needed.
 *
 * @param state - App state
 * @param flowDef - Flow to run
 * @param input - Flow input
 * @param trigger - What caused the run
 * @param extras - Caller context
 */
export async function execute(
  state: AppState,
  flowDef: AnyFlowDef,
  input: unknown,
  trigger: Trigger,
  extras?: ExecuteExtras,
): Promise<ExecuteResult> {
  const { options, registerFlow } = state;
  registerFlow(flowDef);

  const i18nConfig = options.config?.i18n;
  const configuredLocales = i18nConfig?.locales ?? ["en"];
  const defaultLocale = i18nConfig?.default ?? "en";
  const acceptLanguage = extras?.request?.headers.get("accept-language") ?? undefined;
  const resolvedLocale = loadMessages().matchConfiguredLocale(
    extras?.locale ?? parseAcceptLanguage(acceptLanguage),
    configuredLocales,
    defaultLocale,
  );

  return runWithLocale({ locale: resolvedLocale, defaultLocale }, () => {
    const run = (): Promise<ExecuteResult> =>
      executeInLocale(state, { flowDef, input, trigger, extras, resolvedLocale, defaultLocale });
    const abort = extras?.request?.signal;
    return abort ? withAbortSignal(abort, run) : run();
  });
}

async function executeInLocale(
  state: AppState,
  args: {
    readonly flowDef: AnyFlowDef;
    readonly input: unknown;
    readonly trigger: Trigger;
    readonly extras?: ExecuteExtras;
    readonly resolvedLocale: string;
    readonly defaultLocale: string;
  },
): Promise<ExecuteResult> {
  const {
    options,
    gateConfig,
    liveLimits,
    flowsByName,
    pluginRegistry,
    appHooks,
    unitHooks,
    wiredAuth,
    inflightRuns,
  } = state;
  const { flowDef, input, trigger, extras, resolvedLocale, defaultLocale } = args;
  const booted = await ensureBoot(state);
  // A `changed()` job of a tenant's row runs inside that tenant, whether or not the app
  // configures `gate.auth.tenant`: the schema's tenancy is what scopes `fx.store(db)`.
  const tenantEnabled =
    gateConfig.auth?.tenant !== undefined ||
    (extras?.job?.via?.kind === "cdc" && typeof extras.tenant?.id === "string");
  const flowTenantScoped = flowDef.tenantScoped ?? tenantEnabled;

  const unitBag = flowDef.unit !== undefined ? unitHooks.get(flowDef.unit) : undefined;
  // app (hooks + plugs) → unit (hooks + plugs) → flow (hooks + plugs)
  const composedHooks = mergeHooks(
    mergeHooks(appHooks, pluginRegistry.hooksAt("app", flowDef.unit, flowDef.name), undefined),
    mergeHooks(unitBag, pluginRegistry.hooksAt("unit", flowDef.unit, flowDef.name), undefined),
    mergeHooks(
      flowDef.hooks as HookMap,
      pluginRegistry.hooksAt("flow", flowDef.unit, flowDef.name),
      undefined,
    ),
  );

  const decorations = pluginRegistry.decorationsFor(flowDef.unit, flowDef.name);

  const ctx: InvocationContext = {
    trigger,
    flow: flowDef,
    input,
    params: extras?.params ? { ...extras.params } : {},
    request: extras?.request,
    state: {},
    decorations,
  };

  const now = options.fx?.now ?? booted?.clock?.now ?? (() => Date.now());
  const startedAt = now();
  const startedHr = performance.now();
  const telemetry = createRunTelemetry();
  const inboundId =
    extras?.request?.headers.get("x-request-id")?.trim() ||
    extras?.request?.headers.get("x-correlation-id")?.trim() ||
    undefined;
  const runId =
    extras?.runId ??
    (inboundId && inboundId.length > 0 ? inboundId : undefined) ??
    crypto.randomUUID();
  const parentId = extras?.parentId;

  // Element pipeline wiring only kicks in once booted — `autoBoot: false`
  // keeps intentional pre-boot unit tests ungated (no elements either).
  let principals: PrincipalBag | undefined;
  let hooks: HookMap = composedHooks;
  let capability: CapabilityToken | undefined;
  // Set once a bearer credential verifies: work that outlives the request watches it.
  let watch: ((end: () => void) => () => void) | undefined;
  const inv: RunState = { journalSession: undefined, claimHeld: false };

  if (booted) {
    principals = {
      auth: {
        userId: options.fx?.auth?.userId ?? null,
        scopes: new Set(options.fx?.auth?.scopes ?? []),
        verified: options.fx?.auth?.verified,
        apiKeyId: options.fx?.auth?.apiKeyId,
      },
      operator: { id: options.fx?.operator?.id ?? null },
      tenant: { id: extras?.tenant?.id ?? options.fx?.tenant?.id ?? null },
    };

    // Principal injection: test harness (`env: "test"`) OR console-trusted
    // invoke-as (`extras.trustedInvoke`). Never from public HTTP fetch.
    const testMode = state.bootEnv === "test";
    const allowInjectedPrincipals = testMode || extras?.trustedInvoke === true;
    if (extras?.trustedInvoke === true && extras.viewAs !== undefined) {
      // The run record says who looked as whom, and under which ceiling.
      Object.assign(telemetry.dimensions, {
        view_as_operator: extras.viewAs.operator,
        view_as_user: extras.viewAs.user,
        view_as_gate: extras.viewAs.gate,
        view_as_access: extras.viewAs.access,
        view_as_scope: extras.viewAs.scope,
      });
    }
    if (allowInjectedPrincipals) {
      applyPrincipal(principals, extras?.auth as ResolvedPrincipal | undefined);
      applyPrincipal(principals, extras?.principal);
      if (extras?.operator) principals.operator.id = extras.operator.id;
    }

    const binding = state.authBinding;
    const cookieOpts = gateConfig.auth?.cookies;
    const cookieToken = wiredAuth?.tokenFromCookieHeader;
    const apiKeyStore = gateConfig.auth?.apiKeyStore;
    const tenantEnabled = gateConfig.auth?.tenant !== undefined;
    const flowTenantScoped = flowDef.tenantScoped ?? tenantEnabled;
    const elementHooks = createElementPipelineHooks({
      gates: booted.gate,
      principals,
      telemetry,
      allowTestPrincipals: allowInjectedPrincipals,
      ...(extras?.bypassGates === true && extras.trustedInvoke === true
        ? { bypassGates: true }
        : {}),
      verifyBearer:
        binding && wiredAuth
          ? async (token, request) => {
              const principal = await wiredAuth.verifyBearerOrApiKey(
                binding,
                token,
                apiKeyStore,
                request,
              );
              watch = (end) => wiredAuth.watchPrincipal(principal, binding.now, end);
              return principal;
            }
          : undefined,
      // Phase 1a: opt-in cookie → Bearer when Authorization is absent.
      resolveToken:
        binding && cookieOpts?.enabled && cookieToken
          ? (request) => {
              const header = request.headers.get("authorization");
              if (header?.startsWith("Bearer ")) {
                return header.slice("Bearer ".length).trim() || undefined;
              }
              return cookieToken(request.headers.get("cookie"), cookieOpts);
            }
          : undefined,
      ...(gateConfig.auth?.tenant && gateConfig.auth.tenantStore
        ? (loadAppTenant().w(
            3,
            gateConfig.auth.tenant,
            gateConfig.auth.tenantStore,
            flowTenantScoped,
            flowDef.plane,
          ) as object)
        : {}),
    });

    // Element hooks run first in the app-level onAuth/beforeHandle chain —
    // principal resolution and gate checks precede user-registered hooks.
    hooks = mergeHooks(
      {
        onAuth: [
          elementHooks.onAuth,
          async () => {
            if (inv.journalSession && principals?.tenant.id) {
              await inv.journalSession.stampTenant(principals.tenant.id);
            }
          },
        ],
        beforeHandle: [elementHooks.beforeHandle],
      },
      composedHooks,
      undefined,
    );

    capability = booted.capabilities.get(flowDef.name);
  }

  const effects = flowDef.effects ?? capability?.declared;
  const requestForIdem = extras?.request;
  const rawIdemHeader = requestForIdem?.headers.get("idempotency-key") ?? null;
  const idemRequired =
    flowDef.idempotency === "required" ||
    (typeof flowDef.idempotency === "object" && flowDef.idempotency.required === true) ||
    flowDef.resolvedIdempotency?.mode === "required";
  let idemAttempt: IdempotencyAttempt | undefined;
  if (requestForIdem && (rawIdemHeader !== null || idemRequired)) {
    const method = trigger.kind === "http" ? trigger.method : requestForIdem.method;
    const live =
      flowDef.live !== undefined || (trigger.kind === "http" && trigger.liveSignal !== undefined);
    idemAttempt = loadIdempotency().prepareIdempotencyAttempt({
      hasRequest: true,
      method,
      stream: flowDef.stream === true,
      live,
      effects,
      usesRaw: flowDef.usesRaw === true,
      option: flowDef.idempotency,
      resolved: flowDef.resolvedIdempotency,
      header: rawIdemHeader,
    });
  }
  const claiming = idemAttempt?.claiming === true;

  const openJournal = (): ReturnType<typeof createJournal> => {
    const { store, instanceId, leaseMs } = state.activeJournal();
    return createJournal({
      store,
      now,
      id: () => runId,
      // Hold the run lease for the request's lifetime — a crash mid-run
      // leaves an expired lease another instance can reclaim and resume.
      ...(hasJournalLease(store) ? { lease: { instanceId, leaseMs } } : {}),
      ...(options.codeVersion ? { codeVersion: options.codeVersion } : {}),
    });
  };

  // A claim starts the journal only after it wins, so a replay or a 409
  // does not open a run. Auto with no header keeps the start here.
  if (booted && flowDef.durable && !claiming) {
    const job = extras?.job;
    // A job run keeps who it ran as, so a resume after a crash is the same job.
    const surface = extras?.surface ?? surfaceOf(trigger.kind, false);
    inv.journalSession = await openJournal().start(
      flowDef.name,
      input,
      job !== undefined
        ? {
            origin: {
              surface: surface === "clock" ? "clock" : "worker",
              ...(job.via !== undefined ? { via: job.via } : {}),
              ...(job.origin !== undefined ? { origin: job.origin } : {}),
            },
            tenant: extras?.tenant?.id ?? job.origin?.tenant ?? null,
          }
        : undefined,
    );
    inflightRuns.add(inv.journalSession.runId);
  }

  let journalSlot: { session?: JournalSession } | undefined;
  let journalFacade: JournalSession | undefined;
  if (booted && flowDef.durable && claiming) {
    const created = createJournalSlot();
    journalSlot = created.slot;
    journalFacade = created.facade;
  }
  const journalForFx = inv.journalSession ?? journalFacade;
  const { fx, ledger } = loadFx().createFxContext({
    ...options.fx,
    liveLimits,
    watchPrincipal: (end) => watch?.(end) ?? (() => {}),
    flow: flowDef.name,
    effects,
    runTelemetry: telemetry,
    runId,
    lastEventId: extras?.request?.headers.get("last-event-id") || undefined,
    now,
    i18n: {
      locale: resolvedLocale,
      defaultLocale,
      catalogs: loadMessages().getMessageCatalogs(),
      ...options.fx?.i18n,
    },
    ...(principals
      ? {
          auth: principals.auth,
          operator: principals.operator,
          tenant: principals.tenant,
        }
      : extras?.tenant
        ? { tenant: { id: extras.tenant.id } }
        : {}),
    apiKeyStore: gateConfig.auth?.apiKeyStore,
    sessions: state.authBinding?.sessions,
    manifest: options.manifest,
    ...(tenantEnabled || extras?.tenant
      ? (loadAppTenant().w(4, {
          enabled: tenantEnabled,
          store: gateConfig.auth?.tenantStore,
          scoped: flowTenantScoped,
          plane: flowDef.plane,
          tenant: principals?.tenant ?? (extras?.tenant ? { id: extras.tenant.id } : undefined),
          bind: state.authBinding,
        }) as object)
      : {}),
    ...(extras?.originPrincipal ? { principal: extras.originPrincipal } : {}),
    surface: extras?.surface ?? surfaceOf(trigger.kind, extras?.trustedInvoke === true),
    requestId: runId,
    ...(extras?.job ? { job: extras.job } : {}),
    flowTenantScoped,
    ...(extras?.trustedInvoke === true && extras.revealPii === true ? { revealPii: true } : {}),
    rlsGateNames: gateNamesOf(trigger),
    rlsBypass: extras?.bypassGates === true || flowDef.plane === "operator",
    ...(extras?.rls ? { rls: extras.rls } : {}),
    ...(capability ? { capability } : {}),
    ...(booted
      ? {
          storeRuntime: booted.store,
          signalRuntime: booted.signal,
          vaultRuntime: booted.vault,
          channelRuntime: booted.channel,
          aiRuntime: booted.ai,
        }
      : {}),
    runsRuntime: booted?.runs ?? (isRunsRuntimeLike(options.runs) ? options.runs : undefined),
    ...(journalForFx ? { journal: journalForFx, durable: true } : {}),
    callHandler: async (name, callInput) => {
      const target = flowsByName.get(name);
      if (!target) {
        return undefined;
      }
      const inner = await execute(
        state,
        target,
        callInput,
        { kind: "internal" } satisfies InternalTrigger,
        {
          originPrincipal: loadFx().freezePrincipal(fx.principal),
          surface: fx.identity.surface,
          ...(extras?.job ? { job: extras.job } : {}),
          locale: resolvedLocale,
          parentId: runId,
          ...(tenantEnabled ? { tenant: { id: fx.tenant.id } } : {}),
          ...(extras?.trustedInvoke === true && extras.revealPii === true
            ? { trustedInvoke: true, revealPii: true }
            : {}),
        },
      );
      if (inner.failure) return inner.failure;
      if (inner.ctx.error !== undefined) throw inner.ctx.error;
      return inner.output;
    },
  });

  const rc: RunContext = {
    state,
    flowDef,
    trigger,
    extras,
    booted,
    fx,
    ledger,
    telemetry,
    now,
    runId,
    ctx,
    inv,
    capability,
    effects,
    principals,
  };
  const claim: ClaimContext = { claiming, idemAttempt, rawIdemHeader, journalSlot, openJournal };

  const alreadyValidated = extras?.validated === true;

  const result = await runPipeline(
    ctx,
    fx,
    hooks,
    async () => {
      try {
        if (!alreadyValidated) {
          const parsed = await validate(flowDef.in, ctx.input);
          if (!parsed.ok) return parsed.failure;
          ctx.input = parsed.value;
          return await runClaimed(rc, claim, parsed.value);
        }
        return await runClaimed(rc, claim, ctx.input);
      } catch (err) {
        if (isFlowFailure(err)) return err;
        // A durable sleep that has not yet elapsed suspends the run — this
        // is a park, not a pipeline failure, so it must not throw upward.
        if (flowDef.durable && inv.journalSession && isJournalSuspend(err)) {
          ctx.state.sleeping = {
            wakeAt: err.wakeAt,
            label: err.label,
            runId: inv.journalSession.runId,
          };
          return undefined;
        }
        if (flowDef.durable && inv.journalSession && isLostJournalLease(err)) {
          return fail("JournalLeaseBusy", {});
        }
        // A request answers an unknown outcome with a 503 that says so (never a
        // 500, never cached), and `unavailable` with an ordinary 503. Signals,
        // clocks and durable resumes keep the thrown error: nothing there has a
        // client to tell, and none of them runs the flow again for it.
        if (trigger.kind === "http" || trigger.kind === "mcp") {
          const boundary = requestFailureOf(err, inv.claimHeld);
          if (boundary !== undefined) return boundary;
        }
        throw err;
      }
    },
    // HTTP flows serialize before `onResponse` so the last stage can see
    // and replace the final response (plugin header/middleware surfaces).
    trigger.kind === "http" ? encodeExecuteResult : undefined,
  ).catch((err: unknown) => {
    // Park suspensions are already absorbed above; a real pipeline failure
    // still leaves the run lease to expire for cross-process reclaim, but
    // must not pin the runId in this process's in-flight guard forever.
    if (inv.journalSession) inflightRuns.delete(inv.journalSession.runId);
    throw err;
  });

  const endedAt = now();
  const durationMs = resolveDurationMs(endedAt - startedAt, performance.now() - startedHr);
  const streamOut = loadFx().isJsonStreamResult(result.output) ? result.output : undefined;
  const finalize = (): Promise<void> =>
    finalizeRun(rc, {
      result,
      streamOut,
      startedAt,
      startedHr,
      endedAt,
      durationMs,
      parentId,
    });

  if (
    streamOut &&
    !isTerminalFailure(result) &&
    result.response?.headers.get("content-type")?.includes("text/event-stream")
  ) {
    streamOut.finalize = finalize;
  } else {
    await finalize();
  }

  return {
    output: result.output,
    failure: result.failure,
    response: result.response,
    ctx: result.ctx,
    get error() {
      return result.ctx.error;
    },
    fx,
    cache: cacheDimensionOf(telemetry),
    durationMs,
    runId,
  };
}
