import { on, flow } from "okengine";

import { dailyDigestClock, dailyDigestMail, db, slackWebhook, weeklySummaryPrompt } from "@/core";

/** Morning inbox + goal digest — named clock `daily-digest`. */
export const daily = on(
  dailyDigestClock,
  flow("digest.daily", {
    plane: "operator",
    do: async (_input, fx) => {
      await fx.vault.get(slackWebhook);
      const { tasks } = fx.store(db);
      const open = await tasks.count({ where: { archived_at: null, completed_at: null } });
      let summary = `${open} open tasks`;
      try {
        const out = await fx.ask(weeklySummaryPrompt, { open });
        if (out && typeof out === "object" && "summary" in out) {
          summary = String((out as { summary: unknown }).summary);
        }
      } catch {
        // keep fallback
      }
      void summary;
      await fx.send(dailyDigestMail, {
        to: "ops@keel.dev",
        data: { open, at: new Date(fx.clock.now()).toISOString() },
      });
    },
  }),
);
