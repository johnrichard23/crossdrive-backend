import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import type { SendEmail } from "../src/email.ts";
import { remindToCheckGiving } from "../src/giving/checkReminder.ts";
import { makeTestDb } from "./helpers/testDb.ts";

const dayMs = 24 * 3_600_000;
const ruth = "ruth@example.com";
const adminEmails = ["ana@example.com", ruth];
/** Noon in Manila: the emails go out from 8 am. */
const noon = new Date(`${new Date().toISOString().slice(0, 10)}T04:00:00Z`);

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

async function setUp(daysLeft: number, status: "verified" | "hidden" = "verified") {
  const db = await makeTestDb();
  const sent: Parameters<SendEmail>[0][] = [];
  const add = async (values: typeof schema.givingChannel.$inferInsert, left: number) => {
    const [row] = await db.insert(schema.givingChannel).values(values).returning();
    const lastCheckedAt = new Date(noon.getTime() - (90 - left) * dayMs);
    await db.update(schema.givingChannel).set({ status, lastCheckedAt }).where(eq(schema.givingChannel.id, row!.id));
  };
  await add({ kind: "gcash", number: "0917 123 4567" }, daysLeft);
  const run = (now = noon, sendEmail: SendEmail = async (message) => void sent.push(message)) =>
    remindToCheckGiving(db, { adminEmails, appOrigin: "https://api.example.com", sendEmail, now });
  /** As if the counters were made that many hours ago. */
  const hoursPass = (hours: number) => db.update(schema.throttle).set({ windowStart: new Date(Date.now() - hours * 3_600_000) });
  return { db, add, sent, run, hoursPass };
}

test("a week before, every admin gets one email that says which number and where to go", async () => {
  const { run, sent } = await setUp(6.5);
  await run();
  expect(sent.map((each) => each.to)).toEqual(adminEmails);
  expect(sent[0]!.text).toContain("ending in 4567");
  expect(sent[0]!.text).toContain("https://api.example.com/admin/giving");
  expect(JSON.stringify(sent)).not.toContain("0917");
});

test("the hourly runs send it once a day", async () => {
  const { run, sent, hoursPass } = await setUp(3);
  await Promise.all([run(), run()]);
  await run();
  expect(sent).toHaveLength(2);
  await hoursPass(23.5);
  await run();
  expect(sent).toHaveLength(4);
});

test("both accounts share one email", async () => {
  const { run, sent, add } = await setUp(3);
  await add({ kind: "bank", number: "1234567890", bankName: "BPI" }, 5);
  await run();
  expect(sent).toHaveLength(2);
  for (const ending of ["4567", "7890"]) expect(sent[0]!.text).toContain(`ending in ${ending}`);
});

test.each([
  ["checked recently", 8, "verified"],
  ["already run out", -1, "verified"],
  ["hidden", 3, "hidden"],
] as const)("nothing is sent for one %s", async (_, daysLeft, status) => {
  const { run, sent } = await setUp(daysLeft, status);
  await run();
  expect(sent).toEqual([]);
});

test("nobody is emailed at night", async () => {
  const { run, sent } = await setUp(3);
  await run(new Date(noon.getTime() - 5 * 3_600_000)); // 7 am in Manila
  expect(sent).toEqual([]);
});

test("one failed email is tried again next time, without holding up or repeating the others", async () => {
  const { run, sent } = await setUp(3);
  await run(noon, async (message) => {
    if (message.to !== ruth) return void sent.push(message);
    throw new Error(`refused ${message.to}`);
  });
  expect(sent.map((each) => each.to)).toEqual(["ana@example.com"]);
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(ruth);
  await run();
  expect(sent.map((each) => each.to)).toEqual(adminEmails);
});
