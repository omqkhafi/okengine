import { on, flow } from "okengine";
import { lte } from "okmodel/pg";

import { db, spawnRecurringClock } from "@/core";

/** Spawn due recurring tasks — named clock `spawn-recurring`. */
export const spawn = on(
  spawnRecurringClock,
  flow("recurring.spawn", {
    plane: "operator",
    do: async (_input, fx) => {
      const { recurrence, spaces, tasks } = fx.store(db);
      const now = fx.clock.now();
      const rules = await recurrence
        .find({ where: { next_at: lte(new Date(now).toISOString()) } })
        .all("the clock spawns every rule that has come due");
      for (const rule of rules) {
        const source = await tasks.one({ where: { id: rule.task_id } });
        if (!source) continue;
        const space = await spaces.one({ where: { id: source.space_id } });
        await fx.call("tasks.create", {
          title: source.title,
          space_key: space?.key ?? "ENG",
          description: source.description ?? undefined,
          project_id: source.project_id ?? undefined,
          priority: source.priority,
        });
        const everyMs = rule.every === "7d" ? 7 * 86_400_000 : 86_400_000;
        await recurrence.update({
          where: { id: rule.id },
          set: { next_at: new Date(now + everyMs).toISOString() },
        });
      }
    },
  }),
);
