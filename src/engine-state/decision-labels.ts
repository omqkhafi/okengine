/**
 * Decision labels, candidates, and drift flags on the OKModel client —
 * `oke_decision_labels`, `oke_decision_candidates`, `oke_decision_drift`.
 * Same rows as `createPostgresDecisionLabelStore` in
 * `kernel/decision-label-store.ts`. The tables come from the app's migrations.
 */
import type { DecisionCandidate, DecisionLabel } from "../elements/ai/decisions/certificate.ts";
import {
  DecisionLabelStoreError,
  type DecisionDriftFlag,
  type DecisionLabelStore,
} from "../kernel/decision-label-store.ts";
import { ALL_ROWS, type EngineDb } from "./db.ts";

/**
 * Run a client call. Any failure is a {@link DecisionLabelStoreError} with the
 * OKModel error as its `cause`, as the SQL store raises it.
 *
 * @param work - The OKModel call
 */
async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    throw new DecisionLabelStoreError("decision label store query failed", { cause });
  }
}

/**
 * Label store over the engine client.
 *
 * @param db - The engine tables on the app's OKModel client
 */
export function createModelDecisionLabelStore(db: EngineDb): DecisionLabelStore {
  const labels = db.oke_decision_labels;
  const candidates = db.oke_decision_candidates;
  const drift = db.oke_decision_drift;
  return {
    async insert(label, at) {
      await guarded(() =>
        labels.insert({
          decisionId: label.decision,
          question: label.question,
          value: JSON.stringify(label.value),
          propensity: label.propensity,
          reviewer: label.reviewer,
          locale: label.locale ?? null,
          model: label.model ?? null,
          tenant: label.tenant ?? null,
          score: label.score ?? null,
          loss: label.loss ?? null,
          raw: label.raw === undefined ? null : JSON.stringify(label.raw),
          at,
          input: label.input === undefined ? null : JSON.stringify(label.input),
          reviewId: label.reviewId ?? null,
        }),
      );
    },
    async list(decision, tenant): Promise<DecisionLabel[]> {
      const rows = await guarded(() =>
        labels.find({
          where: {
            ...(decision !== undefined ? { decisionId: decision } : {}),
            // A null tenant matches rows with no tenant (IS NULL), as IS NOT DISTINCT FROM did.
            ...(tenant !== undefined ? { tenant } : {}),
          },
          limit: ALL_ROWS,
        }),
      );
      return rows.map((row) => ({
        decision: row.decisionId,
        question: row.question,
        value: JSON.parse(row.value) as unknown,
        propensity: row.propensity,
        reviewer: row.reviewer,
        ...(row.locale !== null ? { locale: row.locale } : {}),
        ...(row.model !== null ? { model: row.model } : {}),
        ...(row.tenant !== null ? { tenant: row.tenant } : {}),
        ...(row.score !== null ? { score: row.score } : {}),
        ...(row.loss !== null ? { loss: row.loss } : {}),
        ...(row.raw !== null ? { raw: JSON.parse(row.raw) as unknown } : {}),
        ...(row.input !== null ? { input: JSON.parse(row.input) as unknown } : {}),
        ...(row.reviewId !== null ? { reviewId: row.reviewId } : {}),
        at: row.at,
      }));
    },
    async drift() {
      const rows = await guarded(() => drift.find({ limit: ALL_ROWS }));
      const flags: Record<string, DecisionDriftFlag> = {};
      for (const row of rows) {
        if (!row.decisionId) continue;
        flags[row.decisionId] = { suspended: row.suspended === 1, certifiedAt: row.certifiedAt };
      }
      return flags;
    },
    async setDrift(decision, next) {
      if (!next.suspended) {
        await guarded(() => drift.delete({ where: { decisionId: decision } }));
        return;
      }
      await guarded(() =>
        drift.insert(
          { decisionId: decision, suspended: 1, certifiedAt: next.certifiedAt },
          { onConflict: { on: "decisionId", update: ["suspended", "certifiedAt"] } },
        ),
      );
    },
    async putCandidate(decision, entry) {
      await guarded(() =>
        candidates.insert(
          { decisionId: decision, body: JSON.stringify(entry) },
          { onConflict: { on: "decisionId", update: ["body"] } },
        ),
      );
    },
    async getCandidate(decision) {
      const row = await guarded(() => candidates.one({ where: { decisionId: decision } }));
      if (row === null) return undefined;
      const parsed = JSON.parse(row.body) as DecisionCandidate;
      if (!parsed || typeof parsed.model !== "string" || !parsed.questions) return undefined;
      return parsed;
    },
    async listCandidates() {
      const rows = await guarded(() => candidates.find({ limit: ALL_ROWS }));
      return rows.map((row) => row.decisionId);
    },
  };
}
