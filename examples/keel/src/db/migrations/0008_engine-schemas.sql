-- class: contract
-- name: engine-schemas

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

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_agent_event" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_agent_run" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_channel_bounce" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_channel_consent" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_channel_receipt" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_crons" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_decision_candidates" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_decision_drift" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_decision_labels" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_idempotency" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_instances" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_journal_entries" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_journal_runs" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_kv" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_runs" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_search_df" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_search_planes" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_search_stats" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_signal_messages" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_signal_writes" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_vault_audit" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_vault_keys" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_vault_master" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_vault_secrets" set schema "oke";

-- class: contract
-- kind: set-table-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_vault_status" set schema "oke";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke usage on schema "public" from "oke_vault";

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke_console"."oke_operator_credentials" (
  "login_enabled" boolean not null default true,
  "operator_id" text not null,
  "password_hash" text not null,
  constraint "oke_operator_credentials_pkey" primary key ("operator_id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke_console"."oke_operator_roles" (
  "operator_id" text not null,
  "role" text not null,
  constraint "oke_operator_roles_pkey" primary key ("operator_id", "role")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke_console"."oke_operator_sso_links" (
  "operator_id" text not null,
  "provider" text not null,
  "subject" text not null,
  constraint "oke_operator_sso_links_pkey" primary key ("operator_id", "provider", "subject")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke_console"."oke_operators" (
  "email" text not null,
  "id" text not null,
  "invited_by" text,
  "last_seen_at" bigint,
  "mfa_enabled" boolean not null default false,
  "name" text not null,
  "status" text not null,
  constraint "oke_operators_pkey" primary key ("id")
);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "oke_console"."oke_operator_credentials" add constraint "oke_operator_credentials_operator_id_fkey" foreign key ("operator_id") references "oke_console"."oke_operators" ("id");

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "oke_console"."oke_operator_roles" add constraint "oke_operator_roles_operator_id_fkey" foreign key ("operator_id") references "oke_console"."oke_operators" ("id");

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "oke_console"."oke_operator_sso_links" add constraint "oke_operator_sso_links_operator_id_fkey" foreign key ("operator_id") references "oke_console"."oke_operators" ("id");

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "oke_console"."oke_operators" add constraint "oke_operators_email_key" unique ("email");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke_console"."oke_refresh_tokens" (
  "expires_at" bigint not null,
  "family_id" text not null,
  "hash" text not null,
  "id" text not null,
  "revoked_at" bigint,
  "session_id" text not null,
  "used_at" bigint,
  constraint "oke_refresh_tokens_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke_console"."oke_sessions" (
  "audience" text,
  "created_at" bigint not null,
  "expires_at" bigint not null,
  "family_id" text not null,
  "id" text not null,
  "last_active_at" bigint,
  "plane" text not null,
  "principal_id" text not null,
  "revoked_at" bigint,
  "scopes" text not null default '[]'::text,
  constraint "oke_sessions_pkey" primary key ("id")
);

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant usage on schema "oke" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant usage on schema "oke" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant usage on schema "oke" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant usage on schema "oke_console" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant usage on schema "oke_console" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke_console"."oke_operator_credentials" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke_console"."oke_operator_credentials" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke_console"."oke_operator_credentials" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke_console"."oke_operator_roles" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke_console"."oke_operator_roles" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke_console"."oke_operator_roles" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke_console"."oke_operator_sso_links" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke_console"."oke_operator_sso_links" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke_console"."oke_operator_sso_links" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke_console"."oke_operators" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke_console"."oke_operators" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke_console"."oke_operators" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke_console"."oke_refresh_tokens" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke_console"."oke_refresh_tokens" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke_console"."oke_refresh_tokens" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke_console"."oke_sessions" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke_console"."oke_sessions" to "oke_console";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke_console"."oke_sessions" to "oke_console";
