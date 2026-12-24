import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import * as schema from "../src/db/schema.ts";
import { eventReadsPerMinute } from "../src/events/routes.ts";
import { makeTestApp } from "./helpers/testApp.ts";

const dayMs = 24 * 3_600_000;
const checkedAt = new Date(Math.floor((Date.now() - dayMs) / 1000) * 1000);

async function setUp() {
  const { app, db } = await makeTestApp();
  const add = async (values: typeof schema.givingChannel.$inferInsert, status: "pending" | "verified" | "hidden", lastCheckedAt = checkedAt) => {
    const [row] = await db.insert(schema.givingChannel).values(values).returning();
    if (status !== "pending") await db.update(schema.givingChannel).set({ status, lastCheckedAt }).where(eq(schema.givingChannel.id, row!.id));
  };
  const read = () => app.request("/giving/channels");
  return { add, read };
}

const gcash = { kind: "gcash", number: "0917 123 4567" } as const;
const bank = { kind: "bank", number: "1234-5678 90", bankName: "BPI" } as const;

test("anyone gets the verified channels, GCash first, with only the five fields", async () => {
  const { add, read } = await setUp();
  await add(bank, "verified");
  await add(gcash, "verified");
  const response = await read();
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const at = checkedAt.toISOString().replace(".000Z", "Z");
  expect(await response.json()).toEqual([
    { kind: "gcash", number: "0917 123 4567", accountName: "CrossDrive Missions", bankName: null, lastCheckedAt: at },
    { kind: "bank", number: "1234-5678 90", accountName: "CrossDrive Missions", bankName: "BPI", lastCheckedAt: at },
  ]);
});

test("pending, hidden and stale channels are never sent", async () => {
  const { add, read } = await setUp();
  expect(await (await read()).json()).toEqual([]);
  await add(gcash, "pending");
  await add(bank, "hidden");
  await add({ ...gcash, number: "0917 999 0000" }, "verified", new Date(Date.now() - 91 * dayMs));
  expect(await (await read()).json()).toEqual([]);
});

test("one address can't ask without end", async () => {
  const { read } = await setUp();
  for (let i = 0; i < eventReadsPerMinute; i++) await read();
  expect((await read()).status).toBe(429);
});
