/**
 * A start that fails after the store and the queue opened, on a real PostgreSQL
 * server: it leaves no connection, and it takes none of the jobs a healthy app
 * sends. The failing starts use a login of their own, so their connections are
 * counted exactly. Skipped without `OKE_TEST_POSTGRES_URL`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "okmodel/pg";
import { open as openBun } from "okmodel/pg/bun";
import { columnTenancy } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { resetSignals, signal } from "../elements/signal/declare.ts";
import { resetStores, store } from "../elements/store/declare.ts";
import { appLoginFor, isolatedPostgres, type IsolatedPostgres } from "../tables/test-helpers.ts";
import { okeTables } from "../tables/index.ts";
import { oke, type OkeApp } from "./app.ts";
import { bootApplication, type BootOptions } from "./boot.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";

const engineSchema = schema({
  tables: [...okeTables],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

const database: IsolatedPostgres | undefined = await isolatedPostgres();

describe.skipIf(database === undefined)("a failed start on real PostgreSQL", () => {
  let harness: { close(): Promise<void> };
  let healthyLogin: Awaited<ReturnType<typeof appLoginFor>>;
  let failingLogin: Awaited<ReturnType<typeof appLoginFor>>;
  let app: OkeApp | undefined;
  const saved = { database: process.env.DATABASE_URL, smtp: process.env.SMTP_URL };
  const savedEmail = process.env.OKE_CHANNEL_EMAIL_URL;

  beforeAll(async () => {
    harness = await testing(openBun({ url: database!.url }), { schema: engineSchema });
    healthyLogin = await appLoginFor(database!.url);
    failingLogin = await appLoginFor(database!.url);
    delete process.env.SMTP_URL;
    delete process.env.OKE_CHANNEL_EMAIL_URL;
    resetBindings();
    resetFlowSeq();
    resetSignals();
    resetStores();
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
    await harness.close();
    await healthyLogin.drop();
    await failingLogin.drop();
    for (const [name, value] of [
      ["DATABASE_URL", saved.database],
      ["SMTP_URL", saved.smtp],
      ["OKE_CHANNEL_EMAIL_URL", savedEmail],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetBindings();
    resetSignals();
    resetStores();
  });

  const connections = async (login: string): Promise<number> => {
    const admin = new Bun.SQL(database!.url, { max: 1 });
    try {
      const rows = (await admin`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and usename = ${new URL(login).username}
      `) as Array<{ n: number }>;
      return rows[0]!.n;
    } finally {
      await admin.close();
    }
  };

  /** Waits for `check`; the server notices a closed connection a moment later. */
  const eventually = async (check: () => Promise<boolean> | boolean): Promise<boolean> => {
    const deadline = Date.now() + 10_000;
    while (!(await check())) {
      if (Date.now() > deadline) return false;
      await Bun.sleep(20);
    }
    return true;
  };

  test("leaves no connection and runs none of a healthy app's jobs", async () => {
    const main = store.sql("main", { schema: engineSchema });
    const job = signal.once("boot-close-job");
    const healthyRan: number[] = [];
    const failedRan: number[] = [];
    on(
      job,
      flow("boot-close.work", {
        do: (payload: { n: number }) => {
          healthyRan.push(payload.n);
        },
      }),
    );
    const config = {
      db: { driver: "bun" },
      drivers: {
        channel: { email: { dev: "console" } },
        journal: { dev: "postgres" },
        signal: { dev: "postgres" },
        store: { sql: { dev: "postgres" }, kv: { dev: "memory" } },
      },
    } as const;
    const options = {
      env: "dev",
      docker: false,
      startScheduler: true,
      schedulerIntervalMs: 20,
      config,
      channel: {},
    } as const;

    process.env.DATABASE_URL = healthyLogin.url;
    app = oke({ name: "boot-close", stores: [main], signals: [job], env: "dev" });
    await app.boot(options as never);

    // The store and the queue open, then the channel finds no SMTP_URL.
    process.env.DATABASE_URL = failingLogin.url;
    const broken = {
      ...options,
      stores: [main],
      signals: [job],
      bindings: app.bindings,
      onSignal: (_name: string, payload: unknown) => {
        failedRan.push((payload as { n: number }).n);
      },
      config: { ...config, drivers: { ...config.drivers, channel: { email: { dev: "smtp" } } } },
    } as unknown as BootOptions;
    for (let i = 0; i < 3; i += 1) {
      await expect(bootApplication(broken)).rejects.toThrow("smtp driver needs SMTP_URL");
    }
    expect(await eventually(async () => (await connections(failingLogin.url)) === 0)).toBe(true);

    for (let n = 1; n <= 5; n += 1) await app.bootResult!.signal!.emit(job.name, { n });
    await eventually(() => healthyRan.length + failedRan.length >= 5);
    expect(failedRan).toEqual([]);
    expect(healthyRan.toSorted()).toEqual([1, 2, 3, 4, 5]);
  }, 60_000);
});
