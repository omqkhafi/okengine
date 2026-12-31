/**
 * The signed context over time, on real PostgreSQL (`OKE_TEST_POSTGRES_URL`, an
 * admin login; skipped without one): replay past `maxAge`, a wait for a
 * connection longer than `maxAge`, and the order of a key rotation with
 * `okm migrate apply`.
 *
 * `maxAge` is 2 s here so the waits are short; nothing measures how long a
 * statement takes.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "okmodel/pg/bun";

import { maxAgeOfVerifier, probeSessionContext } from "../drivers/pg-session-probe.ts";
import { OKE_TEST_POSTGRES_URL } from "../tables/test-helpers.ts";
import { isolationSchema } from "./isolation.fixture.ts";
import { contextRefusalOf } from "./outcome-unknown.ts";
import { signedPostgres, type SignedPostgres } from "./signed-db.fixture.ts";

const OLD = "rotation-old-context-key-0123456789abcdefgh";
const NEW = "rotation-new-context-key-0123456789abcdefgh";
const FIXTURE = new URL("./isolation.fixture.ts", import.meta.url).pathname;

const SCHEMA_SOURCE = `import { isolationSchema } from ${JSON.stringify(FIXTURE)};
export const appSchema = isolationSchema(
  [process.env.OKE_CONTEXT_KEY, process.env.OKE_CONTEXT_KEY_PREVIOUS],
  "2s",
).schema;
`;

type Client = {
  connected: Promise<void>;
  close(): Promise<void>;
  with(values: object): Client;
  for(input: { tenantId: string }): Client;
  notes: {
    find(options: object): Promise<{ title: string }[]>;
    insert(row: object): Promise<unknown>;
  };
  tx<R>(fn: (tx: Client) => Promise<R>): Promise<R>;
};

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("maxAge in the verifier's text", () => {
  const check = (comparison: string) =>
    `if pg_catalog.abs(pg_catalog.date_part('epoch', age)) ${comparison} then return null; end if;`;

  test("okmodel 0.12.5", () => {
    expect(maxAgeOfVerifier(check("OPERATOR(pg_catalog.<=) 30000) is not true"))).toBe(30_000);
  });

  test("okmodel 0.12.3, on a database not migrated since", () => {
    expect(maxAgeOfVerifier(check("OPERATOR(pg_catalog.>) 30000"))).toBe(30_000);
  });
});

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)("signed context over time", () => {
  let database: SignedPostgres;
  let appUrl = "";
  const open: Client[] = [];

  /** `okm migrate apply` with these keys in the schema's environment. */
  const apply = (current: string, previous = "") =>
    database.apply({ OKE_CONTEXT_KEY: current, OKE_CONTEXT_KEY_PREVIOUS: previous });

  /** An app instance that signs with `keys[0]`, on a pool of one connection. */
  async function instance(keys: readonly string[]) {
    const { schema, session } = isolationSchema(keys, "2s");
    const client = connect(appUrl, { schema, session, max: 1 } as never) as unknown as Client;
    open.push(client);
    await client.connected;
    const scoped = () => client.with({ principal: "u1", kind: "user" }).for({ tenantId: "a" });
    return { client, scoped, session };
  }

  beforeAll(async () => {
    database = await signedPostgres(OKE_TEST_POSTGRES_URL!, SCHEMA_SOURCE, {
      OKE_CONTEXT_KEY: OLD,
    });
    appUrl = database.urls.app;
  }, 60_000);

  afterAll(async () => {
    for (const client of open) await client.close().catch(() => undefined);
    await database?.drop();
  });

  test("a context taken from one request is refused after maxAge", async () => {
    const { session } = await instance([OLD]);
    const context = (
      session.signer!() as { sign(tenant: object, settings: readonly unknown[]): string }
    ).sign({ value: "a" }, [["kind", "user"]]);
    const replay = async () => {
      const sql = new Bun.SQL(appUrl, { max: 1 });
      try {
        return await sql.begin(async (tx) => {
          await tx.unsafe(`SELECT set_config('okm.ctx', '${context}', true)`);
          return await tx.unsafe(`SELECT "public".okm_ctx_tenant()`);
        });
      } finally {
        await sql.close();
      }
    };
    expect(await failureOf(replay)).toBeUndefined();
    await Bun.sleep(2_500);
    expect(String(await failureOf(replay))).toContain("session context was refused");
  });

  // OKModel signs once the connection is held, so the wait does not count against maxAge.
  test("a wait for a connection longer than maxAge still reads the rows, not none", async () => {
    const { scoped } = await instance([OLD]);
    await scoped().notes.insert({ title: "a-1" });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const holding = new Promise<void>((resolve) => (started = resolve));
    const holder = scoped().tx(async (tx) => {
      await tx.notes.find({ limit: 1 });
      started();
      await held;
    });
    await holding;
    const outcome = Promise.all([
      scoped().notes.find({ limit: 10 }),
      scoped().tx((tx) => tx.notes.find({ limit: 10 })),
    ]);
    await Bun.sleep(2_500);
    release();
    await holder;
    for (const rows of await outcome) expect(rows.map((row) => row.title)).toEqual(["a-1"]);
  });

  test("oke doctor reads the context as the app login: keys closed, maxAge, clock skew (OKM1710)", async () => {
    const facts = await probeSessionContext(appUrl);
    expect(facts).toMatchObject({ keysReachable: false, maxAgeMs: 2000 });
    // The server is this machine: a skew this large would be a broken clock, not a slow run.
    expect(Math.abs(facts!.skewMs)).toBeLessThan(60_000);
    const admin = new Bun.SQL(database.adminUrl, { max: 1 });
    try {
      await admin.unsafe(`GRANT SELECT (kid) ON okm_session_keys TO "${database.names.app}"`);
      expect(await probeSessionContext(appUrl)).toMatchObject({ keysReachable: true });
      await admin.unsafe(`REVOKE SELECT (kid) ON okm_session_keys FROM "${database.names.app}"`);
    } finally {
      await admin.close();
    }
    const { rolesReport } = await import("../cli/doctor-roles.ts");
    const report = await rolesReport({
      env: (name) => (name === "DATABASE_URL" ? appUrl : undefined),
      sessionProbe: async () => ({ keysReachable: true, maxAgeMs: 30_000, skewMs: -12_000 }),
      probe: async () => ({
        name: database.names.app,
        superuser: false,
        bypassRls: false,
        ownsTables: false,
        canCreate: false,
      }),
    });
    const found = report!.findings.filter((finding) => finding.code.startsWith("context_"));
    expect(found.map((finding) => [finding.code, finding.severity])).toEqual([
      ["context_key", "error"],
      ["context_key", "error"],
      ["context_clock", "warn"],
    ]);
  });

  test("rotation: apply with the new and the old key, then sign with the new one, then drop the old", async () => {
    const before = await instance([OLD]);
    const next = await instance([NEW, OLD]);
    const read = (who: { scoped(): Client }) => who.scoped().notes.find({ limit: 1 });

    // The wrong order: an instance that signs with the new key before the database has it.
    expect(contextRefusalOf(await failureOf(() => read(next)))?.reason).toBe("key");

    await apply(NEW, OLD);
    // Old and new instances both work, so a rolling deploy has no gap.
    expect(await failureOf(() => read(before))).toBeUndefined();
    expect(await failureOf(() => read(next))).toBeUndefined();

    await apply(NEW);
    expect(contextRefusalOf(await failureOf(() => read(before)))?.reason).toBe("key");
    expect(await failureOf(() => read(next))).toBeUndefined();
  }, 60_000);
});
