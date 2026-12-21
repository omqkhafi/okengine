import { defineSeed, type Fx } from "okengine";
import { db } from "@/core";

/**
 * Seed data — run explicitly with `oke db seed` (never at boot).
 *
 * Categories: `essential` (every env) · `dev` (local|docker) · `prod` (prod only).
 */

/**
 * Insert a seed link, or refresh it when the id exists — the seed can run again.
 *
 * @param fx - Seed effect context
 * @param link - The columns that differ per seed link
 */
async function upsertLink(
  fx: Fx,
  link: { id: string; code: string; url: string; createdAt: string },
) {
  const { links } = fx.store(db);
  await links.insert(
    { ...link, userId: "seed" },
    { onConflict: { on: "id", update: ["code", "url", "createdAt"] } },
  );
}

/**
 * Welcome link (`oke` → docs site). Runs in every environment.
 *
 * @param fx - Seed effect context
 */
async function welcomeLink(fx: Fx) {
  await upsertLink(fx, {
    id: "welcome",
    code: "oke",
    url: "https://oke.omqkhafi.dev",
    createdAt: "2026-01-15T10:00:00.000Z",
  });
}

/**
 * Extra sample (`docs`). Local / docker only.
 *
 * @param fx - Seed effect context
 */
async function sampleLinks(fx: Fx) {
  await upsertLink(fx, {
    id: "sample-docs",
    code: "docs",
    url: "https://oke.omqkhafi.dev/docs",
    createdAt: "2026-01-15T10:01:00.000Z",
  });
}

/** Shorter seed — welcome + sample short links. */
export default defineSeed({
  name: "shorter",
  description: "Welcome + sample short links",
  essential: welcomeLink,
  dev: sampleLinks,
});
