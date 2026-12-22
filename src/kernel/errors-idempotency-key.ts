/**
 * OKE1241 — kept off the kernel edge profile.
 *
 * The `nats` signal driver throws this when an emit names an `idempotencyKey`.
 * It imports the definition directly; the edge `lookupOkeError` path stays off
 * it, and registry discovery includes this file.
 */

import type { OkeErrorDefinition } from "./errors.ts";

/** The bound signal driver cannot keep one message per key. */
export const SIGNAL_IDEMPOTENCY_UNSUPPORTED: OkeErrorDefinition = {
  code: 1241,
  domain: "signal",
  cause:
    'emit "{signal}": the "{driver}" signal driver does not support idempotencyKey (core NATS keeps no record of what it published).',
  fix: 'Use drivers.signal "redis" or "postgres", or emit without idempotencyKey.',
};
