# Changelog

Release history for `okengine`. One section per published tag, in reverse order.
This file is the canonical source: the site's `/changelog` page is derived from
it, so a release is only announced once it is written here.

Upcoming work lives under `## Unreleased`. `bun run bump` promotes that
section into `## v<version> — <YYYY-MM-DD>`. Every bullet belongs to an
`### ✨ Added` / `### 💥 Breaking Changes` / `### ♻️ Changed` / `### 🐛 Fixed`
group (also `### ⚠️ Deprecated` · `### 🔥 Removed` · `### 🔒 Security` when
needed). Large groups add `####` area headings so the list stays scannable.

## Unreleased

### 💥 Breaking Changes

#### App auth

- **Tenants live in the database, and they were only in memory before.** An app with `gate.auth.tenant` and a `store.sql` needs `okeTenantTables` (with `okeAuthTables`) from `okengine/tables` in its schema, or boot stops with `OKE1115`. **Before the new version starts**, run `oke db generate` and `oke migrate`, then insert your tenants and one owner each. Until a tenant's row exists its id is free: the first person to call `createTenant({ id: "acme" })` owns `acme`, and your rows with that tenant id are theirs. Take ids and user ids from your own data:

  ```sql
  insert into oke.oke_tenants (id, name, slug, created_at, created_by)
  values ('acme', 'Acme', 'acme', (extract(epoch from now()) * 1000)::bigint, '<owner user id>');

  insert into oke.oke_tenant_members (id, tenant_id, user_id, role, created_at)
  values (gen_random_uuid()::text, 'acme', '<owner user id>', 'owner', (extract(epoch from now()) * 1000)::bigint);
  ```

  Run the SQL as the migration role, once per tenant. Other members and the tenant's own roles can be added afterwards with `addMember` and `upsertTenantRole`.

- **What a member may do is checked, not only that they are a member.** The creator of a tenant is its `owner`. Adding, changing and removing members needs `tenant:members`, roles need `tenant:roles`, deleting needs `tenant:delete`; `owner` has all three. Nobody gives or takes away scopes they do not hold, the last owner stays, and an unknown role or user is refused. A deleted tenant's id is never reused. `addMember` no longer changes an existing member's role (use `setMemberRole`). `upsertTenantRole` refuses a name declared in code (`owner` and `member` without `gate.auth.tenant.roles`). See [Tenancy](/docs/elements/gate/tenancy).
- **Removing a member ends their API keys for the tenant** (`keepKeys: true` keeps them), with their sessions there, in one transaction.
- **An API key works only in the tenant it was made in.** `fx.auth.createApiKey` inside a tenant now stores it (`key.tenantId`). Before: the key had no tenant and worked in any tenant its maker belonged to, and a key that had a tenant could name another. After: naming another is `Forbidden` (`auth:tenants`, `key_tenant`), and a scope the maker had only from the tenant role lasts while the role gives it. `keepKeys: true` keeps the key as it was at removal. A scope the caller cannot give is `Forbidden` with `exceeds_scopes`, not 500. See [Tenancy](/docs/elements/gate/tenancy#api-keys).
  - **Revoke the keys already made inside a tenant.** They have no tenant stored, so nothing shows which one they came from, and they may carry that tenant's role scopes into another. This is needed by an app with `gate.auth.tenant` whose users create keys with `fx.auth.createApiKey`; their owners make new ones. A key made in the Console before this release has no tenant either: leave those out here, and see **Security · Console** for the ones whose creator is not a user. Run as the migration role:

    ```sql
    select id, name, creator_id, scopes, created_at, last_used_at from oke.oke_api_keys
    where plane = 'user' and tenant_id is null and revoked_at is null
    order by creator_id, created_at;

    update oke.oke_api_keys set revoked_at = (extract(epoch from now()) * 1000)::bigint
    where plane = 'user' and tenant_id is null and revoked_at is null;
    ```
- **Changed exports.** The tenant functions of `okengine/auth` (`createTenant`, `deleteTenant`, `addMember`, `removeMember`, `isMember`, `getMember`, `listMembers`, `listTenantIds`, `listTenantsForUser`, `upsertTenantRole`) return promises. `TenantStore` no longer has `tenants`, `members` or `roles` maps. `tenantScopesForMember` and `tenantRoleForMember` are removed. New: `roles()`, `TeamRoles`, `TENANT_SCOPES`, `OWNER_ROLE`, `setMemberRole`, `removeTenantRole`, `listTenantRoles`, `createSqlTenantStore`. The role store is no longer public: `createRoleStore`, `upsertRole`, `setRoleGrants`, the other role functions, `RoleRow` and `RoleGrantRow` are removed, as are the `gate.auth.roles` model option and `oke_roles` / `oke_role_grants` from `oke schema generate`. A custom `SessionStore` needs `revokeTenant(tenantId, userId, at, within?)`.
- **The MCP OAuth server keeps its grants in the database.** An app that plugs `mcpOauth()` and has a `store.sql` needs `okeOauthTables` (with `okeAuthTables`) from `okengine/tables` in its schema, or boot stops with `OKE1115`. Run `oke db generate` and `oke migrate` before the new version starts. Clients sign in once more: the old grants were in process memory. It also needs `gate.auth.secret` or `OKE_AUTH_SECRET`, which seals the signing key.
- **`mcpOauthConsentFlows(...).view` takes `{ pendingId, userId }`** and refuses another user's request.
- **Client metadata is fetched from public addresses only**, without redirects. A `client_id` on the issuer's own host or a private network is refused; pass `fetchDoc` to allow one.
- **The sign-in plugins keep their data.** `username()`, `otp()`, `passkey()` and `twoFactor()` now read and write the database. `okeAuthTables` gains `oke_two_factor` and `oke_passkeys`: run `oke db generate` and `oke migrate` before the new version starts. Users of two-factor and passkeys enrol again.
- **An account is created or signed in to, never both.** `linkOrProvision` and `LinkOrProvisionOptions` are removed from `okengine/auth`; use `resolveSignIn` (a proven sign-in), `linkAccount` (add a method to the signed-in user) or `provisionUser` (a new account). Signing up a name that exists is refused, and so is linking an account that belongs to another user.
- **Removed exports and options.** `createUsernameStore`, `UsernameStore`, `UsernameRow` and `username({ usernames })`; `createPhoneStore`, `PhoneStore` and `otp({ phones })`; `createPendingTwoFactorStore`, `createStepUpStore`, `PendingTwoFactorStore`, `StepUpStore`, `StepUpGrant` and `twoFactor({ pending, stepUp })`; `issueChallenge`, `getChallenge`, `findActiveForUser`, `hasActiveChallenge`, `consumeChallenge`, `invalidateActiveForUser`, `grantStepUp`, `consumeStepUp`, `hasStepUp` and `IssueChallengeOptions`. `TwoFactorStore` and `PasskeyStore` are now async with new methods (`createTwoFactorStore`, `createPasskeyStore`), and a custom `VerificationStore` needs `renew` and `find`.
- **Two-factor enrolment is confirmed.** `POST /auth/two-factor/enable` no longer turns two-factor on. Send a code from the authenticator to `POST /auth/two-factor/confirm-change`.
- **Changed responses.** `POST /auth/magic-link/verify` and `POST /auth/otp/verify` answer a session or a two-factor challenge (`{ twoFactorRequired, challengeId, method, userId }`), like password sign-in. Every sign-in now gets the scopes `gate.auth.scopes` gives the user; plugin sign-ins got none.
- **Two-factor codes.** The fifth wrong code ends a challenge, for TOTP and recovery codes too, and a TOTP code works once.

- **Sign-ins live in the database.** An app with `gate.auth` and a `store.sql` keeps sessions, refresh tokens and verification codes in `oke_sessions`, `oke_refresh_tokens` and `oke_verifications`, and reads users by key when it needs them. A restart or deploy no longer signs everyone out, and instances on one database share sign-ins. Before the new version starts, run `oke db generate` and `oke migrate`. Users sign in once more after it: the old sessions were in process memory.
  - Before: a sign-in lasted as long as the process. After: a sign-out reaches the same instance on the next request and another instance within 60 s, and a database that cannot be reached answers 503, not 401.
  - `oke_identities` gets a unique email and `oke_credentials` a unique provider id. `oke db generate` asks for the reason (OKM1529). Find rows that would break them first:

    ```sql
    select email, count(*) from oke.oke_identities where email <> '' group by email having count(*) > 1;
    select provider, provider_account_id, count(*) from oke.oke_credentials group by 1, 2 having count(*) > 1;
    ```

- **The Console's session tables are renamed** to `oke_operator_sessions` and `oke_operator_refresh_tokens`, in `oke_console`. **A schema that spreads `okeConsoleTables` takes two migrations.** One migration would move the old tables into `oke` (operator sessions inside the app's tables), or be refused (OKM1530). Operators sign in once more.
  1. Leave the five new tables out, then run `oke db generate drop-console-sessions`. It only drops (and, if you already had `okeAuthTables`, adds the two unique indexes). Give the reason it asks for.

     ```typescript
     const later = [
       "oke_sessions",
       "oke_refresh_tokens",
       "oke_verifications",
       "oke_operator_sessions",
       "oke_operator_refresh_tokens",
     ];
     const tables = [...okeAuthTables, ...okeConsoleTables].filter((t) => !later.includes(t.name));
     ```

     If your schema did not spread `okeAuthTables` before, leave it out of this step.

  2. Restore the full spreads, run `oke db generate sign-ins`, then `oke migrate`.

- **`gate.auth.secondaryStorage` is removed,** with `createAuthSecondaryStorage`, `AuthSecondaryStorageOptions` and `AuthKv`. Nothing read the cache. Delete the option.
- **The auth stores are asynchronous interfaces.** `SessionStore`, `VerificationStore` and `IdentityStore` no longer have public `Map` fields: call their methods (`find`, `issue`, `rotate`, `revokeFamily`, `findUserByEmail`, `take`, `redeem`, …) and `await` them, as well as `revokeFamily`, `revokePrincipalSessions`, `revokeTenantSessions` and `getUserById`. `createSqlSessionStore`, `createSqlVerificationStore` and `createSqlIdentityStore` are the SQL implementations.
  - Removed exports: `putVerification`, `findActiveVerification`, `consumeVerification`, `invalidateVerifications`, `wipeSealedOtp`, `bindSessionScopes`, `bindSessionAudience`, `identitySqlExec`, `bindIdentitySqlPersist`, `bindHostIdentitySql`, `bindHostIdentitySqlFromStore`, `requireIdentityTables`, `hydrateIdentityStore`, `persistIdentityUserRow`, `persistIdentityAccountRow`, and the types `IdentitySqlExec` and `HostIdentitySqlRuntime`.
  - `twoFactorVerifications` on the auth method context is now `verifications`.
- **A renamed auth table or column is refused at boot.** `gate.auth.user` / `account` / `session` / `refreshToken` / `verification` / `apiKeys` with a `modelName` or `fields` other than the default stops an app with a `store.sql`: the engine writes to the default names.

#### Console — Access

- **The Console shows only what the app has.** Before: ten made-up users (`demo@example.com` and others) filled the user pickers, `member`, `staff` and `ops` roles were seeded in memory, and an app named `keel` got that example's scopes, in production too. After: users come from the app's identity store, a page of 25 at a time, found by email, name or id; roles are the ones in `gate.auth.tenant.roles`, read-only, with member counts per tenant. An app with no sign-in has no users; calling through a Gate still works.
- **A user key needs a real, active user.** In an app with tenants it also names a tenant the user is a member of, and holds at most what the user holds there.
- **Removed.** `console.access.setRoleGrants` (`POST` role grants and the role editor), the role and invitation APIs of `okengine/auth` (`createRoleStore`, `upsertRole`, `setRoleGrants` and the rest of the role functions, the invite functions), and operator roles (`createOperatorStore`'s `roles` / `roleStore` options, `assignOperatorRoles`). Every operator holds `console:*`.
- **`oke_operator_roles` is gone** from `okeConsoleTables` (five tables now). Run `oke db generate` and `oke migrate`; acknowledge `OKM1511` when asked: nothing read the table.
- **`revokeApiKey` and `updateApiKey` return promises.** Add `await`.
- **A custom `IdentityStore` needs `listUsers`**, and a custom `TenantStore` needs `list` and `countRoles`.
- **The Console's identity list is now `QUERY /console/flows/identities`** with `search`, `after` and `limit`, and returns `{ signIn, tenancy, users, next }`.

#### Store

- **`store.sql(name, { schema })` takes an OKModel schema and nothing else.** `schema` is required: a missing or other value throws where the store is declared, naming the store. `fx.store(db)` has one return type, the OKModel client.
  ```typescript
  import { store } from "okengine";
  import { schema, t, table } from "okmodel/pg";

  // was: store.sql("app", { schema: { notes: store.schema.table("notes", { id: field.id() }) } })
  const notes = table("notes", { id: t.text().primaryKey(), title: t.text() });
  export const db = store.sql("app", { schema: schema({ tables: [notes] }) });
  ```
- **Removed exports:** `store.schema.*`, `field`, `defineTable`, `schemaTable`, `id`, `now`, `nowIso`, `nowDate`, `isReadOnlyStoreFlow`, `sqlRoleForEffects`, `memorySqlDriver`, and the types `SqlStoreHandle`, `TableHandle`, `ColumnDef`, `SchemaTableDecl`, `SchemaColumnDecl`, `InferSelectRow`, `UpsertResult`, `UpsertStatus` and `SqlRole`. In a Flow use `fx.id()` and `fx.clock.now()`; outside one, `okengine/okid`.
- **The `memory` SQL driver is removed.** `drivers.store.sql` is `postgres` or `pglite`, and a config that names `memory` fails with a message. An app under test with no `store.sql` opens no database: sessions, API keys and durable KV stay in memory. The memory drivers of KV, files and index stay.
- **`drivers.store.sql.replicas` is removed,** and a config that has it fails with a message. An OKModel store always used the primary alone, so the setting did nothing. The replica columns of stored runs stay.
- **The `oke.user()`, `oke.tenant()`, `oke.gate()` and `oke.has_scope()` SQL functions are no longer installed or set.** Policies read the signed context: `okeSession()`, `rlsTenancy` and `access()`.
- **OKE1110 is removed** with the automatic creation of app tables. A database that is behind the schema stops the start with OKM1520.
- **Manifest columns no longer have `unique`, `default`, `enumValues`, `mode`, `fields`, `sqlName`, `description` or `references`,** nor the serial types: only the removed declarations filled them. Foreign keys are now on the table, as `foreignKeys`.
- `revealPii` is gone from `fx` and the app's invoke options. The Console's masking and reveal are unchanged.
- `oke db seed` prints `<category> <label>` and the keys it set. It no longer counts rows as inserted or already there.

#### Audit log

- **`oke test` and Keel now read `OKE_CONTEXT_KEY`.** Keel's schema has an `okeSession()`, so it needs the key (`oke dev` writes one, `oke test` sets a random one for the run).

#### Engine tables live in schema `oke`

- **The engine tables moved from `public` to the PostgreSQL schema `oke`, and the six Console tables to `oke_console`.** `okeTables`, `okeAuthTables`, `okeVaultTables` and `okeConsoleTables` declare the schema themselves, so one `schema()` holds all of them: delete any second `schema()` with `namespace: "oke_console"`. Your own SQL that reads an engine table has to name the schema, because `oke` is not on `search_path`.
  ```sql
  select key, value from oke.oke_kv; -- was: from oke_kv
  ```
- Upgrade an existing database in this order:
  1. Stop every instance of the app. The migration takes `ACCESS EXCLUSIVE` locks, and the old version looks for the tables in `public`.
  2. If a schema named `oke` already exists, give it to the migration role as an admin. `oke dev` does that on its local database, and `oke doctor` reports a schema `oke` that another login owns.
     ```sql
     alter schema oke owner to oke_migrate;
     ```
  3. `okm roles apply --admin-env <NAME> --transfer-schema-ownership`.
  4. Spread `okeConsoleTables` into your schema if you run the Console. If you applied them from a second `schema()` before, take the `oke_console` `create table` statements out of the next migration.
  5. `oke db generate`, review the migration, then `oke migrate`. It moves the tables with `alter table ... set schema`, so the rows stay. On 0.24 cells, run `oke db generate --jsonb-cells` after this `generate`.
  6. Start the new version.
- The Console lists the engine tables apart, under **Engine**, shows each table's schema, and does not edit engine rows or their row-level security. The schema visualizer draws your tables only.

#### Console database logins

- **The Console reads through a new read-only login, and `oke_console` no longer has `BYPASSRLS`.** Add the viewer role to `okmodel.config.ts` and set `VIEWER_DATABASE_URL`; a Postgres app without it does not start the Console (OKE1125). The engine tables grant it, so `oke db generate` fails (OKM1910) without the role.
  ```typescript
  roles: {
    reporting: { name: "oke_viewer", env: "VIEWER_DATABASE_URL" },
    console: {
      name: "oke_console",
      env: "CONSOLE_DATABASE_URL",
      memberOf: [{ role: "app", inherit: false }], // was: bypassRls + memberOf: ["app"]
    },
  }
  ```
- Upgrading an existing database: run `alter role oke_console nobypassrls;` as an admin (`oke dev` does it locally), then `okm roles apply --admin-env <NAME> --transfer-schema-ownership` (the flag makes `oke_migrate` the owner of schema `public`), `oke db generate`, and apply the migration.
- **The operator now sees what the app's row policies allow.** A hand-written policy that checks only the owner hides its rows until it also allows `includes(session.handles.scopes, "console:store.sql:read")`. Browsing and SQL box reads sign `console:store.sql:read`, and writes also `console:store.sql:write`.
- **SQL box reads are read-only.** They return at most 500 rows, `select *` on a table with a hidden column is refused, and a failed statement returns `StoreRefused` with PostgreSQL's message.
- A Console edit or delete that changes no row fails with "no row was changed", and a failed browse shows the error instead of an empty table.
- `oke doctor` reports an error for a console login with `BYPASSRLS` or that inherits `oke_app`, and for a viewer that can write or is a member of another role.

#### Console — one language

- **The Console is English only.** Store, Access and Audit no longer turn Arabic and right-to-left in an Arabic browser, and `?lang=` is gone. Rows that hold right-to-left text still read correctly.

#### Console — Store

- **Personal columns are masked wherever the Console shows rows:** every `.sensitive()` column and every column classified `pii` or `sensitive`, engine emails and names included. Before, only `classify` masked, so a `.sensitive()` email showed under "PII masked". The SQL box follows a column through aliases, expressions, CTEs and subqueries; a text it cannot trace is masked entirely and says so. `SqlRead` results gain `untraced`.
- **The SQL box writes global tables under column and composite tenancy,** through OKModel's `unscoped(reason)`. It refused every write there. A tenant table stays refused, and the refusal names it.
- **The SQL box writes one tenant at a time, with a preview.** One `INSERT`, `UPDATE`, `DELETE` or `MERGE` runs through OKModel's `writeSql()` as the app role, signed for the operator, in the selected tenant, and the audit log names the operator. Run shows how many rows would change; Apply saves it, and in production asks for a typed confirmation and a reason. Before, the text ran on the app login with no signed identity: with `rlsTenancy` an `UPDATE` changed no row and reported success, and with `columnTenancy` it wrote any tenant and the audit log had no operator.
- **The SQL box refuses** DDL, `GRANT`, `CALL`, `EXPLAIN ANALYZE` and every other statement that is not a read or one of those four; a write beside another statement; a write with view as on, with no tenant selected under `rlsTenancy`, to a tenant table under column or composite tenancy, on PGlite or on an engine table; and `RETURNING` in a text that names a table with `.hidden()` columns. Change the database in the schema and a migration.
- **Every Console store write needs `console:store.sql:write`** (or `console:*`): the SQL box, row, key and file edits and deletes, and their previews. Before, a schema without `access()` let an operator with the read scope alone edit and delete.
- **`POST /console/store/sql` no longer takes `allowWrite`.** A write is applied unless the request sends `preview: true`, and its result carries `affected` and `preview`.
- The Create index, New function and New trigger sheets copy their SQL. The Console never logs in as the owner, so they always failed.
- **Policies, row-level security and extensions are view only.** The buttons to create, change, drop, upgrade or switch them are gone, with the flow inputs behind them: PostgreSQL always refused the app login. Declare the change in the OKModel schema and run `okm generate`.
- **The SQL box needs PostgreSQL.** On PGlite it says so.
- **A Manifest with no live app has no SQL rows.** Its SQL store lists the declared tables, and opening one says that no database is connected.

#### OKModel 0.12.5

- **`okmodel` `^0.12.5` is required.** OKModel renamed `adhoc()` to `readSql()` with no alias: rename it in code of your own, and compare a call record's method with `"readSql"`.
- **Upgrade:** an app with `access()` or its own policies runs `oke db generate` and `oke migrate` before the new version starts. The migration can say `-- no steps`; until it is applied the start stops with OKM1825 or OKM1520. The [OKModel v0.12.5 upgrade notes](https://github.com/omqkhafi/okmodel/blob/v0.12.5/changelog.md) list the rest.
- `okm migrate apply` no longer needs `grant create on database` for the migration role: `okm roles apply` creates the engine's schemas. `okm migrate verify` still needs it.
- The `catalogHash` of the engine tables changed, because `describe()` now names each table's schema. No engine DDL changed.

#### OKModel 0.12.4

- **From OKModel 0.12.4.** After upgrading, run `oke db generate` and apply the migration before the new app version starts: it replaces the context functions of a signed session, and with `roles.reporting` a policy without `to` also covers the reporting role. A database kept with `oke db push` needs one push, which rebuilds expression indexes that 0.12.3 built without part of their declaration. The [OKModel v0.12.4 upgrade notes](https://github.com/omqkhafi/okmodel/blob/v0.12.4/changelog.md) list the rest (partitioned tables, `auditDdl()`, `compositeTenancy()`).
- To drop an old signing key, deploy the app without `OKE_CONTEXT_KEY_PREVIOUS` first, then run `oke migrate`. The documented order was the reverse.

#### Console — Store

- A policy's detail view offers it as OKModel code to paste in the schema, and says why when there is none (OKModel writes it, or its text has no exact source).
- Every index, function, trigger, extension and policy says whether the schema declares it or it exists only in the database. On PGlite the lists show what the schema declares.

#### Row access rules

- **A `console:` scope is signed into the database context only for an operator.** A user, service or job principal that held one (through view-as, for example) no longer carries it, so a hand-written policy that read it for them no longer matches.

#### Search

- **The built-in search on table maps is removed; an OKModel store searches with `okengine/search`.** `fx.store(db).search`, `field.searchable()`, `.embed()`, `oke({ store: { search } })`, `oke db search-backfill`, the doctor warning and the Manifest's search fields are gone. Move the table to OKModel and add the column:

  ```typescript
  // The column. Was: title: field.text().searchable({ weight: 2 })
  export const articles = table(
    "articles",
    {
      id: t.text().primaryKey(),
      title: t.text(),
      body: t.text().nullable(),
      search: searchText({ title: "A", body: "B" }),
    },
    { indexes: (c) => [index(c.search).using("gin")] },
  );
  ```

  ```typescript
  // In the Flow. Was: fx.store(db).search(articles, { query })
  const { articles } = fx.store(db);
  const found = await articles.find({ search: searchFor(q), limit: 20 });
  ```

- **The engine tables `oke_search_stats`, `oke_search_df` and `oke_search_planes` are removed** (`okeTables` has 17 tables, not 20). Run `oke db generate`; it asks for the reason of the three drops.
- **The `pgvector` index driver, `ai.embed()` and `fx.search()` are removed.** `store.index` has `meilisearch`, and `memory` for tests. `fx.embed(model, text)` stays: keep vectors in a column of your own table ([search by meaning](https://github.com/omqkhafi/okengine/blob/main/site/content/docs/elements/store/search.mdx)).

#### Signed database context

- **An app with `rlsTenancy` on PostgreSQL must declare `session: okeSession(...)` in its `schema()`**, or it stops at boot (OKE1122). Before, the tenant was a plain setting that any SQL on the `oke_app` login could change. The context is now HMAC-signed by OKModel 0.12.4 and verified in the database, so `SET app.tenant` and `SET app.unscoped` do nothing. Set `OKE_CONTEXT_KEY` (32 bytes or more) and run `oke migrate` before the app signs with it. `columnTenancy` needs no key and has no database boundary.
  ```typescript
  import { okeSession } from "okengine/session-context";

  export const session = okeSession({
    keys: [process.env.OKE_CONTEXT_KEY, process.env.OKE_CONTEXT_KEY_PREVIOUS],
  });
  export const appSchema = schema({
    tables,
    tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
    session,
  });
  ```
- On a signed schema, `system` and `operator` callers may call `unscoped()` and `trusted()`.
- Policies read the caller: `principal`, `kind`, `scopes`, `surface`, `actor`, `request`. A refused context (stale, or an unknown key) is `503` with the reason only in the log (OKE1123).
- `oke dev` writes `OKE_CONTEXT_KEY` to `.env.local`; `oke doctor` reports a missing or short key, a key table the app login can reach, and clock skew.

### ✨ Added

#### Production

- **`OKE_ALLOWED_HOSTS` and `OKE_HOSTNAME` for `oke start`.** The public host names the app answers to, and the listen address (`0.0.0.0` by default).
- **A [Production](/docs/reference/production) page.** From a starter to a running server: the five roles, the migration, the variables, `oke start` and the image.

#### A new app

- **A refused send says why.** `fx.send` answers `{ ok: false, error }`, and `oke dev` prints the reason with the address masked.
- **`t.api` is typed from the app's routes.** `t.api.users.create` needs no `!`, and `data` has the route's output type.
- **`check:starters` runs what a new user runs**: both packages packed, each starter made from the tarballs, `oke db push`, and `bun run dev` with a table added while it runs. It runs on a release, and on a pull request that changes `packages/create-oke`, `src/cli`, `src/tables` or `package.json`.

#### App auth

- **Roles of a tenant in code.** `roles()` from `okengine/auth`, passed as `gate.auth.tenant.roles`; plain data, checked at boot, never copied to the database. `fx.auth.setMemberRole`, `removeTenantRole` and `listTenantRoles`. `okeTenantTables` in `okengine/tables`.

#### Audit log

- **`audit()` from `okengine/audit` records who changed which row, and when.** `audit(session, tables, { keep, reveal })` returns plain OKModel objects for `schema()`: the table `oke.oke_audit`, three statement triggers per table with transition tables, one `security definer` function, and `oke.oke_audit_prune()`. `.hidden()` and `.sensitive()` values are stored as `[redacted]`. The app prunes rows older than `keep` (default 13 months) at boot and hourly. See [Audit log](site/content/docs/elements/store/audit.mdx).
- **The Console has an Audit page and a History tab on a data browser row.**
- **`oke.oke_audit` is a new optional engine table,** and `OKE1126` is the error for a bad `audit()` call.

#### Row access rules

- **`access()` in `okengine/access`** writes a table's row policies from the scopes the app already uses: `"any"`, `"own"` or `"open"` per command, a command left out is denied to all but an operator, and `console:store.sql:read` / `:write` open reads and writes to operators. It returns plain OKModel policies (`access_read`, `access_create`, `access_update`, `access_delete`), `restrictive` on a tenant table and `permissive` with `shared: true`.
  ```typescript
  policies: access(session, "invoices", { owner: "ownerId", read: "own", create: "own", update: "own", delete: "any" }),
  ```
- Boot fails on an `access()` resource the app does not have (OKE1401), and a table name with capitals is the scope resource in `snake_case` (`orderItems` is `order_items`). Invalid rules or an unsigned session are OKE1124.
- `oke check` reports `access-no-tenant`: an `access()` table with no tenant policy and no `shared: true`, which shows no rows.

#### Search

- **`okengine/search`:** `searchText()`, `searchFor()`, `arabicEnglish` and `fuse()`. One full-text index reads Arabic and English: nDCG@10 0.826 on the 60-query test set (the removed search scored 0.300). A `.hidden()` source column is refused at boot (OKE1127).

#### Rate limits and KV without Redis

- **`drivers.store.kv: "postgres"`** keeps every `store.kv` namespace and every rate limit counter in `oke_kv`, the engine table your migrations already make. Several servers share one limit without Redis. `OKE_KV_DRIVER=postgres` selects it too. A take is one atomic statement, and a denial reads the row once for `retryAfterMs`. Without the engine tables boot stops with OKE1115. The defaults are unchanged. `oke dev` starts no Redis container for KV when it is `postgres` and signals are not on `redis`.
  ```typescript
  import { defineConfig } from "okengine/config";

  export default defineConfig({
    drivers: {
      store: {
        kv: { prod: "postgres" },
      },
    },
  });
  ```
- `takeRate` also accepts a `RateLimiter` (`{ take(options) }`) in place of a kv with `eval`.

#### Signals

- `emit(signal, payload, { idempotencyKey })`: calling `emit` again with the same key after an unknown outcome queues the message once. The id is derived from the tenant, principal, signal and key; a second emit is skipped for as long as the first message is stored. (`redis` support, and its window, is in the Signals entry under Breaking Changes.) The unknown-outcome error of an emit now says whether it is safe to call again.

#### App auth

- `mcpOauthConsentFlows` gains `list({ userId })` and `revoke({ userId, clientId })`. Revoking ends the client's tokens.
- `okeOauthTables` in `okengine/tables`, and a [docs page for `mcpOauth()`](/docs/plugins/mcp-oauth).
- `mcpOauth({ userFromRequest })` names the signed-in user at `/oauth/authorize`. The plugin had no way to do so, so it never parked a consent.

#### Database roles

- Three database roles, one per kind of work, declared in `okmodel.config.ts` (`roles`) and created by `okm roles apply`: `oke_migrate` (owns the schema, runs DDL; `MIGRATE_DATABASE_URL`), `oke_app` (the runtime, DML only, always under RLS; `DATABASE_URL`), and `oke_console` (`bypassRls: "Console data admin"`, `memberOf: ["oke_app"]`, no DDL; `CONSOLE_DATABASE_URL`). `oke_console` is the developer team's data tool, not an end-user role. Migrations and `oke migrate` use the migrate URL, the runtime the app URL, the Console the console URL.
- OKE1114 `STORE_ROLE_REFUSED`: at start, in `dev` and `prod`, the runtime refuses a postgres `DATABASE_URL` that logs in as a superuser, a role with `BYPASSRLS`, or the owner of the tables. The message names the URL to set. Tests and PGlite are not checked.
- `oke dev` creates the three roles on its local database through the app's own `okm roles apply` (fixed dev passwords, safe to run again), writes the three URLs to `.env.local`, and keeps the admin login in `OKE_STORE_SQL_URL`. A project with no `okmodel.config.ts` keeps its admin `DATABASE_URL` and says so.
- `oke doctor` prints `DATABASE_URL`, `MIGRATE_DATABASE_URL`, and `CONSOLE_DATABASE_URL` with the login each connects as (`databaseRoles` in `--json`), as the new finding `db_role`: an error for a superuser, `BYPASSRLS`, or owner `DATABASE_URL`; a warning for a missing migrate URL; and, without `CONSOLE_DATABASE_URL`, the note that cross-tenant editing in the Console is off and how to turn it on.
- No runtime DDL. Every engine table is in `okeTables`, `okeAuthTables`, `okeVaultTables`, or `okeConsoleTables`, each with the grant `oke_app` really needs (see below), and the migration role makes them. The postgres journal, signal, clock, instance, and channel-ledger drivers, durable KV, the CDC outbox, the vault, API keys, identity, agent runs, decision labels, the runs driver, and the Console operator store only check that their tables exist, and never run `CREATE`, `ALTER`, or `DROP`. The runtime works as `oke_app`, which has no right to.
- OKE1115 `STORE_ENGINE_TABLES_MISSING`: a store that needs an engine table the database does not have stops with this code. It names the store and the tables and says to run the migrations (`oke migrate`, as the migration role). Before, the driver's own error (`relation "…" does not exist`) came out, or the table was created when the login could. The CDC outbox is the exception: without its table, nothing is appended to it.
- Two processes can no longer race to create a table at boot, which was the cause of the `journal-boot` flake: the migration creates the tables once, and the processes only read the catalog.
- Engine table grants are declared on purpose. Each of the 31 engine tables lists the privileges `oke_app` uses at runtime, read off the code that touches it, instead of `"write"` everywhere: append-only tables (`oke_signal_writes`, `oke_decision_labels`) get select and insert, tables that are never deleted from drop `DELETE`, and the vault audit chain and agent events drop `UPDATE`. `oke_console` is a member of `oke_app`, so it takes those rights and no table grants it more. A table of your own that the runtime never touches takes `grants: { app: [] }`. The full table is in [Engine tables](/docs/reference/engine-tables#grants).
- OKE1116 `STORE_FORBIDDEN`: OKModel's `forbidden` error (SQLSTATE 42501: a grant the login does not hold, or a row-level-security refusal; also an escape hatch the session refuses) is answered `403 Forbidden` with `data.oke` 1116 and no SQL detail, at one place (`requestFailureOf`). Before, it was a 500. `flow.retry` no longer runs it again, and a request under an `Idempotency-Key` releases its claim instead of caching the refusal.
- The Console operator store runs as `oke_console` (`CONSOLE_DATABASE_URL`), not as the app login. The six `okeConsoleTables` declare `grants: { app: [], console: [...] }`: `oke_app` gets nothing on them, and `oke_console` gets what the Console does to each. Name `oke_console` for the schema too (`grants: { console: "read" }` in the `okm` config) so the app login cannot name a Console table at all. A schema that spreads `okeConsoleTables` needs the `console` role in `okmodel.config.ts` (every starter has it).
- OKE1117 `STORE_CONSOLE_URL_MISSING`: with a Postgres `DATABASE_URL` and no `CONSOLE_DATABASE_URL` the Console stops at start and says how to set it (`oke dev` writes it; `oke doctor` warns and says so). A project with no Postgres URL keeps the local PGlite operator store.
- The Console's data connection (`src/console/server/console-db.ts`): `openConsoleData(CONSOLE_DATABASE_URL)` gives the `oke_console` connection and `asApp(fn)`, one transaction after `SET LOCAL ROLE oke_app`. The role is back after `COMMIT` and after an error. OKModel's refusal of its client on a `BYPASSRLS` login (OKM1707) is unchanged.

#### Scopes

- One scope grammar, in `okengine/auth` (`parseScope`, `tryParseScope`, `formatScope`, `scopePlane`, `covers`, `canGrant`, `checkScopes`, `scopeCatalogOf`): `res:act`, `res:act:own`, `res.field:act`, named actions (`invoices:publish`), and operator scopes (`console:sql`, `console:view-as`, `console:view-as:write`, `console:vault`, `console:team`, and `console:*`). Plain functions and types, no registry. The docs page is Gate · Scopes.
- Boot checks the scopes an app declares: `gate.scope`, Signal and Clock `grants`, and CDC `changed({ grants })`. OKE1400 `SCOPE_INVALID` (not in the grammar), OKE1401 `SCOPE_UNKNOWN` (an unknown resource, field, action, condition, or operator scope), OKE1402 `SCOPE_PLANE` (an operator scope on the user plane, a user scope or role on the operator plane). Each names where the scope was declared. The catalog of what exists comes from the Manifest (tables and columns, flow `unit.name`, the engine's own) or from the new `scopes` boot option; with neither, boot checks grammar and plane only.
- `canGrant(holder, wanted)` is the delegation rule: nobody grants a scope they do not hold. `res:act` covers `res:act:own` and `res.field:act`, and `console:*` covers every operator scope. API keys, `invoke-as`, and the Console's grantable list use the same rule.

#### App auth

- Scopes are read where they live, on every request, not frozen at sign-in. New `gate.auth.scopes` (`({ userId, tenantId }) => scopes`) says what a user holds now: roles, grants, memberships, whatever the app keeps. A session keeps the scopes it was minted with, minus any the source no longer gives the user, from the next request. Sign-in mints from it (it minted `[]` before), and a refresh narrows to it, so a refresh never brings back a scope the user lost. Without `gate.auth.scopes` a session keeps what it was minted with, as before. Migration: none.
- The scope cache lives at most 60 s per session (OAuth token) and is dropped by one signal. `emitAuthChange({ kind })` and `onAuthChange(fn)` from `okengine/auth`; role, grant, API key, and tenant-membership changes (`upsertRole`, `setRoleGrants`, `revokeApiKey`, `updateApiKey`, `addMember`, `removeMember`, `upsertTenantRole`, `deleteTenant`) call it. The signal is in-process: another instance sees a change when its entry expires, so 60 s is the longest a downgrade can last there. A key store with `reload` (a durable table another process writes) is also re-read once a minute, so a key revoked elsewhere stops within 60 s.
- Removing a member from a tenant (`removeMember`), or deleting the tenant, ends that user's sessions in that tenant (`revokeTenantSessions`) from the next request. Sessions in other tenants are untouched.
- OAuth access tokens from the Authorization Server (`mcpOauth`) are accepted by the app. New `gate.auth.oauthResource: { stores, resource }`; `Authorization: DPoP <token>` is read next to `Bearer`. A token is verified (signature, expiry, `aud` equal to the resource, the `oke_oauth_access_tokens` row not revoked, the DPoP proof for its key, whose URL is the origin of `resource` plus the request path) and becomes the user it was issued for, with the token's granted scopes narrowed to what the user holds now. Tenant-role scopes are added only inside the token's grant. Without `gate.auth.scopes` the user's current scopes are unknown and the token holds none (fail closed).

#### Schema facts

- **The Manifest and the schema facts file list each table's foreign keys** in an optional `foreignKeys`: columns, target table and columns, the target's schema when it is not `public`, and `onDelete` when set. `oke diff` reports a changed key as `no-impact`. An app without foreign keys gets the same Manifest as before.

#### CI

- The docs site shows the newest release instead of `main`. The `Deploy site` workflow moves the branch `release` to the tag's commit after a release succeeds, or by hand to any release tag, and Vercel builds only that branch. Pull requests no longer get a preview.
- `bun run ci:quick`: lint, format, dependency check, typecheck, and the unit tests next to what you changed, in minutes. Run it before opening a pull request. The full suite, the Postgres jobs, the gate, and the site build stay in CI (`bun run ci` runs them locally).
- `bun run deps:check` (`scripts/check-deps.ts`) fails when code imports a package `package.json` does not declare, when shipped code relies on a devDependency, or when an OKModel adapter (`okmodel/pg/*`, `okmodel/migrate`) needs an optional peer driver that nothing declares. It runs in the `lint · fmt` job.
- `.bun-version` pins Bun (1.5.0). CI reads it, `ci:quick` refuses another version, and the cloud-session hook `.claude/hooks/session-start.sh` installs it and the workspace, so a session no longer starts on an older Bun. A test keeps `.bun-version`, `packageManager`, and `engines.bun` equal.
- A `perf-report` job runs on every pull request and writes to the job summary only. It is `continue-on-error`, is not a required check, and never blocks a merge. Level 1: gzip bytes and build-graph module count per export, runtime dependencies, package shape, and moves against `budgets.json`, with the job's own wall time printed. Level 2: when a pull request touches a hot path listed in the new `PERF.md`, the bench for that row runs on the base and the pull request in the same job, in interleaved paired rounds, with the median and the spread; the step says so when it skips. Level 3 is the manual `perf-profile` workflow (CPU profile of one bench, or the noise of the okid suite). `bun run perf:l1` and `bun run perf:l2` run the first two locally.
- Moves against a stored baseline no longer fail. `bun run budgets` fails on an absolute cap only (kernel edge, client, Console, cold start, routing p99); a growth past max +256 B or +2% on an export, plugin, or driver row, and the 2× ceiling on an absolute row under its cap, print as `[flag]` and set `flagged` in the snapshot. On `main` this printed 32 `FAIL` rows against the 0.24.1 `budgets.json` while every cap was green.
- Export rows in `budgets.json` carry a `modules` count (the build-graph module count of the bundled export, not what loads at runtime), recorded at the next `bun run budgets`.
- The `bench (non-gating)` job is gone. It ran the three `budget.test.ts` files a second time next to the test shards and `bun run budgets`, so cold start and routing p99 were measured twice. `bun run bench` now runs only the benches nothing else covers, by hand.
- The id benchmark is `src/kernel/ids.bench.ts`, written on mitata: absolute ns per call and a 100-id batch (the representative workload), each next to the `crypto.randomUUID()` baseline. It no longer runs inside a test shard.
- `PERF.md` lists okengine's hot paths (only the id mint today, backed by #123), the candidates that are not approved yet, the flag thresholds, and what blocks and what reports. Two skills in `.claude/skills/`, `perf-review` (findings tagged Recommended, Investigate, or Avoid, one rule per file) and `perf-bench` (mitata, platform baseline plus an absolute workload, paired interleaved runs, never a timing in a test), read it first.
- Contributors: `main` is the only long-lived branch and pull requests now target `main` (squash merge), not `dev`. Dependabot, `ci:quick`'s base-branch diff, the labels workflow, and the `main` ruleset follow; releases are tagged from `main`. The "pull requests into main must come from dev" check and the Merged board status are gone.
- Wall-clock assertions no longer gate a merge. `src/compiler/aot.test.ts` asserted AoT ≥ 1.5× dynamic and failed at 1.46× on a busy runner; it now asserts that AoT reads fewer request parts than the dynamic path, and the ratio is in `src/compiler/aot.bench.ts`. The `schemaToTsString` cache test counts `toJSONSchema` calls instead of timing them. The routing p99 (`routing-budget.bench.ts`) and the 1M-row query (`runs/query.bench.ts`) moved to `bun run bench`.
- Checkout and `bun install` retry in CI, because runners have failed to reach github.com or the registry before the first test ran. Test, lint, and typecheck steps never retry.
- `okmodel lifecycle — postgres > stop during a slow start leaves no open connection` waited for the connection count to equal the count taken before the test, which never held when an earlier test's connections closed in between. It now waits for the count to reach or fall below it.
- `pg`, `@neondatabase/serverless`, and `postgres` are declared as optional peer dependencies. `db.driver: "pg" | "neon" | "postgresjs"` loads them through OKModel, and nothing named them.

#### Runtime

- `fx.identity` is the `Principal` every piece of work runs as: `id`, `kind` (`user` · `service` · `system` · `operator`), `tenant`, `scopes`, `surface` (`http` · `console` · `worker` · `clock` · `mcp`), `actor`, and `request`. Gate builds it for HTTP, the Console builds an operator, and workers and Clock jobs build `system:<handler>`. Identity, authorization, and context (today the database stamp) are separate modules that read in one direction. `fx.store(db)` takes its identity from the Principal. Database stamping is unchanged.
- `signal.once` / `broadcast` / `live` and `clock()` take `grants: string[]`. A worker or Clock job holds exactly those scopes as `system:<handler>`. The Manifest lists them on the Signal, the Clock, and the flow that handles it (`manifest.v1.schema.json` gains an optional `grants`).
- A background job keeps its origin. `fx.emit` stores the emitter's Principal id, tenant, and request id with the message, and every retry runs with the same three values. Scopes are not stored; each attempt reads the current `grants`. `oke_signal_messages` gains a nullable `origin` column: the postgres driver adds it in place, and `okeTables` and the Keel migration `0002_signal-origin` carry it. Rows from 0.24.1 have no origin and still run.
- OKE1840 `TENANT_JOB_REQUIRED`: with `gate.auth.tenant` on, a Signal worker or Clock job with no tenant is refused when it touches a tenant table, per table (see Changed). Before, such a job ran with no tenant stamp.
- `store.sql` takes an OKModel schema. The runtime opens one OKModel client for that store at start and closes it at stop, using the adapter named by the new `db.driver` in `oke.config.ts` (`bun` by default; `bun` · `postgresjs` · `pg` · `pglite` · `neon`). A database that is behind the app stops the start with OKM1520 naming the migration. `okmodel` is a required dependency of `okengine` (see below).
- `okengine/tables` declares the engine's own tables as OKModel tables: `okeTables` (22), `okeAuthTables` (3), `okeVaultTables` (5), and `okeConsoleTables` (6, in the `oke_console` schema). Each is `global("engine state")` with text tenant ids. Two details of a 0.24.1 database cannot be written in OKModel: the `oke_vault_status` check name and the `oke_cdc_outbox.seq` identity.
- Engine state runs on your OKModel store. When one `store.sql` carries the engine tables (`okeTables` from `okengine/tables`), these six stores read and write through its typed client and run no DDL: the fleet census (`oke_instances`), durable KV (`oke_kv`, with its expiry purge), the channel consent, bounce, and receipt ledger, decision labels, candidates, and drift, agent runs and events, and `oke_runs`. Results, error classes, expiry, and claim semantics are unchanged. A duplicate `(run_id, seq)` still raises `AgentEventDuplicateSeqError`. Database errors map through `OkmError` (`kind`, `sqlstate`), not message text. Rows written by 0.24.1 are read and written as they are; no data migration.
- With no such store, every engine store keeps its 0.24 implementation, now with no run-time DDL (see OKE1115). Two or more OKModel stores that carry the engine tables stop the start with `EngineStateSelectionError`, naming them. A store carries them when its schema declares every table of `okeTables` (all 22).
- The engine modules load only after a client is selected, so `okmodel` stays off the startup graph.
- Journal, idempotency, clock, and signals run on your OKModel store too. With the engine tables in one `store.sql`, the durable-run journal (`oke_journal_runs`, `oke_journal_entries`) and its idempotency records (`oke_idempotency`), the clock's schedules and leader lease (`oke_crons`), and the signal queue (`oke_signal_messages`, `oke_signal_writes`) read and write through its typed client and run no DDL. The `postgres` journal, clock, and signal drivers need no `DATABASE_URL` then. Leases, fencing (`OKE1074`), idempotency claims, once-delivery, retries, dead letters, and error classes are unchanged, and 0.24.1 rows and 0.24.1 instances work alongside.
- Instances sharing one database stay single on the OKModel path. A run lease, a cron lease, and a `once` signal claim use a row lock that other workers skip, an idempotency key has one winner through its primary key, and a signal emitted on one instance wakes the others through `NOTIFY` (`listen` from `okmodel/pg/listen`) with the one-second poll kept as the fallback.
- Journal entries, idempotency records, and signal rows can join a caller's OKModel transaction: the journal's `put`, `appendEntry`, and `updateEntry`, the idempotency claim, completion, and removal, and the signal emit take an optional `tx`, so they commit or roll back with the application's own writes.
- An OKModel `store.sql` fills the Manifest. `Store.tables` keeps its shape (column `type`, `nullable`, `primaryKey`), and two optional fields are new: `okmodel` (`catalogHash`, `minPostgres`, `extensions`) and `engineTables`, the tables of `okengine/tables` the schema carries, kept apart from yours. The facts come from OKModel's public `describe()`, never from `schema.model`, and the catalog itself is not embedded. `manifest.v1.schema.json` gains the two properties as optional; an app without an OKModel store gets the Manifest it had, byte for byte.
- `oke build` and `oke dev` run your schema module in a child process and write `.oke/schema-facts.json` (generated, not committed), versioned (`version: 2`) and open to new keys. The module is found through `okmodel.config.ts`, and the first export that has `tables` and `catalog` is used. `oke dev` runs the step when a schema file changes, before the Manifest is extracted. A schema that throws mid-edit keeps the last good facts and the Manifest, and reports the error with the file name; a slow run that ends after a newer edit never overwrites newer facts.
- `createTestApp` and boot read the facts straight from the loaded schema: memoized per process, no child process, no file. Many test apps over one schema describe it once.
- Boot warns, and does not stop, when the Manifest records another catalog hash than the loaded schema has, when the built-in vault is on and no OKModel store declares `okeVaultTables`, and when no store, or more than one, declares all 22 tables of `okeTables`. The code loads only for a boot that has an OKModel store.
- `oke check` is a new offline command. It checks the catalog hash against the Manifest file, the table lists an enabled element needs, and the one engine-state store, and prints the PostgreSQL floor and extensions. `--json` prints one object (`ok`, `findings[]` with `code`, `message`, `file`, `minPostgres`, `extensions`). Exit `0` is clean, `1` findings, `2` could not run (no `okmodel.config.ts`, the schema module throws, a facts file of another version).
- `oke diff` classes: a changed `catalogHash` is `no-impact`; a raised `minPostgres`, an added extension, or a removed engine table is `contract-breaking`; a lowered floor or a removed extension is `no-impact`.
- `fx.store(db)` on a `store.sql` with an OKModel schema returns the OKModel client, typed from the schema: `const { tasks, projects } = fx.store(db)`, then `tasks.find()`, `insert`, `page`, `aggregate`, `tx`. okengine enters the caller's tenant before it hands the client over, so the Flow has no `.for()`; the client has no `for`, `unscoped` or `with` to leave the scope, and destructured tables stay scoped and guarded. The engine's `okeTables` are not in the type. The client is derived once per Flow run (the same one for every `fx.store(db)` call, a `tx` callback included) and again only after `fx.auth.switchTenant`.
- The client runs under a call guard (`db.use(guarded(fn))` from `okmodel/calls`). Each call is checked against the Flow's capability token: a read needs `read` on `sql:<table>` (or `sql:<store>`), a write needs `write`, `batch`, `notify`, `advisoryLock` and `procedure` need the store-level ref, and an engine table is refused even when declared. A refusal is the usual OKE1001 / OKE1002 naming the Flow and the table, or the new OKE1111 for what no declaration can lift (an engine table, a client taken before `switchTenant`, a call outside `fx.step` in a durable Flow). Allowed calls are ledgered. `raw(...)` needs `sql:<store>:raw` in `effects.writes`. `tx` keeps today's behaviour: `fx.emit` in the callback stages on the signal outbox and publishes after the SQL commit.
- Effect inference follows the OKModel client by value: `fx.store(db).tasks.find()`, `const s = fx.store(db)`, `const { tasks } = …`, `tx` callbacks and nested `tx`, `table("name")`, and local helpers that take the client, a table or `fx`. A method OKModel lists as a read is a read of `sql:<table>`, `find({ lock })` and every other method a write, `raw` an effect on `sql:<store>:raw`. A call it cannot place on a table (a computed key, a client passed to a callee it cannot resolve, a destructured `tx`, a returned client) is a read and write of `sql:<store>` and an OKE1902 warning from `oke check` and `oke build` naming the call site, never `{}`. Before, 15 of 18 OKModel-shaped call patterns inferred `{}`, which became a deny-all token and turned idempotency off. Old-form stores keep the chain walk.
- `db.prepared` (`"named"` · `"unnamed"`) in `oke.config.ts` sets prepared statements on every OKModel store. Unset keeps today's choice: named on the engine store with `db.driver: "bun"`, unnamed elsewhere. `"named"` is refused at config load on any adapter but `bun`. `oke doctor` warns (`db_pooler`) when the database URL points at a transaction-mode pooler (Supavisor, Neon, RDS Proxy, PgBouncer) and the adapter is not `bun`.
- Secrets on engine tables are `hidden()` and personal columns `sensitive()`: API key and credential hashes, the vault's encrypted values, keys and wrapped masters, operator password hashes and refresh-token hashes are left out of an ordinary `find` and refuse `where`; emails, names and subjects are redacted in logs and errors. The catalog hash does not change. Schema facts carry `hidden` and `sensitive` per column, the Manifest tags `sensitive` columns `sensitive`, and the Console's table browse drops hidden columns of an OKModel store.
- A flow's `in` and `out` can be OKModel's `validators(app)` directly: `http.post({ in: shapes.tasks.insert.pick("title", "dueAt"), out: shapes.tasks.row, errors })`, with no wrapper. The body is checked before `do`, `do` gets OKModel's value with its transforms applied, and a failed check is OKE's `ValidationError` (422) with OKModel's issue keys (`unknown_key`, `guarded`, `tenant_key`, `not_writable`, your own rule keys) as `message`.
- The Manifest, and the types `oke client add` writes, show the real JSON Schema of those contracts, not `"…"`. The schema facts carry each table's `insert`, `update` and `row` schema from OKModel's own `jsonSchema()` (`draft-2020-12`), and the extractor reads `shapes.<table>.insert | update | row`, with `.pick(…)`, `.omit(…)` and `.strip()` on literal arguments, through consts, renamed imports and re-exports. The compiler still runs no application code. `filters(spec)`, a computed `pick`, an unknown field or a `validators` that is not OKModel's stay `"…"`, and `oke build` warns once for each.
- A route that carries a key in its path takes OKModel's route shapes as its `in`: `http.get("/tasks/:id", { in: shapes.tasks.key() })`, `http.patch("/tasks/:id", { in: shapes.tasks.updateBy() })`, `http.post("/projects/:projectId/tasks", { in: shapes.tasks.insertIn({ projectId: "project_id" }) })` and `shapes.tasks.scope({ projectId: "project_id" })` for the list. okengine still merges the path params into the input; the shape reads them by param name, coerces them from text (`"123"` to `123` for a number id) and hands the handler column names. `updateBy({ taskId: "id" })` and `key({ orgId: "org_id", slug: "slug" })` map a param to a column. There is no new `params` slot.
- `oke build` and boot check that a route and its shape agree about the path (`OKE1903`): every `:param` of the path is read by the shape, every path field of the shape has a `:param`, and an OKModel body shape (`insert`, `update`, `filters`) is not used on a route that has a `:param`. The message names the route and the fix, for example `use shapes.tasks.updateBy({ taskId: "id" })`. Before, `http.patch("/tasks/:id", { in: shapes.tasks.update })` built and then answered `unknown_key` on every request.
- The Manifest `in` of a route shape is the JSON Schema OKModel writes for that call, with each path field marked `x-okmodel: { in: "path" }`. The schema facts carry OKModel's schema for each column read from a path (`pathFields`, an optional key of each table's `validators`; the file stays `version: 2`). The Console lists those fields as path parameters, not body fields, and the Call API puts them in the path.
- A durable worker, Clock, or CDC run resumed after a crash is the same job. `oke_journal_runs` gains a nullable `origin` column (JSON): the surface, the Signal, Clock, or table it ran for, and the origin (Principal id, tenant, request id) in the shape `oke_signal_messages.origin` stores, written once when the run starts. The run's tenant is stored too. A resume rebuilds `system:<handler>` from them and reads the registration's `grants` again, so narrowed grants apply to the run in flight. The postgres driver adds the column in place, and `okeTables` and the Keel migration `0003_journal-origin` carry it. Runs from 0.24.1 have no origin and resume as before.
- A CDC flow runs as `system:<flow>` with the grants of its registration: `db.table(t).changed({ grants: ["…"] })` or `changed("col", { grants })`, the options bag Signal and Clock take. Before, it ran as an anonymous principal. The Manifest lists the grants on the CDC trigger and on the flow (`manifest.v1.schema.json` gains an optional `grants` on `CdcTrigger`). On a tenant table the job runs inside the changed row's tenant (below).

#### Dev, Keel & create-oke

- `src/bench/` takes the 0.24 baseline before the SQL path is removed, on one PostgreSQL 16 server: engine state and signals on the 0.24 path against OKModel (`g18-engine-state-pair`, `g18-signal-pair`; same tables, arms alternated, median of 10 runs), store CRUD on a bare OKModel client (`g19-okmodel-store-crud`) beside the 0.24 store bench (`g08-store-sql` now times selects too), cold start and memory of an app with an OKModel store of 33 tables (`g20-cold-start-store`), and package weight packed as the release packs it (`g21-package-weight`). `src/bench/BASELINE-0.25.md` records the machine, method, numbers, and which of them are indicative. Benches only; no engine code changed. `src/bench/ADDENDUM-0.25.md` audits the statements each call sends, gives the raw `Bun.SQL` floor (`g18-kv-floor`), and compares the groups before and after the engine-state performance work.
- `g18-kv-floor` splits the KV cost over six arms (raw `Bun.SQL`, the same SQL as OKModel sends, that with `prepare: false`, the bare OKModel client, the 0.24 path, okengine's adapter), `g18-engine-state-pair` times `journal.cas` and `journal.put-entries`, `g19` times one- and two-statement transactions, and `g20` times the first write on the engine client. `ADDENDUM-0.25.md` section 6 reports them on okmodel 0.11.2 and replaces the "OKModel client fixed cost" attribution: okengine's KV adapter adds nothing over the bare client, and most of the gap to a raw pool is the Bun adapter's `prepare: false`.
- Bench artifacts stamp the machine they ran on (CPU, cores, memory, OS, Bun) instead of a fixed "Apple M4", and the groups share one PostgreSQL URL with the test suites (`OKE_TEST_POSTGRES_URL`) and one timed-phase helper.
- `oke db` runs on OKModel for an app with an `okmodel.config.ts` and an OKModel schema: `push`, `generate`, `migrate`, and two new subcommands, `status` (pending migrations, PostgreSQL floor, extensions) and `check` (`okm check`: lint the schema, compare it with the database). `generate`, `push`, and `check` run the `okm` CLI as a child (`--json`); `migrate` and `status` call `okmodel/migrate` in process. New flags: `--target|-t` (with several targets, `--env dev` uses the one named `dev`; `test` and `prod` never guess), `--json|-j`, `--allow-protected`, `--allow-pooler`, `--allow-blocking`, `--allow-data-loss` (`push`), `generate [name]`, and arguments after `--` for `okm`. One `--json` document for every subcommand (`ok`, `command`, `engine`, `exit`, `okmExit`, `target`, `data`, `errors`, `warnings`). Exit `0` done, `1` usage (or `check` findings), `2` failed or could not run; an `okm` exit of `3` or `4` is `2`. `.env.local` supplies `DATABASE_URL` for `--env dev`, and no output carries a database URL. A legacy app keeps drizzle-kit and refuses the OKModel-only flags and subcommands in its old words; `seed` and `studio` are unchanged.
- `oke dev` pushes an OKModel app with `okm push --json` on boot and when a schema file changes (same runner and debounce). A failing push is one status line naming the file; the session, the database, and the last good state stay, and the next save pushes again. No `drizzle.config.ts` is written for an OKModel app.
- An `okm` child that outlives its time limit is killed (`SIGTERM`, then `SIGKILL` after a short grace) instead of left running. The report says the run was stopped and to check the database with `oke db status`, and `--json` carries `data.timedOut` (`stopped`, or `running` if it would not die). `okm` runs one at a time, a stopped one included, so an `oke dev` push never starts beside the one before it. The dev push line says "the database and the last good state are unchanged" only when `okm` finished and its document lists nothing applied; for a stop, a crash, or a partly applied run it says what happened and names `oke db status`.
- `oke doctor` checks an OKModel app's database for one target (`--target`): reachable, server version against the schema's `minPostgres`, required extensions, drift by OKModel's own comparison (`okm check`, `db_drift` with `OKM1520`), the engine-state selection of `oke check`, and the other `okm check` findings. New finding codes: `okmodel_schema`, `okmodel_target`, `okmodel_check`, `engine_state`, `db_unreachable`, `pg_version`, `pg_extension`. `--json` adds an `okmodel` key.
- `oke check --database` also runs `okm check` against one database target (`--target`): its errors are findings, its warnings are listed under `warnings`, and a database that cannot be reached is exit `2`. Without `--database`, `oke check` stays offline.
- The TUI Database panel shows OKModel state for an OKModel app (target, pending migrations, drift, `minPostgres`, extensions) with Push, Generate, Migrate, Status, Check, and Seed; the legacy panel is unchanged.
- The test harness, `okengine/test` and the Console load without Drizzle installed. `scripts/check-pack.ts` has no known peer exceptions left, and create-oke's staged `okengine` no longer folds the `drizzle-orm` / `drizzle-kit` peers.
- `bun run check:starters` scaffolds each starter into a temp directory, installs it, and runs its own `tsc --noEmit` and `bun run test`; `bun run gate` runs it.

#### Testing

- `createTestApp` runs an app whose `store.sql` is an OKModel schema on a PGlite that the harness starts once per test process: the store, the engine state (journal, signals, durable KV, runs) and `fx.store(db)`. When the schema carries `okeTables`, the durable journal, the signal queue, and `oke_runs` use that database; without them the engine state stays in memory as before. Each `createTestApp` gets the schema applied and empty: tables are truncated and identity counters restart, or, for a schema with views, functions, policies, or extensions, dropped and applied again. The first start takes about 1.7 s and each later app about 20 ms, against about 2.3 s for every app on a private PGlite. `t.close()` and `app.stop()` give the database back, not the instance; the instance closes at process exit.
- Only one OKModel test app holds the shared database at a time. A second `createTestApp` waits for the first to close and fails after 4 s with a message that names the cause.
- An explicit `boot.config.drivers.store.sql` still wins and boots as named, and an app with no `store.sql` opens no database. `db.driver` is `pglite` in the harness. The new Testing reference page (`/docs/reference/testing`) covers the harness.
- Tenant isolation is proven on a database that enforces it: `src/kernel/isolation.test.ts` runs the same checks on PGlite and, with `OKE_TEST_POSTGRES_URL`, on real PostgreSQL (the `postgres · <major>` CI job picks it up on its own). It covers `for()` without `with()`, cross-tenant reads and writes, owner and scope policies, settings that end with the transaction and after an error, `oke_app` unable to bypass row-level security, `oke_console` seeing every tenant and running no DDL, and, through `fx` and an HTTP flow, tenant A unable to touch tenant B, a tenant-less worker refused (OKE1840), and `unscoped()` / `trusted()` refused under a user (OKE1850, OKE1852). The raw `SET` of a session setting to spoof a tenant is `test.todo` until the signed context (6g, OKModel 0.12.3).

### 💥 Breaking Changes

#### Vault

- The built-in vault has its own database login, `oke_vault`, in `VAULT_DATABASE_URL`. A Postgres app on `drivers.vault: "vault"` without it does not boot (OKE1121); there is no fallback to `DATABASE_URL`. Declare `vault: { name: "oke_vault", env: "VAULT_DATABASE_URL" }` in `okmodel.config.ts` `roles`, run `oke db generate` and `oke migrate`, then `okm roles apply`. PGlite is unchanged.
- `oke_app` and `oke_console` hold nothing on the five vault tables; before, any SQL on the app login could rewrite wrapped keys, the master record, or the audit chain. A schema that spreads `okeVaultTables` now needs the `vault` role (OKM1910).
- The `oke.*` helper install no longer adds row-level security to `oke_vault_secrets`. A database it ran on keeps a policy that hides tenant rows from `oke_vault`. Remove it, as the migration role:

  ```sql
  DROP POLICY IF EXISTS oke_vault_secrets_tenant ON oke_vault_secrets;
  ALTER TABLE oke_vault_secrets DISABLE ROW LEVEL SECURITY;
  ```

- `VaultRuntime.put()` / `delete()`, `VaultBag.set` / `delete`, `SubjectKeyVault.put` / `delete`, `RunsRuntime.erase()`, `privacyErase()` and `runPrivacyErase()` return promises. A write the backend refuses rejects, and the value in memory does not change. Managed providers report it at the call, no longer at `close()`.
- Opening the built-in vault falls back to the other layers only when it is not initialized or sealed. A refused login, a missing grant, an unreachable database, or a wrong `OKE_VAULT_MASTER_KEY` now stops the boot.

#### OKModel 0.12.3

- **Changes from OKModel 0.12.3.** Bun 1.5.0 is its floor too (`okmodel/pg/bun` refuses an older Bun, OKM1947). Upgrade: run `oke db generate`, apply it with `oke db migrate` before the new version starts, and run `oke db migrate` once even when nothing is pending, so `okm_meta` records the schema's tenancy (it then holds 2 rows: a query of your own that assumes one needs `where id = 'head'`). The catalog hash of a schema with `watch.feed` changes. `close()` now ends what is still open after 5 s: a read rejects with OKM1805 and a sent write with OKM1402 (outcome unknown), so a statement that used to finish during shutdown can be cut. See OKModel's changelog for the rest of its breaking changes.
- **`memberOf` names a role key.** In `okmodel.config.ts`, write `memberOf: ["app"]`, not the SQL name (`["oke_app"]`); the SQL name is now OKM1910. Change it in an app made from an earlier starter.
- **`okengine/okid` is `okmodel/ids`.** It exports `okid`, `uuidv7`, `uuidv4`, and `OkidOptions`, and OKE's own copy is deleted. `okid()` now returns a generator, not a string: `.default(okid({ prefix: "usr_" }))` on a column, or `const newKey = okid(); newKey()`. `okid(16)` is OKM1120 (pass `okid({ length: 16 })`), and `OKID_ALPHABET` and the other constants are no longer exported.

  ```ts
  // before
  const id = okid({ prefix: "usr_" });
  // after
  const userId = okid({ prefix: "usr_" });
  const id = userId();
  ```

- **`trusted()` is checked on class `raw()` too.** OKModel now hands the reason to the call guard on every raw form, so a class `raw()` through a `trusted()` client under a user or service Principal is OKE1852 at run time, as the compiler already refused it.
- **An RLS refusal reads "The operation is forbidden".** The error is OKModel's `forbidden` (403) with `fieldReason`; match on `kind` and `fieldReason`, not on PostgreSQL's "row-level security" text.
- **`changed()` on a tenant table runs in the row's tenant.** It was a boot error. The flow runs with `fx.tenant.id` set to the changed row's tenant and `fx.store(db)` scoped to it (`db.for(change.tenant)`), also when `gate.auth.tenant` is off. A truncate carries no tenant. A composite-tenancy table is still a boot error, and `fx.store(db)` on a composite-tenancy schema is now refused with OKE's own message.
- **`changed()` runs on PGlite and behind transaction poolers.** Both were boot errors.
- **Cache wake.** While a table's `watch()` is pushing, its 30 s floor run no longer drops cached reads; a notification or a reconnect does. A watch that is polling still drops on the floor.

#### Signals

- The old SQL `postgres` signal driver is deleted (`openPostgresSignal`, `postgresSignalDriver`, `createPostgresSignalFake`, `PostgresSignalSql`, `clients.signalSql`, `SignalOpenOptions.sql` / `outboxSql`). `drivers.signal: "postgres"` runs only on an OKModel `store.sql` that carries `okeTables`, and stops with OKE1115 otherwise. No data migration: the tables are the same.

#### App auth

- `mcpOauthConsentFlows` takes the `mcpOauth` plugin instead of a facade you build yourself, so the flows read the plugin's own pending consents.

#### Drizzle schema shapes removed from the Manifest

- The compiler no longer reads `createSelectSchema`, `createInsertSchema`, `createUpdateSchema` (`drizzle-orm/zod`) or `tableZod(table).select|insert|update` as a flow's `in` / `out`. Such a flow now has no schema in the Manifest, so clients, MCP tools and the Console see it as untyped. Migration: declare `in` / `out` with OKModel's `validators(app)` or `app.input`, or write the `z.object({…})`.
- `emitPgPolicySource` and the Console's `pgPolicy(…)` copy are gone.
- CI fails on a new Drizzle reference in `src`, `packages`, `examples`, `site`, `README.md` or a `package.json` (`bun run drizzle:check`). There is no exception.

#### Drizzle CLI and schema emit removed

- `oke db studio` and the `--config` flag of `oke db` are gone. There is no replacement; point any PostgreSQL client at the `oke_console` URL.
- `oke db push | generate | migrate` run on OKModel only. An app with no `okmodel.config.ts` and OKModel schema is told so and exits `1`, and `oke dev` pushes nothing for it.
- The schema emitter is gone: nothing writes `db/drizzle/schema.ts` or `drizzle.config.ts`, and `oke build` emits no Drizzle schema. Delete both files.
- `db.config`, `db.declare`, and `db.generated` are removed from `oke.config.ts`. `OKE_DB_AUTO_PUSH` is no longer read.
- `drizzle-kit` and `drizzle-orm` are no longer optional peer dependencies of `okengine`. An app that imports them declares them itself.
- `store.schema.relations`, `schemaRelations`, `isSchemaRelationsDecl`, and the `SchemaRelation*` types are gone: only the emitter read them.

#### Console and configSource on OKModel

- `configSource({ db: { store } })` needs an OKModel store whose schema declares the config table (`global("…")` under tenancy), and throws when built otherwise.
- The Console SQL console refuses "view as" on a store without `rlsTenancy`. Browse the table instead: the client scopes it to that principal's tenant.
- Under "view as", a table of an OKModel store runs as that principal's tenant through `oke_app`.

#### Old SQL path leftovers

- Removed the plugin builder's `.table()` and `PluginRegistry.tableContributions()`, the exported types `TableContribution`, `PluginTableMeta` and `PluginTableOptions`, and `plugins.*.tables` in the Manifest and `manifest.v1.schema.json`. `oke db push` and `oke db generate` no longer emit plugin tables.
- A plugin's `configSource` table is no longer contributed for you. Declare `<plugin>_config` in your store schema with a text primary key `key` and a text column `value`.
- `auth()` no longer declares `.needs("store.sql")`, and a plugin's own `.table()` no longer satisfies that need: the app has to declare a `store.sql`.
- The compiler no longer expands `bindCrud` or `bindNamedTableCrud` calls into Flows. Write the routes with `on(http.*, flow(...))`.
- Durable `store.kv` needs `okeTables` on an OKModel `store.sql`; the old `oke_kv` driver over `DATABASE_URL` is gone, and boot stops with OKE1115. In a test app with no `store.sql` it is a process-local map.
- `drivers.runs: "postgres"` needs `okeTables` on an OKModel `store.sql` and always uses it; an injected `client` or table `name` is ignored. Removed exports: `postgresRunsDriver` (`okengine/runs`, `okengine/full`) and `createRunsPostgresFake` (`okengine/runs`).

#### Runs retention

- `runs.keep` now applies to `drivers.runs: "postgres"`. `oke_runs` kept every event forever; with the default window (`7d` in `dev`, `30d` in `prod`), `runs.query`, `runs.all`, and the Console now see only events inside it, and the scheduler deletes older rows, 5,000 per statement, one statement per tick. To keep everything, set `runs: { keep: "forever" }`.
- `oke_runs` has a new column `at timestamptz not null default now()`, an index `oke_runs_at (at, id)`, and `oke_app` gets `DELETE` on it. Run `oke db generate` and `oke migrate`. Rows already there take the migration's time as `at`.
- The `runs.query` session drops events that leave the window in place instead of reloading every event.

#### Engine state

- On an OKModel store, `oke_kv.value` and `oke_runs.payload` hold the value as JSONB, not a JSONB string of JSON text, so SQL can look inside and a read parses once. A 0.24.1 instance can no longer share these two tables. Migration: stop the old instances, then `oke db generate --jsonb-cells` and `oke db migrate`. Object key order is no longer kept, and a KV `set` of text with U+0000 or a lone surrogate fails with SQLSTATE `22P05` (a run event stores U+FFFD instead). See [JSONB cells](/docs/reference/engine-tables#jsonb-cells).

#### Signals

- One process runs `once` jobs in parallel: up to 4 by default, each on a different ordering key, across all `once` signals (`postgres`, `redis`, `memory`, `nats`; `changed()` flows are `once` jobs, so they run this way too). Per-key order and the one-in-flight-per-key rule are unchanged. Jobs with no key, and jobs of different signals, can now overlap inside one process. Migration: give jobs that must not overlap the same `key`, or set `oke({ signal: { concurrency: 1 } })` for one at a time.
- A running job renews its visibility lease, so a handler longer than 30 s is no longer claimed again while its process is alive.
- `app.stop()` and the `SIGTERM` handler stop claiming, wait for the running jobs, and only then release leases. `SignalBus` has a new optional `quiesce()` that does this.

- The `redis` driver follows the same contract (#160). Its stream entry now carries the ordering key, and different keys run side by side up to `concurrency`. A failed job is retried at once, in its own place, and leases are renewed as on `postgres`. Removed: `SIGNAL_REDIS_MIN_IDLE_MS`, `parseXreadgroupReply`, `SignalRedisClientLike.xreadgroup`, and the `now` option and `flushIdle` of `createSignalRedisFake`. Entries written before the upgrade have no key and run unordered. Migration: stop the old instances before starting the new ones.
- Shutdown no longer waits for a handler without limit. After `oke({ signal: { shutdownTimeoutMs } })` (default 25 s) the bus stops waiting, aborts the handler's `fx.signal`, and logs the cut jobs; each runs again when its lease lapses.

#### Client

- `useLiveQuery` takes live-read frames. It reads a route that returns `fx.live(table, { query })`, and each frame replaces the rows: `useLiveQuery({ api, path: "/tasks/live", query })`. `listFlow`, `listPath`, `live`, `idOf`, `versionOf`, `pkOf` and `pkFromResult` are gone, and no list request is made. An optimistic patch is a pure function over the rows, shown until the first frame that arrives after the mutation's response, and removed when the mutation fails. Migration: serve the list as a live read, pass its path, and drop the PK and version options.
- Removed: `subscribeLiveResource` and `client-react/live-resource.ts`; the per-row event reducer and its helpers (`reduceLiveQueryRows`, `applyOptimisticPatch`, `clearOptimisticPatch`, `isStaleUpsert`, `LiveQueryEvent`) from `okengine/client`, which now exports `createLiveQuery`; and the `X-Oke-Mutation-Id` request header, which the server no longer reads.
- A 401 or 403 ends a live subscription (`api.live`, `useLive`, `useLiveQuery`), also with `autoResubscribe: true`.

#### Live reads

- The old live query path is removed: `live-query-runtime.ts`, `live-query-server.ts`, and the live half of `kernel/realtime-bind.ts` (`openLiveStream`, `subscribeLive`, `liveSignalName`, `realtimeBridgeRuntime`). It never saw a write made through the OKModel client. `oke doctor` drops `live_subscriber_pressure` and `live_fanout_queue_saturated`.
- Live reads are snapshots: `fx.live(fx.store(db).tasks, { query: { where, orderBy, limit } })` streams the whole result `{ rows }` over SSE at start and on each change, not per-row `upsert` / `delete` / `revoked` events. OKModel watches every table the statement reads, in the caller's tenant, so any writer wakes it. The table declares `watch: watch()` and the query has a `limit` (**OKE1118**). The `id:` is a SHA-256 of the frame, and a matching `Last-Event-ID` skips the first frame. `live: { maxPerPrincipal, max }` in `oke.config.ts` limits open reads (**OKE1119**, HTTP 429). The compiler records a `read` on the table. Migration: declare `watch: watch()`, run `oke migrate`, return `fx.live(table, { query })` from a GET route, and replace the client's list with each frame.

#### CDC

- `changed()` flows run from the OKModel change feed, for every write: a Flow, a plain OKModel client, raw SQL, the Console, another service, a migration. Before, only a write through `fx.store` ran them. The table must declare `watch: watch({ feed: { keep: "7d" } })` (`okmodel/pg/watch`), then `oke migrate`. Each change is one `signal.once` job per flow, ordered by `table:key`: one key runs in order, other keys do not wait on it, and a failing flow retries and then dead-letters (`_oke_cdc.<flow>`).
- The CDC payload is `{ table, op, key }` (`op` is `insert` · `update` · `delete` · `truncate`). `before`, `after`, `action`, and `id` are gone; the Flow reads the row itself. `CdcAction` and `CdcPayloadInput` are removed from the exports (`CdcOp` is new).
- `changed("column")` is removed: `changed()` takes only `{ grants }`. `trigger.cdc.column` is gone from the Manifest and its schema.
- A `changed()` flow that cannot run stops the boot, naming the table and the fix: a table with no `watch({ feed })`, a table that is not in an OKModel `store.sql`, a composite-tenancy table (a flow runs in one tenant id), or a feed that cannot start. PGlite and transaction poolers run it.
- The CDC outbox and the SQL CDC sink are removed: the engine table `oke_cdc_outbox` (20 tables in `okeTables` now, so the catalog hash of the engine tables changes), `okengine/drivers/cdc-outbox`, `kernel/realtime-bind.ts`, `setSqlCdcSink`, `withCdcMutationId`, `isCdcCandidateSql`, and the `oke doctor` findings `cdc_outbox_backlog` and `cdc_outbox_retention`. Migration: run `okm generate` and acknowledge the drop (`--ack OKM1511="CDC outbox removed"`), then `oke migrate`. Drop the import of any removed symbol; `changed()` flows and live reads replace it.

#### Store cache

- Cross-instance cache invalidation follows OKModel `watch()`. A cached table must declare `watch: watch()` (`okmodel/pg/watch`) on its OKModel table: on boot the store subscribes to the table's change wake and drops the store's cached reads on each wake, after a reconnect of the listen connection, and at least every `maxLag` (30s). A write from raw SQL, the Console, another service, or a migration now invalidates other instances too. A table without `watch()` is TTL-only across instances, and `oke doctor` warns with the new finding `cache_ttl_only`, naming the table. Migration: add `watch: watch()` to each application table and run `oke migrate`.
- The Redis cache bus is removed: `oke:cache:invalidate` is no longer published or read, and a Redis `store.kv` no longer carries cache invalidation. Also removed: `cache-bus.ts` (`openCacheInvalidation`, `bunRedisCacheClient`, `CACHE_INVALIDATE_CHANNEL`), the `cacheBus` option of `createStoreRuntime`, `StoreRuntime.pollCacheInvalidations` and `cacheInvalidation`, the `fanout` option of `createStoreCache`, and the scheduler's one-second cache poll.
- The engine table `oke_cache_invalidations` is gone from `okeTables` (21 tables now), so the catalog hash of the engine tables changes. Run `okm generate` to drop it from your migrations. The Manifest `Table` gains `watch: true` for a table that declares `watch()`.

#### Runtime

- Removed runtime DDL, and the exports behind it: `ensureVaultTables` and `VAULT_DDL_STATEMENTS` (now `requireVaultTables`, `VAULT_TABLES`), `ensureApiKeyTable` and `ensureIdentityTables` (now `requireApiKeyTable`, `requireIdentityTables`), `ensureOkeKvSchema`, `OKE_CDC_OUTBOX_DDL`, `migrateOperatorSchema`, `grantOperatorSchema`, and the decision-drift table migration. The Console operator tables are no longer created from `MIGRATE_DATABASE_URL` at start: push `okeConsoleTables` with `namespace: "oke_console"` and `grants: { app: "read" }` in a second `okm` config, then start. A database made by 0.24.1 already has them.
- `DATABASE_URL` is the `oke_app` login in `dev` and `prod`: a superuser or table-owner URL stops the start with OKE1114. Migrations connect with `MIGRATE_DATABASE_URL` (the create-oke starters' `okmodel.config.ts` reads it first, then `DATABASE_URL`, and no longer `OKE_STORE_SQL_URL`). The Console creates its `oke_console` operator tables with `MIGRATE_DATABASE_URL` when it is set, and grants the app login row access only; with one URL it keeps creating them on that connection.
- In a durable Flow, a call on the OKModel client (`fx.store(db)`) outside `fx.step` is refused per call, not per run. Before, a run-wide counter let a bare call pass whenever any step was running, so under `fx.all` a bare call next to a step went through. Now it is refused with OKE1111, reads included. Calls inside a step, through helpers and nested steps, behave as before. Migration: wrap each client call of a durable Flow in `fx.step`.
- An unknown write outcome (OKModel `outcome_unknown`: OKM1401, OKM1402, OKM1403) is no longer retried by `flow.retry`, `fx.retry`, or any resume, and no longer answers `500`. An HTTP request answers `503` `OutcomeUnknown` (OKE1112, with an `Idempotency-Key`) or `OutcomeUnknownUnkeyed` (OKE1113). An `unavailable` database error answers `503 ServiceUnavailable`. Before, both were `500 InternalError`. Migration: handle `503` where you handled this `500`.
- Bun `>=1.5.0` is required (`engines.bun`, `packageManager`, CI, and the create-oke starters, which now declare `engines.bun` too). Migration: run `bun upgrade`, then `bun --version`; in CI set `bun-version: "1.5.0"` or newer. Bun 1.5 also changes defaults your app may meet: `Bun.serve()` and `bun build` run in production mode unless asked (`NODE_ENV=development` no longer switches them), `development: false` no longer turns on `reusePort`, `--env` inlines `.env.production`, and `bun test` hoists `vi.mock` / `jest.mock` and returns a promise from async `resolves` / `rejects`, so `await` every `expect(...).resolves` / `.rejects` in your own tests.
- Keel (`examples/keel`) runs on OKModel, with hand-written units. Its 23 tables are one OKModel schema (`src/db/schema.ts`, one file per table in `src/db/tables/`, migration `0001_init.sql` from `okm generate`); `drizzle-orm`, `drizzle-kit`, `src/db/zod.ts`, and the `bindCrud` / `store.resource` / `http.resource` helper (`src/lib/resource.ts`) are gone. Every table route is written out, one file per area, on `validators(app)` (`shapes.tasks.key()`, `.updateBy()`, `.insertIn({ projectId: "projectId" })`, `.filters(spec)`) and `const { tasks } = fx.store(db)`. Field keys are camelCase (`spaceId`, `dueDate`) over snake_case columns (`casing: "snake"`), so bodies and responses are camelCase. A list takes the filters of its `filters(spec)` and pages by `after` with `meta.mode: "cursor"`, not the PostgREST `q` grammar and offset paging; nested lists (`/projects/:projectId/updates`, `/sections`) are unpaged. Comments are `/tasks/:taskId/comments`. Timestamps are `timestamptz`; the seed's date-only values are ISO instants. A single-row get or update answers with the table's `row` shape, which leaves the personal columns (`.sensitive()`) out; lists return whole rows until PR 6.
- Keel's resource-synthesised live routes are removed: `GET /tasks/live` and `GET /inbox/live`. The inbox list is `GET /inbox`. The `tasks.onStatus` change-data-capture flow is removed too; `tasks.update` and `tasks.complete` write the `status` activity row inline. `signal.live(...)` signals are unchanged.
- `store.resource`, `http.resource`, the resource list grammar (`list-query`, PostgREST `q` and operator keys), `liveQuery`, `http.get(path).live(table)`, `store.schema.live` and the `store.live` default (with `oke({ store: { live } })`), `fx.json.withQuery` and the `listPage` / page-meta types are removed, with the resource live routes (`GET <path>/live`) and `Table.live` / `Store.live` in the Manifest. Write the routes out on `validators(app)` (`key()`, `updateBy()`, `insertIn()`, `filters(spec)`), read with `const { tasks } = fx.store(db)`, page with `tasks.page({ where, orderBy, limit, after })` and answer `fx.json.with({ data, meta })`. Live reads of a table are `fx.live(table, { query })` (see Live reads below); `signal.live` and `http.live(signal)` are unchanged. `fx.store(db).search` takes `{ query, fuse?, rerank?, limit? }` only; the filter clause was list grammar.
- The create-oke starters (`blank`, `shorter`) run on OKModel, like Keel: `okmodel.config.ts`, `src/db/schema.ts` (`schema({ casing: "snake", … })`), one table file per table, `shapes = validators(appSchema)`. `drizzle.config.ts`, `src/db/drizzle/`, `.oke/schema/oke.ts` and the post-install `oke schema generate` are gone, and so are `drizzle-orm` and `drizzle-kit` in the starters' `package.json`. Shorter's `GET /links` pages by `after` (`meta.mode: "cursor"`) with `filters(spec)`; creating a link with a bad `url` or `code` answers `ValidationError`, not `InvalidUrl`.

#### Scopes

- A declared scope must be in the scope grammar, and, with a Manifest, name something the app has. A bare word (`gate.scope("admin")`) or a misspelt resource stops the boot with OKE1400 or OKE1401. `setRoleGrants` refuses a scope of the other plane (OKE1402). Migration: write `resource:action` (`users:admin`). See Gate · Scopes.

#### Tenancy

- `unscoped(reason)` on the flow client is the one way across tenants, and it is refused where a user could reach it. `fx.store(db).unscoped("rebuild search index")` reads every tenant. A Signal worker, a Clock job, a CDC flow, and a `plane: "operator"` flow may call it. An HTTP route, an MCP tool, and a call-only flow may not: `oke build` stops with **OKE1850**, naming the flow and the call site, and a call that gets past the compiler (dynamic code) throws the same code under a `user` or `service` Principal. A missing, empty, or non-literal reason is **OKE1851**. Before this the flow client had no `unscoped()` at all, so a worker that needed cross-tenant data had no supported way to ask. The reason goes on the run record (`effects[].unscoped`) and the Manifest lists each use as `flows.<name>.unscoped: [{ reason, source }]`. Migration: none for apps that never called it; move any cross-tenant read into a worker, a Clock job, or an operator flow and give it a reason.

- `trusted(client, reason)` from `okmodel/pg`, which lifts OKModel's tenant check on typed `raw()`, follows the rule of `unscoped()`. An HTTP route, an MCP tool, and a call-only flow that calls it stop `oke build` with **OKE1852**; a Signal worker, a Clock job, a CDC flow, and a `plane: "operator"` flow may, with a string-literal reason (**OKE1853** otherwise). The run-time guard is the second line: a typed `raw()` through a trusted client under a `user` or `service` Principal throws OKE1852 whatever path the client took. The reason goes on the raw effect (`effects[].trusted`) and the Manifest lists each use as `flows.<name>.trusted: [{ reason, source }]`. New codes, not 1850/1851, because the message names the function the author wrote. Before, any flow could import `trusted()` and the only gate was the declared `raw` effect. Migration: move raw SQL that needs `trusted()` into a worker, a Clock job, or an operator flow and give it a reason; raw SQL with no `trusted()` is refused by OKModel on a tenancy schema (OKM1702).

#### Scopes

- Every place that grants scopes checks `canGrant` and refuses with one typed error, **OKE1403** (`AttenuationError` is now an `OkeError` with that code, and its message is the registry text): API keys (create and update), `invokeAs()`, and the Console's key creation, operator-key edit, and role editor. The Console role editor and key creation used to throw an untyped `AccessGrantError` for a scope the actor lacked; the plane is now checked first and is OKE1402. The role editor checks only the scopes a save adds. Migration: match on `code === 1403` or `AttenuationError`, not on the old message text (`cannot exceed creator scopes; missing: …`).
- The plane rule is checked when roles are assigned, not only when they are used. `createOperator` takes `roleStore` and refuses a user-plane role with OKE1402 before it writes anything; passing `roles` without `roleStore` throws, because the plane cannot be checked. New `assignOperatorRoles(operators, roles, operatorId, roleIds)` does the same for later changes and refuses an unknown role. Migration: pass `roleStore` wherever `roles` is passed to `createOperator`.

#### App auth

- An API key is its own Principal: `service:<key id>`, with the key's own scopes, in the key's tenant. Before, `identityOf` gave it kind `service` but the creator's id, and the request added the creator's tenant-role scopes to it. The creator is `actor` on the Principal and stays `fx.auth.userId` (so ownership and audit read the same); it lends nothing. Visible as `fx.identity.id` and as `principal` in the signed database context, so a row policy on the creator's id does not match a key's calls. Migration: write row policies and ownership checks for `service:<key id>` (or check `fx.identity.actor`) where a key should reach rows a user owns, and give the key the scopes it needs; it no longer inherits the creator's tenant role.

### ♻️ Changed

#### A new app

- **The starters ask production only for what production reads.** `APP_VAULT` no longer lists `OKE_STORE_SQL_URL`, `MAILPIT_UI_URL`, `MAINTENANCE_MODE`, `OKE_STORE_FILES_URL`, `OKE_STORE_KV_URL`, `OKE_CHANNEL_EMAIL_URL` or `OKE_APP_URL`; `blank` lists `OKE_CONSOLE_SECRET` and `DATABASE_URL` alone.

#### CI

- A pull request runs only the checks its change needs. `scripts/ci/plan.ts` picks the test files, the jobs and the PostgreSQL major (18) from the changed files, and the `changes` job summary says what runs, what is skipped and why. The full run, every job on PostgreSQL 15 to 19, runs on a `v*` tag and by hand (Actions → CI → Run workflow, with a required reason).
- `ci` is the one required check of `ci.yml`, with `pr-meta`. The `gate` job is split: the text scans run in the lint job, and the pack, publish dry-run and starters run in `pack` when their inputs change. `bun run gate:scan` and `bun run gate:pack` run each half.
- `bun run ci:quick` uses the same planner as CI, and lists the Postgres and Redis suites it skips when no server URL is set.

- Internal: the seven largest source files (`console/server/flows.ts`, `compiler/extract.ts`, `runtime/json-code-block.ts`, `kernel/app.ts`, `kernel/fx.ts`, `elements/ai/runtime.ts`, `cli/dev.ts`) are split into modules by responsibility. Public exports and behaviour are unchanged.

#### Console — Store

- The Console reads and edits SQL rows only through the OKModel client. The catalogs and statistics are fixed queries on the app login in a read-only transaction.
- Statistics never run `CREATE EXTENSION`. When `pg_stat_statements` is missing, Performance shows the statement for a database administrator to run, and it lists only the statements of the store's own database.
- The seeded Console runs on an in-process PGlite with an OKModel schema, so browsing, editing and invoking use the paths of a real app. It starts in about 2.7 s, from 0.3 s.

#### Console data browser

- The Console reads, edits, and deletes rows of an OKModel store through the OKModel client on the `oke_console` login, with column facts computed once per schema. `.hidden()` columns are never read and `pii` columns stay masked. With `rlsTenancy`, where OKModel refuses a `BYPASSRLS` login (OKM1707), the operator view runs SQL over the same visible columns. "View as" reads on `oke_app` through the principal's tenant client.

#### Ids

#### Bun 1.5

- A Postgres statement stops when its request does. `Bun.SQL` 1.5 can cancel a running query (`query.cancel()`), and the `postgres` driver now does when the ambient `fx.signal` aborts: the client disconnected, an `fx.race` branch lost, or an `fx.all` sibling failed. The server stops the statement (SQLSTATE `57014`), the call throws `AbortError`, and the pooled connection is reusable. A statement not yet sent is never sent. `BEGIN`, `COMMIT`, `ROLLBACK`, engine state, and detached work (a claimed idempotent `do`) are not cancelled. The served request's own signal now enters the ambient scope in `secureFetch`, so the app server, the Console server, and the web-standard adapter all start under it; a flow already ran under it. Before, the statement ran to its end on the server for nobody.
- `ServeOptions` takes `development?: boolean`, passed to `Bun.serve`. `oke dev` runs its app child with `development: true` (still under `bun --hot`), and the Console server runs in development mode when its `env` is `"dev"`; before, both relied on Bun reading `NODE_ENV`. `oke dev` still sets `NODE_ENV=development` for OKE's own dev/prod target.
- No OKE code starts several processes on one port, so none sets `reusePort`; a second listener on a taken port fails with `EADDRINUSE`.
- `bun.lock` is unchanged: Bun 1.5 reads it as is (`bun install --frozen-lockfile` passes). `@types/bun` is `^1.5.0` (root; the keel example and create-oke resolve to the same copy), the first release that types `Promise.allKeyed`, `Bun.diff` and `SQL` query `cancel()`.
- Two `parseManifest(...).rejects` assertions in `src/manifest/validate.test.ts` are awaited; Bun 1.5 no longer blocks on them.
- Three places that built an object from parallel promises by hand use `Promise.allKeyed`: `measureAllBudgets` (five measurements, named instead of positional), `defaultDockerRunner`, and `spawnOkm`. The results are the same.

#### Packaging

- `okmodel` (`^0.12.1`) is a required dependency of `okengine`. It was an optional peer; the engine's own tables and its engine-state modules import it, so a project that installs `okengine` now gets it without a second `bun add`.
- `zod`, `ajv`, and `ajv-formats` stay optional peers and load on first use. The main entry, `okengine/auth`, `okengine/plugins`, `okengine/store`, and the Console no longer import them when they load. `zod` loads when a Zod contract is first built (an auth method plugin, `gate.auth` HTTP routes, the Console's routes, `resource()` on a Zod object) and `ajv` when a Manifest is first validated. A missing peer fails there with `<feature> requires optional peer \`zod\`. Install it with \`bun add zod\`.` A channel template of an auth plugin (`otpEmailTemplate`, `magicLinkTemplate`, …) builds its schema on its first validation.
- A project that installs only `okengine` and its required dependencies imports all 30 subpath exports (13 failed before). None of the 30 needs `drizzle-orm`.
- `oke dev` loads `vite` (Console UI hot reload on a source checkout) only when it starts the sidecar. `vite` stays out of the manifest; without it the start prints the existing "Console UI hot reload skipped" line, now naming `vite`.
- `bun run gate` installs the packed tarball into a temporary project with only its required dependencies and imports every subpath export. It fails when a subpath needs `zod`, `ajv`, or any other peer to import.

#### Runtime

- The schema facts file is at `version: 2` (each table gains `validators`). A facts file of version 1 is replaced by the next `oke build`, `oke check` or `oke dev` run; before, only a different version was refused, and the message told you to upgrade okengine. A file of a newer version is still never overwritten.
- The breaking-change gate reads `in` / `out` schemas whose `type` is an array (`["string", "null"]`) by value; two equal contracts no longer count as a type change. On `in` it now also reports a limit moved inward (`minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `maxItems`), a `pattern` or `format` added or changed, a body that became closed (`additionalProperties: false`), and a field removed from a closed body as `contract-breaking`; on `out`, a field that was required and no longer is. Moving a contract from `"…"` to its real schema is reported once as changed.
- The client type of a Standard JSON Schema validator that is not Zod (`~standard.jsonSchema`) is printed from its JSON Schema, with `type` arrays as unions (`string | null`). It printed `unknown` before.
- `fx.store(db).tx(…)` on an OKModel store passes `onLostCommit: LostCommit.resolve` unless the caller passed its own: when the `COMMIT` reply is lost, the database is asked whether it landed. Committed returns the callback's value and publishes the `fx.emit`s; rolled back throws and drops them. An adapter that cannot resolve (OKM1131, Neon) runs `tx` as before after one refused call, with no error at boot or at the call; PGlite gets no policy. Only the Flow's `tx` changes: engine-state transactions are as they were. Cost: one extra statement per `tx`, before `COMMIT`.
- A request whose write ends with an unknown outcome stores nothing under its `Idempotency-Key` and releases the claim, so the same key runs the Flow again. Before, a Flow that had written (or used `fx.raw`) stored a `500` under the key and replayed it. A flow-level `unavailable` error releases the claim too. A claim write that loses its reply answers `503 ServiceUnavailable` and does not run the Flow, and a finished Flow keeps its own answer when storing it ends unknown.
- Idempotency claim writes that give the same answer twice (complete, remove, attach a run, renew, forfeit) are sent again when their reply is lost. A failed lease renewal is ignored instead of becoming an unhandled rejection.

- Engine state on OKModel sends the statements the 0.24 path sent. A call that is one step (KV `get`, `set` and `delete`, a run's lease claim, fenced entry writes and lease renewal, a cron lease claim, a fresh idempotency claim, emitting one signal message) is one statement with no `BEGIN`, no `COMMIT`, and no reserved connection; a step of several statements still runs in one transaction. Fencing (`OKE1074`), lease take-over, once-delivery, and the 0.24 row shapes are unchanged, and a caller's own transaction still carries the step.
- On the OKModel path a KV namespace purges expired rows when it opens, then from the first `set` after each second (`KV_PURGE_INTERVAL_MS`), and on `purgeExpired()`, not before every write. Reads already hide an expired key and `set` overwrites one, so no caller sees a difference.
- On the OKModel path `runs.query` keeps its DuckDB session between calls and loads only the events it has not seen, instead of loading every event and rebuilding the table for each query. A call dropped from 569 ms to 4.6 ms at 4,400 events. The session closes after 30 seconds idle; an event deleted from `oke_runs` or a query that wrote to `runs` makes the next query rebuild.
- The in-memory runs driver appends new events to its `runs` table when every result stays what a rebuild would give, and rebuilds when a column, a type, or a printed decimal would change. It answers one query at a time.
- The signal fan-out reads the database clock and the rows in one statement, and a `once` claim is one `UPDATE … RETURNING` with the same ordering-key guard.
- The Manifest's `okmodel.catalogHash` (and `.oke/schema-facts.json`) is OKModel's own `describe().catalogHash` instead of a SHA-256 okengine computed over `JSON.stringify` of the catalog. The two agree for every catalog whose text is ASCII; for one with a non-ASCII character in a name, default, or expression the value changes once, which the Manifest diff classes as `no-impact`.
- Engine state runs on OKModel 0.12.1. Your own schema and calls move with OKModel's 0.12 spellings (OKModel's changelog lists each removed form and its replacement); the engine's tables, stores, and results do not change. The engine tables describe to the same `catalogHash` on 0.11.2 and 0.12.1, and so does an app schema built from forms both versions take.
- The store that carries the engine tables opens its client with named prepared statements (`prepared: named()`) on Bun.sql only (`db.driver: "bun"`, the default). Bun's named mode is bounded: key lookups and one-row writes, 512 shapes, a fallback behind a pooler. postgres.js, node-postgres and Neon name every parameterised statement without a cap, so they stay unnamed, and so does PGlite. Other stores keep OKModel's default. In `g18-kv-floor` (Bun, median of 10 runs) the engine's KV `get` takes 0.095 ms where the same call on the unnamed client took 0.178 ms, `get` of a missing key 0.080 ms where it took 0.169 ms, and `delete` 0.220 ms where it took 0.362 ms; `ADDENDUM-0.25.md` has the run.
- `db.pool.max` reaches every adapter that has a pool. PGlite, whose `connect` refuses `max`, no longer gets it.
- The signal bus listens through `listen` from `okmodel/pg/listen`, loaded when the bus opens, and its poll floor is `maxLag`; `db.watch` no longer exists in OKModel.
- A path param wins a name clash. The input is built from the query, then the body, then the path params, so `PATCH /tasks/7` with a body `{ "id": 99 }` reaches the handler with `id: 7`. Before, the body replaced the param.
- A body value for a column the URL names (`PATCH /renamed/:taskId` with a body `id`, from OKModel's `path_key` issue) answers `400` with OKModel's issue in the usual `ValidationError` body. Every other validation failure stays `422`.
- OKE1840 `TENANT_JOB_REQUIRED` is per table. A worker, Clock, or CDC job with no tenant may use the global tables of a store (`global()`) and is refused only when it touches a tenant table; the error names the table. Before, `fx.store(db)` refused the whole store when it had any tenant table. The check reads the schema's tenancy facts, not SQL: an OKModel client of a tenant-less job carries the global tables and reading a tenant table off it (or off a `tx` client) is OKE1840, and a statement that names no table (`raw`) is refused while the store has a tenant table. The message and fix text changed.

#### Dev, Keel & create-oke

- `oke db status` reports `state` (`current`, `behind`, `ahead`, `diverged`) and, for `behind` and `ahead`, `kind` (`expand` or `contract`), where OKModel 0.11 gave `compatibility`. The human line reads `current` or `2 pending (behind by expand): …`, and the TUI Database panel shows the same words.
- `oke doctor` names a database URL whose `sslmode` OKModel refuses (`prefer`, `allow`, `no-verify`) as the new finding `db_sslmode`, with the accepted values (`disable`, `require`, `verify-ca`, `verify-full`), where it printed `OKM1120: sslmode=prefer is not accepted.` The URL is never printed.

#### Dependencies & budgets

- Every dependency, dev dependency, and optional peer minimum is raised to the latest stable release inside its current major (root, `site`, create-oke, the starters, and Keel). `postgres` moves to `^4.3.0`. Optional peer floors move up: `@aws-sdk/client-kms` and `@aws-sdk/client-secrets-manager` `>=3.1184.0`, `@azure/identity` `>=4.14.1`, `@azure/keyvault-secrets` `>=4.12.0`, `@google-cloud/secret-manager` `>=5.6.0`, `@duckdb/node-api` `>=1.5.6-r.2`, `ajv` `>=8.20.0`, `ajv-formats` `>=3.0.1`, `react` `>=18.3.1`, `zod` `>=3.25.76`. `0.x` lines, and the Visx alpha stay where they are.
- `@electric-sql/pglite` is `^0.6.3` and `@electric-sql/pglite-pgvector` is `^0.1.3` in `okengine` (dev dependency and optional peer), Keel, and the create-oke starters. `okmodel` `^0.12.3` is a dependency, in Keel too.
- Export gzip baselines in `budgets.json` match the 0.24.1 Postgres fixes. Past the previous ceiling: `okengine` +2,573 B, `store` +1,337 B, `pg-rls` +546 B, `instances-postgres` +302 B. Also recorded: `full` +2,424 B, `console` +2,328 B, `drivers` +550 B, and new rows `pg-ddl` (752 B) and `affected-rows` (316 B).
- `oxc-parser` and `@oxc-project/types` move to `^0.163.0` (the create-oke starters too), `oxfmt` to `^0.83.0`, and `@types/bun` to `^1.4.5`. The Manifest for `examples/keel` is byte for byte what 0.149 produced.
- CI actions are pinned to `actions/checkout` v7.0.1, `actions/setup-node` v7.2.0, `actions/labeler` v7.0.0, and `actions/add-to-project` v2.0.1. Dependabot now opens its pull requests against `dev` and puts major updates in their own group.
- `okmodel` is `^0.12.3` (okengine and Keel); 0.12.2 added the route shapes `key`, `updateBy`, `insertIn` and `scope` of `validators(app)`.
- Console UI dependencies move to their current majors: `@xyflow/react` `^13.1.0`, `motion` `^15.0.3`, and `happy-dom` `^21.0.4` (test DOM).
- The flow graph and the schema visualizer no longer pass `colorMode` to React Flow, which v13 dropped. The canvas follows CSS `color-scheme` from the `.light`/`.dark` class the theme provider already sets on `<html>`, so the manual `matchMedia` read (stale after an OS theme change) is gone.
- The Console's initial load is 372,943 B gzipped (was 349,371 B; cap 716,800 B). The growth is the `xyflow` chunk, 56.9 kB to 80.6 kB gzipped: `@xyflow/react` 13 ships compiler-memoized code (79 kB to 131 kB minified in our build) and a `react-compiler-runtime`. The motion 15 bump trims the initial load by 3.2 kB and adds lazy `layout` and `drag` chunks.
- The create-oke starters' CI workflow uses `actions/checkout` v7.0.1, pinned by SHA like the repo's own CI.
- `mermaid` and `@tanstack/react-hotkeys` are removed from the root `package.json`: nothing in the repo imported either one (the Console uses its own `keydown` handlers).
- Four dependencies move to their current majors, one commit each: `intl-messageformat` `^13.0.0` (11 → 13; 12 only raised the TypeScript floor to 5.4 and 13 only changed `@formatjs/ts-transformer`, which the repo does not use), `arktype` `^3.0.11` (dev dependency, used by the Standard Schema test), `@duckdb/node-api` `^2.0.1-r.2`, and `ink` `^8.0.0` (optional dependency; it needs React 19.3 or newer, and Node 22 or newer when it runs on Node). The framework's own code needed no change for `intl-messageformat`, `arktype` or `ink`.
- `@duckdb/node-api` 2 is the optional peer floor (`>=2.0.1-r.2`, was `>=1.5.6-r.2`) and the version both create-oke starters declare (`^2.0.1-r.2`). An app on DuckDB 1 has to move to 2 to run Runs DuckDB / Parquet queries. The DuckDB adapter (`src/runs/duckdb.ts`) calls `closeSync` and `interrupt` directly instead of through optional casts.
- DuckDB 2 types a column of only NULLs as `"NULL"`, where 1.5 gave it a concrete type. The incremental `runs` table did not know that type, so it rebuilt on every sync. It now keeps such a column as is for further NULLs and rebuilds when a real value arrives, the same as a rebuild would type it.

#### Tooling (Bun built-ins)

- `scripts/check-pack.ts` installs the tarball with `bun add --prefer-offline`, so a warm cache is enough; when a package cannot be downloaded it fails with one line that says the install step needs network.
- Formatting runs on Bun's built-in `bun fmt` instead of the `oxfmt` package. `bun run fmt`, `bun run format`, and `bun run fmt:check` call it with `--no-script` (the `fmt` script would otherwise be run by `bun fmt` itself). `.oxfmtrc.json` stays: Bun reads it. On the repo, `bun fmt --check` and `oxfmt --check` accept the same 2,311 files, so there is no reformat commit. `oxfmt` leaves the root `devDependencies`.
- Linting runs on Bun's built-in `bun lint --type-aware` instead of the `oxlint` and `oxlint-tsgolint` packages (`lint:repo`, `lint:fix`). `.oxlintrc.json` stays: Bun reads it, and `bun lint --doctor` reports 204 rules native, none in JavaScript. The effective root config is the same 111 rules at the same levels. The gate (`--quiet`, errors only) gives the same result as before, including on an injected `react/jsx-key` error. Warning counts differ on two rules, because Bun's engine is newer than `oxlint` 1.98: `typescript/no-meaningless-void-operator` 40 → 1 and `jsx-a11y/prefer-tag-over-role` 2 → 10 (827 → 796 warnings in all). The type-aware rules run without the `tsgolint` binary. `oxlint` and `oxlint-tsgolint` leave the root `devDependencies`.

### 🐛 Fixed

#### Production

- **`oke start` serves the app.** On a starter it printed the entry and exited `0`. It now boots and serves the `app` the entry exports, stops on `SIGTERM` after the requests in flight, and exits `1` when boot fails. An entry that serves by itself keeps working; before, the command ended its process. It serves by itself when it passed that app to `createBunRuntime().serve` or listens on `PORT`, and `oke start` says so; a side server (metrics) on another port runs beside the app.
- **The generated image starts.** `oke docker` used `oven/bun:1.4`, which boot refuses. The tag now comes from `engines.bun`.
- **The image no longer carries the development secrets.** `oke docker` writes `.dockerignore` (or adds its lines to yours), and the starters ship one: no `.env*` but `.env.example`, no `.git`, `.oke`, `node_modules` or PgDog credentials.
- **A boot without a Manifest no longer names a Flow you did not write.** The engine's auth, sign-in plugin, agent, decision and Console Flows declare their effects, so OKE1020 and the open-token notice of `oke dev` leave them out.
- **`HEAD` answers wherever `GET` does.** It was `405`. Same status and headers, no body; an `http.head()` route wins. The body is cancelled unread, so a stream that never ends still answers, and `Content-Length` is sent only when `GET` set it.

#### A new app

- **`okengine` installs `postgres`.** It was an optional peer, so a new app's first `oke dev`, and `oke db push | generate | migrate | check`, failed with "okm needs the postgres package". `bun run deps:check` now fails when shipped code imports an optional peer that is not opt-in.
- **A failed first push stops `oke dev`** on its message, with exit `1`.
- **Both starters declare the vault tables** (`okeVaultTables`). A database with no `oke` vault table now reports `OKE1115`, not `permission denied`.
- **`oke dev` no longer leaves the app dead.** A changed schema is pushed before the new code boots. A save that does not boot waits for the next one, and requests made while the app reloads are held until the new one serves.
- **The Console attaches to a new app.** Building Console state from the Manifest registered its own vault contracts, without `dev` values, in the host app's process.
- **The starters, Keel and the docs send from and to `@example.com`.** `…@localhost` is refused, so no mail left, and the documented `curl` answered `422`.
- **`create-oke --yes` no longer prints `bun install`** as a next step after installing.

#### SQL box masking and tenant tables

- **The SQL box showed some personal values under "PII masked".** A reserved word as a label (`id as order, email`), a function in `FROM` (`unnest(array[p.email]) u`), the alias of a join in parentheses, `(t).*` and `s.t.*` each let a value through. An item is now clear only when every name in it is known, and the items must match the result's columns in number. Otherwise every value is masked and the box says so, so some texts that showed values before are now masked.
- **Naming a tenant table is not using it.** `const { tasks, plans } = fx.store(db)` answered a request with no tenant with `403 tenant_required` (a job with OKE1840) even when only `plans`, a global table, was used. The refusal now comes from a call on the table, inside `tx` too.

#### Console checks in a browser

- **Access, the Call panel and the key sheet say when the app failed to start, and why,** without secrets or URL passwords. Access said "This app has no sign-in".
- **A key's page says what a revoke does:** new calls are refused at once and open streams end within 60 seconds. It said access could continue for 14 minutes, the life of a user's access token. The rotate texts say the same, and the key shows its owner's email or name.

- **A call "as a user" keeps their tenant when the app reads it from a header or a subdomain.** The Console's call has no such header, so every one failed with 403 or 500. It now matches the same call over HTTP.
- **A double click on a write button writes once.** Under `NODE_ENV=production`, a double click on **Confirm edit** in the SQL box applied the write twice. The SQL box's **Apply**, **Call API** and every sheet footer button now drop the second click.
- **A SQL box write without `RETURNING` no longer says "Query returned 0 rows."** under "3 rows would change".
- **Audit:** long words in the before and after columns are no longer cut in the middle.
- **Empty lists say why:** agent runs, approvals, decisions, the review queue and a trace with no response body. A refused approval or review shows a sentence, not `Conflict` or `JournalLeaseBusy`.
- **A key's page** no longer shows a `GET /secure` request and an `{ "ok": true }` response that no app has. It shows the header to send.
- **Cut and overlapping text:** unit names on the overview graph, the view-as button and card in the Call panel, the "Activity" strip, and detail headers in a narrow pane.

#### Tenancy

- **A request with no tenant that touches a tenant table answers `403` `tenant_required`,** as `required: true` does. It answered 500. Worker, Clock and CDC jobs still fail with OKE1840.

#### CLI

- **`oke db seed` after `oke dev` connects as the app login.** The schema sync of `oke dev` wrote the admin `DATABASE_URL` back into `.env.local`, and the seed stopped with OKE1114.

#### App auth

- A restart no longer loses the MCP OAuth server's signing key, refresh tokens and consents, and two instances sign with one key.
- `/oauth/authorize` builds its redirects from `issuer`, not from the request's origin, so it works behind a TLS proxy.
- `/oauth/jwks` publishes the signing key before the first token.
- A DPoP proof with another `typ` or `alg`, and a malformed token or proof, are refused as OAuth errors.
- An OAuth callback takes the flow that matches its `state`. It consumed the first active flow before, so two sign-ins at once could fail each other.
- Keel and the `shorter` starter spread `okeAuthTables`, which `gate.auth` needs on PostgreSQL.

#### OKModel 0.12.5

- **A `changed()` Flow on a tenant table under `rlsTenancy` runs.** It never did: the change feed queues through an `unscoped()` client, which refuses the raw insert there (OKM1701). A message queued into a caller's transaction is now a typed insert, after one read of the database clock.
- The `CREATE TABLE` preview in the Console quotes the names PostgreSQL needs quoted, such as `order` or a name with capitals, and writes a table's schema when it is not `public`.

#### Console — Store

- A table that is not in the store's schema is an error that names it, and a catalog that cannot be read shows the error. Both were empty lists.
- The tenant list holds the tenants seen in runs. It read a table `oke_tenants` that nothing creates, and hid the error.
- Saving or deleting a file in the Console no longer writes to an app table named `file_objects`.
- Tables with a `bigint`, `numeric` or date column that the schema reads as a `number`, `bigint` or `Date` can be browsed, edited and deleted. OKModel refused the form's text, and a `bigint` value stopped the whole list.
- **The schema visualizer draws the foreign keys the schema declares,** one line per key. It guessed them from `*_id` names, so `author: t.uuid().references("users")` had no line and a `warehouse_id` without a key could have one. The dashed "inferred" lines are gone.
- Columns in the visualizer and in the `CREATE TABLE` preview show their declared type, with length, precision, scale and time zone. Every type but `integer` and `text` read `unknown`.
- Two Console requests that arrive together open the host's engine-table stores once.
- **`bun run dev:console` and `dev:console:seed` start again,** and the Store page opens in them. The start stopped with `Cannot find module 'node_modules/.vite-temp/ids.js'`, and the page crashed on `node:async_hooks`. `OKE_CONSOLE_KERNEL_PORT` moves their kernel off 6533.
- The `CREATE TABLE` preview prints a composite key as one `PRIMARY KEY (a, b)` line, where every column of it said `PRIMARY KEY`, and prints the foreign keys with `ON DELETE`.
- `timestamp(3)`, `timestamptz(3)`, `time(3)` and `timetz(3)` columns have their type and `precision` in the Manifest and the visualizer. They read `unknown`.

#### Store

- **Concurrent first calls to a store open its connection once.** KV, files, index and the engine SQL each opened one per caller, and `close()` closed only the last. On the `memory` KV driver every caller had its own map, so writes made together were lost. A failed open is tried again by the next call, and `close()` waits for an open in flight and closes it. The signal bus and the AI model clients had the same fault.
- **An app on `pglite` starts in a project that has no `.oke/` folder yet.** Boot creates the folders above the data directory, also for a nested `OKE_PGLITE_URL`. Before, the start failed with `ENOENT … mkdir '.oke/pgdata'`.
- **`close()` during `startModels()` leaves no connection open.** A close in the first moments of a start had nothing to stop yet, and the start then opened a client that nobody closed. A close now cancels the start and waits for it. A start after such a close also gets its cache watches and audit prunes again.

#### Schema facts

- **The schema facts step passes the current environment to its child process,** so a variable set at run time reaches the schema it imports.
- **The facts file keeps `watch`, `declared` and `noBaseAccess` when it is read.** The Manifest of `oke build` and `oke dev` had no `watch`, so `oke doctor` asked you to add `watch()` to a table that has it (`cache_ttl_only`).

#### Engine tables in schema `oke`

- Keel's migration `0004` applies to a database that has no `oke_cdc_outbox_seq_seq` sequence.
- The Console keeps the indexes, policies, triggers and statistics of two same-named tables in two schemas apart.

#### Error messages

- The fix texts of OKE1114, 1510, 1840, 1850 and 1852 are valid ICU messages again, in English and Arabic, so OKE1114 names the app login instead of printing `{url}` and `{app}`.

#### OKModel 0.12.4

- `oke dev` works for an `rlsTenancy` app on an empty database: the schema push writes the signing keys, so scoped statements are accepted.
- `createTestApp` runs an `rlsTenancy` schema, signed or not, where it was refused (OKM1707). Its statements run on PGlite under a role that owns nothing, so the policies apply.
- `oke doctor` reads the context's `maxAge` from a database migrated with OKModel 0.12.4, and still from one not migrated since 0.12.3.
- Keel: a migration revokes the app login's grants on the vault tables and gives them to `oke_vault`.

- **A killed process no longer locks the file-backed cron and instance stores for good.** Their lock was a directory that a `SIGKILL` left behind, so every later call ended in `lock timeout`. The lock is now a SQLite transaction in `<path>.lockdb`, which the OS releases with the process. An old `<path>.lock` directory is ignored.

#### Channel drivers

- **An app with `email: "console"` and a real WhatsApp, SMS or push driver now sends for real.** The console inbox served every medium and was first in the list, so it took those sends and reported `ok: true`. A medium with its own driver now uses only that driver. A `channel.whatsapp` or `channel.push` env you leave unpinned no longer takes another env's pin: it uses the inbox when email is `console`, and has no driver otherwise.
- **A `prod`-only channel pin no longer opens in `dev`.** `defineConfig` filled a missing `dev` pin from `prod`, so `whatsapp: { prod: "wa-cloud" }` sent to real people from `dev`. It now leaves `channel` as written. Pin `dev` too if you want the real provider there.
- **`drivers.channel.push` opens `fcm` and `webpush` from env** (`FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY` / `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`). Before, the key was ignored. A missing variable or an unknown id now stops boot.
- **`console` on `sms`, `whatsapp` or `push` sends to the inbox** when email is a real driver. Before, the send failed with no attempts.
- **`fx.send` forwards `pushSubscription`**, so Web Push works from a Flow. Without `to`, the endpoint is the recipient.
- **A send to a medium with no driver says so:** `ok: false` with `no driver for push: drivers.channel.push has no pin for this environment` on the result and the receipt. Email no longer throws `no email transport in driver chain`.
- **`SMTP_URL` without a port uses 587, not 25.** `smtps://` is accepted (TLS from the first byte, port 465 by default). If your relay listens on 25, write the port.

#### Rate limits

- **A `fixed-window` denial gives `retryAfterMs` as the time to the end of the window.** Windows are aligned to the clock, but the value was the time left on a key set at the first hit, a full window: a first hit late in a window told the client to wait almost a window too long.
- **A `sliding-log` denial on the `memory` driver gives the exact `retryAfterMs`**, the time until the oldest hit leaves the window, as Redis does. It was a full window.

#### Failed starts

- A start that fails closes everything it opened and throws the original error. Before, a `boot()` that failed after the store opened (a missing `SMTP_URL`) kept its PostgreSQL connections, and the half-started app kept claiming jobs and running them. A close that fails is logged and does not replace the error. Runtimes passed in `elements` stay the caller's.
- A failure after the elements are up (the last steps of `app.boot()`, or starting consumers, wakes and the scheduler) is undone the same way. Before, it quiesced and closed a signal runtime you passed in `elements`, so a second `boot()` got a halted queue, and it left the runs store boot had opened. Stopping the change feed now also takes its `changed()` consumers off the queue. `createTestApp()` closes the store it built when the boot fails.
- Signal consumers, clock wakes and the scheduler start after every other boot step, so no job runs before the app is complete.
- `app.boot()` can be called again after a failed start. A lazy start on a request still keeps the first failure and does not retry on every request.
- `close()` also closes a standalone postgres cron store and the redis signal client that boot made. When a close fails, the rest still close and `close()` rejects with the first error.
- With two OKModel stores, a client still opening when the other store failed is closed too.

#### Flow retry

- A flow `retry` and `fx.retry` no longer run the work again after a database error that gives the same answer every time (`invalid`, `not_null`, `check`, `foreign_key`, `unique`, `exclusion`, `not_unique`, `schema_drift`, `read_only`). Before, a duplicate insert under `retries: 2` ran the whole `do` 3 times, side effects included, then answered `409`. A flow that wants a new value on a collision passes its own `when`.

#### App auth

- A plugged `mcpOauth` is now wired into `gate.auth`: the app accepts the tokens the server issues without `gate.auth.oauthResource` set by hand. An explicit `oauthResource` wins. Two installs that name different issuers or resources fail with OKE1404 instead of a plain plugin-conflict error.

#### Signals

- `emit(…, { idempotencyKey })` works on the `redis` driver instead of throwing. One Lua script checks the key and does the `XADD` or `PUBLISH`, so a retry from any instance sends nothing for `signal.idempotencyTtlMs` (new, default 24 h). The `nats` driver still refuses a key, now with `OkeError` OKE1241 in place of a plain `Error`.
- Fan-out on the `postgres` signal driver does less per pass, so `broadcast` delivers about 30–40% faster on PostgreSQL. A poll no longer reads rows this instance already delivered, expired `broadcast` rows are deleted at most once a second, and a bus that declares only `once` signals does not poll for fan-out. `src/bench/g03-signal-fanout.bench.ts` measures it.
- A signal commit whose reply was lost (OKM1401, OKM1402) is sent once more with the same message ids, and the insert skips an id that is already there (`ON CONFLICT (id) DO NOTHING`). Before, a failed look for the row reported a failure even when it had landed, and the caller's next emit could deliver a `once` message twice. If the second send fails too, the emit still fails as an unknown outcome.

#### Client streams

- Leaving a stream early (`break`, or `[DONE]` on a connection the server keeps open) cancels the response body, so the server stops producing. Before, `okengine/client` and `readAgentEvents` only released the reader, and an AI stream kept spending tokens nobody read.
- A `stream: true` call whose body ends without `data: [DONE]` now throws `stream ended before [DONE]` instead of finishing as if complete. An abort still ends quietly.
- A client that disconnects a streamed `fx.run` right after an approval interrupt no longer finalizes the run as completed before it parks. The server now finalizes a stream when its producer settles, not at the cancel.

#### Vault

- On PostgreSQL the vault wrote no audit rows and `rotate-master` could not take its lease: `BEGIN` on the shared pool fails (`ERR_POSTGRES_UNSAFE_TRANSACTION`), and the audit append swallowed it. The vault now uses one connection of its own.
- A secret version and its wrapped key are written in one transaction. An expired secret no longer drops every built-in vault value at boot.

#### Schema facts

- A damaged `.oke/schema-facts.json`, or one of another version, no longer stops `oke dev` or `oke build` in Manifest extraction: it warns with OKE1906 and reads as missing. A file from a newer CLI is still never overwritten.
- A Manifest store with no `okmodel` field (recorded before schema facts) is reported as `catalog-hash-missing`, a warning at boot and in `oke check`. Before, the hash check passed it silently.
- With `casing: "snake"`, a table whose declared name differs from its SQL name lost its `hidden`, `sensitive`, field, validator, and watch facts.
- The tenant column a tenancy strategy adds was missing its field name in schema facts.

#### Redis

- Closing a `redis` signal bus no longer raises an unhandled `ERR_REDIS_CONNECTION_CLOSED`. The unsubscribe of a `broadcast` or `live` channel was not awaited before its connection closed.

#### Tests

- `createTestApp` starts its shared PGlite again when a schema needs an extension it was started without. Before, a test file whose schema uses `vector` failed when an app without it had run first in the same process.
- `runOkeCertify` left `OKE_ROOT_DIR` set in the process, so later tests in the same process read another project's Manifest and seven signal-related tests failed.
- The `journal-boot` race test no longer fails now and then on a slow runner: a claimer process exits after the run is committed, not as soon as its step ran. Exiting early killed the journal write, and the other process then re-ran the step, as it should after a crash.
- The horizontal integration test no longer fails now and then: its two processes append their log lines instead of rewriting the file (one could erase the other's line), and its rate check takes a random address, so a rerun does not meet a limit still held in Redis. The clock chaos test appends its fire log the same way, so it cannot hide a second fire.

#### Clock

- Console wake early writes under the run's lease. Before, it could overwrite a run another process held or revive a finished one, and on the `postgres` store it did not move the sleep the resumed run reads. A held run now answers `ClockRunBusy`.

#### Store cache

- Boot waits until each cache `watch()` is listening, so a write right after start is not missed by the instance that booted.

#### CI

- A label or milestone change on a pull request no longer restarts or cancels the code checks, which could leave required checks unreported. `pr-meta` runs in its own workflow, and the `Project` workflow no longer ends in a startup failure.
- A merge into `main` no longer reruns the full CI, the five PostgreSQL jobs included. CI runs on pull requests and on the release tag.

#### Runtime

- The `postgres` and `pglite` drivers number only real `?` placeholders. A `?` in a string, a quoted identifier or a comment, or in `?|`, `?&` and `@?`, was numbered too whenever values were bound, so values went to the wrong slots. `??` now writes the jsonb key-exists operator, and a statement whose `?` count is not its value count, or that mixes `?` with `$n`, throws OKE1120 (`STORE_SQL_PLACEHOLDERS`).
- Durable runs: the write that completes, fails, or parks a run now carries the holder's lease token. It was sent after the lease was dropped locally, so a holder that had been taken over could overwrite the new holder's run and clear its lease, letting a third instance resume it. It is now refused with `JOURNAL_STALE_LEASE`; a request whose flow had already returned still answers and logs `journal.lease.lost`.
- Durable runs: a run that another instance finishes between a resume's status check and its lease claim is no longer run again. The status is read a second time under the lease.
- Durable runs: a due sleep claimed by the scheduler while the same instance's boot scan was resuming that run could be left with nobody running it until the lease lapsed (30 s by default). The scan's lease attempt met the claim's row lock and gave up, and the tick skipped the run as already in flight. The tick now waits for that attempt and then resumes the run.
- Two consumers could each claim a different row of one `once` signal ordering key at once, so per-key order broke: under READ COMMITTED the claim's `NOT EXISTS (… inflight …)` cannot see another consumer's uncommitted claim. On PostgreSQL 16 with six consumers it happened in every round of the new test (`signal-key-race.postgres.test.ts`). `oke_signal_messages` now has a partial unique index, `oke_signal_messages_key_inflight`, on `(signal, ordering_key)` where `status = 'inflight' and ordering_key is not null`, declared in `okeTables`. `claimOnce` treats the unique violation as "nothing to claim right now" and returns no row, with no error and no log line; the claim is still one statement. A lapsed lease is still reclaimed first, and a newer row of the same key waits until it is done. The SQL driver's claim (`signal-postgres`) treats that violation the same way. A database made from an earlier migration needs the index: create it with `okm generate` (the new `okeTables`), as the migration step `create unique index concurrently`.
- The statement-count test for one signal emit (`src/engine-state/single-statement.test.ts`) counted the bus's own wake-up read when the emit's `pg_notify` reached its listener before the assertion, so it failed intermittently on real PostgreSQL. The test opens the bus without a listener; the emit is still asserted as one statement with no transaction.
- The dead-letter test of `changed()` flows (`src/kernel/cdc-feed.postgres.test.ts`) read `oke_signal_messages` as soon as the fourth attempt started, before the dead letter was written, so it failed intermittently on real PostgreSQL. It now waits for the `dead` row.
- A route shape (`key`, `updateBy`, `insertIn`, `scope`) whose table has camelCase field keys over snake_case SQL columns (`casing: "snake"` or `.sqlName()`) showed `"…"` in the Manifest. The schema facts asked OKModel about SQL column names, OKModel takes field keys (OKM1120), and the error was swallowed, so no path field was found. Each facts column now carries its `field` key beside its SQL name, `validators.pathFields` is keyed by field key, and a route shape's map and default primary key resolve by field key. An OKModel error other than "not a key or foreign key" is kept as `validators.pathErrors` and surfaces as an `oke build` warning on the route that names the field. The OKE1903 hint for a parent key now suggests the field of the same name (`projectId: "projectId"`).
- A contract that refuses unknown keys, such as an OKModel body validator, answered `unknown_key` for `headers` and `cookie` whenever the handler passed its `input` on (`fx.store(db).tasks.insert(input)`), because the transport adds both bags for any handler it cannot read. They are now left out of the checked input unless the contract lists them. Zod's default object, which strips them, and a contract that declares `headers` / `cookie` are unchanged.
- A signal commit of one message and nothing else is one statement, outside a transaction, and its lost reply (OKM1402) was reported as a failure although the row had landed: the caller emitted again and a `once` message ran twice. It now looks for its own row first, as the multi-statement commit does. `isOutcomeUnknown` in engine state also reads through the plain error `mapped` re-throws when the OKModel error carries a SQLSTATE.
- A signal commit or a journal `cas` whose `COMMIT` ends as OKModel's `outcome_unknown` (the connection was lost after `COMMIT` was sent) looks for its own rows before it fails. A commit that landed is a commit: a `once` message is no longer emitted a second time by a caller that saw a failure, and a decision review whose take-over landed still records its labels. A commit that did not land fails as before. The other engine-state transactions are idempotent or only delayed when treated as failed (audit in `engine-state/outcome-unknown.test.ts`).
- The 0.24 compatibility test for `oke_signal_messages` raced two buses with a live consumer each, so which store claimed a message varied (about one failure in four runs). Only the claiming side has a consumer when the message is written now, and a separate test races both stores on the same `once` messages and asserts each is delivered exactly once.
- The PGlite driver reads `timestamp` values as UTC, so a row written in one time zone reads back unchanged in another.
- `npm install okengine` failed: the package's `postinstall` ran `bun run --cwd examples/keel prepare`, and `examples/keel` is not in the tarball. The script is now `prepare`, which runs at the repo root on `bun install` (it still links Keel) and not for an installed package. The publish script now builds `dist/` before `npm publish`, which runs with `--ignore-scripts` and so skipped the package's `prepack`; the `import` and `default` exports point into `dist/`.
- The `okengine` tarball shipped tests, benches, fixtures, and goldens (`src/bench/**` included). `files` now excludes `*.test.ts(x)`, `*.bench.ts`, `src/bench/**`, fixture directories, and the one golden snapshot. The tarball has 1,432 files, not 2,079; 6.47 MB packed, not 7.34 MB. `bun run gate` runs `scripts/check-pack.ts`, which packs the tarball and fails if a repo-only file leaks in, a required file is missing, an export or static import of a shipped file is not in the tarball, or a static import of a bare package is not declared.
- **Rate limits no longer fall back to process memory in silence.** A `drivers.store.kv`
  (or `OKE_KV_DRIVER`) that is not `memory` or `redis` now stops the boot, also in an app
  with no store; before, Gate counted in memory. An app with rate limits on `memory`
  outside `test` warns once at boot: each instance counts alone.

#### Compiler

- The compiler follows imports through one resolver that reads your `tsconfig.json` the way TypeScript does: `baseUrl`, `paths` (the longest matching pattern wins, targets in order, relative to `baseUrl` or else to the config that declares them), and `extends` (a relative file, a package, or an array), with comments and trailing commas allowed. Before, only the `paths` of the root `tsconfig.json` were read, and only if it was plain JSON; an `extends`ed `paths`, a `baseUrl` import, or a `tsconfig.json` with a comment gave no alias at all. Extract, effect inference, the `validators(app)` reader and the const lookup for `in` / `out` all go through it. A `shapes` imported through `@/…` is followed, so its contract is no longer `"…"` in the Manifest. A `const` contract imported through an alias is read from the module the import names, not from a project-wide guess by name.
- An import the compiler follows and cannot place warns once, with the new OKE1905 naming the file, the import, the `paths` entry and the places it looked: a `paths` entry whose target holds no file, an `@/…` or `~/…` import that no entry claims (no tsconfig, or the wrong one), a relative import to a file that is not there, or a tsconfig (or a config it `extends`) that cannot be read. Before, each of these left the contract at `"…"` without a word.
- `oke build` warns for `filters(spec)` in `in`, as the docs said it does. Before, the contract stayed `"…"` and nothing was printed.

#### Dev, Keel & create-oke

- Keel declares the three database roles like the starters, and its migration chain is caught up (`0004_engine-roles`, `0005_vault-tables`): the role grants, the signal in-flight index, `oke_runs.at`, the built-in vault tables, and the two removed engine tables dropped. Its gate scopes name real resources (`tasks:write`, `projects:write`, `comments:write`, `file_objects:write`, `members:write`, `webhooks:create`), and the Console's Keel dev identities hold the same ones. Before, Keel failed to boot with OKE1401 and its vault had no tables (OKE1115).
- The `blank` starter's test failed with `VaultBootError` (its vault contracts had no value under test) and hard-coded the app name `app`, which scaffolding renames. The test gives the contracts values and checks the name as a string.
- `oke build` bundles Keel and both create-oke starters again, and says why when it cannot. The server targets (`bun`, `node`) leave packages external and bundle only your code: okengine's `import()` of every OKModel adapter no longer pulls `pg` and `@neondatabase/serverless` into a build that never installed them, and the app runs from its own `node_modules`, as `oke start` and the production image already do. The `edge` target still bundles everything for the size budget. A failed bundle prints every message with `file:line:column`, from the `AggregateError` `Bun.build` throws and from `success: false` logs; a bare "Bundle failed" is gone.
- `oke build` fails with the new OKE1904 when `oke.config.ts` selects a `db.driver` (`postgresjs`, `pg`, `pglite`, `neon`), or PGlite as the prod SQL driver, whose package is not installed, naming the package and the `bun add` command. `--entry` and `--outdir` are now relative to the project root. `bun run check:starters` also builds each starter.

#### CLI

- `oke upgrade` printed a diff that compared line N with line N, so one line inserted near the top of a file showed every line after it as removed and added, and it had no `@@` hunk headers. It now prints a real unified diff from `Bun.diff.createPatch`, and nothing for a file a codemod left unchanged.

#### Runs

- The first `runs.query` after start or after 30 s idle no longer takes about 30 s for 100,000 events: the DuckDB table is bulk-appended instead of parsed from SQL literals (2.9 s on PGlite, 2.2 s on PostgreSQL 16). The session's idle timer now starts when a query returns.
- The run record's `principal` is now the Principal's id (`fx.identity.id`) on every surface: `service:<key id>` for an API key call, `system:<handler>` for a worker or Clock job, the user id for an operator acting as a user. Before, it was the signed-in user (or the operator on the operator plane), so a key call showed the key's creator. The record gains `actor` (and a Parquet column) when the Principal has one: the operator for view-as, the creator for an API key. `subjectId` for crypto-shredding is unchanged.

### 🔒 Security

#### Console

- **The Console made up users and made keys for them that worked on the app, in v0.24.1 too.** "New API key" for `user_demo` or another seeded id wrote a key into the app's own key store with scopes the Console had invented. A call as such a user ran with them.
  - **Find the keys whose creator is not an active user,** as the migration role. A key your own server code made with `createApiKey` and a creator id that is not a user is listed too, so read the list before you revoke:

    ```sql
    select k.id, k.name, k.creator_id, k.tenant_id, k.scopes, k.created_at, k.last_used_at
    from oke.oke_api_keys k
    where k.plane = 'user' and k.revoked_at is null
      and not exists (select 1 from oke.oke_identities i where i.id = k.creator_id and i.status = 'active')
    order by k.creator_id, k.created_at;
    ```

  - **Revoke them,** naming the ids you picked. A running app stops them within 60 s:

    ```sql
    update oke.oke_api_keys set revoked_at = (extract(epoch from now()) * 1000)::bigint
    where id in ('<key id>') and revoked_at is null;
    ```
- **A key change could undo another instance's rotation or scope change, in v0.24.1 too.** Editing, rotating or revoking a key, in the Console or through `fx.auth`, wrote the whole row from one process's copy. It now writes only what was changed, and never to a revoked key.

#### API keys

- **A key from one tenant wrote in another, in v0.24.1 too.** A key made with `fx.auth.createApiKey` had no tenant, so a scope from the role in one tenant worked in every tenant its maker belonged to. A key that had a tenant was not held to it either: a header could name another.
- **A key kept scopes its maker had lost with a tenant role, in v0.24.1 too.**
- **A use of a key could undo a rotation or a scope change, in v0.24.1 too.** Each use wrote the whole row back, so an instance with an older copy restored the old secret or scopes. A use now writes only the time, and reads the stored hash, scopes and revocation.
- An OAuth token could rotate an API key that had more scopes than the token, and get its secret. It is refused.

#### Tenants

- **Any member of a tenant was its admin, in v0.24.1 too.** Only membership was checked. A member could give their own role any scope of the app with `upsertTenantRole`, change a role with `addMember`, remove the creator, and delete the tenant.
- **A tenant could be taken over after a restart, in v0.24.1 too.** The registry was in process memory, so after a restart or deploy, anyone signed in could call `createTenant` with an existing tenant's id and become its member, with the app's rows of that tenant.
- **Per-tenant schedules stopped on a restart, in v0.24.1 too.** Boot knew no tenant ids and marked the rows orphaned.
- **A tenant could be left with no member, and a member could have a role that does not exist, in v0.24.1 too.**
- **A revoked API key could work again, in v0.24.1 too.** An instance that had not seen the revocation wrote the key back when it recorded a use. A revocation is now never cleared by a later write.

#### Sign-ins

- **A code or refresh token could be used several times, in v0.24.1 too.** Concurrent requests each got tokens. Using one is now atomic across instances, and replaying a used code revokes the tokens it issued.
- **Anyone could make the server fetch a URL, in v0.24.1 too.** `GET /oauth/authorize` fetched the `client_id` before any sign-in, private addresses and redirects included, with no size or time limit. A user now signs in first, only public addresses are fetched, and the issuer's own host is refused.
- **Reclaiming an unverified account kept the accounts linked to it, in v0.24.1 too.** A magic link or code now drops every other way in: password, username, phone, linked OAuth accounts, second factor, passkeys, user API keys and MCP OAuth grants.
- **Wrong two-factor codes were counted per challenge only, in v0.24.1 too.** A new challenge gave five more guesses. A user now has 20 wrong codes an hour across challenges and instances.
- **Two-factor was forgotten on a restart, in v0.24.1 too.** `twoFactor()` kept factors in process memory, so after a restart or deploy, and on every other instance, a user who had two-factor on signed in with the password alone. Factors are now in `oke_two_factor`. After upgrading, ask users of two-factor and passkeys to enrol again: the old data was only in memory.
- Magic link and `otp()` sign-ins ask for the second factor. Before, only password sign-ins did.
- A TOTP secret is stored sealed with a key derived from the auth secret, and recovery codes as hashes.

- Console view-as has a ceiling. Running a flow as a seeded user, a Gate, or the public now needs `console:view-as` on the operator's credential when the flow only reads, and `console:view-as:write` when it declares anything beyond reads. Below it the invoke is refused with the typed error `ViewAsDenied` (`scope`, `access`, `reason`) and the flow does not run; the check comes before the identity is looked up. Before, any operator could run any flow as any user. An Operator invoke (as no one) is unchanged.
- The identity runs with its own scopes and tenant only: never the operator's scopes (an identity that holds a `console:…` scope is refused), never the operator's tenant (the identity's `tenantId`, or none). The run record carries `view_as_operator`, `view_as_user`, `view_as_gate`, `view_as_access`, and `view_as_scope`. `resolveInvokeAs` takes the acting operator as a fourth argument.

#### Live reads

- A signal stream (`fx.live(signal)`, `on(http.live(signal))`) now ends with its credential too, the same way as a live read below. Before, it kept sending events after the session expired or was revoked.
- An open live read ends when its credential does: at access-token, API-key or OAuth-token expiry, and on sign-out, session or key revocation, a lost scope, or a membership change of the user. The stream sends `: oke:auth` and closes. A change made in another process is seen within 60 seconds. The client refreshes once and reopens, or stops with `error.kind: "auth"`. Before, the stream kept sending rows until the client disconnected.

## v0.24.1 — 2026-10-10

### ♻️ Changed

- MCP confirm stays pending when the confirmation is rejected. See Security.

### 🐛 Fixed

- The release workflow grants `ci.yml` its `contents: read`, `issues: read`, and `pull-requests: write` permissions. A smaller grant fails at startup, before npm, JSR, or the GitHub Release run.
- Postgres `exec` reads `count` and `affectedRows`, so a leased durable flow no longer throws OKE1074 on Bun 1.4.2.
- 0.23.2 and 0.24.0 do not work with Postgres on Bun 1.4.2. Upgrade to 0.24.1.
- Cache invalidation is skipped only when a fresh read of the instance registry shows no other live instance. A snapshot that says the process is alone is read again before the skip, so a peer that registered during the last poll is still notified. A missing table, a registry that has not been read, or a snapshot older than one poll still publishes.
- A channel receipt update on an instance that has not reloaded loads the stored row, including a provider message id that exists only in the body, and writes the new status before it returns.
- Two instances installing the `oke.*` row-security helpers, or creating the same table on the first insert, no longer fail the request with `tuple concurrently updated`. A clock handler that is killed mid-run is tried again when its lease expires.
- The Redis competing-consumer test reads the process-start `REDIS_URL`, so a suite that clears the variable cannot skip it.

### 🔒 Security

- MCP confirm uses `confirmationId`. Confirming is a different session. A rejected confirm does not consume the pending confirmation or the token.

## v0.24.0 — 2026-10-07

### ♻️ Changed

- CI splits the test suite into six parallel jobs: console, elements, kernel, cli, drivers, and core. One shard failing does not cancel the others.
- Feature pull requests squash into `dev`. The release merges `dev` into `main` with a merge commit, so that history and its `Closes #N` messages land on `main`. A merge into `dev` moves the linked issues to Merged and leaves them open. They close, and the board moves them to Done, when the release reaches `main`.
- Published budgets: `./ai` +644 B (decider, presets, and decider/otherwise checks), `./compiler` +1,660 B (decider extraction and checks, build time only), `./test` and `./testing` +1,651 B (`t.ai.decide` and the `drivers.decide` mock, tests only). Kernel edge stays 14,835 B and client runtime stays 5,218 B.

### 🐛 Fixed

- `pr-meta` treats an issue with sub-issues as an Epic, lets Dependabot skip the issue and milestone rules, and reads labels after it applies them. The GitHub Release waits until npm and JSR publish. Milestone 0.25 is the OKModel release.

### ✨ Added

- Contributor workflow lives in the repository: issue forms, labels, the okengine board, pull-request checks, and a GitHub Release cut from the changelog. Code checks and `pr-meta` are one CI workflow. There is no manifest-diff job: this repository has no app manifest. Runners are pinned to `ubuntu-24.04`. npm and JSR publish on the `v*` release workflow, not on a pull request. See CONTRIBUTING.md.

### 💥 Breaking Changes

#### Runtime

- A decision names a decider. `model`, `driverId`, `review`, and `onUncertain` are gone. `otherwise` is a Gate or `"abstain"`. `oke eval --certify` is removed. A version 1 `oke-decisions.lock.json` fails until you recertify with `oke decide certify`.

  Before: `ai.decision("triage", { review: ops, model: "typesafe/jev-1.13" })`.

  After: `ai.decider("jev", { provider: "openrouter", model: "typesafe/jev-1.13-20260917" })` and `ai.decision("triage", { decider: jev, otherwise: ops })`.

## v0.23.2 — 2026-10-07

### ♻️ Changed

#### Runtime

- Durable code-version checks are opt-in. Set `codeVersion` when a durable flow's structure changes, and keep that value until in-flight runs drain. Unset stamps nothing and checks nothing.
- HTTP and MCP bodies default to 1 MiB. Raise it with `maxRequestBodySize`, or per route with `maxBodySize`.
- Auto-cache entries expire after 60 seconds unless the flow sets `cache: "5m"` (or another duration). Override the default with `cache.defaultTtlMs`.
- The auto-cache keeps at most 10,000 entries. Override it with `cache.maxEntries`.
- A JSON-shaped body sent as `text/plain`, form data, or with no content type is 415. Send `Content-Type: application/json`, or set `jsonContentType: "any"` on the route.
- Export gzip baselines in `budgets.json` match the journal fence, shared signal delivery, cache invalidation, and body-cap work. Kernel edge stays about 14.8 kB (14,835 B) and client runtime stays 5.10 kB.

### 🐛 Fixed

#### Docs

- The auth, vault, and search note names the secrets protocol. It does not name removed vault vendor ids.

#### Runtime

- AoT JSON parsing stays at least 1.5× the dynamic path. A body with no `Content-Length` at the default cap uses the native read; a tighter route cap still cancels the stream. Ordinary JSON is not cloned, and a `\u`-escaped `__proto__` key is still dropped.
- A durable resume writes its lease from a live clock. The tick sample is only used to choose which sleeps are due.
- Journal entry writes land only while the caller's lease fence still holds. A lost lease is OKE1074. Approval and decide update the changed entries under their own token.
- A session heartbeat extends the lease during a long step and stops recording the step result if the lease is lost. That is a lost lease, not a failure to compensate.
- One scheduler tick does not start a second copy of the same task. `stopScheduler()` still returns immediately. `close()` waits for the tick that already started.
- Redis `once` reads Bun's stream replies, reclaims idle entries after 30 seconds, and dead-letters from its own attempt count.
- Redis broadcast and live messages reach other instances. A process skips its own publish.
- Postgres broadcast and live are delivered once per instance from a database-time cursor. A subscriber that was offline misses them. `once` is unchanged.
- A nested `transaction()` uses a savepoint on the connection already held. An inner throw rolls back only that savepoint.
- A Postgres error's SQLSTATE is read from `errno` before the `ERR_POSTGRES_` prefix, so a duplicate key is 409. Retries that are exhausted still return 503.
- Auto-cache keys include verified and operator. A write drops the entry even when the flow then fails. A flight that sees a write does not cache, and a waiter refetches.
- Invalidating a cache entry tells other instances. Redis publishes on `oke:cache:invalidate`. Without Redis, Postgres polls `oke_cache_invalidations` on database time. A process does not republish its own notice. A missed notice expires with the 60s cache TTL.
- Channel receipt reload merges rows newer than the last database time instead of clearing the cache, and a missing receipt is loaded before one is invented.

### 🔒 Security

#### Runtime

- An MCP write confirmation token can only be issued by a different auth session from the one that will use it. The same principal is allowed. The pending confirmation stays in the process that created it.
- `tools/list` omits tools the caller cannot call. Calling a hidden tool is still 403.
- Request bodies are capped at 1 MiB unless you raise the limit. A larger `Content-Length`, or a body that grows past the cap while streaming, is 413.
- JSON objects drop a `__proto__` key. A field named `constructor` is left alone.
- A body that is JSON but not declared as JSON is 415. Unparseable JSON declared as JSON is 400.

## v0.23.1 — 2026-10-06

### ✨ Added

#### Runtime

- `fx.store(db).transaction(fn)` pins one SQL connection. `fx.emit` inside `fn` stages on the signal outbox and publishes after that transaction commits; a throw rolls the batch back. `fx.store(db).run(builder)` executes a Drizzle select, insert, update, or delete via `toSQL()` without putting Drizzle on the edge graph. `fx.call(flow, input)` types the input and the result when `flow` is a Flow handle. A string name stays `Promise<unknown>`. A join plus `groupBy` lists every source table under the flow's `reads`.
- Pull requests run a manifest diff and comment on contract breaks, permission widening, and effect widening. Only undeclared contract breaks fail the check.
- MENA SMS, mail, and WhatsApp providers are also available as the `mena` plugin (`okengine/plugins`). `fx.sendOtp`, `fx.verifyOtp`, and `fx.deliverOtp` stay supported Channel methods.
- App and docs MCP servers implement `initialize`, `ping`, `tools/list`, and `tools/call`, and advertise protocol `2024-11-05`. A client version outside that set is rejected. An omitted version gets `2024-11-05`. The outbound client that calls external MCP servers still probes `2026-07-28` and falls back to a `2024-11-05` `initialize`.

#### Docs

- `docs/adr/0001-adopt-auth-vault-search.md` compares in-house auth, the built-in vault, and BM25/LSH with mature libraries behind thin adapters. No code is removed.

### 🐛 Fixed

#### Runtime

- Tier-1 auto-cache stays on for a pure store-read Flow. A send, emit, fetch, vault read, ask, decide, `fx.call`, embed, or write is never cached. The key includes tenant, locale, scopes, and membership roles. `cache: false` still disables. `oke({ cache: { auto: false } })` turns the default off.
- Durable journal entries append as rows instead of rewriting the whole run. Each acquire bumps a lease token, and a write from an expired holder is rejected (OKE1074). Replay requires the next entry to match (OKE1075). A run stamped with another code version fails on resume (OKE1076). `Response` values from `fx.fetch` are stored as JSON and rebuilt on replay. A value that is not JSON is OKE1077. A `durable: true` Flow that calls `fx.fetch` or `fx.send` outside `fx.step` is OKE1901. A journal `put` writes the entry rows, so the next read sees an approval resolve. Renewing a live lease keeps the later expiry.
- `fx.call` of an imported Flow handle is recorded as that Flow's name.
- Postgres signal boot polls `drain` (`FOR UPDATE SKIP LOCKED`) because Bun.SQL has no `LISTEN` / `NOTIFY`. The claim and the inflight mark share one transaction. Redis `once` consume uses a consumer group when `compete: true`: ack after success, pending reclaim on the next drain. Outside `test`, Channel consent, suppression, and receipts persist in Postgres when `DATABASE_URL` is set.

## v0.23.0 — 2026-09-25

### ✨ Added

#### Runtime

- Browser JSON page Authorization sits after Headers. Its summary switches
  No, Bearer, Basic, or API. The strip Auth and Headers tokens each open one row
  under that strip. The request rail Auth and Headers summaries are Inherit or
  Custom: Inherit uses the global credentials or headers, Custom sets them on
  that request. Custom header rows override global headers on the same name.
  Token, password, and API key value stay masked until the eye control reveals
  them, and a refresh or a closed tab drops those secrets.
- `prompt({ repair: 1 })` sends one follow-up when the answer misses `out`. That
  completion counts toward `maxCostPerCall` and is its own journal entry. `repair: 0`
  still throws `AiSchemaValidationError`.
- `ai.agent({ tools })` may include another agent. The child keeps its own step cap.
  Its cost cap is the smaller of its budget and the parent's remaining spend. Nesting
  stops at `maxDepth` (default 3). The child run records `parentRunId`.
- A tool on `ai.agent` may set `approval` and `gate`. The calling Flow must be
  `durable: true`. The run parks until `fx.agent.approve`, `fx.agent.deny`, or the
  timeout (default `24h`, then deny). The first resolution wins; a later one is
  HTTP 409. Approve can replace the tool args. Resume replays the tool output.
- `ai.decision` and `fx.decide` run one provider request for every question.
  `how` is `auto`, `reviewed`, or `abstained`. `audited` is a flag on an auto
  value, not a `how`. Review and `onUncertain: "abstain"` are exclusive. A
  review parks with no default timeout. An HTTP trigger cannot review.
  Autonomy comes only from `oke-decisions.lock.json` next to the app config.
  `oke decide promote` fetches the operator candidate. `oke eval --certify`
  builds a certificate from the seed file and does not run prompt evals.
  The OpenRouter decisions endpoint is alpha on the provider side.
- Drift is one flag per decision. Promote and recertify clear only that decision. The monitor emits the decisions that failed. Console reads that flag.
- `oke decide labels <name> --export` writes reviewed labels as seed JSONL for the caller's tenant, grouped by review id. Only declared `in` fields are copied. Secret and redacted fields are masked when the label is written. The command prints that the file contains production data.
- App MCP on `:6535` lists agent runs (`oke.ai.runs.list`, `oke.ai.runs.get` with the follow events), pending approvals (`oke.ai.approvals.list`), and decisions (`oke.decisions.list`: state, pending count, certificate metrics, drift). The scopes match the traces tools: one of `mcp:ai:read` or `mcp:decisions:read`, or `console:runs:read`. The token's tenant is the default. Listing another tenant, or every tenant, requires `console:*` or `mcp:*`. Run args, trail, approval args, decision inputs, and follow events mask PII and redacted secrets the same way traces do. There is no resolve or promote tool.

#### Docs

- `fx.run(..., { stream: true })` streams each model turn when the driver implements `stream`. `mock`, `anthropic`, and `openai-compatible` emit text deltas and tool-call argument deltas. `bedrock` and `vertex` stay reserved. The assembled turn is journaled, so a durable replay does not call the model. The default `threadId` is a unique id.
- `GET /agent/runs/:runId/events` resumes with `Last-Event-ID` under every gate on the Flow and the starting principal. An operator may follow. No gate runtime denies a gated run. An approval interrupt does not end the follow. The log lives on the journal driver, keyed by the agent run id. The header stores the agent and, for a nested run, `parentRunId`. The lease holder is the only writer. Past 5,000 rows, deltas stop and one `oke.events.truncated` event is stored. Structural events, interrupts, and the terminal frames stay. The scheduler deletes finished logs after 24 hours and closes an unfinished run after 7 days.
- A failed `fetch.preconnect` is ignored. `anthropic` and `openai-compatible` share that guard.
- `okengine/client/agent` follows a run with `Last-Event-ID`, and `approve` / `deny` retry `JournalLeaseBusy` and surface `Conflict`. `okengine/client-react` exports `useAgentRun`. Neither module is on the `okengine/client` graph.
- `ai.decision` score levels and a whole question held in a same-file const are checked at compile time. An unresolved name fails the build.
- Prompts document `repair: 1`: the follow-up counts toward `maxCostPerCall` and is its own journal entry.
- Agents document tool approval: `approval`, `gate`, `timeout`, and `durable: true`.
- Decisions name the experimental limits: a promoted lockfile applies on restart,
  one app-wide drift flag, compile-time checks that miss variables, and about 122
  error-free labels per threshold at δ = 0.1.
- Decisions document the full loop: a real review gate, emit-then-decide, the `$` result,
  the learning → candidate → certified → suspended lifecycle, Console review, and
  `oke eval --certify` / `oke decide promote`.
- Decisions and agent events match the lockfile root, per-question abstain, the operator
  resolve route, the label counts, and a stream that ends with `[DONE]`.
- The MCP page lists `oke.ai.runs.list`, `oke.ai.runs.get`, `oke.ai.approvals.list`, and `oke.decisions.list`, and says resolve and promote stay human. Skills mentions the AI section of `AGENTS.md`.

#### Console — Flows & traces

- The trace sheet header shows the run id and, when the trace was called
  from another run, the parent id. Each id copies. Previous and next step
  through the current list from the open trace (filters included). Overview
  scrolls that row into view. Observability steps the newest-first buffer.
- Trace Request and Response Fields expand objects and arrays into nested
  fields. A collapsed row shows a short preview (`id: ENG-12`, `5 items`)
  instead of the raw JSON string. Array bodies use indexed rows.
- HTTP traces show the rest of the message beside the body: query, request
  headers, status, and response headers. Credential headers (`authorization`,
  `cookie`, `set-cookie`, token and secret names) are stored as `[redacted]`.
  Runs recorded before this change still show the body only. Console Call API
  invokes record the same frame (method, path, query, `accept` /
  `content-type`, and the response status) even though they do not arrive as
  a socket request.
- HTTP traces show who sent the request under the method line: device,
  platform, and browser or API client, with a version when the user-agent
  has one (`Chrome 131`, `curl 8.7`). Expanding the strip lists the client
  IP and the raw user-agent. A Console Call API invoke is labeled Console.
  Runs recorded before the stamp still show only the headers they stored.
- Flows has a Decisions link and a review queue at `/flows/decisions`. Each decision is `learning`, `candidate ready`, `certified`, or `suspended` from its own drift flag and the lockfile. A candidate row shows fit metrics and `oke decide promote <name>`. The queue shows age. The resolve form accepts only declared options and levels. An unanswered boolean is invalid. An audit row submits `labelOnly`. A second resolve is Conflict. A lease collision waits for `Retry-After`. Label and drift write failures are listed. The sidebar stays six modules.
- Ask, decide, and agent call rows in a trace link to the AI runs view or the decision. An `fx.run` or nested agent call that carries an agent run id opens that run. A row without an id still searches by name.

#### Console — Observability

- Observability has an AI tab. Agent runs show agent, status, stop reason (including error), steps, cost, tokens, thread id, and start. The detail shows the tool trail, the approver, denials, repair attempts, and child runs via `parentRunId`. Follow reads `GET /agent/runs/:runId/events` and resumes with `Last-Event-ID`. The agent and parent run id are on the follow-log header. When the in-memory ledger is on the app runtime, the trail is the journal approval step.
- The same tab lists pending tool approvals: agent, tool, args, age, gate, and tenant. Approve accepts optional edited JSON args. Deny takes a reason. The first resolve wins (`Conflict`). A held lease returns `JournalLeaseBusy` and `Retry-After`. The run detail links to the queue.

#### Dev, Keel & create-oke

- `AGENTS.md`, the `oke` skill, and the create-oke `AGENTS.md` state the AI rules: `fx.ask` / `fx.run` / `fx.decide`, durable tool approval, the follow stream, and lockfile autonomy. The certify command is `oke eval --certify`.
- When `OKE_CONSOLE_PROXY` is set, the Console dev server sends `/agent` to that kernel. `oke dev` still sends follow to the app on `:6530`.
- `dev:console` loads the kernel from source. Vite's config bundle was making Bun `import.meta.dir` point at a temp chunk, so the parked approval could not boot.

#### Console — Units & Call API

- Flows folders can be pinned. The count stays at the end of the row. Hover
  reveals a pin after the folder name, and a pinned folder keeps that pin.
  Pinning lifts the unit to the top of its trigger band and stays in this
  browser.

### ♻️ Changed

#### Dev, Keel & create-oke

- Turborepo runs the workspace tasks. `bun run typecheck` still checks the framework, the Console, create-oke, and Keel, now in parallel. Builds, lint, format check, and the framework test suite cache locally. Dev servers stay uncached. Package tags keep the docs site and the Keel example from being imported by the library or the CLI.
- `oke dev` reloads `oke-decisions.lock.json` when the file changes. Production reads the lockfile once, at boot.

#### Runtime

- Browser JSON page colors the status, latency, cache, and auth marks, and the
  request verb (GET green, POST sky, PUT amber, PATCH violet, DELETE rose).
  Params, Path, Body, Headers, Auth, and Cookies each carry a colored icon.
  Fields, JSON, Auth, and Headers on the strips do too.
- Browser JSON page puts Params, Path, Body, Headers, Auth, and Cookies above
  the route list. Cookies sits after Auth. Routes stays pinned to the bottom of
  the Request rail, and its header ends with a control that collapses the list
  downward.
- Browser JSON page opens the response as fields: status, response headers,
  and a body that expands objects and arrays. A collapsed row shows a short
  preview (`id: ENG-12`, `5 items`). Fields and JSON sit on the response header.
  JSON swaps only the body; status and response headers stay.
  Credential response headers render as `[redacted]`.
- `fx.run` accepts `{ messages }` (user, assistant, and tool turns) as well as one
  `message`. Passing both throws. Thread storage stays in the app.
- `fx.run(agent, input, { stream: true })` and tool-using `fx.ask(..., { stream: true })`
  yield AG-UI events. Pipe them through `fx.json.stream`. Parse with
  `okengine/client/agent` (not the core client). Subagent notices are `CUSTOM`.
- `fx.run` reports `stopReason`: `completed`, `max_steps`, `budget`, `denied`,
  `aborted`, or `error`. Hitting `maxSteps` is not a normal completion. `denied` is
  set only when a deny ends the run. A thrown tool is `error` and still rejects.
- `fx.run` stops when `budget.maxCostPerRun` is reached and returns the partial
  result. A tool-less `fx.ask` still throws `AiBudgetExceededError` at `maxCostPerCall`.
- Kernel edge gzip is 13590 bytes (was 13289). Stored-row SSE ids are read on
  the response encoder. The 17 kB cap is unchanged. Client gzip stays 5218.
- Kernel edge gzip is 13289 bytes (was 13132). The `decide` effect kind and SQL
  pool / replica binding sit on the edge graph. The 17 kB cap is unchanged.
  Client gzip stays 5218.
- Repeated identical `fx.ask` calls outside a durable run reach the model. Replay
  stays on that run's journal. Console keeps the newest 500 ask journal entries
  and agent runs.
- Primary-key `upsert()` on postgres and pglite is one `INSERT … ON CONFLICT`.
  An update still records the row before and after. A match on any other column,
  and the memory driver, still reads and then writes.

#### Console — Flows & traces

- Long traces group the waterfall and event list by kind and resource. A run
  with hundreds of repeated sends and writes shows one lane per operation,
  with every occurrence on that timeline, instead of one empty track per
  effect. Shorter runs still list each effect. Expanding a lane opens the
  individual events.

#### Dev, Keel & create-oke

- Default `store.kv` image is Dragonfly 2.0
  (`docker.dragonflydb.io/dragonflydb/dragonfly:v2.0.0`, was `redis:8-alpine`).
  Driver id stays `redis`. Pin `redis:8-alpine` to keep Redis Open Source.
  The recipe sets `memlock: -1` and does not pass `--maxmemory-policy`.

#### Console — Units & Call API

- Call API is a full-height rail on the right of the flow contract. The
  contract keeps the main pane. Drag the split to resize the rail. The
  contract header ends with the same collapse control as the flows tree.

### 🐛 Fixed

#### Runtime

- A streamed `fx.run` resumes a parked tool approval. The ask is ledgered when the run id is known, and the tool steps stay on the journal so replay runs the tool.
- A stored agent event that fails once is retried. The first failure is still recorded on the run, and the stream ends.
- `journal:runs` on `effects.writes` does not open a store. Unknown, other, and none client facts stay off the trace request card.
- Memory SQL accepts `CREATE INDEX IF NOT EXISTS`, so identity tables can be ensured on the in-process driver.
- HTTP cold start no longer evaluates `fx`, boot, or the decision modules. Those load on first use, and `okengine/http` rejects a static `fx` import. The follow log slot stays a tiny module so the AI runtime and the approval route share one log.
- A failed agent-event append does not consume a seq. It retries once. If it still fails, the next stored row is `oke.events.gap`.
- A sweep claim expires after 30 seconds on the memory, file, and Postgres event stores, so another instance can close a run whose sweeper stopped.
- Postgres truncation looks at `event_type` and `event_name`, not a `LIKE` over the payload.

#### Console — Units & Call API

- Call API query and body fields drop a column when the rail is too narrow
  for a name and its type hint. The last column sits flush with the right edge.

#### Console — Store

- Store → Performance creates `pg_stat_statements` with the initial oke SQL
  (`oke db push` and the first SQL session). A missing view is no longer
  reported as an unsupported driver. Preload is still required. Memory, PGlite,
  and Cockroach still say telemetry is unavailable.
- Store → Performance no longer prints `[object Object]` when Postgres throws a
  plain object. A missing `pg_stat_statements` relation stays createable. Memory,
  PGlite, and Cockroach still say telemetry is unavailable, and the sentence
  names the driver.

#### Console — Flows & traces

- The flows page links to Decisions.

#### Runtime

- A failed agent-event append is recorded on the run and does not stop the stream. The stream still ends with a terminal frame and `data: [DONE]`. Resuming a parked run re-reads the highest seq, including when the same process opens it again. Past the cap, a new process keeps the truncation marker and does not store more deltas. One scheduler claims the close of an abandoned run. The file journal is single-process and is not for large logs.
- Live agent SSE frames for stored rows send `id:` as that row's seq, so `useAgentRun` does not repeat text after an approval.
- Agent run events append in emit order on one queue per run. A repeated seq is an error. Followers read `seq` greater than the last id. The file journal appends one JSONL file per run. `flow.retry` keeps the agent run id. `useAgentRun` follows a run once; approve and deny do not open another follow, and text is not replayed.
- `openai-compatible` streams send `response_format` the same way `complete` does. A tool error's `RUN_FINISHED` keeps the run's `threadId`.
- Decision label export groups rows that have no review id by decision, non-secret input, reviewer, and time. A file journal copies a legacy `*` drift flag onto every declared decision. The journal review record masks secret and redacted fields; the reviewer still sees the other input.
- Browser JSON page replays a direct visit that came back `401` when a Bearer, Basic, or API key is already stored. The address-bar load cannot send that secret; the replay uses the same headers as Send, once per credential set, so a rejected token stays on screen.
- A streamed agent approval inside a durable Flow ends the run as `sleeping` with its wake time. The interrupt frame and `data: [DONE]` go out first. Resume stores the agent result on that run. A tool error puts its message on `RUN_FINISHED.result.error`. `AiDurableRequiredError` ends the stream with `RUN_ERROR` and `data: [DONE]`.
- OpenRouter resolves `typesafe/jev-1.13` to `typesafe/jev-1.13-20260917`. A score answer's `probabilities` are keyed by index, and `legend` names each index. Those indexes map onto the declared levels.
- Browser JSON page Auth keeps the token, password, and API key value when the
  Auth row closes. A refresh or a closed tab still drops those secrets.
- The compiler writes `autonomy` (`maxError`, `audit`, `risk`) and `evals` onto `manifest.ai.decisions`. `oke eval --certify` loads the app entry, then writes `oke-decisions.lock.json` under `OKE_ROOT_DIR` (the same root as `oke decide promote`).
- Two decision resolves take the journal lease and compare-and-swap the review. The first writer wins. The other gets `JournalLeaseBusy`. A candidate is stored on the journal driver, so another instance can serve it after a restart.
- Abstain drops only the uncertain questions. A certain question in the same call stays `auto`. A reviewer may submit `none_of_these`; the Flow receives that value.
- An approval interrupt and a tool error close the agent stream with the final frame and `data: [DONE]`.
- A decision label keeps the time it was written. A failed label write stays on the
  trace and the decisions page, and the next write still runs. Postgres matches a
  null tenant with `IS NOT DISTINCT FROM`. An older drift table gains `certified_at`
  when the store opens.
- A Bearer API key created in Console verifies on the app. `oke dev` stores one
  `OKE_AUTH_SECRET` in `.env.local` and gives it to Console and the app, and
  `gate.auth` uses that value instead of minting a different secret per process.
  An `oke_` secret missing from memory reloads `oke_api_keys` before the 401.
  Access refresh reads that table too, so Calls updates after the request.
  Keel turns on `gate.auth` with `http: false` so member gates accept that key.
- Learn-then-Test certifies a threshold only when the error count is low under
  `maxError`. Choice and score candidates read the stored label distribution.
  The postgres label store throws if it cannot open or query, and candidate and
  drift jobs read labels at run time. One failed label insert does not drop the
  next write. A drift flag stores the certificate time it was raised against; a
  newer lockfile certificate ignores it. Boot fails when decisions are declared
  and `rootDir` / `OKE_ROOT_DIR` is unset. `review: someVar` compiles to the
  gate's declared name. Choice options must be an object literal.
- `fx.decide` reads the provider key through the non-journaling secret path, so a replay
  sees a rotated key and the journal does not store it. Learn-then-Test uses a fixed
  threshold grid and a Bonferroni exact binomial test. Audit drift counts only labels for
  the pinned model since the certificate. Labels and the drift flag live on the journal
  driver, created only when the app declares decisions. The lockfile loads from the app
  root. `oke eval --certify` uses the app provider and pins the resolved model version.
  An operator resolves every tenant; a tenant reviewer sees only their own. `Retry-After`
  above 60 seconds takes the outage path.
- `fx.decide` journals the projected answer and reads the resolved review once after wake. A second call in the same run gets its own review id. `none_of_these` is not auto. A boolean value follows the calibrated probability. Pending reviews stamp `fx.tenant`. A missing provider secret is a config error, resolved through the secret capability.
- Resolving a decision checks the declared review Gate. The reviewer is the authenticated operator, and every open question must be a valid option. The tenant must match the parked row. Uncertain reviews record propensity 1; audit rows record the audit rate.
- `oke eval --certify` calls the provider, fits a calibrator per question, and keeps a threshold only when an exact binomial Learn-then-Test passes. The lockfile is loaded from the app root at boot. `oke decide promote` merges that one decision into the existing lockfile.
- Decision labels live in a tenant-scoped table at the app root. The candidate job reads every tenant. Drift is a one-sided binomial on persisted audit labels and writes one app-level suspension flag. A change emits `oke/decision/drift`.
- The decision candidate route requires an operator gate and is bound before the HTTP gate posture check. An unauthenticated request is 401 or 403.
- Decision HTTP retries only 429 and 529, and honors `Retry-After`. The breaker counts network errors, timeouts, 5xx, and 529. A 4xx request error and an abort leave it closed.
- Compiling a decision rejects more than 254 choice options, an author `none_of_these`, a score outside 2–10 levels, and a duplicate name. The review gate keeps its real name.
- Budget measurement spawns `process.execPath` instead of a `bun` binary on `PATH`.
- `drivers.store.sql` `pool.max` sizes the Bun.SQL pool. Unset stays 8. A
  different max does not reuse a pool opened at another size. `pool.min` is not
  applied. `replicas` receive read-only flows, each on its own pool at that max.
- Agent tool approval resolves under the journal lease (`get` one run, compare-and-set,
  `put`). Two instances cannot both win, and the winning write keeps the run's other
  entries. The approval id is `${runId}.${toolCallId}` (base64url). A finished approval
  is `Conflict` (HTTP 409, no retry). A held lease is `JournalLeaseBusy` (HTTP 409)
  with `Retry-After`; the client waits and retries that code only.

#### Console — Flows & traces

- The decisions page lists a failed label write with the decision, question, and
  error. The review queue is unchanged.
- HTTP traces omit the Body panel when the stored payload is empty (`{}`,
  `[]`, or nothing). Query, headers, status, and a body that has fields stay.

#### Console — Units & Call API

- A pinned Flows folder keeps its flow count at the end of the row. The pin
  sits after the folder name and no longer makes that row taller.

#### Dev, Keel & create-oke

- create-oke's minimal Docker stub escapes the Dragonfly `--maxmemory` default, so the scaffold file parses. The command still passes `${OKE_STORE_KV_MAXMEMORY:-0}`.
- `bun test` keeps Playwright specs, starter templates, examples, the site, and `*.live.test.ts` out of the default suite. A CLI `--path-ignore-patterns` flag replaces that list, so the framework script no longer passes one.
- Client gzip is one measure. `bun test` was building with `NODE_ENV=test` (~5323) while `budgets.json` recorded the production build (5194). The probe now spawns with `NODE_ENV=production`.
- `oke dev` soft reload disposes the previous app generation. Each save was
  leaving that boot's scheduler and Bun.SQL pool open, so one process held
  dozens of connections against PgDog's pool of 20. Console login and clock
  flows then waited on checkout (tens of seconds). Restart `oke dev` once
  to drop pools leaked before this fix.
- `oke dev` secret prompt keeps the masked API key on one line. Each `*` was
  sent through CLI chrome, so every character printed as its own `│` row.
  The status board also stays still while that prompt owns the cursor.

## v0.22.0 — 2026-09-24

### ✨ Added

- HTTP idempotency. A mutating call can send `Idempotency-Key`. The server claims
  it after the gate and validation, replays the stored response, and holds a
  lease while `do` runs. Rows live in `oke_idempotency` on the journal driver
  until the TTL (default 24h). The client sends one key per non-GET call and
  surfaces `Idempotent-Replayed: true` as `meta.idempotentReplayed`. The key is
  21 characters from `crypto.getRandomValues` through the okid alphabet, so a
  page on plain HTTP still sends one. If `crypto` is missing, the call sends
  no key and runs once.
- Client gzip budget is **6 kB** (was 5 kB). The growth is the idempotency
  feature, not waste: measured client gzip is 5194, which was over 90% of 5120.
- Effect inference follows a project helper whose parameter is named `fx`, and
  a same-function `fx.store` chain alias. `liveQuery` and `applySearchEmbedCdc`
  record their effects as package intrinsics. The shorter starter's link flows
  stamp the SQL, KV, and signal effects those helpers perform.
- Vault `audit.sink: "webhook"` POSTs each operation as secret-free JSON to
  `vault.audit.webhookUrl`. `oke vault audit` (list, verify, purge) stays on
  the SQL hash chain and refuses `stdout` / `webhook`.
- `otp({ mode: "provider" })` exposes `POST /auth/otp/resend` for the same SMS
  number. The provider issues a new code; `resendCooldownMs` applies. Another
  channel is rejected.
- Absolute budget samples that can still double and stay under their cap
  (cold start, and console initial load while it sits this far under 700 kB)
  fail CI at 2× the last committed value. The 75 ms cold-start cap stays.
  The probe keeps the best of five rounds and confirms a failure once, so
  one noisy run does not fail the build.
- The `okengine/http` static import graph fails CI when `zod` or the
  hybrid-search runtime is included. Forbidden modules live in one list,
  so the next heavy module is a single entry.
- Agent skill `oke-perf` — before a release, measure budgets, flag drift
  the gates still allow, bisect to the commit, and fix it with a lazy
  import, `createDebouncedRunner`, or a memo (`/oke-perf`).

### 💥 Breaking Changes

- With `retry` configured, a call retries when it is GET/QUERY or it carries an
  idempotency key (automatic on every non-GET call). `idempotencyKey: false`
  runs once unless that call passes `{ retry: true }`. A `409 IdempotencyInProgress`
  waits for `Retry-After` and retries within those attempts.
- `createTestApp` enforces Manifest tokens. Inline tests that are not an app
  pass `capability: "open"`. App suites pick the tokens up from the project
  root.
- Code that renames, destructures, or lets `fx` (or a chain alias) escape
  fails extract with **OKE1900**. Name the parameter `fx` and keep chain
  aliases in the same function. An explicit `effects` block must include
  every effect inference can see. It may add keys. It no longer replaces
  the inferred set.
- Store RLS emit calls `pgTable.withRLS` whenever `rls: true`. After upgrading,
  a command without a policy returns zero rows, with no error, and there is no
  runtime warning. Shorter adds an open SELECT policy in the same change.

### ♻️ Changed

#### Runtime

- Dependency refresh: Console and tooling patches and minors (`zod` `^4.6.5`,
  TanStack Query `^5.103.2`, Router `^1.170.39`, oxlint `^1.85.0`, motion
  `^13.4.2`, and the matching CodeMirror, DuckDB, and Happy DOM releases).
  Drizzle `rc5` moves to `1.0.0-rc.5-5935859` for both orm and kit. The SQL
  condition compiler accepts the new `and()` / `or()` wrappers (`"(("`,
  `") and ("`).
- `fx.fetch`, Meilisearch, and remote Vault HTTP abort with the ambient
  `fx.signal` (`fx.race` / `fx.all`). An effect that has not started throws
  `AbortError`. SQL, Redis, and an in-flight sently Channel send still finish.

#### Dev, Keel & create-oke

- Compose pins: Mailpit `v1.31.2`, PgDog `v0.1.59`, Meilisearch `v1.54`.
  A Meilisearch minor can need a dump and restore. create-oke, templates, and
  Keel follow the same zod / DuckDB / `@clack/prompts` bumps, and the same
  Drizzle `rc5` hash.
- okengine and create-oke are licensed under Apache-2.0.

#### Docs

- Docs site dependencies: `next` `16.3.6`, fumadocs `16.15.13` (core and
  `@fumadocs/base-ui` paired), `fumadocs-mdx` `15.4.3`, `lucide-react` `^1.48.0`.
  Tenancy and Reference sidebar icons use `Building` and `BookBookmark`
  (`Building2` and `BookMarked` left the Lucide icon map). Recipe and
  configuration examples use the new Mailpit, PgDog, and Meilisearch pins.
- Landing hero rail no longer shows the client gzip cell — cold start and
  routing p99 stay; package size stays in budgets / CI, not the stage strip.
- [Routing](/docs/understand/routing) moved from Flow into Understand
  (Architecture → Routing → Try it).

### 🐛 Fixed

#### Runtime

- Typecheck stays green on current Bun `fetch` (`preconnect`) and stricter
  `AstNode` narrowing in effect inference, vault audit tests, the idempotency
  client test, and OTP provider resend.
- Scaffold tests expect `@duckdb/node-api` `^1.5.5-r.5`. The competitor-name
  gate matches the router peer on a word boundary so `Honored` / `canHonor` are
  not hits. The JSR dry-run uses an installed Deno binary when one is on
  `PATH`, so the npm wrapper does not stall downloading its own.

#### Docs

- README quick start puts the health contract on `http.get({ out: HealthOut })`,
  matching the create-oke starter. `out` stays on the exposure; the Flow is `do`.

## v0.21.1 — 2026-09-22

### ✨ Added

#### Docs

- Agent skill `oke-discord` — Discord release announcement copy from
  `changelog.md` (`/oke-discord`). Scaffold a new app, not upgrade; changelog
  URL is `https://oke.omqkhafi.dev/changelog/{major}.{minor}`.

### ♻️ Changed

#### Runtime

- Kernel edge and client runtime bundles are smaller. AoT route codegen, SQL
  store handles, concurrency helpers, the `okid` options encoder, and OKE
  cause/fix text load on first use. `okid()`, `OKE_ERRORS` cause/fix,
  `compileRoute`, and `createClient` return the same results.
- Ambiguous `api.live` errors no longer list every matching flow. They still
  say to pass `via: "unit.flow"`.

- `@tanstack/react-virtual` is a Console build dependency. Vite inlines it into
  the prebuilt SPA, so consumer installs no longer pull it.

### 🔥 Removed

#### Runtime

- `drizzle-seed` — unused devDependency and optional peer.

### 🐛 Fixed

#### Runtime

- HTTP cold start no longer evaluates Zod or hybrid SQL search while importing
  `okengine/http`. The client route descriptor loads on `GET /_oke/client.json`,
  and BM25/LSH search loads on the first `search()`.

#### Dev, Keel & create-oke

- `oke dev` regenerates `oke-client.d.ts` only when a flow or schema file
  changes, and a burst of saves produces one regen. Unchanged schema objects
  keep their printed type string.
- A burst of saves runs one Manifest extract. `oke dev` was re-extracting the
  whole tree on every filesystem event.

## v0.21.0 — 2026-09-17

### ✨ Added

#### Runtime

- Built-in `fx.fail` helpers (`notFound`, `forbidden`, `conflict`, `foreignKey`,
  `unauthorized`, `rateLimited`, `serviceUnavailable`, `database`, `internal`)
  are always on — no `errors: { NotFound }` bag required. Domain codes
  (`OutOfStock`, `FlightFull`, keel `Duplicate`) still go on `errors:`.
- `okengine/client/explain` — `match` / `matchError` / `explain` collapse unknown
  flow and transport errors into a UX kind (`auth`, `missing`, `invalid`, …).
  Dispatch: named code → kind arm → required `_`. `match` takes the whole
  `{ data, error }` envelope (`ok` + those arms). `ValidationError` issues type
  as `{ message, path }[]` (`explain.fields` for forms).
- `fx.store` SQL unique / FK / NOT NULL / CHECK / invalid / too_long /
  out_of_range / connection failures become typed `fail` values (same family
  as `ValidationError`). Serialization / deadlock / lock-busy (`40001` /
  `40P01` / `55P03`, SQLite BUSY) stay thrown so `flow.retry` can run, then
  `ServiceUnavailable`. Redis connection / `CLUSTERDOWN` / `READONLY` map to
  `ServiceUnavailable`; `BUSY` / `TRYAGAIN` follow the same retry-then-503
  path. `WRONGTYPE` stays `InternalError`. Files `fs` / `s3` `AccessDenied`
  and path-escape keys map to `Forbidden`; `SlowDown` / `EBUSY` follow
  retry-then-503; `NoSuchBucket` / `ENOSPC` are `ServiceUnavailable`.
- Boot fatals print cause + fix (`formatFatalError`). `VaultBootError` is
  **OKE1510**. No TTY stack unless `OKE_DEBUG=1`. Request-line chips include
  `error.code` (`409 Conflict`).

#### Docs

- Site header adds a Discord square before npm (blurple tile, invite
  `https://discord.gg/j2hkZZbnp`), matching npm’s flush square cell and
  Clyde glyph height to the npm “n”, including the mobile menu.
- Flow / HTTP / Store / Errors / Vault / Try It document always-on helpers,
  honest 404/409/503 tables, SQL / KV / files auto-fail, and the OKE1510 TTY dump.
- Errors reference catalogs `fx.fail` helpers, always-on vs domain `errors:`,
  HTTP statuses, and SQL / KV / files store auto-map.
- Calling documents `match` / `matchError` / `explain` (kind arms, required `_`,
  dispatch order) and JSON `NotFound` vs a plain-text router 404. Errors smallest
  example uses `match`.

### 💥 Breaking Changes

#### Runtime

- Built-in HTTP statuses: `NotFound` **404** (was 400), `Conflict` /
  `ForeignKey` **409**, `AuthRateLimited` **429** (was 400),
  `ServiceUnavailable` **503**. Domain codes stay **400**. Router miss remains
  plain-text `404`.
- SQL unique violations are `Conflict` **409**, not `500 InternalError`.
- `InternalError` uses the catalog message only — it no longer copies the
  thrown `Error.message`.
- Typed client `ContractErrors` always includes built-in codes; a declared
  key still wins (shorter `{ code }` tightening).
- `store.resource` no longer stamps Manifest `errors: { NotFound }` by default.

### ♻️ Changed

#### Runtime

- Export gzip regression baselines refreshed in `budgets.json` after always-on
  `fx.fail` helpers, store SQL/KV/files auto-map, and i18n catalog strings
  (kernel edge 16.99 kB and client 4.99 kB still under the 17 kB / 5 kB
  absolute caps).

#### Docs

- Try It is a first-app walkthrough: scaffold file map, `GET` / `POST /users`
  in one routes file, persist, then Signal + Channel, then split files /
  `http.resource` and short Gate · Clock · Vault · AI explainers.
- Try It Create explains why Bun ≥ 1.4.2 and Docker Compose (host app,
  production-shaped data plane) and links the install pages.
- Try It puts **The files** before First HTTP — roles (Flow, Store, root,
  boot), not the blank tree as the only layout.
- Try It HTTP contracts can live in the router file or in `shapes.ts`.
- Try It First HTTP explains the `{ data, error }` envelope (success vs
  `ValidationError` / `fx.fail`).
- Try It First HTTP explains `.public()` — required posture, open with no session.
- Try It First Signal declares in `src/signals/`, binds a worker in
  `src/flows/workers/`, and emits from create (`{ key }` for `once`).
  Code samples on the page focus the lines that change; earlier context
  dims.

#### Dev, Keel & create-oke

- Compose default RustFS pin: `1.0.0-rc.5` → `1.0.0` (stable, no `v` prefix).
- create-oke shorter and examples/keel use `fail.notFound` / `fail.forbidden` /
  `fail.conflict` helpers. Keel drops redundant `errors: { NotFound }` bags
  and keeps domain `Duplicate` / `Unavailable`. Shorter keeps `{ code }`
  tightening on NotFound / Forbidden / Conflict.

### 🐛 Fixed

#### Runtime

- Untriggered RPC flows (`POST /_oke/...`) returning unhandled throws now
  serialize to 500 `InternalError` (or store auto-mapped failure) instead of
  empty `204 No Content`.
- `fx.call()` and `app.call()` rethrow unhandled exceptions across flow
  boundaries instead of returning `undefined`.

#### Client

- `TransportError` runtime instances now consistently populate `error.message`
  matching `error.data.message`. The type requires `message` (same string as
  `data.message`).
- SSE handshake failure decoding prioritizes top-level `error.message` while
  preserving fallback to `error.data.message` and `error.code`.
- Typed client `ContractErrors` treats a missing `errors` bag as the built-in
  map — a phantom `Record<string, unknown>` no longer wipes `NotFound.id`.
- `match` success `ok` data is the success type, not `O | null`.

#### Docs

- Calling / Errors document `TransportError.message === error.data.message`.
  Flow / fx note that `fx.call` / `app.call` rethrow unhandled throws (not
  silent `undefined`).

## v0.20.0 — 2026-09-15

### ✨ Added

#### Dev, Keel & create-oke

- create-oke ships a **blank** starter (`-t blank`) — Docker-first empty app with
  `main.health` and Store/Vault wiring (no Notes domain).
  Scaffold rewrites `oke({ name })`, the welcome `app:` field, and seed `name`
  to the project name (same for Shorter).
- create-oke ships a **shorter** starter (`-t shorter`) — URL shortener with
  email/password auth, owner checks, public `GET /:code` 302, and a Reach
  click digest (`clock.daily` + email).

#### Docs

- HTTP Response Envelopes documents returning a raw `Response` as the
  exception for `302` + `Location`.

### 💥 Breaking Changes

#### Dev, Keel & create-oke

- The `.adopt()` barrel is `src/flows/index.ts` (`import "@/flows"`). `oke dev` /
  `oke build` still regenerate it; leftover `src/flows/generated.ts` is removed
  on write. Change `import "@/flows/generated"` to `import "@/flows"`.
- create-oke no longer ships the Notes `standard` and `advanced` starters.
  Use `-t blank` (default, empty app) or `-t shorter` (URL shortener).

### ♻️ Changed

#### Runtime

- Channel bodies live on `.template({ catalog })` for every medium (email, SMS,
  WhatsApp, push). `oke({ channel.catalog })` and plugin `.channelCatalog()`
  remain overlays. OTP, magic-link, and two-factor copy ride the template
  declaration.
- When an exposure declares `out`, success values are projected onto that schema.
  `fx.json.create(row)`, `return row`, and `fx.json.withQuery(rows, input)`
  map Date timestamps and temporal epoch-ms (`*At` / `*_at` / `at`, e.g.
  `fx.clock.now()`) to ISO-8601 and strip extra columns — no DTO mapper.
- SQL insert/update/upsert **and WHERE binds** coerce parseable ISO datetime
  strings and epoch-ms (`fx.clock.now()`) to `Date` for `timestamp` / `date`
  columns, so HTTP `in` fields like `expiresAt: z.iso.datetime()` and
  `lte(col, fx.clock.now())` pass through without `new Date(...)`.

#### Dev, Keel & create-oke

- Domain schema declare auto-resolves: `schema.ts` (single file) if
  present, else `src/db/schema/index.ts` (folder). `schema.decl.ts` still
  resolves. `db.declare` overrides. Shorter and Keel use the folder only.
  Generated emit is `src/db/drizzle/` (one file per table + `index.ts`).
  `oke dev` watches `src/db/schema/*.ts`.
- create-oke starters no longer ship a Vite `web/` SPA — backend + Console only.
  Add your own frontend when you need one.
- shorter starter README documents the URL-shortener architecture (HTTP map,
  insert-only RLS, KV redirect, Reach digest).
- shorter starter link `in` / `out` contracts are plain Zod (`z.object` +
  `z.iso.datetime()` on the wire) — not `drizzle-orm/zod`. Store insert
  coerces ISO / epoch-ms onto timestamp columns, so `links.create` passes
  `input.expiresAt` through.
- shorter starter `link-created` / `link-clicked` subscribers live in
  `links/signals.ts` next to the declarations (not `on-created.ts` /
  `on-clicked.ts`). `oke dev` / `oke build` still lift `on()` exports from
  `signals.ts` onto the unit.
- shorter starter `links.create` stamps `id` / `createdAt` from `fx.id` /
  `fx.clock.now()` (epoch-ms; store coerces for SQL), passes `expiresAt`
  from `in` as ISO, omits nullable `archivedAt`, and returns
  `fx.json.create(row)`. List / get / archive return store rows; `out: LinkOut`
  projects timestamps (Date or epoch-ms).
- shorter starter `links/_shared.ts` holds owner lookup, short-code mint,
  302, KV warming, and `publicShortUrl` (`oke build` skips `_` files).
  Expire / reach stay inline with a few comments.
- shorter starter exports carry TSDocs (error shapes, schema, seed,
  locales, `App`).
- shorter starter public `GET /:code` uses `gate.all(gate.public, ip rate)`
  (`linksRedirect`, 300/min) instead of a bare `.public()`.
- shorter starter `main` unit puts `HealthOut` / `RootOut` in `shapes.ts`
  (same contract file as `links`), and drops the empty `signals.ts`.
- blank starter `main` unit matches that pattern (`HealthOut` / `RootOut` in
  `shapes.ts`, typed health `out`, no empty `signals.ts`).
- shorter starter element wiring lives under `src/core/` (`store.ts`,
  `gate.ts`, `vault.ts`, `email.ts`, `ai.ts`) with `src/core/index.ts` as
  the barrel (`import "@/core"`). `oke ai setup` fills `src/core/ai.ts`.
- shorter starter `oke({ secrets })` takes `APP_VAULT` (same name as blank).
- shorter starter `shapes.ts` is HTTP/Zod contracts only; lookups, mint,
  KV, 302, and `publicShortUrl` live in `_shared.ts`. List/report use SQL
  `orderBy`; Reach loads owners with `inArray`; expire archives past
  `expiresAt` in one SQL `UPDATE` (`lte` + `fx.clock.now()`) and only loops
  to drop KV keys; public SQL fallback is the inverse (`isNull(archivedAt)`
  and `expiresAt` null or `gt` now). Seed `createdAt` is ISO (store coerces).
  `mail.template({ catalog })` supplies `link-created` / `reach-digest`
  subject/body.

- Keel Channel templates carry per-locale `catalog` bodies (no JSON-fallback
  subjects).

#### Docs

- SQL docs declare both layouts: single-file `schema.ts` (blank) and folder
  `schema/` (shorter / Keel), both imported as `@/db/schema`. `schema.ts` wins
  when both exist. Generated emit is `src/db/drizzle/` (one file per table).
- Vault overview names shorter contracts in `src/core/vault.ts`.
- Channel docs put `{{field}}` bodies on `.template({ catalog })` for email,
  SMS, WhatsApp, and push. `oke({ channel.catalog })` is documented as an
  overlay. Plugin API `.channelCatalog()` matches.
- Routing, Channel, Clock, CLI, Try It, and the homepage match create-oke
  `blank` / `shorter` (`links` tree, `signals.ts`, no Notes / `standard`).
- Routing skip-list: `on()` consumers in `signals.ts` still join the unit
  (`api.links.onCreated` over RPC).
- HTTP `out` projects store rows: `fx.json.create(row)` / `return row` /
  `fx.json.withQuery(rows, input)` (Date → ISO-8601). Documented on Flow,
  HTTP, Store, SQL, and fx.
- Clock and SQL docs: pass `fx.clock.now()` into `timestamp` columns as-is
  for insert, update, **and WHERE** — store coerces epoch-ms / ISO to `Date`.

### 🐛 Fixed

#### Runtime

- File / memory / postgres CronStore reconcile is an atomic read-modify-write,
  so a second instance cannot clobber a live leader lease and double-fire a due
  tick.

- Edge LinearRouter prefers static paths over an earlier `/:param`, so
  `GET /health` is not swallowed by `GET /:code` (`okengine/http` default).

- `okengine/client-react` no longer pulls the server realtime binder into Vite
  SPAs. Importing `Can` crashed the page on
  `node:async_hooks`. The mutation-id header now lives in a Node-free module.

## v0.19.9 — 2026-09-14

### 🐛 Fixed

#### Dev, Keel & create-oke

- `oke dev` prompts for Vault boot gaps again when the app calls `oke()` at
  module load (Keel / `OPENROUTER_API_KEY`). The probe now reads
  `app.$options.secrets` — the same list boot uses — instead of the drained
  `secretRegistry`. A failed app-child boot exits immediately instead of
  waiting 30s under `bun --hot`.
- Keel `prepare` on Windows uses a directory junction (absolute target) instead
  of a symlink that needs Developer Mode (`EPERM` / `-4048`). Scripts invoke the
  checkout CLI (`bun ../../src/cli/index.ts`) so PowerShell cannot pick a global
  `oke` that then fails with `Cannot find package 'zod'`.

## v0.19.8 — 2026-09-14

### 🐛 Fixed

- `oke dev` recovers when Postgres rejects `oke` after you delete and recreate
  the project folder at the same path. Compose volumes keep the first init
  password; a new `.env.local` does not. Dev now reuses `~/.oke/stacks/<id>.env`
  and, on `password authentication failed`, resets that project's volumes once.

## v0.19.7 — 2026-09-14

### 🐛 Fixed

- create-oke no longer deletes a newly created project when you press Ctrl+C
  during `bun install` or `bun run dev`. That wipe often failed mid-tree on
  Windows (`EBUSY`) and left an empty or half-deleted folder. Cancel still
  removes an unfinished folder if you interrupt before scaffold finishes.

## v0.19.6 — 2026-09-14

### 🐛 Fixed

- Console on Windows served the "Shell assets not built" fallback at `:6533`
  even when `ui-next/dist` was present. SPA lookup used `file://` URL
  `.pathname` (`/C:/…`) instead of a filesystem path.

### ♻️ Changed

#### Docs

- CLI troubleshooting covers Console "Shell assets not built" on Windows.

## v0.19.5 — 2026-09-14

### ♻️ Changed

#### Dev, Keel & create-oke

- Starters run the CLI through `bunx --bun oke` (`bun run dev` / `bun run test`)
  so Windows PowerShell does not need a local `oke` on PATH. Next-steps, README,
  and `AGENTS.md` show `bun run dev` / `bunx oke`. Scaffolded `.vscode/settings.json`
  prepends `node_modules/.bin` in integrated terminals.

#### Docs

- Try It and CLI Quick start use `bun run dev`. CLI troubleshooting covers
  Windows `oke` not found and Compose **OKE1020**.

### 🐛 Fixed

#### Runtime

- Manifest extract skips `node_modules` / `.git` as path segments after POSIX
  normalize, so Windows `node_modules\…` is not parsed. Scanning those trees
  threw during extract and Docker-first `oke dev` hard-failed **OKE1020** on
  `main.health`. Failed extract is now part of the OKE1020 cause (not only a
  suppressible `oke boot:` warn). `oke dev` writes the parent Manifest to a
  temp file and the app child boots with it (`OKE_MANIFEST_PATH`).
- `src/flows/generated.ts` replace falls back to write+unlink when `rename`
  cannot overwrite on Windows.

## v0.19.4 — 2026-09-12

### ✨ Added

#### Runtime

- Nameless Signal / Clock consumers fail **OKE1072** at `oke()` construction
  and extract (`A {kind} flow on "{trigger}" has no name.`). Same posture as
  **OKE1045** for HTTP: nameless `flow({ do })` is allowed until the file-tree
  stamp, then construction fails. Cause names the trigger; the fix points at
  `flow("…")` or a `src/flows/<unit>/` export.

### 💥 Breaking Changes

- Nameless `flow({ do })` no longer inherits a Signal or Clock trigger name.
  Flow names must be explicit `flow("…")` or tree-derived `unit.export`.
  `oke()` / extract throw **OKE1072**. Payload type inheritance from the Signal
  schema is unchanged.

### ♻️ Changed

#### Dev, Keel & create-oke

- Stop tracking `src/console/ui-next/dist/` in git. The Console SPA still
  ships in the npm/JSR tarball via `prepack` / `scripts/publish.ts`. Local
  create-oke `file:` staging builds the SPA when the folder is missing.
- create-oke Signal / Clock consumers pass an explicit Flow name:
  `on(noteCreated, flow("notes.onCreated", { do }))` and
  `on(digestClock, flow("notes.digest", { do }))`. HTTP tree files stay
  nameless `flow({ do })`.

#### Runtime

- Export gzip regression baselines refreshed in `budgets.json` after
  OKE1072 / explicit Signal-Clock names (kernel edge 16.98 kB and client
  4.96 kB still under the 17 kB / 5 kB absolute caps).
- **OKE1070** now only fires for genuinely colliding names (two explicit
  `flow("…")` strings or two tree exports that stamp the same `unit.export`).
  Two nameless consumers no longer collide by inheriting the same trigger name
  — they fail **OKE1072** first.

#### Docs

- Signal **Inline or named export** and **Flow name** (explicit vs tree) are
  gone. Signal stays named-export only: export the const, bind with
  `on(handle, flow("explicit.name", { do }))`. Clock **Inline or named export**
  is back: write `clock.every(…)` inside `on()` for a single consumer, or export
  the const when several Flows share one schedule. Both Clock styles still
  require `flow("name", { do })` (**OKE1072**). Tree `unit.export` stays on
  Routing for HTTP. OKE1070 / OKE1072 troubleshooting remains.

### 🐛 Fixed

#### Runtime

- Extract no longer stamps a nameless Signal / Clock consumer from a bare
  `export const` outside `src/flows/<unit>/` (e.g. `inbound.ts` or
  `src/signals/inbound.ts`). That path now fails **OKE1072**, matching `oke()`
  and the documented tree-stamp contract.

## v0.19.3 — 2026-09-12

### ✨ Added

#### Runtime

- Duplicate `signal.once` consumers fail **OKE1071** at `oke()` construction
  and extract when two or more **different** Flow names bind the same once
  signal. `signal.broadcast` / `signal.live` stay unrestricted. Cause names
  both Flows and the signal; the fix points at `signal.broadcast` vs a
  single Flow (replicas of one Flow are still one `on()` in source).

### 💥 Breaking Changes

- Two different Flows bound to the same `signal.once` no longer race
  silently. `oke()` / extract throw **OKE1071**. Use `signal.broadcast` when
  every Flow should receive a copy, or bind a single Flow.

### ♻️ Changed

#### Docs

- CDC consumers docs add **Bare or enriched** (Style / When table, Bare vs
  Enriched worked examples, same-object honesty) to match Signal / Clock
  **Inline or named export**.
- Signal and Clock **Inline or named export** now include complete Inline vs
  Named worked examples — one-file `on(signal.once / clock.every, flow({ do }))`
  versus an exported handle — matching CDC **Bare or enriched**.
- Signal and Clock **Flow name** documents inherit vs explicit vs tree
  (`flow({ do })` takes the trigger name only with no unit folder; `flow("…")`
  and `src/flows/<unit>/` `unit.export` overwrite; collision is **OKE1070**).
- Signal **Smallest Example** presents declare / bind / emit as independent
  uses of one shared handle — not a numbered sequence. Same framing on
  Once, Broadcast, Live, and Consumers.
- Signal **Competing consumers** documents `signal.once` as a work queue:
  three differently-named Flows, one emit, exactly one race winner — and
  names `signal.broadcast` as the fix when every Flow should get a copy.
  Two different Flows on one `once` signal fail **OKE1071**.

### 🐛 Fixed

#### Runtime

- Extract **OKE1071** throws a plain `Error` (code plus `signal.broadcast` fix)
  instead of `OkeError`, so `okengine/compiler` stays off the kernel error
  and i18n graph. `oke()` still throws the full `OkeError`.

## v0.19.2 — 2026-09-12

### ✨ Added

#### Runtime

- Inline `on(signal.once(…), flow)` / `on(clock.every(…), flow)` now stamp
  Manifest `flow.trigger` the same as a named const binding.
- Nameless `flow({ do })` inherits a named Signal or Clock trigger name.
  Explicit `flow("…")` and file-tree `unit.export` still win.
- `fx.emit(handle, payload)` type-checks `payload` when `handle` is
  `SignalDecl<T>`. A string name stays `unknown` (runtime `schema` still
  applies).
- Duplicate Flow names fail **OKE1070** at construction (and extract), matching
  HTTP / live / MCP duplicate-registration posture.
- CDC `do` input (`CdcPayload`) always includes `table`, `action`
  (`"created"` / `"updated"` / `"deleted"` from before/after presence), and
  `id` (the table's declared primary-key value). Destructure only
  `{ before, after }` when that's all you need.

### 💥 Breaking Changes

- Two Flows that share a name no longer last-write-wins. `oke()` throws
  **OKE1070**; extract hard-fails the same collision.

### ♻️ Changed

#### Docs

- `fx.id()` docs and JSDoc now say **OKID**, aligned with `okengine/okid` and the
  fx / OKID reference cross-links.
- Signal, Clock, Consumers, Routing, Errors, and fx docs cover inline
  `on(signal.* / clock.*, flow)`, name inheritance, typed `fx.emit(handle)`,
  and **OKE1070**.
- Clock examples across docs, Keel, and create-oke advanced prefer named helpers
  (`clock.every` / `daily` / `weekly`); bare `clock(name, opts)` stays valid and is
  called out where the generic form is deliberate.
- CDC consumers docs show both `{ before, after }` and the enriched
  `{ table, action, id }` form; the audit-log example uses the enriched fields.
- Scaffold `AGENTS.md` and the oke-docs skeleton link to The Architecture.
- Dropped all permanent redirects from `site/next.config.ts`.
- Site `headerGeometry` home assertion matches the centered full-bleed hero (no
  left-pane `lg:w-[44%]` on the homepage).

## v0.19.1 — 2026-09-11

### ✨ Added

#### Docs

- Homepage hero gains a prism backdrop (`PrismBackdrop`, ogl WebGL, adapted
  from React Bits — see `site/NOTICE`): a desaturated light cone masked away
  from the copy, capped at 1.25× device pixel ratio, suspended offscreen, and
  frozen on one frame under `prefers-reduced-motion`. The cone is tinted by the
  element the walk is on — `--oke-el-*` resolved to sRGB and eased into the
  shader — so pinning the `.gate(…)` line turns the whole hero Gate emerald.

### ♻️ Changed

#### Docs

- Homepage hero law chip is just `on(Trigger) → Effects` (drops the muted
  "the one law" label beside the formula). The trailing arrow stays hidden
  until hover, then fades and slides in.
- Homepage hero CTA row matches heights: both actions are `h-10`, same
  horizontal padding and `text-sm`, stretched on `sm+` instead of centered
  at unequal intrinsic sizes.
- Homepage hero is one composed surface instead of a bare headline: chip,
  two-count headline with a spring settle, the positioning line, and two ways
  in (**Read the architecture** plus a copyable `bunx create-oke@latest`).
  Below it, one merged stage frame joins the live `create.ts` fx walk to the
  eight-element lattice — same beat, hover a line or a slab to pin it — over a
  shared foot rail carrying the lit effect on the left and the CI-measured
  `budgets.json` facts (cold start, client runtime, routing p99) plus
  `Bun ≥ 1.4.2 · MIT · v…` on the right. The walk is `hidden lg:flex`; below
  `lg` the lattice carries the stage.
- Homepage hero walk is real TypeScript: one create Flow through all eight
  elements (`fx.ask` / `fx.send` join the starter `create.ts` calls), tokenised
  at build time by the same Shiki themes as the handbook code blocks
  (`loadHeroCodeLines`, `site/lib/hero-code.ts`), keeps its indentation, and
  dims by opacity so the lit beat still reads in syntax colour. The stage frame
  grows with it — `max-w-7xl`, a 26 rem walk column, and 13 px code.

- Features eight-element cards match shipped API kinds: **Flow**
  `http · signal · cron · cdc`; **Clock** `cron · every · sleep · now` (TTL
  is Store KV, not Clock); **Vault** drops aspirational `fp`; **AI**
  `model · prompt · embed · agent` (not `noPii` / `RAG` kinds); **Channel**
  `whatsapp` label; **Gate** `policy · scope · rate · public`. Descriptions
  and zoo Clock concern `every` (was `TTL`) stay aligned.
- **Understand is now one page: The Architecture** (`/docs/understand/the-architecture`). Merges The Problem, The Model, The Vocabulary, and The Anatomy into a single narrative — drift → one rule → eight elements → five-piece Flow anatomy — with the teaching figures placed where they prove the claim (`SixSystemsDrift`, `FlowShape`, `Features`, `FlowTriggers`). Pain-first hook, "what OKE is — and isn't" positioning block, then/now timeline table, single next step (Try It). Old URLs redirect. Try It stays separate.
- Homepage restacks around a Farm-style 2×2 deck (Flow simulator, live `fx` walk, typed `createClient`, `oke dev` terminal) plus a Cloudflare-style measured claim strip from `budgets.json` and a tabbed starter stage (`create.ts` / `on-created.ts` / client). Hero stays the 44/56 split with the lattice; Install lives in the deck instead of a late ship band.
- Homepage drops the late “Measured, not marketed” budgets band
  (`BudgetsGraph`, proof strip, built-with / works-with). Four hard caps
  stay in the hero claim strip from `budgets.json`.
- Homepage hero removes the redundant "Backend" pill from the hero trust strip, keeping TypeScript and the release version badge.
- Homepage is hero-only: a single centered column — copy first, lattice below
  (law chip, two-count headline, then the eight slabs); the headline is set
  large (`5xl → 7xl`) with a wider measure so it reads as the page's single
  statement. The hero fills the viewport (`100svh` minus the nav) with the
  column vertically centered. claim strip,
  deck bands, code stage, collapse diagram, surfaces, elements, and ship CTA
  are removed from `/`. The hero copy is stripped to essentials: no kicker
  (the chip says it), no TypeScript/version pills, and the lattice caption
  is one centered line (element, what it replaces, docs link).
- Homepage hero tagline leads with the programming model: define behavior
  once, then OKE derives the runtime, client, Console, and infrastructure.

### 🐛 Fixed

#### Runtime

- Hybrid search LSH recall: query-time candidate retrieval ranked stored
  K=64 SimHash packs by Hamming distance (`bit_count` of XOR, `ORDER BY`
  then oversample `LIMIT`) instead of equality against the exact bucket plus
  Hamming-1 neighbors. Write/query hashing was already identical; the probe
  never reached true neighbors (typical distance ~5–16 bits), which is why
  G17 precision@10 collapsed to ~0. Hamming-1 equality is no longer the
  candidate set. See `src/bench/REPORT.md` G17 for before/after numbers.

#### Docs

- Homepage hero CTAs share a fixed `h-10`, matched 1px borders
  (transparent on the primary), and `leading-none` so **Read the
  architecture** and the copyable `bunx create-oke@latest` sit at the
  same height (was 40px vs 39px from `text-sm` / `text-xs` line boxes).
- Homepage code stage keys each Shiki pane before passing the array to the
  client tabs — clears the React “unique key” warning on `/`.
- Docs MCP tools and tests resolve `understand/the-architecture` after the
  Understand section consolidation (was stale `understand/the-problem`).
- **Try It** lives at `/docs/understand/try-it` (after The Anatomy). The old
  `/docs/ai/try-it` URL redirects. Sidebar no longer splices it out of AI
  Resources.
- Store Search G17 table and LSH retrieval copy match Hamming-rank query
  (was Hamming-1 / near-zero P@10).
- Element pages still showed invoke contracts on `flow()` after the v0.19.0
  move. Examples now put `in` / `out` / `errors` on `http.*` / `call()`.
- Removed unpublished `site/content/_archive/get-started-legacy`.

## v0.19.0 — 2026-09-10

Pre-1.0 minor for deliberate breakages since v0.18.5: exposure-owned invoke
contracts, Signal declaration reshape, and the full OKE error-code renumber —
plus Realtime, built-in hybrid search (G17 measured), OAuth / MCP authorization,
external-call tracing, and the AI provider registry. Scan by area below.

### ✨ Added

#### Runtime

- **`call(name, options)`** — call-only Flow sugar with invoke contract on the same bag
  (`in` / `out` / `errors` / `breaking` + `do` + runtime). Exported from `okengine` and
  `okengine/http`.
- **`BoundaryContract`** — shared `{ in?, out?, errors?, breaking? }` on HTTP verb bags and
  `mcp.tool(name, bag)`.
- **OKE1605 `CHANNEL_SCHEMA`** — `fx.send` rejects template `data` that fails the template's
  Standard Schema (parity with Signal emit **OKE1250**).

#### Console — Flows & traces

- Trace waterfall marks egress effects with a dashed outline when
  `EffectEntry.external` is present; tooltips and event rows show host /
  provider / `third-party` vs `infrastructure`.

#### Runtime

- **`EffectEntry.external`** — optional `{ host, provider?, kind?: "third-party" | "infrastructure" }`
  on ledger entries when an effect left the process. Driver-reported (Channel failover,
  AI complete/embed, Store network facets); never hostname-guessed at the ledger layer.
  In-process drivers (PGlite, mock AI, console Channel) omit the field.
- **`fx.fetch(url, init?)`** — first-class outbound HTTP through `fx` (EffectKind `"fetch"`,
  Manifest `effects.fetches` host refs, dry-run stub, `UNDECLARED_FETCH` / OKE1008). Always
  stamps `external: { host, kind: "third-party" }`. Compose with `fx.step` / `fx.retry` like
  other irreversible effects.
- Browser JSON page: **Request** rail leveled to Console Call API dock IA —
  Routes fill the top as primary nav; Params · Body · Cookies · Headers · Path
  sit in a docked **Request** strip (Reset · **Send**). Body supports **Form**
  (`application/x-www-form-urlencoded`) or **JSON** (`application/json`) with
  live syntax highlight (same key/string/number colors as the response view) and
  pretty-print on blur; Send posts when the body is set (or the selected route
  method allows a body). Route leaf clicks only select the target (method /
  path); the response view updates on **Send**. One Send persists option edits
  and refetches; per-section Apply removed. Path chapter hides until a
  parameterized route is selected. Header shows the handled-request auth mark
  beside status, latency, and cache. Collapsed thin label is **Request**.
- **`createClient({ auth })` → `api.auth`** — session options on `createClient` attach
  `AuthClient` (merged over the `auth` unit Flows). `createAuthClient` + `bind` remains the
  escape hatch. Thin `createServerClient` + `tokenFromRequestCookies` for SSR.
- **UI authorize DX** — `api.auth.authorize({ all | any })`, React `Can` / `Cannot` /
  `useAuthorize`, `forbiddenScopes` helper. Gate on Flows remains real authz.
- **Binary responses** — per-call `{ response: "blob" | "arrayBuffer" }` on Flow invokes.
- **CSRF soft-require** — when `gate.auth.cookies.enabled`, prod refuses boot without the
  `csrf` plugin; dev/test warn. `csrf` exported from `okengine/plugins`.
- **Client auth level-up** (`okengine/client/auth`): `createAuthClient` with secure-by-default
  `mode: "bearer" | "cookie"`, memory persist (optional `sessionStorage` / loud `localStorage`),
  `signIn.*` / `signUp.*` / `completeChallenge` / `signOut`→`auth.revoke`, UI-only `hasScope` /
  `can`, tenancy header helpers, denial narrowers, and `memorySession.subscribe` /
  `persistSession`. Cookie mode refuses Storage dual-store and warns unless `csrfConfigured`.
- **`auth.me` enrichment** — returns `scopes`, `tenantId`, `apiKeyId`, optional `sessionFresh`
  for UI chrome (Gate on Flows remains real authz).
- **Typed JSON streams** — `flow({ stream: true })` stamps `$routes.stream`; `createClient`
  yields `AsyncIterable` for non-live SSE (`fx.json.stream`). Shared `sse.ts` pump.
- **Honest ambient client** — `GET /_oke/client.json` emits type strings + live/stream stamps;
  `oke client add` writes `oke-client.d.ts` **and** `oke-client.routes.ts`.
- Transport: `credentials`, AbortSignal / timeout via `AbortSignal`, raw `BodyInit` /
  `FormData` / `Blob` bodies. `useLiveQuery` accepts `listPath` to derive `/live`.
- JSR exports `./client/auth` and `./client-react`; optional `react` peerDependency.

#### Dev, Keel & create-oke

- create-oke Notes starters ship `src/vault.ts` with stack + app
  `vault.secret` / `vault.config` contracts (`NOTES_VAULT`) and pass them to
  `oke({ secrets })`, so Console Vault lists DATABASE_URL, SMTP, Redis, files,
  console secret, and cleartext configs — values still resolve from `.env.local`,
  process env, `oke vault set`, or `dev:` / `vault.fromDocker` fallbacks.
  `oke ai setup` prefers `src/vault.ts` (and inserts into `NOTES_VAULT`) when
  wiring provider API keys.
- **Advanced starter** — cookie `gate.auth`, `csrf` + `cors` + `passkey`, web
  `createClient({ auth: { mode: "cookie" } })` + `<Can>` chrome demo.
- `oke dev` asks once to run `oke db seed` when a seed module exists and
  `.oke/state.json` has not recorded that seed identity (TTY only). Successful
  `oke db seed` (including live **`s`**) marks the identity so the prompt does
  not repeat.
- `oke dev` prompts one-by-one for Vault boot gaps (same set as
  `VaultBootError`) and writes values into `.env.local` before the app starts.

#### Docs

- `fx` reference documents `fx.fetch`, `effects.fetches`, and driver-reported
  `EffectEntry.external` (third-party vs infrastructure) on traces.
- Errors reference lists **OKE1008** (`UNDECLARED_FETCH`) and **OKE1009**
  (`UNDECLARED_EMBED`); the undeclared-effect Callout covers 1001–1009.
- Vault overview notes create-oke Notes `src/vault.ts` contracts +
  `oke({ secrets: NOTES_VAULT })` so Console lists secrets and configs while
  values stay in `.env.local` / built-in vault / `oke vault set`.
- CLI / Vault / Store seeding docs cover first-boot seed confirm and interactive
  Vault gap fill; OpenRouter recipe notes create-oke / `oke ai setup` write the
  API token to `.env.local` + `vault.secret`, and `oke dev` asks when still missing.
- Client Auth / Calling / React / CSRF / ClientLoop updated for `createClient({ auth })`,
  `authorize` / `Can`, binary downloads, CSRF soft-require, and SSR cookie helper.
- Client Auth handbook rewritten for `createAuthClient` (secure defaults, methods, UI-only
  scopes). Calling / React / plugins notes updated for routes module, streams, and auth DX.
- New **04 Client** handbook group after Extend (Reference → **05**, AI Resources →
  **06**): Overview, Calling, Auth, Live, React at
  [`HTTP`](/docs/elements/flow/http) page depth; permanent redirect from
  `/docs/reference/client` → `/docs/client`; hub Cards + llms index + sidebar icons;
  Client folder unwrapped flat under `04 CLIENT` (same as Understand / Reference).
  Examples use a commerce domain (bookings, orders, shipments, inbox) instead of
  health / notes scaffolding; `createClient` base URLs use `vault.env` from
  `okengine/vault` (`PUBLIC_API_URL`) — subpath imports, not the root barrel.
- Elevated [`Reference`](/docs/reference) to [`HTTP`](/docs/elements/flow/http) page
  depth: created missing [`CLI`](/docs/reference/cli) and
  [`Security`](/docs/reference/security) (Host/Origin/`allowedHosts`, planes, MCP
  posture); upgraded fx / Errors / Environment Variables / Configuration skeleton
  (one rule, Steps, Troubleshooting, Next); aligned hub Cards + `meta.json` +
  llms index order.
- Elevated [`AI`](/docs/elements/ai) (overview, Models, Prompts, Agents, MCP) to
  [`HTTP`](/docs/elements/flow/http) page depth: Smallest Example + Progressive
  Patterns, Declaration / `fx` tables, teaching figures (`AiBlocks`,
  `AiGuardrails`, `AiPiiEgress`), per-environment drivers, and Troubleshooting
  with verbatim errors (OKE1005, `AiSchemaValidationError`, budgets, PII build
  gate). Corrects invented surfaces (`ai.prompt`, `template:`, agent
  `instructions` / top-level `maxCostPerRun` / `in`/`out`, MCP at
  `:6530/api/mcp`) to real APIs (`model.prompt`, `budget.maxCostPerRun`,
  `fx.ask` / `fx.run`, `mcp.tool` on `:6535/mcp`, `ai.mcpServer` allowlists).
- AI teaching figures raised to GatePipeline quality: `AiGuardrails` (scenario
  strip, status pips, footer holds “Checking guardrails…” until outcome),
  `AiPiiEgress` (full ask → check → verdict phase strip + packet gate + footer),
  `AiBlocks` (accurate openrouter bind, `out` validate, Flow tool names,
  maxSteps halt pips).
- Elevated [`Channel`](/docs/elements/channel) (overview, Email, SMS, WhatsApp, Push,
  Receipts) to [`HTTP`](/docs/elements/flow/http) page depth: Smallest Example +
  Progressive Patterns, Declaration / `fx.send` tables, `ChannelPhysics` teaching
  figure, per-environment drivers, and Troubleshooting with verbatim boot / OTP
  errors. Corrects invented surfaces (`channel.email("name", { subject, body })`,
  `fx.sendWebPush`, `fx.channel.getReceipt`, `oke_receipts`, Twilio / SES driver
  ids) to real APIs (`channel.email().template`, catalogs, `fx.send` /
  `sendOtp` / `verifyOtp` / `deliverOtp`). Splits WhatsApp into its own page;
  documents push drivers as boot-manual (`openFcmChannel` / `openWebPushChannel`).
- Elevated [`Vault`](/docs/elements/vault) (overview, Secrets, Config, Key Rotation)
  to [`HTTP`](/docs/elements/flow/http) page depth: Smallest Example + Progressive
  Patterns, Declaration / Options / `fx.vault` tables, resolution chain + Redacted
  teaching figures (`VaultResolution`, `VaultRedacted`), per-environment drivers,
  `vault.env` helpers, version vs master-key rotate, CLI reference, and
  Troubleshooting with verbatim `VaultBootError` / seal / backend errors. Corrects
  invented surfaces (`vault.rotation`, config `default:`) to real APIs
  (`fx.vault.rotate`, `dev:`).
- Vault teaching figures raised to GatePipeline quality: `VaultResolution` (contract
  strip, status pips, footer holds “Resolving…” until outcome), `VaultRedacted`
  (full phase strip + substring scrub), new `VaultRotate` contrast (version DEK vs
  master KEK) on Key Rotation.
- Elevated [`Gate`](/docs/elements/gate) (overview, Authentication, Authorization,
  RLS, Rate Limits, Tenancy) to [`HTTP`](/docs/elements/flow/http) page depth:
  Evaluation Order + denial envelopes, Sessions & Cookies / API Keys accordions,
  Module:Action permissions, Gate→SQL identity stamp (`oke.gate` / `oke.user` /
  `oke.has_scope` / `oke.tenant`), per-strategy rate tabs, Resolution Sources,
  Store RLS helpers, and Troubleshooting with verbatim `GateBootError` / i18n
  messages. Sidebar: Auth → Authorization → RLS → Rate Limits → Tenancy.
- `GatePipeline` teaching figure: footer stays on “Evaluating chain…” until the
  final beat (no premature “Every gate passed” / “Denied”); status pips mark
  pending · pass · deny · skipped across the left-to-right walk.
- Elevated [`Clock · Durable Sleep`](/docs/elements/clock/sleep) to HTTP-trigger
  docs depth: curl in Smallest Example, Sleep Reference + duration units, Park
  Physics, With Steps tabs (checkpoint / HTTP body + sleep / Signal consumer),
  Nested Calls, Wake Early, Non-durable & Tests (`createTimeTravel`, journal
  drivers), and expanded Troubleshooting (`JournalLeaseBusy`, orphan scan,
  unknown durations, nested sleeper).
- Elevated [`Clock · Schedules`](/docs/elements/clock/schedules) to HTTP-trigger
  docs depth: Helper Reference, Timezone Resolution, Binding & Input, per-helper
  tabs (`daily` / `hourly` / `weekly` / `monthly` / `cron` / `every`), Per-tenant
  - Leader Lock detailed sections, Store Lifecycle & Console accordions (status,
    Console actions, DST, effective vs declared), and expanded Troubleshooting
    (`cron at`, paused rows).
- Clock schedules + intervals docs merged into one
  [`/docs/elements/clock/schedules`](/docs/elements/clock/schedules) page
  (helpers, `every`, per-tenant, catch-up, DST); overview teaching figure
  shows `clock.every` / `clock.daily` + zone from `oke({ clock })`.
- Elevated Clock element docs (`/docs/elements/clock`) to HTTP / Store depth:
  overview + Schedules / Intervals / Durable Sleep with Smallest Example,
  Progressive Patterns, options tables, teaching figures (`ClockSchedules`,
  `ClockCatchUp`, `ClockSleep`), real APIs (`timezone`, `clock.perTenant`,
  `fx.clock.sleep(label, duration)`), catch-up `"one"`, leader locks, and
  Troubleshooting. Removes invented surfaces (`tz`, one-arg sleep, jitter on
  `clock()`).
- Store element docs (`/docs/elements/store`) rewritten to the HTTP / Search
  page bar: overview + SQL / KV / Files with Smallest Example, Progressive
  Patterns, reference tables, teaching figures (`StoreFacets`, `StoreKvTtl`,
  `StoreFilesVariants`, `StoreSeeding`), real `fx.store(decl)` APIs, and
  Troubleshooting. Removes invented surfaces (`fx.store.kv`, `presignPut`,
  `transform`, Drizzle `.query` on the handle).
- Elevated [`Store · KV`](/docs/elements/store/kv) to HTTP-trigger docs depth:
  response envelope in Smallest Example, method tabs (`get` / `set` /
  `delete` / `list` / `ttlMs`), Namespaces, Durable Namespaces accordions,
  TTL Physics, Tenant Scoping (OKE1810), key-prefix / effects layers, and
  expanded Troubleshooting (`SCAN`, invented `incr` / `setNx`).
- Elevated [`Store · Files`](/docs/elements/store/files) to HTTP-trigger docs
  depth: response envelope in Smallest Example, blob-op tabs (`put` / `get` /
  `delete` / `list`), Object Keys, putImage / Image Pipeline accordions
  (variant naming, decode guards, encode fallback), drivers + S3 env notes,
  and expanded Troubleshooting (`Invalid object key`, missing image source,
  single-encode variant rule).
- Elevated [`Store · Search`](/docs/elements/store/search) to HTTP-trigger docs
  depth: Declaring Columns / Running Search tabs, Fusion + Backfill
  accordions, dedicated Rerank + Requirements, corrected `meta.engine` vs
  `fusedBy` honesty, and expanded Troubleshooting (`lsh` without fusion).
- OKID reference documents `prefix` / `OKID_MAX_PREFIX_LENGTH` and the
  prefix + sortable composition.
- Consolidated local-inference docs into OpenRouter + Models (BYO
  `openai-compatible`); removed the standalone Local AI / Ollama recipe pages.
  Added OpenRouter recipe recommending `openrouter/free`; rewrote Models docs
  (Verified providers / Limited compatibility).
- OpenRouter recipe documents router aliases (`openrouter/free`, `auto`,
  `pareto-code`, `fusion`, `bodybuilder`, `~…-latest`) with OKE `ai.model`
  examples and links to OpenRouter’s router guides.
- create-oke template `.env.example` / `core.ts` AI notes and Keel example
  `src/core/ai.ts` document registry cloud (`openrouter`) vs self-host
  `openai-compatible` + explicit `baseUrl`.
- Docs sidebar OpenRouter recipe uses the official OpenRouter glyph from
  [openrouter.ai/brand](https://openrouter.ai/brand) instead of Lucide Globe.

#### Dev, Keel & create-oke

- Notes starters (`standard` / `advanced`) declare `.searchable()` on `title` /
  `body`. When `oke ai setup` / create-oke picks an embed model, setup stamps
  bare `body.embed()` plus `oke({ store: { search: { embed: { model: embedModel, dims: 768 } } } })`
  (distinct from the index-facet `ai.embed("docs", …)` pipeline).

### 💥 Breaking Changes

#### Runtime

- **Invoke contracts leave `flow()`** — `in` / `out` / `errors` / `breaking` are authored on the
  exposure, not on `flow()`. Use `http.post({ in, out, errors })` (or `http.get("/path", { … })`),
  `call("unit.export", { in, out, do, … })` for call-only work, and
  `mcp.tool("name", { in, out, errors })` for MCP. Signal / Channel keep emit `schema`
  (Channel `schema` is enforced at `fx.send` as **OKE1605** / `CHANNEL_SCHEMA`). Manifest still
  stores flat `flows.*.in/out/errors/breaking` as a projection. `flow()` throws if those keys
  are passed.

#### Docs

- Flow / HTTP / Consumers / Signal / errors reference updated for exposure-owned invoke
  contracts vs emit `schema`, plus `call()` call-only sugar.

- **OKE error codes renumbered into domain ranges** (full break; no legacy carve-out).
  Every framework code is reassigned under: Kernel `1000–1099` · Store `1100–1199` ·
  Signal `1200–1299` · Clock `1300–1399` · Gate `1400–1499` · Vault `1500–1599` ·
  Channel `1600–1699` · AI `1700–1799` · MCP+Tenancy `1800–1899` · Compiler `1900–1999`.
  Definitions now carry a `domain` field; registry tests enforce uniqueness **and**
  range-correctness, discovering lazy `errors-*.ts` chunks automatically (no hand-maintained
  `LAZY_DEFS` list). Historical `## v…` changelog text still cites pre-renumber numbers.

  **OKE1020 changed meaning:** before this renumber it was `UNDECLARED_EMBED`; after this
  renumber it is `NO_EFFECTS_DECLARED`. Anyone matching or bookmarking “OKE1020” without a
  key name must re-check — embed is now **OKE1009**.

  | Key                       | Old  | New  | Domain      |
  | ------------------------- | ---- | ---- | ----------- |
  | `UNDECLARED_READ`         | 1001 | 1001 | kernel      |
  | `UNDECLARED_WRITE`        | 1002 | 1002 | kernel      |
  | `UNDECLARED_EMIT`         | 1003 | 1003 | kernel      |
  | `UNDECLARED_SEND`         | 1004 | 1004 | kernel      |
  | `UNDECLARED_ASK`          | 1005 | 1005 | kernel      |
  | `UNDECLARED_SECRET`       | 1006 | 1006 | kernel      |
  | `UNDECLARED_CALL`         | 1007 | 1007 | kernel      |
  | `UNDECLARED_FETCH`        | 1019 | 1008 | kernel      |
  | `UNDECLARED_EMBED`        | 1020 | 1009 | kernel      |
  | `NO_EFFECTS_DECLARED`     | 1008 | 1020 | kernel      |
  | `ADOPT_BARREL_STALE`      | 1009 | 1030 | kernel      |
  | `HTTP_PATH_UNRESOLVED`    | 1010 | 1040 | kernel      |
  | `HTTP_ROUTE_DUPLICATE`    | 1011 | 1041 | kernel      |
  | `HTTP_FLOW_UNNAMED`       | 1012 | 1045 | kernel      |
  | `LIVE_EXPOSURE_DUPLICATE` | 1013 | 1050 | kernel      |
  | `MCP_TOOL_DUPLICATE`      | 1018 | 1060 | kernel      |
  | `DOMAIN_SCHEMA_MISSING`   | 1101 | 1110 | store       |
  | `LIVE_RESUME_GAP`         | 1014 | 1210 | signal      |
  | `ORPHAN_EMIT`             | 1042 | 1240 | signal      |
  | `SIGNAL_SCHEMA`           | 1043 | 1250 | signal      |
  | `TENANT_REQUIRED`         | 1015 | 1810 | mcp_tenancy |
  | `TENANT_NOT_MEMBER`       | 1016 | 1820 | mcp_tenancy |
  | `TENANT_UNKNOWN_SCOPE`    | 1017 | 1830 | mcp_tenancy |

- `UNDECLARED_EMBED` no longer shares a number with `TENANT_REQUIRED` (tenant codes moved to
  **OKE1810–1830**; embed is **OKE1009**).
- **`flow()` invoke contracts** — `in` / `out` / `errors` / `breaking` must live on the
  exposure (`http.*(…)`, `call(…)`, `mcp.tool(…)`). Passing them to `flow()` throws at
  definition time. Call-only flows use `call(name, { in, out, do, … })` (exported from
  `okengine` and `okengine/http`).

### ♻️ Changed

#### Runtime

- Export gzip regression baselines refreshed in `budgets.json` after the
  dependency refresh (kernel edge 16.98 kB and client 4.96 kB still under
  the 17 kB / 5 kB absolute caps).
- Dependency refresh: React `^19.3.0`, zod `^4.6.1`, Vite `^8.3.0`, oxc
  `^0.149.0`, oxlint `^1.82.0`, oxfmt `^0.67.0`, `@clack/prompts` `^1.8.0`
  (`oke docker clean` narrows 1.8 cancel symbols), plus Console patches
  (TanStack Router/Virtual, happy-dom, Hugeicons). Drizzle stays on
  intentional `1.0.0-rc.5-*` (npm `latest` is still `0.x`).
- Kernel edge gzip budget is **17 kB** (was 16 kB). Measured ~17.0 kB after
  hybrid-search embed effects, signal surface growth, and `fx.fetch` /
  `EffectEntry.external` (fetch body lazy-loaded off the edge profile).
  AGENTS.md / `KERNEL_EDGE_BUDGET_BYTES` aligned.
- Store-only `oke()` lazy-loads the browser JSON page (`json-code-block`) on
  `app.fetch` so graphs that never serve HTTP do not pin the traces-language
  HTML/CSS chunk (~65 kB → ~51 kB gzip).
- `fx.fetch` host parsing + dry-run stub live in a lazy `fx-fetch` chunk so
  cold edge / Store-only graphs that never call outbound HTTP avoid that code.
- `createClient({ auth })` `api.auth` Proxy implements `has` so
  `"me" in api.auth` (and other unit Flow checks) match get semantics.
- Dependency refresh (2026-09-05): Console / tooling minors + patches (`zod`
  `^4.5.4`, TanStack Query/Router/Form, Vite `^8.2.2`, Playwright `^1.63.0`,
  oxlint / oxfmt / `oxc-parser` `^0.148.0`, PGLite `^0.5.8`, …); majors
  `@tanstack/react-table` `^9.2.4`, `shadcn` `^4.21.0`, `shiki` `^4.4.3`.
  Drizzle stays on intentional `1.0.0-rc.5-*` (npm `latest` is still `0.x`).
- Client gzip budget raised to **5 kB** (was 4 kB) so shared SSE + stream open
  fits the measured `okengine/client` graph; AGENTS.md budget table aligned.
- create-oke Vite proxy includes `/auth` alongside `/notes`, `/health`, `/_oke`.
- Minimum Bun is ≥ 1.4.2 (`engines.bun`, CI `bun-version`, feature-gate
  error messages). `@types/bun` / `bun-types` track `"latest"`.
  Generated Dockerfiles stay on the `oven/bun:1.4` line.

#### Dev, Keel & create-oke

- create-oke and Notes templates track the same React 19.3, zod, Vite, and
  oxc bumps; Keel PGLite aligned to `^0.5.8` / pgvector `^0.0.9`.
- `bun run budgets:core` runs the kernel-edge + client gzip gates. Required after
  `src/kernel/` / `src/client/` / `src/compiler/` / `src/validation/` / `src/release/limits.ts`
  / `measure.ts` changes (agent workflow + oke-ship). Optional git hook:
  `git config core.hooksPath .githooks`.
- Keel flows, `bindCrud`, auth HTTP bindings, Console seed invoke host, and
  remaining kernel / test call sites finish the invoke-contract migration off
  `flow({ in, out, … })`.
- `oke dev` streams Docker Compose pull / create / start progress into the boot
  status lines (and live keyboard **up**) instead of a silent
  `docker compose up…` wait.
- Compose default image pins: RustFS `1.0.0-rc.5`, Mailpit `v1.31.1`, PgDog
  `v0.1.57` (Meilisearch `v1.53`, Traefik `v3.7`, nginx `1.31-alpine`,
  floating postgres/redis/caddy unchanged). No `images.ai` / local inference
  pins — AI is OpenRouter (recommended) or BYO `openai-compatible` URL.
  create-oke templates + Keel stack aligned for the non-AI pins.
- **Keel default AI** is OpenRouter · `openrouter/free` (no Compose AI
  service). `OPENROUTER_API_KEY` is a Vault contract without a `dev:` stub so
  first `oke dev` asks for it. Self-host = set `OKE_AI_URL` / `baseUrl` on
  `openai-compatible` yourself.
- create-oke / Notes starter dependency refresh (PGLite, Vite, oxc-parser,
  zod; Drizzle RC pins unchanged).
- `oke ai setup` (and create-oke AI wizard) emit real registry `provider` names
  on `ai.model` (e.g. `openrouter`, `groq`) with matching API key env vars;
  known cloud base URLs are omitted so the registry resolves them. OpenRouter
  defaults to `openrouter/free`. Menu lists verified registry providers plus
  Gemini (limited compatibility). Anthropic stays native `driverId: "anthropic"`.
- create-oke **AI setup → Recommended** (and `--yes --ai`) defaults to OpenRouter
  · `openrouter/free`. Customize / `oke ai setup` offer cloud registry providers
  plus `lmstudio` / `custom` (BYO OpenAI-compatible URL) — not local Docker engines.
- create-oke **Recommended** prompts for `OPENROUTER_API_KEY` (same as Customize
  cloud path) and writes it into `.env.local`.
- **AI Provider** select (create-oke Customize + `oke ai setup`) leads with
  OpenRouter and lists the full cloud registry set; OpenRouter **Select model**
  includes router aliases (`free` / `auto` / `pareto-code` / `fusion`).
- create-oke `engines.bun` and Notes starter GitHub Actions use Bun 1.4.2.
- PgDog Compose healthcheck polls every **2s** (was 5s) with a **2s**
  start period; compose health wait timeout raised to **90s** so cold
  Postgres + PgDog can finish before the board moves on.

#### Docs

- Site deps: fumadocs `16.15.8`, lucide `^1.44.0`, React 19.3, zod `^4.6.1`.
- Scrubbed leftover "ten exports" / "ten words" marketing: landing vocabulary
  band, docs hub Vocabulary card, and site `EXPORTS` now use "core programming
  vocabulary" and include `call` (11 names, matching `AGENTS.md`).
- CLI docs note that `oke dev` streams Compose pull / create / start progress
  into boot status lines.
- Models docs drop the incorrect `meta` registry row; Cloudflare and Meta are
  listed as omitted hosts that always need an explicit `baseUrl`.
- PgDog recipe healthcheck table matches the 2s interval / 20 retries.
- CLI docs drop the old `oke dev` TTY live-keys bar (`?`/`r`/`s`/`q`/`u`/`x`);
  quit with Ctrl+C; seed via `oke db seed` or the first-boot prompt.
- Aligned machine-facing agent surfaces with the live handbook IA: `llms-txt`
  When-to-use prose, docs MCP `oke.docs.get` examples, `AGENTS.md` authority
  table (Understand · Elements · Client · Reference · AI Resources), skills
  path maps (`oke-ship` / `oke-docs` / `oke-docs-update`), and create-oke
  scaffold ports (adds Docs MCP **6536**). Removed empty `docs/concepts/`.
- Site deps: fumadocs `16.15.7`, `framer-motion` `^13.2.0`, `cnfast` `^0.2.0`,
  lucide / zod / PostCSS aligned; recipe + configuration docs mirror the new
  RustFS / Mailpit / PgDog pins.
- HTTP docs default to pathless triggers and nameless Flows —
  `on(http.get(), flow({ do }))` — with an explicit
  [When to omit · when to pass](/docs/elements/flow/routing#when-to-omit--when-to-pass)
  table on Routing. Teaching examples across Flow, Gate, Vault, Store, Clock,
  Signal, and recipes omit path/name unless control requires them (barrels,
  `http.resource`, custom live SSE, auth plugin URLs).
- Docs sidebar **Reference** is flat under `05 REFERENCE` (no accordion group);
  the `/docs/reference` Overview landing is hidden from the nav list.
- Docs sidebar drops stage **Build**; stages renumber to Extend `03` · Operate
  `04` · Reference `05` · **AI Resources** `06` (MCP · Skills · llms.txt).
  **Try It** sits under Understand after The Anatomy; `/docs/ai` Overview is
  hidden from the nav list.
- Docs sidebar stage **Extend** is `03` again (Plugins / Providers / Recipes
  after Elements); Operate → `04`. Handbook index card group updated to match.
- Tightened [`Clock · Schedules`](/docs/elements/clock/schedules) in place (still
  three Clock pages): collapsed duplicate Helpers deep-dive into Helper Reference,
  compressed per-tenant / leader lock / Store lifecycle & Console. Nav stays
  Overview · Schedules · Durable Sleep.
- Site Next / PostCSS configs are `next.config.ts` (typed `NextConfig`) and
  `postcss.config.ts` instead of `*.mjs`.
- Moved docs sidebar stage **Extend** from `05` to `03` (Plugins / Providers /
  Recipes after Elements); Build → `04`, Operate → `05`. Handbook index card
  groups updated to match.
- Renamed Signal delivery docs to match helpers: `/docs/elements/signal/once`
  (was queues), `/broadcast` (was pubsub), `/live` (was streams). Cards,
  sidebar, and cross-links updated.
- Installation / Try it / README badges and agent contracts document Bun ≥ 1.4.2.
- Rewrote Signal element docs (`/docs/elements/signal` + Once / Broadcast /
  Live) for `signal.once` / `broadcast` / `live` (HTTP-shaped helpers):
  progressive patterns, options tables, lease / retention / drivers honesty,
  real error codes (OKE1240 · OKE1250 · OKE1210), teaching figures, and
  Troubleshooting. Corrected `deadLetter` (boolean, not a queue name) and live
  exposure via `http.live` / `api.live` (not invented EventSource paths).
- Elevated [`signal.once`](/docs/elements/signal/once) to HTTP-trigger docs
  depth: delivery / binding / emit reference, lease reclaim and ordering
  accordions, failure-reason + DLQ shapes, idempotency with `durable` +
  `fx.step`, and expanded Troubleshooting (OKE1001 · OKE1240 · OKE1250).
  Dropped inaccurate “exponential” retry wording — attempts requeue with no
  delay backoff.
- Signal · Live (`elements/signal/live`): rewritten to the HTTP page’s depth —
  three-step Smallest Example, Progressive Patterns, Options Reference, Exposure
  (filtered / custom match / live queries / uniqueness), Emit, Retention, Resume,
  Client subscription (`api.live` / `useLive`), What live is not, expanded
  Troubleshooting.
- Signal · Broadcast (`elements/signal/broadcast`): rewritten to the HTTP
  page’s depth — three-step Smallest Example, Progressive Patterns, delivery
  reference + options, Fan-out Physics, Emit and Effects, Subscribers tabs,
  Choosing Physics accordions, and expanded Troubleshooting (OKE1240 ·
  OKE1250 · retention type error · browser vs Flow consumers).
- Signal · Broadcast teaching figure (`SignalBroadcastFanout`): ambient demo
  that one emit fans an independent copy to every active subscriber while an
  offline listener misses the event (no retained tape) — peers
  `SignalOnceLease` / `SignalLiveReplay` on once / live.

### 🔥 Removed

#### Runtime

- Browser JSON page removes interactive Authentication (header key + rail
  Inherit/Custom). Handled-request auth mark in the strip remains. Re-add later
  with a clean plan.
- Dropped incorrect `meta` OpenAI-compat registry entry
  (`https://api.meta.ai/v1`). Meta’s Llama OpenAI-compat API was retired; the
  hardcoded host was never the historical Llama URL and is not a verified
  chat-completions endpoint. `provider: "meta"` without `baseUrl` now fails
  loud (same posture as Cloudflare). Removed from `oke ai setup` / create-oke
  menus.

### 🐛 Fixed

#### Runtime

- Kernel edge gzip is back under the 17 kB cap after exposure-contract landing
  (+395 B gzip over the cap). OKE1605 `CHANNEL_SCHEMA` lives in a lazy
  `errors-channel` chunk (channel runtime is not on the edge profile); `on()`
  inlines exposure-contract stamping so `boundary-contract` helpers stay off that
  graph. `lookupOkeError(1605)` still resolves.
- **`$routes` / typed client after exposure-owned contracts** — `http.*` / `mcp.tool`
  preserve the authored `{ in, out, errors }` bag type, and `on()` projects it onto
  `FlowDef` (parity with `call()`). Fixes `createClient<typeof app>` treating inputs as
  `ClientCallOpts` and dropping declared error narrowing (e.g. Notes `NotFound`).
- Shared Postgres holder `.close()` test awaits the async no-op (Bun.SQL returns
  a Promise; pool identity is unchanged).
- SqlStoreHandle surface allowlist includes `search` (hybrid SQL search).
- `oke doctor` PII ask fixture uses a third-party provider (`anthropic`) —
  `openai-compatible` is infrastructure and correctly skips the gate.
- **OKE1810** no longer collides with `UNDECLARED_EMBED` (embed is **OKE1009**).

#### Dev, Keel & create-oke

- Keel `attachments` upload/delete: restore missing `).gate(member),` closers from the
  exposure-contract migration (syntax broke `examples/keel` typecheck).
- create-oke Notes `PUBLIC_API_URL` no longer uses `dev: ""` — vault boot treats
  empty strings as gaps, so `oke dev` failed with
  `VaultBootError: PUBLIC_API_URL`. Templates now default to
  `http://127.0.0.1:6530` (same as `OKE_APP_URL`); Vite web still leaves
  `VITE_API_URL` unset for the same-origin proxy.
- create-oke Customize / Reuse no longer drops the AI API token after the wizard:
  the live `aiApply` (with `apiKey`) is applied so `.env.local` gets
  `OPENROUTER_API_KEY=…` (etc.) instead of leaving `# OPENROUTER_API_KEY=` empty.
  Reuse re-prompts for the token (prefs never store secrets). `oke ai setup` /
  create-oke also declare `vault.secret(<apiKeyEnv>)` (no `dev:` stub) so a
  missing key is a Vault gap on `oke dev` and shows in Console Vault.
- `oke dev` quit / compose teardown no longer floods the TTY with
  `ERR_POSTGRES_CONNECTION_*` / `SharedPostgresPausedError`: shared Bun.SQL
  pools pause with a fail-soft facade, and fleet scheduler heartbeats swallow
  pause / disconnect errors.
- First-boot `oke db seed` inside `oke dev` no longer leaves a dead shared
  Bun.SQL pool: journal / clock / instances `close()` on the shared client is
  a no-op (process-owned via `closeSharedPostgresClients`). Previously seed
  stop closed the cached pool, then Console reuse hit
  `PostgresError: Connection closed` and exited the session.

#### Docs

- Store Files / KV wording no longer trips the competitor-mention gate on an
  accidental peer-name substring in ordinary English (“honour” / past tense).

### 💥 Breaking Changes

#### Runtime

- Signal declarations use HTTP-shaped helpers: `signal.once(name, opts?)`,
  `signal.broadcast(name, opts?)`, and `signal.live(name, opts?)`. The callable
  `signal(name, { delivery })` form is removed. Manifest `delivery` is unchanged
  (compiler extracts it from the helper name).
- Removed the native `ollama` AI driver (`driverId: "ollama"` /
  `drivers.ai: "ollama"`). Package paths `okengine/drivers/ai-ollama` and
  `okengine/drivers/ollama` are gone. Use `openai-compatible` + your own
  `baseUrl` / `OKE_AI_URL` for any OpenAI-shaped `/v1` (including former
  Ollama / llama.cpp / vLLM / SGLang servers).
- Dropped first-class Compose / wizard support for llama.cpp, Ollama, vLLM,
  and SGLang: no Docker recipes, no `images.ai` default pin, no
  `oke ai setup --provider llama-cpp|ollama|vllm|sglang`, no `--pull` /
  Ollama detect helpers. Migration: remove `images.ai`, set
  `drivers.ai` / `ai.model` to `openai-compatible` with `OKE_AI_URL` (or a
  cloud registry provider such as OpenRouter). Leftover `images.ai` pins
  fail `recipeFor()` until removed.

#### Kernel

- Require named clock declarations instead of bare `every(interval)` trigger constructors: `on(clock.cron(...), flow)`, `on(clock.every(...), flow)`, etc.
- Require store table receivers (`db.table(handle).changed(column)` / `table.changed(...)`) for CDC triggers instead of bare `table(name, store?)`.

#### Runtime

- When `twoFactor()` is plugged and the account has 2FA enabled, email/password
  and username sign-in withhold session tokens and return
  `{ twoFactorRequired, challengeId, method, userId }` instead.
- `auth.twoFactorVerify` requires `{ challengeId, code }` (bound to the
  server-issued login challenge). Unbound `{ userId, code }` is no longer accepted.
- `passkey` register / authenticate options now return a ceremony `sessionId`;
  register and authenticate bodies must echo that `sessionId` with the challenge
  (challenge is bound to the ceremony session and expires in ≤5 minutes).

### 🔥 Removed

#### Dev, Keel & create-oke

- `oke dev` TTY live controls bar (`?` help · `r` refresh · `s` seed · `q` quit ·
  `u` up · `x` stop) and the Ink `DevLive` / `dev-controls` helpers. Session
  stays up after Ready; quit with **Ctrl+C**. Seed with `oke db seed` or the
  first-boot prompt. Compose lifecycle stays on boot / session quit.
- Docker recipes + pins for llama.cpp, Ollama, vLLM, and SGLang
  (`src/docker/recipes/{llama-cpp,ollama,vllm,sglang}.ts`, ollama-pull/url,
  create-oke `LLAMA_CPP_IMAGE` / `OLLAMA_IMAGE` / `VLLM_IMAGE` /
  `SGLANG_IMAGE`). Compose no longer manages inference.
- Local AI wizard paths, RAM catalogs, and `oke ai setup --pull` /
  `--no-pull`.

#### Docs

- Deleted [Local AI](/docs/recipes/local-ai); `/docs/recipes/local-ai`
  redirects to [OpenRouter](/docs/recipes/openrouter). AI docs point at
  OpenRouter / registry cloud / BYO `OKE_AI_URL`.
- Dropped [`Manifest`](/docs/reference/manifest) and
  [`Architecture`](/docs/reference/architecture) reference pages — mental model
  lives under **01 Understand**; permanent redirects →
  [`The Model`](/docs/understand/the-model). Ports / planes stay on
  [`Security`](/docs/reference/security); hub Cards, `meta.json`, sidebar icons,
  and llms index updated.
- Removed **04 Operate** and the entire Deployment section
  (`/docs/deployment` — Docker, Docker Swarm, Kubernetes, reverse proxy).
  Sidebar sections renumbered: Reference is now **04**, AI Resources **05**.
  Cross-links retargeted to Recipes / Configuration / Security.
- Dropped all permanent redirects from `site/next.config.ts` (legacy Signal
  delivery paths, Flow jobs → consumers, and old Local AI recipe URLs).

#### Kernel

- Removed bare top-level `every(interval)` export from kernel triggers and public entrypoints (`okengine`, `okengine/full`).
- Removed bare top-level `table(name, store?)` export from kernel triggers and public entrypoints (`okengine`, `okengine/full`).

### ✨ Added

#### Runtime

- Built-in hybrid SQL search on `store.schema.table()` columns: `field.text().searchable({ weight? })` (BM25F) and separate `.embed({ model?, dims })` (async LSH). `fx.store(db).search(table, { query, fuse?, rerank?, …listFilters })` reuses `parseListQuery`. Default fusion is RRF with **k = 60** (Cormack et al., SIGIR 2009); weighted fusion is opt-in. `fx.embed(model, text)` is a distinct effect kind from `fx.ask` (`effects.embeds`). CDC embed flows auto-register at boot when the Manifest has any `.embed()` column (writer flows stay embed-free). `oke db search-backfill <table>` opens a live SQL connection and rebuilds corpus stats / embeddings (never auto on push). PostgreSQL 15+, zero required extensions. **G17** (live Postgres): latency + precision@10 vs exact cosine published in `src/bench/REPORT.md` — LSH recall vs exact is near-zero on that corpus; treat LSH as a candidate hint, not HNSW.
- Project default for field `.embed()` via `oke({ store: { search: { embed: { model, dims } } } })`. Bare `.embed()` inherits; per-field `{ model?, dims? }` overrides. Extract stamps concrete `{ model, dims }` on Manifest columns and fails loud (`SearchConfigError`) when either is still missing.

- `twoFactor` step-up / change-method / confirm-change / request-email-otp surfaces;
  shared pending-challenge + step-up stores on Gate auth context; email OTP as a
  configurable second-factor method.

#### Kernel

- Added `ClockTrigger` interface and `isClockDecl` type guard for binding named clock declarations directly to `on(clockDecl, flow)`.

#### Docs

- Rewrote Store Search docs for built-in hybrid search, with a prominent side-by-side of list-grammar `?search=`/`?q=` (LIKE) vs hybrid `query` (BM25/LSH).
- Published G17 measured latency / LSH precision@10 / corpus-size guidance on Store Search (honest near-zero LSH recall vs exact cosine; Seq Scan EXPLAIN at 100k).
- Documented project-wide `oke({ store: { search: { embed } } })` default for bare `.embed()` plus per-field overrides.
- Added "The Anatomy" documentation page under Understand (`/docs/understand/the-anatomy`) detailing the five components of `on(trigger, flow)` (`on`, `trigger`, `flow`, `do`, `fx`) and mapping the five element triggers with timeline resolution.
- Added modular subpages for all eight core elements (`Flow`, `Signal`, `Store`, `Clock`, `Gate`, `Vault`, `Channel`, `AI`) covering architecture, execution patterns, and driver bindings.
- Added new "Understand" section (`/docs/understand`) covering the problem, the model, the vocabulary, and architectural drift.
- Added interactive `SixSystemsDrift` component illustrating architectural drift across fragmented backend stacks.
- Added `ScrollToTop` helper component to the documentation layout.

### ♻️ Changed

#### Compiler

- Updated compiler trigger extraction (`extract.ts`, `effects-infer.ts`) to infer triggers from named clock bindings and store table receivers (`table.changed()`).

#### Docs

- Merged "See It Work" into "The Anatomy" (`/docs/understand/the-anatomy`) by incorporating the timeline resolution section into the anatomy guide and retiring `/docs/understand/see-it-work`.
- Dissolved legacy Concepts section into modular Element guides (`elements/flow`, `elements/flow/routing`) and Reference (`reference/fx`, `reference/manifest`, `reference/architecture`).
- Upgraded `FlowShape` figure (`flow-shape.tsx`) with interactive stage physics, active element triggers (including MCP), and nameless flow auto-derivation annotations.
- Enhanced Flow documentation with interactive trigger visualizer (`flow-triggers.tsx`), step-by-step quickstart, comprehensive execution options (`compensate`, `retry`, `cache`, `plane`), schema validation guides (Standard Schema, Drizzle ORM v1 subpaths, `shapes.ts`), and dedicated Shiki focus/highlight styles.
- Updated agent CI guidelines across `.cursorrules`, `AGENTS.md`, and skill definitions to prevent automatic CI execution after implementations.
- Flow Overview (`elements/flow`): rewritten to the HTTP page’s depth — Smallest Example
  Steps, Progressive Patterns, trigger table + capability cards, verified `flow()` options
  (`cache` auto for read-only, `NotFound` → 400 not 404), `fx` door, call-only / `internal`,
  plane / retry / OKE1020 troubleshooting.

#### Dev, Keel & create-oke

- Migrated all examples (`keel`), starters (`create-oke` standard and advanced templates), and test fixtures to the consolidated clock and table trigger syntax.

### 🐛 Fixed

#### Console — Observability

- Rebuilt Manifest signal declarations through `signal.once` / `broadcast` /
  `live` in Console bus bind and `projectSignalsList` so `bun run typecheck`
  passes after the callable `signal(name, { delivery })` removal.

#### Runtime

- SQL insert/update/upsert coerces epoch-ms numbers to `Date` for
  `timestamp` / `date` columns so `fx.clock.now()` and seed literals like
  `createdAt: 1` bind on Postgres (was
  `column "created_at" is of type timestamp … but expression is of type integer`).
- Hybrid search: encode LSH buckets as signed int64 for Postgres `bigint`, insert
  `real[]` via `{…}` text, and store hyperplane seeds without NUL bytes so
  Bun.SQL + Postgres 15+ accept plane/embedding writes.
- `oke db search-backfill <table> [--batch]` opens live SQL (compose env /
  `DATABASE_URL`), extracts the Manifest, and runs `runSearchBackfill` (supports
  `AbortSignal` for interrupt + safe re-run).
- Boot auto-registers `_oke_search_embed_*` CDC bindings when the Manifest has
  `.embed()` columns (`bindSearchEmbedFlows` via `adoptBinding`).
- Built-in Gate auth / plugin Flows no longer need hand-declared `effects: {}`.
  When a Manifest is present (`oke dev` / `oke build` extract) but a Flow is
  absent from it (framework code outside the app tree), `mintCapabilities`
  stamps an empty least-privilege token automatically — fixing **OKE1020** on
  `auth.refresh` for advanced Docker scaffolds without reverting to open tokens.
- Auth / plugin opaque ids (users, accounts, API keys, passkey ceremonies,
  verifications, tenants, invites, …) use OKID instead of `crypto.randomUUID`.
  Session refresh secrets stay `crypto.getRandomValues` hex (not OKID — ids
  are not credentials).
- Client typecheck under root `lib: ["ESNext"]` (no DOM): local `ClientCredentials` /
  `ClientBodyInit`, duck-typed passkey / `location`, narrowed `auth.getToken` on live /
  stream, explicit `createClient` proxy return types, mutable `buildClientDescriptor`
  routes bag, void-input binary call opts in transport tests, and legacy `useSession`
  token gate (cookie path is AuthClient-only).
- `oxc-parser` is a hard `okengine` dependency again (no longer an optional peer).
  Published scaffolds with Docker Compose were dying on **OKE1020** for
  `main.health` because Manifest extract could not resolve `oxc-parser` and
  boot treated that as “no Manifest.” Strict boots now also warn
  `Manifest extract failed — …` before throwing OKE1020.
- Threaded EffectKind `"embed"` through dry-run, signal replay stubs, Console run/effect schemas, Manifest diff `EFFECT_KEYS`, and Fx test doubles so `bun run typecheck` is clean after hybrid search. Restored concrete `dims` on Manifest `DeclaredColumn.embed` (project defaults still resolve at extract); runtime schema search fails loud when `.embed()` dims are unresolved. Fixed `search-bind` to import `OkeApp`, `SearchConfigError` `override` on `name`, and related compiler/bench typecheck noise.

#### Dev, Keel & create-oke

- Notes starter seeds (`standard` / `advanced`) use readable calendar
  `Date`s (e.g. `2026-01-15T10:00:00.000Z`) for `createdAt` so `oke db seed`
  matches `field.timestamp()` on Postgres.
- Notes starters (`standard` / `advanced`) list `oxc-parser` so create-oke
  installs it even against older published `okengine` builds.
- `oke ai setup` / create-oke no longer treats template comment examples of
  `ai.model("smart", …)` as an already-configured core — that path skipped
  the `ai` import and `smart` binding, leaving only `local` + `summarizeNote`
  and crashing boot with `ReferenceError: ai is not defined`. A second setup
  pass now also repairs those incomplete stubs (strip + rewrite `smart` /
  `local` / `summarizeNote` with the `ai` import) instead of leaving them.
- Cloud AI (OpenRouter / OpenAI / …) no longer pins `images.ai` to llama.cpp.
  Compose only starts a local AI container for self-hosted providers
  (`llama-cpp` · `ollama` · `vllm` · `sglang`). Switching to cloud clears a
  leftover `images.ai` pin.
- `oke boot` no longer requires `OKE_AI_URL` for `openai-compatible` just
  because Docker is up for Postgres — cloud models resolve `baseUrl` from the
  provider registry. `oke dev` also uses `compose up --remove-orphans` and
  ignores orphaned exited AI containers when painting element status.
- `oke dev` arms BYO `OKE_AI_URL` + `OKE_AI_MODEL` readiness watch again after
  Compose AI recipes were removed (unassigned `pendingAiModelWatch` left
  typecheck as `never`). Vault-gap tests widen `process.env` after `delete`
  so assertions typecheck under strict narrowing.

#### Docs

- Fixed trigger item row alignment, badge visibility, height symmetry, ambient auto-cycling (`useTick`), interactive tabbed contract inspector (`in`, `out`, `errors`, `do`), and unified domain pipeline examples (`orders.*`) in `FlowTriggers` (`flow-triggers.tsx`).
- Fixed broken consumers doc example calling `users.changed()` without a store table receiver.
- OKE1020 troubleshooting notes missing `oxc-parser` when Manifest extract fails.

### ♻️ Changed

#### Console — Store

- Store browse / query / row detail format `*_at` / `*At` epoch-ms cells and
  `Date` values as ISO-8601 instead of raw integers.

#### Dev, Keel & create-oke

- Notes starters (`standard` / `advanced`) expose `createdAt` / `archivedAt`
  (and advanced digest `at`) as ISO-8601 strings on the HTTP wire
  (`z.iso.datetime()`), write `new Date(fx.clock.now())` into
  `field.timestamp()`, and seed with readable calendar instants.
- Keel daily-digest mail schema + payload use ISO `at`; seed `T0` is a named
  calendar anchor (`2025-07-31T00:00:00.000Z`).

#### Docs

- Store seed/upsert samples and Clock digest / cleanup receipts use readable
  ISO instants on the wire; `fx.clock.now()` remains epoch-ms for math.
- Store · SQL (`elements/store/sql`): rewritten to the HTTP page’s depth —
  Smallest Example with response envelope, Progressive Patterns, field /
  store declare reference, session-handle method tabs (select → upsert),
  `store.resource` Define/Mount + option accordions (list grammar, live,
  subset), schema extras / RLS / relations, seeding, CDC, drivers, and
  expanded Troubleshooting (including no RQB on `fx.store`).
- Store Search (`elements/store/search`): rewritten to the HTTP page’s depth —
  Smallest Example, Progressive Patterns, field/query reference, two-surface
  distinction (`?search=` LIKE vs hybrid `query` vs `store.index`), embedding
  pipeline, fusion, backfill, external indexes, troubleshooting.
- Two-factor docs: method-locked login challenges, step-up enrollment / method
  change, `Forbidden` mid-challenge; OTP docs clarify primary `/auth/otp` vs
  second-factor email OTP.

### 🔒 Security

#### Runtime

- Session access JWT verify now allowlists `alg: HS256` before HMAC and rejects
  spoofed algorithms (`none`, `RS256`, …) and non-JWS compact shapes (JWE’s 5
  parts), closing algorithm-confusion gaps even when the crypto path never
  switched algorithms.
- 2FA method lock during active login challenges: the configured method
  (`totp` | `email_otp`) is recorded on the pending challenge; TOTP enrollment /
  method change / disable while an unresolved challenge exists returns
  `Forbidden` (`active_2fa_challenge`). Closes the July–August 2026
  method-switching bypass pattern.
- TOTP re-enrollment and method change require a successful step-up verification
  of the current factor; the old method is invalidated only after the new one is
  confirmed active.
- Magic-link and email OTP verification reclaim an existing **unverified**
  email account (CVE-2026-67327 pre-account hijack): revoke all sessions for
  that principal, clear planted password hashes, mark `emailVerified`, then
  issue the passwordless session. Already-verified owners re-auth without a
  credential purge. Shared helper: `completeVerifiedEmailSignIn`.
- Hardened `passkey` WebAuthn verification against Pass-the-Passkey / Golden
  Pass-ta-key class failures: require authenticatorData UV (reject UV=false),
  bind challenges to a ceremony `sessionId` (≤5m TTL), enforce
  `clientDataJSON.type`, and treat non-increasing `signCount` (when stored ≠ 0)
  as a cloned authenticator — log a warning, delete that credential, return
  `reregister_required`.

## v0.18.5 — 2026-08-28

### ♻️ Changed

#### Docs

- Formalized the Canonical Site Knowledge Model (`concept-graph.ts`) defining the 8 closed core primitives, their irreducible physics, and architectural composition formulas.
- Restructured documentation information architecture into 5 numbered stages (`01 Understand`, `02 Build`, `03 Operate`, `04 Extend`, `05 Reference`) across `meta.json` and the handbook index.
- Refactored Elements and AI handbook overviews to emphasize the closed primitive set, inbound MCP vs outbound AI runtime separation, and composition patterns (Realtime, Security, Agents, Operations).
- Standardized site positioning statements and identity constants (`SITE_CATEGORY`, `SITE_PHILOSOPHY`, `SITE_INSPECTABILITY`, `SITE_TAXONOMY_EQUATION`, `SITE_MANIFEST_DISTINCTION`) in `site-identity.ts`.

## v0.18.4 — 2026-08-28

### ♻️ Changed

#### Docs

- Reorganized documentation information architecture into Layer 1 (Understand OKE) and Layer 2 (Build with OKE) per the positioning map.
- Updated landing page hero and narrative arc to the 10-step argument with dedicated architectural proof stories (Realtime, Security, Agents, Observability).
- Refined positioning vocabulary across package metadata, introduction, and why thesis: retired "10 exports" / "entire public vocabulary" in favor of "core programming vocabulary", and clarified MCP client vs Gate provider roles.

## v0.18.3 — 2026-08-28

### 🐛 Fixed

#### Runtime

- Manual live-query HTTP e2e types use a minimal SSE reader shape so
  `tsc` no longer fails on missing `ReadableStreamReadResult` / `readMany`.

## v0.18.2 — 2026-08-28

### 🐛 Fixed

#### Runtime

- Realtime bridge rebinds when boot hands a new primary SQL connection
  (fresh PGLite per test) instead of classifying CDC against a prior
  instance; `createTestApp().close()` calls `app.stop()` so the process-wide
  sink tears down with the harness.

## v0.18.1 — 2026-08-28

### 🐛 Fixed

#### Runtime

- Manual live-query HTTP e2e no longer waits for two SSE chunks after a
  single tasks insert (one classified upsert is enough) and raises the
  Bun test timeout so PGLite boot + CDC fan-out fit under CI load.

## v0.18.0 — 2026-08-28

### ✨ Added

#### Runtime

- Manual live queries — hand-written flows declare live query surfaces with
  `http.get("/tasks/live").gate(member).live(tasks)` plus
  `liveQuery(fx, tasks, input, { filter, search, order })` in the flow body.
  Compiles to the same internal `oke/live/sql:<table>` signal, guardrails,
  and per-subscriber classified CDC stream as `store.resource({ live: true })`;
  the PostgREST list grammar is extracted into a standalone shared module
  (`parseListQuery` / `resolveListScope`) so resource lists, live windows,
  and hand-written flows parse identically.
- Realtime live queries — `store.resource({ live: true })` synthesizes
  `GET <path>/live` SSE with per-subscriber RLS classification
  (`upsert` / `revoked` / `delete`). Application-level CDC via the
  sql-session write hook + `oke_cdc_outbox` SKIP LOCKED poller; fan-out
  through `LiveQueryRuntime` (bounded worker pool). `oke.row_passes_policies`
  parity-gated against native Postgres RLS.
- `useLiveQuery` (`okengine/client-react`) — snapshot + SSE race protocol,
  three-event reducer, optimistic `mutate()` wrapping existing `ClientCall`
  envelopes. Pure helpers (`reduceLiveQueryRows`, `applyOptimisticPatch`)
  also on `okengine/client`.
- `store.schema.policy.scope(PolicyGateDecl | string)` — DRY gate refs in RLS
  policies.
- G16 live-query fan-out bench (`src/bench/g16-live-query-fanout.bench.ts`).

- CDC outbox retention defaults (24h max-age / 50k-row count cap, configurable
  via `retention`) — the durable event table now prunes itself like every
  other Signal/Journal surface.
- `X-Oke-Mutation-Id` end-to-end: mutation requests carry a client UUID
  header; writes echo it onto their CDC events (in-process and
  outbox-round-tripped) so `useLiveQuery` dedupes its own late echoes — the
  realtime optimistic-race contract.
- `useLiveQuery` gains `enabled: false` idle mode, manual `refetch()`,
  `isReconnecting` (distinct from first-load `isLoading`), reconnect
  seq-guard replay dedup (`isReplayedEvent`), and identity refresh via
  `onAuthRefresh` (full subscribe-protocol re-run on auth change).
- Compiler guardrails for `store.resource({ live: true })` — missing primary
  key fails extract loud; missing `updatedAt`/`updated_at` column and
  missing RLS policies warn with remediation intent.
- Realtime operations surface: `realtimeMetrics()` snapshot (subscribers,
  fan-out queue depth, shed/check counters, outbox backlog gauges) plus four
  new `oke doctor` findings — `cdc_outbox_backlog` (warn >10k / error >100k),
  `cdc_outbox_retention`, `live_subscriber_pressure` (>150 subs), and
  `live_fanout_queue_saturated`.
- Project-wide live-by-default: `oke({ store: { live: true } })` flips the
  default posture for NEW `store.schema.table()` declarations to live — the
  automatic CDC + RLS-per-event stream `store.resource({ live: true })`
  already provides — unless a table opts out with `store.schema.live(false)`
  (or `store.resource(…, { live: false })`). Declaration ergonomics only;
  the runtime/fan-out cost model is identical to explicit `live: true`
  (per-subscriber stamped RLS checks, documented in store docs). Flag
  defaults `false` — existing explicit-only behavior unchanged, zero
  cost when off. Same DX Pack A guardrails fire on the default-flip path.

- `field.*` widens from `text | integer` to the full Drizzle Postgres column
  surface — `varchar` / `char` (with `length` + enum literals), `boolean`,
  `smallint`, `bigint`, the serial family, `numeric` / `decimal`
  (`precision`/`scale`/`mode`), `real` / `doublePrecision`, `json` / `jsonb`
  (generic payload), `uuid`, `time` / `timestamp` / `date` / `interval`,
  `point` / `line`, `bytea`, and the network family (`inet` / `cidr` /
  `macaddr` / `macaddr8`). Options bags carry per-type knobs; temporals infer `Date`
  by default with `{ mode: "string" }` opting into ISO strings; the
  serial family is NOT NULL by SQL physics.
- `.type<T>()` builder override (mirrors Drizzle `$type<T>`) and typed
  `.default(value)` that rejects values outside the column's JS type.
- Prepared default shorthands — `.okid()` (fresh OKID on insert) and
  `.now()` sugar over `defaultFn(id)` / the `now` family; `.now()` resolves
  by the column — epoch-ms on numbers, `Date` on default/date-mode
  temporals, ISO-8601 on string-mode temporals.
- Drizzle emitter emits drizzle-exact factory calls per type (options,
  pinned temporal modes) and collects the `drizzle-orm/pg-core` import list
  dynamically.
- Manifest columns record the widened types plus `enumValues`, `length`,
  `precision`, `scale`, `withTimezone`, `mode`, and `fields`.
- `okengine/okid` — native id generator `okid()` (21 chars, 126 bits, URL-safe
  `a-zA-Z0-9-_`), opt-in `{ sortable: true }` time prefix and alphabet control
  (`numbers` / `lowercase` / `uppercase` / `symbols` / `lookAlikes`).
  Zero dependencies, `crypto.getRandomValues()` only, rejection-sampled for
  bias-free character selection.
- `oauth()` plugin — Authorization Code + PKCE social sign-in for Apple,
  Discord, Facebook, Figma, GitHub, Google, Microsoft, and X. Hand-rolled
  drivers (OIDC JWKS verify or OAuth2 profile fetch), Vault-declared client
  secrets, optional sealed provider-token storage, and identity only through
  `linkOrProvision`.

#### Dev, Keel & create-oke

- Keel inbox mounts `GET /inbox/live` (live query stack); `bindCrud({ live: true })`
  wires the same surface for any CRUD unit.
- `oke doctor` `file_descriptor_limit` check — estimates peak FDs from the
  manifest (live signals + SSE routes) and compares against `ulimit -n`.
- `bun run bench:load` + `src/bench/` — system load harness (15 groups) for
  regression trend runs against live Keel infra (`OKE_BENCH=1`).

#### Docs

- Store + Client docs cover `live: true` and `useLiveQuery`.
- Plugins → **OAuth** category: overview plus per-provider pages (Apple,
  Discord, Facebook, Figma, GitHub, Google, Microsoft, X).

#### Test harness

- Public `okengine/testing` subpath (aliased `okengine/test`) exposing
  `createTestApp` — a dedicated `dist/testing.js` build keeps the harness out
  of core/client production bundles (kernel + client budget gates cover it).
- Multi-tenancy testing: `loginAs({ tenantId })` stamps `fx.tenant.id`, and
  `{ tenant }` on API calls re-scopes a single call — verified with real
  PGlite RLS isolation (`store.schema.policy.tenant`).
- Deterministic live signals: `signals.subscribeLive` / `signals.waitForLive`
  give test-first assertions over `delivery: "live"` event streams
  (`retention`-aware replay).
- Testing guide at `get-started/testing.mdx` — harness surface, multi-tenant
  RLS recipes, live-signal patterns, time travel, AI mocks, and troubleshooting.

### ♻️ Changed

#### Runtime

- Internal opaque ids (`id()` / `fx.id()` / run, job, event, instance, and
  file ids) now use OKID from `okengine/okid` instead of UUID strings —
  shorter and equally collision-resistant.
- `defaultFn(id)` now emits native OKIDs, and `defaultFn(okid)` is recognized
  as an id default; the declarative schema surface accepts either.

#### Docs

- Store docs promote Access policies (owner / tenant / scope) and Live
  queries (`live: true` and `.live(table)`) to dedicated H3s under SQL.

### 💥 Breaking Changes

#### Runtime

- `field.timestamp()` and `field.date()` now infer `Date` objects by default
  (previously ISO strings) — opt into ISO strings with `{ mode: "string" }`.
  Drizzle emission pins `mode: "date"`, and `.now()` on default temporals
  yields `Date` (`$defaultFn(nowDate)`).
- `.default(v)` is now typed against the column's JS type — call sites
  passing mismatched literals (e.g. `field.integer().default("0")`) fail
  typecheck.

### 🐛 Fixed

#### Runtime

- `connectPostgres({ pool: { max: 1 } })` opens a dedicated single-connection
  client instead of the shared pool — vault `rotateMaster` and other manual
  `BEGIN` workloads no longer hit `ERR_POSTGRES_UNSAFE_TRANSACTION`.
- Vault rotate-lease claim uses plain `FOR UPDATE` (no `SKIP LOCKED`) so a
  row briefly locked by an audit append is not misread as “lease held by
  another instance”.
- RLS helper install (`CREATE OR REPLACE FUNCTION oke.*`) is memoized per
  SQL connection, not per session handle — concurrent identity bags no
  longer race `pg_proc` with `tuple concurrently updated`.
- Channel default email sender is `oke@localhost.test` (was `oke@localhost`)
  so out-of-the-box SMTP validation accepts the envelope.
- Concurrent `channel` sends through one transport are serialized so shared
  SMTP sockets cannot interleave DATA frames.
- `oke doctor` estimates peak file-descriptor need from live signals / SSE
  routes (G3b-calibrated ~1.5 fds/subscriber) and warns or errors when the
  process soft limit is too low.

- Test harness channel runtime now inherits templates declared on the app
  itself (`oke({ channel: { templates } })`) — previously only
  `boot.channel.templates` overrides reached the harness, so app-declared
  templates silently dropped out of `t.channels.sent()`.

### Docs

- Root `SECURITY.md` — coordinated disclosure via GitHub private
  vulnerability reporting (Security tab); README Documentation link.

#### Dev, Keel & create-oke

- `bun install` no longer fails with `failed to link package: okengine@ (link)`
  — Keel links the monorepo root via `prepare` symlink instead of
  `"okengine": "file:../.."`, which made Bun hardlink the whole tree and
  choke on Cursor plan files under `.cursor/plans` (`com.apple.provenance`).
- `bun run verify` — same check jobs as `.github/workflows/ci.yml`
  (`verify:lint`, `verify:typecheck`, `verify:test`, `verify:gate`,
  `verify:site`). `bun run ci` still adds budgets and the Keel example.

### 🔒 Security

#### Runtime

- Adversarial audit of `oke.row_passes_policies` fixed two replay
  divergences: policies scoped `TO <role>` were evaluated without checking
  role applicability (a non-member policy could widen visibility through
  the live-query replay path), and INSERT probes picked the USING clause
  instead of WITH CHECK (fail-closed divergence vs native RLS). Permanent
  regression gates added to `rls-row-passes-policies.parity.test.ts`
  (TO-role leak + mixed-clause INSERT); parity re-verified on PGlite and
  live Postgres 17.
- OAuth mix-up defense (RFC 9700 / RFC 9207): per-provider callback routes,
  single-use hashed `state`, and issuer pinning on every assertion.
- Unverified provider emails cannot take over existing accounts
  (GHSA-6g38-8j4p-j3pr class) — Facebook/X/Figma always unverified; Apple
  string `"false"` stays false.

## v0.17.2 — 2026-08-23

### ✨ Added

#### Docs

- SoftwareApplication JSON-LD now includes `applicationCategory`
  (`DeveloperApplication`) and a free MIT `Offer` (`price` 0, USD).
- JSON-LD `sameAs` adds the live JSR package and X profile. Wikipedia,
  Wikidata, and LinkedIn are omitted — those profiles do not exist.

### ♻️ Changed

#### Docs

- Homepage heading outline is H1 → H2 → H3 (readme/stack labels, element
  names, exports, surfaces, start-here cards) with no visual copy change.

## v0.17.1 — 2026-08-23

### ✨ Added

#### Docs

- Homepage SoftwareApplication JSON-LD — `name`, `description`, and `url`
  taken from the published site metadata (not invented fields).
- Markdown 404 body when `Accept: text/markdown`: links to `/docs`,
  `/llms.txt`, and `/sitemap.xml`. Status stays 404.
- Homepage canonical `/`, `og:type` website, and `/og/home` image — same
  1200×630 renderer as the docs Open Graph pipeline.
- SoftwareApplication JSON-LD `sameAs` — GitHub repo and npm package
  pages already linked from the site chrome.
- `/llms.txt` opens with **When to use this**: Introduction, Installation,
  AGENTS.md, MCP, CLI, errors, npm, and GitHub.

### ♻️ Changed

#### Docs

- `/changelog` is an index of minor-version pages generated from
  `changelog.md` (one source, no forked copies) so each rendered page
  stays under the agent-readability budget.
- HTML handbook URLs negotiate markdown in `proxy.ts` and send
  `Vary: Accept`. The site is no longer a static `out/` export, because
  that Next.js mode cannot run the proxy.

## v0.17.0 — 2026-08-22

### ✨ Added

#### Console — Store

- When `tenancy.enabled`, the Store tenant picker lists `oke_tenants`
  only — not historical run-history strings.

#### Runtime

- `gate.auth.tenant` — tenant as an identity dimension (`true` or
  `{ required, source, header, resolve, authoritative }`). Claim `tid`
  is trusted; header/subdomain require membership. `fx.auth.listTenants`
  / `switchTenant` / `createTenant` / `upsertTenantRole` are session-only
  (`auth:tenants`). `switchTenant` mints a new family and never Set-Cookies.
- `store.schema.policy.tenant(column)` / `store.schema.unscoped()`,
  `oke.tenant()` RLS helper, KV `{tenantId}:` prefix, `clock.perTenant`,
  and `vault.secret({ perTenant })` request-time paths.
- **OKE1015** / **1016** / **1017** — tenant required, not a member,
  unknown or `console:*` tenant-role scope.
- `api.live(signal, input?, { onEvent })` subscribes to `delivery: "live"`
  HTTP SSE (callback + unsubscribe). Same handlers on exposing flows.
  Opt-in `autoResubscribe` reconnects with backoff and `Last-Event-ID`.
- `http.get(path).live(signal)` / `http.live(signal)` expose a live
  signal as GET SSE. `fx.live` is the stream carrier. Multiple
  audiences of one signal boot when gates or match shape differ.
- `signal(..., { delivery: "live", retention: { maxAge, maxCount } })`
  caps the retained tape (AND-combined; omit for unbounded). Drivers
  prune on write and when `live()` opens.
- Live SSE resume: reconnects send `Last-Event-ID`. A missing cursor
  is **OKE1014** / HTTP 410 `LiveResumeGap` — not a silent full replay.
  `autoResubscribe` then replays the remaining tape after backoff.
- `useLive(api, signal, input?)` on `okengine/client-react` —
  `{ events, latest, error, isConnected }`.

### 💥 Breaking Changes

#### Runtime

- Turning on `gate.auth.tenant` is fail-loud: SQL tables need
  `policy.tenant(...)` or `unscoped()`; KV prefixes keys; vault
  contracts default per-tenant; flows default `tenantScoped: true`.
  Tenant-role scopes never melt into the JWT.
- No-arg `http.*.live()`, `flow({ live: true })`, resource `.live()`,
  and Manifest `live: boolean` are gone. `live` is the signal name.
- `SignalBus.live()` is an `AsyncIterable` of `{ id, payload }` (not
  callback + unsubscribe). Duplicate `(signal, gates, match)` is
  **OKE1013**.

### ♻️ Changed

#### Runtime

- Client gzip budget is 4 kB (was 3 kB) so `api.live` SSE subscribe
  fits the published cap.
- Kernel edge gzip budget is 16 kB (was 15 kB) so Last-Event-ID
  resume (OKE1014 / 410) fits the edge encoder.

### 🐛 Fixed

#### Runtime

- Store-only `oke()` lazy-loads live SSE resume (OKE1014 / 410) so
  apps that never declare Signal stay under the 51 kB gzip cap.
- `autoResubscribe: true` waits with exponential backoff (500ms,
  doubling to 30s) before each reconnect so a closed SSE stream cannot
  tight-loop thousands of requests.
- `createClient(app)` types `.live(signal)` flows as subscribe
  (`onEvent`), not JSON RPC — `$routes` now carries `live` / `stream`.
- Store-only `oke()` lazy-loads the durable Flow runner so graphs that
  never run durable Flows stay under the 51 kB gzip cap after tenancy.

### 🔒 Security

- Built-in `oke_vault_secrets` enables RLS with
  `tenant_id = oke.tenant() OR tenant_id IS NULL` (same helper as
  domain tables). ENABLE without FORCE so the Vault adapter still sees
  every row; Console / `oke_app` cannot list another tenant's ciphertext.
  Global `NULL` rows stay visible.

## v0.16.0 — 2026-08-21

### ✨ Added

#### Console — Auth & shell

- Access (`/access`) manages API keys: create, edit, refresh expiry
  (same secret), revoke, rotate, reveal-once secret, usage from Runs,
  and a Bearer call example.
  Sidebar, command palette, and ⌘6. Session `?next=` may restore
  `/access`.

#### Runtime

- `fx.auth.createApiKey` / `listApiKeys` / `revokeApiKey` /
  `rotateApiKey` / `updateApiKey` — session-only, issuer derived from
  the live principal. Effects `auth:api-keys`.
- `gate.auth` always creates a shared API key store (HMAC-SHA-256 with
  `gate.auth.secret`). Host and Console share it via `attachHostToConsole`.
- `fx.store(db).select().from(table)` infers the declared row from
  `store.schema.table()` / Drizzle `$inferSelect`. `select({ … })`
  projections stay `SqlRow[]`. Export `InferSelectRow`.

### 💥 Breaking Changes

#### Runtime

- API key Bearer is the issuer: `fx.auth.userId` / `fx.operator.id` and
  WideEvent `principal` are `creatorId`. The credential is
  `fx.auth.apiKeyId` and `dimensions.api_key`.
- Key secrets hash with HMAC-SHA-256 (`gate.auth.secret`). Stolen table
  rows are not portable across apps.
- Per-key `ipAllowlist` and `rateLimit` are enforced on the HTTP Bearer
  path (401, no `api_key` dimension).

#### Console — Auth & shell

- User-plane Access create requires `creatorUserId`. The ceiling is that
  user's grants — `console:*` no longer adds application scopes.
- Production no longer seeds a demo API key.

### ♻️ Changed

#### Console — Chrome

- Access sidebar and command-palette mark is BiometricAccessIcon so it
  no longer shares Vault's key glyph.

#### Console — Auth & shell

- Access create sheet uses plane / issuer / scope chips and expiry
  presets (never · 30d · 90d · custom `7d` / `12h`). Issuer and scopes
  have in-header search. Scopes group by Module:Action prefix.
  User / Operator bands and the create-sheet Plane choices use
  UserIcon and CrownIcon. Rotate
  requires typed ROTATE. The inspector matches Vault: identity strip,
  usage tokens, ExplorerEmpty.
- Access key inspector groups scopes by Module:Action, lists allow
  entries as IP/Host rows, frames the Bearer call like a Trace
  request, and labels past expiry as `expired`. Revoked / unused /
  expired keys get a posture strip. Refresh resets the deadline from
  now (snaps 30d / 90d) without rotating the secret.
- Access create and edit share expiry, an add-one allow list (IPv4,
  IPv6, localhost, or FQDN — junk is dropped), and a split rate
  (max / every / s·m·h·d·ms). Allow rows show IP vs Host. Edit can
  still change them after mint.
- Console default roles grant `member` only. Demo User scopes follow
  the live Manifest (no leftover Skyport `booking:create` /
  `reports:export` on every app).
- Invoke-as seeds ten identities from owner to guest. Demo User
  (`user_demo`) and Member (`user_member`) keep their ids. Guest
  has no scopes. A Keel Manifest always seeds every Keel Gate
  scope (`member`, `task:write`, `comment:write`, `files:write`,
  `project:admin`, `member:admin`, `webhook:admin`) onto owner
  and the Access role ladder.

#### Runtime

- API key `ipAllowlist` entries may be hostnames. Verify resolves them
  and matches the client IP (lookup failure is closed).

#### Dev, Keel & create-oke

- Keel flow helpers (`nextIdentifier`, `writeActivity`, `pushInbox`,
  `upsertTask`) take the exported `Fx` type — no hand-rolled `fx`
  shape and no `as never` at the call site.
- Keel seed featured members are a ten-rung owner → guest ladder
  and include `demo@example.com` and `member@example.com`.

#### Docs

- Flow and fx pages call out typing extracted helpers as `Fx`.
  Store documents inferred `select().from(table)` rows.
- Gate documents API keys (issuer identity, `fx.auth` methods, Access).
  fx lists the methods and `apiKeyId`. Vault points keys to `/access`.

### 🐛 Fixed

#### Console — Auth & shell

- Access create uses the issuer's identity plus role grants, and only
  offers scopes that exist in the app catalog.
- Access edit shows the frozen issuer and lists that principal's
  grantable scopes — not only the actor's user-plane ceiling.
  The sheet stays editable while the key list refreshes.

#### Runtime

- `FxAuth` identity (userId / scopes / apiKeyId) is distinct from
  key-management methods, so `createFx` and wholesale `Fx` mocks
  typecheck. Store cache invalidation ignores `auth:api-keys`. SQL
  `select` overloads keep inferred rows without implicit-any.
- Edge `createFx` and Store-only `oke()` load `fx.auth` key methods
  only via computed `import.meta.require`, so graphs that never
  manage keys stay under the existing bundle budgets.
- API keys persist in public `oke_api_keys` on the app `store.sql()`
  connection (`DATABASE_URL`). A standalone restart hydrates a fresh
  `gate.auth.apiKeyStore` and Bearer still verifies — no Console.
  Access attaches that host instance, not `oke_console.oke_api_keys`.

## v0.15.2 — 2026-08-21

### 🐛 Fixed

- oxfmt ignores generated emit (`oke-client.d.ts`, `schema.drizzle.ts`,
  `flows/generated.ts`) so `oke dev` no longer fails Format on CI.

## v0.15.1 — 2026-08-21

### 🐛 Fixed

- Compiler 200-flow extract budget test no longer dies on Bun's 5s default
  timeout on GitHub Actions. CI still asserts under 4s after warmup.

## v0.15.0 — 2026-08-21

### ✨ Added

#### Console — Store

- One Gate picker on SQL, browse, and grid edit. Policy sheet Code tab
  shows `store.schema.policy` plus `pgPolicy`. Policy grid marks
  `declared` vs `live`. Schema cards show Manifest RLS.
- Resource header shows an RLS chip before PII for SQL tables
  (on/off from live `relrowsecurity`, same shield language as the tree).
  Enabled tables with policies show **N RLS**.
- Owner policy templates open a Column select of the table fields
  (preselect `creator_email` / `owner_email` when present) with PK / FK
  marks, and rewrite USING / WITH CHECK. Create stays blocked until a
  column is picked.
- Two-finger click (right-click) a Store row opens the row sheet. Empty
  grid opens Create policy / index / function / trigger or Insert.
- Row sheet Edit / Save patches editable columns (policy roles, USING,
  WITH CHECK, command, and table / KV cells).
- Create policy: form X closes the sheet; templates X only closes the
  templates dock (the shared X no longer sits on templates).
- Create policy SQL / Code dock has the same drag handle as Query /
  explorer splits so the preview can be resized.

#### Runtime

- `store.schema.policy.gate/owner/scope` and `store.schema.rls()`.
  `oke db push` installs `oke.*` helpers before drizzle-kit.
- File-tree HTTP routes: `http.get()` plus nameless `flow({ do })` stamp
  path and `unit.export` from `flows/<unit>/`. `oke()` drains
  `generated.ts` into `$routes`. Unresolved path is OKE1010; duplicate
  method+path is OKE1011; unnamed HTTP is OKE1012.
- Tree generate fails when two files declare the same method + path
  (`list.ts` + `route.ts` both `http.get()` → `GET /notes`). Different
  methods on one path stay allowed. Boot still refuses leftovers (OKE1011).

### 💥 Breaking Changes

#### Console — Store

- SQL / browse / edit payloads are `{ asGate, asUserId }`. Local-only
  `asUserId` on the SQL picker is gone — the server stamps the full bag.

#### Console — Units & Call API

- Policy-only invoke no longer mints `userId: "gate:${name}"`. `oke.user()`
  is empty unless a seeded user is picked. Invoke may return `rls`.

#### Runtime

- Linear / edge match order is static, then `:param`, then `*` — same as
  Trie and RegExp. A first-registered `/notes/:slug` no longer eats
  `/notes/archive`.
- User-plane `fx.store` applies RLS on postgres / pglite. Apps that created
  Console policies and relied on the app role ignoring them now filter.
- Public contract is `oke.gate()` / `oke.user()` / `oke.has_scope()`. Docs
  and templates no longer teach `current_setting` or `current_user`.
- Special `TO` roles stay unquoted (`public`, `current_user`). Manifest
  `Table` gains `rls` + `policies`.
- HTTP trigger `.gate.public` is gone. Mark a route open with
  `.public()`, sibling of `.live()`. `gate.public` stays the
  element sentinel.

### ♻️ Changed

#### Dev, Keel & create-oke

- Keel and create-oke templates pin the same drizzle `rc5` pair as the
  framework (`orm@1.0.0-rc.5-169397b`, `kit@1.0.0-rc.5-ab785fc`).
- create-oke Notes (standard / advanced) use the file tree. `app.ts` is
  `import "@/flows/generated"` plus `oke({ name })` — `.adopt(routes)` is
  optional. Keel `core.ts` splits by element; the barrel stays `@/core`.
  `oke ai setup` prefers `src/core/ai.ts` when that file exists.
- `oke dev` Ready board uses aligned name / port columns, and each
  bound surface (Backend, Console, MCP, Docs MCP) is its own box
  with the URL and a one-line purpose.

#### Runtime

- Drizzle pin: `drizzle-orm@1.0.0-rc.5-169397b` (npm `rc5`) and
  `drizzle-kit@1.0.0-rc.5-ab785fc` (kit `rc5`). There is no
  `1.0.0-rc.5` on the registry.
- User-plane HTTP `fx.store` stamps Gate identity per statement on
  postgres / pglite. Cron / CDC / signal stay table-owner.
- `oke()` auto-drains `store.kv` / `store.index`, `clock()`, and
  `gate.policy` / `.scope` / `.rate` the same way as `store.sql` /
  `vault.secret`. Import the declaring module before `oke()` — no
  hand-built `stores` / `clocks` / `gate.policies` arrays.

#### Docs

- New Get Started page: Project structure — folders are the URL,
  reserved leaves, `main` prefix exception, QUERY vs leaves, `[...slug]`
  client key `"*"`, and `http.resource` in a tree.
- Introduction, Basic Usage, Client, CLI, and element pages point at
  Project structure so `http.get("/…")` + `flow("unit.action")` is no
  longer taught as the only identity.
- Project structure: `_` files are importable but not routes; match
  order is static → `:param` → `*`; generate-time method+path collision.
- Bumped site dependencies: fumadocs to `16.14.5` / MDX `15.3.0`, Next to
  `16.3.1`, plus patch/minor updates for `@base-ui/react`, lucide, postcss,
  and `@types/node`.

#### Console — Store

- Store tree toolbar shows SQL, KV, Files, and Index icons to show or hide each facet. The eye menu and per-band Hide control are gone.

- Query Run is play + label only. ⌘ Enter stays on the tooltip and the
  run menu.

- Owner / Gate templates and the policy Code dock use `oke.user()` /
  `oke.gate()` / `oke.has_scope()`.

- Store Query results fade in once per completed run (180ms EASE_OUT,
  translateY 4px; reduced-motion opacity 120ms).

#### Console — Flows & traces

- Overview Traces Advanced filters now reveal/collapse with the existing
  AgentDisclosure clip-path (220ms open / 140ms close, EASE_OUT).

#### Dev, Keel & create-oke

- `oke db seed` is a separate command (`intro` / confirm / `outro`). `oke
  dev` does not ask to seed — not every project has a seed. The live
  controls add `s` to run that command as a child (`oke db seed --force`),
  not inside the `oke dev` process.
- Keel (and store resource tests) generate Zod from tables via
  `drizzle-orm/zod`. The separate `drizzle-zod` package is gone.
- Keel and create-oke templates are `oke({ name })` — stores, secrets,
  gates, clocks, and channel templates auto-register from `@/core`.

### 🐛 Fixed

#### Console — Chrome

- Key caps on primary buttons use the button ink so chords stay readable.

#### Console — Store

- Query console replaces a leftover default `SELECT` when that table is
  not in the live store, and seeds a random live table (not always the
  first).
- KV browse `value` fills leftover grid width (same as SQL `comment`).
- Files PDF preview was a blank iframe — CSP `frame-src 'self'`
  blocked the blob URL. `frame-src` / `img-src` / `media-src` now
  allow `blob:`.
- Resource header no longer repeats a singleton ref
  (`kv:reminders · kv:reminders` → `kv:reminders`). SQL still shows
  `sql:db · sql:tasks`.

#### Console — Units & Call API

- Extract expands `z.object` and `drizzle-orm/zod` (`createSelectSchema` /
  insert / update, `tableZod().select`) into Manifest JSON Schema so Call
  API Fields and the contract Request / Response lists populate instead of
  "Schema not expanded in Manifest."
- Mutation receipts (`clock.run-now`, store edit, vault write, replay,
  channel send-test, …) return `at` as ISO-8601 UTC instead of epoch ms
  (`1787305011525` → `2026-08-21T09:36:51.525Z`).
- Call API no longer seeds a JSON body on GET / HEAD / DELETE. Path
  tokens (`:id`) stay in Path params; leftover GET fields are Query
  params. `GET /tasks/:id` is path-only — the duplicate Body `id` is
  gone.

#### Runtime

- `$routes` from `generated.ts` accepts cron / signal / call-only
  flows — `AppRouteMap` no longer requires `method`/`path` on every leaf.
- Pathless `http.get()` types resolve `HttpPathPending` in the trigger
  namespace (verbatim type import).
- PGlite RLS stamp is split statements (`SET LOCAL ROLE oke_app`,
  `set_config`) — a multi-command batch is rejected by PGlite's prepared
  `query` path. Concurrent identities on the shared connection are serialized.

- Postgres RLS stamps `reserve()` one Bun.SQL slot, then `BEGIN` / `SET LOCAL`
  on that slot. `begin()` plus parent `unsafe()` was deadlocking PgDog
  (`checkout timeout`). Store, journal, clock, and instances share one pool
  of 8; PgDog `pool_size` is 20.
- `oke.*` helpers install again: `toPostgresParams` no longer rewrites
  `jsonb ?` into `$1` when there are no bound values, and `oke.has_scope`
  uses `jsonb_exists`.
- Creating schema `oke` no longer steals domain tables: search_path is
  `public, oke`, and leftover `oke.<table>` rows move to `public`.
- `fx.store(db).select().where()` / `.orderBy()` compile Drizzle
  `eq` / `and` / `or` / `like` / `asc` again against the pinned
  `drizzle-orm@1.0.0-rc.5-169397b` — that snapshot stores
  `StringChunk.value` as a string, not `string[]`.

#### Dev, Keel & create-oke

- Keel KV (`drafts`, `reminders`, `view-prefs`, `webhooks`) is
  `{ durable: true }` and seed writes all four, so Console Store browse
  is not empty after Redis recreates. Seed logs `keys N` for `kv.set`.
- `recurring.spawn` (and GitHub / Slack / form intake) call
  `tasks.create` by name so the Manifest stamps `effects.calls` —
  aliased `fx.call(createTask)` was inferred as `createTask` and
  threw OKE1007 every hour.
- `oke db push` treats drizzle-kit `rename_or_create` as create and
  retries, so a first-time Keel schema no longer fails
  `missing_hints`. Destructive `confirm_data_loss` still stops.
- `oke db push` only manages schema `public` (`schemaFilter`), so it
  does not try to drop `oke` / `oke_console`.

#### Docs

- Homepage starter snippet reads `flows/main/route.ts` after the tree split
  removed `main/index.ts`.

## v0.14.1 — 2026-08-20

### 🐛 Fixed

#### Runtime

- Vault `get` retries once after a stale DEK wrap when master rotation
  commits mid-read. Concurrent reads return the intact value, not
  `INVALID_KEY`.

## v0.14.0 — 2026-08-20

### ✨ Added

#### Runtime

- `fx.json.stream(chunks)` returns HTTP `text/event-stream` (`data:` frames,
  then `data: [DONE]`). Pass `fx.stream(...)` so tokens reach the client.
  JSON flows stay `{ data, error }`.

- HTTP requests install `request.signal` as the ambient abort. `fx.ask`,
  `fx.stream`, and `fx.run` cancel the provider fetch on client disconnect.
  Anthropic `complete` now forwards `signal`.

- `ai.model({ driverId })` opens that protocol instead of the app default.
  `fx.stream(model, { via })` advances after a retryable failure before the
  first chunk.

- `ai.mcpServer(name, { url | command, auth, tools })` consumes an external
  MCP server. Allowlisted tools join `fx.ask` / `ai.agent` on the same
  `fx.call` path as `mcp:<server>/<tool>` (OKE1007 when undeclared).

#### Console — Flows & traces

- `mcp:<server>/<tool>` calls draw one AI node per server and a call-blue
  edge. Trace events label them **MCP call**.

#### Console — Observability

- The AI rail counts `call` effects on `mcp:` resources next to asks.

#### Console — Units & Call API

- Units chips for MCP tools read `Call github → create_issue` and use the
  AI icon.

### ♻️ Changed

#### Runtime

- Prompt `budget.maxCostPerCall` and agent `maxCostPerRun` are enforced at
  runtime. Over-budget asks journal `budget_exceeded` and do not advance
  `via`. Disconnect `AbortError` is not retryable.

- Clock next-run math uses crontab (`*/15`, `@hourly`, IANA `timezone`).
  Leader instances wake in-process; store, lease, catch-up, and Console
  pause stay source of truth. Fall-back overlap fires once.

- SSE responses disable the 10s idle timeout so a quiet token stream is
  not reset. Ollama NDJSON and prompt eval files parse via native JSONL.

- Cloud AI drivers preconnect the provider origin. Memory pressure
  closes idle keep-alive sockets, not in-flight requests.

- Redis KV and signal bind typed `eval` / `xadd` / `xreadgroup` /
  `xack` / `xgroup`.

#### Dev, Keel & create-oke

- Minimum Bun is ≥ 1.4.0. Generated Dockerfiles pin `oven/bun:1.4`.

#### Docs

- AI and fx pages document `fx.json.stream`, HTTP disconnect abort, runtime
  budget enforcement, and `ai.model({ driverId })`.

- AI and MCP pages document `ai.mcpServer` consume vs the served `:6535`
  endpoint, plus Console graph / Units / traces surfaces.

- Signal once / broadcast / live examples now split writer (`fx.emit` in a Flow)
  from listener (`on(signal, flow)` vs `bus.live()`), and Flow no longer claims
  there is no subscribe for live replay.

- Installation, Store Image, and Clock pages match Bun ≥ 1.4.0. Clock DST
  follows crontab (once on overlap, shifted on a spring gap).

### 🐛 Fixed

#### Runtime

- Streaming HTTP runs record duration at stream close, not at handler
  return. Traces stay empty while the stream is open; the completed row
  covers the full generation, not time-to-first-byte.

## v0.13.2 — 2026-08-19

### ✨ Added

#### Runtime

- `fx.deadLetters(signal)` lists dead-lettered messages for one signal.
  Records `read` on `signal:<name>` (inferred, capability-gated). Build
  a `GET /notifications/failed` flow with `fx.json.withQuery`.

#### Docs

- Signal and fx pages document `fx.deadLetters` and a failed-messages
  HTTP flow.

## v0.13.1 — 2026-08-19

### ✨ Added

#### Runtime

- `fx.clock.ago()`, `fromNow()`, and `duration()` — relative instants
  and spans, using the same duration strings as `every()` and `sleep()`.

#### Docs

- Clock, Flow, and fx pages document `ago` / `fromNow` / `duration`
  and replace `now() - 30 * 24 * 60 * 60 * 1000` with `ago("30d")`.

## v0.13.0 — 2026-08-18

### ✨ Added

#### Runtime

- `store.kv(name, { durable: true })` persists that namespace in SQL (`oke_kv`
  JSONB on `DATABASE_URL`). Cache namespaces stay on `REDIS_URL`. Expired keys
  are hidden on read and deleted on write/open.

#### Docs

- Store, Redis/Valkey/Dragonfly recipes, and env/config pages document durable
  KV as a SQL table — not a second Redis.

- Site header adds two square actions before GitHub — a light/dark toggle
  and an npm cube (brand red) linking to the published package.

### ♻️ Changed

#### Docs

- Homepage hero lattice is now an isometric Three.js field — eight rounded
  slabs with real thickness, two-letter lid marks, and a hover / idle lift
  instead of the flat periodic-table grid.

- Homepage hero headline is now two beats — One law. / Eight elements. —
  the Ten exports. line and its proof panel are gone (exports still live
  in the vocabulary band).

### 🐛 Fixed

#### Docs

- Hero lattice no longer flashes white on dark-mode refresh, and the canvas
  stays transparent so the page background shows through. Slabs now use a
  clean two-material keycap build: neutral matte lids with a subtle metal
  edge, and walls painted with each element's color so the depth reads
  clearly in both themes.

## v0.12.0 — 2026-08-16

### ✨ Added

#### Console — Chrome

- `motion` (Motion for React) reserved for near-future ui-next animations; import via
  `motion/react`.

#### Console — Observability

- `fx.ask` stamps driver-reported input / output tokens onto
  WideEvent, Parquet, and Console run rows. Observability AI
  rail shows window totals when present — never a 0-token
  placeholder.

- Console **Runs SQL** (`POST /console/runs/query`, Observability
  SQL tab) — read-only DuckDB over `.oke/runs`. Statement
  guard rejects DDL/DML/external access; isolated session
  sets `enable_external_access=false`; 5s timeout; 1000-row
  cap. Files driver skips re-copy when partition keys are
  unchanged. PII mask is column-key only
  (`RunsQueryPiiProjectionGap`).

- Fleet registry (`oke_instances`) — each process
  heartbeats every 5s (30s TTL) on the existing 1s
  scheduler. `GET /console/instances` joins Clock and
  Journal leases by the unified boot `instanceId`.
  Observability shows `N alive` (unbound is empty, not 0).

- Console **Observability** (`/observability`) — health strip (Vault seal/KEK,
  Store drift, Clock overdue/lease, Signal queue lag, window P95 /
  error rate), top errors from the persisted runs buffer (opens
  Trace detail), and a Bklit composed chart (request volume, error
  count, dual-axis P95). AI cost stays empty until `fx.ask` writes
  run telemetry. Instances chip reads
  `GET /console/instances` (alive ⇔ TTL).

- `oke dev` live Traces bridge: host-app WideEvents POST to Console
  `POST /console/runs/ingest` (secret-gated). Console appends into its own
  runs store → existing `feedRun` / `projectRun` PII mask for
  `GET /console/runs` and `/console/live`. Prod stays opt-in (`oke({ runs })`);
  the bridge env is set only by `oke dev`.

- ui-next trace detail Sheet (shadcn, side=left): row click keeps graph highlight and
  opens a real breakdown — summary counts from EffectKind + logs, proportional
  waterfall bars from EffectEntry timestamps/durations (EDGE_STROKE colors),
  expandable event list, and REQUEST with Manifest method/path plus Shiki-highlighted
  `WideEvent.input`. No RESPONSE section (WideEvent has no output field today).
  `GET /console/runs` / live projection now include masked `input`.

- Console **Kbd** key caps on the command palette, sidebar tooltips,
  Query run/save, Store grid find/undo/redo, and shortcut sheets.
  `⌘1`…`⌘5` hop Overview / Flows / Store / Monitoring / Vault;
  `⌘,` opens Settings; `⌘E` logs out. Caps show ⌘ on Mac and
  Ctrl on Windows.

- Console explorer pages (Overview, Flows, Store, Observability,
  Vault) share a start-panel collapse / expand control on the
  inspector header.

#### Console — Store

- Call API **PII** matches Store Query: handler responses mask classified
  fields by default. Toggle includes audited cleartext (`revealPii`).

- Console Files is a folder browser, not a key table. Slash-separated
  keys become folders with breadcrumbs, list/grid views, and an
  inspector that previews text and images. Operators can upload
  (including drag-and-drop), download, and delete. Browse returns
  `sizeBytes`; `POST /console/store/object` reads one object;
  `POST /console/store/edit` `put`s `patch.body` (`utf8` / `base64`).

- Console Files uploads mint a URL-safe object key (`safeFileObjectKey`
  from `okengine/store`) and keep the original name plus MIME / size in
  `.oke/catalog.json`. When the Manifest has a `file_objects` SQL table,
  Console upserts that row too. Non-ASCII keys on `/edit` are rewritten;
  the old key is deleted. `fx.store(files).put` is unchanged.

- Console Store explorer facet bands (SQL / KV / Files / Index) have a
  show/hide control on each band and an eye menu in the search bar.
  Hidden bands leave the tree; restore them from the menu. The pick
  persists in localStorage. Selecting a resource in a hidden facet
  shows that band again.

- Console Store table rows show live RLS: emerald `ShieldEnergy` when
  enabled, muted `ShieldOff` when disabled (`pg_class.relrowsecurity`).

- Console Store catalog create sheets expose **Advanced** Postgres knobs:
  Indexes (`CONCURRENTLY`, `INCLUDE`, `NULLS NOT DISTINCT`, `WITH`),
  Functions (`SECURITY DEFINER`, `STRICT`, `PARALLEL`, `LEAKPROOF`,
  `SET search_path`, `COST` / `ROWS`), Triggers (`CONSTRAINT`, `UPDATE OF`,
  transition tables, `TRUNCATE`, function args), and Extensions (`SCHEMA`,
  `VERSION`, `CASCADE` — `pg_catalog` refused).

- Console Store **Create policy** Advanced pairs RLS with Gate **policy**
  and **scope** (`gate.public`, `gate.policy`, `gate.scope`) — not the
  Access Module:Action / role catalog. Read / Write / Both stays the
  default. Picks stay on Gate — `TO public` stays on the SQL.

- Console Store **SQL** and **KV** facet bands open a query console (code icon
  on the band). SQL runs DML and DDL through `POST /console/store/sql`
  (`allowWrite` on writes, including `CREATE` / `GRANT` / `EXPLAIN ANALYZE`).
  The workbench has query tabs, session history, a Manifest schema rail
  (tables + columns), run current / selection (`⌘Enter`), run all
  (`⌘⇧Enter`, sequential, stops on the first error), EXPLAIN /
  EXPLAIN ANALYZE, gutter play marks, Prettify, a No LIMIT hint, elapsed
  time, and table / JSON / raw results with CSV copy. A multi-statement
  script opens a result tab per statement. The SQL editor completes Manifest
  tables, columns, and keywords as you type (context-aware after FROM /
  SELECT / WHERE, plus CREATE / ALTER / DROP / EXPLAIN); KV completes
  `list` / `get` / `set` / `delete` / `ttl` and namespaces. Schema collapses
  to a right-edge strip; results collapse to the status bar (Run expands
  them again). KV namespaces expand to inferred value fields (same rail as
  SQL columns). Double-click a tab to rename; Save keeps named queries in
  localStorage (History → Saved). Tabs persist across sessions. KV
  `set(key, value, ttl?)` writes through `POST /console/store/edit` (same
  script Pending Changes emits). `delete` and `ttl` match the `fx.store`
  handle (`ttlMs`); word and call forms work for every command.
  `oke_console` stays refused for raw SQL.

- Console SQL query console toolbar can **include PII**. Default stays
  masked; turning PII on sends `revealPii: true` on
  `POST /console/store/sql` and re-runs the last read (writes stay
  untouched). Results meta shows `PII masked` or `PII visible`.

- Console KV query console has the same **Prettify** control as SQL.
  It rewrites `list` / `get` / `set` / `delete` / `ttl` to call form
  and indents `set` JSON.

- Console SQL query console can **view data as a Gate** — three cards
  (Operator, Public, As). Operator bypasses RLS. Public and As set
  `oke.gate` on postgres / pglite. As picks a user (via their matching
  policy) or a Manifest policy gate. Policies read
  `current_setting('oke.gate', true)`. Memory SQL accepts the pick but
  does not apply session GUCs.

- Console Store SQL band **Schema** opens a visualizer of Manifest tables,
  columns, and relations — declared `.references()` plus inferred `*_id` columns
  (search, auto layout, copy as SQL, smart Colorize, PK / FK / unique icons,
  cardinality icons for many-to-one / one-to-one / many-to-many / self;
  click a related table to dim the rest).

- Console Store SQL table browse can **insert a row** from the grid toolbar
  (Insert data). Empty fields stay NULL; `id` defaults to a UUID. Omit `id` on
  `POST /console/store/edit` to INSERT (`patch.id` required).

- Console Store **Indexes** catalog can **Create index** — the same
  form-and-preview sheet as RLS Policies (templates, table / columns /
  method, plus a free highlighted SQL editor), then `CREATE INDEX`
  through `POST /console/store/sql` (`allowWrite`). Refuses anything
  that is not `CREATE INDEX`.

- Console Store **Functions** catalog can **New function** — the same
  form-and-preview sheet as RLS Policies / Triggers (templates, name /
  args / returns / language, plus a free highlighted SQL editor), then
  `CREATE FUNCTION` through `POST /console/store/sql` (`allowWrite`).
  Refuses anything that is not `CREATE FUNCTION`.

- Console Store SQL folders add **Triggers** under each SQL store. Browse
  uses live `pg_trigger` when the engine has it; otherwise an empty list.
  **New trigger** uses the same form-and-preview sheet as RLS Policies
  (templates, table / timing / events, plus a free highlighted SQL editor),
  then runs `CREATE TRIGGER` through `POST /console/store/sql` (`allowWrite`).

- Console Store tree adds **Expand all / Collapse all** next to search, on each
  facet band (scoped to that facet's folders), and on each store folder.
  Facet bands start open; store folders and SQL Tables start collapsed.
  Selecting a resource re-opens its facet, not the folder. Search still
  expands matching folders.

- Console Store can list the **`oke_console` auth schema** beside app SQL (`oke_operators`,
  sessions, roles, API keys, identities) when `OKE_CONSOLE_AUTH_STORE=1`. Hidden by
  default. Browse is read-only; credential hashes stay masked until audited reveal.
  Edit / delete / raw SQL are refused so operator-plane rows never join `public`.

- Console Store SQL folders add **Indexes**, **Functions**, and
  **Extensions** under each SQL store (app `db` and `oke_console`). Browse
  uses live `pg_*` when the engine has it; otherwise Manifest primary-key /
  unique indexes. Extensions list built-in contrib packs with an enable /
  disable toggle (`CREATE` / `DROP EXTENSION`). A Library sheet searches
  and adds external packs (TimescaleDB, PostGIS, pg_cron, DuckDB, plv8,
  FDWs, …) by name, alias, or category. Memory keeps the catalog
  in-process. The SQL editor does not complete these as tables.

- Console Store SQL folders add **RLS Policies** (`__policies`). Browse lists
  `pg_policies`. Create policy reviews `CREATE POLICY` (and optional
  `ENABLE ROW LEVEL SECURITY`) before it runs. **Templates** opens a flush
  rail beside the form (SELECT / INSERT / UPDATE / DELETE / ALL, owner,
  `oke.gate`, joins, restrictive extra check). `oke_console` stays read-only.

- Console Store Extensions can **upgrade** to the newest packaged version
  (`ALTER EXTENSION … UPDATE`). The name chip shows the current version and
  an Upgrade action (pgvector `0.8.0` → `0.8.6`). Names link to the project
  page or Postgres docs.

- Console Store replica-lag chip follows the newest touching run from the live
  runs buffer (same `/console/live` merge as Traces) and uses the Traces
  duration cool→hot palette (emerald → yellow → rose). Falls back to the
  store-list snapshot when the buffer has no lag.

- Console Store **PII chip** toggles masking for every classified column on the
  current browse page. Off (amber) sends audited `revealPii: true` on
  `QUERY /console/store/query`; on (sky) remasks. Switching tables remasks.

- Console Store browse **Import / Export** in the grid toolbar. Export downloads
  the current page (or checked rows) as CSV or JSON. Import parses CSV/TSV/JSON,
  matches rows by `id`/`key` already on the page, and stages writable cells as
  uncommitted changes (PII `[redacted]` values are skipped). Does not insert new
  rows — there is still no `/console/store/add` endpoint.

- Console Store JSON cells (KV `value`, Index `meta`, and JSON strings) show a
  trailing **Open as table** icon. It opens a sheet with a flattened field table
  plus a full-height JSON editor. On writable KV/SQL cells, table fields and
  JSON source both edit in place and stage the reconstructed object as an
  uncommitted change.

- Console Store KV browse adds **TTL** and **size** columns. TTL is remaining
  time from the driver (`PTTL` on redis; intended TTL on memory) and is
  editable in the grid (`30m`, `1h`, or empty to clear). Size is the UTF-8
  JSON byte length of the value, and updates as you stage edits. **Add key**
  upserts via `POST /console/store/edit` (no `/console/store/add` endpoint).
  Value-only edits now preserve remaining TTL instead of wiping it.

- **Console ui-next Store page (v1)** — read-first browse at `/store`: facet
  tree, schema, masked SQL row browser with audited reveal, KV/files/index
  browsers with honest “not PII-classified / no SQL-grade masking” copy, and
  reverse readers/writers linking to Units/Flows (no edit/delete/SQL console).

- **Console ui-next Store page (v2)** — browse is now a virtualized data grid
  (TanStack Table + Virtual, Base UI chrome) with column sort, find-in-page
  (honest “increase Limit to search more rows” copy), and safe mutations:
  - Edit (SQL/KV) runs dry-run preview → typed `EDIT` + reason in production;
    PII-masked cells require audited reveal before edit and the client strips
    any `[redacted]` placeholder from the patch.
  - Delete (all four facets) requires typed `DELETE` + reason in production.
  - Server `applyEdit` rejects a patch value equal to `[redacted]` on a
    classified PII column so the mask can never overwrite real data.
  - No SQL Insert UI (no `/console/store/add` endpoint); KV “add” is edit/set.
  - No server-side column WHERE filters yet — v1 find/sort are client-side on
    the fetched page only.

- Console Store SQL band **Performance** view — slow queries, cache hit
  rate, and live lock blocking from `pg_stat_statements` / `pg_locks`
  (`QUERY /console/store/sql/stats` and `/locks`). Structured
  `PgStatStatementsNotPreloaded` / `Unsupported` / `NotCreated` instead
  of a generic 500. Index Advisor is opt-in: Enable when
  `pg_available_extensions` lists `index_advisor`, otherwise a CTA to
  pin `oke-postgres-advisor:18-alpine`. Suggest copies `CREATE INDEX`
  DDL and does not create indexes.

- Local `postgres` / `pgvector` recipes preload `pg_stat_statements` at
  postmaster start. Timescale keeps `timescaledb` first
  (`timescaledb,pg_stat_statements`). `supabase/postgres` and Yugabyte
  commands are unchanged. Opt-in `oke-postgres-advisor:18-alpine` emits
  `Dockerfile.postgres-advisor` (hypopg + index_advisor). Default
  `postgres:18-alpine` is unchanged.

- ui-next seed now fills all four Store facets with real data (previously
  schema-only): SQL `bookings` 5 rows / `shipments` 3 rows (with a PII
  `email` column), KV `holds` 4 keys, Files `uploads` 3 objects (one
  non-ASCII key for warnings), Index `docs` 4 vectors. Seeded via
  `seedUiNextStoreData` in both the Vite dev plugin and the Playwright
  fixture.

- `fx.store(index).list(limit?)` returns stored documents (id + meta,
  no embeddings) on every index driver. Console Index browse uses it
  so an empty search lists the catalog.

- Store query performance: preload vs `CREATE EXTENSION` vs unsupported
  on Postgres / Timescale / Supabase Docker / Neon / Supabase / Yugabyte
  / Cockroach pages. Index Advisor opt-in image documented on the
  Postgres recipe.

- Store KV **Performance** (`QUERY /console/store/kv/stats`) — Redis-wire
  `INFO` / `COMMANDSTATS` / `SLOWLOG` / `LATENCY` on the KV band.
  `memory` returns `KvStatsUnsupported`. INFO is instance-wide
  (`StoreKvStatsServerWideGap`). SLOWLOG args collapse until reveal
  (`StoreKvStatsSlowlogArgsGap`). No `MONITOR`, no invented hot-keys.

#### Console — Vault

- Console Vault **Add** (`+`) creates a secret or config from the
  operator plane as well as from `vault.secret` / `vault.config` in
  source. Metadata lands in `.oke/vault-contracts.json`; the value
  uses the same write path as Set. A review dialog (name +
  fingerprint) pauses before the write — same as set / rotate.
  Rows show a `console` chip until the name is declared in the
  Manifest.

- Console Vault is a security instrument, not a filter-and-empty-state.
  Deep search (`is:unset`, `is:blast`, `from:.env.local`, `reader:`,
  `fp:`) ANDs over name, fingerprint, readers, and winner. Posture chips
  and a scan board surface unset, blast, shared, dormant, and overdue
  contracts. Resolution is a lock-path. Security (verify chain, rotate
  master, fingerprint export, CLI copy) lives in one sheet. Values stay
  write-only.

- Console **Vault** page (`/vault`): fingerprints-only list + backend
  status, set / rotate via typed confirm, and master rotation through
  `POST /console/vault/rotate-master` (one batch, `remaining` honest,
  `ROTATE_MASTER` + reason). Any operator in the same process may
  continue; overlapping batches return `VaultRotateBusy`. Generated
  master key is shown once and never logged. Audit verify is
  `GET /console/vault/audit/verify` (`ok`, `brokenAt`, `reason`, `row`).
  Backup stays on the CLI. The Console never accepts a master key in
  the HTTP body.

#### Console — Flows & traces

- Boot wires `drivers.runs` (`files` in `dev`/`prod` at
  `.oke/runs`, `memory` in `test`). `oke replay` and host
  recording share that root. create-oke templates install
  `@duckdb/node-api`. `runs.keep` deletes old Parquet
  partitions (`7d` in `dev`, `30d` in `prod`). Console
  `listRuns` unions live ingest with disk so Traces survive
  a Console restart.

- ui-next Flows split-view is bidirectionally interactive: clicking a flow node filters the
  Traces list (`flow = X` advanced clause), clicking a signal node filters to runs whose flow
  emits or consumes that signal, and clicking the canvas clears the filter (removable chip in
  the filter row).

- ui-next Trace detail sheet supports sticky effect focus — click a waterfall bar, overview
  segment, or event row to pin emphasis (click again to release).

- ui-next Replay is now visible: a Motion playhead sweeps the waterfall while bars grow as it
  crosses them, the hero duration counts up in sync, and
  the Flow graph pulses along the causal chain. All motion respects reduced-motion settings.

- ui-next Traces pane parity: contextual `formatDuration` (μs / ms / s), status row
  tint + trigger icons (HTTP / Signal / Clock), persistent selected accent, hover
  Replay + Copy run ID, and All/Errors + duration-threshold filters over the scoped
  runs list. `POST /console/traces/replay` now re-invokes through `runReplay` (same
  path as `oke replay --request-id`), not a log-only stub.

- ui-next trace detail Sheet surfaces the **Gate** element: summary chip from
  `run.gates`, plus a Gates section with Manifest kind/description (e.g.
  `member` · policy · Signed-in member on `support.triage`).

- ui-next Request section is a protocol frame: method-colored rail, Body with
  Fields/Raw toggle (typed key·value rows + per-field copy), byte size, and
  line-numbered Raw JSON.

- WideEvent / Console runs project optional **`output`** (flow return value),
  PII-masked like `input`. ui-next trace sheet shows an Output protocol frame;
  seeded skyport runs include realistic outputs (failures omit them).

- ui-next Traces duration filter uses shadcn Base UI `Select` with cool→hot
  colored dots on each threshold (Any / >10ms…>5s), matching row duration tones.

- ui-next Traces **Advanced** filtering: progressive-disclosure dimension query
  (`flow = X AND cache = miss AND duration > 1s`) with presets, chips, and
  expression editor — same language as Runs (§9.11), client-side on the scoped list.

- ui-next eight-element HugeIcons vocabulary (`ELEMENT_ICONS`) aligned with site
  Lucide; Traces trigger icons and Flow graph nodes share Flow / Signal / Store /
  Clock / Gate / Vault / Channel / AI glyphs.

- `bun run dev:console-next:seeded` (`OKE_CONSOLE_NEXT_SEEDED=1`) boots the same Console
  kernel + skyport Manifest + seeded WideEvent chain as the Playwright ui-next fixture,
  so opening http://127.0.0.1:6537 shows a real Flows graph and Traces (click → highlight).
  Terminal prints URL, claim code, and a one-line seed summary.

#### Console — Units & Call API

- `dev:console-next:seed` Units tree is a full work-management HTTP
  surface: CRUD on tasks, comments, projects, documents, attachments,
  spaces, tags, goals, members, views, and forms,
  plus custom routes (archive, assign, complete, follow, QUERY
  search, PUT drafts, HEAD health). Call API binds every HTTP flow.

- ui-next Units ↔ Flows connector: `/flows?flow=<id>` seeds the graph/Traces
  filter and fitView; Units contract header has **Open in graph**. Recent
  activity strip shows real buffered call count / error rate for the selected
  flow (honest empty when the Console runs buffer has nothing in-window). Units
  subscribes to `useRuns` + `/console/live` like Flows.

- ui-next Units **Platform failure modes**: derived only from this flow's Gates
  - request schema with HTTP-encoding truth (`Unauthorized` 401 · `Forbidden`
    403 · `RateLimited` 429 · `ValidationError` 422) — not OKE#### codes and not
    Call API chrome's default-400 quirk. Declared Flow errors stay a separate
    tier.

- Console `POST /console/flows/invoke` executes the target flow on a bound host via
  invoke-as (assumed identity scopes) — no more stub `echo` / `inv_*` responses. Fail-closed
  when the host adapter is unbound. Optional `pathParams`; response includes `status` /
  `failure` / `runId` when the host provides them. Kernel `execute` accepts
  `trustedInvoke` for console-trusted principal injection outside `env: "test"`.

- ui-next **Units** page (`/units`): Manifest flows grouped by unit, contract panel
  (request/response schema rows, typed errors, gates, effects), and session-authenticated
  Call API wired to real invoke-as.

#### Console — Auth & shell

- Console claim **Generate** mints a first-operator password that
  meets Console policy (12+ upper, lower, number, special) and
  copies it to the clipboard.

- `oke console claim-code` prints the first-admin claim mirrored to `.oke/claim-code`
  (mode 0600) on Console boot while setup is open; cleared after a successful claim.
  Same code still prints once to the boot log.

- `bun run dev:console-next` boots an ephemeral Console kernel on :6533 beside Vite
  and prints the claim code in the same terminal (also mirrored to `.oke/claim-code`).
  Uses `bunx --bun vite` so the Console graph runs under Bun (not Node).

- ui-next operator login when setup is closed: Email + Password (TanStack Form + Zod +
  shadcn Field) posts to real `POST /console/session/login`, stores `oke_console_at` on
  success, and surfaces `AuthFailed` / `AuthRateLimited` errors. Same ConsoleChrome
  shell as claim. Gate extended in `test:console:setup-ui-next`.

- ui-next authenticated shell (Phase 3): TanStack Router (`/` pre-auth, `/overview` ·
  `/flows` · `/store` guarded shell). Claim and login success navigate to `/overview`.
  Sidebar-07 layout collapsed by default, OKE logo header, Overview/Flows/Store nav with
  honest Empty placeholders.
  Unauthenticated shell visits redirect to `/`. Gate: `test:console:setup-ui-next`.

- Parallel Console SPA scaffold at `src/console/ui-next/` (React + Vite + shadcn/Base UI +
  TanStack Form/Query + HugeIcons) with a real first-admin claim page wired to
  `/console/setup/status` and `/console/setup/claim`. Existing `src/console/ui/` is unchanged;
  cutover is not yet. Gate: `bun run test:console:setup-ui-next`.

- ui-next shell chrome: OKE wordmark + light/dark/system theme toggle (official shadcn Vite
  ThemeProvider, `oke-console-theme` storage, no next-themes).

- Console sidebar **Fast** opens a ⌘K command palette (navigate, theme,
  settings, logout). **Settings** is a dialog with operator identity and
  the theme toggle. **Logout** posts `/console/session/logout` and
  returns to sign-in.

#### Runtime

- `http.resource(path, ops)` chains `.gate(...)` and `.live()`
  like `http.get`. Gates apply to every verb; live marks list and get.

- `gate.all(...members)` reuses a gate chain. `.gate(write)` flattens
  the handle (and plain arrays) left to right. The compiler expands
  `.gate(write)` and `.gate(...WRITE)` onto `flow.gates`.

- `.gate.public` is the unauthenticated sentinel — same as
  `.gate(gate.public)`, without importing `gate`.

- Handwritten HTTP lists prefer the Stripe envelope (`out` is the item
  array, `fx.json.withQuery(rows, input)`). Extra keys auto-eq except
  path `id`. `fx.json.with(page)` stays for an already-built pager.
  Any other declared `out` is still valid.

- Official managed vault providers now include Azure Key Vault,
  GCP Secret Manager, Doppler, and 1Password Connect alongside
  AWS Secrets Manager. Set `drivers.vault` to `"managed"` and
  `OKE_VAULT_PROVIDER` to the id. Cloud SDKs stay optional peers;
  Doppler and 1Password use `fetch`.

- `http.query()` — RFC 10008 safe, idempotent HTTP trigger that still carries a JSON body.
  `Content-Type: application/json` is required (missing → 400 `InvalidQuery`; other types → 415
  `UnsupportedMediaType`). Invalid JSON is 400 with no sniffing. QUERY responses and 405s that
  allow QUERY advertise `Accept-Query: "application/json"`. CORS default methods include QUERY;
  CSRF treats QUERY as safe (like GET). The client always sends a JSON body on QUERY (`{}` when
  only path params remain).

- Browser `GET` (`Accept` prefers `text/html`) paints the JSON envelope in
  traces chrome — flush h-10 strips, hairline /60, status + handler latency
  - cache (hit / miss / none), a right-rail Routes tree (static GET links;
    POST and `:param` listed),
    line numbers, copy, Pretty / Raw (compact stays on the same page). `curl`,
    `Accept: application/json`, `?format=json`, and `/_/` · `/_oke/` stay JSON.

- Console operator reads `store/query`, `gates/simulate`, `gates/powers`, `access/effective`,
  and `channels/preview` now bind QUERY. `store/preview` stays POST (audited dry-run).

#### Dev, Keel & create-oke

- create-oke `standard` / `advanced` ship a Vite 8 `web/` SPA.
  Vite owns `index.html` and proxies `/notes` · `/health` ·
  `/_oke` to the app. `bun run web` after `oke dev`.

- Keel lists speak PostgREST v16 read grammar: `col=eq|neq|gt|gte|lt|lte|like|ilike|in|is|match|imatch`,
  `not.`, `like(any).{…}`, nested `or=` / `and=` / `not.and`, `order=col.desc.nullslast`,
  `select=id,alias:col`. `store.resource` now accepts `not.`, `is.not_null`, quoted `in.()`,
  and nested `or`/`and` groups.

- `bun run dev:keel:reset` tears down the keel Compose stack
  (`oke docker clean --yes`) and deletes `.oke/`, `.env.local`, and
  generated Docker extras so the next `dev:keel` is a first boot.

- `defineSeed({ name, description })` labels this app's seed
  (template or example). `oke dev` asks `Seed keel (Featured
  Harbor GA story + volume + vault stubs)?` and `.oke/state.json`
  stores that id — a different name re-prompts. Not a global seeded flag.

- `examples/keel` is a work-management OKE app (not a create-oke
  template) for `oke dev` against Compose — Postgres, PgDog,
  Redis, RustFS, Mailpit, Meilisearch, and llama.cpp. Featured
  Harbor GA task chain, stub GitHub/Slack ingest, `bun run
  dev:keel`, then `oke db seed`.

- Keel pins `images.pgdog` so Compose puts PgDog in front of
  Postgres. `DATABASE_URL` is the pooler (`:6432`);
  `OKE_STORE_SQL_URL` stays the direct host.

- `create-oke` asks **Add a reverse proxy…?** (Caddy / Traefik / nginx / No) and persists
  `proxy` in `~/.oke/create-defaults.json`. Flags: `--proxy <id>` / `--no-proxy`.

- nginx image recipe (`nginx:1.27-alpine`) — generated `nginx.conf` reverse proxy on :80;
  companion docs under Recipes → nginx.

- `playwright.ui-next.config.ts` always records trace + screenshot + video; after
  `bun run test:console:setup-ui-next`, `bun run test:console:setup-ui-next:report`
  opens the HTML timeline report.

- `oke-images` skill (`.agents/skills/oke-images/`) — probe
  registries and bump Compose pins in catalog, recipes,
  templates, Keel, and docs without inventing tags.

#### Docs

- Docs site machine surfaces for agents: spec-compliant
  `/llms.txt` (absolute links, curated sections, Optional rest),
  `/llms.json`, `/llms-full.txt` with teaching-figure fallbacks,
  `/llms/agents` (the AGENTS.md contract), `/robots.txt` (allow-all
  including named AI crawlers), and `/sitemap.xml`. Per-page markdown
  is `/llms.mdx/docs/⟨slug⟩`; `/content.md` and `.md` still resolve.
  HTML docs pages advertise `rel="alternate"` `type="text/markdown"`.

### 💥 Breaking Changes

- Global password policy defaults are now minLength **8** with uppercase, lowercase, number, and
  special character required (`DEFAULT_PASSWORD_POLICY.requireSpecial`). Previous defaults were
  minLength 12 with letter + number only. Override via `gate.auth.passwordPolicy` /
  `createOperator({ passwordPolicy })`. The special-character option is named `requireSpecial`
  (failure reason `requireSpecial`); do not use `requireSymbol` on password policies.

- Stack env is project `.env.local` only. Vault resolution is
  driver → `process.env` → `.env.local` → (optional) `dev-fallback`.
  `oke docker` merges stack keys into `.env.local`; compose `env_file`
  is `../.env.local`. `COMPOSE_ENV_REL` is `.env.local`. The
  `.env.docker` file and resolution source are gone.

- Console routes are now `/overview` (graph + Traces), `/flows` (explorer),
  `/store`, and `/vault`. Unknown paths (including `/units`) are 404 —
  no legacy rewrite. Dev scripts are `dev:console` / `:seed` / `:fresh`
  (the `-next` suffix is gone).

### ♻️ Changed

#### Console — Chrome

- Explorer folder rows (`db`, Tables, unit folders) use the same
  `text-xs` as leaf rows — the group token had no size and read larger.

- Signal uses Hugeicons `InternetAntenna03` everywhere (Units
  bands, live flags, traces, graph) — was the slashed `Radio01`.

- Console tab chrome uses the O mark favicon, title **okengine Console**,
  and an operator description meta (was a generic icon and "oke Console").
  Module routes prefix the page name (`Overview · okengine Console`).

- Console data tables drop the muted header fill and use the same
  hairline / hover as explorers: Store browse, query results, files
  list, JSON inspect, and Vault fingerprints. Store browse restyles
  the row checkbox at the table, not the shared control.

- Console sidebar: the graph/traces page is **Overview** (`/overview`);
  the Manifest catalog is **Flows** (`/flows`). `/units` redirects to
  `/flows`. Sign-in lands on Overview. Legacy `?next=/units` rewrites
  to `/flows`. The Flows explorer search placeholder is **Search
  flows…** (was units).

- Schema type badges use one hue per type (string teal, integer blue); rose stays on risk pills.

- Console sheets share one flat language: full-bleed fields (no boxed
  inputs), text toggles instead of chips, and a flush Cancel | action
  footer. Create policy, index, function, trigger, insert, KV add, edit,
  confirm, pending changes, and the extension library all use it.

- Console theme toggle is strip tokens (ink when active, icon-only when
  idle) — no sliding pill, no muted chip. Same control in Settings.

- ui-next theme tokens match SACP web zinc (tuned dark card/muted + chart/sidebar).

#### Console — Observability

- Observability SQL Run is a stretch strip token; the PII
  gap note is hairline text. KPI labels use tracking 0.08em
  and `/60` hairlines. Error rows open the local Trace sheet
  instead of navigating to Overview. Leftover `monitoring-*`
  slots are `observability-*`.

- Console explorers share the Overview traces language: flush rows,
  bare tinted icons, tabular counts, and a full-height selection rail.
  Flows, Store, Vault, and Observability lists plus detail headers drop
  boxed wells. Advanced on Flows is an icon control like Traces.

- Console inspector identity (Vault / Store / Units) matches
  the Observability Query / Metrics header: one h-8 strip.
  Title, kind, and env / copy sit on one centered baseline;
  risk, PII, Set, and Rotate stay full-height strip tokens.
  Vault posture and Units activity use the same stretch bar.

- Console explorer tokens encode traces chrome: stretch
  toolbars, `EXPLORER_STRIP_*` bars, flat icon buttons
  (no bordered wells). Search, filters, Query, Call, Vault,
  and Monitoring strips use those tokens — selected ink only.

- Console Monitoring Metrics / SQL tabs and the Query header
  are flush strips (no pill tabs, no blur header). Sidebar
  module icons are flush in the rail — hover fill, no chip.
  The brand cell and explorer search / identity / command
  headers share h-10 — between the old 32px strip and a
  full 48px rail square.

- Console sidebar order is Overview / Flows / Store / Monitoring /
  Vault. Monitoring uses the chart-analysis mark.

- Console Monitoring is now **Observability**. Canonical route is
  `/observability`; `/monitoring` keeps a search-preserving redirect
  (bookmarks and `?next=`). Sidebar, command palette, and digit `4`
  point at the new path.

#### Console — Store

- Store KV uses Hugeicons `Braces` on the band (same `{ }` mark
  as site Store docs). Leaves use a job glyph — drafts,
  reminders, view prefs, webhooks — instead of the same key on
  every row.

- Store Index / KV leaves skip the folder wrap when a store has
  one child with the same name (`comments` → `comments`). Files
  already did this for a single bucket.

- Console Store Query PII uses the view / view-off glyph. Gate keeps
  the shield so the two toolbar controls no longer share an icon.
  The query command strip matches Call API: full-height, square
  tokens (Gate / PII / Schema / Run). Gate As picker drops the
  User/Policy tray and rounded rows for flush list chrome.

- Console Gate picker (Store Query and Call API) is a flush
  strip: Operator / Public / As keep the access diagrams;
  Operator and Public show a one-line hint; As still opens the
  user/policy list.

- Console Query results toolbar matches the command strip:
  h-8 flush tokens, hairline /60, no boxed icon wells.

- Console index browse Search / topK lives on the grid toolbar
  (one strip — no second search row). Sidebar nav idle icons sit
  at 40% ink; the active module is a solid accent chip.

- `fx.store(index).driverId` is the configured driver before first
  I/O (was a gated function, so seed treated Meilisearch as memory
  and wrote one vector blob). Keel `dev` pins `meilisearch`.
  Index browse promotes title / identifier columns.

- Console Index browse is a search box, not a vector probe. Type a
  phrase to rank documents by id and stored meta (Meilisearch uses
  full-text `q`). Paste `1, 0, 0` to run an ANN probe. Opening the
  index lists documents immediately.

- Console Overview graph is a radial hub, not a spaghetti of every
  flow × effect. OKE sits at the center; the eight elements orbit it;
  each element's kinds sit on a middle ring (Store SQL/KV/Files/Index,
  Gate policy/scope/rate/flag, Channel email/SMS/WA/Push, and the
  rest); units sit on the outer ring with live heat from Traces. Hover a unit
  to light the elements it touches. Click a unit or flow for a 1-hop
  neighborhood; click an element disc to fan its resources. Map
  breadcrumb returns to the hub. Opening Overview runs the orchestra:
  random notes from the traces ledger land as new rows and light that
  request's path on the hub (paused while a run or neighborhood is open).

- Console Files treats the **bucket** as the inspectable unit. A
  singleton `store.files(name, { buckets: [name] })` is one tree leaf
  (no `attachments → attachments`). The list payload may include
  `driverId` (`memory` / `fs` / `s3`) so the tree and header can show
  where bytes live. Click a file to open a right-side sheet (same
  chrome as SQL / KV row detail) so the folder list stays full width. The sheet previews images, PDF, video, audio, and text (pretty JSON, CSV table).
  The toolbar is path + find + view + upload + delete + refresh.

- Console Files upload shows the original name (Unicode OK) and a
  generated ASCII key. The browser lists and searches by original name.
  Existing non-ASCII objects keep the `non_ascii_key` warning until
  they are re-uploaded.

- Console Store **Create policy** is easier to scan: table and behavior
  share a row, `FOR` is a compact command strip, Gate / Rows are
  chaptered, and the SQL preview stays pinned above Create. `USING` and
  `WITH CHECK` appear only for the commands Postgres accepts.

- Console Store **Create index**, **New function**, and **New trigger**
  match that layout: compact template chips, paired fields, chaptered
  Options, and a pinned editable SQL dock above Create. Choice rows
  (Language, Method, Timing, FOR) keep the label on the same line as
  the chips so they do not read as empty field headers.

- Console Store SQL catalog folders use `sql:db/indexes` (and
  `functions` / `triggers` / `extensions` / `policies`) instead of the
  `__indexes` reserved prefix. Query still accepts the old `__` names.

- Console Store **Extension library** Install reviews required extensions and the `CREATE EXTENSION` SQL (requires first) before enabling a pack.

- Console Store **Extension library** is a marketplace sheet: featured Timescale / Cron / PostGIS cards, search + category select, and an installed badge — not a flat list.

- ui-next Store browse adopts a single toolbar + row-detail Sheet layout (SACP-style chrome):
  Refresh, find-in-results, sort indicator, Writers/Readers popover, tenant, page size, and row
  count on one row; column headers carry PK/type glyphs from the Manifest; double-click a row for
  Fields/JSON detail with the existing audited Reveal, edit, and typed-confirm Delete. No Insert /
  Export / pagination arrows — those have no real backend endpoints. Seed bookings gain an Arabic
  `note` so mixed RTL/LTR cells render without breaking column alignment.

- ui-next Store resource pane is now an edge-to-edge explorer workbench: compact identity
  chrome (status chips on the right, PII copy on the chip tooltip), a command strip with
  growing find, a spreadsheet grid (PK / PII / numeric headers, cell focus ring, compact
  audited reveal), and an IDE-style status bar. Instructional banners are gone.

- ui-next Store grid is now the beUI editable Table: inline cell edit (commit on
  blur/Enter), row-handle delete (typed confirm, no Insert), selection, sort,
  resize, and reorder. PII-masked cells still use audited Reveal; JSON/RTL/numeric
  cells keep their formatters. Find, undo/redo, column visibility, and the status
  bar stay on the command strip.

- ui-next Store grid stages edits locally: dirty cells fill brown with tan
  text; a selected range is navy with a 2px primary outline on the head cell.
  Changes opens a Pending Changes sheet (Visual diffs + SQL, Clear All /
  Commit All, ⌘S). Click selects a cell, click again or type to edit, drag
  to multi-select (paste/type fills). The row-detail Sheet is gone from
  browse — edits stay in the grid until Commit All.

- Console Store Query / KV performance headers use the shared
  identity strip: one baseline for title, ref, and actions. The
  Index Advisor pin note lives in the limitation banner, not the
  h-10 chrome.

- Console Store Schema find is the explorer search field
  (flush, no magnifying-glass overlay). Table count stays
  tabular and unclipped.

- Console Store SQL / KV Query identity uses the shared
  header strip: one baseline for title, ref, and statement
  hint. Store / tenant pickers are flush tokens, not pills.

#### Console — Vault

- Console Vault list rows are two lines: description + risk on the
  first, env name and readers on the second. Healthy rows drop the
  trailing set/config word. Band hints live on the section title.

- Console Vault detail is one path: identity, a next-action
  banner with the verb (Set / Rotate) when something is
  wrong, a posture strip (from / read / readers / blast),
  then the lock path as a first-hit-wins spine. Pick a
  layer to copy its fill command in the row. Fingerprints
  and readers stay flush lists. Shared and in-flight runs
  sit on the posture strip / blast banner — no Advanced
  dump. One Set or Rotate on the page, not two.

- Console Vault set / rotate drop the typed `SET` / `ROTATE` phrase.
  Pick a reason chip (`scheduled`, `leak`, `provider`, …) or **other**
  and type a note. Submit opens a review dialog (name, fingerprint,
  reason) — Cancel aborts; Confirm is the write. Add uses the same
  dialog. Rotate-master still types `ROTATE_MASTER`.

- The `env` vault driver lock-path matches vault/managed: driver →
  `process.env` → `.env.local` → (optional) `dev-fallback`. Console
  writes still persist to `.env.local`.

- Console Vault lock-path paints the winning layer emerald (same hit
  tone as the docs figure). Winner / last-read / readers / blast
  briefing rows carry icons. The first lock-path step is always
  `driver`; its chip shows `built-in`, `managed · aws`, or
  `simulate` (env driver) on the same line.

- Console Vault lock-path `simulate` / driver-kind chip uses emerald
  ink on the won wash (not muted-foreground) so contrast holds in
  dark mode.

- Console Vault list bands (Secrets / Config) collapse like Store and
  Units. Row wells use posture color and icon (overdue clock, blast
  alert, config source) instead of one gray key.

- Console Vault lists declared contracts only — undeclared
  `process.env` keys no longer appear as secrets. Seeded keel vault
  is five secrets plus four public config values (origin, API, docs,
  workspace) with winners across driver / process.env / .env.local.
  Overdue chips say `overdue`; hover explains the rotate window
  (`Last read older than rotate 90d — never-read counts`). Secrets
  that must not rotate declare `rotate: "never"` (omit is the same);
  Console shows `no rotate`.

#### Console — Flows & traces

- Overview orchestra (random minted traces) runs only in
  `dev:console:seed`. Live `oke dev` Traces stay operation-based
  — Clock, HTTP, Call API — not cloned ledger notes.

- Console lookback and facet tokens are flat text (15m / 1h / 24h /
  7d, Vault posture, Flows filters) — no muted segment well.
  Selected lookback fills the strip (`bg-muted/70`).
  Filter tokens hover-fill the strip (Traces All / Errors / duration,
  Call dock, schema toolbar, sheet tabs).

- Console overview Store spoke shows only SQL / KV / Cache /
  Files / Index. Named KV namespaces (`drafts`, `reminders`,
  `view-prefs`, `webhooks`) fan when Store is focused.

- Console Traces list row no longer shows Replay — that action lives
  on the trace detail sheet.

- Console Traces list row shows cache status before duration: flash
  for hit, slashed flash for miss, muted unavailable for not
  applicable (`run.cache`). The detail sheet repeats the same mark
  next to the trigger kind.

- Console Traces filters drop the pill well: All / Errors are flat text
  toggles and duration is a borderless select. Advanced visualizes
  applied clauses (`trigger  =  signal`) instead of a raw query dump;
  presets toggle those clauses. `SelectTrigger` now accepts `flat`.

- ui-next Traces filter chrome: title, Advanced (icon + count), and live status share one header; All/Errors + duration sit on a single non-wrapping row with the duration select filling leftover width — no more wrap that stranded Advanced on a second line.

- ui-next Flow graph visual craft: per-kind HugeIcons + accents (Flow/Store/Signal/AI),
  color-coded bezier edges for reads/writes/emits/calls, `@dagrejs/dagre` LR layout,
  selection glow + desaturated dim, tighter unit-group bounds, and a pannable MiniMap.

- `oke dev` request lines append the WideEvent / run id after the
  timestamp so a Console `GET /console/vault` line can be pasted
  into Traces or `oke replay --request-id`.

- Console Trace / Flows Gates heading matches Waterfall:
  title and count sit together on the strip, not
  justify-between.

#### Console — Units & Call API

- Console Units tree lists HTTP flows by method:
  GET, POST, QUERY, PATCH/PUT, DELETE (then name).
  Was alphabetical, so `delete` sat above `get`.

- Call API Response status uses the same traces cache glyph as
  the Traces list (`CacheGlyph`: sky flash / amber flash-off /
  muted unavailable) beside `200`, then duration. Reveal-PII
  invokes skip auto-cache and do not invent a hit.

- Console sidebar hops restore the last Flows / Units / Store / Vault
  URL (selected trace, flow, resource, contract) instead of wiping
  the module back to its empty landing.

- Seeded Console Call API runs against the same Store as browse.
  `issues.list` returns rows, `issues.create` inserts, `attachments.delete`
  returns the deleted object. A leftover `:id` path token is `NotFound`,
  not a fake 200. Path fields prefill keel seed ids.

- Seeded Console list Call API takes query + pagination: `q`, `teamKey`,
  `limit`, `offset`, `cursor`, `orderBy`, `order`. The response includes
  `items`, `count`, `total`, `limit`, `offset`, and `nextCursor`.

- Console Call API Response has an expand control that opens the full
  JSON in a wide sheet (copy included) so long list payloads are readable.

- Console Call API body fields sit on a container grid that drops from
  five columns to one as the dock narrows.

- Console Traces toolbar uses the same explorer search as Units /
  Store / Vault (`Search traces…`) instead of a title. The query
  matches flow, unit, trigger, cache, error, and run id.

- Units explorer bands and folders start collapsed (search still expands matches).

- Console Units inspector is a vertical workbench: contract briefing
  above, Call API docked below (always visible). Request/Response sit
  side by side; identity, Fields/Raw, Reset, and Call live on the dock
  toolbar — no more scrolling past a long contract to invoke.

- Console Flows contract no longer lists derived Platform failure
  modes (401/403/422/429 from gates + schema). Declared Flow errors
  stay. Gates remain in their own section.

- Console Flows, Units, Store, and Vault share one explorer language:
  28/72 split, h-8 search toolbar, tinted band headers, sky selection
  rail, sticky identity header, and the same Empty pane. Vault search
  and posture chips live in the left explorer (not a page-wide bar).

- ui-next Units tree: trigger bands (HTTP, Signal, …) are bordered, clearly separated sections with chevron + tinted kind-icon headers; unit folders also show chevrons and nest flows under a guide line — both levels collapse/expand (auto-reopen when the selection is inside). Trigger glyphs are now distinct per kind (API / radio / calendar / timer / store / function) with matching icon wells in Traces.

- ui-next Units Call API is trigger-aware: HTTP keeps method/path + body; call-only keeps
  `flow.in` with a bypasses-caller note and Manifest callers from `effects.calls`;
  cron/every prefer lease-gated `/console/clock/run-now` when a Manifest clock soft-joins,
  otherwise honest empty-input invoke fallback; signal keeps handler invoke with copy that
  it does not test bus delivery physics.

- `fx.ask` stamps `RunTelemetry.promptVersion` and adds cost only when
  the driver supplies `usage.cost` greater than zero. Token counts
  persist on the ask journal. `oke dev` attaches the host AI runtime
  so Call API asks reach `GET /console/ai`. Child-process HTTP asks
  still have a separate journal (no ingest bridge).

- Console Call API Response (and Body / Path params
  chapters) use the shared explorer strip: 0.08em
  heading, ink status, flush JSON rail — no padded well
  or status chip.

- Console Call API expanded Response sheet header is the
  same strip: stretch copy / close, hairline before close,
  no absolute icon-sm well or pr-12 dodge.

#### Console — Auth & shell

- Sign-in prefills `dev@oke.dev` only on standalone
  `dev:console` / `:seed`. `oke dev` and production leave
  email and password empty.

- Console Sign in / Create admin expanding-arrow tile uses primary
  ink, not sky.

- Console Sign in / first-admin claim is a docked lock:
  wordmark sits on the plate, calibration ticks on the
  corners, two-column instrument fields, page-ink tile
  on the key. The submit key sits below the plate, not
  inside it.

- Console claim / sign-in lock column is `max-w-md`
  (was `max-w-sm`) so the first-admin plate has room
  for the password meter and generate control.

- Setup / sign-in is a gate, not an inspector: OKE wordmark in open
  air, LED eyebrow + display title, underline ledger fields, ink key.
  The page foot stays traces (brand, theme tokens, version) — no
  boxed tray, no pill theme well.

- Console claim / sign-in drops the nested muted tray. The form is a
  lock ledger (uppercase labels, underline fields, display title);
  setup state stays an LED eyebrow, not a strip chip.

- Console Sign in / Create admin is a sharp expanding-arrow key
  (primary bar inverted per theme, sky tile, near-black dotted
  trail) — beUI motion, Console rail color, no lime pill.

- `dev:console-next` / `:seed` boot a fixed operator (`dev@oke.dev` / `Okengine123!`) so restarts skip claim; login form prefills in Vite serve. `dev:console-next:fresh` / `:fresh:seed` keep first-admin claim open. Renamed `dev:console-next:seeded` → `:seed`.

- Console first-operator claim keeps a stricter minLength **12** with the same character classes
  (`CONSOLE_PASSWORD_POLICY`), shared by the claim flow, ui-next meter/Zod, and setup docs.

- ui-next password strength bar uses a red → amber → lime → emerald ladder (theme primary washed
  out mid-progress in dark mode).

- ui-next authenticated sidebar stays always icon-collapsed on desktop (no expand / rail / header trigger); mobile sheet trigger unchanged.

- Console sidebar footer drops the operator avatar. Icon actions are
  Fast (command palette), Settings, and Logout.

- ui-next authenticated shell drops the inset top header (page title breadcrumb); content uses the full inset area.

- Console is the ui-next SPA. `oke dev` / `oke start` serve
  `src/console/ui-next/dist/`. Initial-load budget is 700 kB gzip
  (no legacy `panel-*` split).

- Access, Manifest Diff, Plugins, and standalone Runs are not in this
  Console yet — named backlog, not silently dropped. Backend
  projections remain.

- `oke dev` Notices and 4xx/5xx request follow-ups use the Claim
  house block: a colored `◇  Notice` / `◇  401` chip on its own
  row, then the body — yellow for warnings, red for 5xx. No dim
  `↳` line.

#### Runtime

- The `files` runs driver no longer uses a deleted tmpdir:
  default root is `.oke/runs`, `all()` reads every Parquet
  file (not just this process's catalog), and the memory
  driver opens DuckDB only when `query()` runs.

- `fx.json.with` accepts a `{ data, meta }` page (`fx.json.with(page)`)
  as well as the two-arg form. Flow `out` stays the item array — do not
  put the page object on `out`.

- List `meta.next` / `meta.prev` are the next request (`{ cursor }`),
  not flags. The typed client walks with `page.next()` or
  `for await (const page of api.notes.list({ limit: 20 }))` — no
  `.pages()`, no `if (mode)`, no `hasNext`. `meta.next` /
  `meta.prev` are typed `{ cursor }` bags for TanStack `pageParam`.
  Offset and keyset tokens share `?cursor=`. `hasNext` /
  `nextCursor` / `hasNextPage` / `ClientCall.pages` are gone
  (unreleased).

#### Dev, Keel & create-oke

- Keel Files is one `keel` bucket (was `attachments`). Seed lays
  out workspace folders — attachments, documents, avatars,
  projects, exports, forms — so Console browse matches the app.

- Keel and Console seed now declare four `store.index` facets —
  tasks, documents, comments, and projects — and fill each from
  featured + volume rows (was tasks only).

- Keel `oke db seed` (dev) initializes the built-in vault and writes
  the keel stubs plus minted stack URLs (Postgres / Redis / S3 /
  Meilisearch / Mailpit / AI) so `/vault` looks like production.
  `.env.local` keeps `OKE_VAULT_MASTER_KEY` and `PORT` — other apps
  still leave Vault empty.

- `examples/keel` now picks Signal delivery per job: comments,
  projects, forms, and goals emit `once` + `broadcast` + `live`
  (notify / search / late-subscriber feed). Tasks add
  `task-changed` broadcast; `task-assigned` is `live` optional.

- Keel Compose now starts llama.cpp so all eight elements are live.
  `drivers.ai` is `openai-compatible` in dev/prod (`mock` in test);
  the hero shows `openai-compatible · granite3.3:2b` instead of `—`.

- `examples/keel` and Console ui-next seed are work management
  (spaces, goals, projects, sections, tasks, forms, views) with
  first-class `project_manager` / `developer` roles — not a Linear
  issue tracker. Featured walkable id is `ENG-12`. Seed volume is
  ~500 tasks across SQL, KV, files, and index.

- Keel scheduled flows drop the repeated unit from the name:
  `drafts.expire`, `overdue.watch`, `recurring.spawn`,
  `goals.rollup`, `digest.daily` (was `drafts.expire-drafts`, …).

- Keel list responses put the item array in `data` and pagination in
  `meta` (Stripe envelope). `out` is `z.array(Item)`, not `{ items, count }`.
  create-oke Notes `notes.list` uses the same envelope. Store / Flow docs
  teach it as the preferred handwritten list, not a requirement.

- `examples/keel` flow `in` / `out` schemas now come from `drizzle-zod`
  (`createSelectSchema` / insert / update on generated tables) instead of
  hand-copied `z.object` column lists.

- S3 files (`RustFS` / MinIO) create the configured bucket on first
  open when `S3_ENDPOINT` is set, so `oke db seed` and uploads no
  longer fail with `The specified bucket does not exist`.

- `examples/keel` `oke db seed` now writes the same lived-in Linear
  story as Console ui-next seed — featured ENG-184 chain plus ~500
  generated issues, comments, labels, drafts, attachments, and
  search index documents.

- ui-next seeded mode (`dev:console-next:seed`) is a Linear-shaped **keel** workspace:
  github.ingest → issues.create → notify.onIssue, `CycleClosed` failure, live
  `issues.list`, cycle rollover, Triage Intelligence, and draft TTL — all eight
  elements plus CDC, ~14 SQL tables (teams through customer_requests), KV drafts,
  file attachments, and issue search. Eight featured rows + 72 ops (~80 traces).
  Store browse defaults to 500 rows so the 500+ `issues` backlog (plus comments,
  labels, drafts, attachments) fills the grid. `sql:db` also lists the app Gate
  auth + `oke schema generate` system tables (`oke_identities`, sessions, roles,
  crons, vault stubs) — distinct from the Console `oke_console` operator folder.

- Default Compose image pins: RustFS `1.0.0-rc.2`, Mailpit
  `v1.30.7`, PgDog `v0.1.53`, Meilisearch `v1.53`, llama.cpp
  `server-b10450`, Ollama `0.32.13`, vLLM `v0.27.1`, SGLang
  `v0.5.17-runtime`, Traefik `v3.7`, nginx `1.31-alpine`.
  Floating tags (`postgres:18-alpine`, `redis:8-alpine`,
  `caddy:2-alpine`) stay.

#### Docs

- `/llms.txt` is a curated llmstxt.org index instead of the raw
  Fumadocs nav dump. Onboard AI copies `/llms.txt` plus `/llms/agents`
  on the current origin. The documented Vault curl no longer 404s.

- Landing CollapseDiagram shows the zoo and okengine rings side by side on one shared step (no tab switch).

- AI docs: `fx.ask` resolves capability pins `name@version`
  against the declared prompt; a mismatched pin is
  `ai: unknown prompt`.

### 🔥 Removed

- `store.resource({ unit })` — unit comes from `flow("notes.list")`
  and `.adopt({ notes })`, not a resource option.

- Legacy `src/console/ui/` Console SPA (15 `panel-*` chunks, Vite `:6534`).

- Console Traces duration-threshold select (Any / >10ms…>5s). Status
  (All / Errors) and Advanced (`duration > 100ms`) remain.

### 🐛 Fixed

#### Console — Chrome

- Console shortcut caps use ⌘ on Mac and Ctrl on Windows.
  Detection reads Client Hints / userAgent, not only
  `navigator.platform`.

- Sidebar Logout hover is destructive ink + wash. Tooltip
  and palette show `⌘E` / `Ctrl+E`.

- Console icon-rail selection is readable: idle icons sit
  at 30% ink, the active chip uses a stronger
  `--sidebar-accent`, and hover no longer clears the
  selected fill.

- Console Flow and Store schema MiniMaps were blank: graph nodes only
  set `style.width` / `style.height`, and xyflow MiniMap skips user
  nodes without top-level `width` / `height`.

#### Console — Observability

- Console `GET /console/runs` no longer nests each list response back into the runs
  store (`console.runs.list` output elided on record; prior list polls filtered from the
  projection). Live/poll fallbacks were doubling payload size every tick and OOMing the
  ui-next kernel (~GB RSS).

#### Console — Store

- Console index browse keeps focus while typing. Search no
  longer sits inside a tooltip trigger, the grid stays mounted
  across keystrokes, and the query waits 280ms of quiet.

- Console Store browse no longer shows classified emails in
  cleartext. `ownerEmail` / `owner_email` (and the same JS/SQL
  spelling split) mask as `[redacted]` unless the operator
  enables Include PII.

- Store Query editors paint SQL and KV with their own token colors
  (keywords / commands, strings, keys, numbers, comments) instead of
  a single gray overlay. KV is no longer highlighted as bash.

- Console Store KV browse on a dedicated namespace (`store.kv("drafts")`)
  lists root keys (`ENG-184`) instead of looking for `drafts:*`. Extract
  stamps `namespaces` so Overview Store resources include KV.

- Console Units Call no longer paints a thrown host error as
  `200` + `response: null`. A 500 envelope or `OkeError`
  (including OKE1006 undeclared secret) shows as a failure.
  Extract now binds `vault.config` so `fx.vault.get(publicAppUrl)`
  declares `PUBLIC_APP_URL`, and list flows can return the
  seeded rows Store SQL already shows.

- Console Units Call **Invoke as** uses the same Operator / Public / As
  Gate cards as Store Query. Operator bypasses the flow's gate chain;
  Public is anonymous; As picks a user or policy.

- Console Store schema graph infers camelCase FKs (`teamId`,
  `issueId`, `parentId`) the same as `*_id`, so keel tables
  draw relation edges instead of a single unlinked column.

- Console SQL query editor applies Shiki token colors with
  inline theme ink (`github-light` / `github-dark`) so
  `SELECT` / `FROM` are not a flat grey overlay.

- Console Units Call identity picker uses the same card menu
  as Store Query Gate (name, email, scopes) instead of a
  plain select.

- `oke dev` Console Call API and Store SQL now use the live host
  app (compose Postgres / Redis), not the empty Manifest memory
  sandbox. Invoke-as no longer returns `InvokeDenied: host invoke
  not configured`.

- Console SQL query console **Gate** menu no longer crashes on open
  (`MenuGroupContext` — label now sits inside `DropdownMenuGroup`).

- Console Store RLS policy rows are editable in the grid (`ALTER POLICY`
  for roles / USING / WITH CHECK). Creating a policy with RLS on now
  flips the table shield to emerald.

- Console Store explorer shows the RLS shield only on SQL tables
  (`pg_class.relrowsecurity`). KV, files, and index children no
  longer get a muted "RLS disabled" badge.

- Console Store SQL console no longer fails default `SELECT * … LIMIT 50;`
  on the memory driver — trailing semicolons are stripped before parse.

- Console Store Pending Changes **KV tab** shows `set(key, value, ttl?)`
  instead of a fake SQL `UPDATE`. Visual diff is unchanged. SQL tables
  still get the SQL tab.

- Console Store KV namespaces now have unique effect refs (`kv:drafts` vs
  `kv:triage-snooze`). Selecting one no longer highlights both, and browse
  lists only that namespace's keys.

- ui-next Store cell edit no longer draws a focus ring; pending brown fill
  covers the whole cell. Escape or clicking empty space clears the cell range.

- Console `storeEdit` / `storeDelete` SQL DML through `sql.raw` now uses `exec`
  (the memory driver has no generic UPDATE/DELETE on `query`), so ui-next
  Commit All actually writes rows instead of returning `InternalError`.

- Console Manifest StoreRuntime now derives SQL `classify` maps from
  `tables.*.columns` PII/sensitive tags (and `table.column` keys on
  `store.classifications`), so browse masking matches list `piiColumns` without a
  hand-registered classify map. Store query/edit/delete/sql paths also bind the
  panel-lazy runtime (previously only list did).

- Console Store browse of a Meilisearch index no longer fails with
  InternalError after the index already exists. Open is idempotent
  (GET then create; `index_already_exists` / HTTP 409 is success).
  Browse errors show the driver message, not a bare code.

#### Console — Vault

- Console Vault **Set** on Simulated env no longer returns
  `VaultNotFound`. The panel boots with gaps so the first
  write can land in `.env.local`.

- Console Vault lock-path no longer shows `simulate` under
  `oke dev` when `drivers.vault.dev` is `"vault"`. The Console
  was not given `oke.config`, so it fell back to the env driver.
  `oke dev` now passes the loaded config; `serveConsole` loads
  `oke.config.ts` from cwd when it is omitted.

#### Console — Flows & traces

- Tier-1 cache hits record the real `computed:…` lookup on
  the effect ledger. Trace Waterfall shows that cache read
  instead of "No effects recorded". Miss runs still show
  the store reads that actually ran.

- Console Trace request / response body fills leftover
  sheet height. Raw JSON is no longer capped at 14rem
  with empty space below. The sheet is `max-w-2xl`
  (was `max-w-xl`) so the payload has more room.

- Console Traces / Runs no longer 500 after a failed login
  sits next to a successful run. All-null `error_code`
  Parquet batches were JSON; `Unauthorized` was VARCHAR —
  DuckDB refused the union.

- Console Overview no longer paints Cache as a fifth Store type.
  Store kinds are `sql` · `kv` · `files` · `index`. Cache is a
  KV namespace (and HTTP read cache), not a facet.

- Console Overview element discs are name-only: no `N live`
  caption and no live-heat pulse. Center edge handles stay
  invisible. Hubs are 56px and show the two-letter lattice
  symbol (`Fl` · `Sg` · `St` · `Ck` · `Gt` · `Vt` · `Ch` ·
  `Ai`). Hover still names the element.

- Console Traces Advanced clause and preset labels use stronger ink
  so they stay readable on the dark pane (no muted-on-muted greys).

- Console Traces list always shows relative time in the right column.
  Failed runs keep the rail / dot; hover still carries the error code.

- Console Flows graph keeps node cards (ships) above effect ribbons.
  Parent-group edges no longer inherit a child z-index that paints
  lines over store / signal / AI targets.

- `/flows` renders the graph + Traces page and `/units` renders the
  explorer — the path names now match the pages.

- HTTP API-key Bearer now authenticates through `onAuth`. WideEvent
  `principal` is the key id and `dimensions.api_key` is stamped.
  Session JWTs stay `claims.sub` with no key dimension. Forged /
  revoked / expired keys are 401.

#### Console — Units & Call API

- Call API Fields / Raw no longer draws a second hairline under
  the dock toolbar (the toggle sat in its own strip).

- `fx.ask` now converts Zod / shorthand `out` to JSON Schema
  (validate + `response_format`). Mock fills that shape
  instead of `{ ok, echo }`, so Call API
  `documents.summarize` returns a summary instead of
  generic Unavailable. Docker openai-compatible fails
  loud without `OKE_AI_URL`. Concurrent `/console/ai`
  no longer 500s on a duplicate DuckDB `runs` view.

- Call API Response no longer flashes cleartext then remasks, or drops
  the 200 chip on a PII toggle. Hide PII remasks in place; reveal
  refetches. The JSON viewer never paints a stale highlight.

- Call API **PII** now opens the host store session with cleartext when
  Include PII is on, and skips auto-cache so a prior masked list is not
  reused. Classified columns the handler reads (`ownerEmail`) were
  already `[redacted]` at the driver.

- `bun run dev:keel:reset` writes a fresh `.env.local` from `.env.example`
  (PUBLIC_APP_URL and the other vault / app defaults). The next
  `dev:keel` regenerates stack passwords. Keel now passes KV / index
  stores, vault configs, and clocks into `oke()` so Call API and KV
  Query resolve after a wipe.

- Overview Store spoke always shows **Cache** (engine `fx.cache` — not a
  Call API / trace) and fans declared KV namespaces (`drafts`,
  `triage-snooze`, `webhooks`) so keel does not hide them behind a
  Store click.

- Call API **PII** now renders on the toolbar. The panel imported
  `runs-pii` from a path Vite could not resolve, so `:6533` kept
  the last bundle without the control.

- Tables with a `name` column (teams, labels, cycles, …) no longer
  fail Call API with OKE1001 `sql:db`. The kernel now reads
  `tableName` so the capability matches extracted `sql:<table>`.

- Console Traces now lists Call API invokes (`issues.list` and
  other host flows). The in-process attach used by `oke dev`
  posts WideEvents to the same ingest bridge as the app child,
  so they sit next to clock ticks like `drafts.expire`.

- Console Units Call Response shows the handler output JSON
  on success. Invoke-as also unwraps `fx.json` and HTTP
  `{ data }` envelopes when `execute` left `output` empty.

- Console Units Call path-param fields show the route token as a
  placeholder (`:id`) and stamp the path on the Path params chapter.

- Traces no longer show `0μs` for a handler that finished in the
  same millisecond. Duration uses `performance.now()` when the app
  clock did not tick. Call API shows that handler time (same clock
  as Traces) and labels the browser round-trip as `rtt`.

#### Console — Auth & shell

- Command palette search mark is `size-3.5`, same as
  explorer row icons — it no longer fills the 40px strip.

- `oke dev` keeps the first-admin claim code on the live board
  (paste URL + `oke console claim-code`). The code is TTY-only —
  never returned from `GET /console/setup/status`. After surfaces
  bind, the TTY reprints one Ready board (elements, Docker, claim,
  notices, Backend / Console / MCP) so mid-boot db-push lines and
  health ticks cannot tear the claim box. The `bun --hot` child
  no longer clears the screen on schema reload. The pane drops
  after the first operator.

- Console setup chrome footer no longer draws hairline rules against
  the theme toggle. Brand sits left, theme center, version right.

- Console Sign in after an expired session returns to the module you
  were on (`/store`, `/units`, `/flows` plus search) instead of always
  opening Flows. `?next=` only accepts those three paths.

- First-admin claim/login no longer 500 with `ReadableStream has already been used` when a
  stale `oke_console_at` cookie (or Bearer) is present — public-flow `onRequest` skips
  re-wrapping a body already consumed by `parseValidate`.

- Console fields stay transparent when the browser autofills.
  `html` uses Tailwind `scheme-light` / `scheme-dark`; autofill
  ink follows `--foreground` with no UA wash.

- First-admin claim no longer flashes Sign in before
  Overview. Setup closes the instant the operator exists;
  the gate keeps the Created plate and uses the new
  session instead of swapping to login.

#### Runtime

- `fx.ask` with a versioned prompt handle (`document-summary@1`)
  resolves the bare prompt id. Call API `documents.summarize`
  no longer returns Unavailable `ai: unknown prompt`.

- After `oke keel reset`, Console Call API no longer mocks `fx.ask`
  when `OKE_AI_URL` is set. Traces also show `fail(code, { message })`
  on the run (Unavailable was a code with no reason).

- Clock `every` jobs no longer re-enter on the 1s
  scheduler tick. The slot (`lastRunAt`) is claimed
  before the handler, stacked ticks are skipped, and
  a named clock covers its interval so keel does not
  register both `watch-overdue` and `15m`.

- OKE1005 no longer fires when a flow asks a prompt by name
  and the Manifest stamped `effects.asks` as `name@version`
  (compiler pin). `documents.summarize` → `document-summary`
  matches `document-summary@1`. Distinct pins still deny.

- Console Gates list no longer 500s on apps that use
  `gate.public`. Reconstructing the Manifest used
  `gate.policy("public")`, which is reserved.

- Boot mints one `instanceId` (`inst-<uuid>`) for Clock,
  Journal, and the fleet registry. They no longer mint
  independently with different prefixes.

- Read-only flows cache automatically from inferred or ledgered
  `reads` — no `cache: "30s"` and no `fx.cache`. The first GET is a
  miss; the next identical GET is a hit. `cache: false` opts out; a
  duration string adds a TTL. Writes invalidate matching keys.

- `GET /_oke/client.json` wraps the runtime route map as
  `{ routes }` so `oke dev` can regenerate `oke-client.d.ts`.
  Chrome `GET /json/version` probes are silent on Backend as well
  as MCP.

- Clock traces like `drafts.expire` no longer fail with a bare
  `OkeError` and no message. `fx.store(kv).delete(key)` now
  extracts `kv:<namespace>` (not `kv:key`), `ttlMs` is a read,
  and thrown `OkeError`s record as `OKE1002` plus the cause.

- `store.schema.table` with a `name` column no longer throws
  `Unable to resolve table name from value` on insert, select,
  or Drizzle emit.

- Wrong-method hits on a registered path return **405** with `Allow` listing bound methods
  (was a generic 404). CORS preflight still answers first. Raw Console ingest 405s now include
  `Allow: POST`.

- Password policy special-character rule is canonical as `requireSpecial` on both
  `DEFAULT_PASSWORD_POLICY` and `CONSOLE_PASSWORD_POLICY`, with regression tests that a
  password missing only a special is rejected and that ui-next’s 5 checklist criteria match
  server validation.

- Kernel edge and Store-only `oke()` no longer statically import
  PostgREST `listPage`, i18n catalogs, `http.resource`, or auto-cache.
  Those load through computed `import.meta.require` when the feature
  actually runs, so unused graphs stay under budget.

#### Dev, Keel & create-oke

- Keel `oke db seed` no longer fails vault boot on empty
  `OKE_CONSOLE_SECRET` / `MEILI_MASTER_KEY` / `OPENAI_API_KEY`.
  Those contracts (and the other stack configs) now have `dev`
  fallbacks so the app can boot before seed writes the store.
  Compose `OKE_STORE_INDEX_KEY` still maps to `MEILI_MASTER_KEY`.

- `oke db seed` no longer crashes tallying Meilisearch `upsert`
  (`undefined is not an object (evaluating 'result.status')`).
  Index upserts return void; only SQL `{ status }` is counted.

- Keel reset no longer pins `OKE_AI_URL=http://127.0.0.1:8080/v1`.
  `oke dev` writes the published llama.cpp port (`:23xxx`).

- `oke dev` / `bun run dev:keel` hot-reloads Console UI
  from source. Vite attaches on an okengine checkout so
  `ui-next` edits no longer need `bun run build`.

- `oke dev` under Compose no longer refuses keel CRUD with OKE1008.
  `bindCrud` stamps `sql:<table>` on each verb; extract expands the
  same. Authors do not declare `effects` at the call site.

- A fresh `oke dev` hero now shows the effective driver map
  (signal Redis, clock Postgres, files S3, channel SMTP) even when
  `oke.config.ts` only pins overrides. `dev:keel:reset` SIGTERMs
  leftover listeners on `:6530` / `:6533` / `:6535`. Chrome inspector
  probes on MCP (`GET /`, `/json/version`) no longer paint as 404s.

- Keel `oke db seed` no longer inserts sections before projects
  (`sections_project_id` FK). Essential seed is spaces / members /
  tags; sections land with projects in the volume step.

- `oke dev` no longer crashes when an app binds `http.query`
  (RFC 10008). Bun.serve native `routes` reject QUERY; those
  verbs stay on the fetch fallback. An invalid route table
  retries fetch-only — Bun's HTML-bundling example is not
  printed.

- `bun run dev:keel` no longer dies with OKE1008 on
  `cycles.list`. Extract expands `bindNamedTableCrud` into
  unit-prefixed CRUD flows so effects are inferred, not
  hand-declared.

- `create-oke` **reuse previous settings** no longer re-asks locales / PgDog / proxy —
  saved answers from `~/.oke/create-defaults.json` apply directly (CLI flags still override).

- ui-next `tsconfig` no longer typechecks the Vite Console kernel plugin (SPA stays
  DOM-only); root `tsconfig` covers `vite.config.ts` + the kernel plugin.

- Typecheck for `tests/console/setup-ui-next.spec.ts` via a DOM-scoped
  `tests/console/tsconfig.ui-next.json` (root stays ESNext-only for kernel/server tests).

- `bun run build` no longer warns that Console chunks exceed
  500 kB. Highlighting loads five grammars through the JS engine
  (no Oniguruma WASM / unused C++ bundle), and Overview / Flows /
  Store / Vault are lazy route chunks.

- `oke dev` no longer writes a label-only Compose `app` service
  when Traefik is pinned. That stub had no image or build, so
  `docker compose up` failed with `service "app" has neither an
  image nor a build context`. Laptop `oke dev` stays infra-only;
  Traefik labels still apply when `oke docker` includes `app`.

- `oke dev` no longer attaches Console Vite HMR to the create-oke
  `file:` stage (`~/.oke/create-oke/okengine`). That copy has
  `ui-next` source but is not the monorepo, so the browser requested
  `/src/features/flows/flows-page.tsx` and failed. Scaffolded apps
  serve `ui-next/dist` like a published install. Vite attach stays
  on for the okengine checkout (`workspaces` in package.json).

- create-oke templates and the local okengine stage list
  `@duckdb/node-api` in `trustedDependencies` so Bun runs its
  native postinstall. Console run history falls back to in-process
  events when DuckDB is missing instead of crashing the kernel.

- `oke db push` `missing_hints` now prints the unresolved
  statements instead of only the status line.

#### Docs

- Docs Signal and AI figures no longer ask Motion to interpolate
  `oklch` / `lab` theme tokens (`stroke` / `fill` stay attributes;
  Motion animates opacity and position only).

- Docs `GET /sw.js` is no longer a 404. A leftover service worker
  on localhost:3000 was still asking for the script; the site now
  serves an unregistering worker and drops the registration.

### 🔒 Security

#### Console — Store

- Console Store hides `oke_console` (operators, sessions, credential hashes) unless
  `OKE_CONSOLE_AUTH_STORE=1`. Query is refused when the flag is off.

- Console security gate **5c**: default `QUERY /console/store/query` on a table with
  PII-classified columns never returns unmasked values; `POST /console/store/reveal`
  returns cleartext and leaves an audited `console.store.reveal` Runs log (operatorId,
  ref, child, id, column) — same suite class as gate **5b** host-ingest masking.

- Console security gate **5e**: default `POST /console/store/sql` masks
  classified columns; `revealPii: true` returns cleartext and writes an
  audited `console.store.sql.reveal` log (operatorId, ref).

- `POST /console/store/sql` `asGate` must be `public` or a declared policy
  Gate (rate gates refused). The pick is audited as
  `console.store.sql.asGate` (operatorId, ref, gate).

- Store SQL performance query text is a named limitation
  `StoreSqlStatsQueryTextGap` — engine-native fingerprints, not Store
  browse masking. Live `pg_stat_activity.query` is collapsed until
  `revealPii: true`, which writes `console.store.sql.stats.reveal`.
  Documented in security.md §10.4.

- Store KV SLOWLOG args (keys and values) stay collapsed until
  `revealPii: true`, which writes `console.store.kv.stats.reveal`
  (operator, ref). Named limitation `StoreKvStatsSlowlogArgsGap`.

#### Console — Flows & traces

- Host → Console runs ingest never returns WideEvent bodies; operator
  reads stay on the masked `projectRun` path (adversarial PII gate covered).

#### Console — Units & Call API

- Console invoke-as adversarial coverage: assumed identity A never executes with identity B's
  scopes; host gates enforce the assumed principal.

#### Console — Auth & shell

- Console login `?next=` is allow-listed to `/overview`, `/flows`,
  `/store`, `/vault`, and `/observability` (plus their search).
  `/monitoring` rewrites to `/observability`. Other values (including
  `/units`) are dropped so an expired session cannot be an open redirect.

#### Runtime

- Host HTTP API-key authentication stamps `principal` as the bare
  key id (and `dimensions.api_key`) so Access per-key matching is
  real when a request is key-authenticated.

## v0.11.2 — 2026-08-10

### ✨ Added

- Prompt recovery + deadline: `smart.prompt(name, { via: ["smart", "local"], timeout: "30s" })`.
  `fx.ask` walks the chain with one same-model retry on retryable errors (timeout / 429 / 5xx),
  stops on permanent failures (401 / schema), stamps winning `via` on the result, and throws when
  the chain is exhausted. Ask-time `{ via, timeout }` overrides the prompt.

### 🔒 Security

- Built-in Vault `rotateMaster` takes a Clock/Signal-class lease
  (`FOR UPDATE SKIP LOCKED` + lease-expiry on `oke_vault_status`): concurrent
  rotators — exactly one wins; the other fails loud before any DEK rewrite, so
  no DEK can end up wrapped under an unsaved key.
- Audit appends serialize with `SELECT … FOR UPDATE` on the status singleton
  inside a transaction, so concurrent writers cannot fork the hash chain.
- `oke vault backup` writes temp → fsync → atomic rename; bundles include a
  trailing `oke-vault-backup-end` marker and payload SHA-256 checked before
  decrypt (incomplete files no longer look restore-ready).

### ♻️ Changed

- Durable local markers move to `.oke/state.json` (`seededAt` after the one-shot
  seed prompt). Legacy `.oke/seeded` migrates once then is removed. `.oke/dev.json`
  stays the live session lock; `.oke/console.secret` stays Console signing (not Vault).
- llama.cpp entrypoint now lands in `.oke/llama-entrypoint.py` (generated /
  gitignored) instead of `docker/` — app trees stay TypeScript-only; compose
  mounts `../.oke/…`. Stale `docker/llama-entrypoint.py` is pruned on derive.
- OKE1008 / OKE1009 copy now says `dev+compose/prod` (ConfigEnv collapse),
  matching the boot warn strings.

### 🐛 Fixed

- Collapse diagram hub nodes: opaque background plates mask spoke junctions;
  dimming hits stroke/label only so symbols stay readable on dark cards.
- Landing element lattice: header/footer readout swaps stay absolute so the
  idle beat no longer briefly doubles chrome height on every step.
- Collapse diagram hub nodes: idle element discs use a muted-into-card fill
  (no stroke) so dimmed symbols stay readable on dark cards.
- `create-oke`: locales and PgDog answers now always write to
  `~/.oke/create-defaults.json` (reuse / recommended), not only after
  customize — so Previous settings keep `ar` / PgDog across runs.
- `oke dev` schema sync: a broken `schema.decl.ts` (table / relation definition
  error) now prints a red ● `schema.decl.ts has an error — …` line instead of the
  soft `oke db push (dev) skipped — …` framing that looked like a benign skip.
  Environmental gaps (no config / no images) still soft-skip; the session stays up.
- Share one warmed in-memory PGlite per remaining dialect test file
  (`sql-session` / `resource` / `index-boot`) and raise `beforeAll` hook
  budgets to 15s so Bun does not mis-report cold WASM as a hook timeout
- `createTestApp` again forces in-process memory SQL (and drops the per-harness
  on-disk PGLite datadir). After v0.11 made `STORE_SQL_DEFAULTS.test` PGLite,
  kernel tests that insert via the harness were paying cold WASM+pgvector init
  (~5s) and timing out — dialect tests still opt into PGLite via
  `boot.config.drivers.store.sql`.
- Vault logic-only unit tests (`oke vault` init/status seal-state CLI, security
  checklist audit-tamper) use an in-memory Vault SQL fake instead of cold
  PGlite WASM — dialect proof stays on `builtin-adapter.test.ts`.
- Vault/Console dialect tests share one warmed in-memory PGlite per file
  (`beforeAll` + `TRUNCATE` between cases) so cold WASM is paid once, not per
  test — `builtin-adapter`, `vault-cmd` dialect cases, `vault-builtin`, and
  `operator-db` persistence.

## v0.11.1 — 2026-08-09

### ♻️ Changed

- HTTP-only cold graphs drop kv-lua: `gate.public` / `gate.rate` defaults read
  `DEFAULT_RATE_STRATEGY` from `gate/constants` (strategies load only with the rate runtime).
- `oke()` narrows compiler imports to `dynamic` + `response` (no extract/oxc barrel on the
  HTTP construction path) and defers the memory journal store until first durable use.
- `gate.auth` materialization is sync-lazy via `requirePackageModule` (`kernel/app-auth`,
  `auth/config`) with matching `dist/app-auth.js` + `dist/auth-config.js` chunks for
  non-Bun consumers — ping apps no longer pay the auth/zod graph up front.
- Refreshed `budgets.json` / `BUDGETS.md` after the cold-graph cuts: Bun cold start ~9 ms
  (under the 75 ms cap), HTTP-ping gzip ~36 kB, and thinner `okengine` / `http` /
  `kernel` / `gate` / auth-plugin export rows.

## v0.11.0 — 2026-08-09

### ✨ Added

- `fx.step(name, fn, { undo })` — declare durable per-step compensation next to the
  forward work; on terminal failure the runtime runs undos LIFO as journaled
  `undo:<name>` steps under status `compensating` (resume-safe; execute + orphan paths).
- Shared durable compensation phase (`runCompensationPhase`) so orphan/sleep resume
  undoes the same way as `app.execute`; `flow.compensate` still runs after auto undos.
- Interactive `oke` TUI (Ink + React): bare `oke` on a TTY opens Dashboard / Dev /
  Database / Docker / Navigator panels; `oke --tui` forces it; non-TTY keeps help.
- Headless `DevController` + `.oke/dev.json` session lock so a second `oke` can attach
  as Connected without starting another stack (never kills a foreign pid).
- `oke db studio` — drizzle-kit Studio under the same env overlay as other db commands.
- Built-in encrypted Vault (`drivers.vault: "vault"`) — PostgreSQL/PGlite envelope
  encryption (AES-256-GCM + HKDF), seal/unseal, versioned secrets, resumable
  `rotate-master`, hash-chained audit, versioned backup with a separate backup KEK, and
  `oke vault init|status|seal|unseal|rotate|rotate-master|audit|purge-expired|backup|restore`.
- `vault.env` / `.required` / `.int` / `.bool` / `.json` — sync env helpers; required
  names join boot gaps before any SQL connection opens.
- Managed Vault provider: AWS Secrets Manager (optional peer
  `@aws-sdk/client-secrets-manager`); Azure/GCP/Doppler/1Password return a clear
  `UNSUPPORTED` error. Community adapters can extend `managed`.
- Optional peer `@aws-sdk/client-kms` for KMS auto-unseal of the built-in master key.
- Console Vault status card (initialized / sealed / KEK generation / counts) for the
  built-in backend; create-oke defaults docker/prod Vault to the built-in store.
- `OkeConfig.vault` element config + `oke doctor` warning when prod would use an
  env-sourced master key with the built-in Vault.
- `okengine/http`, `okengine/kernel`, `okengine/full`, `okengine/i18n`,
  `okengine/compiler`, and `okengine/journal` package entries for slim imports.
- `bun run build:lib` prebuilds tree-shaken ESM under `dist/` (Bun still resolves `src/`
  via the `"bun"` export condition; Node `"import"` uses dist).
- HTTP-ping app budget samples (raw + gzip) and cold-start probe via `okengine/http`.
- Upgrade codemod `0.10.3-thin-root-subpaths` for deep imports that left the thin root.
- `oke test` — sets test posture (`NODE_ENV=test`, PGLite URL defaults) and runs
  `bun test`. Apps should add `@electric-sql/pglite` as a devDependency.

### ♻️ Changed

- create-oke starters load locales from `src/core.ts` via `src/locales/index.ts`, so
  `app.ts` only needs one `import "@/core"` (no per-locale imports).
- Durable `runDurable` treats returned `fx.fail` as terminal failure (runs undo/
  compensate) and refuses to resume `failed` / `completed` journal runs — crash recovery
  stays on `running` / `sleeping` / `compensating` orphans.
- Default local AI is **openai-compatible** (llama.cpp) with model `granite3.3:2b` (was
  `smollm2`); env examples, `oke ai setup --yes`, create-oke Recommended, and the
  llama.cpp recipe share that default. Ollama remains a fully supported alternative.
- Default domain Drizzle emit path is `src/db/schema.drizzle.ts` (was
  `schema.generated.ts`). Existing `src/db/schema.generated.ts` /
  `src/schema.generated.ts` paths still resolve; update `db.generated` and
  `drizzle.config.ts` when ready.
- Generated `docker-compose.yml` (and split/stack compose files) now separate services
  with blank lines and role comments (`# ai — …`, `# store.sql — …`), matching the
  `.env.docker` section style.
- create-oke `standard` / `advanced` ship a single `src/core.ts` (store, gates, vault,
  channels) instead of `src/core/*`; `oke ai setup` and locale apply merge into that
  file (legacy `src/core/` still supported).
- `oke ai setup` / create-oke write `OKE_AI_MODEL` as a **commented** hint in
  `.env.local` (same as `OKE_AI_DRIVER` / `OKE_AI_URL`) so it does not shadow
  `docker/.env.docker`. First-boot stack seeding still reads the commented value.
- `oke schema generate` writes `.oke/schema/oke.ts` (not root `schema/`); create-oke
  emits it on scaffold / after install; `oke db push|generate` refreshes stubs when
  plugins change. drizzle.config is postgresql-only.
- create-oke `standard` / `advanced` `oke.config.ts` pins only driver keys that differ
  from `DRIVER_DEFAULTS` (e.g. `vault: { dev: "vault" }`); customize / reuse upserts
  sparse maps the same way.
- create-oke asks whether to add PgDog pooling in front of Postgres (`--pgdog` /
  `--no-pgdog`; default off for `--yes`). Templates no longer pin `images.pgdog` until
  opted in.
- create-oke defaults to English-only i18n; the wizard asks whether to add more
  languages (`ar` or `ar,fr`, …) and `--locales` works non-interactively. Boot’s
  implicit locale list is now `["en"]` (was `["en", "ar"]`).
- Docker TUI: list services by compose project (`oke-dev-<id>`); clean picks whole
  stacks (not per-service) inside Ink — no clack overlay fighting the frame.
- Interactive `oke` TUI polish: clear viewport before Ink; green OKE wordmark + version;
  green active tabs / cyan focus; Esc focus layers; quieter chrome; panel-specific
  Dev/Database/Docker/Navigator layouts; aligned service tables; footer shortcuts +
  status; spinners and empty states.
- create-oke scaffolds ship `docker/docker-compose.yml` + production-grade defaults
  (same derive path as `oke docker`); `oke dev --docker` regenerates a single
  infra-only `docker-compose.yml`.
- TUI `/` command palette with Tab autofill over the full `oke` CLI (+ panel jumps).
- `oke dev` interactive chrome uses Ink (`useInput` for `? r q u x`) instead of custom
  ANSI rewritable boards / raw-mode stdin. Plain log formatters remain in `term.ts`.
- create-oke templates pin built-in Vault for prod and document `OKE_VAULT_MASTER_KEY` /
  managed AWS Secrets Manager env vars.
- `oke()` lazy-loads auth modules, FormatJS (`intl-messageformat`), the RegExp router
  (when not on the edge preset), and `fx.runs` window helpers; memory journal fallback
  is created on first use. Small all-static HTTP apps auto-select the edge router.
  `gate.public` no longer pulls rate-strategy Lua registration.
- `@duckdb/node-api`, `ajv`, `ajv-formats`, and `oxc-parser` are optional peer
  dependencies (install when using Runs DuckDB, Manifest Ajv validate, or oxc extract).
- `create-oke` app entry and get-started docs prefer `okengine/http`.
- Starter templates and `create-oke` scaffold emit `{dev,test,prod}` maps, PostgreSQL
  drizzle defaults, committed compose artefacts, and `"test": "oke test"`. PGLite
  packages are template devDependencies.
- Doctor / db / hero-meta env flags use `dev|test|prod`.
- Abstract `integer` columns ensure as `BIGINT` on Postgres/PGLite so millisecond
  timestamps are safe (SQLite INTEGER affinity no longer covers local-dev).
- create-oke's local `file:` okengine stage skips a fresh `bun install` when the staged
  `package.json` and peers are already present (still refreshes package source files).

### 💥 Breaking Changes

- Console operator persistence no longer uses `.oke/console.sqlite`. Operators and
  sessions live in Postgres schema `oke_console` on the same database as the app (`DATABASE_URL` / `OKE_STORE_SQL_URL`; `public` stays for app tables). Without a
  Postgres URL, Console falls back to PGlite under `.oke/console-pg`. Delete stale
  `console.sqlite*` files and re-claim the Console once after upgrading.
- `oke schema generate` default output moves from `schema/oke.ts` to
  `.oke/schema/oke.ts`. Re-run generate (or delete the old `schema/` folder). `--check`
  still accepts a correct legacy file once during migrate.
- `oke docker` defaults to a single production-grade `docker/docker-compose.yml` (plus
  `Dockerfile`) instead of layered `compose.yml` + `compose.<role>.yml` +
  `compose.all.yml`. Opt into `--split` or `--stack` (`docker-stack.yml`).
- PgDog configs move to `docker/pgdog/pgdog.toml` and `docker/pgdog/users.toml` (was
  flat `docker/pgdog.toml` + `docker/users.toml`).
- `oke docker` enables production overlays by default (readiness HEALTHCHECK, deploy
  policy, resource limits). Pass `--no-prod` for a bare derive. Resource limits are
  apportioned from a default **4 CPU / 8 GiB** host budget (`--cpus` / `--memory` to
  override).
- `drivers.vault: "openbao"` is no longer valid. Use `"vault"` (built-in) or `"managed"`
  with `OKE_VAULT_PROVIDER=aws-secrets-manager`. OpenBao is not an official core
  backend.
- `fx.vault(secret)` is now an object surface: use `await fx.vault.get(secret)` (still
  returns `Redacted<string>`). Mutations (`set` / `rotate` / `delete` / `list` /
  `status`) require a bound built-in Vault adapter.
- Default `drivers.vault.prod` is `"vault"` (built-in) instead of `"env"`. Prefer
  `masterKey.source: "kms"` in production, or `managed` + AWS Secrets Manager.
- The root `okengine` entry is now a **thin** surface (ten exports + `oke` + HTTP
  runtime). Deep helpers such as `createRunsRuntime`, journal store factories,
  `compileAot` / extract, and boot internals move to subpaths (`okengine/runs`,
  `okengine/journal`, `okengine/compiler`, `okengine/full`). Prefer `okengine/http`
  for HTTP-only apps; use `oke upgrade` for the codemod. The previous mega-barrel
  remains as deprecated `okengine/full`.
- Config environments collapse to three targets: `dev` / `test` / `prod` (replacing
  `local` / `docker` / `test` / `prod`). Bare driver strings expand to all three;
  missing `dev` fills from `prod`. No soft-compat and no upgrade codemod — edit
  `oke.config.ts` by hand (see Configuration). The CLI errors if `oke.config.ts` still
  contains a `local:` key or `"sqlite"` pin.
- `oke dev` always uses Docker Compose (`OKE_DOCKER=1`). `--local` / `-l` and
  `oke mode local|docker` are removed (`oke mode` exits with a migration hint).
- The `sqlite` and `libsql` SQL drivers are removed. Pin `postgres` for `dev` / `prod`
  and `pglite` for `test`. `defineConfig` rejects any `sqlite` / `libsql` pin and
  requires `drivers.store.sql.test === "pglite"`. Loading config via the CLI also
  rejects `"sqlite"` in source.
- Default driver maps now follow the Docker-first / PGLite-test philosophy (see
  `src/config/driver-defaults.ts` and Configuration docs).

### 🔥 Removed

- OpenBao adapter, docker recipe, bootstrap (`oke dev` unseal), and recipe docs from
  core. Official vault backends: built-in (`vault`), ENV, AWS Secrets Manager via
  `managed`. `ManagedAdapter` / `createManagedVaultBag` stay open for community
  plugins.
- SQLite-family SQL drivers (`sqlite`, `libsql` / `@libsql/client`), laptop-only
  `oke mode`, and four-key env maps as the supported config surface. Vector index
  `libsql` is gone — use `pgvector` (with postgres/pglite SQL) or `memory`. Drizzle
  emit/kit dialect is `postgresql` only. Migrate by hand (see Configuration); no
  env-model codemod.

### 🐛 Fixed

- `oke dev` no longer reprints the elements/Docker board on every AI/compose health
  update (anchored in-place rewrite restored).
- Domain schema emit writes `bigint(…, { mode: "number" })` so `oke db push` no longer
  crashes with `config.mode` on abstract integer columns.
- create-oke templates use `@/` imports consistently (`app`, seed, tests) with an
  `@/*` path map (no deprecated `baseUrl` — TypeScript 6+); locale scaffolding writes
  `@/locales/<tag>` too.
- create-oke `standard` / `advanced` note flows no longer hand-declare `effects` — the
  compiler infers them from `fx` usage (same as current Flow docs).
- Store list-docs fixture tests pass `stores: […]` explicitly so a second `oke()` after
  registry consume no longer falls back to `.oke/pgdata` and 500s.

### 🔒 Security

- `Redacted` now masks `valueOf` / `util.inspect` (and `Redacted.of` / `.map`) so
  accidental HTTP JSON or console formatting cannot leak vault cleartext.
- `oke vault` master keys accept `--key -` (stdin) or a hidden TTY prompt; help warns
  against putting keys on argv in shared shells (history risk).
- Built-in Vault SQL retries transient Postgres/network blips; audit appends stay off
  the retry path so the hash chain is never duplicated.
- `oke vault purge-expired [--dry-run] [--before]` hard-deletes expired secret rows (`expires_at`) with a single count-only audit `purge` event.
- Envelope AAD binds `path|version|algorithm|kek_version`; master key lives only inside
  an Unsealer closure; `VaultError` never attaches crypto-bearing `cause` s; audit rows
  never store secret values; backups encrypt under a domain-separated backup KEK.

## v0.10.3 — 2026-08-08

### ✨ Added

- `drivers.<element>[.<facet>]` config can now pin just the environment keys
  that differ from the real default, merged per-key instead of replacing the
  whole map — `{ store: { sql: { local: "pglite" } } }` resolves to `{ local: "pglite", docker: "postgres", test: "memory", prod: "postgres" }`,
  every other driver map (`kv`, `files`, `signal`, `clock`, `journal`,
  `vault`, `channel.email/sms`) staying fully at its real, untouched
  default. The real defaults now live in one place,
  `src/config/driver-defaults.ts`, and merge through a new
  `mergeEnvDriverMap` helper scoped strictly to the `{ local?, docker?, test?, prod? }` shape (never a generic whole-config deep merge). Fixes a
  leak in `resolveDriverId`'s old `docker → prod → local → test` cascade,
  where pinning only `local` could bleed that value into `docker` / `prod`
  instead of falling back to the real default.
- `oke doctor` now prints the fully-resolved `drivers.*` config — every real
  default plus every override, for all four env keys at once — so the
  complete picture stays visible even when `oke.config.ts` only pins one
  key. New `--env local|docker|test|prod` flag picks which env's active
  driver id is highlighted (default: `docker` when `OKE_DOCKER=1`, else
  `local`); also included under a `drivers` key in `--json` output.

### 💥 Breaking Changes

- `images` config is now nested the same way as `drivers` (pre-1.0; no
  compat shim) — `{ store: { sql, kv, files, index }, channel: { email }, vault, ai, pgdog, proxy }` — instead of a flat `Record<string, string>`
  keyed by dotted role strings. The old flat form no longer type-checks and
  is not read back; every project pinning `images` must migrate. Closes a
  real type-safety gap: the old shape accepted any string key with zero
  compile-time or boot-time catch (`"strore.sql"` silently did nothing).
  Internal compose/Dockerfile derivation is unchanged — a new
  `flattenImagesConfig()` in `okengine/config` flattens the nested shape back
  to the dotted-role map `deriveInfrastructure()` / `buildSpecs()` /
  credentials already worked with. `create-oke`'s scaffolder and both starter
  templates now generate the nested form; `oke ai setup` and the customize
  wizard's `images` codegen were rewritten to parse/emit it correctly
  (brace-balanced, not the old first-`}`-closes-it regex, which broke on
  nested sub-objects).

### 🔥 Removed

- Removed the Console section from the documentation site, including its
  navigation entry and links from related documentation pages.

## v0.10.2 — 2026-08-07

### ✨ Added

- `store.sql` / `store.files`, `vault.secret`, `signal()`, and channel medium
  binders' `.template()` (`channel.email/sms/whatsapp/push().template()`) now
  register into a shared boot-time registry — `oke({...})` auto-populates
  `stores` / `secrets` / `signals` / `channel.templates` with zero explicit
  arrays, draining under the same `registry: "consume" | "keep" | "ignore"`
  switch that already governs `on()`'s trigger registry. Explicit arrays keep
  working unchanged — additive, deduped by reference, never silently ignored.
  `store.kv` / `store.index`, `vault.config`, and the medium-agnostic
  `channel.template()` are intentionally not auto-registered.
- `.adopt()` route wiring can now be generated instead of hand-listed: `oke build` / `oke dev` regenerate `src/flows/generated.ts` from every
  `src/flows/<unit>/index.ts` folder (`export * as <unit> from "./<unit>/index.ts"`), so `app.ts` becomes `import * as routes from "./flows/generated"; oke({ name }).adopt(routes)`. A real file on disk, not
  a virtual module — a virtual-module Bun plugin was investigated and
  rejected: `Bun.plugin()`'s `onResolve` is never invoked for an
  unresolvable specifier during a plain runtime `import()`, so `oke dev` and
  `oke build` would have resolved it differently. Both templates ship a
  committed `src/flows/generated.ts` stub so a fresh clone type-checks before
  the first `oke dev` / `oke build` ever runs.

### 🔒 Security

- `docker` / `prod` boots now fail loud (`OKE1009`) when a `src/flows/<unit>`
  folder exists on disk but adopted zero flows — a stale or hand-edited
  `.adopt()` barrel, instead of a silently-incomplete route table. Opt-in via
  `rootDir` / `OKE_ROOT_DIR` (same gate as the `OKE1008` Manifest fallback);
  `local` / `test` warn once instead of failing, so the dev loop stays
  unbroken.

### 💥 Breaking Changes

- `flow()` now takes its name as the first positional argument —
  `flow(name, options)` instead of `flow({ name, ...options })` — matching
  the name-first convention already used by `signal(name, options)` and
  `vault.secret(name, options?)` (pre-1.0; no compat shim, no dual-form
  overload).
- `flow()` no longer takes a `unit` option — `unit` is now derived from
  `name`'s first dot segment (`"auth.refresh"` → unit `"auth"`), matching
  every real call site, which always set both to the same value. Flows
  with no dot in their name have no unit, same as before.

### ♻️ Changed

- `create-oke`'s `advanced` / `standard` templates now scaffold `oke({ name: "notes" })` with no explicit `stores` / `secrets` / `signals` /
  `channel.templates` arrays and no hand-written `.adopt({ main, notes })` —
  both come from the auto-registries and the generated route barrel above.
  Plugins are unaffected: `.plug()` stays fully explicit everywhere.

### 🐛 Fixed

- `oke dev`'s live keyboard controls dropped the `l` (list docker services)
  key and its whole `1`-`9` select-then-`u`/`x`/`r` per-service subsystem —
  `l` was the only way to discover which number mapped to which service, and
  the persistent status board above Logs already lists every service with a
  live status dot on every refresh, so the panel was a redundant duplicate.
  Refresh is now bound to `r` (was `c`) — freed up by dropping per-service
  restart, which was the only other thing bound to `r`.
- `oke ai setup` now also updates `docker/.env.docker` directly when it
  already exists. `OKE_AI_MODEL` is only ever seeded from `.env.local` into
  the docker stack on its _first_ boot (later values there are treated as
  durable, possibly hand-edited pins), so a second `oke ai setup` run —
  picking a different model after the stack already exists — previously
  wrote `.env.local` correctly but silently left the running docker profile
  on the old model forever.
- `oke dev --docker`'s llama.cpp entrypoint now passes an explicit
  `--ctx-size` (default `4096`, override via `OKE_AI_CTX_SIZE`) to
  `llama-server`. Left unset, `llama-server` defaults to the model's full
  native training context (32K-256K+ for many current models) and allocates
  the KV cache for that up front — often many times the model file's own
  size — OOM-killing the container on start regardless of how much memory
  Docker is given, even for small models.
- `bootApplication` no longer lets the ambient `OKE_DOCKER=1` process flag
  override an explicit `env` passed to `boot()` — only the `env`-unset
  default path now falls back to `docker`. Previously any sub-app that
  explicitly booted with `env: "local"` (e.g. the Console's own internal
  app under `oke dev -d`) got silently promoted to `docker`, tripping the
  `OKE1008` strict capability check on its own zero-effect flows.
- `extractManifest` now always records a flow's `effects` (including an
  empty `{}`), instead of omitting the key when a flow has no effects.
  Previously a pure, zero-effect flow (e.g. a template's `main.root`) was
  indistinguishable from "effects unknown," so `docker` / `prod` boots kept
  refusing an open capability token even after a correct manifest
  extraction confirmed there was nothing to declare.
- `oke db seed` now passes `rootDir` when booting the app entry, so
  `docker` / `prod` seeding can lazily derive a Manifest instead of
  hard-failing `OKE1008` on a fresh scaffold that hasn't run `oke build`
  yet.

## v0.10.1 — 2026-08-07

### ✨ Added

- Boot-time effects stamping: a flow with no hand-declared `effects` can now
  derive them from a compiled Manifest at boot — pass one explicitly
  (`oke({ manifest })`) or point `oke({ rootDir })` / `OKE_ROOT_DIR` at a
  source tree for a lazy `extractManifest` (never bundled into the edge
  graph — same `new URL(...)` trick as the element binders). `oke dev` /
  `oke start` set `OKE_ROOT_DIR` automatically; no template changes needed.

### 🔒 Security

- `docker` / `prod` boots now fail loud (`OKE1008`) when a flow has no
  declared effects and no Manifest to derive them from, instead of silently
  minting an open capability token (every access allowed, no gate at all).
  Previously true in every environment, for every flow that omitted
  `effects` — confirmed via real boot + `fetch()`, not assumption.
  `local` / `test` keep the open-token fallback (once-per-process `oke boot:` warning) so the existing dev loop and test suite are unaffected.
- The SQL capability gate (`fx.store(db).insert(table)` / `.select().from(table)`
  / …) now resolves the exact table touched (`sql:<table>`) instead of only
  the store-level ref (`sql:<store-name>`) — matching the AoT compiler's own
  `sql:<table>` inference, which the boot-time stamping above now makes live
  for the first time. Backward compatible: a flow that still declares the
  older `effects: { writes: ["sql:<store-name>"] }` convention (every
  existing template) keeps working unchanged — the gate tries the precise
  table ref first, falls back to the store-level ref.

### 🐛 Fixed

- `oke dev` unit tests that inject `composeHealth` no longer shell out to a
  real `docker` binary for the session-long health watch — `composeHealthRun`
  is passed through to `startComposeHealthWatch` / `readComposeHealth`, and
  injecting `composeHealth` without a run stubs live `ps` polls.
- AoT effects inference: `fx.store(files).put(...)` / `.putImage(...)` are
  now recognized as writes and `.list(...)` as a read (were silently dropped
  from the inferred `effects`, files-store methods weren't in the
  read/write method sets).
- AoT effects inference: `fx.send(tpl, …)` now resolves through a local
  channel medium binder (`const mail = channel.email(...); mail.template(...)`),
  not just the literal `channel.template(...)` form — previously the send
  effect recorded the local variable name instead of the template id.
- AoT effects inference: a table argument now resolves through its
  `store.schema.table(name, …)` declaration instead of the raw JS
  identifier, so `const notesTable = store.schema.table("notes", …)` still
  infers `sql:notes` rather than the (wrong) `sql:notesTable`.

## v0.10.0 — 2026-08-07

### ✨ Added

- `oke dev -d` keyboard controls (TTY): `?` help · `c` refresh (clear logs +
  latest ●) · `q` quit · `l` list services · `u` up / `x` stop stack ·
  `1`–`9` then `u`/`x`/`r` for one service. Compose/AI status updates the
  board above Logs only — not a `redis stopped` / `starting` / `ready` spam.
  Elements and Docker are spaced; `l` / `?` refresh chrome first so the
  control panel is not interleaved with request logs.
- `oke dev -d` surfaces AI model state: hero + Docker summary show
  `OKE_AI_MODEL`, and a background poller prints phase changes
  (`waiting` / `starting` / `loading` / `ready` / `error`) for llama.cpp,
  vLLM, SGLang, and Ollama without blocking boot.
- `oke dev` hero elements and Docker rows show a colored status ● —
  green ready, yellow pending/loading, red error, dim idle (unbound).
  Docker colors come from `compose ps` health; AI uses model phase (not
  container healthy alone). Boot chrome prints immediately; compose / vault /
  health / AI work streams in an ephemeral progress pane that clears before
  the elements / Docker board. Compose health uses `ps -a` and keeps polling
  for the session so ● turns red when a container is stopped (Docker Desktop
  or crash); AI ● follows model phase while the AI container is up.
- `llama-cpp`, `vllm`, and `sglang` Docker image recipes for local / self-hosted
  inference — OpenAI-compatible endpoints, loopback-only host publish, pinned
  tags (never `latest`); docs decision matrix under Recipes → AI.
- `cockroach`, `yugabyte`, and `timescale` Docker image recipes for self-hosted
  `store.sql` (driver id stays `postgres`) — Cockroach on 26257 with
  `COCKROACH_*` + DB Console `:8080`, Yugabyte YSQL on 5433 with `YSQL_*`,
  Timescale with the same `POSTGRES_*` contract as Postgres; docs pages under
  Recipes → SQL.
- Docs **Recipes** pages for the five recipes that had zero coverage —
  Mailpit, Meilisearch, Ollama, OpenBao, RustFS — env names, volume paths,
  production notes, and real failure modes.
- create-oke templates ship `.github/workflows/ci.yml` (typecheck + `bun test`
  on push/PR), `tsconfig.json`, and a `typecheck` script — working CI on first
  push.
- `supabase` Docker image recipe — matches `supabase/postgres` ahead of the
  generic Postgres recipe (env + healthcheck + URL); Postgres-protocol and
  extension bundle only — not Auth / Storage / Realtime / Studio.
- Docs **Recipes** (`/docs/recipes`) — pin compose recipes already wired into
  `oke docker` (Postgres, PgDog, Supabase Postgres, Redis / Valkey /
  Dragonfly, Caddy, Traefik); vendor choice stays in `images[…]`.
- Docs **Providers** (`/docs/providers`) — managed SQL / Redis connection
  guides (Neon, Supabase, CockroachDB, YugabyteDB, Redis Cloud, ElastiCache,
  Memorystore, Azure Cache, Upstash, Dragonfly Cloud, DigitalOcean Caching);
  driver ids stay `postgres` / `redis`.
- Trace continuity — each execution allocates a stable run id (aligned with
  the durable journal when present); `fx.emit` stamps `parentRunId` on
  Signal messages; consumers and `fx.call` children record
  `WideEvent.parentId` so Console Traces join Flow → Signal → Flow chains.
- `oke replay --request-id <id>` — re-invoke a past Flow locally from a
  Runs WideEvent (defaults to dry-run when the ledger has `send`/`ask`).
- `WideEvent.input` — validated input snapshot persisted for replay
  (archived personal fields redacted to `[archived]`).
- `fx.runs` — capability-gated Runs read (`effects.reads: ["runs"]`) with
  `query` / `all` / `window` / `checkSlo` for native P95 + availability
  checkers over Clock + Channel (no `fx.metric`).
- Optional OTLP-shaped metric mapping (`wideEventToOtlpMetrics`) for teams
  with an existing observability stack — additive, never required.
- Console Runs — lookback window (`since`) + Error patterns table
  (error code counts in the selected window).
- Flow-level `compensate` on durable flows — runs after terminal failure
  under the same journal; undo work must use distinct `fx.step("undo:…")`
  names so completed forwards never re-run.
- Channel adversarial proofs — hard-bounce auto-suppression (transport never
  called on the next send), receipt ledger status progression, injectable
  suppression/consent/receipts escape hatch, Arabic `{{field}}` catalog
  round-trip, and WhatsApp template-vs-text characterization (24h session
  window documented as a Known gap — not enforced).
- `createSuppressionStore` re-exported from the `okengine` root (alongside
  consent / receipts) for the documented multi-instance injection recipe.

### ♻️ Changed

- Default local AI is **llama.cpp** (`ghcr.io/ggml-org/llama.cpp:server-b10290`,
  driver `openai-compatible`) — lightest footprint; create-oke Recommended and
  `oke ai setup --provider llama-cpp` follow. Ollama stays a fully supported
  alternative (`ollama/ollama:0.32.6`, never `latest`).
- `oke dev` request logs and ready line label the :6530 surface as **Backend**
  (was **App**); Console / MCP labels unchanged.
- `create-oke` customize: drop the **Enable store.index?** yes/no gate — walk
  `store.index` like other facets (`none` · memory · pgvector · libsql ·
  meilisearch; docker recommends meilisearch). **AI setup** is Recommended
  (llama.cpp defaults) · Customize · Off (replacing unclear Configure AI? Yes/No).
  Email menu labels `taqnyat-mail` as `taqnyat` (driver id unchanged). Install
  shows `bun install` progress instead of a silent spinner. Wizard labels drop
  decorative icons. `oke ai setup` / create-oke AI: llama.cpp · Ollama · vLLM ·
  SGLang · cloud; llama.cpp and Ollama share the banner → tier → recommended /
  manual shape (Docker Hub `ai/` catalog vs Ollama library + detect); llama.cpp
  catalog shows up to 20 curated `ai/` models per tier.
  **AI Provider — docker → Back** returns to the previous provider step.
- Ollama docker ensure: skip `/api/pull` when the container's `/api/tags`
  already lists the model (host `ollama` weights are a different server);
  stream pull progress instead of hanging on a silent `stream:false` body.
- Docs section path **Recipes** moves from `/docs/images` → `/docs/recipes`
  (folder, sidebar, and cross-links).
- Ollama recipe serves only; `oke dev -d` / `oke ai setup` pull
  `${OKE_AI_MODEL}` with `POST /api/pull` against the container's exposed
  `OKE_AI_URL` — never a host `ollama` CLI (which may hit a different local
  install).
- Recipes sidebar — Supabase recipe title drops “(Docker)”; Timescale, RustFS,
  Mailpit, OpenBao, Meilisearch, and Ollama use monochrome brand marks instead
  of Lucide placeholders.
- Docs **Recipes** + **Providers** rewritten to a concrete acceptance bar —
  exact env / dashboard click-paths, volume backup meaning, production
  hardening, and one real failure mode per page (no interchangeable prose).
- Docs sidebar — Recipes and Providers pages use monochrome brand marks
  (Postgres, Redis, Neon, Supabase, Caddy, Traefik, cloud vendors, PgDog paw
  from pgdog.dev, …) instead of generic Lucide placeholders.
- Homepage stack strip — Built with / Works with sit in a two-column grid
  under Stack; each column is a desktop marquee ticker (opposite directions,
  static wrap below `lg` / reduced motion); every listed name carries a
  brand mark.
- create-oke templates: fold `stores` into the initial `oke({ … })` call and
  drop the post-construction `Object.assign(app.$options, …)` block (including
  the leftover `env: "test"` pin). READMEs spell out scaffold vs what you
  still build.
- `SchemaColumnDecl` exposes a `getSQL()` type bridge so drizzle-orm operators
  (`eq`, `isNull`, …) typecheck against abstract schema columns — matching the
  documented `fx.store` query style.
- Overview SLO burn also evaluates Manifest `slo.latency.p95` (availability
  burn unchanged).
- Channel docs — suppression / hard bounce, shared-store injection,
  permanent-error no-failover, receipt statuses, Arabic catalog keys, and
  WhatsApp session/template Known gap.

### 🔒 Security

- Local AI recipes (llama.cpp + Ollama + vLLM + SGLang) publish inference ports
  on `127.0.0.1` only — never `0.0.0.0` — and pin patched floors (llama.cpp ≥
  b8146, Ollama ≥ 0.17.1). Docs require curated model sources (Docker Hub `ai/`,
  Ollama library); warn against arbitrary untrusted GGUF.

### 🔥 Removed

- create-oke package-level integration suite (`packages/create-oke/tests`) and
  the `CREATE_OKE_INTEGRATION` / `test:integration` gate — unit tests under
  `packages/create-oke/src` remain.

### 🐛 Fixed

- llama.cpp recipe no longer uses router `--models-preset` / bare
  `--docker-repo` (b10290+ leaves `/v1/models` stuck on `loading`). It emits
  `docker/llama-entrypoint.py` that Hub-pulls the curated model (native
  `llama download`, then CNCF `model.weight` fallback for tags like gemma4)
  and serves single-model with `-m` + `--alias`.
- `oke ai setup` / create-oke AI wizard write `OKE_AI_*` stack keys as
  **comments** in `.env.local` (same opt-in pattern as other infra) so they
  no longer shadow compose `OKE_AI_URL` from `docker/.env.docker`. Uncomment
  only for a host-managed AI endpoint; API tokens still write active.
- `docker/.env.docker` no longer duplicates `OKE_AI_URL` / `OKE_PGDOG_URL`
  (role aliases were re-emitting keys already written as `${prefix}_URL`).
- `oke dev` TTY matches create-oke Clack chrome: Docker summary sits under the
  hero, compose stdout is quiet, db/seed lines use `│` status rows, boot
  honesty prints once as a Notice box (Backend child suppressed), and seed in
  docker mode hydrates `DATABASE_URL` from `docker/.env.docker` so the prompt
  no longer fails with a garbled `%E2%80%A2` password redact.
- `oke dev --docker` restores parent `process.env` on session stop (compose
  URLs / `OKE_DOCKER` / driver overrides) so a stopped session cannot pollute
  later boots or the test suite.
- create-oke templates (and the framework pin) use exact `drizzle-orm` /
  `drizzle-kit` `1.0.0-rc.4` (npm `rc` tag) — caret `^1.0.0-rc.4` was
  resolving mismatched channel builds (`…-fb12281` / `…-ca0f029`).
- Local / monorepo create-oke no longer `file:`-links the workspace root —
  it stages a publish-shaped package under `~/.oke/create-oke/okengine`
  (production deps only). Linking the root installed Console
  `devDependencies` (including `drizzle-zod`), and Bun warned that RC
  `drizzle-orm` failed `drizzle-zod`’s `>=0.36` peer.
- Local create-oke stage **copies** `files` (not symlinks), folds peers into
  stage `dependencies`, and runs `bun install` in `~/.oke/create-oke/okengine`.
  Bun’s `file:` install drops directory symlinks and keeps `package.json`
  pointed at the stage, so without this `okengine/config` / `zod` resolution
  failed after scaffold.
- Ollama docker model download no longer depends on a host `ollama` CLI —
  boot/`oke ai setup` POST `/api/pull` to the container URL so a native host
  daemon cannot silently receive the weights.
- Durable execute path: thrown errors now commit the journal as `failed`
  (and record on Runs) instead of incorrectly marking `completed`.
- Channel email/SMS `FallbackTransport` now reuses `shouldFallbackOtpMedium`
  so permanent client errors (invalid address) do not advance the chain —
  matching OTP cross-medium failover (sently’s default only checked HTTP
  400/401/403 and SMTP auth).
- Docs Neon + Supabase Postgres recipe Accordion titles — quote `"vector"`
  with single-quoted attributes so MDX compiles (escaped `\"` broke the
  site build).

## v0.9.1 — 2026-08-04

### 💥 Breaking Changes

- `otp()` option rename (pre-1.0, no compat shim): `tier: 1 | 2` →
  `mode: "provider" | "app"`. Plug-time / boot-time errors, plugin config
  snapshot, and docs use the new names. Docs also state that the two modes
  cannot both be active (same fixed `/auth/otp/*` routes — combine with a
  different plugin such as `magicLink()` instead), and clarify that
  `fx.sendOtp` / `fx.verifyOtp` are raw Channel capabilities (no `.plug()`)
  while `otp()` in provider mode is the full auth feature on top of them.

## v0.9.0 — 2026-08-04

### ✨ Added

- Redis-protocol `store.kv` image recipes — Redis (default), Valkey
  (`valkey/valkey`), and Dragonfly (`docker.dragonflydb.io/dragonflydb/dragonfly`).
  Driver id stays `redis`; pin via `images["store.kv"]`. Docs list each
  license in one line (RSAL/SSPL/AGPL · BSD-3 · BSL) and note that
  service-resale clauses only matter if you offer that datastore as a
  service — not for typical self-hosting.
- `compose.all.yml` — fully merged compose (layers 1–3) emitted alongside the
  existing per-role files; for Swarm `docker stack deploy -c compose.all.yml`
  and anyone who prefers one file. Layered `-f` order unchanged.
- PgDog as the default docker/prod SQL connection pooler — sits in front of
  Postgres (`images.pgdog`), transaction pooling, `DATABASE_URL` → `:6432`
  when both are pinned. Caps `N × pool` vs Postgres `max_connections` at the
  infrastructure layer (no in-process pool throttling). Read-replica routing
  (`BEGIN READ ONLY` → replica, failover on promotion) documented as
  readiness; not configured this round.
- `otp()` plugin — unified multi-channel OTP replacing `emailOtp()` /
  `phoneNumber()`. Explicit `tier: 1` (provider Verify via unchanged
  `fx.sendOtp`/`fx.verifyOtp`) or `tier: 2` (app-owned codes over declared
  `channels`: SMS / WhatsApp / email). Tier 2 adds channel-neutral resend
  (`POST /auth/otp/resend`, 60s cooldown), sealed OTP copy (HKDF
  `oke-otp-seal-v1` + AES-GCM, wiped with challenge TTL), and
  `fx.deliverOtp` (sently `FallbackTransport` cross-medium failover;
  Taqnyat WhatsApp `sendWithFailover` when bound).
- `taqnyat-whatsapp` Channel driver + `drivers.channel.whatsapp` boot bind
  (`wa-cloud` also wired).
- `GET /_/ready` — kernel readiness (`booting` → `orphan_scan` → `ready`)
  distinct from app `GET /health` liveness; `503` until the durable orphan
  scan finishes.
- `installGracefulShutdown` / `releaseInstanceLeases` — SIGTERM/SIGINT
  releases Clock + Journal leases held by this instance (reuses existing
  `releaseLease`), then drains the server. Wired on `oke dev`’s app runner.
- Kubernetes guidance — plain **Deployment** (never StatefulSet), probes,
  shared drivers, and honest multi-instance known limits
  (`site/content/docs/deployment/kubernetes.mdx`).
- Docker Swarm guidance — `docker stack deploy` on the generated compose
  layers; `compose.prod.yml` app `HEALTHCHECK` → `GET /_/ready`,
  `deploy.update_config` / `restart_policy`, `stop_grace_period: 30s`;
  `compose.yml` emits `app.image` for Swarm (ignores `build`)
  (`site/content/docs/deployment/docker-swarm.mdx`).
- Opt-in Docker proxy recipes — `images.proxy` with **Caddy** (automatic
  HTTPS via generated `Caddyfile`) or **Traefik** (Docker-label
  auto-discovery for `docker compose up --scale app=N`). Default remains
  no proxy (app publishes `6530`). Traefik mounts the Engine API only
  through `tecnativa/docker-socket-proxy` (never raw `docker.sock` on the
  edge). Docs: `site/content/docs/deployment/reverse-proxy.mdx`.
- Deployment docs section — `site/content/docs/deployment/` (compose vs
  Swarm vs Kubernetes decision hub + self-contained path pages for Docker /
  Swarm / Kubernetes: PgDog, SIGTERM, readiness, Signal/Channel honesty,
  reverse-proxy option in full on each).
- Horizontal multi-process integration test — two OS processes sharing live
  Postgres + Redis prove Clock-once, durable takeover, shared Gate rates,
  and mid-scenario SIGKILL absorption together (`OKE_TEST_POSTGRES_URL` +
  `OKE_TEST_REDIS_URL` / `REDIS_URL`; visible skip when unset).

### 💥 Breaking Changes

- `emailOtp()` and `phoneNumber()` plugins — use `otp({ tier, … })` instead
  (pre-1.0; no compat shims).

### ♻️ Changed

- Deployment docs promoted to a top-level sidebar section
  (`site/content/docs/deployment/`) — peer of Elements / Console / Reference;
  Get Started is first-five-minutes only again.
- `sently` → `1.2.1` — Taqnyat Verify OTP live-verified end-to-end
  (`sendOtp` → handset code → `verifyOtp`); transport reads `Data.result`
  from live `returnJson` envelopes (fixes false `code 1` on success).
- Gate `drivers.store.kv: redis` without `REDIS_URL` / inject **fails loud**
  (no soft-fallback to memory that silently doubles rate budgets).
- Signal `redis` docs + boot warn: emit relays to Redis; consume / `live` /
  `drain` remain process-local outbox until Streams consume ships.
- Channel docs + boot warn: default suppression / consent / receipts are
  process-local until a durable driver ships (deferred epic — documented,
  not silent).
- Store `files: "fs"` boot warn — single-host; horizontal scale needs `s3`.

### 🐛 Fixed

- Session scopes / audience live on the session row (and Console SQLite
  hydrate/persist) — refresh no longer loses them across process restart
  via module-level Maps.
- App-plane sign-in rate limit relies on shared Gate KV only (removed the
  process-local email attempt bag that bypassed redis rates).

## v0.8.0 — 2026-08-04

### ✨ Added

- Postgres Clock CronStore (`drivers.clock: "postgres"`) — multi-host leader
  election via the same `FOR UPDATE SKIP LOCKED` + lazy lease reclaim pattern
  as Signal `once` delivery. Table `oke_crons` holds schedule rows with
  `locked_by` / `lease_expires_at`. Chaos-proven across OS processes against
  a real Postgres (`OKE_TEST_POSTGRES_URL`). `file` remains for local /
  single-host shared volumes.
- `defineSeed({ essential, dev, prod })` + `oke db seed` — explicit seed
  runs (never at boot). `essential` every env; `dev` on `local`/`docker`;
  `prod` on `prod` only. Docker/prod print the DB target and require typing
  the env name (`--force` skips). create-oke standard + advanced ship real
  `src/seed/` (welcome note + sample notes).
- `fx.store(db).upsert(table, matchOn, values, options?)` — insert when no
  match; existing rows untouched unless `{ onExisting: "update" }`.
- Store docs **Seeding** section (categories, upsert, confirm, migration
  boundary) and CLI reference for `oke db seed`.
- `<StoreSeeding />` teaching figure — env→block lighting + upsert outcomes
  under Store docs Seeding.
- Phone-number OTP delivery via Taqnyat Verify — `fx.sendOtp` / `fx.verifyOtp`
  on Channel; when `drivers.channel.sms` is `taqnyat`, `phoneNumber()` uses
  Taqnyat's provider-managed Verify API (no self-generated code). Non-Taqnyat
  SMS drivers fail loudly; no SMS driver keeps the local hashed path +
  `exposeDevOtp`.
- `taqnyat-mail` Channel email driver (additive) — magic-link and every
  `channel.email` template can deliver through Taqnyat Mail
  (`TAQNYAT_MAIL_TOKEN` + `TAQNYAT_CAMPAIGN`); SMTP/Mailpit stays the docker
  default.
- Opt-in Taqnyat live test suite — real `sendOtp` (success code `5`) and
  real Taqnyat Mail magic-link sends, double-gated behind the global
  per-medium flags `OKE_SMS_LIVE=1` / `OKE_EMAIL_LIVE=1` **plus** the real
  credentials; credential presence alone never sends. Skips are always
  visible.
- Postgres durable journal (`drivers.journal: "postgres"`) — durable-flow
  runs persist in `oke_journal_runs` with `locked_by` / `lease_expires_at`,
  reusing the Signal/Clock `FOR UPDATE SKIP LOCKED` + lazy lease reclaim
  pattern. `memory` (default) and `file` stay for local / single-host.
- Boot-time orphan discovery — a booted app scans the shared journal for
  `running` / due `sleeping` runs without a live lease and resumes them, no
  caller-supplied `runId`; the scheduler tick also claims due sleeps and
  sweeps expired-lease orphans from the shared store.
- Run-level lease coordination — every start / resume / wake acquires the
  run lease first (renewed on each journal persist, released on park /
  complete / fail), so two instances never execute the same run under a
  live lease; an in-process in-flight guard stops overlapping sessions
  (orphan scan vs. scheduler tick) inside one instance.
- Durable-journal chaos proofs across OS processes — SIGKILL mid-run with
  survivor takeover (completed `fx.step` never re-runs) and a two-process
  race on one due sleep (exactly one executes), gated on
  `OKE_TEST_POSTGRES_URL`.

### ♻️ Changed

- Booted apps bind `drivers.journal` from config instead of a hardcoded
  in-memory store. `postgres` without `DATABASE_URL` / `OKE_STORE_SQL_URL`
  fails loud at boot; the postgres journal pulls the `store.sql` docker
  image like clock does.
- Template / create-oke: standard + advanced gain `drivers.journal` —
  `memory` for local/test, `postgres` for docker/prod.
- `JournalStore` gains an optional lease surface — `JournalLeaseStore`
  (`acquireLease` / `releaseLease` / `claimDueSleep` / `listOrphans`),
  `hasJournalLease`, `JournalLeaseBusy`, and `JOURNAL_DEFAULT_LEASE_MS`
  (30s) are exported; memory and file stores implement it too.
- Flow / Clock docs: durable crash-recovery claims are now scoped to a
  shared journal — `postgres` resumes after restarts and across instances;
  the `memory` journal remains same-process only. At-least-once for
  in-flight steps and the client-retry boundary are documented.
- Template / create-oke docker+prod clock default: `file` → `postgres` now
  that the real CronStore exists (`file` still valid for local/single-host).
- `sently` 1.0.0 → 1.2.0 — Taqnyat OTP helpers (`sendOtp` / `verifyOtp`)
  unchanged in shape; 1.1/1.2 add vendor extras + the opt-in live-suite
  pattern mirrored by OKE's new live tests.
- Split `JournalSuspend` / `isJournalSuspend` into `journal-suspend.ts` so
  the kernel edge profile (retry filter) no longer pulls Node journal
  persistence into the browser bundle (~15.01 kB → ~13.4 kB gzip).
- `fx.store(sqlDecl)` typed as `SqlStoreHandle` (facet overloads) so
  `.upsert` / `.insert` / `.select` typecheck; SQL decls without a store
  runtime throw instead of a stub missing those methods.
- Store Seeding docs: full env matrix, simple vs complex file forms, upsert
  outcome table, CLI flags, seed-vs-migrate Callout.
- Store docs: short **Multiple environments** note under SQL schema sync —
  local `push` vs staging/prod versioned `drizzle/` + `migrate` catch-up.
- `oke db` adversarial test: multi-file `generate` + re-`migrate` skips
  applied migrations; simulated env lag applies only the pending file
  (drizzle-kit `__drizzle_migrations` history through the CLI wrapper).

### 🐛 Fixed

- Durable three-layer gap closed: with a shared journal, restarts no longer
  lose every durable run, crashed runs resume via the boot orphan scan, and
  the same run can no longer execute on two instances concurrently under a
  live lease.
- `fx.store(db).upsert` through real `oke()` → `createTestApp` → `app.fetch()`
  (regression test); SQL `StoreDecl` without a store runtime no longer
  silently returns a stub that made `.upsert` look like “not a function”.

## v0.7.0 — 2026-08-02

### ✨ Added

- `oke docker clean` — discover leftover `oke-dev-*` compose stacks and remove
  containers, networks, and volumes (`down -v`). Inside a project: current
  stack (+ optional other stacks); outside: pick any. Non-TTY: `--yes` /
  `--all --yes`.
- Signal `emit(…, { key })` — optional per-key serialization for `once`:
  same `(signal, key)` is never claimed by two consumers at once; the
  in-flight message's visibility lease is the lock (no second timeout).
  Omit `key` for unchanged competing-consumer behavior.
- Signal `schema` enforced at emit via Standard Schema (`validate()`, same
  path as Flow `in`) — invalid payloads throw **OKE1043** before stage /
  commit; valid payloads succeed.
- `create-oke` TTY wizard: template (standard|advanced) · recommended defaults ·
  customize (local|docker first, then optional other side + AI; saved to
  `~/.oke/create-defaults.json`) · reuse when saved for that template.
  Non-TTY / `--yes` stay zero-prompt.
- `oke ai setup` — interactive AI provider + curated Ollama catalog (detect /
  recommend / pull chat·vision·embed); thin paths for OpenAI-compatible and
  Anthropic. Writes `drivers.ai`, `.env.local`, and `src/ai.ts`.
- Native Ollama `embed` via `POST /api/embeddings` (no openai-compatible shim
  required for local RAG).
- `create-oke --ai` / `--no-ai` — force or skip the AI model wizard (models
  selected before install).
- `fx.store(files).image(key\|bytes)` — Bun.Image pipeline (resize / rotate /
  flip / modulate → jpeg/png/webp, plus heic/avif with WebP fallback) with
  `metadata` / `bytes` / `blob` / `placeholder` / `put` terminals; and
  `putImage(key, data, { variants, placeholder })` that writes the original
  plus `{stem}.{variant}.{ext}` derivatives and optional ThumbHash LQIP.
  Requires Bun `>=1.3.14`. Image decode defaults to a **16 MP**
  (`4096×4096`) `maxPixels` ceiling (raise or pass `false` to opt out).
- Signal `once` visibility leases (`leaseExpiresAt`, default 30s) with **lazy
  reclaim at claim time** — expired `inflight` rows are taken by the next
  consumer query (memory + postgres); no background sweeper. Chaos proof:
  SIGKILL after claim still redelivers after the lease expires.
- `createFileCronStore` — file-backed CronStore with process-safe lease CAS
  for multi-instance Clock leader election (chaos-proven with two OS
  processes).
- Clock chaos harness: two processes share one store and fire a schedule
  once; SIGKILL mid-lease takeover measured (~120ms at `leaseMs=120`);
  SIGKILL mid durable step resumes without re-running completed steps
  (file-backed journal in the chaos harness — not the in-process memory
  journal used by a booted app).

### ♻️ Changed

- Install docs list `bun install -g okengine` for a global `oke` on PATH
  (package name is `okengine`; there is no separate `oke` npm package).
- `create-oke` ships two Notes starters under `templates/{standard,advanced}`
  (named flows — no `flow_1`). TTY: pick template first; customize asks
  **local|docker** once, walks facets for that side, then optionally the other
  (defaults if no). Reuse only when saved `template` matches. `.oke/mode`
  follows primary (recommended: standard → local, advanced → docker).
- `create-oke` TTY menu offers **reuse previous settings** only when
  `~/.oke/create-defaults.json` already exists for the selected template;
  customize always saves there (user-global) so the next matching project can
  inherit the same picks.
- `create-oke` rejects a non-empty target directory at the **project name**
  step (TTY) or before scaffold (flags / `--yes`), with a clear
  `"name" already exists` message — not after the full wizard.
- `create-oke` customize wizard offers **← Back** on each driver / yes-no step
  (first-step Back returns to the recommended / reuse / customize question).
- `create-oke` customize asks AI after both env passes; when both sides are in
  play, **AI Provider — local** and **AI Provider — docker** stay available.
- `oke ai setup` Ollama path: short needs quiz (use case · speed/quality ·
  vision) → panel that separates **machine RAM** from **≈GB-class model tier**
  (comfortable / tight / too large, ~4GB OS/IDE headroom) → recommended /
  installed / manual picks with **← Back** between steps. Catalog `ramGb` is
  machine tier, not download size — a 24GB laptop is never offered a “24GB
  model.” create-oke passes `--provider ollama` when either env uses Ollama
  (even if local is mock).
- `oke ai setup` cloud providers (OpenAI, Anthropic, Gemini, OpenRouter, …)
  offer short curated **Select Chat Model** lists with ⭐ Recommended, plus
  **Other…** to type any model id (also on Ollama manual picks).
- AI docs visuals match Flow/Signal/Store quality: `AiBlocks` (model /
  prompt / embed / agent ambient demos), upgraded `AiGuardrails` with per-card
  mini physics, and `AiPiiEgress` (anthropic build-fail vs ollama on-premise)
  under the PII heading.
- Channel docs visual `ChannelPhysics` rebuilt as a Gate/Vault-quality chain
  demo: one `fx.send` walks consent → locale → same-medium `via` drivers →
  receipt, cycling clean send / opted-out suppression / catalog body miss /
  `smtp`→`resend` failover (`status: "fallback"`). Page prose corrected to
  match runtime (`via` is driver ids, not SMS→WhatsApp; locale then catalog
  fallback; dry-run is would-have-fired, not a receipt).
- Clock docs visuals match Flow/Signal quality: `ClockSchedules` (every +
  named clock → one Flow), `ClockCatchUp` (missedRuns counted, fire once),
  `ClockSleep` (durable sleep journals wakeAt across restart).
- Signal docs visuals raised to the Store/Flow quality bar: `SignalDelivery`
  mode-spotlight (competing claim / every-subscriber copy / late
  `bus.live()` history), plus `SignalOnceLease` (claim → 30s lease →
  reclaim) and `SignalLiveReplay` (retain then full-history replay) under
  the headings that teach those claims.
- Flow docs visuals: `FlowTriggers` upgraded (fan-in packet, contract chips,
  real CDC syntax) and new `FlowDurable` contrast demo — kill mid-run with
  `durable: true` resumes without re-running completed `fx.step`s.
- Gate docs visual `GatePipeline` rebuilt as a Vault-quality chain demo:
  `.gate(member, canBook, fair)` evaluates left to right, later gates skip
  after the first denial, and the outcome cycles `do runs` /
  `Unauthorized` / `Forbidden` / `RateLimited` from real principal states.
- Vault docs visuals: `VaultRedacted` (hold Redacted vs `.reveal()` at the
  provider boundary) plus polished `VaultResolution` using real
  `VaultResolutionSource` ids; mask placeholder corrected to `[redacted]` /
  `[redacted:secret]`.
- Store docs reorganized around **four facets, one handle** (`sql` · `kv` ·
  `files` · `index`) with separate Advanced sections for cross-facet and
  cross-element composition; KV + basic Files CRUD examples added from the
  real runtime API; meilisearch and image pipeline re-homed under Index and
  Files.
- Store docs visuals match Flow/Signal quality: ambient physics demos per
  facet (SQL op cycle, KV TTL expire, Files put→get, Index search fan-out)
  on `StoreFacets` and each section `StoreFacetMark`.
- Store docs: KV / Files / Index sections expanded to SQL-level depth
  (Quick start Steps, handle tables, drivers/env, examples, image options,
  meilisearch search opts, AI cross-link, facet Troubleshooting).
- Store docs physics visuals: `StoreKvTtl` (redis vs memory TTL),
  `StoreFilesVariants` (putImage fan-out), `StoreIndexModes` (vector vs
  meilisearch) — ambient demos for claims tables under-teach.
- Agent skill `oke-docs-visuals` — element-docs micro-interaction standard
  (FlowTriggers/SignalDelivery quality bar, wire checklist, RevealItem `as`
  constraints); linked from `oke-docs`.
- Engine requirement bumped to Bun `>=1.3.14` (root + `create-oke`) for
  `Bun.Image` on `store.files`.
- Homepage Store card blurb mentions image transforms on the files facet.
- Signal docs and delivery cards state real physics: **at-least-once** (not
  exactly-once), `retries` means dead-letter when `attempts > retries`,
  `live` replays full retained history (unbounded), and slow handlers that
  outlive `leaseMs` can double-deliver without a crash (no heartbeat yet).
- Signal docs: one coherent order-lifecycle example covering `once` /
  `broadcast` / `live` together (fulfillment + fan-out + status feed), with
  an explicit note that `createClient` does not yet subscribe to `live`.
- Orphan signal config stays recoverable by re-declaring; pending/DLQ rows
  are not deleted when a signal disappears from code.
- Root `README.md` redesigned for scan + first success: sently-style
  `outline` badges, starter health Flow + typed client (matches
  create-oke / Basic usage), ten-export vocabulary, eight-element
  table, Next links into the handbook; Charts and broken/duplicate
  shields removed.
- Clock docs match proven physics: catch-up `"one"` (health counts gaps,
  runtime fires once), DST is Console warn-only (not doctor / not rewritten),
  leader election requires a shared CronStore, `overridable` gates **edit**
  only, and boot clock drivers are `memory` · `file` · `frozen` (`postgres`
  rejected — no CronStore impl).
- Standard template / config docs: signal docker/prod → `redis`, clock
  docker/prod → `file`, vault local label `env` (was mislabeled `dotenv`).
- Hero banner shows Gate’s kv backend (`drivers.store.kv`); compose image
  planning no longer pulls SQL solely for fictional signal/clock postgres.
- `create-oke` runs AI **model** selection in the customize wizard (and
  `--ai`) **before** `bun install` — writes `.env.local` + `src/ai.ts`
  without spawning `oke ai setup` after install. Per-env `drivers.ai` pins
  from customize are preserved. Standalone `oke ai setup` remains for
  existing apps.
- `oke dev --docker` stops Compose containers on SIGINT / SIGTERM / SIGHUP
  / session stop (`docker compose … stop`) — volumes stay; next `oke dev`
  brings them back up.

### 🐛 Fixed

- `oke dev` parses again when linked to a local `okengine` checkout — a
  JSDoc glob (`templates/*/drizzle…`) closed the block comment early and
  broke `ensure-drizzle-config.ts`.
- Ollama docker recipe escapes shell `$pid` / `$i` as `$$` so Compose no
  longer warns `The "i"/"pid" variable is not set` on `oke dev --docker`.
- OpenBao missing-keys error names the usual cause (orphaned vault volume
  after project recreate) and prints the exact `docker compose … down -v`
  recovery for local docker.
- `create-oke` / `oke ai setup` no longer nest `drivers.ai` inside
  `channel` — the banner showed `ai: —` even after picking Ollama. AI pins
  are written as a sibling of `channel` under `drivers`.
- Console first-admin claim no longer returns an opaque **500 /**
  `TransportError` for weak passwords. The form requires ≥ 12 characters
  (letter + number), policy failures return `ClaimFailed` with a clear
  message, the wizard shows that message (not the bare code), structured
  5xx envelopes survive the client transport, and `oke dev` request logs
  print the failure detail under the status line.
- `create-oke` seeds project `.oke/mode` from the wizard profile
  (`local-only` / recommended → `local`, `docker-ready` → `docker`) so
  `oke dev` does not re-ask “Run against” after scaffold.
- `create-oke` customize no longer poisons `images` with driver pins
  (e.g. `libsql`) leaked from comments / env maps — fixes
  `oke docker: no image recipe matches "libsql"` after picking store.index
  drivers that are not compose services.
- `oke dev` auto `oke db push` no longer loops when emit rewrites
  `schema.generated.ts` — the watcher triggers only on declaration inputs
  (`schema.decl.ts` / `schema.ts` / `app.ts` / drizzle config), never the
  generated output.
- Emitting a non-`optional` signal with zero subscribers now throws
  **OKE1042** (previously silent success despite docs claiming a loud fail).
- Surfaces strip and install docs now include docs MCP on **:6536** alongside
  app / Console / MCP (the fourth `oke dev` port was missing from the cards).
- Docs site `next dev` no longer 500s on unknown `/docs/...` paths under
  `output: "export"` — export is production-only so missing pages hit
  `notFound()` instead of "missing param in generateStaticParams".
- App boot binders now honour `drivers.*` instead of silently ignoring config:
  **Vault** resolves `env` / `openbao` / `memory` / `managed` via the shared
  chain builder (same as Console); **Signal** binds `memory` / `redis` and
  fails loud for `postgres` / `nats`; **Clock** binds `memory` / `file` /
  `frozen` and rejects `postgres`; **Gate** rate KV uses `drivers.store.kv`
  (`oke:gates` namespace) instead of a private memory bag.

## v0.6.1 — 2026-08-01

### ✨ Added

- Channel drivers on [sently](https://sently.omqkhafi.dev) 1.0 —
  `sndr` (email), `taqnyat` / `msegat` / `unifonic` (SMS); `wa-cloud`,
  `webpush`, and `fcm` wrap sently transports. Boot resolves `resend` /
  `sndr` / `taqnyat` / `msegat` / `unifonic` from env. SMS fallback chains
  use sently `FallbackTransport` / `RetryTransport`. Re-exports
  `toChannelSendResult`, `parseSndrWebhook`, `parseUnifonicWebhook`, and
  `toDeliveryEvent` from `okengine/channel`.
- `scripts/webpush-interop.ts` — manual Channel → Web Push check against a
  real browser subscription (reuse sently’s subscribe page; prints push-service
  HTTP status / headers / body). Default VAPID subject uses `@example.com`
  (Apple rejects `@oke.local` / `@localhost` with `403 BadJwtToken`).
- Root `.env.example` (and create-oke template) covering Channel, Store, Vault,
  AI, and Console keys — copy to `.env.local`.

### ♻️ Changed

- Dependency `sently` bumped to `1.0.0`.
- `webpush` driver sends through sently `createPushSender` wrapping
  `WebPushTransport` (same Channel surface; push sender pipeline for hooks).
- Root `README.md` redesigned with [shieldcn](https://shieldcn.dev/) —
  adaptive glow header, shadcn-styled npm / JSR / license / Bun / stars / CI
  badges, and scaffold commands aligned to `create-oke`’s `standard` template
  (dropped the stale `--template hello`).
- Local CI test suite is leaner by default: Docker live suites need
  `OKE_TEST_DOCKER=1`, Ollama live needs `OKE_TEST_OLLAMA_URL` or
  `OKE_TEST_OLLAMA_DOCKER=1` (no auto-probe on `:11434`), create-oke
  `oke dev` boot needs `CREATE_OKE_DEV_INTEGRATION=1`, and npm pack /
  JSR dry-run run under `bun run gate` via `PUBLISH_GATE=1`.
- Site homepage motion — proof strip and budgets tree read
  `budgets.json`, Flow simulator for the one-law band, settle reveals,
  spotlights, and reduced-motion gates across the landing bands.
- Landing polish — hero fact chips share the law-chip shell (border /
  card), with a TypeScript brand mark in `#3178C6` and mono icons for
  Backend / version; Manifest wiring diagram with packet flow, and
  icons on proof / budget / surface chips.
- Hero element lattice sits lower and larger, with the lit-cell accent as
  a 1px rule on the cell’s bottom edge and a roomier docs footer; the
  collapse diagram’s idle feed lights a small multi-element operation
  each beat instead of a single concern.
- Landing budgets panel: four AGENTS caps as headline metrics (measured
  of limit, % used), then `okengine` and `okengine/plugins` as
  baselines with leaf entrypoints / per-plugin rows collapsed by
  default (Base UI Collapsible); plugins grouped auth · security · ops
  · perf — rounded timings (`36 ms`, `< 1 ms`) instead of
  false-precision decimals; Features panel keeps the shared card
  chrome.
- CI budgets measure each official `okengine/plugins` named module
  (regression group `plugins` in `budgets.json` / `BUDGETS.md`), not
  only the plugins barrel.
- One-law band: full-width claim, then two equal peer panels — a
  vertical Flow path (matching CodePanel chrome) beside the starter
  snippet, instead of stacking the diagram under the heading.
- Element feature cards drop the decorative dot lattice and drifting
  placeholder icons — content and preview chips only.
- Local `bun run ci` runs Budgets first so the cold-start probe is not inflated
  by Format/Lint/Typecheck/Tests heating the machine.

### 🐛 Fixed

- `bun run budgets` writes oxfmt-aligned `BUDGETS.md` tables, so Format no
  longer fails after every budgets refresh.

## v0.6.0 — 2026-08-01

### ✨ Added

- AI tool-calling through the same path as `fx.call` — `fx.ask(prompt, input, { tools: [flowRef, …] })` and `fx.run(agent)` share one model-driven tool loop;
  each tool is a Flow (capability, Manifest `calls`, Runs portal). No silent
  extra authority for the model.
- Real `fx.stream` — Ollama NDJSON and `openai-compatible` SSE; cancellation
  reuses the ambient `AbortSignal` from `fx.all` / `fx.race` (one channel).
- `AI_RATE_PRESETS` / `aiRateGate("ask" | "agent" | "embed")` — Gate rate
  presets for expensive AI edges (defaults 20 / 10 / 60 per minute,
  `keyBy: "user"`). Cost caps stay on prompt/agent `budget` decls.
- Optional `headers` on AI open options (e.g. OpenRouter `HTTP-Referer` /
  `X-Title`) — still one `openai-compatible` driver, not per-vendor ids.
- Live Ollama tool-calling integration test (gated ask → real tool → ledger
  portal; skip-visible without a reachable Ollama).
- `defineLocale` / `fx.t` — register EN/AR (or any) message catalogs; `fx.t`
  resolves locale → `i18n.default` → key. Request locale comes from
  `Accept-Language` (matched against `oke.config` `i18n.locales`).
  `fx.locale` exposes the active tag; channel `fx.send` defaults to it.
  Starter ships `src/locales/en.ts` + `ar.ts`.
- ICU MessageFormat for `fx.t` (FormatJS `intl-messageformat`) — interpolation,
  cardinal/ordinal plurals, `select` / `selectordinal`, and rich-text tags
  (`<tag>…</tag>` with function values).
- Type-safe message keys — `defineMessages`, `MessagesFor<typeof en>`, and
  `declare module "okengine" { interface Register { messages: typeof en } }`
  so `fx.t` autocompletes keys and rejects typos at compile time.
- Docs — [i18n](/docs/reference/i18n) reference page (ICU catalogs, typed keys,
  locale matching, built-in failure messages vs Channel `{{field}}`).
- `magicLink` / `emailOtp` Channel catalogs include Arabic bodies alongside
  English (`locales: ["en", "ar"]`).
- Built-in EN/AR ICU catalogs for typed failures (`errors.*`) and OKE codes
  (`oke.*.cause` / `oke.*.fix`). `fail` / `fx.fail` attach a localized
  `error.message` from the active request locale; thrown `OkeError` localizes
  cause and fix. Override via `defineLocale`; explicit `{ message }` wins.
- `ollama` AI driver — thin native `POST /api/chat` client for any pulled
  model (`OKE_AI_MODEL` / `ai.model`); documented local-dev default
  `qwen3.5:9b` (balanced starting point, fully overridable; Apple Silicon
  can use `qwen3.5:9b-mlx`). Base URL `http://127.0.0.1:11434` via
  `OKE_AI_URL` / `OLLAMA_HOST`. Unreachable servers throw
  `OllamaUnavailableError` — never a silent mock fallback.
- Ollama Docker recipe (`images.ai: "ollama/ollama"`) — pulls the configured
  model, health-checks, writes `OKE_AI_URL`. Boot resolves `drivers.ai`
  through a shared `aiDriverFor` switch (same class as store.index).
- Live Ollama integration test (real completion; skips visibly without a
  reachable Ollama / explicit Docker opt-in).
- `magicLink` / `emailOtp` deliver challenges via Channel (`fx.send` +
  `auth-magic-link` / `auth-email-otp` templates and English catalog bodies).
  `exposeDevToken` / `exposeDevOtp` stay for local DX without SMTP. `phoneNumber`
  SMS delivery remains deferred.
- Plugin API `.channelCatalog(catalog)` — merge template bodies into boot
  Channel catalog (parallel to `.channelTemplate`).
- Mailpit integration tests prove real SMTP capture of magic-link token/link
  and email OTP (skip with a visible warn when Docker is unavailable).
- `username({ usernamePolicy, passwordPolicy })` — tunable min/max length,
  charset, letter/number/symbol requirements, and reserved names on sign-up.
  Policy failures return `AuthFailed` with `reason: "username_policy"` /
  `"password_policy"` and a `reasons` array (taken usernames stay
  enumeration-safe as `invalid_credentials`).
- `username` default reserved blocklist (`DEFAULT_RESERVED_USERNAMES`) —
  `admin` / `root` / `api` / `auth` / `anonymous` and peers. `reserved: []`
  opts out; a custom list replaces (does not merge).
- `usernamePolicy.extraAllowedChars` — append characters to the default
  (or `allowedChars`) charset without replacing the whole set.
- `usernamePolicy.extraReserved` — append names to the default (or
  `reserved`) blocklist without replacing it.
- `usernamePolicy` shape rules — `mustStartWithLetter`,
  `forbidEdgeSymbols` (default on), `forbidConsecutiveSymbols` (default on).

### ♻️ Changed

- Ollama documented local-dev default model is `qwen3.5:9b` (was
  `qwen3:8b`; same as `qwen3.5:latest` on the [Ollama library](https://ollama.com/library/qwen3.5)).
  On Apple Silicon, set `OKE_AI_MODEL=qwen3.5:9b-mlx` for the MLX build.
  Docker recipe / compose control use the non-MLX tag.
- `openai-compatible` AI driver is the shared chat/completions client for
  OpenAI, Groq, Together, OpenRouter, vLLM, LM Studio, and Ollama `/v1` —
  configure via `baseUrl` + `apiKey` + `model`. apiKey is required only for
  the default OpenAI cloud base; custom bases may omit it. Native `ollama`
  remains the first-class local path.
- Native `ollama` driver adds tools + streaming (`stream: true` NDJSON) on
  `/api/chat` (still fail-loud; never silent mock fallback).
- Effect inference: `fx.ask(…, { tools: […] })` with static Flow refs adds
  them to Manifest `effects.calls`.
- Rebased export/driver budgets after AI depth (tools, stream, rate presets)
  and related Unreleased work; refreshed `budgets.json` / `BUDGETS.md`.
- Rebased the Store-only `oke()` gzip graph baseline (41.4 kB → 50 kB) after
  shared `fx` growth (stream + i18n).
- Rebased the `plugins` export budget after Channel delivery wiring
  (13.84 kB → 14.77 kB), and refreshed the published budgets snapshot.
- Rebased the `plugins` export budget after username policy wiring
  (14.77 kB → 15.54 kB), and refreshed the published budgets snapshot.
- Rebased the `plugins` export budget after username Gate-auth parity
  (15.54 kB → 15.97 kB), and refreshed the published budgets snapshot.
- `username()` sign-up inherits `gate.auth.passwordPolicy`, `password`
  hash knobs, and `breachCheck` (same as email/password Gate auth).
  Explicit plugin opts still override for that method only.

### 🔒 Security

- `Redacted` values in `fx.ask` / stream prompts are masked with
  `[redacted]` before they reach any provider (same class as `fx.log`).

### 🐛 Fixed

- `smtp` channel driver passes sently's `BunAdapter` so real SMTP (Mailpit /
  providers) works under Bun — previously failed with "No socket adapter
  configured".
- Mailpit auth-delivery tests use real `test.skip` when Docker is unavailable
  (never an empty pass).

## v0.5.1 — 2026-08-01

### 💥 Breaking Changes

- Official plugin rename: `securityHeaders()` / `"security-headers"` →
  `headers()` / `"headers"` (options type `HeadersOptions`; config table
  `headers_config`). Docs page was already `/docs/plugins/headers`.

### ♻️ Changed

- Rebased the `plugins` export budget after passkey WebAuthn verify
  (13.21 kB → 13.84 kB), and refreshed the published budgets snapshot.
- `site` joins the version lockstep (`bun run bump` updates
  `site/package.json` with `okengine` + `create-oke`).
- Site depends on `@fumadocs/base-ui` (`^`) directly — dropped the
  `fumadocs-ui` npm alias.

### 🔒 Security

- `twoFactor` TOTP verify uses constant-time comparison across the ±1 step
  window (no plain `===` short-circuit).
- `passkey` register / authenticate now require a real WebAuthn ceremony:
  `clientDataJSON` origin + challenge, `authenticatorData` rpId hash, and
  ECDSA P-256 signature against the stored SPKI public key. Presence-only
  authenticate is rejected; challenges are single-use. New option `origins`.
- Exploit-proof HTTP audit tests for all seven Gate auth method plugins
  (rate limits, gate posture, single-use tokens, anonymous non-escalation,
  Channel delivery gap, TOTP compare, passkey signature/origin).

## v0.5.0 — 2026-08-01

### ✨ Added

- `oke({ gate })` — nested Gate bag (`auth`, `policies`, `rateLimit`,
  `unguardedHttp`). Builtin hybrid auth materializes `/auth/*` as real
  Bindings on the same `ensureBoot → doBoot` posture path; `.needs("auth")`
  is satisfied without `.plug(auth())`. Schema customize +
  `oke schema generate` emit real columns; opt-in cookies, kv secondary,
  hooks, `freshAge`, auth rate presets, enumeration-safe credential errors.
  Docs · [Gate](/docs/elements/gate).
- `okengine/client/auth` helpers (`memorySession`, `AUTH_ERROR_CODES`) and
  `okengine/client-react` `useSession` — still one client (`createClient`).
- Gate auth method plugins (`okengine/plugins`): `username`, `anonymous`,
  `magicLink`, `emailOtp`, `phoneNumber`, `twoFactor`, `passkey` — each
  `.needs("auth")` and contributes HTTP Bindings under `/auth/...`.
  Docs · one page per method under [Plugins](/docs/plugins)
  (`username`, `anonymous`, `magic-link`, `email-otp`, `phone-number`,
  `two-factor`, `passkey`).
- Docs · [Client](/docs/reference/client) — `okengine/client` reference
  (`createClient` forms, REST vs RPC, Bearer auth + gate denials,
  elements-from-the-client, envelope helpers, `oke client add`).
- Homepage **Onboard AI** button (hero CTAs) copies a short bootstrap
  prompt pointing at the live `/llms.txt` index and the repo-root
  `AGENTS.md` — distinct from the per-page docs “Copy prompt” action.
- Docs section landings at `/docs/get-started`, `/docs/elements`,
  `/docs/plugins`, `/docs/console`, `/docs/reference`, and `/docs/ai` —
  definition plus Cards routing for direct URLs (not listed in the
  sidebar).
- Site 404 page — branded “No Flow matched” composition with the
  unmatched path, a probing trigger→Effects visual, and home / docs CTAs.
- `gate.scope(name)` — sugar for
  `gate.policy(name, ({ auth }) => auth.scopes.has(name))` (single source
  of truth for the scope string).
- `gate.public` — explicit public sentinel for intentionally
  unauthenticated HTTP surfaces; name `"public"` is reserved.
- `GateBootError` — every HTTP trigger must carry a gate or `gate.public`
  at boot (fail loud). Test-only opt-out: `unguardedHttp: "allow"` when
  `env === "test"` (`createTestApp` opts out for the harness).
- Docs · [Gate](/docs/elements/gate), [fx](/docs/reference/fx),
  [Plugins](/docs/reference/plugins), [Client](/docs/reference/client),
  [Console Gates](/docs/console/gates) — auth posture, `gate.scope` /
  `gate.public`, `fx.principal`, `.needs()`, unguarded vs explicit public.
- `fx.principal` — read-only originating identity for audit; propagates
  across `fx.call` without filling `fx.auth` (authorization stays
  fail-closed).
- Auth password policy (`assertPasswordPolicy`), Bun.password cost knobs
  (`memoryCost` / `timeCost` with Bun argon2id floor), pluggable
  breach-check + `createHibpBreachCheck` (HIBP k-anonymity range API),
  and session idle / absolute / single-session-per-user options on
  `auth()`.
- Plugin `.needs()` resolution at boot (`PluginNeedsError`) for plugin
  names and element/driver ids.
- Plugin element contributions: `.vault()`, `.clock()`, `.signal()`,
  `.gate()`, `.channelTemplate()` — merged into boot options.

### ♻️ Changed

- Root `oke({ auth })` / `oke({ gates })` / `oke({ unguardedHttp })` moved
  to `oke({ gate: { auth, policies, unguardedHttp } })` (hard migrate).
  Console uses `gate.auth` with `http: false` (keeps `/console/session/*`).
- Plugin `.binding()` contributes HTTP Bindings into the app router on
  `.plug()` (auth method plugins); SmartRouter build is deferred until
  first match so plugs can still add routes.
- `fx.metric` recorded as investigated and **declined**: Runs wide events
  already cover per-invocation observability; no parallel counter/gauge API
  (see `reports/2026-07-31-fx-metric-decision.md` and the fx reference).
- Console HTTP bindings auto-attach `gate.public` or
  `console:operator` for auth posture; Gates panel distinguishes
  unguarded vs explicit public.

### 🔒 Security

- HTTP empty gate chains no longer silently public at boot — declare a
  gate or `gate.public`. `unguardedHttp: "allow"` is honoured **only**
  when `env === "test"` (never a production-wide bypass).
- `autoBoot` now defaults to `true` — the first `fetch` / `execute`
  runs full boot (gate posture, vault, capabilities, element pipeline).
  Pre-boot ungated execution requires an explicit
  `oke({ autoBoot: false })` (unit-test escape hatch only). No shipping
  path had been setting `autoBoot: true`; CLI/Console already called
  `.boot()` explicitly, but bare `oke({…}).fetch()` was silently ungated.
- Default password policy enforced on `createOperator` (minLength 12,
  letter + number); tests needing short passwords must pass
  `skipPasswordPolicy: true` explicitly.
- `POST /auth/sign-up/email` maps password-policy / breach-check failures
  to `AuthFailed` (`reason: "password_policy"` | `"password_breached"`)
  instead of an empty `204` from an unhandled throw. Weak passwords were
  never stored; the status alone looked like silent success.

### 🐛 Fixed

- `gate.public` is always seeded into the Gate runtime — attaching
  `.gate(gate.public)` on a trigger no longer denies with
  `Unauthorized` / `unknown gate: public` when the sentinel was not
  also listed in `oke({ gates })`.
- Console `.oke/console.sqlite` sessions persist and hydrate
  `last_active_at` (idle TTL); older DBs gain the column on open.
- Site `next build` no longer fetches Inter from Google Fonts at build
  time: Inter Variable is vendored under `site/app/fonts/` (OFL) and
  loaded via `next/font/local`, so offline / network-restricted CI builds
  cannot fail with a fonts.gstatic.com 403.
- Unhandled throws in HTTP Flows encode as `500 InternalError` — never
  as empty `204` (which `encodeSuccess(undefined)` previously produced).
- Docs · auth method plugin Quick Starts enable `oke({ gate: { auth } })` before
  `.plug(...)` (`.needs("auth")`); Client notes built-in `POST /auth/refresh`;
  Gate docs cover session idle/absolute/`singleSessionPerUser` and
  `createHibpBreachCheck`; drop false Console rate-limit retune claims.
- Homepage element lattice — compact phone layout, stacked chrome, and no
  spotlight/hover chase on coarse pointers (touch).

## v0.4.3 — 2026-07-31

### 🐛 Fixed

- Site search client matches fumadocs 16.14's ZBSearch move: use
  `staticClient` (no custom `@orama/orama` init). Fresh installs were
  failing `next build` typecheck under `useTypeScriptCli`.

## v0.4.2 — 2026-07-31

### 🐛 Fixed

- `bun run bump` updates package/jsr `"version"` fields in place so oxfmt
  compact arrays in `jsr.json` are not rewritten into multi-line form
  (which failed `fmt:check` after the v0.4.1 cut).

## v0.4.1 — 2026-07-31

### 🐛 Fixed

- Competitor-mention gate no longer matches its own comment: the Rust-core
  peer name in the allowlisted split comment is split the same way as the
  search needle.
- Site `next build` with TypeScript 7: enable `experimental.useTypeScriptCli`
  so Next runs the project-local `tsc` instead of the removed JS compiler API,
  and point it at `tsconfig.build.json` so Bun `*.test.ts` files stay out of
  the production typecheck.

## v0.4.0 — 2026-07-31

### ✨ Added

- `Redacted<T>` — a plain value wrapper for secrets at the value level.
  `fx.vault` now returns `Redacted<string>`: printing, logging, or JSON
  serialization yields a fixed placeholder, never the real value; `.reveal()`
  is the one explicit unwrap, called once at the credential boundary (drivers
  unchanged — they take plain strings at boot). `fx.log` (all levels)
  deep-masks any `Redacted` found anywhere in the logged data, nested
  included, on top of the existing boot-registered substring scrub.
  Orthogonal to effect tracking — the Manifest still records secret _names_.
- `fx.using(acquire, release, use)` — scoped resource cleanup that completes
  the structured-concurrency surface. `release` runs exactly once when `use`
  settles or when the ambient abort signal fires (a sibling `fx.race` winner
  or failing `fx.all` branch), reusing the Prompt-57 ALS signal rather than a
  second cancellation channel. Process-local only — not journaled, and not
  for handles held across durable park/resume.
- `oke-deps` agent skill — scoped dependency updates (one package, one
  `package.json`, or all) with Bun + `ncu`, pin/alias guards, and
  install verification. Documented under Skills; linked from `AGENTS.md`.
- `meilisearch` as an opt-in fourth `store.index` driver — full-text,
  typo-tolerant, faceted search as a genuinely different capability from the
  vector ANN drivers (`memory` / `pgvector` / `libsql`). `IndexStore` is now
  a discriminated union on `driverId`, so TypeScript rejects a vector query
  against a text index (and vice versa) at compile time, never at runtime.
  Local mode spawns a `meilisearch` binary from `PATH` with a generated
  master key under `.oke/meilisearch/`; docker/prod uses a
  `getmeili/meilisearch` image recipe. Not the default — `memory` stays the
  default and meilisearch is wired explicitly per env.

### ♻️ Changed

- Collapse diagram (homepage / Why OKE): each element cluster now has a
  labelled ring arc, and the live chips name the active source plus its
  destinations (A → B, C, D) instead of a single anonymous node. Chips sit
  on the node's outward ray, well clear of the group-name band; the
  connector is a technical leader — pin at the node, creeping data dash,
  and on diagonals a bent end that plugs square into the chip edge — and
  collision layout pushes or drops overlapping destinations. Group names ride the arc on a
  textPath so they curve with their cluster; names below the horizontal
  midline run the other way along the arc so they stay upright.
- Get-started docs replace the Comparison page with **Why OKE** — an
  evergreen case around traditional backend pain points (cache invalidation,
  secrets sprawl, hand-rolled headers, bolted-on observability, ad-hoc
  capabilities) and what Manifest / `fx` / Vault / Console / official plugins
  already close. Ambition stated plainly; pre-1.0 maturity kept honest.
- Get-started pages (Introduction, Why OKE, Installation, Basic Usage)
  rewritten to the oke-docs standard: one-rule Callouts, Quick start Steps,
  Learn more / Next Cards, real Troubleshooting Accordions, and source-verified
  claims (corrected stale `--sql postgres` / `pgTable` wording and template
  examples). Prose-density gate now covers `get-started/`.
- Introduction and Why OKE restructured: Introduction teaches Flow → `fx` →
  Manifest → eight elements → ten exports with a real Quick start; Why OKE
  replaces the mega-table with seam-by-seam sections (cache, glue, secrets,
  observability, permissions, local≠prod) plus ambition/maturity.
- Get-started visuals: every get-started page carries a diagram that earns
  its place — Introduction (`FlowShape`, `ManifestPipeline`, `Features`,
  `Vocabulary`), Why OKE (`DriftBoard`, `CollapseBoard`), Installation
  (`Surfaces`, `DevModes`), Basic Usage (`Surfaces`, `FlowShape`, `ClientLoop`).
  Custom `FlowShape` / `DevModes` / `ClientLoop` / `DriftBoard` /
  `CollapseBoard` plus landing reuse registered in the docs MDX map.
- Why OKE refactored around felt pain: six seams written as incidents (the
  cache that lies, the secret that fails in prod, the glue you rewrite, the
  dashboard that doesn't know you, the permission check in the wrong place,
  local≠prod), each closed by what OKE derives. New `DriftBoard` visual shows
  one change propagating two ways — hand-maintained copies scatter versions
  and stay scattered, Manifest derivations flip in sync — replacing the two
  duplicate pins/features tables with one summary table.
- Docs visuals are now micro-simulations of their own physics, not static
  diagrams with a fade-in: a request token traverses the Gate pipeline (every
  third run denied with a cycling typed failure), a probe descends the Vault
  resolution chain (hit cycles layers; every sixth run misses all →
  `VaultBootError`), Flow triggers fire in turn into one Flow, Signal cards
  run once/broadcast/live delivery demos, Clock ticks a metronome vs a cron
  dial, a send travels Channel's consent→locale→fallback→receipts, and
  `fx.ask` is checked against each AI guardrail with verdicts. All driven by
  a shared deterministic beat clock (`useTick` + `BeatPing` in
  `components/docs/reveal.tsx`), hydration-safe, reduced-motion-aware
  (static snapshots), and toned in each element's canonical ink.
- `CollapseBoard` — a compact docs-side telling of the integration curve
  (Why OKE), replacing the 955px landing stepper in the article. The same 40
  concerns on one ring twice: zoo mesh (136 seams) beside the hub collapse
  (48 edges), with the change feed costing one live change in both shapes
  (up to 15 seams re-checked vs always 2 edges). The full CollapseDiagram
  stays on the landing page.
- Bumped root dependencies: `oxc-parser` / `@oxc-project/types` to
  `0.142`, `vite` to `8.2`, Playwright to `1.62.1`, plus patch updates
  for DuckDB, CodeMirror, React types, and `@vitejs/plugin-react`.
- Bumped site dependencies: fumadocs to `16.14` / MDX `15.2.1`, Next to
  `16.2.12`, `cnfast` to `0.1`, TypeScript to `7`, plus patch/minor
  updates for lucide, framer-motion, postcss, and React types.

### 🔥 Removed

- Named peer comparison matrix and head-to-head positioning copy from
  get-started docs, landing attribution comments, and related satellite
  mentions. A `git grep` gate keeps those names out of the tree.
- `infisical` vault driver (`vault-infisical` / `infisicalVaultDriver`) — drop
  the unused SaaS-shaped secrets backend. Vault drivers that remain:
  `env` · `openbao` · `managed` · `memory`.

### 🐛 Fixed

- Site header active-tab underline no longer floats above the border when
  switching surfaces. Replaced the Framer `layoutId` morph (which fought the
  brand-cell width spring) with a single measured bar that only animates
  `x` / `width`.
- Console production builds resolve shared display labels across element panels.
- Animated docs favicons no longer remove Next-managed metadata nodes during navigation.
- `bump-version --dry-run` rehearses cleanly right after a release: an empty
  `## Unreleased` now prints a note instead of failing (real bumps still
  refuse to cut an empty release), so the publish gate stays green in the
  post-release window.

## v0.3.6 — 2026-07-31

### ✨ Added

- `oke-ship` agent skill — after every implementation, append changelog
  notes under `## Unreleased` and sync site docs via `oke-docs`.
  Wired into `AGENTS.md` so sessions close work with changelog + docs.
- `libsql` and `pglite` Store SQL drivers as optional peers. libSQL adds
  native `F32_BLOB` / `vector_top_k` ANN; PGlite provides opt-in
  PostgreSQL + pgvector parity without changing the local SQLite default.
- Real pgvector ANN for PostgreSQL and PGlite: `vector(dims)` storage,
  HNSW with cosine operators, and similarity-ranked search through
  Drizzle's native vector API.
- Optional `description` on element declarations — `store.*`, `signal`,
  `channel.template`, `clock`, `gate.policy` / `gate.rate`,
  `field.*.describe(…)`, and `plugin.table` — extracted into the
  Manifest and preferred as Console titles when set (raw key fallback).
- `fx.all` / `fx.race` — structured concurrency on plain Promises:
  pass thunks, first failure or settle aborts sibling branches via an
  ambient `AbortSignal` (`fx.signal`). No generators or monadic wrapper.
- `fx.retry(fn, { retries, delay, backoff, jitter, when? })` — exponential
  backoff with full jitter. Prefer inside `fx.step` so durable replay
  skips completed work.
- `flow({ retry })` — coarse whole-`do` retry on the same journal session
  (rewinds the durable cursor between attempts).

### ♻️ Changed

- `bun run bump` promotes `## Unreleased` into `## v{next} — {today}`
  (and leaves a fresh empty Unreleased). Changelog notes for unfinished
  work no longer land on an already-shipped version section.
- SQL-backed indexes share the SQL facet's existing connection. PGlite
  remains an explicit dialect-parity choice; measured WASM startup and
  warm CRUD remain meaningfully slower than native SQLite.

### 🐛 Fixed

- `store.index()` now honors `drivers.store.index` at real boot and uses
  the same driver switch in the Console. Explicit `pgvector` or `libsql`
  configuration fails loudly when its SQL engine, extension, or optional
  peer is unavailable instead of silently using memory.

## v0.3.5 — 2026-07-31

### ♻️ Changed

- `bun run ci` is the single local pre-push gate (format, lint, typecheck,
  integration tests, budgets, gate, site). Removed the unused
  `ci:workflow` split.
- Tag-push CI no longer re-runs budgets (local-only); parallel jobs stay
  lint/fmt, typecheck, test, gate, site → publish.
- GitHub Actions runtimes upgraded off deprecated Node 20:
  `actions/checkout@v6`, `oven-sh/setup-bun@v2.2.0`, `actions/setup-node@v6`.

## v0.3.4 — 2026-07-30

### 🐛 Fixed

- Re-release of v0.3.3 so tag CI can publish: OpenBao bootstrap waits for
  Raft `/sys/health` active before policy writes, and the `plugins`
  export budget is rebased after the CORS / IP-allowlist hardening.

## v0.3.3 — 2026-07-30

### ✨ Added

- `ipAllowlist({ trustedProxyDepth })` — how many trusted proxies append to
  `X-Forwarded-For` (default `1`). Client IP is taken that many hops from
  the right, matching how reverse proxies append rather than overwrite.

### ♻️ Changed

- Site logo assets live under `site/public/logo/` (wordmarks + letter
  variants); README and favicon paths follow. The docs site cycles the
  O / K / E favicon letters.
- Rebased the `plugins` export budget after the CORS / IP-allowlist
  hardening (4.45 kB → 4.74 kB), and refreshed the published budgets
  snapshot.

### 🐛 Fixed

- `cors({ origin: "*", credentials: true })` now throws at construction
  (and again if runtime config introduces the pair) instead of reflecting
  the request origin — that rewrite would have granted any site
  credentialed access.
- `ipAllowlist` no longer trusts the leftmost XFF hop (spoofable when
  proxies append). Wrong or non-positive `trustedProxyDepth` fails loud.
- OpenBao bootstrap waits for `/sys/health` active (Raft leader writable)
  after unseal before mounts/policies — fixes flaky restart CI when
  single-node Raft still reports `readonly storage`.

## v0.3.2 — 2026-07-30

### ♻️ Changed

- Rebased the `vault-openbao` export budget after a genuine size increase
  (608 B → 1.06 kB), and refreshed the published budgets snapshot.

### 🐛 Fixed

- Docs skill forbidden-token lists no longer trip the stack-mode and
  removed-driver `git grep` gates (tokens are split the same way the
  gate tests avoid matching themselves).
- Restored the missing `bun run gate` script so CI’s gate job runs again
  (staleness, removed-driver, error-registry, and upgrade codemod checks).
- Renamed and scrubbed the removed-driver gate file so it does not match
  its own forbidden id under case-insensitive search.

## v0.3.1 — 2026-07-30

### ♻️ Changed

- Docs origin cut over from `okengine.vercel.app` to
  `[oke.omqkhafi.dev](https://oke.omqkhafi.dev)`. Error links, README,
  scaffold next-steps, site `metadataBase`, and `llms.txt` examples now
  point at the custom domain.

## v0.3.0 — 2026-07-30

### ✨ Added

- Official plugins — first-party extensions shipped inside `okengine`,
  importable from `okengine/plugins` and attached with `.plug()`, built
  entirely on the public plugin API. The set: `securityHeaders()` (full
  helmet.js parity with API-first defaults — the complete secure-headers
  set on every response, failures included, plus a CSP builder with
  report-only mode), `cors()` (preflight `OPTIONS` answered at the edge
  even for paths bound to other methods; closed by default), `csrf()`
  (stateless fetch-metadata defense with an `Origin` fallback — no
  tokens, no cookies), `compression()` (native `Bun.gzipSync` for
  clients that accept gzip, with size and content-type thresholds),
  `maintenanceMode()` (one-flag 503 drain with `Retry-After`,
  allow-listed paths, and an operator bypass header), and
  `ipAllowlist()` (allow/deny rules by client IP at the edge of the
  pipeline). All no-op safely on non-HTTP triggers.
- `configSource()` — runtime-mutable plugin configuration: code as the
  floor, a DB row as the source of truth, and a KV binding as the
  automatic read-through cache. Every official plugin accepts one in
  place of static options; one clock-bound sync flow (declared effects,
  so the fx rule holds) refreshes the in-memory box that hooks read.
  Flip maintenance mode, open a CORS origin, or enable HSTS from the
  database — no redeploy.
- Plugin API: new `.edge(fn)` contribution — handlers for HTTP requests
  that match **no** flow (e.g. CORS preflight for a path bound to
  another method), run in install order before the plain 404, recorded
  as an `edge` intercept capability. The CORS plugin is built on it.
- Kernel: HTTP flows now serialize their outcome into `ctx.response`
  **before** the `onResponse` pipeline stage, so the last stage sees — and
  may replace — the final response, as `InvocationContext.response` always
  documented. Encoder input mirrors the app layer exactly; non-HTTP
  triggers are unchanged.
- Docs MCP: `oke dev` now boots the read-only docs MCP server next to the
  runtime MCP — app :6530 · Console :6533 · MCP :6535 · docs MCP :6536. No
  Bearer token (public documentation). Tools: `oke.docs.search`,
  `oke.docs.get` — agents answer "how do I … in OKE?" from the real pages
  instead of training-data memory. Docs content now ships inside the
  published package so the surface works in installed apps. Boot failure
  (missing content, busy port) skips the surface, never takes `oke dev`
  down.
- Documentation overhaul — all eight element pages rewritten to one
  standard (quick start → contract → per-environment drivers →
  troubleshooting). New sections: Reference (`oke.config.ts` options,
  environment variables, error codes, the full `fx` API, plugin API),
  AI Resources (runtime + docs MCP, agent contracts and skills,
  `llms.txt` endpoints), and a categorized Plugins section (Security ·
  Operations · Performance). CLI Reference and Security moved under
  Reference.

### ♻️ Changed

- Vault: real OpenBao is now the `docker` / `prod` default driver (durable
  single-node Raft, real init/unseal, least-privilege app token). The
  previous age-based driver and its optional peer dependency were removed
  entirely. Single-point-of-failure by design: back up
  `.oke/openbao/unseal.key` to a separate safe location — losing it means
  losing every secret permanently, with no recovery.

## v0.2.9 — 2026-07-29

### ✨ Added

- `store.resource(db, table, opts)` — declarative CRUD factory nested on
  `store`. Expands into five ordinary `flow({…})`s (`list` / `create` / `get` /
  `update` / `remove`) plus `all()`. Sugar over `fx.store(db)`, never new
  physics; the ten exports stay unchanged.
- `http.resource(path, ops)` + `on(mount)` overload — mounts all five verbs
  (list/create on `path`, get/update/remove on `path/:id`) and returns the ops
  bag for `adopt`. Manifest extract expands the multi-bind statically.
- Complete list URL (PostgREST-shaped, UTF-8 values — English, Arabic, …):
  `?cursor=` / `?offset=` / `?limit=` · `?search=` (`?q=` alias) ·
  `?col=op.value` (`eq ne gt gte lt lte like ilike in is`) · `?or=(…)` /
  `?and=(…)` · `?order=col.desc` · `?select=id,title`. Every surface is
  whitelisted by a ColumnScope (`"all" | Column[] | "none"`).
- `fx.json.ok` / `create` / `empty` / `with` — Stripe-style `{ data, meta, error }` envelope; `create` → 201, `empty` → 204, list pages attach
  top-level `meta` (`nextCursor`, `hasNextPage`, …). `ClientResult` and the
  in-process test client expose `meta`.
- `fx.store(db).page` / `.count`, fluent `.offset()`, and condition-compiler
  support for `inArray` / `isNull` / `isNotNull` (memory driver matched).
- `OkeOptions.registry?: "consume" | "keep" | "ignore"` (default `consume`) —
  isolates the process-wide `on()` bindings registry so a later `oke()` cannot
  inherit another app’s routes. Console uses `ignore`. Proven by
  `registry-isolation.test.ts`.
- `flow({ breaking: true })` / `store.resource({ breaking: true })` —
  acknowledge intentional Manifest contract breaks for `oke doctor --diff`.

### ♻️ Changed

- Notes teaching app rewritten onto `store.resource` + `on(http.resource(…))`
  with cursor pages, multilingual search, filter/order/select, and 201/204
  status tests. Spec, Learn · Notes, Store element docs, README, and homepage
  snippet regenerated.
- Export gzip baselines refreshed for the intentional `store.resource` /
  memory-driver growth (`okengine`, `store`, `console`, `drivers`, `memory`).

### 🐛 Fixed

- Latent `or(...)` silently flattening into AND in the SQL condition compiler
  (parenthesized OR groups; unsupported ops throw).
- Partial `update().set()` no longer re-applies `$defaultFn` to untouched
  columns via `prepareInsertRow`.

## v0.2.8 — 2026-07-29

### ✨ Added

- Abstract store schema: `store.schema.table` + `field.text` / `field.integer`
  (modifiers + `.pii()` / `.sensitive()` / `.retain()`). ORM-agnostic declare
  site; `oke db push|generate|migrate` emits dialect-specific Drizzle
  (`src/schema.generated.ts`) as a pre-step from `src/schema.decl.ts` and/or
  live plugged plugin tables — not a third schema CLI. Hand-written `schema.ts`
  remains the escape hatch. Prompt 42 / OKE1101 / docker-prod never-auto-DDL
  unchanged.
- Store foreign keys and relations: `field.*.references(() => table.col)` and
  `store.schema.relations({ … }, (r) => …)` mirroring [drizzle-orm@1.0.0-rc.4](mailto:drizzle-orm@1.0.0-rc.4)
  `defineRelations` (`r.one.*` / `r.many.*` + `from` / `to`). Same emitter
  pre-step writes FK chains + `defineRelations` into `schema.generated.ts`.
  Linkly’s `daily`→`links` relationship is the first real usage. Many-to-many
  is a junction table with two one/many relations — no separate API. Declared
  relations do not change Manifest `reads` (`fx.store` remains single-table).
- Plugin `.table(name, columns?, options?)` accepts `field.*` column maps;
  contributions merge into the same emitter. `oke db` **loads the live app
  entry** (`src/app.ts` / `db.entry`) and merges `app.plugins.tableContributions()`
  at push/generate/migrate time (and on `oke dev` auto-push). **Known v1
  limit:** plugins add whole tables only — no column injection into
  app-owned tables.
- Manifest `$defs/DeclaredColumn` (additive); compiler extracts
  `store.schema.table` columns + PII into `stores.*.tables.*.columns`.
- `oke db push|generate|migrate` — domain schema sync via drizzle-kit
  (distinct from `oke schema generate` core/plugin stubs). Local `oke dev`
  auto-runs `oke db push` when `schema.ts` / `schema.decl.ts` / `app.ts`
  changes (opt out: `--no-db-push` or `db: { autoPush: false }`). Docker/prod
  never auto-apply DDL; missing tables remapped to `OKE1101` with fix
  `oke db migrate`.
- Templates/examples ship `drizzle.config.ts` (`out: ./drizzle`) plus
  `drizzle-kit` as a devDependency.

### ♻️ Changed

- Docs now state the relational-query limit explicitly (investigated, not a
  feature): Drizzle RQB `db.query.*.findMany({ with: … })` is **not**
  supported through `fx` — `fx.store` is a single-table session, so effect
  inference, cache keys, and PII masking stay exact. Compose separate
  single-table `fx.store` reads (or `fx.call`); each table then appears in
  Manifest `reads` / `writes`.
- `create-oke` interactive wizard no longer asks for Store SQL driver; default
  dual-mode (`local: sqlite` · `docker`/`prod: postgres`) stays, with
  `--sql postgres` still opt-in for a pinned `pgTable` scaffold.
- Soft-compat: legacy `dev`/`stack` keys in `oke.config.ts` warn and normalize
  to `local`/`docker`. CLI stack flags remain hard-removed (`--stack`/`-s`,
  `OKE_STACK`, `.env.stack`, `fromStack` — `oke upgrade` rewrites leftovers).

## v0.2.7 — 2026-07-28

### ✨ Added

- `create-oke --sql sqlite|postgres` (wizard prompt too): `postgres` rewrites
  `src/schema.ts` to `pgTable` and pins `oke.config.ts` `store.sql`
  local/docker/prod; default `sqlite` keeps the dual-mode template pins with
  `sqliteTable`.
- Handbook **Get Started → Deploy**: protocols from `oke.config.ts`, connection
  values from `process.env`, staging as a second deploy, `oke docker --prod` /
  `oke start`. Template `.env.example` and READMEs document `DATABASE_URL` /
  `REDIS_URL` vs vault app secrets.
- `resolveConfigEnv` — boot selects `docker` / `prod` / `test` / `local` from
  `OKE_DOCKER` and `NODE_ENV` when `$options.env` is unset (templates no longer
  hardcode `env: "test"`).
- Mailpit and RustFS image recipes for local SMTP catcher / S3-compatible
  object storage under `oke dev --docker`.
- `CONTRIBUTING.md` and `docs/guides/writing-a-driver.md` (ClickHouse runs
  worked example).
- `.env.example` for every template and teaching example, with inline docs.

### 🐛 Fixed

- `docker/.env.docker` is recipe-accurate: Postgres keeps USER/PASSWORD/DB;
  Redis emits PASSWORD (+ `REDIS_URL`) only; S3 uses ACCESS*KEY/SECRET_KEY/
  BUCKET (+ `S3*_`/`AWS\__`aliases and console`UI_URL`); Mailpit emits
  SMTP URL (+ `SMTP_URL`) and UI URL — no fake USER/PASSWORD/DB.

### 💥 Breaking Changes

- `oke.config.ts` driver maps: `dev` → `local`, `stack` → `docker`. Boot uses
  `env: "local"` by default and `env: "docker"` under `OKE_DOCKER=1`.
  Compose credentials write `docker/.env.docker` (legacy project-root
  `.env.docker` still read). Soft-compat for `--stack`/`-s`, `OKE_STACK`,
  `.env.stack`, and `vault.fromStack` is removed — use `--docker`/`-d`,
  `OKE_DOCKER=1`, `docker/.env.docker`, and `vault.fromDocker`.

### ♻️ Changed

- Per-project docker stacks offset Mailpit UI (`8025`) and RustFS console
  (`9001`) host ports, so a second `oke dev -d` no longer fails with
  “port is already allocated”.
- `docker/.env.docker` and template `.env.example` files are commented and
  grouped by role (Vault vs compose services) instead of a flat dump.
- `oke dev --local` / `-l` forces laptop drivers for one session;
  `oke dev --docker` / `-d` boots compose infra with the app on host Bun.
- Bare `oke dev`: TTY prompts once (local vs docker) and saves `.oke/mode`;
  non-TTY defaults to `local` with no prompt and no save. Change the default
  with `oke mode local|docker`. A saved `docker` preference that fails to boot
  fails loudly (hint: `oke mode local`) — never silent downgrade.
- `oke upgrade` includes a codemod for the driver-map key rename
  (`dev`→`local`, `stack`→`docker`) and `fromStack`→`fromDocker`.

## v0.2.6 — 2026-07-26

### 🐛 Fixed

- npm release no longer re-enters the release script after publishing
  `okengine` (a package.json script named `publish` is an npm lifecycle hook).
  Renamed to `release`, and `npm publish` now uses `--ignore-scripts` so
  `create-oke` can publish in the same lockstep run.

## v0.2.5 — 2026-07-26

### ♻️ Changed

- Lockstep republish: npm rejected a second `okengine@0.2.4` publish, so
  `create-oke@0.2.4` never landed on npm. Bump both packages to `0.2.5` so CI
  can publish cleanly (same surface as v0.2.4).

## v0.2.4 — 2026-07-26

### ✨ Added

- `oke dev` prints colored request lines (App / Console / MCP) with flow name,
  duration, and status — gated by `OKE_DEV_REQUEST_LOG` (on by default in
  `oke dev`).
- Soft reload clears request logs and reprints the App / Console / MCP hero
  (`bun --hot --no-clear-screen`), so the banner no longer disappears on save.
- `oke dev` hero uses an OKE wordmark, profile / env / system, and the eight
  elements with active drivers; `Logs` section title; silences
  `/_oke/client.json` regen noise.
- `oke.config.ts` driver maps gain a `stack` profile for `oke dev -s` (local
  server). Boot forces `env: "stack"` under `OKE_STACK=1` so every element uses
  server drivers — not a mix of `dev`/`test` + prod store.
- `defineConfig` copies missing `stack` pins from `prod` (vault pins copy
  like every other element), so server protocols are available under `-s`
  without duplicating every map by hand.
- Durable Console sessions in `.oke/console.sqlite`, so operator login survives
  `oke dev` restarts without clearing cookies.
- `oke dev -s` warns when the `stack` driver profile still points at
  sqlite/memory while stack images run.

### ♻️ Changed

- Generated Docker artefacts default to `docker/` (`.env.stack` stays at project
  root). `oke docker --out` still overrides the directory.
- `oke dev --stack` is infra-only: compose boots role services under `docker/`
  without building/running an `app` container; the host Bun process remains the
  app with hot reload.
- Each `oke dev -s` project gets a unique compose name (`oke-dev-<hash>`) and
  host ports, so two apps no longer share one Postgres/Redis; `.env.stack`
  credentials are reused across restarts.
- `oke dev -s` stack log is a short scannable block (project, ports, drivers).
- `oke dev -s` sets `OKE_STACK=1` and binds drivers from the `stack` profile
  (compose-backed store, etc.) so local stack mimics the server, not sqlite.
- Version bump keeps `templates/*` and `examples/*` at `0.0.1` (project seed,
  not framework version).

### 🐛 Fixed

- Public Console flows ignore a stale Bearer so `setup.status` cannot 401 the
  SPA after a process restart.

## v0.2.3 — 2026-07-26

### ✨ Added

- `oke dev` probes app / Console / MCP ports and increments until free
  (Next.js-style), so a busy `:6530` no longer fails the session.
- Default Docker image pins derived from prod drivers when `images` is omitted
  (`postgres` → `postgres:18-alpine`, `redis` → `redis:8-alpine`).
- Durable Console operators under `.oke/console.sqlite` with a stable
  `.oke/console.secret`, so the claim wizard closes permanently across restarts.
- Console wordmark + favicon; site favicon resolve via `app/icon.svg`.

### ♻️ Changed

- Bare `oke` help is commands-only; Flags / JSON / exit-code notes stay on
  `--help`.
- `oke dev` extracts the Manifest from `src/` and feeds the Console on boot and
  on save, so Overview and element panels are no longer empty by default.
- Standard and full templates pin default `images` for `oke dev -s`.

### 🐛 Fixed

- Second `oke dev` run no longer reprints a claim code or leaves Console stuck
  on Loading after the first operator exists.
- Stale Console session tokens are cleared when claim is required again; setup
  status errors surface instead of spinning forever.

## v0.2.2 — 2026-07-26

### ✨ Added

- TTY `create-oke` wizard with optional `bun install` and `oke dev`, plus
  `AGENTS.md` on scaffold (`--agents-md` / `--no-agents-md`).
- Shared docs origin helper and Clack-style terminal chrome for `oke` boot
  logs and the Console claim note.
- Starter `/` welcome flows, and template README / `.gitignore` files.
- Prebuilt Console SPA ships in the published npm/JSR package.

### ♻️ Changed

- Docs links point at [okengine.vercel.app](https://okengine.vercel.app);
  site wordmark replaced with OKE logo assets.
- JSR excludes narrow to Console UI sources so `dist` ships; publish builds
  Console before packing.
- Version bump keeps `templates/*` and `examples/*` at `0.0.1` (project seed,
  not framework version). Root `CLAUDE.md` removed in favor of `AGENTS.md`.

## v0.2.1 — 2026-07-25

### 🐛 Fixed

- Docs site build in CI: remove the nested `site/bun.lock` that made Turbopack
  treat `site/app` as the project root and miss `next`, and pin
  `turbopack.root` to the monorepo root.

## v0.2.0 — 2026-07-25

### ✨ Added

- Docs site at [oke.dev](https://oke.dev) — branded landing, handbook under
  `/docs`, and a `/changelog` page derived from this file.
- Docs MCP on `:6536` with read-only `oke.docs.search` / `oke.docs.get` (Host /
  Origin validated; bodies match on-disk source with frontmatter stripped).
- Machine-readable docs surfaces: `/llms.txt`, `/llms-full.txt`, and
  `/llms.mdx/docs/...`.

### ♻️ Changed

- Console and elements handbook pages ship as MDX; content sync and the docs
  index cover both `.md` and `.mdx`.
- Publish CI triggers on version tags (`v*`) instead of pushes to `main`.
- README points at the live docs site and documents the docs MCP surface.

## v0.1.7 — 2026-07-25

### ✨ Added

- `create-oke` splits clean starters from teaching apps: `templates/*` is what a
  fresh scaffold copies, and `examples/*` stays behind `--from-example`.
- Export-size gate — the published surface is measured against `budgets.json` on
  every run, so a regression fails the build instead of shipping.

### ♻️ Changed

- Elements bind lazily, at first use, rather than at import time. Only what a
  Flow actually touches through `fx` is constructed.

## v0.1.6 — 2026-07-25

### ♻️ Changed

- Publish pipeline prepared for both npm and JSR from one release run.

### 🐛 Fixed

- `bun test` no longer walks `create-oke` templates, which are copied rather
  than executed in place.

## v0.1.4 — 2026-07-25

### ✨ Added

- Dry-run publish shortcuts, so the release path can be rehearsed without
  touching a registry.

## v0.1.3 — 2026-07-25

### ♻️ Changed

- npm and JSR publishing folded into `ci.yml` — one workflow, one gate set.

## v0.1.2 — 2026-07-25

### ♻️ Changed

- Cold-start budget raised to 75 ms, which is what a GitHub Actions runner can
  actually hold. A budget we cannot measure is not a budget.

### 🐛 Fixed

- The cold-start gate runs on a quiet runner, isolated from the parallel suite,
  so its samples measure the kernel and not the neighbours.
- Budget snapshots no longer auto-push; `budgets.json` changes land as reviewable
  commits.

## v0.1.1 — 2026-07-25

First published release. The one law is executable end to end.

### ✨ Added

- `fx`, the single door to the outside world, and the kernel that makes
  `on(Trigger) → Effects` run.
- All eight elements: Flow, Signal, Store, Clock, Gate, Vault, Channel, AI —
  with protocol-named drivers rather than vendor-named ones.
- Manifest v1: schema, validation, and diff. The AoT compiler extracts it from
  source with oxc, and Standard Schema contracts are validated ahead of time.
- Console on `:6533`, with the Flows causality view, Traces and its folded
  timeline, Runs as wide events over Parquet and DuckDB, Signals, Store, and the
  remaining element panels.
- Agent MCP surface on `:6535`.
- Typed client derived from the `App` type with zero codegen.
- `.plug()` with attachment-point scoping — app, unit, and flow.
- `oke` CLI, infrastructure derived from the Manifest, and the four reference
  apps under `examples/`.
- `create-oke` scaffold plus the release gates that guard every publish.
