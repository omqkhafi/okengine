/**
 * SQL console, SQL statistics and KV statistics flows.
 *
 * @module
 */

import { z } from "zod";
import { fail, flow } from "../../../kernel/index.ts";
import type { ResourceRef } from "../../../manifest/types.ts";
import type { ConsoleState } from "../state.ts";
import {
  PG_STAT_STATEMENTS_NOT_CREATED,
  PG_STAT_STATEMENTS_NOT_PRELOADED,
  StoreSqlStatsError,
  engineErrorText,
} from "../store-stats.ts";
import { StoreKvStatsError } from "../store-kv-stats.ts";
import {
  StoreSqlIn,
  StoreSqlStatsIn,
  StoreSqlLocksIn,
  StoreSqlAdviseIn,
  StoreKvStatsIn,
} from "./store-sql-schemas.ts";
import { classifySql } from "../../sql-statement.ts";
import { refusalData } from "../statement-error.ts";
import { requireStoreWrite } from "../store-refusal.ts";
import { requireTenantIfDeclared, consoleStoreRls } from "./store.ts";

export function createStoreSql(state: ConsoleState) {
  return flow("console.store.sql", {
    plane: "operator",
    do: async (input: z.infer<typeof StoreSqlIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const tenantFail = requireTenantIfDeclared(state, input.tenant);
      if (tenantFail) return tenantFail;
      try {
        if (input.revealPii === true) {
          fx.log.info("console.store.sql.reveal", {
            operatorId: fx.operator.id,
            ref: input.ref,
            tenant: input.tenant,
          });
        }
        const assumed = await consoleStoreRls(state, input);
        if (!assumed.ok) return fail("StoreNotFound", { ref: assumed.reason });
        if (input.asGate !== undefined) {
          fx.log.info("console.store.sql.asGate", {
            operatorId: fx.operator.id,
            ref: input.ref,
            gate: input.asGate,
            tenant: input.tenant,
          });
        }
        const statement = classifySql(input.sql);
        const write = statement.kind === "write";
        const preview = input.preview === true;
        // What `console.store.edit` needs: a typed phrase and a reason, in production.
        const confirmed = write && !preview && state.production;
        if (
          confirmed &&
          statement.statements === 1 &&
          (input.confirmation !== "EDIT" || (input.reason?.trim().length ?? 0) < 3)
        ) {
          requireStoreWrite([...fx.auth.scopes]);
          return fail("ConfirmRequired", {
            phrase: "EDIT" as const,
            reason: "a typed write is not a flow execution — typed confirmation required",
          });
        }
        const reason = confirmed ? input.reason!.trim() : "console: sql";
        const result = await state.runStoreSql(input.ref as ResourceRef, input.sql, {
          operatorScopes: [...fx.auth.scopes],
          ...(write ? { preview, reason } : {}),
          revealPii: input.revealPii === true,
          tenant: input.tenant,
          operator: fx.operator.id,
          ...(input.asGate !== undefined ? { asGate: input.asGate } : {}),
          ...(input.asUserId !== undefined ? { asUserId: input.asUserId } : {}),
          ...(assumed.rls ? { rls: assumed.rls } : {}),
        });
        if (result.affected !== undefined) {
          // Never the statement or its rows: both hold values.
          fx.log.info("console.store.sql.write", {
            operatorId: fx.operator.id,
            ref: input.ref,
            tenant: input.tenant,
            command: statement.command,
            table: statement.target?.name,
            preview,
            affected: result.affected,
            reason,
          });
          return result;
        }
        fx.log.info("console.store.sql", {
          operatorId: fx.operator.id,
          ref: input.ref,
          revealPii: input.revealPii === true,
          asGate: input.asGate ?? null,
          asUserId: input.asUserId ?? null,
          rowCount: result.rows.length,
        });
        return result;
      } catch (err) {
        return fail("StoreRefused", refusalData(err));
      }
    },
  });
}

