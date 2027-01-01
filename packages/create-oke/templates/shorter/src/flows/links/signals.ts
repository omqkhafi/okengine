import { on, flow, signal } from "okengine";
import type { Fx } from "okengine";
import { inc } from "okmodel/pg";
import { z } from "zod";

import { db, linkCreatedMail } from "@/core";
import { utcDay } from "./_shared";

/** Fired after a link is persisted — subscriber sends email. */
export const linkCreated = signal.once("link-created", {
  retries: 3,
  deadLetter: true,
  schema: z.object({
    id: z.string(),
    code: z.string(),
    url: z.string(),
    shortUrl: z.string(),
  }),
});

/** On create → send the short URL to the demo inbox. */
export const onCreated = on(
  linkCreated,
  flow("links.onCreated", {
    do: async (payload, fx) => {
      await fx.send(linkCreatedMail, {
        to: "you@example.com",
        data: {
          id: payload.id,
          code: payload.code,
          url: payload.url,
          shortUrl: payload.shortUrl,
        },
      });
    },
  }),
);

/** Fired on public redirect — subscriber adds the click to links + daily. */
export const linkClicked = signal.once("link-clicked", {
  retries: 3,
  deadLetter: true,
  schema: z.object({
    code: z.string(),
  }),
});

/**
 * Add one click to `links` and to today's `daily` row.
 *
 * A missing link is a no-op (archived / deleted between redirect and drain).
 *
 * @param fx - Flow effects
 * @param code - Short code from `link-clicked`
 */
async function recordClick(fx: Fx, code: string): Promise<void> {
  const { links, daily } = fx.store(db);
  const link = await links.one({ where: { code } });
  if (!link) return;
  await links.update({ where: { id: link.id }, set: { clicks: inc(1) } });

  const day = utcDay(fx.clock.now());
  const today = await daily.one({ where: { code, day } });
  if (today) {
    await daily.update({ where: { id: today.id }, set: { clicks: inc(1) } });
  } else {
    await daily.insert({ code, day, clicks: 1 });
  }
}

/**
 * Off the redirect hot path — tally the click.
 *
 * 1. Add one to `links.clicks`
 * 2. Add one to `daily` for today's UTC day
 */
export const onClicked = on(
  linkClicked,
  flow("links.onClicked", {
    do: async (payload, fx) => {
      await recordClick(fx, payload.code);
    },
  }),
);
