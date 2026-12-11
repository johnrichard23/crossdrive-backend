import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { Db } from "../../src/db/client.ts";
import * as schema from "../../src/db/schema.ts";

/** A fresh in-memory Postgres with every migration applied. One per test: nothing leaks between tests. */
export async function makeTestDb(): Promise<Db> {
  const db = drizzle({ client: new PGlite(), schema });
  await migrate(db, { migrationsFolder: "./drizzle" });
  return db;
}
