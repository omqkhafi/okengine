/**
 * Console flows — every action is a real operator-plane flow through `fx`.
 *
 * The audit log is the trace (console §1 · §6).
 */

import { z } from "zod";
import { http, type AnyFlowDef, type Binding } from "../../kernel/index.ts";
import { lazyRequire } from "../../kernel/lazy-require.ts";
import { bindHttp } from "./bind.ts";
import type { ConsoleState } from "./state.ts";
import { PUBLIC_CONSOLE_FLOWS } from "./public-flows.ts";
import {
  createSetupStatus,
  createSetupClaim,
  createSessionLogin,
  createSessionMe,
  createSessionLogout,
  SetupStatusOut,
  ClaimIn,
  SessionOut,
  SetupClosed,
  ClaimFailed,
  LoginIn,
  AuthFailed,
  AuthRateLimited,
  MeOut,
} from "./flows/auth.ts";
import {
  createManifestGet,
  createRunsList,
  createRunsQuery,
  createTracesReplay,
  ManifestOut,
  RunsListOut,
  RunsQueryIn,
  RunsQueryOut,
  TracesReplayIn,
  TracesReplayOut,
  ReplayUnavailable,
  ReplayFailed,
} from "./flows/runs.ts";
import {
  createActionPing,
  createStructuralPropose,
  createFlowsIdentities,
  createFlowsInvoke,
  ActionPingIn,
  ActionPingOut,
  StructuralIn,
  StructuralOut,
  IdentitiesOut,
  InvokeIn,
  InvokeOut,
  InvokeDenied,
  ViewAsDenied,
} from "./flows/invoke.ts";
import {
  createSignalsList,
  createSignalsReplay,
  createSignalsDryRunReplay,
  createSignalsDiscard,
  SignalsListOut,
  SignalsReplayIn,
  SignalsReplayOut,
  SignalNotFound,
  DryRunUnsafe,
  SignalsDiscardIn,
  SignalsDiscardOut,
} from "./flows/signals.ts";
import {
  createStoreList,
  createStoreQuery,
  createStoreReveal,
  createStoreObject,
  createStoreEdit,
  createStoreDelete,
  createStorePurgeCache,
  createStorePreview,
} from "./flows/store.ts";
import {
  createStoreSql,
  createStoreSqlStats,
  createStoreSqlLocks,
  createStoreSqlAdvise,
  createStoreKvStats,
} from "./flows/store-sql.ts";
import {
  createVaultList,
  createVaultSet,
  createVaultCreate,
  createVaultRotate,
  createVaultRotateMaster,
  createVaultAuditVerify,
} from "./flows/vault.ts";
import {
  createAiList,
  createGatesList,
  createGatesSimulate,
  createGatesPowers,
  createDiffList,
  createPluginsList,
} from "./flows/plane.ts";
import {
  createAccessList,
  createAccessEffective,
  createAccessKeyBlast,
  createAccessCreateKey,
  createAccessRevokeKey,
  createAccessRotateKey,
  createAccessUpdateKey,
  createAccessSetRoleGrants,
} from "./flows/access.ts";
import {
  createClockList,
  createInstancesList,
  createClockRunNow,
  createClockPause,
  createClockEditSchedule,
  createClockWakeEarly,
  ClockListOut,
  InstancesListOut,
  ClockRunNowIn,
  ClockRunNowOut,
  ClockNotFound,
  ClockPauseIn,
  ClockPauseOut,
  ClockEditIn,
  ClockEditOut,
  ScheduleNotOverridable,
  ClockWakeEarlyIn,
  ClockWakeEarlyOut,
  ClockRunBusy,
} from "./flows/clock.ts";
import {
  createChannelsList,
  createChannelPreview,
  createChannelVerifyAuth,
  createChannelReveal,
  createChannelSendTest,
  ChannelsListOut,
  ChannelPreviewIn,
  ChannelPreviewOut,
  ChannelNotFound,
  ChannelVerifyAuthIn,
  ChannelVerifyAuthOut,
  ChannelRevealIn,
  ChannelRevealOut,
  ChannelSendTestIn,
  ChannelSendTestOut,
} from "./flows/channels.ts";
import {
  QueryRejected,
  QueryTimeout,
  QueryFailed,
  NotFound,
  ConfirmRequired,
  TenantRequired,
} from "./flows/errors.ts";
import {
  StoreListOut,
  StoreQueryIn,
  StoreQueryOut,
  StoreNotFound,
  StoreRefused,
  StoreRevealIn,
  StoreRevealOut,
  StoreFileGetIn,
  StoreFileGetOut,
  StoreEditIn,
  StoreEditOut,
  StoreDeleteIn,
  StoreDeleteOut,
  StorePurgeIn,
  StorePurgeOut,
  StorePreviewIn,
  StorePreviewOut,
} from "./flows/store-schemas.ts";
import {
  StoreSqlIn,
  StoreSqlOut,
  StoreSqlStatsIn,
  StoreSqlStatsOut,
  PgStatStatementsNotPreloaded,
  PgStatStatementsUnsupported,
  PgStatStatementsNotCreated,
  StoreSqlLocksIn,
  StoreSqlLocksOut,
  StoreKvStatsIn,
  StoreKvStatsOut,
  KvStatsUnsupported,
  StoreSqlAdviseIn,
  StoreSqlAdviseOut,
} from "./flows/store-sql-schemas.ts";
import {
  VaultListOut,
  VaultWriteIn,
  VaultWriteOut,
  VaultNotFound,
  VaultCreateIn,
  VaultExists,
  VaultRotateMasterIn,
  VaultRotateMasterOut,
  VaultSealed,
  VaultRotateBusy,
  VaultUnsupported,
  VaultAuditVerifyOut,
} from "./flows/vault-schemas.ts";
import {
  AiListOut,
  GatesListOut,
  GatesSimulateIn,
  GatesSimulateOut,
  GatesPowersIn,
  GatesPowersOut,
  DiffListOut,
  PluginsListOut,
} from "./flows/plane-schemas.ts";
import {
  AccessListOut,
  AccessEffectiveIn,
  AccessEffectiveOut,
  AccessKeyBlastIn,
  AccessKeyBlastOut,
  AccessKeyNotFound,
  AccessCreateKeyIn,
  AccessCreateKeyOut,
  AccessGrantDenied,
  AccessRevokeKeyIn,
  AccessRevokeKeyOut,
  AccessRotateKeyIn,
  AccessRotateKeyOut,
  AccessUpdateKeyIn,
  AccessUpdateKeyOut,
  AccessSetRoleGrantsIn,
  AccessSetRoleGrantsOut,
} from "./flows/access-schemas.ts";

