import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { testNow } from "./helpers/sampleEvents.ts";
import { addSampleMinistries, childPhotoNoConsent } from "./helpers/sampleMinistries.ts";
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

function call(app: TestApp["app"], method: string, path: string, token?: string) {
  return app.request(path, {
    method,
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    ...(method === "POST" && { body: "{}" }),
  });
}

async function json(response: Response) {
  return (await response.json()) as any;
}

async function setUp() {
  const testApp = await makeTestApp();
  await addSampleMinistries(testApp.db);
  return testApp;
}

const photo = (id: number) => `https://images.pexels.com/photos/${id}/pexels-photo-${id}.jpeg`;

/** Gatbo as the app's `MinistryDTO` expects it. */
const gatbo = {
  id: "bible-studies",
  kind: "bibleStudy",
  name: "Gatbo",
  schedule: "Every week",
  place: "Bacon, Sorsogon City",
  summary: "We visit a community each week and study the Bible in their place.",
  imageURL: photo(13011294),
  photos: [photo(13011294), photo(16934870)],
};

const prayed = (testApp: TestApp, token: string | undefined, ministry = "bible-studies", prayer = "p1") =>
  call(testApp.app, "POST", `/ministries/${ministry}/prayers/${prayer}/prayed`, token);
const prayedCount = async (testApp: TestApp) => (await json(await call(testApp.app, "GET", "/ministries/bible-studies"))).prayer.prayedCount;

describe("GET /ministries", () => {
  test("published ministries in the admins' order, in the app's shape, with consented photos only", async () => {
    const testApp = await setUp();

    const response = await call(testApp.app, "GET", "/ministries");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      gatbo,
      {
        id: "community-2",
        kind: "bibleStudy",
        name: "San Isidro",
        schedule: "Every week",
        place: "Katorse, Sorsogon",
        summary: "We visit a community each week and study the Bible in their place.",
        photos: [],
      },
      {
        id: "school-fund",
        kind: "school",
        name: "School fund",
        schedule: "Every month",
        place: "Gatbo and Bacon",
        summary: "Your gift pays school fees, jeepney fare and notebooks for kids in Gatbo and Bacon.",
        photos: [],
        fund: {
          kidsPaid: 12,
          kidsGoal: 20,
          raised: { amountMinor: 9600000, currency: "PHP" },
          goal: { amountMinor: 16000000, currency: "PHP" },
          costs: [
            { title: "School fees", amount: { amountMinor: 45000, currency: "PHP" } },
            { title: "Jeepney fare to school", amount: { amountMinor: 25000, currency: "PHP" } },
          ],
        },
      },
      { id: "crochet", kind: "skill", name: "Crochet", partner: "Studio_rae", summary: "Make things to sell.", photos: [] },
    ]);
  });

  test("a child's photo with no consent is never in any reply", async () => {
    const testApp = await setUp();

    const list = await (await call(testApp.app, "GET", "/ministries")).text();
    const detail = await (await call(testApp.app, "GET", "/ministries/bible-studies")).text();
    const sanIsidro = await (await call(testApp.app, "GET", "/ministries/community-2")).text();

    for (const reply of [list, detail, sanIsidro]) expect(reply).not.toContain(childPhotoNoConsent);
  });
});

describe("GET /ministries/{id}", () => {
  test("one ministry with its photos, newest updates, newest prayer point and need", async () => {
    const testApp = await setUp();

    expect(await json(await call(testApp.app, "GET", "/ministries/bible-studies"))).toEqual({
      ministry: gatbo,
      photos: [
        { url: photo(13011294), caption: "Bible study on Sunday" },
        { url: photo(16934870), caption: "" },
      ],
      updates: [
        { id: "u2", text: "We finished the book of Mark.", postedAt: "2026-11-27T10:00:00Z", imageURL: photo(38186695) },
        { id: "u3", text: "The kids sang for their parents.", postedAt: "2026-11-25T10:00:00Z" },
        { id: "u1", text: "Twelve families came this week.", postedAt: "2026-11-20T10:00:00Z" },
      ],
      prayer: { id: "p1", body: "Pray for the families of Gatbo.", prayedCount: 0 },
      need: {
        title: "Bibles for new believers",
        raised: { amountMinor: 300000, currency: "PHP" },
        goal: { amountMinor: 1000000, currency: "PHP" },
      },
    });
  });

  test("a ministry with nothing extra sends just the ministry", async () => {
    const testApp = await setUp();

    expect(await json(await call(testApp.app, "GET", "/ministries/community-2"))).toEqual({
      ministry: expect.objectContaining({ id: "community-2" }),
      photos: [],
      updates: [],
    });
  });

  test("at most 20 updates, the newest", async () => {
    const testApp = await setUp();
    await testApp.db.insert(schema.ministryUpdate).values(
      Array.from({ length: 25 }, (_, i) => ({
        ministryId: "crochet",
        id: `n${i}`,
        text: `Update ${i}`,
        postedAt: new Date(Date.UTC(2026, 10, 1 + i)),
      })),
    );

    const { updates } = await json(await call(testApp.app, "GET", "/ministries/crochet"));

    expect(updates).toHaveLength(20);
    expect(updates[0].id).toBe("n24");
    expect(updates[19].id).toBe("n5");
  });

  test.each(["nowhere", "draft", "x".repeat(101)])("not found: %s", async (id) => {
    const testApp = await setUp();

    const response = await call(testApp.app, "GET", `/ministries/${id}`);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "We couldn't find that ministry." });
  });
});

describe("POST /ministries/{id}/prayers/{prayerId}/prayed", () => {
  test("needs a session, and a guest's tap isn't counted", async () => {
    const testApp = await setUp();

    expect((await prayed(testApp, undefined)).status).toBe(401);
    expect(await prayedCount(testApp)).toBe(0);
  });

  test("counts once a day per person: twice the same day is one, the next Manila day is another", async () => {
    const testApp = await setUp();
    const { token } = await signedIn(testApp, ana);
    const { token: benToken } = await signedIn(testApp, ben);

    const first = await prayed(testApp, token);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({});
    expect((await prayed(testApp, token)).status).toBe(200);
    await prayed(testApp, benToken);
    expect(await prayedCount(testApp)).toBe(2);

    // 2026-12-01 15:59 UTC is still 1 December in Manila; 16:00 UTC is 2 December.
    vi.setSystemTime(new Date("2026-12-01T15:59:00Z"));
    await prayed(testApp, token);
    expect(await prayedCount(testApp)).toBe(2);
    vi.setSystemTime(new Date("2026-12-01T16:00:00Z"));
    await prayed(testApp, token);
    expect(await prayedCount(testApp)).toBe(3);
  });

  test.each([
    ["an unknown prayer point", "bible-studies", "nope"],
    ["another ministry's prayer point", "bible-studies", "p2"],
    ["an unpublished ministry", "draft", "p3"],
    ["an unknown ministry", "nowhere", "p1"],
  ])("404 for %s", async (_, ministry, prayer) => {
    const testApp = await setUp();
    const { token } = await signedIn(testApp, ana);

    const response = await prayed(testApp, token, ministry, prayer);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "We couldn't find that prayer point." });
  });

  test("the taps are in the person's data export", async () => {
    const testApp = await setUp();
    const { token } = await signedIn(testApp, ana);
    await prayed(testApp, token);

    const data = await json(await call(testApp.app, "GET", "/me/export", token));

    expect(data.ministryPrayers).toEqual([{ ministry: "bible-studies", prayer: "p1", day: "2026-12-01" }]);
  });
});
