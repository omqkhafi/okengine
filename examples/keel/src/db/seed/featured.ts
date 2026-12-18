/**
 * Featured Harbor GA story — ENG / DES / GTM, Aria–Eli, ENG-12 intake chain.
 * Row keys are the OKModel field names (camelCase).
 */

/** Seed origin — 2025-07-31T00:00:00.000Z (readable calendar anchor). */
const T0 = Date.parse("2025-07-31T00:00:00.000Z");

/** ISO-8601 instant for an epoch-ms seed timestamp. */
const iso = (ms: number): string => new Date(ms).toISOString();

/** Workspace spaces. */
export const FEATURED_SPACES = [
  { id: "space_eng", key: "ENG", name: "Engineering", color: "#2563eb", created_at: iso(T0) },
  { id: "space_des", key: "DES", name: "Design", color: "#db2777", created_at: iso(T0) },
  { id: "space_gtm", key: "GTM", name: "Go-to-market", color: "#059669", created_at: iso(T0) },
] as const;

/**
 * Featured workspace members — ten rungs, owner → guest.
 * Demo User and Member keep the Console invoke-as emails.
 */
export const FEATURED_MEMBERS = [
  {
    id: "mem_demo",
    space_id: "space_eng",
    name: "Demo User",
    email: "demo@example.com",
    role: "owner",
    created_at: iso(T0),
  },
  {
    id: "mem_admin",
    space_id: "space_eng",
    name: "Avery Cole",
    email: "admin@keel.dev",
    role: "admin",
    created_at: iso(T0),
  },
  {
    id: "mem_aria",
    space_id: "space_eng",
    name: "Aria Chen",
    email: "aria@keel.dev",
    role: "project_manager",
    created_at: iso(T0),
  },
  {
    id: "mem_lead",
    space_id: "space_eng",
    name: "Jules Hart",
    email: "jules@keel.dev",
    role: "lead",
    created_at: iso(T0),
  },
  {
    id: "mem_ben",
    space_id: "space_eng",
    name: "Ben Okonkwo",
    email: "ben@keel.dev",
    role: "developer",
    created_at: iso(T0),
  },
  {
    id: "mem_eli",
    space_id: "space_eng",
    name: "Eli Park",
    email: "eli@keel.dev",
    role: "contributor",
    created_at: iso(T0),
  },
  {
    id: "mem_cai",
    space_id: "space_des",
    name: "Cai Moreno",
    email: "cai@keel.dev",
    role: "member",
    created_at: iso(T0),
  },
  {
    id: "mem_member",
    space_id: "space_des",
    name: "Member",
    email: "member@example.com",
    role: "member",
    created_at: iso(T0),
  },
  {
    id: "mem_commenter",
    space_id: "space_gtm",
    name: "Kit Rowe",
    email: "kit@keel.dev",
    role: "commenter",
    created_at: iso(T0),
  },
  {
    id: "mem_dia",
    space_id: "space_gtm",
    name: "Dia Farouk",
    email: "dia@keel.dev",
    role: "guest",
    created_at: iso(T0),
  },
] as const;

/** Featured goal. */
export const FEATURED_GOALS = [
  {
    id: "goal_harbor",
    name: "Harbor GA",
    status: "at_risk",
    owner_email: "aria@keel.dev",
    target_date: "2026-09-30T00:00:00Z",
    created_at: iso(T0),
    updated_at: iso(T0),
  },
] as const;

