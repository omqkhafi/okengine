/**
 * What `oke doctor` reads about the signed session context, as the app login:
 * whether that login can reach the signing keys, and how far the database's
 * clock is from the app's. Catalog reads only; no key is read.
 */

/** The answer of {@link probeSessionContext}. */
export interface SessionContextFacts {
  /** The login can read or write `okm_session_keys`, or is a member of its owner. */
  readonly keysReachable: boolean;
  /** The verifier's `maxAge` in milliseconds, when it could be read. */
  readonly maxAgeMs: number | undefined;
  /** Database clock minus app clock, in milliseconds. */
  readonly skewMs: number;
}

/**
 * The verifier's age check, as `okmodel` writes it. 0.12.4 and 0.12.5 write
 * `<= maxAge) is not true`; a database that has not been migrated since still
 * holds the 0.12.3 function, which writes `> maxAge`.
 */
const MAX_AGE = /OPERATOR\(pg_catalog\.(?:<=\)\s+(\d+)\)\s+is\s+not\s+true|>\)\s+(\d+))\s+then/;

/**
 * The `maxAge` written into the verifier `okm_ctx`, in milliseconds.
 *
 * @param verifier - The function's source
 * @returns The value, or `undefined` when the text holds no age check
 */
export function maxAgeOfVerifier(verifier: string): number | undefined {
  const found = MAX_AGE.exec(verifier);
  return found === null ? undefined : Number(found[1] ?? found[2]);
}

const SESSION_SQL = `
SELECT
  EXISTS (
    SELECT 1 FROM pg_class c
    WHERE c.relname = 'okm_session_keys' AND c.relkind = 'r' AND (
      has_table_privilege(c.oid, 'SELECT') OR has_any_column_privilege(c.oid, 'SELECT')
      OR has_table_privilege(c.oid, 'INSERT') OR has_any_column_privilege(c.oid, 'INSERT')
      OR has_table_privilege(c.oid, 'UPDATE') OR has_any_column_privilege(c.oid, 'UPDATE')
      OR has_table_privilege(c.oid, 'DELETE') OR has_table_privilege(c.oid, 'TRUNCATE')
      OR pg_has_role(c.relowner, 'USAGE')
    )
  ) AS keys_reachable,
  (SELECT count(*) FROM pg_class c WHERE c.relname = 'okm_session_keys' AND c.relkind = 'r') AS key_tables,
  (SELECT p.prosrc FROM pg_proc p WHERE p.proname = 'okm_ctx' LIMIT 1) AS verifier,
  extract(epoch from clock_timestamp()) * 1000 AS now_ms`;

/**
 * Read the signed context of the database behind the app login.
 *
 * @param url - The app login's `postgres://` URL
 * @returns The facts, or `undefined` when the database has no signed session
 */
export async function probeSessionContext(url: string): Promise<SessionContextFacts | undefined> {
  const sql = new Bun.SQL(url, { max: 1, connectionTimeout: 10 });
  try {
    await sql.unsafe("SELECT 1");
    const before = Date.now();
    const rows = (await sql.unsafe(SESSION_SQL)) as readonly Record<string, unknown>[];
    const after = Date.now();
    const row = rows[0];
    if (row === undefined || Number(row.key_tables) === 0) return undefined;
    return {
      keysReachable: row.keys_reachable === true,
      maxAgeMs: maxAgeOfVerifier(String(row.verifier ?? "")),
      skewMs: Number(row.now_ms) - (before + after) / 2,
    };
  } finally {
    await sql.close();
  }
}
