/**
 * The `postgres` rate limiter on `oke_kv`: same answers as the memory driver,
 * exact under parallel takes, safe under skewed clocks and purged rows. PGlite
 * always; real PostgreSQL when `OKE_TEST_POSTGRES_URL` is set.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { testing } from "okmodel/testing";

import { memoryKvDriver } from "../drivers/memory.ts";
import {
  ALL_RATE_STRATEGIES,
  takeRate,
  type TakeRateOptions,
} from "../elements/gate/strategies.ts";
import type { RateStrategy } from "../manifest/types.ts";
import { okeTestSchema } from "../tables/test-helpers.ts";
import { engineDb } from "./db.ts";
import { createModelRateLimiter, type ModelRateLimiter } from "./rate.ts";
import { countingVariants } from "./test-counting.ts";

const NAMESPACE = "oke:gates";
const START = 1_700_000_000_123;
const SLOW = 120_000;

interface Ctl {
  clock: number;
  /** Statements sent, lower-cased, since the limiter opened. */
  sent: string[];
  /** Makes every `DELETE` fail. */
  failDeletes?: boolean;
  /** Runs before the next read of `oke_kv`. */
  beforeRead?: () => Promise<unknown>;
  /** SQL straight on the driver, past the limiter. */
  sql(text: string): Promise<unknown>;
}

async function withLimiter(
  driver: () => object | Promise<object>,
  use: (limiter: ModelRateLimiter, ctl: Ctl) => Promise<void>,
): Promise<void> {
  const ctl = { clock: START, sent: [] as string[] } as Ctl;
  const made = await driver();
  const wrap = (pool: object) => {
    const execute = Reflect.get(pool, "execute") as (...a: unknown[]) => Promise<unknown>;
    ctl.sql = (text) => execute.call(pool, text, []);
    return new Proxy(pool, {
      get(target, name) {
        const member = Reflect.get(target, name) as unknown;
        if (typeof member !== "function") return member;
        if (name !== "execute") return member.bind(target);
        return async (text: string, ...rest: unknown[]) => {
          const lower = text.trim().toLowerCase();
          ctl.sent.push(lower);
          if (ctl.failDeletes && lower.startsWith("delete")) throw new Error("purge refused");
          if (lower.startsWith("select") && ctl.beforeRead) await ctl.beforeRead();
          return execute.call(target, text, ...rest);
        };
      },
    });
  };
  const wrapped =
    typeof made === "function"
      ? (...args: unknown[]) => {
          const pool = (made as (...a: unknown[]) => unknown)(...args);
          return pool instanceof Promise ? pool.then(wrap) : wrap(pool as object);
        }
      : wrap(made);
  const model = await testing(wrapped as never, { schema: okeTestSchema() });
  try {
    const limiter = await createModelRateLimiter({
      db: engineDb(model.db),
      namespace: NAMESPACE,
      now: () => ctl.clock,
    });
    ctl.sent.length = 0;
    await use(limiter, ctl);
  } finally {
    await model.close();
  }
}

/** Deterministic pseudo-random integers. */
function seeded(seed: number): (below: number) => number {
  let s = seed;
  return (below) => {
    s = (s * 48_271) % 2_147_483_647;
    return s % below;
  };
}

const opts = (
  strategy: RateStrategy,
  nowMs: number,
  extra: Partial<TakeRateOptions> = {},
): TakeRateOptions => ({
  strategy,
  max: 5,
  windowMs: 60_000,
  subject: "login:ip",
  nowMs,
  ...extra,
});

async function count(ctl: Ctl): Promise<number> {
  const result = (await ctl.sql("select count(*)::int as n from oke.oke_kv")) as unknown;
  const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as unknown[];
  const first = rows[0] as { n?: number } | number[];
  return Number(Array.isArray(first) ? first[0] : first.n);
}

