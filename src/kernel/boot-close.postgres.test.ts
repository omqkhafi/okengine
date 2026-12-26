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

  test("a job waiting before a failed start, early or late, is left for a healthy app", async () => {
    await app?.stop();
    resetBindings();
    resetFlowSeq();
    resetSignals();
    resetStores();
    const main = store.sql("main", { schema: engineSchema });
    // `optional`: the producer below emits with no consumer of its own.
    const job = signal.once("boot-close-waiting", { optional: true });
    const healthyRan: number[] = [];
    const failedRan: number[] = [];
    // Each `oke()` takes the flows registered so far, so each app registers its own.
    const register = () =>
      on(
        job,
        flow("boot-close.waiting", {
          do: (payload: { n: number }) => {
            healthyRan.push(payload.n);
          },
        }),
      );
    const options = {
      env: "dev",
      docker: false,
      startScheduler: true,
      schedulerIntervalMs: 20,
      config: {
        db: { driver: "bun" },
        drivers: {
          channel: { email: { dev: "console" } },
          journal: { dev: "postgres" },
          signal: { dev: "postgres" },
          store: { sql: { dev: "postgres" }, kv: { dev: "memory" } },
        },
      },
    } as const;

    process.env.DATABASE_URL = healthyLogin.url;
    const producer = await bootApplication({
      ...options,
      stores: [main],
      signals: [job],
    } as unknown as BootOptions);
    const sent = [1];
    const send = (n: number) => producer.signal!.emit(job.name, { n });
    await send(1);

    process.env.DATABASE_URL = failingLogin.url;
    register();
    const failing = oke({ name: "boot-close", stores: [main], signals: [job], env: "dev" });
    const onSignal = (_name: string, payload: unknown) => {
      failedRan.push((payload as { n: number }).n);
    };
    // Both failures stall first, while one more job arrives: its wake-up makes a
    // consumer that already subscribed claim everything that waits.
    const lateFail = async (): Promise<never> => {
      sent.push(sent.length + 1);
      await send(sent.length);
      await Bun.sleep(500);
      throw new Error("late");
    };

    // Early: the runs store opens after the queue, inside bootApplication.
    await expect(
      failing.boot({
        ...options,
        onSignal,
        runs: { driver: { id: "memory", open: lateFail } },
      } as never),
    ).rejects.toThrow("late");

    // Late: the decision labels load after bootApplication returned.
    const root = new URL(".", import.meta.url).pathname;
    await expect(
      failing.boot({
        ...options,
        onSignal,
        rootDir: root,
        manifest: { flows: {}, ai: { decisions: { triage: {} } } },
        elements: { journal: { store: { decisions: { drift: lateFail } } } },
      } as never),
    ).rejects.toThrow("late");
    expect(failedRan).toEqual([]);

    process.env.DATABASE_URL = healthyLogin.url;
    register();
    app = oke({ name: "boot-close", stores: [main], signals: [job], env: "dev" });
    await app.boot(options as never);
    await eventually(() => healthyRan.length >= sent.length);
    expect(healthyRan.toSorted()).toEqual(sent);
    expect(failedRan).toEqual([]);
    expect(sent).toEqual([1, 2, 3]);
    await producer.close();
  }, 60_000);
});
