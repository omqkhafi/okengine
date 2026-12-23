/**
 * Host-app adapter for Console invoke-as (`POST /console/flows/invoke`).
 *
 * Mirrors {@link ConsoleState.replayTrace}: Console never executes user flows
 * in-process itself — a bound host `OkeApp` runs them under a trusted
 * invoke-as principal (`extras.trustedInvoke`).
 */

import { userPrincipal, type UserPrincipal } from "../../auth/planes.ts";
import { canGrant, tryParseScope } from "../../auth/scopes.ts";
import { assembleInput } from "../../compiler/http-parse.ts";
import { requestForHttpInvoke } from "../../kernel/http-frame.ts";
import type { ExecuteResult, OkeApp } from "../../kernel/app.ts";
import { httpStatusForFailure } from "../../kernel/builtin-errors.ts";
import { fail, OkeError } from "../../kernel/errors.ts";
import type { AnyFlowDef } from "../../kernel/flow.ts";
import { isJsonResult } from "../../kernel/fx.ts";
import { isFlowFailure } from "../../kernel/hooks.ts";
import { storeErrorToFailure } from "../../elements/store/store-errors.ts";
import type { Trigger } from "../../kernel/triggers.ts";
import type { RlsIdentity } from "../../drivers/pg-rls.ts";
import { resolveRlsIdentity } from "../../elements/store.ts";
import { newId } from "../../kernel/new-id.ts";
import type { Manifest } from "../../manifest/types.ts";
import type { ConsoleIdentity } from "./state.ts";

/** Input to {@link ConsoleInvokeUserFlow}. */
export interface InvokeUserFlowInput {
  readonly flowId: string;
  readonly body: unknown;
  readonly pathParams?: Readonly<Record<string, string>>;
  readonly principal: UserPrincipal;
  readonly operatorId: string;
  readonly reason?: string;
  /** Operator card — skip the flow's gate chain (trusted invoke only). */
  readonly bypassGates?: boolean;
  /**
   * Open host store handles with cleartext PII (audited by Call API).
   * Envelope remask is skipped separately when this is true.
   */
  readonly revealPii?: boolean;
  /** Same bag as SQL console / browse — stamped onto host `fx.store`. */
  readonly rls?: RlsIdentity;
  /**
   * The assumed identity's own tenant (`null`: none). Set for every invoke-as, never the
   * operator's: the host runs the flow in this tenant or in none. Absent for an Operator invoke.
   */
  readonly tenantId?: string | null;
  /** Operator and target, for the host run record. Absent for an Operator invoke. */
  readonly viewAs?: ViewAsRecord;
}

/** What "view as" costs: reading as someone needs `console:view-as`, writing `console:view-as:write`. */
export type ViewAsAccess = "read" | "write";

/** The operator scope each kind of view-as needs. `write` does not cover `read`. */
export const VIEW_AS_SCOPE: Readonly<Record<ViewAsAccess, string>> = {
  read: "console:view-as",
  write: "console:view-as:write",
};

/** Who looked as whom, with which ceiling: stamped on the run the host records. */
export interface ViewAsRecord {
  readonly operator: string;
  /** The identity assumed, or `null` for a Gate or the public. */
  readonly user: string | null;
  readonly gate: string | null;
  readonly access: ViewAsAccess;
  /** The operator scope that allowed it. */
  readonly scope: string;
}

/**
 * Which ceiling a flow's invoke-as is held to: `write` when the flow declares anything beyond
 * reads (writes, emits, sends, asks, secrets), `read` otherwise. A flow that declares no effect
 * can touch nothing, so it is a read.
 *
 * @param effects - The flow's Manifest effects
 */
export function viewAsAccessOf(
  effects:
    | {
        readonly writes?: readonly unknown[];
        readonly emits?: readonly unknown[];
        readonly sends?: readonly unknown[];
        readonly asks?: readonly unknown[];
        readonly secrets?: readonly unknown[];
      }
    | undefined,
): ViewAsAccess {
  if (effects === undefined) return "read";
  const beyondReads = [effects.writes, effects.emits, effects.sends, effects.asks, effects.secrets];
  return beyondReads.some((list) => (list?.length ?? 0) > 0) ? "write" : "read";
}

