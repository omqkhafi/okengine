/**
 * Vault flows: list, write, rotate and audit.
 *
 * @module
 */

import { z } from "zod";
import { fail, flow } from "../../../kernel/index.ts";
import { isoAt } from "../iso-at.ts";
import type { ConsoleState } from "../state.ts";
import { VaultCreateIn, VaultWriteIn, VaultRotateMasterIn } from "./vault-schemas.ts";

export function createVaultList(state: ConsoleState) {
  return flow("console.vault.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return state.listVault();
    },
  });
}

export function createVaultCreate(state: ConsoleState) {
  return flow("console.vault.create", {
    plane: "operator",
    do: async (input: z.infer<typeof VaultCreateIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      try {
        const result = await state.createVault({
          name: input.name,
          value: input.value,
          kind: input.kind,
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.rotate !== undefined ? { rotate: input.rotate } : {}),
        });
        fx.log.info("console.vault.create", {
          operatorId: fx.operator.id,
          name: result.name,
          kind: input.kind,
          fingerprint: result.fingerprint,
        });
        return {
          ok: true as const,
          name: result.name,
          fingerprint: result.fingerprint,
          at: isoAt(state.now()),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("already declared")) {
          return fail("VaultExists", { name: input.name });
        }
        return fail("VaultNotFound", { name: `${input.name}: ${message}` });
      }
    },
  });
}

export function createVaultSet(state: ConsoleState) {
  return flow("console.vault.set", {
    plane: "operator",
    do: async (input: z.infer<typeof VaultWriteIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (!(await vaultNameKnown(state, input.name))) {
        return fail("VaultNotFound", { name: input.name });
      }
      try {
        const result = await state.setVault({
          name: input.name,
          value: input.value,
        });
        // Never log the value — name + fingerprint only.
        fx.log.info("console.vault.set", {
          operatorId: fx.operator.id,
          name: result.name,
          fingerprint: result.fingerprint,
          reason: input.reason,
        });
        return {
          ok: true as const,
          name: result.name,
          fingerprint: result.fingerprint,
          at: isoAt(state.now()),
        };
      } catch (err) {
        return fail("VaultNotFound", {
          name: input.name,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    },
  });
}

export function createVaultRotate(state: ConsoleState) {
  return flow("console.vault.rotate", {
    plane: "operator",
    do: async (input: z.infer<typeof VaultWriteIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (!(await vaultNameKnown(state, input.name))) {
        return fail("VaultNotFound", { name: input.name });
      }
      try {
        const result = await state.rotateVault({
          name: input.name,
          value: input.value,
        });
        fx.log.info("console.vault.rotate", {
          operatorId: fx.operator.id,
          name: result.name,
          fingerprint: result.fingerprint,
          reason: input.reason,
        });
        return {
          ok: true as const,
          name: result.name,
          fingerprint: result.fingerprint,
          at: isoAt(state.now()),
        };
      } catch (err) {
        return fail("VaultNotFound", {
          name: input.name,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    },
  });
}

/**
 * Whether a vault contract name is known to Manifest or the live runtime.
 *
 * @param state - Console state
 * @param name - Contract name
 */
export function createVaultRotateMaster(state: ConsoleState) {
  return flow("console.vault.rotateMaster", {
    plane: "operator",
    do: async (input: z.infer<typeof VaultRotateMasterIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (input.confirmation !== "ROTATE_MASTER" || !input.reason || input.reason.length < 3) {
        return fail("ConfirmRequired", {
          phrase: "ROTATE_MASTER" as const,
          reason:
            "Type ROTATE_MASTER and provide a reason — both master keys stay live until remaining is 0",
        });
      }
      try {
        const result = await state.rotateMaster();
        fx.log.info("console.vault.rotateMaster", {
          operatorId: fx.operator.id,
          kekVersion: result.kekVersion,
          remaining: result.remaining,
          reason: input.reason,
        });
        return {
          ok: true as const,
          kekVersion: result.kekVersion,
          remaining: result.remaining,
          masterKey: result.masterKey,
          at: isoAt(state.now()),
        };
      } catch (err) {
        return mapVaultOperatorError(err);
      }
    },
  });
}

export function createVaultAuditVerify(state: ConsoleState) {
  return flow("console.vault.auditVerify", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      try {
        const result = await state.verifyVaultAudit();
        fx.log.info("console.vault.audit.verify", {
          operatorId: fx.operator.id,
          ok: result.ok,
          brokenAt: result.brokenAt,
        });
        return result;
      } catch (err) {
        return mapVaultOperatorError(err);
      }
    },
  });
}

/**
 * Map Console vault errors onto typed flow failures.
 *
 * @param err - Caught error
 */
function mapVaultOperatorError(err: unknown) {
  const code =
    err && typeof err === "object" && "code" in err ? (err as { code: string }).code : undefined;
  const reason = err instanceof Error ? err.message : String(err);
  if (code === "VaultSealed") return fail("VaultSealed", { reason });
  if (code === "VaultRotateBusy") return fail("VaultRotateBusy", { reason });
  if (code === "VaultUnsupported") return fail("VaultUnsupported", { reason });
  return fail("VaultUnsupported", { reason });
}

async function vaultNameKnown(state: ConsoleState, name: string): Promise<boolean> {
  if (state.manifest?.vault?.[name]) return true;
  if (state.vaultRuntime?.contracts.has(name)) return true;
  const listed = await state.listVault();
  return listed.secrets.some((s) => s.name === name);
}
