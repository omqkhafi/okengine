/**
 * `fx.runs`: shape and the capability-checked surface.
 *
 * @module
 */

import type { RunsRow, WideEvent } from "../../runs/types.ts";
import type { RunWindowStats, SloBreach } from "../../runs/window.ts";
import type { CreateFxOptions } from "./options.ts";
import type { FxGated } from "./gate.ts";
import { RUNS_RESOURCE } from "./refs.ts";
import { loadRunsWindow } from "../fx-load.ts";

/**
 * Flow-facing read door to the Runs wide-event store.
 *
 * Declare `effects: { reads: ["runs"] }`. Powers native SLO checkers
 * (Clock + Channel) without a parallel `fx.metric` API.
 */
export interface FxRuns {
  /**
   * Run SQL against the Runs store (`FROM runs` for files/memory).
   *
   * @param sql - Driver SQL
   */
  query(sql: string): Promise<RunsRow[]>;
  /** Materialise all visible wide events (small stores / tests). */
  all(): Promise<WideEvent[]>;
  /**
   * Rolling P95 / success-rate stats for one flow over a window.
   *
   * @param flow - Flow name
   * @param windowMs - Lookback window (default 5 minutes)
   */
  window(flow: string, windowMs?: number): Promise<RunWindowStats>;
  /**
   * Evaluate Manifest-style SLO thresholds against a rolling window.
   *
   * @param flow - Flow name
   * @param slo - Availability / latency thresholds
   * @param windowMs - Lookback window (default 5 minutes)
   */
  checkSlo(
    flow: string,
    slo: {
      readonly availability?: string;
      readonly latency?: { readonly p95?: string; readonly p99?: string };
    },
    windowMs?: number,
  ): Promise<readonly SloBreach[]>;
}

/**
 * @param options - Options of the run
 * @param now - Clock of the run
 * @param gated - Effect gate of the run
 */
export function createRunsSurface(
  options: CreateFxOptions,
  now: () => number,
  gated: FxGated,
): FxRuns {
  const runsSurface: FxRuns = {
    query(sql) {
      return gated("read", RUNS_RESOURCE, async () => {
        if (!options.runsRuntime) {
          throw new Error("fx.runs.query requires a bound runs runtime (oke({ runs }))");
        }
        return options.runsRuntime.query(sql);
      });
    },
    all() {
      return gated("read", RUNS_RESOURCE, async () => {
        if (!options.runsRuntime) {
          throw new Error("fx.runs.all requires a bound runs runtime (oke({ runs }))");
        }
        return options.runsRuntime.all();
      });
    },
    async window(flowName, windowMs = 5 * 60_000) {
      return gated("read", RUNS_RESOURCE, async () => {
        if (!options.runsRuntime) {
          throw new Error("fx.runs.window requires a bound runs runtime (oke({ runs }))");
        }
        const { windowStatsForFlow } = await loadRunsWindow();
        const events = await options.runsRuntime.all();
        return windowStatsForFlow(events, flowName, now(), windowMs);
      });
    },
    async checkSlo(flowName, slo, windowMs = 5 * 60_000) {
      return gated("read", RUNS_RESOURCE, async () => {
        if (!options.runsRuntime) {
          throw new Error("fx.runs.checkSlo requires a bound runs runtime (oke({ runs }))");
        }
        const { windowStatsForFlow, evaluateSloBreaches } = await loadRunsWindow();
        const events = await options.runsRuntime.all();
        const stats = windowStatsForFlow(events, flowName, now(), windowMs);
        return evaluateSloBreaches(stats, slo);
      });
    },
  };

  return runsSurface;
}
