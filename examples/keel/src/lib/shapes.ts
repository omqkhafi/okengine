import { z } from "zod";

/** Shared ok payload. */
export const Ok = z.object({
  ok: z.literal(true),
});

/** Duplicate / conflict payload. */
export const Duplicate = z.object({
  id: z.string().optional(),
  identifier: z.string().optional(),
});

/** AI / integration unavailable. */
export const Unavailable = z.object({
  message: z.string(),
});

/**
 * Id-only input (path `:id`) for the KV-backed units (drafts, webhooks). A table
 * route reads its key with `shapes.<table>.key()` instead.
 */
export const IdIn = z.object({
  id: z.string().min(1),
});

/** Id-only output for the KV-backed units. */
export const IdOut = z.object({
  id: z.string(),
});
