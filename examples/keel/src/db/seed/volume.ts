/**
 * Deterministic high-volume tail — Console-scale Store browse.
 */

import {
  FEATURED_ACTIVITY,
  FEATURED_ASSIGNEES,
  FEATURED_COMMENTS,
  FEATURED_DEPS,
  FEATURED_DOCUMENTS,
  FEATURED_DRAFTS,
  FEATURED_FIELDS,
  FEATURED_FIELD_VALUES,
  FEATURED_FILES,
  FEATURED_FOLLOWERS,
  FEATURED_FORMS,
  FEATURED_GOALS,
  FEATURED_INBOX,
  FEATURED_INDEX,
  FEATURED_MEMBERS,
  FEATURED_PROJECTS,
  FEATURED_RECURRENCE,
  FEATURED_REMINDERS,
  FEATURED_SECTIONS,
  FEATURED_SPACES,
  FEATURED_SUBMISSIONS,
  FEATURED_TAGS,
  FEATURED_TASKS,
  FEATURED_TASK_TAGS,
  FEATURED_UPDATES,
  FEATURED_VIEWS,
  FEATURED_WEBHOOKS,
} from "./featured.ts";

/** Extra generated volume on top of the featured Harbor story. */
export const GENERATED = {
  members: 12,
  projects: 8,
  sections: 24,
  tasks: 500,
  assignees: 420,
  followers: 80,
  deps: 50,
  taskTags: 400,
  comments: 220,
  documents: 20,
  submissions: 30,
  activity: 80,
  inbox: 40,
  views: 8,
  kvKeys: 40,
  files: 24,
  index: 44,
} as const;

/** Seed origin — 2025-07-31T00:00:00.000Z (readable calendar anchor). */
const T0 = Date.parse("2025-07-31T00:00:00.000Z");

/** ISO-8601 instant for an epoch-ms seed timestamp. */
const iso = (ms: number): string => new Date(ms).toISOString();

/** Task row matching the `tasks` table. */
export type SeedTaskRow = {
  id: string;
  identifier: string;
  title: string;
  description: string;
  kind: string;
  priority: number;
  estimate: number | null;
  status: string;
  space_id: string;
  project_id: string | null;
  section_id: string | null;
  parent_id: string | null;
  start_date: string | null;
  due_date: string | null;
  completed_at: string | null;
  archived_at: string | null;
  creator_email: string;
  role_needed: string | null;
  created_at: string;
  updated_at: string;
};

/** KV entry for drafts or reminders. */
export type SeedKvEntry = {
  key: string;
  value: unknown;
  ttl?: string;
};

/** File object + bucket payload. */
export type SeedFileEntry = {
  key: string;
  original_name: string;
  data: string;
};

/** Vector index document (tasks, documents, comments, or projects). */
export type SeedIndexEntry = {
  id: string;
  vector: readonly number[];
  meta: Record<string, unknown>;
};

/**
 * Deterministic PRNG so volume seed is stable across boots/tests.
 *
 * @param seed - 32-bit seed
 */
function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

const TASK_TITLES = [
  "Fix flaky checkout hover",
  "Form intake persist",
  "Goal rollup copy",
  "Board column reorder",
  "Overdue banner on support tasks",
  "Subtask auto-complete parent",
  "Mention reply locale",
  "Draft TTL sweep",
  "Project health update",
  "Custom field for role",
  "Replica lag chip",
  "Index stale after rename",
  "Customer request attach",
  "Milestone progress rollup",
  "Inbox live comment",
  "Ask intake from Slack",
] as const;

const COMMENT_BODIES = [
  "Ship it — matches the spec.",
  "Need a screenshot before we accept.",
  "Moved to the next section.",
  "Blocked on the API freeze.",
  "ملاحظة المراجعة — keep identifiers LTR.",
  "Assignee swapped after intake.",
] as const;