/** Resolved Call API invoke-as principal. */
export type ResolvedInvokeAs =
  | {
      readonly ok: true;
      readonly principal: UserPrincipal;
      readonly asUserId: string;
      readonly asGate: string | null;
      readonly bypassGates: boolean;
      readonly rls: RlsIdentity | null;
      /** The identity's own tenant; `null` for none, and for a Gate or the public. Absent for the Operator. */
      readonly tenantId?: string | null;
      /** Absent for the Operator (not an invoke-as). */
      readonly viewAs?: Omit<ViewAsRecord, "operator">;
    }
  | {
      readonly ok: false;
      /** `ViewAsDenied` when the operator's ceiling is the reason, else `InvokeDenied`. */
      readonly code: "InvokeDenied" | "ViewAsDenied";
      readonly reason: string;
      /** The scope the operator lacks (`ViewAsDenied`). */
      readonly scope?: string;
      readonly access?: ViewAsAccess;
    };

/** The acting operator, for the ceiling. */
export interface InvokeAsOperator {
  readonly id: string;
  /** What the operator's credential holds (`fx.auth.scopes` of the Console flow). */
  readonly scopes: Iterable<string>;
  /** What the flow does, from its Manifest effects ({@link viewAsAccessOf}). */
  readonly access: ViewAsAccess;
}

/**
 * Map Operator / Public / As onto a host principal.
 *
 * Acting as anyone else (a user, a Gate, the public) is view-as, and view-as has a ceiling: the
 * operator must hold `console:view-as` to read as them and `console:view-as:write` to write as
 * them. The ceiling is checked first, before the identity is looked up, so an operator below it
 * learns nothing about who exists. The assumed principal then carries that identity's own scopes
 * and tenant and nothing else: never the operator's scopes, never the operator's tenant.
 *
 * @param input - Optional identity + Gate name
 * @param identities - Seeded Console identities
 * @param manifest - Current Manifest (policy scopes)
 * @param operator - Who is acting, what they hold, and what the flow does
 */
export function resolveInvokeAs(
  input: { readonly asUserId?: string; readonly asGate?: string },
  identities: readonly ConsoleIdentity[],
  manifest: Manifest | null,
  operator: InvokeAsOperator,
): ResolvedInvokeAs {
  const asUserId = input.asUserId?.trim() || undefined;
  const asGate = input.asGate?.trim() || undefined;

  if (asUserId || asGate) {
    const scope = VIEW_AS_SCOPE[operator.access];
    if (!canGrant([...operator.scopes], [scope])) {
      return {
        ok: false,
        code: "ViewAsDenied",
        reason: `${operator.access === "write" ? "writing" : "reading"} as another identity needs ${scope}`,
        scope,
        access: operator.access,
      };
    }
  }
  const viewAs = (): Omit<ViewAsRecord, "operator"> => ({
    user: asUserId ?? null,
    gate: asGate ?? null,
    access: operator.access,
    scope: VIEW_AS_SCOPE[operator.access],
  });

  if (asUserId) {
    const identity = identities.find((row) => row.id === asUserId);
    if (!identity || identity.status !== "active") {
      return { ok: false, code: "InvokeDenied", reason: "identity not found or disabled" };
    }
    const operatorScope = identity.scopes.find((held) => {
      const parsed = tryParseScope(held);
      return parsed.ok && parsed.scope.plane === "operator";
    });
    if (operatorScope !== undefined) {
      // A user-plane identity never carries operator power into a user flow.
      return {
        ok: false,
        code: "InvokeDenied",
        reason: `identity holds an operator scope (${operatorScope})`,
      };
    }
    return {
      ok: true,
      principal: userPrincipal({
        userId: identity.id,
        scopes: identity.scopes,
        verified: true,
      }),
      asUserId: identity.id,
      asGate: asGate ?? null,
      bypassGates: false,
      rls: resolveRlsIdentity({
        asUserId: identity.id,
        asGate: asGate ?? null,
        identities,
        manifest,
      }),
      tenantId: identity.tenantId ?? null,
      viewAs: viewAs(),
    };
  }

  if (!asGate) {
    return {
      ok: true,
      principal: userPrincipal({
        userId: "console:operator",
        scopes: [],
        verified: true,
      }),
      asUserId: "console:operator",
      asGate: null,
      bypassGates: true,
      rls: null,
    };
  }

  if (asGate === "public") {
    return {
      ok: true,
      principal: userPrincipal({
        userId: "",
        scopes: [],
        verified: false,
      }),
      asUserId: "public",
      asGate: "public",
      bypassGates: false,
      rls: resolveRlsIdentity({ asGate: "public", manifest }),
      tenantId: null,
      viewAs: viewAs(),
    };
  }

  const gate = manifest?.gates?.[asGate];
  if (!gate || gate.kind === "rate" || asGate.startsWith("rate:")) {
    return { ok: false, code: "InvokeDenied", reason: `unknown gate: ${asGate}` };
  }
  const scopes = gate.scopes && gate.scopes.length > 0 ? gate.scopes : [asGate];
  return {
    ok: true,
    principal: userPrincipal({
      userId: "",
      scopes,
      verified: true,
    }),
    asUserId: "",
    asGate,
    bypassGates: false,
    rls: resolveRlsIdentity({ asGate, manifest }),
    tenantId: null,
    viewAs: viewAs(),
  };
}

