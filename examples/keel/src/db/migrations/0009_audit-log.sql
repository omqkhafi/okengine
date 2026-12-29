-- class: contract
-- name: audit-log

-- class: expand
-- kind: create-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create schema if not exists "oke";

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "oke"."oke_audit" (
  "actor" text,
  "at" timestamptz not null default now(),
  "changes" jsonb not null,
  "id" bigint generated always as identity not null,
  "kind" text,
  "login" text not null,
  "op" text not null,
  "principal" text not null default ''::text,
  "request" text,
  "row_key" text not null,
  "surface" text,
  "table_name" text not null,
  "tenant" text,
  constraint "oke_audit_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_audit_at" on "oke"."oke_audit" ("at");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_audit_row" on "oke"."oke_audit" ("table_name", "row_key", "id");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_audit_tenant" on "oke"."oke_audit" ("tenant", "id");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."okm_session_keys" (
  "ikey" bytea not null,
  "kid" text not null,
  "okey" bytea not null,
  constraint "okm_session_keys_pkey" primary key ("kid")
);

-- class: expand
-- kind: create-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create schema if not exists "oke";

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "oke"."oke_audit_prune"() returns integer language plpgsql volatile security definer set search_path to pg_catalog as $okm$declare
  deleted pg_catalog.int4;
begin
  with doomed as (
    select id from oke.oke_audit
    where at < pg_catalog.now() - '13 months'::pg_catalog.interval
    order by at
    limit 10000
    for update skip locked
  )
  delete from oke.oke_audit a using doomed d where a.id = d.id;
  get diagnostics deleted = row_count;
  return deleted;
end$okm$;

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke execute on function "oke"."oke_audit_prune"() from public;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx"() returns jsonb language plpgsql stable parallel safe security definer set search_path to pg_catalog, pg_temp as $okm$declare
  raw pg_catalog.text := pg_catalog.current_setting('okm.ctx', true);
  good pg_catalog.bool;
  ctx pg_catalog.jsonb;
begin
  if raw is null or raw OPERATOR(pg_catalog.=) '' then
    return null;
  end if;
  select pg_catalog.encode(
           pg_catalog.sha256(k.okey OPERATOR(pg_catalog.||) pg_catalog.sha256(k.ikey OPERATOR(pg_catalog.||) pg_catalog.convert_to(pg_catalog.substr(raw, 83), 'UTF8'))),
           'hex') OPERATOR(pg_catalog.=) pg_catalog.substr(raw, 18, 64)
    into good
    from "public".okm_session_keys k
    where k.kid OPERATOR(pg_catalog.=) pg_catalog.substr(raw, 1, 16);
  if good is not true or pg_catalog.substr(raw, 17, 1) OPERATOR(pg_catalog.<>) '.' or pg_catalog.substr(raw, 82, 1) OPERATOR(pg_catalog.<>) '.' then
    raise exception 'okm: the session context was refused' using errcode = '42501', detail = case when good is not null or pg_catalog.substr(raw, 17, 1) OPERATOR(pg_catalog.<>) '.' or pg_catalog.substr(raw, 82, 1) OPERATOR(pg_catalog.<>) '.' then 'reason=signature' else 'reason=key' end;
  end if;
  ctx := pg_catalog.substr(raw, 83)::pg_catalog.jsonb;
  if (pg_catalog.abs(pg_catalog.date_part('epoch', pg_catalog.now()) OPERATOR(pg_catalog.*) 1000
        OPERATOR(pg_catalog.-) (ctx OPERATOR(pg_catalog.->>) 'ts')::pg_catalog.float8) OPERATOR(pg_catalog.<=) 30000) is not true then
    raise exception 'okm: the session context was refused' using errcode = '42501', detail = 'reason=stale';
  end if;
  return ctx;
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_actor"() returns text language plpgsql stable parallel safe security invoker as $okm$declare
  v pg_catalog.text := ("public".okm_ctx() OPERATOR(pg_catalog.->) 's') OPERATOR(pg_catalog.->>) 'actor';
begin
  if v OPERATOR(pg_catalog.=) '' then
    return null;
  end if;
  return v;
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_kind"() returns text language plpgsql stable parallel safe security invoker as $okm$declare
  v pg_catalog.text := ("public".okm_ctx() OPERATOR(pg_catalog.->) 's') OPERATOR(pg_catalog.->>) 'kind';
begin
  if v OPERATOR(pg_catalog.=) '' then
    return null;
  end if;
  return v;
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_principal"() returns text language plpgsql stable parallel safe security invoker as $okm$declare
  v pg_catalog.text := ("public".okm_ctx() OPERATOR(pg_catalog.->) 's') OPERATOR(pg_catalog.->>) 'principal';
begin
  if v OPERATOR(pg_catalog.=) '' then
    return null;
  end if;
  return v;
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_request"() returns text language plpgsql stable parallel safe security invoker as $okm$declare
  v pg_catalog.text := ("public".okm_ctx() OPERATOR(pg_catalog.->) 's') OPERATOR(pg_catalog.->>) 'request';
begin
  if v OPERATOR(pg_catalog.=) '' then
    return null;
  end if;
  return v;
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_scopes"() returns text[] language plpgsql stable parallel safe security invoker as $okm$declare
  items pg_catalog.jsonb := ("public".okm_ctx() OPERATOR(pg_catalog.->) 's') OPERATOR(pg_catalog.->) 'scopes';
begin
  if pg_catalog.jsonb_typeof(items) OPERATOR(pg_catalog.=) 'array' then
    return array(select pg_catalog.jsonb_array_elements_text(items));
  end if;
  return array[]::pg_catalog.text[];
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_surface"() returns text language plpgsql stable parallel safe security invoker as $okm$declare
  v pg_catalog.text := ("public".okm_ctx() OPERATOR(pg_catalog.->) 's') OPERATOR(pg_catalog.->>) 'surface';
begin
  if v OPERATOR(pg_catalog.=) '' then
    return null;
  end if;
  return v;
end;$okm$;

-- class: expand
-- kind: create-schema
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create schema if not exists "oke";

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "oke"."oke_audit_record"() returns trigger language plpgsql volatile security definer set search_path to pg_catalog as $okm$declare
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
      omit := array[]::pg_catalog.text[];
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

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."activity" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."comments" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."custom_field_values" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."custom_fields" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."documents" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."file_objects" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."form_submissions" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."forms" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."goals" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."inbox" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."members" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."project_updates" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."projects" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."recurrence" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."sections" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."spaces" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."tags" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."task_assignees" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."task_dependencies" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."task_followers" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."task_tags" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."tasks" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_delete" after delete on "public"."views" referencing old table as "oke_old" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."activity" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."comments" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."custom_field_values" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."custom_fields" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."documents" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."file_objects" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."form_submissions" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."forms" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."goals" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."inbox" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."members" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."project_updates" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."projects" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."recurrence" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."sections" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."spaces" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."tags" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."task_assignees" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."task_dependencies" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."task_followers" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."task_tags" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."tasks" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_insert" after insert on "public"."views" referencing new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."activity" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."comments" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."custom_field_values" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."custom_fields" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."documents" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."file_objects" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."form_submissions" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."forms" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."goals" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."inbox" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."members" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."project_updates" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."projects" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."recurrence" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."sections" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."spaces" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."tags" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."task_assignees" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."task_dependencies" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."task_followers" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."task_tags" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."tasks" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: create-trigger
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create trigger "oke_audit_update" after update on "public"."views" referencing old table as "oke_old" new table as "oke_new" for each statement execute function "oke"."oke_audit_record"();

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "oke"."oke_audit_prune"() to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "oke"."oke_audit_record"() to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx"() to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx"() to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_actor"() to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_actor"() to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_kind"() to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_kind"() to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_principal"() to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_principal"() to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_request"() to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_request"() to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_scopes"() to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_scopes"() to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_surface"() to "oke_app";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant execute on function "public"."okm_ctx_surface"() to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "oke"."oke_audit" to "oke_viewer";
