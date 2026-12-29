/**
 * Vault tables: encrypted secrets, wrapped keys, the audit chain, the master
 * record, and the singleton status row. Spread `okeVaultTables` only when the
 * app enables the built-in vault driver.
 *
 * Only the built-in vault touches them, as `oke_vault` (`VAULT_DATABASE_URL`): `oke_app` and
 * `oke_console` are granted nothing here, and `oke_vault` the privileges listed per table.
 */
import { index, sql, table, t } from "okmodel/pg";
import { sequence } from "okmodel/seq";

import { ms, vaultOnlyTable } from "./engine.ts";

/** Encrypted secret versions. One row per `(path, version)`. */
// vault grant: versions are written, soft-deleted, and purged.
const secrets = table(
  "oke_vault_secrets",
  {
    id: t.id(),
    path: t.text(),
    encryptedValue: t.bytea().hidden().sqlName("encrypted_value"),
    iv: t.bytea().hidden(),
    authTag: t.bytea().hidden().sqlName("auth_tag"),
    version: t.integer().default(1),
    metadata: t.jsonb().default({}),
    algorithm: t.text().default("aes-256-gcm"),
    kekVersion: t.integer().default(1).sqlName("kek_version"),
    keyContext: t.jsonb().default({}).sqlName("key_context"),
    createdAt: t.timestamptz().defaultNow().sqlName("created_at"),
    updatedAt: t.timestamptz().defaultNow().sqlName("updated_at"),
    expiresAt: t.timestamptz().nullable().sqlName("expires_at"),
    deletedAt: t.timestamptz().nullable().sqlName("deleted_at"),
    tenantId: t.text().nullable().sqlName("tenant_id"),
  },
  {
    ...vaultOnlyTable("write"),
    unique: { oke_vault_secrets_path_version_key: ["path", "version"] },
    indexes: (c) => [
      index(c.path)
        .name("oke_vault_secrets_path_idx")
        .where(sql`${c.deletedAt} IS NULL`),
      index(c.expiresAt)
        .name("oke_vault_secrets_expires_idx")
        .where(sql`${c.expiresAt} IS NOT NULL`),
      index(c.tenantId).name("oke_vault_secrets_tenant_idx"),
    ],
  },
);

/** Per-secret wrapped data keys. */
// vault grant: wrapped keys are inserted and re-wrapped; they go with their secret by cascade.
const keys = table(
  "oke_vault_keys",
  {
    id: t.id(),
    secretId: t
      .uuid()
      .references("oke_vault_secrets", { onDelete: "cascade" })
      .sqlName("secret_id"),
    encryptedDek: t.bytea().hidden().sqlName("encrypted_dek"),
    dekIv: t.bytea().hidden().sqlName("dek_iv"),
    dekAuthTag: t.bytea().hidden().sqlName("dek_auth_tag"),
    dekSalt: t.bytea().nullable().hidden().sqlName("dek_salt"),
    algorithm: t.text().default("aes-256-gcm"),
    kekVersion: t.integer().default(1).sqlName("kek_version"),
    createdAt: t.timestamptz().defaultNow().sqlName("created_at"),
    rotatedAt: t.timestamptz().nullable().sqlName("rotated_at"),
  },
  {
    ...vaultOnlyTable(["select", "insert", "update"]),
    indexes: (c) => [
      index(c.secretId).name("oke_vault_keys_secret_idx"),
      index(c.kekVersion).name("oke_vault_keys_kek_version_idx"),
    ],
  },
);

/** Tamper-evident operation log. `seq` defines chain order. */
// vault grant: the chain is appended and read; only retention deletes; never updated.
const audit = table(
  "oke_vault_audit",
  {
    id: t.id(),
    // An insert draws from the sequence, so it follows the table: the vault login only.
    seq: sequence("oke_vault_audit_seq_seq", {
      grants: { app: [], vault: ["usage"], reporting: [] },
    }).column(),
    action: t.text(),
    path: t.text().nullable(),
    actorType: t.text().default("unknown").sqlName("actor_type"),
    actorId: t.text().nullable().sqlName("actor_id"),
    success: t.boolean().default(true),
    errorCode: t.text().nullable().sqlName("error_code"),
    errorMessage: t.text().nullable().sqlName("error_message"),
    requestId: t.text().nullable().sqlName("request_id"),
    prevHash: t.text().nullable().sqlName("prev_hash"),
    rowHash: t.text().sqlName("row_hash"),
    createdAt: t.timestamptz().defaultNow().sqlName("created_at"),
  },
  {
    ...vaultOnlyTable(["select", "insert", "delete"]),
    indexes: (c) => [
      index(c.seq).name("oke_vault_audit_seq_idx"),
      index(c.createdAt, c.id).name("oke_vault_audit_created_idx"),
      index(c.path).name("oke_vault_audit_path_idx"),
    ],
  },
);

/** Master-key record. Holds a verification hash, never the key. */
// vault grant: the master record is created and re-keyed; never deleted.
const master = table(
  "oke_vault_master",
  {
    id: t.id(),
    keyHash: t.text().hidden().sqlName("key_hash"),
    wrappedMaster: t.bytea().nullable().hidden().sqlName("wrapped_master"),
    kmsKeyId: t.text().nullable().sqlName("kms_key_id"),
    kekVersion: t.integer().default(1).sqlName("kek_version"),
    createdAt: t.timestamptz().defaultNow().sqlName("created_at"),
    updatedAt: t.timestamptz().defaultNow().sqlName("updated_at"),
  },
  vaultOnlyTable(["select", "insert", "update"]),
);

/** Singleton operational state (`id = 1`). */
// vault grant: the singleton row is created and updated; never deleted.
const status = table(
  "oke_vault_status",
  {
    id: t.integer().primaryKey().default(1),
    sealed: t.boolean().default(true),
    initialized: t.boolean().default(false),
    masterKeyPresent: t.boolean().default(false).sqlName("master_key_present"),
    lastSealedAt: t.timestamptz().nullable().sqlName("last_sealed_at"),
    lastUnsealedAt: t.timestamptz().nullable().sqlName("last_unsealed_at"),
    sealCount: t.integer().default(0).sqlName("seal_count"),
    rewrapCheckpoint: t.text().nullable().sqlName("rewrap_checkpoint"),
    rewrapTargetKekVersion: t.integer().nullable().sqlName("rewrap_target_kek_version"),
    rewrapKeyHash: t.text().nullable().hidden().sqlName("rewrap_key_hash"),
    rotateLockedBy: t.text().nullable().sqlName("rotate_locked_by"),
    rotateLeaseExpiresAt: ms().nullable().sqlName("rotate_lease_expires_at"),
    updatedAt: t.timestamptz().defaultNow().sqlName("updated_at"),
  },
  {
    ...vaultOnlyTable(["select", "insert", "update"]),
    // 0.24.1 names this check `oke_vault_status_singleton`; OKModel appends `_check`.
    checks: { singleton: (c) => sql`${c.id} = 1` },
  },
);

/** Vault tables, in dependency order. */
export const okeVaultTables = [secrets, keys, audit, master, status] as const;
