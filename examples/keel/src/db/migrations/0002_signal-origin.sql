-- class: expand
-- name: signal-origin

-- class: expand
-- kind: add-column
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_signal_messages" add column "origin" text;
