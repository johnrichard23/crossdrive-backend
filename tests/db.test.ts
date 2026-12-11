import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { makeTestDb } from "./helpers/testDb.ts";

describe("test database", () => {
  test("runs a query", async () => {
    const db = await makeTestDb();

    const result = await db.execute(sql`select 1 as one`);

    expect(result).toMatchObject({ rows: [{ one: 1 }] });
  });

  test("has every migration applied", async () => {
    const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8"));
    const db = await makeTestDb();

    const result = await db.execute(
      sql`select count(*)::int as applied from drizzle.__drizzle_migrations`,
    );

    expect(result).toMatchObject({ rows: [{ applied: journal.entries.length }] });
  });
});
