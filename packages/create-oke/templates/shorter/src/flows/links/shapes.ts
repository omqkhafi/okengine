/**
 * HTTP contracts for the links unit.
 *
 * The row, insert and path-key shapes come from `shapes.links` (OKModel);
 * what is left here is the list spec, the report and the failure payloads.
 */
import { z } from "zod";

/** Custom aliases that collide with static routes (`GET /:code` is last). */
export const RESERVED_CODES = ["health", "links", "auth"] as const;

/** `GET /links` — filterable columns and sortable keys. */
export const linkListSpec = {
  allow: { code: ["eq"], url: ["eq", "ilike"] },
  sort: ["createdAt", "clicks", "code"],
} as const;

/** One UTC day in the Reach report. */
export const DailyOut = z.object({
  day: z.string(),
  clicks: z.number(),
});

/** Owner report — link totals plus per-day rows. */
export const LinkReportOut = z.object({
  code: z.string(),
  clicks: z.number(),
  days: z.array(DailyOut),
});

/** `{ code }` failure payload — missing, not yours, or taken. */
export const CodeFailure = z.object({
  code: z.string(),
});

/** Missing code — get / archive / report / public redirect. */
export const NotFound = CodeFailure;

/** Caller does not own the row. */
export const Forbidden = CodeFailure;

/** Alias taken or reserved (`health` / `links` / `auth`). */
export const Conflict = CodeFailure;
