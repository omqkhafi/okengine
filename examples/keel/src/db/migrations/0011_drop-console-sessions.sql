-- class: contract
-- name: drop-console-sessions

-- class: contract
-- kind: drop-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
-- okm-allow OKM1511: Operator sessions move to new tables; operators sign in once more
drop table "oke_console"."oke_sessions";

-- class: contract
-- kind: drop-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
-- okm-allow OKM1511: Operator sessions move to new tables; operators sign in once more
drop table "oke_console"."oke_refresh_tokens";
