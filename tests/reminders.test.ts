import { eq, isNotNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import type { Outcome, Push, PushMessage, PushTarget } from "../src/push/push.ts";
import { runReminderJob } from "../src/push/reminders.ts";
import { addSampleEvents, testNow } from "./helpers/sampleEvents.ts";
import { ana, ben, fakeBreachCheck, makeTestApp, signedIn, testConfig } from "./helpers/testApp.ts";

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

// Behia's meetup is 5:30 AM on 12 December in Manila, so its reminder goes out on the 11th.
const manila = (time: string) => new Date(`2026-12-${time}:00+08:00`);
const sixPm = manila("11T18:00");
const release = "com.crossdrivemissions.crossdrive";
const iphoneToken = (n: number) => String(n).repeat(64);

/** Records what would be sent; `outcomes` decides the answer for a token. */
function fakePush(outcomes: Record<string, Outcome> = {}) {
  const sent: { platform: string; target: PushTarget; message: PushMessage }[] = [];
  const sender = (platform: string) => async (target: PushTarget, message: PushMessage) => {
    sent.push({ platform, target, message });
    return outcomes[target.token] ?? "sent";
  };
  return { sent, push: { ios: sender("ios"), android: sender("android") } satisfies Push };
}

type Status = "pending" | "going" | "waitlisted" | "cancelled";
async function register(testApp: TestApp, userId: string, over: Partial<typeof schema.registration.$inferInsert> = {}) {
  const [row] = await testApp.db
    .insert(schema.registration)
    .values({ eventId: "behia", userId, status: "going" as Status, ...over })
    .returning();
  return row!;
}
async function addPhone(testApp: TestApp, userId: string, over: Partial<typeof schema.device.$inferInsert> = {}) {
  const [session] = await testApp.db.select().from(schema.session).where(eq(schema.session.userId, userId));
  await testApp.db
    .insert(schema.device)
    .values({ token: iphoneToken(1), platform: "ios", environment: "production", appId: release, userId, sessionId: session!.id, updatedAt: testNow, ...over });
}

/** Ana is going to Behia and has one iPhone. */
async function setUp() {
  const testApp = await makeTestApp();
  await addSampleEvents(testApp.db);
  const { id: anaId } = await signedIn(testApp, ana);
  const registration = await register(testApp, anaId);
  await addPhone(testApp, anaId);
  return { ...testApp, anaId, registration };
}

describe("the night-before reminder", () => {
  test("goes out at 6 pm the evening before, with nothing private in it", async () => {
    const testApp = await setUp();
    const { sent, push } = fakePush();

    expect(await runReminderJob(testApp.db, push, { now: sixPm })).toEqual({ sent: 1, failed: 0 });

    expect(sent).toEqual([
      {
        platform: "ios",
        target: { token: iphoneToken(1), environment: "production", appId: release },
        message: {
          title: "Your trip is tomorrow",
          body: "Tap to see where and when to meet.",
          link: "crossdrive://trips/behia",
          collapseId: `trip-${testApp.registration.id}`,
          expiresAt: new Date("2026-12-11T21:30:00Z"),
        },
      },
    ]);
  });

  test("a camp says camp", async () => {
    const testApp = await setUp();
    await testApp.db.update(schema.event).set({ kind: "camp" }).where(eq(schema.event.id, "behia"));
    const { sent, push } = fakePush();

    await runReminderJob(testApp.db, push, { now: sixPm });

    expect(sent[0]?.message.title).toBe("Your camp is tomorrow");
  });

  test.each([
    ["5:59 pm", "11T17:59", "waiting"],
    ["9:59 pm, catching up", "11T21:59", { sent: 1, failed: 0 }],
    ["10 pm, too late to buzz anyone", "11T22:00", "waiting"],
    ["6 pm two nights before", "10T18:00", { sent: 0, failed: 0 }],
    ["6 pm on the day itself", "12T18:00", { sent: 0, failed: 0 }],
  ])("at %s", async (_, time, result) => {
    const testApp = await setUp();
    expect(await runReminderJob(testApp.db, fakePush().push, { now: manila(time) })).toEqual(result);
  });

  test("with no meeting time yet, the trip's start decides the day", async () => {
    const testApp = await setUp();
    await testApp.db.update(schema.event).set({ meetupAt: null }).where(eq(schema.event.id, "behia"));

    expect(await runReminderJob(testApp.db, fakePush().push, { now: sixPm })).toEqual({ sent: 1, failed: 0 });
  });

  test("each person gets it once, however often the job runs", async () => {
    const testApp = await setUp();
    const { sent, push } = fakePush();

    await Promise.all([runReminderJob(testApp.db, push, { now: sixPm }), runReminderJob(testApp.db, push, { now: sixPm })]);
    await runReminderJob(testApp.db, push, { now: manila("11T19:00") });

    expect(sent).toHaveLength(1);
  });

  test("a trip moved to a later day reminds again", async () => {
    const testApp = await setUp();
    const { sent, push } = fakePush();
    await runReminderJob(testApp.db, push, { now: sixPm });
    await testApp.db.update(schema.event).set({ meetupAt: manila("14T05:30") }).where(eq(schema.event.id, "behia"));

    await runReminderJob(testApp.db, push, { now: manila("13T18:00") });

    expect(sent).toHaveLength(2);
  });

  test.each<[string, Partial<typeof schema.registration.$inferInsert>]>([
    ["only registered", { status: "pending" }],
    ["waitlisted", { status: "waitlisted" }],
    ["cancelled", { status: "cancelled" }],
    ["reminder turned off", { remindNightBefore: false }],
  ])("not for someone who is %s", async (_, over) => {
    const testApp = await setUp();
    await testApp.db.update(schema.registration).set(over);

    expect(await runReminderJob(testApp.db, fakePush().push, { now: sixPm })).toEqual({ sent: 0, failed: 0 });
  });

  test("not for a trip that was unpublished", async () => {
    const testApp = await setUp();
    await testApp.db.update(schema.event).set({ publishedAt: null });

    expect(await runReminderJob(testApp.db, fakePush().push, { now: sixPm })).toEqual({ sent: 0, failed: 0 });
  });

  test("goes to all of a person's phones, each with its own app's link, and to nobody else's", async () => {
    const testApp = await setUp();
    const { id: benId } = await signedIn(testApp, ben);
    await addPhone(testApp, testApp.anaId, { token: "android-1", platform: "android", environment: null, appId: `${release}.debug` });
    await addPhone(testApp, benId, { token: iphoneToken(2) });
    const { sent, push } = fakePush();

    expect(await runReminderJob(testApp.db, push, { now: sixPm })).toEqual({ sent: 1, failed: 0 });

    expect(sent.map(({ platform, target, message }) => [platform, target.token, message.link]).sort()).toEqual([
      ["android", "android-1", "crossdrive-debug://trips/behia"],
      ["ios", iphoneToken(1), "crossdrive://trips/behia"],
    ]);
  });

  test("a phone registered later that evening still gets it", async () => {
    const testApp = await setUp();
    await testApp.db.delete(schema.device);
    await runReminderJob(testApp.db, fakePush().push, { now: sixPm });
    await addPhone(testApp, testApp.anaId);

    expect(await runReminderJob(testApp.db, fakePush().push, { now: manila("11T19:00") })).toEqual({ sent: 1, failed: 0 });
  });

  test("a failed send is tried again the next hour", async () => {
    const testApp = await setUp();

    const first = await runReminderJob(testApp.db, fakePush({ [iphoneToken(1)]: "failed" }).push, { now: sixPm });
    const next = await runReminderJob(testApp.db, fakePush().push, { now: manila("11T19:00") });

    expect([first, next]).toEqual([{ sent: 0, failed: 1 }, { sent: 1, failed: 0 }]);
  });

  test("trouble with one person doesn't cost anyone else their reminder", async () => {
    const testApp = await setUp();
    const { id: benId } = await signedIn(testApp, ben);
    await register(testApp, benId);
    await addPhone(testApp, benId, { token: iphoneToken(2) });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { sent, push } = fakePush();
    const broken: Push = {
      ios: async (target, message) => {
        if (target.token === iphoneToken(1)) throw new Error("something broke");
        return push.ios(target, message);
      },
    };

    const first = await runReminderJob(testApp.db, broken, { now: sixPm });
    const next = await runReminderJob(testApp.db, push, { now: manila("11T19:00") });
    log.mockRestore();

    expect([first, next]).toEqual([{ sent: 1, failed: 1 }, { sent: 1, failed: 0 }]);
    expect(sent.map(({ target }) => target.token)).toEqual([iphoneToken(2), iphoneToken(1)]);
  });

  test("a person is marked only when their turn comes, so a restart part-way loses no one still waiting", async () => {
    const testApp = await setUp();
    for (let n = 0; n < 25; n++) {
      const userId = `person-${n}`;
      await testApp.db.insert(schema.user).values({ id: userId, name: userId, email: `${userId}@example.com`, emailVerified: true, updatedAt: testNow });
      await testApp.db.insert(schema.session).values({ id: `s-${n}`, token: `t-${n}`, userId, expiresAt: sixPm, updatedAt: testNow });
      await register(testApp, userId);
      await addPhone(testApp, userId, { token: `phone-${n}` });
    }
    let markedAtFirstSend: number | undefined;
    const push: Push = {
      ios: async () => {
        const marked = await testApp.db.select().from(schema.registration).where(isNotNull(schema.registration.remindedFor));
        markedAtFirstSend ??= marked.length;
        return "sent";
      },
    };

    expect(await runReminderJob(testApp.db, push, { now: sixPm })).toEqual({ sent: 26, failed: 0 });

    expect(markedAtFirstSend).toBeLessThanOrEqual(20);
  });

  test("one phone reached is enough: the others aren't retried", async () => {
    const testApp = await setUp();
    await addPhone(testApp, testApp.anaId, { token: iphoneToken(2) });

    await runReminderJob(testApp.db, fakePush({ [iphoneToken(1)]: "failed" }).push, { now: sixPm });
    const again = fakePush();
    await runReminderJob(testApp.db, again.push, { now: manila("11T19:00") });

    expect(again.sent).toEqual([]);
  });

  test("a dead token is deleted; a failed one stays", async () => {
    const testApp = await setUp();
    await addPhone(testApp, testApp.anaId, { token: iphoneToken(2) });

    await runReminderJob(testApp.db, fakePush({ [iphoneToken(1)]: "dead", [iphoneToken(2)]: "failed" }).push, { now: sixPm });

    expect((await testApp.db.select().from(schema.device)).map((device) => device.token)).toEqual([iphoneToken(2)]);
  });

  test("a token registered again while we were sending is not deleted", async () => {
    const testApp = await setUp();
    const push: Push = {
      ios: async () => {
        await testApp.db.update(schema.device).set({ updatedAt: sixPm });
        return "dead";
      },
    };

    await runReminderJob(testApp.db, push, { now: sixPm });

    expect(await testApp.db.select().from(schema.device)).toHaveLength(1);
  });

  test("with only iPhone set up, Android phones wait", async () => {
    const testApp = await setUp();
    await testApp.db.delete(schema.device);
    await addPhone(testApp, testApp.anaId, { token: "android-1", platform: "android", environment: null });
    const { push } = fakePush();

    expect(await runReminderJob(testApp.db, { ios: push.ios }, { now: sixPm })).toEqual({ sent: 0, failed: 0 });
    expect(await runReminderJob(testApp.db, push, { now: sixPm })).toEqual({ sent: 1, failed: 0 });
  });

  test("with no push keys at all it is off", async () => {
    const testApp = await setUp();
    expect(await runReminderJob(testApp.db, {}, { now: sixPm })).toBe("off");
  });
});

describe("POST /admin/jobs/trip-reminders", () => {
  const token = "t".repeat(40);
  const runNow = (testApp: TestApp, header = token) =>
    testApp.app.request("/admin/jobs/trip-reminders", { method: "POST", headers: { "X-Admin-Token": header } });

  test("with the token: sends now, whatever the hour", async () => {
    const { sent, push } = fakePush();
    const testApp = await makeTestApp({ config: { ...testConfig, adminRunToken: token }, push });
    await addSampleEvents(testApp.db);
    const { id } = await signedIn(testApp, ana);
    await register(testApp, id);
    await addPhone(testApp, id);
    vi.setSystemTime(manila("11T09:00"));

    const response = await runNow(testApp);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: 1, failed: 0 });
    expect(sent).toHaveLength(1);
  });

  test("a wrong token is a 404", async () => {
    const testApp = await makeTestApp({ config: { ...testConfig, adminRunToken: token }, push: fakePush().push });
    expect((await runNow(testApp, "w".repeat(40))).status).toBe(404);
  });

  test("no push keys: says so", async () => {
    const testApp = await makeTestApp({ config: { ...testConfig, adminRunToken: token } });

    const response = await runNow(testApp);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ message: "Push keys aren't set on this server." });
  });
});
