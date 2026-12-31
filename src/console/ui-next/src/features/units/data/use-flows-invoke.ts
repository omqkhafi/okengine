/**
 * React Query wrappers for Units Call API.
 */

import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import {
  clockRunNow,
  flowsIdentities,
  flowsInvoke,
  type ClockRunNowInput,
  type ClockRunNowResult,
  type FlowsInvokeInput,
  type FlowsInvokeResult,
} from "@/client.ts";

/** Query key for invoke-as identities. */
export const FLOWS_IDENTITIES_QUERY_KEY = ["console.flows.identities"] as const;

/**
 * Fetch one page of the app's users.
 *
 * @param search - Part of an email or name, or a whole id
 * @param after - `next` of the page before, or `null` for the first
 */
export function useFlowsIdentitiesPage(search: string, after: string | null) {
  const needle = search.trim();
  return useQuery({
    queryKey: [...FLOWS_IDENTITIES_QUERY_KEY, needle, after],
    queryFn: async () => {
      const res = await flowsIdentities({
        ...(needle ? { search: needle } : {}),
        ...(after ? { after } : {}),
      });
      if (res.error) throw new Error(res.error.code);
      return res.data ?? null;
    },
    placeholderData: keepPreviousData,
  });
}

/**
 * The first page of users matching a picker's search.
 *
 * @param search - Part of an email or name, or a whole id
 */
export function useFlowsIdentities(search = "") {
  return useFlowsIdentitiesPage(search, null);
}

/**
 * Mutation for real host invoke-as.
 */
export function useFlowsInvoke() {
  return useMutation({
    mutationFn: async (input: FlowsInvokeInput): Promise<FlowsInvokeResult> => {
      const res = await flowsInvoke(input);
      if (res.error) {
        const err = new Error(res.error.code) as Error & {
          code: string;
          data?: unknown;
        };
        err.code = res.error.code;
        err.data = res.error.data;
        throw err;
      }
      if (!res.data) throw new Error("Empty invoke response");
      return res.data;
    },
  });
}

/**
 * Mutation for lease-gated Clock run-now.
 */
export function useClockRunNow() {
  return useMutation({
    mutationFn: async (input: ClockRunNowInput): Promise<ClockRunNowResult> => {
      const res = await clockRunNow(input);
      if (res.error) {
        const err = new Error(res.error.code) as Error & {
          code: string;
          data?: unknown;
        };
        err.code = res.error.code;
        err.data = res.error.data;
        throw err;
      }
      if (!res.data) throw new Error("Empty clock run-now response");
      return res.data;
    },
  });
}
