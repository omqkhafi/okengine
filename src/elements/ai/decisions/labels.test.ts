/**
 * Labels and the drift flag live on the journal driver.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { OkmError } from "okmodel";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileJournalStore, createMemoryJournalStore } from "../../../kernel/journal.ts";
import type { EngineDb } from "../../../engine-state/db.ts";
import { createModelDecisionLabelStore } from "../../../engine-state/decision-labels.ts";
import { okeModelVariants } from "../../../tables/test-helpers.ts";
import type { DecisionLabelStore } from "../../../kernel/decision-label-store.ts";
import {
  DecisionLabelStoreError,
  createFileDecisionLabelStore,
  createPostgresDecisionLabelStore,
  setDeclaredDriftDecisions,
} from "../../../kernel/decision-label-store.ts";
import {
  decisionDriftNames,
  decisionDriftSuspended,
  setDecisionDrift,
  setDecisionLock,
} from "./certificate.ts";
import {
  auditDriftExceeded,
  closeDecisionLabelStore,
  flushDecisionLabels,
  loadDecisionLabels,
  openDecisionLabelStore,
  persistDecisionDrift,
  decisionLabelWriteFailures,
  persistDecisionLabel,
} from "./labels.ts";

afterEach(() => {
  closeDecisionLabelStore();
  for (const name of decisionDriftNames()) setDecisionDrift(name, false);
  setDecisionLock(undefined);
});

describe("decision labels", () => {
  test("labels and the suspension flag survive a reopened journal", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-labels-"));
    const path = join(root, "journal.json");
    const first = createFileJournalStore(path);
    await openDecisionLabelStore(first, setDecisionDrift);
    persistDecisionLabel({
      decision: "triage",
      question: "team",
      value: "billing",
      propensity: 1,
      reviewer: "a",
      tenant: "acme",
      model: "jev",
      score: 0.4,
      loss: 1,
      at: 1,
    });
    persistDecisionDrift("triage", true);
    await flushDecisionLabels();
    closeDecisionLabelStore();
    setDecisionDrift("triage", false);
    const second = createFileJournalStore(path);
    await openDecisionLabelStore(second, setDecisionDrift);
    const saved = await loadDecisionLabels("triage", "acme");
    expect(saved).toHaveLength(1);
    expect(saved[0]?.at).toBe(1);
    expect(await loadDecisionLabels("triage", "other")).toHaveLength(0);
    expect(await loadDecisionLabels("triage")).toHaveLength(1);
    expect(decisionDriftSuspended("triage")).toBe(true);
  });

  test("one correct audit label never suspends", async () => {
    const journal = createMemoryJournalStore();
    await openDecisionLabelStore(journal, setDecisionDrift);
    persistDecisionLabel({
      decision: "triage",
      question: "team",
      value: "technical",
      propensity: 0.1,
      reviewer: "audit",
      model: "typesafe/jev-1.13.0",
      loss: 0,
      at: Date.now(),
    });
    await flushDecisionLabels();
    expect(
      auditDriftExceeded({
        maxError: 0.05,
        model: "typesafe/jev-1.13.0",
        since: 0,
        labels: await loadDecisionLabels("triage"),
      }),
    ).toBe(false);
  });

  test("audit drift is a one-sided binomial on the pinned model since the certificate", async () => {
    const journal = createMemoryJournalStore();
    await openDecisionLabelStore(journal, setDecisionDrift);
    const now = Date.now();
    for (let i = 0; i < 30; i++) {
      persistDecisionLabel({
        decision: "triage",
        question: "team",
        value: "billing",
        propensity: 0.1,
        reviewer: "audit",
        model: "typesafe/jev-1.13.0",
        loss: 1,
        at: now,
      });
    }
    persistDecisionLabel({
      decision: "triage",
      question: "team",
      value: "billing",
      propensity: 0.1,
      reviewer: "audit",
      model: "other-model",
      loss: 1,
      at: now,
    });
    await flushDecisionLabels();
    expect(
      auditDriftExceeded({
        maxError: 0.05,
        model: "typesafe/jev-1.13.0",
        since: now - 1000,
        now,
        labels: await loadDecisionLabels("triage"),
      }),
    ).toBe(true);
    expect(
      auditDriftExceeded({
        maxError: 0.05,
        model: "typesafe/jev-1.13.0",
        since: now + 1,
        now,
        labels: await loadDecisionLabels("triage"),
      }),
    ).toBe(false);
  });

  test("a newer certificate ignores a drift flag raised against the previous one", async () => {
    const journal = createMemoryJournalStore();
    await openDecisionLabelStore(journal, setDecisionDrift);
    persistDecisionDrift("triage", true, 100);
    await flushDecisionLabels();
    closeDecisionLabelStore();
    setDecisionDrift("triage", false);
    setDecisionLock({
      version: 2,
      decisions: {
        triage: {
          deciders: {
            jev: { model: "typesafe/jev-1.13.0", pinned: true, certifiedAt: 200, questions: {} },
          },
        },
      },
    });
    await openDecisionLabelStore(journal, setDecisionDrift);
    expect(decisionDriftSuspended("triage")).toBe(false);
  });

  test("promoting one decision clears only that decision", async () => {
    const journal = createMemoryJournalStore();
    await openDecisionLabelStore(journal, setDecisionDrift);
    persistDecisionDrift("ship", true, 1);
    persistDecisionDrift("triage", true, 1);
    await flushDecisionLabels();
    persistDecisionDrift("ship", false);
    await flushDecisionLabels();
    closeDecisionLabelStore();
    for (const name of decisionDriftNames()) setDecisionDrift(name, false);
    await openDecisionLabelStore(journal, setDecisionDrift);
    expect(decisionDriftSuspended("ship")).toBe(false);
    expect(decisionDriftSuspended("triage")).toBe(true);
  });

  test("one failed insert does not drop the next write", async () => {
    const journal = createMemoryJournalStore();
    const decisions = journal.decisions;
    if (!decisions) throw new Error("expected a label store");
    let calls = 0;
    const original = decisions.insert.bind(decisions);
    decisions.insert = async (label, at) => {
      calls += 1;
      if (calls === 1) throw new Error("insert failed");
      await original(label, at);
    };
    await openDecisionLabelStore(journal, setDecisionDrift);
    persistDecisionLabel({
      decision: "triage",
      question: "team",
      value: "a",
      propensity: 1,
      reviewer: "a",
    });
    persistDecisionLabel({
      decision: "triage",
      question: "team",
      value: "b",
      propensity: 1,
      reviewer: "a",
    });
    await flushDecisionLabels();
    const rows = await loadDecisionLabels("triage");
    expect(rows.map((row) => row.value)).toEqual(["b"]);
    expect(decisionLabelWriteFailures().map((event) => event.message)).toEqual(["insert failed"]);
  });

  test("a postgres label store throws when init fails", async () => {
    const sql = {
      async query(): Promise<Record<string, unknown>[]> {
        throw new Error("query failed");
      },
      async exec(): Promise<{ changes: number }> {
        throw new Error("exec failed");
      },
    };
    await expect(createPostgresDecisionLabelStore(sql)).rejects.toBeInstanceOf(
      DecisionLabelStoreError,
    );
  });

  test("postgres null tenant matches, and an older drift table gains certified_at", async () => {
    const { connectPglite } = await import("../../../drivers/pglite.ts");
    const db = await connectPglite({ url: "memory://decision-labels" });
    try {
      await db.exec(`CREATE TABLE oke_decision_drift (
        id INTEGER PRIMARY KEY,
        suspended INTEGER NOT NULL
      )`);
      await db.exec(`INSERT INTO oke_decision_drift (id, suspended) VALUES (1, 1)`);
      setDeclaredDriftDecisions(["ship", "triage"]);
      const store = await createPostgresDecisionLabelStore(db);
      await store.insert(
        {
          decision: "triage",
          question: "team",
          value: "billing",
          propensity: 1,
          reviewer: "a",
        },
        1,
      );
      await store.insert(
        {
          decision: "triage",
          question: "team",
          value: "technical",
          propensity: 1,
          reviewer: "a",
          tenant: "acme",
        },
        2,
      );
      const unlabeled = await store.list("triage", null);
      const acme = await store.list("triage", "acme");
      expect(unlabeled.map((row) => row.value)).toEqual(["billing"]);
      expect(acme.map((row) => row.value)).toEqual(["technical"]);
      expect(await store.drift()).toEqual({
        ship: { suspended: true, certifiedAt: 0 },
        triage: { suspended: true, certifiedAt: 0 },
      });
    } finally {
      await db.close();
    }
  });

  test("a file store copies a legacy star flag onto every declared decision", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-drift-"));
    const path = join(root, "decision-labels.json");
    await Bun.write(
      path,
      JSON.stringify({
        rows: [],
        drifts: { "*": { suspended: true, certifiedAt: 4 } },
      }),
    );
    setDeclaredDriftDecisions(["triage", "ship"]);
    const store = createFileDecisionLabelStore(path);
    expect(await store.drift()).toEqual({
      triage: { suspended: true, certifiedAt: 4 },
      ship: { suspended: true, certifiedAt: 4 },
    });
    setDeclaredDriftDecisions([]);
  });
});

/** One database the label-store contract runs on. */
interface LabelStoreFixture {
  readonly store: DecisionLabelStore;
  /** A store over the same database whose next label insert fails with a driver error. */
  failing(): DecisionLabelStore;
  close(): Promise<void>;
}

