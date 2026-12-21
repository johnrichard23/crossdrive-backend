import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { addSampleEvents, testNow } from "./helpers/sampleEvents.ts";
import { addSampleMinistries } from "./helpers/sampleMinistries.ts";
import { ana, ben, fakeBreachCheck, makeTestApp, signedIn } from "./helpers/testApp.ts";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

beforeEach(() => {
  fakeBreachCheck();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(testNow);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const gift = { frequency: "monthly", amountMinor: 50000, currency: "PHP" };
const checkedYesterday = new Date("2026-11-30T00:00:00Z");

function call(app: TestApp["app"], method: string, path: string, token?: string, body?: unknown, key?: string) {
  return app.request(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(key && { "Idempotency-Key": key }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

async function json(response: Response) {
  return (await response.json()) as any;
}

/** Adds a channel the way an admin would: saved (pending by trigger), then verified. */
async function addChannel(
  testApp: TestApp,
  values: { kind: "gcash" | "bank"; number: string; bankName?: string },
  checkedAt: Date | null = checkedYesterday,
) {
  const [row] = await testApp.db.insert(schema.givingChannel).values(values).returning();
  if (checkedAt) {
    await testApp.db
      .update(schema.givingChannel)
      .set({ status: "verified", lastCheckedAt: checkedAt })
      .where(eq(schema.givingChannel.id, row!.id));
  }
  return row!.id;
}

async function setUp({ channels = true } = {}) {
  const testApp = await makeTestApp();
  await addSampleMinistries(testApp.db);
  if (channels) {
    await addChannel(testApp, { kind: "gcash", number: "0917 123 4567" });
    await addChannel(testApp, { kind: "bank", number: "1234 5678 90", bankName: "BPI" });
  }
  const session = await signedIn(testApp, ana);
  return { ...testApp, ...session };
}

const pledge = (testApp: TestApp, token: string | undefined, body: unknown = gift, key = crypto.randomUUID(), ministry = "school-fund") =>
  call(testApp.app, "POST", `/ministries/${ministry}/pledges`, token, body, key);
const pledges = (testApp: TestApp) => testApp.db.select().from(schema.pledge);

describe("POST /ministries/{id}/pledges", () => {
  test("needs a session", async () => {
    const testApp = await setUp();

    expect((await pledge(testApp, undefined)).status).toBe(401);
    expect(await pledges(testApp)).toHaveLength(0);
  });

  test("saves the pledge and answers with its reference and the verified channels", async () => {
    const testApp = await setUp();

    const response = await pledge(testApp, testApp.token);

    expect(response.status).toBe(201);
    const reply = await response.json();
    expect(reply).toEqual({
      reference: expect.stringMatching(/^CD-\d+$/),
      frequency: "monthly",
      amountMinor: 50000,
      gcashNumber: "0917 123 4567",
      accountName: "CrossDrive Missions",
      bankName: "BPI",
      bankAccount: "1234 5678 90",
    });
    const [saved] = await pledges(testApp);
    expect(saved).toMatchObject({ userId: testApp.id, ministryId: "school-fund", reference: reply.reference, sentAt: null });
  });

  test("the same Idempotency-Key gives back the first pledge, even with another amount", async () => {
    const testApp = await setUp();
    const key = crypto.randomUUID();

    const first = await json(await pledge(testApp, testApp.token, gift, key));
    const again = await json(await pledge(testApp, testApp.token, { ...gift, amountMinor: 90000 }, key));
    const other = await json(await pledge(testApp, testApp.token));

    expect(again).toEqual(first);
    expect(other.reference).not.toBe(first.reference);
    expect(await pledges(testApp)).toHaveLength(2);
  });

  test("one person's key doesn't return another person's pledge", async () => {
    const testApp = await setUp();
    const key = crypto.randomUUID();
    const { token: benToken } = await signedIn(testApp, ben);

    const anas = await json(await pledge(testApp, testApp.token, gift, key));
    const bens = await json(await pledge(testApp, benToken, gift, key));

    expect(bens.reference).not.toBe(anas.reference);
  });

  test("a reference never repeats a registration's", async () => {
    const testApp = await setUp();
    await addSampleEvents(testApp.db);
    const registration = await json(
      await call(testApp.app, "POST", "/events/behia/registrations", testApp.token, {
        role: "film",
        phone: "09175550142",
        emergencyName: "Maria Santos",
        emergencyPhone: "09175550198",
      }, crypto.randomUUID()),
    );

    const { reference } = await json(await pledge(testApp, testApp.token));

    expect(reference).not.toBe(registration.reference);
  });

  test("400 without an Idempotency-Key", async () => {
    const testApp = await setUp();

    const response = await call(testApp.app, "POST", "/ministries/school-fund/pledges", testApp.token, gift);

    expect(response.status).toBe(400);
    expect(await pledges(testApp)).toHaveLength(0);
  });

  test.each([
    [{ ...gift, amountMinor: 29900 }, "Give ₱300 or more, in whole pesos."],
    [{ ...gift, amountMinor: 30050 }, "Give ₱300 or more, in whole pesos."],
    [{ ...gift, amountMinor: 100000100 }, "Give ₱1,000,000 or less."],
    [{ ...gift, currency: "USD" }, "Check the details and try again."],
    [{ ...gift, frequency: "weekly" }, "Check the details and try again."],
    [{ frequency: "once" }, "Check the details and try again."],
  ])("400 for %o", async (body, message) => {
    const testApp = await setUp();

    const response = await pledge(testApp, testApp.token, body);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message });
    expect(await pledges(testApp)).toHaveLength(0);
  });

  test("the smallest and largest gifts are accepted", async () => {
    const testApp = await setUp();

    expect((await pledge(testApp, testApp.token, { ...gift, amountMinor: 30000 })).status).toBe(201);
    expect((await pledge(testApp, testApp.token, { ...gift, amountMinor: 100000000 })).status).toBe(201);
  });

  test.each(["nowhere", "draft"])("404 for the ministry %s", async (ministry) => {
    const testApp = await setUp();

    const response = await pledge(testApp, testApp.token, gift, crypto.randomUUID(), ministry);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "We couldn't find that ministry." });
  });

  describe("refused when there is no GCash number to show", () => {
    const refused = async (testApp: TestApp & { token: string }) => {
      const response = await pledge(testApp, testApp.token);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ message: "Giving details are being checked by the team. Try again later." });
      expect(await pledges(testApp)).toHaveLength(0);
    };

    test("none at all", async () => {
      await refused(await setUp({ channels: false }));
    });

    test("only a pending one", async () => {
      const testApp = await setUp({ channels: false });
      await addChannel(testApp, { kind: "gcash", number: "0917 123 4567" }, null);
      await refused(testApp);
    });

    test("one last checked more than 90 days ago", async () => {
      const testApp = await setUp({ channels: false });
      await addChannel(testApp, { kind: "gcash", number: "0917 123 4567" }, new Date("2026-09-01T23:59:59Z"));
      await refused(testApp);
    });

    test("one an admin hid after a report", async () => {
      const testApp = await setUp();
      await testApp.db.update(schema.givingChannel).set({ status: "hidden" }).where(eq(schema.givingChannel.kind, "gcash"));
      await refused(testApp);
    });
  });

  test("checked exactly 90 days ago still counts", async () => {
    const testApp = await setUp({ channels: false });
    await addChannel(testApp, { kind: "gcash", number: "0917 123 4567" }, new Date("2026-09-02T00:00:00Z"));

    expect((await pledge(testApp, testApp.token)).status).toBe(201);
  });

  test("an unverified bank is left out; GCash alone is enough", async () => {
    const testApp = await setUp({ channels: false });
    await addChannel(testApp, { kind: "gcash", number: "0917 123 4567" });
    await addChannel(testApp, { kind: "bank", number: "1234 5678 90", bankName: "BPI" }, null);

    const reply = await json(await pledge(testApp, testApp.token));

    expect(reply.gcashNumber).toBe("0917 123 4567");
    expect(reply).not.toHaveProperty("bankName");
    expect(reply).not.toHaveProperty("bankAccount");
  });

  test("at most 10 pledges in 10 minutes", async () => {
    const testApp = await setUp();
    for (let i = 0; i < 10; i++) expect((await pledge(testApp, testApp.token)).status).toBe(201);

    const response = await pledge(testApp, testApp.token);

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toMatch(/^\d+$/);
  });
});

