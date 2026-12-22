/**
 * Manifest, runs and trace replay flows with their contracts.
 *
 * @module
 */

import { z } from "zod";
import { fail, flow } from "../../../kernel/index.ts";
import { redactHttpFrame } from "../../../kernel/http-frame.ts";
import { eventHasIrreversible, runReplay } from "../../../cli/replay.ts";
import { createRunsRuntime } from "../../../runs/runtime.ts";
import type { WideEvent } from "../../../runs/types.ts";
import { maskWideEventForConsole, piiFieldNamesFromManifest } from "../runs-pii.ts";
import { ConsoleRunsQueryError, RUNS_QUERY_PII_GAP, RUNS_QUERY_TIMEOUT_MS } from "../runs-query.ts";
import { DuckQueryTimeoutError } from "../../../runs/duckdb.ts";
import { isoAt } from "../iso-at.ts";
import type { ConsoleState } from "../state.ts";

export const ManifestOut = z.object({
  manifest: z.unknown().nullable(),
});

const EffectEntryOut = z.object({
  kind: z.enum([
    "read",
    "write",
    "emit",
    "send",
    "ask",
    "embed",
    "secret",
    "call",
    "fetch",
    "decide",
  ]),
  resource: z.string(),
  timestamp: z.number(),
  duration: z.number(),
  reversibility: z.enum(["none", "reversible", "deferred", "irreversible", "capability", "portal"]),
  external: z
    .object({
      host: z.string(),
      provider: z.string().optional(),
      kind: z.enum(["third-party", "infrastructure"]).optional(),
    })
    .optional(),
  agentRunId: z.string().optional(),
});

const LogLineOut = z.object({
  level: z.enum(["debug", "info", "warn", "error"]),
  message: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
  at: z.number(),
});

/** Wide-event projection — Runs · Traces · Overview share one store (console §9.11). */
export const RunsListOut = z.object({
  runs: z.array(
    z.object({
      id: z.string(),
      parentId: z.string().nullable(),
      flow: z.string(),
      unit: z.string().nullable(),
      trigger: z.string(),
      plane: z.string(),
      tenant: z.string().nullable(),
      principal: z.string().nullable(),
      gates: z.array(z.string()),
      cache: z.enum(["hit", "miss", "none"]),
      replica: z.enum(["primary", "replica"]).nullable(),
      replicaLagMs: z.number().nullable(),
      cost: z.number().nullable(),
      inputTokens: z.number().nullable(),
      outputTokens: z.number().nullable(),
      promptVersion: z.number().nullable(),
      buildVersion: z.string().nullable(),
      startedAt: z.number(),
      endedAt: z.number(),
      durationMs: z.number(),
      error: z.string().nullable(),
      /** Human message from the run ledger when present. */
      errorMessage: z.string().nullable(),
      sampled: z.enum(["full", "error", "sample", "boost"]),
      effects: z.array(EffectEntryOut),
      /** `fx.log` lines — a field on the run, not a parallel stream. */
      logs: z.array(LogLineOut),
      /** All queryable dimensions for population analysis. */
      dimensions: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
      /** Validated flow input snapshot for replay — null when absent. */
      input: z.unknown().nullable(),
      /** Flow return value snapshot — null when absent (failures / legacy). */
      output: z.unknown().nullable(),
      /**
       * HTTP wire frame — null for non-HTTP runs and rows recorded before
       * the frame existed.
       */
      http: z
        .object({
          request: z.object({
            method: z.string(),
            path: z.string(),
            query: z.record(z.string(), z.string()),
            headers: z.record(z.string(), z.string()),
          }),
          response: z
            .object({
              status: z.number(),
              headers: z.record(z.string(), z.string()),
            })
            .optional(),
        })
        .nullable(),
    }),
  ),
});

export const TracesReplayIn = z.object({
  rootId: z.string().min(1),
  dryRun: z.boolean(),
});

export const TracesReplayOut = z.object({
  ok: z.literal(true),
  rootId: z.string(),
  dryRun: z.boolean(),
  at: z.string(),
  flow: z.string(),
});

export const ReplayUnavailable = z.object({
  rootId: z.string(),
  reason: z.enum(["no_stored_input"]),
});

export const ReplayFailed = z.object({
  rootId: z.string(),
  message: z.string(),
});

export const RunsQueryIn = z.object({
  sql: z.string().min(1),
  revealPii: z.boolean().optional(),
});

export const RunsQueryOut = z.object({
  rows: z.array(z.record(z.string(), z.unknown())),
  truncated: z.boolean(),
  rowCount: z.number(),
  masked: z.literal("column-keys"),
  durationMs: z.number(),
  limitation: z.literal(RUNS_QUERY_PII_GAP),
  injectedLimit: z.boolean(),
});

export function createManifestGet(state: ConsoleState) {
  return flow("console.manifest.get", {
    plane: "operator",
    do: (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return { manifest: state.manifest };
    },
  });
}

