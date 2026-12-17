import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, type Db } from "../src/db/client.ts";
import * as schema from "../src/db/schema.ts";
import { addSampleEvents, testNow } from "./helpers/sampleEvents.ts";
import { fakeBreachCheck, makeTestApp, signedIn } from "./helpers/testApp.ts";

/**
 * The test database (PGlite) runs one transaction at a time, so it can't show
 * two registrations racing. This file runs the race on a real Postgres. Set
 * RACE_DATABASE_URL to a local server you may create databases on, for example
 * postgres://postgres:postgres@localhost:5432/postgres. Without it, it's skipped.
 */
const serverUrl = process.env.RACE_DATABASE_URL;

const form = {
  role: "kids",
  phone: "09175550142",
  emergencyName: "Maria Santos",
  emergencyPhone: "09175550198",
  waitlist: false,
};

describe.skipIf(!serverUrl)("On a real Postgres", () => {
  const name = `crossdrive_race_${Date.now()}`;
  let db: Db;

  beforeAll(async () => {
    const admin = new Client({ connectionString: serverUrl });
    await admin.connect();
    await admin.query(`create database ${name}`);
    await admin.end();
    const url = new URL(serverUrl ?? "");
    url.pathname = `/${name}`;
    db = createDb(url.toString());
    // createDb hides the driver type; underneath it is node-postgres.
    await migrate(db as Parameters<typeof migrate>[0], { migrationsFolder: "./drizzle" });
  });

  afterAll(async () => {
    await (db as unknown as { $client: Pool }).$client.end();
    const admin = new Client({ connectionString: serverUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });

  test("ten people at once for the last place: exactly one gets it", async () => {
    fakeBreachCheck();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(testNow);
    const testApp = await makeTestApp({ db });
    await addSampleEvents(db);
    await db.update(schema.event).set({ capacity: 1 }).where(eq(schema.event.id, "behia"));
    const people = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        signedIn(testApp, { name: `Person ${i}`, email: `race${i}@example.com`, password: "a-long-test-password", hasAgreed: true }),
      ),
    );

    const replies = await Promise.all(
      people.map(({ token }) =>
        testApp.app.request("/events/behia/registrations", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify(form),
        }),
      ),
    );

    expect(replies.map((reply) => reply.status).sort()).toEqual([201, ...Array(9).fill(409)]);
    expect(await db.select().from(schema.registration)).toHaveLength(1);
    vi.useRealTimers();
  }, 60_000);
});
