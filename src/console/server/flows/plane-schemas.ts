/**
 * Contracts of the AI, gates, diff, plugins and gate-simulation flows.
 *
 * @module
 */

import { z } from "zod";

const AiMetricOut = z.object({
  samples: z.array(z.number()),
  mean: z.number(),
  p50: z.number(),
  p95: z.number(),
  buckets: z.array(
    z.object({
      min: z.number(),
      max: z.number(),
      count: z.number(),
    }),
  ),
});

export const AiListOut = z.object({
  prompts: z.array(
    z.object({
      name: z.string(),
      version: z.number().optional(),
      model: z.string().optional(),
      evals: z.string().optional(),
      budgetMaxCostPerCall: z.number().nullable(),
      manifestDiffPath: z.string(),
    }),
  ),
  agents: z.array(
    z.object({
      name: z.string(),
      tools: z.array(z.string()),
      maxSteps: z.number().optional(),
      model: z.string().optional(),
      budgetMaxCostPerRun: z.number().nullable(),
    }),
  ),
  versions: z.array(
    z.object({
      prompt: z.string(),
      version: z.number(),
      sampleCount: z.number(),
      cost: AiMetricOut,
      latencyMs: AiMetricOut,
      evalScore: AiMetricOut,
      schemaInvalidRate: z.number(),
      providerErrorRate: z.number(),
      okRate: z.number(),
      overBudgetRate: z.number(),
      budgetMaxCostPerCall: z.number().nullable(),
      outcomeCounts: z.object({
        ok: z.number(),
        provider_error: z.number(),
        schema_invalid: z.number(),
        budget_exceeded: z.number(),
      }),
    }),
  ),
  allowPii: z.array(
    z.object({
      flowId: z.string(),
      asks: z.array(z.string()),
      pii: z.enum(["masked", "allow", "denied"]).nullable(),
      allowPii: z.boolean(),
      source: z.string().nullable(),
    }),
  ),
  fallbackChains: z.array(
    z.object({
      prompt: z.string(),
      version: z.number().optional(),
      attempts: z.array(
        z.object({
          model: z.string(),
          ok: z.boolean(),
          error: z.string().optional(),
          cost: z.number().optional(),
          latencyMs: z.number().optional(),
          at: z.number(),
        }),
      ),
      actualCost: z.number(),
      primaryOnlyCost: z.number().nullable(),
      costConsequence: z.number().nullable(),
      at: z.number(),
    }),
  ),
  agentRuns: z.array(
    z.object({
      id: z.string(),
      agent: z.string(),
      message: z.string(),
      ok: z.boolean(),
      stopReason: z.enum(["completed", "max_steps", "budget", "denied", "aborted", "error"]),
      error: z.string().optional(),
      steps: z.number(),
      cost: z.number(),
      at: z.number(),
      trail: z.array(
        z.object({
          tool: z.string(),
          status: z.enum(["ok", "denied"]),
          effects: z.array(
            z.object({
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
            }),
          ),
          denial: z
            .object({
              agent: z.string(),
              tool: z.string(),
              gate: z.string(),
              reason: z.string(),
              at: z.number(),
            })
            .nullable(),
          at: z.number(),
        }),
      ),
      denials: z.array(
        z.object({
          agent: z.string(),
          tool: z.string(),
          gate: z.string(),
          reason: z.string(),
          at: z.number(),
        }),
      ),
    }),
  ),
  denials: z.array(
    z.object({
      agent: z.string(),
      tool: z.string(),
      gate: z.string(),
      reason: z.string(),
      at: z.number(),
    }),
  ),
});

export const GatesListOut = z.object({
  moduleActions: z.array(z.string()),
  flows: z.array(
    z.object({
      flowId: z.string(),
      plane: z.enum(["user", "operator"]),
      gates: z.array(z.string()),
      unguarded: z.boolean(),
      explicitPublic: z.boolean(),
    }),
  ),
  gates: z.array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
      kind: z.enum(["policy", "rate"]),
      scopes: z.array(z.string()),
      roles: z.array(z.string()),
      strategy: z.string().optional(),
      max: z.number().optional(),
      per: z.string().optional(),
      keyBy: z.string().optional(),
      overridable: z.boolean(),
      attachedTo: z.array(z.string()),
    }),
  ),
  principals: z.array(
    z.object({
      kind: z.enum(["role", "key", "user"]),
      id: z.string(),
      name: z.string(),
      plane: z.enum(["user", "operator"]),
      scopes: z.array(z.string()),
      memberCount: z.number().optional(),
      email: z.string().optional(),
    }),
  ),
  violations: z.array(
    z.object({
      kind: z.literal("operator-application-scope"),
      operatorId: z.string(),
      name: z.string(),
      email: z.string(),
      applicationScopes: z.array(z.string()),
    }),
  ),
  audit: z.object({
    unguardedFlows: z.array(z.string()),
    orphanPermissions: z.array(z.string()),
    emptyRoles: z.array(z.string()),
    unattachedGates: z.array(z.string()),
  }),
  widenings: z.array(
    z.object({
      path: z.string(),
      category: z.string(),
      kind: z.string(),
      summary: z.string(),
      before: z.unknown().optional(),
      after: z.unknown().optional(),
    }),
  ),
});