function failStoreSqlStats(err: unknown) {
  if (err instanceof StoreSqlStatsError) {
    if (err.code === PG_STAT_STATEMENTS_NOT_PRELOADED) {
      return fail("PgStatStatementsNotPreloaded", { reason: err.message });
    }
    if (err.code === PG_STAT_STATEMENTS_NOT_CREATED) {
      return fail("PgStatStatementsNotCreated", { reason: err.message });
    }
    return fail("PgStatStatementsUnsupported", { reason: err.message });
  }
  return fail("PgStatStatementsUnsupported", {
    reason: engineErrorText(err),
  });
}

export function createStoreSqlStats(state: ConsoleState) {
  return flow("console.store.sql.stats", {
    plane: "operator",
    do: async (input: z.infer<typeof StoreSqlStatsIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const tenantFail = requireTenantIfDeclared(state, input.tenant);
      if (tenantFail) return tenantFail;
      try {
        const result = await state.queryStoreSqlStats(input.ref as ResourceRef);
        fx.log.info("console.store.sql.stats", {
          operatorId: fx.operator.id,
          ref: input.ref,
          rowCount: result.rowCount,
        });
        return result;
      } catch (err) {
        return failStoreSqlStats(err);
      }
    },
  });
}

export function createStoreSqlLocks(state: ConsoleState) {
  return flow("console.store.sql.locks", {
    plane: "operator",
    do: async (input: z.infer<typeof StoreSqlLocksIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const tenantFail = requireTenantIfDeclared(state, input.tenant);
      if (tenantFail) return tenantFail;
      if (input.revealPii === true) {
        fx.log.info("console.store.sql.stats.reveal", {
          operatorId: fx.operator.id,
          ref: input.ref,
          tenant: input.tenant,
        });
      }
      try {
        const result = await state.queryStoreSqlLocks(input.ref as ResourceRef, {
          revealPii: input.revealPii === true,
        });
        fx.log.info("console.store.sql.locks", {
          operatorId: fx.operator.id,
          ref: input.ref,
          revealPii: input.revealPii === true,
          rowCount: result.rows.length,
        });
        return result;
      } catch (err) {
        return failStoreSqlStats(err);
      }
    },
  });
}

export function createStoreSqlAdvise(state: ConsoleState) {
  return flow("console.store.sql.advise", {
    plane: "operator",
    do: async (input: z.infer<typeof StoreSqlAdviseIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const tenantFail = requireTenantIfDeclared(state, input.tenant);
      if (tenantFail) return tenantFail;
      try {
        const result = await state.adviseStoreSqlIndex(input.ref as ResourceRef, input.query);
        fx.log.info("console.store.sql.advise", {
          operatorId: fx.operator.id,
          ref: input.ref,
          suggestionCount: result.indexStatements.length,
        });
        return result;
      } catch (err) {
        return failStoreSqlStats(err);
      }
    },
  });
}

function failStoreKvStats(err: unknown) {
  if (err instanceof StoreKvStatsError) {
    return fail("KvStatsUnsupported", { reason: err.message });
  }
  return fail("KvStatsUnsupported", {
    reason: err instanceof Error ? err.message : String(err),
  });
}

export function createStoreKvStats(state: ConsoleState) {
  return flow("console.store.kv.stats", {
    plane: "operator",
    do: async (input: z.infer<typeof StoreKvStatsIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const tenantFail = requireTenantIfDeclared(state, input.tenant);
      if (tenantFail) return tenantFail;
      if (input.revealPii === true) {
        fx.log.info("console.store.kv.stats.reveal", {
          operatorId: fx.operator.id,
          ref: input.ref,
          tenant: input.tenant,
        });
      }
      try {
        const result = await state.queryStoreKvStats(input.ref as ResourceRef, {
          revealPii: input.revealPii === true,
        });
        fx.log.info("console.store.kv.stats", {
          operatorId: fx.operator.id,
          ref: input.ref,
          revealPii: input.revealPii === true,
          engine: result.engine,
          slowlogCount: result.slowlog.length,
        });
        return result;
      } catch (err) {
        return failStoreKvStats(err);
      }
    },
  });
}
