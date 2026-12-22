/**
 * Lazy module loaders for the app shell. Kept beside the modules they load:
 * the computed `import.meta.dir` stems resolve from `src/kernel/` and `dist/`.
 *
 * @module
 */

import { requirePackageModule } from "../shared/lazy-src.ts";
import { lazyRequire } from "./lazy-require.ts";
import type { DurableResult, RunDurableOptions } from "../elements/clock/durable.ts";
import type { CreateFxOptions, FxContext, FxPrincipal, JsonStreamResult, NamedRef } from "./fx.ts";

/**
 * Auto-cache helpers — loaded only when a Store runtime is bound.
 * A static import would pin cache eligibility/dims on every `oke()` graph,
 * including Store-declared apps that never execute a cached flow.
 */
export function loadStoreCache(): typeof import("../elements/store/cache.ts") {
  return requirePackageModule("elements/store/cache", "store-cache");
}

/** i18n catalogs — loaded at execute time, not on the `oke()` construction graph. */
export function loadMessages(): typeof import("../i18n/messages.ts") {
  return requirePackageModule("i18n/messages", "messages");
}

/**
 * `createFx` / JSON result helpers — loaded on first execute, not on Store-only
 * `oke()` construction (same boundary as `boot.ts`).
 */
export function loadFx(): {
  createFxContext: (options: CreateFxOptions) => FxContext;
  freezePrincipal: (p: FxPrincipal) => FxPrincipal;
  isJsonStreamResult: (value: unknown) => value is JsonStreamResult;
  resolveName: (ref: NamedRef) => string;
} {
  return lazyRequire(import.meta.dir, ["fx", "runtime"].join("-"));
}

/** Idempotency policy — off the edge graph until a request actually claims. */
export function loadIdempotency(): typeof import("./idempotency.ts") {
  return lazyRequire(import.meta.dir, ["idem", "potency"].join(""));
}

/** App-shell tenancy wiring — loaded only when `gate.auth.tenant` is on. */
export function loadAppTenant(): { w: (kind: number, ...args: unknown[]) => unknown } {
  return lazyRequire(import.meta.dir, ["app", "tenant"].join("-"));
}

/** Durable runner — statically imports `createFx`; keep it off Store-only `oke()`. */
export function loadDurable(): {
  runDurable: (opts: RunDurableOptions) => Promise<DurableResult>;
} {
  return lazyRequire(import.meta.dir, ["clock", "durable"].join("-"));
}

/**
 * Browser JSON page helpers — loaded on `app.fetch` only.
 * A static import pins the traces-language HTML/CSS graph on every Store-only
 * `oke()` construction.
 */
export function loadJsonCodeBlock(): typeof import("../runtime/json-code-block.ts") {
  return lazyRequire(`${import.meta.dir}/../runtime`, ["json", "code", "block"].join("-"));
}

/**
 * Route descriptor for `GET /_oke/client.json`.
 * A static import evaluates Zod on every HTTP cold start; load it on first fetch.
 */
export function loadClientDescriptor(): typeof import("./client-descriptor.ts") {
  return lazyRequire(import.meta.dir, ["client", "descriptor"].join("-"));
}

/** Decision HTTP flows. A static `import()` still lands on every HTTP bundle. */
export function loadDecisionBind(): typeof import("../elements/ai/decisions/bind.ts") {
  return lazyRequire(`${import.meta.dir}/../elements/ai/decisions`, ["bi", "nd"].join(""));
}

/** Decision lockfile. Loaded only when the manifest declares decisions. */
export function loadDecisionCertificate(): typeof import("../elements/ai/decisions/certificate.ts") {
  return lazyRequire(`${import.meta.dir}/../elements/ai/decisions`, ["certificate"].join(""));
}

/** Decision label opener. Loaded only when the manifest declares decisions. */
export function loadDecisionLabels(): typeof import("../elements/ai/decisions/labels.ts") {
  return lazyRequire(`${import.meta.dir}/../elements/ai/decisions`, ["lab", "els"].join(""));
}

/** Drift-flag registration. Loaded only when the manifest declares decisions. */
export function loadDecisionLabelStore(): typeof import("./decision-label-store.ts") {
  return lazyRequire(import.meta.dir, ["decision", "label", "store"].join("-"));
}

/** `fx.decide` gate hook. Loaded only when the manifest declares decisions. */
export function loadFxDecideModule(): typeof import("./fx-decide.ts") {
  return lazyRequire(import.meta.dir, ["fx", "decide"].join("-"));
}

/**
 * Full boot graph (drivers, elements). A static `import()` string is still
 * bundled into every HTTP app; the stem stays computed.
 */
export function loadBoot(): typeof import("./boot.ts") {
  return lazyRequire(import.meta.dir, ["bo", "ot"].join(""));
}