const EXTRA_PEOPLE = [
  { id: "nora", name: "Nora Singh", space_id: "space_eng", role: "developer" },
  { id: "omar", name: "Omar Haddad", space_id: "space_eng", role: "developer" },
  { id: "priya", name: "Priya Shah", space_id: "space_eng", role: "project_manager" },
  { id: "quin", name: "Quin Walsh", space_id: "space_eng", role: "developer" },
  { id: "rosa", name: "Rosa Alvarez", space_id: "space_eng", role: "member" },
  { id: "samir", name: "Samir Cole", space_id: "space_eng", role: "developer" },
  { id: "tess", name: "Tess Nguyen", space_id: "space_eng", role: "member" },
  { id: "uma", name: "Uma Berg", space_id: "space_des", role: "member" },
  { id: "vik", name: "Vik Noor", space_id: "space_des", role: "member" },
  { id: "wen", name: "Wen Li", space_id: "space_des", role: "developer" },
  { id: "yael", name: "Yael Cohen", space_id: "space_gtm", role: "project_manager" },
  { id: "zio", name: "Zio Hart", space_id: "space_gtm", role: "guest" },
] as const;

const STATUSES = ["todo", "ready", "doing", "review", "done"] as const;
const ESTIMATES = [1, 2, 3, 5, 8, 13, null] as const;
const TAG_IDS = ["tag_bug", "tag_feature", "tag_customer", "tag_design"] as const;
const ROLES = ["developer", "project_manager", null] as const;

/**
 * Build the high-volume tail so Store browse looks like a live workspace.
 */
