/**
 * Idempotency claims and stored responses on the OKModel client —
 * `oke_idempotency`. Same rows and same claim rules as
 * `createPostgresIdempotencyStore` in `kernel/idempotency-store.ts`: one winner
 * per `(tenant, principal, flow, key)` through the primary key, a crashed
 * holder's token compare-and-set, a lease, and a stored response until expiry.
 *
 * The writes that belong to one logical step take an optional OKModel `tx`, so
 * the application can claim, store the response, and write its own rows in one
 * transaction. Without one each call is one statement, or a few that each stand
 * on their own, and opens no transaction.
 */
import { lte } from "okmodel/pg";

import {
  decideClaim,
  freshRow,
  idempotencyRowFromStored,
  IDEMPOTENCY_PURGE_INTERVAL_MS,
  serial,
  storedResponseHeaders,
  type ClaimInput,
  type ClaimResult,
  type IdempotencyRow,
  type IdempotencyScope,
  type IdempotencyStore,
  type StoredResponse,
} from "../kernel/idempotency-store.ts";
import { mapped, resend, sole, type EngineDb, type EngineTables, type EngineTx } from "./db.ts";

/** {@link IdempotencyStore} whose writes can join the caller's transaction. */
export interface ModelIdempotencyStore extends IdempotencyStore {
  claim(input: ClaimInput, tx?: EngineTx): Promise<ClaimResult>;
  complete(
    scope: IdempotencyScope,
    token: string,
    response: StoredResponse,
    runId?: string,
    tx?: EngineTx,
  ): Promise<boolean>;
  remove(scope: IdempotencyScope, token: string, tx?: EngineTx): Promise<boolean>;
  renew(
    scope: IdempotencyScope,
    token: string,
    leaseExpiresAt: number,
    tx?: EngineTx,
  ): Promise<boolean>;
  attachRun(scope: IdempotencyScope, token: string, runId: string, tx?: EngineTx): Promise<boolean>;
}

/**
 * Idempotency store over the engine client.
 *
 * @param db - The engine tables on the app's OKModel client
 */
