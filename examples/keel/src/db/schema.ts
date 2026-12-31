/**
 * Keel's OKModel schema — the 23 workspace tables plus the engine's own (core, auth, vault and Console).
 *
 * `okmodel.config.ts` points `okm` here. Field keys are camelCase (`spaceId`);
 * `casing: "snake"` writes the SQL columns as `space_id`. The engine tables are
 * global engine state, so the schema carries column tenancy for them; Keel
 * itself is one workspace, so its own tables are `global()`.
 *
 * `audit()` records who changed a row of each Keel table, with no code in a flow.
 * It needs the signed session, so the app needs `OKE_CONTEXT_KEY`.
 */
import { audit } from "okengine/audit";
import { arabicEnglish } from "okengine/search";
import { okeSession } from "okengine/session-context";
import { okeAuthTables, okeConsoleTables, okeTables, okeVaultTables } from "okengine/tables";
import { schema } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

import { activity } from "./tables/activity.ts";
import { comments } from "./tables/comments.ts";
import { custom_field_values } from "./tables/custom_field_values.ts";
import { custom_fields } from "./tables/custom_fields.ts";
import { documents } from "./tables/documents.ts";
import { file_objects } from "./tables/file_objects.ts";
import { form_submissions } from "./tables/form_submissions.ts";
import { forms } from "./tables/forms.ts";
import { goals } from "./tables/goals.ts";
import { inbox } from "./tables/inbox.ts";
import { members } from "./tables/members.ts";
import { project_updates } from "./tables/project_updates.ts";
import { projects } from "./tables/projects.ts";
import { recurrence } from "./tables/recurrence.ts";
import { sections } from "./tables/sections.ts";
import { spaces } from "./tables/spaces.ts";
import { tags } from "./tables/tags.ts";
import { task_assignees } from "./tables/task_assignees.ts";
import { task_dependencies } from "./tables/task_dependencies.ts";
import { task_followers } from "./tables/task_followers.ts";
import { task_tags } from "./tables/task_tags.ts";
import { tasks } from "./tables/tasks.ts";
import { views } from "./tables/views.ts";

/** The table definitions, for `table.filters(spec).parse` in a flow. */
export {
  activity,
  comments,
  custom_field_values,
  custom_fields,
  documents,
  file_objects,
  form_submissions,
  forms,
  goals,
  inbox,
  members,
  project_updates,
  projects,
  recurrence,
  sections,
  spaces,
  tags,
  task_assignees,
  task_dependencies,
  task_followers,
  task_tags,
  tasks,
  views,
};

/** Who the work runs as, signed into every transaction. The audit log reads it. */
export const session = okeSession({
  keys: [process.env.OKE_CONTEXT_KEY, process.env.OKE_CONTEXT_KEY_PREVIOUS],
});

/** Keel's own tables, all of them recorded. */
const tables = [
  activity,
  comments,
  custom_field_values,
  custom_fields,
  documents,
  file_objects,
  form_submissions,
  forms,
  goals,
  inbox,
  members,
  project_updates,
  projects,
  recurrence,
  sections,
  spaces,
  tags,
  task_assignees,
  task_dependencies,
  task_followers,
  task_tags,
  tasks,
  views,
];

const trail = audit(session, tables);

export const appSchema = schema({
  casing: "snake",
  defaults: { bigint: "number" },
  tables: [
    ...okeTables,
    ...okeAuthTables,
    // The built-in vault (`drivers.vault.dev` in `oke.config.ts`).
    ...okeVaultTables,
    // The Console's operators and sessions, in schema `oke_console`.
    ...okeConsoleTables,
    ...trail.tables,
    ...tables,
  ],
  searchLanguages: [arabicEnglish],
  functions: trail.functions,
  triggers: trail.triggers,
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  session,
});

export default appSchema;