describe("giving channel guards in the database", () => {
  test("editing a verified number puts it back to pending, and pledges stop until it's checked again", async () => {
    const testApp = await setUp();

    await testApp.db.update(schema.givingChannel).set({ number: "0999 000 0000" }).where(eq(schema.givingChannel.kind, "gcash"));

    const [gcash] = await testApp.db.select().from(schema.givingChannel).where(eq(schema.givingChannel.kind, "gcash"));
    expect(gcash).toMatchObject({ status: "pending", lastCheckedAt: null });
    expect((await pledge(testApp, testApp.token)).status).toBe(503);
  });

  test("a channel can't be saved as verified straight away", async () => {
    const testApp = await setUp({ channels: false });

    const [row] = await testApp.db
      .insert(schema.givingChannel)
      .values({ kind: "gcash", number: "0917 123 4567", status: "verified", lastCheckedAt: testNow })
      .returning();

    expect(row).toMatchObject({ status: "pending", lastCheckedAt: null });
  });

  test("only one verified channel of each kind", async () => {
    const testApp = await setUp();
    const second = await addChannel(testApp, { kind: "gcash", number: "0918 765 4321" }, null);

    await expect(
      testApp.db.update(schema.givingChannel).set({ status: "verified" }).where(eq(schema.givingChannel.id, second)),
    ).rejects.toThrow();
  });

  test("every change is in the audit log, with who made it", async () => {
    const testApp = await setUp({ channels: false });
    await testApp.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.actor', 'admin:ruth', true)`);
      await tx.insert(schema.givingChannel).values({ kind: "gcash", number: "0917 123 4567" });
    });
    await testApp.db.update(schema.givingChannel).set({ number: "0999 000 0000" });
    await testApp.db.delete(schema.givingChannel);

    const log = await testApp.db.select().from(schema.givingChannelAudit).orderBy(schema.givingChannelAudit.id);

    expect(log.map((entry) => entry.action)).toEqual(["insert", "update", "delete"]);
    expect(log[0]!.actor).toBe("admin:ruth");
    expect(log[1]!.actor).not.toBe("");
    expect(log[1]).toMatchObject({ before: expect.objectContaining({ number: "0917 123 4567" }), after: expect.objectContaining({ number: "0999 000 0000" }) });
    expect(log[2]!.after).toBeNull();
  });

  test("the audit log can't be edited, deleted or emptied", async () => {
    const testApp = await setUp();

    await expect(testApp.db.update(schema.givingChannelAudit).set({ actor: "nobody" })).rejects.toThrow();
    await expect(testApp.db.delete(schema.givingChannelAudit)).rejects.toThrow();
    await expect(testApp.db.execute(sql`truncate giving_channel_audit`)).rejects.toThrow();
    expect(await testApp.db.select().from(schema.givingChannelAudit)).not.toHaveLength(0);
  });

  test("a channel can't be marked checked in the future", async () => {
    const testApp = await setUp({ channels: false });

    await expect(
      addChannel(testApp, { kind: "gcash", number: "0917 123 4567" }, new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)),
    ).rejects.toThrow();
  });
});