/** Host typed failure surfaced to the Console Call API. */
export interface InvokeUserFlowFailure {
  readonly code: string;
  readonly data?: unknown;
  readonly message?: string;
}

/** Result of a real host invoke-as execution. */
export interface InvokeUserFlowResult {
  readonly output: unknown;
  readonly failure?: InvokeUserFlowFailure;
  readonly status?: number;
  readonly runId?: string;
  /** Host telemetry cache dimension — omit when the host did not report one. */
  readonly cache?: "hit" | "miss" | "none";
  /** Handler duration from the host execute (high-res ms). */
  readonly durationMs?: number;
}

/**
 * Optional ConsoleState hook — when unset, `console.flows.invoke` fails closed.
 */
export type ConsoleInvokeUserFlow = (input: InvokeUserFlowInput) => Promise<InvokeUserFlowResult>;

/** Minimal host surface needed to bind invoke-as. */
export type InvokeHostApp = Pick<OkeApp, "bindings" | "execute">;

/**
 * Map a host typed failure code to an HTTP-ish status for Call API chrome.
 *
 * @param code - Failure code from the host pipeline
 * @param data - Failure payload (`DatabaseError.reason` affects status)
 */
export function statusForInvokeFailure(code: string, data?: unknown): number {
  return httpStatusForFailure(code, data);
}

/**
 * Project an {@link ExecuteResult} into the Console invoke envelope.
 *
 * @param result - Host execute result
 * @param runId - Run id passed to execute (when known)
 */
export async function invokeResultFromExecute(
  result: ExecuteResult,
  runId?: string,
): Promise<InvokeUserFlowResult> {
  if (result.failure) {
    return withInvokeCache(invokeFailureFromError(result.failure.error, runId), result);
  }

  const thrown = result.ctx.error;
  if (thrown !== undefined) {
    if (isFlowFailure(thrown)) {
      return withInvokeCache(invokeFailureFromError(thrown.error, runId), result);
    }
    return withInvokeCache(invokeFailureFromThrown(thrown, runId), result);
  }

  let output = unwrapExecuteOutput(result.output);
  if (output === undefined && result.response) {
    const fromHttp = await outputFromHttpResponse(result.response);
    if (fromHttp.kind === "failure") {
      return withInvokeCache(
        {
          output: null,
          failure: fromHttp.failure,
          status: fromHttp.status,
          ...(runId !== undefined ? { runId } : {}),
        },
        result,
      );
    }
    output = fromHttp.output;
  }
  return withInvokeCache(
    {
      output: output ?? null,
      status: 200,
      ...(runId !== undefined ? { runId } : {}),
    },
    result,
  );
}

function withInvokeCache(base: InvokeUserFlowResult, result: ExecuteResult): InvokeUserFlowResult {
  return {
    ...base,
    ...(result.cache === undefined ? {} : { cache: result.cache }),
    ...(Number.isFinite(result.durationMs) ? { durationMs: result.durationMs } : {}),
  };
}

function invokeFailureFromError(
  err: { readonly code: string; readonly data?: unknown; readonly message?: string },
  runId?: string,
): InvokeUserFlowResult {
  return {
    output: null,
    failure: {
      code: err.code,
      data: err.data,
      ...(err.message !== undefined ? { message: err.message } : {}),
    },
    status: statusForInvokeFailure(err.code, err.data),
    ...(runId !== undefined ? { runId } : {}),
  };
}

