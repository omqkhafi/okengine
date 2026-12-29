/**
 * Fresh databases on the PostgreSQL server `OKE_TEST_POSTGRES_URL` names.
 */

const base = process.env.OKE_TEST_POSTGRES_URL;
const made: string[] = [];

async function onServer(statement: string): Promise<void> {
  if (!base)
    throw new Error(
      "Set OKE_TEST_POSTGRES_URL to a PostgreSQL 16 server with pgvector",
    );
  const admin = new Bun.SQL(base, { max: 1 });
  try {
    await admin.unsafe(statement);
  } finally {
    await admin.close();
  }
}

/** Create an empty UTF-8 database and return its URL. */
export async function freshDatabase(label: string): Promise<string> {
  const name = `oke_search_${label}_${process.pid}_${made.length}`;
  await onServer(`create database "${name}"`);
  made.push(name);
  const url = new URL(base!);
  url.pathname = `/${name}`;
  return url.toString();
}

/** Drop every database this run made. */
export async function dropDatabases(): Promise<void> {
  for (const name of made.splice(0)) {
    await onServer(`drop database if exists "${name}" with (force)`);
  }
}