export { projectRun } from "./flows/runs.ts";
export { resolveAccessKeyIssuer } from "./flows/access.ts";

export { PUBLIC_CONSOLE_FLOWS };

/** What {@link createConsoleBindings} returns: the bindings and the route handles by area. */
export type ConsoleBindings = {
  readonly bindings: Binding[];
  readonly routes: {
    readonly setup: {
      readonly status: AnyFlowDef;
      readonly claim: AnyFlowDef;
    };
    readonly session: {
      readonly login: AnyFlowDef;
      readonly me: AnyFlowDef;
      readonly logout: AnyFlowDef;
    };
    readonly manifest: { readonly get: AnyFlowDef };
    readonly runs: { readonly list: AnyFlowDef; readonly query: AnyFlowDef };
    readonly action: { readonly ping: AnyFlowDef };
    readonly structural: {
      readonly propose: AnyFlowDef;
    };
    readonly flows: {
      readonly identities: AnyFlowDef;
      readonly invoke: AnyFlowDef;
    };
    readonly traces: {
      readonly replay: AnyFlowDef;
    };
    readonly signals: {
      readonly list: AnyFlowDef;
      readonly replay: AnyFlowDef;
      readonly dryRunReplay: AnyFlowDef;
      readonly discard: AnyFlowDef;
    };
    readonly store: {
      readonly list: AnyFlowDef;
      readonly query: AnyFlowDef;
      readonly reveal: AnyFlowDef;
      readonly object: AnyFlowDef;
      readonly edit: AnyFlowDef;
      readonly delete: AnyFlowDef;
      readonly purgeCache: AnyFlowDef;
      readonly sql: AnyFlowDef;
      readonly preview: AnyFlowDef;
      readonly stats: AnyFlowDef;
      readonly locks: AnyFlowDef;
      readonly advise: AnyFlowDef;
      readonly kvStats: AnyFlowDef;
    };
    readonly vault: {
      readonly list: AnyFlowDef;
      readonly set: AnyFlowDef;
      readonly create: AnyFlowDef;
      readonly rotate: AnyFlowDef;
      readonly rotateMaster: AnyFlowDef;
      readonly auditVerify: AnyFlowDef;
    };
    readonly ai: {
      readonly list: AnyFlowDef;
    };
    readonly gates: {
      readonly list: AnyFlowDef;
      readonly simulate: AnyFlowDef;
      readonly powers: AnyFlowDef;
    };
    readonly access: {
      readonly list: AnyFlowDef;
      readonly effective: AnyFlowDef;
      readonly keyBlast: AnyFlowDef;
      readonly createKey: AnyFlowDef;
      readonly revokeKey: AnyFlowDef;
      readonly rotateKey: AnyFlowDef;
      readonly updateKey: AnyFlowDef;
      readonly setRoleGrants: AnyFlowDef;
    };
    readonly diff: {
      readonly list: AnyFlowDef;
    };
    readonly plugin: {
      readonly list: AnyFlowDef;
    };
    readonly clock: {
      readonly list: AnyFlowDef;
      readonly runNow: AnyFlowDef;
      readonly pause: AnyFlowDef;
      readonly editSchedule: AnyFlowDef;
      readonly wakeEarly: AnyFlowDef;
    };
    readonly instances: {
      readonly list: AnyFlowDef;
    };
    readonly channel: {
      readonly list: AnyFlowDef;
      readonly preview: AnyFlowDef;
      readonly verifyAuth: AnyFlowDef;
      readonly reveal: AnyFlowDef;
      readonly sendTest: AnyFlowDef;
    };
  };
};

