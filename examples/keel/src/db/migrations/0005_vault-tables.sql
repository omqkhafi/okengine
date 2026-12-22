-- class: expand
-- name: vault-tables

-- class: expand
-- kind: create-sequence
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create sequence "public"."oke_vault_audit_seq_seq" as bigint start 1 increment 1;

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_vault_audit" (
  "action" text not null,
  "actor_id" text,
  "actor_type" text not null default 'unknown',
  "created_at" timestamptz not null default now(),
  "error_code" text,
  "error_message" text,
  "id" uuid not null default gen_random_uuid(),
  "path" text,
  "prev_hash" text,
  "request_id" text,
  "row_hash" text not null,
  "seq" bigint not null default nextval('oke_vault_audit_seq_seq'::regclass),
  "success" boolean not null default true,
  constraint "oke_vault_audit_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_vault_audit_created_idx" on "public"."oke_vault_audit" ("created_at", "id");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_vault_audit_path_idx" on "public"."oke_vault_audit" ("path");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_vault_audit_seq_idx" on "public"."oke_vault_audit" ("seq");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_vault_keys" (
  "algorithm" text not null default 'aes-256-gcm',
  "created_at" timestamptz not null default now(),
  "dek_auth_tag" bytea not null,
  "dek_iv" bytea not null,
  "dek_salt" bytea,
  "encrypted_dek" bytea not null,
  "id" uuid not null default gen_random_uuid(),
  "kek_version" integer not null default 1,
  "rotated_at" timestamptz,
  "secret_id" uuid not null,
  constraint "oke_vault_keys_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_vault_keys_kek_version_idx" on "public"."oke_vault_keys" ("kek_version");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_vault_keys_secret_idx" on "public"."oke_vault_keys" ("secret_id");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_vault_master" (
  "created_at" timestamptz not null default now(),
  "id" uuid not null default gen_random_uuid(),
  "kek_version" integer not null default 1,
  "key_hash" text not null,
  "kms_key_id" text,
  "updated_at" timestamptz not null default now(),
  "wrapped_master" bytea,
  constraint "oke_vault_master_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_vault_secrets" (
  "algorithm" text not null default 'aes-256-gcm',
  "auth_tag" bytea not null,
  "created_at" timestamptz not null default now(),
  "deleted_at" timestamptz,
  "encrypted_value" bytea not null,
  "expires_at" timestamptz,
  "id" uuid not null default gen_random_uuid(),
  "iv" bytea not null,
  "kek_version" integer not null default 1,
  "key_context" jsonb not null default '{}'::jsonb,
  "metadata" jsonb not null default '{}'::jsonb,
  "path" text not null,
  "tenant_id" text,
  "updated_at" timestamptz not null default now(),
  "version" integer not null default 1,
  constraint "oke_vault_secrets_pkey" primary key ("id")
);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_vault_keys" add constraint "oke_vault_keys_secret_id_fkey" foreign key ("secret_id") references "public"."oke_vault_secrets" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_vault_secrets" add constraint "oke_vault_secrets_path_version_key" unique ("path", "version");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_vault_secrets_expires_idx" on "public"."oke_vault_secrets" ("expires_at") where expires_at IS NOT NULL;

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_vault_secrets_path_idx" on "public"."oke_vault_secrets" ("path") where deleted_at IS NULL;

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_vault_secrets_tenant_idx" on "public"."oke_vault_secrets" ("tenant_id");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_vault_status" (
  "id" integer not null default 1,
  "initialized" boolean not null default false,
  "last_sealed_at" timestamptz,
  "last_unsealed_at" timestamptz,
  "master_key_present" boolean not null default false,
  "rewrap_checkpoint" text,
  "rewrap_key_hash" text,
  "rewrap_target_kek_version" integer,
  "rotate_lease_expires_at" bigint,
  "rotate_locked_by" text,
  "seal_count" integer not null default 0,
  "sealed" boolean not null default true,
  "updated_at" timestamptz not null default now(),
  constraint "oke_vault_status_pkey" primary key ("id")
);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_vault_status" add constraint "oke_vault_status_singleton_check" check (id = 1);

-- class: expand
-- kind: alter-sequence
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter sequence "public"."oke_vault_audit_seq_seq" owned by "public"."oke_vault_audit"."seq";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on sequence "public"."oke_vault_audit_seq_seq" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant usage on sequence "public"."oke_vault_audit_seq_seq" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "public"."oke_vault_audit" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "public"."oke_vault_audit" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_vault_audit" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "public"."oke_vault_keys" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_vault_keys" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "public"."oke_vault_keys" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "public"."oke_vault_master" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_vault_master" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "public"."oke_vault_master" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "public"."oke_vault_secrets" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "public"."oke_vault_secrets" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_vault_secrets" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "public"."oke_vault_secrets" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "public"."oke_vault_status" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_vault_status" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "public"."oke_vault_status" to "oke_app";
