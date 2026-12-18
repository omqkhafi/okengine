import { on, flow, http, fail } from "okengine";

import { db, member, projectAdminWrite, shapes } from "@/core";
import { projects as projectTable } from "@/db/schema";
import { listResponse, pageSize } from "@/lib/page";
import { Ok } from "@/lib/shapes";
import { projectChanged, projectHealth, projectUpdated } from "./signals";

import "./signals";

const listSpec = {
  allow: { space_id: ["eq"], goal_id: ["eq"], status: ["eq", "in"], name: ["eq", "ilike"] },
  sort: ["name", "status", "target_date", "created_at"],
} as const;
const projectFilters = projectTable.filters(listSpec);

/** List projects. */
export const list = on(
  http.get("/projects", { in: shapes.projects.filters(listSpec) }).gate(member),
  flow("projects.list", {
    do: async (input, fx) => {
      const { projects } = fx.store(db);
      const { where, orderBy } = await projectFilters.parse(input);
      const limit = pageSize(input);
      const page = await projects.page({
        where,
        orderBy: orderBy ?? { created_at: "desc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);

/** Fetch one project. */
export const get = on(
  http.get("/projects/:id", { in: shapes.projects.key(), out: shapes.projects.row }).gate(member),
  flow("projects.get", {
    do: async ({ id }, fx) => {
      const { projects } = fx.store(db);
      return (await projects.one({ where: { id } })) ?? fail.notFound({ id });
    },
  }),
);

/** Patch a project. */
export const update = on(
  http
    .patch("/projects/:id", { in: shapes.projects.updateBy(), out: shapes.projects.row })
    .gate(projectAdminWrite),
  flow("projects.update", {
    do: async ({ id, ...set }, fx) => {
      const { projects } = fx.store(db);
      const updated_at = new Date(fx.clock.now()).toISOString();
      const [row] = await projects.update(
        { where: { id }, set: { ...set, updated_at } },
        { returning: true },
      );
      return row ?? fail.notFound({ id });
    },
  }),
);

/** Delete a project. */
export const remove = on(
  http.delete("/projects/:id", { in: shapes.projects.key(), out: Ok }).gate(projectAdminWrite),
  flow("projects.delete", {
    do: async ({ id }, fx) => {
      const { projects } = fx.store(db);
      const { count } = await projects.delete({ where: { id } });
      return count === 0 ? fail.notFound({ id }) : { ok: true as const };
    },
  }),
);

/** Create a project. */
export const create = on(
  http
    .post("/projects", { in: shapes.projects.insert, out: shapes.projects.row.pick("id") })
    .gate(projectAdminWrite),
  flow("projects.create", {
    do: async (input, fx) => {
      const { projects } = fx.store(db);
      const { id } = await projects.insert(input);
      return { id };
    },
  }),
);

/** Archive a project. */
export const archive = on(
  http
    .post("/projects/:id/archive", { in: shapes.projects.key(), out: Ok })
    .gate(projectAdminWrite),
  flow("projects.archive", {
    do: async ({ id }, fx) => {
      const { projects } = fx.store(db);
      const updated_at = new Date(fx.clock.now()).toISOString();
      const [project] = await projects.update(
        { where: { id }, set: { status: "archived", updated_at } },
        { returning: true },
      );
      if (!project) return { ok: true as const };
      const payload = {
        project_id: id,
        name: project.name,
        health: "archived",
        actor_email: fx.auth.userId,
      };
      await fx.emit(projectUpdated, payload, { key: id });
      await fx.emit(projectChanged, payload);
      await fx.emit(projectHealth, payload);
      return { ok: true as const };
    },
  }),
);

/** Post a health update. */
export const postUpdate = on(
  http
    .post("/projects/:projectId/updates", {
      in: shapes.project_updates.insertIn({ projectId: "project_id" }),
      out: shapes.project_updates.row.pick("id"),
    })
    .gate(projectAdminWrite),
  flow("projects.postUpdate", {
    do: async ({ project_id, body, health }, fx) => {
      const { projects, project_updates } = fx.store(db);
      const project = await projects.one({ where: { id: project_id } });
      if (!project) return fail.notFound({ id: project_id });
      const { id } = await project_updates.insert({
        project_id,
        health: health ?? "on_track",
        body,
        author_email: fx.auth.userId ?? "ops@keel.dev",
      });
      const payload = {
        project_id,
        name: project.name,
        health: health ?? "on_track",
        actor_email: fx.auth.userId,
      };
      await fx.emit(projectUpdated, payload, { key: project_id });
      await fx.emit(projectChanged, payload);
      await fx.emit(projectHealth, payload);
      return { id };
    },
  }),
);

/** List project updates, newest first. */
export const listUpdates = on(
  http
    .get("/projects/:projectId/updates", {
      in: shapes.project_updates.scope({ projectId: "project_id" }),
    })
    .gate(member),
  flow("projects.listUpdates", {
    do: async ({ project_id }, fx) => {
      const { project_updates } = fx.store(db);
      const rows = await project_updates.find({
        where: { project_id },
        orderBy: { created_at: "desc" },
        limit: 100,
      });
      return rows.map(({ id, body, health }) => ({ id, body, health }));
    },
  }),
);

/** List sections (board columns). */
export const listSections = on(
  http
    .get("/projects/:projectId/sections", {
      in: shapes.sections.scope({ projectId: "project_id" }),
    })
    .gate(member),
  flow("projects.listSections", {
    do: async ({ project_id }, fx) => {
      const { sections } = fx.store(db);
      const rows = await sections.find({
        where: { project_id },
        orderBy: { sort_order: "asc" },
        limit: 100,
      });
      return rows.map(({ id, name, sort_order }) => ({ id, name, sort_order }));
    },
  }),
);

/** Add a section at the end of the board. */
export const addSection = on(
  http
    .post("/projects/:projectId/sections", {
      in: shapes.sections.insertIn({ projectId: "project_id" }),
      out: shapes.sections.row.pick("id"),
    })
    .gate(projectAdminWrite),
  flow("projects.addSection", {
    do: async ({ project_id, name }, fx) => {
      const { projects, sections } = fx.store(db);
      if (!(await projects.exists({ where: { id: project_id } }))) {
        return fail.notFound({ id: project_id });
      }
      const sort_order = await sections.count({ where: { project_id } });
      const { id } = await sections.insert({ project_id, name, sort_order });
      return { id };
    },
  }),
);
