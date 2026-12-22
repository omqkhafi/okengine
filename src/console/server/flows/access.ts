/**
 * Access plane flows: API keys, effective access and role grants.
 *
 * @module
 */

import { z } from "zod";
import { scopesForRoles } from "../../../auth/index.ts";
import { fail, flow } from "../../../kernel/index.ts";
import type { ConsoleState } from "../state.ts";
import { accessUserCeiling } from "../access.ts";
import {
  AccessEffectiveIn,
  AccessKeyBlastIn,
  AccessCreateKeyIn,
  AccessRevokeKeyIn,
  AccessRotateKeyIn,
  AccessUpdateKeyIn,
  AccessSetRoleGrantsIn,
} from "./access-schemas.ts";

/**
 * Actor grant ceiling — role scopes plus session `console:*`.
 *
 * @param state - Console state
 * @param operatorId - Acting operator
 */
function actorScopesOf(state: ConsoleState, operatorId: string): string[] {
  const roleIds = state.operators.roles.get(operatorId) ?? [];
  const fromRoles = [...scopesForRoles(state.roles, roleIds, "operator")];
  // Console sessions mint `console:*` (see issueOperatorSession).
  return [...new Set([...fromRoles, "console:*"])];
}

/**
 * Derive the issuer for a Console-minted key.
 * Operator-plane: the acting operator. User-plane: required `creatorUserId`.
 *
 * @param state - Console state
 * @param operatorId - Acting operator
 * @param input - Create payload
 */
export function resolveAccessKeyIssuer(
  state: ConsoleState,
  operatorId: string,
  input: {
    readonly plane: "user" | "operator";
    readonly creatorUserId?: string;
  },
):
  | { readonly creatorId: string; readonly creatorScopes: readonly string[] }
  | { readonly error: string } {
  if (input.plane === "operator") {
    return {
      creatorId: operatorId,
      creatorScopes: actorScopesOf(state, operatorId),
    };
  }
  const userId = input.creatorUserId;
  if (!userId) {
    return { error: "creatorUserId is required for user-plane keys" };
  }
  const identity = state.identities.find((row) => row.id === userId);
  const roleIds = [...state.roleMembers.entries()]
    .filter(([, members]) => members.includes(userId))
    .map(([id]) => id);
  if (!identity && roleIds.length === 0) {
    return { error: `unknown user: ${userId}` };
  }
  return {
    creatorId: userId,
    creatorScopes: accessUserCeiling({
      userId,
      identityScopes: identity?.scopes,
      roles: state.roles,
      roleMembers: state.roleMembers,
    }),
  };
}

export function createAccessList(state: ConsoleState) {
  return flow("console.access.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return state.listAccess(actorScopesOf(state, fx.operator.id));
    },
  });
}

export function createAccessEffective(state: ConsoleState) {
  return flow("console.access.effective", {
    plane: "operator",
    do: async (input: z.infer<typeof AccessEffectiveIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const result = await state.accessEffective(input);
      if (!result) {
        return fail("NotFound", { flowId: `${input.kind}:${input.id}` });
      }
      return {
        kind: result.kind,
        id: result.id,
        plane: result.plane,
        scopes: result.scopes.map((s) => ({
          scope: s.scope,
          sources: s.sources.map((src) => ({ ...src })),
        })),
      };
    },
  });
}

export function createAccessKeyBlast(state: ConsoleState) {
  return flow("console.access.keyBlast", {
    plane: "operator",
    do: async (input: z.infer<typeof AccessKeyBlastIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (!state.apiKeys.keys.has(input.keyId)) {
        return fail("AccessKeyNotFound", { keyId: input.keyId });
      }
      return state.accessKeyBlast(input.keyId);
    },
  });
}

