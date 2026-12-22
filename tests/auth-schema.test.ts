import { sql } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { createAuth } from "../src/auth/auth.ts";
import { testConfig } from "./helpers/testApp.ts";
import { makeTestDb } from "./helpers/testDb.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("migrations create better-auth's tables and our own", async () => {
  const db = await makeTestDb();

  const result = await db.execute(
    sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
  );

  expect(result).toMatchObject({
    rows: [
      "account",
      "admin_key",
      "device",
      "emergency_contact",
      "event",
      "event_role",
      "giving_channel",
      "giving_channel_audit",
      "ministry",
      "ministry_prayed",
      "ministry_prayer",
      "ministry_update",
      "nation_of_day",
      "nation_prayed",
      "payment_receipt",
      "photo",
      "pledge",
      "prayer_item",
      "prayer_prayed",
      "rate_limit",
      "registration",
      "registration_details",
      "registration_details_opened",
      "schedule_item",
      "session",
      "story",
      "throttle",
      "user",
      "verification",
    ].map((name) => ({
      table_name: name,
    })),
  });
});

test("the user table records when terms were agreed", async () => {
  const db = await makeTestDb();

  const result = await db.execute(
    sql`select data_type from information_schema.columns where table_name = 'user' and column_name = 'agreed_at'`,
  );

  expect(result).toMatchObject({ rows: [{ data_type: "timestamp without time zone" }] });
});

test("better-auth can write a user to these tables", async () => {
  // The breach check calls the internet; answer "no matches" so tests stay offline.
  vi.stubGlobal("fetch", async () => new Response(""));
  const db = await makeTestDb();
  const auth = createAuth(testConfig, db, async () => {});

  await auth.api.signUpEmail({
    body: { name: "Ana", email: "ana@example.com", password: "a-long-test-password" },
  });

  const result = await db.execute(sql`select name, email_verified from "user"`);
  expect(result).toMatchObject({
    rows: [{ name: "Ana", email_verified: false }],
  });
});
