/**
 * Contracts of the store browse, file, edit and purge flows.
 *
 * @module
 */

import { z } from "zod";

export const StoreNotFound = z.object({ ref: z.string() });
/** A browse, a statement or an edit the database or a policy refused, in its own words. */
export const StoreRefused = z.object({
  reason: z.string(),
  /** Set when the UI has its own words for the refusal. */
  kind: z
    .enum([
      "writeScope",
      "sqlPglite",
      "sqlOther",
      "sqlBatch",
      "sqlTenant",
      "sqlTenancy",
      "sqlViewAs",
      "sqlEngine",
      "sqlHidden",
      "noDatabase",
    ])
    .optional(),
  /** The names the refusal is about. */
  detail: z.string().optional(),
});

const WillNotFireOut = z.object({
  writerFlowIds: z.array(z.string()),
  signals: z.array(z.string()),
  channels: z.array(z.string()),
});

export const StoreListOut = z.object({
  /** The operator holds the write scope. */
  canWrite: z.boolean(),
  tenancyDeclared: z.boolean(),
  tenants: z.array(z.string()),
  stores: z.array(
    z.object({
      ref: z.string(),
      facet: z.enum(["sql", "kv", "files", "index"]),
      name: z.string(),
      description: z.string().optional(),
      children: z.array(
        z.object({
          name: z.string(),
          effectRef: z.string(),
          kind: z.enum(["table", "index", "function", "trigger", "extension", "policy"]).optional(),
          writers: z.array(z.string()),
          readers: z.array(z.string()),
          cache: z.object({
            producedByRead: z.string(),
            invalidatedByWrites: z.array(z.string()),
            invalidatingFlowIds: z.array(z.string()),
          }),
          willNotFire: WillNotFireOut,
          piiColumns: z.array(z.string()),
          columnDescriptions: z.record(z.string(), z.string()),
          rls: z.boolean().optional(),
          rlsPolicyCount: z.number().int().nonnegative().optional(),
        }),
      ),
      replicaLagMs: z.number().nullable(),
      migrationDrift: z
        .object({
          declared: z.string(),
          applied: z.string().nullable(),
          drifted: z.boolean(),
        })
        .nullable(),
      contentAddressed: z.boolean(),
      driverId: z.enum(["memory", "fs", "s3"]).optional(),
      catalogError: z.string().optional(),
      warnings: z.array(
        z.object({
          code: z.string(),
          message: z.string(),
          key: z.string(),
        }),
      ),
    }),
  ),
});

const StoreRlsAs = {
  asGate: z.string().min(1).optional(),
  asUserId: z.string().min(1).optional(),
  /** The tenant that user acts in. */
  asTenantId: z.string().min(1).optional(),
};

export const StoreRlsOut = z.object({
  gate: z.string().nullable(),
  userId: z.string(),
  applied: z.boolean(),
});

export const StoreQueryIn = z.object({
  ref: z.string().min(1),
  child: z.string().optional(),
  tenant: z.string().optional(),
  prefix: z.string().optional(),
  limit: z.number().min(1).max(500).optional(),
  vector: z.array(z.number()).optional(),
  q: z.string().optional(),
  topK: z.number().min(1).max(100).optional(),
  revealPii: z.boolean().optional(),
  ...StoreRlsAs,
});

export const StoreQueryOut = z.object({
  facet: z.enum(["sql", "kv", "files", "index"]),
  rows: z.array(z.record(z.string(), z.unknown())).optional(),
  keys: z
    .array(
      z.object({
        key: z.string(),
        value: z.unknown().optional(),
        ttlMs: z.number().nullable().optional(),
        sizeBytes: z.number().optional(),
        originalName: z.string().optional(),
        warnings: z.array(z.object({ code: z.string(), message: z.string() })).optional(),
      }),
    )
    .optional(),
  hits: z
    .array(
      z.object({
        id: z.string(),
        score: z.number(),
        meta: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional(),
  masked: z.boolean(),
  routedRole: z.enum(["primary", "replica"]).optional(),
  appPolicies: z.boolean().optional(),
  rls: StoreRlsOut.optional(),
});

export const StoreRevealIn = z.object({
  ref: z.string().min(1),
  child: z.string().optional(),
  tenant: z.string().optional(),
  id: z.string().min(1),
  column: z.string().min(1),
});

export const StoreRevealOut = z.object({
  ok: z.literal(true),
  value: z.unknown(),
  at: z.string(),
});

export const StoreFileGetIn = z.object({
  ref: z.string().min(1),
  key: z.string().min(1),
  tenant: z.string().optional(),
});

export const StoreFileGetOut = z.object({
  key: z.string(),
  sizeBytes: z.number(),
  contentType: z.string(),
  encoding: z.enum(["utf8", "base64"]),
  body: z.string(),
  truncated: z.boolean(),
  originalName: z.string().optional(),
  warnings: z.array(z.object({ code: z.string(), message: z.string() })),
});

export const StoreEditIn = z.object({
  ref: z.string().min(1),
  child: z.string().optional(),
  tenant: z.string().optional(),
  id: z.string().optional(),
  key: z.string().optional(),
  patch: z.record(z.string(), z.unknown()),
  confirmation: z.string().optional(),
  reason: z.string().optional(),
  /** When false/omitted, returns willNotFire without applying. */
  commit: z.boolean().optional(),
  ...StoreRlsAs,
});

export const StoreEditOut = z.object({
  ok: z.literal(true),
  dryRun: z.boolean(),
  applied: z.boolean(),
  willNotFire: WillNotFireOut,
  wouldHaveFired: z.array(
    z.object({
      kind: z.enum(["send", "ask", "embed", "fetch"]),
      resource: z.string(),
    }),
  ),
  at: z.string(),
  rls: StoreRlsOut.optional(),
});

export const StoreDeleteIn = z.object({
  ref: z.string().min(1),
  child: z.string().optional(),
  tenant: z.string().optional(),
  ids: z.array(z.string()).optional(),
  keys: z.array(z.string()).optional(),
  confirmation: z.string().optional(),
  reason: z.string().optional(),
});

export const StoreDeleteOut = z.object({
  ok: z.literal(true),
  deleted: z.number(),
  at: z.string(),
});

export const StorePurgeIn = z.object({
  resource: z.string().min(1),
  confirmation: z.string().optional(),
  reason: z.string().optional(),
});

export const StorePurgeOut = z.object({
  ok: z.literal(true),
  keys: z.array(z.string()),
  at: z.string(),
});

export const StorePreviewIn = z.object({
  ref: z.string().min(1),
  child: z.string().optional(),
  tenant: z.string().optional(),
  id: z.string().optional(),
  key: z.string().optional(),
  patch: z.record(z.string(), z.unknown()),
});

export const StorePreviewOut = z.object({
  ok: z.literal(true),
  dryRun: z.literal(true),
  willNotFire: WillNotFireOut,
  wouldHaveFired: z.array(
    z.object({
      kind: z.enum(["send", "ask", "embed", "fetch"]),
      resource: z.string(),
    }),
  ),
  at: z.string(),
});
