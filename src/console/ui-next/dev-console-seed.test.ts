/**
 * `bun run dev:console:seed`, on free ports: the server starts, serves the app,
 * and its proxy reaches the seeded kernel with the printed login.
 */

import { expect, test } from "bun:test";
import { join } from "node:path";

import { findFreePort } from "../../cli/ports.ts";
import { UI_NEXT_DEV_OPERATOR } from "./ui-next-dev-operator.ts";

const ROOT = join(import.meta.dir, "../../..");

test("the seeded dev server starts and answers", async () => {
  const kernelPort = await findFreePort(18_533);
  const port = await findFreePort(18_633, new Set([kernelPort]));
  const { OKE_CONSOLE_KERNEL: _skip, OKE_CONSOLE_PROXY: _proxy, ...env } = process.env;
  const vite = Bun.spawn(
    [
      ...["bunx", "--bun", "vite", "--config", "src/console/ui-next/vite.config.ts"],
      ...["--host", "127.0.0.1", "--port", String(port)],
    ],
    {
      cwd: ROOT,
      env: { ...env, OKE_CONSOLE_SEEDED: "1", OKE_CONSOLE_KERNEL_PORT: String(kernelPort) },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    const stderr = new Response(vite.stderr).text();
    let out = "";
    const decoder = new TextDecoder();
    for await (const chunk of vite.stdout) {
      out += decoder.decode(chunk, { stream: true });
      if (out.includes(`:${port}`)) break; // Vite prints its URL once it listens.
    }
    if (!out.includes(`:${port}`)) throw new Error(`vite stopped: ${out}${await stderr}`);
    expect(out).toContain("[oke] console ready");

    const origin = `http://127.0.0.1:${port}`;
    const page = await fetch(origin);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("/src/main.tsx");
    const status = await fetch(`${origin}/console/setup/status`);
    expect(await status.json()).toMatchObject({ data: { setupClosed: true } });
    const login = await fetch(`${origin}/console/session/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(UI_NEXT_DEV_OPERATOR),
    });
    expect(login.status).toBe(200);
  } finally {
    vite.kill();
    await vite.exited;
  }
}, 60_000);
