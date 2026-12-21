-- class: expand
-- name: init

-- class: expand
-- kind: create-sequence
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create sequence "public"."oke_cdc_outbox_seq_seq" as bigint start 1 increment 1;

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."activity" (
  "actor_email" text,
  "body" text not null,
  "created_at" timestamptz not null default now(),
  "id" text not null,
  "kind" text not null,
  "parent_id" text not null,
  "parent_kind" text not null,
  constraint "activity_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."comments" (
  "author_email" text,
  "body" text not null,
  "created_at" timestamptz not null default now(),
  "id" text not null,
  "resolved_at" timestamptz,
  "task_id" text not null,
  constraint "comments_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."custom_field_values" (
  "field_id" text not null,
  "id" text not null,
  "task_id" text not null,
  "value" text not null,
  constraint "custom_field_values_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."custom_fields" (
  "id" text not null,
  "name" text not null,
  "project_id" text not null,
  "type" text not null,
  constraint "custom_fields_pkey" primary key ("id")
);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."custom_field_values" add constraint "custom_field_values_field_id_custom_fields_id_fkey" foreign key ("field_id") references "public"."custom_fields" ("id") on delete cascade;

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."documents" (
  "body" text not null,
  "created_at" timestamptz not null default now(),
  "id" text not null,
  "parent_id" text not null,
  "parent_kind" text not null,
  "title" text not null,
  constraint "documents_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."file_objects" (
  "content_type" text not null,
  "id" text not null,
  "object_key" text not null,
  "original_name" text not null,
  "size_bytes" bigint not null,
  "store_ref" text not null,
  constraint "file_objects_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."form_submissions" (
  "created_at" timestamptz not null default now(),
  "customer_name" text not null,
  "form_id" text not null,
  "id" text not null,
  "payload_json" text not null,
  "task_id" text,
  constraint "form_submissions_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."forms" (
  "created_at" timestamptz not null default now(),
  "id" text not null,
  "name" text not null,
  "project_id" text not null,
  "schema_json" text not null default '{}',
  constraint "forms_pkey" primary key ("id")
);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."form_submissions" add constraint "form_submissions_form_id_forms_id_fkey" foreign key ("form_id") references "public"."forms" ("id") on delete cascade;

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."goals" (
  "created_at" timestamptz not null default now(),
  "id" text not null,
  "name" text not null,
  "owner_email" text,
  "status" text not null default 'active',
  "target_date" timestamptz,
  "updated_at" timestamptz not null default now(),
  constraint "goals_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."inbox" (
  "created_at" timestamptz not null default now(),
  "id" text not null,
  "kind" text not null,
  "member_email" text not null,
  "read_at" timestamptz,
  "ref_id" text not null,
  "title" text not null,
  constraint "inbox_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."members" (
  "created_at" timestamptz not null default now(),
  "email" text not null,
  "id" text not null,
  "name" text not null,
  "role" text not null,
  "space_id" text,
  constraint "members_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_agent_event" (
  "event" text not null,
  "event_name" text,
  "event_type" text,
  "run_id" text not null,
  "seq" integer not null,
  constraint "oke_agent_event_pkey" primary key ("run_id", "seq")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_agent_run" (
  "header" text not null,
  "run_id" text not null,
  "sweep_claim_at" bigint,
  constraint "oke_agent_run_pkey" primary key ("run_id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_cache_invalidations" (
  "created_at" bigint not null default ((extract(epoch from clock_timestamp()) * 1000)::bigint),
  "id" text not null,
  "origin" text not null,
  "resource" text not null,
  constraint "oke_cache_invalidations_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_cache_invalidations_created_at" on "public"."oke_cache_invalidations" ("created_at");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_cdc_outbox" (
  "after_data" jsonb,
  "before_data" jsonb,
  "claimed_at" bigint,
  "created_at" bigint not null,
  "delivered_at" bigint,
  "id" text not null,
  "mutation_id" text,
  "op" text not null,
  "seq" bigint not null default nextval('oke_cdc_outbox_seq_seq'::regclass),
  "table_name" text not null,
  constraint "oke_cdc_outbox_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_cdc_outbox_delivered_created_idx" on "public"."oke_cdc_outbox" ("created_at") where delivered_at IS NOT NULL;

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_cdc_outbox_pending_idx" on "public"."oke_cdc_outbox" ("seq") where delivered_at IS NULL;

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_channel_bounce" (
  "at" bigint not null,
  "medium" text not null,
  "subject" text not null,
  constraint "oke_channel_bounce_pkey" primary key ("subject", "medium")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_channel_consent" (
  "at" bigint not null,
  "medium" text not null,
  "subject" text not null,
  constraint "oke_channel_consent_pkey" primary key ("subject", "medium")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_channel_receipt" (
  "body" text not null,
  "id" text not null,
  "message_id" text,
  "updated_at" bigint not null default 0,
  constraint "oke_channel_receipt_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_channel_receipt_message_id_idx" on "public"."oke_channel_receipt" ("message_id");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_channel_receipt_updated_at_idx" on "public"."oke_channel_receipt" ("updated_at");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_crons" (
  "declared_cron" text,
  "declared_every" text,
  "dst_ambiguity" text,
  "effective_cron" text,
  "effective_every" text,
  "last_run_at" bigint,
  "lease_expires_at" bigint,
  "locked_by" text,
  "name" text not null,
  "next_run_at" bigint,
  "overridable" boolean not null default false,
  "override_cron" text,
  "override_every" text,
  "status" text not null,
  "timezone" text not null,
  constraint "oke_crons_pkey" primary key ("name")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_decision_candidates" (
  "body" text not null,
  "decision_id" text not null,
  constraint "oke_decision_candidates_pkey" primary key ("decision_id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_decision_drift" (
  "certified_at" bigint not null,
  "decision_id" text not null,
  "suspended" integer not null,
  constraint "oke_decision_drift_pkey" primary key ("decision_id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_decision_labels" (
  "at" bigint not null,
  "decision_id" text not null,
  "input" text,
  "locale" text,
  "loss" integer,
  "model" text,
  "propensity" double precision not null,
  "question" text not null,
  "raw" text,
  "review_id" text,
  "reviewer" text not null,
  "score" double precision,
  "tenant" text,
  "value" text not null
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_idempotency" (
  "claim_token" text not null,
  "created_at" bigint not null,
  "expires_at" bigint not null,
  "fingerprint" text not null,
  "flow" text not null,
  "key" text not null,
  "lease_expires_at" bigint not null,
  "principal" text not null,
  "response_body" text,
  "response_headers" text,
  "response_status" integer,
  "run_id" text,
  "status" text not null,
  "tenant" text not null default '',
  constraint "oke_idempotency_pkey" primary key ("tenant", "principal", "flow", "key")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_idempotency_expires" on "public"."oke_idempotency" ("expires_at");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_instances" (
  "env" text not null,
  "heartbeat_at" bigint not null,
  "id" text not null,
  "lease_expires_at" bigint not null,
  "pid" integer,
  "started_at" bigint not null,
  constraint "oke_instances_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_instances_lease" on "public"."oke_instances" ("lease_expires_at");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_journal_entries" (
  "at" bigint not null,
  "kind" text not null,
  "name" text,
  "resource" text,
  "run_id" text not null,
  "seq" bigint not null,
  "value" text,
  constraint "oke_journal_entries_pkey" primary key ("run_id", "seq")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_journal_runs" (
  "code_version" text,
  "created_at" bigint not null,
  "entries" text not null,
  "error" text,
  "flow" text not null,
  "id" text not null,
  "input" text,
  "lease_expires_at" bigint,
  "lease_token" bigint,
  "locked_by" text,
  "output" text,
  "status" text not null,
  "tenant" text,
  "updated_at" bigint not null,
  "wake_at" bigint,
  constraint "oke_journal_runs_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_journal_runs_lease" on "public"."oke_journal_runs" ("status", "lease_expires_at");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_journal_runs_wake" on "public"."oke_journal_runs" ("status", "wake_at");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_kv" (
  "expires_at" bigint,
  "key" text not null,
  "namespace" text not null,
  "updated_at" bigint not null,
  "value" jsonb not null,
  constraint "oke_kv_pkey" primary key ("namespace", "key")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_kv_expires" on "public"."oke_kv" ("expires_at") where expires_at IS NOT NULL;

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_runs" (
  "id" text not null,
  "payload" jsonb,
  constraint "oke_runs_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_search_df" (
  "df" bigint not null default 0,
  "table_name" text not null,
  "term" text not null,
  constraint "oke_search_df_pkey" primary key ("table_name", "term")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_search_planes" (
  "column_name" text not null,
  "dims" integer not null,
  "k" integer not null,
  "planes" bytea not null,
  "seed" text not null,
  "table_name" text not null,
  constraint "oke_search_planes_pkey" primary key ("table_name", "column_name")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_search_stats" (
  "avgdl" double precision not null default 0,
  "n" bigint not null default 0,
  "table_name" text not null,
  "updated_at" timestamptz not null default now(),
  constraint "oke_search_stats_pkey" primary key ("table_name")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_signal_messages" (
  "attempts" integer,
  "available_at" bigint,
  "created_at" bigint,
  "db_at" bigint,
  "delivered_to" text,
  "delivery" text,
  "failures" text,
  "id" text not null,
  "lease_expires_at" bigint,
  "locked_by" text,
  "ordering_key" text,
  "parent_run_id" text,
  "payload" text,
  "signal" text,
  "status" text,
  constraint "oke_signal_messages_pkey" primary key ("id")
);

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_signal_messages_delivery_db_at" on "public"."oke_signal_messages" ("signal", "delivery", "db_at");

-- class: expand
-- kind: create-index
-- action: ddl
-- lock: SHARE
create index "oke_signal_messages_live_created" on "public"."oke_signal_messages" ("signal", "delivery", "created_at");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."oke_signal_writes" (
  "key" text not null,
  "value" text,
  constraint "oke_signal_writes_pkey" primary key ("key")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."project_updates" (
  "author_email" text,
  "body" text not null,
  "created_at" timestamptz not null default now(),
  "health" text not null default 'on_track',
  "id" text not null,
  "project_id" text not null,
  constraint "project_updates_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."projects" (
  "color" text,
  "created_at" timestamptz not null default now(),
  "goal_id" text,
  "id" text not null,
  "lead_email" text,
  "name" text not null,
  "space_id" text not null,
  "start_date" timestamptz,
  "status" text not null default 'planned',
  "target_date" timestamptz,
  "updated_at" timestamptz not null default now(),
  constraint "projects_pkey" primary key ("id")
);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."custom_fields" add constraint "custom_fields_project_id_projects_id_fkey" foreign key ("project_id") references "public"."projects" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."forms" add constraint "forms_project_id_projects_id_fkey" foreign key ("project_id") references "public"."projects" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."project_updates" add constraint "project_updates_project_id_projects_id_fkey" foreign key ("project_id") references "public"."projects" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."projects" add constraint "projects_goal_id_goals_id_fkey" foreign key ("goal_id") references "public"."goals" ("id") on delete set null;

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."recurrence" (
  "every" text not null,
  "id" text not null,
  "next_at" timestamptz not null,
  "task_id" text not null,
  constraint "recurrence_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."sections" (
  "id" text not null,
  "name" text not null,
  "project_id" text not null,
  "sort_order" bigint not null default 0,
  constraint "sections_pkey" primary key ("id")
);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."sections" add constraint "sections_project_id_projects_id_fkey" foreign key ("project_id") references "public"."projects" ("id") on delete cascade;

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."spaces" (
  "color" text,
  "created_at" timestamptz not null default now(),
  "id" text not null,
  "key" text not null,
  "name" text not null,
  constraint "spaces_pkey" primary key ("id")
);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."members" add constraint "members_space_id_spaces_id_fkey" foreign key ("space_id") references "public"."spaces" ("id") on delete set null;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."projects" add constraint "projects_space_id_spaces_id_fkey" foreign key ("space_id") references "public"."spaces" ("id");

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."spaces" add constraint "spaces_key_key" unique ("key");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."tags" (
  "group_name" text,
  "id" text not null,
  "name" text not null,
  constraint "tags_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."task_assignees" (
  "assignee_email" text not null,
  "id" text not null,
  "task_id" text not null,
  constraint "task_assignees_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."task_dependencies" (
  "blocks_task_id" text not null,
  "id" text not null,
  "task_id" text not null,
  constraint "task_dependencies_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."task_followers" (
  "follower_email" text not null,
  "id" text not null,
  "task_id" text not null,
  constraint "task_followers_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."task_tags" (
  "id" text not null,
  "tag_id" text not null,
  "task_id" text not null,
  constraint "task_tags_pkey" primary key ("id")
);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."task_tags" add constraint "task_tags_tag_id_tags_id_fkey" foreign key ("tag_id") references "public"."tags" ("id") on delete cascade;

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."tasks" (
  "archived_at" timestamptz,
  "completed_at" timestamptz,
  "created_at" timestamptz not null default now(),
  "creator_email" text,
  "description" text,
  "due_date" timestamptz,
  "estimate" bigint,
  "id" text not null,
  "identifier" text not null,
  "kind" text not null,
  "parent_id" text,
  "priority" bigint not null,
  "project_id" text,
  "role_needed" text,
  "section_id" text,
  "space_id" text not null,
  "start_date" timestamptz,
  "status" text not null,
  "title" text not null,
  "updated_at" timestamptz not null default now(),
  constraint "tasks_pkey" primary key ("id")
);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."comments" add constraint "comments_task_id_tasks_id_fkey" foreign key ("task_id") references "public"."tasks" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."custom_field_values" add constraint "custom_field_values_task_id_tasks_id_fkey" foreign key ("task_id") references "public"."tasks" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."form_submissions" add constraint "form_submissions_task_id_tasks_id_fkey" foreign key ("task_id") references "public"."tasks" ("id") on delete set null;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."recurrence" add constraint "recurrence_task_id_tasks_id_fkey" foreign key ("task_id") references "public"."tasks" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."task_assignees" add constraint "task_assignees_task_id_tasks_id_fkey" foreign key ("task_id") references "public"."tasks" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."task_dependencies" add constraint "task_dependencies_blocks_task_id_tasks_id_fkey" foreign key ("blocks_task_id") references "public"."tasks" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."task_dependencies" add constraint "task_dependencies_task_id_tasks_id_fkey" foreign key ("task_id") references "public"."tasks" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."task_followers" add constraint "task_followers_task_id_tasks_id_fkey" foreign key ("task_id") references "public"."tasks" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."task_tags" add constraint "task_tags_task_id_tasks_id_fkey" foreign key ("task_id") references "public"."tasks" ("id") on delete cascade;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."tasks" add constraint "tasks_identifier_key" unique ("identifier");

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."tasks" add constraint "tasks_project_id_projects_id_fkey" foreign key ("project_id") references "public"."projects" ("id") on delete set null;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."tasks" add constraint "tasks_section_id_sections_id_fkey" foreign key ("section_id") references "public"."sections" ("id") on delete set null;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."tasks" add constraint "tasks_space_id_spaces_id_fkey" foreign key ("space_id") references "public"."spaces" ("id");

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."views" (
  "created_at" timestamptz not null default now(),
  "filters_json" text,
  "id" text not null,
  "kind" text not null,
  "name" text not null,
  "owner_email" text,
  "project_id" text not null,
  constraint "views_pkey" primary key ("id")
);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."views" add constraint "views_kind_check" check ((kind IN ('list', 'board', 'timeline', 'calendar')));

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."views" add constraint "views_project_id_projects_id_fkey" foreign key ("project_id") references "public"."projects" ("id") on delete cascade;

-- class: expand
-- kind: alter-sequence
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter sequence "public"."oke_cdc_outbox_seq_seq" owned by "public"."oke_cdc_outbox"."seq";
