/**
 * Access plane flows: API keys, effective access and tenant role members.
 *
 * @module
 */

import { z } from "zod";
import { fail, flow } from "../../../kernel/index.ts";
import type { ConsoleState } from "../state.ts";
import {
  AccessEffectiveIn,
  AccessKeyBlastIn,
  AccessCreateKeyIn,
  AccessRevokeKeyIn,
  AccessRoleMembersIn,
  AccessRotateKeyIn,
  AccessUpdateKeyIn,
} from "./access-schemas.ts";

/** A refused grant, as the Console shows it. */
function denied(err: unknown) {
  return fail("AccessGrantDenied", {
    reason: err instanceof Error ? err.message : "grant denied",
  });
}

export function createAccessList(state: ConsoleState) {
  return flow("console.access.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return state.listAccess();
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
        const created = await state.accessCreateKey({ ...input, operatorId: fx.operator.id });
        fx.log.info("console.access.createKey", {
          keyId: created.row.id,
          plane: created.row.plane,
          operatorId: fx.operator.id,
        });
        return { key: { ...created.row }, secret: created.secret };
      } catch (err) {
        return denied(err);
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
      let rotated: Awaited<ReturnType<ConsoleState["accessRotateKey"]>>;
      try {
        rotated = await state.accessRotateKey(input.keyId);
      } catch (err) {
        return denied(err);
      }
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
        const key = await state.accessUpdateKey(input);
        if (!key) {
          return fail("AccessKeyNotFound", { keyId: input.keyId });
        }
        fx.log.info("console.access.updateKey", {
          keyId: key.id,
          operatorId: fx.operator.id,
        });
        return { key: { ...key } };
      } catch (err) {
        return denied(err);
      }
    },
  });
}

export function createAccessRoleMembers(state: ConsoleState) {
  return flow("console.access.roleMembers", {
    plane: "operator",
    do: async (input: z.infer<typeof AccessRoleMembersIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return state.accessRoleMembers(input);
    },
  });
}