/** Featured projects. */
export const FEATURED_PROJECTS = [
  {
    id: "proj_api",
    space_id: "space_eng",
    goal_id: "goal_harbor",
    name: "Harbor API",
    status: "started",
    lead_email: "ben@keel.dev",
    start_date: "2026-07-01T00:00:00Z",
    target_date: "2026-08-29T00:00:00Z",
    color: "#2563eb",
    created_at: iso(T0),
    updated_at: iso(T0),
  },
  {
    id: "proj_web",
    space_id: "space_eng",
    goal_id: "goal_harbor",
    name: "Harbor Web",
    status: "started",
    lead_email: "eli@keel.dev",
    start_date: "2026-07-08T00:00:00Z",
    target_date: "2026-09-12T00:00:00Z",
    color: "#7c3aed",
    created_at: iso(T0),
    updated_at: iso(T0),
  },
  {
    id: "proj_launch",
    space_id: "space_gtm",
    goal_id: "goal_harbor",
    name: "Launch checklist",
    status: "planned",
    lead_email: "aria@keel.dev",
    start_date: "2026-08-01T00:00:00Z",
    target_date: "2026-09-30T00:00:00Z",
    color: "#059669",
    created_at: iso(T0),
    updated_at: iso(T0),
  },
] as const;

const SECTIONS = ["Backlog", "Ready", "Doing", "Review", "Done"] as const;

/** Featured sections (board columns). */
export const FEATURED_SECTIONS = [
  ...SECTIONS.map((name, i) => ({
    id: `sec_api_${i}`,
    project_id: "proj_api",
    name,
    sort_order: i,
  })),
  ...SECTIONS.map((name, i) => ({
    id: `sec_web_${i}`,
    project_id: "proj_web",
    name,
    sort_order: i,
  })),
  ...SECTIONS.map((name, i) => ({
    id: `sec_launch_${i}`,
    project_id: "proj_launch",
    name,
    sort_order: i,
  })),
] as const;

/** Featured tags. */
export const FEATURED_TAGS = [
  { id: "tag_bug", name: "bug", group_name: "type" },
  { id: "tag_feature", name: "feature", group_name: "type" },
  { id: "tag_customer", name: "customer", group_name: "source" },
  { id: "tag_design", name: "design", group_name: "area" },
] as const;

function task(row: {
  id: string;
  identifier: string;
  title: string;
  description: string;
  kind?: string;
  priority: number;
  estimate?: number | null;
  status: string;
  space_id: string;
  project_id: string | null;
  section_id: string | null;
  parent_id?: string | null;
  due_date?: string | null;
  completed_at?: string | null;
  archived_at?: string | null;
  creator_email: string;
  role_needed?: string | null;
}) {
  return {
    kind: "task",
    estimate: null as number | null,
    parent_id: null as string | null,
    start_date: null as string | null,
    due_date: null as string | null,
    completed_at: null as string | null,
    archived_at: null as string | null,
    role_needed: null as string | null,
    created_at: iso(T0),
    updated_at: iso(T0),
    ...row,
  };
}

