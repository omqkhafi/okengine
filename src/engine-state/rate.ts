/**
 * Gate rate limits on `oke_kv`, for `drivers.store.kv: "postgres"`. One row per
 * subject, one atomic `INSERT … ON CONFLICT DO UPDATE … WHERE <allowed>` per take:
 * a returned row is an allowed take, no row is a denial that wrote nothing. Only
 * a denial reads the row, to work out `retryAfterMs`.
 *
 * Same math as the Lua handlers in `elements/gate/strategies.ts`, with one
 * difference they do not need: two servers' clocks differ, so a take never steps
 * a row back to an older bucket or timestamp.
 *
 * Loaded by the Gate binder only when the driver is selected.
 */
import { fragment, raw, trusted } from "okmodel/pg";

import type { RateLimiter, RateTakeResult, TakeRateOptions } from "../elements/gate/strategies.ts";
import type { RateStrategy } from "../manifest/types.ts";
import { mapped, type EngineDb } from "./db.ts";
import { KV_PURGE_INTERVAL_MS, createModelKvNamespace } from "./kv.ts";

/** Result row of a take: the subject's state after it. */
class RateRow {
  value: unknown = "";
}

type State =
  | { readonly b: number; readonly n: number; readonly p?: number }
  | { readonly v: number; readonly t: number }
  | readonly number[];

/** One take, already normalised to integers where the SQL casts to `bigint`. */
interface Take {
  readonly max: number;
  readonly w: number;
  readonly now: number;
}

interface SqlStrategy {
  /** Row key of a subject's state. */
  key(subject: string, take: Take): string;
  /** State and expiry of a subject's first take. Reads `a.now` and `a.w`. */
  first(take: Take): { readonly state: unknown; readonly expires: unknown };
  /** State after an allowed take on an existing row `kv`. */
  next(take: Take): unknown;
  /** Whether that take is allowed. */
  allowed(take: Take): unknown;
  remaining(state: State, take: Take): number;
  /** Wait before the next take, from the row that denied this one. */
  retry(state: State, take: Take): number;
}

/**
 * Expiry is a whole number of windows ahead, so it does not move inside a window
 * and the update stays HOT (`expires_at` is indexed). `ahead` covers how long
 * the state still matters.
 */
const expiry = (ahead: number) => fragment`(a.now / a.w + ${ahead}::bigint) * a.w`;

// Buckets and counts of the two window strategies. `excluded` carries this take's.
const oldB = () => fragment`(kv.value->>'b')::bigint`;
const newB = () => fragment`(excluded.value->>'b')::bigint`;
const oldN = () => fragment`(kv.value->>'n')::bigint`;

/** Wait until the bucket after the later of the row's and this clock's. */
function nextBucket(state: State, { w, now }: Take): number {
  const b = (state as { b: number }).b;
  return (Math.max(b, Math.floor(now / w)) + 1) * w - now;
}

/**
 * A bucket number only means something next to the window that made it, so the
 * window strategies keep it in the key: after a change of `per` a new row starts,
 * and the old one expires. The other strategies keep their count across a change.
 */
const fixedWindow: SqlStrategy = {
  key: (subject, { w }) => `fw:${w}:${subject}`,
  first: () => ({
    state: fragment`jsonb_build_object('b', a.now / a.w, 'n', 1)`,
    expires: expiry(1),
  }),
  next: () =>
    fragment`jsonb_build_object('b', greatest(${oldB()}, ${newB()}), 'n', case when ${oldB()} < ${newB()} then 1 else ${oldN()} + 1 end)`,
  allowed: ({ max }) => fragment`${oldB()} < ${newB()} or ${oldN()} + 1 <= ${max}::float8`,
  remaining: (state, { max }) => max - (state as { n: number }).n,
  retry: nextBucket,
};

// Previous and current counts as this take sees them; a row from an older bucket rolls over.
const current = () => fragment`(case when ${oldB()} >= ${newB()} then ${oldN()} else 0 end)`;
const previous = () =>
  fragment`(case when ${oldB()} >= ${newB()} then (kv.value->>'p')::bigint when ${oldB()} = ${newB()} - 1 then ${oldN()} else 0 end)`;

