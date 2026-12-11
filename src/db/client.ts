import type { ExtractTablesWithRelations } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import * as schema from "./schema.ts";

/** The database, whichever driver is underneath (Neon in the app, PGlite in tests). */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema, ExtractTablesWithRelations<typeof schema>>;

/** Connects to Postgres. Use Neon's pooled (`-pooler`) URL for the app. */
export function createDb(url: string): Db {
  const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  // Encrypted connections everywhere except a database on this machine.
  const pool = new Pool({ connectionString: url, ssl: !isLocal, max: 10 });
  return drizzle({ client: pool, schema });
}
