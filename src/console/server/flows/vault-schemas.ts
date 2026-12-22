/**
 * Contracts of the Console vault flows.
 *
 * @module
 */

import { z } from "zod";

export const VaultNotFound = z.object({
  name: z.string(),
  reason: z.string().optional(),
});

export const VaultSealed = z.object({ reason: z.string() });

export const VaultRotateBusy = z.object({ reason: z.string() });

export const VaultUnsupported = z.object({ reason: z.string() });

const VaultResolutionStepOut = z.object({
  source: z.enum(["process.env", ".env.local", "driver", "dev-fallback"]),
  present: z.boolean(),
  won: z.boolean(),
});

const VaultBlastRadiusOut = z.object({
  count: z.number(),
  longestWakeAt: z.number().nullable(),
  longestOutstandingMs: z.number().nullable(),
  runIds: z.array(z.string()),
});

const VaultRowOut = z.object({
  name: z.string(),
  kind: z.enum(["secret", "config"]),
  sensitive: z.boolean(),
  description: z.string().optional(),
  rotate: z.string().optional(),
  fingerprints: z.record(z.string(), z.string()),
  fingerprint: z.string().nullable(),
  cleartext: z.string().nullable(),
  winner: z.enum(["process.env", ".env.local", "driver", "dev-fallback"]).nullable(),
  resolution: z.array(VaultResolutionStepOut),
  readers: z.array(z.string()),
  blastRadius: VaultBlastRadiusOut,
  lastReadAt: z.number().nullable(),
  sharedFingerprintEnvs: z.array(z.string()),
  origin: z.enum(["source", "console"]).optional(),
});

const VaultBuiltinStatusOut = z.object({
  initialized: z.boolean(),
  sealed: z.boolean(),
  masterKeyPresent: z.boolean(),
  kekVersion: z.number(),
  secretCount: z.number(),
  sealCount: z.number(),
  lastSealedAt: z.number().nullable(),
  lastUnsealedAt: z.number().nullable(),
  rewrapTargetKekVersion: z.number().nullable(),
});

const VaultBackendOut = z.object({
  driverId: z.enum(["env", "vault", "managed", "memory"]),
  builtin: z.boolean(),
  status: VaultBuiltinStatusOut.nullable(),
  unavailable: z.string().nullable(),
  provider: z.string().nullable(),
});

export const VaultListOut = z.object({
  secrets: z.array(VaultRowOut),
  env: z.string(),
  backend: VaultBackendOut.nullable(),
});

export const VaultWriteIn = z.object({
  name: z.string().min(1),
  value: z.string().min(1),
  confirmation: z.string().optional(),
  reason: z.string().min(3),
});

export const VaultCreateIn = z.object({
  name: z.string().min(1),
  value: z.string().min(1),
  kind: z.enum(["secret", "config"]),
  description: z.string().optional(),
  rotate: z.string().optional(),
});

export const VaultExists = z.object({ name: z.string() });

export const VaultWriteOut = z.object({
  ok: z.literal(true),
  name: z.string(),
  fingerprint: z.string().nullable(),
  at: z.string(),
});

const VaultAuditRowOut = z.object({
  id: z.string(),
  seq: z.number(),
  action: z.string(),
  path: z.string().nullable(),
  actorType: z.string(),
  actorId: z.string().nullable(),
  success: z.boolean(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  requestId: z.string().nullable(),
  createdAt: z.number(),
});

export const VaultAuditVerifyOut = z.object({
  ok: z.boolean(),
  brokenAt: z.string().nullable(),
  reason: z.enum(["link", "payload"]).nullable(),
  row: VaultAuditRowOut.nullable(),
});

export const VaultRotateMasterIn = z.object({
  confirmation: z.string().optional(),
  reason: z.string().optional(),
});

export const VaultRotateMasterOut = z.object({
  ok: z.literal(true),
  kekVersion: z.number(),
  remaining: z.number(),
  masterKey: z.string().nullable(),
  at: z.string(),
});
