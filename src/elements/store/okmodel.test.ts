/**
 * OKModel client lifecycle behind `store.sql({ schema })`.
 *
 * Every case runs on PGlite (in-process) and, when `OKE_TEST_POSTGRES_URL` is
 * set, on real PostgreSQL through Bun.sql. The adapter is the real one; the
 * suite wraps its `connect` only to count clients and to hold `connected`.
 *
 * The OKM1520 case needs a migrated database, and `okm migrate apply` targets
 * PostgreSQL only, so it runs on real PostgreSQL alone.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { schema, table, t } from "okmodel/pg";
import { connect as connectBun } from "okmodel/pg/bun";
import { connect as connectPglite } from "okmodel/pg/pglite";
import { columnTenancy, global } from "okmodel/tenancy";
import type { DbDriverId } from "../../config/index.ts";
import { isolatedPostgres } from "../../tables/test-helpers.ts";
import {
  createModelLifecycle,
  type ModelConnect,
  type ModelTarget,
  type StoreModelClient,
} from "./okmodel.ts";

/** Its own database: the lifecycle cases count server-side connections to it. */
const LIVE_URL = (await isolatedPostgres())?.url;

const things = table(
  "things",
  { id: t.text().primaryKey(), name: t.text() },
  {
    tenancy: global("test"),
  },
);
const appSchema = schema({
  tables: [things],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

interface Variant {
  readonly name: string;
  readonly adapter: DbDriverId;
  readonly url: string;
}

const variants: Variant[] = [
  { name: "pglite", adapter: "pglite", url: "memory://" },
  ...(LIVE_URL ? [{ name: "postgres", adapter: "bun" as const, url: LIVE_URL }] : []),
];

if (!LIVE_URL) {
  console.log("skip: okmodel lifecycle on real postgres (set OKE_TEST_POSTGRES_URL)");
}

/** One client the wrapped adapter handed out. */
interface Seen {
  closed: boolean;
  /** The options `connect` was called with. */
  readonly options: Record<string, unknown>;
}

/**
 * The real adapter, observed. `hold` delays `connected`; `failWith` rejects it.
 */
function observe(options: { hold?: Promise<void>; failWith?: Error } = {}) {
  const seen: Seen[] = [];
  const connectFor = async (adapter: DbDriverId): Promise<ModelConnect> => {
    const real = (adapter === "pglite" ? connectPglite : connectBun) as unknown as ModelConnect;
    return async (url, connectOptions) => {
      const client = (await real(url, connectOptions)) as StoreModelClient;
      const entry: Seen = { closed: false, options: connectOptions };
      seen.push(entry);
      const wrapped: StoreModelClient = {
        connected: (async () => {
          await options.hold;
          if (options.failWith) throw options.failWith;
          await client.connected;
        })(),
        close: async () => {
          entry.closed = true;
          await client.close();
        },
      };
      // A rejected `connected` nobody awaits yet must not surface as unhandled.
      wrapped.connected.catch(() => undefined);
      return wrapped;
    };
  };
  return { seen, connectFor };
}

function target(variant: Variant, name = "app", schemaValue = appSchema): ModelTarget {
  return {
    name,
    schema: schemaValue as unknown as ModelTarget["schema"],
    url: variant.url,
  };
}

async function until(condition: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(5);
  }
}

/** Server-side connections to the test database, other than this one. */
async function openConnections(url: string): Promise<number> {
  const sql = new Bun.SQL(url, { max: 1 });
  try {
    const rows = (await sql`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
    `) as Array<{ n: number }>;
    return rows[0]?.n ?? 0;
  } finally {
    await sql.close();
  }
}

for (const variant of variants) {
  describe(`okmodel lifecycle — ${variant.name}`, () => {
    test("two concurrent starts open one client", async () => {
      const { seen, connectFor } = observe();
      const lifecycle = createModelLifecycle(variant.adapter, () => [target(variant)], connectFor);
      await Promise.all([lifecycle.start(), lifecycle.start()]);
      expect(seen).toHaveLength(1);
      expect(lifecycle.client("app")).toBeDefined();
      await lifecycle.stop();
      expect(seen[0]?.closed).toBe(true);
      expect(lifecycle.client("app")).toBeUndefined();
    });

    test("each store gets its own client", async () => {
      const { seen, connectFor } = observe();
      const lifecycle = createModelLifecycle(
        variant.adapter,
        () => [target(variant, "a"), target(variant, "b")],
        connectFor,
      );
      await lifecycle.start();
      expect(seen).toHaveLength(2);
      expect(lifecycle.client("a")).not.toBe(lifecycle.client("b"));
      await lifecycle.stop();
      expect(seen.every((s) => s.closed)).toBe(true);
    });

    test("stop during a slow start leaves no open connection", async () => {
      let release!: () => void;
      const hold = new Promise<void>((resolveHold) => (release = resolveHold));
      const { seen, connectFor } = observe({ hold });
      const before = LIVE_URL && variant.name === "postgres" ? await openConnections(LIVE_URL) : 0;
      const lifecycle = createModelLifecycle(variant.adapter, () => [target(variant)], connectFor);

      const started = lifecycle.start();
      await until(() => seen.length === 1);
      const stopped = lifecycle.stop();
      release();
      await Promise.all([started, stopped]);

      expect(seen).toHaveLength(1);
      expect(seen[0]?.closed).toBe(true);
      expect(lifecycle.client("app")).toBeUndefined();
      if (LIVE_URL && variant.name === "postgres") {
        // `before` can still hold connections the previous tests closed a moment ago,
        // so the count only ever falls to or below it; `===` never held then.
        await until(async () => (await openConnections(LIVE_URL)) <= before);
      }
    });

    test("db.pool.max reaches pooled adapters and never PGlite, which refuses it", async () => {
      const { seen, connectFor } = observe();
      const lifecycle = createModelLifecycle(
        variant.adapter,
        () => [{ ...target(variant), poolMax: 3 }],
        connectFor,
      );
      await lifecycle.start();

      expect(lifecycle.client("app")).toBeDefined();
      expect(seen).toHaveLength(1);
      expect(seen[0]?.options.max).toBe(variant.adapter === "pglite" ? undefined : 3);
      await lifecycle.stop();
    });

    test("a failed start also closes a client that was still opening", async () => {
      const { seen, connectFor } = observe();
      let release!: () => void;
      const hold = new Promise<void>((resolveHold) => (release = resolveHold));
      let calls = 0;
      // The first store's connect is slow; the second fails at once.
      const lifecycle = createModelLifecycle(
        variant.adapter,
        () => [target(variant, "a"), target(variant, "b")],
        async (adapter) => {
          if (++calls === 2) throw new Error("second store is down");
          await hold;
          return connectFor(adapter);
        },
      );
      const started = lifecycle.start();
      const rejected = expect(started).rejects.toThrow("second store is down");
      await Bun.sleep(5);
      release();
      await rejected;
      await until(() => seen.length === 1);
      expect(seen[0]?.closed).toBe(true);
    });

    test("a failed start closes what it opened, and a later start opens afresh", async () => {
      const failing = observe({ failWith: new Error("not ready") });
      const lifecycle = createModelLifecycle(
        variant.adapter,
        () => [target(variant)],
        failing.connectFor,
      );
      await expect(lifecycle.start()).rejects.toThrow("not ready");
      expect(failing.seen.every((s) => s.closed)).toBe(true);
      expect(lifecycle.client("app")).toBeUndefined();

      const healthy = observe();
      const again = createModelLifecycle(
        variant.adapter,
        () => [target(variant)],
        healthy.connectFor,
      );
      await again.start();
      expect(again.client("app")).toBeDefined();
      await again.stop();
    });

    test("stop without start, and a second stop, are harmless", async () => {
      const { seen, connectFor } = observe();
      const lifecycle = createModelLifecycle(variant.adapter, () => [target(variant)], connectFor);
      await lifecycle.stop();
      await lifecycle.start();
      await lifecycle.stop();
      await lifecycle.stop();
      expect(seen).toHaveLength(1);
      expect(seen[0]?.closed).toBe(true);
    });
  });
}

describe("okmodel lifecycle — database behind the app", () => {
  const maybe = LIVE_URL ? test : test.skip;
  const work: string[] = [];
  const databases: string[] = [];
  const admin = LIVE_URL ? new Bun.SQL(LIVE_URL, { max: 1 }) : undefined;

  afterAll(async () => {
    for (const dir of work) await rm(dir, { recursive: true, force: true });
    for (const name of databases) {
      await admin?.unsafe(`drop database if exists "${name}" with (force)`);
    }
    await admin?.close();
  });

  const source = (note: boolean) => `
import { schema, table, t } from "okmodel/pg";
import { columnTenancy, global } from "okmodel/tenancy";
const things = table("things", { id: t.text().primaryKey(), name: t.text()${
    note ? ", note: t.text().nullable()" : ""
  } }, { tenancy: global("test") });
export default schema({ tables: [things], tenancy: columnTenancy({ key: "tenantId", type: "text" }) });
`;

  async function okm(dir: string, url: string, ...args: string[]): Promise<string> {
    const proc = Bun.spawn([resolve("node_modules/.bin/okm"), ...args], {
      cwd: dir,
      env: { ...process.env, OKE_TEST_OKM_URL: url },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new Error(`okm ${args.join(" ")} exited ${code}\n${out}\n${err}`);
    return out;
  }

  maybe(
    "start fails with OKM1520 naming the migration, and leaves no client open",
    async () => {
      if (!LIVE_URL || !admin) return;
      const database = `oke_behind_${Math.random().toString(36).slice(2, 10)}`;
      databases.push(database);
      await admin.unsafe(`create database "${database}"`);
      const url = new URL(LIVE_URL);
      url.pathname = `/${database}`;

      // A project whose database has migration 0001 and whose app is at 0002.
      const dir = await mkdtemp(join(tmpdir(), "oke-okmodel-behind-"));
      work.push(dir);
      await mkdir(join(dir, "node_modules"));
      await symlink(resolve("node_modules/okmodel"), join(dir, "node_modules/okmodel"));
      await writeFile(
        join(dir, "okmodel.config.ts"),
        `import { defineConfig } from "okmodel/migrate";\nexport default defineConfig({ schema: "./schema.ts", database: process.env.OKE_TEST_OKM_URL! });\n`,
      );
      await writeFile(join(dir, "schema.ts"), source(false));
      await okm(dir, url.href, "generate", "init");
      await okm(dir, url.href, "migrate", "apply");
      await writeFile(join(dir, "schema.ts"), source(true));
      await okm(dir, url.href, "generate", "add_note");

      const app = (await import(join(dir, "schema.ts"))) as {
        default: unknown;
      };
      const { seen, connectFor } = observe();
      const lifecycle = createModelLifecycle(
        "bun",
        () => [
          {
            name: "app",
            schema: app.default as ModelTarget["schema"],
            url: url.href,
          },
        ],
        connectFor,
      );

      const error = (await lifecycle.start().catch((e: unknown) => e)) as Error & { code?: string };
      expect(error).toBeInstanceOf(Error);
      expect(error.code).toBe("OKM1520");
      expect(error.message).toContain("0001_init");
      expect(seen.every((s) => s.closed)).toBe(true);
      expect(lifecycle.client("app")).toBeUndefined();
      await until(async () => (await openConnections(url.href)) === 0);
    },
    60_000,
  );
});
