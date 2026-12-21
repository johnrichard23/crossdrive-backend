import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { addSampleEvents, testNow } from "./helpers/sampleEvents.ts";
import { addSampleStories, childFilmNoConsent, childPhotoNoConsent } from "./helpers/sampleStories.ts";
import { ana, fakeBreachCheck, makeTestApp, signedIn } from "./helpers/testApp.ts";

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

async function setUp({ events = true } = {}) {
  const testApp = await makeTestApp();
  if (events) await addSampleEvents(testApp.db);
  await addSampleStories(testApp.db, { linkEvents: events });
  return testApp;
}

function call(app: TestApp["app"], method: string, path: string, token?: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}
const get = async (testApp: TestApp, path: string, token?: string) => (await (await call(testApp.app, "GET", path, token)).json()) as any;

/** `count` more stories, one a day before 2026-11-01. */
async function addOlder(testApp: TestApp, count: number) {
  await testApp.db.insert(schema.story).values(
    Array.from({ length: count }, (_, i) => ({
      id: `old-${String(i).padStart(2, "0")}`,
      kind: "trip" as const,
      title: `Older story ${i}`,
      publishedAt: new Date(Date.UTC(2026, 9, 31 - i)),
    })),
  );
}

describe("GET /stories", () => {
  test("published stories, newest first, as the app reads them", async () => {
    const testApp = await setUp();

    const page = await get(testApp, "/stories");

    expect(page.items.map((s: any) => s.id)).toEqual(["behia-story", "behia-film-story", "camp-story", "conference-story"]);
    expect(page).not.toHaveProperty("nextCursor");
    expect(page.items[0]).toEqual({
      id: "behia-story",
      kind: "trip",
      title: "Kwento ng Behia",
      summary: "A weekend on Bagatao: songs in the chapel yard, meals with the families, and a film the kids made themselves.",
      byline: "The CrossDrive team, from the last trip to Behia",
      publishedAt: "2026-11-20T08:00:00Z",
      paragraphs: ["We left Magallanes before sunrise.", "On the last night the kids showed the film they made."],
      quote: "Salamat, Behia.",
      quoteCaption: "The last line of the film the kids made",
      filmCredit: "Made by the youth of Behia.",
      media: [
        { id: "b1", kind: "photo", url: expect.stringContaining("1739842"), caption: "The chapel yard", hasConsent: true },
        {
          id: "behia-film",
          kind: "video",
          url: "https://www.facebook.com/profile.php?id=61555548324105",
          thumbnailURL: expect.stringContaining("23499309"),
          hasConsent: true,
        },
      ],
      // The soonest trip that hasn't started (Behia, 11 December).
      nextTrip: expect.objectContaining({ id: "behia", kind: "trip", status: "open" }),
    });
  });

  test("no photo or film without consent is ever sent, not even its thumbnail", async () => {
    const testApp = await setUp();

    const raw = [
      await (await call(testApp.app, "GET", "/stories")).text(),
      await (await call(testApp.app, "GET", "/stories/behia-story")).text(),
      await (await call(testApp.app, "GET", "/stories/camp-story")).text(),
      await (await call(testApp.app, "GET", "/home")).text(),
    ].join("");

    expect(raw).toContain("1739842");
    for (const secret of [childPhotoNoConsent, childFilmNoConsent, "997"]) expect(raw).not.toContain(secret);
  });

  test("next trip: the soonest of the same kind that hasn't started; none for a conference", async () => {
    const testApp = await setUp();
    vi.setSystemTime(new Date("2026-12-12T00:00:00Z")); // Behia has started; Bulan is next; "scheduled-story" is out

    const { items } = await get(testApp, "/stories");
    const next = Object.fromEntries(items.map((s: any) => [s.id, s.nextTrip?.id]));

    expect(next).toEqual({ "scheduled-story": "bulan", "behia-story": "bulan", "behia-film-story": "bulan", "camp-story": "camp-feb", "conference-story": undefined });
  });

  test("no event to suggest: no next trip", async () => {
    const testApp = await setUp({ events: false });

    const { items } = await get(testApp, "/stories");

    expect(items[0]).not.toHaveProperty("nextTrip");
  });

  test("20 a page, then the rest, with no story twice even when one is published in between", async () => {
    const testApp = await setUp();
    await addOlder(testApp, 22); // 26 published in all

    const first = await get(testApp, "/stories");
    await testApp.db.insert(schema.story).values({ id: "newest", kind: "trip", title: "Just out", publishedAt: new Date("2026-11-30T00:00:00Z") });
    const second = await get(testApp, `/stories?cursor=${encodeURIComponent(first.nextCursor)}`);

    expect(first.items).toHaveLength(20);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(second.items).toHaveLength(6);
    expect(second).not.toHaveProperty("nextCursor");
    const ids = [...first.items, ...second.items].map((s: any) => s.id);
    expect(new Set(ids).size).toBe(26);
    expect(ids).not.toContain("newest");
    expect(second.items.at(-1).id).toBe("old-21");
  });

  test("stories published at the same moment are all shown once, across pages", async () => {
    const testApp = await makeTestApp();
    const sameTime = new Date("2026-11-01T00:00:00Z");
    await testApp.db
      .insert(schema.story)
      .values(Array.from({ length: 25 }, (_, i) => ({ id: `same-${String(i).padStart(2, "0")}`, kind: "trip" as const, title: "Same", publishedAt: sameTime })));

    const first = await get(testApp, "/stories");
    const second = await get(testApp, `/stories?cursor=${encodeURIComponent(first.nextCursor)}`);

    expect(new Set([...first.items, ...second.items].map((s: any) => s.id)).size).toBe(25);
  });

  test.each(["nonsense", "x".repeat(500), Buffer.from("2026-11-01|").toString("base64url"), Buffer.from("not a date|x").toString("base64url")])(
    "400 for a cursor the server didn't make: %s",
    async (cursor) => {
      const testApp = await setUp();

      const response = await call(testApp.app, "GET", `/stories?cursor=${encodeURIComponent(cursor)}`);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Check the details and try again." });
    },
  );
});

