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

const AccessPlaneSection = z.object({
  plane: z.enum(["user", "operator"]),
  operators: z
    .array(
      z.object({
        id: z.string(),
        email: z.string(),
        name: z.string(),
        status: z.enum(["active", "suspended", "invited"]),
        roles: z.array(z.string()),
        scopes: z.array(z.string()),
        lastSeenAt: z.number().nullable(),
        neverSignedIn: z.boolean(),
      }),
    )
    .optional(),
  users: z
    .array(
      z.object({
        id: z.string(),
        email: z.string(),
        name: z.string(),
        status: z.enum(["active", "disabled"]),
        roles: z.array(z.string()),
        scopes: z.array(z.string()),
      }),
    )
    .optional(),
  roles: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      plane: z.enum(["user", "operator"]),
      description: z.string(),
      scopes: z.array(z.string()),
      memberCount: z.number(),
    }),
  ),
  keys: z.array(AccessKeyRowOut),
  invites: z
    .array(
      z.object({
        id: z.string(),
        email: z.string(),
        invitedBy: z.string(),
        createdAt: z.number(),
        expiresAt: z.number(),
        expired: z.boolean(),
      }),
    )
    .optional(),
  grantableScopes: z.array(z.string()),
});

export const AccessListOut = z.object({
  operatorPlane: AccessPlaneSection,
  userPlane: AccessPlaneSection,
  hygiene: z.object({
    unusedKeys: z.array(AccessKeyRowOut),
    neverSignedInOperators: z.array(
      z.object({
        id: z.string(),
        email: z.string(),
        name: z.string(),
        status: z.enum(["active", "suspended", "invited"]),
        roles: z.array(z.string()),
        scopes: z.array(z.string()),
        lastSeenAt: z.number().nullable(),
        neverSignedIn: z.boolean(),
      }),
    ),
    expiredInvitations: z.array(
      z.object({
        id: z.string(),
        email: z.string(),
        invitedBy: z.string(),
        createdAt: z.number(),
        expiresAt: z.number(),
        expired: z.boolean(),
      }),
    ),
  }),
  accessTtlMs: z.number(),
  catalog: z.array(z.string()),
});

export const AccessEffectiveIn = z.object({
  kind: z.enum(["operator", "user", "role", "key"]),
  id: z.string().min(1),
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

export const AccessSetRoleGrantsIn = z.object({
  roleId: z.string().min(1),
  scopes: z.array(z.string()),
});

export const AccessSetRoleGrantsOut = z.object({
  roleId: z.string(),
  scopes: z.array(z.string()),
});

export const AccessGrantDenied = z.object({ reason: z.string() });

export const AccessKeyNotFound = z.object({ keyId: z.string() });
