import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lazySchema, lazyZ, loadZod, once, tryLoadZod } from "./zod.ts";

describe("lazy zod helpers", () => {
  test("once builds one value, on the first call", () => {
    let built = 0;
    const get = once(() => ({ n: ++built }));
    expect(built).toBe(0);
    expect(get()).toBe(get());
    expect(built).toBe(1);
  });

  test("loadZod and tryLoadZod return the installed module", () => {
    expect(loadZod("test").z.string().parse("a")).toBe("a");
    expect(tryLoadZod()).toBe(loadZod("test"));
  });

  test("lazyZ forwards members to zod", () => {
    const z = lazyZ("test");
    expect(z.object({ a: z.number() }).parse({ a: 1 })).toEqual({ a: 1 });
    expect("object" in z).toBe(true);
  });

  test("lazySchema builds on the first validate and validates like the real schema", async () => {
    let built = 0;
    const schema = lazySchema(() => {
      built += 1;
      const { z } = loadZod("test");
      return z.object({ email: z.string() }) as never;
    });
    expect(built).toBe(0);
    expect(await schema["~standard"].validate({ email: "a@b.c" })).toEqual({
      value: { email: "a@b.c" },
    });
    const bad = await schema["~standard"].validate({ email: 1 });
    expect("issues" in bad && bad.issues?.length).toBeGreaterThan(0);
    expect(built).toBe(1);
  });
});

const ROOT = join(import.meta.dir, "../..");

/** A copy of `src/` whose `node_modules` has no `zod`, `ajv` or `ajv-formats`. */
let isolated: string;

beforeAll(() => {
  isolated = mkdtempSync(join(tmpdir(), "oke-no-peers-"));
  cpSync(join(ROOT, "src"), join(isolated, "src"), { recursive: true });
  cpSync(join(ROOT, "manifest.v1.schema.json"), join(isolated, "manifest.v1.schema.json"));
  cpSync(join(ROOT, "package.json"), join(isolated, "package.json"));
  mkdirSync(join(isolated, "node_modules"));
  for (const name of readdirSync(join(ROOT, "node_modules"))) {
    if (name === "zod" || name === "ajv" || name === "ajv-formats") continue;
    symlinkSync(join(ROOT, "node_modules", name), join(isolated, "node_modules", name));
  }
});

afterAll(() => rmSync(isolated, { recursive: true, force: true }));

/** Run `body` in Bun with `cwd` set to the copy, where the optional peers do not resolve. */
async function inIsolatedCopy(body: string): Promise<{ code: number; out: string }> {
  const script = join(isolated, "probe.ts");
  writeFileSync(script, body);
  const proc = Bun.spawn(["bun", script], { cwd: isolated, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: `${stdout}${stderr}` };
}

describe("optional peers are not needed to import", () => {
  test("the copy really has no zod or ajv", async () => {
    const { out } = await inIsolatedCopy(
      `for (const m of ["zod", "ajv"]) { try { await import(m); console.log("found " + m); } catch { console.log("missing " + m); } }`,
    );
    expect(out).toContain("missing zod");
    expect(out).toContain("missing ajv");
  });

  test("the main entry, auth, plugins, store and the Console import", async () => {
    const files = [
      "index.ts",
      "auth/index.ts",
      "plugins/index.ts",
      "elements/store.ts",
      "console/server/index.ts",
    ];
    const { code, out } = await inIsolatedCopy(
      `${files.map((f) => `await import("./src/${f}");`).join("\n")}\nconsole.log("imported");`,
    );
    expect(out).toContain("imported");
    expect(code).toBe(0);
  });

  test("zod is requested, by name, when a Zod contract is first built", async () => {
    const { out } = await inIsolatedCopy(`
      const { oauth } = await import("./src/plugins/index.ts");
      try { oauth({}); console.log("no error"); } catch (err) { console.log(String(err)); }
    `);
    expect(out).toMatch(/requires optional peer `zod`\. Install it with `bun add zod`/);
  });

  test("ajv is requested, by name, when a Manifest is first validated", async () => {
    const { out } = await inIsolatedCopy(`
      const { validateManifest } = await import("./src/manifest/validate.ts");
      try { await validateManifest({}); console.log("no error"); } catch (err) { console.log(String(err)); }
    `);
    expect(out).toMatch(/requires optional peer `ajv`\. Install it with `bun add ajv`/);
  });
});