/** Featured tasks (ENG-12 intake + Harbor graph). */
export const FEATURED_TASKS = [
  task({
    id: "tsk_eng_12",
    identifier: "ENG-12",
    title: "SSO login fails",
    description: "Customer cannot sign in after rotating the claim code.",
    priority: 1,
    estimate: 5,
    status: "doing",
    space_id: "space_eng",
    project_id: "proj_api",
    section_id: "sec_api_2",
    due_date: "2026-08-08T00:00:00Z",
    creator_email: "aria@keel.dev",
    role_needed: "developer",
  }),
  task({
    id: "tsk_eng_13",
    identifier: "ENG-13",
    title: "Billing webhook",
    description: "Stripe → Harbor invoice settled.",
    priority: 2,
    estimate: 8,
    status: "doing",
    space_id: "space_eng",
    project_id: "proj_api",
    section_id: "sec_api_2",
    creator_email: "ben@keel.dev",
    role_needed: "developer",
  }),
  task({
    id: "tsk_eng_14",
    identifier: "ENG-14",
    title: "Checkout polish",
    description: "Blocked on billing webhook.",
    priority: 2,
    estimate: 5,
    status: "ready",
    space_id: "space_eng",
    project_id: "proj_web",
    section_id: "sec_web_1",
    creator_email: "eli@keel.dev",
    role_needed: "developer",
  }),
  task({
    id: "tsk_eng_10",
    identifier: "ENG-10",
    title: "API freeze",
    description: "No breaking changes after this date.",
    kind: "milestone",
    priority: 2,
    status: "ready",
    space_id: "space_eng",
    project_id: "proj_api",
    section_id: "sec_api_1",
    due_date: "2026-08-20T00:00:00Z",
    creator_email: "aria@keel.dev",
    role_needed: "project_manager",
  }),
  task({
    id: "tsk_eng_9",
    identifier: "ENG-9",
    title: "Weekly launch review",
    description: "Recurring PM + eng sync.",
    priority: 3,
    status: "todo",
    space_id: "space_gtm",
    project_id: "proj_launch",
    section_id: "sec_launch_1",
    creator_email: "aria@keel.dev",
    role_needed: "project_manager",
  }),
  task({
    id: "tsk_des_4",
    identifier: "DES-4",
    title: "RTL checkout labels",
    description: "ملاحظة التصميم — identifiers stay LTR.",
    priority: 3,
    estimate: 3,
    status: "todo",
    space_id: "space_des",
    project_id: "proj_web",
    section_id: "sec_web_1",
    due_date: "2026-08-10T00:00:00Z",
    creator_email: "cai@keel.dev",
  }),
  task({
    id: "tsk_eng_8",
    identifier: "ENG-8",
    title: "Replica lag banner",
    description: "Overdue — store browse showed stale rows.",
    priority: 1,
    estimate: 3,
    status: "todo",
    space_id: "space_eng",
    project_id: "proj_web",
    section_id: "sec_web_0",
    due_date: "2026-08-01T00:00:00Z",
    creator_email: "eli@keel.dev",
    role_needed: "developer",
  }),
] as const;

/** Featured assignees. */
export const FEATURED_ASSIGNEES = [
  { id: "asg_1", task_id: "tsk_eng_12", assignee_email: "ben@keel.dev" },
  { id: "asg_2", task_id: "tsk_eng_13", assignee_email: "ben@keel.dev" },
  { id: "asg_3", task_id: "tsk_eng_14", assignee_email: "eli@keel.dev" },
  { id: "asg_4", task_id: "tsk_eng_8", assignee_email: "eli@keel.dev" },
  { id: "asg_5", task_id: "tsk_eng_9", assignee_email: "aria@keel.dev" },
] as const;

/** Featured followers. */
export const FEATURED_FOLLOWERS = [
  { id: "fol_1", task_id: "tsk_eng_12", follower_email: "aria@keel.dev" },
  { id: "fol_2", task_id: "tsk_eng_13", follower_email: "aria@keel.dev" },
] as const;

/** Featured dependencies — checkout blocked by billing webhook. */
export const FEATURED_DEPS = [
  { id: "dep_1", task_id: "tsk_eng_13", blocks_task_id: "tsk_eng_14" },
] as const;

/** Featured task tags. */
export const FEATURED_TASK_TAGS = [
  { id: "tt_1", task_id: "tsk_eng_12", tag_id: "tag_bug" },
  { id: "tt_2", task_id: "tsk_eng_12", tag_id: "tag_customer" },
  { id: "tt_3", task_id: "tsk_eng_14", tag_id: "tag_feature" },
  { id: "tt_4", task_id: "tsk_des_4", tag_id: "tag_design" },
] as const;

/** Featured custom field. */
export const FEATURED_FIELDS = [
  { id: "cf_role", project_id: "proj_api", name: "Role needed", type: "role" },
] as const;

/** Featured custom field values. */
export const FEATURED_FIELD_VALUES = [
  { id: "cfv_1", task_id: "tsk_eng_12", field_id: "cf_role", value: "developer" },
] as const;

