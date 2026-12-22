/**
 * AI, gates, diff, plugins and gate-simulation flows.
 *
 * @module
 */

import { z } from "zod";
import { fail, flow } from "../../../kernel/index.ts";
import type { ConsoleState } from "../state.ts";
import { GatesSimulateIn, GatesPowersIn } from "./plane-schemas.ts";

export function createAiList(state: ConsoleState) {
  return flow("console.ai.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const projection = await state.listAi();
      return {
        prompts: projection.prompts.map((p) => ({
          name: p.name,
          ...(p.version !== undefined ? { version: p.version } : {}),
          ...(p.model !== undefined ? { model: p.model } : {}),
          ...(p.evals !== undefined ? { evals: p.evals } : {}),
          budgetMaxCostPerCall: p.budgetMaxCostPerCall,
          manifestDiffPath: p.manifestDiffPath,
        })),
        agents: projection.agents.map((a) => ({
          name: a.name,
          tools: [...a.tools],
          ...(a.maxSteps !== undefined ? { maxSteps: a.maxSteps } : {}),
          ...(a.model !== undefined ? { model: a.model } : {}),
          budgetMaxCostPerRun: a.budgetMaxCostPerRun,
        })),
        versions: projection.versions.map((v) => ({
          ...v,
          outcomeCounts: { ...v.outcomeCounts },
        })),
        allowPii: projection.allowPii.map((r) => ({
          ...r,
          asks: [...r.asks],
        })),
        fallbackChains: projection.fallbackChains.map((c) => ({
          prompt: c.prompt,
          ...(c.version !== undefined ? { version: c.version } : {}),
          attempts: c.attempts.map((a) => ({ ...a })),
          actualCost: c.actualCost,
          primaryOnlyCost: c.primaryOnlyCost,
          costConsequence: c.costConsequence,
          at: c.at,
        })),
        agentRuns: projection.agentRuns.map((r) => ({
          ...r,
          trail: r.trail.map((t) => ({
            ...t,
            effects: t.effects.map((e) => ({ ...e })),
            denial: t.denial ? { ...t.denial } : null,
          })),
          denials: r.denials.map((d) => ({ ...d })),
        })),
        denials: projection.denials.map((d) => ({ ...d })),
      };
    },
  });
}

export function createGatesList(state: ConsoleState) {
  return flow("console.gates.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const projection = await state.listGates();
      return {
        moduleActions: [...projection.moduleActions],
        flows: projection.flows.map((f) => ({
          flowId: f.flowId,
          plane: f.plane,
          gates: [...f.gates],
          unguarded: f.unguarded,
          explicitPublic: f.explicitPublic,
        })),
        gates: projection.gates.map((g) => ({
          name: g.name,
          kind: g.kind,
          scopes: [...g.scopes],
          roles: [...g.roles],
          ...(g.strategy !== undefined ? { strategy: g.strategy } : {}),
          ...(g.max !== undefined ? { max: g.max } : {}),
          ...(g.per !== undefined ? { per: g.per } : {}),
          ...(g.keyBy !== undefined ? { keyBy: g.keyBy } : {}),
          overridable: g.overridable,
          attachedTo: [...g.attachedTo],
        })),
        principals: projection.principals.map((p) => ({
          kind: p.kind,
          id: p.id,
          name: p.name,
          plane: p.plane,
          scopes: [...p.scopes],
          ...(p.memberCount !== undefined ? { memberCount: p.memberCount } : {}),
          ...(p.email !== undefined ? { email: p.email } : {}),
        })),
        violations: projection.violations.map((v) => ({
          kind: v.kind,
          operatorId: v.operatorId,
          name: v.name,
          email: v.email,
          applicationScopes: [...v.applicationScopes],
        })),
        audit: {
          unguardedFlows: [...projection.audit.unguardedFlows],
          orphanPermissions: [...projection.audit.orphanPermissions],
          emptyRoles: [...projection.audit.emptyRoles],
          unattachedGates: [...projection.audit.unattachedGates],
        },
        widenings: projection.widenings.map((w) => ({
          path: w.path,
          category: w.category,
          kind: w.kind,
          summary: w.summary,
          ...(w.before !== undefined ? { before: w.before } : {}),
          ...(w.after !== undefined ? { after: w.after } : {}),
        })),
      };
    },
  });
}

export function createDiffList(state: ConsoleState) {
  return flow("console.diff.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const projection = await state.listDiff();
      return {
        hasBaseline: projection.hasBaseline,
        severity: projection.severity,
        blockedCount: projection.blockedCount,
        acknowledgedCount: projection.acknowledgedCount,
        changes: projection.changes.map((c) => ({
          path: c.path,
          category: c.category,
          kind: c.kind,
          summary: c.summary,
          ...(c.before !== undefined ? { before: c.before } : {}),
          ...(c.after !== undefined ? { after: c.after } : {}),
          flowName: c.flowName,
          runCountLastWeek: c.runCountLastWeek,
          blastLine: c.blastLine,
          weeklyDeltaUsd: c.weeklyDeltaUsd,
          weeklyBillLine: c.weeklyBillLine,
          ciGate: c.ciGate,
        })),
      };
    },
  });
}

export function createPluginsList(state: ConsoleState) {
  return flow("console.plugin.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return state.listPlugins();
    },
  });
}

export function createGatesSimulate(state: ConsoleState) {
  return flow("console.gates.simulate", {
    plane: "operator",
    do: async (input: z.infer<typeof GatesSimulateIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const result = await state.simulateGates(input);
      return {
        flowId: result.flowId,
        gates: [...result.gates],
        evaluations: result.evaluations.map((e) => ({
          name: e.name,
          allowed: e.allowed,
          kind: e.kind,
          ...(e.remaining !== undefined ? { remaining: e.remaining } : {}),
          ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}),
          ...(e.reason !== undefined ? { reason: e.reason } : {}),
        })),
        deniedAt: result.deniedAt,
        denial: result.denial
          ? {
              code: result.denial.code,
              data: { ...result.denial.data },
              status: result.denial.status,
            }
          : null,
        allowed: result.allowed,
      };
    },
  });
}

export function createGatesPowers(state: ConsoleState) {
  return flow("console.gates.powers", {
    plane: "operator",
    do: async (input: z.infer<typeof GatesPowersIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const result = await state.powersForPrincipal(input);
      return {
        scopes: [...result.scopes],
        allowedFlowIds: [...result.allowedFlowIds],
        deniedFlowIds: [...result.deniedFlowIds],
      };
    },
  });
}
