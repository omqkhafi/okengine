/**
 * Action ping, structural proposal and invoke-as flows with their contracts.
 *
 * @module
 */

import { z } from "zod";
import { fail, flow } from "../../../kernel/index.ts";
import type { Flow as ManifestFlow } from "../../../manifest/types.ts";
import { maskPiiValue, piiFieldNamesFromManifest } from "../runs-pii.ts";
import { isoAt } from "../iso-at.ts";
import { createFileDiff, emitStructuralDiff } from "../structural.ts";
import { directoryUsers } from "../directory.ts";
import type { ConsoleState } from "../state.ts";
import { resolveInvokeAs, viewAsAccessOf } from "../invoke-user-flow.ts";

export const ActionPingIn = z.object({
  note: z.string().optional(),
});

export const ActionPingOut = z.object({
  ok: z.literal(true),
  note: z.string().optional(),
  at: z.string(),
});

export const StructuralIn = z.object({
  title: z.string().min(1),
  relativePath: z.string().min(1),
  contents: z.string(),
  reason: z.string().min(1),
});

export const StructuralOut = z.object({
  id: z.string(),
  path: z.string(),
  applied: z.literal(false),
});

export const IdentitiesIn = z.object({
  /** Part of an email or name, or a whole id. */
  search: z.string().optional(),
  /** `next` of the page before. */
  after: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const IdentitiesOut = z.object({
  signIn: z.boolean(),
  appError: z.string().optional(),
  tenancy: z.enum(["off", "optional", "required"]),
  users: z.array(
    z.object({
      id: z.string(),
      email: z.string(),
      name: z.string(),
      status: z.enum(["active", "disabled"]),
      scopes: z.array(z.string()),
      tenants: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          role: z.string(),
          scopes: z.array(z.string()),
        }),
      ),
    }),
  ),
  next: z.string().nullable(),
});

export const InvokeIn = z.object({
  flowId: z.string().min(1),
  body: z.unknown(),
  /** The app's user when Invoke As → User. Omit for Operator / Public / policy. */
  asUserId: z.string().min(1).optional(),
  /** The tenant that user acts in. */
  asTenantId: z.string().min(1).optional(),
  /** `public` or a policy Gate. Omit for Operator bypass. */
  asGate: z.string().min(1).optional(),
  /** Path params for HTTP routes with `:param` segments. */
  pathParams: z.record(z.string(), z.string()).optional(),
  /** Typed confirmation phrase for irreversible production invokes. */
  confirmation: z.string().optional(),
  /** Recorded reason for irreversible production invokes. */
  reason: z.string().optional(),
  /** Return classified PII in the handler response (audited). */
  revealPii: z.boolean().optional(),
});

export const InvokeOut = z.object({
  ok: z.literal(true),
  flowId: z.string(),
  asUserId: z.string(),
  asGate: z.string().nullable().optional(),
  trigger: z.enum(["http", "signal", "clock", "internal", "durable"]),
  response: z.unknown(),
  /** True when classified PII keys were redacted. */
  masked: z.boolean(),
  /** HTTP-ish status from the host when available (200 / 4xx). */
  status: z.number().optional(),
  /** Host typed failure when the target flow returned `fail(...)`. */
  failure: z
    .object({
      code: z.string(),
      data: z.unknown().optional(),
      message: z.string().optional(),
    })
    .optional(),
  runId: z.string().optional(),
  /** Host telemetry cache dimension when the invoke adapter reported one. */
  cache: z.enum(["hit", "miss", "none"]).optional(),
  /** Handler duration from the host execute (high-res ms). */
  durationMs: z.number().optional(),
  peakTier: z.enum(["none", "reads", "writes", "emits", "external", "capabilities"]),
  auditedAt: z.number(),
  rls: z
    .object({
      gate: z.string().nullable(),
      userId: z.string(),
      applied: z.boolean(),
    })
    .optional(),
});

export const InvokeDenied = z.object({ reason: z.string() });

/** The operator is below the view-as ceiling: `scope` is what reading or writing as someone needs. */
export const ViewAsDenied = z.object({
  scope: z.string(),
  access: z.enum(["read", "write"]),
  reason: z.string(),
});

export function createActionPing(state: ConsoleState) {
  return flow("console.action.ping", {
    plane: "operator",
    do: (input: z.infer<typeof ActionPingIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      fx.log.info("console.action.ping", {
        operatorId: fx.operator.id,
        note: input.note,
      });
      return { ok: true as const, note: input.note, at: isoAt(state.now()) };
    },
  });
}

export function createStructuralPropose(state: ConsoleState) {
  return flow("console.structural.propose", {
    plane: "operator",
    do: async (input: z.infer<typeof StructuralIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const proposal = await emitStructuralDiff({
        cwd: state.cwd,
        title: input.title,
        relativePath: input.relativePath,
        diff: createFileDiff(input.relativePath, input.contents),
        actorId: fx.operator.id,
        reason: input.reason,
        now: state.now,
      });
      fx.log.info("console.structural.propose", {
        id: proposal.id,
        path: proposal.path,
      });
      return { id: proposal.id, path: proposal.path, applied: false as const };
    },
  });
}

export function createFlowsIdentities(state: ConsoleState) {
  return flow("console.flows.identities", {
    plane: "operator",
    do: async (input: z.infer<typeof IdentitiesIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const page = await directoryUsers(state.directory, input);
      return {
        ...page,
        ...(state.appError ? { appError: state.appError } : {}),
        users: page.users.map((user) => ({
          ...user,
          scopes: [...user.scopes],
          tenants: user.tenants.map((t) => ({ ...t, scopes: [...t.scopes] })),
        })),
      };
    },
  });
}

