/**
 * Run a flow's `do` behind the tier-1 auto cache, retry, and Flow `out` projection.
 *
 * @module
 */

import { fxRetry } from "../concurrency.ts";
import { projectFlowOut } from "../project-out.ts";
import { resolveDurationMs } from "../elapsed.ts";
import { isFlowFailure } from "../hooks.ts";
import { recordObservedEffect } from "../effects.ts";
import type { Effects } from "../../manifest/types.ts";
import type { RunContext } from "./state.ts";
import { loadStoreCache, loadFx } from "../app-load.ts";

/**
 * Invoke `do` for one execution, serving and filling the auto cache.
 *
 * @param run - Execution context
 * @param input - Validated input
 */
export async function invokeCached(rc: RunContext, input: unknown): Promise<unknown> {
  const {
    state,
    flowDef,
    extras,
    booted,
    fx,
    ledger,
    telemetry,
    now,
    capability,
    effects,
    principals,
  } = rc;
  const { options } = state;
  const storeRt = booted?.store;
  const cache = storeRt ? loadStoreCache() : undefined;
  const declaredForCache: Effects | undefined = capability?.open
    ? flowDef.effects
    : (effects ?? {});
  const cacheEffects = cache
    ? cache.resolveCacheEffects(declaredForCache, state.learnedTier1Reads.get(flowDef.name))
    : undefined;
  // Revealed PII must not hit a prior masked entry or land in cache.
  const reveal = extras?.trustedInvoke === true && extras.revealPii === true;
  const cacheAuto = options.cache?.auto !== false;
  const cacheCaller = {
    userId: fx.auth.userId,
    tenantId: fx.tenant.id,
    locale: fx.locale,
    scopes: fx.auth.scopes,
    roles: principals?.cacheRoles ?? [],
    verified: fx.auth.verified === true,
    operatorId: fx.operator.id,
  };
  const cacheOk =
    cache !== undefined &&
    storeRt !== undefined &&
    cacheEffects !== undefined &&
    !reveal &&
    cache.autoCacheEligible({
      cache: flowDef.cache,
      auto: cacheAuto,
      durable: flowDef.durable,
      effects: cacheEffects,
    });
  const dims =
    cacheOk && cache && cacheEffects
      ? cache.tier1DimsByResource(cacheEffects, flowDef.name, input, cacheCaller)
      : undefined;
  if (cacheOk && cache && dims && storeRt) {
    const keys = cache.tier1KeysForReads(cacheEffects, dims);
    const probes: { key: string; timestamp: number; duration: number }[] = [];
    const cached = cache.tier1Lookup((key) => {
      const timestamp = now();
      const t0 = performance.now();
      const value = storeRt.cache.get(key);
      probes.push({
        key,
        timestamp,
        duration: resolveDurationMs(now() - timestamp, performance.now() - t0),
      });
      return value;
    }, keys);
    if (cached !== undefined) {
      for (const probe of probes) {
        recordObservedEffect(ledger, "read", probe.key, probe.timestamp, probe.duration);
      }
      telemetry.cacheHits += 1;
      return cached;
    }
    telemetry.cacheMisses += 1;
  }
  const run = () => {
    // Flow-level retry re-enters `do` on the same journal session —
    // rewind so completed steps/effects replay instead of re-executing.
    rc.inv.journalSession?.rewind();
    return flowDef.do(input as never, fx);
  };
  const flightKey =
    cacheOk && cache && dims && cacheEffects
      ? cache.tier1KeysForReads(cacheEffects, dims)[0]
      : undefined;
  const flightResources = (cacheEffects?.reads ?? []).filter(
    cache?.isStoreResourceRef ?? (() => false),
  );
  const generation =
    storeRt && flightKey
      ? Object.fromEntries(
          flightResources.map((resource) => [resource, storeRt.cache.generationOf(resource)]),
        )
      : undefined;
  let raw: unknown;
  let cacheable = true;
  try {
    const load = () => (flowDef.retry ? fxRetry(run, flowDef.retry) : run());
    if (flightKey && storeRt) {
      const flight = await storeRt.cache.coalesce(flightKey, flightResources, load);
      raw = flight.value;
      cacheable =
        flight.cacheable && (generation === undefined || storeRt.cache.sameGeneration(generation));
    } else {
      raw = await load();
    }
  } finally {
    if (cache && storeRt && cacheEffects) {
      const ledgerFx = cache.effectsFromLedger(ledger.entries);
      const writeEffects: Effects = {
        writes: [...new Set([...(cacheEffects.writes ?? []), ...(ledgerFx.writes ?? [])])].filter(
          cache.isStoreResourceRef,
        ),
      };
      if ((writeEffects.writes?.length ?? 0) > 0) {
        storeRt.onWriteEffects(writeEffects);
      }
    }
  }
  const output = isFlowFailure(raw) ? raw : await projectFlowOut(flowDef.out, raw);
  if (!isFlowFailure(output) && cache && storeRt && cacheEffects) {
    const ledgerFx = cache.effectsFromLedger(ledger.entries);
    const observed = cache.mergeEffects(cacheEffects, ledgerFx);
    const storeReads = (observed.reads ?? []).filter(cache.isStoreResourceRef);
    if (cache.autoCachePure(observed) && storeReads.length > 0) {
      state.learnedTier1Reads.set(flowDef.name, storeReads);
    } else {
      state.learnedTier1Reads.delete(flowDef.name);
    }
    const storeAfter =
      !reveal &&
      cache.autoCacheEligible({
        cache: flowDef.cache,
        auto: cacheAuto,
        durable: flowDef.durable,
        effects: observed,
      });
    if (cacheable && storeAfter && output !== undefined && !loadFx().isJsonStreamResult(output)) {
      const ttlMs = typeof flowDef.cache === "string" ? cache.parseTtlMs(flowDef.cache) : undefined;
      const putEffects: Effects = { reads: storeReads };
      storeRt.putTier1(
        putEffects,
        output,
        cache.tier1DimsByResource(putEffects, flowDef.name, input, cacheCaller),
        ttlMs,
      );
      if (!cacheOk) telemetry.cacheMisses += 1;
    }
  }
  return output;
}
