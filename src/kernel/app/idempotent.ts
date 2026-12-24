/**
 * Run a flow under its `Idempotency-Key` claim.
 *
 * @module
 */

import { encodeExecuteResult, encodeFailure } from "../../compiler/response.ts";
import { runDetached } from "../abort-scope.ts";
import {
  contextRefusalOf,
  isOkmForbidden,
  isOkmUnavailable,
  isOutcomeUnknown,
} from "../outcome-unknown.ts";
import { fail } from "../errors.ts";
import { isFlowFailure } from "../hooks.ts";
import {
  createJournal,
  isJournalLeaseBusy,
  isJournalSuspend,
  JournalLeaseBusy,
  type JournalSession,
} from "../journal.ts";
import type { IdempotencyAttempt } from "../idempotency.ts";
import type { RunContext } from "./state.ts";
import { invokeCached } from "./cached-invoke.ts";
import { loadIdempotency, loadFx } from "../app-load.ts";

/** What the claim step needs beyond the execution context. */
export interface ClaimContext {
  readonly claiming: boolean;
  readonly idemAttempt: IdempotencyAttempt | undefined;
  readonly rawIdemHeader: string | null;
  readonly journalSlot: { session?: JournalSession } | undefined;
  readonly openJournal: () => ReturnType<typeof createJournal>;
}

/**
 * Claim, run, and store the response — or just run when no claim applies.
 *
 * @param run - Execution context
 * @param claim - Claim inputs
 * @param validated - Validated input
 */
export async function runClaimed(
  rc: RunContext,
  claim: ClaimContext,
  validated: unknown,
): Promise<unknown> {
  const { state, flowDef, booted, fx, ledger, now, inv, principals } = rc;
  const { inflightRuns } = state;
  const { claiming, idemAttempt, rawIdemHeader, journalSlot, openJournal } = claim;
  if (!claiming || idemAttempt === undefined) return invokeCached(rc, validated);
  const policy = loadIdempotency();
  const classified = policy.classifyIdempotencyKey(rawIdemHeader);
  if (classified === "missing") {
    return policy.idempotencyErrorResponse("IdempotencyKeyMissing");
  }
  if (classified === "invalid") {
    return policy.idempotencyErrorResponse("IdempotencyKeyInvalid");
  }
  const idemStore = state.activeJournal().store.idempotency;
  if (!idemStore) return invokeCached(rc, validated);
  const scope = {
    tenant: fx.tenant.id ?? "",
    principal: policy.idempotencyPrincipal(fx.auth),
    flow: flowDef.name,
    key: classified,
  };
  const claimToken = crypto.randomUUID();
  const leaseMs = state.activeJournal().leaseMs;
  const claimed = await idemStore
    .claim({
      scope,
      fingerprint: policy.idempotencyFingerprint(flowDef.name, validated),
      claimToken,
      now: now(),
      leaseMs,
      ttlMs: idemAttempt.ttlMs,
    })
    .catch((err: unknown) => {
      // The flow has not run: a lost reply here leaves, at most, a claim that
      // lapses with its lease. It is not an unknown outcome of the request's work.
      if (isOutcomeUnknown(err)) throw fail("ServiceUnavailable", {});
      throw err;
    });
  if (claimed.kind === "mismatch") {
    return policy.idempotencyErrorResponse("IdempotencyKeyReused");
  }
  if (claimed.kind === "in_progress") {
    return policy.idempotencyErrorResponse("IdempotencyInProgress", claimed.retryAfterSeconds);
  }
  if (claimed.kind === "replay") return policy.replayResponse(claimed.row);
  inv.claimHeld = true;

  if (booted && flowDef.durable) {
    const journal = openJournal();
    const resumeId = claimed.kind === "reclaimed" ? claimed.row.runId : undefined;
    try {
      if (resumeId && inflightRuns.has(resumeId)) {
        throw new JournalLeaseBusy(resumeId);
      }
      const session = resumeId
        ? await journal.resume(resumeId)
        : await journal.start(flowDef.name, validated);
      if (journalSlot) journalSlot.session = session;
      inv.journalSession = session;
      inflightRuns.add(session.runId);
      const tenantId = principals?.tenant.id ?? fx.tenant.id;
      if (tenantId) await session.stampTenant(tenantId);
      await idemStore.attachRun(scope, claimToken, session.runId);
    } catch (err) {
      if (isJournalLeaseBusy(err)) {
        await idemStore.forfeit(scope, claimToken);
        return policy.idempotencyErrorResponse("IdempotencyInProgress", 1);
      }
      await idemStore.remove(scope, claimToken);
      throw err;
    }
  }

  const timer = setInterval(
    () => {
      // Advisory: a renewal that fails leaves the lease to the next tick.
      idemStore.renew(scope, claimToken, now() + leaseMs).catch(() => undefined);
    },
    Math.max(5, Math.floor(leaseMs / 3)),
  );
  if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();

  // The flow has already answered. A claim write whose outcome is unknown, even after
  // the store sent it twice, must not replace that answer: the claim lapses with its lease.
  const settleClaim = async (work: () => Promise<unknown>): Promise<void> => {
    try {
      await work();
    } catch (err) {
      if (!isOutcomeUnknown(err)) throw err;
    }
  };
  const storeEncoded = async (encoded: {
    readonly status: number;
    readonly headers: { get(name: string): string | null };
    text(): Promise<string>;
  }): Promise<void> => {
    const stored = await policy.storedFromResponse(encoded);
    if (!stored) {
      await idemStore.remove(scope, claimToken);
      return;
    }
    await settleClaim(() =>
      idemStore.complete(scope, claimToken, stored, inv.journalSession?.runId),
    );
  };
  try {
    const output = await runDetached(() => invokeCached(rc, validated));
    if (loadFx().isJsonStreamResult(output)) {
      await idemStore.remove(scope, claimToken);
      return output;
    }
    if (output instanceof Response) {
      const contentType = output.headers.get("content-type") ?? "";
      const buffered =
        output.status === 204 || contentType.includes("json") || contentType.startsWith("text/");
      if (!buffered || contentType.includes("text/event-stream")) {
        await idemStore.remove(scope, claimToken);
        return output;
      }
      await storeEncoded(output.clone());
      return output;
    }
    await storeEncoded(
      await encodeExecuteResult({
        output: isFlowFailure(output) ? undefined : output,
        failure: isFlowFailure(output) ? output : undefined,
      }),
    );
    return output;
  } catch (err) {
    if (flowDef.durable && isJournalSuspend(err)) {
      await idemStore.complete(
        scope,
        claimToken,
        { status: 204, body: "" },
        inv.journalSession?.runId,
      );
      throw err;
    }
    if (
      isOutcomeUnknown(err) ||
      isOkmUnavailable(err) ||
      isOkmForbidden(err) ||
      contextRefusalOf(err) !== undefined
    ) {
      // Never stored: an unknown outcome is not an answer, and an
      // `unavailable` or refused (403) call did not happen. Release the
      // claim so the same key runs the flow again.
      await settleClaim(() => idemStore.remove(scope, claimToken));
    } else if (policy.attemptedMutation(ledger.entries) || idemAttempt.usesRaw) {
      await storeEncoded(encodeFailure(fail("InternalError", {})));
    } else {
      await settleClaim(() => idemStore.remove(scope, claimToken));
    }
    throw err;
  } finally {
    clearInterval(timer);
  }
}