export function createAccessCreateKey(state: ConsoleState) {
  return flow("console.access.createKey", {
    plane: "operator",
    do: async (input: z.infer<typeof AccessCreateKeyIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      try {
        const issued = resolveAccessKeyIssuer(state, fx.operator.id, input);
        if ("error" in issued) {
          return fail("AccessGrantDenied", { reason: issued.error });
        }
        const created = await state.accessCreateKey({
          plane: input.plane,
          name: input.name,
          scopes: input.scopes,
          creatorId: issued.creatorId,
          creatorScopes: issued.creatorScopes,
          expiresAt: input.expiresAt,
          rateLimit: input.rateLimit,
          ipAllowlist: input.ipAllowlist,
        });
        fx.log.info("console.access.createKey", {
          keyId: created.row.id,
          plane: created.row.plane,
          operatorId: fx.operator.id,
        });
        return { key: { ...created.row }, secret: created.secret };
      } catch (err) {
        return fail("AccessGrantDenied", {
          reason: err instanceof Error ? err.message : "grant denied",
        });
      }
    },
  });
}

export function createAccessRevokeKey(state: ConsoleState) {
  return flow("console.access.revokeKey", {
    plane: "operator",
    do: async (input: z.infer<typeof AccessRevokeKeyIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (input.confirmation !== "REVOKE" || (input.reason?.trim().length ?? 0) < 3) {
        return fail("ConfirmRequired", {
          phrase: "REVOKE" as const,
          reason: "Type REVOKE and provide a reason — revocation is irreversible",
        });
      }
      const blastRadius = await state.accessKeyBlast(input.keyId);
      const key = await state.accessRevokeKey(input.keyId);
      if (!key) {
        return fail("AccessKeyNotFound", { keyId: input.keyId });
      }
      fx.log.info("console.access.revokeKey", {
        keyId: key.id,
        operatorId: fx.operator.id,
        reason: input.reason,
        callVolume: blastRadius.callVolume,
      });
      return { key: { ...key }, blastRadius };
    },
  });
}

export function createAccessRotateKey(state: ConsoleState) {
  return flow("console.access.rotateKey", {
    plane: "operator",
    do: async (input: z.infer<typeof AccessRotateKeyIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (input.confirmation !== "ROTATE" || (input.reason?.trim().length ?? 0) < 3) {
        return fail("ConfirmRequired", {
          phrase: "ROTATE" as const,
          reason: "Type ROTATE and provide a reason — the old secret dies immediately",
        });
      }
      const blastRadius = await state.accessKeyBlast(input.keyId);
      const rotated = await state.accessRotateKey(input.keyId);
      if (!rotated) {
        return fail("AccessKeyNotFound", { keyId: input.keyId });
      }
      fx.log.info("console.access.rotateKey", {
        keyId: rotated.row.id,
        operatorId: fx.operator.id,
        reason: input.reason,
      });
      return {
        key: { ...rotated.row },
        secret: rotated.secret,
        blastRadius,
      };
    },
  });
}

export function createAccessUpdateKey(state: ConsoleState) {
  return flow("console.access.updateKey", {
    plane: "operator",
    do: async (input: z.infer<typeof AccessUpdateKeyIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      try {
        const key = await state.accessUpdateKey({
          ...input,
          actorScopes: actorScopesOf(state, fx.operator.id),
        });
        if (!key) {
          return fail("AccessKeyNotFound", { keyId: input.keyId });
        }
        fx.log.info("console.access.updateKey", {
          keyId: key.id,
          operatorId: fx.operator.id,
        });
        return { key: { ...key } };
      } catch (err) {
        return fail("AccessGrantDenied", {
          reason: err instanceof Error ? err.message : "grant denied",
        });
      }
    },
  });
}

export function createAccessSetRoleGrants(state: ConsoleState) {
  return flow("console.access.setRoleGrants", {
    plane: "operator",
    do: async (input: z.infer<typeof AccessSetRoleGrantsIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      try {
        await state.accessSetRoleGrants({
          roleId: input.roleId,
          scopes: input.scopes,
          actorScopes: actorScopesOf(state, fx.operator.id),
        });
        fx.log.info("console.access.setRoleGrants", {
          roleId: input.roleId,
          operatorId: fx.operator.id,
          scopes: input.scopes,
        });
        return { roleId: input.roleId, scopes: [...input.scopes] };
      } catch (err) {
        return fail("AccessGrantDenied", {
          reason: err instanceof Error ? err.message : "grant denied",
        });
      }
    },
  });
}
