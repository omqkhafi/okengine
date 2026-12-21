/**
 * Shorter store — SQL plus the redirect KV cache.
 *
 * Drivers: pglite locally · postgres in docker; Redis in docker · memory in tests.
 */

import { store } from "okengine";
import { validators } from "okmodel/validate";
import { appSchema } from "../db/schema.ts";

/** SQL store for Shorter — the OKModel schema in `src/db/schema.ts`. */
export const db = store.sql("app", { schema: appSchema });

/** Request boundary per table: `insert`, `update`, `row`, `filters(spec)` and the path-key shapes. */
export const shapes = validators(appSchema);

/** Hot-path redirect cache (`code` → destination). Redis in docker · memory in tests. */
export const redirects = store.kv("redirects");
