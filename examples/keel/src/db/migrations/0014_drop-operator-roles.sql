-- class: contract
-- name: drop-operator-roles

-- class: contract
-- kind: drop-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
-- okm-allow OKM1511: Nothing reads operator roles; every operator holds console:*
drop table "oke_console"."oke_operator_roles";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant delete on table "oke"."oke_credentials" to "oke_app";