const DiffChangeOut = z.object({
  path: z.string(),
  category: z.enum(["contract-breaking", "permission-widening", "effect-widening", "no-impact"]),
  kind: z.enum(["added", "removed", "changed"]),
  summary: z.string(),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
  flowName: z.string().nullable(),
  runCountLastWeek: z.number(),
  blastLine: z.string().nullable(),
  weeklyDeltaUsd: z.number().nullable(),
  weeklyBillLine: z.string().nullable(),
  ciGate: z.enum(["blocked", "acknowledged"]).nullable(),
});

export const DiffListOut = z.object({
  hasBaseline: z.boolean(),
  severity: z
    .enum(["contract-breaking", "permission-widening", "effect-widening", "no-impact"])
    .nullable(),
  blockedCount: z.number(),
  acknowledgedCount: z.number(),
  changes: z.array(DiffChangeOut),
});

const SupplySignalStates = z.enum([
  "pass",
  "fail",
  "hold",
  "not-applicable",
  "unknown",
  "clean",
  "conflict",
]);

export const PluginsListOut = z.object({
  stateDerivation: z.string(),
  plugins: z.array(
    z.object({
      id: z.string(),
      origin: z.enum(["core", "local", "community"]),
      state: z.enum(["on", "off"]),
      version: z.string().nullable(),
      summary: z.string().nullable(),
      scopes: z.array(
        z.object({
          kind: z.enum(["app", "unit", "flow"]),
          name: z.string().optional(),
        }),
      ),
      declares: z.array(z.string()),
      tables: z.record(
        z.string(),
        z.object({
          plane: z.string().optional(),
          description: z.string().optional(),
        }),
      ),
      intercepts: z.array(
        z.object({
          stage: z.string(),
          meanMs: z.number().nullable(),
          count: z.number(),
        }),
      ),
      hookCost: z
        .object({
          count: z.number(),
          meanMs: z.number(),
          p50Ms: z.number(),
          p95Ms: z.number(),
          lastMs: z.number().nullable(),
        })
        .nullable(),
      supplyChain: z.object({
        lifecycleScripts: z.object({
          state: SupplySignalStates,
          scripts: z.array(z.string()),
          detail: z.string(),
        }),
        releaseCooldown: z.object({
          state: SupplySignalStates,
          publishedAt: z.number().nullable(),
          holdUntil: z.number().nullable(),
          detail: z.string(),
        }),
        nodeImportScan: z.object({
          state: SupplySignalStates,
          findings: z.array(
            z.object({
              source: z.string(),
              specifier: z.string(),
              line: z.number().nullable(),
            }),
          ),
          detail: z.string(),
        }),
        npmProvenance: z.object({
          state: SupplySignalStates,
          detail: z.string(),
        }),
        bootConflicts: z.object({
          state: SupplySignalStates,
          conflicts: z.array(z.string()),
          detail: z.string(),
        }),
      }),
      capabilityDiff: z.array(
        z.object({
          path: z.string(),
          category: z.string(),
          kind: z.string(),
          summary: z.string(),
        }),
      ),
      installCommand: z.string().nullable(),
      enableHint: z.string().nullable(),
      packageName: z.string().nullable(),
    }),
  ),
});

export const GatesSimulateIn = z.object({
  flowId: z.string().min(1),
  principal: z.object({
    kind: z.enum(["role", "key", "user"]),
    id: z.string().min(1),
  }),
  meta: z
    .object({
      ip: z.string().optional(),
    })
    .optional(),
});

export const GatesSimulateOut = z.object({
  flowId: z.string(),
  gates: z.array(z.string()),
  evaluations: z.array(
    z.object({
      name: z.string(),
      allowed: z.boolean(),
      kind: z.enum(["policy", "rate"]),
      remaining: z.number().optional(),
      retryAfterMs: z.number().optional(),
      reason: z.string().optional(),
    }),
  ),
  deniedAt: z.string().nullable(),
  denial: z
    .object({
      code: z.enum(["Unauthorized", "Forbidden", "RateLimited"]),
      data: z.record(z.string(), z.unknown()),
      status: z.union([z.literal(401), z.literal(403), z.literal(429)]),
    })
    .nullable(),
  allowed: z.boolean(),
});

export const GatesPowersIn = z.object({
  kind: z.enum(["role", "key", "user"]),
  id: z.string().min(1),
});

export const GatesPowersOut = z.object({
  scopes: z.array(z.string()),
  allowedFlowIds: z.array(z.string()),
  deniedFlowIds: z.array(z.string()),
});
