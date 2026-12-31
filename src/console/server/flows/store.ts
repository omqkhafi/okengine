/**
 * Store browse, query, file, edit and preview flows.
 *
 * @module
 */

import { z } from "zod";
import { DryRunWriteIsolationError } from "../../../kernel/dry-run.ts";
import { fail, flow, isFlowFailure } from "../../../kernel/index.ts";
import type { ResourceRef } from "../../../manifest/types.ts";
import { isoAt } from "../iso-at.ts";
import { refusalData } from "../statement-error.ts";
import { holdsStoreWrite, StoreRefusal } from "../store-refusal.ts";
import type { ConsoleState } from "../state.ts";
import { pickUser, type PickedUser } from "../directory.ts";
import { resolveViewAs, type ConsoleViewAs } from "../view-as.ts";
import { isKnownConsoleSqlGate, StoreFileNotFoundError, tenancyDeclared } from "../store.ts";
import {
  StoreQueryIn,
  StoreRevealIn,
  StoreFileGetIn,
  StoreEditIn,
  StoreDeleteIn,
  StorePurgeIn,
  StorePreviewIn,
} from "./store-schemas.ts";

/**
 * Require tenant when `manifest.tenancy` is declared (off by default).
 *
 * @param state - Console state
 * @param tenant - Optional tenant from the request
 */
export function requireTenantIfDeclared(
  state: ConsoleState,
  tenant: string | undefined,
): ReturnType<typeof fail> | null {
  if (!tenancyDeclared(state.manifest)) return null;
  if (tenant !== undefined && tenant.length > 0) return null;
  if (!state.production) return null;
  return fail("TenantRequired", {
    reason: "tenancy is declared — tenant selector is required (compliance boundary)",
  });
}

export function createStoreList(state: ConsoleState) {
  return flow("console.store.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return { ...(await state.listStores()), canWrite: holdsStoreWrite([...fx.auth.scopes]) };
    },
  });
}

export async function consoleStoreRls(
  state: ConsoleState,
  input: {
    readonly asGate?: string;
    readonly asUserId?: string;
    readonly asTenantId?: string;
  },
): Promise<
  | { readonly ok: true; readonly rls: ConsoleViewAs | null }
  | { readonly ok: false; readonly reason: string }
> {
  if (input.asGate !== undefined && !isKnownConsoleSqlGate(state.manifest, input.asGate)) {
    return { ok: false, reason: `unknown gate: ${input.asGate}` };
  }
  let user: PickedUser | undefined;
  if (input.asUserId !== undefined) {
    const picked = await pickUser(state.directory, input.asUserId, input.asTenantId);
    if ("error" in picked) return { ok: false, reason: picked.error };
    user = picked.user;
  }
  return {
    ok: true,
    rls: resolveViewAs({
      asGate: input.asGate,
      ...(user ? { user } : {}),
      manifest: state.manifest,
    }),
  };
}

/** A refusal from the store, as the Console shows it. */
async function refused<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    return fail("StoreRefused", refusalData(error));
  }
}

export function createStoreQuery(state: ConsoleState) {
  return flow("console.store.query", {
    plane: "operator",
    do: async (input: z.infer<typeof StoreQueryIn>, fx) => {
      const operator = fx.operator.id;
      if (!operator) return fail("AuthFailed", {});
      const tenantFail = requireTenantIfDeclared(state, input.tenant);
      if (tenantFail) return tenantFail;
      if (input.revealPii === true) {
        fx.log.info("console.store.query.reveal", {
          operatorId: fx.operator.id,
          ref: input.ref,
          child: input.child,
          tenant: input.tenant,
        });
      }
      const assumed = await consoleStoreRls(state, input);
      if (!assumed.ok) return fail("StoreNotFound", { ref: assumed.reason });
      return refused(() =>
        state.queryStore({
          ref: input.ref as ResourceRef,
          child: input.child,
          tenant: input.tenant,
          operator,
          prefix: input.prefix,
          limit: input.limit,
          vector: input.vector,
          q: input.q,
          topK: input.topK,
          revealPii: input.revealPii === true,
          ...(input.asGate !== undefined ? { asGate: input.asGate } : {}),
          ...(input.asUserId !== undefined ? { asUserId: input.asUserId } : {}),
          ...(assumed.rls ? { rls: assumed.rls } : {}),
        }),
      );
    },
  });
}

