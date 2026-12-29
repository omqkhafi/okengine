-- class: contract
-- name: viewer-login

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant usage on schema "public" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."activity" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."comments" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."custom_field_values" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."custom_fields" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."documents" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."file_objects" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."form_submissions" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."forms" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."goals" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."inbox" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."members" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_agent_event" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_agent_run" to "oke_viewer";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "public"."oke_channel_bounce" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("at", "medium") on table "public"."oke_channel_bounce" to "oke_viewer";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "public"."oke_channel_consent" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("at", "medium") on table "public"."oke_channel_consent" to "oke_viewer";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "public"."oke_channel_receipt" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("id", "message_id", "updated_at") on table "public"."oke_channel_receipt" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_crons" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_decision_candidates" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_decision_drift" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_decision_labels" to "oke_viewer";

-- class: contract
-- kind: revoke
-- action: ddl
-- lock: ACCESS EXCLUSIVE
revoke select on table "public"."oke_idempotency" from "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select ("claim_token", "created_at", "expires_at", "fingerprint", "flow", "key", "lease_expires_at", "principal", "response_status", "run_id", "status", "tenant") on table "public"."oke_idempotency" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_instances" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_journal_entries" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_journal_runs" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_kv" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_runs" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_search_df" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_search_planes" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_search_stats" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_signal_messages" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."oke_signal_writes" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."project_updates" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."projects" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."recurrence" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."sections" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."spaces" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."tags" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."task_assignees" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."task_dependencies" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."task_followers" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."task_tags" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."tasks" to "oke_viewer";

-- class: expand
-- kind: grant
-- action: ddl
-- lock: ACCESS EXCLUSIVE
grant select on table "public"."views" to "oke_viewer";