/**
 * Build all Console HTTP bindings against shared state.
 *
 * @param state - Console state
 */
export function createConsoleBindings(state: ConsoleState): ConsoleBindings {
  const setupStatus = createSetupStatus(state);
  const setupClaim = createSetupClaim(state);
  const sessionLogin = createSessionLogin(state);
  const sessionMe = createSessionMe(state);
  const sessionLogout = createSessionLogout();
  const manifestGet = createManifestGet(state);
  const runsList = createRunsList(state);
  const runsQuery = createRunsQuery(state);
  const actionPing = createActionPing(state);
  const structuralPropose = createStructuralPropose(state);
  const flowsIdentities = createFlowsIdentities(state);
  const flowsInvoke = createFlowsInvoke(state);
  const tracesReplay = createTracesReplay(state);
  const signalsList = createSignalsList(state);
  const signalsReplay = createSignalsReplay(state);
  const signalsDryRunReplay = createSignalsDryRunReplay(state);
  const signalsDiscard = createSignalsDiscard(state);
  const storeList = createStoreList(state);
  const storeQuery = createStoreQuery(state);
  const storeReveal = createStoreReveal(state);
  const storeObject = createStoreObject(state);
  const storeEdit = createStoreEdit(state);
  const storeDelete = createStoreDelete(state);
  const storePurgeCache = createStorePurgeCache(state);
  const storeSql = createStoreSql(state);
  const storePreview = createStorePreview(state);
  const storeStats = createStoreSqlStats(state);
  const storeLocks = createStoreSqlLocks(state);
  const storeAdvise = createStoreSqlAdvise(state);
  const storeKvStats = createStoreKvStats(state);
  const vaultList = createVaultList(state);
  const vaultSet = createVaultSet(state);
  const vaultCreate = createVaultCreate(state);
  const vaultRotate = createVaultRotate(state);
  const vaultRotateMaster = createVaultRotateMaster(state);
  const vaultAuditVerify = createVaultAuditVerify(state);
  const aiList = createAiList(state);
  const gatesList = createGatesList(state);
  const gatesSimulate = createGatesSimulate(state);
  const gatesPowers = createGatesPowers(state);
  const accessList = createAccessList(state);
  const accessEffective = createAccessEffective(state);
  const accessKeyBlast = createAccessKeyBlast(state);
  const accessCreateKeyFlow = createAccessCreateKey(state);
  const accessRevokeKeyFlow = createAccessRevokeKey(state);
  const accessRotateKeyFlow = createAccessRotateKey(state);
  const accessUpdateKeyFlow = createAccessUpdateKey(state);
  const accessSetRoleGrantsFlow = createAccessSetRoleGrants(state);
  const diffList = createDiffList(state);
  const pluginsList = createPluginsList(state);
  const clockList = createClockList(state);
  const instancesList = createInstancesList(state);
  const clockRunNow = createClockRunNow(state);
  const clockPause = createClockPause(state);
  const clockEditSchedule = createClockEditSchedule(state);
  const clockWakeEarly = createClockWakeEarly(state);
  const channelsList = createChannelsList(state);
  const channelPreview = createChannelPreview(state);
  const channelVerifyAuth = createChannelVerifyAuth(state);
  const channelReveal = createChannelReveal(state);
  const channelSendTest = createChannelSendTest(state);

  const bindings: Binding[] = [
    bindHttp(http.get("/console/setup/status", { out: SetupStatusOut }), setupStatus),
    bindHttp(
      http.post("/console/setup/claim", {
        in: ClaimIn,
        out: SessionOut,
        errors: { SetupClosed, ClaimFailed },
      }),
      setupClaim,
    ),
    bindHttp(
      http.post("/console/session/login", {
        in: LoginIn,
        out: SessionOut,
        errors: { AuthFailed, AuthRateLimited },
      }),
      sessionLogin,
    ),
    bindHttp(http.get("/console/session/me", { out: MeOut, errors: { AuthFailed } }), sessionMe),
    bindHttp(
      http.post("/console/session/logout", {
        out: z.object({ ok: z.literal(true) }),
      }),
      sessionLogout,
    ),
    bindHttp(
      http.get("/console/manifest", {
        out: ManifestOut,
        errors: { AuthFailed },
      }),
      manifestGet,
    ),
    bindHttp(http.get("/console/runs", { out: RunsListOut, errors: { AuthFailed } }), runsList),
    bindHttp(
      http.post("/console/runs/query", {
        in: RunsQueryIn,
        out: RunsQueryOut,
        errors: { AuthFailed, QueryRejected, QueryTimeout, QueryFailed },
      }),
      runsQuery,
    ),
    bindHttp(
      http.post("/console/action/ping", {
        in: ActionPingIn,
        out: ActionPingOut,
        errors: { AuthFailed },
      }),
      actionPing,
    ),
    bindHttp(
      http.post("/console/structural/propose", {
        in: StructuralIn,
        out: StructuralOut,
        errors: { AuthFailed },
      }),
      structuralPropose,
    ),
    bindHttp(
      http.get("/console/flows/identities", {
        out: IdentitiesOut,
        errors: { AuthFailed },
      }),
      flowsIdentities,
    ),
    bindHttp(
      http.post("/console/flows/invoke", {
        in: InvokeIn,
        out: InvokeOut,
        errors: { AuthFailed, NotFound, InvokeDenied, ViewAsDenied, ConfirmRequired },
      }),
      flowsInvoke,
    ),
    bindHttp(
      http.post("/console/traces/replay", {
        in: TracesReplayIn,
        out: TracesReplayOut,
        errors: { AuthFailed, NotFound, ReplayUnavailable, ReplayFailed },
      }),
      tracesReplay,
    ),
    bindHttp(
      http.get("/console/signals", {
        out: SignalsListOut,
        errors: { AuthFailed },
      }),
      signalsList,
    ),
    bindHttp(
      http.post("/console/signals/replay", {
        in: SignalsReplayIn,
        out: SignalsReplayOut,
        errors: { AuthFailed, SignalNotFound, ConfirmRequired },
      }),
      signalsReplay,
    ),
    bindHttp(
      http.post("/console/signals/dry-run-replay", {
        in: SignalsReplayIn.omit({ dryRun: true }),
        out: SignalsReplayOut,
        errors: { AuthFailed, SignalNotFound, DryRunUnsafe },
      }),
      signalsDryRunReplay,
    ),
    bindHttp(
      http.post("/console/signals/discard", {
        in: SignalsDiscardIn,
        out: SignalsDiscardOut,
        errors: { AuthFailed, SignalNotFound, ConfirmRequired },
      }),
      signalsDiscard,
    ),
    bindHttp(http.get("/console/store", { out: StoreListOut, errors: { AuthFailed } }), storeList),
    bindHttp(
      http.query("/console/store/query", {
        in: StoreQueryIn,
        out: StoreQueryOut,
        errors: { AuthFailed, TenantRequired, StoreNotFound, StoreRefused },
      }),
      storeQuery,
    ),
    bindHttp(
      http.post("/console/store/reveal", {
        in: StoreRevealIn,
        out: StoreRevealOut,
        errors: { AuthFailed, TenantRequired, StoreNotFound, StoreRefused },
      }),
      storeReveal,
    ),
    bindHttp(
      http.post("/console/store/object", {
        in: StoreFileGetIn,
        out: StoreFileGetOut,
        errors: { AuthFailed, TenantRequired, StoreNotFound },
      }),
      storeObject,
    ),
    bindHttp(
      http.post("/console/store/edit", {
        in: StoreEditIn,
        out: StoreEditOut,
        errors: { AuthFailed, TenantRequired, ConfirmRequired, StoreNotFound, StoreRefused },
      }),
      storeEdit,
    ),
    bindHttp(
      http.post("/console/store/delete", {
        in: StoreDeleteIn,
        out: StoreDeleteOut,
        errors: { AuthFailed, TenantRequired, ConfirmRequired, StoreRefused },
      }),
      storeDelete,
    ),
    bindHttp(
      http.post("/console/store/purge-cache", {
        in: StorePurgeIn,
        out: StorePurgeOut,
        errors: { AuthFailed, ConfirmRequired },
      }),
      storePurgeCache,
    ),
    bindHttp(
      http.post("/console/store/sql", {
        in: StoreSqlIn,
        out: StoreSqlOut,
        errors: { AuthFailed, TenantRequired, ConfirmRequired, StoreNotFound, StoreRefused },
      }),
      storeSql,
    ),
    bindHttp(
      http.post("/console/store/preview", {
        in: StorePreviewIn,
        out: StorePreviewOut,
        errors: { AuthFailed, TenantRequired, DryRunUnsafe, StoreRefused },
      }),
      storePreview,
    ),
    bindHttp(
      http.query("/console/store/sql/stats", {
        in: StoreSqlStatsIn,
        out: StoreSqlStatsOut,
        errors: {
          AuthFailed,
          TenantRequired,
          StoreNotFound,
          PgStatStatementsNotPreloaded,
          PgStatStatementsUnsupported,
          PgStatStatementsNotCreated,
        },
      }),
      storeStats,
    ),
    bindHttp(
      http.query("/console/store/sql/locks", {
        in: StoreSqlLocksIn,
        out: StoreSqlLocksOut,
        errors: {
          AuthFailed,
          TenantRequired,
          StoreNotFound,
          PgStatStatementsNotPreloaded,
          PgStatStatementsUnsupported,
          PgStatStatementsNotCreated,
        },
      }),
      storeLocks,
    ),
    bindHttp(
      http.query("/console/store/kv/stats", {
        in: StoreKvStatsIn,
        out: StoreKvStatsOut,
        errors: {
          AuthFailed,
          TenantRequired,
          StoreNotFound,
          KvStatsUnsupported,
        },
      }),
      storeKvStats,
    ),
    bindHttp(
      http.post("/console/store/sql/advise", {
        in: StoreSqlAdviseIn,
        out: StoreSqlAdviseOut,
        errors: {
          AuthFailed,
          TenantRequired,
          StoreNotFound,
          PgStatStatementsNotPreloaded,
          PgStatStatementsUnsupported,
          PgStatStatementsNotCreated,
        },
      }),
      storeAdvise,
    ),
    bindHttp(http.get("/console/vault", { out: VaultListOut, errors: { AuthFailed } }), vaultList),
    bindHttp(
      http.post("/console/vault/set", {
        in: VaultWriteIn,
        out: VaultWriteOut,
        errors: { AuthFailed, VaultNotFound },
      }),
      vaultSet,
    ),
    bindHttp(
      http.post("/console/vault/create", {
        in: VaultCreateIn,
        out: VaultWriteOut,
        errors: { AuthFailed, VaultExists, VaultNotFound },
      }),
      vaultCreate,
    ),
    bindHttp(
      http.post("/console/vault/rotate", {
        in: VaultWriteIn,
        out: VaultWriteOut,
        errors: { AuthFailed, VaultNotFound },
      }),
      vaultRotate,
    ),
    bindHttp(
      http.post("/console/vault/rotate-master", {
        in: VaultRotateMasterIn,
        out: VaultRotateMasterOut,
        errors: {
          AuthFailed,
          ConfirmRequired,
          VaultSealed,
          VaultRotateBusy,
          VaultUnsupported,
        },
      }),
      vaultRotateMaster,
    ),
    bindHttp(
      http.get("/console/vault/audit/verify", {
        out: VaultAuditVerifyOut,
        errors: { AuthFailed, VaultUnsupported },
      }),
      vaultAuditVerify,
    ),
    bindHttp(http.get("/console/ai", { out: AiListOut, errors: { AuthFailed } }), aiList),
    bindHttp(http.get("/console/gates", { out: GatesListOut, errors: { AuthFailed } }), gatesList),
    bindHttp(
      http.query("/console/gates/simulate", {
        in: GatesSimulateIn,
        out: GatesSimulateOut,
        errors: { AuthFailed },
      }),
      gatesSimulate,
    ),
    bindHttp(
      http.query("/console/gates/powers", {
        in: GatesPowersIn,
        out: GatesPowersOut,
        errors: { AuthFailed },
      }),
      gatesPowers,
    ),
    bindHttp(
      http.get("/console/access", {
        out: AccessListOut,
        errors: { AuthFailed },
      }),
      accessList,
    ),
    bindHttp(
      http.query("/console/access/effective", {
        in: AccessEffectiveIn,
        out: AccessEffectiveOut,
        errors: { AuthFailed, NotFound },
      }),
      accessEffective,
    ),
    bindHttp(
      http.post("/console/access/key-blast", {
        in: AccessKeyBlastIn,
        out: AccessKeyBlastOut,
        errors: { AuthFailed, AccessKeyNotFound },
      }),
      accessKeyBlast,
    ),
    bindHttp(
      http.post("/console/access/keys", {
        in: AccessCreateKeyIn,
        out: AccessCreateKeyOut,
        errors: { AuthFailed, AccessGrantDenied },
      }),
      accessCreateKeyFlow,
    ),
    bindHttp(
      http.post("/console/access/keys/revoke", {
        in: AccessRevokeKeyIn,
        out: AccessRevokeKeyOut,
        errors: { AuthFailed, AccessKeyNotFound, ConfirmRequired },
      }),
      accessRevokeKeyFlow,
    ),
    bindHttp(
      http.post("/console/access/keys/rotate", {
        in: AccessRotateKeyIn,
        out: AccessRotateKeyOut,
        errors: { AuthFailed, AccessKeyNotFound, ConfirmRequired },
      }),
      accessRotateKeyFlow,
    ),
    bindHttp(
      http.post("/console/access/keys/update", {
        in: AccessUpdateKeyIn,
        out: AccessUpdateKeyOut,
        errors: { AuthFailed, AccessKeyNotFound, AccessGrantDenied },
      }),
      accessUpdateKeyFlow,
    ),
    bindHttp(
      http.post("/console/access/roles/grants", {
        in: AccessSetRoleGrantsIn,
        out: AccessSetRoleGrantsOut,
        errors: { AuthFailed, AccessGrantDenied },
      }),
      accessSetRoleGrantsFlow,
    ),
    bindHttp(http.get("/console/diff", { out: DiffListOut, errors: { AuthFailed } }), diffList),
    bindHttp(
      http.get("/console/plugins", {
        out: PluginsListOut,
        errors: { AuthFailed },
      }),
      pluginsList,
    ),
    bindHttp(http.get("/console/clock", { out: ClockListOut, errors: { AuthFailed } }), clockList),
    bindHttp(
      http.get("/console/instances", {
        out: InstancesListOut,
        errors: { AuthFailed },
      }),
      instancesList,
    ),
    bindHttp(
      http.post("/console/clock/run-now", {
        in: ClockRunNowIn,
        out: ClockRunNowOut,
        errors: { AuthFailed, ClockNotFound, ConfirmRequired },
      }),
      clockRunNow,
    ),
    bindHttp(
      http.post("/console/clock/pause", {
        in: ClockPauseIn,
        out: ClockPauseOut,
        errors: { AuthFailed, ClockNotFound },
      }),
      clockPause,
    ),
    bindHttp(
      http.post("/console/clock/edit-schedule", {
        in: ClockEditIn,
        out: ClockEditOut,
        errors: { AuthFailed, ClockNotFound, ScheduleNotOverridable },
      }),
      clockEditSchedule,
    ),
    bindHttp(
      http.post("/console/clock/wake-early", {
        in: ClockWakeEarlyIn,
        out: ClockWakeEarlyOut,
        errors: { AuthFailed, ClockNotFound, ClockRunBusy },
      }),
      clockWakeEarly,
    ),
    bindHttp(
      http.get("/console/channels", {
        out: ChannelsListOut,
        errors: { AuthFailed },
      }),
      channelsList,
    ),
    bindHttp(
      http.query("/console/channels/preview", {
        in: ChannelPreviewIn,
        out: ChannelPreviewOut,
        errors: { AuthFailed, ChannelNotFound },
      }),
      channelPreview,
    ),
    bindHttp(
      http.post("/console/channels/verify-auth", {
        in: ChannelVerifyAuthIn,
        out: ChannelVerifyAuthOut,
        errors: { AuthFailed },
      }),
      channelVerifyAuth,
    ),
    bindHttp(
      http.post("/console/channels/reveal", {
        in: ChannelRevealIn,
        out: ChannelRevealOut,
        errors: { AuthFailed, ChannelNotFound },
      }),
      channelReveal,
    ),
    bindHttp(
      http.post("/console/channels/send-test", {
        in: ChannelSendTestIn,
        out: ChannelSendTestOut,
        errors: { AuthFailed, ChannelNotFound, ConfirmRequired },
      }),
      channelSendTest,
    ),
    ...lazyRequire<typeof import("./audit-flows.ts")>(
      import.meta.dir,
      ["audit", "flows"].join("-"),
    ).auditConsoleBindings(state),
    ...lazyRequire<typeof import("./decisions-flows.ts")>(
      import.meta.dir,
      ["decisions", "flows"].join("-"),
    ).decisionConsoleBindings(state),
    ...lazyRequire<typeof import("./ai-runs-flows.ts")>(
      import.meta.dir,
      ["ai", "runs", "flows"].join("-"),
    ).agentConsoleBindings(state),
  ];

  return {
    bindings,
    routes: {
      setup: { status: setupStatus, claim: setupClaim },
      session: { login: sessionLogin, me: sessionMe, logout: sessionLogout },
      manifest: { get: manifestGet },
      runs: { list: runsList, query: runsQuery },
      action: { ping: actionPing },
      structural: { propose: structuralPropose },
      flows: { identities: flowsIdentities, invoke: flowsInvoke },
      traces: { replay: tracesReplay },
      signals: {
        list: signalsList,
        replay: signalsReplay,
        dryRunReplay: signalsDryRunReplay,
        discard: signalsDiscard,
      },
      store: {
        list: storeList,
        query: storeQuery,
        reveal: storeReveal,
        object: storeObject,
        edit: storeEdit,
        delete: storeDelete,
        purgeCache: storePurgeCache,
        sql: storeSql,
        preview: storePreview,
        stats: storeStats,
        locks: storeLocks,
        advise: storeAdvise,
        kvStats: storeKvStats,
      },
      vault: {
        list: vaultList,
        set: vaultSet,
        create: vaultCreate,
        rotate: vaultRotate,
        rotateMaster: vaultRotateMaster,
        auditVerify: vaultAuditVerify,
      },
      ai: { list: aiList },
      gates: {
        list: gatesList,
        simulate: gatesSimulate,
        powers: gatesPowers,
      },
      access: {
        list: accessList,
        effective: accessEffective,
        keyBlast: accessKeyBlast,
        createKey: accessCreateKeyFlow,
        revokeKey: accessRevokeKeyFlow,
        rotateKey: accessRotateKeyFlow,
        updateKey: accessUpdateKeyFlow,
        setRoleGrants: accessSetRoleGrantsFlow,
      },
      diff: { list: diffList },
      plugin: { list: pluginsList },
      clock: {
        list: clockList,
        runNow: clockRunNow,
        pause: clockPause,
        editSchedule: clockEditSchedule,
        wakeEarly: clockWakeEarly,
      },
      instances: { list: instancesList },
      channel: {
        list: channelsList,
        preview: channelPreview,
        verifyAuth: channelVerifyAuth,
        reveal: channelReveal,
        sendTest: channelSendTest,
      },
    },
  };
}
