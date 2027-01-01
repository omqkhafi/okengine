/**
 * Contracts of the SQL console, SQL statistics and KV statistics flows.
 *
 * @module
 */

import { z } from "zod";
import { STORE_SQL_LOCKS_POLL_MS, STORE_SQL_STATS_PII_GAP } from "../store-stats.ts";
import {
  STORE_KV_STATS_SERVER_WIDE_GAP,
  STORE_KV_STATS_SLOWLOG_ARGS_GAP,
} from "../store-kv-stats.ts";
import { StoreRlsOut } from "./store-schemas.ts";

export const StoreSqlIn = z.object({
  ref: z.string().min(1),
  sql: z.string().min(1),
  tenant: z.string().optional(),
  /** Run a write and roll it back. */
  preview: z.boolean().optional(),
  /** `EDIT`, for a write in production that is not a preview. */
  confirmation: z.string().optional(),
  reason: z.string().optional(),
  revealPii: z.boolean().optional(),
  asGate: z.string().min(1).optional(),
  asUserId: z.string().min(1).optional(),
  /** The tenant that user acts in. */
  asTenantId: z.string().min(1).optional(),
});

export const StoreSqlOut = z.object({
  rows: z.array(z.record(z.string(), z.unknown())),
  masked: z.boolean(),
  untraced: z.boolean().optional(),
  routedRole: z.enum(["primary", "replica"]),
  asGate: z.string().nullable(),
  asUserId: z.string().nullable(),
  gateApplied: z.boolean(),
  rls: StoreRlsOut.optional(),
  truncatedAt: z.number().optional(),
  affected: z.number().optional(),
  preview: z.boolean().optional(),
});

export const StoreSqlStatsIn = z.object({
  ref: z.string().min(1),
  tenant: z.string().optional(),
});

export const StoreSqlStatsOut = z.object({
  statements: z.array(
    z.object({
      queryid: z.string().nullable(),
      query: z.string().nullable(),
      calls: z.number(),
      totalExecMs: z.number(),
      meanExecMs: z.number(),
      minExecMs: z.number(),
      maxExecMs: z.number(),
      rows: z.number(),
      sharedBlksHit: z.number(),
      sharedBlksRead: z.number(),
      cacheHitRate: z.number().nullable(),
    }),
  ),
  kpis: z.object({
    slowQueries: z.number(),
    cacheHitRate: z.number().nullable(),
    avgRowsPerCall: z.number().nullable(),
  }),
  limitation: z.literal(STORE_SQL_STATS_PII_GAP),
  rowCount: z.number(),
  truncated: z.boolean(),
  advisor: z.object({
    available: z.boolean(),
    installed: z.boolean(),
    hypopgAvailable: z.boolean(),
  }),
});

export const StoreSqlLocksIn = z.object({
  ref: z.string().min(1),
  tenant: z.string().optional(),
  revealPii: z.boolean().optional(),
});

export const StoreSqlLocksOut = z.object({
  rows: z.array(
    z.object({
      blockedPid: z.number().nullable(),
      blockedUser: z.string().nullable(),
      blockedQuery: z.string().nullable(),
      blockedAt: z.string().nullable(),
      blockingPid: z.number().nullable(),
      blockingUser: z.string().nullable(),
      blockingQuery: z.string().nullable(),
      blockingState: z.string().nullable(),
      waitEventType: z.string().nullable(),
      waitEvent: z.string().nullable(),
    }),
  ),
  masked: z.boolean(),
  limitation: z.literal(STORE_SQL_STATS_PII_GAP),
  pollingMs: z.literal(STORE_SQL_LOCKS_POLL_MS),
});

export const StoreSqlAdviseIn = z.object({
  ref: z.string().min(1),
  query: z.string().min(1),
  tenant: z.string().optional(),
});

export const StoreSqlAdviseOut = z.object({
  startupCostBefore: z.unknown(),
  startupCostAfter: z.unknown(),
  totalCostBefore: z.unknown(),
  totalCostAfter: z.unknown(),
  indexStatements: z.array(z.string()),
  errors: z.array(z.string()),
});

export const PgStatStatementsNotPreloaded = z.object({ reason: z.string() });

export const PgStatStatementsUnsupported = z.object({ reason: z.string() });

export const PgStatStatementsNotCreated = z.object({ reason: z.string() });

export const StoreKvStatsIn = z.object({
  ref: z.string().min(1),
  tenant: z.string().optional(),
  revealPii: z.boolean().optional(),
});

export const StoreKvStatsOut = z.object({
  engine: z.enum(["redis", "memory"]),
  kpis: z.object({
    hitRate: z.number().nullable(),
    opsPerSec: z.number().nullable(),
    evictedKeys: z.number().nullable(),
    expiredKeys: z.number().nullable(),
  }),
  commands: z.array(
    z.object({
      command: z.string(),
      calls: z.number(),
      usec: z.number(),
      usecPerCall: z.number().nullable(),
    }),
  ),
  slowlog: z.array(
    z.object({
      id: z.number(),
      timestamp: z.number(),
      durationUs: z.number(),
      command: z.string(),
      args: z.array(z.string()),
    }),
  ),
  latency: z.array(
    z.object({
      event: z.string(),
      latestUs: z.number().nullable(),
      allTimeUs: z.number().nullable(),
    }),
  ),
  limitation: z.literal(STORE_KV_STATS_SERVER_WIDE_GAP),
  slowlogLimitation: z.literal(STORE_KV_STATS_SLOWLOG_ARGS_GAP),
  masked: z.boolean(),
  namespacePrefix: z.string(),
});

export const KvStatsUnsupported = z.object({ reason: z.string() });
