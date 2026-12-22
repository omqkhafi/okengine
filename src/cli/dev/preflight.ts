/**
 * Checks that run before a dev session does any work.
 *
 * @module
 */

/**
 * Probe `docker info` — throws a clear error when the daemon is unavailable.
 */
export async function assertDockerDaemon(): Promise<void> {
  const proc = Bun.spawn(["docker", "info"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code === 0) return;
  const detail = stderr.trim();
  throw new Error(
    "oke dev: Docker daemon unavailable — start Docker Desktop (or the Docker daemon) and retry" +
      (detail ? `\n${detail}` : ""),
  );
}
