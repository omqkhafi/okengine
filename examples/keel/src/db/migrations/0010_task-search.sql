-- class: contract
-- name: task-search

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "public"."tasks" from "oke_viewer";

-- class: contract
-- kind: drop-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
-- okm-allow OKM1511: The built-in search that wrote these statistics is removed; nothing reads them and they hold no app data.
drop table "oke"."oke_search_stats";

-- class: contract
-- kind: drop-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
-- okm-allow OKM1511: The built-in search that wrote these statistics is removed; nothing reads them and they hold no app data.
drop table "oke"."oke_search_planes";

-- class: contract
-- kind: drop-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
-- okm-allow OKM1511: The built-in search that wrote these statistics is removed; nothing reads them and they hold no app data.
drop table "oke"."oke_search_df";

-- class: expand
-- kind: create-search-language
-- action: ddl
-- lock: SHARE UPDATE EXCLUSIVE
create text search configuration "public"."oke_ar_en" (parser = pg_catalog."default");

-- class: expand
-- kind: create-search-language
-- action: ddl
-- lock: SHARE UPDATE EXCLUSIVE
alter text search configuration "public"."oke_ar_en" add mapping for asciiword, asciihword, hword_asciipart with "english_stem";

-- class: expand
-- kind: create-search-language
-- action: ddl
-- lock: SHARE UPDATE EXCLUSIVE
alter text search configuration "public"."oke_ar_en" add mapping for word, hword, hword_part with "arabic_stem";

-- class: expand
-- kind: create-search-language
-- action: ddl
-- lock: SHARE UPDATE EXCLUSIVE
alter text search configuration "public"."oke_ar_en" add mapping for numword, numhword, hword_numpart, email, url, host, url_path, file, sfloat, float, int, uint, version with "simple";

-- class: expand
-- kind: add-column
-- action: ddl
-- lock: ACCESS EXCLUSIVE
-- weight: rewrite
alter table "public"."tasks" add column "search" tsvector generated always as (((setweight(to_tsvector('oke_ar_en'::regconfig, COALESCE(identifier, ''::text)), 'A'::"char") || setweight(to_tsvector('oke_ar_en'::regconfig, COALESCE(title, ''::text)), 'A'::"char")) || setweight(to_tsvector('oke_ar_en'::regconfig, COALESCE(description, ''::text)), 'B'::"char"))) stored;

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE UPDATE EXCLUSIVE
-- transactional: false
create index concurrently "tasks_search_idx" on "public"."tasks" using gin ("search");

-- class: expand
-- kind: replace-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
-- behavior: change
create or replace function "oke"."oke_audit_record"() returns trigger language plpgsql volatile security definer set search_path to pg_catalog as $okm$declare
  pk pg_catalog.text[];
  ident pg_catalog.text[];
  tenant_column pg_catalog.text;
  omit pg_catalog.text[];
  redact pg_catalog.text[];
  mask pg_catalog.jsonb;
  ctx_principal pg_catalog.text;
  ctx_kind pg_catalog.text;
  ctx_actor pg_catalog.text;
  ctx_surface pg_catalog.text;
  ctx_request pg_catalog.text;
  ctx_tenant pg_catalog.text;