for (const variant of countingVariants) {
  describe(`postgres rate limiter — ${variant.name}`, () => {
    for (const strategy of ALL_RATE_STRATEGIES) {
      test(
        `${strategy}: the same answers as the memory driver`,
        async () => {
          await withLimiter(variant.driver, async (limiter, ctl) => {
            const memory = await memoryKvDriver.open({
              name: `parity-${crypto.randomUUID()}`,
              nowMs: () => ctl.clock,
            });
            const random = seeded(7 + strategy.length);
            const seen = { allowed: 0, denied: 0 };
            for (let i = 0; i < 600; i++) {
              // Mostly bursts, now and then a gap longer than two windows.
              ctl.clock += random(20) === 0 ? random(3_000) : random(70);
              const options = opts(strategy, ctl.clock, {
                windowMs: 1_000,
                subject: `s:${String(random(2))}`,
              });
              const expected = await takeRate(memory, options);
              const actual = await takeRate(limiter, options);
              const at = `take ${String(i)}`;
              expect([at, actual.allowed]).toEqual([at, expected.allowed]);
              expect([at, actual.remaining]).toEqual([at, expected.remaining]);
              expect(Math.abs(actual.retryAfterMs - expected.retryAfterMs)).toBeLessThanOrEqual(1);
              seen[expected.allowed ? "allowed" : "denied"]++;
            }
            expect(seen.allowed).toBeGreaterThan(20);
            expect(seen.denied).toBeGreaterThan(20);
          });
        },
        SLOW,
      );

      test(
        `${strategy}: 300 parallel takes on a new key, exactly max pass`,
        async () => {
          await withLimiter(variant.driver, async (limiter, ctl) => {
            const results = await Promise.all(
              Array.from({ length: 300 }, () => limiter.take(opts(strategy, ctl.clock))),
            );
            expect(results.filter((r) => r.allowed)).toHaveLength(5);
          });
        },
        SLOW,
      );

      test(`${strategy}: a changed window answers like the memory driver`, async () => {
        await withLimiter(variant.driver, async (limiter, ctl) => {
          const memory = await memoryKvDriver.open({
            name: `window-${crypto.randomUUID()}`,
            nowMs: () => ctl.clock,
          });
          for (const [from, to] of [
            [60_000, 3_600_000],
            [3_600_000, 60_000],
          ] as const) {
            const subject = `from:${String(from)}`;
            for (let i = 0; i < 5; i++) {
              const before = opts(strategy, ctl.clock, { windowMs: from, subject });
              await takeRate(memory, before);
              await takeRate(limiter, before);
            }
            const after = opts(strategy, ctl.clock, { windowMs: to, subject });
            const expected = await takeRate(memory, after);
            const actual = await takeRate(limiter, after);
            const at = `${String(from)} to ${String(to)}`;
            expect([at, actual.allowed]).toEqual([at, expected.allowed]);
            expect([at, actual.remaining]).toEqual([at, expected.remaining]);
            expect(Math.abs(actual.retryAfterMs - expected.retryAfterMs)).toBeLessThanOrEqual(1);
          }
        });
      });

      test(`${strategy}: one statement to allow, a second only to explain a denial`, async () => {
        await withLimiter(variant.driver, async (limiter, ctl) => {
          await limiter.take(opts(strategy, ctl.clock, { max: 1 }));
          expect(ctl.sent).toHaveLength(1);
          const denied = await limiter.take(opts(strategy, ctl.clock, { max: 1 }));
          expect(denied.allowed).toBe(false);
          expect(ctl.sent).toHaveLength(3);
          expect(ctl.sent[2]).toStartWith("select");
        });
      });

      test(`${strategy}: a clock behind the row does not give the quota back`, async () => {
        await withLimiter(variant.driver, async (limiter, ctl) => {
          // Two full windows ahead of the second server's clock.
          const ahead = ctl.clock + 120_000;
          for (let i = 0; i < 5; i++) {
            expect((await limiter.take(opts(strategy, ahead))).allowed).toBe(true);
          }
          const behind = await limiter.take(opts(strategy, ctl.clock));
          expect(behind.allowed).toBe(false);
          expect(behind.retryAfterMs).toBeGreaterThan(0);
          // And the server ahead still sees what it counted.
          expect((await limiter.take(opts(strategy, ahead))).allowed).toBe(false);
        });
      });

      test(`${strategy}: a denied take whose row is gone stays denied, for a full window`, async () => {
        await withLimiter(variant.driver, async (limiter, ctl) => {
          await limiter.take(opts(strategy, ctl.clock, { max: 1 }));
          ctl.beforeRead = () => ctl.sql("delete from oke.oke_kv");
          const denied = await limiter.take(opts(strategy, ctl.clock, { max: 1 }));
          expect(denied).toEqual({ allowed: false, remaining: 0, retryAfterMs: 60_000 });
          expect(await count(ctl)).toBe(0);
        });
      });
    }

    test("the purge removes expired counters and keeps live ones", async () => {
      await withLimiter(variant.driver, async (limiter, ctl) => {
        const short = opts("fixed-window", ctl.clock, { windowMs: 1_000, subject: "short" });
        await limiter.take(short);
        await limiter.take(opts("fixed-window", ctl.clock, { windowMs: 3_600_000 }));
        expect(await count(ctl)).toBe(2);
        ctl.clock += 5_000;
        await limiter.take(opts("fixed-window", ctl.clock, { windowMs: 3_600_000 }));
        // The take does not wait for the purge it started.
        for (let i = 0; i < 100 && (await count(ctl)) !== 1; i++) await Bun.sleep(10);
        expect(await count(ctl)).toBe(1);
      });
    });

    test("a take purges at most once per interval", async () => {
      await withLimiter(variant.driver, async (limiter, ctl) => {
        const deletes = () => ctl.sent.filter((text) => text.startsWith("delete")).length;
        await limiter.take(opts("fixed-window", ctl.clock));
        await limiter.take(opts("fixed-window", ctl.clock + 1));
        expect(deletes()).toBe(0);
        ctl.clock += 1_000;
        await limiter.take(opts("fixed-window", ctl.clock));
        await limiter.take(opts("fixed-window", ctl.clock));
        expect(deletes()).toBe(1);
      });
    });

    test("a purge that fails is logged and the take still answers", async () => {
      await withLimiter(variant.driver, async (limiter, ctl) => {
        const warned = spyOn(console, "warn").mockImplementation(() => {});
        try {
          ctl.failDeletes = true;
          ctl.clock += 1_000;
          expect((await limiter.take(opts("fixed-window", ctl.clock))).allowed).toBe(true);
          for (let i = 0; i < 100 && warned.mock.calls.length === 0; i++) await Bun.sleep(10);
          expect(String(warned.mock.calls[0]?.[0])).toContain("purge");
        } finally {
          warned.mockRestore();
        }
      });
    });

    test("expiry stays put inside a window", async () => {
      await withLimiter(variant.driver, async (limiter, ctl) => {
        const expiry = async () =>
          JSON.stringify(await ctl.sql("select expires_at::text as e from oke.oke_kv"));
        for (const strategy of ALL_RATE_STRATEGIES) {
          await ctl.sql("delete from oke.oke_kv");
          await limiter.take(opts(strategy, ctl.clock));
          const first = await expiry();
          await limiter.take(opts(strategy, ctl.clock + 1));
          expect(await expiry()).toBe(first);
        }
      });
    });

    test("synchronous_commit is off for the take only", async () => {
      await withLimiter(variant.driver, async (limiter, ctl) => {
        await ctl.sql("create table if not exists oke_rate_probe (setting text)");
        await ctl.sql(
          "create or replace function oke_rate_probe() returns trigger language plpgsql as $$ begin insert into oke_rate_probe values (current_setting('synchronous_commit')); return new; end $$",
        );
        await ctl.sql(
          "create trigger oke_rate_probe before insert on oke.oke_kv for each row execute function oke_rate_probe()",
        );
        try {
          const show = async () => JSON.stringify(await ctl.sql("show synchronous_commit"));
          const before = await show();
          await limiter.take(opts("token-bucket", ctl.clock));
          expect(JSON.stringify(await ctl.sql("select setting from oke_rate_probe"))).toContain(
            "off",
          );
          // A pool may hand out any connection; none may be left changed.
          for (let i = 0; i < 20; i++) expect(await show()).toBe(before);
          expect(before).toContain("on");
        } finally {
          await ctl.sql("drop trigger oke_rate_probe on oke.oke_kv");
          await ctl.sql("drop function oke_rate_probe()");
          await ctl.sql("drop table oke_rate_probe");
        }
      });
    });

    test("less than one slot denies without writing", async () => {
      await withLimiter(variant.driver, async (limiter, ctl) => {
        const denied = await limiter.take(opts("fixed-window", ctl.clock, { max: 0.5 }));
        expect(denied.allowed).toBe(false);
        expect(await count(ctl)).toBe(0);
      });
    });
  });
}