export function createModelIdempotencyStore(db: EngineDb): ModelIdempotencyStore {
  const held = new Set<string>();
  const exclusive = serial();
  let lastPurge = 0;

  const where = (scope: IdempotencyScope) => ({
    tenant: scope.tenant,
    principal: scope.principal,
    flow: scope.flow,
    key: scope.key,
  });

  const load = async (tx: EngineTables, scope: IdempotencyScope) => {
    const row = await tx.oke_idempotency.one({ where: where(scope) });
    return row === null ? undefined : idempotencyRowFromStored(row);
  };

  const insert = async (tx: EngineTables, input: ClaimInput): Promise<boolean> => {
    const row = freshRow(input);
    const inserted = await tx.oke_idempotency.insert(
      {
        tenant: row.tenant,
        principal: row.principal,
        flow: row.flow,
        key: row.key,
        fingerprint: row.fingerprint,
        status: "in_progress",
        claimToken: row.claimToken,
        leaseExpiresAt: row.leaseExpiresAt,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
      },
      { onConflict: "ignore" },
    );
    return inserted !== null;
  };

  return {
    claim(input, tx) {
      // Every statement here stands on its own: the key's primary key picks one
      // winner, and each later write names the row it expects. Only a caller's
      // transaction makes them one unit.
      return exclusive(() =>
        mapped(async () => {
          const t = sole(db, tx);
          if (input.now - lastPurge >= IDEMPOTENCY_PURGE_INTERVAL_MS) {
            lastPurge = input.now;
            await t.oke_idempotency.delete({
              where: { expiresAt: lte(input.now) },
            });
          }
          if (await insert(t, input)) {
            held.add(input.claimToken);
            return { kind: "claimed" as const, row: freshRow(input) };
          }
          const decision = decideClaim(await load(t, input.scope), input, held);
          switch (decision.op) {
            case "insert":
              // The row in the way has expired (or just went): clear it, then take the key.
              await t.oke_idempotency.delete({
                where: { ...where(input.scope), expiresAt: lte(input.now) },
              });
              if (await insert(t, input)) {
                held.add(input.claimToken);
                return { kind: "claimed" as const, row: freshRow(input) };
              }
              return { kind: "in_progress" as const, retryAfterSeconds: 1 };
            case "mismatch":
              return { kind: "mismatch" as const };
            case "replay":
              return { kind: "replay" as const, row: decision.row };
            case "busy":
              return {
                kind: "in_progress" as const,
                retryAfterSeconds: decision.retryAfterSeconds,
              };
            case "reclaim": {
              const updated = await t.oke_idempotency.update({
                where: {
                  ...where(input.scope),
                  claimToken: decision.row.claimToken,
                  status: "in_progress",
                },
                set: {
                  claimToken: input.claimToken,
                  leaseExpiresAt: input.now + input.leaseMs,
                },
              });
              if (updated.count < 1) return { kind: "in_progress" as const, retryAfterSeconds: 1 };
              held.delete(decision.row.claimToken);
              held.add(input.claimToken);
              return {
                kind: "reclaimed" as const,
                row: {
                  ...decision.row,
                  claimToken: input.claimToken,
                  leaseExpiresAt: input.now + input.leaseMs,
                },
              };
            }
          }
        }),
      );
    },
    complete(scope, token, response, runId, tx) {
      return exclusive(async () => {
        // The same row, the same values: a lost reply is answered by sending it again.
        const updated = await mapped(() =>
          resend(() =>
            sole(db, tx).oke_idempotency.update({
              where: { ...where(scope), claimToken: token },
              set: {
                status: "completed",
                responseStatus: response.status,
                responseHeaders: storedResponseHeaders(response),
                responseBody: response.body,
                ...(runId !== undefined ? { runId } : {}),
              },
            }),
          ),
        );
        if (updated.count > 0) held.delete(token);
        return updated.count > 0;
      });
    },
    remove(scope, token, tx) {
      return exclusive(async () => {
        let resent = false;
        const removed = await mapped(() =>
          resend(
            () =>
              sole(db, tx).oke_idempotency.delete({
                where: { ...where(scope), claimToken: token },
              }),
            () => (resent = true),
          ),
        );
        // A second send that finds nothing means the first one landed.
        const gone = removed.count > 0 || resent;
        if (gone) held.delete(token);
        return gone;
      });
    },
    renew(scope, token, leaseExpiresAt, tx) {
      return exclusive(async () => {
        if (!held.has(token)) return false;
        const updated = await mapped(() =>
          resend(() =>
            sole(db, tx).oke_idempotency.update({
              where: {
                ...where(scope),
                claimToken: token,
                status: "in_progress",
              },
              set: { leaseExpiresAt },
            }),
          ),
        );
        return updated.count > 0;
      });
    },
    attachRun(scope, token, runId, tx) {
      return exclusive(async () => {
        const updated = await mapped(() =>
          resend(() =>
            sole(db, tx).oke_idempotency.update({
              where: { ...where(scope), claimToken: token },
              set: { runId },
            }),
          ),
        );
        return updated.count > 0;
      });
    },
    forfeit(scope, token) {
      return exclusive(async () => {
        held.delete(token);
        const next = crypto.randomUUID();
        let resent = false;
        const updated = await mapped(() =>
          resend(
            () =>
              db.oke_idempotency.update({
                where: {
                  ...where(scope),
                  claimToken: token,
                  status: "in_progress",
                },
                set: { claimToken: next, leaseExpiresAt: 0 },
              }),
            () => (resent = true),
          ),
        );
        // A second send that finds nothing means the first one landed.
        return updated.count > 0 || resent;
      });
    },
    read(scope): Promise<IdempotencyRow | undefined> {
      return exclusive(async () => {
        const row = await mapped(() => db.oke_idempotency.one({ where: where(scope) }));
        return row === null ? undefined : idempotencyRowFromStored(row);
      });
    },
    purgeExpired(now) {
      return exclusive(async () => {
        lastPurge = now;
        await mapped(() => db.oke_idempotency.delete({ where: { expiresAt: lte(now) } }));
      });
    },
  };
}