begin
  case tg_table_name
    when 'activity' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array['actor_email']::pg_catalog.text[];
    when 'comments' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array['author_email']::pg_catalog.text[];
    when 'custom_field_values' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'custom_fields' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'documents' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'file_objects' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'form_submissions' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'forms' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'goals' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array['owner_email']::pg_catalog.text[];
    when 'inbox' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'members' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array['email']::pg_catalog.text[];
    when 'project_updates' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array['author_email']::pg_catalog.text[];
    when 'projects' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array['lead_email']::pg_catalog.text[];
    when 'recurrence' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'sections' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'spaces' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'tags' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'task_assignees' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'task_dependencies' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'task_followers' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'task_tags' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array[]::pg_catalog.text[];
    when 'tasks' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array['search']::pg_catalog.text[];
      redact := array['creator_email']::pg_catalog.text[];
    when 'views' then
      pk := array['id']::pg_catalog.text[];
      ident := array['id']::pg_catalog.text[];
      tenant_column := null;
      omit := array[]::pg_catalog.text[];
      redact := array['owner_email']::pg_catalog.text[];
    else
      raise exception 'oke audit: no rule for table %, run oke migrate', tg_table_name;
  end case;
  select coalesce(pg_catalog.jsonb_object_agg(c, '[redacted]'::pg_catalog.text), '{}')
    into mask from pg_catalog.unnest(redact) c;
  ctx_principal := "public".okm_ctx_principal();
  ctx_kind := "public".okm_ctx_kind();
  ctx_actor := "public".okm_ctx_actor();
  ctx_surface := "public".okm_ctx_surface();
  ctx_request := "public".okm_ctx_request();
  ctx_tenant := nullif("public".okm_ctx() ->> 'tenant', '');
  if tg_op = 'INSERT' then
    insert into oke.oke_audit
      (tenant, principal, kind, actor, surface, request, login, table_name, op, row_key, changes)
    select coalesce(s.r ->> tenant_column, ctx_tenant), coalesce(ctx_principal, ''), ctx_kind, ctx_actor, ctx_surface, ctx_request,
      session_user::pg_catalog.text, tg_table_name::pg_catalog.text, 'insert',
      case when pg_catalog.cardinality(pk) = 1 then s.r ->> pk[1]
        else (select pg_catalog.jsonb_agg(s.r -> c.name order by c.i)::pg_catalog.text
              from pg_catalog.unnest(pk) with ordinality c(name, i)) end,
      (s.r - omit) || mask
    from (select pg_catalog.to_jsonb(x) as r from oke_new x) s;
  elsif tg_op = 'DELETE' then
    insert into oke.oke_audit
      (tenant, principal, kind, actor, surface, request, login, table_name, op, row_key, changes)
    select coalesce(s.r ->> tenant_column, ctx_tenant), coalesce(ctx_principal, ''), ctx_kind, ctx_actor, ctx_surface, ctx_request,
      session_user::pg_catalog.text, tg_table_name::pg_catalog.text, 'delete',
      case when pg_catalog.cardinality(pk) = 1 then s.r ->> pk[1]
        else (select pg_catalog.jsonb_agg(s.r -> c.name order by c.i)::pg_catalog.text
              from pg_catalog.unnest(pk) with ordinality c(name, i)) end,
      (s.r - omit) || mask
    from (select pg_catalog.to_jsonb(x) as r from oke_old x) s;
  else
    with o as (
      select s.r, pg_catalog.jsonb_build_array(s.r -> ident[1]) as k
      from (select pg_catalog.to_jsonb(x) as r from oke_old x) s
    ), n as (
      select s.r, pg_catalog.jsonb_build_array(s.r -> ident[1]) as k
      from (select pg_catalog.to_jsonb(x) as r from oke_new x) s
    ), p as (
      select o.r as o, n.r as n from o full join n on o.k = n.k
    )
    insert into oke.oke_audit
      (tenant, principal, kind, actor, surface, request, login, table_name, op, row_key, changes)
    select coalesce(p.n ->> tenant_column, p.o ->> tenant_column, ctx_tenant), coalesce(ctx_principal, ''), ctx_kind, ctx_actor, ctx_surface, ctx_request,
      session_user::pg_catalog.text, tg_table_name::pg_catalog.text,
      case when p.o is null then 'insert' when p.n is null then 'delete' else 'update' end,
      case when pg_catalog.cardinality(pk) = 1 then coalesce(p.n, p.o) ->> pk[1]
        else (select pg_catalog.jsonb_agg(coalesce(p.n, p.o) -> c.name order by c.i)::pg_catalog.text
              from pg_catalog.unnest(pk) with ordinality c(name, i)) end,
      case when p.o is null then (p.n - omit) || mask
        when p.n is null then (p.o - omit) || mask
        else d.changes end
    from p cross join lateral (
      select case when p.o is not null and p.n is not null then (
        select pg_catalog.jsonb_object_agg(e.key,
          case when e.key = any(redact) then pg_catalog.to_jsonb('[redacted]'::pg_catalog.text)
            else pg_catalog.jsonb_build_array(p.o -> e.key, e.value) end)
        from pg_catalog.jsonb_each(p.n) e
        where e.key <> all(omit) and (p.o -> e.key) is distinct from e.value
      ) end as changes
    ) d
    where p.o is null or p.n is null or d.changes is not null
    order by p.n is not null;
  end if;
  return null;
end$okm$;

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke execute on function "oke"."oke_audit_record"() from public;

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "public"."tasks" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("archived_at", "completed_at", "created_at", "creator_email", "description", "due_date", "estimate", "id", "identifier", "kind", "parent_id", "priority", "project_id", "role_needed", "search", "section_id", "space_id", "start_date", "status", "title", "updated_at") on table "public"."tasks" to "oke_viewer";
