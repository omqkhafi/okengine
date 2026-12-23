/**
 * Durable resume: parked sleeps, lease takeover, and the boot orphan scan.
 *
 * @module
 */

import { hasJournalLease, isJournalLeaseBusy } from "../journal.ts";
import type { InternalTrigger } from "../triggers.ts";
import type { AppState } from "./state.ts";
import { loadDurable, loadAppTenant } from "../app-load.ts";
import { grantsOfJob } from "./jobs.ts";

/** Element runtimes handed to durable resumes (same bag as cron dispatch). */
function durableResumeFx(state: AppState) {
  const { bootResult } = state;
  return {
    storeRuntime: bootResult?.store,
    signalRuntime: bootResult?.signal,
    vaultRuntime: bootResult?.vault,
    channelRuntime: bootResult?.channel,
    aiRuntime: bootResult?.ai,
  };
}

/**
 * Resume one persisted run under its lease. A lost lease race is the
 * coordination win — another live instance owns the run, so skip quietly.
 */
async function resumeDurableRun(
  state: AppState,
  runId: string,
  flowName: string,
  input: unknown,
  now: () => number,
  claimed = false,
): Promise<void> {
  const { options, gateConfig, flowsByName, inflightRuns, warnedOrphanRuns } = state;
  // The lease only coordinates across processes — within one process,
  // overlapping callers (orphan scan vs. scheduler tick) would both pass
  // same-holder lease renewal and run two sessions for one runId.
  // A tick that just claimed the run waits instead: the other call can be
  // refused by the claim's own row lock, and leaving would strand the run
  // under this instance's lease until it lapsed.
  while (inflightRuns.has(runId)) {
    if (!claimed) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  inflightRuns.add(runId);
  try {
    const flowDef = flowsByName.get(flowName);
    if (!flowDef) {
      if (!warnedOrphanRuns.has(runId)) {
        warnedOrphanRuns.add(runId);
        console.warn(`oke: durable run "${runId}": undeclared flow "${flowName}" — skipped`);
      }
      return;
    }
    const { store, instanceId, leaseMs } = state.activeJournal();
    const existing = await store.get(runId);
    try {
      await loadDurable().runDurable({
        flow: flowDef,
        input,
        journalStore: store,
        runId,
        ...(hasJournalLease(store) ? { lease: { instanceId, leaseMs } } : {}),
        ...(options.codeVersion ? { codeVersion: options.codeVersion } : {}),
        now,
        fx: {
          ...durableResumeFx(state),
          ...(gateConfig.auth?.tenant ? (loadAppTenant().w(5, gateConfig.auth) as object) : {}),
          ...(existing?.tenant ? { tenant: { id: existing.tenant } } : {}),
          // A `changed()` job of a tenant's row is scoped even with `gate.auth.tenant` off.
          ...(existing?.tenant && existing.origin?.via?.kind === "cdc"
            ? { tenantEnabled: true }
            : {}),
          // A job run comes back as the same `system:<handler>`: its origin,
          // tenant, and request id from the run, its scopes from the grants now.
          ...(existing?.origin !== undefined
            ? {
                surface: existing.origin.surface,
                requestId: runId,
                flowTenantScoped: flowDef.tenantScoped ?? gateConfig.auth?.tenant !== undefined,
                job: {
                  handler: flowName,
                  grants: grantsOfJob(state, flowDef, existing.origin.via),
                  ...(existing.origin.via !== undefined ? { via: existing.origin.via } : {}),
                  ...(existing.origin.origin !== undefined
                    ? { origin: existing.origin.origin }
                    : {}),
                },
              }
            : {}),
          callHandler: async (name, callInput) => {
            const target = flowsByName.get(name);
            if (!target) return undefined;
            const inner = await state.execute(
              target,
              callInput,
              { kind: "internal" } satisfies InternalTrigger,
              { parentId: runId },
            );
            if (inner.failure) return inner.failure;
            if (inner.ctx.error !== undefined) throw inner.ctx.error;
            return inner.output;
          },
        },
      });
    } catch (err) {
      if (isJournalLeaseBusy(err)) return;
      console.warn(
        JSON.stringify({
          event: "journal.resume.failed",
          runId,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  } finally {
    inflightRuns.delete(runId);
  }
}

/** Boot-time orphan scan — `running`/`sleeping`/`compensating` with no live lease. */
export async function resumeOrphanedDurableRuns(state: AppState): Promise<void> {
  const { options } = state;
  const { store } = state.activeJournal();
  if (!hasJournalLease(store)) return;
  const now = () => state.bootResult?.clock?.now() ?? options.fx?.now?.() ?? Date.now();
  const orphans = await store.listOrphans(now());
  for (const orphan of orphans) {
    // Future sleeps are claimed by the scheduler tick when they come due —
    // the shared store is the schedule, no in-process seeding needed.
    if (orphan.status === "sleeping" && orphan.wakeAt !== undefined && orphan.wakeAt > now()) {
      continue;
    }
    await resumeDurableRun(state, orphan.id, orphan.flow, orphan.input, now);
  }
}

/**
 * Resume every due sleeper (and, on lease-capable stores, crashed runs).
 *
 * @param state - App state
 * @param now - Due-selection instant
 */
export async function resumeDurable(state: AppState, now?: number): Promise<void> {
  const { options, sleepingRuns } = state;
  // Due selection uses one sample. The run itself must not: a frozen
  // closure wrote leases that were already expired by the time persist ran.
  const sample = (): number => state.bootResult?.clock?.now() ?? options.fx?.now?.() ?? Date.now();
  const t = now ?? sample();
  const live = typeof now === "number" ? (): number => now : sample;
  const { store, instanceId, leaseMs } = state.activeJournal();
  if (hasJournalLease(store)) {
    // Shared store is the wake schedule — claim due sleeps across all
    // instances (SKIP LOCKED; exactly one claimant wins a raced claim).
    for (;;) {
      const due = await store.claimDueSleep(instanceId, t, leaseMs);
      if (!due) break;
      sleepingRuns.delete(due.id);
      await resumeDurableRun(state, due.id, due.flow, due.input, live, true);
    }
    // Crash sweep: the boot orphan scan is once-only, so each tick also
    // reclaims `running` runs whose holder's lease has expired (same
    // takeover physics as Clock: lease expiry + next tick).
    for (const orphan of await store.listOrphans(t)) {
      if (orphan.status !== "running") continue;
      await resumeDurableRun(state, orphan.id, orphan.flow, orphan.input, live);
    }
    return;
  }
  // Custom store without the lease surface — in-process sleepers only.
  for (const [runId, sleeper] of [...sleepingRuns.entries()]) {
    if (t < sleeper.wakeAt) continue;
    sleepingRuns.delete(runId);
    const result = await loadDurable().runDurable({
      flow: sleeper.flow,
      input: sleeper.input,
      journalStore: store,
      runId,
      now: live,
      fx: durableResumeFx(state),
    });
    if (result.status === "sleeping") {
      sleepingRuns.set(runId, {
        flow: sleeper.flow,
        input: sleeper.input,
        wakeAt: result.wakeAt,
      });
    }
  }
}