describe("links that aren't https", () => {
  test("are never sent: a photo without https is dropped, and a film's picture without https is left off", async () => {
    const testApp = await makeTestApp();
    await testApp.db.insert(schema.story).values({
      id: "odd-links",
      kind: "trip",
      title: "Odd links",
      media: [
        { id: "plain", kind: "photo", url: "http://example.com/a.jpg", hasConsent: true },
        { id: "script", kind: "photo", url: "javascript:alert(1)", hasConsent: true },
        { id: "film", kind: "video", url: "https://www.facebook.com/watch/?v=1", thumbnailUrl: "http://example.com/t.jpg", hasConsent: true },
      ],
      publishedAt: new Date("2026-11-01T00:00:00Z"),
    });

    const story = await get(testApp, "/stories/odd-links");
    const { latestStory } = await get(testApp, "/home");

    expect(story.media).toEqual([{ id: "film", kind: "video", url: "https://www.facebook.com/watch/?v=1", hasConsent: true }]);
    expect(latestStory).not.toHaveProperty("imageURL");
    expect(latestStory.filmURL).toBe("https://www.facebook.com/watch/?v=1");
  });
});

describe("GET /stories/{id}", () => {
  test("one published story, in the same shape as the list", async () => {
    const testApp = await setUp();

    const story = await get(testApp, "/stories/behia-story");
    const { items } = await get(testApp, "/stories");

    expect(story).toEqual(items[0]);
  });

  test.each(["nowhere", "draft-story", "scheduled-story", "x".repeat(200)])("404 for %s", async (id) => {
    const testApp = await setUp();

    const response = await call(testApp.app, "GET", `/stories/${id}`);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "We couldn't find that story." });
  });
});

describe("stories on Home", () => {
  test("the latest story and the next 3, as cards", async () => {
    const testApp = await setUp();
    await addOlder(testApp, 2);

    const home = await get(testApp, "/home");

    expect(home.latestStory).toEqual({
      id: "behia-story",
      kind: "trip",
      title: "Kwento ng Behia",
      quote: "Salamat, Behia.",
      madeBy: "Made by the youth of Behia.",
      imageURL: expect.stringContaining("1739842"),
      filmURL: "https://www.facebook.com/profile.php?id=61555548324105",
      hasConsent: true,
    });
    expect(home.earlierStories.map((s: any) => s.id)).toEqual(["behia-film-story", "camp-story", "conference-story"]);
    expect(home.nextTrip.event.id).toBe("behia");
  });

  test("a film's own picture stands in when there's no photo; nothing when neither has consent", async () => {
    const testApp = await setUp();

    const { earlierStories } = await get(testApp, "/home");

    expect(earlierStories[0].imageURL).toEqual(expect.stringContaining("23499309"));
    expect(earlierStories[1]).not.toHaveProperty("imageURL");
    expect(earlierStories[1].hasConsent).toBe(true);
  });

  test("stories show even with no event coming", async () => {
    const testApp = await setUp({ events: false });

    const home = await get(testApp, "/home");

    expect(home).not.toHaveProperty("nextTrip");
    expect(home.latestStory.id).toBe("behia-story");
  });
});

describe("Read the story on My Trips", () => {
  test("a trip with a published story about it carries its id; others don't", async () => {
    const testApp = await setUp();
    const { token, id } = await signedIn(testApp, ana);
    await testApp.db.insert(schema.registration).values([
      { eventId: "ended", userId: id, status: "going" },
      { eventId: "bulan", userId: id, status: "going" },
    ]);
    // A draft about Bulan isn't linked until it's published.
    await testApp.db.update(schema.story).set({ eventId: "bulan" }).where(eq(schema.story.id, "draft-story"));

    const trips = await get(testApp, "/me/trips", token);
    const storyOf = Object.fromEntries(trips.map((t: any) => [t.event.id, t.storyId]));

    expect(storyOf).toEqual({ ended: "behia-story", bulan: undefined });
  });

  test("two stories about one trip: the newest is linked", async () => {
    const testApp = await setUp();
    const { token, id } = await signedIn(testApp, ana);
    await testApp.db.insert(schema.registration).values({ eventId: "ended", userId: id, status: "going" });
    await testApp.db
      .insert(schema.story)
      .values({ id: "behia-again", kind: "trip", title: "Back on Bagatao", eventId: "ended", publishedAt: new Date("2026-11-25T00:00:00Z") });

    const [trip] = await get(testApp, "/me/trips", token);

    expect(trip.storyId).toBe("behia-again");
  });
});
