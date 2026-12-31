/** One session per user, read while the sign-in that replaces it has not committed. */

import { describe, expect, test } from "bun:test";

import type { SqlConnection, SqlRow } from "../drivers/types.ts";
import { createSqlSessionStore } from "./session-sql.ts";

const T0 = 1_000_000_000;

const oldSession = (revokedAt: number | null): SqlRow => ({
  id: "old",
  plane: "user",
  principal_id: "u1",
  family_id: "old-family",
  revoked_at: revokedAt,
  created_at: T0,
  expires_at: T0 + 60_000,
  last_active_at: T0,
  scopes: "[]",
  audience: null,
});

/** A database with one session, whose transaction waits before it commits. */
function heldOpen() {
  let committed: number | null = null;
  let staged: number | null = null;
  const atCommit = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const conn: SqlConnection = {
    driverId: "postgres",
    async query(text) {
      if (text.startsWith("WITH families AS")) {
        staged = T0 + 1;
        return [{ family_id: "old-family" }];
      }
      return /^SELECT .* WHERE id = \?$/s.test(text) ? [oldSession(committed)] : [];
    },
    exec: async () => ({ changes: 0 }),
    async transaction(fn) {
      const result = await fn(conn);
      atCommit.resolve();
      await commit.promise;
      committed = staged;
      return result;
    },
    close: async () => {},
  };
  return { conn, atCommit: atCommit.promise, commit: commit.resolve };
}

describe("SQL session store, one session per user", () => {
  test("a read before the commit does not keep the old session valid", async () => {
    const db = heldOpen();
    const sessions = createSqlSessionStore(db.conn);
    const issued = sessions.issue(
      {
        id: "new",
        plane: "user",
        principalId: "u1",
        familyId: "new-family",
        revokedAt: null,
        createdAt: T0 + 1,
        expiresAt: T0 + 60_000,
        lastActiveAt: T0 + 1,
        scopes: [],
      },
      {
        id: "token",
        sessionId: "new",
        familyId: "new-family",
        hash: "h",
        expiresAt: T0 + 60_000,
        usedAt: null,
        revokedAt: null,
      },
      { single: true, accessTtlMs: 60_000 },
    );
    await db.atCommit;
    expect((await sessions.find("old", T0 + 2))?.revokedAt).toBeNull();
    db.commit();
    await issued;
    expect((await sessions.find("old", T0 + 3))?.revokedAt).toBe(T0 + 1);
  });
});
