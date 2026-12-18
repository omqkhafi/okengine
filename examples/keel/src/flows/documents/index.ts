import { on, flow, http, fail } from "okengine";
import { z } from "zod";

import { db, documentSummaryPrompt, member, openaiKey, shapes } from "@/core";
import { documents as documentTable } from "@/db/schema";
import { listResponse, pageSize } from "@/lib/page";
import { Ok, Unavailable } from "@/lib/shapes";

const listSpec = {
  allow: { parent_kind: ["eq"], parent_id: ["eq"], title: ["eq", "ilike"] },
  sort: ["title", "created_at"],
} as const;
const documentFilters = documentTable.filters(listSpec);

/** List documents. */
export const list = on(
  http.get("/documents", { in: shapes.documents.filters(listSpec) }).gate(member),
  flow("documents.list", {
    do: async (input, fx) => {
      const { documents } = fx.store(db);
      const { where, orderBy } = await documentFilters.parse(input);
      const limit = pageSize(input);
      const page = await documents.page({
        where,
        orderBy: orderBy ?? { created_at: "desc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);

/** Fetch one document. */
export const get = on(
  http
    .get("/documents/:id", { in: shapes.documents.key(), out: shapes.documents.row })
    .gate(member),
  flow("documents.get", {
    do: async ({ id }, fx) => {
      const { documents } = fx.store(db);
      return (await documents.one({ where: { id } })) ?? fail.notFound({ id });
    },
  }),
);

/** Patch a document. */
export const update = on(
  http
    .patch("/documents/:id", { in: shapes.documents.updateBy(), out: shapes.documents.row })
    .gate(member),
  flow("documents.update", {
    do: async ({ id, ...set }, fx) => {
      const { documents } = fx.store(db);
      const row =
        Object.keys(set).length > 0
          ? (await documents.update({ where: { id }, set }, { returning: true }))[0]
          : await documents.one({ where: { id } });
      return row ?? fail.notFound({ id });
    },
  }),
);

/** Delete a document. */
export const remove = on(
  http.delete("/documents/:id", { in: shapes.documents.key(), out: Ok }).gate(member),
  flow("documents.delete", {
    do: async ({ id }, fx) => {
      const { documents } = fx.store(db);
      const { count } = await documents.delete({ where: { id } });
      return count === 0 ? fail.notFound({ id }) : { ok: true as const };
    },
  }),
);

/** Upsert a document — a body that names an `id` replaces that document. */
export const upsert = on(
  http
    .post("/documents", { in: shapes.documents.insert, out: shapes.documents.row.pick("id") })
    .gate(member),
  flow("documents.upsert", {
    do: async (input, fx) => {
      const { documents } = fx.store(db);
      const { id } = await documents.insert(input, {
        onConflict: { on: "id", update: ["title", "body", "parent_kind", "parent_id"] },
      });
      return { id };
    },
  }),
);

/** Summarize via `document-summary`. */
export const summarize = on(
  http
    .post("/documents/:id/summarize", {
      in: shapes.documents.key(),
      out: z.object({ summary: z.string() }),
      errors: { Unavailable },
    })
    .gate(member),
  flow("documents.summarize", {
    do: async ({ id }, fx) => {
      const { documents } = fx.store(db);
      const row = await documents.one({ where: { id } });
      if (!row) return fail.notFound({ id });
      await fx.vault.get(openaiKey);
      try {
        const out = await fx.ask(documentSummaryPrompt, {
          instruction: 'Summarize this document. Reply with JSON only: {"summary":"..."}',
          title: row.title,
          body: row.body,
        });
        const summary =
          out &&
          typeof out === "object" &&
          typeof (out as { summary?: unknown }).summary === "string"
            ? (out as { summary: string }).summary.trim()
            : "";
        if (!summary) {
          return fail(
            "Unavailable",
            { message: "AI returned no summary." },
            {
              message: "AI returned no summary.",
            },
          );
        }
        return { summary };
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "AI service unavailable. Try again later.";
        return fail("Unavailable", { message }, { message });
      }
    },
  }),
);
