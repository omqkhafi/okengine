import { on, flow, http, fail } from "okengine";
import { z } from "zod";

import { db, formClassifyPrompt, member, openaiKey, projectAdminWrite, shapes } from "@/core";
import { forms as formTable } from "@/db/schema";
import { create as createTask } from "@/flows/tasks";
import { listResponse, pageSize } from "@/lib/page";
import { Ok, Unavailable } from "@/lib/shapes";
import { formChanged, formIntake, formSubmitted } from "./signals";

import "./signals";

const listSpec = {
  allow: { project_id: ["eq"], name: ["eq", "ilike"] },
  sort: ["name", "created_at"],
} as const;
const formFilters = formTable.filters(listSpec);

/** List forms. */
export const list = on(
  http.get("/forms", { in: shapes.forms.filters(listSpec) }).gate(member),
  flow("forms.list", {
    do: async (input, fx) => {
      const { forms } = fx.store(db);
      const { where, orderBy } = await formFilters.parse(input);
      const limit = pageSize(input);
      const page = await forms.page({
        where,
        orderBy: orderBy ?? { created_at: "desc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);

/** Fetch one form. */
export const get = on(
  http.get("/forms/:id", { in: shapes.forms.key(), out: shapes.forms.row }).gate(member),
  flow("forms.get", {
    do: async ({ id }, fx) => {
      const { forms } = fx.store(db);
      return (await forms.one({ where: { id } })) ?? fail.notFound({ id });
    },
  }),
);

/** Patch a form. */
export const update = on(
  http
    .patch("/forms/:id", { in: shapes.forms.updateBy(), out: shapes.forms.row })
    .gate(projectAdminWrite),
  flow("forms.update", {
    do: async ({ id, ...set }, fx) => {
      const { forms } = fx.store(db);
      const row =
        Object.keys(set).length > 0
          ? (await forms.update({ where: { id }, set }, { returning: true }))[0]
          : await forms.one({ where: { id } });
      return row ?? fail.notFound({ id });
    },
  }),
);

/** Delete a form. */
export const remove = on(
  http.delete("/forms/:id", { in: shapes.forms.key(), out: Ok }).gate(projectAdminWrite),
  flow("forms.delete", {
    do: async ({ id }, fx) => {
      const { forms } = fx.store(db);
      const { count } = await forms.delete({ where: { id } });
      return count === 0 ? fail.notFound({ id }) : { ok: true as const };
    },
  }),
);

/** Create a form. */
export const create = on(
  http
    .post("/forms", { in: shapes.forms.insert, out: shapes.forms.row.pick("id") })
    .gate(projectAdminWrite),
  flow("forms.create", {
    do: async (input, fx) => {
      const { forms, projects } = fx.store(db);
      if (!(await projects.exists({ where: { id: input.project_id } }))) {
        return fail.notFound({ id: input.project_id });
      }
      const { id } = await forms.insert(input);
      return { id };
    },
  }),
);

/** Submit a form — durable intake → task. */
export const submit = on(
  http
    .post("/forms/:id/submit", {
      in: z.object({
        id: z.string().min(1),
        title: z.string().min(1).optional(),
        body: z.string().optional(),
        customer_name: z.string().min(1),
      }),
      out: z.object({ id: z.string(), task_id: z.string(), identifier: z.string() }),
      errors: { Unavailable },
    })
    .gate(member),
  flow("forms.submit", {
    plane: "user",
    durable: true,
    do: async (input, fx) => {
      const { forms, projects, spaces, form_submissions } = fx.store(db);
      const context = await fx.step("load", async () => {
        const form = await forms.one({ where: { id: input.id } });
        if (!form) return null;
        const project = await projects.one({ where: { id: form.project_id } });
        const space = project
          ? await spaces.one({ where: { id: project.space_id } })
          : (await spaces.find({ orderBy: { created_at: "asc" }, limit: 1 }))[0];
        return { project_id: project?.id, space_key: space?.key };
      });
      if (!context) return fail.notFound({ id: input.id });
      await fx.vault.get(openaiKey);
      let title = input.title ?? input.body?.slice(0, 80) ?? "Form request";
      let role_needed = "developer";
      let priority = 2;
      try {
        const out = await fx.ask(formClassifyPrompt, {
          title: input.title ?? "",
          body: input.body ?? "",
        });
        if (out && typeof out === "object") {
          const rec = out as Record<string, unknown>;
          if (typeof rec.title === "string" && rec.title.length > 0) title = rec.title;
          if (typeof rec.roleNeeded === "string") role_needed = rec.roleNeeded;
          if (typeof rec.priority === "number") priority = rec.priority;
        }
      } catch {
        // keep defaults
      }
      const created = await fx.call(createTask, {
        title,
        space_key: context.space_key ?? "ENG",
        description: input.body,
        project_id: context.project_id,
        role_needed,
        priority,
      });
      const submissionId = await fx.step("record", async () => {
        const { id } = await form_submissions.insert({
          form_id: input.id,
          task_id: created.id,
          payload_json: JSON.stringify({ title, body: input.body ?? "" }),
          customer_name: input.customer_name,
        });
        return id;
      });
      const payload = {
        form_id: input.id,
        task_id: created.id,
        customer_name: input.customer_name,
      };
      await fx.emit(formSubmitted, payload, { key: submissionId });
      await fx.emit(formChanged, payload);
      await fx.emit(formIntake, payload);
      return { id: submissionId, task_id: created.id, identifier: created.identifier };
    },
  }),
);