/** Featured comments. */
export const FEATURED_COMMENTS = [
  {
    id: "cmt_1",
    task_id: "tsk_eng_12",
    author_email: "aria@keel.dev",
    body: "Form intake — assign to a developer. @ben@keel.dev can you take this?",
    resolved_at: null as string | null,
    created_at: iso(T0),
  },
  {
    id: "cmt_2",
    task_id: "tsk_eng_12",
    author_email: "ben@keel.dev",
    body: "Repro'd — session cleared after claim rotate.",
    resolved_at: null,
    created_at: iso(T0 + 3_600_000),
  },
  {
    id: "cmt_3",
    task_id: "tsk_des_4",
    author_email: "cai@keel.dev",
    body: "ملاحظة التصميم — identifiers stay LTR inside RTL notes.",
    resolved_at: null,
    created_at: iso(T0),
  },
] as const;

/** Featured documents. */
export const FEATURED_DOCUMENTS = [
  {
    id: "doc_prd_api",
    title: "Harbor API PRD",
    body: "SSO + billing webhook before freeze.",
    parent_kind: "project",
    parent_id: "proj_api",
    created_at: iso(T0),
  },
  {
    id: "doc_spec_12",
    title: "ENG-12 implementation spec",
    body: "Claim rotate must keep the session cookie.",
    parent_kind: "task",
    parent_id: "tsk_eng_12",
    created_at: iso(T0),
  },
] as const;

/** Featured project updates. */
export const FEATURED_UPDATES = [
  {
    id: "upd_web_1",
    project_id: "proj_web",
    health: "at_risk",
    body: "Checkout polish blocked on billing webhook.",
    author_email: "eli@keel.dev",
    created_at: iso(T0),
  },
] as const;

/** Featured views. */
export const FEATURED_VIEWS = [
  {
    id: "view_web_board",
    project_id: "proj_web",
    name: "Web board",
    kind: "board",
    filters_json: "{}",
    owner_email: "aria@keel.dev",
    created_at: iso(T0),
  },
  {
    id: "view_api_list",
    project_id: "proj_api",
    name: "API list",
    kind: "list",
    filters_json: "{}",
    owner_email: "ben@keel.dev",
    created_at: iso(T0),
  },
  {
    id: "view_launch_tl",
    project_id: "proj_launch",
    name: "Launch timeline",
    kind: "timeline",
    filters_json: "{}",
    owner_email: "aria@keel.dev",
    created_at: iso(T0),
  },
] as const;

/** Featured form. */
export const FEATURED_FORMS = [
  {
    id: "form_customer",
    project_id: "proj_api",
    name: "Customer request",
    schema_json: '{"title":"string","body":"string"}',
    created_at: iso(T0),
  },
] as const;

/** Featured form submission → ENG-12. */
export const FEATURED_SUBMISSIONS = [
  {
    id: "sub_1",
    form_id: "form_customer",
    task_id: "tsk_eng_12",
    payload_json: '{"title":"SSO login fails"}',
    customer_name: "Harbor Logistics",
    created_at: iso(T0),
  },
] as const;

/** Featured inbox. */
export const FEATURED_INBOX = [
  {
    id: "inb_1",
    member_email: "aria@keel.dev",
    kind: "form-submitted",
    title: "Harbor Logistics",
    ref_id: "tsk_eng_12",
    read_at: null as string | null,
    created_at: iso(T0),
  },
  {
    id: "inb_2",
    member_email: "ben@keel.dev",
    kind: "task-assigned",
    title: "SSO login fails",
    ref_id: "tsk_eng_12",
    read_at: null,
    created_at: iso(T0),
  },
] as const;

/** Featured activity. */
export const FEATURED_ACTIVITY = [
  {
    id: "act_1",
    parent_kind: "task",
    parent_id: "tsk_eng_12",
    actor_email: "aria@keel.dev",
    kind: "created",
    body: "SSO login fails",
    created_at: iso(T0),
  },
] as const;

/** Featured recurrence. */
export const FEATURED_RECURRENCE = [
  { id: "rec_1", task_id: "tsk_eng_9", every: "7d", next_at: "2026-08-18T09:00:00Z" },
] as const;

