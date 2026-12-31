-- class: contract
-- name: sign-in-factors

-- class: expand
-- kind: create-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create schema if not exists "oke";

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke"."oke_passkeys" (
  "counter" bigint not null default 0,
  "created_at" bigint not null,
  "credential_id" text not null,
  "public_key" text not null,
  "user_id" text not null,
  constraint "oke_passkeys_pkey" primary key ("credential_id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_passkeys_user_idx" on "oke"."oke_passkeys" ("user_id");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke"."oke_two_factor" (
  "created_at" bigint not null,
  "email" text,
  "enabled" integer not null default 0,
  "last_step" bigint,
  "method" text not null,
  "pending_email" text,
  "pending_method" text,
  "pending_recovery_hashes" text,
  "pending_secret" text,
  "recovery_hashes" text not null default '[]',
  "secret" text not null,
  "updated_at" bigint not null,
  "user_id" text not null,
  constraint "oke_two_factor_pkey" primary key ("user_id")
);

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke"."oke_passkeys" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke"."oke_passkeys" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke"."oke_passkeys" to "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "oke"."oke_passkeys" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("counter", "created_at", "user_id") on table "oke"."oke_passkeys" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke"."oke_passkeys" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke"."oke_two_factor" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "oke"."oke_two_factor" to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke"."oke_two_factor" to "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "oke"."oke_two_factor" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("created_at", "enabled", "last_step", "method", "pending_method", "updated_at", "user_id") on table "oke"."oke_two_factor" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "oke"."oke_two_factor" to "oke_app";
