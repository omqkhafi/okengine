/**
 * React Query keyset pages of `QUERY /console/audit` and `/console/audit/row`.
 */

import { useInfiniteQuery } from "@tanstack/react-query";
import {
  auditList,
  auditRow,
  clientErrorText,
  type AuditListInput,
  type AuditPageResult,
  type ConsoleApiResult,
} from "@/client.ts";

function page(res: ConsoleApiResult<AuditPageResult>): AuditPageResult {
  if (res.error) throw new Error(clientErrorText(res.error));
  if (!res.data) throw new Error("Empty audit page");
  return res.data;
}

/**
 * The list under a set of filters.
 *
 * @param filters - What narrows the list
 */
export function useAuditList(filters: Omit<AuditListInput, "before">) {
  return useInfiniteQuery({
    queryKey: ["console.audit.list", filters] as const,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: AuditPageResult) => last.next,
    queryFn: async ({ pageParam }) =>
      page(await auditList({ ...filters, ...(pageParam ? { before: pageParam } : {}) })),
  });
}

/**
 * The history of one data browser row.
 *
 * @param target - Store ref, SQL table, the row's cells, and the selected tenant
 */
export function useAuditRow(target: {
  readonly ref: string;
  readonly table: string;
  readonly row: Readonly<Record<string, unknown>>;
  readonly tenant?: string;
}) {
  return useInfiniteQuery({
    queryKey: ["console.audit.row", target] as const,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: AuditPageResult) => last.next,
    queryFn: async ({ pageParam }) =>
      page(await auditRow({ ...target, ...(pageParam ? { before: pageParam } : {}) })),
  });
}
