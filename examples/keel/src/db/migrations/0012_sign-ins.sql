-- class: contract
-- name: sign-ins

-- class: expand
-- kind: create-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create schema if not exists "oke";

-- class: expand
-- kind: create-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create schema if not exists "oke_console";

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke"."oke_api_keys" (
  "created_at" bigint not null,
  "creator_id" text not null,
  "creator_scopes" text not null default '[]',
  "expires_at" bigint,
  "hash" text not null,
  "id" text not null,
  "ip_allowlist" text not null default '[]',
  "last_used_at" bigint,
  "name" text not null,
  "plane" text not null,
  "rate_limit" text,
  "revoked_at" bigint,
  "scopes" text not null default '[]',
  "tenant_id" text,
  constraint "oke_api_keys_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke"."oke_credentials" (
  "created_at" bigint not null,
  "id" text not null,
  "password_hash" text,
  "provider" text not null,
  "provider_account_id" text not null,
  "updated_at" bigint not null,
  "user_id" text not null,
  constraint "oke_credentials_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create unique index "oke_credentials_provider_idx" on "oke"."oke_credentials" ("provider", "provider_account_id");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_credentials_user_idx" on "oke"."oke_credentials" ("user_id");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke"."oke_identities" (
  "created_at" bigint not null,
  "email" text not null,
  "email_verified" integer not null default 0,
  "extra_json" text not null default '{}',
  "id" text not null,
  "name" text not null,
  "status" text not null default 'active',
  "updated_at" bigint not null,
  constraint "oke_identities_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create unique index "oke_identities_email_idx" on "oke"."oke_identities" ("email") where email <> '';

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke_console"."oke_operator_refresh_tokens" (
  "expires_at" bigint not null,
  "family_id" text not null,
  "hash" text not null,
  "id" text not null,
  "revoked_at" bigint,
  "session_id" text not null,
  "tid" text,
  "used_at" bigint,
  constraint "oke_operator_refresh_tokens_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_operator_refresh_tokens_family_idx" on "oke_console"."oke_operator_refresh_tokens" ("family_id");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create unique index "oke_operator_refresh_tokens_hash_idx" on "oke_console"."oke_operator_refresh_tokens" ("hash");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_operator_refresh_tokens_session_idx" on "oke_console"."oke_operator_refresh_tokens" ("session_id");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke_console"."oke_operator_sessions" (
  "audience" text,
  "created_at" bigint not null,
  "expires_at" bigint not null,
  "family_id" text not null,
  "id" text not null,
  "last_active_at" bigint not null,
  "plane" text not null,
  "principal_id" text not null,
  "revoked_at" bigint,
  "scopes" text not null default '[]',
  constraint "oke_operator_sessions_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_operator_sessions_expires_idx" on "oke_console"."oke_operator_sessions" ("expires_at");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_operator_sessions_family_idx" on "oke_console"."oke_operator_sessions" ("family_id");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_operator_sessions_principal_idx" on "oke_console"."oke_operator_sessions" ("plane", "principal_id");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke"."oke_refresh_tokens" (
  "expires_at" bigint not null,
  "family_id" text not null,
  "hash" text not null,
  "id" text not null,
  "revoked_at" bigint,
  "session_id" text not null,
  "tid" text,
  "used_at" bigint,
  constraint "oke_refresh_tokens_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_refresh_tokens_family_idx" on "oke"."oke_refresh_tokens" ("family_id");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create unique index "oke_refresh_tokens_hash_idx" on "oke"."oke_refresh_tokens" ("hash");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_refresh_tokens_session_idx" on "oke"."oke_refresh_tokens" ("session_id");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke"."oke_sessions" (
  "audience" text,
  "created_at" bigint not null,
  "expires_at" bigint not null,
  "family_id" text not null,
  "id" text not null,
  "last_active_at" bigint not null,
  "plane" text not null,
  "principal_id" text not null,
  "revoked_at" bigint,
  "scopes" text not null default '[]',
  constraint "oke_sessions_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_sessions_expires_idx" on "oke"."oke_sessions" ("expires_at");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_sessions_family_idx" on "oke"."oke_sessions" ("family_id");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_sessions_principal_idx" on "oke"."oke_sessions" ("plane", "principal_id");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke"."oke_verifications" (
  "attempts" integer not null default 0,
  "consumed_at" bigint,
  "created_at" bigint not null,
  "email" text,
  "expires_at" bigint not null,
  "id" text not null,
  "identifier" text not null,
  "last_channel" text,
  "last_delivered_at" bigint,
  "phone" text,
  "sealed_otp" text,
  "session_id" text,
  "value" text not null,
  constraint "oke_verifications_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_verifications_expires_idx" on "oke"."oke_verifications" ("expires_at");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_verifications_identifier_idx" on "oke"."oke_verifications" ("identifier");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_verifications_value_idx" on "oke"."oke_verifications" ("value");

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke"."oke_api_keys" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke"."oke_api_keys" to "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "oke"."oke_api_keys" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("created_at", "creator_id", "creator_scopes", "expires_at", "id", "ip_allowlist", "last_used_at", "name", "plane", "rate_limit", "revoked_at", "scopes", "tenant_id") on table "oke"."oke_api_keys" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke"."oke_api_keys" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke"."oke_credentials" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke"."oke_credentials" to "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "oke"."oke_credentials" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("created_at", "id", "provider", "updated_at", "user_id") on table "oke"."oke_credentials" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke"."oke_credentials" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke"."oke_identities" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke"."oke_identities" to "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "oke"."oke_identities" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("created_at", "email_verified", "id", "status", "updated_at") on table "oke"."oke_identities" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke"."oke_identities" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke"."oke_refresh_tokens" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke"."oke_refresh_tokens" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke"."oke_refresh_tokens" to "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "oke"."oke_refresh_tokens" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("expires_at", "family_id", "id", "revoked_at", "session_id", "tid", "used_at") on table "oke"."oke_refresh_tokens" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke"."oke_refresh_tokens" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke"."oke_sessions" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke"."oke_sessions" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke"."oke_sessions" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke"."oke_sessions" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke"."oke_sessions" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke"."oke_verifications" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke"."oke_verifications" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke"."oke_verifications" to "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "oke"."oke_verifications" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("attempts", "consumed_at", "created_at", "expires_at", "id", "last_channel", "last_delivered_at", "session_id") on table "oke"."oke_verifications" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke"."oke_verifications" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke_console"."oke_operator_refresh_tokens" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke_console"."oke_operator_refresh_tokens" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke_console"."oke_operator_refresh_tokens" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke_console"."oke_operator_refresh_tokens" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke_console"."oke_operator_sessions" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke_console"."oke_operator_sessions" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke_console"."oke_operator_sessions" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke_console"."oke_operator_sessions" to "oke_console";