/** Featured compose drafts. */
export const FEATURED_DRAFTS: ReadonlyArray<{
  key: string;
  value: unknown;
  ttl?: string;
}> = [
  {
    key: "ENG-12",
    value: { identifier: "ENG-12", title: "SSO login fails", expiresAt: "2026-08-14T01:00:00Z" },
    ttl: "2h",
  },
  {
    key: "ENG-14",
    value: { identifier: "ENG-14", title: "Checkout polish", expiresAt: "2026-08-14T01:10:00Z" },
    ttl: "45m",
  },
];

/** Featured due-date reminders. */
export const FEATURED_REMINDERS: ReadonlyArray<{
  key: string;
  value: unknown;
  ttl?: string;
}> = [
  {
    key: "ENG-8",
    value: { identifier: "ENG-8", until: "2026-08-15T12:00:00Z", reason: "overdue banner" },
    ttl: "12h",
  },
];

/** Featured outbound webhooks — Console `kv:webhooks` browse. */
export const FEATURED_WEBHOOKS: ReadonlyArray<{
  key: string;
  value: unknown;
  ttl?: string;
}> = [
  {
    key: "wh_billing",
    value: {
      url: "https://hooks.keel.dev/billing",
      events: ["invoice.settled", "task.created"],
    },
  },
  {
    key: "wh_slack",
    value: {
      url: "https://hooks.slack.com/services/T000/B000/KeelHarbor",
      events: ["task.overdue"],
    },
  },
];

/** 1×1 PNG so Files browse can preview a real image. */
export const SEED_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (ch) => ch.charCodeAt(0),
);

/** Featured file objects — one `keel` bucket, folders per job. */
export const FEATURED_FILES: ReadonlyArray<{
  key: string;
  original_name: string;
  data: string | Uint8Array;
}> = [
  { key: "attachments/tsk_eng_12/spec.pdf", original_name: "spec.pdf", data: "spec-bytes:ENG-12" },
  {
    key: "attachments/tsk_eng_12/screenshot.png",
    original_name: "screenshot.png",
    data: SEED_PNG,
  },
  {
    key: "documents/doc_prd_api/prd.md",
    original_name: "prd.md",
    data: "# Harbor API PRD\n\nSSO + billing webhook before freeze.\n",
  },
  {
    key: "documents/doc_spec_12/impl-spec.md",
    original_name: "impl-spec.md",
    data: "# ENG-12\n\nClaim rotate must keep the session cookie.\n",
  },
  { key: "avatars/mem_aria.png", original_name: "aria.png", data: SEED_PNG },
  { key: "avatars/mem_ben.png", original_name: "ben.png", data: SEED_PNG },
  {
    key: "projects/proj_api/brief.md",
    original_name: "brief.md",
    data: "# Harbor API\n\nLead: Ben. Target 2026-08-29.\n",
  },
  {
    key: "projects/proj_web/cover.png",
    original_name: "cover.png",
    data: SEED_PNG,
  },
  {
    key: "exports/harbor-ga.csv",
    original_name: "harbor-ga.csv",
    data: "identifier,title,status\nENG-12,SSO login fails,started\n",
  },
  {
    key: "forms/form_customer/intake.json",
    original_name: "intake.json",
    data: '{"title":"SSO login fails","body":"Form intake"}\n',
  },
];

/** Featured task index documents. */
export const FEATURED_INDEX: ReadonlyArray<{
  id: string;
  vector: readonly number[];
  meta: Record<string, unknown>;
}> = [
  {
    id: "tsk_eng_12",
    vector: [1, 0, 0],
    meta: { identifier: "ENG-12", title: "SSO login fails" },
  },
  {
    id: "tsk_eng_13",
    vector: [0, 1, 0],
    meta: { identifier: "ENG-13", title: "Billing webhook" },
  },
  {
    id: "tsk_des_4",
    vector: [0, 0, 1],
    meta: { identifier: "DES-4", title: "RTL checkout labels" },
  },
  {
    id: "tsk_eng_8",
    vector: [1, 1, 0],
    meta: { identifier: "ENG-8", title: "Replica lag banner" },
  },
];
