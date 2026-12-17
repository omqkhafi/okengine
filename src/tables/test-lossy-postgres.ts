/**
 * Test helper for okengine's own suites — not exported from `okengine/tables`.
 *
 * A TCP proxy in front of a real PostgreSQL server that loses the reply of a
 * COMMIT, deterministically. OKModel's own suites kill the backend after COMMIT
 * is sent; a proxy does the same thing without racing the server: it sees the
 * COMMIT go by, and then either lets the server run it and drops the connection
 * before the reply arrives (the write landed, the client never hears), or drops
 * the connection before the server ever sees the COMMIT (the server rolls the
 * transaction back).
 *
 * Only a transaction that has touched the armed marker (a table name in a
 * statement) is hit, so the engine's own transactions on the same connection
 * string are left alone.
 */
import { createServer, connect, type Server, type Socket } from "node:net";

/** What happens to the next transaction that touched the marker, at its COMMIT. */
export type LossyMode =
  /** The server runs COMMIT; the reply is dropped with the connection. The write landed. */
  | "lose-reply"
  /** The connection is dropped before the server sees COMMIT. The server rolls back. */
  | "drop-before"
  /**
   * For a statement that runs on its own, outside a transaction: the server runs the statement
   * that mentions the marker, and the reply is dropped with the connection. The write landed.
   */
  | "lose-statement";

/** A proxy that loses one COMMIT on demand. */
export interface LossyPostgres {
  /** The URL of the real database, host and port replaced by the proxy's. */
  readonly url: string;
  /** Lose the next COMMIT (or, for `lose-statement`, the next statement) that mentions `marker`. */
  arm(mode: LossyMode, marker: string): void;
  /** Refuse every new connection from now on (the question to the server cannot be asked). */
  refuseNewConnections(refuse: boolean): void;
  /** How many COMMITs were lost. */
  readonly lost: number;
  /** New connections refused so far. */
  readonly refused: number;
  /** Stop listening and drop every connection. */
  close(): Promise<void>;
}

/**
 * Listen on a free local port and forward to `targetUrl`'s server.
 *
 * @param targetUrl - The real database (`postgres://user@host:port/db`)
 */
export async function lossyPostgres(targetUrl: string): Promise<LossyPostgres> {
  const target = new URL(targetUrl);
  const targetPort = Number(target.port || 5432);
  let armed: { readonly mode: LossyMode; readonly marker: Buffer } | undefined;
  let refuse = false;
  const state = { lost: 0, refused: 0 };
  const sockets = new Set<Socket>();

  const server: Server = createServer((client) => {
    sockets.add(client);
    if (refuse) {
      state.refused += 1;
      client.destroy();
      return;
    }
    const upstream = connect({ host: target.hostname, port: targetPort });
    sockets.add(upstream);
    let touched = false;
    let dropReply = false;
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("data", (chunk: Buffer) => {
      if (armed?.mode === "lose-statement" && chunk.includes(armed.marker)) {
        armed = undefined;
        state.lost += 1;
        dropReply = true;
        upstream.write(chunk);
        return;
      }
      if (armed !== undefined && chunk.includes(armed.marker)) touched = true;
      if (armed !== undefined && touched && chunk.includes("COMMIT")) {
        const { mode } = armed;
        armed = undefined;
        state.lost += 1;
        if (mode === "drop-before") {
          end();
          return;
        }
        dropReply = true;
      }
      upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (dropReply) {
        end();
        return;
      }
      client.write(chunk);
    });
    client.on("error", end);
    upstream.on("error", end);
    client.on("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      client.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const url = new URL(targetUrl);
  url.hostname = "127.0.0.1";
  url.port = String(port);

  return {
    url: url.toString(),
    arm(mode, marker) {
      armed = { mode, marker: Buffer.from(marker) };
    },
    refuseNewConnections(value) {
      refuse = value;
    },
    get lost() {
      return state.lost;
    },
    get refused() {
      return state.refused;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
