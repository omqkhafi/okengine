/**
 * Lazy clock binder — loaded only when Clock is declared.
 */

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  applyClockTimezoneDefaults,
  clock as declareClock,
  createClockRuntime,
  createFileCronStore,
  createMemoryCronStore,
  createTestClockRuntime,
  type ClockDecl,
  type ClockRuntime,
} from "../../elements/clock.ts";
import { createPostgresCronStore } from "../../drivers/clock-postgres.ts";
import { resolveDriverId, type ConfigEnv } from "../../config/index.ts";
import { CLOCK_DEFAULTS } from "../../config/driver-defaults.ts";
import type { BootOptions } from "../boot.ts";
import type { BootHooks } from "../boot.ts";
import { engineStateOf, type EngineModelSource } from "./engine-state.ts";

/** Result of binding a clock runtime. */
export interface BindClockResult {
  readonly clock: ClockRuntime;
  readonly clockDecls: ReadonlyMap<string, ClockDecl>;
}

/** Default on-disk cron store path (multi-process leader election). */
export const DEFAULT_FILE_CRON_PATH = ".oke/crons.json";

/**
 * Resolve `drivers.clock` for the active env.
 *
 * @param options - Boot options
 * @param env - Active environment
 */
export function resolveClockDriverId(options: BootOptions, env: ConfigEnv): string {
  // Defaults cover every ConfigEnv key, so this is never undefined.
  return resolveDriverId(options.config?.drivers?.clock, env, CLOCK_DEFAULTS)!;
}

/**
 * Effective default timezone: `oke({ clock })` wins over `defineConfig({ clock })`.
 *
 * @param options - Boot options
 */
function resolveDefaultClockTimezone(options: BootOptions): string | undefined {
  return options.clock?.timezone ?? options.config?.clock?.timezone;
}

/**
 * Construct / adopt a Clock runtime, register decls, reconcile.
 *
 * Supported ids: `frozen` · `memory` · `file` · `postgres`. The `postgres` store
 * is the OKModel one (`oke_crons`) when a `store.sql` schema carries the engine
 * tables, and needs no URL then.
 *
 * @param options - Boot options
 * @param env - Active environment
 * @param now - Clock
 * @param prebuilt - Optional injected runtime
 * @param source - Store runtime, asked for the engine's OKModel client
 * @param hooks - Boot's close list; with it, the wakes start last
 */
export async function bindClock(
  options: BootOptions,
  env: ConfigEnv,
  now: () => number,
  prebuilt?: ClockRuntime,
  source?: EngineModelSource,
  hooks?: BootHooks,
): Promise<BindClockResult> {
  const clockDriver = resolveClockDriverId(options, env);

  let clock: ClockRuntime;
  if (prebuilt) {
    clock = prebuilt;
  } else if (clockDriver === "frozen" || env === "test") {
    clock = createTestClockRuntime(now(), {
      instanceId: options.instanceId,
      ...(options.tenantIds ? { tenantIds: options.tenantIds } : {}),
    });
  } else if (clockDriver === "memory") {
    clock = createClockRuntime({
      instanceId: options.instanceId,
      now,
      store: createMemoryCronStore(),
      ...(options.tenantIds ? { tenantIds: options.tenantIds } : {}),
    });
  } else if (clockDriver === "file") {
    const path = resolve(process.cwd(), DEFAULT_FILE_CRON_PATH);
    mkdirSync(dirname(path), { recursive: true });
    clock = createClockRuntime({
      instanceId: options.instanceId,
      now,
      store: createFileCronStore(path),
      ...(options.tenantIds ? { tenantIds: options.tenantIds } : {}),
    });
  } else if (clockDriver === "postgres") {
    const engine = await engineStateOf(source);
    let cronStore;
    if (engine) {
      cronStore = engine.crons();
    } else {
      const url = process.env.DATABASE_URL ?? process.env.OKE_STORE_SQL_URL ?? undefined;
      if (!url) {
        throw new Error(
          env === "dev"
            ? 'oke boot: clock driver "postgres" needs DATABASE_URL (did `oke dev` write .env.local?)'
            : 'oke boot: clock driver "postgres" needs DATABASE_URL',
        );
      }
      const own = await createPostgresCronStore({ url });
      hooks?.opened(() => own.close());
      cronStore = own;
    }
    clock = createClockRuntime({
      instanceId: options.instanceId,
      now,
      store: cronStore,
      ...(options.tenantIds ? { tenantIds: options.tenantIds } : {}),
    });
  } else {
    throw new Error(
      `oke boot: unknown clock driver "${clockDriver}" (expected memory · file · postgres · frozen)`,
    );
  }

  const defaultTimezone = resolveDefaultClockTimezone(options);
  const clockDecls = new Map<string, ClockDecl>();
  for (const c of applyClockTimezoneDefaults(options.clocks ?? [], defaultTimezone)) {
    clockDecls.set(c.name, c);
  }
  const coveredEvery = new Set([...clockDecls.values()].flatMap((c) => (c.every ? [c.every] : [])));
  for (const b of options.bindings ?? []) {
    if (b.trigger.kind === "clock" && b.trigger.clock && !clockDecls.has(b.trigger.name)) {
      const [resolved] = applyClockTimezoneDefaults([b.trigger.clock], defaultTimezone);
      if (resolved) clockDecls.set(b.trigger.name, resolved);
    }
    if (b.trigger.kind !== "every") continue;
    if (clockDecls.has(b.trigger.interval) || coveredEvery.has(b.trigger.interval)) continue;
    const [synthetic] = applyClockTimezoneDefaults(
      [declareClock(b.trigger.interval, { every: b.trigger.interval })],
      defaultTimezone,
    );
    if (synthetic) {
      clockDecls.set(b.trigger.interval, synthetic);
      coveredEvery.add(b.trigger.interval);
    }
  }
  for (const decl of clockDecls.values()) {
    clock.register(decl);
  }
  await clock.reconcile();

  if (options.onCronFire) {
    const fire = options.onCronFire;
    for (const name of clockDecls.keys()) {
      clock.onCron(name, async (row) => {
        await fire(row.name);
      });
    }
  }

  if (hooks) hooks.ready(() => clock.startWakes());
  else clock.startWakes();

  return { clock, clockDecls };
}
