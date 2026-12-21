import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { onTestFinished } from "vitest";
import type { Db } from "../../src/db/client.ts";
import * as schema from "../../src/db/schema.ts";

/**
 * A fresh in-memory Postgres with every migration applied. One per test: nothing leaks between tests.
 * Closed when the test finishes; open ones pile up until Linux kills the test worker for memory.
 */
export async function makeTestDb(): Promise<Db> {
  const client = new PGlite();
  onTestFinished(() => client.close());
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder: "./drizzle" });
  return db;
}
