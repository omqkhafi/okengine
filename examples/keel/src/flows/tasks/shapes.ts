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
    projectId: ["eq"],
    spaceId: ["eq"],
    sectionId: ["eq"],
    priority: ["eq", "lte", "gte"],
    dueDate: ["lt", "lte", "gt", "gte"],
    title: ["ilike"],
    identifier: ["eq", "startsWith"],
  },
  sort: ["createdAt", "dueDate", "priority", "identifier", "title"],
} as const;

/** Parser for {@link taskListSpec}. */
export const taskFilters = taskTable.filters(taskListSpec);

/** Create a task — `spaceKey` and `assigneeEmail` are not columns, so this body is custom. */
export const TaskCreateIn = z.object({
  title: z.string().min(1).max(500),
  spaceKey: z.string().min(1),
  description: z.string().optional(),
  priority: z.number().int().min(0).max(4).optional(),
  projectId: z.string().optional(),
  sectionId: z.string().optional(),
  parentId: z.string().optional(),
  dueDate: z.string().optional(),
  startDate: z.string().optional(),
  roleNeeded: z.string().optional(),
  kind: z.string().optional(),
  assigneeEmail: z.string().optional(),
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
  assigneeEmail: z.string().min(1),
});

/** Move body. */
export const MoveIn = z.object({
  id: z.string().min(1),
  projectId: z.string().optional(),
  sectionId: z.string().optional(),
  spaceKey: z.string().optional(),
});

/** Depend body. */
export const DependIn = z.object({
  id: z.string().min(1),
  blocksTaskId: z.string().min(1),
});

/** Tag body. */
export const TagIn = z.object({
  id: z.string().min(1),
  tagId: z.string().min(1),
});