const slidingWindowCounter: SqlStrategy = {
  key: (subject, { w }) => `swc:${w}:${subject}`,
  first: () => ({
    state: fragment`jsonb_build_object('b', a.now / a.w, 'n', 1, 'p', 0)`,
    expires: expiry(3),
  }),
  next: () =>
    fragment`jsonb_build_object('b', greatest(${oldB()}, ${newB()}), 'n', ${current()} + 1, 'p', ${previous()})`,
  // A clock behind the row's bucket counts as that bucket's start (position 0).
  allowed: ({ max, w }) =>
    fragment`${previous()}::float8 * ((${w}::bigint - (case when ${oldB()} > ${newB()} then 0 else excluded.updated_at % ${w}::bigint end))::float8 / ${w}::float8) + ${current()}::float8 + 1 <= ${max}::float8`,
  remaining: (state, { max, w, now }) => {
    const { b, n, p } = state as { b: number; n: number; p: number };
    const weight = (w - (Math.max(now, b * w) % w)) / w;
    return Math.max(0, Math.floor(max - (p * weight + n)));
  },
  retry: nextBucket,
};

// Timestamps are appended in order, so the last is the newest a row has seen.
// OKModel parenthesises a nested fragment, so only expressions are shared.
const logClock = () => fragment`greatest(excluded.updated_at, (kv.value->>-1)::bigint)`;
const cutoff = (w: number) => fragment`${logClock()} - ${w}::bigint`;

const slidingLog: SqlStrategy = {
  key: (subject) => `sl:${subject}`,
  first: () => ({ state: fragment`jsonb_build_array(a.now)`, expires: expiry(3) }),
  next: ({ w }) =>
    fragment`coalesce((select jsonb_agg(e) from jsonb_array_elements(kv.value) e where e::bigint > ${cutoff(w)}), '[]'::jsonb) || jsonb_build_array(${logClock()})`,
  allowed: ({ max, w }) =>
    fragment`(select count(*) from jsonb_array_elements(kv.value) e where e::bigint > ${cutoff(w)}) < ${max}::float8`,
  remaining: (state, { max }) => max - (state as number[]).length,
  retry: (state, { w, now }) => {
    const log = state as number[];
    const cutoff = Math.max(now, log.at(-1) ?? now) - w;
    const oldest = log.find((t) => t > cutoff);
    return oldest === undefined ? w : Math.max(1, oldest + w - now);
  },
};

// Token and leaky bucket: `{v, t}`, a float amount and the time it was true.
const at = () => fragment`greatest(excluded.updated_at, (kv.value->>'t')::bigint)`;
const elapsed = () => fragment`greatest(0, excluded.updated_at - (kv.value->>'t')::bigint)::float8`;
const amount = () => fragment`(kv.value->>'v')::float8`;
const perMs = ({ max, w }: Take) => fragment`(${max}::float8 / ${w}::float8)`;

function refilled(state: State, { max, w, now }: Take): number {
  const { v, t } = state as { v: number; t: number };
  return Math.min(max, v + Math.max(0, now - t) * (max / w));
}

const tokens = (take: Take) =>
  fragment`least(${take.max}::float8, ${amount()} + ${elapsed()} * ${perMs(take)})`;

const tokenBucket: SqlStrategy = {
  key: (subject) => `tb:${subject}`,
  first: ({ max }) => ({
    state: fragment`jsonb_build_object('v', ${max}::float8 - 1, 't', a.now)`,
    expires: expiry(3),
  }),
  next: (take) => fragment`jsonb_build_object('v', ${tokens(take)} - 1, 't', ${at()})`,
  allowed: (take) => fragment`${tokens(take)} >= 1`,
  remaining: (state) => Math.floor((state as { v: number }).v),
  retry: (state, take) => Math.max(1, Math.ceil((1 - refilled(state, take)) / (take.max / take.w))),
};

function drained(state: State, { max, w, now }: Take): number {
  const { v, t } = state as { v: number; t: number };
  return Math.max(0, v - Math.max(0, now - t) * (max / w));
}

const level = (take: Take) =>
  fragment`greatest(0::float8, ${amount()} - ${elapsed()} * ${perMs(take)})`;

