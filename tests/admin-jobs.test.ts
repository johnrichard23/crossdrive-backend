import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import type { Outcome, Push } from "../src/push/push.ts";
import { ana, anaForm, browser, setUp } from "./helpers/adminBrowser.ts";
import { fakeJoshuaProject, philippines, testKey } from "./helpers/fakeJoshuaProject.ts";
import { addSampleEvents, testNow } from "./helpers/sampleEvents.ts";
import { ben, fakeBreachCheck, makeTestApp, signedIn, testConfig } from "./helpers/testApp.ts";

beforeEach(() => {
  fakeBreachCheck();
  vi.useFakeTimers({ toFake: ["Date"], now: testNow });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const home = "/admin/jobs";
const fetchPath = `${home}/people-group`;
const remindPath = `${home}/trip-reminders`;

async function admin({ joshua = fakeJoshuaProject({ ph: { body: philippines } }), key = testKey as string | null, push = {} as Push } = {}) {
  const testApp = await makeTestApp({ config: { ...testConfig, joshuaProjectKey: key ?? undefined }, joshuaFetcher: joshua.fetcher, push });
  await signedIn(testApp, ana);
  const { web } = await setUp(testApp);
  const run = async (path: string) => {
    const response = await web.submit(path, {});
    return { status: response.status, page: await response.text() };
  };
  return { testApp, db: testApp.db, web, run, urls: joshua.urls, html: async () => (await web.get(home)).text() };
}

/** Ben's trip is tomorrow and he has a phone. */
async function benIsGoing({ testApp, db }: Awaited<ReturnType<typeof admin>>) {
  await addSampleEvents(db);
  const { id: userId } = await signedIn(testApp, ben);
  const sessions = await db.select().from(schema.session);
  await db.insert(schema.registration).values({ eventId: "behia", userId, status: "going" });
  await db.insert(schema.device).values({
    token: "1".repeat(64),
    platform: "ios",
    environment: "production",
    appId: "com.crossdrivemissions.crossdrive",
    userId,
    sessionId: sessions.find((each) => each.userId === userId)!.id,
    updatedAt: testNow,
  });
  // Not in the evening, when the server would send it itself.
  vi.setSystemTime(new Date("2026-12-11T09:00:00+08:00"));
}

/** The admin's sign-in lasts 12 hours, so set the clock before signing in. */
async function adminOn11December(outcome: Outcome) {
  vi.setSystemTime(new Date("2026-12-11T08:00:00+08:00"));
  const push = vi.fn(async () => outcome);
  const found = await admin({ push: { ios: push } });
  await benIsGoing(found);
  return { ...found, push };
}

describe("today's people group", () => {
  test("one tap gets it, and then there's nothing left to do", async () => {
    const { run, html, urls } = await admin();
    expect(await html()).toContain("Today has none yet");
    const first = await run(fetchPath);
    expect([first.status, first.page.includes("It’s in the Pray tab now.")]).toEqual([200, true]);
    expect(await html()).toContain("Philippines");
    expect(await html()).not.toContain(`action="${fetchPath}"`);
    const asked = urls.length;
    const second = await run(fetchPath);
    expect([second.status, second.page.includes("already there")]).toEqual([200, true]);
    expect(urls).toHaveLength(asked);
  });

  test("says when Joshua Project can't be reached, with no details", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { run } = await admin({ joshua: fakeJoshuaProject({ ph: { status: 500 }, daily: { status: 500 } }) });
    const { status, page } = await run(fetchPath);
    expect([status, page.includes("couldn’t be reached"), page.includes(testKey)]).toEqual([502, true, false]);
    log.mockRestore();
  });

  test("says it's off without the key", async () => {
    const { run, html } = await admin({ key: null });
    expect(await html()).toContain("Off: this server has no Joshua Project key.");
    expect(await html()).not.toContain(`action="${fetchPath}"`);
    expect((await run(fetchPath)).status).toBe(503);
  });
});

describe("trip reminders", () => {
  test("go out now, whatever the hour, and nobody gets two", async () => {
    const { run, push } = await adminOn11December("sent");
    const first = await run(remindPath);
    expect([first.status, first.page.includes("Reminders sent to 1 person.")]).toEqual([200, true]);
    const second = await run(remindPath);
    expect([second.status, second.page.includes("No reminders to send right now.")]).toEqual([200, true]);
    expect(push).toHaveBeenCalledTimes(1);
  });

  test("says how many didn't get theirs", async () => {
    const { run } = await adminOn11December("failed");
    expect((await run(remindPath)).page).toContain("1 person couldn’t be reached");
  });

  test("says it's off without push keys", async () => {
    const { run, html } = await admin();
    expect(await html()).toContain("Off: this server has no push keys.");
    expect((await run(remindPath)).status).toBe(503);
  });
});

test("the jobs need the password and the code; the old token opens nothing", async () => {
  const { testApp, web, urls, db } = await admin();
  const passwordOnly = browser(testApp);
  await passwordOnly.submit("/admin/sign-in", anaForm);
  for (const visitor of [browser(testApp), passwordOnly]) {
    expect((await visitor.get(home)).status).toBe(303);
    for (const path of [fetchPath, remindPath]) expect((await visitor.submit(path, {})).status, path).toBe(401);
  }
  expect((await web.submit(fetchPath, {}, "https://evil.example")).status).toBe(403);
  const old = await testApp.app.request(`${home}/joshua-project`, { method: "POST", headers: { "X-Admin-Token": "t".repeat(40), Origin: testConfig.appOrigin } });
  expect(old.status).toBe(401);
  expect(urls).toEqual([]);
  expect(await db.select().from(schema.nationOfDay)).toEqual([]);
});