function invokeFailureFromThrown(thrown: unknown, runId?: string): InvokeUserFlowResult {
  if (thrown instanceof OkeError) {
    return {
      output: null,
      failure: {
        code: `OKE${thrown.code}`,
        message: thrown.causeText,
        data: { fix: thrown.fix, ...thrown.params },
      },
      status: 500,
      ...(runId !== undefined ? { runId } : {}),
    };
  }
  const storeMapped = storeErrorToFailure(thrown, { retryable: "unavailable" });
  if (storeMapped) return invokeFailureFromError(storeMapped.error, runId);
  const internal = fail("InternalError", {});
  return {
    output: null,
    failure: {
      code: "InternalError",
      data: internal.error.data,
      ...(internal.error.message !== undefined ? { message: internal.error.message } : {}),
    },
    status: 500,
    ...(runId !== undefined ? { runId } : {}),
  };
}

function unwrapExecuteOutput(output: unknown): unknown {
  if (isJsonResult(output)) return output.value;
  return output;
}

type HttpInvokeBody =
  | { readonly kind: "ok"; readonly output: unknown }
  | { readonly kind: "failure"; readonly failure: InvokeUserFlowFailure; readonly status: number };

async function outputFromHttpResponse(response: Response): Promise<HttpInvokeBody> {
  try {
    const body: unknown = await response.clone().json();
    if (body && typeof body === "object") {
      const rec = body as {
        data?: unknown;
        error?: { code?: unknown; data?: unknown; message?: unknown } | null;
      };
      if (
        rec.error != null &&
        typeof rec.error === "object" &&
        typeof rec.error.code === "string"
      ) {
        const code = rec.error.code;
        return {
          kind: "failure",
          failure: {
            code,
            ...(rec.error.data !== undefined ? { data: rec.error.data } : {}),
            ...(typeof rec.error.message === "string" ? { message: rec.error.message } : {}),
          },
          status: response.status >= 400 ? response.status : statusForInvokeFailure(code),
        };
      }
      if ("data" in rec) {
        return { kind: "ok", output: rec.data };
      }
    }
    return { kind: "ok", output: body };
  } catch {
    if (response.status >= 400) {
      return {
        kind: "failure",
        failure: { code: "InternalError", message: `HTTP ${response.status}` },
        status: response.status,
      };
    }
    return { kind: "ok", output: undefined };
  }
}

/**
 * Bind a booted host {@link OkeApp} as {@link ConsoleInvokeUserFlow}.
 *
 * Uses `trustedInvoke: true` so the assumed identity is applied outside
 * `env: "test"` without opening public HTTP principal injection.
 *
 * @param app - Booted host application
 */
export function bindHostInvokeUserFlow(app: InvokeHostApp): ConsoleInvokeUserFlow {
  return async (input) => {
    const binding = app.bindings.find((b) => b.flow.name === input.flowId);
    const flowDef: AnyFlowDef | undefined = binding?.flow;
    if (!flowDef) {
      return {
        output: null,
        failure: { code: "NotFound", data: { flowId: input.flowId } },
        status: 404,
      };
    }

    const trigger: Trigger =
      binding?.trigger ?? flowDef.triggers[0] ?? ({ kind: "internal" } as Trigger);

    const assembled = assembleInput({
      ...(input.pathParams !== undefined ? { params: { ...input.pathParams } } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
    });

    const runId = newId();
    const request =
      trigger.kind === "http"
        ? requestForHttpInvoke(trigger, {
            ...(input.pathParams !== undefined ? { pathParams: input.pathParams } : {}),
            input: assembled,
          })
        : undefined;
    const result = await app.execute(flowDef, assembled, trigger, {
      trustedInvoke: true,
      runId,
      ...(request !== undefined ? { request } : {}),
      ...(input.bypassGates === true ? { bypassGates: true } : {}),
      ...(input.revealPii === true ? { revealPii: true } : {}),
      ...(input.rls ? { rls: input.rls } : {}),
      ...(input.viewAs !== undefined ? { viewAs: input.viewAs } : {}),
      principal: {
        plane: "user",
        userId: input.principal.userId.length > 0 ? input.principal.userId : null,
        scopes: input.principal.scopes,
        verified: input.principal.verified,
        // The assumed identity's own tenant, or none: never one inherited from the operator.
        ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      },
      ...(input.pathParams !== undefined ? { params: { ...input.pathParams } } : {}),
    });

    return await invokeResultFromExecute(result, runId);
  };
}