interface LabelStoreImpl {
  readonly name: string;
  make(): Promise<LabelStoreFixture>;
}

let legacySeq = 0;

const legacyStore: LabelStoreImpl = {
  name: "sql (legacy)",
  async make() {
    const { connectPglite } = await import("../../../drivers/pglite.ts");
    const db = await connectPglite({ url: `memory://decision-labels-contract-${legacySeq++}` });
    setDeclaredDriftDecisions([]);
    return {
      store: await createPostgresDecisionLabelStore(db),
      failing: () => {
        // The store runs plain SQL; a rejecting client is the driver error.
        const failing = createPostgresDecisionLabelStore({
          query: async () => {
            throw new Error("driver failed");
          },
          exec: db.exec.bind(db),
        });
        return lazyStore(failing);
      },
      close: () => db.close(),
    };
  },
};

/**
 * A store whose methods wait for the promised store, so a failing one can be
 * built synchronously.
 *
 * @param pending - Store to forward to
 */
function lazyStore(pending: Promise<DecisionLabelStore>): DecisionLabelStore {
  return {
    insert: (label, at) => pending.then((s) => s.insert(label, at)),
    list: (decision, tenant) => pending.then((s) => s.list(decision, tenant)),
    drift: () => pending.then((s) => s.drift()),
    setDrift: (decision, record) => pending.then((s) => s.setDrift(decision, record)),
    putCandidate: (decision, entry) => pending.then((s) => s.putCandidate(decision, entry)),
    getCandidate: (decision) => pending.then((s) => s.getCandidate(decision)),
    listCandidates: () => pending.then((s) => s.listCandidates()),
  };
}

