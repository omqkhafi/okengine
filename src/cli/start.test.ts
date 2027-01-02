/**
 * `oke start` as a child process: what the production image runs.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = join(ROOT, "src/cli/index.ts");
const HTTP = JSON.stringify(join(ROOT, "src/http.ts"));

/** Rate counters in memory: production defaults them to Redis, which is not here. */
const CONFIG = `{ drivers: { store: { kv: { prod: "memory" } } } }`;

const APP = `import { oke, on, flow, http } from ${HTTP};
on(http.get("/ping").public(), flow("main.ping", { effects: {}, do: () => ({ ok: true }) }));
on(
  http.get("/slow").public(),
  flow("main.slow", {
    effects: {},
    do: async () => {
      console.log("slow started");
      await Bun.sleep(300);
      return { ok: true };
    },
  }),
);
export const app = oke({ name: "start-fixture", config: ${CONFIG} });
`;

const dirs: string[] = [];
const children: Bun.Subprocess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A project whose only file is its entry, `src/app.ts`. */
async function project(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oke-start-"));
  dirs.push(dir);
  await Bun.write(join(dir, "src/app.ts"), source);
  return dir;
}

/** Spawn `oke start` and collect what it prints. */
function start(cwd: string, env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, CLI, "start"], {
    cwd,
    env: {
      ...process.env,
      PORT: "0",
      OKE_ROOT_DIR: cwd,
      // Production picks SMTP for channels; nothing here sends.
      SMTP_URL: "smtp://127.0.0.1:1",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  let output = "";
  const waiting = new Set<() => void>();
  const read = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const text = new TextDecoder();
    for await (const chunk of stream) {
      output += text.decode(chunk, { stream: true });
      for (const check of waiting) check();
    }
  };
  const closed = Promise.all([read(child.stdout), read(child.stderr)]);
  /** Resolve with the match, or fail with the output when the child ends first. */
  const until = (pattern: RegExp): Promise<RegExpMatchArray> =>
    new Promise((done, fail) => {
      const check = (): void => {
        const match = output.match(pattern);
        if (!match) return;
        waiting.delete(check);
        done(match);
      };
      waiting.add(check);
      check();
      void closed.then(() => fail(new Error(`oke start ended without ${pattern}:\n${output}`)));
    });
  /** The URL of the port the child reports. */
  const url = async (pattern: RegExp): Promise<string> =>
    `http://127.0.0.1:${(await until(pattern))[1]}`;
  return { child, until, url, closed, output: () => output };
}

const READY = /Backend\s+\S*?http:\/\/0\.0\.0\.0:(\d+)/;

describe("oke start (child process)", () => {
  test("serves an exported app, and stops on SIGTERM after the request in flight", async () => {
    const run = start(await project(APP), { OKE_ALLOWED_HOSTS: "api.example.com, .example.org" });
    const url = await run.url(READY);

    expect((await fetch(`${url}/ping`)).status).toBe(200);
    for (const [host, status] of [
      ["api.example.com", 200],
      ["a.example.org", 200],
      ["evil.example.net", 403],
    ] as const) {
      expect((await fetch(`${url}/ping`, { headers: { host } })).status).toBe(status);
    }
    const head = await fetch(`${url}/ping`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const slow = fetch(`${url}/slow`);
    await run.until(/slow started/);
    run.child.kill("SIGTERM");
    expect((await slow).status).toBe(200);
    expect(await run.child.exited).toBe(0);
  });

  test.each([
    ["alone", ""],
    ["and exports app", "export { app };"],
  ])("leaves an entry that serves %s to serve", async (_label, exported) => {
    const dir = await project(`import { createBunRuntime, oke, on, flow, http } from ${HTTP};
on(http.get("/ping").public(), flow("main.ping", { effects: {}, do: () => ({ ok: true }) }));
const app = oke({ name: "self-served", config: ${CONFIG} });
const handle = createBunRuntime().serve(app, { port: 0 });
console.log("self on " + handle.port);
${exported}
`);
    const run = start(dir);
    const url = await run.url(/self on (\d+)/);
    expect((await fetch(`${url}/ping`)).status).toBe(200);
    expect(run.child.exitCode).toBeNull();
    run.child.kill("SIGTERM");
    expect(await run.child.exited).toBe(143);
    expect(run.output()).not.toContain("Backend");
    expect(run.output().match(/serves by itself/g)).toHaveLength(1);
  });

  test("serves the app when the entry opens a side server", async () => {
    const run = start(
      await project(`${APP}
const metrics = Bun.serve({ port: 0, fetch: () => new Response("metrics") });
console.log("metrics on " + metrics.port);
`),
    );
    const metrics = await run.url(/metrics on (\d+)/);
    const url = await run.url(READY);
    expect((await fetch(`${url}/ping`)).status).toBe(200);
    expect(await (await fetch(metrics)).text()).toBe("metrics");
    expect(run.output()).not.toContain("serves by itself");
    run.child.kill("SIGTERM");
    expect(await run.child.exited).toBe(0);
  });

  test("leaves an entry that listens on PORT with its own Bun.serve", async () => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port;
    await probe.stop(true);
    const run = start(
      await project(`${APP}
Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response("own") });
`),
      { PORT: String(port) },
    );
    await run.until(/serves by itself/);
    expect(await (await fetch(`http://127.0.0.1:${port}/ping`)).text()).toBe("own");
    expect(run.output()).not.toContain("Backend");
  });

  test("exits non-zero when boot fails", async () => {
    const dir = await project(`import { oke } from ${HTTP};
export const app = oke({ name: "no-secret", gate: { auth: { emailAndPassword: { enabled: true } } } });
`);
    const run = start(dir, { OKE_AUTH_SECRET: "" });
    expect(await run.child.exited).toBe(1);
    await run.closed;
    expect(run.output()).toContain("secret is required in production");
  });

  test("exits non-zero when the entry serves nothing", async () => {
    const run = start(await project("export const other = 1;\n"));
    expect(await run.child.exited).toBe(1);
    await run.closed;
    expect(run.output()).toContain("served nothing");
  });
});