export function createStoreReveal(state: ConsoleState) {
  return flow("console.store.reveal", {
    plane: "operator",
    do: async (input: z.infer<typeof StoreRevealIn>, fx) => {
      const operator = fx.operator.id;
      if (!operator) return fail("AuthFailed", {});
      const tenantFail = requireTenantIfDeclared(state, input.tenant);
      if (tenantFail) return tenantFail;
      const result = await refused(() =>
        state.queryStore({
          ref: input.ref as ResourceRef,
          child: input.child,
          tenant: input.tenant,
          operator,
          revealPii: true,
          limit: 500,
        }),
      );
      if (isFlowFailure(result)) return result;
      const row = (result.rows ?? []).find((r) => String(r.id ?? r.Id) === input.id);
      if (!row) return fail("StoreNotFound", { ref: input.ref });
      fx.log.info("console.store.reveal", {
        operatorId: fx.operator.id,
        ref: input.ref,
        child: input.child,
        id: input.id,
        column: input.column,
        tenant: input.tenant,
      });
      return {
        ok: true as const,
        value: row[input.column],
        at: isoAt(state.now()),
      };
    },
  });
}

export function createStoreObject(state: ConsoleState) {
  return flow("console.store.object", {
    plane: "operator",
    do: async (input: z.infer<typeof StoreFileGetIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const tenantFail = requireTenantIfDeclared(state, input.tenant);
      if (tenantFail) return tenantFail;
      try {
        const result = await state.getStoreFile({
          ref: input.ref as ResourceRef,
          key: input.key,
          tenant: input.tenant,
        });
        fx.log.info("console.store.object", {
          operatorId: fx.operator.id,
          ref: input.ref,
          key: input.key,
          sizeBytes: result.sizeBytes,
          tenant: input.tenant,
        });
        return result;
      } catch (err) {
        if (err instanceof StoreFileNotFoundError) {
          return fail("StoreNotFound", { ref: `${input.ref}:${input.key}` });
        }
        return fail("StoreNotFound", {
          ref: `${input.ref}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
  });
}

export function createStoreEdit(state: ConsoleState) {
  return flow("console.store.edit", {
    plane: "operator",
    do: async (input: z.infer<typeof StoreEditIn>, fx) => {
      const operator = fx.operator.id;
      if (!operator) return fail("AuthFailed", {});
      const tenantFail = requireTenantIfDeclared(state, input.tenant);
      if (tenantFail) return tenantFail;

      const assumed = await consoleStoreRls(state, input);
      if (!assumed.ok) return fail("StoreNotFound", { ref: assumed.reason });
      const rlsFields = {
        ...(input.asGate !== undefined ? { asGate: input.asGate } : {}),
        ...(input.asUserId !== undefined ? { asUserId: input.asUserId } : {}),
        ...(assumed.rls ? { rls: assumed.rls } : {}),
      };

      if (!input.commit) {
        // Return will-not-fire payload without applying — informational confirm.
        const preview = await refused(() =>
          state.editStore(
            {
              ref: input.ref as ResourceRef,
              child: input.child,
              tenant: input.tenant,
              operator,
              operatorScopes: [...fx.auth.scopes],
              id: input.id,
              key: input.key,
              patch: input.patch,
              ...rlsFields,
            },
            { dryRun: true },
          ),
        );
        if (isFlowFailure(preview)) return preview;
        return {
          ok: true as const,
          dryRun: true,
          applied: false,
          willNotFire: preview.willNotFire,
          wouldHaveFired: [...preview.wouldHaveFired],
          at: isoAt(state.now()),
          ...(preview.rls ? { rls: preview.rls } : {}),
        };
      }

      if (state.production) {
        if (input.confirmation !== "EDIT" || (input.reason?.trim().length ?? 0) < 3) {
          return fail("ConfirmRequired", {
            phrase: "EDIT" as const,
            reason: "direct edit is not a flow execution — typed confirmation required",
          });
        }
      }

      const result = await refused(() =>
        state.editStore(
          {
            ref: input.ref as ResourceRef,
            child: input.child,
            tenant: input.tenant,
            operator,
            operatorScopes: [...fx.auth.scopes],
            id: input.id,
            key: input.key,
            patch: input.patch,
            ...rlsFields,
          },
          { dryRun: false },
        ),
      );
      if (isFlowFailure(result)) return result;
      fx.log.info("console.store.edit", {
        operatorId: fx.operator.id,
        ref: input.ref,
        child: input.child,
        willNotFire: result.willNotFire,
        reason: input.reason,
      });
      return {
        ok: true as const,
        dryRun: false,
        applied: result.applied,
        willNotFire: result.willNotFire,
        wouldHaveFired: [...result.wouldHaveFired],
        at: isoAt(state.now()),
        ...(result.rls ? { rls: result.rls } : {}),
      };
    },
  });
}

export function createStoreDelete(state: ConsoleState) {
  return flow("console.store.delete", {
    plane: "operator",
    do: async (input: z.infer<typeof StoreDeleteIn>, fx) => {
      const operator = fx.operator.id;
      if (!operator) return fail("AuthFailed", {});
      const tenantFail = requireTenantIfDeclared(state, input.tenant);
      if (tenantFail) return tenantFail;
      if (state.production) {
        if (input.confirmation !== "DELETE" || (input.reason?.trim().length ?? 0) < 3) {
          return fail("ConfirmRequired", {
            phrase: "DELETE" as const,
            reason: "destructive store delete requires typed confirmation",
          });
        }
      }
      const result = await refused(() =>
        state.deleteStore({
          ref: input.ref as ResourceRef,
          child: input.child,
          tenant: input.tenant,
          operator,
          operatorScopes: [...fx.auth.scopes],
          ids: input.ids,
          keys: input.keys,
        }),
      );
      if (isFlowFailure(result)) return result;
      fx.log.info("console.store.delete", {
        operatorId: fx.operator.id,
        ref: input.ref,
        deleted: result.deleted,
        reason: input.reason,
      });
      return {
        ok: true as const,
        deleted: result.deleted,
        at: isoAt(state.now()),
      };
    },
  });
}

export function createStorePurgeCache(state: ConsoleState) {
  return flow("console.store.purgeCache", {
    plane: "operator",
    do: async (input: z.infer<typeof StorePurgeIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (state.production) {
        if (input.confirmation !== "PURGE" || (input.reason?.trim().length ?? 0) < 3) {
          return fail("ConfirmRequired", {
            phrase: "PURGE" as const,
            reason: "cache purge requires typed confirmation",
          });
        }
      }
      const result = await state.purgeStoreCache(input.resource as ResourceRef);
      fx.log.info("console.store.purgeCache", {
        operatorId: fx.operator.id,
        resource: input.resource,
        keys: result.keys,
        reason: input.reason,
      });
      return {
        ok: true as const,
        keys: [...result.keys],
        at: isoAt(state.now()),
      };
    },
  });
}

export function createStorePreview(state: ConsoleState) {
  return flow("console.store.preview", {
    plane: "operator",
    do: async (input: z.infer<typeof StorePreviewIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const tenantFail = requireTenantIfDeclared(state, input.tenant);
      if (tenantFail) return tenantFail;
      try {
        const preview = await state.editStore(
          {
            ref: input.ref as ResourceRef,
            child: input.child,
            tenant: input.tenant,
            operator: fx.operator.id,
            operatorScopes: [...fx.auth.scopes],
            id: input.id,
            key: input.key,
            patch: input.patch,
          },
          { dryRun: true },
        );
        fx.log.info("console.store.preview", {
          operatorId: fx.operator.id,
          ref: input.ref,
          willNotFire: preview.willNotFire,
        });
        return {
          ok: true as const,
          dryRun: true as const,
          willNotFire: preview.willNotFire,
          wouldHaveFired: [...preview.wouldHaveFired],
          at: isoAt(state.now()),
        };
      } catch (err) {
        if (err instanceof StoreRefusal) return fail("StoreRefused", refusalData(err));
        if (err instanceof DryRunWriteIsolationError) {
          return fail("DryRunUnsafe", {
            ref: input.ref,
            reason: err.message,
          });
        }
        return fail("DryRunUnsafe", {
          ref: input.ref,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    },
  });
}
