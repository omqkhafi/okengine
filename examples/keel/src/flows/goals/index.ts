import { on, flow, http, fail } from "okengine";

import {
  db,
  member,
  projectAdminWrite,
  rollupGoalsClock,
  shapes,
  weeklySummaryPrompt,
} from "@/core";
import { goals as goalTable } from "@/db/schema";
import { listResponse, pageSize } from "@/lib/page";
import { Ok } from "@/lib/shapes";
import { goalAtRisk, goalChanged, goalHealth } from "./signals";

import "./signals";

const listSpec = {
  allow: { name: ["eq", "ilike"], status: ["eq", "in"], owner_email: ["eq"] },
  sort: ["name", "status", "target_date", "created_at"],
} as const;
const goalFilters = goalTable.filters(listSpec);

/** List goals. */
export const list = on(
  http.get("/goals", { in: shapes.goals.filters(listSpec) }).gate(member),
  flow("goals.list", {
    do: async (input, fx) => {
      const { goals } = fx.store(db);
      const { where, orderBy } = await goalFilters.parse(input);
      const limit = pageSize(input);
      const page = await goals.page({
        where,
        orderBy: orderBy ?? { created_at: "desc" },
        limit,
        ...(input.after ? { after: input.after } : {}),
      });
      return fx.json.with(listResponse(page, limit));
    },
  }),
);

/** Create a goal. */
export const create = on(
  http
    .post("/goals", { in: shapes.goals.insert, out: shapes.goals.row.pick("id") })
    .gate(projectAdminWrite),
  flow("goals.create", {
    do: async (input, fx) => {
      const { goals } = fx.store(db);
      const { id } = await goals.insert(input);
      return { id };
    },
  }),
);

/** Fetch one goal. */
export const get = on(
  http.get("/goals/:id", { in: shapes.goals.key(), out: shapes.goals.row }).gate(member),
  flow("goals.get", {
    do: async ({ id }, fx) => {
      const { goals } = fx.store(db);
      return (await goals.one({ where: { id } })) ?? fail.notFound({ id });
    },
  }),
);

/** Patch a goal. */
export const update = on(
  http
    .patch("/goals/:id", { in: shapes.goals.updateBy(), out: shapes.goals.row })
    .gate(projectAdminWrite),
  flow("goals.update", {
    do: async ({ id, ...set }, fx) => {
      const { goals } = fx.store(db);
      const updated_at = new Date(fx.clock.now()).toISOString();
      const [row] = await goals.update(
        { where: { id }, set: { ...set, updated_at } },
        { returning: true },
      );
      return row ?? fail.notFound({ id });
    },
  }),
);

/** Delete a goal. */
export const remove = on(
  http.delete("/goals/:id", { in: shapes.goals.key(), out: Ok }).gate(projectAdminWrite),
  flow("goals.delete", {
    do: async ({ id }, fx) => {
      const { goals } = fx.store(db);
      const { count } = await goals.delete({ where: { id } });
      return count === 0 ? fail.notFound({ id }) : { ok: true as const };
    },
  }),
);

/** Weekly goal rollup — named clock `rollup-goals`. */
export const rollup = on(
  rollupGoalsClock,
  flow("goals.rollup", {
    plane: "operator",
    do: async (_input, fx) => {
      const { goals } = fx.store(db);
      const atRisk = await goals
        .find({ where: { status: "at_risk" } })
        .all("the rollup reads every goal at risk");
      let summary = `${atRisk.length} goals at risk`;
      try {
        const out = await fx.ask(weeklySummaryPrompt, { atRisk: atRisk.length });
        if (out && typeof out === "object" && "summary" in out) {
          summary = String((out as { summary: unknown }).summary);
        }
      } catch {
        // mock / missing model
      }
      void summary;
      for (const goal of atRisk) {
        const payload = {
          goal_id: goal.id,
          name: goal.name,
          status: goal.status,
        };
        await fx.emit(goalAtRisk, payload, { key: payload.goal_id });
        await fx.emit(goalChanged, payload);
        await fx.emit(goalHealth, payload);
      }
    },
  }),
);
