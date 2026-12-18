import { z } from "zod";

import { tasks as taskTable } from "@/db/schema";

/**
 * What `GET /tasks` and `GET /me/tasks` accept: the columns a caller may filter
 * and the keys it may sort by. `shapes.tasks.filters(spec)` is the route's `in`;
 * `taskFilters.parse` turns the same request into `where` / `orderBy`.
 */
export const taskListSpec = {
  allow: {
    status: ["eq", "in"],
    project_id: ["eq"],
    space_id: ["eq"],
    section_id: ["eq"],
    priority: ["eq", "lte", "gte"],
    due_date: ["lt", "lte", "gt", "gte"],
    title: ["ilike"],
    identifier: ["eq", "startsWith"],
  },
  sort: ["created_at", "due_date", "priority", "identifier", "title"],
} as const;

/** Parser for {@link taskListSpec}. */
export const taskFilters = taskTable.filters(taskListSpec);

/** Create a task — `space_key` and `assignee_email` are not columns, so this body is custom. */
export const TaskCreateIn = z.object({
  title: z.string().min(1).max(500),
  space_key: z.string().min(1),
  description: z.string().optional(),
  priority: z.number().int().min(0).max(4).optional(),
  project_id: z.string().optional(),
  section_id: z.string().optional(),
  parent_id: z.string().optional(),
  due_date: z.string().optional(),
  start_date: z.string().optional(),
  role_needed: z.string().optional(),
  kind: z.string().optional(),
  assignee_email: z.string().optional(),
});

/** Create result. */
export const TaskCreateOut = z.object({
  id: z.string(),
  identifier: z.string(),
  userId: z.string().nullable(),
});

/** Assign body. */
export const AssignIn = z.object({
  id: z.string().min(1),
  assignee_email: z.string().min(1),
});

/** Move body. */
export const MoveIn = z.object({
  id: z.string().min(1),
  project_id: z.string().optional(),
  section_id: z.string().optional(),
  space_key: z.string().optional(),
});

/** Depend body. */
export const DependIn = z.object({
  id: z.string().min(1),
  blocks_task_id: z.string().min(1),
});

/** Tag body. */
export const TagIn = z.object({
  id: z.string().min(1),
  tag_id: z.string().min(1),
});
