/**
 * Operator routes of the Audit page and of a row's History tab.
 */

import { z } from "zod";
import { fail, flow, http, type Binding } from "../../kernel/index.ts";
import type { ResourceRef } from "../../manifest/types.ts";
import { bindHttp } from "./bind.ts";
import type { ConsoleState } from "./state.ts";

const AuthFailed = z.object({});

const Op = z.enum(["insert", "update", "delete"]);
const Time = z.iso.datetime({ offset: true });
const Text = z.string().min(1).max(512);

const AuditListIn = z.object({
  ref: Text.optional(),
  table: Text.optional(),
  rowKey: Text.optional(),
  person: Text.optional(),
  tenant: Text.optional(),
  op: Op.optional(),
  from: Time.optional(),
  to: Time.optional(),
  before: z
    .string()
    .regex(/^\d{1,18}$/)
    .optional(),
  revealPii: z.boolean().optional(),
});

const AuditRowIn = z.object({
  ref: Text,
  table: Text,
  row: z.record(z.string(), z.unknown()),
  tenant: Text.optional(),
  before: z
    .string()
    .regex(/^\d{1,18}$/)
    .optional(),
  revealPii: z.boolean().optional(),
});

const AuditPageOut = z.object({
  enabled: z.boolean(),
  tables: z.array(z.string()),
  entries: z.array(
    z.object({
      id: z.string(),
      at: z.string(),
      tenant: z.string().nullable(),
      principal: z.string(),
      kind: z.string().nullable(),
      actor: z.string().nullable(),
      surface: z.string().nullable(),
      request: z.string().nullable(),
      login: z.string(),
      table: z.string(),
      op: Op,
      rowKey: z.string(),
      changes: z.record(z.string(), z.unknown()),
    }),
  ),
  next: z.string().optional(),
});

const NONE = { enabled: false, tables: [], entries: [] };

/**
 * The list and row-history bindings. Both only read.
 *
 * @param state - Console state
 */
export function auditConsoleBindings(state: ConsoleState): Binding[] {
  const list = flow("console.audit.list", {
    plane: "operator",
    do: async (input: z.infer<typeof AuditListIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (!state.storeRuntime) return NONE;
      const { revealPii, ...filters } = input;
      if (revealPii === true) {
        fx.log.info("console.audit.list.reveal", { operatorId: fx.operator.id });
      }
      const { readAuditLog } = await import("./audit.ts");
      const page = await readAuditLog(state.storeRuntime, filters, {
        operator: fx.operator.id,
        revealPii: revealPii === true,
      });
      return { ...page, tables: [...page.tables], entries: [...page.entries] };
    },
  });
  const row = flow("console.audit.row", {
    plane: "operator",
    do: async (input: z.infer<typeof AuditRowIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (!state.storeRuntime) return NONE;
      if (input.revealPii === true) {
        fx.log.info("console.audit.row.reveal", {
          operatorId: fx.operator.id,
          ref: input.ref,
          table: input.table,
        });
      }
      const { readRowHistory } = await import("./audit.ts");
      const page = await readRowHistory(
        state.storeRuntime,
        {
          ref: input.ref as ResourceRef,
          table: input.table,
          row: input.row,
          tenant: input.tenant,
        },
        {
          operator: fx.operator.id,
          revealPii: input.revealPii === true,
          before: input.before,
        },
      );
      return { ...page, tables: [...page.tables], entries: [...page.entries] };
    },
  });
  return [
    bindHttp(
      http.query("/console/audit", {
        in: AuditListIn,
        out: AuditPageOut,
        errors: { AuthFailed },
      }),
      list,
    ),
    bindHttp(
      http.query("/console/audit/row", {
        in: AuditRowIn,
        out: AuditPageOut,
        errors: { AuthFailed },
      }),
      row,
    ),
  ];
}