const leakyBucket: SqlStrategy = {
  key: (subject) => `lb:${subject}`,
  first: () => ({ state: fragment`jsonb_build_object('v', 1, 't', a.now)`, expires: expiry(3) }),
  next: (take) => fragment`jsonb_build_object('v', ${level(take)} + 1, 't', ${at()})`,
  allowed: (take) => fragment`${level(take)} + 1 <= ${take.max}::float8`,
  remaining: (state, { max }) => Math.floor(max - (state as { v: number }).v),
  retry: (state, take) =>
    Math.max(1, Math.ceil((drained(state, take) + 1 - take.max) / (take.max / take.w))),
};

const STRATEGIES: Record<RateStrategy, SqlStrategy> = {
  "fixed-window": fixedWindow,
  "sliding-window-counter": slidingWindowCounter,
  "sliding-log": slidingLog,
  "token-bucket": tokenBucket,
  "leaky-bucket": leakyBucket,
};

/** The Postgres limiter Gate counts with. */
export interface ModelRateLimiter extends RateLimiter {
  readonly driverId: "postgres";
}

/** Options for {@link createModelRateLimiter}. */
export interface ModelRateLimiterOptions {
  /** The engine tables on the app's OKModel client. */
  readonly db: EngineDb;
  /** `oke_kv` namespace of the counters. */
  readonly namespace: string;
  /** Injectable clock (epoch ms). */
  readonly now: () => number;
}

/**
 * Open the limiter. Purges expired rows now, then at most once per
 * {@link KV_PURGE_INTERVAL_MS} from a take, without the take waiting for it.
 *
 * @param options - Client / namespace / clock
 */
export async function createModelRateLimiter(
  options: ModelRateLimiterOptions,
): Promise<ModelRateLimiter> {
  const { db, namespace, now } = options;
  const table = db.oke_kv;
  const handle = trusted(table, "gate rate limit: one statement on the engine's own table");
  const kv = await createModelKvNamespace({ db, namespace, now });
  let lastPurge = now();

  function purgeIfDue(): void {
    const t = now();
    if (t - lastPurge < KV_PURGE_INTERVAL_MS) return;
    lastPurge = t;
    void kv.purgeExpired().catch((error: unknown) => {
      console.warn("oke gate: purge of expired rate limit counters failed", error);
    });
  }

  return {
    driverId: "postgres",
    async take(input: TakeRateOptions): Promise<RateTakeResult> {
      const strategy = STRATEGIES[input.strategy];
      const take: Take = {
        max: input.max,
        w: Math.ceil(input.windowMs),
        now: Math.floor(input.nowMs ?? now()),
      };
      // Less than one slot: nothing to insert, and the first insert would allow one.
      if (!(take.max >= 1)) return { allowed: false, remaining: 0, retryAfterMs: take.w };
      const key = strategy.key(input.subject, take);
      const first = strategy.first(take);
      purgeIfDue();
      // `synchronous_commit` off for this statement only: a crash may forget the
      // last few counts, which a limiter can afford.
      const rows = await mapped(() =>
        raw(
          handle,
          RateRow,
          "write",
          fragment`insert into oke.oke_kv as kv (namespace, key, value, expires_at, updated_at) select ${namespace}::text, ${key}::text, ${first.state}, ${first.expires}, a.now from (select ${take.w}::bigint as w, ${take.now}::bigint as now, set_config('synchronous_commit', 'off', true)) a on conflict (namespace, key) do update set value = ${strategy.next(take)}, expires_at = greatest(kv.expires_at, excluded.expires_at), updated_at = excluded.updated_at where ${strategy.allowed(take)} returning value`,
        ),
      );
      const row = rows[0];
      if (row !== undefined) {
        const remaining = strategy.remaining(row.value as State, take);
        return { allowed: true, remaining, retryAfterMs: 0 };
      }
      const denying = await mapped(() => table.one({ where: { namespace, key } }));
      // The row can be gone by now (purged). The take was still denied.
      const retryAfterMs = denying === null ? take.w : strategy.retry(denying.value as State, take);
      return { allowed: false, remaining: 0, retryAfterMs };
    },
  };
}
