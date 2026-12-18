-- class: expand
-- name: journal-origin

-- class: expand
-- kind: add-column
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."oke_journal_runs" add column "origin" text;
