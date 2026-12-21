/**
 * The Database panel: an OKModel app shows its state (pending migrations, drift,
 * PostgreSQL floor, extensions) and cards for `okm`; a legacy app is the panel it was.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { createElement } from "react";

import { executeOkModelDb } from "../../okmodel/db.ts";
import {
  okModelApp,
  notesSchema,
  TAGS_TABLE,
  type OkModelFixture,
} from "../../okmodel/test-helpers.ts";
import { isolatedPostgres, OKE_TEST_POSTGRES_URL } from "../../../tables/test-helpers.ts";
import { DatabasePanel } from "./Database.tsx";

class FakeStdout extends EventEmitter {
  frames: string[] = [];
  columns = 120;
  isTTY = false;
  write(chunk: string): boolean {
    this.frames.push(chunk);
    return true;
  }
  get last(): string {
    return this.frames.at(-1) ?? "";
  }
}

class FakeStdin extends EventEmitter {
  isTTY = false;
  setEncoding(): void {}
  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
  ref(): void {}
  unref(): void {}
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function show(cwd: string, until: (frame: string) => boolean): Promise<string> {
  const stdout = new FakeStdout();
  const instance = render(
    createElement(DatabasePanel, {
      cwd,
      active: false,
      onLog: () => {},
      onStatus: () => {},
    }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: new FakeStdin() as unknown as NodeJS.ReadStream,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    },
  );
  cleanups.push(() => instance.unmount());
  const deadline = Date.now() + 20_000;
  while (!until(stdout.last) && Date.now() < deadline) await Bun.sleep(50);
  return stdout.last;
}

describe("Database panel", () => {
  test("a legacy app: the drizzle-kit panel, with Studio", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oke-panel-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const frame = await show(dir, (f) => f.includes("Studio"));
    expect(frame).toContain("Domain schema via drizzle-kit");
    expect(frame).toContain("[T] Studio");
    expect(frame).not.toContain("OKModel");
    // Give the (empty) state read time to settle: the legacy panel must not change.
    await Bun.sleep(300);
  });

  describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)("an OKModel app (real PostgreSQL)", () => {
    test("shows pending migrations, drift, the floor, and the extensions", async () => {
      const db = await isolatedPostgres();
      const savedUrl = process.env.DATABASE_URL;
      delete process.env.DATABASE_URL;
      const fixture: OkModelFixture = await okModelApp();
      cleanups.push(async () => {
        if (savedUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = savedUrl;
        await fixture.cleanup();
      });
      await fixture.envLocal(db!.url);
      const run = { cwd: fixture.root, env: "dev" as const, write: () => {} };
      await executeOkModelDb("generate", { ...run, name: "init" });
      await executeOkModelDb("migrate", run);
      // A second migration on disk and not applied: one pending, and the schema is ahead of the database.
      await fixture.schema(notesSchema("", TAGS_TABLE));
      await executeOkModelDb("generate", { ...run, name: "add_tags" });

      const frame = await show(fixture.root, (f) => f.includes("drift"));
      expect(frame).toContain("Schema on OKModel (okm)");
      expect(frame).toMatch(/migrations\s+1 pending: 0002_add_tags/);
      expect(frame).toMatch(/drift\s+1 finding\(s\): OKM1520/);
      expect(frame).toContain("PostgreSQL  15 or later · extensions: none");
      expect(frame).toContain("[S] Status");
      expect(frame).toContain("[C] Check");
      expect(frame).not.toContain("Studio");
      expect(frame).not.toContain(db!.url);
    });
  });
});
