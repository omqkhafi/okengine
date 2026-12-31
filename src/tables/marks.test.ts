/**
 * Field marks on the engine tables: secrets and credentials are `.hidden()`,
 * personal data is `.sensitive()`. The marks are not DDL: the catalog hash of
 * the engine tables stays what it was before them.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { describe as describeSchema } from "okmodel/migrate";

import { describeSchemaFacts } from "../schema-facts/describe.ts";
import {
  okeAuthTables,
  okeConsoleTables,
  okeOauthTables,
  okeTables,
  okeVaultTables,
} from "./index.ts";
import { openOkeTestModel, okeTestSchema } from "./test-helpers.ts";

/** table → field → mark. Anything not listed carries no mark. */
const MARKS: Record<string, Record<string, "hidden" | "sensitive">> = {
  oke_api_keys: { hash: "hidden" },
  oke_identities: { email: "sensitive", name: "sensitive", extraJson: "sensitive" },
  oke_credentials: { passwordHash: "hidden", providerAccountId: "sensitive" },
  oke_vault_secrets: { encryptedValue: "hidden", iv: "hidden", authTag: "hidden" },
  oke_vault_keys: {
    encryptedDek: "hidden",
    dekIv: "hidden",
    dekAuthTag: "hidden",
    dekSalt: "hidden",
  },
  oke_vault_master: { keyHash: "hidden", wrappedMaster: "hidden" },
  oke_vault_status: { rewrapKeyHash: "hidden" },
  oke_operators: { email: "sensitive", name: "sensitive" },
  oke_operator_credentials: { passwordHash: "hidden" },
  oke_operator_sso_links: { subject: "sensitive" },
  oke_refresh_tokens: { hash: "hidden" },
  oke_verifications: {
    identifier: "sensitive",
    value: "hidden",
    sealedOtp: "hidden",
    email: "sensitive",
    phone: "sensitive",
  },
  oke_two_factor: {
    secret: "hidden",
    recoveryHashes: "hidden",
    pendingSecret: "hidden",
    pendingRecoveryHashes: "hidden",
    email: "sensitive",
    pendingEmail: "sensitive",
  },
  oke_passkeys: { publicKey: "hidden", credentialId: "sensitive" },
  oke_operator_refresh_tokens: { hash: "hidden" },
  oke_idempotency: { responseHeaders: "sensitive", responseBody: "sensitive" },
  oke_channel_consent: { subject: "sensitive" },
  oke_channel_bounce: { subject: "sensitive" },
  oke_channel_receipt: { body: "sensitive" },
  oke_oauth_signing_keys: { privateKey: "hidden" },
  oke_oauth_auth_codes: { codeHash: "hidden", codeChallenge: "hidden" },
  oke_oauth_access_tokens: { jkt: "hidden" },
  oke_oauth_refresh_tokens: { jkt: "hidden", hash: "hidden" },
};

const built = () => okeTestSchema({ auth: true, oauth: true, vault: true });

/** `catalogHash` of {@link built}: unchanged by marks; moves with an engine DDL change or a change in what `describe()` records (last: the
 * `okeOauthTables` group). */
const CATALOG_HASH_BEFORE_MARKS =
  "a4a60a9e360b6027a9a17fadf2a90f53e16c5a8112acd66db57187f734c6b98f";

describe("engine table marks", () => {
  test("describe() reports exactly the marks above, and no other column is marked", () => {
    const description = describeSchema(built() as never);
    const seen: Record<string, Record<string, string>> = {};
    for (const [table, facts] of Object.entries(description.boundary)) {
      for (const [field, column] of Object.entries(facts.columns)) {
        const mark =
          column.hidden !== false ? "hidden" : column.sensitive ? "sensitive" : undefined;
        if (mark !== undefined) (seen[table] ??= {})[field] = mark;
      }
    }
    const inSchema = Object.fromEntries(
      Object.entries(MARKS).filter(([table]) => table in description.boundary),
    );
    expect(seen).toEqual(inSchema);
  });

  test("every marked table is an engine table, and the console group is covered", () => {
    const names = new Set<string>(
      [
        ...okeTables,
        ...okeAuthTables,
        ...okeOauthTables,
        ...okeVaultTables,
        ...okeConsoleTables,
      ].map((t) => t.name),
    );
    for (const table of Object.keys(MARKS)) expect(names.has(table)).toBe(true);
  });

  test("the marks do not change the catalog hash", () => {
    // A move here is a DDL change of an engine table (or an OKModel bump): say so in the changelog.
    expect(describeSchema(built() as never).catalogHash).toBe(CATALOG_HASH_BEFORE_MARKS);
  });

  test("the facts carry hidden and sensitive by SQL column name", async () => {
    const facts = await describeSchemaFacts(built());
    const column = (table: string, name: string) =>
      facts.tables.find((t) => t.name === table)?.columns.find((c) => c.name === name);
    expect(column("oke_credentials", "password_hash")).toMatchObject({ hidden: true });
    expect(column("oke_credentials", "provider_account_id")).toMatchObject({ sensitive: true });
    expect(column("oke_identities", "email")).toMatchObject({ sensitive: true });
    expect(column("oke_credentials", "password_hash")?.sensitive).toBeUndefined();
    expect(column("oke_credentials", "user_id")?.hidden).toBeUndefined();
  });
});

describe("engine table marks, on PGlite", () => {
  let harness: Awaited<ReturnType<typeof openOkeTestModel>>;
  beforeAll(async () => {
    harness = await openOkeTestModel({ auth: true, oauth: true, vault: true });
  }, 30_000);
  afterAll(async () => {
    await harness.close();
  });

  test("a hidden column stays off an ordinary read and comes back when named", async () => {
    const credentials = harness.db.unscoped("test").table("oke_credentials");
    await credentials.insert({
      id: "c1",
      userId: "u1",
      provider: "credentials",
      providerAccountId: "a@example.com",
      passwordHash: "hash-1",
      createdAt: 1,
      updatedAt: 1,
    });
    const [plain] = await credentials.find({ where: { id: "c1" }, limit: 1 });
    expect(plain).toBeDefined();
    expect("passwordHash" in (plain as object)).toBe(false);
    const [named] = await credentials.find({
      where: { id: "c1" },
      select: ["id", "passwordHash"],
      limit: 1,
    });
    expect(named).toEqual({ id: "c1", passwordHash: "hash-1" });
  });

  test("a hidden column cannot be filtered on", async () => {
    // `where` is typed away on a hidden column; the runtime refuses it all the same.
    const keys = harness.db.unscoped("test").table("oke_api_keys") as unknown as {
      find(options: object): PromiseLike<unknown>;
    };
    const refused = await Promise.resolve(keys.find({ where: { hash: "abc" }, limit: 1 })).then(
      () => undefined,
      (error: unknown) => error as { code?: string; message: string },
    );
    expect(refused?.code).toBe("OKM1120");
    expect(refused?.message).toContain("hidden");
  });
});
