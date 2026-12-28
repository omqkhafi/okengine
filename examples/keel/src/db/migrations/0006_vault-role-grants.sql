-- class: contract
-- name: vault-role-grants

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on sequence "public"."oke_vault_audit_seq_seq" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke usage on sequence "public"."oke_vault_audit_seq_seq" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke delete on table "public"."oke_vault_audit" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke insert on table "public"."oke_vault_audit" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "public"."oke_vault_audit" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke insert on table "public"."oke_vault_keys" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "public"."oke_vault_keys" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke update on table "public"."oke_vault_keys" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke insert on table "public"."oke_vault_master" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "public"."oke_vault_master" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke update on table "public"."oke_vault_master" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke delete on table "public"."oke_vault_secrets" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke insert on table "public"."oke_vault_secrets" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "public"."oke_vault_secrets" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke update on table "public"."oke_vault_secrets" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke insert on table "public"."oke_vault_status" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "public"."oke_vault_status" from "oke_app";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke update on table "public"."oke_vault_status" from "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant usage on schema "public" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant usage on sequence "public"."oke_vault_audit_seq_seq" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "public"."oke_vault_audit" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "public"."oke_vault_audit" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_vault_audit" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "public"."oke_vault_keys" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_vault_keys" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "public"."oke_vault_keys" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "public"."oke_vault_master" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_vault_master" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "public"."oke_vault_master" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "public"."oke_vault_secrets" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "public"."oke_vault_secrets" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_vault_secrets" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "public"."oke_vault_secrets" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant insert on table "public"."oke_vault_status" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_vault_status" to "oke_vault";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant update on table "public"."oke_vault_status" to "oke_vault";
