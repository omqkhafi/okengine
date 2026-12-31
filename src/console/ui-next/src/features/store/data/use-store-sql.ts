/**
 * React Query mutation for `POST /console/store/sql`.
 */

import { useMutation } from "@tanstack/react-query";
import { storeSql, type StoreSqlInput, type StoreSqlResult } from "@/client.ts";
import { storeErrorText, storeLocale } from "../lib/store-text.ts";

function toError(res: {
  error?: { code: string; message?: string; data?: unknown } | null;
}): Error | null {
  if (!res.error) return null;
  const err = new Error(storeErrorText(res.error, storeLocale().text)) as Error & {
    code: string;
    data?: unknown;
  };
  err.code = res.error.code;
  err.data = res.error.data;
  return err;
}

/**
 * Run a raw SQL console statement: a read, or one write and its preview.
 */
export function useStoreSql() {
  return useMutation({
    mutationFn: async (input: StoreSqlInput): Promise<StoreSqlResult> => {
      const res = await storeSql(input);
      const err = toError(res);
      if (err) throw err;
      if (!res.data) throw new Error("Empty SQL result");
      return res.data;
    },
  });
}