describe("POST /pledges/{reference}/sent", () => {
  const sent = (testApp: TestApp, token: string | undefined, reference: string, body: unknown = { remind: true }) =>
    call(testApp.app, "POST", `/pledges/${reference}/sent`, token, body);

  test("marks your pledge sent and saves the monthly reminder choice", async () => {
    const testApp = await setUp();
    const { reference } = await json(await pledge(testApp, testApp.token));

    const response = await sent(testApp, testApp.token, reference);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    const [saved] = await pledges(testApp);
    expect(saved).toMatchObject({ sentAt: testNow, remindMonthly: true });
  });

  test("saying it again keeps the first time and updates the reminder", async () => {
    const testApp = await setUp();
    const { reference } = await json(await pledge(testApp, testApp.token));
    await sent(testApp, testApp.token, reference);
    vi.setSystemTime(new Date("2026-12-02T00:00:00Z"));

    await sent(testApp, testApp.token, reference, { remind: false });

    const [saved] = await pledges(testApp);
    expect(saved).toMatchObject({ sentAt: testNow, remindMonthly: false });
  });

  test("404 for someone else's pledge or an unknown one", async () => {
    const testApp = await setUp();
    const { reference } = await json(await pledge(testApp, testApp.token));
    const { token: benToken } = await signedIn(testApp, ben);

    for (const [token, ref] of [[benToken, reference], [testApp.token, "CD-0"], [testApp.token, "x".repeat(200)]] as const) {
      const response = await sent(testApp, token, ref);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ message: "We couldn't find that pledge." });
    }
    const [saved] = await pledges(testApp);
    expect(saved!.sentAt).toBeNull();
  });

  test("400 for a bad body, 401 without a session", async () => {
    const testApp = await setUp();
    const { reference } = await json(await pledge(testApp, testApp.token));

    expect((await sent(testApp, testApp.token, reference, { remind: "yes" })).status).toBe(400);
    expect((await sent(testApp, undefined, reference)).status).toBe(401);
  });
});

