import type { Pool } from "pg";
import { describe, expect, test } from "vitest";
import { createDb } from "../src/db/client.ts";

/** Builds a client without connecting and returns its pool's ssl setting. */
async function sslFor(url: string): Promise<unknown> {
  const pool = (createDb(url) as unknown as { $client: Pool }).$client;
  const { ssl } = pool.options;
  await pool.end();
  return ssl;
}

describe("createDb", () => {
  test("uses encryption for a remote database", async () => {
    expect(await sslFor("postgres://u:p@db.example.org:5432/x")).toBe(true);
  });

  test.each(["localhost", "127.0.0.1", "[::1]"])("skips encryption for %s", async (host) => {
    expect(await sslFor(`postgres://u:p@${host}:5432/x`)).toBe(false);
  });
});
