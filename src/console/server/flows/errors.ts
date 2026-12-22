/**
 * Operator errors shared by several Console flow groups.
 *
 * @module
 */

import { z } from "zod";

export const QueryRejected = z.object({ reason: z.string() });

export const QueryTimeout = z.object({ timeoutMs: z.number() });

export const QueryFailed = z.object({ reason: z.string() });

export const NotFound = z.object({ flowId: z.string() });

export const ConfirmRequired = z.object({
  phrase: z.enum([
    "INVOKE",
    "REPLAY",
    "DISCARD",
    "EDIT",
    "DELETE",
    "PURGE",
    "ROTATE",
    "ROTATE_MASTER",
    "REVOKE",
    "RUN",
    "SEND",
  ]),
  reason: z.string(),
});

export const TenantRequired = z.object({
  reason: z.string(),
});