const modelStores: LabelStoreImpl[] = okeModelVariants().map((variant) => ({
  name: `okmodel (${variant.name})`,
  async make() {
    const harness = await variant.open();
    const db = harness.db as unknown as EngineDb;
    return {
      store: createModelDecisionLabelStore(db),
      failing: () =>
        createModelDecisionLabelStore({
          ...db,
          oke_decision_labels: {
            ...db.oke_decision_labels,
            find: async () => {
              throw new OkmError("OKM1120", "driver failed");
            },
          },
        } as unknown as EngineDb),
      close: () => harness.close(),
    };
  },
}));

const label = {
  decision: "triage",
  question: "team",
  value: "billing",
  propensity: 1,
  reviewer: "a",
} as const;

describe("decision label store contract", () => {
  for (const impl of [legacyStore, ...modelStores]) {
    describe(impl.name, () => {
      async function withStore(run: (fx: LabelStoreFixture) => Promise<void>): Promise<void> {
        const fx = await impl.make();
        try {
          await run(fx);
        } finally {
          await fx.close();
        }
      }

      test("a null tenant matches rows with no tenant, a name matches that tenant, undefined matches all", () =>
        withStore(async ({ store }) => {
          await store.insert({ ...label, value: "billing" }, 1);
          await store.insert({ ...label, value: "technical", tenant: "acme" }, 2);
          await store.insert({ ...label, decision: "ship", value: "go" }, 3);
          expect((await store.list("triage", null)).map((row) => row.value)).toEqual(["billing"]);
          expect((await store.list("triage", "acme")).map((row) => row.value)).toEqual([
            "technical",
          ]);
          expect((await store.list("triage")).map((row) => row.value).sort()).toEqual([
            "billing",
            "technical",
          ]);
          expect((await store.list()).map((row) => row.value).sort()).toEqual([
            "billing",
            "go",
            "technical",
          ]);
          expect(await store.list("triage", "other")).toEqual([]);
        }));

      test("a label with every optional field round-trips", () =>
        withStore(async ({ store }) => {
          const full = {
            decision: "triage",
            question: "team",
            value: { team: "billing", tags: ["a", "b"] },
            propensity: 0.25,
            reviewer: "rev-1",
            locale: "ar-SA",
            model: "typesafe/jev-1.13.0",
            tenant: "acme",
            score: 0.75,
            loss: 1,
            raw: { text: "hello", n: 2 },
            input: { subject: "refund" },
            reviewId: "rv-9",
          };
          await store.insert(full, 123);
          expect(await store.list("triage", "acme")).toEqual([{ ...full, at: 123 }]);
          await store.insert(label, 5);
          expect(await store.list("triage", null)).toEqual([{ ...label, at: 5 }]);
        }));

      test("drift sets, reads, and clears one decision at a time", () =>
        withStore(async ({ store }) => {
          expect(await store.drift()).toEqual({});
          await store.setDrift("ship", { suspended: true, certifiedAt: 10 });
          await store.setDrift("triage", { suspended: true, certifiedAt: 20 });
          await store.setDrift("triage", { suspended: true, certifiedAt: 30 });
          expect(await store.drift()).toEqual({
            ship: { suspended: true, certifiedAt: 10 },
            triage: { suspended: true, certifiedAt: 30 },
          });
          await store.setDrift("ship", { suspended: false, certifiedAt: 10 });
          expect(await store.drift()).toEqual({ triage: { suspended: true, certifiedAt: 30 } });
        }));

      test("a candidate is replaced on write, read back, and listed", () =>
        withStore(async ({ store }) => {
          expect(await store.getCandidate("triage")).toBeUndefined();
          const first = { decider: "jev", model: "m1", pinned: true, questions: {} };
          const second = {
            decider: "jev",
            model: "m2",
            pinned: false,
            certifiedAt: 4,
            questions: {},
          };
          await store.putCandidate("triage", first);
          await store.putCandidate("triage", second);
          await store.putCandidate("ship", first);
          expect(await store.getCandidate("triage")).toEqual(second);
          expect([...(await store.listCandidates())].sort()).toEqual(["ship", "triage"]);
        }));

      test("a failing driver raises DecisionLabelStoreError with the driver error as cause", () =>
        withStore(async (fx) => {
          const error = await fx
            .failing()
            .list("triage")
            .catch((err: unknown) => err);
          expect(error).toBeInstanceOf(DecisionLabelStoreError);
          const cause = (error as DecisionLabelStoreError).cause;
          if (impl.name.startsWith("okmodel")) expect(cause).toBeInstanceOf(OkmError);
          else expect((cause as Error).message).toBe("driver failed");
        }));

      test("the label runtime persists through the store", () =>
        withStore(async ({ store }) => {
          const journal = createMemoryJournalStore();
          Object.defineProperty(journal, "decisions", { value: store, configurable: true });
          await openDecisionLabelStore(journal, setDecisionDrift);
          persistDecisionLabel({ ...label, tenant: "acme", at: 1 });
          persistDecisionDrift("triage", true, 100);
          await flushDecisionLabels();
          closeDecisionLabelStore();
          setDecisionDrift("triage", false);
          await openDecisionLabelStore(journal, setDecisionDrift);
          expect(await loadDecisionLabels("triage", "acme")).toHaveLength(1);
          expect(decisionDriftSuspended("triage")).toBe(true);
        }));
    });
  }
});