export function createFlowsInvoke(state: ConsoleState) {
  return flow("console.flows.invoke", {
    plane: "operator",
    do: async (input: z.infer<typeof InvokeIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const manifest = state.manifest;
      const declared = manifest?.flows?.[input.flowId];
      if (!declared) {
        return fail("NotFound", { flowId: input.flowId });
      }

      const assumed = await resolveInvokeAs(
        {
          ...(input.asUserId !== undefined ? { asUserId: input.asUserId } : {}),
          ...(input.asTenantId !== undefined ? { asTenantId: input.asTenantId } : {}),
          ...(input.asGate !== undefined ? { asGate: input.asGate } : {}),
        },
        state.directory,
        manifest ?? null,
        {
          id: fx.operator.id,
          // What this operator's own credential holds: a session, or a key with fewer scopes.
          scopes: fx.auth.scopes,
          access: viewAsAccessOf(declared.effects),
        },
      );
      if (!assumed.ok) {
        if (assumed.code === "ViewAsDenied") {
          fx.log.warn("console.flows.invoke.view-as-denied", {
            operatorId: fx.operator.id,
            flowId: input.flowId,
            asUserId: input.asUserId,
            asGate: input.asGate,
            scope: assumed.scope,
            access: assumed.access,
          });
          return fail("ViewAsDenied", {
            scope: assumed.scope!,
            access: assumed.access!,
            reason: assumed.reason,
          });
        }
        return fail("InvokeDenied", { reason: assumed.reason });
      }

      const peakTier = peakTierOf(declared);
      if (peakTier === "external" && state.production) {
        if (input.confirmation !== "INVOKE" || (input.reason?.trim().length ?? 0) < 3) {
          return fail("ConfirmRequired", {
            phrase: "INVOKE" as const,
            reason: "irreversible production invoke requires typed confirmation",
          });
        }
      }

      const invoke = state.invokeUserFlow;
      if (!invoke) {
        return fail("InvokeDenied", { reason: "host invoke not configured" });
      }

      const trigger = triggerKindOf(declared);
      const host = await invoke({
        flowId: input.flowId,
        body: input.body,
        ...(input.pathParams !== undefined ? { pathParams: input.pathParams } : {}),
        principal: assumed.principal,
        operatorId: fx.operator.id,
        ...(assumed.bypassGates ? { bypassGates: true } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(assumed.tenantId !== undefined ? { tenantId: assumed.tenantId } : {}),
        ...(assumed.viewAs !== undefined
          ? { viewAs: { operator: fx.operator.id, ...assumed.viewAs } }
          : {}),
      });

      const reveal = input.revealPii === true;
      const piiFields = piiFieldNamesFromManifest(manifest);
      if (reveal) {
        fx.log.info("console.flows.invoke.reveal", {
          operatorId: fx.operator.id,
          flowId: input.flowId,
        });
      }
      const response = reveal ? host.output : maskPiiValue(host.output, piiFields);
      const failure =
        host.failure === undefined
          ? undefined
          : {
              ...host.failure,
              ...(host.failure.data !== undefined
                ? {
                    data: reveal ? host.failure.data : maskPiiValue(host.failure.data, piiFields),
                  }
                : {}),
            };

      fx.log.info("console.flows.invoke", {
        operatorId: fx.operator.id,
        flowId: input.flowId,
        asUserId: assumed.asUserId,
        asGate: assumed.asGate,
        scopes: [...assumed.principal.scopes],
        ...(assumed.tenantId !== undefined ? { asTenant: assumed.tenantId } : {}),
        ...(assumed.viewAs !== undefined
          ? { viewAsAccess: assumed.viewAs.access, viewAsScope: assumed.viewAs.scope }
          : {}),
        peakTier,
        reason: input.reason,
        status: host.status,
        failure: host.failure?.code,
        runId: host.runId,
        revealPii: reveal,
      });

      return {
        ok: true as const,
        flowId: input.flowId,
        asUserId: assumed.asUserId,
        asGate: assumed.asGate,
        trigger,
        response,
        masked: !reveal,
        ...(host.status !== undefined ? { status: host.status } : {}),
        ...(failure !== undefined ? { failure } : {}),
        ...(host.runId !== undefined ? { runId: host.runId } : {}),
        ...(host.cache !== undefined ? { cache: host.cache } : {}),
        ...(host.durationMs !== undefined ? { durationMs: host.durationMs } : {}),
        peakTier,
        auditedAt: state.now(),
        rls: {
          gate: assumed.rls?.gate ?? null,
          userId: assumed.rls?.userId ?? "",
          applied: assumed.rls !== null,
        },
      };
    },
  });
}

function peakTierOf(
  flow: ManifestFlow,
): "none" | "reads" | "writes" | "emits" | "external" | "capabilities" {
  const e = flow.effects;
  if (!e) return "none";
  if ((e.sends?.length ?? 0) > 0 || (e.asks?.length ?? 0) > 0) return "external";
  if ((e.secrets?.length ?? 0) > 0) return "capabilities";
  if ((e.emits?.length ?? 0) > 0) return "emits";
  if ((e.writes?.length ?? 0) > 0) return "writes";
  if ((e.reads?.length ?? 0) > 0) return "reads";
  return "none";
}

function triggerKindOf(flow: ManifestFlow): "http" | "signal" | "clock" | "internal" | "durable" {
  if (flow.durable) return "durable";
  if (flow.trigger?.http) return "http";
  if (flow.trigger?.signal) return "signal";
  if (flow.trigger?.cron || flow.trigger?.every) return "clock";
  return "internal";
}
