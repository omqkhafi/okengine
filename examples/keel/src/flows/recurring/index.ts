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
        .find({ where: { nextAt: lte(new Date(now).toISOString()) } })
        .all("the clock spawns every rule that has come due");
      for (const rule of rules) {
        const source = await tasks.one({ where: { id: rule.taskId } });
        if (!source) continue;
        const space = await spaces.one({ where: { id: source.spaceId } });
        await fx.call("tasks.create", {
          title: source.title,
          spaceKey: space?.key ?? "ENG",
          description: source.description ?? undefined,
          projectId: source.projectId ?? undefined,
          priority: source.priority,
        });
        const everyMs = rule.every === "7d" ? 7 * 86_400_000 : 86_400_000;
        await recurrence.update({
          where: { id: rule.id },
          set: { nextAt: new Date(now + everyMs).toISOString() },
        });
      }
    },
  }),
);
