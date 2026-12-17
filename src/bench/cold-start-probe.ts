/**
 * One fresh-process boot of a bench app, for `g20-cold-start-store.bench.ts`.
 *
 * usage: bun run src/bench/cold-start-probe.ts <none|legacy|okmodel>
 *   none     no store — the app of the existing cold-start row (`g11`, `src/release/measure.ts`)
 *   legacy   a 0.24 `store.sql` (a few tables) with the journal and runs on PostgreSQL
 *   okmodel  an OKModel `store.sql` carrying the engine tables (about 30 tables) with the
 *            engine state on it: journal, runs, channel ledger, KV
 * `legacy` and `okmodel` read the database from DATABASE_URL.
 *
 * Prints one JSON line: milliseconds since the script's first line to server
 * listening (`serveMs`, what the existing row measures), the boot of the app
 * (`bootMs`), the first HTTP request (`firstRequestMs`), the three together
 * (`readyMs`), RSS after boot and after the first request, and whether the engine
 * state runs on an OKModel client (`engineOnModel`). The `okmodel` arm also times
 * its first write on that client (`firstWriteMs`), the call where OKModel loads what a
 * write needs on first use (the boot no longer preloads its validation engine); the
 * other arms report 0.
 */

const t0 = performance.now();
const arm = process.argv[2];
if (arm !== "none" && arm !== "legacy" && arm !== "okmodel") {
  console.error("usage: cold-start-probe.ts <none|legacy|okmodel>");
  process.exit(2);
}

const { oke, on, flow, http, gate, createBunRuntime } = await import("../http.ts");
// Gate state in memory and email to the console, so no arm needs Redis or SMTP.
const bootOptions: Record<string, unknown> = {
  env: "dev",
  docker: false,
  startScheduler: false,
  config: {
    drivers: { store: { kv: { dev: "memory" } }, channel: { email: { dev: "console" } } },
  },
};
const stores: unknown[] = [];

if (arm !== "none") {
  const { store, field, id } = await import("../elements/store.ts");
  if (arm === "okmodel") {
    const { benchAppSchema } = await import("./lib/app-schema.ts");
    stores.push(store.sql("main", { schema: benchAppSchema() }));
  } else {
    const notes = store.schema.table("notes", {
      id: field.text().primaryKey().defaultFn(id),
      title: field.text().notNull(),
    });
    stores.push(store.sql("main", { schema: { notes } }));
  }
  Object.assign(bootOptions, {
    runs: { driver: "postgres" },
    channel: {},
    config: {
      db: { driver: "bun" },
      drivers: {
        journal: { dev: "postgres" },
        store: { sql: { dev: "postgres" }, kv: { dev: "memory" } },
        channel: { email: { dev: "console" } },
      },
    },
  });
}

on(http.get("/ping").public(), flow("ping", { effects: {}, do: () => ({ ok: true }) }));
const app = oke({
  name: "cold-start",
  ...(stores.length > 0 ? { stores: stores as never } : {}),
  gate: { policies: [gate.public] },
  env: "dev",
  startScheduler: false,
});
const server = createBunRuntime().serve(app, { port: 0, hostname: "127.0.0.1" });
const serveMs = performance.now() - t0;

const b0 = performance.now();
await app.boot(bootOptions as never);
const bootMs = performance.now() - b0;
const rssBootMb = process.memoryUsage.rss() / 1024 / 1024;

const r0 = performance.now();
const res = await fetch(`http://127.0.0.1:${server.port}/ping`);
await res.text();
if (res.status !== 200) throw new Error(`first request: ${res.status}`);
const firstRequestMs = performance.now() - r0;
const rssRequestMb = process.memoryUsage.rss() / 1024 / 1024;
const engine = await app.bootResult?.store?.engineModel();
const engineOnModel = engine !== undefined;
const readyMs = performance.now() - t0;

let firstWriteMs = 0;
if (arm === "okmodel") {
  const kv = (engine as unknown as { oke_kv: { insert(row: object): Promise<unknown> } }).oke_kv;
  const w0 = performance.now();
  await kv.insert({
    namespace: "probe",
    key: crypto.randomUUID(),
    value: "{}",
    expiresAt: null,
    updatedAt: 1,
  });
  firstWriteMs = performance.now() - w0;
}

await app.stop();
server.stop(true);
process.stdout.write(
  `${JSON.stringify({ serveMs, bootMs, firstRequestMs, firstWriteMs, readyMs, rssBootMb, rssRequestMb, engineOnModel })}\n`,
);
process.exit(0);
