import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { addSampleEvents, testNow } from "./helpers/sampleEvents.ts";
import { ana, ben, fakeBreachCheck, makeTestApp, signedIn } from "./helpers/testApp.ts";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

beforeEach(() => {
  fakeBreachCheck();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(testNow); // 2026-12-01 08:00 in Manila
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const at = (iso: string) => new Date(iso);
const sampleItems: (typeof schema.prayerItem.$inferInsert)[] = [
  { id: "today-item", body: "Safe seas for the boat to Bagatao on Saturday morning.", tag: "For the Behia trip", todayOn: "2026-12-01", postedAt: at("2026-11-30T00:00:00Z") },
  { id: "public-new", body: "The families we visit this week.", tag: "Community Bible studies", postedAt: at("2026-11-30T12:00:00Z") },
  { id: "team-behia", body: "Joy's mother has surgery on Monday.", eventId: "behia", postedAt: at("2026-11-29T00:00:00Z") },
  { id: "tomorrow-item", body: "Eight more kids to pay for this school year.", todayOn: "2026-12-02", postedAt: at("2026-11-25T00:00:00Z") },
  { id: "public-old", body: "Rain for the farms in Gatbo.", postedAt: at("2026-11-20T00:00:00Z") },
  { id: "draft", body: "Not posted yet.", postedAt: null },
  { id: "scheduled", body: "Posts next week.", postedAt: at("2026-12-05T00:00:00Z") },
];

async function setUp() {
  const testApp = await makeTestApp();
  await addSampleEvents(testApp.db);
  await testApp.db.insert(schema.prayerItem).values(sampleItems);
  const anaIn = await signedIn(testApp, ana);
  const benIn = await signedIn(testApp, ben);
  // Ana holds a place on the Behia trip; Ben doesn't.
  await testApp.db.insert(schema.registration).values({ eventId: "behia", userId: anaIn.id, status: "going" });
  return { testApp, ana: anaIn, ben: benIn };
}

function call(app: TestApp["app"], method: string, path: string, token?: string) {
  return app.request(path, {
    method,
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    ...(method === "POST" && { body: "{}" }),
  });
}
const feed = async (testApp: TestApp, token?: string) => (await (await call(testApp.app, "GET", "/prayer", token)).json()) as any;
const pray = (testApp: TestApp, id: string, token?: string) => call(testApp.app, "POST", `/prayers/${id}/prayed`, token);
const ids = (items: { id: string }[]) => items.map((item) => item.id);

describe("GET /prayer", () => {
  test("a guest: today's item, then the public requests, newest first", async () => {
    const { testApp } = await setUp();

    const body = await feed(testApp);

    expect(body).toEqual({
      today: {
        id: "today-item",
        body: "Safe seas for the boat to Bagatao on Saturday morning.",
        tag: "For the Behia trip",
        prayedCount: 0,
        postedAt: "2026-11-30T00:00:00Z",
      },
      requests: [
        { id: "public-new", body: "The families we visit this week.", tag: "Community Bible studies", prayedCount: 0, postedAt: "2026-11-30T12:00:00Z" },
        { id: "tomorrow-item", body: "Eight more kids to pay for this school year.", prayedCount: 0, postedAt: "2026-11-25T00:00:00Z" },
        { id: "public-old", body: "Rain for the farms in Gatbo.", prayedCount: 0, postedAt: "2026-11-20T00:00:00Z" },
      ],
    });
  });

  test("a trip's team also sees its items; others don't", async () => {
    const { testApp, ana, ben } = await setUp();

    expect(ids((await feed(testApp, ana.token)).requests)).toEqual(["public-new", "team-behia", "tomorrow-item", "public-old"]);
    expect(ids((await feed(testApp, ben.token)).requests)).not.toContain("team-behia");
  });

  test.each(["pending", "waitlisted", "cancelled"] as const)("someone %s on the trip doesn't see its items", async (status) => {
    const { testApp, ana } = await setUp();
    await testApp.db.update(schema.registration).set({ status }).where(eq(schema.registration.userId, ana.id));

    expect(ids((await feed(testApp, ana.token)).requests)).not.toContain("team-behia");
  });

  test("the Today card follows the Manila date", async () => {
    const { testApp } = await setUp();
    vi.setSystemTime(at("2026-12-01T16:00:00Z")); // midnight in Manila: 2 December

    const body = await feed(testApp);

    expect(body.today.id).toBe("tomorrow-item");
    expect(ids(body.requests)).toEqual(["public-new", "today-item", "public-old"]);
  });

  test("a team-only Today item is no Today card for anyone else", async () => {
    const { testApp, ana, ben } = await setUp();
    await testApp.db.update(schema.prayerItem).set({ eventId: "behia" }).where(eq(schema.prayerItem.id, "today-item"));

    expect((await feed(testApp, ana.token)).today.id).toBe("today-item");
    const body = await feed(testApp, ben.token);
    expect(body).not.toHaveProperty("today");
    expect(ids(body.requests)).not.toContain("today-item");
  });

  test("the newest 50", async () => {
    const { testApp } = await setUp();
    await testApp.db
      .insert(schema.prayerItem)
      .values(Array.from({ length: 60 }, (_, i) => ({ id: `many-${i}`, body: "More", postedAt: at(`2026-10-${String(i % 28 + 1).padStart(2, "0")}T00:00:00Z`) })));

    const { requests } = await feed(testApp);

    expect(requests).toHaveLength(50);
    expect(ids(requests).slice(0, 3)).toEqual(["public-new", "tomorrow-item", "public-old"]);
  });

  test("counts are numbers only: who prayed is never sent", async () => {
    const { testApp, ana, ben } = await setUp();
    await pray(testApp, "public-new", ana.token);

    const raw = await (await call(testApp.app, "GET", "/prayer", ben.token)).text();

    expect(JSON.parse(raw).requests[0].prayedCount).toBe(1);
    for (const secret of [ana.id, "ana@example.com", "Ana"]) expect(raw).not.toContain(secret);
  });
});

describe("POST /prayers/{id}/prayed", () => {
  test("a guest must sign in", async () => {
    const { testApp } = await setUp();

    const response = await pray(testApp, "public-new");

    expect(response.status).toBe(401);
    expect((await feed(testApp)).requests[0].prayedCount).toBe(0);
  });

  test("counts once a Manila day, and shows in prayedToday until the day ends", async () => {
    const { testApp, ana } = await setUp();

    const first = await pray(testApp, "public-new", ana.token);
    const again = await pray(testApp, "public-new", ana.token);
    const sameDay = await feed(testApp, ana.token);
    vi.setSystemTime(at("2026-12-01T16:00:00Z")); // 2 December in Manila
    const nextDay = await feed(testApp, ana.token);
    await pray(testApp, "public-new", ana.token);

    expect([first.status, again.status]).toEqual([200, 200]);
    expect(await first.json()).toEqual({});
    expect(sameDay.requests[0].prayedCount).toBe(1);
    expect(sameDay.prayedToday).toEqual(["public-new"]);
    expect(nextDay.prayedToday).toEqual([]);
    expect((await feed(testApp, ana.token)).requests.find((item: any) => item.id === "public-new").prayedCount).toBe(2);
  });

  test("the team can pray for its own items", async () => {
    const { testApp, ana } = await setUp();

    expect((await pray(testApp, "team-behia", ana.token)).status).toBe(200);
  });

  test.each([
    ["another trip's item", "team-behia"],
    ["a draft", "draft"],
    ["one not posted yet", "scheduled"],
    ["one that doesn't exist", "nowhere"],
    ["a people group (story 13)", "jp-tausug-today"],
    ["a very long id", "x".repeat(200)],
  ])("404 for %s, the same as missing", async (_, id) => {
    const { testApp, ben } = await setUp();

    const response = await pray(testApp, id, ben.token);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "We couldn't find that prayer." });
  });
});

describe("a trip's items go with the trip", () => {
  test("deleting the trip deletes its team items, so they can't turn public", async () => {
    const { testApp } = await setUp();
    await testApp.db.delete(schema.registration);
    await testApp.db.delete(schema.event).where(eq(schema.event.id, "behia"));

    const rows = await testApp.db.select().from(schema.prayerItem).where(eq(schema.prayerItem.id, "team-behia"));

    expect(rows).toEqual([]);
  });
});

describe("your own data", () => {
  test("export lists your own taps, not anyone else's", async () => {
    const { testApp, ana, ben } = await setUp();
    await pray(testApp, "public-new", ana.token);
    await pray(testApp, "public-old", ben.token);

    const data = (await (await call(testApp.app, "GET", "/me/export", ana.token)).json()) as any;

    expect(data.prayers).toEqual([{ prayer: "public-new", day: "2026-12-01" }]);
  });
});