describe("pledges are personal data", () => {
  test("your own are in your export, never someone else's", async () => {
    const testApp = await setUp();
    const { reference } = await json(await pledge(testApp, testApp.token));
    const { token: benToken } = await signedIn(testApp, ben);
    await pledge(testApp, benToken);

    const data = await json(await call(testApp.app, "GET", "/me/export", testApp.token));

    expect(data.pledges).toEqual([
      {
        reference,
        ministry: "school-fund",
        frequency: "monthly",
        amountMinor: 50000,
        currency: "PHP",
        createdAt: testNow.toISOString(),
        sentAt: null,
        remindMonthly: false,
      },
    ]);
  });
});

describe("the trip fee's GCash number on event detail", () => {
  async function withEvents() {
    const testApp = await setUp();
    await addSampleEvents(testApp.db);
    return testApp;
  }
  const detail = async (testApp: TestApp, id: string, token?: string) => json(await call(testApp.app, "GET", `/events/${id}`, token));

  // Sent before registering too: the app's Pay screen right after registering uses the detail it loaded first.
  test("an event with a fee: sent to everyone, guests included", async () => {
    const testApp = await withEvents();

    expect((await detail(testApp, "behia")).pay).toEqual({ gcash: "0917 123 4567" });
    expect((await detail(testApp, "behia", testApp.token)).pay).toEqual({ gcash: "0917 123 4567" });
  });

  test("a free event: not sent", async () => {
    const testApp = await withEvents();

    expect(await detail(testApp, "camp-feb", testApp.token)).not.toHaveProperty("pay");
  });

  test("no verified GCash number: not sent", async () => {
    const testApp = await withEvents();
    await testApp.db.update(schema.givingChannel).set({ status: "hidden" }).where(eq(schema.givingChannel.kind, "gcash"));

    expect(await detail(testApp, "behia", testApp.token)).not.toHaveProperty("pay");
  });
});
