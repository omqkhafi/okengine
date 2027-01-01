/**
 * Contracts of the Console access-plane flows.
 *
 * @module
 */

import { z } from "zod";

const AccessKeyRowOut = z.object({
  id: z.string(),
  name: z.string(),
  plane: z.enum(["user", "operator"]),
  creatorId: z.string(),
  tenantId: z.string().nullable(),
  creatorScopes: z.array(z.string()),
  scopes: z.array(z.string()),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
  expiresAt: z.number().nullable(),
  revokedAt: z.number().nullable(),
  rateLimit: z.object({ max: z.number(), per: z.string() }).nullable(),
  ipAllowlist: z.array(z.string()),
  unused90d: z.boolean(),
});

const AccessOperatorOut = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  status: z.enum(["active", "suspended", "invited"]),
  lastSeenAt: z.number().nullable(),
  neverSignedIn: z.boolean(),
});

const AccessPlaneSection = z.object({
  plane: z.enum(["user", "operator"]),
  operators: z.array(AccessOperatorOut).optional(),
  roles: z
    .array(z.object({ id: z.string(), name: z.string(), scopes: z.array(z.string()) }))
    .optional(),
  keys: z.array(AccessKeyRowOut),
  grantableScopes: z.array(z.string()),
});

export const AccessListOut = z.object({
  signIn: z.boolean(),
  appError: z.string().optional(),
  tenancy: z.enum(["off", "optional", "required"]),
  operatorPlane: AccessPlaneSection,
  userPlane: AccessPlaneSection,
  hygiene: z.object({
    unusedKeys: z.array(AccessKeyRowOut),
    neverSignedInOperators: z.array(AccessOperatorOut),
  }),
  accessTtlMs: z.number(),
  catalog: z.array(z.string()),
});

export const AccessRoleMembersIn = z.object({
  search: z.string().optional(),
  after: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const AccessRoleMembersOut = z.object({
  tenants: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      roles: z.array(z.object({ role: z.string(), members: z.number() })),
    }),
  ),
  next: z.string().nullable(),
});

export const AccessEffectiveIn = z.object({
  kind: z.enum(["operator", "user", "role", "key"]),
  id: z.string().min(1),
  /** Users only: the tenant they act in. */
  tenantId: z.string().min(1).optional(),
});

export const AccessEffectiveOut = z.object({
  kind: z.enum(["operator", "user", "role", "key"]),
  id: z.string(),
  plane: z.enum(["user", "operator"]),
  scopes: z.array(
    z.object({
      scope: z.string(),
      sources: z.array(
        z.object({
          kind: z.enum(["role", "direct"]),
          id: z.string(),
          name: z.string(),
        }),
      ),
    }),
  ),
});

export const AccessKeyBlastIn = z.object({
  keyId: z.string().min(1),
});

export const AccessKeyBlastOut = z.object({
  callVolume: z.number(),
  lastUsedAt: z.number().nullable(),
  sourceAddresses: z.array(z.string()),
  accessTtlMs: z.number(),
  residualAccessNote: z.string(),
});

export const AccessCreateKeyIn = z.object({
  plane: z.enum(["user", "operator"]),
  name: z.string().min(1),
  scopes: z.array(z.string()),
  /** Required for user-plane keys — issuer whose grants are the ceiling. */
  creatorUserId: z.string().min(1).optional(),
  /** The tenant a user key works in; required when the app has tenants. */
  tenantId: z.string().min(1).optional(),
  expiresAt: z.number().nullable().optional(),
  rateLimit: z.object({ max: z.number(), per: z.string() }).nullable().optional(),
  ipAllowlist: z.array(z.string()).optional(),
});

export const AccessUpdateKeyIn = z.object({
  keyId: z.string().min(1),
  name: z.string().min(1).optional(),
  scopes: z.array(z.string()).optional(),
  expiresAt: z.number().nullable().optional(),
  rateLimit: z.object({ max: z.number(), per: z.string() }).nullable().optional(),
  ipAllowlist: z.array(z.string()).optional(),
});

export const AccessUpdateKeyOut = z.object({
  key: AccessKeyRowOut,
});

export const AccessCreateKeyOut = z.object({
  key: AccessKeyRowOut,
  /** Raw secret — returned exactly once. */
  secret: z.string(),
});

export const AccessRevokeKeyIn = z.object({
  keyId: z.string().min(1),
  confirmation: z.string().optional(),
  reason: z.string().optional(),
});

export const AccessRevokeKeyOut = z.object({
  key: AccessKeyRowOut,
  blastRadius: AccessKeyBlastOut,
});

export const AccessRotateKeyIn = z.object({
  keyId: z.string().min(1),
  confirmation: z.string().optional(),
  reason: z.string().optional(),
});

export const AccessRotateKeyOut = z.object({
  key: AccessCreateKeyOut.shape.key,
  secret: z.string(),
  blastRadius: AccessKeyBlastOut,
});

export const AccessGrantDenied = z.object({ reason: z.string() });

export const AccessKeyNotFound = z.object({ keyId: z.string() });