export function generateKeelVolume(): {
  readonly members: ReadonlyArray<{
    id: string;
    space_id: string;
    name: string;
    email: string;
    role: string;
    created_at: string;
  }>;
  readonly projects: ReadonlyArray<{
    id: string;
    space_id: string;
    goal_id: string;
    name: string;
    status: string;
    lead_email: string;
    start_date: string | null;
    target_date: string;
    color: string | null;
    created_at: string;
    updated_at: string;
  }>;
  readonly sections: ReadonlyArray<{
    id: string;
    project_id: string;
    name: string;
    sort_order: number;
  }>;
  readonly tasks: readonly SeedTaskRow[];
  readonly assignees: ReadonlyArray<{ id: string; task_id: string; assignee_email: string }>;
  readonly followers: ReadonlyArray<{ id: string; task_id: string; follower_email: string }>;
  readonly deps: ReadonlyArray<{ id: string; task_id: string; blocks_task_id: string }>;
  readonly taskTags: ReadonlyArray<{ id: string; task_id: string; tag_id: string }>;
  readonly comments: ReadonlyArray<{
    id: string;
    task_id: string;
    author_email: string;
    body: string;
    resolved_at: string | null;
    created_at: string;
  }>;
  readonly documents: ReadonlyArray<{
    id: string;
    title: string;
    body: string;
    parent_kind: string;
    parent_id: string;
    created_at: string;
  }>;
  readonly submissions: ReadonlyArray<{
    id: string;
    form_id: string;
    task_id: string;
    payload_json: string;
    customer_name: string;
    created_at: string;
  }>;
  readonly activity: ReadonlyArray<{
    id: string;
    parent_kind: string;
    parent_id: string;
    actor_email: string;
    kind: string;
    body: string;
    created_at: string;
  }>;
  readonly inbox: ReadonlyArray<{
    id: string;
    member_email: string;
    kind: string;
    title: string;
    ref_id: string;
    read_at: string | null;
    created_at: string;
  }>;
  readonly views: ReadonlyArray<{
    id: string;
    project_id: string;
    name: string;
    kind: string;
    filters_json: string;
    owner_email: string;
    created_at: string;
  }>;
  readonly drafts: readonly SeedKvEntry[];
  readonly reminders: readonly SeedKvEntry[];
  readonly files: readonly SeedFileEntry[];
  readonly index: readonly SeedIndexEntry[];
} {
  const rand = mulberry32(0x6ee1_5eed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

  const members = EXTRA_PEOPLE.map((p) => ({
    id: `mem_${p.id}`,
    space_id: p.space_id,
    name: p.name,
    email: `${p.id}@keel.dev`,
    role: p.role,
    created_at: iso(T0),
  }));
  const emails = [...FEATURED_MEMBERS.map((m) => m.email), ...members.map((m) => m.email)];

  const projects = Array.from({ length: GENERATED.projects }, (_, i) => ({
    id: `proj_g_${String(i + 1).padStart(2, "0")}`,
    space_id: pick(["space_eng", "space_des", "space_gtm"] as const),
    goal_id: "goal_harbor",
    name: `${pick(["Inbox", "Agents", "Replay", "Access", "Vault", "Clock", "Forms", "Views"])} ${i + 1}`,
    status: pick(["backlog", "started", "completed"]),
    lead_email: pick(emails),
    start_date: null as string | null,
    target_date: `2026-0${(i % 9) + 1}-15T00:00:00Z`,
    color: null as string | null,
    created_at: iso(T0),
    updated_at: iso(T0),
  }));
  const projectIds = ["proj_api", "proj_web", "proj_launch", ...projects.map((p) => p.id), null];

  const sectionNames = ["Backlog", "Ready", "Doing"] as const;
  const sections = Array.from({ length: GENERATED.sections }, (_, i) => ({
    id: `sec_g_${i}`,
    project_id: projects[i % projects.length]!.id,
    name: sectionNames[i % sectionNames.length]!,
    sort_order: i % 3,
  }));
  const sectionIds = ["sec_api_0", "sec_api_2", "sec_web_1", ...sections.map((s) => s.id), null];

  const tasks: SeedTaskRow[] = [];
  for (let i = 0; i < GENERATED.tasks; i += 1) {
    const roll = rand();
    const team = roll < 0.72 ? ("ENG" as const) : roll < 0.9 ? ("DES" as const) : ("GTM" as const);
    const n = 200 + i;
    const identifier = `${team}-${n}`;
    const title = `${pick(TASK_TITLES)} (${identifier})`;
    const rtl = rand() < 0.06;
    const isSub = i > 8 && rand() < 0.08;
    tasks.push({
      id: `tsk_${team.toLowerCase()}_${n}`,
      identifier,
      title,
      description: rtl
        ? `ملاحظة ${identifier} — ${title}`
        : `${title} filed from the lived-in keel backlog.`,
      kind: isSub ? "subtask" : rand() < 0.04 ? "milestone" : "task",
      priority: Math.floor(rand() * 5),
      estimate: pick(ESTIMATES),
      status: pick(STATUSES),
      space_id: team === "ENG" ? "space_eng" : team === "DES" ? "space_des" : "space_gtm",
      project_id: pick(projectIds),
      section_id: pick(sectionIds),
      parent_id: isSub ? (tasks[i - 1 - Math.floor(rand() * 4)]?.id ?? null) : null,
      start_date: null,
      due_date:
        rand() < 0.35
          ? `2026-08-${String(1 + Math.floor(rand() * 28)).padStart(2, "0")}T00:00:00Z`
          : null,
      completed_at: rand() < 0.12 ? "2026-08-01T00:00:00Z" : null,
      archived_at: rand() < 0.04 ? "2026-08-01T00:00:00Z" : null,
      creator_email: pick(emails),
      role_needed: pick(ROLES),
      created_at: iso(T0 + i * 1000),
      updated_at: iso(T0 + i * 1000),
    });
  }

  const assignees: Array<{ id: string; task_id: string; assignee_email: string }> = [];
  for (let i = 0; i < GENERATED.assignees; i += 1) {
    assignees.push({
      id: `asg_g_${i}`,
      task_id: tasks[i % tasks.length]!.id,
      assignee_email: pick(emails),
    });
  }

  const followers: Array<{ id: string; task_id: string; follower_email: string }> = [];
  for (let i = 0; i < GENERATED.followers; i += 1) {
    followers.push({
      id: `fol_g_${i}`,
      task_id: tasks[i % tasks.length]!.id,
      follower_email: pick(emails),
    });
  }

  const deps: Array<{ id: string; task_id: string; blocks_task_id: string }> = [];
  for (let i = 0; i < GENERATED.deps; i += 1) {
    const a = tasks[i]!;
    const b = tasks[i + 3] ?? tasks[0]!;
    if (a.id === b.id) continue;
    deps.push({ id: `dep_g_${i}`, task_id: a.id, blocks_task_id: b.id });
  }

  const taskTags: Array<{ id: string; task_id: string; tag_id: string }> = [];
  for (let i = 0; i < GENERATED.taskTags; i += 1) {
    taskTags.push({
      id: `tt_g_${i}`,
      task_id: tasks[i % tasks.length]!.id,
      tag_id: pick(TAG_IDS),
    });
  }

  const comments: Array<{
    id: string;
    task_id: string;
    author_email: string;
    body: string;
    resolved_at: string | null;
    created_at: string;
  }> = [];
  for (let i = 0; i < GENERATED.comments; i += 1) {
    const issue = tasks[Math.floor(rand() * tasks.length)]!;
    comments.push({
      id: `cmt_g_${i}`,
      task_id: issue.id,
      author_email: pick(emails),
      body: pick(COMMENT_BODIES),
      resolved_at: null,
      created_at: iso(T0 + i),
    });
  }

  const documents = Array.from({ length: GENERATED.documents }, (_, i) => {
    const issue = tasks[i]!;
    return {
      id: `doc_g_${i}`,
      title: `Notes ${issue.identifier}`,
      body: `Working notes for ${issue.title}.`,
      parent_kind: "task",
      parent_id: issue.id,
      created_at: iso(T0),
    };
  });

  const customers = ["Harbor Logistics", "Atlas Labs", "Nova Retail", "Delta Health"];
  const submissions = Array.from({ length: GENERATED.submissions }, (_, i) => {
    const issue = tasks[tasks.length - 1 - i]!;
    return {
      id: `sub_g_${i}`,
      form_id: "form_customer",
      task_id: issue.id,
      payload_json: JSON.stringify({ title: issue.title }),
      customer_name: pick(customers),
      created_at: iso(T0),
    };
  });

  const activity = Array.from({ length: GENERATED.activity }, (_, i) => {
    const issue = tasks[i]!;
    return {
      id: `act_g_${i}`,
      parent_kind: "task",
      parent_id: issue.id,
      actor_email: pick(emails),
      kind: "created",
      body: issue.title,
      created_at: iso(T0),
    };
  });

  const inbox = Array.from({ length: GENERATED.inbox }, (_, i) => {
    const issue = tasks[i]!;
    return {
      id: `inb_g_${i}`,
      member_email: pick(emails),
      kind: "task-assigned",
      title: issue.title,
      ref_id: issue.id,
      read_at: null as string | null,
      created_at: iso(T0),
    };
  });

  const views = Array.from({ length: GENERATED.views }, (_, i) => ({
    id: `view_g_${i}`,
    project_id: projects[i % projects.length]!.id,
    name: `View ${i + 1}`,
    kind: pick(["list", "board", "timeline", "calendar"] as const),
    filters_json: "{}",
    owner_email: pick(emails),
    created_at: iso(T0),
  }));

  const drafts: SeedKvEntry[] = [];
  const reminders: SeedKvEntry[] = [];
  const ttls = ["30m", "2h", "12h", "1d"] as const;
  for (let i = 0; i < GENERATED.kvKeys; i += 1) {
    const issue = tasks[i]!;
    const entry: SeedKvEntry = {
      key: issue.identifier,
      value: {
        identifier: issue.identifier,
        title: issue.title,
        expiresAt: "2026-08-14T02:00:00Z",
      },
      ...(i % 5 === 0 ? {} : { ttl: ttls[i % ttls.length] }),
    };
    if (i % 7 === 0) reminders.push(entry);
    else drafts.push(entry);
  }

  const files = Array.from({ length: GENERATED.files }, (_, i) => {
    const issue = tasks[i]!;
    const member = members[i % members.length]!;
    const project = projects[i % projects.length]!;
    const document = documents[i % documents.length]!;
    switch (i % 6) {
      case 1:
        return {
          key: `documents/${document.id}/notes-${i}.md`,
          original_name: `notes-${i}.md`,
          data: `# ${document.title}\n\n${document.body}\n`,
        };
      case 2:
        return {
          key: `avatars/${member.id}/photo-${i}.txt`,
          original_name: `photo-${i}.txt`,
          data: `avatar:${member.email}`,
        };
      case 3:
        return {
          key: `projects/${project.id}/asset-${i}.md`,
          original_name: `asset-${i}.md`,
          data: `# ${project.name}\n\nStatus ${project.status}.\n`,
        };
      case 4:
        return {
          key: `exports/${issue.identifier}.csv`,
          original_name: `${issue.identifier}.csv`,
          data: `identifier,title\n${issue.identifier},${issue.title}\n`,
        };
      case 5:
        return {
          key: `forms/form_customer/sub-${i}.json`,
          original_name: `sub-${i}.json`,
          data: `{"title":${JSON.stringify(issue.title)}}\n`,
        };
      default:
        return {
          key: `attachments/${issue.id}/note-${i}.txt`,
          original_name: `note-${i}.txt`,
          data: `bytes:${issue.identifier}`,
        };
    }
  });

  const index = Array.from({ length: GENERATED.index }, (_, i) => {
    const issue = tasks[i]!;
    const a = i % 3 === 0 ? 1 : 0;
    const b = i % 3 === 1 ? 1 : 0;
    const c = i % 3 === 2 ? 1 : 0;
    return {
      id: issue.id,
      vector: [a, b, c] as const,
      meta: { identifier: issue.identifier, title: issue.title },
    };
  });

  return {
    members,
    projects,
    sections,
    tasks,
    assignees,
    followers,
    deps,
    taskTags,
    comments,
    documents,
    submissions,
    activity,
    inbox,
    views,
    drafts,
    reminders,
    files,
    index,
  };
}

/** Generated volume rows. */
export const KEEL_VOLUME = generateKeelVolume();

/** Seeded facet / table counts (verifiable in tests). */
export const KEEL_SEED_COUNTS = {
  spaces: FEATURED_SPACES.length,
  members: FEATURED_MEMBERS.length + KEEL_VOLUME.members.length,
  goals: FEATURED_GOALS.length,
  projects: FEATURED_PROJECTS.length + KEEL_VOLUME.projects.length,
  sections: FEATURED_SECTIONS.length + KEEL_VOLUME.sections.length,
  tags: FEATURED_TAGS.length,
  tasks: FEATURED_TASKS.length + KEEL_VOLUME.tasks.length,
  assignees: FEATURED_ASSIGNEES.length + KEEL_VOLUME.assignees.length,
  followers: FEATURED_FOLLOWERS.length + KEEL_VOLUME.followers.length,
  deps: FEATURED_DEPS.length + KEEL_VOLUME.deps.length,
  taskTags: FEATURED_TASK_TAGS.length + KEEL_VOLUME.taskTags.length,
  fields: FEATURED_FIELDS.length,
  fieldValues: FEATURED_FIELD_VALUES.length,
  comments: FEATURED_COMMENTS.length + KEEL_VOLUME.comments.length,
  documents: FEATURED_DOCUMENTS.length + KEEL_VOLUME.documents.length,
  updates: FEATURED_UPDATES.length,
  views: FEATURED_VIEWS.length + KEEL_VOLUME.views.length,
  forms: FEATURED_FORMS.length,
  submissions: FEATURED_SUBMISSIONS.length + KEEL_VOLUME.submissions.length,
  inbox: FEATURED_INBOX.length + KEEL_VOLUME.inbox.length,
  activity: FEATURED_ACTIVITY.length + KEEL_VOLUME.activity.length,
  recurrence: FEATURED_RECURRENCE.length,
  fileObjects: FEATURED_FILES.length + KEEL_VOLUME.files.length,
  drafts: FEATURED_DRAFTS.length + KEEL_VOLUME.drafts.length,
  reminders: FEATURED_REMINDERS.length + KEEL_VOLUME.reminders.length,
  viewPrefs: FEATURED_VIEWS.length + KEEL_VOLUME.views.length,
  webhooks: FEATURED_WEBHOOKS.length,
  index: FEATURED_INDEX.length + KEEL_VOLUME.index.length,
  indexDocuments: FEATURED_DOCUMENTS.length + KEEL_VOLUME.documents.length,
  indexComments: FEATURED_COMMENTS.length + KEEL_VOLUME.comments.length,
  indexProjects: FEATURED_PROJECTS.length + KEEL_VOLUME.projects.length,
} as const;