export function createRunsQuery(state: ConsoleState) {
  return flow("console.runs.query", {
    plane: "operator",
    do: async (input: z.infer<typeof RunsQueryIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (input.revealPii === true) {
        fx.log.info("console.runs.query.reveal", {
          operatorId: fx.operator.id,
        });
      }
      try {
        const result = await state.queryPersistedRuns({
          sql: input.sql,
          revealPii: input.revealPii === true,
        });
        fx.log.info("console.runs.query", {
          operatorId: fx.operator.id,
          revealPii: input.revealPii === true,
          rowCount: result.rowCount,
          truncated: result.truncated,
        });
        return result;
      } catch (err) {
        if (err instanceof DuckQueryTimeoutError) {
          return fail("QueryTimeout", { timeoutMs: err.timeoutMs });
        }
        if (err instanceof ConsoleRunsQueryError) {
          if (err.code === "QueryTimeout") {
            const match = /^timeout:(\d+)$/.exec(err.reason);
            return fail("QueryTimeout", {
              timeoutMs: match ? Number(match[1]) : RUNS_QUERY_TIMEOUT_MS,
            });
          }
          return fail(err.code, { reason: err.reason });
        }
        return fail("QueryFailed", {
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    },
  });
}

export function createRunsList(state: ConsoleState) {
  return flow("console.runs.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const all = await state.listRuns();
      const piiFields = piiFieldNamesFromManifest(state.manifest);
      // Drop prior list polls — they are operator chrome, not Traces rows,
      // and must never re-enter the projection (nested-output bomb).
      return {
        runs: all
          .filter((r) => r.flow !== "console.runs.list")
          .map((r) => projectRun(r, piiFields)),
      };
    },
  });
}

/**
 * Project a wide event for GET /console/runs (Runs · Traces · Overview).
 *
 * PII-classified fields are masked centrally here so every panel that reads
 * the shared wide-event store sees the same redaction as Store's row browser.
 *
 * @param r - Stored wide event
 * @param piiFields - Classified field names from the Manifest
 */
export function projectRun(r: WideEvent, piiFields: ReadonlySet<string> = new Set()) {
  const masked = maskWideEventForConsole(r, piiFields);
  const dimensions: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(masked.dimensions)) {
    if (v === undefined) continue;
    dimensions[k] = v;
  }
  return {
    id: r.id,
    parentId: r.parentId ?? null,
    flow: r.flow,
    unit: r.unit ?? null,
    trigger: r.trigger,
    plane: r.plane,
    tenant: r.tenant ?? null,
    principal: r.principal ?? null,
    gates: [...r.gates],
    cache: r.cache,
    replica: r.replica ?? null,
    replicaLagMs: r.replicaLagMs ?? null,
    cost: r.cost ?? null,
    inputTokens: r.inputTokens ?? null,
    outputTokens: r.outputTokens ?? null,
    promptVersion: r.promptVersion ?? null,
    buildVersion: r.buildVersion ?? null,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    durationMs: r.durationMs,
    error: masked.error?.code ?? null,
    errorMessage: masked.error?.message ?? null,
    sampled: masked.error ? ("error" as const) : ("sample" as const),
    effects: masked.effects.map((e) => ({
      kind: e.kind,
      resource: e.resource,
      timestamp: e.timestamp,
      duration: e.duration,
      reversibility: e.reversibility,
      ...(e.external !== undefined ? { external: e.external } : {}),
      ...(e.agentRunId !== undefined ? { agentRunId: e.agentRunId } : {}),
    })),
    logs: masked.logs.map((line) => ({
      level: line.level,
      message: line.message,
      ...(line.data !== undefined ? { data: line.data } : {}),
      at: line.at,
    })),
    dimensions,
    input: masked.input === undefined ? null : masked.input,
    output: masked.output === undefined ? null : masked.output,
    http: r.http ? redactHttpFrame(r.http) : null,
  };
}

export function createTracesReplay(state: ConsoleState) {
  return flow("console.traces.replay", {
    plane: "operator",
    do: async (input: z.infer<typeof TracesReplayIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const all = await state.listRuns();
      const root = all.find((r) => r.id === input.rootId);
      if (!root) return fail("NotFound", { flowId: input.rootId });
      if (root.input === undefined) {
        return fail("ReplayUnavailable", {
          rootId: input.rootId,
          reason: "no_stored_input" as const,
        });
      }

      const irreversible = eventHasIrreversible(root);
      const dryRun = input.dryRun || irreversible;

      const runs = createRunsRuntime({ driver: "memory" });
      await runs.open();
      await runs.append(root);

      const lines: string[] = [];
      const code = await runReplay({
        requestId: input.rootId,
        cwd: state.cwd,
        dryRun: dryRun ? true : undefined,
        live: dryRun ? undefined : true,
        runs,
        write: (t) => lines.push(t),
        ...(state.replayTrace
          ? {
              executeReplay: async (_entry: string, event: WideEvent, d: boolean) =>
                state.replayTrace!({ event, dryRun: d }),
            }
          : {}),
      });

      if (code !== 0) {
        return fail("ReplayFailed", {
          rootId: input.rootId,
          message: lines.join("").trim() || "replay failed",
        });
      }

      fx.log.info("console.traces.replay", {
        operatorId: fx.operator.id,
        rootId: input.rootId,
        dryRun,
        flow: root.flow,
      });
      return {
        ok: true as const,
        rootId: input.rootId,
        dryRun,
        at: isoAt(Date.now()),
        flow: root.flow,
      };
    },
  });
}
