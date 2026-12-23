/**
 * Tenant RLS on `oke_vault_secrets` — kept off the Store-only `oke()` graph.
 *
 * Same `oke.tenant()` helper as domain tables. Loaded from helper install
 * via a computed require.
 */

/** Same role as `OKE_RLS_ROLE` (`oke_app`) — duplicated so this module stays off `pg-rls`. */
const VAULT_RLS_ROLE = "oke_app";

/** Own tenant's row. */
const OWN_ROW = "tenant_id = oke.tenant()";

/**
 * One policy per command: a tenant reads its own rows and the global ones
 * (`tenant_id IS NULL`), and writes its own rows only. None is `FOR ALL`:
 * one shared `USING` would let every tenant change the global rows.
 */
const VAULT_RLS_POLICIES: ReadonlyArray<readonly [name: string, clause: string]> = [
  ["oke_vault_secrets_select", `FOR SELECT TO public USING (${OWN_ROW} OR tenant_id IS NULL)`],
  ["oke_vault_secrets_insert", `FOR INSERT TO public WITH CHECK (${OWN_ROW})`],
  ["oke_vault_secrets_update", `FOR UPDATE TO public USING (${OWN_ROW}) WITH CHECK (${OWN_ROW})`],
  ["oke_vault_secrets_delete", `FOR DELETE TO public USING (${OWN_ROW})`],
];

/**
 * Built-in Vault ciphertext table. Global rows are readable by every tenant and
 * written by the table owner only; per-tenant rows are isolated. No-op until
 * `oke_vault_secrets` and `oke.tenant()` exist.
 *
 * ENABLE without FORCE: the table owner still sees and writes every row. Any
 * other login, `oke_app` included, is held to the policies.
 *
 * Also drops `oke_vault_secrets_tenant`, the single `FOR ALL` policy of earlier
 * releases, which let a tenant write global rows.
 */
export const OKE_VAULT_SECRETS_TENANT_RLS_SQL = `DO $oke_vault_rls$
BEGIN
  IF to_regclass('public.oke_vault_secrets') IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'oke' AND p.proname = 'tenant' AND p.pronargs = 0
  ) THEN
    RETURN;
  END IF;
  EXECUTE 'ALTER TABLE oke_vault_secrets ENABLE ROW LEVEL SECURITY';
  BEGIN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON oke_vault_secrets TO ${VAULT_RLS_ROLE}';
  EXCEPTION
    WHEN undefined_object THEN NULL;
  END;
  EXECUTE 'DROP POLICY IF EXISTS oke_vault_secrets_tenant ON oke_vault_secrets';
${VAULT_RLS_POLICIES.map(
  ([name, clause]) => `  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'oke_vault_secrets'
      AND policyname = '${name}'
  ) THEN
    EXECUTE $p$
      CREATE POLICY ${name} ON oke_vault_secrets
        AS PERMISSIVE ${clause}
    $p$;
  END IF;`,
).join("\n")}
END
$oke_vault_rls$`;

/**
 * Attach tenant RLS to `oke_vault_secrets` when the table and `oke.tenant()`
 * are both present. Idempotent: run again after either one appears
 * (either boot order).
 *
 * @param exec - Statement runner
 */
export async function ensureVaultSecretsTenantRls(
  exec: (sql: string) => Promise<unknown>,
): Promise<void> {
  await exec(OKE_VAULT_SECRETS_TENANT_RLS_SQL);
}

/** Short name for the Store-only `oke()` helper-install path. */
export { ensureVaultSecretsTenantRls as attach };
