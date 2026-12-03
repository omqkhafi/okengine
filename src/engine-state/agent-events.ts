/**
 * Agent run headers and events on the OKModel client — `oke_agent_run`,
 * `oke_agent_event`. Same rows as `createPostgresAgentEventStore` in
 * `kernel/agent-event-store.ts`. A duplicate `(run_id, seq)` is the unique
 * violation OKModel reports as `kind: "unique"`, raised here as
 * {@link AgentEventDuplicateSeqError}.
 */
import { gt, lte, or } from "okmodel/pg";

import {
  AGENT_EVENT_SWEEP_CLAIM_MS,
  AgentEventDuplicateSeqError,
  type AgentEventHeaderRecord,
  type AgentEventStore,
} from "../kernel/agent-event-store.ts";
import { ALL_ROWS, asDriverError, isUniqueViolation, mapped, type EngineDb } from "./db.ts";

function eventColumns(event: unknown): {
  readonly type: string | null;
  readonly name: string | null;
} {
  if (!event || typeof event !== "object") return { type: null, name: null };
  const row = event as { type?: unknown; name?: unknown };
  return {
    type: typeof row.type === "string" ? row.type : null,
    name: typeof row.name === "string" ? row.name : null,
  };
}

/**
 * Agent event store over the engine client.
 *
 * @param db - The engine tables on the app's OKModel client
 */
export function createModelAgentEventStore(db: EngineDb): AgentEventStore {
  const runs = db.oke_agent_run;
  const events = db.oke_agent_event;

  const readHeader = async (runId: string): Promise<AgentEventHeaderRecord | undefined> => {
    const row = await mapped(() => runs.one({ where: { runId } }));
    return row === null ? undefined : (JSON.parse(row.header) as AgentEventHeaderRecord);
  };

  const readAfter = async (runId: string, afterSeq: number) => {
    const rows = await mapped(() =>
      events.find({
        where: { runId, seq: gt(afterSeq) },
        orderBy: { seq: "asc" },
        limit: ALL_ROWS,
      }),
    );
    return rows.map((row) => ({ seq: row.seq, event: JSON.parse(row.event) as unknown }));
  };

  return {
    async read(runId) {
      const header = await readHeader(runId);
      if (!header) return undefined;
      return { header, rows: await readAfter(runId, 0) };
    },
    readAfter,
    async maxSeq(runId) {
      const rows = await mapped(() =>
        events.find({ where: { runId }, orderBy: { seq: "desc" }, limit: 1 }),
      );
      return rows[0]?.seq ?? 0;
    },
    readHeader,
    async truncated(runId) {
      return mapped(() =>
        events.exists({
          where: { runId, eventType: "CUSTOM", eventName: "oke.events.truncated" },
        }),
      );
    },
    async claim(runId, now = Date.now()) {
      if (!(await readHeader(runId))) return false;
      const until = now + AGENT_EVENT_SWEEP_CLAIM_MS;
      const updated = await mapped(() =>
        runs.update({
          where: or([
            { runId, sweepClaimAt: null },
            { runId, sweepClaimAt: lte(now) },
          ]),
          set: { sweepClaimAt: until },
        }),
      );
      return updated.count === 1;
    },
    async listHeaders() {
      const rows = await mapped(() => runs.find({ limit: ALL_ROWS }));
      return rows.map((row) => JSON.parse(row.header) as AgentEventHeaderRecord);
    },
    async writeHeader(header) {
      await mapped(() =>
        runs.insert(
          { runId: header.runId, header: JSON.stringify(header) },
          { onConflict: { on: "runId", update: ["header"] } },
        ),
      );
    },
    async append(runId, row) {
      const columns = eventColumns(row.event);
      try {
        await events.insert({
          runId,
          seq: row.seq,
          event: JSON.stringify(row.event),
          eventType: columns.type,
          eventName: columns.name,
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new AgentEventDuplicateSeqError(runId, row.seq);
        throw asDriverError(error);
      }
    },
    async remove(runId) {
      await mapped(() => events.delete({ where: { runId } }));
      await mapped(() => runs.delete({ where: { runId } }));
    },
  };
}
