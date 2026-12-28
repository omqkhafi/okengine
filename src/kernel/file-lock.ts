/**
 * Cross-process mutex for the file-backed stores.
 *
 * The lock is a SQLite write transaction, so the OS drops it when its holder
 * dies. A lock that is a file or directory on disk outlives a SIGKILL and
 * blocks every other process from then on.
 */

/**
 * Run `fn` while holding the exclusive lock for `path`.
 *
 * @param path - File the lock guards; the lock itself is `<path>.lockdb`
 * @param label - Caller name for the timeout error
 * @param fn - Critical section
 */
export async function withFileLock<T>(
  path: string,
  label: string,
  fn: () => Promise<T>,
): Promise<T> {
  const { Database } = await import("bun:sqlite");
  const lockPath = `${path}.lockdb`;
  const db = new Database(lockPath);
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        db.run("BEGIN IMMEDIATE");
        break;
      } catch (err) {
        if ((err as { code?: string }).code !== "SQLITE_BUSY") throw err;
        if (attempt === 2_000) throw new Error(`${label}: lock timeout on ${lockPath}`);
        await Bun.sleep(2);
      }
    }
    return await fn();
  } finally {
    // Closing rolls the empty transaction back and releases the lock.
    db.close();
  }
}
