/**
 * What an edit sends: only the fields the operator changed, so a form opened on an older
 * copy of a key never undoes another change.
 */

import type { AccessKeyRow } from "@/client.ts";

/** The editable fields. */
export type AccessKeyChange = {
  readonly name?: string;
  readonly scopes?: readonly string[];
  readonly expiresAt?: number | null;
  readonly rateLimit?: { max: number; per: string } | null;
  readonly ipAllowlist?: readonly string[];
};

const same = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item) => b.includes(item));

/**
 * Drop what the form still has as it was.
 *
 * @param key - The key as the form opened on it
 * @param form - The form's values; `expiresAt` only when the operator touched expiry
 */
export function accessKeyChange(key: AccessKeyRow, form: AccessKeyChange): AccessKeyChange {
  const { name, scopes, rateLimit, ipAllowlist, expiresAt } = form;
  return {
    ...(name !== undefined && name !== key.name ? { name } : {}),
    ...(scopes && !same(scopes, key.scopes) ? { scopes } : {}),
    ...(rateLimit !== undefined &&
    (rateLimit?.max !== key.rateLimit?.max || rateLimit?.per !== key.rateLimit?.per)
      ? { rateLimit }
      : {}),
    ...(ipAllowlist && !same(ipAllowlist, key.ipAllowlist) ? { ipAllowlist } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}
