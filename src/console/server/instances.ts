/**
 * Console fleet projection — read-only join over the host instance registry.
 *
 * Does not heartbeat. Unbound / unreachable store → `{ kind: "empty" }`.
 */

import { createPostgresCronStore } from "../../drivers/clock-postgres.ts";
import { createPostgresInstanceStore } from "../../drivers/instances-postgres.ts";
import { createPostgresJournalStore } from "../../drivers/journal-postgres.ts";
import type { CronStore } from "../../elements/clock/reconcile.ts";
import type { JournalStore } from "../../kernel/journal.ts";
import {
  projectInstancesList,
  type InstanceStore,
  type InstancesList,
} from "../../kernel/instances.ts";
import { openOnce, type OpenOnce } from "../../shared/open-once.ts";
import type { ConsoleState } from "./state.ts";

/** Shared SQL URL used by the host Clock / Journal / fleet registry. */
function sharedSqlUrl(): string | undefined {
  return process.env.DATABASE_URL ?? process.env.OKE_STORE_SQL_URL ?? undefined;
}

/** Opens the three host stores. Tests pass fakes. */
export interface HostFleetOpeners {
  readonly instances: (url: string) => Promise<InstanceStore>;
  readonly crons: (url: string) => Promise<CronStore>;
  readonly journal: (url: string) => Promise<JournalStore>;
}

const POSTGRES_FLEET: HostFleetOpeners = {
  instances: (url) => createPostgresInstanceStore({ url }),
  crons: (url) => createPostgresCronStore({ url }),
  journal: (url) => createPostgresJournalStore({ url }),
};

/** The bind in flight or done, per Console. */
const fleetBinds = new WeakMap<ConsoleState, OpenOnce<InstanceStore>>();

/**
 * Open host postgres stores for the fleet join when they are not injected.
 * Concurrent requests share one open and all see the three stores. Failures
 * stay silent — Monitoring shows `empty`, not a fake zero — and the next
 * request tries again. The stores borrow the process's shared pool, so nothing
 * here closes them.
 *
 * @param state - Console state
 * @param openers - Store factories (default: postgres)
 */
export async function bindHostFleetStores(
  state: ConsoleState,
  openers: HostFleetOpeners = POSTGRES_FLEET,
): Promise<void> {
  if (state.instanceStore) return;
  const url = sharedSqlUrl();
  if (!url) return;
  let bind = fleetBinds.get(state);
  if (!bind) {
    bind = openOnce(async () => {
      const instances = await openers.instances(url);
      state.fleetCronStore ??= await openers.crons(url);
      state.journalStore ??= await openers.journal(url);
      return instances;
    });
    fleetBinds.set(state, bind);
  }
  try {
    state.instanceStore = await bind.open();
  } catch {
    state.instanceStore = null;
  }
}

/**
 * Project `GET /console/instances`.
 *
 * @param state - Console state
 */
export async function listConsoleInstances(state: ConsoleState): Promise<InstancesList> {
  await bindHostFleetStores(state);
  return projectInstancesList({
    store: state.instanceStore,
    clock: state.fleetCronStore ?? state.clockRuntime?.store ?? null,
    journal: state.journalStore,
    now: state.now,
  });
}

export type { CronStore, InstanceStore, InstancesList, JournalStore };
