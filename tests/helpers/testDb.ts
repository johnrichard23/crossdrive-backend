import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { onTestFinished } from "vitest";
import type { Db } from "../../src/db/client.ts";
import * as schema from "../../src/db/schema.ts";

/** One migrated database per test file, saved as a copy: loading it is about six times faster than migrating again. */
let migrated: Promise<File | Blob> | undefined;
async function migrateOnce() {
  const client = new PGlite();
  try {
    await migrate(drizzle({ client }), { migrationsFolder: "./drizzle" });
    return await client.dumpDataDir("none");
  } finally {
    await client.close();
  }
}

/**
 * A fresh in-memory Postgres with every migration applied. One per test: nothing leaks between tests.
 * Closed when the test finishes; open ones pile up until Linux kills the test worker for memory.
 */
export async function makeTestDb(): Promise<Db> {
  const client = new PGlite({ loadDataDir: await (migrated ??= migrateOnce()) });
  onTestFinished(() => client.close());
  return drizzle({ client, schema });
}
